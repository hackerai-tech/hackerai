import type { PostHog } from "posthog-node";
import {
  providerCost,
  canceledCallCostEventUuid,
} from "@/lib/analytics/agent-cancellation-usage";
import { fetchOpenRouterGenerationMetadata } from "@/lib/api/openrouter-metadata";

/** Trusted fields from the canceled run's worker; never user content. */
export type CanceledCallCostRecovery = {
  trigger_run_id: string;
  generation_id: string;
  user_id: string;
  chat_id: string;
  subscription: string;
  endpoint: string;
};

const RUN_ID = /^run_[A-Za-z0-9]{1,64}$/;
const GENERATION_ID = /^gen-[a-zA-Z0-9_-]{1,200}$/;

export const isCanceledCallCostRecovery = (
  value: Partial<CanceledCallCostRecovery> | undefined,
): value is CanceledCallCostRecovery =>
  typeof value?.trigger_run_id === "string" &&
  RUN_ID.test(value.trigger_run_id) &&
  typeof value.generation_id === "string" &&
  GENERATION_ID.test(value.generation_id) &&
  [value.user_id, value.chat_id, value.subscription, value.endpoint].every(
    (field) => typeof field === "string" && field.length > 0,
  );

export class CanceledCallCostPending extends Error {
  constructor() {
    super("Canceled call generation record unavailable");
    this.name = "CanceledCallCostPending";
  }
}

/**
 * Look up the exact generation a canceled run reported as unknown and record
 * its provider cost once. Only pair this observation with an unknown
 * measurement carrying the same recovery ID. A late step can already be
 * included in a different report for this run. Analytics only: never billing.
 *
 * Throws CanceledCallCostPending while the record is missing and retries
 * remain; the last attempt records the miss instead.
 */
export async function collectCanceledCallCost(
  payload: CanceledCallCostRecovery,
  {
    posthog,
    attempt,
    finalAttempt,
    requestedAt,
  }: {
    posthog: PostHog | null;
    attempt: number;
    finalAttempt: boolean;
    requestedAt: Date;
  },
): Promise<"recovered" | "recorded_without_cost" | "unavailable"> {
  const id = payload.generation_id;
  const metadata = await fetchOpenRouterGenerationMetadata(id, {
    requireExactId: true,
    timeoutMs: 2_500,
  }).catch(() => undefined);
  const found = metadata?.openrouter_generation_id === id;
  const cost = metadata && found ? providerCost(metadata) : undefined;
  if (!found && !finalAttempt) throw new CanceledCallCostPending();
  const outcome = cost
    ? "recovered"
    : found
      ? "recorded_without_cost"
      : "unavailable";
  const recoveryId = canceledCallCostEventUuid(payload.trigger_run_id, id);
  posthog?.capture({
    distinctId: payload.user_id,
    uuid: recoveryId,
    timestamp: requestedAt,
    event: "hackerai-usage_canceled_call_cost",
    properties: {
      recovery_version: 1,
      trigger_run_id: payload.trigger_run_id,
      chat_id: payload.chat_id,
      subscription: payload.subscription,
      subscription_tier: payload.subscription,
      endpoint: payload.endpoint,
      recovery_outcome: outcome,
      recovery_attempt: attempt,
      canceled_call_provider_cost_dollars: cost ?? null,
      usage_canceled_call_recovery_id: recoveryId,
      $process_person_profile: false,
    },
  });
  return outcome;
}
