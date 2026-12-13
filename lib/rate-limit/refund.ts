import { randomUUID } from "node:crypto";
import { mergeIncludedDebits } from "./included-debit";
import type {
  IncludedUsageDebit,
  ExtraUsageDebit,
  RateLimitInfo,
  SubscriptionTier,
} from "@/types";
import { refundUsage, type UsageDeductionResult } from "./token-bucket";

export type UsageRefundOutcome = {
  status: "refunded" | "partial" | "failed" | "skipped";
  includedPointsRefunded: number;
  extraUsagePointsRefunded: number;
  includedPointsRemaining: number;
  extraUsagePointsRemaining: number;
};

/**
 * Tracks usage deductions and handles refunds on error.
 * Serializes concurrent refunds and keeps only unconfirmed amounts retryable.
 */
export class UsageRefundTracker {
  private pointsDeducted = 0;
  private includedUsageDebit?: IncludedUsageDebit;
  private extraUsagePointsDeducted = 0;
  private extraUsageDebits?: readonly ExtraUsageDebit[];
  private userId: string | undefined;
  private subscription: SubscriptionTier | undefined;
  private organizationId: string | undefined;
  private refundInFlight: Promise<UsageRefundOutcome> | undefined;
  private pendingIncludedRefund?: {
    id: string;
    points: number;
    debit?: IncludedUsageDebit;
  };

  /**
   * Set user context for refunds.
   */
  setUser(
    userId: string,
    subscription: SubscriptionTier,
    organizationId?: string,
  ): void {
    this.userId = userId;
    this.subscription = subscription;
    this.organizationId = organizationId;
  }

  /**
   * Record deductions from rate limit check.
   */
  recordDeductions(rateLimitInfo: RateLimitInfo): void {
    this.pointsDeducted = rateLimitInfo.pointsDeducted ?? 0;
    this.includedUsageDebit = rateLimitInfo.includedUsageDebit;
    this.extraUsagePointsDeducted = rateLimitInfo.extraUsagePointsDeducted ?? 0;
    this.extraUsageDebits = rateLimitInfo.extraUsageDebits;
  }

  /**
   * Add deductions performed after the initial rate-limit check.
   */
  addDeductions(
    deductions: Pick<
      UsageDeductionResult,
      | "includedPointsDeducted"
      | "includedUsageDebit"
      | "extraUsagePointsDeducted"
      | "extraUsageDebits"
    >,
  ): void {
    this.pointsDeducted += deductions.includedPointsDeducted ?? 0;
    this.includedUsageDebit = mergeIncludedDebits(
      this.includedUsageDebit,
      deductions.includedUsageDebit,
    );
    this.extraUsagePointsDeducted += deductions.extraUsagePointsDeducted ?? 0;
    if (deductions.extraUsageDebits) {
      this.extraUsageDebits = [
        ...(this.extraUsageDebits ?? []),
        ...deductions.extraUsageDebits,
      ];
    }
  }

  /**
   * Check if there are any deductions to refund.
   */
  hasDeductions(): boolean {
    return this.pointsDeducted > 0 || this.extraUsagePointsDeducted > 0;
  }

  /**
   * Refund all tracked deductions without duplicating confirmed refunds.
   * Call this from error handlers to restore credits on failure.
   */
  async refund(): Promise<void> {
    await this.refundWithResult();
  }

  /** Refund tracked deductions and report only amounts confirmed restored. */
  async refundWithResult(): Promise<UsageRefundOutcome> {
    if (this.refundInFlight) return this.refundInFlight;
    this.refundInFlight = this.performRefund().finally(() => {
      this.refundInFlight = undefined;
    });
    return this.refundInFlight;
  }

  private async performRefund(): Promise<UsageRefundOutcome> {
    const skipped = (): UsageRefundOutcome => ({
      status: "skipped",
      includedPointsRefunded: 0,
      extraUsagePointsRefunded: 0,
      includedPointsRemaining: this.pointsDeducted,
      extraUsagePointsRemaining: this.extraUsagePointsDeducted,
    });
    if (!this.hasDeductions()) return skipped();
    if (!this.userId || !this.subscription) {
      return skipped();
    }

    // Retry the exact same debit even if another step settles while awaiting Redis.
    const pending =
      this.pointsDeducted > 0
        ? (this.pendingIncludedRefund ??= {
            id: randomUUID(),
            points: this.pointsDeducted,
            debit: this.includedUsageDebit,
          })
        : undefined;
    let result;
    try {
      result = await refundUsage(
        this.userId,
        this.subscription,
        pending?.points ?? 0,
        this.extraUsagePointsDeducted,
        this.organizationId,
        pending?.id,
        this.extraUsageDebits,
        pending?.debit,
      );
    } catch (error) {
      console.error("Failed to refund usage:", error);
      return {
        status: "failed",
        includedPointsRefunded: 0,
        extraUsagePointsRefunded: 0,
        includedPointsRemaining: this.pointsDeducted,
        extraUsagePointsRemaining: this.extraUsagePointsDeducted,
      };
    }
    // Expired points are terminal, but must not be reported as restored.
    if (pending && !result.includedRefundFailed) {
      this.pointsDeducted = Math.max(0, this.pointsDeducted - pending.points);
      if (
        pending.debit &&
        this.includedUsageDebit?.cycleId === pending.debit.cycleId
      ) {
        const remainingPoints =
          this.includedUsageDebit.remainingPoints -
          pending.debit.remainingPoints;
        this.includedUsageDebit =
          remainingPoints > 0
            ? { ...this.includedUsageDebit, remainingPoints }
            : undefined;
      }
      this.pendingIncludedRefund = undefined;
    }
    this.extraUsagePointsDeducted = Math.max(
      0,
      this.extraUsagePointsDeducted - result.extraUsagePointsRefunded,
    );

    if (this.extraUsagePointsDeducted === 0) this.extraUsageDebits = undefined;

    const refundedAny =
      result.includedPointsRefunded > 0 || result.extraUsagePointsRefunded > 0;
    const hasRemaining = this.hasDeductions();
    return {
      status: hasRemaining
        ? refundedAny
          ? "partial"
          : "failed"
        : refundedAny
          ? "refunded"
          : "skipped",
      includedPointsRefunded: result.includedPointsRefunded,
      extraUsagePointsRefunded: result.extraUsagePointsRefunded,
      includedPointsRemaining: this.pointsDeducted,
      extraUsagePointsRemaining: this.extraUsagePointsDeducted,
    };
  }
}
