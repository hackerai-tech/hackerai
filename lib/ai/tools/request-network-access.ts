import { randomUUID } from "node:crypto";
import { wait } from "@trigger.dev/sdk";
import { tool } from "ai";
import { z } from "zod";
import type { ToolContext } from "@/types";
import { completeWaitOnStop } from "@/lib/ai/tools/utils/wait-for-user-stop";
import type { IsolatedTaskNetworkController } from "@/lib/ai/tools/utils/isolated-task-sandbox";
import {
  classifyTaskDestination,
  MAX_TASK_NETWORK_DESTINATION_LENGTH,
} from "@/lib/cloud-network/task-policy";
import {
  acquirePendingTaskNetworkApproval,
  clearPendingTaskNetworkApprovalIfMatches,
  decidePendingTaskNetworkApproval,
} from "@/lib/cloud-network/task-store";
import {
  trackTaskNetworkApprovalDecided,
  trackTaskNetworkApprovalRequested,
} from "@/lib/cloud-network/task-analytics";

const NETWORK_APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;

type NetworkApprovalWaitResult = {
  decision: "approved" | "denied";
  decidedAtMs?: number;
};

/**
 * Interactive per-destination approval tool registered ONLY for isolated Cloud
 * tasks running in `ask_before_connecting` mode (HAC-361).
 *
 * Keeps network expansion strictly separate from tool/command approvals, works
 * in all Agent permission modes (including `full_access`), avoids repeated
 * prompts for already-approved/denied/policy-blocked destinations, and leaves
 * destinations blocked on denial, timeout, cancellation, or verification error.
 */
export const createRequestNetworkAccessTool = (
  context: ToolContext,
  controller: IsolatedTaskNetworkController,
  options: {
    signal?: AbortSignal;
    onWaitSuspend?: () => Promise<void>;
    onWaitResume?: () => void;
    pauseActiveTime?: () => void;
    resumeActiveTime?: () => void;
  } = {},
) =>
  tool({
    description:
      "Request explicit user permission to allow one outbound network destination (hostname, wildcard *.domain, IPv4, or IPv4 CIDR) for this isolated Cloud task ONLY. Always explain briefly why the task needs to reach that destination. If denied, timed out, or canceled, do not re-request the same destination.",
    inputSchema: z.object({
      destination: z
        .string()
        .min(1)
        .max(MAX_TASK_NETWORK_DESTINATION_LENGTH)
        .describe(
          "Canonical hostname, *.domain wildcard, IPv4 address, or IPv4 CIDR (no URLs or ports).",
        ),
      reason: z
        .string()
        .min(3)
        .max(400)
        .describe(
          "Concise explanation shown to the user describing why this task needs to connect to this destination.",
        ),
    }),
    execute: async (input, execution) => {
      const runId = context.triggerRunId;
      if (!runId) {
        return {
          approved: false,
          status: "unavailable",
          error:
            "Per-task network approval requires a durable interactive Cloud Agent run.",
        };
      }

      // 1. Pre-prompt short-circuits: avoid prompting for policy-blocked,
      // already-approved, or previously denied destinations in this task.
      const classification = controller.classifyRequestedDestination(
        input.destination,
      );
      if (classification.kind === "blocked_by_policy") {
        controller.recordDeniedAccess();
        trackTaskNetworkApprovalRequested({
          userId: controller.userId,
          taskKey: controller.taskKey,
          destinationKind: classification.destination
            ? classifyTaskDestination(classification.destination)
            : "hostname",
          shortCircuit: "blocked_by_policy",
        });
        return {
          approved: false,
          status: "blocked_by_policy",
          error: classification.reason,
        };
      }

      const destination = classification.destination;
      const destinationKind = classifyTaskDestination(destination);

      if (classification.kind === "already_approved") {
        trackTaskNetworkApprovalRequested({
          userId: controller.userId,
          taskKey: controller.taskKey,
          destinationKind,
          shortCircuit: "already_approved",
        });
        return {
          approved: true,
          status: "already_approved",
          destination,
        };
      }

      if (classification.kind === "already_denied") {
        controller.recordDeniedAccess();
        trackTaskNetworkApprovalRequested({
          userId: controller.userId,
          taskKey: controller.taskKey,
          destinationKind,
          shortCircuit: "already_denied",
        });
        return {
          approved: false,
          status: "already_denied",
          destination,
          error:
            "The user already denied this destination for this task. Leave it blocked and do not ask again.",
        };
      }

      // 2. Acquire durable pending approval slot + Trigger wait token.
      options.signal?.throwIfAborted();
      const requestId = randomUUID();
      const createdAtMs = Date.now();
      const expiresAtMs = createdAtMs + NETWORK_APPROVAL_TIMEOUT_MS;
      const reason = input.reason.trim().slice(0, 400);

      const token = await wait.createToken({
        idempotencyKey: `task-network-approval:${runId}:${execution.toolCallId}:${requestId}`,
        timeout: "10m",
      });

      const acquired = await acquirePendingTaskNetworkApproval({
        requestId,
        tokenId: token.id,
        chatId: context.chatId,
        userId: controller.userId,
        runId,
        taskKey: controller.taskKey,
        destination,
        destinationKind,
        reason,
        status: "pending",
        createdAtMs,
        expiresAtMs,
      });

      if (acquired !== "acquired") {
        return {
          approved: false,
          status: "busy",
          destination,
          error:
            "Another network access request is already waiting for the user in this chat.",
        };
      }

      controller.recordApprovalRequested();
      trackTaskNetworkApprovalRequested({
        userId: controller.userId,
        taskKey: controller.taskKey,
        destinationKind,
        shortCircuit: "none",
      });

      // Notify live UI immediately; page reloads recover the same card via GET /api/agent/task-network.
      try {
        context.writer.write({
          type: "data-task-network-approval" as never,
          data: {
            requestId,
            chatId: context.chatId,
            destination,
            destinationKind,
            reason,
            status: "pending",
            createdAtMs,
            expiresAtMs,
          },
        } as never);
      } catch {
        // Stream write failure is non-fatal; Redis state remains authoritative.
      }

      let activeTimePaused = false;
      let leaseSuspended = false;
      const stopGuard = completeWaitOnStop(options.signal, token);

      try {
        options.pauseActiveTime?.();
        activeTimePaused = true;
        if (options.onWaitSuspend) {
          leaseSuspended = true;
          await options.onWaitSuspend().catch(() => undefined);
        }

        const waitResult =
          await wait.forToken<NetworkApprovalWaitResult>(token);
        if (leaseSuspended) {
          leaseSuspended = false;
          options.onWaitResume?.();
        }
        if (options.signal?.aborted) {
          await decidePendingTaskNetworkApproval({
            chatId: context.chatId,
            userId: controller.userId,
            requestId,
            decision: "canceled",
          }).catch(() => undefined);
          controller.recordDeniedAccess();
          trackTaskNetworkApprovalDecided({
            userId: controller.userId,
            taskKey: controller.taskKey,
            decision: "canceled",
            timeToDecisionMs: Date.now() - createdAtMs,
            updateVerified: false,
          });
          return {
            approved: false,
            status: "canceled",
            destination,
            error:
              "Network access request was canceled; destination remains blocked.",
          };
        }

        if (!waitResult.ok) {
          await decidePendingTaskNetworkApproval({
            chatId: context.chatId,
            userId: controller.userId,
            requestId,
            decision: "timed_out",
          }).catch(() => undefined);
          controller.recordDeniedAccess();
          trackTaskNetworkApprovalDecided({
            userId: controller.userId,
            taskKey: controller.taskKey,
            decision: "timed_out",
            timeToDecisionMs: Date.now() - createdAtMs,
            updateVerified: false,
          });
          return {
            approved: false,
            status: "timed_out",
            destination,
            error:
              "Network access approval timed out without an explicit decision; destination remains blocked.",
          };
        }

        const userDecision = waitResult.output?.decision;
        const decidedAtMs = waitResult.output?.decidedAtMs ?? Date.now();
        const timeToDecisionMs = Math.max(0, decidedAtMs - createdAtMs);

        if (userDecision !== "approved") {
          await controller.recordDeniedDestination(destination);
          controller.recordApprovalOutcome("denied");
          trackTaskNetworkApprovalDecided({
            userId: controller.userId,
            taskKey: controller.taskKey,
            decision: "denied",
            timeToDecisionMs,
            updateVerified: false,
          });
          return {
            approved: false,
            status: "denied",
            destination,
            error:
              "The user denied outbound access to this destination for this task. Leave it blocked and do not ask again.",
          };
        }

        // Explicit approval: atomically expand isolated task network + verify readback!
        const applied = await controller.expandApprovedDestination(destination);
        if (!applied.verified) {
          controller.recordDeniedAccess();
          trackTaskNetworkApprovalDecided({
            userId: controller.userId,
            taskKey: controller.taskKey,
            decision: "approved",
            timeToDecisionMs,
            updateVerified: false,
          });
          return {
            approved: false,
            status: "update_failed",
            destination,
            error:
              applied.error ??
              "Could not verify the network update on the isolated sandbox; access remains blocked.",
          };
        }

        controller.recordApprovalOutcome("approved");
        trackTaskNetworkApprovalDecided({
          userId: controller.userId,
          taskKey: controller.taskKey,
          decision: "approved",
          timeToDecisionMs,
          updateVerified: true,
        });

        return {
          approved: true,
          status: "approved",
          destination,
          message: `Outbound access to ${destination} is now verified and active for this isolated task only.`,
        };
      } finally {
        await stopGuard.settle().catch(() => undefined);
        if (leaseSuspended) options.onWaitResume?.();
        if (activeTimePaused) options.resumeActiveTime?.();
        await clearPendingTaskNetworkApprovalIfMatches(
          context.chatId,
          requestId,
        );
      }
    },
  });
