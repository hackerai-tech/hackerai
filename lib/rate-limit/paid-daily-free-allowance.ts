import "server-only";

import type {
  ChatMode,
  LimitRescueRequest,
  SelectedModel,
  SubscriptionTier,
} from "@/types";
import { POINTS_PER_DOLLAR } from "./token-bucket";
import { createRedisClient } from "./redis";
import type { LimitCapReason } from "@/lib/limit-pressure";

/**
 * Paid daily free allowance.
 *
 * One rule, no flags: any paid plan that has exhausted its included monthly
 * usage may keep working on the low-cost model, up to this much provider
 * cost per UTC day. There is no per-day request cap; the cost cap is the
 * only limit and the mid-run budget monitor cuts a run off when it is hit.
 * Ask and Agent share the same daily pool.
 */
export const PAID_DAILY_FREE_ALLOWANCE_COST_LIMIT_USD_DEFAULT = 0.25;
const PAID_DAILY_FREE_ALLOWANCE_ASK_RESERVATION_TTL_MS =
  (4 * 60 * 60 + 5 * 60) * 1000;
// Agent can run for six hours; leave room for its two-minute cleanup grace.
const PAID_DAILY_FREE_ALLOWANCE_AGENT_RESERVATION_TTL_MS =
  (6 * 60 * 60 + 5 * 60) * 1000;

/**
 * Reserve the shared per-user allowance for one active rescue request. The
 * tokenized lease serializes Ask and Agent spending until settlement, while a
 * bounded TTL recovers a lease if the worker exits without cleanup.
 *
 * Without an explicit rescue, consent is an earlier reservation in the same
 * UTC day. Checking it here, against the bucket being reserved, keeps a
 * request that read yesterday's consent from opening a new day unasked.
 */
const RESERVE_PAID_DAILY_FREE_ALLOWANCE_SCRIPT = `
local requestKey = KEYS[1]
local costKey = KEYS[2]
local reservationKey = KEYS[3]
local legacyReservationKey = KEYS[4]
local costLimit = tonumber(ARGV[1])
local counterTtlMs = tonumber(ARGV[2])
local reservationTtlMs = tonumber(ARGV[3])
local reservationToken = ARGV[4]
local requireExistingConsent = ARGV[5] == "1"

local currentRequests = tonumber(redis.call("GET", requestKey) or "0")
local currentCost = tonumber(redis.call("GET", costKey) or "0")

if currentCost >= costLimit then
  return {0, "cost_limit_reached", currentRequests, currentCost}
end

-- Check both active leases before checking today's consent so a midnight
-- rollover with an active run lease reports request_in_progress without
-- acquiring a lease or incrementing counters.
if redis.call("GET", legacyReservationKey) or redis.call("GET", reservationKey) then
  return {0, "request_in_progress", currentRequests, currentCost}
end

if requireExistingConsent and currentRequests < 1 then
  return {0, "consent_required", currentRequests, currentCost}
end

local acquired = redis.call(
  "SET",
  reservationKey,
  reservationToken,
  "PX",
  reservationTtlMs,
  "NX"
)
if not acquired then
  return {0, "request_in_progress", currentRequests, currentCost}
end

-- Keep older workers from admitting another request during a mixed rollout.
redis.call("SET", legacyReservationKey, reservationToken, "PX", math.min(counterTtlMs, reservationTtlMs))

local nextRequests = redis.call("INCRBY", requestKey, 1)
if nextRequests == 1 then
  redis.call("PEXPIRE", requestKey, counterTtlMs)
end

return {1, "ok", nextRequests, currentCost}
`;

const SETTLE_PAID_DAILY_FREE_ALLOWANCE_RESERVATION_SCRIPT = `
local costKey = KEYS[1]
local reservationKey = KEYS[2]
local legacyReservationKey = KEYS[3]
local costPoints = tonumber(ARGV[1])
local ttlMs = tonumber(ARGV[2])
local reservationToken = ARGV[3]

if redis.call("GET", reservationKey) ~= reservationToken then
  return {0, tonumber(redis.call("GET", costKey) or "0")}
end

local currentCost = tonumber(redis.call("GET", costKey) or "0")
local nextCost = currentCost
if costPoints > 0 then
  nextCost = redis.call("INCRBY", costKey, costPoints)
  redis.call("PEXPIRE", costKey, ttlMs)
end
redis.call("DEL", reservationKey)
if redis.call("GET", legacyReservationKey) == reservationToken then
  redis.call("DEL", legacyReservationKey)
end
return {1, nextCost}
`;

const RECORD_PAID_DAILY_FREE_ALLOWANCE_COST_SCRIPT = `
local costKey = KEYS[1]
local costPoints = tonumber(ARGV[1])
local ttlMs = tonumber(ARGV[2])

if costPoints <= 0 then
  return tonumber(redis.call("GET", costKey) or "0")
end

local nextCost = redis.call("INCRBY", costKey, costPoints)
redis.call("PEXPIRE", costKey, ttlMs)
return nextCost
`;

// Read-only: compares inside Redis so the token is never deserialized or
// returned, and never renews, replaces, or settles the lease.
const VERIFY_PAID_DAILY_FREE_ALLOWANCE_RESERVATION_SCRIPT = `
if redis.call("GET", KEYS[1]) == ARGV[1] then
  return 1
end
return 0
`;

export type PaidDailyFreeAllowanceUnavailableReason =
  | "unsupported_model"
  | "unsupported_subscription"
  | "not_monthly_exhausted"
  | "attachments_not_supported"
  | "redis_unavailable"
  | "request_in_progress"
  | "cost_limit_reached";

/**
 * Why a reservation was refused. `consent_required` leaves the allowance
 * available, so the client can offer the explicit opt-in again.
 */
export type PaidDailyFreeAllowanceBlockReason =
  PaidDailyFreeAllowanceUnavailableReason | "consent_required";

export interface PaidDailyFreeAllowanceStatus {
  type: "paid_daily_free_allowance";
  available: boolean;
  /** Rescue requests started today (analytics only, never a limit). */
  requestsUsed: number;
  costLimitDollars: number;
  costUsedDollars: number;
  costRemainingDollars: number;
  costLimitPoints: number;
  costUsedPoints: number;
  costRemainingPoints: number;
  resetTime: Date;
  resetTimestamp: number;
  unavailableReason?: PaidDailyFreeAllowanceUnavailableReason;
  rateLimitSkipped?: boolean;
}

export interface PaidDailyFreeAllowanceReservation {
  allowed: boolean;
  status: PaidDailyFreeAllowanceStatus;
  blockReason?: PaidDailyFreeAllowanceBlockReason;
  /** Server-only Redis lease identity, present for production reservations. */
  redisReservation?: {
    bucket: string;
    token: string;
  };
}

export type PaidDailyFreeAllowanceCostRecordResult =
  | {
      recorded: true;
      costPoints: number;
      costDollars: number;
      nextCostPoints: number;
      nextCostDollars: number;
    }
  | {
      recorded: false;
      costPoints: number;
      costDollars: number;
      unavailableReason: "redis_unavailable" | "reservation_unavailable";
    };

export type PaidDailyFreeAllowanceMetadata = {
  type: "paid_daily_free_allowance";
  available: boolean;
  requestsUsed: number;
  costLimitDollars: number;
  costUsedDollars: number;
  costRemainingDollars: number;
  resetTimestamp: number;
  unavailableReason?: PaidDailyFreeAllowanceUnavailableReason;
  rateLimitSkipped?: boolean;
};

type PaidDailyFreeAllowanceContext = {
  userId: string;
  subscription: SubscriptionTier;
  mode: ChatMode;
  capReason?: LimitCapReason;
  hasAttachments?: boolean;
  /**
   * The user's explicit model choice. The rescue always runs on the
   * low-cost model, so it is only offered when the user is on Auto;
   * `undefined`/`null` means no explicit choice, which is Auto.
   */
  selectedModel?: SelectedModel | null;
};

function envNumber({
  name,
  defaultValue,
  min,
  max,
}: {
  name: string;
  defaultValue: number;
  min: number;
  max: number;
}): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return defaultValue;

  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return defaultValue;
  return Math.min(max, Math.max(min, parsed));
}

/** Daily cost cap. `PAID_DAILY_FREE_ALLOWANCE_COST_LIMIT_USD=0` disables it. */
export function getPaidDailyFreeAllowanceCostLimitDollars(): number {
  return envNumber({
    name: "PAID_DAILY_FREE_ALLOWANCE_COST_LIMIT_USD",
    defaultValue: PAID_DAILY_FREE_ALLOWANCE_COST_LIMIT_USD_DEFAULT,
    min: 0,
    max: 100,
  });
}

function dollarsToPoints(dollars: number): number {
  if (!Number.isFinite(dollars) || dollars <= 0) return 0;
  return Math.ceil(dollars * POINTS_PER_DOLLAR);
}

function pointsToDollars(points: number): number {
  return Math.round((points / POINTS_PER_DOLLAR) * 10_000) / 10_000;
}

function getRedisClient() {
  try {
    return createRedisClient();
  } catch {
    return null;
  }
}

function getCurrentUtcDayWindow(now = new Date()) {
  const bucket = now.toISOString().slice(0, 10);
  const reset = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
  );

  return {
    bucket,
    reset,
    ttlMs: Math.max(1, reset - now.getTime()),
  };
}

export function getPaidDailyFreeAllowanceKeys(
  userId: string,
  bucket = getCurrentUtcDayWindow().bucket,
) {
  const prefix = `paid_daily_free_allowance:${userId}:${bucket}`;
  return {
    requestsKey: `${prefix}:requests`,
    costKey: `${prefix}:cost`,
    reservationKey: `paid_daily_free_allowance:${userId}:reservation`,
    legacyReservationKey: `${prefix}:reservation`,
  };
}

function baseStatus(
  reason?: PaidDailyFreeAllowanceUnavailableReason,
): PaidDailyFreeAllowanceStatus {
  const costLimitDollars = getPaidDailyFreeAllowanceCostLimitDollars();
  const costLimitPoints = dollarsToPoints(costLimitDollars);
  const { reset } = getCurrentUtcDayWindow();

  return {
    type: "paid_daily_free_allowance",
    available: false,
    requestsUsed: 0,
    costLimitDollars,
    costUsedDollars: 0,
    costRemainingDollars: costLimitDollars,
    costLimitPoints,
    costUsedPoints: 0,
    costRemainingPoints: costLimitPoints,
    resetTime: new Date(reset),
    resetTimestamp: reset,
    ...(reason && { unavailableReason: reason }),
  };
}

function getStaticUnavailableReason(
  ctx: PaidDailyFreeAllowanceContext,
): PaidDailyFreeAllowanceUnavailableReason | null {
  if (ctx.subscription === "free") return "unsupported_subscription";
  if (ctx.capReason !== "monthly_exhausted") return "not_monthly_exhausted";
  // Ask attachments may require a more expensive multimodal route. Agent
  // attachments stay eligible because the allowance uses the cheap Agent
  // model and records the run's model, tool, and sandbox costs together.
  if (ctx.mode === "ask" && ctx.hasAttachments) {
    return "attachments_not_supported";
  }
  // The rescue is a low-cost-model fallback. A user who explicitly picked a
  // premium model is asked to add credits instead of being silently
  // downgraded.
  if (ctx.selectedModel != null && ctx.selectedModel !== "auto") {
    return "unsupported_model";
  }
  return null;
}

export async function getPaidDailyFreeAllowanceStatus(
  ctx: PaidDailyFreeAllowanceContext,
): Promise<PaidDailyFreeAllowanceStatus> {
  const staticReason = getStaticUnavailableReason(ctx);
  if (staticReason) return baseStatus(staticReason);

  const costLimitDollars = getPaidDailyFreeAllowanceCostLimitDollars();
  const costLimitPoints = dollarsToPoints(costLimitDollars);
  const { bucket, reset } = getCurrentUtcDayWindow();

  const redis = getRedisClient();
  if (!redis) {
    if (process.env.NODE_ENV !== "production") {
      return {
        ...baseStatus(),
        available: costLimitPoints > 0,
        rateLimitSkipped: true,
      };
    }

    return baseStatus("redis_unavailable");
  }

  const { requestsKey, costKey, reservationKey, legacyReservationKey } =
    getPaidDailyFreeAllowanceKeys(ctx.userId, bucket);
  let rawRequestsUsed: unknown;
  let rawCostUsed: unknown;
  let rawReservation: unknown;
  let rawLegacyReservation: unknown;
  try {
    [rawRequestsUsed, rawCostUsed, rawReservation, rawLegacyReservation] =
      typeof redis.mget === "function"
        ? await redis.mget(
            requestsKey,
            costKey,
            reservationKey,
            legacyReservationKey,
          )
        : await Promise.all([
            redis.get(requestsKey),
            redis.get(costKey),
            redis.get(reservationKey),
            redis.get(legacyReservationKey),
          ]);
  } catch {
    return baseStatus("redis_unavailable");
  }

  const requestsUsed = Math.max(0, Number(rawRequestsUsed ?? 0));
  const costUsedPoints = Math.max(0, Number(rawCostUsed ?? 0));
  const costRemainingPoints = Math.max(0, costLimitPoints - costUsedPoints);
  const unavailableReason =
    rawReservation || rawLegacyReservation
      ? "request_in_progress"
      : costRemainingPoints <= 0
        ? "cost_limit_reached"
        : undefined;

  return {
    type: "paid_daily_free_allowance",
    available: !unavailableReason && costLimitPoints > 0,
    requestsUsed,
    costLimitDollars,
    costUsedDollars: pointsToDollars(costUsedPoints),
    costRemainingDollars: pointsToDollars(costRemainingPoints),
    costLimitPoints,
    costUsedPoints,
    costRemainingPoints,
    resetTime: new Date(reset),
    resetTimestamp: reset,
    ...(unavailableReason && { unavailableReason }),
  };
}

/**
 * A successful reservation records the user's opt-in for the current UTC day.
 * Reuse it across subsequent requests and clients instead of requiring the CTA
 * again. Callers must still reserve each request to enforce eligibility,
 * concurrency, and the remaining daily budget.
 */
export function hasPaidDailyFreeAllowanceConsent(
  status: PaidDailyFreeAllowanceStatus,
  limitRescue?: LimitRescueRequest,
): boolean {
  return Boolean(limitRescue) || status.requestsUsed > 0;
}

export async function reservePaidDailyFreeAllowanceRequest(
  ctx: PaidDailyFreeAllowanceContext,
  options: {
    /**
     * Admit only after an earlier reservation today. Callers waive it only
     * for a request carrying the explicit rescue opt-in.
     */
    requireExistingConsent?: boolean;
  } = {},
): Promise<PaidDailyFreeAllowanceReservation> {
  const requireExistingConsent = options.requireExistingConsent === true;
  const staticReason = getStaticUnavailableReason(ctx);
  if (staticReason) {
    const status = baseStatus(staticReason);
    return { allowed: false, status, blockReason: status.unavailableReason };
  }

  const costLimitDollars = getPaidDailyFreeAllowanceCostLimitDollars();
  const costLimitPoints = dollarsToPoints(costLimitDollars);
  const { bucket, reset, ttlMs } = getCurrentUtcDayWindow();
  const makeStatus = (
    overrides: Partial<PaidDailyFreeAllowanceStatus> = {},
  ): PaidDailyFreeAllowanceStatus => ({
    type: "paid_daily_free_allowance",
    available: false,
    requestsUsed: 0,
    costLimitDollars,
    costUsedDollars: 0,
    costRemainingDollars: costLimitDollars,
    costLimitPoints,
    costUsedPoints: 0,
    costRemainingPoints: costLimitPoints,
    resetTime: new Date(reset),
    resetTimestamp: reset,
    ...overrides,
  });

  if (costLimitPoints <= 0) {
    const status = makeStatus({ unavailableReason: "cost_limit_reached" });
    return { allowed: false, status, blockReason: "cost_limit_reached" };
  }

  const redis = getRedisClient();
  if (!redis) {
    if (process.env.NODE_ENV !== "production") {
      const status = makeStatus({ available: true, rateLimitSkipped: true });
      if (requireExistingConsent) {
        return { allowed: false, status, blockReason: "consent_required" };
      }
      return {
        allowed: true,
        status: {
          ...status,
          requestsUsed: 1,
        },
      };
    }

    const status = makeStatus({ unavailableReason: "redis_unavailable" });
    return { allowed: false, status, blockReason: "redis_unavailable" };
  }

  const { requestsKey, costKey, reservationKey, legacyReservationKey } =
    getPaidDailyFreeAllowanceKeys(ctx.userId, bucket);
  const reservationToken = crypto.randomUUID();
  const reservationTtlMs =
    ctx.mode === "agent"
      ? PAID_DAILY_FREE_ALLOWANCE_AGENT_RESERVATION_TTL_MS
      : PAID_DAILY_FREE_ALLOWANCE_ASK_RESERVATION_TTL_MS;
  let result: [
    number,
    PaidDailyFreeAllowanceBlockReason | "ok",
    number,
    number,
  ];
  try {
    result = (await redis.eval(
      RESERVE_PAID_DAILY_FREE_ALLOWANCE_SCRIPT,
      [requestsKey, costKey, reservationKey, legacyReservationKey],
      [
        costLimitPoints,
        ttlMs,
        reservationTtlMs,
        reservationToken,
        requireExistingConsent ? "1" : "0",
      ],
    )) as [number, PaidDailyFreeAllowanceBlockReason | "ok", number, number];
  } catch {
    const status = makeStatus({ unavailableReason: "redis_unavailable" });
    return {
      allowed: false,
      status,
      blockReason: "redis_unavailable",
    };
  }

  const [allowedRaw, rawReason, requestsUsedRaw, costUsedRaw] = result;
  const allowed = allowedRaw === 1;
  const requestsUsed = Math.max(0, Number(requestsUsedRaw ?? 0));
  const costUsedPoints = Math.max(0, Number(costUsedRaw ?? 0));
  const costRemainingPoints = Math.max(0, costLimitPoints - costUsedPoints);
  const blockReason = allowed ? undefined : rawReason;
  const consentRequired = blockReason === "consent_required";
  const nextStatus: PaidDailyFreeAllowanceStatus = makeStatus({
    available: (allowed || consentRequired) && costRemainingPoints > 0,
    requestsUsed,
    costUsedPoints,
    costUsedDollars: pointsToDollars(costUsedPoints),
    costRemainingPoints,
    costRemainingDollars: pointsToDollars(costRemainingPoints),
    ...(blockReason &&
      blockReason !== "ok" &&
      blockReason !== "consent_required" && {
        unavailableReason: blockReason,
      }),
  });

  return {
    allowed,
    status: nextStatus,
    ...(blockReason && blockReason !== "ok" && { blockReason }),
    ...(allowed && {
      redisReservation: {
        bucket,
        token: reservationToken,
      },
    }),
  };
}

export type PaidDailyFreeAllowanceReservationOwnership =
  | { owned: true }
  | {
      owned: false;
      reason: "reservation_unavailable" | "redis_unavailable";
    };

/**
 * Whether an admitted run still holds its exact original lease. A run that
 * resumes after waiting for the user keeps spending against the reservation
 * and cap it was admitted with; a lost, replaced, or settled lease means
 * another request may own the allowance, so the caller must stop instead of
 * reserving again or falling back to other billing.
 */
export async function verifyPaidDailyFreeAllowanceReservationOwnership(
  userId: string,
  reservation: PaidDailyFreeAllowanceReservation,
): Promise<PaidDailyFreeAllowanceReservationOwnership> {
  if (!reservation.allowed) {
    return { owned: false, reason: "reservation_unavailable" };
  }

  const redis = getRedisClient();
  const lease = reservation.redisReservation;
  if (!lease) {
    // Only a local run admitted without Redis has no lease to verify.
    const admittedWithoutRedis =
      process.env.NODE_ENV !== "production" &&
      reservation.status.rateLimitSkipped === true &&
      !redis;
    return admittedWithoutRedis
      ? { owned: true }
      : { owned: false, reason: "reservation_unavailable" };
  }
  if (!redis) return { owned: false, reason: "redis_unavailable" };

  const { reservationKey } = getPaidDailyFreeAllowanceKeys(
    userId,
    lease.bucket,
  );
  try {
    const matched = await redis.eval(
      VERIFY_PAID_DAILY_FREE_ALLOWANCE_RESERVATION_SCRIPT,
      [reservationKey],
      [lease.token],
    );
    return Number(matched) === 1
      ? { owned: true }
      : { owned: false, reason: "reservation_unavailable" };
  } catch {
    return { owned: false, reason: "redis_unavailable" };
  }
}

export async function recordPaidDailyFreeAllowanceCost(
  userId: string,
  costDollars: number,
  reservation?: PaidDailyFreeAllowanceReservation,
): Promise<PaidDailyFreeAllowanceCostRecordResult> {
  const costPoints = dollarsToPoints(costDollars);
  if (costPoints <= 0 && !reservation?.redisReservation) {
    return {
      recorded: true,
      costPoints: 0,
      costDollars: 0,
      nextCostPoints: 0,
      nextCostDollars: 0,
    };
  }

  const redis = getRedisClient();
  if (!redis) {
    if (process.env.NODE_ENV !== "production") {
      return {
        recorded: true,
        costPoints,
        costDollars: pointsToDollars(costPoints),
        nextCostPoints: costPoints,
        nextCostDollars: pointsToDollars(costPoints),
      };
    }
    return {
      recorded: false,
      costPoints,
      costDollars: pointsToDollars(costPoints),
      unavailableReason: "redis_unavailable",
    };
  }

  const { bucket: currentBucket, ttlMs } = getCurrentUtcDayWindow();
  const bucket = reservation?.redisReservation?.bucket ?? currentBucket;
  const { costKey, reservationKey, legacyReservationKey } =
    getPaidDailyFreeAllowanceKeys(userId, bucket);
  let nextCost: unknown;
  try {
    if (reservation?.redisReservation) {
      const [settledRaw, settledCostRaw] = (await redis.eval(
        SETTLE_PAID_DAILY_FREE_ALLOWANCE_RESERVATION_SCRIPT,
        [costKey, reservationKey, legacyReservationKey],
        [
          costPoints,
          Math.max(
            1,
            Date.parse(`${bucket}T00:00:00.000Z`) +
              24 * 60 * 60 * 1000 +
              PAID_DAILY_FREE_ALLOWANCE_AGENT_RESERVATION_TTL_MS -
              Date.now(),
          ),
          reservation.redisReservation.token,
        ],
      )) as [number, number];
      if (settledRaw !== 1) {
        return {
          recorded: false,
          costPoints,
          costDollars: pointsToDollars(costPoints),
          unavailableReason: "reservation_unavailable",
        };
      }
      nextCost = settledCostRaw;
    } else {
      nextCost = await redis.eval(
        RECORD_PAID_DAILY_FREE_ALLOWANCE_COST_SCRIPT,
        [costKey],
        [costPoints, ttlMs],
      );
    }
  } catch {
    return {
      recorded: false,
      costPoints,
      costDollars: pointsToDollars(costPoints),
      unavailableReason: "redis_unavailable",
    };
  }

  const nextCostPoints = Math.max(0, Number(nextCost ?? 0));
  return {
    recorded: true,
    costPoints,
    costDollars: pointsToDollars(costPoints),
    nextCostPoints,
    nextCostDollars: pointsToDollars(nextCostPoints),
  };
}

export function paidDailyFreeAllowanceStatusToMetadata(
  status: PaidDailyFreeAllowanceStatus,
): PaidDailyFreeAllowanceMetadata {
  return {
    type: status.type,
    available: status.available,
    requestsUsed: status.requestsUsed,
    costLimitDollars: status.costLimitDollars,
    costUsedDollars: status.costUsedDollars,
    costRemainingDollars: status.costRemainingDollars,
    resetTimestamp: status.resetTimestamp,
    ...(status.unavailableReason && {
      unavailableReason: status.unavailableReason,
    }),
    ...(status.rateLimitSkipped && { rateLimitSkipped: true }),
  };
}
