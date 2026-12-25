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

import { createHash } from "node:crypto";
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

describe("early reminder after a verification failure on an open checkout", () => {
  const failedAt = 1_800_000_000_000;
  const minutes = (n: number) => n * 60_000;
  const paymentAttempt = [
    "pi_1",
    "requires_payment_method",
    "ch_1",
    "pm_1",
    "card_declined",
    "authentication_required",
  ].join("\0");
  const attemptDigest = createHash("sha256")
    .update(paymentAttempt)
    .digest("hex");

  const openCheckout = (
    overrides: Record<string, unknown> = {},
    session: Record<string, unknown> = {},
  ) => ({
    status: "open",
    plan: "pro-monthly-plan",
    amountCents: 2900,
    sessionId: "cs_open",
    paymentAttempt,
    ...overrides,
    session: {
      id: "cs_open",
      consent_collection: { promotions: "auto" },
      consent: { promotions: "opt_in" },
      success_url: "https://hackerai.co/?checkout=success",
      ...session,
    },
  });

  const flags = (results: Record<string, unknown>) =>
    flagResult.mockImplementation(async (key: string) =>
      key in results ? results[key] : { enabled: true, variant: "test" },
    );

  const events = (name: string) =>
    capture.mock.calls
      .filter(([event]) => event.event === name)
      .map(([event]) => event.properties);

  function earlyHarness() {
    const h = harness();
    const now = jest.spyOn(Date, "now").mockReturnValue(failedAt + 30_000);
    const early = (overrides: Record<string, unknown> = {}) =>
      h.enqueue({
        sessionId: "cs_open",
        promotionsConsent: "opt_in",
        earlyAuth: { failedAt, attempt: attemptDigest },
        ...overrides,
      });
    // The ordinary expiry (or open-session decline) enqueue for the session.
    const expiry = (overrides: Record<string, unknown> = {}) =>
      h.enqueue({
        sessionId: "cs_open",
        promotionsConsent: "opt_in",
        ...overrides,
      });
    return { ...h, now, early, expiry };
  }

  beforeEach(() => {
    findCheckoutAuthRecovery.mockResolvedValue(openCheckout());
  });

  test("is sent once at seven minutes with the approved copy and its own telemetry", async () => {
    const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
    // Neither the pricing-dialog holdout nor turning off the expiry reminder
    // may veto a permitted email.
    flags({
      "checkout-auth-recovery": { enabled: true, variant: "control" },
      "checkout-recovery-email": { enabled: false },
    });
    const { ctx, now, early, attempt, rows } = earlyHarness();

    await expect(early()).resolves.toEqual({ queued: true });
    expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(
      minutes(7) - 30_000,
      expect.anything(),
      { recoveryId: rows()[0]._id },
    );
    now.mockReturnValue(failedAt + minutes(7));
    await attempt(rows()[0]._id);

    expect(rows()[0]).toMatchObject({ status: "sent", attempts: 1 });
    expect(findCheckoutAuthRecovery).toHaveBeenCalledWith(expect.anything(), {
      userId: "user_1",
      customerId: "cus_1",
      expectedSessionId: "cs_open",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const email = JSON.parse(fetch.mock.calls[0][1]!.body as string);
    expect(email.to).toBe(recipient);
    expect(email.subject).toBe("Trouble verifying your HackerAI payment?");
    expect(email.html).toContain(
      ">Trouble verifying your HackerAI payment?</h1>",
    );
    expect(email.text).toContain("HackerAI Pro ($29 USD per month)");
    expect(email.html).toContain(
      'href="https://hackerai.co/?utm_source=hackerai&amp;utm_medium=email&amp;utm_campaign=checkout_auth_immediate#pricing"',
    );
    expect(email.headers).toEqual({
      "List-Unsubscribe": `<https://hackerai.co/api/email/unsubscribe?token=${rows()[0].unsubscribe_token}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    });
    expect(`${email.subject}${email.text}${email.html}`).not.toMatch(
      new RegExp(`cs_open|pi_1|ch_1|pm_1|cus_1|${attemptDigest}`),
    );

    // The webhook records this reminder's exposure; it joins no other test.
    expect(exposures()).toHaveLength(0);
    expect(rows()[0].variant).toBeUndefined();
    expect(events("checkout_auth_recovery_exposure")).toHaveLength(0);
    expect(events("checkout_recovery_email_outcome")).toEqual([
      expect.objectContaining({
        outcome: "sent",
        reminder_timing: "immediate",
        checkout_auth_immediate_variant: "test",
      }),
    ]);
  });

  test.each([
    ["sent", sent],
    [
      "uncertain",
      () => Response.json({ errors: [{ code: 10000 }] }, { status: 502 }),
    ],
  ])(
    "once %s, repeats and the expiry event never send again but a later decline still applies",
    async (status, response) => {
      const fetch = jest
        .spyOn(globalThis, "fetch")
        .mockImplementation(async () => response());
      const { now, early, expiry, enqueue, attempt, rows } = earlyHarness();
      await early();
      now.mockReturnValue(failedAt + minutes(7));
      await attempt(rows()[0]._id);
      expect(rows()[0]).toMatchObject({ status });
      await attempt(rows()[0]._id);

      await expect(early()).resolves.toEqual({
        queued: false,
        reason: "duplicate_session",
      });
      now.mockReturnValue(failedAt + 24 * 60 * 60 * 1000);
      await expect(expiry()).resolves.toEqual({
        queued: false,
        reason: "duplicate_session",
      });
      // The account cooldown covers the user's other checkouts.
      await expect(enqueue({ sessionId: "cs_other" })).resolves.toEqual({
        queued: false,
        reason: "recently_reminded",
      });
      await expect(expiry({ promotionsConsent: "opt_out" })).resolves.toEqual({
        queued: false,
        reason: "duplicate_session",
      });
      expect(rows()[0]).toMatchObject({
        status,
        promotions_consent: "opt_out",
      });

      now.mockReturnValue(failedAt + 60 * 24 * 60 * 60 * 1000);
      await expect(enqueue({ sessionId: "cs_much_later" })).resolves.toEqual({
        queued: false,
        reason: "consent_declined",
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  test("one that sent nothing leaves the ordinary expiry reminder for that session", async () => {
    const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
    flags({
      "checkout-auth-immediate": { enabled: true, variant: "control" },
    });
    const { now, early, expiry, attempt, rows } = earlyHarness();
    await early();
    now.mockReturnValue(failedAt + minutes(7));
    await attempt(rows()[0]._id);
    expect(rows()[0]).toMatchObject({
      status: "canceled",
      error: "immediate_control",
    });

    findCheckoutAuthRecovery.mockResolvedValue(null);
    now.mockReturnValue(failedAt + 24 * 60 * 60 * 1000);
    await expect(expiry()).resolves.toEqual({ queued: true });
    await attempt(rows()[1]._id);

    expect(rows()[1]).toMatchObject({ status: "sent", variant: "test" });
    expect(rows()[1].early_auth).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetch.mock.calls[0][1]!.body as string).html).toContain(
      "utm_campaign=checkout_recovery#pricing",
    );
    expect(exposures()).toHaveLength(1);
    expect(events("checkout_recovery_email_outcome")).toEqual([
      expect.objectContaining({
        error: "immediate_control",
        reminder_timing: "immediate",
        checkout_auth_immediate_variant: "control",
      }),
      expect.objectContaining({ outcome: "sent", reminder_timing: "expired" }),
    ]);
  });

  test("an expiry or decline before it is due cancels it and records the decline", async () => {
    jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
    const { early, expiry, attempt, rows } = earlyHarness();
    await early();
    await expect(expiry({ promotionsConsent: "opt_out" })).resolves.toEqual({
      queued: false,
      reason: "consent_declined",
    });
    expect(rows()[0]).toMatchObject({
      status: "canceled",
      error: "consent_declined",
      promotions_consent: "opt_out",
    });
    await attempt(rows()[0]._id);
    expect(globalThis.fetch).not.toHaveBeenCalled();

    // A session that expires before its early reminder is due.
    await early({ userId: "user_2", sessionId: "cs_short" });
    await expect(
      expiry({ userId: "user_2", sessionId: "cs_short" }),
    ).resolves.toEqual({ queued: true });
    expect(
      rows().find((row) => row.user_id === "user_2" && row.early_auth),
    ).toMatchObject({ status: "canceled", error: "checkout_expired" });
  });

  test.each([
    ["no opt-in", { promotionsConsent: undefined }, "early_consent_required"],
    [
      "a malformed digest",
      { earlyAuth: { failedAt, attempt: "pi_1" } },
      "early_invalid",
    ],
    [
      "a fractional time",
      { earlyAuth: { failedAt: failedAt + 0.5, attempt: attemptDigest } },
      "early_invalid",
    ],
    [
      "a future failure",
      {
        earlyAuth: { failedAt: failedAt + minutes(2), attempt: attemptDigest },
      },
      "early_future",
    ],
    [
      "a stale failure",
      {
        earlyAuth: {
          failedAt: failedAt - minutes(7),
          attempt: attemptDigest,
        },
      },
      "early_stale",
    ],
  ])("is rejected without a row for %s", async (_case, overrides, reason) => {
    const { ctx, early, expiry, rows } = earlyHarness();
    await expect(early(overrides)).resolves.toEqual({
      queued: false,
      reason,
    });
    expect(rows()).toHaveLength(0);
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
    // The session's ordinary expiry reminder is unaffected.
    await expect(expiry()).resolves.toEqual({ queued: true });
  });

  test.each([
    ["held out", { enabled: true, variant: "control" }],
    ["unavailable", undefined],
  ])("is sent while the expiry reminder is %s", async (_case, result) => {
    const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
    flags({ "checkout-recovery-email": result });
    const { now, early, attempt, rows } = earlyHarness();
    await early();
    now.mockReturnValue(failedAt + minutes(7));
    await attempt(rows()[0]._id);
    expect(rows()[0]).toMatchObject({ status: "sent" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(exposures()).toHaveLength(0);
  });

  test("an account reminded recently gets no early reminder", async () => {
    jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
    findCheckoutAuthRecovery.mockResolvedValue(null);
    const { early, enqueue, attempt, rows } = earlyHarness();
    await enqueue({ sessionId: "cs_old" });
    await attempt(rows()[0]._id);
    await expect(early()).resolves.toEqual({
      queued: false,
      reason: "recently_reminded",
    });
  });

  const arm = (flag: string, result: unknown) => () =>
    flags({ [flag]: result });
  const lookup =
    (overrides: Record<string, unknown>, session?: Record<string, unknown>) =>
    () =>
      findCheckoutAuthRecovery.mockResolvedValue(
        openCheckout(overrides, session),
      );
  test.each([
    [
      "immediate control",
      arm("checkout-auth-immediate", { enabled: true, variant: "control" }),
      "immediate_control",
    ],
    [
      "immediate off",
      arm("checkout-auth-immediate", { enabled: false }),
      "immediate_off",
    ],
    [
      "PostHog unconfigured",
      () => delete process.env.POSTHOG_PROJECT_API_KEY,
      "experiment_not_configured",
    ],
    [
      "no recovery",
      () => findCheckoutAuthRecovery.mockResolvedValue(null),
      "checkout_not_open",
    ],
    ["an expired session", lookup({ status: "expired" }), "checkout_not_open"],
    ["another session", lookup({ sessionId: "cs_new" }), "checkout_not_open"],
    ["another plan", lookup({ plan: "ultra-monthly-plan" }), "plan_changed"],
    [
      "a newer payment attempt",
      lookup({ paymentAttempt: `${paymentAttempt}x` }),
      "payment_attempt_changed",
    ],
    [
      "an opt-out",
      lookup({}, { consent: { promotions: "opt_out" } }),
      "consent_declined",
    ],
    [
      "no consent collection",
      lookup({}, { consent_collection: null }),
      "consent_not_opted_in",
    ],
    [
      "another origin",
      lookup({}, { success_url: "https://preview.example.test/" }),
      "origin_mismatch",
    ],
    [
      "an active subscription",
      () =>
        listSubscriptions.mockResolvedValue({ data: [{ status: "active" }] }),
      "already_subscribed",
    ],
  ])(
    "with %s is canceled without falling back to the generic reminder",
    async (_case, arrange, error) => {
      const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
      arrange();
      const { now, early, attempt, rows } = earlyHarness();
      await early();
      now.mockReturnValue(failedAt + minutes(7));
      await expect(attempt(rows()[0]._id)).resolves.toBeNull();

      expect(rows()[0]).toMatchObject({ status: "canceled", error });
      expect(fetch).not.toHaveBeenCalled();
      expect(exposures()).toHaveLength(0);
      if (error === "consent_declined")
        expect(rows()[0].promotions_consent).toBe("opt_out");
      expect(events("checkout_auth_recovery_exposure")).toHaveLength(0);
    },
  );

  test.each([
    [
      "a decline on the same checkout",
      (h: ReturnType<typeof earlyHarness>) =>
        h.expiry({ promotionsConsent: "opt_out" }),
      "consent_declined",
    ],
    [
      "an unsubscribe",
      (h: ReturnType<typeof earlyHarness>) =>
        h.run("unsubscribe", {
          serviceKey,
          token: h.rows()[0].unsubscribe_token,
        }),
      "unsubscribed",
    ],
    [
      "a suspension",
      (h: ReturnType<typeof earlyHarness>) =>
        h.ctx.db.insert("user_suspensions", {
          user_id: "user_1",
          status: "active",
          category: "dispute_billing_hold",
        }),
      "account_suspended",
    ],
  ])(
    "%s during the final checks stops the send",
    async (_case, interrupt, error) => {
      const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
      const h = earlyHarness();
      await h.early();
      findCheckoutAuthRecovery.mockImplementationOnce(async () => {
        await interrupt(h);
        return openCheckout();
      });
      h.now.mockReturnValue(failedAt + minutes(7));
      await h.attempt(h.rows()[0]._id);

      expect(h.rows()[0]).toMatchObject({ status: "canceled", error });
      expect(fetch).not.toHaveBeenCalled();
      expect(events("checkout_auth_recovery_exposure")).toHaveLength(0);
    },
  );

  test("a transient failure retries only while it can still go out within ten minutes", async () => {
    const fetch = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(
        Response.json({ errors: [{ code: 10001 }] }, { status: 429 }),
      );
    findCheckoutAuthRecovery.mockRejectedValueOnce(new Error("Unavailable"));
    const { ctx, now, early, attempt, rows } = earlyHarness();
    await early();

    now.mockReturnValue(failedAt + minutes(7));
    await expect(attempt(rows()[0]._id)).resolves.toBeNull();
    expect(rows()[0]).toMatchObject({
      status: "pending",
      error: "auth_lookup_failed",
    });
    expect(ctx.scheduler.runAfter).toHaveBeenLastCalledWith(
      60_000,
      expect.anything(),
      { recoveryId: rows()[0]._id },
    );

    // The next retry would land after the deadline, so none is scheduled.
    now.mockReturnValue(failedAt + minutes(8));
    await attempt(rows()[0]._id);
    expect(rows()[0]).toMatchObject({
      status: "failed",
      error: "http_429:10001",
      attempts: 2,
    });
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalledWith(
      240_000,
      expect.anything(),
      expect.anything(),
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("is never sent after ten minutes, even from a late retry or slow checks", async () => {
    const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
    flags({ "checkout-auth-immediate": undefined });
    const { now, early, attempt, rows } = earlyHarness();
    await early();
    now.mockReturnValue(failedAt + minutes(7));
    await attempt(rows()[0]._id);
    expect(rows()[0]).toMatchObject({
      status: "pending",
      error: "experiment_unavailable",
    });
    flags({});
    now.mockReturnValue(failedAt + minutes(10) + 1);
    await attempt(rows()[0]._id);
    expect(rows()[0]).toMatchObject({ status: "canceled", error: "stale" });

    // The deadline passes while the final Stripe check runs.
    now.mockReturnValue(failedAt + 30_000);
    await early({ userId: "user_2", sessionId: "cs_slow" });
    now.mockReturnValue(failedAt + minutes(9));
    findCheckoutAuthRecovery.mockImplementationOnce(async () => {
      now.mockReturnValue(failedAt + minutes(10) + 1);
      return openCheckout({ sessionId: "cs_slow" }, { id: "cs_slow" });
    });
    await attempt(rows()[1]._id);
    expect(rows()[1]).toMatchObject({ status: "canceled", error: "stale" });
    expect(fetch).not.toHaveBeenCalled();
  });
});
