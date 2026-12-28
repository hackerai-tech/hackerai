import { ChatSDKError } from "@/lib/errors";
import { getLimitPressureContext } from "@/lib/limit-pressure";
import { FREE_RUN_LOCK_TTL_SECONDS } from "./free-config";
import { createRedisClient } from "./redis";

const RELEASE_FREE_RUN_LOCK_SCRIPT = `
local key = KEYS[1]
local token = ARGV[1]

if redis.call("GET", key) == token then
  return redis.call("DEL", key)
end

return 0
`;

export type FreeRunConcurrencyLock = {
  release: () => Promise<void>;
  rateLimitSkipped?: boolean;
};

// A stopped run frees its lock at the end of its cleanup, so a message sent
// right after a Stop can arrive a moment early. Wait for that release before
// refusing; the lock still admits one run at a time.
const LOCK_RETRY_INTERVAL_MS = 500;
const LOCK_RETRIES = 4;

const freeRunLockKey = (userId: string) => `free_run_lock:${userId}`;

export async function acquireFreeRunConcurrencyLock(
  userId: string,
  ttlSeconds = FREE_RUN_LOCK_TTL_SECONDS,
): Promise<FreeRunConcurrencyLock> {
  const redis = createRedisClient();

  if (!redis) {
    if (process.env.NODE_ENV !== "production") {
      return {
        rateLimitSkipped: true,
        release: async () => {},
      };
    }
    throw new ChatSDKError(
      "rate_limit:chat",
      "Rate limiting service is not configured",
    );
  }

  const lockKey = freeRunLockKey(userId);
  const lockToken = crypto.randomUUID();
  const claim = () =>
    redis.set(lockKey, lockToken, {
      nx: true,
      ex: Math.max(1, Math.trunc(ttlSeconds)),
    });
  let acquired = await claim();
  for (let retry = 0; acquired !== "OK" && retry < LOCK_RETRIES; retry++) {
    await new Promise((resolve) => setTimeout(resolve, LOCK_RETRY_INTERVAL_MS));
    acquired = await claim();
  }

  if (acquired !== "OK") {
    const capReason = "free_concurrency";
    throw new ChatSDKError(
      "rate_limit:chat",
      "You already have a free request running. Please wait for it to finish before starting another one.",
      {
        subscription: "free",
        capReason,
        ...getLimitPressureContext({
          subscription: "free",
          capReason,
        }),
      },
    );
  }

  let released = false;
  return {
    release: async () => {
      if (released) return;
      await redis.eval(RELEASE_FREE_RUN_LOCK_SCRIPT, [lockKey], [lockToken]);
      released = true;
    },
  };
}
