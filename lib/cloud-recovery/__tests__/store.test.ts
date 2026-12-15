import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";
import {
  GUEST_UNRESPONSIVE_RECOVERY_FLAG,
  RECOVERY_FLAG,
  decideConsent,
  recordResumeFailure,
  renewConsent,
  reconcileLegacyPreflightFailure,
  resumeTimeoutHoldActive,
} from "../store";
import { RESUME_TIMEOUT_HOLD_MS, isRepeatedResumeTimeout } from "../failure";
jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(),
}));
const mockEval = jest.fn();
const mockGet = jest.fn();
jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: () => ({ eval: mockEval, get: mockGet }),
}));
const token = "7ad19af5-4d14-4d4b-aab7-90734610a6da";
const target = {
  sandboxId: "synthetic",
  region: "us-east-1" as const,
  template: "template",
  sandboxVersion: "v12",
  attempts: [token],
  uncertain: false,
  lastFailedAt: Date.now(),
};
const previous = process.env.CLOUD_DISK_RECOVERY_TARGETS;
beforeEach(() => {
  jest.resetAllMocks();
  process.env.CLOUD_DISK_RECOVERY_TARGETS = "configured";
  mockEval.mockResolvedValue(1);
});
afterAll(() => {
  if (previous === undefined) delete process.env.CLOUD_DISK_RECOVERY_TARGETS;
  else process.env.CLOUD_DISK_RECOVERY_TARGETS = previous;
});
it.each([false, null])(
  "does not persist new records outside the per-user rollout: %s",
  async (enabled) => {
    jest
      .mocked(getPostHogBooleanFlagDecisionForUser)
      .mockResolvedValue(enabled);
    await recordResumeFailure({
      userId: "owner",
      ...target,
      acquisitionId: token,
      observedAt: target.lastFailedAt,
    });
    expect(mockEval).not.toHaveBeenCalled();
  },
);
// Redis orders evidence by this time. A slow rollout check must not make an
// older failure look newer than one observed while it was being classified.
it("records when the provider failure was observed, not when classification finished", async () => {
  jest.useFakeTimers({ now: 1_000 });
  try {
    jest
      .mocked(getPostHogBooleanFlagDecisionForUser)
      .mockImplementation(async () => {
        jest.setSystemTime(61_000);
        return true;
      });
    await recordResumeFailure({
      userId: "owner",
      ...target,
      acquisitionId: token,
      reason: "guest_agent_unresponsive",
      uncertain: false,
      observedAt: Date.now(),
    });
    expect(JSON.parse(mockEval.mock.calls[0][2][0]).lastFailedAt).toBe(1_000);
  } finally {
    jest.useRealTimers();
  }
});
describe("E2B's refusal to restore memory captured with a hung guest agent", () => {
  const record = () =>
    recordResumeFailure({
      userId: "owner",
      ...target,
      acquisitionId: token,
      reason: "guest_agent_unresponsive",
      uncertain: false,
      timeoutOnly: false,
      observedAt: target.lastFailedAt,
    });
  const rollout = (refusal: boolean | null) =>
    jest
      .mocked(getPostHogBooleanFlagDecisionForUser)
      .mockImplementation(async (flag) =>
        flag === RECOVERY_FLAG
          ? true
          : flag === GUEST_UNRESPONSIVE_RECOVERY_FLAG
            ? refusal
            : null,
      );
  const saved = () => JSON.parse(mockEval.mock.calls[0][2][0]);

  it("is stored as a definite failure inside its rollout", async () => {
    rollout(true);
    await record();
    expect(saved()).toMatchObject({
      reason: "guest_agent_unresponsive",
      uncertain: false,
      attempts: [token],
    });
    expect(saved()).not.toHaveProperty("timeoutOnly");
  });

  // Merging must not make these workspaces recoverable before the rollout:
  // the same refusal used to be recorded as an uncertain 409.
  it.each([false, null])(
    "stays an uncertain, support-only failure while the rollout is %s",
    async (decision) => {
      rollout(decision);
      await record();
      expect(saved()).toMatchObject({ uncertain: true, timeoutOnly: false });
      expect(saved()).not.toHaveProperty("reason");
    },
  );

  it("is never evaluated without exposing the customer to the rollout", async () => {
    rollout(true);
    await record();
    for (const call of jest.mocked(getPostHogBooleanFlagDecisionForUser).mock
      .calls)
      expect(call[3]).toEqual({ sendFeatureFlagEvents: false });
  });
});
it("records the confirmation timestamp, and no confirmation timestamp for decline", async () => {
  const consent = {
    token,
    target,
    status: "offered" as const,
    issuedAt: Date.now() - 9 * 60000,
  };
  const before = Date.now();
  await decideConsent("owner", consent, true, "session-org");
  const saved = JSON.parse(mockEval.mock.calls[0][2][1]);
  expect(saved.confirmedAt).toBeGreaterThanOrEqual(before);
  expect(saved.issuedAt).toBe(consent.issuedAt);
  expect(saved.organizationId).toBe("session-org");
  await decideConsent("owner", consent, false);
  expect(JSON.parse(mockEval.mock.calls[1][2][1]).confirmedAt).toBeUndefined();
});

it("persists the new server-selected target when an unconsumed warning is rebound", async () => {
  const consent = {
    token,
    target,
    status: "declined" as const,
    issuedAt: Date.now() - 60000,
  };
  const nextTarget = { ...target, sandboxId: "next-workspace" };
  await renewConsent("owner", consent, nextTarget);
  const saved = JSON.parse(mockEval.mock.calls[0][2][1]);
  expect(saved).toMatchObject({ target: nextTarget, status: "offered" });
});

it.each([
  { taskTerminal: false, providerConfirmedNoReboot: true, reference: "review" },
  { taskTerminal: true, providerConfirmedNoReboot: false, reference: "review" },
  { taskTerminal: true, providerConfirmedNoReboot: true, reference: "" },
])(
  "refuses legacy reconciliation without complete evidence: %j",
  async (evidence) => {
    await expect(
      reconcileLegacyPreflightFailure(
        "owner",
        JSON.stringify({
          token,
          target,
          status: "failed",
          issuedAt: Date.now(),
        }),
        evidence,
      ),
    ).rejects.toThrow("independent pre-reboot evidence");
    expect(mockEval).not.toHaveBeenCalled();
  },
);

describe("repeated resume timeouts of one paused workspace", () => {
  const second = "0f1d5d0e-6a0d-4d0c-9a51-2f4a1b6f3c11";
  const timedOut = (overrides: Record<string, unknown> = {}) => ({
    ...target,
    attempts: [token, second],
    uncertain: true,
    timeoutOnly: true,
    lastFailedAt: Date.now() - 60_000,
    ...overrides,
  });
  const recoveryOn = () =>
    jest
      .mocked(getPostHogBooleanFlagDecisionForUser)
      .mockImplementation(async (flag) => flag === RECOVERY_FLAG);

  it.each([
    ["two timed-out resumes", {}, true],
    ["only one attempt so far", { attempts: [token] }, false],
    // A non-timeout failure merged in clears timeoutOnly: support decides.
    ["a failure other than a timeout", { timeoutOnly: false }, false],
    ["no timeout flag recorded", { timeoutOnly: undefined }, false],
    ["a definite outcome", { uncertain: false }, false],
    ["the guest-agent refusal", { reason: "guest_agent_unresponsive" }, false],
    [
      "a latest failure older than the hold",
      { lastFailedAt: Date.now() - RESUME_TIMEOUT_HOLD_MS - 1 },
      false,
    ],
    [
      "a failure dated in the future",
      { lastFailedAt: Date.now() + 60_000 },
      false,
    ],
  ])("detects the repeat only for %s", (_label, overrides, expected) => {
    expect(
      isRepeatedResumeTimeout(timedOut(overrides) as never, "synthetic"),
    ).toBe(expected);
    if (expected)
      expect(isRepeatedResumeTimeout(timedOut() as never, "other")).toBe(false);
  });

  it("holds further resumes while customer recovery is available", async () => {
    recoveryOn();
    mockGet.mockResolvedValue(null);
    await expect(
      resumeTimeoutHoldActive("owner", timedOut() as never, "synthetic"),
    ).resolves.toBe(true);
  });

  it.each([
    ["recovery is not rolled out", false],
    ["the rollout cannot be evaluated", null],
  ])("resumes normally when %s", async (_label, decision) => {
    jest
      .mocked(getPostHogBooleanFlagDecisionForUser)
      .mockResolvedValue(decision);
    await expect(
      resumeTimeoutHoldActive("owner", timedOut() as never, "synthetic"),
    ).resolves.toBe(false);
  });

  it("resumes normally where recovery is not configured", async () => {
    recoveryOn();
    delete process.env.CLOUD_DISK_RECOVERY_TARGETS;
    await expect(
      resumeTimeoutHoldActive("owner", timedOut() as never, "synthetic"),
    ).resolves.toBe(false);
  });

  it("never holds a workspace recovered after those failures", async () => {
    recoveryOn();
    const failures = timedOut();
    mockGet.mockResolvedValue({
      sandboxId: "synthetic",
      completedAt: new Date(failures.lastFailedAt + 1_000).toISOString(),
    });
    await expect(
      resumeTimeoutHoldActive("owner", failures as never, "synthetic"),
    ).resolves.toBe(false);
  });

  it("still holds when the only recovery predates the failures", async () => {
    recoveryOn();
    const failures = timedOut();
    mockGet.mockResolvedValue({
      sandboxId: "synthetic",
      completedAt: new Date(failures.lastFailedAt - 60_000).toISOString(),
    });
    await expect(
      resumeTimeoutHoldActive("owner", failures as never, "synthetic"),
    ).resolves.toBe(true);
  });

  it("resumes normally when the recovery record cannot be read", async () => {
    recoveryOn();
    mockGet.mockRejectedValue(new Error("redis down"));
    await expect(
      resumeTimeoutHoldActive("owner", timedOut() as never, "synthetic"),
    ).resolves.toBe(false);
  });
});
