import { describe, expect, it } from "@jest/globals";
import {
  getAgentFirstDefaultDecision,
  normalizeAgentFirstSandboxType,
  type AgentFirstDefaultEligibility,
} from "../agent-first-default";

const baseEligibility: AgentFirstDefaultEligibility = {
  chatMode: "ask",
  defaultLocalSandboxPreference: "desktop",
  hasLocalSandbox: true,
  hasSavedChatMode: false,
  hasUserSelectedModeThisSession: false,
  isCheckingProPlan: false,
  isMobile: false,
  subscription: "free",
  subscriptionResolved: true,
  userPresent: true,
};

describe("getAgentFirstDefaultDecision", () => {
  it("returns the free-user decision with the local sandbox requirement", () => {
    expect(getAgentFirstDefaultDecision(baseEligibility)).toEqual({
      eligibleSubscriptionTier: "free",
      experimentKey: "free_agent_first_v1",
      selectionReason: "eligible_free_user_local_sandbox",
      useDefaultLocalSandbox: true,
    });
  });

  it.each([
    ["saved mode preference", { hasSavedChatMode: true }],
    ["session-selected mode", { hasUserSelectedModeThisSession: true }],
    ["mobile free user", { isMobile: true }],
    [
      "free user without local sandbox",
      { defaultLocalSandboxPreference: null, hasLocalSandbox: false },
    ],
    ["subscription check in flight", { isCheckingProPlan: true }],
    ["unresolved subscription", { subscriptionResolved: false }],
  ])("returns null when ineligible (%s)", (_label, override) => {
    expect(
      getAgentFirstDefaultDecision({ ...baseEligibility, ...override }),
    ).toBeNull();
  });

  it.each([
    {
      subscription: "pro" as const,
      experimentKey: "pro_agent_default_v1",
      selectionReason: "eligible_pro_user",
    },
    {
      subscription: "pro-plus" as const,
      experimentKey: "pro_plus_agent_default_v1",
      selectionReason: "eligible_pro_plus_user",
    },
    {
      subscription: "ultra" as const,
      experimentKey: "ultra_agent_default_v1",
      selectionReason: "eligible_ultra_user",
    },
    {
      subscription: "team" as const,
      experimentKey: "team_agent_default_v1",
      selectionReason: "eligible_team_user",
    },
  ])(
    "returns the $subscription decision without requiring a local sandbox and respects overrides",
    ({ subscription, experimentKey, selectionReason }) => {
      const eligible = {
        ...baseEligibility,
        defaultLocalSandboxPreference: null,
        hasLocalSandbox: false,
        subscription,
      };
      expect(getAgentFirstDefaultDecision(eligible)).toEqual({
        eligibleSubscriptionTier: subscription,
        experimentKey,
        selectionReason,
        useDefaultLocalSandbox: false,
      });
      expect(
        getAgentFirstDefaultDecision({ ...eligible, hasSavedChatMode: true }),
      ).toBeNull();
      expect(
        getAgentFirstDefaultDecision({
          ...eligible,
          hasUserSelectedModeThisSession: true,
        }),
      ).toBeNull();
    },
  );
});

describe("normalizeAgentFirstSandboxType", () => {
  it("returns none when no sandbox preference is available", () => {
    expect(normalizeAgentFirstSandboxType(null)).toBe("none");
  });

  it("preserves known non-identifying sandbox types", () => {
    expect(normalizeAgentFirstSandboxType("desktop")).toBe("desktop");
    expect(normalizeAgentFirstSandboxType("e2b")).toBe("e2b");
  });

  it("buckets remote connection ids without returning the raw id", () => {
    expect(normalizeAgentFirstSandboxType("conn_remote_123")).toBe(
      "remote-connection",
    );
  });
});
