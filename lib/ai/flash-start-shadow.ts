import type { OpenRouterGenerationReceipt } from "@/lib/api/openrouter-metadata";
import { phLogger } from "@/lib/posthog/server";
import type { SubscriptionTier } from "@/types";
import {
  recordFlashStartWait,
  recordFlashTimeoutRecovery,
} from "./flash-provider-health";
import type { ProviderModelHistoryEntry } from "./provider-model-history";

const WAIT_MS = 15_000;
const FAST_BACKUP_MS = 5_000;

type Start = {
  userId: string;
  trigger_run_id: string;
  flag_key: string;
  subscription_tier: SubscriptionTier;
};

// Keep the event projection explicit. A receipt includes additional routing
// identifiers that the shadow comparison doesn't need.
async function record(
  environment: string,
  start: Start,
  observed: number,
  recovery?: { source: "router_receipt" | "adapter"; latency: number },
) {
  const vote = recovery ? recordFlashTimeoutRecovery : recordFlashStartWait;
  let opened: boolean | null = null;
  try {
    opened = await vote(environment, start.userId, observed);
  } catch {
    // Unavailable evidence is different from a negative decision.
  }
  phLogger.event(
    recovery
      ? "agent_flash_timeout_recovery_shadow"
      : "agent_flash_start_waiting_shadow",
    {
      userId: start.userId,
      trigger_run_id: start.trigger_run_id,
      flag_key: start.flag_key,
      subscription_tier: start.subscription_tier,
      $process_person_profile: false,
      call_index: 1,
      observed_at_ms: observed,
      would_open: opened,
      ...(recovery && {
        source: recovery.source,
        backup_first_chunk_ms: recovery.latency,
      }),
    },
  );
}

// One observer per initial Morph-first dispatch. The timer never cancels
// work, requests another generation, or decides which provider to use.
export function observeFlashStart(
  environment: string,
  start: Start,
  signal: AbortSignal,
  requestSignal: AbortSignal | undefined,
  work: Set<Promise<void>>,
) {
  function track(task: Promise<void>) {
    const safe = task.catch(() => {});
    work.add(safe);
    void safe.then(() => work.delete(safe));
  }
  const stopped = () => signal.aborted || requestSignal?.aborted;
  let waitedAt: number | undefined;
  let settled = 0;
  const timer = setTimeout(() => {
    if (stopped()) return;
    waitedAt = Date.now();
    track(record(environment, start, waitedAt));
  }, WAIT_MS);
  return {
    firstChunk(elapsedMs: number) {
      clearTimeout(timer);
      // A slow original finally answering is not evidence of a backup.
      if (
        settled === 1 &&
        waitedAt !== undefined &&
        !stopped() &&
        elapsedMs >= 0 &&
        elapsedMs <= FAST_BACKUP_MS
      ) {
        track(
          record(environment, start, waitedAt, {
            source: "adapter",
            latency: elapsedMs,
          }),
        );
      }
      waitedAt = undefined;
    },
    settled(outcome: ProviderModelHistoryEntry["outcome"]) {
      clearTimeout(timer);
      settled++;
      if (outcome !== "aborted" || stopped()) waitedAt = undefined;
    },
  };
}

// A single metered request can also recover inside OpenRouter. Only the
// verified ordered receipt can identify that second hop. Use its event time.
export async function recordRouterRecovery(
  environment: string,
  start: Start,
  observed: number,
  attempts: OpenRouterGenerationReceipt["openrouter_attempts"],
) {
  const [first, backup] = attempts;
  if (
    !backup?.selected ||
    backup.provider === first.provider ||
    (first.status >= 200 && first.status < 300) ||
    backup.latency_ms > FAST_BACKUP_MS
  )
    return;
  await record(environment, start, observed, {
    source: "router_receipt",
    latency: backup.latency_ms,
  });
}
