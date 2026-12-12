import type { ExtraUsageRefundAllocation } from "@/types";
import {
  EXTRA_USAGE_MULTIPLIER,
  extraUsagePointsToDollars,
} from "@/convex/lib/extraUsagePricing";
import { getConvexClient } from "@/lib/db/convex-client";
import { api } from "@/convex/_generated/api";
import { phLogger } from "@/lib/posthog/server";
import { stringifyRedactedError } from "@/lib/utils/error-redaction";
import { createHash } from "node:crypto";

export { EXTRA_USAGE_MULTIPLIER };

const errorName = (error: unknown) =>
  error instanceof Error ? error.name : "UnknownError";

const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_ABORTED",
  "ABORT_ERR",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "CERT_HAS_EXPIRED",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
]);

/** Fetch hides network failures in cause/AggregateError. Inspect at most 16
 * nodes in total and emit only known codes, never nested messages or addresses. */
function networkErrorCodes(error: unknown): string[] | undefined {
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  const codes = new Set<string>();
  for (let index = 0; index < pending.length; index++) {
    const value = pending[index];
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    try {
      const entry = value as Record<string, unknown>;
      const code = entry.code;
      if (typeof code === "string" && NETWORK_ERROR_CODES.has(code)) {
        codes.add(code);
      }
      if (pending.length < 16) {
        const cause = entry.cause;
        if (cause != null) pending.push(cause);
      }
      if (pending.length < 16) {
        const errors = entry.errors;
        if (Array.isArray(errors)) {
          for (
            let child = 0;
            child < errors.length && pending.length < 16;
            child++
          ) {
            pending.push(errors[child]);
          }
        }
      }
    } catch {
      // Best-effort telemetry must not replace the original billing failure.
    }
  }
  return codes.size ? [...codes].sort() : undefined;
}

const logExtraUsageConvexFailure = ({
  event,
  message,
  userId,
  organizationId,
  amountPoints,
  usageSettlementId,
  settlementOperationId,
  convexFunction,
  operation,
  startedAt,
  error,
}: {
  event: string;
  message: string;
  userId?: string;
  organizationId?: string;
  amountPoints?: number;
  usageSettlementId?: string;
  settlementOperationId?: string;
  convexFunction: string;
  operation: string;
  startedAt: number;
  error: unknown;
}) => {
  phLogger.error(message, {
    event,
    userId,
    organization_id: organizationId,
    amount_points: amountPoints,
    usage_settlement_id: usageSettlementId,
    settlement_operation_id: settlementOperationId,
    convex_function: convexFunction,
    operation,
    component: "extra_usage",
    duration_ms: Date.now() - startedAt,
    // phLogger reserves error_name/error_message for the captured summary.
    convex_error_name: stringifyRedactedError(errorName(error)).slice(0, 128),
    convex_error_message: stringifyRedactedError(error).slice(0, 2_000),
    convex_network_error_codes: networkErrorCodes(error),
  });
};

export interface ExtraUsageBalance {
  balanceDollars: number;
  balancePoints: number;
  enabled: boolean;
  autoReloadEnabled: boolean;
  autoReloadThresholdDollars?: number;
  autoReloadThresholdPoints?: number;
  autoReloadAmountDollars?: number;
  monthlyCapDollars?: number;
  monthlySpentDollars?: number;
  monthlyRemainingDollars?: number;
}

export interface DeductBalanceResult {
  /** A rejected action may already have committed; never automatically debit it again. */
  outcomeUnknown?: boolean;
  success: boolean;
  newBalanceDollars: number;
  insufficientFunds: boolean;
  monthlyCapExceeded: boolean;
  autoReloadTriggered?: boolean;
  autoReloadResult?: {
    success: boolean;
    chargedAmountDollars?: number;
    reason?: string;
  };
  /** True if no deduction was performed (e.g., pointsUsed <= 0) */
  noOp?: boolean;
  /** Team-pool-only: per-member spending cap was the blocker */
  memberCapExceeded?: boolean;
  /** Team-pool-only: admin disabled this member's access to the pool */
  memberDisabled?: boolean;
  /** Team-pool-only: admin disabled the team pool entirely */
  poolDisabled?: boolean;
}

/** Closed, code-selected labels for the existing receipt verification branches. */
type ReceiptVerificationReason =
  | "verified_completed"
  | "receipt_absent"
  | "receipt_identity_mismatch"
  | "receipt_not_completed"
  | "receipt_result_missing"
  | "applied_debit_count_mismatch"
  | "debit_snapshot_missing"
  | "debit_delta_mismatch"
  | "debit_result_not_successful"
  | "denied_result_has_applied_debit"
  // The local deadline fired; this does not prove an upstream failure.
  | "read_deadline"
  | "read_error"
  | "verification_error";

/** Private to one deduction catch; never sent to Convex or returned. */
interface ReceiptVerificationObservation {
  reason?: ReceiptVerificationReason;
}

/** Report caller reconciliation, never receipt contents or a second exception. */
function logDeductionReconciliation(
  scope: "personal" | "team",
  settlementOperationId: string,
  verifiedResultSuccess: boolean | undefined,
  receiptVerificationReason: ReceiptVerificationReason | undefined,
) {
  try {
    // Shape cannot establish provenance. Fingerprint bounded UUID operation
    // forms for offline joins; never add a caller ID in plaintext.
    const safeOperationId =
      settlementOperationId.length <= 80 &&
      /^[a-z0-9:-]+$/i.test(settlementOperationId) &&
      (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        settlementOperationId,
      ) ||
        /^wallet-v1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:(?:step:[0-9]{1,16}|final)$/i.test(
          settlementOperationId,
        ));
    phLogger.info("Extra usage deduction reconciliation", {
      event: "extra_usage_deduction_reconciliation",
      reconciliation_diagnostic_version: 1,
      scope,
      ...(safeOperationId && {
        settlement_operation_fingerprint: createHash("sha256")
          .update(settlementOperationId)
          .digest("hex"),
      }),
      reconciliation_outcome:
        verifiedResultSuccess === undefined
          ? "unknown_noreplay"
          : "completed_receipt_verified",
      ...(verifiedResultSuccess !== undefined && {
        verified_result_success: verifiedResultSuccess,
      }),
      ...(receiptVerificationReason !== undefined && {
        receipt_verification_diagnostic_version: 1,
        receipt_verification_reason: receiptVerificationReason,
      }),
    });
  } catch {
    // Optional telemetry must not change the financial result or trigger replay.
  }
}

/** Read once after a lost acknowledgement. Never resume or replay a wallet action. */
async function reconcileCompletedDeduction(
  {
    userId,
    organizationId,
    pointsUsed,
    usageSettlementId,
    settlementOperationId,
  }: {
    userId: string;
    organizationId?: string;
    pointsUsed: number;
    usageSettlementId?: string;
    settlementOperationId: string;
  },
  observation: ReceiptVerificationObservation,
): Promise<DeductBalanceResult | undefined> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadlineFired = false;
  let receiptReturned = false;
  try {
    // The race also bounds a transport that does not honor cancellation. The
    // scoped client cannot change the singleton's options or retry an action.
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // Before abort(): an abort-aware read may reject inside abort() and
        // win the race, but this local deadline is still the cause.
        deadlineFired = true;
        controller.abort();
        reject(new Error("Settlement receipt read deadline exceeded"));
      }, 1500);
    });
    const receipt = await Promise.race([
      getConvexClient(controller.signal).query(
        api.settlementReceipts.getForBackend,
        {
          serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
          operation_id: settlementOperationId,
          user_id: userId,
          ...(organizationId !== undefined && {
            organization_id: organizationId,
          }),
        },
      ),
      deadline,
    ]);
    receiptReturned = true;
    // Same guards in the same short-circuit order; each failure only selects
    // its diagnostic label before the unchanged UNKNOWN return.
    if (!receipt) {
      observation.reason = "receipt_absent";
      return;
    }
    if (
      receipt.operation_id !== settlementOperationId ||
      receipt.user_id !== userId ||
      receipt.organization_id !== organizationId ||
      receipt.usage_settlement_id !== usageSettlementId ||
      receipt.amount_points !== pointsUsed
    ) {
      observation.reason = "receipt_identity_mismatch";
      return;
    }
    if (receipt.status !== "completed") {
      observation.reason = "receipt_not_completed";
      return;
    }
    if (!receipt.result) {
      observation.reason = "receipt_result_missing";
      return;
    }

    // Pending + applied proves a debit, not completion of the enclosing action
    // or its reload. Only a consistent completed result may clear UNKNOWN.
    const applied = receipt.debits.filter(
      (debit) => debit.outcome === "applied",
    );
    if (receipt.result.success) {
      const debit = applied[0];
      if (applied.length !== 1) {
        observation.reason = "applied_debit_count_mismatch";
        return;
      }
      if (
        debit.previous_balance_points === null ||
        debit.new_balance_points === null
      ) {
        observation.reason = "debit_snapshot_missing";
        return;
      }
      if (
        debit.previous_balance_points - debit.new_balance_points !==
        pointsUsed
      ) {
        observation.reason = "debit_delta_mismatch";
        return;
      }
      if (!debit.result.success) {
        observation.reason = "debit_result_not_successful";
        return;
      }
    } else if (applied.length !== 0) {
      observation.reason = "denied_result_has_applied_debit";
      return;
    }
    observation.reason = "verified_completed";
    return receipt.result;
  } catch {
    // Missing, pending, failed, or timed-out reads cannot prove non-application.
    // Preserve the original failure and the caller's no-adjustment fence.
    observation.reason = receiptReturned
      ? "verification_error"
      : deadlineFired
        ? "read_deadline"
        : "read_error";
    return;
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

/**
 * Convert points to dollars at the extra usage rate.
 * Points are internal units (1 point = $0.0001)
 */
export function pointsToDollars(points: number): number {
  return extraUsagePointsToDollars(points);
}

/**
 * Get user's extra usage balance and settings.
 * Used by the rate limit logic to check if user can use extra usage.
 */
export async function getExtraUsageBalance(
  userId: string,
): Promise<ExtraUsageBalance | null> {
  const startedAt = Date.now();
  try {
    const convex = getConvexClient();
    const settings = await convex.query(
      api.extraUsage.getExtraUsageBalanceForBackend,
      {
        serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
        userId,
      },
    );
    return {
      balanceDollars: settings.balanceDollars,
      balancePoints: settings.balancePoints,
      enabled: settings.enabled,
      autoReloadEnabled: settings.autoReloadEnabled,
      autoReloadThresholdDollars: settings.autoReloadThresholdDollars,
      autoReloadThresholdPoints: settings.autoReloadThresholdPoints,
      autoReloadAmountDollars: settings.autoReloadAmountDollars,
      monthlyCapDollars: settings.monthlyCapDollars,
      monthlySpentDollars: settings.monthlySpentDollars,
      monthlyRemainingDollars: settings.monthlyRemainingDollars,
    };
  } catch (error) {
    logExtraUsageConvexFailure({
      event: "extra_usage_balance_fetch_failed",
      message: "Extra usage balance fetch failed",
      userId,
      convexFunction: "extraUsage.getExtraUsageBalanceForBackend",
      operation: "get_extra_usage_balance",
      startedAt,
      error,
    });
    return null;
  }
}

/**
 * Deduct from user's prepaid balance for extra usage.
 * Also triggers auto-reload if enabled and balance is below threshold.
 * All logic is handled internally by the Convex action.
 *
 * Passes points directly to Convex to avoid precision loss from dollar conversion.
 *
 * @param userId - User ID
 * @param pointsUsed - Number of points to deduct
 */
export interface RefundBalanceResult {
  success: boolean;
  newBalanceDollars: number;
  /** True if no refund was performed (e.g., pointsToRefund <= 0) */
  noOp?: boolean;
}

/**
 * Refund points to user's prepaid balance (for failed requests).
 * This is the reverse of deductFromBalance.
 *
 * @param userId - User ID
 * @param pointsToRefund - Number of points to refund
 */
export async function refundToBalance(
  userId: string,
  pointsToRefund: number,
  debits?: readonly ExtraUsageRefundAllocation[],
): Promise<RefundBalanceResult> {
  // No-op: nothing to refund, balance unchanged (actual balance not fetched to avoid extra call)
  if (pointsToRefund <= 0) {
    return {
      success: true,
      newBalanceDollars: 0,
      noOp: true,
    };
  }

  const startedAt = Date.now();
  try {
    const convex = getConvexClient();

    const result = await convex.mutation(api.extraUsage.refundPoints, {
      serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
      userId,
      amountPoints: pointsToRefund,
      ...(debits && { debits: [...debits] }),
    });

    return {
      success: result.success,
      newBalanceDollars: result.newBalanceDollars,
    };
  } catch (error) {
    logExtraUsageConvexFailure({
      event: "extra_usage_refund_failed",
      message: "Extra usage refund failed",
      userId,
      amountPoints: pointsToRefund,
      convexFunction: "extraUsage.refundPoints",
      operation: "refund_extra_usage_balance",
      startedAt,
      error,
    });
    return {
      success: false,
      newBalanceDollars: 0,
    };
  }
}

/**
 * Deduct from user's prepaid balance for extra usage.
 * Also triggers auto-reload if enabled and balance is below threshold.
 * All logic is handled internally by the Convex action.
 *
 * Passes points directly to Convex to avoid precision loss from dollar conversion.
 *
 * @param userId - User ID
 * @param pointsUsed - Number of points to deduct
 */
export async function deductFromBalance(
  userId: string,
  pointsUsed: number,
  usageSettlementId?: string,
  settlementOperationId = crypto.randomUUID(),
): Promise<DeductBalanceResult> {
  // No-op: nothing to deduct, balance unchanged (actual balance not fetched to avoid extra call)
  if (pointsUsed <= 0) {
    return {
      success: true,
      newBalanceDollars: 0,
      insufficientFunds: false,
      monthlyCapExceeded: false,
      noOp: true,
    };
  }

  const startedAt = Date.now();
  try {
    const convex = getConvexClient();

    // Use the Convex action that handles deduction + auto-reload internally
    // Pass points directly to avoid precision loss from dollar conversion
    const result = await convex.action(
      api.extraUsageActions.deductWithAutoReload,
      {
        serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
        userId,
        amountPoints: pointsUsed,
        usageSettlementId,
        settlementOperationId,
      },
    );

    return {
      success: result.success,
      newBalanceDollars: result.newBalanceDollars,
      insufficientFunds: result.insufficientFunds,
      monthlyCapExceeded: result.monthlyCapExceeded,
      autoReloadTriggered: result.autoReloadTriggered,
      autoReloadResult: result.autoReloadResult,
    };
  } catch (error) {
    logExtraUsageConvexFailure({
      event: "extra_usage_deduction_failed",
      message: "Extra usage deduction failed",
      userId,
      amountPoints: pointsUsed,
      usageSettlementId,
      settlementOperationId,
      convexFunction: "extraUsageActions.deductWithAutoReload",
      operation: "deduct_extra_usage_balance",
      startedAt,
      error,
    });
    const receiptVerification: ReceiptVerificationObservation = {};
    const completed = await reconcileCompletedDeduction(
      {
        userId,
        pointsUsed,
        usageSettlementId,
        settlementOperationId,
      },
      receiptVerification,
    );
    logDeductionReconciliation(
      "personal",
      settlementOperationId,
      completed?.success,
      receiptVerification.reason,
    );
    if (completed) return completed;
    // Do NOT report as insufficientFunds — this was a service error, not an
    // empty balance. Returning insufficientFunds: false lets the caller
    // distinguish transient failures from actual balance exhaustion.
    return {
      success: false,
      newBalanceDollars: 0,
      insufficientFunds: false,
      monthlyCapExceeded: false,
      outcomeUnknown: true,
    };
  }
}

// =============================================================================
// Team-pool variants
// Same shape as the per-user functions above but org-scoped: balance lives on
// the org and per-member caps are enforced inside the Convex mutation.
// =============================================================================

export interface TeamExtraUsageState {
  enabled: boolean;
  balanceDollars: number;
  balancePoints: number;
  autoReloadEnabled: boolean;
  memberDisabled: boolean;
  monthlyCapDollars?: number;
  monthlySpentDollars?: number;
  memberMonthlyLimitDollars?: number;
  memberMonthlySpentDollars?: number;
  monthlyRemainingDollars?: number;
}

/**
 * Get the org's team-pool state plus this member's disabled flag.
 * Used by the rate limiter to build the ExtraUsageConfig for team users.
 */
export async function getTeamExtraUsageState(
  organizationId: string,
  userId: string,
): Promise<TeamExtraUsageState | null> {
  const startedAt = Date.now();
  try {
    const convex = getConvexClient();
    const state = await convex.query(
      api.teamExtraUsage.getTeamExtraUsageStateForBackend,
      {
        serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
        organizationId,
        userId,
      },
    );
    return {
      enabled: state.enabled,
      balanceDollars: state.balanceDollars,
      balancePoints: state.balancePoints,
      autoReloadEnabled: state.autoReloadEnabled,
      memberDisabled: state.memberDisabled,
      monthlyCapDollars: state.monthlyCapDollars,
      monthlySpentDollars: state.monthlySpentDollars,
      memberMonthlyLimitDollars: state.memberMonthlyLimitDollars,
      memberMonthlySpentDollars: state.memberMonthlySpentDollars,
      monthlyRemainingDollars: state.monthlyRemainingDollars,
    };
  } catch (error) {
    logExtraUsageConvexFailure({
      event: "team_extra_usage_state_fetch_failed",
      message: "Team extra usage state fetch failed",
      userId,
      organizationId,
      convexFunction: "teamExtraUsage.getTeamExtraUsageStateForBackend",
      operation: "get_team_extra_usage_state",
      startedAt,
      error,
    });
    return null;
  }
}

/**
 * Deduct from team balance for a specific member. Enforces per-member cap,
 * member-disabled flag, and team-wide cap. Triggers auto-reload on the org's
 * Stripe customer when applicable.
 */
export async function deductFromTeamBalance(
  organizationId: string,
  userId: string,
  pointsUsed: number,
  usageSettlementId?: string,
  settlementOperationId = crypto.randomUUID(),
): Promise<DeductBalanceResult> {
  if (pointsUsed <= 0) {
    return {
      success: true,
      newBalanceDollars: 0,
      insufficientFunds: false,
      monthlyCapExceeded: false,
      noOp: true,
    };
  }

  const startedAt = Date.now();
  try {
    const convex = getConvexClient();
    const result = await convex.action(
      api.teamExtraUsageActions.deductWithAutoReloadForTeam,
      {
        serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
        organizationId,
        userId,
        amountPoints: pointsUsed,
        usageSettlementId,
        settlementOperationId,
      },
    );

    return {
      success: result.success,
      newBalanceDollars: result.newBalanceDollars,
      insufficientFunds: result.insufficientFunds,
      monthlyCapExceeded: result.monthlyCapExceeded,
      autoReloadTriggered: result.autoReloadTriggered,
      autoReloadResult: result.autoReloadResult,
      memberCapExceeded: result.memberCapExceeded,
      memberDisabled: result.memberDisabled,
      poolDisabled: result.poolDisabled,
    };
  } catch (error) {
    logExtraUsageConvexFailure({
      event: "team_extra_usage_deduction_failed",
      message: "Team extra usage deduction failed",
      userId,
      organizationId,
      amountPoints: pointsUsed,
      usageSettlementId,
      settlementOperationId,
      convexFunction: "teamExtraUsageActions.deductWithAutoReloadForTeam",
      operation: "deduct_team_extra_usage_balance",
      startedAt,
      error,
    });
    const receiptVerification: ReceiptVerificationObservation = {};
    const completed = await reconcileCompletedDeduction(
      {
        userId,
        organizationId,
        pointsUsed,
        usageSettlementId,
        settlementOperationId,
      },
      receiptVerification,
    );
    logDeductionReconciliation(
      "team",
      settlementOperationId,
      completed?.success,
      receiptVerification.reason,
    );
    if (completed) return completed;
    return {
      success: false,
      newBalanceDollars: 0,
      insufficientFunds: false,
      monthlyCapExceeded: false,
      outcomeUnknown: true,
    };
  }
}

/**
 * Refund points to the team wallet and release any proven same-month spend.
 */
export async function refundToTeamBalance(
  organizationId: string,
  userId: string,
  pointsToRefund: number,
  debits?: readonly ExtraUsageRefundAllocation[],
): Promise<RefundBalanceResult> {
  if (pointsToRefund <= 0) {
    return {
      success: true,
      newBalanceDollars: 0,
      noOp: true,
    };
  }

  const startedAt = Date.now();
  try {
    const convex = getConvexClient();
    const result = await convex.mutation(api.teamExtraUsage.refundTeamPoints, {
      serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
      organizationId,
      userId,
      amountPoints: pointsToRefund,
      ...(debits && { debits: [...debits] }),
    });
    return {
      success: result.success,
      newBalanceDollars: result.newBalanceDollars,
    };
  } catch (error) {
    logExtraUsageConvexFailure({
      event: "team_extra_usage_refund_failed",
      message: "Team extra usage refund failed",
      userId,
      organizationId,
      amountPoints: pointsToRefund,
      convexFunction: "teamExtraUsage.refundTeamPoints",
      operation: "refund_team_extra_usage_balance",
      startedAt,
      error,
    });
    return {
      success: false,
      newBalanceDollars: 0,
    };
  }
}
