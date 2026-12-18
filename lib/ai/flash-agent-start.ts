import {
  wrapLanguageModel,
  type LanguageModel,
  type LanguageModelMiddleware,
} from "ai";
import {
  fetchOpenRouterGenerationMetadata,
  isCompleteOpenRouterGenerationReceipt,
} from "@/lib/api/openrouter-metadata";
import { resolveAgentRunFlag } from "@/lib/chat/agent-runtime-checkpoint";
import { drainBackgroundWork } from "@/lib/chat/background-work-drain";
import {
  DEEPSEEK_1017_MODEL_KEY,
  DEEPSEEK_1214_SLUG,
  isDeepSeek1017RouteServedModelId,
  normalizeFlashSnapshot,
} from "@/lib/experiments/paid-deepseek-1017";
import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import type { SubscriptionTier } from "@/types";
import { morphBypassActive, recordSlowMorph } from "./flash-provider-health";
import {
  withProviderModelHistory,
  type ProviderModelHistoryEntry,
} from "./provider-model-history";

export const FLASH_BYPASS_FLAG = "agent-flash-morph-bypass-v1";

type Params = Parameters<
  NonNullable<LanguageModelMiddleware["wrapStream"]>
>[0]["params"];
type History = Parameters<typeof withProviderModelHistory>[1];
const isMorph = (slug: string) => slug === "morph" || slug.startsWith("morph/");

// Work on the final options of this adapter invocation only. A retry can
// legitimately need the original order, and summaries reuse the SDK options.
function skipMorph(params: Params): Params {
  const router = params.providerOptions?.openrouter;
  const prefs = router?.provider;
  if (!prefs || typeof prefs !== "object" || Array.isArray(prefs) || prefs.only)
    return params;
  const { order, ignore = [] } = prefs;
  if (
    !Array.isArray(order) ||
    !order.every((s): s is string => typeof s === "string") ||
    !Array.isArray(ignore) ||
    !ignore.every((s): s is string => typeof s === "string") ||
    !order.length ||
    !isMorph(order[0]) ||
    ignore.some(isMorph)
  )
    return params;
  const rest = order.filter((slug) => !isMorph(slug));
  if (!rest.length) return params;
  return {
    ...params,
    providerOptions: {
      ...params.providerOptions,
      openrouter: {
        ...router,
        provider: { ...prefs, order: rest, ignore: [...ignore, "morph"] },
      },
    },
  };
}

type Start = {
  userId: string;
  runId: string;
  environment: string;
  subscription: SubscriptionTier;
  selectedModel: string;
  interactive: boolean;
  signal: AbortSignal;
};

export type FlashAgentStart = {
  wrap: (model: LanguageModel, options: History) => LanguageModel;
  drain: () => Promise<unknown>;
};

export function createFlashAgentStart({
  userId,
  runId,
  environment,
  subscription,
  selectedModel,
  interactive,
  signal,
}: Start): FlashAgentStart | undefined {
  if (
    !interactive ||
    signal.aborted ||
    !userId ||
    !environment ||
    selectedModel !== DEEPSEEK_1017_MODEL_KEY ||
    !["pro", "pro-plus", "ultra", "team"].includes(subscription)
  )
    return;
  let assigned: boolean | null = null;
  // Start alongside run setup. A late decision must never hold dispatch.
  void resolveAgentRunFlag({
    signal,
    loadDecision: () =>
      getPostHogBooleanFlagDecisionForUser(
        FLASH_BYPASS_FLAG,
        userId,
        undefined,
        { sendFeatureFlagEvents: false },
      ),
  }).then((value) => {
    assigned = value;
  });
  const work = new Set<Promise<void>>();
  let calls = 0;
  const base = {
    userId,
    trigger_run_id: runId,
    subscription_tier: subscription,
    flag_key: FLASH_BYPASS_FLAG,
    $process_person_profile: false,
  };

  async function report(
    entry: ProviderModelHistoryEntry,
    call: number,
    bypassed: boolean,
  ) {
    const id = entry.openrouter_generation_id;
    const receipt =
      id && /^gen-[a-zA-Z0-9_-]{1,200}$/.test(id)
        ? await fetchOpenRouterGenerationMetadata(id, {
            timeoutMs: 1500,
            includeAttempts: true,
          }).catch(() => undefined)
        : undefined;
    const complete = !!id && isCompleteOpenRouterGenerationReceipt(receipt, id);
    const hops = receipt?.openrouter_attempts;
    const first = hops?.[0];
    const latency = first?.latency_ms;
    const slow =
      complete &&
      call === 1 &&
      !bypassed &&
      entry.outcome !== "aborted" &&
      first?.provider === "Morph" &&
      first.model &&
      normalizeFlashSnapshot(first.model) === DEEPSEEK_1214_SLUG &&
      latency !== undefined &&
      latency >= 20_000 &&
      (entry.first_chunk_ms ?? entry.duration_ms ?? 0) >= 20_000;
    const opened =
      slow && latency !== undefined
        ? await recordSlowMorph(
            environment,
            userId,
            Date.parse(entry.timestamp) + Math.round(latency),
          ).catch(() => null)
        : false;
    // One event per generation, including missing receipts. Preserve the order
    // of failed attempts even when the serving provider ultimately changes.
    phLogger.event("agent_flash_provider_attempts", {
      ...base,
      call_index: call,
      generation_id: receipt?.openrouter_generation_id,
      bypassed,
      outcome: entry.outcome,
      first_chunk_ms: entry.first_chunk_ms,
      duration_ms: entry.duration_ms,
      receipt: complete
        ? "verified"
        : hops
          ? "partial"
          : id
            ? "unavailable"
            : "no_generation_id",
      first_provider: first?.provider,
      first_status: first?.status,
      first_latency_ms: latency,
      serving_provider: receipt?.provider_name ?? entry.upstream_provider,
      attempts: hops ?? entry.openrouter_attempts,
      opened_bypass: opened,
    });
  }
  return {
    wrap(model, history) {
      if (
        typeof model === "string" ||
        model.specificationVersion !== "v3" ||
        model.provider.split(".")[0] !== "openrouter" ||
        !isDeepSeek1017RouteServedModelId(model.modelId) ||
        history.configured !== DEEPSEEK_1017_MODEL_KEY ||
        history.generationStep !== 1
      )
        return withProviderModelHistory(model, history);
      return wrapLanguageModel({
        model,
        middleware: {
          specificationVersion: "v3",
          wrapStream: async ({ params }) => {
            const call = ++calls;
            const active =
              call === 1
                ? await morphBypassActive(environment, params.abortSignal)
                : null;
            const decision = assigned;
            if (params.abortSignal?.aborted || signal.aborted)
              throw params.abortSignal?.reason ?? signal.reason;
            const routed = decision && active ? skipMorph(params) : params;
            const bypassed = routed !== params;
            const observed = withProviderModelHistory(model, {
              ...history,
              onStart(entry) {
                history.onStart(entry);
                if (call === 1)
                  phLogger.event("agent_flash_start_dispatched", {
                    ...base,
                    assigned: decision,
                    bypass_active: active,
                    bypassed,
                  });
              },
              onSettled(entry) {
                const task = report(entry, call, bypassed).catch(() => {});
                work.add(task);
                void task.then(() => work.delete(task));
              },
            });
            if (
              typeof observed === "string" ||
              observed.specificationVersion !== "v3"
            )
              throw new Error("Expected a Flash adapter");
            return observed.doStream(routed);
          },
        },
      });
    },
    drain: () => drainBackgroundWork(work, { signal, timeoutMs: 1800 }),
  };
}
