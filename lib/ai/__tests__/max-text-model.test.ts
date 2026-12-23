import type { UIMessage } from "ai";
import { DEEPSEEK_FLASH_LATEST_MODEL_KEY } from "@/lib/experiments/paid-deepseek-1017";
import { ERGO_1_PROVIDER_ROUTING, myProvider } from "@/lib/ai/providers";
import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import { getAgentContextBudget } from "@/lib/ai/agent-context-budget";
import {
  buildProviderOptions,
  getRetryFallbackModel,
  resolveServedModelForCostAccounting,
} from "@/lib/api/chat-stream-helpers";
import { resolveAgentModelForImageToolResults } from "@/lib/api/agent-stream-runner";
import { getMaxAgentFirstRecoveryModel } from "@/lib/chat/agent-long-provider-retry";
import {
  ERGO_1_SLUG,
  MAX_ERGO_MODEL_KEY,
} from "@/lib/experiments/max-ergo-keys";
import {
  messagesNeedMaxVisionModel,
  resolveMaxAgentTextModel,
} from "../max-text-model";

jest.mock("@/lib/db/actions", () => ({ getNotes: jest.fn() }));

const base = {
  mode: "agent" as const,
  subscription: "ultra" as const,
  selectedModelOverride: "hackerai-max" as const,
  selectedModel: GROK_4_6_BEDROCK_MODEL_KEY,
  hasProviderMedia: false,
};
const message = (parts: UIMessage["parts"]): UIMessage => ({
  id: "m",
  role: "user",
  parts,
});

describe("Max Agent text model", () => {
  it("serves Max Agent text on Ergo for every paid tier", () => {
    for (const subscription of ["pro", "pro-plus", "ultra", "team"] as const)
      expect(resolveMaxAgentTextModel({ ...base, subscription })).toBe(
        MAX_ERGO_MODEL_KEY,
      );
  });

  it("uses Flash for media retained in the original or processed history", () => {
    const history = [
      message([
        {
          type: "tool-file",
          toolCallId: "view",
          state: "output-available",
          input: { action: "view" },
          output: { action: "view", kind: "image", mediaType: "image/png" },
        },
      ]),
      message([{ type: "text", text: "What color was it?" }]),
    ];
    expect(
      resolveMaxAgentTextModel({
        ...base,
        hasProviderMedia: messagesNeedMaxVisionModel(history),
      }),
    ).toBe(DEEPSEEK_FLASH_LATEST_MODEL_KEY);
  });

  it.each([
    { mode: "ask" as const },
    { subscription: "free" as const },
    { selectedModelOverride: "hackerai-pro" as const },
    // Moderation or rescue already replaced the Max Grok route.
    { selectedModel: "model-deepseek-v4.1-flash-1017-pro" },
    { limitRescue: true },
  ])("keeps the resolved route outside Max Agent text: %p", (change) => {
    const args = { ...base, ...change };
    expect(resolveMaxAgentTextModel(args)).toBe(args.selectedModel);
  });

  it.each([
    [[{ type: "file", mediaType: "image/png", url: "u" }], true],
    [[{ type: "file", mediaType: "application/pdf", url: "u" }], true],
    [[{ type: "file", mediaType: "text/plain", url: "u" }], false],
    [[{ type: "text", text: "scan the host" }], false],
  ] as const)("treats parts %p as vision input: %p", (parts, expected) => {
    expect(messagesNeedMaxVisionModel([message(parts as never)])).toBe(
      expected,
    );
  });
});

describe("Max Ergo routing", () => {
  it("orders Ergo providers with fallbacks enabled and fixed high reasoning", () => {
    expect(myProvider.languageModel(MAX_ERGO_MODEL_KEY).modelId).toBe(
      ERGO_1_SLUG,
    );
    const { openrouter } = buildProviderOptions(
      true,
      "user",
      MAX_ERGO_MODEL_KEY,
      "agent",
      {
        selectedModelOverride: "hackerai-max",
        reasoningOverride: { enabled: true, effort: "max" },
      },
    ) as { openrouter: Record<string, unknown> };
    expect(openrouter.reasoning).toEqual({ enabled: true, effort: "high" });
    // Orders cheaper/faster ZDR providers first while keeping fallbacks open.
    expect(openrouter.provider).toEqual(ERGO_1_PROVIDER_ROUTING);
    expect(openrouter.provider).not.toHaveProperty("only");
    expect(openrouter.models).toBeUndefined();
  });

  it("falls back from Ergo to Grok 4.6 on Bedrock, then Grok's recovery", () => {
    expect(
      getRetryFallbackModel(MAX_ERGO_MODEL_KEY, "agent", "hackerai-max"),
    ).toBe(GROK_4_6_BEDROCK_MODEL_KEY);
    expect(
      getMaxAgentFirstRecoveryModel({
        mode: "agent",
        selectedModelOverride: "hackerai-max",
        baselineModel: MAX_ERGO_MODEL_KEY,
      }),
    ).toBe(GROK_4_6_BEDROCK_MODEL_KEY);
    expect(
      getRetryFallbackModel(
        GROK_4_6_BEDROCK_MODEL_KEY,
        "agent",
        "hackerai-max",
      ),
    ).not.toBe(GROK_4_6_BEDROCK_MODEL_KEY);
  });

  it("moves a Max Ergo run to Flash once a tool returns an image", () => {
    expect(
      resolveAgentModelForImageToolResults(
        MAX_ERGO_MODEL_KEY,
        "agent",
        true,
        "hackerai-max",
      ),
    ).toBe(DEEPSEEK_FLASH_LATEST_MODEL_KEY);
    // Non-Max Ergo is a recovery leg after Flash has already failed.
    expect(
      resolveAgentModelForImageToolResults(
        MAX_ERGO_MODEL_KEY,
        "agent",
        true,
        "hackerai-pro",
      ),
    ).toBe(GROK_4_6_BEDROCK_MODEL_KEY);
    expect(
      resolveAgentModelForImageToolResults(
        MAX_ERGO_MODEL_KEY,
        "agent",
        false,
        "hackerai-max",
      ),
    ).toBe(MAX_ERGO_MODEL_KEY);
  });

  it("compacts Ergo at Grok's budget so Grok recovery always fits", () => {
    const budget = (modelId: string) =>
      getAgentContextBudget({
        policy: "expanded",
        mode: "agent",
        subscription: "ultra",
        modelId,
      });
    expect(budget(ERGO_1_SLUG)).toBe(budget("x-ai/grok-4.6"));
  });

  it("bills served Ergo responses at Ergo rates", () => {
    expect(
      resolveServedModelForCostAccounting({
        modelName: GROK_4_6_BEDROCK_MODEL_KEY,
        responseModel: "amazon/ergo-1.0-20261201",
      }),
    ).toBe(MAX_ERGO_MODEL_KEY);
  });
});
