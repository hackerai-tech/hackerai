import { after, NextRequest, NextResponse } from "next/server";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { getChatStatusForBackend } from "@/lib/db/actions";
import { ChatSDKError } from "@/lib/errors";
import { assertUserCanAccessChatHistory } from "@/lib/suspensions";
import { phLogger } from "@/lib/posthog/server";
import {
  DEFAULT_NETWORK_POLICY,
  type NetworkPolicy,
} from "@/lib/cloud-network/policy";
import { readNetworkSettings } from "@/lib/cloud-network/service";
import {
  managedEgressForCluster,
  resolveManagedEgress,
} from "@/lib/cloud-network/managed-egress";
import {
  CLOUD_TASK_NETWORK_LIMITATIONS_COPY,
  computeAllowedTaskModes,
  computeOpaqueTaskKey,
  DEFAULT_TASK_NETWORK_POLICY,
  isIsolatedTaskNetworkMode,
  isSampledForHelpfulnessCheck,
  normalizeTaskNetworkPolicy,
  type TaskNetworkPolicy,
} from "@/lib/cloud-network/task-policy";
import {
  evaluateCloudTaskNetworkFlagDecision,
  toTaskNetworkExperimentArm,
} from "@/lib/cloud-network/task-flag";
import {
  claimTaskNetworkAssignmentOnce,
  readChatTaskNetworkStateStrict,
  readPendingTaskNetworkApproval,
  saveChatTaskNetworkState,
} from "@/lib/cloud-network/task-store";
import { resolveOrInheritChatTaskNetworkState } from "@/lib/cloud-network/task-inheritance";
import {
  trackTaskNetworkAssigned,
  trackTaskNetworkSelected,
} from "@/lib/cloud-network/task-analytics";

export const maxDuration = 30;

const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store",
} as const;

function json(body: unknown, status = 200) {
  return NextResponse.json(body, { status, headers: PRIVATE_HEADERS });
}

function flushBestEffort() {
  after(async () => {
    await phLogger.flush().catch(() => {});
  });
}

async function resolveWorkspaceAndLimits(userId: string): Promise<{
  workspacePolicy: NetworkPolicy;
  managedEgress: ReturnType<typeof managedEgressForCluster>;
  allowedModes: ReturnType<typeof computeAllowedTaskModes>["allowedModes"];
  cappedByWorkspace: boolean;
  cappedByManagedEgress: boolean;
}> {
  // Fail closed when workspace settings or managed egress cannot be read;
  // reserve DEFAULT_NETWORK_POLICY for a successful query returning null.
  const settings = await readNetworkSettings(userId);
  const workspacePolicy = settings?.policy ?? DEFAULT_NETWORK_POLICY;
  const config = resolveManagedEgress(userId);
  const managedEgress =
    managedEgressForCluster(config, "us") ??
    managedEgressForCluster(config, "eu");
  const limits = computeAllowedTaskModes(workspacePolicy, managedEgress);
  return {
    workspacePolicy,
    managedEgress,
    ...limits,
  };
}

/**
 * GET /api/agent/task-network?chatId=...
 *
 * Returns effective workspace limits, any persisted per-task policy for the
 * chat, and any active pending `Ask before connecting` approval so reload and
 * reconnect restore exact state without double-counting analytics.
 */
export async function GET(request: NextRequest) {
  let userId: string;
  let subscription: string;
  try {
    const auth = await getUserIDAndPro(request);
    userId = auth.userId;
    subscription = auth.subscription;
  } catch {
    return json({ error: "unauthorized" }, 401);
  }

  if (subscription === "free") {
    return json({ enabled: false }, 200);
  }

  try {
    await assertUserCanAccessChatHistory(userId);
  } catch (error) {
    if (error instanceof ChatSDKError && error.type === "forbidden") {
      return json({ error: "denied" }, 403);
    }
    return json({ error: "unavailable" }, 503);
  }

  const flagDecision = await evaluateCloudTaskNetworkFlagDecision(userId);
  const arm = toTaskNetworkExperimentArm(flagDecision);
  if (arm !== "unknown") {
    const claimed = await claimTaskNetworkAssignmentOnce(userId, arm).catch(
      () => false,
    );
    if (claimed) {
      trackTaskNetworkAssigned({ userId, arm, subscription });
      flushBestEffort();
    }
  }

  const chatId = request.nextUrl.searchParams.get("chatId")?.trim() || null;

  let chatState = null;
  let pendingApproval = null;
  if (chatId) {
    try {
      const chat = await getChatStatusForBackend({ id: chatId });
      if (chat && chat.user_id !== userId) {
        return json({ error: "forbidden" }, 403);
      }
      const stored = await resolveOrInheritChatTaskNetworkState({
        chatId,
        userId,
      });
      if (stored && stored.userId === userId) {
        chatState = stored;
      }
      const pending = await readPendingTaskNetworkApproval(chatId);
      if (
        pending &&
        pending.userId === userId &&
        pending.status === "pending" &&
        pending.expiresAtMs > Date.now()
      ) {
        pendingApproval = {
          requestId: pending.requestId,
          chatId: pending.chatId,
          destination: pending.destination,
          destinationKind: pending.destinationKind,
          reason: pending.reason,
          status: pending.status,
          createdAtMs: pending.createdAtMs,
          expiresAtMs: pending.expiresAtMs,
        };
      }
    } catch {
      return json({ error: "unavailable" }, 503);
    }
  }

  const hasSavedIsolatedState = Boolean(
    chatState && isIsolatedTaskNetworkMode(chatState.policy.mode),
  );
  if (flagDecision !== true) {
    if (
      process.env.CLOUD_TASK_NETWORK_DISABLED === "true" ||
      !hasSavedIsolatedState
    ) {
      return json({ enabled: false }, 200);
    }
  }

  let limits: Awaited<ReturnType<typeof resolveWorkspaceAndLimits>>;
  try {
    limits = await resolveWorkspaceAndLimits(userId);
  } catch {
    return json({ error: "unavailable" }, 503);
  }

  const effectivePolicy: TaskNetworkPolicy =
    chatState?.policy ?? DEFAULT_TASK_NETWORK_POLICY;
  const taskKey =
    chatState?.taskKey ?? (chatId ? computeOpaqueTaskKey(chatId) : null);

  return json({
    enabled: true,
    workspacePolicy: {
      mode: limits.workspacePolicy.mode,
      allowCount: limits.workspacePolicy.allow.length,
    },
    allowedModes: limits.allowedModes,
    cappedByWorkspace: limits.cappedByWorkspace,
    cappedByManagedEgress: limits.cappedByManagedEgress,
    limitationsCopy: CLOUD_TASK_NETWORK_LIMITATIONS_COPY,
    taskPolicy: {
      policy: effectivePolicy,
      locked: chatState?.locked ?? false,
      verified: chatState?.verified ?? false,
      explicitSelection: chatState?.explicitSelection ?? false,
      approvedDestinations: chatState?.approvedDestinations ?? [],
      deniedDestinations: chatState?.deniedDestinations ?? [],
      taskKey,
      helpfulnessSampled: taskKey
        ? isSampledForHelpfulnessCheck(taskKey)
        : false,
    },
    pendingApproval,
  });
}

/**
 * POST /api/agent/task-network
 *
 * Explicitly saves a per-task network selection BEFORE the chat starts (or
 * updates an unlocked draft selection) and logs `cloud_task_network_selected`
 * strictly for explicit user choices (never preselected defaults or reloads).
 */
export async function POST(request: NextRequest) {
  let userId: string;
  let subscription: string;
  try {
    const auth = await getUserIDAndPro(request);
    userId = auth.userId;
    subscription = auth.subscription;
  } catch {
    return json({ error: "unauthorized" }, 401);
  }

  if (subscription === "free") {
    return json(
      { error: "Cloud task network settings require a paid plan." },
      403,
    );
  }

  try {
    await assertUserCanAccessChatHistory(userId);
  } catch (error) {
    if (error instanceof ChatSDKError && error.type === "forbidden") {
      return json({ error: "denied" }, 403);
    }
    return json({ error: "unavailable" }, 503);
  }

  const flagDecision = await evaluateCloudTaskNetworkFlagDecision(userId);
  if (flagDecision !== true) {
    return json(
      { error: "Per-task network permissions are not enabled." },
      403,
    );
  }

  let body: { chatId?: unknown; policy?: unknown };
  try {
    body = (await request.json()) as { chatId?: unknown; policy?: unknown };
  } catch {
    return json({ error: "Invalid JSON body." }, 400);
  }

  const chatId =
    typeof body.chatId === "string" && body.chatId.trim().length > 0
      ? body.chatId.trim()
      : null;
  if (!chatId || chatId.length > 128) {
    return json({ error: "Valid chatId is required." }, 400);
  }

  let chat: Awaited<ReturnType<typeof getChatStatusForBackend>>;
  try {
    chat = await getChatStatusForBackend({ id: chatId });
  } catch {
    return json({ error: "Could not verify chat ownership." }, 503);
  }
  if (chat && chat.user_id !== userId) {
    return json({ error: "forbidden" }, 403);
  }

  let existing = null;
  try {
    const direct = await readChatTaskNetworkStateStrict(chatId);
    if (direct && direct.userId !== userId) {
      return json({ error: "forbidden" }, 403);
    }
    existing =
      direct ??
      (await resolveOrInheritChatTaskNetworkState({ chatId, userId }));
  } catch {
    return json({ error: "Task network state store is unavailable." }, 503);
  }
  if (existing && existing.userId !== userId) {
    return json({ error: "forbidden" }, 403);
  }
  if (existing?.locked) {
    return json(
      {
        error:
          "Network permissions are locked once an isolated Cloud task has started.",
      },
      409,
    );
  }

  let limits: Awaited<ReturnType<typeof resolveWorkspaceAndLimits>>;
  try {
    limits = await resolveWorkspaceAndLimits(userId);
  } catch {
    return json({ error: "Workspace network limits are unavailable." }, 503);
  }
  let normalized: TaskNetworkPolicy;
  try {
    normalized = normalizeTaskNetworkPolicy(body.policy, {
      workspacePolicy: limits.workspacePolicy,
      managedEgress: limits.managedEgress,
    });
  } catch (error) {
    return json(
      {
        error:
          error instanceof Error ? error.message : "Invalid network policy.",
      },
      400,
    );
  }

  const previousMode = existing?.policy.mode ?? "workspace_default";
  const taskKey = existing?.taskKey ?? computeOpaqueTaskKey(chatId);
  const nowMs = Date.now();

  try {
    await saveChatTaskNetworkState({
      userId,
      chatId,
      taskKey,
      policy: normalized,
      workspacePolicySnapshot: limits.workspacePolicy,
      approvedDestinations:
        normalized.mode === "restricted" ||
        normalized.mode === "ask_before_connecting"
          ? normalized.allow
          : [],
      deniedDestinations: [],
      explicitSelection: true,
      locked: false,
      verified: false,
      updatedAtMs: nowMs,
    });
  } catch {
    return json({ error: "Could not save task network setting." }, 503);
  }

  trackTaskNetworkSelected({
    userId,
    taskKey,
    mode: normalized.mode,
    previousMode,
    destinationCount: normalized.allow.length,
    subscription,
  });
  flushBestEffort();

  return json({
    ok: true,
    taskKey,
    policy: normalized,
  });
}
