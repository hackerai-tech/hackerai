import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { ChatSDKError } from "@/lib/errors";
import {
  FREE_ALLOWANCE_RESET_EXPOSURE_EVENT,
  FREE_ALLOWANCE_RESET_KEY,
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

describe("free allowance reset assignment", () => {
  const getFeatureFlagResult =
    jest.fn<(...args: unknown[]) => Promise<unknown>>();
  type Owner = {
    userId: string;
    variant: "control" | "test";
    anchorMs: number;
  };
  const claimSubject =
    jest.fn<
      (subject: string, candidate: Owner | null) => Promise<Owner | null>
    >();
  let production = true;
  const dependencies = { claimSubject, isProduction: () => production };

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
    getFeatureFlagResult.mockResolvedValue({
      enabled: true,
      variant: "test",
      payload: PAYLOAD,
    });
    // An unclaimed subject: the candidate becomes the owner.
    claimSubject.mockImplementation(async (_subject, candidate) => candidate);
  });

  it.each(["control", "test"] as const)(
    "assigns %s anchored to the authenticated signup without flag exposure",
    async (variant) => {
      getFeatureFlagResult.mockResolvedValue({
        enabled: true,
        variant,
        payload: JSON.stringify(PAYLOAD),
      });

      await expect(resolve()).resolves.toEqual({
        version: 1,
        variant,
        anchorMs: Date.parse(CREATED_AT),
      });
      expect(getFeatureFlagResult).toHaveBeenCalledWith(
        FREE_ALLOWANCE_RESET_KEY,
        "user_1",
        expect.objectContaining({ sendFeatureFlagEvents: false }),
      );
      expect(claimSubject).toHaveBeenCalledWith(SUBJECT, {
        userId: "user_1",
        variant,
        anchorMs: Date.parse(CREATED_AT),
      });
    },
  );

  it.each<[string, Partial<FreeAllowanceResetInput>]>([
    ["paid accounts", { subscription: "pro" }],
    ["team members", { organizationId: "org_1" }],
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

  it("lets Preview target internal test accounts explicitly", async () => {
    production = false;
    await expect(
      resolve({ analyticsAccountCohort: "internal" }),
    ).resolves.toMatchObject({ variant: "test" });
  });

  it.each<[string, () => void]>([
    ["no flag result", () => getFeatureFlagResult.mockResolvedValue(undefined)],
    [
      "a disabled flag",
      () => getFeatureFlagResult.mockResolvedValue({ enabled: false }),
    ],
    [
      "an unknown variant",
      () =>
        getFeatureFlagResult.mockResolvedValue({
          enabled: true,
          variant: "test-2",
          payload: PAYLOAD,
        }),
    ],
    [
      "a missing payload",
      () =>
        getFeatureFlagResult.mockResolvedValue({
          enabled: true,
          variant: "test",
        }),
    ],
    [
      "a cutoff that is not an exact UTC instant",
      () =>
        getFeatureFlagResult.mockResolvedValue({
          enabled: true,
          variant: "test",
          payload: { version: 1, signupCutoff: "2026-12-01" },
        }),
    ],
    [
      "a signup before the cutoff",
      () =>
        getFeatureFlagResult.mockResolvedValue({
          enabled: true,
          variant: "test",
          payload: { version: 1, signupCutoff: "2026-12-03T15:30:00.001Z" },
        }),
    ],
    [
      "a flag evaluation failure",
      () => getFeatureFlagResult.mockRejectedValue(new Error("timeout")),
    ],
  ])("keeps the monthly allowance for %s", async (_label, arrange) => {
    arrange();
    await expect(resolve()).resolves.toBeUndefined();
    expect(claimSubject).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ["an unconfirmed owner", () => claimSubject.mockResolvedValue(null)],
    [
      "an owner lookup failure",
      () => claimSubject.mockRejectedValue(new Error("redis")),
    ],
  ])("keeps the monthly allowance for %s", async (_label, arrange) => {
    arrange();
    await expect(resolve()).resolves.toBeUndefined();
  });

  it("puts an account sharing an enrolled subject in the owner's arm and window", async () => {
    // Its own flag variant would be control; one ledger keeps one arm.
    getFeatureFlagResult.mockResolvedValue({
      enabled: true,
      variant: "control",
      payload: PAYLOAD,
    });
    const owner = {
      userId: "user_owner",
      variant: "test" as const,
      anchorMs: Date.parse("2026-12-02T08:00:00.000Z"),
    };
    claimSubject.mockResolvedValue(owner);

    await expect(resolve({ freeUsageSubject: GMAIL_SUBJECT })).resolves.toEqual(
      {
        version: 1,
        variant: "test",
        anchorMs: owner.anchorMs,
        followsSubjectOwner: true,
      },
    );
  });

  it("lets a pre-cutoff Gmail alias follow an enrolled owner without claiming", async () => {
    const preCutoff = { accountCreatedAt: "2026-11-20T00:00:00.000Z" };
    claimSubject.mockResolvedValue(null);
    await expect(
      resolve({ ...preCutoff, freeUsageSubject: GMAIL_SUBJECT }),
    ).resolves.toBeUndefined();
    expect(claimSubject).toHaveBeenCalledWith(GMAIL_SUBJECT, null);

    claimSubject.mockResolvedValue({
      userId: "user_owner",
      variant: "test",
      anchorMs: Date.parse(CREATED_AT),
    });
    await expect(
      resolve({ ...preCutoff, freeUsageSubject: GMAIL_SUBJECT }),
    ).resolves.toMatchObject({ variant: "test", followsSubjectOwner: true });
  });

  it("returns every account on an enrolled subject to monthly when the flag is off", async () => {
    getFeatureFlagResult.mockResolvedValue({ enabled: false });
    await expect(
      resolve({ freeUsageSubject: GMAIL_SUBJECT }),
    ).resolves.toBeUndefined();
    expect(claimSubject).not.toHaveBeenCalled();
  });

  it("derives a weekly window only for the test arm and ignores old payloads", () => {
    const now = Date.parse("2026-12-11T00:00:00Z");
    const anchorMs = Date.parse(CREATED_AT);
    expect(
      freeAllowancePolicyForAssignment(
        { version: 1, variant: "control", anchorMs },
        now,
      ),
    ).toBeUndefined();
    expect(
      freeAllowancePolicyForAssignment(
        { version: 1, variant: "test", anchorMs },
        now,
      ),
    ).toEqual({
      period: "weekly",
      windowStartMs: Date.parse("2026-12-10T15:30:00.000Z"),
      resetMs: Date.parse("2026-12-17T15:30:00.000Z"),
    });
    expect(parseFreeAllowanceResetAssignment(undefined)).toBeUndefined();
    // Trigger must not record exposure for a following account.
    expect(
      parseFreeAllowanceResetAssignment({
        version: 1,
        variant: "test",
        anchorMs,
        followsSubjectOwner: true,
      }),
    ).toEqual({
      version: 1,
      variant: "test",
      anchorMs,
      followsSubjectOwner: true,
    });
    expect(
      parseFreeAllowanceResetAssignment({
        version: 2,
        variant: "test",
        anchorMs,
      }),
    ).toBeUndefined();
  });
});

describe("free allowance reset exposure", () => {
  const capture = jest.fn<(message: Record<string, unknown>) => void>();
  const assignment: FreeAllowanceResetAssignment = {
    version: 1,
    variant: "test",
    anchorMs: Date.parse(CREATED_AT),
  };
  const exposure = (
    overrides: Partial<Parameters<typeof checkFreeCostCapWithExposure>[1]> = {},
  ) => ({
    posthog: { capture } as never,
    userId: "user_1",
    assignment,
    surface: "agent" as const,
    mode: "agent" as const,
    dedupeId: "run_1",
    ...overrides,
  });
  const exhausted = () =>
    new ChatSDKError("rate_limit:chat", "used", {
      capReason: "free_monthly_exhausted",
      allowancePeriod: "weekly",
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
      event: FREE_ALLOWANCE_RESET_EXPOSURE_EVENT,
      properties: {
        experiment_key: FREE_ALLOWANCE_RESET_KEY,
        variant: "test",
        allowance_period: "weekly",
        exposure_surface: "agent",
        blocked: false,
      },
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
        exposure({ assignment: { ...assignment, variant: "control" } }),
      ),
    ).rejects.toBe(error);

    expect(capture).toHaveBeenCalledWith(
      expect.objectContaining({
        properties: expect.objectContaining({
          variant: "control",
          allowance_period: "monthly",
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
      { assignment: { ...assignment, followsSubjectOwner: true } },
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
