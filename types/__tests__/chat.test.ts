import {
  canUseExtraUsage,
  canUseMaxModel,
  coerceSelectedModel,
  isSelectedModel,
  normalizeMaxModelForSubscription,
  normalizeSelectedModelForSubscription,
  normalizeSelectedModelOverrideForSubscription,
  withExtraUsageBillingForModel,
} from "../chat";

describe("retired entry tier ids", () => {
  // Routes, chat preferences, queued messages and the Agent worker all read
  // stored selections through this coercion.
  it.each(["hackerai-standard", "hackerai-lite"])(
    "moves a stored %s selection to Fast instead of dropping it to Auto",
    (retiredId) => {
      expect(coerceSelectedModel(retiredId)).toBe("hackerai-fast");
      expect(isSelectedModel(retiredId)).toBe(false);
    },
  );
});

describe("normalizeSelectedModelForSubscription", () => {
  it("forces free users to auto even when a paid model is stored", () => {
    expect(normalizeSelectedModelForSubscription("hackerai-pro", "free")).toBe(
      "auto",
    );
    expect(normalizeSelectedModelForSubscription("hackerai-max", "free")).toBe(
      "auto",
    );
  });

  it("preserves paid users' selected model and defaults missing values to auto", () => {
    expect(normalizeSelectedModelForSubscription("hackerai-pro", "pro")).toBe(
      "hackerai-pro",
    );
    expect(normalizeSelectedModelForSubscription("hackerai-max", "ultra")).toBe(
      "hackerai-max",
    );
    expect(normalizeSelectedModelForSubscription(null, "ultra")).toBe("auto");
    expect(normalizeSelectedModelForSubscription(undefined, "team")).toBe(
      "auto",
    );
  });

  it("preserves paid Max until entitlement-aware routing", () => {
    expect(normalizeSelectedModelForSubscription("hackerai-max", "pro")).toBe(
      "hackerai-max",
    );
    expect(
      normalizeSelectedModelForSubscription("hackerai-max", "pro-plus"),
    ).toBe("hackerai-max");
    expect(normalizeSelectedModelForSubscription("hackerai-max", "team")).toBe(
      "hackerai-max",
    );
  });
});

describe("normalizeSelectedModelOverrideForSubscription", () => {
  it("forces free users to auto even when no override was sent", () => {
    expect(normalizeSelectedModelOverrideForSubscription(null, "free")).toBe(
      "auto",
    );
    expect(
      normalizeSelectedModelOverrideForSubscription(undefined, "free"),
    ).toBe("auto");
  });

  it("preserves missing paid overrides as undefined", () => {
    expect(
      normalizeSelectedModelOverrideForSubscription(undefined, "pro"),
    ).toBeUndefined();
    expect(
      normalizeSelectedModelOverrideForSubscription(null, "ultra"),
    ).toBeUndefined();
  });

  it("preserves explicit paid overrides until entitlement-aware routing", () => {
    expect(
      normalizeSelectedModelOverrideForSubscription("hackerai-max", "ultra"),
    ).toBe("hackerai-max");
    expect(
      normalizeSelectedModelOverrideForSubscription("hackerai-max", "team"),
    ).toBe("hackerai-max");
    expect(
      normalizeSelectedModelOverrideForSubscription("hackerai-pro", "team"),
    ).toBe("hackerai-pro");
  });
});

describe("Max model entitlement helpers", () => {
  it("allows Max for Ultra users", () => {
    expect(canUseMaxModel("ultra")).toBe(true);
  });

  it("allows Max for paid users with usable extra usage", () => {
    const extraUsageConfig = {
      enabled: true,
      hasBalance: true,
      balanceDollars: 10,
      autoReloadEnabled: false,
    };

    expect(canUseExtraUsage(extraUsageConfig)).toBe(true);
    expect(canUseMaxModel("pro", { extraUsageConfig })).toBe(true);
    expect(
      normalizeMaxModelForSubscription("hackerai-max", "pro", {
        extraUsageConfig,
      }),
    ).toBe("hackerai-max");
  });

  it("downgrades Max for paid users without usable extra usage", () => {
    expect(canUseMaxModel("pro")).toBe(false);
    expect(normalizeMaxModelForSubscription("hackerai-max", "pro")).toBe(
      "hackerai-pro",
    );
    expect(
      normalizeMaxModelForSubscription("hackerai-max", "pro-plus", {
        extraUsageConfig: {
          enabled: true,
          hasBalance: true,
          balanceDollars: 10,
          autoReloadEnabled: false,
          monthlyRemainingDollars: 0,
        },
      }),
    ).toBe("hackerai-pro");
  });

  it("bills Max entirely through Extra Usage outside Ultra", () => {
    const extraUsageConfig = {
      enabled: true,
      hasBalance: true,
      autoReloadEnabled: false,
    };

    expect(
      withExtraUsageBillingForModel(
        extraUsageConfig,
        "hackerai-max",
        "pro-plus",
      ),
    ).toEqual({
      ...extraUsageConfig,
      chargeAllUsage: true,
    });
    expect(
      withExtraUsageBillingForModel(extraUsageConfig, "hackerai-max", "ultra"),
    ).toBe(extraUsageConfig);
    expect(
      withExtraUsageBillingForModel(
        extraUsageConfig,
        "hackerai-pro",
        "pro-plus",
      ),
    ).toBe(extraUsageConfig);
  });

  it("includes Max for the Pro Plus test arm only", () => {
    const extraUsageConfig = {
      enabled: true,
      hasBalance: true,
      autoReloadEnabled: false,
    };

    // Test arm: Max is usable without Extra Usage and draws on included usage.
    expect(
      normalizeMaxModelForSubscription("hackerai-max", "pro-plus", {
        extraUsageAvailable: false,
        maxIncluded: true,
      }),
    ).toBe("hackerai-max");
    expect(
      withExtraUsageBillingForModel(
        extraUsageConfig,
        "hackerai-max",
        "pro-plus",
        { maxIncluded: true },
      ),
    ).toBe(extraUsageConfig);

    // The assignment never carries over to another plan.
    for (const subscription of ["free", "pro", "team"] as const) {
      expect(
        canUseMaxModel(subscription, {
          extraUsageAvailable: false,
          maxIncluded: true,
        }),
      ).toBe(false);
    }
    expect(
      withExtraUsageBillingForModel(extraUsageConfig, "hackerai-max", "pro", {
        maxIncluded: true,
      }),
    ).toEqual({ ...extraUsageConfig, chargeAllUsage: true });
  });
});
