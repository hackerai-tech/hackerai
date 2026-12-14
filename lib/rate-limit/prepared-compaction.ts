import { createRedisClient } from "./redis";

/**
 * Spend one bounded preparation opportunity per user per rolling day, across
 * runs and workers. Both variants sample the same opportunity. Never refund it
 * on discard or Stop: provider work may already have been paid for, even when
 * the usage receipt is missing. Only adoption enters the customer's ledger.
 */
export async function reservePreparedCompactionOpportunity(
  userId: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (!userId || signal.aborted) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const redis = createRedisClient();
    if (!redis) return false;

    // A late or ambiguous write may spend the slot, but must never start work
    // or hold the ordinary continuation open waiting for Redis retries.
    const unavailable = new Promise<false>((resolve) => {
      onAbort = () => resolve(false);
      signal.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(onAbort, 500);
    });
    const result = await Promise.race([
      redis.set(`prepared_compaction:v1:${userId}`, 1, {
        nx: true,
        ex: 24 * 60 * 60,
      }),
      unavailable,
    ]);
    return result === "OK" && !signal.aborted;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}
