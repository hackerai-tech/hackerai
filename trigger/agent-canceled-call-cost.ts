import { idempotencyKeys, logger, task, TriggerClient } from "@trigger.dev/sdk";
import PostHogClient from "@/app/posthog";
import {
  collectCanceledCallCost,
  isCanceledCallCostRecovery,
  type CanceledCallCostRecovery,
} from "@/lib/analytics/agent-canceled-call-cost";

const MAX_ATTEMPTS = 3;
const TASK_ID = "agent-canceled-call-cost";

// OpenRouter can return 404 for a canceled generation for about a second after
// cancellation, and Inference.net publishes its records later still. Look them
// up later, off the worker's cleanup path.
export const canceledCallCostTask = task({
  id: TASK_ID,
  queue: { name: TASK_ID, concurrencyLimit: 4 },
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

// Trigger cancels delayed children with the Agent. Detach live lookups and
// pin the deployment explicitly. Only dashboard tests need the parent context
// because the SDK would otherwise turn their lookups into ordinary runs.
export async function enqueueCanceledCallCostRecovery(
  payload: CanceledCallCostRecovery,
  parent: { isTest: boolean },
) {
  if (!isCanceledCallCostRecovery(payload)) return;
  const idempotencyKey = await idempotencyKeys.create(
    "generation_id" in payload
      ? [TASK_ID, payload.trigger_run_id, payload.generation_id]
      : "inference_request_id" in payload
        ? [
            TASK_ID,
            payload.trigger_run_id,
            "inference",
            payload.inference_request_id,
          ]
        : [
            TASK_ID,
            payload.trigger_run_id,
            "inference-call-tag",
            payload.inference_call_tag,
          ],
    { scope: "global" },
  );
  const client = new TriggerClient({ inheritContext: parent.isTest });
  return client.tasks.trigger<typeof canceledCallCostTask>(TASK_ID, payload, {
    queue: TASK_ID,
    delay: "10s",
    ttl: "5m",
    idempotencyKey,
    idempotencyKeyTTL: "1d",
    version: process.env.TRIGGER_VERSION,
  });
}
