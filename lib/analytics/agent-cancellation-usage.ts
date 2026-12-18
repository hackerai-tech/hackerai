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

type Receipt = Parameters<UsageTracker["accumulateStep"]>[0];
type Attempt = {
  entry: ProviderModelHistoryEntry;
  generationId?: string;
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
 * to a delayed, analytics-only lookup, once per call; the immediate report keeps
 * the call unknown, so the recovered amount is never counted in it.
 */
export function createAgentCancellationUsage(recovery?: {
  runId: string;
  requestRecovery: (generationId: string) => Promise<unknown>;
}) {
  let current: Attempt | undefined;
  let leg = 0;
  const recoveryRequests = new Set<Promise<unknown>>();
  function recover(attempt: Attempt, generationId: string) {
    if (!recovery || attempt.recoveryId) return attempt.recoveryId;
    attempt.recoveryId = canceledCallCostEventUuid(
      recovery.runId,
      generationId,
    );
    try {
      const request = recovery
        .requestRecovery(generationId)
        .catch(() => undefined);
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
          return {
            generation(id) {
              if (
                entry.provider.split(".")[0] === "openrouter" &&
                /^gen-[a-zA-Z0-9_-]{1,200}$/.test(id)
              )
                attempt.generationId = id;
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
        const recoveryId =
          !receipt &&
          !cost &&
          attempt.lookup !== undefined &&
          attempt.generationId &&
          recover(attempt, attempt.generationId);
        return {
          ...observed.measurementProperties(model),
          usage_canceled_call_source: receipt || cost ? source : "unknown",
          usage_canceled_call_provider_cost_dollars: cost ?? null,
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
