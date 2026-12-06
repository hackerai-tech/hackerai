import { ChatSDKError } from "@/lib/errors";
import {
  type FreeLimitPolicy,
  getFreeMonthlyCostLimitDollars,
} from "./free-config";
import { POINTS_PER_DOLLAR } from "./token-bucket";
import { createRedisClient } from "./redis";
import { getLimitPressureContext } from "@/lib/limit-pressure";
import {
  FREE_ALLOWANCE_WEEK_MS,
  type FreeAllowancePolicy,
} from "./free-allowance-period";

const RECORD_FREE_MONTHLY_COST_SCRIPT = `
local key = KEYS[1]
local points = tonumber(ARGV[1])
local ttlMs = tonumber(ARGV[2])

if points <= 0 then
  return tonumber(redis.call("GET", key) or "0")
end

local nextUsed = redis.call("INCRBY", key, points)
if nextUsed == points then
  redis.call("PEXPIRE", key, ttlMs)
end

return nextUsed
`;

// A child can settle during every model step and again during finalization.
// Keep its cumulative total in Redis so retries only add the new cost, even
// when the response to an earlier write was lost or the month changes.
const RECORD_FREE_SUBAGENT_COST_SCRIPT = `
local costKey = KEYS[1]
local runKey = KEYS[2]
local cumulativePoints = tonumber(ARGV[1])
local costTtlMs = tonumber(ARGV[2])
local runTtlMs = tonumber(ARGV[3])
local recordedPoints = tonumber(redis.call("GET", runKey) or "0")
local delta = math.max(0, cumulativePoints - recordedPoints)

if delta > 0 then
  redis.call("SET", runKey, cumulativePoints, "PX", runTtlMs)
  local usedPoints = redis.call("INCRBY", costKey, delta)
  redis.call("PEXPIRE", costKey, costTtlMs)
  return usedPoints
end

return tonumber(redis.call("GET", costKey) or "0")
`;

// Weekly arm: one atomic write charges the frozen weekly window and keeps the
// unchanged UTC monthly ledger as a shadow, so switching the experiment off
// (or a rollback) resumes monthly enforcement with every cost already counted.
const RECORD_FREE_WEEKLY_COST_SCRIPT = `
local weeklyKey = KEYS[1]
local monthlyKey = KEYS[2]
local points = tonumber(ARGV[1])
local weeklyExpireAtMs = tonumber(ARGV[2])
local monthlyTtlMs = tonumber(ARGV[3])

if points <= 0 then
  return tonumber(redis.call("GET", weeklyKey) or "0")
end

local weeklyUsed = redis.call("INCRBY", weeklyKey, points)
redis.call("PEXPIREAT", weeklyKey, weeklyExpireAtMs)
local monthlyUsed = redis.call("INCRBY", monthlyKey, points)
if monthlyUsed == points then
  redis.call("PEXPIRE", monthlyKey, monthlyTtlMs)
end

return weeklyUsed
`;

// Same cumulative checkpoint as the monthly child script, shared run key
// included, so retries and lost responses add only the new cost to both.
const RECORD_FREE_WEEKLY_SUBAGENT_COST_SCRIPT = `
local weeklyKey = KEYS[1]
local monthlyKey = KEYS[2]
local runKey = KEYS[3]
local cumulativePoints = tonumber(ARGV[1])
local weeklyExpireAtMs = tonumber(ARGV[2])
local monthlyTtlMs = tonumber(ARGV[3])
local runTtlMs = tonumber(ARGV[4])
local recordedPoints = tonumber(redis.call("GET", runKey) or "0")
local delta = math.max(0, cumulativePoints - recordedPoints)

if delta > 0 then
  redis.call("SET", runKey, cumulativePoints, "PX", runTtlMs)
  redis.call("INCRBY", monthlyKey, delta)
  redis.call("PEXPIRE", monthlyKey, monthlyTtlMs)
  local weeklyUsed = redis.call("INCRBY", weeklyKey, delta)
  redis.call("PEXPIREAT", weeklyKey, weeklyExpireAtMs)
  return weeklyUsed
end

return tonumber(redis.call("GET", weeklyKey) or "0")
`;

// The first enrolled account to use a quota subject records the arm and
// anchor every account sharing that subject follows: canonical Gmail aliases
// and a recreated account with the same email share one ledger in one arm and
// cannot anchor a fresh window. An empty candidate only reads the record.
const CLAIM_FREE_ALLOWANCE_SUBJECT_SCRIPT = `
local owner = redis.call("GET", KEYS[1])
if owner then
  redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[2]))
  return owner
end
if ARGV[1] == "" then
  return false
end
redis.call("SET", KEYS[1], ARGV[1], "PX", tonumber(ARGV[2]))
return ARGV[1]
`;

const SUBAGENT_COST_RECORD_TTL_MS = 32 * 24 * 60 * 60 * 1000;
// Outlives enrollment plus the 30-day readout even for an idle subject, so a
// returning account keeps its arm. Refreshed on use; flag removal (cleanup)
// stops all reads, and QA subject cleanup deletes it with the other keys.
const WEEKLY_SUBJECT_OWNER_TTL_MS = 180 * 24 * 60 * 60 * 1000;

export interface FreeMonthlyCostSnapshot {
  capReasonOnExhaustion?: import("@/lib/limit-pressure").LimitCapReason;
  budgetPeriod?: "daily" | "monthly";
  /** Set for the weekly experiment arm; the monthly* fields then describe that week. */
  allowancePeriod?: "weekly";
  monthlyLimitPoints: number;
  monthlyRemainingAtStart: number;
  monthlyResetTime: Date;
  extraUsageEnabledAtStart: false;
  extraUsageHasBalanceAtStart: false;
  extraUsageBalanceAtStart: 0;
  extraUsageAutoReload: false;
  rateLimitSkipped?: boolean;
}

const dollarsToPoints = (dollars: number): number => {
  if (!Number.isFinite(dollars) || dollars <= 0) return 0;
  return Math.ceil(dollars * POINTS_PER_DOLLAR);
};

const getCurrentUtcMonthWindow = () => {
  const now = new Date();
  const bucket = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
  const reset = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1);

  return {
    bucket,
    reset,
    ttlMs: Math.max(1, reset - now.getTime()),
  };
};

const freeMonthlyCostKey = (userId: string, bucket: string) =>
  `free_monthly_cost:${userId}:${bucket}`;

const freeWeeklyCostKey = (subject: string, allowance: FreeAllowancePolicy) =>
  `free_weekly_cost:v1:${subject}:${allowance.windowStartMs}`;

const freeWeeklySubjectOwnerKey = (subject: string) =>
  `free_weekly_allowance_owner:v1:${subject}`;

// A run may settle after its week resets; keep that week's ledger readable.
const weeklyLedgerExpireAt = (allowance: FreeAllowancePolicy) =>
  allowance.resetMs + FREE_ALLOWANCE_WEEK_MS;

const getLimitMessage = (reset: number, period: "monthly" | "weekly") =>
  `You've used your free ${period} usage. Free usage resets on ${new Date(
    reset,
  ).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  })}. Upgrade for higher limits and more features.`;

/**
 * Enforce the free cost cap for a quota subject: the UTC calendar month, or
 * the run's frozen weekly window for the weekly experiment arm. A restricted
 * policy always keeps the monthly allowance.
 */
export async function checkFreeMonthlyCostLimit(
  quotaSubject: string,
  freeLimits?: FreeLimitPolicy,
  allowance?: FreeAllowancePolicy,
): Promise<FreeMonthlyCostSnapshot> {
  const limitPoints = dollarsToPoints(
    getFreeMonthlyCostLimitDollars(freeLimits),
  );
  const weekly = freeLimits ? undefined : allowance;
  const { bucket, reset: monthReset } = getCurrentUtcMonthWindow();
  const reset = weekly ? weekly.resetMs : monthReset;
  const period = weekly ? "weekly" : "monthly";
  const periodFields = weekly ? { allowancePeriod: "weekly" as const } : {};
  const redis = createRedisClient();

  if (!redis) {
    if (process.env.NODE_ENV !== "production") {
      return {
        monthlyLimitPoints: limitPoints,
        monthlyRemainingAtStart: limitPoints,
        monthlyResetTime: new Date(reset),
        extraUsageEnabledAtStart: false,
        extraUsageHasBalanceAtStart: false,
        extraUsageBalanceAtStart: 0,
        extraUsageAutoReload: false,
        rateLimitSkipped: true,
        ...periodFields,
      };
    }
    throw new ChatSDKError(
      "rate_limit:chat",
      "Rate limiting service is not configured",
    );
  }

  // A run's frozen week stays readable for one week after its reset. A run
  // still alive past that would read an expired ledger as zero, so it fails
  // closed rather than admitting spend beyond the weekly cap.
  const frozenLedgerExpired =
    weekly !== undefined && Date.now() >= weeklyLedgerExpireAt(weekly);
  const usedPoints = frozenLedgerExpired
    ? limitPoints
    : Math.max(
        0,
        Number(
          (await redis.get(
            weekly
              ? freeWeeklyCostKey(quotaSubject, weekly)
              : freeMonthlyCostKey(quotaSubject, bucket),
          )) ?? 0,
        ),
      );
  const remainingPoints = Math.max(0, limitPoints - usedPoints);

  if (remainingPoints <= 0) {
    // The cap reason keeps its existing name for CTA and telemetry consumers.
    throw new ChatSDKError("rate_limit:chat", getLimitMessage(reset, period), {
      resetTimestamp: reset,
      subscription: "free",
      capReason: "free_monthly_exhausted",
      ...periodFields,
      ...getLimitPressureContext({
        subscription: "free",
        capReason: "free_monthly_exhausted",
      }),
    });
  }

  return {
    monthlyLimitPoints: limitPoints,
    monthlyRemainingAtStart: remainingPoints,
    monthlyResetTime: new Date(reset),
    extraUsageEnabledAtStart: false,
    extraUsageHasBalanceAtStart: false,
    extraUsageBalanceAtStart: 0,
    extraUsageAutoReload: false,
    ...periodFields,
  };
}

export async function recordFreeMonthlyCost(
  userId: string,
  costDollars: number,
  allowance?: FreeAllowancePolicy,
): Promise<void> {
  const costPoints = dollarsToPoints(costDollars);
  if (costPoints <= 0) return;

  const redis = createRedisClient();
  if (!redis) {
    if (process.env.NODE_ENV !== "production") return;
    throw new ChatSDKError(
      "rate_limit:chat",
      "Rate limiting service is not configured",
    );
  }

  const { bucket, ttlMs } = getCurrentUtcMonthWindow();
  // Without an allowance (flag off, or a flag outage for an enrolled subject)
  // spend lands only in the monthly ledger. The weekly window does not see it,
  // so an outage can add at most one monthly allowance of overrun.
  if (allowance) {
    await redis.eval(
      RECORD_FREE_WEEKLY_COST_SCRIPT,
      [
        freeWeeklyCostKey(userId, allowance),
        freeMonthlyCostKey(userId, bucket),
      ],
      [costPoints, weeklyLedgerExpireAt(allowance), ttlMs],
    );
    return;
  }
  await redis.eval(
    RECORD_FREE_MONTHLY_COST_SCRIPT,
    [freeMonthlyCostKey(userId, bucket)],
    [costPoints, ttlMs],
  );
}

/**
 * Atomically record a free child's cumulative cost in the shared pool. With
 * the parent's weekly window, `usedPoints` is that week's total and the
 * monthly ledger is updated as a shadow in the same script.
 */
export async function recordFreeMonthlySubagentCost(
  quotaSubject: string,
  triggerRunId: string,
  cumulativeCostDollars: number,
  freeLimits?: FreeLimitPolicy,
  allowance?: FreeAllowancePolicy,
): Promise<{ usedPoints: number; limitPoints: number }> {
  const limitPoints = dollarsToPoints(
    getFreeMonthlyCostLimitDollars(freeLimits),
  );
  const redis = createRedisClient();
  if (!redis) {
    if (process.env.NODE_ENV !== "production") {
      return { usedPoints: 0, limitPoints };
    }
    throw new ChatSDKError(
      "rate_limit:chat",
      "Rate limiting service is not configured",
    );
  }

  const { bucket, ttlMs } = getCurrentUtcMonthWindow();
  const weekly = freeLimits ? undefined : allowance;
  const runKey = `free_monthly_subagent_cost:${quotaSubject}:${triggerRunId}`;
  const result = weekly
    ? await redis.eval(
        RECORD_FREE_WEEKLY_SUBAGENT_COST_SCRIPT,
        [
          freeWeeklyCostKey(quotaSubject, weekly),
          freeMonthlyCostKey(quotaSubject, bucket),
          runKey,
        ],
        [
          dollarsToPoints(cumulativeCostDollars),
          weeklyLedgerExpireAt(weekly),
          ttlMs,
          SUBAGENT_COST_RECORD_TTL_MS,
        ],
      )
    : await redis.eval(
        RECORD_FREE_SUBAGENT_COST_SCRIPT,
        [freeMonthlyCostKey(quotaSubject, bucket), runKey],
        [
          dollarsToPoints(cumulativeCostDollars),
          ttlMs,
          SUBAGENT_COST_RECORD_TTL_MS,
        ],
      );
  const usedPoints = Number(result);
  if (!Number.isSafeInteger(usedPoints) || usedPoints < 0) {
    throw new Error("Free subagent cost accounting returned an invalid total");
  }
  return { usedPoints, limitPoints };
}

export type FreeAllowanceSubjectOwner = {
  userId: string;
  variant: "control" | "test";
  anchorMs: number;
};

// Colon-separated rather than JSON so the Upstash client returns it verbatim.
const encodeSubjectOwner = (owner: FreeAllowanceSubjectOwner) =>
  `${owner.variant}:${owner.anchorMs}:${owner.userId}`;

const decodeSubjectOwner = (
  value: unknown,
): FreeAllowanceSubjectOwner | null => {
  if (typeof value !== "string") return null;
  const match = /^(control|test):(\d{1,16}):(.+)$/.exec(value);
  if (!match) return null;
  const anchorMs = Number(match[2]);
  if (!Number.isSafeInteger(anchorMs) || anchorMs <= 0) return null;
  return {
    variant: match[1] as FreeAllowanceSubjectOwner["variant"],
    anchorMs,
    userId: match[3],
  };
};

/**
 * Return the arm a quota subject is enrolled in, recording `candidate` as its
 * owner when the subject has none. Null means the subject is not enrolled, or
 * ownership cannot be confirmed in production.
 */
export async function claimFreeAllowanceSubjectOwner(
  quotaSubject: string,
  candidate: FreeAllowanceSubjectOwner | null,
): Promise<FreeAllowanceSubjectOwner | null> {
  const redis = createRedisClient();
  if (!redis) return process.env.NODE_ENV !== "production" ? candidate : null;
  const result = await redis.eval(
    CLAIM_FREE_ALLOWANCE_SUBJECT_SCRIPT,
    [freeWeeklySubjectOwnerKey(quotaSubject)],
    [
      candidate ? encodeSubjectOwner(candidate) : "",
      WEEKLY_SUBJECT_OWNER_TTL_MS,
    ],
  );
  return decodeSubjectOwner(result);
}
