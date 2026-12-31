import { tool } from "ai";
import { z } from "zod";
import {
  FINDING_CHECK_NOT_STARTED,
  FINDING_CHECK_REFUSALS,
} from "@/lib/findings/independent-check";
import type { ToolContext } from "@/types";
// Types only: starting a check loads the Trigger.dev SDK, which every caller
// of createTools would otherwise pay for.
import type { FindingCheckStart } from "./finding-check";

/** Starts a check of one saved finding for the call that names it. */
export type StartFindingCheck = (
  context: ToolContext,
  finding: { findingId: string; toolCallId: string; abortSignal?: AbortSignal },
) => Promise<FindingCheckStart>;

/** The user's Check independently request, run by a separate validator. */
export const createCheckFindingIndependently = (
  context: ToolContext,
  startCheck: StartFindingCheck,
) =>
  tool({
    description: `Start an independent check of one saved High or Critical finding by a separate Agent. Call it only when the user's message has the exact request that the finding's Check independently or Check again button writes, which names this tool and the finding_id. If they ask in their own words, point them to that button instead. It uses the user's credits. The separate Agent gets the claim and the user's scope from the saved report and this chat, never your proof or conclusions, so do not describe them anywhere for it.`,
    inputSchema: z.object({
      finding_id: z.string().trim().min(1).max(100),
    }),
    execute: async ({ finding_id }, { toolCallId, abortSignal }) => {
      if (abortSignal?.aborted) {
        return {
          success: false as const,
          error: "aborted",
          message: FINDING_CHECK_NOT_STARTED,
        };
      }
      let result: FindingCheckStart;
      try {
        result = await startCheck(context, {
          findingId: finding_id,
          toolCallId,
          abortSignal,
        });
      } catch (error) {
        if (abortSignal?.aborted) throw error;
        console.error("Independent finding check failed to start", {
          error_name: error instanceof Error ? error.name : typeof error,
        });
        result = { started: false, reason: "unavailable" };
      }
      const refusalMessage = Object.hasOwn(
        FINDING_CHECK_REFUSALS,
        result.started ? "" : result.reason,
      )
        ? FINDING_CHECK_REFUSALS[result.started ? "" : result.reason]
        : undefined;
      return result.started
        ? {
            success: true as const,
            agent_id: result.agentId,
            message:
              "The check started. Do not repeat its tests yourself. Wait for the result with wait_for_agents, then report it to the user. It is saved with the finding: do not change, downgrade or close the finding because of it.",
          }
        : {
            success: false as const,
            error: result.reason,
            message: refusalMessage ?? FINDING_CHECK_NOT_STARTED,
          };
    },
  });
