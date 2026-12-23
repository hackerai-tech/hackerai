import { idempotencyKeys, task, TriggerClient } from "@trigger.dev/sdk";
import {
  collectFlashStartReceipt,
  type FlashStartReceipt,
} from "@/lib/ai/flash-agent-start";
import { phLogger } from "@/lib/posthog/server";

const TASK_ID = "flash-start-receipt";

// OpenRouter can still return 404 after a successful stream closes. Give it a
// short grace period to publish the record, then use the task retry for a
// second lookup without keeping an Agent worker or stream open.
export const flashStartReceiptTask = task({
  id: TASK_ID,
  queue: { name: TASK_ID, concurrencyLimit: 4 },
  machine: { preset: "micro" },
  maxDuration: 20,
  retry: {
    maxAttempts: 2,
    // Preserve the prior roughly 25-second publication window after enqueue.
    minTimeoutInMs: 23_000,
    maxTimeoutInMs: 23_000,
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

export async function enqueueFlashStartReceipt(
  payload: FlashStartReceipt,
  parent: { isTest: boolean },
) {
  // Derive the same run-scoped key before detaching the delayed lookup.
  const idempotencyKey = await idempotencyKeys.create(
    `flash-receipt:${payload.trigger_run_id}:${payload.generation_id}`,
  );
  // Stop cancels delayed children. Only dashboard tests must retain the
  // parent context so their receipts cannot become ordinary live tasks.
  const client = new TriggerClient({ inheritContext: parent.isTest });
  return client.tasks.trigger<typeof flashStartReceiptTask>(TASK_ID, payload, {
    queue: TASK_ID,
    version: process.env.TRIGGER_VERSION,
    delay: "2s",
    ttl: "2m",
    idempotencyKey,
    idempotencyKeyTTL: "1h",
  });
}
