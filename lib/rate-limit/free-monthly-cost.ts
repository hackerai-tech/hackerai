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
  FREE_CAPPED_REFILL_AFTER_MS,
  FREE_INTRO_ALLOWANCE_MS,
  describeFreeAllowanceUsage,
  freeIntroAllowanceMultiplier,
  isWithinFreeIntroAllowance,
  type FreeAllowancePeriod,
  type FreeAllowancePolicy,
  type FreeIntroAllowancePolicy,
  type FreeWeeklyAllowancePolicy,
} from "./free-allowance-period";

// A flag outage can make a monthly writer the first to create a bucket.
// Preserve that bucket until the enrolled owner's last possible recheck,
// even when no more requests arrive before the calendar rolls over.
const MONTHLY_EXPIRY_LUA = `
local function setMonthExpiry(key, ownerKey, resetMs, keepThroughMs)
  local owner = redis.call("GET", ownerKey)
  local anchor = owner and tonumber(string.match(owner, "^test:(%d+):") or "")
  if anchor then
    resetMs = math.max(resetMs, anchor + keepThroughMs)
  end
  redis.call("PEXPIREAT", key, resetMs)
end
`;

const RECORD_FREE_MONTHLY_COST_SCRIPT = `${MONTHLY_EXPIRY_LUA}
local key = KEYS[1]
local points = tonumber(ARGV[1])
local resetMs = tonumber(ARGV[2])

if points <= 0 then
  return tonumber(redis.call("GET", key) or "0")
end

local nextUsed = redis.call("INCRBY", key, points)
if nextUsed == points then
  setMonthExpiry(key, KEYS[2], resetMs, tonumber(ARGV[3]))
end

return nextUsed
`;

// A child can settle during every model step and again during finalization.
// Keep its cumulative total in Redis so retries only add the new cost, even
// when the response to an earlier write was lost or the month changes.
const RECORD_FREE_SUBAGENT_COST_SCRIPT = `${MONTHLY_EXPIRY_LUA}
local costKey = KEYS[1]
local runKey = KEYS[2]
local cumulativePoints = tonumber(ARGV[1])
local resetMs = tonumber(ARGV[2])
local runTtlMs = tonumber(ARGV[3])
local recordedPoints = tonumber(redis.call("GET", runKey) or "0")
local delta = math.max(0, cumulativePoints - recordedPoints)

if delta > 0 then
  redis.call("SET", runKey, cumulativePoints, "PX", runTtlMs)
  local usedPoints = redis.call("INCRBY", costKey, delta)
  if usedPoints == delta then
    setMonthExpiry(costKey, KEYS[3], resetMs, tonumber(ARGV[4]))
  end
  return usedPoints
end

return tonumber(redis.call("GET", costKey) or "0")
`;

// Legacy weekly arm: one atomic write charges the frozen weekly window and the
// UTC monthly ledger every other policy reads.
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
  local monthlyUsed = redis.call("INCRBY", monthlyKey, delta)
  if monthlyUsed == delta then
    redis.call("PEXPIRE", monthlyKey, monthlyTtlMs)
  end
  local weeklyUsed = redis.call("INCRBY", weeklyKey, delta)
  redis.call("PEXPIREAT", weeklyKey, weeklyExpireAtMs)
  return weeklyUsed
end

return tonumber(redis.call("GET", weeklyKey) or "0")
`;

// Never shortens an expiry. ARGV-supplied "now" avoids relying on TIME inside
// scripts; the expiry targets are days away, so clock skew is irrelevant.
const EXTEND_EXPIRY_LUA = `
local function extendTo(key, expireAtMs, nowMs)
  local ttl = redis.call("PTTL", key)
  if ttl == -2 then
    return
  end
  if ttl == -1 or nowMs + ttl < expireAtMs then
    redis.call("PEXPIREAT", key, expireAtMs)
  end
end
`;

// Capped-refill arm: spend goes to the same calendar-month bucket every other
// policy (flag off, fallbacks, older workers) writes, kept readable for the
// whole intro.
const RECORD_FREE_INTRO_COST_SCRIPT = `${EXTEND_EXPIRY_LUA}
local key = KEYS[1]
local points = tonumber(ARGV[1])
local expireAtMs = tonumber(ARGV[2])
local nowMs = tonumber(ARGV[3])

if points <= 0 then
  return tonumber(redis.call("GET", key) or "0")
end

local nextUsed = redis.call("INCRBY", key, points)
extendTo(key, expireAtMs, nowMs)
return nextUsed
`;

// KEYS[1] is the current month, KEYS[2] the run checkpoint shared with the
// monthly and weekly child scripts, and KEYS[3..] the earlier months of the
// intro. Returns the cumulative intro spend, summed in the same script.
const RECORD_FREE_INTRO_SUBAGENT_COST_SCRIPT = `${EXTEND_EXPIRY_LUA}
local costKey = KEYS[1]
local runKey = KEYS[2]
local cumulativePoints = tonumber(ARGV[1])
local expireAtMs = tonumber(ARGV[2])
local runTtlMs = tonumber(ARGV[3])
local nowMs = tonumber(ARGV[4])
local recordedPoints = tonumber(redis.call("GET", runKey) or "0")
local delta = math.max(0, cumulativePoints - recordedPoints)

if delta > 0 then
  redis.call("SET", runKey, cumulativePoints, "PX", runTtlMs)
  redis.call("INCRBY", costKey, delta)
  extendTo(costKey, expireAtMs, nowMs)
end

local total = tonumber(redis.call("GET", costKey) or "0")
for i = 3, #KEYS do
  total = total + tonumber(redis.call("GET", KEYS[i]) or "0")
end
return total
`;

const EXTEND_FREE_INTRO_LEDGER_SCRIPT = `${EXTEND_EXPIRY_LUA}
local expireAtMs = tonumber(ARGV[1])
local nowMs = tonumber(ARGV[2])
for i = 1, #KEYS do
  extendTo(KEYS[i], expireAtMs, nowMs)
end
return #KEYS
`;

// The first enrolled account to use a quota subject records the arm and
// anchor every account sharing that subject follows: canonical Gmail aliases
// and a recreated account with the same email share one ledger in one arm and
// cannot anchor a fresh intro. An empty candidate only reads the record. A
// subject enrolled in the replaced weekly experiment (KEYS[2]) never joins.
const CLAIM_FREE_ALLOWANCE_SUBJECT_SCRIPT = `
local owner = redis.call("GET", KEYS[1])
if owner then
  redis.call("PEXPIRE", KEYS[1], tonumber(ARGV[2]))
  return owner
end
if ARGV[1] == "" or redis.call("EXISTS", KEYS[2]) == 1 then
  return false
end
redis.call("SET", KEYS[1], ARGV[1], "PX", tonumber(ARGV[2]))
return ARGV[1]
`;

const SUBAGENT_COST_RECORD_TTL_MS = 32 * 24 * 60 * 60 * 1000;
// Outlives the 30-day intro plus the readout even for an idle subject, so a
// returning account keeps its arm. Refreshed on use; flag removal (cleanup)
// stops all reads, and QA subject cleanup deletes it with the other keys.
const SUBJECT_OWNER_TTL_MS = 180 * 24 * 60 * 60 * 1000;
// A run frozen in the intro can still check and settle for a week after day
// 30, so every month bucket of the intro stays readable until then.
const FREE_INTRO_LEDGER_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export interface FreeMonthlyCostSnapshot {
  capReasonOnExhaustion?: import("@/lib/limit-pressure").LimitCapReason;
  budgetPeriod?: "daily" | "monthly";
  /**
   * Set for an experiment policy; the monthly* fields then describe it: the
   * legacy week, or the cumulative capped-refill allowance since signup.
   */
  allowancePeriod?: FreeAllowancePeriod;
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

const utcMonthBucket = (ms: number): string => {
  const date = new Date(ms);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;
};

const nextUtcMonthStart = (ms: number): number => {
  const date = new Date(ms);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1);
};

const getCurrentUtcMonthWindow = (nowMs = Date.now()) => {
  const reset = nextUtcMonthStart(nowMs);
  return {
    bucket: utcMonthBucket(nowMs),
    reset,
    ttlMs: Math.max(1, reset - nowMs),
  };
};

const freeMonthlyCostKey = (userId: string, bucket: string) =>
  `free_monthly_cost:${userId}:${bucket}`;

const freeWeeklyCostKey = (
  subject: string,
  allowance: FreeWeeklyAllowancePolicy,
) => `free_weekly_cost:v1:${subject}:${allowance.windowStartMs}`;

const freeAllowanceSubjectOwnerKey = (subject: string) =>
  `free_capped_refill_owner:v1:${subject}`;

const legacyWeeklySubjectOwnerKey = (subject: string) =>
  `free_weekly_allowance_owner:v1:${subject}`;

const freeSubagentRunKey = (subject: string, triggerRunId: string) =>
  `free_monthly_subagent_cost:${subject}:${triggerRunId}`;

// A run may settle after its week resets; keep that week's ledger readable.
const weeklyLedgerExpireAt = (allowance: FreeWeeklyAllowancePolicy) =>
  allowance.resetMs + FREE_ALLOWANCE_WEEK_MS;

const introLedgerExpireAt = (anchorMs: number) =>
  anchorMs + FREE_INTRO_ALLOWANCE_MS + FREE_INTRO_LEDGER_GRACE_MS;

/**
 * The calendar months from the signup month through `nowMs`. Within the
 * ledger's lifetime (37 days) that is at most three, February included.
 */
const introBuckets = (anchorMs: number, nowMs: number): string[] => {
  // Bound work even if a queued payload contains a future or corrupt anchor.
  const buckets: string[] = [];
  for (
    let cursor = Math.min(anchorMs, nowMs);
    cursor <= nowMs && buckets.length < 3;
    cursor = nextUtcMonthStart(cursor)
  ) {
    buckets.push(utcMonthBucket(cursor));
  }
  return buckets;
};

const isIntroPolicy = (
  allowance: FreeAllowancePolicy | undefined,
): allowance is FreeIntroAllowancePolicy =>
  allowance?.period === "refill" || allowance?.period === "intro";

/**
 * When the subject next gets more free usage, assuming no further spend: the
 * refill on day seven if it still adds room, otherwise the switch to the
 * monthly allowance on day 30, or the following month when that month's
 * shared spend already exhausts it.
 */
const freeIntroResetMs = (
  policy: FreeIntroAllowancePolicy,
  usedPoints: number,
  monthlyLimitPoints: number,
  usageByBucket: ReadonlyMap<string, number>,
  nowMs: number,
): number => {
  const refillMs = policy.anchorMs + FREE_CAPPED_REFILL_AFTER_MS;
  if (
    policy.period === "refill" &&
    nowMs < refillMs &&
    usedPoints < monthlyLimitPoints * freeIntroAllowanceMultiplier("intro")
  ) {
    return refillMs;
  }
  const monthlyFromMs = Math.max(
    policy.anchorMs + FREE_INTRO_ALLOWANCE_MS,
    nowMs,
  );
  const usedThatMonth = usageByBucket.get(utcMonthBucket(monthlyFromMs)) ?? 0;
  return usedThatMonth < monthlyLimitPoints
    ? monthlyFromMs
    : nextUtcMonthStart(monthlyFromMs);
};

const getLimitMessage = (
  reset: number,
  period: FreeAllowancePeriod | undefined,
) => {
  const date = new Date(reset).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  if (period === "refill" || period === "intro") {
    const next =
      period === "refill"
        ? "Your one-time refill arrives"
        : "Monthly usage is available";
    return `You've used your free allowance. ${next} on ${date} (UTC). Upgrade for higher limits.`;
  }
  return `You've used your ${describeFreeAllowanceUsage(period)} usage. Free usage resets on ${date}. Upgrade for higher limits and more features.`;
};

const readPoints = (value: unknown): number => {
  const points = Number(value ?? 0);
  if (!Number.isSafeInteger(points) || points < 0) {
    throw new Error("Invalid free allowance balance");
  }
  return points;
};

/**
 * Enforce the free cost cap for a quota subject: the UTC calendar month, the
 * frozen capped-refill stage, or a legacy run's frozen weekly window. A
 * restricted policy always keeps the monthly allowance.
 */
export async function checkFreeMonthlyCostLimit(
  quotaSubject: string,
  freeLimits?: FreeLimitPolicy,
  allowance?: FreeAllowancePolicy,
): Promise<FreeMonthlyCostSnapshot> {
  const nowMs = Date.now();
  const monthlyLimitPoints = dollarsToPoints(
    getFreeMonthlyCostLimitDollars(freeLimits),
  );
  const policy = freeLimits ? undefined : allowance;
  const intro = isIntroPolicy(policy) ? policy : undefined;
  const weekly = policy?.period === "weekly" ? policy : undefined;
  const limitPoints = intro
    ? monthlyLimitPoints * freeIntroAllowanceMultiplier(intro.period)
    : monthlyLimitPoints;
  const { bucket, reset: monthReset } = getCurrentUtcMonthWindow(nowMs);
  const periodFields = policy ? { allowancePeriod: policy.period } : {};
  const redis = createRedisClient();

  if (!redis) {
    if (process.env.NODE_ENV !== "production") {
      return {
        monthlyLimitPoints: limitPoints,
        monthlyRemainingAtStart: limitPoints,
        monthlyResetTime: new Date(
          intro
            ? freeIntroResetMs(intro, 0, monthlyLimitPoints, new Map(), nowMs)
            : (weekly?.resetMs ?? monthReset),
        ),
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

  let usedPoints: number;
  let reset: number;
  if (intro) {
    // A frozen run past the intro ledger's lifetime would read expired
    // months as zero, so it fails closed instead.
    const expired = nowMs >= introLedgerExpireAt(intro.anchorMs);
    const buckets = expired ? [bucket] : introBuckets(intro.anchorMs, nowMs);
    const values = await Promise.all(
      buckets.map((month) =>
        redis.get(freeMonthlyCostKey(quotaSubject, month)),
      ),
    );
    const usageByBucket = new Map(
      buckets.map((month, index) => [month, readPoints(values[index])]),
    );
    usedPoints = expired
      ? limitPoints
      : [...usageByBucket.values()].reduce((sum, points) => sum + points, 0);
    reset = freeIntroResetMs(
      intro,
      usedPoints,
      monthlyLimitPoints,
      usageByBucket,
      nowMs,
    );
  } else if (weekly) {
    // A run's frozen week stays readable for one week after its reset. A run
    // still alive past that would read an expired ledger as zero, so it fails
    // closed rather than admitting spend beyond the weekly cap.
    usedPoints =
      nowMs >= weeklyLedgerExpireAt(weekly)
        ? limitPoints
        : readPoints(await redis.get(freeWeeklyCostKey(quotaSubject, weekly)));
    reset = weekly.resetMs;
  } else {
    usedPoints = readPoints(
      await redis.get(freeMonthlyCostKey(quotaSubject, bucket)),
    );
    reset = monthReset;
  }
  const remainingPoints = Math.max(0, limitPoints - usedPoints);

  if (remainingPoints <= 0) {
    // A shared subject can have spent the entire intro before day seven.
    // In that case the next available balance is monthly, not a refill.
    const period =
      intro && reset !== intro.anchorMs + FREE_CAPPED_REFILL_AFTER_MS
        ? "intro"
        : policy?.period;
    // The cap reason keeps its existing name for CTA and telemetry consumers.
    throw new ChatSDKError("rate_limit:chat", getLimitMessage(reset, period), {
      resetTimestamp: reset,
      subscription: "free",
      capReason: "free_monthly_exhausted",
      ...(period ? { allowancePeriod: period } : {}),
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

  const nowMs = Date.now();
  const { bucket, reset, ttlMs } = getCurrentUtcMonthWindow(nowMs);
  const monthlyKey = freeMonthlyCostKey(userId, bucket);
  // Without an allowance (flag off, or a flag outage for an enrolled subject)
  // spend lands in the same month bucket; the capped refill reads it, while
  // a legacy weekly window does not, so an outage there can add at most one
  // monthly allowance of overrun.
  if (isIntroPolicy(allowance)) {
    await redis.eval(
      RECORD_FREE_INTRO_COST_SCRIPT,
      [monthlyKey],
      [
        costPoints,
        Math.max(reset, introLedgerExpireAt(allowance.anchorMs)),
        nowMs,
      ],
    );
    return;
  }
  if (allowance) {
    await redis.eval(
      RECORD_FREE_WEEKLY_COST_SCRIPT,
      [freeWeeklyCostKey(userId, allowance), monthlyKey],
      [costPoints, weeklyLedgerExpireAt(allowance), ttlMs],
    );
    return;
  }
  await redis.eval(
    RECORD_FREE_MONTHLY_COST_SCRIPT,
    [monthlyKey, freeAllowanceSubjectOwnerKey(userId)],
    [costPoints, reset, FREE_INTRO_ALLOWANCE_MS + FREE_INTRO_LEDGER_GRACE_MS],
  );
}

/**
 * Atomically record a free child's cumulative cost in the shared pool and
 * return the total its parent's frozen policy limits: the month, the
 * cumulative capped-refill spend since signup, or a legacy week.
 */
export async function recordFreeMonthlySubagentCost(
  quotaSubject: string,
  triggerRunId: string,
  cumulativeCostDollars: number,
  freeLimits?: FreeLimitPolicy,
  allowance?: FreeAllowancePolicy,
): Promise<{ usedPoints: number; limitPoints: number }> {
  const monthlyLimitPoints = dollarsToPoints(
    getFreeMonthlyCostLimitDollars(freeLimits),
  );
  const policy = freeLimits ? undefined : allowance;
  const intro = isIntroPolicy(policy) ? policy : undefined;
  const weekly = policy?.period === "weekly" ? policy : undefined;
  const limitPoints = intro
    ? monthlyLimitPoints * freeIntroAllowanceMultiplier(intro.period)
    : monthlyLimitPoints;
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

  const nowMs = Date.now();
  const { bucket, reset, ttlMs } = getCurrentUtcMonthWindow(nowMs);
  const monthlyKey = freeMonthlyCostKey(quotaSubject, bucket);
  const runKey = freeSubagentRunKey(quotaSubject, triggerRunId);
  const cumulativePoints = dollarsToPoints(cumulativeCostDollars);
  let result: unknown;
  let introExpired = false;
  if (intro) {
    introExpired = nowMs >= introLedgerExpireAt(intro.anchorMs);
    const earlierBuckets = introExpired
      ? []
      : introBuckets(intro.anchorMs, nowMs).filter((month) => month !== bucket);
    result = await redis.eval(
      RECORD_FREE_INTRO_SUBAGENT_COST_SCRIPT,
      [
        monthlyKey,
        runKey,
        ...earlierBuckets.map((month) =>
          freeMonthlyCostKey(quotaSubject, month),
        ),
      ],
      [
        cumulativePoints,
        Math.max(reset, introLedgerExpireAt(intro.anchorMs)),
        SUBAGENT_COST_RECORD_TTL_MS,
        nowMs,
      ],
    );
  } else if (weekly) {
    result = await redis.eval(
      RECORD_FREE_WEEKLY_SUBAGENT_COST_SCRIPT,
      [freeWeeklyCostKey(quotaSubject, weekly), monthlyKey, runKey],
      [
        cumulativePoints,
        weeklyLedgerExpireAt(weekly),
        ttlMs,
        SUBAGENT_COST_RECORD_TTL_MS,
      ],
    );
  } else {
    result = await redis.eval(
      RECORD_FREE_SUBAGENT_COST_SCRIPT,
      [monthlyKey, runKey, freeAllowanceSubjectOwnerKey(quotaSubject)],
      [
        cumulativePoints,
        reset,
        SUBAGENT_COST_RECORD_TTL_MS,
        FREE_INTRO_ALLOWANCE_MS + FREE_INTRO_LEDGER_GRACE_MS,
      ],
    );
  }
  const usedPoints = Number(result);
  if (!Number.isSafeInteger(usedPoints) || usedPoints < 0) {
    throw new Error("Free subagent cost accounting returned an invalid total");
  }
  // Recorded either way; a frozen run past the intro ledger stops here.
  return {
    usedPoints: introExpired ? Math.max(usedPoints, limitPoints) : usedPoints,
    limitPoints,
  };
}

/**
 * Keep every month bucket since signup readable through the intro, including
 * spend recorded before enrollment by a shared account or a monthly-path
 * fallback. Run on each capped-refill resolution, so a bucket created later
 * with a month-end expiry (flag outage, an older worker) is extended too.
 */
export async function extendFreeIntroLedger(
  quotaSubject: string,
  anchorMs: number,
): Promise<void> {
  const nowMs = Date.now();
  if (!isWithinFreeIntroAllowance(anchorMs, nowMs)) return;
  const redis = createRedisClient();
  if (!redis) return;
  await redis.eval(
    EXTEND_FREE_INTRO_LEDGER_SCRIPT,
    introBuckets(anchorMs, nowMs).map((month) =>
      freeMonthlyCostKey(quotaSubject, month),
    ),
    [introLedgerExpireAt(anchorMs), nowMs],
  );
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
 * Return the capped-refill arm a quota subject is enrolled in, recording
 * `candidate` as its owner when the subject has none. Null means the subject
 * is not enrolled (including any subject enrolled in the replaced weekly
 * experiment), or ownership cannot be confirmed in production.
 */
export async function claimFreeAllowanceSubjectOwner(
  quotaSubject: string,
  candidate: FreeAllowanceSubjectOwner | null,
): Promise<FreeAllowanceSubjectOwner | null> {
  const redis = createRedisClient();
  if (!redis) return process.env.NODE_ENV !== "production" ? candidate : null;
  const result = await redis.eval(
    CLAIM_FREE_ALLOWANCE_SUBJECT_SCRIPT,
    [
      freeAllowanceSubjectOwnerKey(quotaSubject),
      legacyWeeklySubjectOwnerKey(quotaSubject),
    ],
    [candidate ? encodeSubjectOwner(candidate) : "", SUBJECT_OWNER_TTL_MS],
  );
  return decodeSubjectOwner(result);
}
