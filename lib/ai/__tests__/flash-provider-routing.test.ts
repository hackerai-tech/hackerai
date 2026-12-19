/** @jest-environment node */
import type { LanguageModel } from "ai";
import { DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING } from "@/lib/experiments/paid-deepseek-1017";
import { skipOpenRouterProviderFamily } from "../flash-provider-routing";

type MockV3Model = Extract<LanguageModel, { specificationVersion: "v3" }>;
type DoStreamParams = Parameters<MockV3Model["doStream"]>[0];
function openrouterProvider(params: DoStreamParams) {
  return (
    params.providerOptions?.openrouter as
      | { provider?: { order?: string[]; ignore?: string[]; only?: string[] } }
      | undefined
  )?.provider;
}

describe("DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING", () => {
  it("keeps morph/fp8 first and places fast backup providers ahead of inference-net and reka", () => {
    const { order } = DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING;
    expect(order[0]).toBe("morph/fp8");
    const inferenceNetIndex = order.indexOf("inference-net/fp8");
    const rekaIndex = order.indexOf("reka");
    expect(inferenceNetIndex).toBeGreaterThan(-1);
    expect(rekaIndex).toBeGreaterThan(-1);
    for (const fast of [
      "fireworks/spot",
      "together/spot",
      "modal",
      "fireworks",
      "baseten",
      "together",
    ]) {
      expect(order.indexOf(fast)).toBeGreaterThan(0);
      expect(order.indexOf(fast)).toBeLessThan(inferenceNetIndex);
      expect(order.indexOf(fast)).toBeLessThan(rekaIndex);
    }
  });
});

describe("skipOpenRouterProviderFamily", () => {
  it("strips every variant of the skipped family while preserving existing ignore entries and options", () => {
    const params = {
      prompt: [],
      providerOptions: {
        openrouter: {
          provider: {
            order: ["fireworks/spot", "modal", "fireworks", "baseten"],
            ignore: ["morph"],
            allow_fallbacks: true,
            zdr: true,
          },
        },
      },
    } as unknown as DoStreamParams;

    const rewritten = skipOpenRouterProviderFamily(params, "fireworks", {
      requireHeadMatch: true,
    });
    expect(rewritten).toBeDefined();
    expect(rewritten?.skippedProvider).toBe("fireworks");
    expect(rewritten?.nextProvider).toBe("modal");
    expect(openrouterProvider(rewritten!.nextParams)).toEqual({
      order: ["modal", "baseten"],
      ignore: ["morph", "fireworks"],
      allow_fallbacks: true,
      zdr: true,
    });
  });

  it("returns undefined when pinned via only or when no alternate provider remains", () => {
    const pinned = {
      prompt: [],
      providerOptions: {
        openrouter: {
          provider: { order: ["morph/fp8", "modal"], only: ["morph/fp8"] },
        },
      },
    } as unknown as DoStreamParams;
    expect(skipOpenRouterProviderFamily(pinned, "morph")).toBeUndefined();

    const single = {
      prompt: [],
      providerOptions: {
        openrouter: {
          provider: { order: ["morph/fp8"] },
        },
      },
    } as unknown as DoStreamParams;
    expect(skipOpenRouterProviderFamily(single, "morph")).toBeUndefined();
  });
});
