// Pauses a paid saved-task Continue that keeps starting runs which fail before
// the model with nothing changed. The start route reads the pause; the worker
// records confirmed early failures. Free of Next.js so Trigger tasks import it.
import { createHash } from "crypto";
import { AGENT_START_REJECTION_HEADER } from "@/lib/agent-start-response";
import { getMessageByErrorCode } from "@/lib/errors";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { isHandledUserRateLimitError } from "@/lib/rate-limit/error-classification";
import type {
  ExtraUsageConfig,
  SelectedModel,
  SubscriptionTier,
} from "@/types";

const FAILURE_WINDOW_MS = 120_000;
const PAUSE_MS = 300_000;
const REDIS_TIMEOUT_MS = 250;
const FAILURE_THRESHOLD = 4;

const NAMESPACE = "agent-continuation-guard:v1";
// One hash tag keeps both keys of a scope in the same cluster slot.
const strikeKey = (key: string) => `${NAMESPACE}:{${key}}:strike`;
const pauseKey = (key: string) => `${NAMESPACE}:{${key}}:pause`;

/**
 * Server-only scope digest. A visible message (chat update time), a plan or
 * model change, or changed extra usage credit starts a new scope; hidden
 * Continue saves leave it unchanged. Never includes message or client IDs.
 */
export const buildAgentContinuationGuardKey = (scope: {
  userId: string;
  chatId: string;
  chatUpdateTime: number;
  subscription: SubscriptionTier;
  selectedModel: SelectedModel | undefined;
  extraUsageConfig: ExtraUsageConfig | undefined;
}): string => {
  const extra = scope.extraUsageConfig;
  return createHash("sha256")
    .update(
      JSON.stringify([
        NAMESPACE,
        scope.userId,
        scope.chatId,
        scope.chatUpdateTime,
        scope.subscription,
        scope.selectedModel ?? "auto",
        extra
          ? [
              extra.enabled,
              extra.hasBalance ?? null,
              extra.balanceDollars ?? null,
              extra.autoReloadEnabled ?? null,
              extra.monthlyCapDollars ?? null,
              extra.monthlyRemainingDollars ?? null,
              extra.chargeAllUsage ?? null,
            ]
          : null,
      ]),
    )
    .digest("hex")
    .slice(0, 32);
};

// The guard is advisory. A store failure must never stop a legitimate retry
// or change the original failure, cancellation or settlement outcome.
async function withStore<T>(
  run: (redis: NonNullable<ReturnType<typeof createRedisClient>>) => Promise<T>,
): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const redis = createRedisClient();
    if (!redis) return;
    return await Promise.race([
      run(redis),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), REDIS_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function readAgentContinuationPause(key: string): Promise<number> {
  const remaining = await withStore((redis) => redis.pttl(pauseKey(key)));
  return typeof remaining === "number" && remaining > 0 ? remaining : 0;
}

// Count distinct failed runs in a fixed window. Retain only the last four
// digests through the pause and one more window. If the first retry fails
// the same way, pause again without admitting a fresh burst. Nothing sent
// during a pause extends it. A quiet window or progress clears the history.
const RECORD_EARLY_FAILURE_SCRIPT = `
if redis.call('EXISTS', KEYS[2]) == 1 then return 0 end
local threshold = tonumber(ARGV[4])
for _, id in ipairs(redis.call('LRANGE', KEYS[1], 0, threshold - 1)) do
  if id == ARGV[1] then return 0 end
end
local failures = redis.call('LPUSH', KEYS[1], ARGV[1])
if failures == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[2]) end
if failures < threshold then return 0 end
redis.call('LTRIM', KEYS[1], 0, threshold - 1)
redis.call('PEXPIRE', KEYS[1], tonumber(ARGV[2]) + tonumber(ARGV[3]))
redis.call('SET', KEYS[2], '1', 'PX', ARGV[3])
return 1
`;

export async function recordAgentContinuationEarlyFailure(
  key: string,
  runId: string,
) {
  const runDigest = createHash("sha256")
    .update(runId)
    .digest("hex")
    .slice(0, 16);
  await withStore((redis) =>
    redis.eval(
      RECORD_EARLY_FAILURE_SCRIPT,
      [strikeKey(key), pauseKey(key)],
      [runDigest, FAILURE_WINDOW_MS, PAUSE_MS, FAILURE_THRESHOLD],
    ),
  );
}

export async function clearAgentContinuationStrikes(key: string) {
  await withStore((redis) => redis.del(strikeKey(key)));
}

/**
 * The monthly limit the pre-model check raised, rethrown unchanged because
 * the paid daily allowance did not admit the run. A rescue lookup failure
 * throws a different error and is not counted.
 */
export const isPreModelMonthlyExhaustion = (
  error: unknown,
  rateLimitCheckError: unknown,
): boolean =>
  error !== undefined &&
  error === rateLimitCheckError &&
  isHandledUserRateLimitError(error) &&
  error.metadata?.capReason === "monthly_exhausted";

/**
 * The refusal for a paused scope, with a content-free receipt for counting
 * blocked requests. Not a usage block: no billing metadata or upgrade code.
 */
export const rejectPausedAgentContinue = ({
  endpoint,
  remainingMs,
}: {
  endpoint: string;
  remainingMs: number;
}) => {
  const retryAfterSeconds = Math.max(1, Math.ceil(remainingMs / 1000));
  const minutes = Math.max(1, Math.ceil(retryAfterSeconds / 60));
  try {
    console.warn(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "warn",
        event: "agent_continue_paused_rejected",
        service: "hackerai-web",
        agent_continuation_guard_version: 1,
        endpoint,
        http_status: 429,
        retry_after_seconds: retryAfterSeconds,
      }),
    );
  } catch {
    // The receipt must not change the refusal.
  }
  return Response.json(
    {
      code: "bad_request:api",
      message: getMessageByErrorCode("bad_request:api"),
      cause: `Several attempts to continue this chat stopped before the Agent could respond. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}, or send a new message. Your usage limits still apply.`,
    },
    {
      status: 429,
      headers: {
        "Retry-After": String(retryAfterSeconds),
        [AGENT_START_REJECTION_HEADER]: "continuation_paused",
      },
    },
  );
};
