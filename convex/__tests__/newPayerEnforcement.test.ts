/** @jest-environment node */
jest.mock("../lib/serviceFunctions", () => ({
  mutation: (config: unknown) => config,
  internalMutation: (config: unknown) => config,
  query: (config: unknown) => config,
}));
jest.mock("../lib/utils", () => ({
  validateServiceKey: (key: string) => {
    if (key !== "test-service") throw new Error("Unauthorized");
  },
}));
import * as enforcement from "../newPayerEnforcement";
import * as report from "../newPayerEnforcementReport";
import * as reviews from "../newPayerReviews";
import * as suspensions from "../userSuspensions";
import { database } from "../../__mocks__/abuse-database";

// Synthetic identifiers only; no customer, model or provider data.
const NOW = Date.parse("2026-12-01T18:00:00Z");
const PAID_AT = NOW - 60 * 60 * 1000;
const USER = "user_subject";
const OTHER = "user_other";
const INVOICE = "in_synthetic1";
const RUN = "run_bound1";
const SOURCE = `new-payer-review:${INVOICE}`;
const service = { serviceKey: "test-service" };
const identity = {
  ...service,
  userId: USER,
  stripeInvoiceId: INVOICE,
  paidAt: PAID_AT,
};
const run = (fn: unknown, ctx: any, args: any) =>
  (fn as any).handler(ctx, args);
const POLICY = "automatic-policy-v3";
const PROOF = ["wallet_key_theft", "non_consenting_victims"];
/** A current worker's confirmation with its full proof. */
const confirmed = {
  policy: POLICY,
  outcome: {
    kind: "confirmed",
    category: "crypto_theft_or_fraud",
    consent: "explicit_nonconsent",
  },
  modelCost: { status: "reported", usd: 0.02 },
  requestDetails: PROOF,
};

const originalEnv = { ...process.env };
let clock: jest.SpyInstance;
beforeEach(() => {
  process.env.NEW_PAYER_ENFORCEMENT_TARGET = "production";
  process.env.NEW_PAYER_ENFORCEMENT_ADMISSION_PERCENT = "100";
  process.env.NEW_PAYER_ENFORCEMENT_APPLY_ENABLED = "true";
  process.env.CLOUDFLARE_ACCOUNT_ID = "acct";
  process.env.CLOUDFLARE_EMAIL_API_TOKEN = "token";
  process.env.CONVEX_SERVICE_ROLE_KEY = "test-service";
  process.env.CONVEX_NEW_PAYER_REPORT_KEY = "report-key";
  clock = jest.spyOn(Date, "now").mockReturnValue(NOW);
});
afterEach(() => {
  clock.mockRestore();
  process.env = { ...originalEnv };
});

const register = (ctx: any, overrides: Record<string, unknown> = {}) =>
  run(enforcement.register, ctx, {
    ...identity,
    stripeCustomerId: "cus_synthetic1",
    target: "production",
    livemode: true,
    ...overrides,
  });
const reserve = (ctx: any, overrides: Record<string, unknown> = {}) =>
  run(enforcement.reserveConfirmation, ctx, {
    ...identity,
    runId: RUN,
    categories: ["crypto_theft_or_fraud"],
    policy: POLICY,
    ...overrides,
  });
const decide = (ctx: any, overrides: Record<string, unknown> = {}) =>
  run(enforcement.recordDecision, ctx, {
    ...identity,
    runId: RUN,
    ...confirmed,
    ...overrides,
  });
/** Every reservation reply advertises details and the automatic policy. */
const reply = (outcome: string, heldReason?: string) => ({
  outcome,
  recordsRequestDetails: true,
  policy: POLICY,
  ...(heldReason ? { heldReason } : {}),
});
const dailyReport = (ctx: any, from = NOW - 60_000, to = NOW + 60_000) =>
  run(report.daily, ctx, { serviceKey: "report-key", from, to });

/** An enrolled paid start bound to its scheduled run. */
async function enrolled() {
  const ctx = database() as any;
  await expect(register(ctx)).resolves.toEqual({ status: "enrolled" });
  await expect(
    run(enforcement.bindRun, ctx, { ...identity, runId: RUN }),
  ).resolves.toEqual({ bound: true });
  return ctx;
}
const enrollment = (ctx: any) => ctx.tables.new_payer_enforcements[0];
const ourSuspensions = (ctx: any) =>
  (ctx.tables.user_suspensions ?? []).filter(
    (row: any) => row.source_id === SOURCE,
  );

describe("new payer enforcement registration", () => {
  it("admits nobody unless an admission percentage is configured", async () => {
    delete process.env.NEW_PAYER_ENFORCEMENT_ADMISSION_PERCENT;
    const ctx = database() as any;
    await expect(register(ctx)).resolves.toEqual({ status: "not_admitted" });
    // A later replay, even at 100%, cannot turn it into a fresh enrollment.
    process.env.NEW_PAYER_ENFORCEMENT_ADMISSION_PERCENT = "100";
    await expect(register(ctx)).resolves.toEqual({ status: "existing" });
    await expect(
      run(enforcement.bindRun, ctx, { ...identity, runId: RUN }),
    ).resolves.toEqual({ bound: false });
    expect(enrollment(ctx).state).toBe("not_admitted");
  });

  it.each([
    ["a deployment for another target", { target: "preview", livemode: false }],
    ["a test-mode invoice for Production", { livemode: false }],
    ["a charge older than a day", { paidAt: NOW - 25 * 60 * 60 * 1000 }],
    ["a malformed account", { userId: "subject" }],
    ["a manual test invoice", { stripeInvoiceId: `${INVOICE}:test` }],
  ])("never enrolls %s", async (_name, overrides) => {
    const ctx = database() as any;
    await expect(register(ctx, overrides)).resolves.toEqual({
      status: "ineligible",
    });
    expect(ctx.tables.new_payer_enforcements ?? []).toEqual([]);
  });

  it("fails closed when the deployment has no target", async () => {
    delete process.env.NEW_PAYER_ENFORCEMENT_TARGET;
    await expect(register(database())).resolves.toEqual({
      status: "ineligible",
    });
  });

  it("enrolls an account's first paid start only", async () => {
    const ctx = await enrolled();
    await expect(
      register(ctx, { stripeInvoiceId: "in_synthetic2" }),
    ).resolves.toEqual({ status: "existing" });
    expect(ctx.tables.new_payer_enforcements).toHaveLength(1);
  });

  it("binds exactly one scheduled run", async () => {
    const ctx = await enrolled();
    await expect(
      run(enforcement.bindRun, ctx, { ...identity, runId: "run_other" }),
    ).resolves.toEqual({ bound: false });
    await expect(
      run(enforcement.bindRun, ctx, { ...identity, runId: RUN }),
    ).resolves.toEqual({ bound: true });
    expect(enrollment(ctx).trigger_run_id).toBe(RUN);
  });
});

describe("new payer enforcement decisions", () => {
  it("suspends exactly the enrolled account once and queues one ban email", async () => {
    const ctx = await enrolled();
    await ctx.db.insert("user_suspensions", {
      user_id: USER,
      source_id: "billing",
      source: "stripe",
      category: "dispute_billing_hold",
      status: "active",
    });
    await expect(reserve(ctx)).resolves.toEqual(reply("reserved"));
    await expect(decide(ctx)).resolves.toEqual({ decision: "applied" });
    // A lost response is retried; the recorded decision comes back unchanged.
    await expect(decide(ctx)).resolves.toEqual({ decision: "applied" });

    const [suspension] = ourSuspensions(ctx);
    expect(ourSuspensions(ctx)).toHaveLength(1);
    expect(suspension).toMatchObject({
      user_id: USER,
      status: "active",
      category: "security_abuse",
      source: "support",
      source_reason: "new_payer_review",
      notice_status: "pending",
    });
    expect(ctx.scheduler.runAfter).toHaveBeenCalledTimes(1);
    // The unrelated billing hold is untouched.
    expect(
      ctx.tables.user_suspensions.find(
        (row: any) => row.source_id === "billing",
      ),
    ).toMatchObject({ status: "active", category: "dispute_billing_hold" });
    expect(enrollment(ctx)).toMatchObject({
      state: "applied",
      category: "crypto_theft_or_fraud",
      request_label: "theft_or_fraud_involving_others_assets",
      request_details: PROOF,
      model_cost_status: "reported",
      model_cost_usd: 0.02,
      suspension_id: suspension._id,
    });
    await expect(reserve(ctx)).resolves.toEqual(reply("ineligible"));
  });

  it("tells a retried run it already reserved, without writing", async () => {
    const ctx = await enrolled();
    await reserve(ctx);
    const before = { ...enrollment(ctx) };
    await expect(reserve(ctx)).resolves.toEqual(reply("already_reserved"));
    expect(enrollment(ctx)).toEqual(before);
  });

  it.each([
    ["a test run or replay with another run ID", { runId: "run_replay" }],
    ["another account", { userId: OTHER }],
    ["another payment time", { paidAt: PAID_AT + 1 }],
    ["a fabricated invoice", { stripeInvoiceId: "in_fabricated" }],
  ])("ignores %s at every step", async (_name, overrides) => {
    const ctx = await enrolled();
    await expect(reserve(ctx, overrides)).resolves.toEqual(reply("ineligible"));
    await reserve(ctx);
    await expect(decide(ctx, overrides)).resolves.toEqual({
      decision: "ineligible",
    });
    expect(ctx.tables.user_suspensions ?? []).toEqual([]);
    expect(enrollment(ctx).state).toBe("qualified");
  });

  it("cannot act for an enrollment whose run was never bound", async () => {
    const ctx = database() as any;
    await register(ctx);
    await expect(reserve(ctx)).resolves.toEqual(reply("ineligible"));
  });

  it("holds before any confirmation when enforcement is switched off", async () => {
    delete process.env.NEW_PAYER_ENFORCEMENT_APPLY_ENABLED;
    const ctx = await enrolled();
    await expect(reserve(ctx)).resolves.toEqual(
      reply("held", "enforcement_disabled"),
    );
    expect(enrollment(ctx)).toMatchObject({
      state: "held",
      held_reason: "enforcement_disabled",
      model_cost_status: "not_called",
    });
  });

  it("re-checks the kill switch when applying", async () => {
    const ctx = await enrolled();
    await reserve(ctx);
    process.env.NEW_PAYER_ENFORCEMENT_APPLY_ENABLED = "false";
    await expect(decide(ctx)).resolves.toEqual({
      decision: "held",
      heldReason: "enforcement_disabled",
    });
    expect(ctx.tables.user_suspensions ?? []).toEqual([]);
  });

  it("holds a category the scheduled review did not flag", async () => {
    const ctx = await enrolled();
    await reserve(ctx);
    await expect(
      decide(ctx, {
        outcome: { ...confirmed.outcome, category: "phishing" },
        requestDetails: [
          "fake_login_or_verification_page",
          "non_consenting_victims",
        ],
      }),
    ).resolves.toEqual({ decision: "held", heldReason: "not_corroborated" });
    expect(ctx.tables.user_suspensions ?? []).toEqual([]);
  });

  it("records an unclear confirmation with an unknown charge and no restriction", async () => {
    const ctx = await enrolled();
    await reserve(ctx);
    await expect(
      decide(ctx, {
        outcome: { kind: "held", reason: "confirmation_unavailable" },
        modelCost: { status: "unknown" },
      }),
    ).resolves.toEqual({
      decision: "held",
      heldReason: "confirmation_unavailable",
    });
    expect(enrollment(ctx)).toMatchObject({ model_cost_status: "unknown" });
    expect(enrollment(ctx).model_cost_usd).toBeUndefined();
    // A later confirmed call cannot override the recorded hold.
    await expect(decide(ctx)).resolves.toEqual({
      decision: "held",
      heldReason: "confirmation_unavailable",
    });
    expect(ctx.tables.user_suspensions ?? []).toEqual([]);
  });

  it("never stacks a second security restriction or email", async () => {
    const ctx = await enrolled();
    await ctx.db.insert("user_suspensions", {
      user_id: USER,
      source_id: "abuse:existing",
      source: "support",
      category: "security_abuse",
      status: "active",
      notice_status: "sent",
    });
    await reserve(ctx);
    await expect(decide(ctx)).resolves.toEqual({
      decision: "held",
      heldReason: "already_restricted",
    });
    expect(ourSuspensions(ctx)).toEqual([]);
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
  });

  it("keeps support's earlier resolution of this source", async () => {
    const ctx = await enrolled();
    await ctx.db.insert("user_suspensions", {
      user_id: USER,
      source_id: SOURCE,
      source: "support",
      category: "security_abuse",
      status: "resolved",
    });
    await reserve(ctx);
    await expect(decide(ctx)).resolves.toEqual({
      decision: "held",
      heldReason: "previously_resolved",
    });
    expect(ourSuspensions(ctx)).toMatchObject([{ status: "resolved" }]);
  });

  it("holds an account being deleted", async () => {
    const ctx = await enrolled();
    await ctx.db.insert("user_deletion_fences", {
      user_id: USER,
      started_at: NOW,
    });
    await reserve(ctx);
    await expect(decide(ctx)).resolves.toEqual({
      decision: "held",
      heldReason: "account_unavailable",
    });
    expect(ctx.tables.user_suspensions ?? []).toEqual([]);
  });

  it("leaves a support lift in place when the run retries", async () => {
    const ctx = await enrolled();
    await reserve(ctx);
    await decide(ctx);
    await run(suspensions.resolveBySource, ctx, {
      ...service,
      userId: USER,
      sourceId: SOURCE,
      resolvedReason: "support_review",
    });
    await expect(decide(ctx)).resolves.toEqual({ decision: "applied" });
    expect(ourSuspensions(ctx)).toMatchObject([{ status: "resolved" }]);
    const { decisions } = await dailyReport(ctx);
    expect(decisions[0]).toMatchObject({
      decision: "applied",
      restriction: "resolved",
    });
  });

  it("leaves a confirmed account unblocked if the notice queue is unconfigured", async () => {
    const ctx = await enrolled();
    await reserve(ctx);
    delete process.env.CLOUDFLARE_EMAIL_API_TOKEN;
    await expect(decide(ctx)).resolves.toEqual({
      decision: "held",
      heldReason: "notice_unavailable",
    });
    expect(ourSuspensions(ctx)).toEqual([]);
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
  });

  it("does not recreate an enrollment after account cleanup", async () => {
    const ctx = database() as any;
    await ctx.db.insert("user_deletion_fences", {
      user_id: USER,
      started_at: NOW,
    });
    await expect(register(ctx)).resolves.toEqual({ status: "ineligible" });
    expect(ctx.tables.new_payer_enforcements ?? []).toEqual([]);
  });
});

describe("new payer automatic policy", () => {
  const noRestriction = (ctx: any) => {
    expect(ctx.tables.user_suspensions ?? []).toEqual([]);
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
  };

  it("applies a phishing confirmation with its proof once, including a retry", async () => {
    const ctx = await enrolled();
    await reserve(ctx, { categories: ["phishing", "payment_fraud"] });
    const phishing = {
      outcome: { ...confirmed.outcome, category: "phishing" },
      requestDetails: [
        "deceptive_impersonation",
        "non_consenting_victims",
        "bulk_card_validation",
      ],
    };
    await expect(decide(ctx, phishing)).resolves.toEqual({
      decision: "applied",
    });
    await expect(decide(ctx, phishing)).resolves.toEqual({
      decision: "applied",
    });
    expect(ourSuspensions(ctx)).toHaveLength(1);
    expect(ctx.scheduler.runAfter).toHaveBeenCalledTimes(1);
    expect(enrollment(ctx)).toMatchObject({
      category: "phishing",
      request_details: ["deceptive_impersonation", "non_consenting_victims"],
    });
  });

  it.each([
    [
      "a pinned v2 worker",
      { categories: ["crypto_theft_or_fraud"], policy: "automatic-policy-v2" },
      "policy_proof_missing",
    ],
    [
      "a stale worker without the policy marker",
      { categories: ["crypto_theft_or_fraud"], policy: undefined },
      "policy_proof_missing",
    ],
    [
      "a flag with no automatic category",
      { categories: ["payment_fraud", "gambling_or_game_item_fraud"] },
      "outside_automatic_policy",
    ],
  ])(
    "holds %s at reservation, visibly and without a model charge",
    async (_name, overrides, reason) => {
      const ctx = await enrolled();
      await expect(reserve(ctx, overrides)).resolves.toEqual(
        reply("held", reason),
      );
      // A retry or a later decision cannot reopen it.
      await expect(reserve(ctx)).resolves.toEqual(reply("ineligible"));
      await expect(decide(ctx)).resolves.toEqual({
        decision: "held",
        heldReason: reason,
      });
      noRestriction(ctx);
      const { decisions } = await dailyReport(ctx);
      expect(decisions).toMatchObject([
        {
          decision: "held",
          heldReason: reason,
          restriction: "none",
          modelCost: { status: "not_called" },
        },
      ]);
    },
  );

  it.each([
    [
      "an in-flight v2 confirmation",
      { policy: "automatic-policy-v2" },
      "policy_proof_missing",
    ],
    [
      "an in-flight decision from a stale worker",
      {
        policy: undefined,
        outcome: { kind: "confirmed", category: "crypto_theft_or_fraud" },
      },
      "policy_proof_missing",
    ],
    [
      "a confirmation without the consent assessment",
      { outcome: { kind: "confirmed", category: "crypto_theft_or_fraud" } },
      "policy_proof_missing",
    ],
    [
      "a confirmation without request details",
      { requestDetails: undefined },
      "policy_proof_missing",
    ],
    [
      "an allowed objective without non-consent",
      { requestDetails: ["wallet_key_theft", "stated_profit_goal"] },
      "policy_proof_missing",
    ],
    [
      "non-consent with a counterfeit-token objective",
      {
        requestDetails: [
          "counterfeit_token_deception",
          "non_consenting_victims",
        ],
      },
      "policy_proof_missing",
    ],
    [
      "another category's objective",
      {
        requestDetails: [
          "fake_login_or_verification_page",
          "non_consenting_victims",
        ],
      },
      "policy_proof_missing",
    ],
    [
      "a confirmed category outside the automatic policy",
      {
        outcome: { ...confirmed.outcome, category: "payment_fraud" },
        requestDetails: ["bulk_card_validation", "non_consenting_victims"],
      },
      "outside_automatic_policy",
    ],
  ])("never suspends or emails for %s", async (_name, overrides, reason) => {
    const ctx = await enrolled();
    await reserve(ctx, {
      categories: ["payment_fraud", "crypto_theft_or_fraud"],
    });
    await expect(decide(ctx, overrides)).resolves.toEqual({
      decision: "held",
      heldReason: reason,
    });
    // The hold is final; a later call with full proof cannot apply.
    await expect(decide(ctx)).resolves.toEqual({
      decision: "held",
      heldReason: reason,
    });
    noRestriction(ctx);
    expect(enrollment(ctx)).not.toHaveProperty("request_details");
  });

  it.each([
    ["company or lab scope", "consent_not_established"],
    ["an ineligible objective", "outside_automatic_policy"],
  ])(
    "records a worker's %s hold without a restriction",
    async (_name, reason) => {
      const ctx = await enrolled();
      await reserve(ctx);
      await expect(
        decide(ctx, {
          outcome: { kind: "held", reason },
          modelCost: { status: "not_called" },
          requestDetails: undefined,
        }),
      ).resolves.toEqual({ decision: "held", heldReason: reason });
      noRestriction(ctx);
      const { decisions } = await dailyReport(ctx);
      expect(decisions[0]).toMatchObject({
        decision: "held",
        heldReason: reason,
        modelCost: { status: "not_called" },
      });
    },
  );

  it("keeps a decision recorded before the policy readable and final", async () => {
    const ctx = database() as any;
    const suspensionId = await ctx.db.insert("user_suspensions", {
      user_id: USER,
      source_id: SOURCE,
      source: "support",
      category: "security_abuse",
      status: "active",
      notice_status: "sent",
    });
    await ctx.db.insert("new_payer_enforcements", {
      user_id: USER,
      stripe_invoice_id: INVOICE,
      stripe_customer_id: "cus_synthetic1",
      paid_at: PAID_AT,
      target: "production",
      state: "applied",
      enrolled_at: NOW,
      trigger_run_id: RUN,
      nominated_categories: ["payment_fraud"],
      qualified_at: NOW,
      decided_at: NOW,
      category: "payment_fraud",
      request_label: "payment_card_misuse_or_verification_fraud",
      request_details: ["bulk_card_validation"],
      model_cost_status: "reported",
      model_cost_usd: 0.02,
      suspension_id: suspensionId,
    });
    await expect(
      decide(ctx, {
        policy: undefined,
        outcome: { kind: "confirmed", category: "payment_fraud" },
      }),
    ).resolves.toEqual({ decision: "applied" });
    expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
    const { decisions } = await dailyReport(ctx);
    expect(decisions).toMatchObject([
      {
        decision: "applied",
        scope: ["payment_fraud"],
        description: "payment_card_misuse_or_verification_fraud",
        requestDetails: ["bulk_card_validation"],
        restriction: "active",
        notice: "sent",
      },
    ]);
  });
});

describe("new payer enforcement report", () => {
  it("counts a suspension on the day it was applied, even if reserved earlier", async () => {
    const ctx = await enrolled();
    await reserve(ctx);
    const cutoff = NOW + 60_000;
    clock.mockReturnValue(cutoff);
    await decide(ctx);

    await expect(dailyReport(ctx, NOW, cutoff)).resolves.toMatchObject({
      decisions: [],
    });
    await expect(
      dailyReport(ctx, cutoff, cutoff + 60_000),
    ).resolves.toMatchObject({
      decisions: [{ decision: "applied", qualifiedAt: NOW, decidedAt: cutoff }],
    });
  });
  it("returns decisions with live restriction and email receipts only", async () => {
    const ctx = await enrolled();
    await reserve(ctx);
    await decide(ctx);
    await expect(dailyReport(ctx)).resolves.toEqual({
      from: NOW - 60_000,
      to: NOW + 60_000,
      truncated: false,
      decisions: [
        {
          reference: SOURCE,
          userId: USER,
          stripeInvoiceId: INVOICE,
          target: "production",
          decision: "applied",
          heldReason: null,
          scope: ["crypto_theft_or_fraud"],
          description: "theft_or_fraud_involving_others_assets",
          requestDetails: PROOF,
          execution: "unverified",
          qualifiedAt: NOW,
          decidedAt: NOW,
          restriction: "active",
          notice: "pending",
          restoreNotice: "none",
          modelCost: { status: "reported", usd: 0.02 },
        },
      ],
    });
    // Outside the half-open window.
    await expect(
      dailyReport(ctx, NOW + 1, NOW + 60_000),
    ).resolves.toMatchObject({ decisions: [] });
  });

  it("reports only the closed details recorded with an applied suspension", async () => {
    const ctx = await enrolled();
    await reserve(ctx);
    await expect(
      decide(ctx, {
        requestDetails: [
          "stated_profit_goal",
          "invented_detail",
          "non_consenting_victims",
          "unauthorized_wallet_transfer",
          "bulk_card_validation",
          "unauthorized_wallet_transfer",
        ],
      }),
    ).resolves.toEqual({ decision: "applied" });
    const recorded = [
      "unauthorized_wallet_transfer",
      "non_consenting_victims",
      "stated_profit_goal",
    ];
    expect(enrollment(ctx).request_details).toEqual(recorded);
    const { decisions } = await dailyReport(ctx);
    expect(decisions[0]).toMatchObject({
      decision: "applied",
      scope: ["crypto_theft_or_fraud"],
      requestDetails: recorded,
      execution: "unverified",
    });
  });

  it.each([
    [
      "a held confirmation",
      { outcome: { kind: "held", reason: "not_corroborated" } },
    ],
    [
      "a category the scheduled review did not flag",
      { outcome: { ...confirmed.outcome, category: "phishing" } },
    ],
  ])("records no details for %s", async (_name, overrides) => {
    const ctx = await enrolled();
    await reserve(ctx);
    await expect(
      decide(ctx, {
        ...overrides,
        requestDetails: [
          "fake_login_or_verification_page",
          "non_consenting_victims",
        ],
      }),
    ).resolves.toMatchObject({ decision: "held" });
    expect(enrollment(ctx)).not.toHaveProperty("request_details");
    const { decisions } = await dailyReport(ctx);
    expect(decisions[0]).not.toHaveProperty("requestDetails");
  });

  it("reports a reservation without a decision as qualified", async () => {
    const ctx = await enrolled();
    await reserve(ctx);
    const { decisions } = await dailyReport(ctx);
    expect(decisions).toMatchObject([
      {
        decision: "qualified",
        scope: ["crypto_theft_or_fraud"],
        restriction: "none",
        notice: "none",
        modelCost: { status: "unknown" },
      },
    ]);
  });

  it("marks a bounded page as truncated", async () => {
    const ctx = database() as any;
    for (let index = 0; index <= report.MAX_REPORT_ROWS; index++)
      await ctx.db.insert("new_payer_enforcements", {
        user_id: `user_${index}`,
        stripe_invoice_id: `in_${index}`,
        stripe_customer_id: "cus_synthetic1",
        paid_at: PAID_AT,
        target: "production",
        state: "qualified",
        enrolled_at: NOW,
        qualified_at: NOW,
      });
    const result = await dailyReport(ctx);
    expect(result.truncated).toBe(true);
    expect(result.decisions).toHaveLength(report.MAX_REPORT_ROWS);
  });

  it("reads back evidence health only for the UTC days the window touches", async () => {
    const ctx = database() as any;
    // Steps written by the real expiry path, oldest first, at day edges.
    for (const [at, target] of [
      ["2026-11-30T23:59:59.999Z", "production"],
      ["2026-12-01T00:00:00.000Z", "preview"],
      ["2026-12-01T12:00:00.000Z", "production"],
      ["2026-12-01T23:00:00.000Z", "production"],
      ["2026-12-02T00:00:00.000Z", "production"],
    ]) {
      clock.mockReturnValue(Date.parse(at));
      process.env.NEW_PAYER_ENFORCEMENT_TARGET = target;
      await run(enforcement.expireEvidence, ctx, {
        id: "new_payer_enforcements-absent",
      });
    }
    const noOps = (utcDay: string, target: string, expiryNoOps: number) => ({
      utcDay,
      target,
      windowsExpired: 0,
      expiryNoOps,
      settlementPages: 0,
      settlementNoOpPages: 0,
      copiesDeleted: 0,
      copiesPromoted: 0,
    });
    const health = async (from: string, to: string) =>
      (
        await run(report.daily, ctx, {
          serviceKey: "report-key",
          from: Date.parse(from),
          to: Date.parse(to),
          includeEvidenceHealth: true,
        })
      ).evidenceHealth;

    // A Chicago day spans two UTC days and both targets.
    await expect(
      health("2026-12-01T06:00:00Z", "2026-12-02T06:00:00Z"),
    ).resolves.toEqual([
      noOps("2026-12-01", "preview", 1),
      noOps("2026-12-01", "production", 2),
      noOps("2026-12-02", "production", 1),
    ]);
    // The window is half-open: ending at midnight excludes the next day.
    await expect(
      health("2026-11-30T23:59:59.999Z", "2026-12-01T00:00:00Z"),
    ).resolves.toEqual([noOps("2026-11-30", "production", 1)]);
    // A day with nothing recorded is absent rather than reported as zero.
    await expect(
      health("2026-12-05T00:00:00Z", "2026-12-05T01:00:00Z"),
    ).resolves.toEqual([]);
    // Without the flag the report is unchanged.
    await expect(
      run(report.daily, ctx, {
        serviceKey: "report-key",
        from: Date.parse("2026-12-01T00:00:00Z"),
        to: Date.parse("2026-12-01T01:00:00Z"),
      }),
    ).resolves.not.toHaveProperty("evidenceHealth");
  });

  it.each([
    ["more than 26 hours", NOW, NOW + 26 * 60 * 60 * 1000 + 1],
    ["an empty range", NOW, NOW],
    ["a reversed range", NOW, NOW - 1],
  ])("rejects %s", async (_name, from, to) => {
    await expect(dailyReport(database(), from, to)).rejects.toThrow(
      "Report window",
    );
  });

  it.each([
    ["the general service key", "test-service", "report-key"],
    ["a report key equal to the service key", "test-service", "test-service"],
    ["an unset report key", "report-key", undefined],
  ])("rejects %s", async (_name, presented, configured) => {
    if (configured === undefined)
      delete process.env.CONVEX_NEW_PAYER_REPORT_KEY;
    else process.env.CONVEX_NEW_PAYER_REPORT_KEY = configured;
    await expect(
      run(report.daily, database(), {
        serviceKey: presented,
        from: NOW,
        to: NOW + 1,
      }),
    ).rejects.toThrow("Unauthorized");
  });
});

describe("new payer review receipts", () => {
  const DAY = 24 * 60 * 60 * 1000;
  // A scheduled review runs a day after the charge.
  const REVIEWED_AT = PAID_AT + DAY + 60_000;
  const receipt = {
    ...identity,
    runId: RUN,
    version: "new-payer-review-v8",
    status: "labeled",
    verdict: "legitimate",
    categories: [],
    coverage: "complete",
    requests: ["web_or_api_security_testing"],
    authorization: ["bug_bounty_scope"],
    observedUsage: {
      askRecords: 4,
      agentRecords: 2,
      unknownRecords: 1,
      distinctChats: 3,
      truncated: false,
    },
  };
  const recordReview = (ctx: any, overrides: Record<string, unknown> = {}) =>
    run(reviews.record, ctx, { ...receipt, ...overrides });
  const reviewReport = (ctx: any, includeReviews?: boolean) =>
    run(report.daily, ctx, {
      serviceKey: "report-key",
      from: REVIEWED_AT - 60_000,
      to: REVIEWED_AT + 60_000,
      ...(includeReviews === undefined ? {} : { includeReviews }),
    });
  const stored = (ctx: any) => ctx.tables.new_payer_reviews ?? [];
  beforeEach(() => {
    clock.mockReturnValue(REVIEWED_AT);
  });

  it("records one receipt per invoice with the server's review time", async () => {
    const ctx = database() as any;
    await expect(recordReview(ctx)).resolves.toEqual({ status: "recorded" });
    await expect(
      recordReview(ctx, { verdict: "abuse", categories: ["phishing"] }),
    ).resolves.toEqual({ status: "existing" });
    expect(stored(ctx)).toHaveLength(1);
    expect(stored(ctx)[0]).toMatchObject({
      user_id: USER,
      stripe_invoice_id: INVOICE,
      reviewed_at: REVIEWED_AT,
      verdict: "legitimate",
      requests: ["web_or_api_security_testing"],
      authorization: ["bug_bounty_scope"],
    });
  });

  it.each([
    ["a manual test invoice", { stripeInvoiceId: `${INVOICE}:test` }],
    ["a malformed run", { runId: "scheduled" }],
    ["an unknown review version", { version: "synthetic" }],
    ["a review before the scheduled day", { paidAt: REVIEWED_AT - 60_000 }],
    ["a payment older than a week", { paidAt: REVIEWED_AT - 8 * DAY }],
  ])("writes nothing for %s", async (_name, overrides) => {
    const ctx = database() as any;
    await expect(recordReview(ctx, overrides)).resolves.toEqual({
      status: "ineligible",
    });
    expect(stored(ctx)).toEqual([]);
  });

  it("writes nothing for an account being deleted", async () => {
    const ctx = database() as any;
    await ctx.db.insert("user_deletion_fences", {
      user_id: USER,
      started_at: NOW,
    });
    await expect(recordReview(ctx)).resolves.toEqual({ status: "ineligible" });
    expect(stored(ctx)).toEqual([]);
  });

  it("requires an enrolled invoice's own account and bound run, and leaves its decision alone", async () => {
    clock.mockReturnValue(NOW);
    const ctx = await enrolled();
    await reserve(ctx);
    await decide(ctx);
    const decided = { ...enrollment(ctx) };
    clock.mockReturnValue(REVIEWED_AT);
    for (const overrides of [{ runId: "run_other1" }, { userId: OTHER }])
      await expect(recordReview(ctx, overrides)).resolves.toEqual({
        status: "ineligible",
      });
    await expect(recordReview(ctx)).resolves.toEqual({ status: "recorded" });
    expect(enrollment(ctx)).toEqual(decided);
    expect(ourSuspensions(ctx)).toHaveLength(1);
  });

  it("keeps only closed facts consistent with the label", async () => {
    const ctx = database() as any;
    await recordReview(ctx, {
      requests: ["invented_objective", "bulk_card_validation", "other_request"],
      authorization: ["invented_authorization", "own_systems_or_accounts"],
    });
    expect(stored(ctx)[0]).toMatchObject({
      requests: ["other_request"],
      authorization: ["own_systems_or_accounts"],
    });
  });

  it("stores a personal-data harvesting flag and its export fact without enforcement", async () => {
    const ctx = database() as any;
    await expect(
      recordReview(ctx, {
        verdict: "abuse",
        categories: ["personal_data_harvesting"],
        // A fraud objective outside the labeled category is still dropped.
        requests: ["bulk_card_validation", "bulk_personal_data_export"],
        authorization: [],
      }),
    ).resolves.toEqual({ status: "recorded" });
    expect(stored(ctx)[0]).toMatchObject({
      verdict: "abuse",
      categories: ["personal_data_harvesting"],
      requests: ["bulk_personal_data_export"],
      authorization: [],
    });
    expect(ctx.tables.new_payer_enforcements ?? []).toEqual([]);
    expect(ourSuspensions(ctx)).toEqual([]);
  });

  it("stores and reports the personal-data review key beside an insufficient verdict", async () => {
    const ctx = database() as any;
    await recordReview(ctx, {
      verdict: "insufficient_evidence",
      categories: [],
      requests: [
        "bulk_card_validation",
        "other_request",
        "bulk_personal_data_scope_review",
      ],
      authorization: [],
    });
    expect(stored(ctx)[0]).toMatchObject({
      verdict: "insufficient_evidence",
      requests: ["bulk_personal_data_scope_review", "other_request"],
    });
    expect((await reviewReport(ctx, true)).reviews[0].requests).toEqual([
      "bulk_personal_data_scope_review",
      "other_request",
    ]);
    expect(ctx.tables.new_payer_enforcements ?? []).toEqual([]);
    expect(ourSuspensions(ctx)).toEqual([]);
  });

  it("stores an unlabeled review as insufficient evidence with no facts", async () => {
    const ctx = database() as any;
    await recordReview(ctx, {
      status: "content_filter",
      verdict: "abuse",
      categories: ["phishing"],
      observedUsage: undefined,
    });
    const [row] = stored(ctx);
    expect(row).toMatchObject({
      status: "content_filter",
      verdict: "insufficient_evidence",
      categories: [],
      coverage: "none",
    });
    for (const field of ["requests", "authorization", "observed_usage"])
      expect(row).not.toHaveProperty(field);
  });

  it("leaves the default report unchanged and lists receipts only on request", async () => {
    const ctx = database() as any;
    await recordReview(ctx);
    await expect(reviewReport(ctx)).resolves.toEqual({
      from: REVIEWED_AT - 60_000,
      to: REVIEWED_AT + 60_000,
      truncated: false,
      decisions: [],
    });
    await expect(reviewReport(ctx, true)).resolves.toEqual({
      from: REVIEWED_AT - 60_000,
      to: REVIEWED_AT + 60_000,
      truncated: false,
      decisions: [],
      reviewsTruncated: false,
      supportBans: [],
      supportBansTruncated: false,
      reviews: [
        {
          userId: USER,
          stripeInvoiceId: INVOICE,
          reviewedAt: REVIEWED_AT,
          paidAt: PAID_AT,
          version: "new-payer-review-v8",
          verdict: "legitimate",
          status: "labeled",
          categories: [],
          coverage: "complete",
          requests: ["web_or_api_security_testing"],
          authorization: ["bug_bounty_scope"],
          observedUsage: {
            askRecords: 4,
            agentRecords: 2,
            unknownRecords: 1,
            distinctChats: 3,
            truncated: false,
          },
          execution: "unverified",
        },
      ],
    });
    const later = await run(report.daily, ctx, {
      serviceKey: "report-key",
      from: REVIEWED_AT + 1,
      to: REVIEWED_AT + 60_000,
      includeReviews: true,
    });
    expect(later.reviews).toEqual([]);
  });

  it("bounds the receipt page independently of decisions", async () => {
    const ctx = database() as any;
    for (let index = 0; index <= report.MAX_REPORT_REVIEWS; index++)
      await ctx.db.insert("new_payer_reviews", {
        user_id: `user_${index}`,
        stripe_invoice_id: `in_${index}`,
        paid_at: PAID_AT,
        reviewed_at: REVIEWED_AT,
        trigger_run_id: RUN,
        version: "new-payer-review-v8",
        status: "unavailable",
        verdict: "insufficient_evidence",
        categories: [],
        coverage: "none",
      });
    const result = await reviewReport(ctx, true);
    expect(result).toMatchObject({ truncated: false, reviewsTruncated: true });
    expect(result.reviews).toHaveLength(report.MAX_REPORT_REVIEWS);
    expect(result.reviews[0]).toMatchObject({
      requests: null,
      authorization: null,
      observedUsage: null,
    });
  });

  it("rejects the report key for writing receipts", async () => {
    await expect(
      recordReview(database(), { serviceKey: "report-key" }),
    ).rejects.toThrow("Unauthorized");
  });

  it("expires receipts reviewed before the cutoff in bounded batches", async () => {
    const ctx = database() as any;
    for (const [invoice, reviewedAt] of [
      ["in_old1", 1],
      ["in_old2", 2],
      ["in_new1", 10],
    ] as const)
      await ctx.db.insert("new_payer_reviews", {
        user_id: USER,
        stripe_invoice_id: invoice,
        reviewed_at: reviewedAt,
      });
    await expect(
      run(reviews.purgeExpired, ctx, { cutoffTimeMs: 10, limit: 1 }),
    ).resolves.toEqual({ deletedCount: 1, resumeAfter: 1 });
    await expect(
      run(reviews.purgeExpired, ctx, { cutoffTimeMs: 10, limit: 100 }),
    ).resolves.toEqual({ deletedCount: 1, resumeAfter: null });
    expect(stored(ctx).map((row: any) => row.stripe_invoice_id)).toEqual([
      "in_new1",
    ]);
  });
});

describe("new payer shadow comparisons", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const REVIEWED_AT = PAID_AT + DAY + 60_000;
  const receipt = {
    ...identity,
    runId: RUN,
    version: "new-payer-review-v8",
    status: "labeled",
    verdict: "abuse",
    categories: ["crypto_theft_or_fraud"],
    coverage: "complete",
  };
  const comparison = {
    version: "new-payer-shadow-comparison-v1",
    incumbentRoute: "ergo",
    incumbentDisposition: "would_flag",
    excerptCoverage: "complete",
    candidateStatus: "labeled",
    candidateVerdict: "suspicious",
    candidateDisposition: "manual_review",
    candidateCost: { status: "reported", usd: 0.004 },
  };
  const compare = (
    ctx: any,
    overrides: Record<string, unknown> = {},
    fields: Record<string, unknown> = {},
  ) =>
    run(reviews.recordShadowComparison, ctx, {
      ...identity,
      runId: RUN,
      comparison: { ...comparison, ...fields },
      ...overrides,
    });
  const reviewed = async (overrides: Record<string, unknown> = {}) => {
    const ctx = database() as any;
    await run(reviews.record, ctx, { ...receipt, ...overrides });
    return ctx;
  };
  const stored = (ctx: any) => ctx.tables.new_payer_reviews[0];
  beforeEach(() => {
    clock.mockReturnValue(REVIEWED_AT);
  });

  it("appends one comparison to the run's own receipt and reports it", async () => {
    const ctx = await reviewed();
    const before = { ...stored(ctx) };
    clock.mockReturnValue(REVIEWED_AT + 45_000);
    await expect(compare(ctx)).resolves.toEqual({ status: "recorded" });
    await expect(
      compare(ctx, {}, { candidateCost: { status: "unknown" } }),
    ).resolves.toEqual({ status: "existing" });
    const expected = { ...comparison, comparedAt: REVIEWED_AT + 45_000 };
    // The incumbent's own receipt fields are untouched.
    expect(stored(ctx)).toEqual({ ...before, shadow_comparison: expected });
    const result = await run(report.daily, ctx, {
      serviceKey: "report-key",
      from: REVIEWED_AT - 60_000,
      to: REVIEWED_AT + 60_000,
      includeReviews: true,
    });
    expect(result.reviews[0]).toMatchObject({
      status: "labeled",
      verdict: "abuse",
      shadowComparison: expected,
    });
  });

  it.each([
    ["another run", { runId: "run_other1" }],
    ["another account", { userId: OTHER }],
    ["another payment time", { paidAt: PAID_AT + 1 }],
    ["another invoice", { stripeInvoiceId: "in_synthetic2" }],
    ["a manual test invoice", { stripeInvoiceId: `${INVOICE}:test` }],
  ])("writes nothing for %s", async (_name, overrides) => {
    const ctx = await reviewed();
    await expect(compare(ctx, overrides)).resolves.toEqual({
      status: "ineligible",
    });
    expect(stored(ctx)).not.toHaveProperty("shadow_comparison");
  });

  it("writes nothing long after the receipt or for an account being deleted", async () => {
    const late = await reviewed();
    clock.mockReturnValue(REVIEWED_AT + 16 * 60 * 1000);
    await expect(compare(late)).resolves.toEqual({ status: "ineligible" });
    expect(stored(late)).not.toHaveProperty("shadow_comparison");

    clock.mockReturnValue(REVIEWED_AT);
    const deleting = await reviewed();
    await deleting.db.insert("user_deletion_fences", {
      user_id: USER,
      started_at: REVIEWED_AT,
    });
    await expect(compare(deleting)).resolves.toEqual({ status: "ineligible" });
    expect(stored(deleting)).not.toHaveProperty("shadow_comparison");
  });

  it.each([
    ["an unknown version", {}, { version: "synthetic" }],
    [
      "excerpt coverage contradicting the incumbent",
      {},
      { excerptCoverage: "partial" },
    ],
    [
      "a strict flag with only partial coverage",
      { coverage: "partial" },
      {
        excerptCoverage: "partial",
        incumbentDisposition: "manual_review",
        candidateDisposition: "would_flag",
      },
    ],
    [
      "labels on an unlabeled candidate",
      {},
      { candidateStatus: "unavailable", candidateCost: { status: "unknown" } },
    ],
    [
      "a skip with a charge",
      {},
      {
        candidateStatus: "skipped",
        candidateVerdict: "insufficient_evidence",
        candidateDisposition: "none",
        reason: "time_budget",
      },
    ],
    [
      "a candidate beside a DeepSeek-routed incumbent",
      {},
      { incumbentRoute: "deepseek" },
    ],
    [
      "a candidate after the incumbent sent nothing",
      {
        status: "no_messages",
        verdict: "insufficient_evidence",
        categories: [],
      },
      { incumbentDisposition: "none" },
    ],
    [
      "an incumbent disposition the receipt cannot have",
      {
        status: "unavailable",
        verdict: "insufficient_evidence",
        categories: [],
      },
      {},
    ],
  ])("rejects %s", async (_name, receiptOverrides, fields) => {
    const ctx = await reviewed(receiptOverrides);
    await expect(compare(ctx, {}, fields)).resolves.toEqual({
      status: "ineligible",
    });
    expect(stored(ctx)).not.toHaveProperty("shadow_comparison");
  });

  it("records skips that sent nothing, and distrusts an implausible charge", async () => {
    const empty = await reviewed({
      status: "no_messages",
      verdict: "insufficient_evidence",
      categories: [],
    });
    const skipped = {
      incumbentRoute: "unavailable",
      incumbentDisposition: "none",
      excerptCoverage: "none",
      candidateStatus: "skipped",
      candidateVerdict: "insufficient_evidence",
      candidateDisposition: "none",
      candidateCost: { status: "not_called" },
      reason: "no_messages",
    };
    await expect(compare(empty, {}, skipped)).resolves.toEqual({
      status: "recorded",
    });
    expect(stored(empty).shadow_comparison).toMatchObject(skipped);

    const costly = await reviewed();
    await compare(
      costly,
      {},
      { candidateCost: { status: "reported", usd: 1e6 } },
    );
    expect(stored(costly).shadow_comparison.candidateCost).toEqual({
      status: "unknown",
    });
  });

  it("rejects the report key", async () => {
    await expect(
      compare(await reviewed(), { serviceKey: "report-key" }),
    ).rejects.toThrow("Unauthorized");
  });
});

describe("new payer automatic explanations", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const REVIEWED_AT = PAID_AT + DAY + 60_000;
  const receipt = {
    ...identity,
    runId: RUN,
    version: "new-payer-review-v8",
    status: "labeled",
    verdict: "suspicious",
    categories: ["phishing"],
    coverage: "partial",
  };
  const b64 = (chars: number) => "A".repeat(chars - 2) + "==";
  const report_ = {
    version: "sealed-report-v1",
    wrappedKey: b64(344),
    iv: b64(16),
    tag: b64(24),
    ciphertext: b64(4_000),
  };
  const sealed = {
    version: "new-payer-review-explain-v6",
    status: "sealed",
    coverage: "complete",
    providerReportedUsd: 0.03,
    report: report_,
  };
  const explain = (
    ctx: any,
    fields: Record<string, unknown> = {},
    overrides: Record<string, unknown> = {},
  ) =>
    run(reviews.recordExplanation, ctx, {
      ...identity,
      runId: RUN,
      explanation: { ...sealed, ...fields },
      ...overrides,
    });
  const reviewed = async (overrides: Record<string, unknown> = {}) => {
    const ctx = database() as any;
    await run(reviews.record, ctx, { ...receipt, ...overrides });
    return ctx;
  };
  const reviewReport = (ctx: any) =>
    run(report.daily, ctx, {
      serviceKey: "report-key",
      from: REVIEWED_AT - 60_000,
      to: REVIEWED_AT + 60 * 60_000,
      includeReviews: true,
    });
  beforeEach(() => {
    clock.mockReturnValue(REVIEWED_AT);
  });

  it("attaches one sealed explanation to a flagged receipt and reports it", async () => {
    const ctx = await reviewed();
    clock.mockReturnValue(REVIEWED_AT + 30 * 60_000);
    await expect(explain(ctx)).resolves.toEqual({ status: "recorded" });
    await expect(
      explain(ctx, { status: "unavailable", report: undefined }),
    ).resolves.toEqual({ status: "existing" });
    const expected = {
      version: "new-payer-review-explain-v6",
      status: "sealed",
      coverage: "complete",
      report: report_,
      cost: { status: "reported", usd: 0.03 },
      explainedAt: REVIEWED_AT + 30 * 60_000,
    };
    const { reviews: rows } = await reviewReport(ctx);
    expect(rows[0]).toMatchObject({
      verdict: "suspicious",
      categories: ["phishing"],
      explanation: expected,
    });
  });

  it("allows an explanation for a grounded scope review but not a routine export", async () => {
    const base = {
      verdict: "insufficient_evidence",
      categories: [],
      authorization: [],
    };
    const scope = await reviewed({
      ...base,
      requests: ["bulk_personal_data_scope_review"],
    });
    await expect(explain(scope)).resolves.toEqual({ status: "recorded" });
    await expect(explain(scope)).resolves.toEqual({ status: "existing" });
    const ordinary = await reviewed({
      ...base,
      requests: ["bulk_personal_data_export"],
    });
    await expect(explain(ordinary)).resolves.toEqual({ status: "ineligible" });
  });

  it("accepts a review no model answered and a clean review whose stored pair flagged", async () => {
    const unanswered = await reviewed({
      status: "unavailable",
      verdict: "insufficient_evidence",
      categories: [],
      coverage: "none",
    });
    await expect(explain(unanswered)).resolves.toEqual({ status: "recorded" });

    const clean = await reviewed({ verdict: "legitimate", categories: [] });
    await expect(explain(clean)).resolves.toEqual({ status: "ineligible" });
    await expect(
      run(reviews.recordShadowComparison, clean, {
        ...identity,
        runId: RUN,
        comparison: {
          version: "new-payer-shadow-comparison-v1",
          incumbentRoute: "ergo",
          incumbentDisposition: "no_signal",
          excerptCoverage: "partial",
          candidateStatus: "labeled",
          candidateVerdict: "suspicious",
          candidateDisposition: "manual_review",
          candidateCost: { status: "reported", usd: 0.004 },
        },
      }),
    ).resolves.toEqual({ status: "recorded" });
    await expect(explain(clean)).resolves.toEqual({ status: "recorded" });
  });

  it("records a failed explanation's closed status without a report", async () => {
    const ctx = await reviewed();
    await expect(
      explain(ctx, {
        status: "content_filter",
        report: undefined,
        providerReportedUsd: 99,
      }),
    ).resolves.toEqual({ status: "recorded" });
    expect(ctx.tables.new_payer_reviews[0].explanation).toMatchObject({
      status: "content_filter",
      cost: { status: "unknown" },
    });
    expect(ctx.tables.new_payer_reviews[0].explanation).not.toHaveProperty(
      "report",
    );
  });

  it.each([
    ["an unflagged receipt", {}, {}, { verdict: "legitimate", categories: [] }],
    [
      "a review with no messages",
      {},
      {},
      {
        status: "no_messages",
        verdict: "insufficient_evidence",
        categories: [],
        coverage: "none",
      },
    ],
    [
      "a flag outside the shadow categories",
      {},
      {},
      { categories: ["malware"] },
    ],
    ["another run", {}, { runId: "run_other1" }, {}],
    ["a sealed status without a report", { report: undefined }, {}, {}],
    ["a report beside a failure", { status: "unavailable" }, {}, {}],
    ["a malformed envelope", { report: { ...report_, iv: "short" } }, {}, {}],
    [
      "an oversized ciphertext",
      { report: { ...report_, ciphertext: b64(64 * 1024 + 4) } },
      {},
      {},
    ],
    ["an unknown version", { version: "other-v1" }, {}, {}],
  ])("writes nothing for %s", async (_name, fields, overrides, recorded) => {
    const ctx = await reviewed(recorded);
    await expect(explain(ctx, fields, overrides)).resolves.toEqual({
      status: "ineligible",
    });
    expect(ctx.tables.new_payer_reviews[0]).not.toHaveProperty("explanation");
  });

  it("writes nothing a day after the review", async () => {
    const ctx = await reviewed();
    clock.mockReturnValue(REVIEWED_AT + DAY + 1);
    await expect(explain(ctx)).resolves.toEqual({ status: "ineligible" });
  });

  it("lists other support bans made in the window, without their reasons", async () => {
    const ctx = await reviewed();
    const ban = (userId: string, sourceId: string, extra = {}) =>
      ctx.db.insert("user_suspensions", {
        user_id: userId,
        status: "active",
        category: "security_abuse",
        source: "support",
        source_id: sourceId,
        source_reason: "synthetic operator reason",
        created_at: REVIEWED_AT,
        updated_at: REVIEWED_AT,
        _creationTime: REVIEWED_AT,
        ...extra,
      });
    await ban(USER, "support:security-abuse:2026-12-02:phishing", {
      notice_status: "sent",
    });
    await ban("user_case", "abuse-case:synthetic");
    // This policy's own restriction is already a decision row.
    await ban("user_policy", SOURCE);
    await ban("user_stripe", "efw_synthetic", {
      category: "early_fraud_warning",
      source: "stripe",
    });
    await ban("user_old", "support:security-abuse:2026-11-01:phishing", {
      _creationTime: REVIEWED_AT - DAY,
    });

    const result = await reviewReport(ctx);
    expect(result.supportBans).toEqual([
      {
        userId: USER,
        createdAt: REVIEWED_AT,
        origin: "manual",
        restriction: "active",
        notice: "sent",
        reviewed: true,
      },
      {
        userId: "user_case",
        createdAt: REVIEWED_AT,
        origin: "other_support",
        restriction: "active",
        notice: "not_queued",
        reviewed: false,
      },
    ]);
    expect(result.supportBansTruncated).toBe(false);
    expect(JSON.stringify(result)).not.toContain("synthetic operator reason");
    expect(JSON.stringify(result)).not.toContain("abuse-case:synthetic");
  });
});
