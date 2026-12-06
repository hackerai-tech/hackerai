import type { PostHog } from "posthog-node";
import { v5 as uuidv5 } from "uuid";
import type {
  LocalAutoContinueReason,
  LocalAutoContinueState,
} from "@/lib/chat/local-auto-continue";

export const AGENT_LOCAL_AUTO_CONTINUE_EXPOSURE_EVENT =
  "agent_local_auto_continue_exposed";
export const AGENT_LOCAL_AUTO_CONTINUE_OUTCOME_EVENT =
  "agent_local_auto_continue_outcome";

/**
 * Version 2 records eligible returns and their outcomes without experiment
 * attribution. Version 1 events came from the control/test experiment.
 */
const TELEMETRY_VERSION = 2;

/** Closed, content-free fields shared by every auto-continue event. */
export type LocalAutoContinueEventContext = {
  userId: string;
  chatId: string;
  stoppedRunId: string;
  stopReason?: string;
  stoppedAt?: number;
};

export type LocalAutoContinueOutcome =
  | Exclude<LocalAutoContinueState, "awaiting_return" | "starting">
  /**
   * Not a row state: the server could not stop a continuation it had to stop
   * (the user's Stop or switch, or an unrecorded start). It may still run.
   */
  | "stop_failed";

const baseProperties = (context: LocalAutoContinueEventContext) => ({
  telemetry_version: TELEMETRY_VERSION,
  chat_id: context.chatId,
  stopped_run_id: context.stoppedRunId,
  ...(context.stopReason && { local_stop_reason: context.stopReason }),
  ...(context.stoppedAt !== undefined && {
    stop_age_ms: Math.max(0, Date.now() - context.stoppedAt),
  }),
  $geoip_disable: true,
  $process_person_profile: false,
});

/**
 * Records analytics for one stop. Each event's UUID is derived from the stop,
 * so a retried report cannot count twice. Never throws.
 */
export function createLocalAutoContinueTelemetry(
  posthog: Pick<PostHog, "capture"> | null,
) {
  const capture = (
    event: string,
    key: readonly string[],
    properties: Record<string, unknown>,
    userId: string,
  ) => {
    try {
      posthog?.capture({
        distinctId: userId,
        event,
        uuid: uuidv5(JSON.stringify([event, ...key]), uuidv5.URL),
        properties,
      });
    } catch {
      // Analytics must not change whether a run continues.
    }
  };
  return {
    /** Once per stop, when its own computer came back while still eligible. */
    exposed(context: LocalAutoContinueEventContext) {
      capture(
        AGENT_LOCAL_AUTO_CONTINUE_EXPOSURE_EVENT,
        [context.stoppedRunId],
        { ...baseProperties(context), exposure_surface: "desktop_return" },
        context.userId,
      );
    },
    outcome(
      outcome: LocalAutoContinueOutcome,
      context: LocalAutoContinueEventContext & {
        reason?: LocalAutoContinueReason;
        continuedRunId?: string;
      },
    ) {
      capture(
        AGENT_LOCAL_AUTO_CONTINUE_OUTCOME_EVENT,
        [context.stoppedRunId, outcome],
        {
          ...baseProperties(context),
          outcome,
          ...(context.reason && { reason: context.reason }),
          ...(context.continuedRunId && {
            continued_run_id: context.continuedRunId,
          }),
        },
        context.userId,
      );
    },
  };
}
