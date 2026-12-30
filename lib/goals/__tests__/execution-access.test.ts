jest.mock("@/lib/db/actions", () => ({
  getCurrentAgentEntitlementContext: jest.fn(),
}));
jest.mock("@/lib/db/convex-client", () => ({ getConvexClient: jest.fn() }));
jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: jest.fn(),
}));
jest.mock("@/app/posthog", () => ({ __esModule: true, default: jest.fn() }));
jest.mock("../analytics", () => ({ captureGoalLifecycle: jest.fn() }));
import { getCurrentAgentEntitlementContext } from "@/lib/db/actions";
import { assertUserCanMakeCostIncurringRequest } from "@/lib/suspensions";
import PostHogClient from "@/app/posthog";
import { ChatSDKError } from "@/lib/errors";
import { captureGoalLifecycle } from "../analytics";
import { assertGoalExecutionAllowed } from "../server";

const payload = {
  userId: "owner",
  chatId: "chat",
  organizationId: "org",
  subscription: "pro" as const,
};
let warn: jest.SpyInstance;
afterEach(() => warn.mockRestore());
beforeEach(() => {
  jest.resetAllMocks();
  warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.mocked(getCurrentAgentEntitlementContext).mockResolvedValue({
    subscription: "pro",
    organizationId: "org",
  });
  jest.mocked(PostHogClient).mockReturnValue(null);
});
test("rechecks goal access through the owning deployment entitlement action", async () => {
  await expect(assertGoalExecutionAllowed(payload)).resolves.toBeUndefined();
  expect(getCurrentAgentEntitlementContext).toHaveBeenCalledWith({
    userId: "owner",
    organizationId: "org",
  });
});
test.each([
  { subscription: "free" as const, organizationId: "org" },
  { subscription: "pro" as const, organizationId: "other" },
])("rejects changed billing or organization context: %j", async (context) => {
  jest.mocked(getCurrentAgentEntitlementContext).mockResolvedValue(context);
  await expect(assertGoalExecutionAllowed(payload)).rejects.toThrow();
});
test("fails closed when the entitlement action fails", async () => {
  jest
    .mocked(getCurrentAgentEntitlementContext)
    .mockRejectedValue(new Error("unavailable"));
  await expect(assertGoalExecutionAllowed(payload)).rejects.toThrow(
    "unavailable",
  );
  expect(warn).not.toHaveBeenCalled();
  expect(PostHogClient).not.toHaveBeenCalled();
});
test("keeps suspension ahead of goal entitlement reads", async () => {
  jest
    .mocked(assertUserCanMakeCostIncurringRequest)
    .mockRejectedValueOnce(new Error("suspended"));
  await expect(assertGoalExecutionAllowed(payload)).rejects.toThrow(
    "suspended",
  );
  expect(warn).not.toHaveBeenCalled();
  expect(getCurrentAgentEntitlementContext).not.toHaveBeenCalled();
});

// The rollout is permanent: telemetry availability cannot block paid work.
test.each(["pro", "pro-plus", "ultra", "team"] as const)(
  "allows %s goals without a PostHog client",
  async (subscription) => {
    jest
      .mocked(getCurrentAgentEntitlementContext)
      .mockResolvedValue({ subscription, organizationId: "org" });
    await expect(
      assertGoalExecutionAllowed({ ...payload, subscription }),
    ).resolves.toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    expect(PostHogClient).not.toHaveBeenCalled();
  },
);
test("allows paid continuation when analytics initialization would throw", async () => {
  jest.mocked(PostHogClient).mockImplementation(() => {
    throw new Error("analytics unavailable");
  });
  await expect(assertGoalExecutionAllowed(payload)).resolves.toBeUndefined();
  expect(PostHogClient).not.toHaveBeenCalled();
});
test("rejects a free run even when its submitted entitlement matches", async () => {
  jest
    .mocked(getCurrentAgentEntitlementContext)
    .mockResolvedValue({ subscription: "free", organizationId: "org" });
  await expect(
    assertGoalExecutionAllowed({ ...payload, subscription: "free" }),
  ).rejects.toThrow();
});

describe("goal execution denial diagnostic", () => {
  const DENIAL_CAUSE =
    "Goal access or subscription changed. Review saved progress and resume after refreshing your account.";
  const secretPayload = {
    userId: "user-secret-1",
    chatId: "chat-secret-2",
    organizationId: "org-secret-3",
    subscription: "pro" as const,
  };
  const expectForbidden = (run: Promise<unknown>) =>
    expect(run).rejects.toMatchObject({
      constructor: ChatSDKError,
      type: "forbidden",
      surface: "chat",
      cause: DENIAL_CAUSE,
    });

  // Include overlapping mismatches to pin first-failure precedence.
  test.each([
    [
      "subscription_changed",
      "ultra",
      { subscription: "pro", organizationId: "org-x" },
    ],
    [
      "subscription_changed",
      "pro",
      { subscription: "ultra", organizationId: "org-secret-3" },
    ],
    [
      "organization_changed",
      "pro",
      { subscription: "pro", organizationId: "org-x" },
    ],
  ] as const)(
    "logs only the %s reason and keeps the denial",
    async (reason, subscription, fresh) => {
      jest.mocked(getCurrentAgentEntitlementContext).mockResolvedValue(fresh);
      await expectForbidden(
        assertGoalExecutionAllowed({ ...secretPayload, subscription }),
      );
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.any(String));
      const [line] = warn.mock.calls[0];
      expect(JSON.parse(line)).toStrictEqual({
        event: "goal_execution_denied",
        diagnostic_version: 1,
        reason,
      });
      expect(line).not.toMatch(/secret|org-x/);
      expect(PostHogClient).not.toHaveBeenCalled();
      expect(captureGoalLifecycle).not.toHaveBeenCalled();
    },
  );

  // Submitted tiers vary so fresh_free keeps precedence over other mismatches.
  test.each([
    ["absent_both", "pro", undefined, undefined],
    ["absent_both", "free", "", undefined],
    ["submitted_only", "pro", "org-secret-3", undefined],
    ["same", "pro", "org-secret-3", "org-secret-3"],
    ["same", "free", "org-secret-3", "org-secret-3"],
    ["different", "pro", "org-secret-3", "org-x"],
    ["refreshed_only", "pro", undefined, "org-x"],
  ] as const)(
    "a fresh Free denial logs only the %s organization relation (submitted %s, %j -> %j)",
    async (relation, subscription, submitted, refreshed) => {
      jest.mocked(getCurrentAgentEntitlementContext).mockResolvedValue({
        subscription: "free",
        ...(refreshed && { organizationId: refreshed }),
      });
      await expectForbidden(
        assertGoalExecutionAllowed({
          ...secretPayload,
          subscription,
          organizationId: submitted,
        }),
      );
      expect(getCurrentAgentEntitlementContext).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.any(String));
      const [line] = warn.mock.calls[0];
      expect(JSON.parse(line)).toStrictEqual({
        event: "goal_execution_denied",
        diagnostic_version: 1,
        reason: "fresh_free",
        fresh_free_organization_v1: relation,
      });
      expect(line).not.toMatch(/secret|org-x/);
      expect(PostHogClient).not.toHaveBeenCalled();
      expect(captureGoalLifecycle).not.toHaveBeenCalled();
    },
  );

  test("a throwing logger cannot change the denial", async () => {
    jest
      .mocked(getCurrentAgentEntitlementContext)
      .mockResolvedValue({ subscription: "free", organizationId: "org" });
    warn.mockImplementation(() => {
      throw new Error("logger down");
    });
    await expectForbidden(assertGoalExecutionAllowed(payload));
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
