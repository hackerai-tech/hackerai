import { createHash } from "node:crypto";
import { createRedisClient } from "@/lib/rate-limit/redis";

// Keep retries from extending a bypass. Only fresh, distinct users in this
// environment count. Use the time of the slow hop, not when its receipt arrived.
export const RECORD_SLOW_MORPH = `
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local observed = tonumber(ARGV[2])
if observed <= now - 120000 or observed > now + 5000 or redis.call('EXISTS', KEYS[2]) == 1 then
  return 0
end
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now - 120000)
redis.call('ZADD', KEYS[1], 'GT', math.min(now, observed), ARGV[1])
redis.call('EXPIRE', KEYS[1], 120)
if redis.call('ZCARD', KEYS[1]) < 3 then return 0 end
redis.call('SET', KEYS[2], now + 300000, 'EX', 300)
redis.call('DEL', KEYS[1])
return 1
`;

const keys = (environment: string) => {
  const prefix = `flash_morph:v1:{${environment}}`;
  return [`${prefix}:slow`, `${prefix}:until`];
};

export async function recordSlowMorph(
  environment: string,
  userId: string,
  observed: number,
) {
  const redis = createRedisClient();
  if (!redis) return null;
  const subject = createHash("sha256").update(userId).digest("hex");
  return (
    (await redis.eval(RECORD_SLOW_MORPH, keys(environment), [
      subject,
      observed,
    ])) === 1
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
      redis.get<number>(keys(environment)[1]),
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
