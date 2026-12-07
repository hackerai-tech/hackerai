import { beforeEach, describe, expect, it, jest } from "@jest/globals";

import {
  applySubagentBillingPolicy,
  checkSubagentBillingCapacity,
  subagentBillingPolicyFromParent,
  type SubagentBillingCapacityDependencies,
} from "../billing";

describe("subagent billing policy", () => {
  it("freezes Max billing as extra-only for the child", () => {
    expect(
      subagentBillingPolicyFromParent({
        enabled: true,
        hasBalance: true,
        chargeAllUsage: true,
      }),
    ).toBe("extra_only");

    expect(
      applySubagentBillingPolicy("extra_only", {
        enabled: true,
        hasBalance: true,
      }),
    ).toEqual({ enabled: true, hasBalance: true, chargeAllUsage: true });
  });

  it("keeps ordinary paid children on included credits before overflow", () => {
    const config = { enabled: true, hasBalance: true };

    expect(subagentBillingPolicyFromParent(config)).toBe("included_or_extra");
    expect(applySubagentBillingPolicy("included_or_extra", config)).toBe(
      config,
    );
  });

  it("fails closed when an extra-only child no longer has Extra Usage", () => {
    expect(() =>
      applySubagentBillingPolicy("extra_only", {
        enabled: true,
        hasBalance: false,
        autoReloadEnabled: false,
      }),
    ).toThrow("Extra Usage is required");
    expect(() => applySubagentBillingPolicy("extra_only", undefined)).toThrow(
      "Extra Usage is required",
    );
  });
});

describe("checkSubagentBillingCapacity", () => {
  const checkFreeMonthlyCostLimit =
    jest.fn<SubagentBillingCapacityDependencies["checkFreeMonthlyCostLimit"]>();
  const checkRateLimitCapacity =
    jest.fn<SubagentBillingCapacityDependencies["checkRateLimitCapacity"]>();
  const dependencies = {
    checkFreeMonthlyCostLimit,
    checkRateLimitCapacity,
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("inherits the parent daily request authorization for free children", async () => {
    checkFreeMonthlyCostLimit.mockResolvedValue({
      monthlyLimitPoints: 2_500,
      monthlyRemainingAtStart: 1_000,
      monthlyResetTime: new Date("2026-10-01T00:00:00Z"),
      extraUsageEnabledAtStart: false,
      extraUsageHasBalanceAtStart: false,
      extraUsageBalanceAtStart: 0,
      extraUsageAutoReload: false,
    });

    await expect(
      checkSubagentBillingCapacity(
        {
          userId: "user-123",
          freeQuotaSubject: "quota-subject",
          subscription: "free",
          modelName: "glm-5.3-flash",
        },
        dependencies,
      ),
    ).resolves.toBeUndefined();

    expect(checkFreeMonthlyCostLimit).toHaveBeenCalledWith(
      "quota-subject",
      undefined,
      undefined,
    );
    expect(checkRateLimitCapacity).not.toHaveBeenCalled();
  });

  it("checks a free child against its parent's weekly window", async () => {
    checkFreeMonthlyCostLimit.mockResolvedValue({
      monthlyLimitPoints: 2_500,
      monthlyRemainingAtStart: 1_000,
      monthlyResetTime: new Date("2026-12-08T00:00:00Z"),
      extraUsageEnabledAtStart: false,
      extraUsageHasBalanceAtStart: false,
      extraUsageBalanceAtStart: 0,
      extraUsageAutoReload: false,
    });
    const freeAllowance = {
      period: "weekly" as const,
      windowStartMs: Date.parse("2026-12-01T00:00:00Z"),
      resetMs: Date.parse("2026-12-08T00:00:00Z"),
    };

    await checkSubagentBillingCapacity(
      {
        userId: "user-123",
        freeQuotaSubject: "quota-subject",
        freeAllowance,
        subscription: "free",
        modelName: "glm-5.3-flash",
      },
      dependencies,
    );

    expect(checkFreeMonthlyCostLimit).toHaveBeenCalledWith(
      "quota-subject",
      undefined,
      freeAllowance,
    );
  });

  it("still blocks free children when the monthly cost cap is exhausted", async () => {
    const error = new Error("monthly cost exhausted");
    checkFreeMonthlyCostLimit.mockRejectedValue(error);

    await expect(
      checkSubagentBillingCapacity(
        {
          userId: "user-123",
          subscription: "free",
          modelName: "glm-5.3-flash",
        },
        dependencies,
      ),
    ).rejects.toBe(error);
  });

  it("revalidates paid capacity before starting a child", async () => {
    const rateLimitInfo = {
      remaining: 5_000,
      resetTime: new Date("2026-10-01T00:00:00Z"),
      limit: 10_000,
    };
    checkRateLimitCapacity.mockResolvedValue(rateLimitInfo);
    const extraUsageConfig = {
      enabled: true,
      hasBalance: true,
      autoReloadEnabled: false,
    };

    await expect(
      checkSubagentBillingCapacity(
        {
          userId: "user-123",
          organizationId: "org-123",
          subscription: "pro",
          extraUsageConfig,
          modelName: "glm-5.3-flash",
        },
        dependencies,
      ),
    ).resolves.toBe(rateLimitInfo);

    expect(checkRateLimitCapacity).toHaveBeenCalledWith(
      "user-123",
      "agent",
      "pro",
      extraUsageConfig,
      "glm-5.3-flash",
      "org-123",
      undefined,
    );
    expect(checkFreeMonthlyCostLimit).not.toHaveBeenCalled();
  });
});
