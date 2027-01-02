/**
 * Team seats and the included usage that belongs to them.
 *
 * Included usage belongs to a paid seat, not to the person using it. A member's
 * bucket holds the usage of the seat they fill. When they leave, what is left
 * goes into the Team's list of vacant seats, and the next member who takes that
 * seat continues from there. A seat bought partway through a billing period
 * joins the list with only the usage its prorated price paid for.
 *
 * New members take the seat with the most usage left. A vacant seat with its
 * full allowance is listed when someone is invited, so it goes before a cheaper
 * or used one. A new member who finds the list empty starts with a full
 * allowance. A paid renewal gives every seat a full allowance again and empties
 * the list. Until a monthly Team's renewal is paid, no seat has any usage to give.
 */
import { createRedisClient } from "./redis";
import {
  PAID_BUCKET_RESET_LUA,
  RATE_LIMIT_SERVICE_NOT_CONFIGURED,
  getMonthlyBucketKey,
  paidBucketResetArgs,
  toPaidCreditResetResult,
} from "./token-bucket";
import type {
  BillingCreditTransitionIdentity,
  PaidBucketResetArgs,
  PaidBucketResetReply,
  PaidCreditResetResult,
} from "./token-bucket";
import { MONTHLY_CREDITS } from "./usage-pricing";

const USAGE_CYCLE_MS = 30 * 24 * 60 * 60 * 1000;
/**
 * Outlasts any billing period, yearly included, after which a renewal has
 * cleared the list. If it expired earlier, a used seat could go before a full one.
 */
const SEAT_STATE_TTL_SECONDS = 400 * 24 * 60 * 60;

/** Included usage one full-price seat receives per usage cycle, in points. */
export const TEAM_SEAT_POINTS = MONTHLY_CREDITS["team"] ?? 0;

/** Redis hash with the Team's vacant seats. Full ones may be missing. */
const vacantSeatsKey = (orgId: string) => `team:vacant_seats:${orgId}`;

/**
 * Redis hash with the latest paid renewal and when its billing period ends. No
 * end is known for yearly Teams, or for older ones until their next renewal.
 */
const seatCycleKey = (orgId: string) => `team:removed_usage_reset:${orgId}`;

const seatsAddedKey = (orgId: string, invoiceId: string) =>
  `team:seats_added:${orgId}:${invoiceId}`;

type VacantSeatRecord = {
  /** Included usage the seat was paid for this cycle. */
  allocationPoints: number;
  /** How much of it nobody has used. */
  remainingPoints: number;
  /** When a timer refreshes the seat. 0 when only a paid renewal does. */
  refreshesAtMs: number;
  /** When the seat was last used, or when that paid period ended. */
  usedUntilMs: number;
};

export type VacantSeat = VacantSeatRecord & { id: string };

// Without `take`, only reports the seat the first member would get, so the usage
// display and the first request cannot disagree.
const TAKE_TEAM_SEATS_SCRIPT = `
local seatsKey = KEYS[1]
local cycleKey = KEYS[2]
local orgId = ARGV[1]
local seatPoints = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local interval = tonumber(ARGV[4])
local take = ARGV[5] == "1"
local paidSeats = tonumber(ARGV[6])

local periodEnd = tonumber(redis.call("HGET", cycleKey, "billingPeriodEndMs")) or 0
-- The paid month is over and the renewal is not paid yet, so no seat has usage.
local unpaid = periodEnd > 0 and periodEnd <= now

local function needsSeat(bucketKey)
  if redis.call("EXISTS", bucketKey) == 0 then return true end
  if redis.call("HEXISTS", bucketKey, "vacatedAtMs") == 1 then return true end
  -- They were not a member when the current period was paid for.
  local ownPeriodEnd = tonumber(redis.call("HGET", bucketKey, "billingPeriodEndMs"))
  return ownPeriodEnd ~= nil and ownPeriodEnd <= now and periodEnd > now
end

local fullSeat = {
  allocationPoints = seatPoints,
  remainingPoints = seatPoints,
  refreshesAtMs = 0,
  usedUntilMs = now
}

local emptySeat = {
  allocationPoints = seatPoints,
  remainingPoints = 0,
  refreshesAtMs = 0,
  usedUntilMs = now
}

local function isRefreshed(seat)
  return seat.refreshesAtMs > 0 and now >= seat.refreshesAtMs
end

-- The seat with the most usage left goes first.
local function bestSeat()
  if unpaid then return emptySeat end
  local best, bestId
  local entries = redis.call("HGETALL", seatsKey)
  for i = 1, #entries, 2 do
    local seat = cjson.decode(entries[i + 1])
    if isRefreshed(seat) then seat = fullSeat end
    if not best or seat.remainingPoints > best.remainingPoints then
      best, bestId = seat, entries[i]
    end
  end
  return best or fullSeat, bestId
end

-- A run that was still going when they left kept using their old allowance, and
-- got its unused reservation back there if it failed. Also returns what does not
-- fit on this seat.
local function remainingFor(bucketKey, seat)
  if unpaid then return 0, 0 end
  local left = tonumber(redis.call("HGET", bucketKey, "vacatedPoints"))
  if not left or redis.call("HGET", bucketKey, "seatOrgId") ~= orgId then
    return seat.remainingPoints, 0
  end
  local ownPeriodEnd = tonumber(redis.call("HGET", bucketKey, "billingPeriodEndMs"))
  local refilledAt = tonumber(redis.call("HGET", bucketKey, "refilledAt")) or now
  if now >= (ownPeriodEnd or refilledAt + interval) then return seat.remainingPoints, 0 end
  local changed = (tonumber(redis.call("HGET", bucketKey, "tokens")) or left) - left
  local remaining = seat.remainingPoints + changed
  return math.max(0, math.min(seat.allocationPoints, remaining)),
    math.max(0, remaining - seat.allocationPoints)
end

-- Usage given back stays with the Team when the seat just taken has no room.
local function addToVacantSeats(points)
  local entries = redis.call("HGETALL", seatsKey)
  for i = 1, #entries, 2 do
    local seat = cjson.decode(entries[i + 1])
    local added = math.min(points, seat.allocationPoints - seat.remainingPoints)
    if added > 0 and not isRefreshed(seat) then
      seat.remainingPoints = seat.remainingPoints + added
      redis.call("HSET", seatsKey, entries[i], cjson.encode(seat))
      points = points - added
    end
  end
end

-- A late notice of a failed payment must not hold a seat taken after the renewal
-- that settled it. A later billing event for the member stays in charge.
local function recordRenewal(bucketKey)
  local renewal = redis.call(
    "HMGET", cycleKey,
    "billingTransitionAtMs", "billingSubscriptionId", "billingInvoiceId"
  )
  local renewedAt = tonumber(renewal[1])
  local ownEventAt = tonumber(redis.call("HGET", bucketKey, "billingTransitionAtMs"))
  if not renewedAt or (ownEventAt and ownEventAt >= renewedAt) then return end
  redis.call(
    "HSET", bucketKey,
    "billingTransitionType", "paid",
    "billingTransitionAtMs", renewal[1],
    "billingSubscriptionId", renewal[2],
    "billingInvoiceId", renewal[3]
  )
end

if not take then
  if not needsSeat(KEYS[3]) then return false end
  local seat = bestSeat()
  local reset = periodEnd > 0 and periodEnd
    or seat.refreshesAtMs > 0 and seat.refreshesAtMs
    or now + interval
  local remaining = remainingFor(KEYS[3], seat)
  return {seat.allocationPoints, remaining, reset}
end

for i = 3, #KEYS do
  local bucketKey = KEYS[i]
  if needsSeat(bucketKey) then
    if redis.call("HGET", bucketKey, "seatOrgId") ~= orgId then
      redis.call("DEL", bucketKey)
    end
    local seat, seatId = bestSeat()
    local remaining, excess = remainingFor(bucketKey, seat)
    if seatId then redis.call("HDEL", seatsKey, seatId) end
    addToVacantSeats(excess)
    redis.call(
      "HDEL", bucketKey,
      "vacatedAtMs", "vacatedPoints", "debitCycleId", "cycleAllocation",
      "nextCycleAllocation", "preHoldAllocation", "tierChangeConsumedOffset"
    )
    redis.call(
      "HSET", bucketKey,
      "seatOrgId", orgId,
      "tokens", remaining,
      "cycleTierMax", seatPoints,
      "cycleStartedAt", now
    )
    if seat.allocationPoints < seatPoints then
      redis.call("HSET", bucketKey, "cycleAllocation", seat.allocationPoints)
    end
    if periodEnd > 0 then
      redis.call(
        "HSET", bucketKey,
        "billingPeriodEndMs", periodEnd,
        "refilledAt", periodEnd - interval
      )
      recordRenewal(bucketKey)
    elseif redis.call("HGET", bucketKey, "billingTransitionType") ~= "payment_failed" then
      -- Without a known renewal date, the seat keeps its own 30-day schedule.
      redis.call("HDEL", bucketKey, "billingPeriodEndMs")
      redis.call(
        "HSET", bucketKey,
        "refilledAt", seat.refreshesAtMs > 0 and seat.refreshesAtMs - interval or now
      )
      if seat.allocationPoints < seatPoints then
        redis.call("HSET", bucketKey, "nextCycleAllocation", seatPoints)
      end
    end
    redis.call("PERSIST", bucketKey)
  end
end

-- Every member has a seat now. Paid seats beyond theirs that are not on the list
-- were never used this period, or it would hold them.
local unlisted = paidSeats - (#KEYS - 2) - redis.call("HLEN", seatsKey)
for i = 1, unlisted do
  redis.call("HSET", seatsKey, "full:" .. ARGV[3] .. ":" .. i, cjson.encode(fullSeat))
end
if unlisted > 0 then redis.call("EXPIRE", seatsKey, tonumber(ARGV[7])) end
return false
`;

const runTakeTeamSeats = async (
  orgId: string,
  userIds: string[],
  { take, paidSeats = 0 }: { take: boolean; paidSeats?: number },
): Promise<[number, number, number] | null> => {
  const redis = createRedisClient();
  if (!redis || userIds.length === 0) return null;

  return redis.eval<
    [string, number, number, number, number, number, number],
    [number, number, number] | null
  >(
    TAKE_TEAM_SEATS_SCRIPT,
    [
      vacantSeatsKey(orgId),
      seatCycleKey(orgId),
      ...userIds.map((userId) => getMonthlyBucketKey(userId, "team")),
    ],
    [
      orgId,
      TEAM_SEAT_POINTS,
      Date.now(),
      USAGE_CYCLE_MS,
      take ? 1 : 0,
      paidSeats,
      SEAT_STATE_TTL_SECONDS,
    ],
  );
};

/** The seat this member will take on their first request, if they have none. */
export const nextTeamSeat = async (
  userId: string,
  orgId: string,
): Promise<{ limit: number; remaining: number; reset: number } | null> => {
  const seat = await runTakeTeamSeats(orgId, [userId], { take: false });
  return seat && { limit: seat[0], remaining: seat[1], reset: seat[2] };
};

/**
 * Give each listed member who has no seat yet the best vacant one. The caller
 * must know that they are members now: an old session proves nothing.
 */
export const takeTeamSeats = async (
  orgId: string,
  userIds: string[],
): Promise<void> => {
  await runTakeTeamSeats(orgId, userIds, { take: true });
};

/**
 * Before someone is invited, list the paid seats nobody has used, so the new
 * member gets one of those ahead of a seat that was bought late or used. Call
 * this under the Team lock with every member and every seat bought so far.
 */
export const listFullTeamSeats = async (
  orgId: string,
  memberUserIds: string[],
  paidSeats: number,
): Promise<void> => {
  await runTakeTeamSeats(orgId, memberUserIds, { take: true, paidSeats });
};

// The bucket stays, so a run that is still going can settle. The mark makes the
// member take a seat again if they come back, instead of reusing this one.
const VACATE_TEAM_SEAT_SCRIPT = `
local seatsKey = KEYS[1]
local bucketKey = KEYS[2]
local orgId = ARGV[1]
local seatPoints = tonumber(ARGV[2])
local now = tonumber(ARGV[3])
local interval = tonumber(ARGV[4])
local ttl = tonumber(ARGV[5])

if redis.call("EXISTS", bucketKey) == 0 then return 0 end
if redis.call("HEXISTS", bucketKey, "vacatedAtMs") == 1 then return 0 end
-- Someone in two Teams has one bucket. It counts for the Team it was taken in.
local seatOrgId = redis.call("HGET", bucketKey, "seatOrgId")
if seatOrgId and seatOrgId ~= orgId then return 0 end

local held = redis.call("HGET", bucketKey, "billingTransitionType") == "payment_failed"
local allocation = tonumber(held and redis.call("HGET", bucketKey, "preHoldAllocation"))
  or tonumber(redis.call("HGET", bucketKey, "cycleAllocation"))
  or seatPoints
allocation = math.max(0, math.min(seatPoints, allocation))
local remaining = tonumber(redis.call("HGET", bucketKey, "tokens")) or allocation
remaining = math.max(0, math.min(allocation, remaining))
local periodEnd = tonumber(redis.call("HGET", bucketKey, "billingPeriodEndMs"))
local refilledAt = tonumber(redis.call("HGET", bucketKey, "refilledAt"))
local refreshesAt = not periodEnd and refilledAt and refilledAt + interval or 0

redis.call(
  "HSET", bucketKey,
  "seatOrgId", orgId,
  "vacatedAtMs", now,
  "vacatedPoints", remaining
)
redis.call("EXPIRE", bucketKey, ttl)

-- A member admitted after the paid month ended was blocked without taking
-- a vacant seat. Keep the departure mark, but do not give back a zero seat.
local startedAt = tonumber(redis.call("HGET", bucketKey, "cycleStartedAt"))
if periodEnd and startedAt and startedAt >= periodEnd then return 0 end

local refreshed = not held and refreshesAt > 0 and now >= refreshesAt
if refreshed or remaining >= seatPoints then return 0 end
redis.call("HSET", seatsKey, ARGV[6], cjson.encode({
  allocationPoints = allocation,
  remainingPoints = remaining,
  refreshesAtMs = refreshesAt,
  usedUntilMs = math.min(now, periodEnd or now)
}))
redis.call("EXPIRE", seatsKey, ttl)
return 1
`;

/** Return a departed member's seat to the Team with the usage it has left. */
export const vacateTeamSeat = async (
  orgId: string,
  userId: string,
): Promise<void> => {
  const redis = createRedisClient();
  if (!redis) return;

  try {
    await redis.eval(
      VACATE_TEAM_SEAT_SCRIPT,
      [vacantSeatsKey(orgId), getMonthlyBucketKey(userId, "team")],
      [
        orgId,
        TEAM_SEAT_POINTS,
        Date.now(),
        USAGE_CYCLE_MS,
        SEAT_STATE_TTL_SECONDS,
        crypto.randomUUID(),
      ],
    );
  } catch (error) {
    console.error(`[vacateTeamSeat] Failed for org ${orgId}:`, error);
  }
};

const ADD_TEAM_SEATS_SCRIPT = `
local ttl = tonumber(ARGV[1])
if not redis.call("SET", KEYS[3], "1", "NX", "EX", ttl) then return 0 end
local monthlyPeriodEnd = tonumber(ARGV[2])
-- Also after the last paid month. A renewal paid once this invoice has replaced
-- it as the latest one is skipped, so nothing else would record the new month.
if monthlyPeriodEnd > 0 then
  redis.call("HSET", KEYS[2], "billingPeriodEndMs", monthlyPeriodEnd)
end
for i = 4, #ARGV do
  redis.call("HSET", KEYS[1], ARGV[i], ARGV[3])
end
redis.call("EXPIRE", KEYS[1], ttl)
return 1
`;

/** Seats bought partway through a billing period. */
export type AddedTeamSeats = {
  seats: number;
  /** Included usage that each seat's prorated price paid for. */
  allocationPoints: number;
  isYearly: boolean;
  periodEndMs: number;
};

/** List seats bought partway through a billing period, once per invoice. */
export const addTeamSeats = async (
  orgId: string,
  invoiceId: string,
  { seats, allocationPoints, isYearly, periodEndMs }: AddedTeamSeats,
): Promise<void> => {
  const redis = createRedisClient();
  if (!redis) return;

  const seat: VacantSeatRecord = {
    allocationPoints,
    remainingPoints: allocationPoints,
    refreshesAtMs: isYearly ? periodEndMs : 0,
    usedUntilMs: Date.now(),
  };
  await redis.eval(
    ADD_TEAM_SEATS_SCRIPT,
    [
      vacantSeatsKey(orgId),
      seatCycleKey(orgId),
      seatsAddedKey(orgId, invoiceId),
    ],
    [
      SEAT_STATE_TTL_SECONDS,
      isYearly ? 0 : periodEndMs,
      JSON.stringify(seat),
      ...Array.from({ length: seats }, () => crypto.randomUUID()),
    ],
  );
};

/**
 * The listed vacant seats, which include every one that is not full. Throws when
 * Redis cannot answer, so used seats are never priced as unused.
 */
export const getVacantSeats = async (orgId: string): Promise<VacantSeat[]> => {
  const redis = createRedisClient();
  if (!redis) return [];

  const records = await redis.hgetall<Record<string, VacantSeatRecord>>(
    vacantSeatsKey(orgId),
  );
  return Object.entries(records ?? {}).map(([id, seat]) => ({ id, ...seat }));
};

const REMOVE_VACANT_SEATS_SCRIPT = `
for _, id in ipairs(ARGV) do
  if redis.call("HEXISTS", KEYS[1], id) == 0 then return 0 end
end
if #ARGV > 0 then redis.call("HDEL", KEYS[1], unpack(ARGV)) end
return 1
`;

/**
 * Take seats off the list before Stripe reduces the quantity, so an unknown
 * Stripe outcome can never deduct the same usage twice. Returns false, changing
 * nothing, when one of them was taken after the reduction was priced.
 */
export const removeVacantSeats = async (
  orgId: string,
  seats: VacantSeat[],
): Promise<boolean> => {
  const redis = createRedisClient();
  if (!redis || seats.length === 0) return true;

  const removed = await redis.eval<string[], number>(
    REMOVE_VACANT_SEATS_SCRIPT,
    [vacantSeatsKey(orgId)],
    seats.map(({ id }) => id),
  );
  return removed === 1;
};

/** Put seats back once Stripe has definitely rejected the seat reduction. */
export const restoreVacantSeats = async (
  orgId: string,
  seats: VacantSeat[],
): Promise<void> => {
  const redis = createRedisClient();
  if (!redis || seats.length === 0) return;

  const key = vacantSeatsKey(orgId);
  await redis
    .multi()
    .hset(key, Object.fromEntries(seats.map(({ id, ...seat }) => [id, seat])))
    .expire(key, SEAT_STATE_TTL_SECONDS)
    .exec();
};

// One transaction, so a renewal never reaches only part of the Team. A repeated
// delivery therefore changes nothing: whoever has no allowance from this renewal
// joined after it, and takes a vacant seat with what is left on it.
const RENEW_TEAM_SEATS_SCRIPT = `${PAID_BUCKET_RESET_LUA}
local seatsKey = KEYS[1]
local cycleKey = KEYS[2]
local results = {}

local function sameForEveryMember(outcome)
  for i = 3, #KEYS do results[i - 2] = {outcome, 0, 0} end
  return results
end

if redis.call("HGET", cycleKey, "billingSubscriptionId") == subscriptionId
  and redis.call("HGET", cycleKey, "billingInvoiceId") == invoiceId then
  return sameForEveryMember(2)
end
local renewedAt = tonumber(redis.call("HGET", cycleKey, "billingTransitionAtMs"))
if renewedAt and renewedAt >= transitionAtMs then return sameForEveryMember(0) end

redis.call("DEL", seatsKey)
redis.call(
  "HSET", cycleKey,
  "billingTransitionAtMs", transitionAtMs,
  "billingSubscriptionId", subscriptionId,
  "billingInvoiceId", invoiceId,
  "billingPeriodEndMs", periodEndMs
)
redis.call("PERSIST", cycleKey)
for i = 3, #KEYS do
  local result = resetPaidBucket(KEYS[i])
  -- A yearly member who has not started yet must not lose their seat.
  if result[1] == 1 then redis.call("PERSIST", KEYS[i]) end
  results[i - 2] = result
end
return results
`;

/**
 * Give every seat a full allowance once per paid renewal: empty the list of
 * vacant seats and reset each member's bucket. Repeated or older deliveries
 * change nothing. Monthly Teams also record when the period ends, for members
 * who join during it. Results are in the order of `memberUserIds`.
 */
export const renewTeamSeats = async (
  orgId: string,
  memberUserIds: string[],
  transition: BillingCreditTransitionIdentity,
  periodEndSeconds?: number,
  seatAllocationPoints?: number,
): Promise<PaidCreditResetResult[]> => {
  const redis = createRedisClient();
  if (!redis) throw new Error(RATE_LIMIT_SERVICE_NOT_CONFIGURED);

  const replies = await redis.eval<PaidBucketResetArgs, PaidBucketResetReply[]>(
    RENEW_TEAM_SEATS_SCRIPT,
    [
      vacantSeatsKey(orgId),
      seatCycleKey(orgId),
      ...memberUserIds.map((userId) => getMonthlyBucketKey(userId, "team")),
    ],
    paidBucketResetArgs(
      "team",
      transition,
      periodEndSeconds,
      seatAllocationPoints,
    ),
  );
  return replies.map(toPaidCreditResetResult);
};

const CLEAR_TEAM_PAID_PERIOD_SCRIPT = `
local current = redis.call("HGET", KEYS[1], "billingSubscriptionId")
if current and current ~= ARGV[1] then return 0 end
return redis.call("HDEL", KEYS[1], "billingPeriodEndMs")
`;

/**
 * Forget when the paid month ends, because this subscription ended or is now
 * yearly. Otherwise the old date would block members the Team has paid for.
 */
export const clearTeamPaidPeriod = async (
  orgId: string,
  subscriptionId: string,
): Promise<void> => {
  const redis = createRedisClient();
  if (!redis) throw new Error(RATE_LIMIT_SERVICE_NOT_CONFIGURED);

  await redis.eval(
    CLEAR_TEAM_PAID_PERIOD_SCRIPT,
    [seatCycleKey(orgId)],
    [subscriptionId],
  );
};
