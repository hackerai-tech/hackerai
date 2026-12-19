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
import {
  FLASH_FIRST_CHUNK_TIMEOUT_MS,
  skipOpenRouterProviderFamily,
  withFlashFirstChunkFailover,
} from "./flash-first-chunk-failover";
import {
  morphBypassActive,
  recordFlashTimeoutRecovery,
  recordSlowMorph,
} from "./flash-provider-health";
import {
  withProviderModelHistory,
  type ProviderModelHistoryEntry,
} from "./provider-model-history";

export const FLASH_BYPASS_FLAG = "agent-flash-morph-bypass-v1";
/** Backup startup bound for the observation-only timeout recovery signal. */
const FLASH_TIMEOUT_RECOVERY_FIRST_CHUNK_MS = 5000;

type Params = Parameters<
  NonNullable<LanguageModelMiddleware["wrapStream"]>
>[0]["params"];
type History = Parameters<typeof withProviderModelHistory>[1] & {
  beforeRetry?: () => Promise<void> | void;
};

// Work on the final options of this adapter invocation only. A retry can
// legitimately need the original order, and summaries reuse the SDK options.
function skipMorph(params: Params): Params {
  return (
    skipOpenRouterProviderFamily(params, "morph", {
      requireHeadMatch: true,
    })?.nextParams ?? params
  );
}

type Start = {
  userId: string;
  runId: string;
  environment: string;
  subscription: SubscriptionTier;
  selectedModel: string;
  interactive: boolean;
  enqueueReceipt: (payload: FlashStartReceipt) => Promise<unknown>;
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
  enqueueReceipt,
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

  function track(task: Promise<void>) {
    work.add(task);
    void task.then(() => work.delete(task));
  }

  // Observation only: never awaited by the stream and never changes routing.
  function shadowRecovery(
    observed: number,
    phase: "response" | "chunk",
    backupFirstChunkMs: number,
  ) {
    track(
      Promise.resolve()
        .then(() => recordFlashTimeoutRecovery(environment, userId, observed))
        .catch(() => null)
        .then((opened) => {
          phLogger.event("agent_flash_timeout_recovery_shadow", {
            ...base,
            call_index: 1,
            backup_first_chunk_ms: backupFirstChunkMs,
            would_open: typeof opened === "boolean" ? opened : null,
            phase,
          });
        })
        .catch(() => {}),
    );
  }

  async function report(
    entry: ProviderModelHistoryEntry,
    call: number,
    bypassed: boolean,
    failoverAborted: boolean,
  ) {
    const id = entry.openrouter_generation_id;
    const fields = {
      ...base,
      call_index: call,
      bypassed,
      ...(failoverAborted ? { failover_aborted: true } : {}),
      outcome: entry.outcome,
      first_chunk_ms: entry.first_chunk_ms,
      duration_ms: entry.duration_ms,
      serving_provider: entry.upstream_provider,
      attempts: entry.openrouter_attempts,
    };
    if (!id || !/^gen-[a-zA-Z0-9_-]{1,200}$/.test(id)) {
      phLogger.event("agent_flash_provider_attempts", {
        ...fields,
        receipt: "no_generation_id",
      });
      return;
    }
    try {
      await enqueueReceipt({
        ...fields,
        startedAt: Date.parse(entry.timestamp),
        generation_id: id,
      });
    } catch {
      phLogger.event("agent_flash_provider_attempts", {
        ...fields,
        generation_id: id,
        receipt: "enqueue_failed",
      });
    }
  }
  return {
    wrap(model, history) {
      const { beforeRetry, ...modelHistory } = history;
      if (
        typeof model === "string" ||
        model.specificationVersion !== "v3" ||
        model.provider.split(".")[0] !== "openrouter" ||
        !isDeepSeek1017RouteServedModelId(model.modelId) ||
        modelHistory.configured !== DEEPSEEK_1017_MODEL_KEY ||
        modelHistory.generationStep !== 1
      )
        return withFlashFirstChunkFailover(
          withProviderModelHistory(model, modelHistory),
          { beforeRetry },
        );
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
            let attemptIndex = 0;
            let lastFailoverAttempt = 0;
            // Set only when the original, unbypassed first dispatch timed out
            // on the configured Morph head. The timer firing is the authority.
            let morphTimeout:
              { observed: number; phase: "response" | "chunk" } | undefined;
            const observed = withProviderModelHistory(model, {
              ...modelHistory,
              onStart(entry) {
                attemptIndex += 1;
                modelHistory.onStart(entry);
                if (call === 1 && attemptIndex === 1)
                  phLogger.event("agent_flash_start_dispatched", {
                    ...base,
                    assigned: decision,
                    bypass_active: active,
                    bypassed,
                  });
              },
              onFirstChunk(elapsedMs) {
                const timeout = morphTimeout;
                morphTimeout = undefined;
                if (
                  !timeout ||
                  attemptIndex !== 2 ||
                  elapsedMs < 0 ||
                  elapsedMs > FLASH_TIMEOUT_RECOVERY_FIRST_CHUNK_MS ||
                  params.abortSignal?.aborted ||
                  signal.aborted
                )
                  return;
                shadowRecovery(timeout.observed, timeout.phase, elapsedMs);
              },
              onSettled(entry) {
                const settledCall = attemptIndex === 1 ? call : ++calls;
                const failoverAborted = lastFailoverAttempt === attemptIndex;
                track(
                  report(
                    entry,
                    settledCall,
                    bypassed || attemptIndex > 1,
                    failoverAborted,
                  ).catch(() => {}),
                );
              },
            });
            const resilient = withFlashFirstChunkFailover(observed, {
              beforeRetry,
              onFailover(details) {
                lastFailoverAttempt = details.attempt;
                morphTimeout =
                  call === 1 &&
                  !bypassed &&
                  details.attempt === 1 &&
                  details.skippedProvider === "morph"
                    ? { observed: Date.now(), phase: details.phase }
                    : undefined;
                // Only record Morph health from confirmed OpenRouter receipts
                // (including failover-aborted generations), never from an
                // unattributed configured-head guess.
                phLogger.event("agent_flash_first_chunk_failover", {
                  ...base,
                  generation_step: modelHistory.generationStep,
                  bypassed,
                  attempt: details.attempt,
                  skipped_provider: details.skippedProvider,
                  next_provider: details.nextProvider,
                  phase: details.phase,
                  elapsed_ms: details.elapsedMs,
                  timeout_ms: details.timeoutMs,
                  model: details.modelId,
                });
              },
            });
            if (
              typeof resilient === "string" ||
              resilient.specificationVersion !== "v3"
            )
              throw new Error("Expected a Flash adapter");
            return resilient.doStream(routed);
          },
        },
      });
    },
    drain: () => drainBackgroundWork(work, { signal, timeoutMs: 1800 }),
  };
}

// Carry only routing identifiers and timings across the task boundary.
export type FlashStartReceipt = {
  userId: string;
  trigger_run_id: string;
  generation_id: string;
  subscription_tier: SubscriptionTier;
  flag_key: string;
  $process_person_profile: boolean;
  call_index: number;
  bypassed: boolean;
  failover_aborted?: boolean;
  outcome: ProviderModelHistoryEntry["outcome"];
  first_chunk_ms?: number;
  duration_ms?: number;
  serving_provider?: string;
  attempts?: ProviderModelHistoryEntry["openrouter_attempts"];
  startedAt: number;
};

export async function collectFlashStartReceipt(
  { startedAt, ...receiptFields }: FlashStartReceipt,
  environment: string,
  retryMissing: boolean,
) {
  const {
    generation_id: id,
    call_index: call,
    bypassed,
    userId,
  } = receiptFields;
  const receipt = await fetchOpenRouterGenerationMetadata(id, {
    timeoutMs: 2500,
    includeAttempts: true,
  }).catch(() => undefined);
  const complete = !!id && isCompleteOpenRouterGenerationReceipt(receipt, id);
  const hops = receipt?.openrouter_attempts;
  const first = hops?.[0];
  const latency = first?.latency_ms;
  if (!complete && retryMissing) {
    // Retry only the lookup, before writing health state or emitting a result.
    throw new Error("Flash generation receipt unavailable");
  }
  const slow =
    complete &&
    call === 1 &&
    !bypassed &&
    (receiptFields.outcome !== "aborted" ||
      receiptFields.failover_aborted === true) &&
    first?.provider === "Morph" &&
    first.model &&
    normalizeFlashSnapshot(first.model) === DEEPSEEK_1214_SLUG &&
    latency !== undefined &&
    latency >= FLASH_FIRST_CHUNK_TIMEOUT_MS &&
    (receiptFields.first_chunk_ms ?? receiptFields.duration_ms ?? 0) >=
      FLASH_FIRST_CHUNK_TIMEOUT_MS;
  const observedAt =
    slow && latency !== undefined ? startedAt + Math.round(latency) : undefined;
  const opened =
    observedAt !== undefined
      ? await recordSlowMorph(environment, userId, observedAt).catch(() => null)
      : false;
  // One event per generation, including missing receipts. Preserve the order
  // of failed attempts even when the serving provider ultimately changes.
  phLogger.event("agent_flash_provider_attempts", {
    ...receiptFields,
    receipt: complete ? "verified" : hops ? "partial" : "unavailable",
    first_provider: first?.provider,
    first_status: first?.status,
    first_latency_ms: latency,
    serving_provider: receipt?.provider_name ?? receiptFields.serving_provider,
    attempts: hops ?? receiptFields.attempts,
    ...(observedAt !== undefined ? { slow_hop_at_ms: observedAt } : {}),
    opened_bypass: opened,
  });
}
