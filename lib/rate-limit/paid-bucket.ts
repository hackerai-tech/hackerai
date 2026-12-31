import type { Redis } from "@upstash/redis";

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

/** Shared by request billing and the Convex usage display. Rejecting a debit
 * must not spend points. Monthly paid cycles and delinquency holds never
 * refill on a timer; only a paid invoice can replace them. Legacy/annual
 * buckets retain their existing 30-day allowance schedule. A scheduled
 * nextCycleAllocation (e.g. after a monthly-to-annual change) replaces the
 * allocation only at such a timer refill. Final settlement may explicitly
 * consume up to the remaining balance and receive the exact debit.
 *
 * A Team member's bucket is their claim on a paid seat, so it must outlast any
 * time away: without it they would be given a vacant seat, which may be used. */
export const PAID_BUCKET_LIMIT_SCRIPT = `
local key = KEYS[1]
local defaultAllocation = tonumber(ARGV[1])
local interval = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local debit = tonumber(ARGV[4])
local allowPartial = ARGV[5] == "1"
local tierMax = tonumber(ARGV[7]) or defaultAllocation
local holdsSeat = ARGV[8] == "1" and redis.call("HEXISTS", key, "vacatedAtMs") == 0
if tierMax < defaultAllocation then tierMax = defaultAllocation end
-- Read-only balance checks must not materialize a missing bucket hash.
if debit == 0 and redis.call("EXISTS", key) == 0 then
  local defaultCap = math.max(0, defaultAllocation)
  local defaultReset = now + interval
  if allowPartial then
    return {1, defaultCap, defaultReset, defaultCap, 0}
  end
  return {1, defaultCap, defaultReset, defaultCap}
end
local allocation = tonumber(redis.call("HGET", key, "cycleAllocation")) or defaultAllocation
allocation = math.max(0, math.min(tierMax, allocation))
local tokens = tonumber(redis.call("HGET", key, "tokens"))
local refilledAt = tonumber(redis.call("HGET", key, "refilledAt")) or now
local periodEnd = tonumber(redis.call("HGET", key, "billingPeriodEndMs"))
local held = redis.call("HGET", key, "billingTransitionType") == "payment_failed"
if not tokens then tokens = allocation end
tokens = math.max(0, math.min(allocation, tokens))

local reset = periodEnd or (refilledAt + interval)
if not held then
  if periodEnd then
    if now >= periodEnd then
      tokens = 0
      -- The month is closed. A late refund must not credit a later payment hold.
      redis.call("HDEL", key, "debitCycleId")
    end
  elseif now >= reset then
    refilledAt = refilledAt + math.floor((now - refilledAt) / interval) * interval
    local nextAllocation = tonumber(redis.call("HGET", key, "nextCycleAllocation"))
    if nextAllocation then
      allocation = math.max(0, math.min(tierMax, nextAllocation))
      redis.call("HSET", key, "cycleAllocation", allocation)
      redis.call("HDEL", key, "nextCycleAllocation")
    end
    tokens = allocation
    redis.call("HDEL", key, "debitCycleId")
    -- A new allowance cycle has no debt from prior tier transitions.
    redis.call("HSET", key, "tierChangeConsumedOffset", 0)
    -- A member who left counts later usage from this full allowance.
    if redis.call("HEXISTS", key, "vacatedPoints") == 1 then
      redis.call("HSET", key, "vacatedPoints", allocation)
    end
    reset = refilledAt + interval
  end
end

local success = debit <= tokens
local deducted = 0
if success or allowPartial then
  deducted = math.min(debit, tokens)
  tokens = tokens - deducted
end
redis.call("HSET", key, "tokens", tokens, "refilledAt", refilledAt)
if held or periodEnd or holdsSeat then
  -- Expiry must not erase a payment hold or let an unpaid monthly cycle
  -- initialize itself at full capacity after inactivity, or give up a seat.
  redis.call("PERSIST", key)
else
  redis.call("PEXPIRE", key, math.max(1, reset - now + interval))
end
-- Payment resets replace the hash. Timer refills clear this field above.
-- Assign ownership in the debit itself, never from a preceding balance peek.
if deducted > 0 and ARGV[6] and ARGV[6] ~= "" then
  local cycleId = redis.call("HGET", key, "debitCycleId")
  if not cycleId then
    cycleId = ARGV[6]
    redis.call("HSET", key, "debitCycleId", cycleId)
  end
  return {success and 1 or 0, tokens, reset, allocation, deducted, cycleId}
end
if allowPartial then
  return {success and 1 or 0, tokens, reset, allocation, deducted}
end
return {success and 1 or 0, tokens, reset, allocation}
`;

export async function limitPaidBucket(
  redis: Pick<Redis, "eval">,
  storageKey: string,
  defaultAllocation: number,
  debit: number = 0,
  nowMs: number = Date.now(),
  allowPartial: boolean = false,
  tierMax: number = defaultAllocation,
) {
  if (!Number.isFinite(debit) || debit < 0) {
    throw new Error("Invalid paid usage debit");
  }
  const effectiveTierMax = Math.max(defaultAllocation, tierMax);
  const [success, remaining, reset, limit, deducted, cycleId] =
    await redis.eval<
      [number, number, number, number, number?, string?, number?, number?],
      [number, number, number, number, number?, string?]
    >(
      PAID_BUCKET_LIMIT_SCRIPT,
      [storageKey],
      [
        defaultAllocation,
        THIRTY_DAYS_MS,
        nowMs,
        Math.ceil(debit),
        allowPartial ? 1 : 0,
        debit > 0 ? crypto.randomUUID() : "",
        effectiveTierMax,
        storageKey.endsWith(":team") ? 1 : 0,
      ],
    );
  return {
    success: success === 1,
    remaining,
    reset,
    limit,
    ...(cycleId &&
      deducted && {
        includedUsageDebit: { cycleId, remainingPoints: deducted },
      }),
    ...(allowPartial && { deducted: deducted ?? 0 }),
  };
}
