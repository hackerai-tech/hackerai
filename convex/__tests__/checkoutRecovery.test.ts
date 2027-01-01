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

function legacyRow(overrides: Record<string, unknown> = {}) {
  return {
    user_id: "user_1",
    stripe_checkout_session_id: "cs_old",
    stripe_customer_id: "cus_1",
    requested_plan: "pro-monthly-plan",
    app_url: "https://hackerai.co",
    unsubscribe_token: "a".repeat(64),
    status: "pending",
    attempts: 0,
    created_at: Date.now(),
    updated_at: Date.now(),
    ...overrides,
  };
}

test.each([undefined, "opt_in"])(
  "an expiry with consent %s never schedules a reminder, even on redelivery",
  async (promotionsConsent) => {
    const { ctx, enqueue, rows } = harness();
    for (let i = 0; i < 2; i++)
      await expect(
        enqueue({ sessionId: "cs_old", promotionsConsent }),
      ).resolves.toMatchObject({ queued: false });
    expect(rows()).toHaveLength(0);
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
  },
);

test.each([{}, { attempts: 1, variant: "test" }])(
  "cancels a legacy expiry job %j before any lookup or delivery",
  async (overrides) => {
    const { ctx, attempt, rows } = harness();
    const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
    const id = await ctx.db.insert(
      "checkout_recovery_emails",
      legacyRow(overrides),
    );
    await attempt(id);
    await attempt(id);
    expect(rows()[0]).toMatchObject({
      status: "canceled",
      error: "checkout_expired",
    });
    expect(retrieveCustomer).not.toHaveBeenCalled();
    expect(flagResult).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
  },
);

test("an in-flight legacy receipt cannot schedule another attempt", async () => {
  const { ctx, run, rows } = harness();
  const recoveryId = await ctx.db.insert(
    "checkout_recovery_emails",
    legacyRow({ status: "sending", attempts: 1 }),
  );
  await run("finish", {
    recoveryId,
    attempt: 1,
    status: "retry",
    variant: "test",
    error: "http_429",
  });
  expect(rows()[0]).toMatchObject({ status: "failed", variant: "test" });
  expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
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
    // The expiry webhook and open-session declines share this payload.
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
    // Pricing-dialog assignment is independent.
    flags({ "checkout-auth-recovery": { enabled: true, variant: "control" } });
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
      const { now, early, expiry, attempt, rows } = earlyHarness();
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
        reason: "checkout_expired",
      });
      // The account cooldown covers the user's other checkouts.
      await expect(
        early({
          sessionId: "cs_other",
          earlyAuth: { failedAt: Date.now(), attempt: attemptDigest },
        }),
      ).resolves.toEqual({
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
      await expect(
        early({
          sessionId: "cs_much_later",
          earlyAuth: { failedAt: Date.now(), attempt: attemptDigest },
        }),
      ).resolves.toEqual({
        queued: false,
        reason: "consent_declined",
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  test("an immediate holdout gets no fallback on expiry", async () => {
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

    now.mockReturnValue(failedAt + 24 * 60 * 60 * 1000);
    await expect(expiry()).resolves.toMatchObject({ queued: false });
    expect(rows()).toHaveLength(1);
    expect(fetch).not.toHaveBeenCalled();
    expect(exposures()).toHaveLength(0);
    expect(events("checkout_recovery_email_outcome")).toEqual([
      expect.objectContaining({
        error: "immediate_control",
        reminder_timing: "immediate",
        checkout_auth_immediate_variant: "control",
      }),
    ]);
  });

  test("an expiry or decline before it is due cancels it and records the decline", async () => {
    jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
    const { early, expiry, attempt, rows } = earlyHarness();
    await early();
    await expect(expiry({ promotionsConsent: "opt_out" })).resolves.toEqual({
      queued: false,
      reason: "duplicate_session",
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
    ).resolves.toEqual({ queued: false, reason: "checkout_expired" });
    expect(rows()).toHaveLength(2);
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
    const { ctx, early, rows } = earlyHarness();
    await expect(early(overrides)).resolves.toEqual({
      queued: false,
      reason,
    });
    expect(rows()).toHaveLength(0);
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
  });

  test("a decline survives disabled mail, duplicate webhooks and the account cooldown", async () => {
    const { early, expiry, ctx, rows, now } = earlyHarness();
    delete process.env.CLOUDFLARE_EMAIL_API_TOKEN;
    await expect(early()).resolves.toMatchObject({
      queued: false,
      reason: "not_configured",
    });
    const decline = { sessionId: "cs_decline", promotionsConsent: "opt_out" };
    await expiry(decline);
    await expiry(decline);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({
      status: "canceled",
      promotions_consent: "opt_out",
    });
    process.env.CLOUDFLARE_EMAIL_API_TOKEN = "synthetic-token";
    now.mockReturnValue(failedAt + 4 * recovery.CHECKOUT_RECOVERY_WINDOW_MS);
    const earlyAuth = { failedAt: Date.now(), attempt: attemptDigest };
    await expect(early({ customerId: "cus_new", earlyAuth })).resolves.toEqual({
      queued: false,
      reason: "consent_declined",
    });
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
    await expect(
      early({ userId: "user_2", sessionId: "cs_other", earlyAuth }),
    ).resolves.toEqual({ queued: true });
  });

  test("old unsubscribe links still cancel queued mail and block later checkouts", async () => {
    const { ctx, early, run, attempt, rows } = earlyHarness();
    const old = Date.now() - 2 * recovery.CHECKOUT_RECOVERY_WINDOW_MS;
    const row = legacyRow({
      status: "sent",
      created_at: old,
      updated_at: old,
      sent_at: old,
    });
    await ctx.db.insert("checkout_recovery_emails", row);
    await expect(early()).resolves.toEqual({ queued: true });
    await expect(
      run("unsubscribe", { serviceKey, token: row.unsubscribe_token }),
    ).resolves.toEqual({ unsubscribed: true });
    await attempt(rows()[1]._id);
    expect(rows()[1]).toMatchObject({
      status: "canceled",
      error: "unsubscribed",
    });
    await expect(early({ sessionId: "cs_other" })).resolves.toEqual({
      queued: false,
      reason: "unsubscribed",
    });
    expect(retrieveCustomer).not.toHaveBeenCalled();
  });

  test("a historical send holds the cooldown from delivery, not enqueue", async () => {
    const { ctx, early, now } = earlyHarness();
    const sentAt = Date.now() - recovery.CHECKOUT_RECOVERY_WINDOW_MS;
    await ctx.db.insert(
      "checkout_recovery_emails",
      legacyRow({
        status: "sent",
        sent_at: sentAt,
        updated_at: sentAt,
        created_at: sentAt - minutes(30),
      }),
    );
    await expect(early()).resolves.toEqual({
      queued: false,
      reason: "recently_reminded",
    });
    now.mockReturnValue(Date.now() + 1);
    await expect(early({ sessionId: "cs_later" })).resolves.toEqual({
      queued: true,
    });
  });

  test("a delayed event cannot recreate records for a deleted account", async () => {
    const { ctx, early, expiry, rows } = earlyHarness();
    await ctx.db.insert("user_deletion_fences", {
      user_id: "user_1",
      started_at: 1,
    });
    await expect(early()).resolves.toMatchObject({ reason: "account_deleted" });
    await expect(
      expiry({ promotionsConsent: "opt_out" }),
    ).resolves.toMatchObject({ reason: "account_deleted" });
    expect(rows()).toHaveLength(0);
  });

  test("a throttled send recovers once despite repeated webhooks", async () => {
    const fetch = jest
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        Response.json({ errors: [{ code: 10001 }] }, { status: 429 }),
      )
      .mockResolvedValueOnce(sent());
    const { early, now, attempt, rows } = earlyHarness();
    await early();
    await expect(early()).resolves.toEqual({
      queued: false,
      reason: "duplicate_session",
    });
    now.mockReturnValue(failedAt + minutes(7));
    await attempt(rows()[0]._id);
    expect(rows()[0]).toMatchObject({ status: "pending", attempts: 1 });
    now.mockReturnValue(failedAt + minutes(8));
    await attempt(rows()[0]._id);
    await attempt(rows()[0]._id);
    expect(rows()[0]).toMatchObject({ status: "sent", attempts: 2 });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  test.each(["first attempt", "retry"])(
    "a decline on another checkout stops the queued %s before assignment",
    async (stage) => {
      const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
      const { early, enqueue, attempt, rows, now } = earlyHarness();
      await early();
      now.mockReturnValue(failedAt + minutes(7));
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
      expect(flagResult).toHaveBeenCalledTimes(previousAttempts);
    },
  );

  test("an older live subscription behind a page of canceled ones still blocks the reminder", async () => {
    const { early, attempt, rows, now } = earlyHarness();
    const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());
    now.mockReturnValue(failedAt + minutes(7));
    listSubscriptions
      .mockResolvedValueOnce({
        data: [{ id: "sub_canceled", status: "canceled" }],
        has_more: true,
      })
      .mockResolvedValueOnce({
        data: [{ id: "sub_live", status: "active" }],
        has_more: false,
      });

    await early();
    await attempt(rows()[0]._id);

    expect(listSubscriptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ starting_after: "sub_canceled" }),
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(rows()[0]).toMatchObject({ error: "already_subscribed" });
  });

  test("a subscription scan that runs long is retried instead of outlasting the send lease", async () => {
    const { early, attempt, rows, now } = earlyHarness();
    const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());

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

    await early();
    await attempt(rows()[0]._id);

    expect(fetch).not.toHaveBeenCalled();
    expect(listSubscriptions).toHaveBeenCalledTimes(2);
    expect(rows()[0]).toMatchObject({
      status: "pending",
      error: "stripe_lookup_slow",
    });
  });

  test("a send that would start after the lease could expire is retried instead", async () => {
    const { early, attempt, rows, now } = earlyHarness();
    const fetch = jest.spyOn(globalThis, "fetch").mockResolvedValue(sent());

    let clock = 1_800_000_000_000;
    now.mockImplementation(() => clock);
    // One final page that stays connected but answers after 100 seconds.
    listSubscriptions.mockImplementation(async () => {
      clock += 100_000;
      return { data: [{ id: "sub_old", status: "canceled" }], has_more: false };
    });

    await early();
    await attempt(rows()[0]._id);

    expect(fetch).not.toHaveBeenCalled();
    expect(rows()[0]).toMatchObject({
      status: "pending",
      error: "lookup_slow",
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
