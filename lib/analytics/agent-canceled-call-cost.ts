import type { PostHog } from "posthog-node";
import {
  providerCost,
  canceledCallCostEventUuid,
  canceledInferenceCallCostEventUuid,
  type CanceledCallTarget,
} from "@/lib/analytics/agent-cancellation-usage";
import {
  fetchInferenceCallCost,
  isInferenceRequestId,
} from "@/lib/api/inference-call-cost";
import { fetchOpenRouterGenerationMetadata } from "@/lib/api/openrouter-metadata";

/** Trusted fields from the canceled run's worker; never user content. */
export type CanceledCallCostRecovery = {
  trigger_run_id: string;
  user_id: string;
  chat_id: string;
  subscription: string;
  endpoint: string;
} & CanceledCallTarget;

const RUN_ID = /^run_[A-Za-z0-9]{1,64}$/;
const GENERATION_ID = /^gen-[a-zA-Z0-9_-]{1,200}$/;
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

type Untrusted = Partial<
  Record<
    | keyof CanceledCallCostRecovery
    | "generation_id"
    | "inference_request_id"
    | "inference_sent_at",
    unknown
  >
>;

/** Exactly one provider target: an ID is never read as another provider's. */
const isTarget = (value: Untrusted) =>
  "generation_id" in value
    ? !("inference_request_id" in value) &&
      !("inference_sent_at" in value) &&
      typeof value.generation_id === "string" &&
      GENERATION_ID.test(value.generation_id)
    : isInferenceRequestId(value.inference_request_id) &&
      typeof value.inference_sent_at === "string" &&
      ISO_TIMESTAMP.test(value.inference_sent_at) &&
      Number.isFinite(Date.parse(value.inference_sent_at));

export const isCanceledCallCostRecovery = (
  value: Untrusted | null | undefined,
): value is CanceledCallCostRecovery =>
  value != null &&
  typeof value.trigger_run_id === "string" &&
  RUN_ID.test(value.trigger_run_id) &&
  isTarget(value) &&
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
 * Look up the exact generation (or direct Inference request) a canceled run
 * reported as unknown and record its provider cost once. Only pair this
 * observation with an unknown measurement carrying the same recovery ID.
 * A late step can already be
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
  let found: boolean;
  let cost: number | undefined;
  let recoveryId: string;
  if ("generation_id" in payload) {
    const id = payload.generation_id;
    const metadata = await fetchOpenRouterGenerationMetadata(id, {
      requireExactId: true,
      timeoutMs: 2_500,
    }).catch(() => undefined);
    found = metadata?.openrouter_generation_id === id;
    cost = metadata && found ? providerCost(metadata) : undefined;
    if (!found && !finalAttempt) throw new CanceledCallCostPending();
    recoveryId = canceledCallCostEventUuid(payload.trigger_run_id, id);
  } else {
    const id = payload.inference_request_id;
    const record = await fetchInferenceCallCost(
      id,
      Date.parse(payload.inference_sent_at),
    );
    if (record.status === "missing" && !finalAttempt)
      throw new CanceledCallCostPending();
    found = record.status === "found";
    cost = record.status === "found" ? record.cost : undefined;
    recoveryId = canceledInferenceCallCostEventUuid(payload.trigger_run_id, id);
  }
  const outcome = cost
    ? "recovered"
    : found
      ? "recorded_without_cost"
      : "unavailable";
  posthog?.capture({
    distinctId: payload.user_id,
    uuid: recoveryId,
    timestamp: requestedAt,
    event: "hackerai-usage_canceled_call_cost",
    properties: {
      recovery_version: 1,
      recovery_source:
        "generation_id" in payload
          ? "openrouter_generation"
          : "inference_request",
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
