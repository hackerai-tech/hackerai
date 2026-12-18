import { idempotencyKeys, logger, task } from "@trigger.dev/sdk";
import PostHogClient from "@/app/posthog";
import {
  collectCanceledCallCost,
  isCanceledCallCostRecovery,
  type CanceledCallCostRecovery,
} from "@/lib/analytics/agent-canceled-call-cost";

const MAX_ATTEMPTS = 3;

// OpenRouter can return 404 for a canceled generation for about a second after
// cancellation. Look it up later, off the worker's cleanup path.
export const canceledCallCostTask = task({
  id: "agent-canceled-call-cost",
  queue: { name: "agent-canceled-call-cost", concurrencyLimit: 4 },
  machine: { preset: "micro" },
  maxDuration: 20,
  retry: {
    maxAttempts: MAX_ATTEMPTS,
    minTimeoutInMs: 20_000,
    maxTimeoutInMs: 20_000,
    randomize: false,
  },
  run: async (payload: CanceledCallCostRecovery, { ctx }) => {
    if (!isCanceledCallCostRecovery(payload)) return;
    const posthog = PostHogClient();
    try {
      const outcome = await collectCanceledCallCost(payload, {
        posthog,
        requestedAt: ctx.run.createdAt,
        attempt: ctx.attempt.number,
        finalAttempt: ctx.attempt.number >= MAX_ATTEMPTS,
      });
      logger.info("Canceled Agent call cost lookup", {
        event: "agent_canceled_call_cost",
        trigger_run_id: payload.trigger_run_id,
        outcome,
        attempt: ctx.attempt.number,
      });
      // Delivery failure throws, so a retry can resend the same record.
      await posthog?.flush();
    } finally {
      await posthog?.shutdown().catch(() => undefined);
    }
  },
});

export async function enqueueCanceledCallCostRecovery(
  payload: CanceledCallCostRecovery,
) {
  if (!isCanceledCallCostRecovery(payload)) return;
  return canceledCallCostTask.trigger(payload, {
    delay: "10s",
    ttl: "5m",
    idempotencyKey: await idempotencyKeys.create(
      [
        "agent-canceled-call-cost",
        payload.trigger_run_id,
        payload.generation_id,
      ],
      { scope: "global" },
    ),
    idempotencyKeyTTL: "1d",
  });
}
