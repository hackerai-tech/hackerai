import { task } from "@trigger.dev/sdk";
import {
  collectFlashStartReceipt,
  type FlashStartReceipt,
} from "@/lib/ai/flash-agent-start";
import { phLogger } from "@/lib/posthog/server";

// OpenRouter can still return 404 after a successful stream closes. Give it
// time to publish the record without keeping an Agent worker or stream open.
export const flashStartReceiptTask = task({
  id: "flash-start-receipt",
  queue: { name: "flash-start-receipt", concurrencyLimit: 4 },
  machine: { preset: "micro" },
  maxDuration: 20,
  retry: {
    maxAttempts: 2,
    minTimeoutInMs: 15_000,
    maxTimeoutInMs: 15_000,
    randomize: false,
  },
  run: async (payload: FlashStartReceipt, { ctx }) => {
    await collectFlashStartReceipt(
      payload,
      ctx.environment.id,
      ctx.attempt.number === 1,
    );
    await phLogger.flush().catch(() => undefined);
  },
});

export function enqueueFlashStartReceipt(payload: FlashStartReceipt) {
  return flashStartReceiptTask.trigger(payload, {
    delay: "10s",
    ttl: "2m",
    idempotencyKey: `flash-receipt:${payload.trigger_run_id}:${payload.generation_id}`,
    idempotencyKeyTTL: "1h",
  });
}
