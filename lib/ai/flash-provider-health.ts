import { createHash } from "node:crypto";
import { createRedisClient } from "@/lib/rate-limit/redis";

// Receipts can arrive out of order after a stream finishes. Keep 120s of
// event time plus 60s of grace, without widening the qualifying window.
const RECORD_CLUSTER = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local observed = tonumber(ARGV[2])
local window, grace = 120000, 60000
local cutoff = now - window - grace
if observed <= cutoff or observed > now + 5000 or redis.call('EXISTS', KEYS[2]) == 1 then
  return 0
end
-- A user's newer signal must not overwrite one in an earlier cluster.
-- Bound both memory and work per call during a burst of repeated starts.
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', cutoff)
redis.call('ZADD', KEYS[1], 'NX', observed, ARGV[1] .. ':' .. ARGV[2])
redis.call('ZREMRANGEBYRANK', KEYS[1], 0, -257)
redis.call('PEXPIRE', KEYS[1], window + grace)
local events = redis.call('ZRANGE', KEYS[1], 0, -1, 'WITHSCORES')
local counts, distinct, left = {}, 0, 1
local expires
for right = 1, #events, 2 do
  local at = tonumber(events[right + 1])
  while tonumber(events[left + 1]) <= at - window do
    local user = string.match(events[left], '^[^:]+')
    counts[user] = counts[user] - 1
    if counts[user] == 0 then distinct = distinct - 1 end
    left = left + 2
  end
  local user = string.match(events[right], '^[^:]+')
  counts[user] = (counts[user] or 0) + 1
  if counts[user] == 1 then distinct = distinct + 1 end
  -- Tolerate clock skew only for expiry. Never shorten the measured span.
  if distinct >= 3 and at >= now - grace then expires = math.min(now, at) + 300000 end
end
if not expires then return 0 end
redis.call('SET', KEYS[2], expires, 'PXAT', expires)
redis.call('DEL', KEYS[1])
return 1
`;

const livePrefix = (environment: string) => `flash_morph:v1:{${environment}}`;

async function recordCluster(prefix: string, userId: string, observed: number) {
  const redis = createRedisClient();
  if (!redis || !Number.isSafeInteger(observed)) return null;
  const subject = createHash("sha256").update(userId).digest("hex");
  // Never mix per-observation members with older workers' per-user :slow set.
  const keys = [`${prefix}:events`, `${prefix}:until`];
  return (await redis.eval(RECORD_CLUSTER, keys, [subject, observed])) === 1;
}

export async function recordSlowMorph(
  environment: string,
  userId: string,
  observed: number,
) {
  return recordCluster(livePrefix(environment), userId, observed);
}

// Waiting for output and recovering on a fast backup are separate signals.
// Dispatch never consults either key, even if a shadow reaches quorum.
export async function recordFlashStartWait(
  environment: string,
  userId: string,
  observed: number,
) {
  return recordCluster(
    `flash_wait_shadow:v1:{${environment}}`,
    userId,
    observed,
  );
}

export async function recordFlashTimeoutRecovery(
  environment: string,
  userId: string,
  observed: number,
) {
  return recordCluster(
    `flash_timeout_shadow:v1:{${environment}}`,
    userId,
    observed,
  );
}

// One bounded read immediately before the first call. A missing client, a
// timeout or an invalid expiry must leave the normal provider chain intact.
export async function morphBypassActive(
  environment: string,
  signal?: AbortSignal,
): Promise<boolean | null> {
  if (signal?.aborted) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  try {
    const redis = createRedisClient();
    if (!redis) return null;
    const interrupted = new Promise<undefined>((resolve) => {
      stop = () => resolve(undefined);
      timer = setTimeout(stop, 150);
      signal?.addEventListener("abort", stop, { once: true });
    });
    const until = await Promise.race([
      redis.get<number>(`${livePrefix(environment)}:until`),
      interrupted,
    ]);
    if (until === null) return false;
    if (typeof until !== "number" || !Number.isSafeInteger(until)) return null;
    const remaining = until - Date.now();
    return remaining > 0 && remaining <= 305000;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    if (stop) signal?.removeEventListener("abort", stop);
  }
}
