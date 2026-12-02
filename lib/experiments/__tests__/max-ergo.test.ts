import type { UIMessage } from "ai";
import { myProvider } from "@/lib/ai/providers";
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
  evaluateMaxErgo,
  MAX_ERGO_EXPOSURE_EVENT,
  MAX_ERGO_KEY,
  MAX_ERGO_MODEL_KEY,
  MAX_ERGO_OUTCOME_EVENT,
  MaxModelTelemetry,
  messagesNeedMaxVisionModel,
} from "../max-ergo";

jest.mock("@/lib/db/actions", () => ({ getNotes: jest.fn() }));

const base = {
  userId: "signed-in-account",
  mode: "agent" as const,
  subscription: "ultra" as const,
  selectedModelOverride: "hackerai-max" as const,
  selectedModel: GROK_4_6_BEDROCK_MODEL_KEY,
  hasProviderMedia: false,
};
function client(variant: string | boolean | undefined) {
  return {
    getFeatureFlagResult: jest.fn(async () =>
      variant === undefined
        ? undefined
        : {
            enabled: variant !== false,
            variant: typeof variant === "string" ? variant : undefined,
          },
    ),
    capture: jest.fn(),
  };
}
const message = (parts: UIMessage["parts"]): UIMessage => ({
  id: "m",
  role: "user",
  parts,
});

describe("Max Ergo assignment", () => {
  it.each([
    ["test", false, MAX_ERGO_MODEL_KEY],
    ["test", true, GROK_4_6_BEDROCK_MODEL_KEY],
    ["control", false, GROK_4_6_BEDROCK_MODEL_KEY],
    ["control", true, GROK_4_6_BEDROCK_MODEL_KEY],
  ] as const)(
    "%s with media=%p starts on %s without counting exposure",
    async (variant, hasProviderMedia, modelKey) => {
      const posthog = client(variant);
      const result = await evaluateMaxErgo({
        ...base,
        posthog,
        hasProviderMedia,
      });
      expect(result).toMatchObject({ key: MAX_ERGO_KEY, variant, modelKey });
      expect(posthog.getFeatureFlagResult).toHaveBeenCalledWith(
        MAX_ERGO_KEY,
        base.userId,
        {
          sendFeatureFlagEvents: false,
          personProperties: {
            subscription: "ultra",
            subscription_tier: "ultra",
          },
        },
      );
      expect(posthog.capture).not.toHaveBeenCalled();
    },
  );

  it.each([false, true, undefined, "unexpected"])(
    "keeps the shipped Grok route for flag result %p",
    async (variant) => {
      expect(
        await evaluateMaxErgo({ ...base, posthog: client(variant) }),
      ).toBeUndefined();
    },
  );

  it("keeps the shipped route when flag evaluation fails", async () => {
    const posthog = {
      getFeatureFlagResult: jest.fn(async () => {
        throw new Error("PostHog unavailable");
      }),
    };
    expect(await evaluateMaxErgo({ ...base, posthog })).toBeUndefined();
  });

  it.each([
    { mode: "ask" as const },
    { subscription: "free" as const },
    { selectedModelOverride: "hackerai-pro" as const },
    // Moderation or rescue already replaced the Max Grok route.
    { selectedModel: "model-deepseek-v4.1-flash-1017-pro" },
    { limitRescue: true },
  ])("does not evaluate the flag outside entitled Max: %p", async (change) => {
    const posthog = client("test");
    expect(
      await evaluateMaxErgo({ ...base, ...change, posthog }),
    ).toBeUndefined();
    expect(posthog.getFeatureFlagResult).not.toHaveBeenCalled();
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
  it("serves Ergo through Bedrock only with fixed high reasoning", () => {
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
    expect(openrouter.provider).toEqual({
      only: ["amazon-bedrock"],
      allow_fallbacks: false,
    });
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

  it("moves an Ergo run to Grok once a tool returns an image", () => {
    expect(
      resolveAgentModelForImageToolResults(
        MAX_ERGO_MODEL_KEY,
        "agent",
        true,
        "hackerai-max",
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

describe("Max Ergo telemetry", () => {
  const telemetry = (variant: "control" | "test", hasProviderMedia = false) => {
    const posthog = { capture: jest.fn() };
    const recorder = new MaxModelTelemetry(
      posthog,
      "account",
      {
        key: MAX_ERGO_KEY,
        variant,
        modelKey:
          variant === "test" && !hasProviderMedia
            ? MAX_ERGO_MODEL_KEY
            : GROK_4_6_BEDROCK_MODEL_KEY,
        baselineModel: GROK_4_6_BEDROCK_MODEL_KEY,
        hasProviderMedia,
      },
      {
        requestId: "request",
        chatId: "chat",
        subscription: "ultra",
        environment: "test",
      },
    );
    const events = (name: string) =>
      posthog.capture.mock.calls
        .map(([call]) => call)
        .filter((call) => call.event === name);
    return { recorder, events };
  };

  it("exposes test only when Ergo actually starts", () => {
    const { recorder, events } = telemetry("test");
    recorder.providerStarted("deepseek-v4.1-flash-1017-cyber", false);
    expect(events(MAX_ERGO_EXPOSURE_EVENT)).toHaveLength(0);
    recorder.providerStarted(ERGO_1_SLUG, false);
    recorder.providerStarted(ERGO_1_SLUG, false);
    expect(events(MAX_ERGO_EXPOSURE_EVENT)).toHaveLength(1);
    expect(recorder.hasAssignedExposure).toBe(true);
  });

  it("exposes control only on a text-only Grok step", () => {
    const media = telemetry("control", true);
    media.recorder.providerStarted("x-ai/grok-4.6", true);
    expect(media.events(MAX_ERGO_EXPOSURE_EVENT)).toHaveLength(0);

    const text = telemetry("control");
    text.recorder.providerStarted("x-ai/grok-4.6", false);
    expect(text.events(MAX_ERGO_EXPOSURE_EVENT)).toHaveLength(1);
  });

  it("records one terminal outcome with user stops and Grok switches", () => {
    const { recorder, events } = telemetry("test");
    recorder.providerStarted(ERGO_1_SLUG, false);
    recorder.providerStarted("x-ai/grok-4.6", true);
    recorder.recordTerminal({
      outcome: "aborted",
      naturalCompletion: false,
      abortSource: "user_stop",
    });
    recorder.recordTerminal({ outcome: "error", naturalCompletion: false });
    const outcomes = events(MAX_ERGO_OUTCOME_EVENT);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].properties).toMatchObject({
      experiment_key: MAX_ERGO_KEY,
      experiment_variant: "test",
      [`$feature/${MAX_ERGO_KEY}`]: "test",
      outcome: "aborted",
      user_stopped: true,
      exposed_to_assigned_model: true,
      ergo_attempt_count: 1,
      grok_attempt_count: 1,
      switched_to_grok: true,
    });
  });
});
