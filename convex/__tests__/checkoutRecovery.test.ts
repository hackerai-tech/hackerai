/** @jest-environment node */

jest.mock("../lib/serviceFunctions", () => ({
  mutation: (definition: unknown) => definition,
  internalAction: (definition: unknown) => definition,
  internalMutation: (definition: unknown) => definition,
  internalQuery: (definition: unknown) => definition,
}));

const findCheckoutAuthRecovery = jest.fn();
jest.mock("../../lib/billing/checkout-auth-recovery", () => ({
  findCheckoutAuthRecovery: (...args: unknown[]) =>
    findCheckoutAuthRecovery(...args),
}));

const getUser = jest.fn();
jest.mock("@workos-inc/node", () => ({
  WorkOS: class {
    userManagement = { getUser };
  },
}));

const retrieveCustomer = jest.fn();
const listSubscriptions = jest.fn();
jest.mock("stripe", () =>
  jest.fn().mockImplementation(() => ({
    customers: { retrieve: retrieveCustomer },
    subscriptions: { list: listSubscriptions },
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
import * as recovery from "../checkoutRecovery";
import { deliver } from "../checkoutRecoveryActions";

const originalEnv = { ...process.env };
const serviceKey = "synthetic-service-key";
const recipient = "buyer@example.test";

beforeEach(() => {
  Object.assign(process.env, {
    CONVEX_SERVICE_ROLE_KEY: serviceKey,
    CLOUDFLARE_ACCOUNT_ID: "synthetic-account",
    CLOUDFLARE_EMAIL_API_TOKEN: "synthetic-token",
    STRIPE_SECRET_KEY: "sk_test_synthetic",
    WORKOS_API_KEY: "synthetic-key",
    WORKOS_CLIENT_ID: "synthetic-client",
    POSTHOG_PROJECT_API_KEY: "phc_synthetic",
  });
  flagResult.mockReset().mockResolvedValue({ enabled: true, variant: "test" });
  capture.mockReset();
  findCheckoutAuthRecovery.mockReset().mockResolvedValue(null);
  getUser.mockReset().mockImplementation(async (id: string) => ({
    id,
    email: recipient,
    emailVerified: true,
  }));
  retrieveCustomer.mockReset().mockResolvedValue({ id: "cus_1", metadata: {} });
  listSubscriptions.mockReset().mockResolvedValue({ data: [] });
});

afterEach(() => {
  process.env = { ...originalEnv };
  jest.restoreAllMocks();
});

const exposures = () =>
  capture.mock.calls.filter(
    ([event]) => event.event === "checkout_recovery_email_exposure",
  );

const sent = () =>
  Response.json({ success: true, result: { queued: [recipient] } });

function harness() {
  const ctx = database();
  const run = (name: keyof typeof recovery, args: unknown) =>
    (recovery[name] as any).handler(ctx, args);
  const enqueue = (overrides: Record<string, unknown> = {}) =>
    run("enqueue", {
      serviceKey,
      sessionId: `cs_${ctx.tables.checkout_recovery_emails?.length ?? 0}`,
      userId: "user_1",
      customerId: "cus_1",
      requestedPlan: "pro-monthly-plan",
      appUrl: "https://hackerai.co",
      ...overrides,
    });
  const attempt = (recoveryId: string) =>
    (deliver as any).handler(
      {
        runMutation: (ref: any, args: unknown) =>
          run(getFunctionName(ref).split(":")[1] as any, args),
        runQuery: (ref: any, args: unknown) =>
          run(getFunctionName(ref).split(":")[1] as any, args),
      },
      { recoveryId },
    );
  const rows = () => ctx.tables.checkout_recovery_emails ?? [];
  return { ctx, run, enqueue, attempt, rows };
}

test("an abandoned checkout gets one reminder that links to pricing and can unsubscribe", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
  const { ctx, enqueue, attempt, rows } = harness();

  await expect(enqueue()).resolves.toEqual({ queued: true });
  await attempt(rows()[0]._id);

  expect(rows()[0]).toMatchObject({ status: "sent", attempts: 1 });
  expect(fetch).toHaveBeenCalledTimes(1);
  const body = JSON.parse(fetch.mock.calls[0][1]!.body as string);
  expect(body.to).toBe(recipient);
  expect(body.html).toContain(
    "https://hackerai.co/?utm_source=hackerai&amp;utm_medium=email&amp;utm_campaign=checkout_recovery#pricing",
  );
  expect(body.headers).toEqual({
    "List-Unsubscribe": `<https://hackerai.co/api/email/unsubscribe?token=${rows()[0].unsubscribe_token}>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  });

  // A second abandoned checkout inside the window gets no second email.
  await expect(enqueue()).resolves.toEqual({
    queued: false,
    reason: "recently_reminded",
  });
  expect(ctx.scheduler.runAfter).toHaveBeenCalledTimes(2); // send + lease
});

test.each(["test", "control"])(
  "verification %s changes only the existing reminder instructions",
  async (arm) => {
    const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
    flagResult.mockImplementation(async (key: string) => ({
      enabled: true,
      variant: key === "checkout-auth-recovery" ? arm : "test",
    }));
    findCheckoutAuthRecovery.mockResolvedValue({
      status: "expired",
      plan: "pro-monthly-plan",
      amountCents: 2900,
    });
    const { enqueue, attempt, rows } = harness();
    await enqueue();
    await attempt(rows()[0]._id);
    expect(findCheckoutAuthRecovery).toHaveBeenCalledWith(expect.anything(), {
      userId: "user_1",
      customerId: "cus_1",
      expectedSessionId: "cs_0",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const email = JSON.parse(fetch.mock.calls[0][1]!.body as string);
    expect(email.text.includes("Bank verification")).toBe(arm === "test");
    if (arm === "test") expect(email.text).toContain("$29 USD per month");
    expect(email.html).toContain("#pricing");
    expect(email.headers["List-Unsubscribe-Post"]).toBe(
      "List-Unsubscribe=One-Click",
    );
    expect(capture).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "checkout_auth_recovery_exposure",
        properties: expect.objectContaining({
          "$feature/checkout-auth-recovery": arm,
          surface: "reminder",
        }),
      }),
    );
    expect(exposures()).toHaveLength(1);
  },
);

test("a verification lookup failure keeps the ordinary reminder with no new exposure", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
  findCheckoutAuthRecovery.mockRejectedValue(new Error("Unavailable"));
  const { enqueue, attempt, rows } = harness();
  await enqueue();
  await attempt(rows()[0]._id);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(JSON.parse(fetch.mock.calls[0][1]!.body as string).text).not.toContain(
    "Bank verification",
  );
  expect(capture).not.toHaveBeenCalledWith(
    expect.objectContaining({ event: "checkout_auth_recovery_exposure" }),
  );
});

test("a customer who subscribed after abandoning checkout gets no reminder", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
  listSubscriptions.mockResolvedValue({ data: [{ status: "active" }] });
  const { enqueue, attempt, rows } = harness();

  await enqueue();
  await attempt(rows()[0]._id);

  expect(fetch).not.toHaveBeenCalled();
  expect(rows()[0]).toMatchObject({
    status: "canceled",
    error: "already_subscribed",
  });
});

test("a declined promotions checkbox or an unsubscribe stops the reminder", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
  const { run, enqueue, attempt, rows } = harness();

  await expect(enqueue({ promotionsConsent: "opt_out" })).resolves.toEqual({
    queued: false,
    reason: "consent_declined",
  });

  // Unsubscribing while a reminder is queued cancels it before sending.
  await enqueue({ userId: "user_2" });
  const queued = rows()[1];
  await expect(
    run("unsubscribe", { serviceKey, token: queued.unsubscribe_token }),
  ).resolves.toEqual({ unsubscribed: true });
  await attempt(queued._id);

  expect(fetch).not.toHaveBeenCalled();
  expect(queued).toMatchObject({ status: "canceled", error: "unsubscribed" });
  await expect(
    enqueue({ userId: "user_2", sessionId: "cs_later" }),
  ).resolves.toEqual({ queued: false, reason: "unsubscribed" });
});

test("a checkout decline outlasts the reminder window for that account only", async () => {
  const start = 1_800_000_000_000;
  const now = jest.spyOn(Date, "now").mockReturnValue(start);
  const { ctx, enqueue } = harness();
  await enqueue({ customerId: "cus_old", promotionsConsent: "opt_out" });

  now.mockReturnValue(start + 120 * 24 * 60 * 60 * 1000);
  for (const promotionsConsent of [undefined, "opt_in"]) {
    await expect(
      enqueue({ customerId: "cus_new", promotionsConsent }),
    ).resolves.toEqual({ queued: false, reason: "consent_declined" });
  }
  expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
  await expect(enqueue({ userId: "user_2" })).resolves.toEqual({
    queued: true,
  });
});

test("a decline recorded while mail is disabled still applies when it returns", async () => {
  const { enqueue, rows } = harness();
  delete process.env.CLOUDFLARE_EMAIL_API_TOKEN;
  await expect(enqueue()).resolves.toEqual({
    queued: false,
    reason: "not_configured",
  });
  await enqueue({ promotionsConsent: "opt_out" });
  expect(rows()).toHaveLength(1);
  expect(rows()[0]).toMatchObject({
    status: "canceled",
    error: "consent_declined",
  });

  process.env.CLOUDFLARE_EMAIL_API_TOKEN = "synthetic-token";
  await expect(enqueue()).resolves.toEqual({
    queued: false,
    reason: "consent_declined",
  });
});

test.each(["first attempt", "retry"])(
  "a decline on another checkout stops the queued %s before assignment",
  async (stage) => {
    const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
    const { enqueue, attempt, rows } = harness();
    await enqueue();
    const reminder = rows()[0];
    if (stage === "retry") {
      fetch.mockResolvedValueOnce(
        Response.json({ errors: [{ code: 10001 }] }, { status: 429 }),
      );
      await attempt(reminder._id);
      expect(reminder).toMatchObject({ status: "pending", attempts: 1 });
    }
    await enqueue({ promotionsConsent: "opt_out" });
    await attempt(reminder._id);

    const previousAttempts = stage === "retry" ? 1 : 0;
    expect(reminder).toMatchObject({
      status: "canceled",
      error: "consent_declined",
      attempts: previousAttempts,
    });
    expect(fetch).toHaveBeenCalledTimes(previousAttempts);
    expect(exposures()).toHaveLength(previousAttempts);
  },
);

test("a decline during lookup stops delivery and verification exposure", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
  const { enqueue, attempt, rows } = harness();
  await enqueue();
  getUser.mockImplementationOnce(async (id: string) => {
    await enqueue({ promotionsConsent: "opt_out" });
    return { id, email: recipient, emailVerified: true };
  });
  findCheckoutAuthRecovery.mockResolvedValue({
    status: "expired",
    plan: "pro-monthly-plan",
    amountCents: 2900,
  });
  await attempt(rows()[0]._id);

  expect(rows()[0]).toMatchObject({
    status: "canceled",
    error: "consent_declined",
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(capture).not.toHaveBeenCalledWith(
    expect.objectContaining({ event: "checkout_auth_recovery_exposure" }),
  );
});

test("a throttled send is retried, and Stripe redelivery never queues twice", async () => {
  const fetch = jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({ errors: [{ code: 10001 }] }, { status: 429 }),
    )
    .mockResolvedValueOnce(sent());
  const { ctx, enqueue, attempt, rows } = harness();

  findCheckoutAuthRecovery.mockResolvedValue({
    status: "expired",
    plan: "pro-monthly-plan",
    amountCents: 2900,
  });
  const authExposures = () =>
    capture.mock.calls.filter(
      ([event]) => event.event === "checkout_auth_recovery_exposure",
    );
  await enqueue({ sessionId: "cs_same" });
  await expect(enqueue({ sessionId: "cs_same" })).resolves.toEqual({
    queued: false,
    reason: "duplicate_session",
  });
  await attempt(rows()[0]._id);
  expect(rows()[0]).toMatchObject({ status: "pending", attempts: 1 });
  expect(authExposures()).toHaveLength(0);
  expect(ctx.scheduler.runAfter).toHaveBeenLastCalledWith(
    60_000,
    expect.anything(),
    { recoveryId: rows()[0]._id },
  );

  await attempt(rows()[0]._id);
  expect(rows()[0]).toMatchObject({
    status: "sent",
    attempts: 2,
    variant: "test",
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(authExposures()).toHaveLength(1);
  // The retry keeps its arm and is not exposed again.
  expect(exposures()).toHaveLength(1);
});

test("a Cloudflare server error is never resent, since the reminder may have gone out", async () => {
  const fetch = jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(
      Response.json({ errors: [{ code: 10000 }] }, { status: 502 }),
    );
  const { enqueue, attempt, rows } = harness();

  await enqueue();
  await attempt(rows()[0]._id);
  expect(rows()[0]).toMatchObject({ status: "uncertain", attempts: 1 });
  await attempt(rows()[0]._id);
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("the holdout arm is exposed at the same point but gets no email", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
  flagResult.mockResolvedValue({ enabled: true, variant: "control" });
  const { enqueue, attempt, rows } = harness();

  await enqueue();
  await attempt(rows()[0]._id);

  expect(fetch).not.toHaveBeenCalled();
  expect(findCheckoutAuthRecovery).not.toHaveBeenCalled();
  expect(rows()[0]).toMatchObject({
    status: "canceled",
    error: "holdout",
    variant: "control",
  });
  expect(exposures()).toEqual([
    [
      expect.objectContaining({
        distinctId: "user_1",
        properties: expect.objectContaining({
          "$feature/checkout-recovery-email": "control",
        }),
      }),
    ],
  ]);
});

test("nobody is emailed or exposed while the experiment is off or unconfigured", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
  const { enqueue, attempt, rows } = harness();

  flagResult.mockResolvedValue({ enabled: false });
  await enqueue({ userId: "user_off" });
  await attempt(rows()[0]._id);
  delete process.env.POSTHOG_PROJECT_API_KEY;
  await enqueue({ userId: "user_unconfigured" });
  await attempt(rows()[1]._id);

  expect(fetch).not.toHaveBeenCalled();
  expect(exposures()).toHaveLength(0);
  expect(rows().map((row) => row.error)).toEqual([
    "experiment_off",
    "experiment_not_configured",
  ]);
});

test("the 30-day window runs from delivery, so a retried send still blocks the next session", async () => {
  jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(
      Response.json({ errors: [{ code: 10001 }] }, { status: 429 }),
    )
    .mockResolvedValue(sent());
  const now = jest.spyOn(Date, "now");
  const { enqueue, attempt, rows } = harness();
  const start = 1_800_000_000_000;

  now.mockReturnValue(start);
  await enqueue();
  await attempt(rows()[0]._id);
  now.mockReturnValue(start + 60_000);
  await attempt(rows()[0]._id);
  expect(rows()[0]).toMatchObject({ status: "sent", sent_at: start + 60_000 });

  now.mockReturnValue(start + recovery.CHECKOUT_RECOVERY_WINDOW_MS + 30_000);
  await expect(enqueue()).resolves.toEqual({
    queued: false,
    reason: "recently_reminded",
  });
  now.mockReturnValue(start + recovery.CHECKOUT_RECOVERY_WINDOW_MS + 61_000);
  await expect(enqueue()).resolves.toEqual({ queued: true });
});

test("a reminder delayed past a day is canceled instead of sent late", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
  const now = jest.spyOn(Date, "now");
  const { enqueue, attempt, rows } = harness();
  const start = 1_800_000_000_000;

  now.mockReturnValue(start);
  await enqueue();
  now.mockReturnValue(start + 2 * 24 * 60 * 60 * 1000);
  await attempt(rows()[0]._id);

  expect(fetch).not.toHaveBeenCalled();
  expect(rows()[0]).toMatchObject({ status: "canceled", error: "stale" });
});

test("an older live subscription behind a page of canceled ones still blocks the reminder", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
  listSubscriptions
    .mockResolvedValueOnce({
      data: [{ id: "sub_canceled", status: "canceled" }],
      has_more: true,
    })
    .mockResolvedValueOnce({
      data: [{ id: "sub_live", status: "active" }],
      has_more: false,
    });
  const { enqueue, attempt, rows } = harness();

  await enqueue();
  await attempt(rows()[0]._id);

  expect(listSubscriptions).toHaveBeenLastCalledWith(
    expect.objectContaining({ starting_after: "sub_canceled" }),
  );
  expect(fetch).not.toHaveBeenCalled();
  expect(rows()[0]).toMatchObject({ error: "already_subscribed" });
});

test("a subscription scan that runs long is retried instead of outlasting the send lease", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
  const now = jest.spyOn(Date, "now");
  let clock = 1_800_000_000_000;
  now.mockImplementation(() => clock);
  // Every page is slow and another page always follows.
  listSubscriptions.mockImplementation(async () => {
    clock += 20_000;
    return {
      data: [{ id: `sub_${clock}`, status: "canceled" }],
      has_more: true,
    };
  });
  const { enqueue, attempt, rows } = harness();

  await enqueue();
  await attempt(rows()[0]._id);

  expect(fetch).not.toHaveBeenCalled();
  expect(listSubscriptions).toHaveBeenCalledTimes(2);
  expect(rows()[0]).toMatchObject({
    status: "pending",
    error: "stripe_lookup_slow",
  });
});

test("a send that would start after the lease could expire is retried instead", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
  const now = jest.spyOn(Date, "now");
  let clock = 1_800_000_000_000;
  now.mockImplementation(() => clock);
  // One final page that stays connected but answers after 100 seconds.
  listSubscriptions.mockImplementation(async () => {
    clock += 100_000;
    return { data: [{ id: "sub_old", status: "canceled" }], has_more: false };
  });
  const { enqueue, attempt, rows } = harness();

  await enqueue();
  await attempt(rows()[0]._id);

  expect(fetch).not.toHaveBeenCalled();
  expect(rows()[0]).toMatchObject({ status: "pending", error: "lookup_slow" });
});

test("a billing hold, an unsubscribe during the lookups, or account deletion stops the reminder", async () => {
  const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
  const { ctx, run, enqueue, attempt, rows } = harness();

  // A non-fraud dispute holds billing without blocking chat access.
  await ctx.db.insert("user_suspensions", {
    user_id: "user_hold",
    status: "active",
    category: "dispute_billing_hold",
  });
  await enqueue({ userId: "user_hold" });
  await attempt(rows()[0]._id);

  // The user unsubscribes from an older reminder while WorkOS is answering.
  await enqueue({ userId: "user_racing" });
  getUser.mockImplementationOnce(async (id: string) => {
    await run("unsubscribe", {
      serviceKey,
      token: rows()[1].unsubscribe_token,
    });
    return { id, email: recipient, emailVerified: true };
  });
  await attempt(rows()[1]._id);

  await ctx.db.insert("user_deletion_fences", {
    user_id: "user_deleted",
    started_at: 1,
  });
  await expect(enqueue({ userId: "user_deleted" })).resolves.toEqual({
    queued: false,
    reason: "account_deleted",
  });

  expect(fetch).not.toHaveBeenCalled();
  expect(rows().map((row) => row.error)).toEqual([
    "account_suspended",
    "unsubscribed",
  ]);
});

test("turning the experiment off stops a reminder already waiting to retry", async () => {
  const fetch = jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(
      Response.json({ errors: [{ code: 10001 }] }, { status: 429 }),
    );
  const { enqueue, attempt, rows } = harness();

  await enqueue({ userId: "user_flag_off" });
  await attempt(rows()[0]._id);
  expect(rows()[0]).toMatchObject({ status: "pending", variant: "test" });

  flagResult.mockResolvedValue({ enabled: false });
  await attempt(rows()[0]._id);
  flagResult.mockResolvedValue({ enabled: true, variant: "test" });
  await enqueue({ userId: "user_unconfigured_retry" });
  await attempt(rows()[1]._id);
  expect(rows()[1]).toMatchObject({ status: "pending", variant: "test" });
  delete process.env.POSTHOG_PROJECT_API_KEY;
  await attempt(rows()[1]._id);

  expect(fetch).toHaveBeenCalledTimes(2); // only the two throttled first sends
  expect(rows().map((row) => [row.status, row.error])).toEqual([
    ["canceled", "experiment_off"],
    ["canceled", "experiment_not_configured"],
  ]);
});
