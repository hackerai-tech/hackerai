import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { ChatSDKError } from "@/lib/errors";
import {
  FREE_CAPPED_REFILL_EXPOSURE_EVENT,
  FREE_CAPPED_REFILL_KEY,
  FREE_RECURRING_WEEKLY_EXPOSURE_EVENT,
  FREE_RECURRING_WEEKLY_KEY,
  checkFreeCostCapWithExposure,
  freeAllowancePolicyForAssignment,
  parseFreeAllowanceResetAssignment,
  resolveFreeAllowanceResetAssignment,
  type FreeAllowanceResetAssignment,
  type FreeAllowanceResetInput,
} from "../free-allowance-reset";

const SUBJECT = `free_quota:v1:${"a".repeat(64)}`;
const GMAIL_SUBJECT = `free_quota:v2:${"b".repeat(64)}`;
const CREATED_AT = "2026-12-03T15:30:00.000Z";
const PAYLOAD = { version: 1, signupCutoff: "2026-12-01T00:00:00.000Z" };
const DAY_MS = 24 * 60 * 60 * 1000;

describe("free capped refill assignment", () => {
  type FlagResult = {
    enabled: boolean;
    variant?: string;
    payload?: unknown;
  };
  const getFeatureFlagResult =
    jest.fn<
      (key: string, distinctId: string, options: unknown) => Promise<unknown>
    >();
  type Owner = {
    userId: string;
    variant: "control" | "test";
    anchorMs: number;
  };
  const claimSubject =
    jest.fn<
      (subject: string, candidate: Owner | null) => Promise<Owner | null>
    >();
  const extendLedger =
    jest.fn<(subject: string, anchorMs: number) => Promise<void>>();
  type WeeklyOwner = { userId: string; anchorMs: number };
  type WeeklyClaim =
    | { status: "owner" | "claimed" | "seed"; owner: WeeklyOwner }
    | { status: "none" };
  const claimRecurringWeekly =
    jest.fn<
      (subject: string, expected: WeeklyOwner | null) => Promise<WeeklyClaim>
    >();
  let production = true;
  const dependencies = {
    claimSubject,
    extendLedger,
    claimRecurringWeekly,
    isProduction: () => production,
  };
  // Capped-refill results by account, and recurring weekly results by
  // account (none by default: that flag is unavailable).
  let weeklyFlags: Record<string, FlagResult | undefined> = {};
  const flags = (
    byUser: Record<string, FlagResult | undefined>,
    weekly: Record<string, FlagResult | undefined> = weeklyFlags,
  ) => {
    weeklyFlags = weekly;
    getFeatureFlagResult.mockImplementation(async (key, distinctId) =>
      key === FREE_RECURRING_WEEKLY_KEY
        ? weeklyFlags[distinctId]
        : byUser[distinctId],
    );
  };
  const cappedFlagCalls = () =>
    getFeatureFlagResult.mock.calls.filter(
      ([key]) => key === FREE_CAPPED_REFILL_KEY,
    );
  const on = (variant = "test"): FlagResult => ({
    enabled: true,
    variant,
    payload: PAYLOAD,
  });
  const OFF: FlagResult = { enabled: false };
  const owner: Owner = {
    userId: "user_owner",
    variant: "test",
    anchorMs: Date.parse("2026-12-02T08:00:00.000Z"),
  };

  const resolve = (overrides: Partial<FreeAllowanceResetInput> = {}) =>
    resolveFreeAllowanceResetAssignment(
      {
        posthog: { getFeatureFlagResult } as never,
        userId: "user_1",
        subscription: "free",
        freeUsageSubject: SUBJECT,
        accountCreatedAt: CREATED_AT,
        analyticsAccountCohort: "non_internal",
        ...overrides,
      },
      dependencies,
    );

  beforeEach(() => {
    jest.clearAllMocks();
    production = true;
    flags({ user_1: on(), user_owner: on() }, {});
    // No recurring weekly record or seed owner; a claim succeeds.
    claimRecurringWeekly.mockImplementation(async (_subject, expected) =>
      expected ? { status: "claimed", owner: expected } : { status: "none" },
    );
    // An unclaimed subject: the candidate becomes the owner.
    claimSubject.mockImplementation(async (_subject, candidate) => candidate);
    extendLedger.mockResolvedValue(undefined);
  });

  it.each(["control", "test"] as const)(
    "assigns %s anchored to the authenticated signup without flag exposure",
    async (variant) => {
      flags({
        user_1: { ...on(variant), payload: JSON.stringify(PAYLOAD) },
      });

      await expect(resolve()).resolves.toEqual({
        version: 2,
        variant,
        anchorMs: Date.parse(CREATED_AT),
      });
      expect(cappedFlagCalls()).toHaveLength(1);
      expect(getFeatureFlagResult).toHaveBeenCalledWith(
        FREE_CAPPED_REFILL_KEY,
        "user_1",
        expect.objectContaining({ sendFeatureFlagEvents: false }),
      );
      expect(claimSubject).toHaveBeenCalledWith(SUBJECT, {
        userId: "user_1",
        variant,
        anchorMs: Date.parse(CREATED_AT),
      });
      // Only the test arm reads month buckets since signup.
      expect(extendLedger.mock.calls).toEqual(
        variant === "test" ? [[SUBJECT, Date.parse(CREATED_AT)]] : [],
      );
    },
  );

  it.each<[string, Partial<FreeAllowanceResetInput>]>([
    ["paid accounts", { subscription: "pro" }],
    [
      "restricted Free policies",
      { freeLimits: { dailyRequests: 5, monthlyCostDollars: 0.1 } },
    ],
    ["internal accounts in Production", { analyticsAccountCohort: "internal" }],
    [
      "unclassified accounts in Production",
      { analyticsAccountCohort: "unknown" },
    ],
    ["sessions without a signup time", { accountCreatedAt: undefined }],
    ["unparseable signup times", { accountCreatedAt: "yesterday" }],
  ])("excludes %s before evaluating the flag", async (_label, overrides) => {
    await expect(resolve(overrides)).resolves.toBeUndefined();
    expect(getFeatureFlagResult).not.toHaveBeenCalled();
    expect(claimSubject).not.toHaveBeenCalled();
  });

  it("does not multiply a custom monthly limit into the introductory allowance", async () => {
    const original = process.env.FREE_MONTHLY_COST_LIMIT_USD;
    try {
      process.env.FREE_MONTHLY_COST_LIMIT_USD = "1";
      await expect(resolve()).resolves.toBeUndefined();
      expect(claimSubject).not.toHaveBeenCalled();
    } finally {
      if (original === undefined)
        delete process.env.FREE_MONTHLY_COST_LIMIT_USD;
      else process.env.FREE_MONTHLY_COST_LIMIT_USD = original;
    }
  });

  it("lets Preview target internal test accounts explicitly", async () => {
    production = false;
    await expect(
      resolve({ analyticsAccountCohort: "internal" }),
    ).resolves.toMatchObject({ variant: "test" });
  });

  it.each<[string, FlagResult | undefined]>([
    ["no flag result", undefined],
    ["an unknown variant", { ...on("test-2") }],
    ["a missing payload", { enabled: true, variant: "test" }],
    [
      "a cutoff that is not an exact UTC instant",
      { ...on(), payload: { version: 1, signupCutoff: "2026-12-01" } },
    ],
    [
      "a payload version other than 1",
      { ...on(), payload: { ...PAYLOAD, version: 2 } },
    ],
  ])("keeps the monthly allowance for %s", async (_label, result) => {
    flags({ user_1: result });
    await expect(resolve()).resolves.toBeUndefined();
    expect(claimSubject).not.toHaveBeenCalled();
  });

  it("does not enroll a signup before the cutoff", async () => {
    flags({
      user_1: {
        ...on(),
        payload: { version: 1, signupCutoff: "2026-12-03T15:30:01.000Z" },
      },
    });
    await expect(resolve()).resolves.toBeUndefined();
    expect(claimSubject).not.toHaveBeenCalled();
  });

  it("keeps the monthly allowance when flag evaluation fails", async () => {
    getFeatureFlagResult.mockRejectedValue(new Error("timeout"));
    await expect(resolve()).resolves.toBeUndefined();
  });

  it.each<[string, () => void]>([
    // Includes a subject enrolled in the replaced weekly experiment.
    ["an unconfirmed owner", () => claimSubject.mockResolvedValue(null)],
    [
      "an owner lookup failure",
      () => claimSubject.mockRejectedValue(new Error("redis")),
    ],
    [
      "a failure to keep the signup months readable",
      () => extendLedger.mockRejectedValue(new Error("redis")),
    ],
  ])("keeps the monthly allowance for %s", async (_label, arrange) => {
    arrange();
    await expect(resolve()).resolves.toBeUndefined();
  });

  it("puts an account sharing an enrolled subject in the owner's arm and signup", async () => {
    // Its own flag variant would be control; one ledger keeps one arm.
    flags({ user_1: on("control"), user_owner: on("test") });
    claimSubject.mockResolvedValue(owner);

    await expect(resolve({ freeUsageSubject: GMAIL_SUBJECT })).resolves.toEqual(
      {
        version: 2,
        variant: "test",
        anchorMs: owner.anchorMs,
        followsSubjectOwner: true,
      },
    );
    expect(extendLedger).toHaveBeenCalledWith(GMAIL_SUBJECT, owner.anchorMs);
  });

  it("lets a pre-cutoff Gmail alias follow an enrolled owner without claiming", async () => {
    const preCutoff = { accountCreatedAt: "2026-11-20T00:00:00.000Z" };
    claimSubject.mockResolvedValue(null);
    await expect(
      resolve({ ...preCutoff, freeUsageSubject: GMAIL_SUBJECT }),
    ).resolves.toBeUndefined();
    expect(claimSubject).toHaveBeenCalledWith(GMAIL_SUBJECT, null);

    claimSubject.mockResolvedValue(owner);
    await expect(
      resolve({ ...preCutoff, freeUsageSubject: GMAIL_SUBJECT }),
    ).resolves.toMatchObject({ variant: "test", followsSubjectOwner: true });
  });

  it("keeps an alias outside the rollout on its enrolled owner's policy", async () => {
    flags({ user_1: OFF, user_owner: on("control") });
    claimSubject.mockResolvedValue(owner);

    await expect(resolve({ freeUsageSubject: GMAIL_SUBJECT })).resolves.toEqual(
      {
        version: 2,
        variant: "test",
        anchorMs: owner.anchorMs,
        followsSubjectOwner: true,
      },
    );
    // Read-only: an account outside the rollout never claims a subject.
    expect(claimSubject).toHaveBeenCalledWith(GMAIL_SUBJECT, null);
  });

  it("does not enroll an account outside the rollout on an unowned subject", async () => {
    flags({ user_1: OFF });
    claimSubject.mockResolvedValue(null);
    await expect(resolve()).resolves.toBeUndefined();
    expect(claimSubject).toHaveBeenCalledWith(SUBJECT, null);
  });

  it("returns an owner that left the rollout to monthly", async () => {
    flags({ user_1: OFF });
    claimSubject.mockResolvedValue({ ...owner, userId: "user_1" });
    await expect(resolve()).resolves.toBeUndefined();
    expect(extendLedger).not.toHaveBeenCalled();
  });

  it.each<[string, FlagResult | undefined]>([
    ["the flag is off", OFF],
    ["the owner's flag result is unavailable", undefined],
  ])(
    "returns every account on an enrolled subject to monthly when %s",
    async (_label, ownerResult) => {
      claimSubject.mockResolvedValue(owner);
      for (const own of [OFF, on()]) {
        flags({ user_1: own, user_owner: ownerResult });
        await expect(
          resolve({ freeUsageSubject: GMAIL_SUBJECT }),
        ).resolves.toBeUndefined();
      }
      expect(extendLedger).not.toHaveBeenCalled();
    },
  );

  it("derives the capped-refill stage only for the test arm", () => {
    const anchorMs = Date.parse(CREATED_AT);
    const at = (days: number) => anchorMs + days * DAY_MS;
    const test = { version: 2 as const, variant: "test" as const, anchorMs };

    expect(
      freeAllowancePolicyForAssignment({ ...test, variant: "control" }, at(1)),
    ).toBeUndefined();
    expect(freeAllowancePolicyForAssignment(test, at(6.9))).toEqual({
      period: "refill",
      anchorMs,
    });
    expect(freeAllowancePolicyForAssignment(test, at(7))).toEqual({
      period: "intro",
      anchorMs,
    });
    expect(freeAllowancePolicyForAssignment(test, at(30))).toBeUndefined();
  });

  it("keeps a queued legacy weekly run on its week", () => {
    const legacy = parseFreeAllowanceResetAssignment({
      version: 1,
      variant: "test",
      anchorMs: Date.parse(CREATED_AT),
    });
    expect(
      freeAllowancePolicyForAssignment(
        legacy,
        Date.parse("2026-12-11T00:00:00Z"),
      ),
    ).toEqual({
      period: "weekly",
      windowStartMs: Date.parse("2026-12-10T15:30:00.000Z"),
      resetMs: Date.parse("2026-12-17T15:30:00.000Z"),
    });
  });

  it("parses Agent payload assignments and ignores unknown ones", () => {
    const anchorMs = Date.parse(CREATED_AT);
    expect(parseFreeAllowanceResetAssignment(undefined)).toBeUndefined();
    // Trigger must not record exposure for a following account.
    expect(
      parseFreeAllowanceResetAssignment({
        version: 2,
        variant: "test",
        anchorMs,
        followsSubjectOwner: true,
      }),
    ).toEqual({
      version: 2,
      variant: "test",
      anchorMs,
      followsSubjectOwner: true,
    });
    expect(
      parseFreeAllowanceResetAssignment({
        version: 4,
        variant: "test",
        anchorMs,
      }),
    ).toBeUndefined();
  });

  describe("recurring weekly rollout", () => {
    const ON: FlagResult = { enabled: true };
    const CREATED_MS = Date.parse(CREATED_AT);
    const weekly = (anchorMs = CREATED_MS, follows = false) => ({
      version: 3,
      anchorMs,
      ...(follows ? { followsSubjectOwner: true } : {}),
    });
    const claims = () =>
      claimRecurringWeekly.mock.calls.filter(([, expected]) => expected);

    it("enrolls an existing account seeded from the monthly allowance it leaves", async () => {
      // Capped-refill off, and a signup long before any cutoff.
      flags({ user_1: OFF }, { user_1: ON });
      const existing = "2025-03-09T04:05:06.000Z";

      await expect(resolve({ accountCreatedAt: existing })).resolves.toEqual(
        weekly(Date.parse(existing)),
      );
      expect(claims()).toEqual([
        [SUBJECT, { userId: "user_1", anchorMs: Date.parse(existing) }],
      ]);
      expect(getFeatureFlagResult).toHaveBeenCalledWith(
        FREE_RECURRING_WEEKLY_KEY,
        "user_1",
        expect.objectContaining({ sendFeatureFlagEvents: false }),
      );
    });

    it("does not newly enroll a weekly owner in the capped refill", async () => {
      flags({ user_1: on("test") }, { user_1: ON });
      await expect(resolve()).resolves.toEqual(weekly());
      expect(claimSubject).not.toHaveBeenCalled();
      expect(cappedFlagCalls()).toEqual([]);
    });

    it("takes the existing capped-refill or legacy weekly owner as the weekly owner", async () => {
      // An alias whose own weekly flag is off: the seed owner's decides.
      flags({ user_1: OFF }, { user_1: OFF, user_owner: ON });
      claimRecurringWeekly.mockImplementation(async (_subject, expected) =>
        expected
          ? { status: "claimed", owner: expected }
          : { status: "seed", owner: { userId: "user_owner", anchorMs: 7 } },
      );

      await expect(
        resolve({ freeUsageSubject: GMAIL_SUBJECT }),
      ).resolves.toEqual(weekly(7, true));
      expect(claims()[0][1]).toEqual({ userId: "user_owner", anchorMs: 7 });
    });

    it("lets every account on a recorded subject follow its owner's flag only", async () => {
      claimRecurringWeekly.mockResolvedValue({
        status: "owner",
        owner: { userId: "user_owner", anchorMs: 7 },
      });

      flags({ user_1: on() }, { user_1: OFF, user_owner: ON });
      await expect(resolve()).resolves.toEqual(weekly(7, true));

      // Owner left the staggered rollout: the alias leaves too, even though
      // its own flag is on, and returns to the capped refill or monthly.
      flags({ user_1: on("control") }, { user_1: ON, user_owner: OFF });
      await expect(resolve()).resolves.toMatchObject({
        version: 2,
        variant: "control",
      });
      // A recorded subject is never claimed or reseeded.
      expect(claims()).toEqual([]);
    });

    it("never reseeds a recreated account that reuses the subject", async () => {
      claimRecurringWeekly.mockResolvedValue({
        status: "owner",
        owner: { userId: "user_deleted", anchorMs: 7 },
      });
      flags({ user_1: on() }, { user_deleted: ON });

      await expect(resolve()).resolves.toEqual(weekly(7, true));
      expect(claims()).toEqual([]);
    });

    it("follows a concurrent claimant only when that owner is in the rollout", async () => {
      const winner = { userId: "user_alias", anchorMs: 9 };
      claimRecurringWeekly.mockImplementation(async (_subject, expected) =>
        expected ? { status: "owner", owner: winner } : { status: "none" },
      );

      flags({ user_1: OFF }, { user_1: ON, user_alias: ON });
      await expect(resolve()).resolves.toEqual(weekly(9, true));

      flags({ user_1: OFF }, { user_1: ON, user_alias: OFF });
      await expect(resolve()).resolves.toBeUndefined();
    });

    it("does not enroll when a seed owner appears during the claim", async () => {
      claimRecurringWeekly.mockImplementation(async (_subject, expected) =>
        expected
          ? { status: "seed", owner: { userId: "user_owner", anchorMs: 7 } }
          : { status: "none" },
      );
      flags({ user_1: OFF }, { user_1: ON, user_owner: ON });
      await expect(resolve()).resolves.toBeUndefined();
    });

    it.each<[string, FlagResult | undefined]>([
      ["off", OFF],
      ["unavailable", undefined],
      // A multivariate configuration must not put control users on weekly.
      ["multivariate", { enabled: true, variant: "control" }],
    ])(
      "keeps the capped refill when the weekly flag is %s",
      async (_label, result) => {
        flags({ user_1: on("test") }, { user_1: result });
        await expect(resolve()).resolves.toMatchObject({
          version: 2,
          variant: "test",
        });
        expect(claims()).toEqual([]);
      },
    );

    it("keeps the capped refill or monthly when the weekly ledger fails", async () => {
      claimRecurringWeekly.mockRejectedValue(new Error("redis"));
      flags({ user_1: on("test") }, { user_1: ON });
      await expect(resolve()).resolves.toMatchObject({ version: 2 });

      flags({ user_1: OFF }, { user_1: ON });
      await expect(resolve()).resolves.toBeUndefined();
    });

    it.each<[string, Partial<FreeAllowanceResetInput>]>([
      ["paid accounts", { subscription: "pro" }],
      ["Team members", { subscription: "team" }],
      [
        "restricted Free policies",
        { freeLimits: { dailyRequests: 5, monthlyCostDollars: 0.1 } },
      ],
      [
        "internal accounts in Production",
        { analyticsAccountCohort: "internal" },
      ],
    ])("never enrolls %s", async (_label, overrides) => {
      flags({ user_1: OFF }, { user_1: ON });
      await expect(resolve(overrides)).resolves.toBeUndefined();
      expect(claimRecurringWeekly).not.toHaveBeenCalled();
    });

    it("lets Preview QA accounts enroll", async () => {
      production = false;
      flags({ user_1: OFF }, { user_1: ON });
      await expect(
        resolve({ analyticsAccountCohort: "internal" }),
      ).resolves.toEqual(weekly());
    });

    it("derives a frozen signup-aligned window and parses Agent payloads", () => {
      const assignment = parseFreeAllowanceResetAssignment(
        JSON.parse(JSON.stringify(weekly(CREATED_MS, true))),
      );
      expect(assignment).toEqual(weekly(CREATED_MS, true));
      // The window comes from the run's creation, not the attempt's clock.
      expect(
        freeAllowancePolicyForAssignment(
          assignment,
          CREATED_MS + 15 * DAY_MS,
          CREATED_MS + 13 * DAY_MS,
        ),
      ).toEqual({
        period: "recurring_weekly",
        anchorMs: CREATED_MS,
        windowStartMs: CREATED_MS + 7 * DAY_MS,
      });
      for (const invalid of [
        { version: 3 },
        { version: 3, anchorMs: "1" },
        { version: 3, anchorMs: 1, followsSubjectOwner: false },
      ]) {
        expect(parseFreeAllowanceResetAssignment(invalid)).toBeUndefined();
      }
    });
  });
});

describe("free capped refill exposure", () => {
  const capture = jest.fn<(message: Record<string, unknown>) => void>();
  const assignment = (
    overrides: Partial<FreeAllowanceResetAssignment> = {},
  ): FreeAllowanceResetAssignment => ({
    version: 2,
    variant: "test",
    anchorMs: Date.now() - 3.5 * DAY_MS,
    ...overrides,
  });
  const exposure = (
    overrides: Partial<Parameters<typeof checkFreeCostCapWithExposure>[1]> = {},
  ) => ({
    posthog: { capture } as never,
    userId: "user_1",
    assignment: assignment(),
    surface: "agent" as const,
    mode: "agent" as const,
    dedupeId: "run_1",
    ...overrides,
  });
  const exhausted = () =>
    new ChatSDKError("rate_limit:chat", "used", {
      capReason: "free_monthly_exhausted",
      allowancePeriod: "refill",
    });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("records an allowed check with content-free account metadata", async () => {
    const snapshot = { monthlyRemainingAtStart: 10, rateLimitSkipped: false };
    await expect(
      checkFreeCostCapWithExposure(async () => snapshot, exposure()),
    ).resolves.toBe(snapshot);

    expect(capture).toHaveBeenCalledTimes(1);
    const event = capture.mock.calls[0][0] as {
      distinctId: string;
      event: string;
      properties: Record<string, unknown>;
    };
    expect(event).toMatchObject({
      distinctId: "user_1",
      event: FREE_CAPPED_REFILL_EXPOSURE_EVENT,
    });
    expect(event.properties).toEqual({
      experiment_key: FREE_CAPPED_REFILL_KEY,
      variant: "test",
      [`$feature/${FREE_CAPPED_REFILL_KEY}`]: "test",
      exposure_surface: "agent",
      mode: "agent",
      subscription_tier: "free",
      blocked: false,
      account_age_days: 3,
      $process_person_profile: false,
    });
    expect(JSON.stringify(event)).not.toMatch(/free_quota|@/);
  });

  it("records a blocked check and still blocks", async () => {
    const error = exhausted();
    await expect(
      checkFreeCostCapWithExposure(
        async () => {
          throw error;
        },
        exposure({ assignment: assignment({ variant: "control" }) }),
      ),
    ).rejects.toBe(error);

    expect(capture).toHaveBeenCalledWith(
      expect.objectContaining({
        properties: expect.objectContaining({
          variant: "control",
          blocked: true,
        }),
      }),
    );
  });

  it("reuses one event id when a Trigger run retries", async () => {
    await checkFreeCostCapWithExposure(async () => ({}), exposure());
    await checkFreeCostCapWithExposure(async () => ({}), exposure());
    await checkFreeCostCapWithExposure(
      async () => ({}),
      exposure({ dedupeId: "run_2" }),
    );

    const ids = capture.mock.calls.map(([message]) => message.uuid);
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it.each<
    [string, () => Promise<unknown>, Partial<ReturnType<typeof exposure>>]
  >([
    ["unassigned accounts", async () => ({}), { assignment: undefined }],
    [
      "accounts following another account's enrollment",
      async () => ({}),
      { assignment: assignment({ followsSubjectOwner: true }) },
    ],
    [
      "a queued legacy weekly run",
      async () => ({}),
      { assignment: assignment({ version: 1 }) },
    ],
    [
      // Both arms are monthly from day 30.
      "an owner past the 30-day intro",
      async () => ({}),
      {
        assignment: assignment({
          variant: "control",
          anchorMs: Date.now() - 30 * DAY_MS,
        }),
      },
    ],
    [
      "a check skipped without a limiter",
      async () => ({ rateLimitSkipped: true }),
      {},
    ],
  ])("does not record %s", async (_label, check, overrides) => {
    await checkFreeCostCapWithExposure(
      check as () => Promise<{ rateLimitSkipped?: boolean }>,
      exposure(overrides),
    );
    expect(capture).not.toHaveBeenCalled();
  });

  it("does not record an infrastructure failure as exposure", async () => {
    const error = new Error("Rate limiting service is not configured");
    await expect(
      checkFreeCostCapWithExposure(async () => {
        throw error;
      }, exposure()),
    ).rejects.toBe(error);
    expect(capture).not.toHaveBeenCalled();
  });

  describe("recurring weekly", () => {
    const anchorMs = Date.now() - 400 * DAY_MS;
    const weekly = (follows = false) => ({
      version: 3 as const,
      anchorMs,
      ...(follows ? { followsSubjectOwner: true as const } : {}),
    });
    const allowance = {
      period: "recurring_weekly" as const,
      anchorMs,
      windowStartMs: anchorMs + 57 * 7 * DAY_MS,
    };

    it("records every owner check, allowed or blocked, without content", async () => {
      await checkFreeCostCapWithExposure(
        async () => ({ rateLimitSkipped: false }),
        exposure({
          assignment: weekly(),
          allowance,
          surface: "ask",
          mode: "ask",
        }),
      );
      await expect(
        checkFreeCostCapWithExposure(
          async () => {
            throw exhausted();
          },
          exposure({ assignment: weekly(), allowance, dedupeId: "run_2" }),
        ),
      ).rejects.toBeInstanceOf(ChatSDKError);

      const events = capture.mock.calls.map(([message]) => message) as Array<{
        event: string;
        uuid: string;
        properties: Record<string, unknown>;
      }>;
      expect(events.map(({ event }) => event)).toEqual([
        FREE_RECURRING_WEEKLY_EXPOSURE_EVENT,
        FREE_RECURRING_WEEKLY_EXPOSURE_EVENT,
      ]);
      expect(events[0].properties).toEqual({
        flag_key: FREE_RECURRING_WEEKLY_KEY,
        [`$feature/${FREE_RECURRING_WEEKLY_KEY}`]: true,
        allowance_period: "weekly",
        allowance_week_index: 57,
        exposure_surface: "ask",
        mode: "ask",
        subscription_tier: "free",
        blocked: false,
        account_age_days: 400,
        $process_person_profile: false,
      });
      expect(events[1].properties).toMatchObject({ blocked: true });
    });

    it("dedupes a retried request and skips followers and skipped checks", async () => {
      await checkFreeCostCapWithExposure(
        async () => ({}),
        exposure({ assignment: weekly(), allowance }),
      );
      await checkFreeCostCapWithExposure(
        async () => ({}),
        exposure({ assignment: weekly(), allowance }),
      );
      await checkFreeCostCapWithExposure(
        async () => ({}),
        exposure({ assignment: weekly(true), allowance }),
      );
      await checkFreeCostCapWithExposure(
        async () => ({ rateLimitSkipped: true }),
        exposure({ assignment: weekly(), allowance, dedupeId: "run_3" }),
      );

      const ids = capture.mock.calls.map(([message]) => message.uuid);
      expect(ids).toHaveLength(2);
      expect(ids[0]).toBe(ids[1]);
    });
  });

  it("keeps the billing decision when capture fails", async () => {
    capture.mockImplementation(() => {
      throw new Error("posthog down");
    });
    await expect(
      checkFreeCostCapWithExposure(
        async () => ({ ok: true, rateLimitSkipped: false }),
        exposure(),
      ),
    ).resolves.toEqual({ ok: true, rateLimitSkipped: false });
  });
});
