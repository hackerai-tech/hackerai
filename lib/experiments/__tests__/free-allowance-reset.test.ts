import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { ChatSDKError } from "@/lib/errors";
import {
  FREE_CAPPED_REFILL_EXPOSURE_EVENT,
  FREE_CAPPED_REFILL_KEY,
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
  let production = true;
  const dependencies = {
    claimSubject,
    extendLedger,
    isProduction: () => production,
  };
  const flags = (byUser: Record<string, FlagResult | undefined>) =>
    getFeatureFlagResult.mockImplementation(
      async (_key, distinctId) => byUser[distinctId],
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
    flags({ user_1: on(), user_owner: on() });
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
      expect(getFeatureFlagResult).toHaveBeenCalledTimes(1);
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
        version: 3,
        variant: "test",
        anchorMs,
      }),
    ).toBeUndefined();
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
