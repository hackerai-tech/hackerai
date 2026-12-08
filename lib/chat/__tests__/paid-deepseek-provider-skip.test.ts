/**
 * Paid DeepSeek transport recovery in the Ask handler and Agent task. Neither
 * can be booted here, so each decision is extracted from its owning source
 * and executed with the real recovery helpers, as in
 * browser-read-provider-admission.test.ts.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  getFailedOpenRouterProviderSlug,
  getProviderDisconnectIgnoredSlugs,
} from "@/lib/api/provider-terminal-error";
import { isRetriableProviderStreamDisconnectError } from "@/lib/utils/error-utils";
import { isPaidDeepSeekRecoveryModel } from "../paid-deepseek-recovery";

const parse = (relative: string) => {
  const file = path.resolve(__dirname, "../../..", relative);
  return ts.createSourceFile(
    file,
    fs.readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
};
const sources = {
  Ask: parse("lib/api/chat-handler.ts"),
  Agent: parse("trigger/agent-long.ts"),
};

const initializer = (source: ts.SourceFile, name: string) => {
  const found: ts.VariableDeclaration[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === name)
      found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (found.length !== 1 || !found[0].initializer)
    throw new Error(`${name}: expected one declaration`);
  const code = ts.transpileModule(
    `return (${found[0].initializer.getText(source)});`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  return (scope: Record<string, unknown>): unknown =>
    new Function(...Object.keys(scope), code)(...Object.values(scope));
};

const DEEPSEEK_1017 = "model-deepseek-v4.1-flash-1017-pro";
// OpenRouter's mid-stream upstream failure, as an SSE error event.
const inferenceNet502 = {
  code: 502,
  message: "Upstream error from InferenceNet: Bad gateway",
};
const running = { signal: new AbortController().signal };
class AbliterationVisionError extends Error {}

describe.each(["Ask", "Agent"] as const)("%s paid provider skip", (name) => {
  const source = sources[name];
  const paidRoute = initializer(source, "paidDeepSeekRoute");
  const providerSkip = initializer(source, "paidProviderSkip");
  const visionSummary = initializer(source, "shouldRetryWithVisionSummary");
  const retryModel = initializer(source, "retryModel");

  const failure = (overrides: Record<string, unknown> = {}) => ({
    isPaidDeepSeekRecoveryModel,
    isRetriableProviderStreamDisconnectError,
    paidDeepSeekRoute: true,
    hasTerminalProviderStreamError: true,
    providerContentBlocked: false,
    shouldRecoverAbliterationStreamError: false,
    loopTriggeredRetry: false,
    activeModelName: DEEPSEEK_1017,
    subscription: "pro",
    state: { providerError: inferenceNet502 },
    ...overrides,
  });

  it("applies to paid, non-Max DeepSeek routes only", () => {
    const route = (
      retrySelectionModel: string,
      subscription: string,
      selectedModelOverride?: string,
    ) =>
      paidRoute({
        isPaidDeepSeekRecoveryModel,
        retrySelectionModel,
        subscription,
        selectedModelOverride,
      });
    expect(route(DEEPSEEK_1017, "pro", "hackerai-pro")).toBe(true);
    expect(route("model-deepseek-v4-flash-vision", "pro")).toBe(true);
    expect(route("model-deepseek-v4-flash-vision", "free")).toBe(false);
    expect(route(DEEPSEEK_1017, "ultra", "hackerai-max")).toBe(false);
    expect(route("model-grok-4.5", "pro")).toBe(false);
  });

  it("retries the failed DeepSeek step itself after an upstream 502", () => {
    expect(providerSkip(failure())).toBe(true);
    expect(
      retryModel({
        grokContextContinuation: undefined,
        shouldRecoverAbliterationStreamError: false,
        paidProviderSkip: true,
        activeModelName: DEEPSEEK_1017,
        fallbackModel: "model-ergo-1.0-bedrock",
      }),
    ).toBe(DEEPSEEK_1017);
  });

  it.each([
    ["a content filter", { providerContentBlocked: true }],
    ["a failed Cyber step", { activeModelName: "model-inference-cyber" }],
    ["a GLM vision step", { activeModelName: "model-glm-5.3-flash" }],
    [
      "a rejected request",
      {
        state: {
          providerError: Object.assign(new Error("Bad request"), {
            statusCode: 400,
          }),
        },
      },
    ],
    ["a loop stop", { loopTriggeredRetry: true }],
  ])("leaves %s to the existing recovery", (_case, overrides) => {
    expect(providerSkip(failure(overrides))).toBe(false);
  });

  // The incident: image requests skipped recovery when the auxiliary vision
  // summary failed, although the same DeepSeek model could read the images.
  it("takes precedence over vision-summary recovery", () => {
    const vision = (paidProviderSkip: boolean) =>
      visionSummary({
        paidProviderSkip,
        directGlmVisionEnabled: true,
        shouldRecoverAbliterationStreamError: false,
        visionSummaryRecovery: { isEnabled: () => false },
        providerContentBlocked: false,
        hasTerminalProviderStreamError: true,
        shouldRetryWithFallback: true,
        shouldRetryWithoutImageToolResults: false,
        hasImageAttachmentForRecovery: true,
        hasImageToolResultForRecovery: false,
      });
    expect(vision(false)).toBe(true);
    expect(vision(true)).toBe(false);
  });
});

it("makes explicit Pro Ask eligible for the skip without other retry grounds", () => {
  const attempt = initializer(sources.Ask, "shouldAttemptProviderRetry");
  const scope = (paidProviderSkip: boolean) => ({
    AbliterationVisionError,
    state: { providerError: inferenceNet502 },
    isAborted: false,
    stoppedDueToAssistantContentLoop: false,
    userStopSignal: running,
    isAutoModel: false,
    paidProviderSkip,
    emptyResponseContinuation: undefined,
    shouldRecoverAbliterationStreamError: false,
    shouldRetryWithVisionSummary: false,
    providerContentBlocked: false,
    shouldRetryWithoutImageToolResults: false,
    loopTriggeredRetry: false,
    shouldRetryInterruptedToolInput: false,
    shouldRetryExplicitDeepSeekProReasoning: false,
  });
  expect(attempt(scope(true))).toBe(true);
  expect(attempt(scope(false))).toBe(false);
});

describe("Agent recovery leg routing", () => {
  const compileHelper = initializer(
    sources.Agent,
    "setRecoveryLegProviderRouting",
  );
  const setup = (paidDeepSeekRoute = true) => {
    const state: { providerError?: unknown; providerErrorMetadata?: object } =
      {};
    const streamCtx: {
      ignoredProviderSlugs?: string[];
      cacheSessionRecoveryKey?: string;
    } = {};
    const ignored = new Set<string>();
    const route = compileHelper({
      recoveryIgnoredSlugs: [],
      paidDeepSeekRoute,
      providerRecoverySessionReset: false,
      providerRecoveryIgnoredProviders: ignored,
      getProviderDisconnectIgnoredSlugs,
      getFailedOpenRouterProviderSlug,
      state,
      streamCtx,
      ctx: { run: { id: "run" } },
    }) as (leg: { transportFailure: boolean; providerSkip: boolean }) => void;
    return { state, streamCtx, ignored, route };
  };

  // Ergo and Kimi share OpenRouter upstreams with DeepSeek.
  it("keeps every failed upstream ignored for the rest of a paid recovery", () => {
    const { state, streamCtx, ignored, route } = setup();
    state.providerError = inferenceNet502;
    route({ transportFailure: true, providerSkip: true });
    expect(streamCtx).toEqual({
      ignoredProviderSlugs: ["inference-net"],
      cacheSessionRecoveryKey: undefined,
    });

    state.providerError = Object.assign(new Error("Upstream failure"), {
      code: 502,
    });
    state.providerErrorMetadata = { provider_name: "Chutes" };
    route({ transportFailure: true, providerSkip: false });
    expect(streamCtx).toEqual({
      ignoredProviderSlugs: ["inference-net", "chutes"],
      cacheSessionRecoveryKey: undefined,
    });
    expect([...ignored]).toEqual(["inference-net", "chutes"]);
  });

  it("keeps only Together avoidance outside a paid DeepSeek route", () => {
    const { state, streamCtx, route } = setup(false);
    state.providerError = inferenceNet502;
    route({ transportFailure: true, providerSkip: false });
    expect(streamCtx.ignoredProviderSlugs).toEqual([]);
    state.providerError = Object.assign(new TypeError("terminated"), {
      cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
    });
    state.providerErrorMetadata = { provider_name: "Together" };
    route({ transportFailure: true, providerSkip: false });
    expect(streamCtx.ignoredProviderSlugs).toEqual(["together"]);
  });

  it("leaves an unidentified upstream through a fresh session", () => {
    const { state, streamCtx, route } = setup();
    state.providerError = { code: 502, message: "Bad gateway" };
    route({ transportFailure: true, providerSkip: true });
    expect(streamCtx).toEqual({
      ignoredProviderSlugs: [],
      cacheSessionRecoveryKey: "run:provider-skip",
    });
    route({ transportFailure: true, providerSkip: false });
    expect(streamCtx.cacheSessionRecoveryKey).toBeUndefined();
  });
});
