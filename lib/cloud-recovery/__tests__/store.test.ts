import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";
import {
  GUEST_UNRESPONSIVE_RECOVERY_FLAG,
  RECOVERY_FLAG,
  decideConsent,
  recordResumeFailure,
  renewConsent,
  reconcileLegacyPreflightFailure,
} from "../store";
jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(),
}));
const mockEval = jest.fn();
jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: () => ({ eval: mockEval }),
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
    });
    expect(mockEval).not.toHaveBeenCalled();
  },
);
describe("E2B's refusal to restore memory captured with a hung guest agent", () => {
  const record = () =>
    recordResumeFailure({
      userId: "owner",
      ...target,
      acquisitionId: token,
      reason: "guest_agent_unresponsive",
      uncertain: false,
      timeoutOnly: false,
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
