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
const listInvoicePayments = jest.fn();
const listPrices = jest.fn();
const listCharges = jest.fn();
jest.mock("stripe", () =>
  jest.fn().mockImplementation(() => ({
    customers: { retrieve: retrieveCustomer },
    subscriptions: { retrieve: retrieveSubscription },
    invoicePayments: { list: listInvoicePayments },
    prices: { list: listPrices },
    charges: { list: listCharges },
  })),
);

const flagResult = jest.fn();
const capture = jest.fn();
jest.mock("posthog-node", () => ({
  PostHog: jest.fn().mockImplementation(() => ({
    getFeatureFlagResult: flagResult,
    capture,
    shutdown: jest.fn().mockResolvedValue(undefined),
  })),
}));

import { getFunctionName } from "convex/server";
import { database } from "../../__mocks__/abuse-database";
import { unsubscribe } from "../checkoutRecovery";
import { deliver } from "../renewalSwitchEmailActions";
import * as emails from "../renewalSwitchEmails";

const HOUR = 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 24, 12);
const originalEnv = { ...process.env };
const serviceKey = "synthetic-service-key";
const recipient = "customer@example.test";

const subscription = (overrides: Record<string, unknown> = {}) => ({
  id: "sub_1",
  status: "past_due",
  cancel_at_period_end: false,
  cancel_at: null,
  schedule: null,
  latest_invoice: {
    id: "in_1",
    status: "open",
    amount_paid: 0,
    amount_remaining: 20_000,
    currency: "usd",
  },
  ...overrides,
});
const payment = (status: string) => ({
  data: [{ status: "open", payment: { payment_intent: { status } } }],
});

let fetchMock: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  jest.spyOn(console, "log").mockImplementation(() => {});
  Object.assign(process.env, {
    CONVEX_SERVICE_ROLE_KEY: serviceKey,
    CLOUDFLARE_ACCOUNT_ID: "synthetic-account",
    CLOUDFLARE_EMAIL_API_TOKEN: "synthetic-token",
    STRIPE_SECRET_KEY: "sk_test_synthetic",
    WORKOS_API_KEY: "synthetic-key",
    WORKOS_CLIENT_ID: "synthetic-client",
    POSTHOG_PROJECT_API_KEY: "phc_synthetic",
  });
  flagResult.mockReset().mockResolvedValue({ enabled: true });
  capture.mockReset();
  getUser.mockReset().mockImplementation(async (id: string) => ({
    id,
    email: recipient,
    emailVerified: true,
  }));
  retrieveCustomer.mockReset().mockResolvedValue({ id: "cus_1", metadata: {} });
  retrieveSubscription.mockReset().mockResolvedValue(subscription());
  listInvoicePayments
    .mockReset()
    .mockResolvedValue(payment("requires_payment_method"));
  listPrices
    .mockReset()
    .mockResolvedValue({ data: [{ unit_amount: 6000, currency: "usd" }] });
  listCharges.mockReset().mockResolvedValue({
    data: [{ outcome: { type: "issuer_declined", reason: "generic_decline" } }],
  });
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

function harness() {
  const ctx = database();
  const run = (name: string, args: unknown) =>
    (emails as any)[name].handler(ctx, args);
  const enqueue = (overrides: Record<string, unknown> = {}) =>
    run("enqueue", {
      serviceKey,
      userId: "user_1",
      customerId: "cus_1",
      subscriptionId: "sub_1",
      invoiceId: "in_1",
      firstFailedAt: NOW - 80 * HOUR,
      appUrl: "https://hackerai.co",
      ...overrides,
    });
  const row = () => ctx.tables.renewal_switch_emails?.[0];
  const byReference = (ref: any, args: unknown) =>
    run(getFunctionName(ref).split(":")[1], args);
  const attempt = () =>
    (deliver as any).handler(
      { runMutation: byReference, runQuery: byReference },
      { emailId: row()._id },
    );
  const deliveryDelays = () =>
    ctx.scheduler.runAfter.mock.calls
      .filter(([, ref]) => getFunctionName(ref).endsWith("Actions:deliver"))
      .map(([delay]) => delay);
  return { ctx, enqueue, row, attempt, deliveryDelays };
}

test("the email offers both ways out and opens billing settings", async () => {
  const { ctx, enqueue, row, attempt, deliveryDelays } = harness();
  await expect(enqueue()).resolves.toEqual({ queued: true });
  await attempt();

  // Neither a replayed delivery nor the renewal's next retry sends it again.
  await attempt();
  await expect(enqueue()).resolves.toMatchObject({ queued: false });
  expect(deliveryDelays()).toHaveLength(1);
  expect(row()).toMatchObject({ status: "sent", sent_at: NOW });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const body = JSON.parse(fetchMock.mock.calls[0][1].body);
  expect(body.to).toBe(recipient);
  expect(body.text).toContain("$200 payment");
  expect(body.text).toContain("Switch to Pro+ for $60 per month");
  expect(body.text).toContain("about 30% of Ultra's monthly usage");
  expect(body.text).toContain(
    "https://hackerai.co/?utm_source=hackerai&utm_medium=email&utm_campaign=ultra_renewal_switch#billing",
  );

  // Its one-click link stops this and every other lifecycle email.
  const token = /token=([0-9a-f]{64})>/.exec(
    body.headers["List-Unsubscribe"],
  )![1];
  await expect(
    (unsubscribe as any).handler(ctx, { serviceKey, token }),
  ).resolves.toEqual({ unsubscribed: true });
  expect(ctx.tables.email_opt_outs).toEqual([
    expect.objectContaining({ user_id: "user_1", kind: "lifecycle" }),
  ]);
});

test("waits three days from the first failure, once per invoice", async () => {
  const { enqueue, deliveryDelays } = harness();
  await enqueue({ firstFailedAt: NOW - HOUR });
  await expect(enqueue({ firstFailedAt: NOW - HOUR })).resolves.toEqual({
    queued: false,
    reason: "duplicate_invoice",
  });
  expect(deliveryDelays()).toEqual([71 * HOUR]);
});

test("a renewal that failed more than three days ago is emailed on its next retry", async () => {
  const { enqueue, deliveryDelays } = harness();
  await enqueue({ firstFailedAt: NOW - 200 * HOUR });
  expect(deliveryDelays()).toEqual([0]);
});

test("an account outside the rollout can be queued again by a later retry", async () => {
  const { ctx, enqueue, row, attempt } = harness();
  flagResult.mockResolvedValue({ enabled: false });
  await enqueue();
  await attempt();
  expect(ctx.tables.renewal_switch_emails).toEqual([]);
  expect(retrieveSubscription).not.toHaveBeenCalled();

  flagResult.mockResolvedValue({ enabled: true });
  await expect(enqueue()).resolves.toEqual({ queued: true });
  await attempt();
  expect(row()).toMatchObject({ status: "sent" });
});

test.each([
  [
    "not_past_due",
    () => retrieveSubscription.mockResolvedValue({ status: "active" }),
  ],
  [
    "change_scheduled",
    () =>
      retrieveSubscription.mockResolvedValue(
        subscription({ cancel_at_period_end: true }),
      ),
  ],
  [
    "renewal_not_open",
    () =>
      retrieveSubscription.mockResolvedValue(
        subscription({ latest_invoice: { id: "in_2", status: "open" } }),
      ),
  ],
  [
    "payment_processing",
    () => listInvoicePayments.mockResolvedValue(payment("processing")),
  ],
  [
    "payment_blocked",
    () =>
      listCharges.mockResolvedValue({
        data: [{ outcome: { type: "blocked", reason: "highest_risk_level" } }],
      }),
  ],
  [
    "customer_blocked",
    () => retrieveCustomer.mockResolvedValue({ metadata: { blocked: "true" } }),
  ],
  [
    "pro_plus_price_unavailable",
    () => listPrices.mockResolvedValue({ data: [] }),
  ],
  [
    "account_email_unverified",
    () => getUser.mockResolvedValue({ id: "user_1", emailVerified: false }),
  ],
])(
  "sends nothing when the renewal is no longer switchable: %s",
  async (error, arrange) => {
    const { enqueue, row, attempt } = harness();
    await enqueue();
    arrange();
    await attempt();
    expect(row()).toMatchObject({ status: "canceled", error });
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

test.each([
  ["unsubscribed", "email_opt_outs", { kind: "lifecycle" }],
  [
    "consent_declined",
    "checkout_recovery_emails",
    { promotions_consent: "opt_out" },
  ],
  ["account_suspended", "user_suspensions", { status: "active" }],
  ["account_deleted", "user_deletion_fences", {}],
])(
  "respects an account that became %s during the lookups",
  async (error, table, fields) => {
    const { ctx, enqueue, row, attempt } = harness();
    await enqueue();
    getUser.mockImplementation(async (id: string) => {
      await ctx.db.insert(table, { user_id: "user_1", ...fields });
      return { id, email: recipient, emailVerified: true };
    });
    await attempt();
    expect(row()).toMatchObject({ status: "canceled", error });
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

test("a provider outage retries, but an ambiguous send never does", async () => {
  const { enqueue, row, attempt, deliveryDelays } = harness();
  await enqueue();
  retrieveSubscription.mockRejectedValueOnce(new Error("unavailable"));
  await attempt();
  expect(row()).toMatchObject({
    status: "pending",
    error: "stripe_lookup_failed",
  });
  expect(deliveryDelays()).toEqual([0, 60_000]);

  fetchMock.mockResolvedValue(new Response("{}", { status: 503 }));
  await attempt();
  await attempt();
  await expect(enqueue()).resolves.toMatchObject({ queued: false });
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(row()).toMatchObject({
    status: "uncertain",
    error: "http_503:unknown",
  });
  expect(deliveryDelays()).toHaveLength(2);
});

test("a send delayed by more than a day is dropped", async () => {
  const { enqueue, row, attempt } = harness();
  await enqueue();
  jest.setSystemTime(NOW + 25 * HOUR);
  await attempt();
  expect(row()).toMatchObject({ status: "canceled", error: "stale" });
  expect(fetchMock).not.toHaveBeenCalled();
});
