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
  freeAllowanceDisplayPeriod,
  freeIntroAllowanceMultiplier,
  getFreeIntroAllowancePolicy,
  isWithinFreeIntroAllowance,
  type FreeAllowancePeriod,
  type FreeAllowancePolicy,
  type FreeIntroAllowancePolicy,
  type FreeRecurringWeeklyAllowancePolicy,
  type FreeWeeklyAllowancePolicy,
} from "./free-allowance-period";

// Raise a key's absolute expiry to at least `expireAtMs`, comparing Redis's
// own PEXPIRETIME so a later expiry set by another writer is never shortened.
// A key without one (just created by INCRBY) always gets an expiry; a missing
// key is left alone.
const RETAIN_UNTIL_LUA = `
local function retainUntil(key, expireAtMs)
  local current = redis.call("PEXPIRETIME", key)
  if current == -1 or (current >= 0 and current < expireAtMs) then
    redis.call("PEXPIREAT", key, expireAtMs)
  end
end
`;

// The recurring weekly ledger is one hash per quota subject (see
// claimFreeRecurringWeeklyOwner): owner, anchor, the enrollment seed, and one
// "w:<windowStartMs>" spend field per 168-hour window. Every Free writer
// charges it, whatever policy its request or run froze, once the subject has
// a record: a window then always holds the subject's real spend, so turning
// the flag on, off or on again, a fallback to monthly, an alias or an older
// frozen run can never reopen it. A frozen weekly run passes its own window;
// any other policy charges the window containing nowMs. Fields more than two
// windows old are pruned when a new window starts; a run frozen in one of
// them already fails closed (see checkFreeMonthlyCostLimit).
const RECURRING_WEEKLY_LUA = `${RETAIN_UNTIL_LUA}
local RECURRING_WEEK_MS = ${FREE_ALLOWANCE_WEEK_MS}
local function recurringWindowStart(anchor, nowMs)
  if nowMs <= anchor then
    return anchor
  end
  return anchor + math.floor((nowMs - anchor) / RECURRING_WEEK_MS) * RECURRING_WEEK_MS
end
local function recurringField(windowStart)
  return "w:" .. string.format("%.0f", windowStart)
end
local function readRecurringPoints(value)
  if not value then
    return 0
  end
  local points = tonumber(value)
  if not points or points < 0 or points ~= math.floor(points) then
    error("Invalid free allowance balance")
  end
  return points
end
local function chargeRecurringWeekly(key, points, nowMs, frozenWindowStart, retainMs)
  if points <= 0 then
    return
  end
  local anchor = tonumber(redis.call("HGET", key, "anchor"))
  if not anchor then
    return
  end
  local current = recurringWindowStart(anchor, nowMs)
  local windowStart = tonumber(frozenWindowStart) or current
  if redis.call("HINCRBY", key, recurringField(windowStart), points) == points then
    local cutoff = current - 2 * RECURRING_WEEK_MS
    for _, name in ipairs(redis.call("HKEYS", key)) do
      -- Upstash returns zero values for a non-match. Only convert window fields.
      local start = string.match(name, "^w:(%d+)$")
      if start and tonumber(start) < cutoff then
        redis.call("HDEL", key, name)
      end
    end
  end
  retainUntil(key, nowMs + retainMs)
end
-- Spend and limit of one window, on the display scale: the enrollment
-- window's limit is the larger of the base allowance and the seed. Nil when
-- the record is gone or belongs to another anchor.
local function recurringWeeklyUsage(key, anchorMs, windowStart, baseLimit)
  local values = redis.call("HMGET", key, "anchor", "seed_window", "seed_limit", recurringField(windowStart))
  if tonumber(values[1]) ~= anchorMs or not tonumber(values[2]) or windowStart < tonumber(values[2]) then
    return nil
  end
  local used = readRecurringPoints(values[4])
  if tonumber(values[2]) == windowStart then
    local seed = readRecurringPoints(values[3])
    local limit = math.max(baseLimit, seed)
    return limit - seed + used, limit
  end
  return used, baseLimit
end
`;

// Every parent settlement: the current month bucket, retained (see
// monthRetainUntil), and the subject's recurring weekly window if it has
// one. ARGV[4] is a frozen recurring weekly window, empty for other policies.
const RECORD_FREE_MONTHLY_COST_SCRIPT = `${RECURRING_WEEKLY_LUA}
local key = KEYS[1]
local points = tonumber(ARGV[1])

if points <= 0 then
  return tonumber(redis.call("GET", key) or "0")
end

local nextUsed = redis.call("INCRBY", key, points)
retainUntil(key, tonumber(ARGV[2]))
chargeRecurringWeekly(KEYS[2], points, tonumber(ARGV[3]), ARGV[4], tonumber(ARGV[5]))
return nextUsed
`;

// A child can settle during every model step and again during finalization.
// Keep its cumulative total in Redis so retries only add the new cost, even
// when the response to an earlier write was lost or the month changes.
// KEYS[1] is the current month, KEYS[2] the run checkpoint (shared by every
// child script), KEYS[3] the subject's recurring weekly record and KEYS[4..]
// the earlier months of a capped-refill intro, none for the monthly policy.
// Returns the total the parent's policy limits, summed in the same script.
const RECORD_FREE_SUBAGENT_COST_SCRIPT = `${RECURRING_WEEKLY_LUA}
local costKey = KEYS[1]
local runKey = KEYS[2]
local cumulativePoints = tonumber(ARGV[1])
local runTtlMs = tonumber(ARGV[3])
local recordedPoints = tonumber(redis.call("GET", runKey) or "0")
local delta = math.max(0, cumulativePoints - recordedPoints)

if delta > 0 then
  redis.call("SET", runKey, cumulativePoints, "PX", runTtlMs)
  redis.call("INCRBY", costKey, delta)
  retainUntil(costKey, tonumber(ARGV[2]))
  chargeRecurringWeekly(KEYS[3], delta, tonumber(ARGV[4]), "", tonumber(ARGV[5]))
end

local total = tonumber(redis.call("GET", costKey) or "0")
for i = 4, #KEYS do
  total = total + tonumber(redis.call("GET", KEYS[i]) or "0")
end
return total
`;

// A recurring weekly child: the same checkpoint, month bucket and weekly
// charge, returning {used, limit} of its parent's frozen window, or a spent
// window if the record no longer matches the run's anchor.
const RECORD_FREE_RECURRING_WEEKLY_SUBAGENT_COST_SCRIPT = `${RECURRING_WEEKLY_LUA}
local costKey = KEYS[1]
local runKey = KEYS[2]
local weeklyKey = KEYS[3]
local cumulativePoints = tonumber(ARGV[1])
local runTtlMs = tonumber(ARGV[3])
local nowMs = tonumber(ARGV[4])
local windowStart = tonumber(ARGV[6])
local baseLimit = tonumber(ARGV[8])
local recordedPoints = tonumber(redis.call("GET", runKey) or "0")
local delta = math.max(0, cumulativePoints - recordedPoints)

if delta > 0 then
  redis.call("SET", runKey, cumulativePoints, "PX", runTtlMs)
  redis.call("INCRBY", costKey, delta)
  retainUntil(costKey, tonumber(ARGV[2]))
  chargeRecurringWeekly(weeklyKey, delta, nowMs, ARGV[6], tonumber(ARGV[5]))
end

local used, limit = recurringWeeklyUsage(weeklyKey, tonumber(ARGV[7]), windowStart, baseLimit)
if not used then
  return {baseLimit, baseLimit}
end
return {used, limit}
`;

const READ_FREE_RECURRING_WEEKLY_SCRIPT = `${RECURRING_WEEKLY_LUA}
local used, limit = recurringWeeklyUsage(KEYS[1], tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]))
if not used then
  return {-1, tonumber(ARGV[3])}
end
return {used, limit}
`;

// Legacy weekly arm: one atomic write charges the frozen weekly window and the
// UTC monthly ledger every other policy reads.
const RECORD_FREE_WEEKLY_COST_SCRIPT = `${RECURRING_WEEKLY_LUA}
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
chargeRecurringWeekly(KEYS[3], points, tonumber(ARGV[4]), "", tonumber(ARGV[5]))

return weeklyUsed
`;

// Same cumulative checkpoint as the monthly child script, shared run key
// included, so retries and lost responses add only the new cost to both.
const RECORD_FREE_WEEKLY_SUBAGENT_COST_SCRIPT = `${RECURRING_WEEKLY_LUA}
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
  chargeRecurringWeekly(KEYS[4], delta, tonumber(ARGV[5]), "", tonumber(ARGV[6]))
  return weeklyUsed
end

return tonumber(redis.call("GET", weeklyKey) or "0")
`;

// Re-extends buckets that an older worker's month-end PEXPIRE shortened.
const EXTEND_FREE_INTRO_LEDGER_SCRIPT = `${RETAIN_UNTIL_LUA}
local expireAtMs = tonumber(ARGV[1])
for i = 1, #KEYS do
  retainUntil(KEYS[i], expireAtMs)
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

// The recurring weekly owner and enrollment seed. Once a subject has one it
// is never replaced while it lives: aliases, recreated accounts, staggered
// rollout and flag toggles all follow it, and it is seeded only here. The
// owner is the subject's existing capped-refill or legacy weekly owner if
// either is recorded, otherwise the requesting account. ARGV[1] is that
// expected owner as "anchorMs:userId"; empty only reads. A mismatch with the
// recorded seed owner writes nothing and returns that owner, whose own flag
// must then decide. The seed is the previous policy's remaining allowance at
// enrollment. Only a stored capped test uses ARGV[5] and the earlier
// months in KEYS[5..]. Everyone else uses ARGV[3] and KEYS[4]. The
// enrollment window then allows exactly that, so neither a first claim nor
// a later alias or recreation grants a fresh allowance before the next
// signup-aligned boundary.
const CLAIM_FREE_RECURRING_WEEKLY_SCRIPT = `${RECURRING_WEEKLY_LUA}
local function seedOwner(value)
  if not value then
    return nil
  end
  local anchor, userId = string.match(value, "^%a+:(%d+):(.+)$")
  if not anchor then
    return nil
  end
  return anchor .. ":" .. userId
end
local nowMs = tonumber(ARGV[2])
local retainMs = tonumber(ARGV[4])
local anchor = redis.call("HGET", KEYS[1], "anchor")
if anchor then
  retainUntil(KEYS[1], nowMs + retainMs)
  return "owner:" .. anchor .. ":" .. (redis.call("HGET", KEYS[1], "owner") or "")
end
local capped = redis.call("GET", KEYS[2])
local seed = seedOwner(capped) or seedOwner(redis.call("GET", KEYS[3]))
if ARGV[1] == "" or (seed and seed ~= ARGV[1]) then
  if seed then
    return "seed:" .. seed
  end
  return "none"
end
local candidateAnchor, candidateUser = string.match(ARGV[1], "^(%d+):(.+)$")
if not candidateAnchor then
  return "none"
end
local hasRefill = capped == "test:" .. ARGV[1]
local limit = tonumber(hasRefill and ARGV[5] or ARGV[3])
local used = 0
for i = 4, (hasRefill and #KEYS or 4) do
  used = used + readRecurringPoints(redis.call("GET", KEYS[i]))
end
local windowStart = recurringWindowStart(tonumber(candidateAnchor), nowMs)
redis.call("HSET", KEYS[1],
  "owner", candidateUser,
  "anchor", candidateAnchor,
  "enrolled_at", string.format("%.0f", nowMs),
  "seed_window", string.format("%.0f", windowStart),
  "seed_limit", string.format("%.0f", math.max(0, limit - used)))
retainUntil(KEYS[1], nowMs + retainMs)
return "claimed:" .. candidateAnchor .. ":" .. candidateUser
`;

// Outlives the 30-day intro plus the readout even for an idle subject, so a
// returning account keeps its arm. Refreshed on use; flag removal (cleanup)
// stops all reads, and QA subject cleanup deletes it with the other keys.
const SUBJECT_OWNER_TTL_MS = 180 * 24 * 60 * 60 * 1000;
// A run frozen in the intro can still check and settle for a week after day
// 30, so every month bucket of the intro stays readable until then.
const FREE_INTRO_LEDGER_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
const FREE_INTRO_LEDGER_LIFETIME_MS =
  FREE_INTRO_ALLOWANCE_MS + FREE_INTRO_LEDGER_GRACE_MS;
// A child's cumulative checkpoint lasts as long as any intro that can still
// read its months, so a late replay (day 33 of a frozen run) cannot expire
// the checkpoint and charge earlier costs again. Renewed on every delta.
const SUBAGENT_COST_RECORD_TTL_MS = FREE_INTRO_LEDGER_LIFETIME_MS;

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

const freeRecurringWeeklyKey = (subject: string) =>
  `free_recurring_weekly:v1:${subject}`;

const freeSubagentRunKey = (subject: string, triggerRunId: string) =>
  `free_monthly_subagent_cost:${subject}:${triggerRunId}`;

// A run may settle after its week resets; keep that week's ledger readable.
const weeklyLedgerExpireAt = (allowance: FreeWeeklyAllowancePolicy) =>
  allowance.resetMs + FREE_ALLOWANCE_WEEK_MS;

const introLedgerExpireAt = (anchorMs: number) =>
  anchorMs + FREE_INTRO_LEDGER_LIFETIME_MS;

/**
 * Every monthly-path and capped-refill write keeps its month bucket until 37
 * days after the month ends. Spend recorded before enrollment (a late signup
 * on a shared subject, or a flag outage) has no owner to look up yet, and an
 * account signing up as late as the month's last instant reads this month
 * through its intro and grace. Monthly checks still read only the current
 * month.
 */
const monthRetainUntil = (monthResetMs: number) =>
  monthResetMs + FREE_INTRO_LEDGER_LIFETIME_MS;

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

const recurringWeeklyResetMs = (policy: FreeRecurringWeeklyAllowancePolicy) =>
  policy.windowStartMs + FREE_ALLOWANCE_WEEK_MS;

/**
 * A frozen recurring weekly run reads its window until one week after its
 * reset; older window fields may have been pruned, so it fails closed.
 */
const isRecurringWeeklyWindowExpired = (
  policy: FreeRecurringWeeklyAllowancePolicy,
  nowMs: number,
) => nowMs >= recurringWeeklyResetMs(policy) + FREE_ALLOWANCE_WEEK_MS;

const parseRecurringWeeklyUsage = (
  value: unknown,
): { usedPoints: number; limitPoints: number } | null => {
  if (!Array.isArray(value) || value.length !== 2) {
    throw new Error("Invalid free weekly allowance balance");
  }
  const [used, limit] = value.map(Number);
  if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(used))
    throw new Error("Invalid free weekly allowance balance");
  // -1: the record no longer matches this policy's anchor.
  if (used === -1) return null;
  if (used < 0) throw new Error("Invalid free weekly allowance balance");
  return { usedPoints: used, limitPoints: limit };
};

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
  if (period === "weekly") {
    // A weekly reset follows the signup time of day, not UTC midnight.
    const time = new Date(reset).toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
      timeZone: "UTC",
    });
    return `You've used your free weekly usage. Free usage resets on ${date} at ${time} UTC. Upgrade for higher limits and more features.`;
  }
  if (period === "refill" || period === "intro") {
    const next =
      period === "refill"
        ? "Your one-time refill arrives"
        : "Monthly limits resume";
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
  const recurring = policy?.period === "recurring_weekly" ? policy : undefined;
  let limitPoints = intro
    ? monthlyLimitPoints * freeIntroAllowanceMultiplier(intro.period)
    : monthlyLimitPoints;
  const { bucket, reset: monthReset } = getCurrentUtcMonthWindow(nowMs);
  const displayPeriod = freeAllowanceDisplayPeriod(policy);
  const periodFields = displayPeriod ? { allowancePeriod: displayPeriod } : {};
  const redis = createRedisClient();

  if (!redis) {
    if (process.env.NODE_ENV !== "production") {
      return {
        monthlyLimitPoints: limitPoints,
        monthlyRemainingAtStart: limitPoints,
        monthlyResetTime: new Date(
          intro
            ? freeIntroResetMs(intro, 0, monthlyLimitPoints, new Map(), nowMs)
            : recurring
              ? recurringWeeklyResetMs(recurring)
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
  } else if (recurring) {
    reset = recurringWeeklyResetMs(recurring);
    const usage = isRecurringWeeklyWindowExpired(recurring, nowMs)
      ? null
      : parseRecurringWeeklyUsage(
          await redis.eval(
            READ_FREE_RECURRING_WEEKLY_SCRIPT,
            [freeRecurringWeeklyKey(quotaSubject)],
            [recurring.anchorMs, recurring.windowStartMs, monthlyLimitPoints],
          ),
        );
    // An expired window or a record that no longer matches fails closed.
    if (usage) limitPoints = usage.limitPoints;
    usedPoints = usage ? usage.usedPoints : limitPoints;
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
        : displayPeriod;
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
  const recurringKey = freeRecurringWeeklyKey(userId);
  // Monthly (flag off, or a flag outage for an enrolled subject), the capped
  // refill and the recurring weekly window charge the same month bucket the
  // same way, so any of them can fall back to monthly with every cost
  // counted. A legacy weekly window does not read it, so an outage there can
  // add at most one monthly allowance of overrun.
  if (allowance?.period === "weekly") {
    await redis.eval(
      RECORD_FREE_WEEKLY_COST_SCRIPT,
      [freeWeeklyCostKey(userId, allowance), monthlyKey, recurringKey],
      [
        costPoints,
        weeklyLedgerExpireAt(allowance),
        ttlMs,
        nowMs,
        SUBJECT_OWNER_TTL_MS,
      ],
    );
    return;
  }
  await redis.eval(
    RECORD_FREE_MONTHLY_COST_SCRIPT,
    [monthlyKey, recurringKey],
    [
      costPoints,
      monthRetainUntil(reset),
      nowMs,
      allowance?.period === "recurring_weekly" ? allowance.windowStartMs : "",
      SUBJECT_OWNER_TTL_MS,
    ],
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
  const recurring = policy?.period === "recurring_weekly" ? policy : undefined;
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
  const recurringKey = freeRecurringWeeklyKey(quotaSubject);
  const cumulativePoints = dollarsToPoints(cumulativeCostDollars);
  if (recurring) {
    const usage = parseRecurringWeeklyUsage(
      await redis.eval(
        RECORD_FREE_RECURRING_WEEKLY_SUBAGENT_COST_SCRIPT,
        [monthlyKey, runKey, recurringKey],
        [
          cumulativePoints,
          monthRetainUntil(reset),
          SUBAGENT_COST_RECORD_TTL_MS,
          nowMs,
          SUBJECT_OWNER_TTL_MS,
          recurring.windowStartMs,
          recurring.anchorMs,
          monthlyLimitPoints,
        ],
      ),
    );
    // Recorded either way; an expired window or mismatched record stops here.
    if (!usage || isRecurringWeeklyWindowExpired(recurring, nowMs)) {
      const spentLimit = usage?.limitPoints ?? monthlyLimitPoints;
      return { usedPoints: spentLimit, limitPoints: spentLimit };
    }
    return usage;
  }
  let result: unknown;
  const introExpired =
    intro !== undefined && nowMs >= introLedgerExpireAt(intro.anchorMs);
  if (weekly) {
    result = await redis.eval(
      RECORD_FREE_WEEKLY_SUBAGENT_COST_SCRIPT,
      [
        freeWeeklyCostKey(quotaSubject, weekly),
        monthlyKey,
        runKey,
        recurringKey,
      ],
      [
        cumulativePoints,
        weeklyLedgerExpireAt(weekly),
        ttlMs,
        SUBAGENT_COST_RECORD_TTL_MS,
        nowMs,
        SUBJECT_OWNER_TTL_MS,
      ],
    );
  } else {
    const earlierBuckets =
      intro && !introExpired
        ? introBuckets(intro.anchorMs, nowMs).filter(
            (month) => month !== bucket,
          )
        : [];
    result = await redis.eval(
      RECORD_FREE_SUBAGENT_COST_SCRIPT,
      [
        monthlyKey,
        runKey,
        recurringKey,
        ...earlierBuckets.map((month) =>
          freeMonthlyCostKey(quotaSubject, month),
        ),
      ],
      [
        cumulativePoints,
        monthRetainUntil(reset),
        SUBAGENT_COST_RECORD_TTL_MS,
        nowMs,
        SUBJECT_OWNER_TTL_MS,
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
 * Keep every month bucket since signup readable through the intro. Current
 * writers already retain each month long enough; this repairs buckets written
 * before that deploy or shortened by an older worker's month-end expiry. Run
 * on each capped-refill resolution.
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
    [introLedgerExpireAt(anchorMs)],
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

export type FreeRecurringWeeklyOwner = { userId: string; anchorMs: number };

/**
 * "owner": the subject's recorded owner. "claimed": `expected` was just
 * recorded with its enrollment seed. "seed": nothing was written; this
 * capped-refill or legacy weekly owner must own the subject instead. "none":
 * a read found no record and no seed owner, or the claim was refused.
 */
export type FreeRecurringWeeklyClaim =
  | { status: "owner" | "claimed" | "seed"; owner: FreeRecurringWeeklyOwner }
  | { status: "none" };

const decodeRecurringWeeklyClaim = (
  value: unknown,
): FreeRecurringWeeklyClaim => {
  if (value === "none") return { status: "none" };
  if (typeof value !== "string") {
    throw new Error("Invalid free weekly allowance owner");
  }
  const match = /^(owner|claimed|seed):(\d{1,16}):(.+)$/.exec(value);
  const anchorMs = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(anchorMs) || anchorMs <= 0) {
    throw new Error("Invalid free weekly allowance owner");
  }
  return {
    status: match[1] as "owner" | "claimed" | "seed",
    owner: { userId: match[3], anchorMs },
  };
};

/**
 * Read (`expected` null) or atomically claim a quota subject's recurring
 * weekly record. Derive the two possible budgets at the same instant.
 * Redis selects the prior entitlement from the stored owner, even when
 * the capped flag is unavailable or has already been retired.
 */
export async function claimFreeRecurringWeeklyOwner(
  quotaSubject: string,
  expected: FreeRecurringWeeklyOwner | null,
): Promise<FreeRecurringWeeklyClaim> {
  const redis = createRedisClient();
  if (!redis) {
    return process.env.NODE_ENV !== "production" && expected
      ? { status: "claimed", owner: expected }
      : { status: "none" };
  }
  const nowMs = Date.now();
  const monthlyLimitPoints = dollarsToPoints(getFreeMonthlyCostLimitDollars());
  const intro =
    expected && getFreeIntroAllowancePolicy(expected.anchorMs, nowMs);
  const current = utcMonthBucket(nowMs);
  const buckets = expected ? [current] : [];
  if (intro) {
    buckets.push(
      ...introBuckets(intro.anchorMs, nowMs).filter(
        (month) => month !== current,
      ),
    );
  }
  const result = await redis.eval(
    CLAIM_FREE_RECURRING_WEEKLY_SCRIPT,
    [
      freeRecurringWeeklyKey(quotaSubject),
      freeAllowanceSubjectOwnerKey(quotaSubject),
      legacyWeeklySubjectOwnerKey(quotaSubject),
      ...buckets.map((month) => freeMonthlyCostKey(quotaSubject, month)),
    ],
    [
      expected ? `${expected.anchorMs}:${expected.userId}` : "",
      nowMs,
      monthlyLimitPoints,
      SUBJECT_OWNER_TTL_MS,
      intro
        ? monthlyLimitPoints * freeIntroAllowanceMultiplier(intro.period)
        : monthlyLimitPoints,
    ],
  );
  return decodeRecurringWeeklyClaim(result);
}
