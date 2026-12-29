import type {
  CancellationReasonCategory,
  CancellationReasonSubcategory,
} from "@/lib/billing/cancellation-reasons";
import type {
  DowngradeOfferIneligibilityReason,
  DowngradeOfferTiming,
  PauseDurationMonths,
  PauseOfferIneligibilityReason,
} from "@/lib/billing/retention-offers";
import type { SubscriptionTier } from "@/types";

export type SubscriptionPauseStatusSummary = {
  months: PauseDurationMonths;
  /** When the paid period ends and the pause takes effect (ms). */
  pauseEffectiveAt?: number;
  /** When the plan resumes automatically (ms). */
  resumeAt: number;
};

/** Display only. The server rechecks the current pending update before redirecting. */
export type PendingUltraUpgrade = {
  fromTier: "pro" | "pro-plus";
  invoiceId: string;
  plan: "ultra-monthly-plan" | "ultra-yearly-plan";
  amountRemaining: number; // USD cents
  expiresAt: number; // milliseconds
  action: "authenticate" | "retry_authentication" | "payment_method";
};

export type SubscriptionCancellationStatus = {
  pendingUltraUpgrade?: PendingUltraUpgrade;
  upgradeLookupUnavailable?: boolean;
  /** Present for former subscribers too; billing management must remain available. */
  billingAccountAvailable?: boolean;
  /** New checkout is blocked by the existing canceled-renewal safety guard. */
  checkoutRequiresReview?: boolean;
  /** Payment-history lookup failed; review is required without asserting an unpaid invoice. */
  billingReviewUnavailable?: boolean;
  /** A paid personal monthly subscription eligible for a same-tier annual quote. */
  canSwitchToAnnual?: boolean;
  hasActiveSubscription: boolean;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd?: number;
  subscriptionStatus?: "active" | "trialing" | "past_due" | "unpaid";
  latestInvoiceId?: string;
  /** Verified subscription for the latest automatic renewal. Analytics only. */
  renewalSubscriptionId?: string;
  /** Current automatic renewal is still open and unpaid. Never grants access. */
  renewalPaymentRequired?: boolean;
  renewalInvoicePayable?: boolean;
  /** Actual invoice balance, in Stripe's currency minor units, not the plan price. */
  renewalInvoiceAmountRemaining?: number;
  renewalInvoiceCurrency?: string;
  /** Stripe reports the latest renewal invoice paid. */
  renewalInvoicePaid?: boolean;
  /** Safe summary of the latest attempt on the open renewal invoice. */
  renewalPaymentFailure?:
    "insufficient_funds" | "authentication_required" | "declined";
  /** Stripe's next automatic retry of the open renewal (ms), only when in the future. */
  renewalNextPaymentAttempt?: number;
  stripePriceId?: string;
  stripePriceLookupKey?: string;
  renewalAmountDollars?: number;
  renewalCurrency?: string;
  renewalInterval?: string;
  renewalIntervalCount?: number;
  /** Present when the scheduled cancellation is a retention pause. */
  pause?: SubscriptionPauseStatusSummary;
  /** Present when a cheaper plan is scheduled for the next renewal. */
  pendingPlanChange?: SubscriptionPendingPlanChange;
  /** Present when a failed Ultra renewal can be replaced by Pro+ today. */
  renewalSwitch?: RenewalSwitchOffer;
};

/** Display only. The server rechecks eligibility before canceling anything. */
export type RenewalSwitchOffer = {
  targetPlan: "pro-plus-monthly-plan";
  targetAmountDollars: number;
  currency: string;
};

export type BillingPortalFlow = "payment_method";
export type BillingRecoverySurface =
  "account_settings" | "blocked_chat" | "chat_notice" | "pricing_dialog";
export type BillingPortalOptions = {
  /** Displayed invoice hint for analytics only. Never selects what Stripe bills. */
  renewalInvoiceId?: string;
  surface?: BillingRecoverySurface;
  returnPath?: string;
};

export type KeepSubscriptionResult = {
  kept: true;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd?: number;
  alreadyKept: boolean;
  /** True when keeping the plan also cancelled a scheduled pause. */
  pauseCanceled?: boolean;
  /** True when keeping the plan cancelled a scheduled downgrade. */
  planChangeCanceled?: boolean;
};

export type CancellationReasonInput = {
  reasonCategory: CancellationReasonCategory;
  reasonSubcategory: CancellationReasonSubcategory;
  reasonDetails: string;
};

export type CancelSubscriptionInput = {
  cancellationReason: CancellationReasonInput;
};

export type CancelSubscriptionResult = {
  canceled: true;
  cancelAtPeriodEnd: boolean;
  currentPeriodEnd?: number;
  alreadyScheduled: boolean;
};

export type GetRetentionOffersInput = {
  reasonCategory: CancellationReasonCategory;
  /** Optional follow-up answer; it can rule an offer out. */
  reasonSubcategory?: CancellationReasonSubcategory;
};

export type RetentionPauseOption = {
  months: PauseDurationMonths;
  resumeAt: number;
};

export type RetentionPauseOffer = {
  eligible: boolean;
  reason?: PauseOfferIneligibilityReason;
  pauseEffectiveAt?: number;
  options: RetentionPauseOption[];
};

export type RetentionDowngradeOffer =
  | {
      eligible: true;
      targetTier: SubscriptionTier;
      targetPlan: string;
      targetAmountDollars?: number;
      currentAmountDollars?: number;
      currency?: string;
      /**
       * `period_end`: keep the current plan, then renew at the cheaper price.
       * `now`: the renewal payment failed, so accepting cancels the unpaid
       * plan and the cheaper plan starts through checkout.
       */
      timing: DowngradeOfferTiming;
      /**
       * When a scheduled switch takes effect: the current paid-through date
       * (ms). Absent for `now`.
       */
      effectiveAt?: number;
      /**
       * Stripe's preview of the first invoice on the cheaper plan, present
       * only when it was verified against the target price, currency and
       * renewal date. Otherwise show `targetAmountDollars` as the regular
       * monthly rate, not as the charge.
       */
      renewalCharge?: RetentionDowngradeRenewalCharge;
    }
  | { eligible: false; reason: DowngradeOfferIneligibilityReason };

export type RetentionDowngradeRenewalCharge = {
  /** Invoice amount due, including tax, discounts and account credit. */
  amountDollars: number;
  currency: string;
  /** When Stripe would attempt the charge: the cheaper plan's start (ms). */
  chargeAt: number;
};

export type RetentionOffers = {
  offersEnabled: boolean;
  subscriptionTier?: SubscriptionTier;
  plan?: string;
  pause: RetentionPauseOffer;
  downgrade: RetentionDowngradeOffer;
};

export type DowngradeSubscriptionInput = (
  | { cancellationReason: CancellationReasonInput }
  /** Accepted on a failed-renewal notice, which has no cancellation survey. */
  | { renewalSwitchSurface: BillingRecoverySurface }
) & {
  /** Opaque UUID of the offer impression being accepted. Analytics only. */
  offerImpressionId?: string;
  /**
   * The timing of the offer the customer accepted. The server refuses the
   * switch if the subscription now calls for the other timing. Omitted means
   * `period_end`, the only timing older clients show.
   */
  offerTiming?: DowngradeOfferTiming;
};

type DowngradeSubscriptionTarget = {
  fromTier?: SubscriptionTier;
  toTier: SubscriptionTier;
  toPlan: string;
  targetAmountDollars?: number;
  currency?: string;
};

export type ScheduledDowngradeSubscriptionResult =
  DowngradeSubscriptionTarget & {
    scheduled: true;
    timing: "period_end";
    /** When the cheaper plan takes effect (ms). */
    effectiveAt: number;
  };

export type ImmediateDowngradeSubscriptionResult =
  DowngradeSubscriptionTarget & {
    /**
     * The unpaid plan is canceled. The cheaper plan starts only once the
     * customer completes checkout for `toPlan`.
     */
    scheduled: false;
    timing: "now";
    checkoutRequired: true;
  };

export type DowngradeSubscriptionResult =
  ScheduledDowngradeSubscriptionResult | ImmediateDowngradeSubscriptionResult;

/** A plan change already scheduled on the subscription. */
export type SubscriptionPendingPlanChange = {
  targetTier?: SubscriptionTier;
  targetPlan?: string;
  targetAmountDollars?: number;
  currency?: string;
  effectiveAt: number;
};

export type PauseSubscriptionInput = {
  months: PauseDurationMonths;
  cancellationReason: CancellationReasonInput;
};

export type PauseSubscriptionResult = {
  paused: true;
  months: PauseDurationMonths;
  pauseEffectiveAt: number;
  resumeAt: number;
  alreadyScheduled: boolean;
};

export type ResumeSubscriptionResult =
  | {
      resumed: true;
      stripeSubscriptionId?: string;
      /** The customer already had a live subscription, so nothing was created. */
      alreadyActive: boolean;
    }
  | {
      /** Nothing was charged; the plan resumes once this invoice is paid. */
      resumed: false;
      /** Stripe-hosted invoice page (https://invoice.stripe.com only). */
      paymentUrl: string;
    };
