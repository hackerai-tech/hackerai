/**
 * @jest-environment node
 */
import type Stripe from "stripe";
import { findCheckoutAuthRecovery } from "../checkout-auth-recovery";

import { rememberCheckoutAttempt } from "../checkout-auth-history";

const mockRedis = {
  zrange: jest.fn(),
  multi: jest.fn().mockReturnThis(),
  zadd: jest.fn().mockReturnThis(),
  expire: jest.fn().mockReturnThis(),
  exec: jest.fn().mockResolvedValue([]),
};
jest.mock("../../rate-limit/redis", () => ({
  createRedisClient: () => mockRedis,
}));

const NOW = 1_800_000_000;
const DAY = 24 * 60 * 60;

type State = {
  session: Record<string, any>;
  intent: Record<string, any>;
  linkedSessions: { id: string }[];
  linkedHasMore: boolean;
  customer: Record<string, any>;
  subscriptions: { status: string }[];
  subscriptionsHasMore: boolean;
  prices: Record<string, any>[];
};

function baseState(): State {
  return {
    session: {
      id: "cs_failed",
      mode: "subscription",
      status: "open",
      payment_status: "unpaid",
      customer: "cus_1",
      livemode: false,
      created: NOW - 600,
      expires_at: NOW + 3600,
      url: "https://checkout.stripe.com/c/pay/cs_failed",
      currency: "usd",
      amount_subtotal: 2900,
      amount_total: 2900,
      success_url: "https://app.example/?refresh=entitlements",
      cancel_url: "https://app.example/#pricing",
      metadata: {
        userId: "user_1",
        workOSOrganizationId: "org_1",
        requestedPlan: "pro-monthly-plan",
        resolvedPriceLookupKey: "pro-monthly-plan",
        checkoutQuantity: "1",
        checkoutType: "new_subscription",
      },
      line_items: {
        has_more: false,
        data: [
          {
            quantity: 1,
            currency: "usd",
            amount_subtotal: 2900,
            amount_total: 2900,
            price: { id: "price_pro" },
          },
        ],
      },
    },
    // 3D Secure failed before authorization: no charge exists.
    intent: {
      id: "pi_1",
      customer: "cus_1",
      livemode: false,
      created: NOW - 300,
      status: "requires_payment_method",
      currency: "usd",
      amount: 2900,
      amount_received: 0,
      last_payment_error: { code: "payment_intent_authentication_failure" },
      latest_charge: null,
    },
    linkedSessions: [{ id: "cs_failed" }],
    linkedHasMore: false,
    customer: {
      id: "cus_1",
      livemode: false,
      metadata: { workOSOrganizationId: "org_1" },
    },
    subscriptions: [],
    subscriptionsHasMore: false,
    prices: [
      {
        id: "price_pro",
        active: true,
        livemode: false,
        lookup_key: "pro-monthly-plan",
        currency: "usd",
        unit_amount: 2900,
        billing_scheme: "per_unit",
        type: "recurring",
        recurring: {
          interval: "month",
          interval_count: 1,
          usage_type: "licensed",
        },
      },
    ],
  };
}

function issuerAuthenticationDecline(state: State) {
  state.intent.last_payment_error = {
    code: "card_declined",
    decline_code: "authentication_required",
    charge: "ch_1",
  };
  state.intent.latest_charge = {
    id: "ch_1",
    status: "failed",
    paid: false,
    captured: false,
    amount_captured: 0,
    disputed: false,
    failure_code: "card_declined",
    outcome: {
      type: "issuer_declined",
      reason: "authentication_required",
      risk_level: "normal",
    },
  };
}

/** Exposes only read endpoints: any create/update/expire call throws. */
function fakeStripe(state: State) {
  const sessionsList = jest.fn(async (params: Record<string, unknown>) =>
    params.status === "open"
      ? {
          data: state.session.status === "open" ? [state.session] : [],
          has_more: false,
        }
      : params.payment_intent
        ? { data: state.linkedSessions, has_more: state.linkedHasMore }
        : { data: [state.session], has_more: true },
  );
  const intentsList = jest.fn(async () => ({
    data: [state.intent],
    has_more: false,
  }));
  const customersRetrieve = jest.fn(async () => state.customer);
  const subscriptionsList = jest.fn(async () => ({
    data: state.subscriptions,
    has_more: state.subscriptionsHasMore,
  }));
  const pricesList = jest.fn(async () => ({
    data: state.prices,
    has_more: false,
  }));
  const stripe = {
    checkout: { sessions: { list: sessionsList } },
    paymentIntents: { list: intentsList },
    customers: { retrieve: customersRetrieve },
    subscriptions: { list: subscriptionsList },
    prices: { list: pricesList },
  } as unknown as Stripe;
  return { stripe, sessionsList, intentsList, pricesList };
}

const input = {
  userId: "user_1",
  customerId: "cus_1",
  organizationId: "org_1",
  nowSeconds: NOW,
};

describe("findCheckoutAuthRecovery", () => {
  it("returns the open session after a failed 3D Secure authentication", async () => {
    const state = baseState();
    const { stripe, sessionsList, intentsList, pricesList } = fakeStripe(state);

    await expect(
      findCheckoutAuthRecovery(stripe, input),
    ).resolves.toMatchObject({
      plan: "pro-monthly-plan",
      amountCents: 2900,
      sessionId: "cs_failed",
      status: "open",
      url: "https://checkout.stripe.com/c/pay/cs_failed",
      priceId: "price_pro",
      successUrl: "https://app.example/?refresh=entitlements",
      cancelUrl: "https://app.example/#pricing",
    });
    // Bounded reads: only the latest session and payment, plus exact linkage.
    expect(sessionsList).toHaveBeenCalledWith({
      customer: "cus_1",
      limit: 1,
      expand: ["data.line_items"],
    });
    expect(intentsList).toHaveBeenCalledWith({
      customer: "cus_1",
      limit: 1,
      expand: ["data.latest_charge"],
    });
    expect(sessionsList).toHaveBeenCalledWith({
      payment_intent: "pi_1",
      limit: 2,
    });
    expect(pricesList).toHaveBeenCalledWith(
      expect.objectContaining({ lookup_keys: ["pro-monthly-plan"] }),
    );
  });

  it("uses a verified pre-expiry failure only for the same automatically canceled payment with no later attempt", async () => {
    const state = baseState();
    const { stripe } = fakeStripe(state);
    const event = {
      type: "payment_intent.payment_failed",
      created: NOW - 120,
    } as Stripe.Event;
    const byKey = new Map<string, Map<string, number>>();
    mockRedis.zadd.mockImplementation((key, options, { member, score }) => {
      const scores = byKey.get(key) ?? new Map<string, number>();
      if (!options.gt || score > (scores.get(member) ?? -1))
        scores.set(member, score);
      byKey.set(key, scores);
      return mockRedis;
    });
    mockRedis.zrange.mockImplementation(async (key, _start, _end, options) => {
      const entries = Array.from(byKey.get(key) ?? []);
      entries.sort(([a, x], [b, y]) => x - y || a.localeCompare(b));
      return (options?.rev ? entries.reverse() : entries).map(([name]) => name);
    });
    const original = { ...state.intent } as Stripe.PaymentIntent;
    await rememberCheckoutAttempt(
      state.session as Stripe.Checkout.Session,
      state.intent as Stripe.PaymentIntent,
      event,
    );
    const key = mockRedis.zadd.mock.calls[0][0];
    expect(key).not.toMatch(/cs_failed|user_1|pi_1/);
    expect(mockRedis.zadd).toHaveBeenCalledWith(
      key,
      { gt: true },
      { score: event.created, member: "auth" },
    );
    expect(mockRedis.expire).toHaveBeenCalledWith(key, 7 * DAY);
    Object.assign(state.session, {
      status: "expired",
      url: null,
      expires_at: NOW - 10,
    });
    Object.assign(state.intent, {
      last_payment_error: null,
      status: "canceled",
      cancellation_reason: "automatic",
    });
    await expect(
      findCheckoutAuthRecovery(stripe, input),
    ).resolves.toMatchObject({ status: "expired" });
    state.intent.id = "pi_other";
    await expect(findCheckoutAuthRecovery(stripe, input)).resolves.toBeNull();
    state.intent.id = "pi_1";
    state.intent.cancellation_reason = "fraudulent";
    await expect(findCheckoutAuthRecovery(stripe, input)).resolves.toBeNull();
    state.intent.cancellation_reason = "automatic";
    const newer = {
      ...original,
      last_payment_error: { code: "card_declined" },
    } as Stripe.PaymentIntent;
    await rememberCheckoutAttempt(
      state.session as Stripe.Checkout.Session,
      newer,
      { ...event, created: event.created + 1 },
    );
    await rememberCheckoutAttempt(
      state.session as Stripe.Checkout.Session,
      original,
      event,
    );
    await expect(findCheckoutAuthRecovery(stripe, input)).resolves.toBeNull();
  });

  it.each([
    { status: "requires_action" },
    { status: "processing" },
    { id: "pi_retried" },
    { last_payment_error: { code: "insufficient_funds" } },
  ])(
    "suppresses the offer when a new payment state appears during validation (%p)",
    async (change) => {
      const state = baseState();
      const { stripe, intentsList } = fakeStripe(state);
      intentsList
        .mockResolvedValueOnce({ data: [state.intent], has_more: false })
        .mockResolvedValueOnce({
          data: [{ ...state.intent, ...change }],
          has_more: false,
        });
      await expect(findCheckoutAuthRecovery(stripe, input)).resolves.toBeNull();
    },
  );

  it("refuses to start a second checkout if an unrelated checkout is open", async () => {
    const state = baseState();
    const { stripe, sessionsList } = fakeStripe(state);
    sessionsList
      .mockResolvedValueOnce({ data: [state.session], has_more: false })
      .mockResolvedValueOnce({ data: state.linkedSessions, has_more: false })
      .mockResolvedValueOnce({
        data: [state.session, { id: "cs_other" }],
        has_more: false,
      });
    await expect(findCheckoutAuthRecovery(stripe, input)).resolves.toBeNull();
  });

  it("accepts an issuer authentication decline on an expired session without a URL", async () => {
    const state = baseState();
    issuerAuthenticationDecline(state);
    state.session.status = "expired";
    state.session.url = null;
    state.session.created = NOW - 3 * DAY;
    state.session.expires_at = NOW - 2 * DAY;
    state.intent.created = NOW - 3 * DAY + 60;
    state.intent.status = "canceled";

    await expect(
      findCheckoutAuthRecovery(fakeStripe(state).stripe, input),
    ).resolves.toMatchObject({ status: "expired", url: null });
  });

  it("binds an exact session for callers without an organization", async () => {
    const state = baseState();
    const { stripe } = fakeStripe(state);
    const sessionOnly = {
      userId: "user_1",
      customerId: "cus_1",
      nowSeconds: NOW,
    };

    await expect(
      findCheckoutAuthRecovery(stripe, {
        ...sessionOnly,
        expectedSessionId: "cs_failed",
      }),
    ).resolves.toMatchObject({ sessionId: "cs_failed" });
    await expect(
      findCheckoutAuthRecovery(stripe, {
        ...sessionOnly,
        expectedSessionId: "cs_other",
      }),
    ).resolves.toBeNull();
  });

  it("supports each current personal monthly plan at its public price", async () => {
    const state = baseState();
    state.session.metadata.requestedPlan = "ultra-monthly-plan";
    state.session.metadata.resolvedPriceLookupKey = "ultra-monthly-plan";
    state.session.amount_subtotal = state.session.amount_total = 20000;
    Object.assign(state.session.line_items.data[0], {
      amount_subtotal: 20000,
      amount_total: 20000,
      price: { id: "price_ultra" },
    });
    state.intent.amount = 20000;
    Object.assign(state.prices[0], {
      id: "price_ultra",
      lookup_key: "ultra-monthly-plan",
      unit_amount: 20000,
    });

    await expect(
      findCheckoutAuthRecovery(fakeStripe(state).stripe, input),
    ).resolves.toMatchObject({
      plan: "ultra-monthly-plan",
      amountCents: 20000,
    });
  });

  it("requires an organization or an exact session before any Stripe read", async () => {
    const { stripe, sessionsList } = fakeStripe(baseState());
    await expect(
      findCheckoutAuthRecovery(stripe, {
        userId: "user_1",
        customerId: "cus_1",
        nowSeconds: NOW,
      }),
    ).resolves.toBeNull();
    expect(sessionsList).not.toHaveBeenCalled();
  });

  it.each<[string, (state: State) => void]>([
    // Price drift
    [
      "the lookup key moved to a new Price",
      (s) => (s.prices[0].id = "price_new"),
    ],
    [
      "the current Price no longer matches the public amount",
      (s) => (s.prices[0].unit_amount = 3500),
    ],
    ["the current Price is inactive", (s) => (s.prices[0].active = false)],
    [
      "the current Price is not monthly",
      (s) => (s.prices[0].recurring.interval = "year"),
    ],
    [
      "the lookup key is ambiguous",
      (s) => s.prices.push({ ...s.prices[0], id: "price_dup" }),
    ],
    [
      "the session total was discounted",
      (s) => (s.session.amount_total = 1450),
    ],
    [
      "the session is a yearly plan",
      (s) => (s.session.metadata.requestedPlan = "pro-yearly-plan"),
    ],
    [
      "the session is a team plan",
      (s) => (s.session.metadata.requestedPlan = "team-monthly-plan"),
    ],
    [
      "the session has more than one seat",
      (s) => (s.session.line_items.data[0].quantity = 2),
    ],
    [
      "the resolved lookup key differs",
      (s) =>
        (s.session.metadata.resolvedPriceLookupKey = "pro-plus-monthly-plan"),
    ],
    ["line items are not expanded", (s) => delete s.session.line_items],
    // Not an explicit authentication failure
    [
      "the failure is not recorded",
      (s) => (s.intent.last_payment_error = null),
    ],
    [
      "authentication is still pending",
      (s) => (s.intent.status = "requires_action"),
    ],
    ["the payment is processing", (s) => (s.intent.status = "processing")],
    [
      "the payment is awaiting confirmation",
      (s) => (s.intent.status = "requires_confirmation"),
    ],
    ["the payment succeeded", (s) => (s.intent.status = "succeeded")],
    [
      "an open session has a canceled payment",
      (s) => (s.intent.status = "canceled"),
    ],
    [
      "the decline was insufficient funds",
      (s) =>
        (s.intent.last_payment_error = {
          code: "card_declined",
          decline_code: "insufficient_funds",
        }),
    ],
    [
      "the failure code is unrecognized",
      (s) => (s.intent.last_payment_error = { code: "processing_error" }),
    ],
    // Paid or completed sessions
    ["the session is complete", (s) => (s.session.status = "complete")],
    ["the session is paid", (s) => (s.session.payment_status = "paid")],
    [
      "the open session already expired",
      (s) => (s.session.expires_at = NOW - 1),
    ],
    [
      "the session is older than seven days",
      (s) => {
        s.session.status = "expired";
        s.session.created = NOW - 7 * DAY - 1;
      },
    ],
    // Latest other attempts and exact linkage
    [
      "the latest payment belongs to another session",
      (s) => (s.linkedSessions = [{ id: "cs_other" }]),
    ],
    ["the payment links to several sessions", (s) => (s.linkedHasMore = true)],
    ["the payment has no Checkout linkage", (s) => (s.linkedSessions = [])],
    [
      "the payment predates the session",
      (s) => (s.intent.created = s.session.created - 1),
    ],
    [
      "the payment is in a different Stripe mode",
      (s) => (s.intent.livemode = true),
    ],
    ["the payment amount differs", (s) => (s.intent.amount = 2500)],
    // Ownership
    [
      "the session belongs to another user",
      (s) => (s.session.metadata.userId = "user_2"),
    ],
    [
      "the session belongs to another organization",
      (s) => (s.session.metadata.workOSOrganizationId = "org_2"),
    ],
    [
      "the session belongs to another customer",
      (s) => (s.session.customer = "cus_2"),
    ],
    [
      "the session is not a new subscription",
      (s) => (s.session.metadata.checkoutType = "pause_resume"),
    ],
    [
      "the customer belongs to another organization",
      (s) => (s.customer.metadata.workOSOrganizationId = "org_2"),
    ],
    ["the customer has no organization", (s) => (s.customer.metadata = {})],
    ["the customer is blocked", (s) => (s.customer.metadata.blocked = "true")],
    [
      "the customer is deleted",
      (s) => (s.customer = { id: "cus_1", deleted: true }),
    ],
    // Conflicting subscriptions
    [
      "an active subscription exists",
      (s) => (s.subscriptions = [{ status: "active" }]),
    ],
    [
      "an incomplete subscription is pending",
      (s) => (s.subscriptions = [{ status: "incomplete" }]),
    ],
    [
      "an unpaid subscription exists",
      (s) => (s.subscriptions = [{ status: "unpaid" }]),
    ],
    [
      "a paused subscription exists",
      (s) => (s.subscriptions = [{ status: "paused" }]),
    ],
    [
      "subscription history is incomplete",
      (s) => (s.subscriptionsHasMore = true),
    ],
  ])("returns null when %s", async (_case, mutate) => {
    const state = baseState();
    mutate(state);
    await expect(
      findCheckoutAuthRecovery(fakeStripe(state).stripe, input),
    ).resolves.toBeNull();
  });

  it("rejects a session not bound to the requested organization", async () => {
    await expect(
      findCheckoutAuthRecovery(fakeStripe(baseState()).stripe, {
        ...input,
        organizationId: "org_2",
      }),
    ).resolves.toBeNull();
  });

  it.each<[string, (state: State) => void]>([
    [
      "Radar elevated risk",
      (s) => (s.intent.latest_charge.outcome.risk_level = "elevated"),
    ],
    [
      "Radar highest risk",
      (s) => (s.intent.latest_charge.outcome.risk_level = "highest"),
    ],
    [
      "an unknown risk evaluation",
      (s) => (s.intent.latest_charge.outcome.risk_level = "unknown"),
    ],
    [
      "a Radar block",
      (s) =>
        Object.assign(s.intent.latest_charge.outcome, {
          type: "blocked",
          reason: "highest_risk_level",
        }),
    ],
    [
      "a charge that succeeded",
      (s) =>
        Object.assign(s.intent.latest_charge, {
          status: "succeeded",
          paid: true,
        }),
    ],
    ["a pending charge", (s) => (s.intent.latest_charge.status = "pending")],
    [
      "a newer charge than the recorded error",
      (s) => (s.intent.last_payment_error.charge = "ch_old"),
    ],
    [
      "a charge declined for another reason",
      (s) => (s.intent.latest_charge.outcome.reason = "do_not_honor"),
    ],
    ["an unexpanded latest charge", (s) => (s.intent.latest_charge = "ch_1")],
  ])("returns null for an issuer decline with %s", async (_case, mutate) => {
    const state = baseState();
    issuerAuthenticationDecline(state);
    mutate(state);
    await expect(
      findCheckoutAuthRecovery(fakeStripe(state).stripe, input),
    ).resolves.toBeNull();
  });

  it("propagates Stripe read failures for the caller to handle", async () => {
    const { stripe, intentsList } = fakeStripe(baseState());
    intentsList.mockRejectedValueOnce(new Error("Stripe unavailable"));
    await expect(findCheckoutAuthRecovery(stripe, input)).rejects.toThrow(
      "Stripe unavailable",
    );
  });
});
