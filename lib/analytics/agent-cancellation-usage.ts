import { v5 as uuidv5 } from "uuid";
import type {
  ProviderModelHistoryEntry,
  ProviderUsageObserver,
} from "@/lib/ai/provider-model-history";
import {
  fetchOpenRouterGenerationMetadata,
  type OpenRouterModelMetadata,
} from "@/lib/api/openrouter-metadata";
import {
  getOpenRouterUpstreamInferenceCostFromUsageRaw,
  getProviderUsageRawModelCost,
  isPositiveFiniteNumber,
} from "@/lib/provider-usage-cost";
import { isProviderCallTag } from "@/lib/ai/provider-call-tag";
import { isInferenceRequestId } from "@/lib/api/inference-call-cost";
import { isValidTokenCount } from "@/lib/token-usage";
import type { UsageTracker } from "@/lib/usage-tracker";

/** One record per canceled call; a retransmission keeps the same identity. */
export const canceledCallCostEventUuid = (
  runId: string,
  generationId: string,
) =>
  uuidv5(
    `hackerai:agent-canceled-call-cost:v1:${runId}:${generationId}`,
    uuidv5.URL,
  );

/** Its own namespace, so an Inference ID never shares an OpenRouter identity. */
export const canceledInferenceCallCostEventUuid = (
  runId: string,
  requestId: string,
) =>
  uuidv5(
    `hackerai:agent-canceled-call-cost:inference:v1:${runId}:${requestId}`,
    uuidv5.URL,
  );

/** A pre-header Inference call, identified by the task ID it was sent with. */
export const canceledInferenceCallTagCostEventUuid = (
  runId: string,
  callTag: string,
) =>
  uuidv5(
    `hackerai:agent-canceled-call-cost:inference-call-tag:v1:${runId}:${callTag}`,
    uuidv5.URL,
  );

/** The exact provider record a delayed lookup may read for one call. */
export type CanceledCallTarget =
  | { generation_id: string }
  | { inference_request_id: string; inference_sent_at: string }
  | { inference_call_tag: string; inference_sent_at: string };

/** The one recovery identity a target has, shared by report and lookup. */
export const canceledCallRecoveryId = (
  runId: string,
  target: CanceledCallTarget,
) =>
  "generation_id" in target
    ? canceledCallCostEventUuid(runId, target.generation_id)
    : "inference_request_id" in target
      ? canceledInferenceCallCostEventUuid(runId, target.inference_request_id)
      : canceledInferenceCallTagCostEventUuid(runId, target.inference_call_tag);

type Receipt = Parameters<UsageTracker["accumulateStep"]>[0];
type Attempt = {
  entry: ProviderModelHistoryEntry;
  generationId?: string;
  inferenceRequestId?: string;
  callTag?: string;
  receipt?: Receipt;
  lookup?: Promise<number | undefined>;
  recoveryId?: string;
};

const RECOVERY_REQUEST_DRAIN_MS = 1_000;

export function providerCost(
  metadata: OpenRouterModelMetadata,
  raw?: Record<string, unknown>,
) {
  return getProviderUsageRawModelCost({
    cost: isPositiveFiniteNumber(raw?.cost)
      ? raw.cost
      : metadata.openrouter_charged_cost,
    is_byok: metadata.openrouter_is_byok ?? raw?.is_byok,
    cost_details: {
      upstream_inference_cost:
        metadata.openrouter_upstream_inference_cost ??
        getOpenRouterUpstreamInferenceCostFromUsageRaw(raw),
    },
  });
}

async function lookupCost(id: string) {
  const metadata = await fetchOpenRouterGenerationMetadata(id, {
    requireExactId: true,
    timeoutMs: 800,
  });
  return providerCost(metadata);
}

/**
 * A provider can finish before its tools return and the SDK emits onStepFinish.
 * Retain just that outstanding call. A new leg supersedes even a late callback
 * from the previous leg. Nothing here enters settlement or refund eligibility.
 *
 * OpenRouter can publish a canceled generation's record about a second after
 * the immediate lookup gives up. `requestRecovery` hands that exact generation
 * (or, for a direct Inference call, its exact request ID) to a delayed,
 * analytics-only lookup, once per call; the immediate report keeps the call
 * unknown, so the recovered amount is never counted in it. An unknown call
 * also reports the opaque tag sent with its final request, which provider
 * telemetry such as OpenRouter Broadcast can match without a generation ID.
 * Inference.net can bill a call canceled before response headers, so such a
 * call is looked up by that tag, which it keeps as the record's task ID. An
 * OpenRouter call without a generation ID has no authoritative record to
 * read: its early-cancel trace carries no cost, so it stays unknown.
 */
export function createAgentCancellationUsage(recovery?: {
  runId: string;
  requestRecovery: (target: CanceledCallTarget) => Promise<unknown>;
}) {
  let current: Attempt | undefined;
  let leg = 0;
  const recoveryRequests = new Set<Promise<unknown>>();
  function recover(attempt: Attempt, target: CanceledCallTarget) {
    if (!recovery || attempt.recoveryId) return attempt.recoveryId;
    attempt.recoveryId = canceledCallRecoveryId(recovery.runId, target);
    try {
      const request = recovery.requestRecovery(target).catch(() => undefined);
      recoveryRequests.add(request);
      void request.finally(() => recoveryRequests.delete(request));
    } catch {
      // Recovery is optional; the call stays unknown either way.
    }
    return attempt.recoveryId;
  }
  return {
    beginLeg() {
      const ownLeg = ++leg;
      current = undefined;
      return {
        observeUsage(
          entry: ProviderModelHistoryEntry,
        ): ProviderUsageObserver | undefined {
          if (ownLeg !== leg) return;
          const attempt: Attempt = { entry };
          current = attempt;
          const provider = entry.provider.split(".")[0];
          return {
            generation(id) {
              if (
                provider === "openrouter" &&
                /^gen-[a-zA-Z0-9_-]{1,200}$/.test(id)
              )
                attempt.generationId = id;
            },
            call(tag, state) {
              if (state === "sent") {
                attempt.callTag = isProviderCallTag(tag) ? tag : undefined;
                attempt.inferenceRequestId = undefined;
              } else if (attempt.callTag === tag) attempt.callTag = undefined;
            },
            inferenceRequest(id) {
              if (provider === "inference" && isInferenceRequestId(id))
                attempt.inferenceRequestId = id;
            },
            finish(usage, metadata) {
              const cost = providerCost(metadata, usage.raw);
              const input = usage.inputTokens.total;
              const output = usage.outputTokens.total;
              if (
                !cost &&
                !(isValidTokenCount(input) && input > 0) &&
                !(isValidTokenCount(output) && output > 0)
              )
                return;
              attempt.receipt = {
                inputTokens: input,
                outputTokens: output,
                inputTokenDetails: {
                  cacheReadTokens: usage.inputTokens.cacheRead,
                  cacheWriteTokens: usage.inputTokens.cacheWrite,
                },
                raw: { cost },
              };
            },
          };
        },
        stepRecorded() {
          if (ownLeg === leg) current = undefined;
        },
      };
    },
    async measure(tracker: UsageTracker, model: string, canceled: boolean) {
      const attempt = current;
      if (!canceled || !attempt || attempt.entry.outcome === "error")
        return tracker.measurementProperties(model);

      const provider = attempt.entry.provider.split(".")[0];
      try {
        // Snapshot both sides before yielding. A late SDK callback may add
        // the same step to the live tracker during the lookup.
        const observed = tracker.snapshotForSettlement();
        const receipt = attempt.receipt;
        let cost = receipt?.raw?.cost;
        let source = "provider_finish";
        if (
          !cost &&
          attempt.generationId &&
          attempt.entry.finish_reason !== "content-filter"
        ) {
          attempt.lookup ??= lookupCost(attempt.generationId).catch(
            () => undefined,
          );
          cost = await attempt.lookup;
          if (cost) source = "openrouter_generation";
        }
        if (receipt || cost) {
          observed.accumulateStep(
            { ...receipt, raw: { cost } },
            attempt.entry.configured,
          );
        }
        // Only a call absent from this report: a token receipt is already
        // counted as an estimate, so a recovered cost would count it twice.
        // A provider-returned ID is preferred over our tag; one target per
        // call, kept even if that ID arrives after this report.
        const unknown = !receipt && !cost;
        const inferenceTarget =
          provider === "inference" &&
          attempt.entry.finish_reason !== "content-filter"
            ? attempt.inferenceRequestId
              ? {
                  inference_request_id: attempt.inferenceRequestId,
                  inference_sent_at: attempt.entry.timestamp,
                }
              : attempt.callTag && {
                  inference_call_tag: attempt.callTag,
                  inference_sent_at: attempt.entry.timestamp,
                }
            : undefined;
        const recoveryId =
          unknown &&
          (attempt.generationId
            ? attempt.lookup !== undefined &&
              recover(attempt, { generation_id: attempt.generationId })
            : inferenceTarget && recover(attempt, inferenceTarget));
        return {
          ...observed.measurementProperties(model),
          usage_canceled_call_source: unknown ? "unknown" : source,
          usage_canceled_call_provider_cost_dollars: cost ?? null,
          ...(unknown && {
            // Our adapter's provider family, e.g. openrouter or inference.
            usage_canceled_call_provider: provider,
            ...(attempt.callTag && {
              usage_canceled_call_correlation_id: attempt.callTag,
            }),
          }),
          ...(recoveryId && {
            usage_canceled_call_recovery_id: recoveryId,
            usage_canceled_call_cost_recovery_requested: true,
          }),
        };
      } catch {
        return tracker.measurementProperties(model);
      }
    },
    /** Bounded wait for recovery requests to be accepted before the worker exits. */
    async drainRecoveryRequests() {
      if (!recoveryRequests.size) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all(recoveryRequests),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, RECOVERY_REQUEST_DRAIN_MS);
        }),
      ]);
      clearTimeout(timer);
    },
  };
}
