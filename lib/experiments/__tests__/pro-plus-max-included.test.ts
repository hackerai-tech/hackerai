import {
  evaluateProPlusMaxIncluded,
  includesMaxForProPlus,
  PRO_PLUS_MAX_INCLUDED_KEY,
} from "../pro-plus-max-included";

const posthogReturning = (
  result:
    | Awaited<
        ReturnType<import("posthog-node").PostHog["getFeatureFlagResult"]>
      >
    | Error,
) => ({
  getFeatureFlagResult: jest.fn(async () => {
    if (result instanceof Error) throw result;
    return result;
  }),
});

describe("Pro Plus included-Max experiment", () => {
  it("assigns Pro Plus users without recording flag exposure", async () => {
    const posthog = posthogReturning({
      key: PRO_PLUS_MAX_INCLUDED_KEY,
      enabled: true,
      variant: "test",
      payload: undefined,
    });

    const assignment = await evaluateProPlusMaxIncluded({
      posthog,
      userId: "user_1",
      subscription: "pro-plus",
    });

    expect(assignment).toEqual({ variant: "test" });
    expect(includesMaxForProPlus(assignment, "pro-plus")).toBe(true);
    expect(posthog.getFeatureFlagResult).toHaveBeenCalledWith(
      PRO_PLUS_MAX_INCLUDED_KEY,
      "user_1",
      expect.objectContaining({ sendFeatureFlagEvents: false }),
    );
  });

  it.each([
    ["an evaluation error", new Error("timeout")],
    ["a disabled flag", { key: PRO_PLUS_MAX_INCLUDED_KEY, enabled: false }],
    [
      "an unknown variant",
      { key: PRO_PLUS_MAX_INCLUDED_KEY, enabled: true, variant: "included" },
    ],
  ])("keeps control behavior after %s", async (_case, result) => {
    const assignment = await evaluateProPlusMaxIncluded({
      posthog: posthogReturning(
        result as Parameters<typeof posthogReturning>[0],
      ),
      userId: "user_1",
      subscription: "pro-plus",
    });

    expect(assignment).toBeUndefined();
    expect(includesMaxForProPlus(assignment, "pro-plus")).toBe(false);
  });

  it("does not evaluate or include Max outside Pro Plus", async () => {
    const posthog = posthogReturning({
      key: PRO_PLUS_MAX_INCLUDED_KEY,
      enabled: true,
      variant: "test",
      payload: undefined,
    });

    await expect(
      evaluateProPlusMaxIncluded({ posthog, userId: "u", subscription: "pro" }),
    ).resolves.toBeUndefined();
    expect(posthog.getFeatureFlagResult).not.toHaveBeenCalled();
    // A run assigned on Pro Plus loses included Max after a plan change.
    expect(includesMaxForProPlus({ variant: "test" }, "pro")).toBe(false);
  });
});
