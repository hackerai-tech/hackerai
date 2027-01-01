/** @jest-environment node */

import type Stripe from "stripe";
import { checkoutRecoveryRequest } from "../checkout-recovery";
import {
  buildCheckoutAuthImmediateEmail,
  checkoutRecoveryResumeUrl,
} from "../../checkout-recovery-mail";

const EXPIRES_AT = 1_790_000_000;
const expired = (overrides: Partial<Stripe.Checkout.Session> = {}) =>
  ({
    id: "cs_test_1",
    mode: "subscription",
    status: "expired",
    payment_status: "unpaid",
    customer: "cus_1",
    expires_at: EXPIRES_AT,
    success_url: "https://preview.example.test/c/chat_1?refresh=entitlements",
    consent: { promotions: "opt_in", terms_of_service: null },
    consent_collection: {
      promotions: "auto",
      terms_of_service: "none",
      payment_method_reuse_agreement: null,
    },
    metadata: {
      userId: "user_1",
      requestedPlan: "team-monthly-plan",
      checkoutType: "new_subscription",
    },
    ...overrides,
  }) as Stripe.Checkout.Session;

describe("checkoutRecoveryRequest", () => {
  it("identifies the expired checkout and its original consent", () => {
    expect(checkoutRecoveryRequest(expired(), EXPIRES_AT)).toEqual({
      sessionId: "cs_test_1",
      userId: "user_1",
      customerId: "cus_1",
      requestedPlan: "team-monthly-plan",
      appUrl: "https://preview.example.test",
      promotionsConsent: "opt_in",
    });
  });

  it.each([
    ["a paid session", { payment_status: "paid" }],
    ["an extra-usage purchase", { mode: "payment" }],
    ["a session not started by /api/subscribe", { metadata: { userId: "u" } }],
    [
      "a session created before the promotions checkbox shipped",
      { consent: null, consent_collection: null },
    ],
    [
      "a session created without the promotions checkbox",
      {
        consent: null,
        metadata: {
          userId: "user_1",
          requestedPlan: "pro-monthly-plan",
          checkoutType: "new_subscription",
          promotionsConsentUnavailable: "true",
        },
      },
    ],
  ] as const)("ignores %s", (_label, overrides) => {
    expect(
      checkoutRecoveryRequest(
        expired(overrides as Partial<Stripe.Checkout.Session>),
        EXPIRES_AT,
      ),
    ).toBeNull();
  });

  it("does not remind about a checkout closed early, but keeps its promotions decline", () => {
    const closedAt = EXPIRES_AT - 60;
    for (const consent of [null, { promotions: "opt_in" }])
      expect(
        checkoutRecoveryRequest(
          expired({ consent } as Partial<Stripe.Checkout.Session>),
          closedAt,
        ),
      ).toBeNull();
    expect(
      checkoutRecoveryRequest(
        expired({
          consent: { promotions: "opt_out" },
        } as Partial<Stripe.Checkout.Session>),
        closedAt,
      ),
    ).toMatchObject({ userId: "user_1", promotionsConsent: "opt_out" });
  });
});

it("keeps the billing interval in old Team checkout links", () => {
  expect(
    checkoutRecoveryResumeUrl("https://example.test", "team-yearly-plan"),
  ).toContain("&selectedPlan=yearly#team-pricing-seat-selection");
});

it("omits one-click unsubscribe headers for insecure local URLs", () => {
  const message = buildCheckoutAuthImmediateEmail({
    appUrl: "http://localhost:3000",
    requestedPlan: "pro-monthly-plan",
    amountCents: 2900,
    unsubscribeToken: "a".repeat(64),
  });
  expect(message.headers).toBeUndefined();
});
