import { describe, expect, it } from "@jest/globals";
import {
  countDeclinedCards,
  scoreNewPayer,
  type NewPayerPayment,
  type NewPayerUsage,
} from "../new-payer-risk";

const PAID_AT = Date.UTC(2026, 11, 1, 12);
const HOUR = 60 * 60 * 1000;

const payment = (
  overrides: Partial<NewPayerPayment> = {},
): NewPayerPayment => ({
  paidAt: PAID_AT,
  amountCents: 2_500,
  riskLevel: "normal",
  wallet: null,
  declinedCardsBefore: 0,
  signedUpAt: PAID_AT - 30 * 24 * HOUR,
  ...overrides,
});

const usage = (overrides: Partial<NewPayerUsage> = {}): NewPayerUsage => ({
  usedBeforePaying: true,
  firstDayCostDollars: 3,
  firstDayChats: 2,
  ...overrides,
});

describe("scoreNewPayer", () => {
  it("leaves an ordinary $25 payer who tried the product first below review", () => {
    expect(scoreNewPayer(payment(), usage())).toEqual({
      points: 0,
      signals: [],
      wouldReview: false,
    });
  });

  it("sends the fraud pattern from the backtest to review", () => {
    // Elevated Radar risk after two declined cards, a large first purchase
    // within an hour of signup, no free use, and AI spend past the payment.
    const score = scoreNewPayer(
      payment({
        amountCents: 10_000,
        riskLevel: "elevated",
        declinedCardsBefore: 2,
        signedUpAt: PAID_AT - 20 * 60 * 1000,
      }),
      usage({
        usedBeforePaying: false,
        firstDayCostDollars: 120,
        firstDayChats: 14,
      }),
    );
    expect(score.signals).toEqual([
      "stripe_elevated_risk",
      "declined_cards_2",
      "first_payment_100_plus",
      "paid_within_hour_of_signup",
      "no_free_use_before_paying",
      "first_day_cost_over_paid",
      "first_day_cost_over_20",
      "first_day_10_chats",
    ]);
    expect(score.points).toBe(9.5);
    expect(score.wouldReview).toBe(true);
  });

  it("lets low-risk signals offset a single weak signal", () => {
    // No free use (+0.5) alone does not reach review; Apple Pay (-1) and a
    // small first payment (-1) pull the account further away.
    const score = scoreNewPayer(
      payment({ amountCents: 1_500, wallet: "apple_pay" }),
      usage({ usedBeforePaying: false }),
    );
    expect(score.points).toBe(-1.5);
    expect(score.wouldReview).toBe(false);
  });

  it("counts payment within an hour only when the signup time is known and earlier", () => {
    const signals = (signedUpAt: number | null) =>
      scoreNewPayer(payment({ signedUpAt }), usage()).signals;
    expect(signals(PAID_AT - 59 * 60 * 1000)).toContain(
      "paid_within_hour_of_signup",
    );
    expect(signals(PAID_AT - HOUR)).not.toContain("paid_within_hour_of_signup");
    expect(signals(null)).not.toContain("paid_within_hour_of_signup");
    expect(signals(PAID_AT + 1)).not.toContain("paid_within_hour_of_signup");
  });
});

describe("countDeclinedCards", () => {
  it("counts distinct cards behind failed charges only", () => {
    expect(
      countDeclinedCards([
        { status: "failed", fingerprint: "card_a" },
        { status: "failed", fingerprint: "card_a" },
        { status: "failed", fingerprint: "card_b" },
        { status: "succeeded", fingerprint: "card_c" },
        { status: "failed", fingerprint: null },
      ]),
    ).toBe(2);
  });
});
