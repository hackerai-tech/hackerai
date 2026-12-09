import { describe, expect, it } from "@jest/globals";

import {
  PAUSE_COOLDOWN_DAYS,
  evaluateDowngradeOfferEligibility,
  retentionDowngradeFromMetadata,
  retentionDowngradeMetadata,
  type DowngradeOfferEligibilityInput,
  addUtcMonths,
  clearedSubscriptionPauseMetadata,
  computePauseResumeAt,
  evaluatePauseOfferEligibility,
  isPauseDurationMonths,
  subscriptionPauseFromMetadata,
  subscriptionPauseMetadata,
  type PauseOfferEligibilityInput,
} from "@/lib/billing/retention-offers";

const NOW = Date.UTC(2026, 8, 4, 12);

function eligibilityInput(
  overrides: Partial<PauseOfferEligibilityInput> = {},
): PauseOfferEligibilityInput {
  return {
    offersEnabled: true,
    tier: "pro-plus",
    billingInterval: "month",
    billingIntervalCount: 1,
    subscriptionStatus: "active",
    cancelAtPeriodEnd: false,
    quantity: 1,
    reasonCategory: "too_expensive",
    currentPeriodEndMs: NOW + 10 * 86_400_000,
    lastPauseRequestedAtMs: undefined,
    nowMs: NOW,
    ...overrides,
  };
}

describe("evaluatePauseOfferEligibility", () => {
  it("offers a pause to an eligible individual monthly canceller", () => {
    for (const tier of ["pro", "pro-plus", "ultra"] as const) {
      expect(evaluatePauseOfferEligibility(eligibilityInput({ tier }))).toEqual(
        { eligible: true },
      );
    }
  });

  it("shows nothing when the rollout flag is off", () => {
    expect(
      evaluatePauseOfferEligibility(eligibilityInput({ offersEnabled: false })),
    ).toEqual({ eligible: false, reason: "offers_disabled" });
  });

  it("does not offer a pause for yearly, team, or overdue subscriptions", () => {
    expect(
      evaluatePauseOfferEligibility(
        eligibilityInput({ billingInterval: "year" }),
      ),
    ).toEqual({ eligible: false, reason: "unsupported_billing_interval" });
    expect(
      evaluatePauseOfferEligibility(
        eligibilityInput({ tier: "team", quantity: 3 }),
      ),
    ).toEqual({ eligible: false, reason: "multi_seat" });
    expect(
      evaluatePauseOfferEligibility(
        eligibilityInput({ tier: "team", quantity: 1 }),
      ),
    ).toEqual({ eligible: false, reason: "unsupported_tier" });
    expect(
      evaluatePauseOfferEligibility(
        eligibilityInput({ subscriptionStatus: "past_due" }),
      ),
    ).toEqual({ eligible: false, reason: "subscription_not_active" });
    expect(
      evaluatePauseOfferEligibility(
        eligibilityInput({ cancelAtPeriodEnd: true }),
      ),
    ).toEqual({ eligible: false, reason: "cancellation_already_scheduled" });
  });

  it("matches the offer to the cancellation reason", () => {
    expect(
      evaluatePauseOfferEligibility(
        eligibilityInput({ reasonCategory: "results_not_good_enough" }),
      ),
    ).toEqual({ eligible: false, reason: "reason_not_applicable" });
    expect(
      evaluatePauseOfferEligibility(
        eligibilityInput({ reasonCategory: "temporary_pause" }),
      ),
    ).toEqual({ eligible: true });
    expect(
      evaluatePauseOfferEligibility(
        eligibilityInput({ reasonCategory: "not_using_enough" }),
      ),
    ).toEqual({ eligible: true });
  });

  it("enforces the pause cooldown", () => {
    expect(
      evaluatePauseOfferEligibility(
        eligibilityInput({
          lastPauseRequestedAtMs: NOW - (PAUSE_COOLDOWN_DAYS - 1) * 86_400_000,
        }),
      ),
    ).toEqual({ eligible: false, reason: "pause_cooldown" });
    expect(
      evaluatePauseOfferEligibility(
        eligibilityInput({
          lastPauseRequestedAtMs: NOW - (PAUSE_COOLDOWN_DAYS + 1) * 86_400_000,
        }),
      ),
    ).toEqual({ eligible: true });
  });

  it("requires a paid-through date to schedule a pause", () => {
    expect(
      evaluatePauseOfferEligibility(
        eligibilityInput({ currentPeriodEndMs: undefined }),
      ),
    ).toEqual({ eligible: false, reason: "missing_period_end" });
  });
});

function downgradeInput(
  overrides: Partial<DowngradeOfferEligibilityInput> = {},
): DowngradeOfferEligibilityInput {
  return {
    offersEnabled: true,
    tier: "pro-plus",
    billingInterval: "month",
    billingIntervalCount: 1,
    subscriptionStatus: "active",
    cancelAtPeriodEnd: false,
    quantity: 1,
    reasonCategory: "too_expensive",
    downgradeAlreadyScheduled: false,
    currentPeriodEndMs: NOW + 10 * 86_400_000,
    ...overrides,
  };
}

describe("evaluateDowngradeOfferEligibility", () => {
  it("offers one tier down for Pro+ and Ultra monthly cancellers", () => {
    expect(evaluateDowngradeOfferEligibility(downgradeInput())).toEqual({
      eligible: true,
      target: { tier: "pro", lookupKey: "pro-monthly-plan" },
      timing: "period_end",
    });
    expect(
      evaluateDowngradeOfferEligibility(downgradeInput({ tier: "ultra" })),
    ).toEqual({
      eligible: true,
      target: { tier: "pro-plus", lookupKey: "pro-plus-monthly-plan" },
      timing: "period_end",
    });
  });

  it("offers an immediate switch when the renewal payment failed", () => {
    for (const subscriptionStatus of ["past_due", "unpaid"] as const) {
      // There is no paid period to keep, so no paid-through date is needed.
      expect(
        evaluateDowngradeOfferEligibility(
          downgradeInput({
            tier: "ultra",
            subscriptionStatus,
            currentPeriodEndMs: undefined,
          }),
        ),
      ).toEqual({
        eligible: true,
        target: { tier: "pro-plus", lookupKey: "pro-plus-monthly-plan" },
        timing: "now",
      });
    }
    // The other rules still apply to a failed renewal.
    expect(
      evaluateDowngradeOfferEligibility(
        downgradeInput({
          subscriptionStatus: "past_due",
          reasonCategory: "hit_usage_limits",
          reasonPolicy: "all_reasons",
        }),
      ),
    ).toEqual({ eligible: false, reason: "reason_not_applicable" });
    expect(
      evaluateDowngradeOfferEligibility(
        downgradeInput({ subscriptionStatus: "past_due", tier: "pro" }),
      ),
    ).toEqual({ eligible: false, reason: "no_downgrade_target" });
    for (const subscriptionStatus of [
      "incomplete",
      "incomplete_expired",
      "canceled",
      "paused",
    ] as const) {
      expect(
        evaluateDowngradeOfferEligibility(
          downgradeInput({ subscriptionStatus }),
        ),
      ).toEqual({ eligible: false, reason: "subscription_not_active" });
    }
    expect(
      evaluateDowngradeOfferEligibility(
        downgradeInput({ currentPeriodEndMs: undefined }),
      ),
    ).toEqual({ eligible: false, reason: "missing_period_end" });
  });

  it("has no downgrade for Pro, Team, or free", () => {
    for (const tier of ["pro", "team", "free", undefined] as const) {
      expect(
        evaluateDowngradeOfferEligibility(downgradeInput({ tier })),
      ).toEqual({ eligible: false, reason: "no_downgrade_target" });
    }
  });

  it("matches the offer to price-related reasons only", () => {
    expect(
      evaluateDowngradeOfferEligibility(
        downgradeInput({ reasonCategory: "hit_usage_limits" }),
      ),
    ).toEqual({ eligible: false, reason: "reason_not_applicable" });
    expect(
      evaluateDowngradeOfferEligibility(
        downgradeInput({ reasonCategory: "not_using_enough" }),
      ).eligible,
    ).toBe(true);
  });

  it("applies the shared subscription rules and the one-per-subscription rule", () => {
    expect(
      evaluateDowngradeOfferEligibility(
        downgradeInput({ offersEnabled: false }),
      ),
    ).toEqual({ eligible: false, reason: "offers_disabled" });
    expect(
      evaluateDowngradeOfferEligibility(
        downgradeInput({ billingInterval: "year" }),
      ),
    ).toEqual({ eligible: false, reason: "unsupported_billing_interval" });
    expect(
      evaluateDowngradeOfferEligibility(
        downgradeInput({ cancelAtPeriodEnd: true }),
      ),
    ).toEqual({ eligible: false, reason: "cancellation_already_scheduled" });
    expect(
      evaluateDowngradeOfferEligibility(
        downgradeInput({ downgradeAlreadyScheduled: true }),
      ),
    ).toEqual({ eligible: false, reason: "downgrade_already_scheduled" });
  });

  it("widens the reasons under the all_reasons policy but never for usage limits", () => {
    for (const reasonCategory of [
      "missing_feature",
      "switched_tool",
      "temporary_pause",
    ] as const) {
      expect(
        evaluateDowngradeOfferEligibility(
          downgradeInput({ reasonCategory, reasonPolicy: "all_reasons" }),
        ).eligible,
      ).toBe(true);
      expect(
        evaluateDowngradeOfferEligibility(downgradeInput({ reasonCategory })),
      ).toEqual({ eligible: false, reason: "reason_not_applicable" });
    }
    expect(
      evaluateDowngradeOfferEligibility(
        downgradeInput({
          reasonCategory: "hit_usage_limits",
          reasonPolicy: "all_reasons",
        }),
      ),
    ).toEqual({ eligible: false, reason: "reason_not_applicable" });
  });

  it("never offers a smaller allowance to someone short on included usage", () => {
    for (const reasonCategory of ["too_expensive", "other"] as const) {
      expect(
        evaluateDowngradeOfferEligibility(
          downgradeInput({
            reasonCategory,
            reasonSubcategory: "insufficient_included_usage",
            reasonPolicy: "all_reasons",
          }),
        ),
      ).toEqual({ eligible: false, reason: "insufficient_included_usage" });
    }
    expect(
      evaluateDowngradeOfferEligibility(
        downgradeInput({
          reasonCategory: "too_expensive",
          reasonSubcategory: "too_expensive_low_frequency",
        }),
      ).eligible,
    ).toBe(true);
  });

  it("requires a paid-through date to schedule the switch", () => {
    expect(
      evaluateDowngradeOfferEligibility(
        downgradeInput({ currentPeriodEndMs: undefined }),
      ),
    ).toEqual({ eligible: false, reason: "missing_period_end" });
  });

  it("round-trips the downgrade acceptance metadata", () => {
    const metadata = retentionDowngradeMetadata({
      fromPlan: "pro-plus-monthly-plan",
      scheduledAtMs: NOW,
    });
    expect(retentionDowngradeFromMetadata(metadata as never)).toEqual({
      fromPlan: "pro-plus-monthly-plan",
      scheduledAtMs: NOW,
    });
    expect(retentionDowngradeFromMetadata({})).toBeNull();
  });
});

describe("pause date math", () => {
  it("adds calendar months and clamps to the shorter month", () => {
    expect(addUtcMonths(Date.UTC(2026, 0, 31, 9, 30), 1)).toBe(
      Date.UTC(2026, 1, 28, 9, 30),
    );
    expect(computePauseResumeAt(Date.UTC(2026, 10, 15), 3)).toBe(
      Date.UTC(2027, 1, 15),
    );
  });

  it("only accepts the supported pause durations", () => {
    expect(isPauseDurationMonths(1)).toBe(true);
    expect(isPauseDurationMonths(3)).toBe(true);
    expect(isPauseDurationMonths(4)).toBe(false);
    expect(isPauseDurationMonths("2")).toBe(false);
  });
});

describe("Stripe metadata round trips", () => {
  it("serialises and reads a scheduled pause", () => {
    const metadata = subscriptionPauseMetadata({
      pauseId: "pause_1",
      months: 2,
      resumeAtMs: NOW + 60 * 86_400_000,
      requestedAtMs: NOW,
    });

    expect(subscriptionPauseFromMetadata(metadata as never)).toEqual({
      pauseId: "pause_1",
      months: 2,
      resumeAtMs: NOW + 60 * 86_400_000,
      requestedAtMs: NOW,
    });
    expect(
      subscriptionPauseFromMetadata({ hackeraiPauseMonths: "9" } as never),
    ).toBeNull();
    expect(
      Object.values(clearedSubscriptionPauseMetadata()).every(
        (value) => value === "",
      ),
    ).toBe(true);
  });
});
