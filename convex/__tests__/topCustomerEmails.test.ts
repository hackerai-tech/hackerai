/** @jest-environment node */

jest.mock("../lib/serviceFunctions", () => ({
  mutation: (definition: unknown) => definition,
  internalAction: (definition: unknown) => definition,
  internalMutation: (definition: unknown) => definition,
  internalQuery: (definition: unknown) => definition,
}));

const getUser = jest.fn();
jest.mock("@workos-inc/node", () => ({
  WorkOS: class {
    userManagement = { getUser };
  },
}));

const retrieveCustomer = jest.fn();
const retrieveSubscription = jest.fn();
const listSubscriptions = jest.fn();
const listInvoicePayments = jest.fn();
jest.mock("stripe", () =>
  jest.fn().mockImplementation(() => ({
    customers: { retrieve: retrieveCustomer },
    subscriptions: { retrieve: retrieveSubscription, list: listSubscriptions },
    invoicePayments: { list: listInvoicePayments },
  })),
);

const flagResult = jest.fn();
jest.mock("posthog-node", () => ({
  PostHog: jest.fn().mockImplementation(() => ({
    getFeatureFlagResult: flagResult,
    capture: jest.fn(),
    shutdown: jest.fn().mockResolvedValue(undefined),
  })),
}));

import { getFunctionName } from "convex/server";
import { database } from "../../__mocks__/abuse-database";
import { unsubscribe } from "../checkoutRecovery";
import { deliver } from "../topCustomerEmailActions";
import * as emails from "../topCustomerEmails";

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 30, 12);
const originalEnv = { ...process.env };
const serviceKey = "synthetic-service-key";
const recipient = "customer@example.test";

const endingPlan = {
  id: "sub_1",
  status: "active",
  cancel_at_period_end: true,
};
let fetchMock: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  jest.spyOn(console, "log").mockImplementation(() => {});
  Object.assign(process.env, {
    CONVEX_SERVICE_ROLE_KEY: serviceKey,
    CLOUDFLARE_ACCOUNT_ID: "synthetic-account",
    CLOUDFLARE_EMAIL_API_TOKEN: "synthetic-token",
    SUSPENSION_NOTICE_REPLY_TO: "team@example.test",
    STRIPE_SECRET_KEY: "sk_test_synthetic",
    WORKOS_API_KEY: "synthetic-key",
    WORKOS_CLIENT_ID: "synthetic-client",
    POSTHOG_PROJECT_API_KEY: "phc_synthetic",
  });
  flagResult.mockReset().mockResolvedValue({ enabled: true });
  getUser.mockReset().mockImplementation(async (id: string) => ({
    id,
    email: recipient,
    emailVerified: true,
  }));
  retrieveCustomer.mockReset().mockResolvedValue({ id: "cus_1", metadata: {} });
  retrieveSubscription.mockReset().mockResolvedValue({
    id: "sub_1",
    status: "past_due",
    cancel_at_period_end: false,
    latest_invoice: {
      id: "in_1",
      status: "open",
      amount_paid: 0,
      amount_remaining: 20_000,
      currency: "usd",
    },
  });
  listSubscriptions.mockReset().mockResolvedValue({ data: [endingPlan] });
  listInvoicePayments.mockReset().mockResolvedValue({ data: [] });
  fetchMock = jest
    .spyOn(globalThis, "fetch")
    .mockImplementation(async () =>
      Response.json({ success: true, result: { queued: [recipient] } }),
    );
});

afterEach(() => {
  process.env = { ...originalEnv };
  jest.useRealTimers();
  jest.restoreAllMocks();
});

async function harness({
  profits = [["2026-12-01", 150]] as Array<[string, number]>,
} = {}) {
  const ctx = database();
  for (const [day, gross_profit_dollars] of profits)
    await ctx.db.insert("unit_economics_daily", {
      entity_type: "user",
      entity_id: "user_1",
      day,
      gross_profit_dollars,
    });
  const run = (name: string, args: unknown) =>
    (emails as any)[name].handler(ctx, args);
  const base = {
    serviceKey,
    userId: "user_1",
    tier: "ultra",
    customerId: "cus_1",
    subscriptionId: "sub_1",
    occurredAt: NOW,
    appUrl: "https://hackerai.co",
  };
  const paymentFailed = (overrides = {}) =>
    run("enqueue", {
      ...base,
      kind: "payment_failed",
      sourceId: "in_1",
      ...overrides,
    });
  const cancel = async () => {
    await ctx.db.insert("current_cancellation_reasons", {
      stripe_subscription_id: "sub_1",
      cancellation_reason_id: "reason_1",
      user_id: "user_1",
    });
    return run("enqueue", { ...base, kind: "canceled", sourceId: "reason_1" });
  };
  const row = (kind: string) =>
    ctx.tables.top_customer_emails.find((email) => email.kind === kind);
  const byReference = (ref: any, args: unknown) =>
    run(getFunctionName(ref).split(":")[1], args);
  const attempt = (kind: string) =>
    (deliver as any).handler(
      { runMutation: byReference, runQuery: byReference },
      { emailId: row(kind)._id },
    );
  const deliveryDelays = () =>
    ctx.scheduler.runAfter.mock.calls
      .filter(([, ref]) => getFunctionName(ref).endsWith("Actions:deliver"))
      .map(([delay]) => delay);
  const grantCredit = () => run("grantReplyCredit", { userId: "user_1" });
  return {
    ctx,
    paymentFailed,
    cancel,
    row,
    attempt,
    deliveryDelays,
    grantCredit,
  };
}

const sentBody = () => JSON.parse(fetchMock.mock.calls[0][1].body);

test("a failed renewal gets one personal email a day after the first failure", async () => {
  const { ctx, paymentFailed, row, attempt, deliveryDelays } = await harness();
  await expect(paymentFailed({ occurredAt: NOW - HOUR })).resolves.toEqual({
    queued: true,
  });
  await expect(paymentFailed()).resolves.toEqual({
    queued: false,
    reason: "duplicate",
  });
  expect(deliveryDelays()).toEqual([23 * HOUR]);
  await attempt("payment_failed");
  await attempt("payment_failed");

  expect(row("payment_failed")).toMatchObject({ status: "sent" });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const body = sentBody();
  expect(body).toMatchObject({
    to: recipient,
    reply_to: "team@example.test",
    from: { name: "Ross from HackerAI" },
  });
  expect(body.text).toContain("Your $200 Ultra renewal didn't go through");
  expect(body.text).toContain("#billing");
  // A reward here would pay people for letting a payment fail.
  expect(body.text).not.toContain("Extra Usage");

  const token = /token=([0-9a-f]{64})>/.exec(
    body.headers["List-Unsubscribe"],
  )![1];
  await expect(
    (unsubscribe as any).handler(ctx, { serviceKey, token }),
  ).resolves.toEqual({ unsubscribed: true });
});

test("a cancellation is asked about three hours later, with the credit", async () => {
  const { cancel, row, attempt, deliveryDelays } = await harness();
  await expect(cancel()).resolves.toEqual({ queued: true });
  expect(deliveryDelays()).toEqual([3 * HOUR]);
  await attempt("canceled");
  expect(row("canceled")).toMatchObject({ status: "sent" });
  expect(sentBody().text).toContain("$20 of Extra Usage");
});

test.each([
  ["below $150", [["2026-12-01", 149.99]]],
  ["earned before the last 90 days", [["2026-09-30", 5_000]]],
  [
    "eaten up by usage cost",
    [
      ["2026-12-01", 400],
      ["2026-12-02", -300],
    ],
  ],
] as Array<[string, Array<[string, number]>]>)(
  "a customer whose profit is %s is not emailed",
  async (_label, profits) => {
    const { paymentFailed } = await harness({ profits });
    await expect(paymentFailed()).resolves.toEqual({
      queued: false,
      reason: "not_top_customer",
    });
  },
);

test("nothing is queued while replies would reach nobody", async () => {
  delete process.env.SUSPENSION_NOTICE_REPLY_TO;
  const { paymentFailed } = await harness();
  await expect(paymentFailed()).resolves.toEqual({
    queued: false,
    reason: "not_configured",
  });
});

test("canceling replaces a waiting payment email instead of adding to it", async () => {
  const { paymentFailed, cancel, row, attempt } = await harness();
  await paymentFailed();
  await cancel();
  await attempt("canceled");
  await attempt("payment_failed");
  expect(row("canceled")).toMatchObject({ status: "sent" });
  expect(row("payment_failed")).toMatchObject({
    status: "canceled",
    error: "recently_emailed",
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test("an email that may have been sent is neither resent nor followed by another", async () => {
  const { paymentFailed, cancel, row, attempt } = await harness();
  await paymentFailed();
  fetchMock.mockResolvedValue(new Response("{}", { status: 503 }));
  await attempt("payment_failed");
  await attempt("payment_failed");
  expect(row("payment_failed")).toMatchObject({ status: "uncertain" });
  await cancel();
  await attempt("canceled");
  expect(row("canceled")).toMatchObject({ error: "recently_emailed" });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

test.each([
  [89, "canceled"],
  [91, "sent"],
])(
  "%i days after the last email was sent, the next one is %s",
  async (days, status) => {
    const DAY = 24 * HOUR;
    const { paymentFailed, cancel, row, attempt } = await harness({
      profits: [["2027-02-01", 150]],
    });
    await paymentFailed();
    jest.setSystemTime(NOW + DAY);
    await attempt("payment_failed");
    expect(row("payment_failed")).toMatchObject({ status: "sent" });

    // Both cases are more than 90 days after the first email was queued.
    jest.setSystemTime(NOW + DAY + days * DAY + 2 * HOUR);
    await cancel();
    await attempt("canceled");
    expect(row("canceled")).toMatchObject({ status });
  },
);

test("a renewal paid in the meantime is not emailed", async () => {
  const { paymentFailed, row, attempt } = await harness();
  await paymentFailed();
  retrieveSubscription.mockResolvedValue({ id: "sub_1", status: "active" });
  await attempt("payment_failed");
  expect(row("payment_failed")).toMatchObject({
    status: "canceled",
    error: "not_past_due",
  });
  expect(fetchMock).not.toHaveBeenCalled();
});

test.each([
  [
    "undid the cancellation in Stripe",
    "still_subscribed",
    () =>
      listSubscriptions.mockResolvedValue({
        data: [{ ...endingPlan, cancel_at_period_end: false }],
      }),
  ],
  [
    "started another plan",
    "still_subscribed",
    () =>
      listSubscriptions.mockResolvedValue({
        data: [endingPlan, { id: "sub_2", status: "active" }],
      }),
  ],
  [
    "was blocked",
    "customer_blocked",
    () => retrieveCustomer.mockResolvedValue({ metadata: { blocked: "true" } }),
  ],
])(
  "a canceled customer who %s is not emailed",
  async (_label, error, arrange) => {
    const { cancel, row, attempt } = await harness();
    await cancel();
    arrange();
    await attempt("canceled");
    expect(row("canceled")).toMatchObject({ status: "canceled", error });
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

test("a cancellation turned into a pause during the lookups is not emailed", async () => {
  const { ctx, cancel, row, attempt } = await harness();
  await cancel();
  getUser.mockImplementation(async (id: string) => {
    ctx.tables.current_cancellation_reasons = [];
    return { id, email: recipient, emailVerified: true };
  });
  await attempt("canceled");
  expect(row("canceled")).toMatchObject({
    status: "canceled",
    error: "cancellation_changed",
  });
  expect(fetchMock).not.toHaveBeenCalled();
});

test("with the flag off nothing is sent, and a later retry can queue it again", async () => {
  const { ctx, paymentFailed, attempt } = await harness();
  flagResult.mockResolvedValue({ enabled: false });
  await paymentFailed();
  await attempt("payment_failed");
  expect(ctx.tables.top_customer_emails).toEqual([]);
  expect(fetchMock).not.toHaveBeenCalled();
  await expect(paymentFailed()).resolves.toEqual({ queued: true });
});

test("a reply adds the promised $20 once, on top of the balance and not as revenue", async () => {
  const { ctx, cancel, attempt, grantCredit } = await harness();
  await ctx.db.insert("extra_usage", {
    user_id: "user_1",
    balance_points: 40_000, // $6
    auto_reload_enabled: true,
  });
  await cancel();
  await attempt("canceled");

  await expect(grantCredit()).resolves.toEqual({
    granted: true,
    newBalanceDollars: expect.closeTo(26, 2),
  });
  await expect(grantCredit()).resolves.toEqual({
    granted: false,
    reason: "already_credited",
  });
  // Extra Usage was off: the gift is usable but must not start card charges.
  expect(ctx.tables.extra_usage).toEqual([
    expect.objectContaining({
      balance_points: 173_333,
      auto_reload_enabled: false,
    }),
  ]);
  expect(ctx.tables.user_customization).toEqual([
    expect.objectContaining({ extra_usage_enabled: true }),
  ]);
  expect(ctx.tables.revenue_events ?? []).toEqual([]);
});

test("only a cancellation email that went out earns the credit", async () => {
  const { ctx, paymentFailed, cancel, attempt, grantCredit } = await harness();
  await paymentFailed();
  await attempt("payment_failed");
  await cancel();
  await expect(grantCredit()).resolves.toEqual({
    granted: false,
    reason: "no_credit_promised",
  });
  expect(ctx.tables.extra_usage ?? []).toEqual([]);
});

test("a customer suspended after the email gets no credit", async () => {
  const { ctx, cancel, attempt, grantCredit } = await harness();
  await cancel();
  await attempt("canceled");
  await ctx.db.insert("user_suspensions", {
    user_id: "user_1",
    status: "active",
  });
  await expect(grantCredit()).resolves.toEqual({
    granted: false,
    reason: "account_suspended",
  });
  expect(ctx.tables.extra_usage ?? []).toEqual([]);
});
