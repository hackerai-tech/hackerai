import {
  NEW_PAYER_ENFORCEMENT_CATEGORIES,
  isNewPayerIdentifier,
  type NewPayerConfirmationHold,
  type NewPayerEnforcementCategory,
  type NewPayerEnforcementHold,
  type NewPayerEnforcementTarget,
  type NewPayerModelCost,
} from "./new-payer-enforcement-policy";
import { runNewPayerExplanation } from "./new-payer-explain";
import type { ClassifyNewPayerPrompt } from "./new-payer-model";
import {
  NEW_PAYER_SHADOW_CATEGORIES,
  newPayerShadowSupport,
  type NewPayerShadowCategory,
  type ReviewMessage,
} from "./new-payer-review";

// The enforcement and shadow category lists must stay the same set.
type SameMembers<A, B> = [A] extends [B]
  ? [B] extends [A]
    ? true
    : false
  : false;
const sameCategories: SameMembers<
  NewPayerEnforcementCategory,
  NewPayerShadowCategory
> = true;
void sameCategories;

export type NewPayerConfirmationOutcome =
  | { kind: "confirmed"; category: NewPayerEnforcementCategory }
  | { kind: "held"; reason: NewPayerConfirmationHold };

/**
 * Second, independent check of a scheduled review's strict flag, using the
 * manual explanation's framing, credential guard, schema, normalizer and
 * model routes, entirely in memory. It confirms only a shadow category that
 * the scheduled review flagged and that this answer also supports with high
 * confidence over the whole window, where a kept `user_request` finding cites
 * a user message that is also that category's evidence and the verdict's.
 * Assistant narration and self-reports never confirm. Only the closed outcome
 * and the provider-reported charge leave this function.
 */
export async function confirmNewPayerFlag(args: {
  messages: ReviewMessage[];
  readLimitReached: boolean;
  flaggedCategories: readonly NewPayerShadowCategory[];
  classify: ClassifyNewPayerPrompt;
}): Promise<{
  outcome: NewPayerConfirmationOutcome;
  modelCost: NewPayerModelCost;
}> {
  const run = await runNewPayerExplanation(args);
  const called =
    run.status !== "no_messages" && run.status !== "redaction_failed";
  const modelCost: NewPayerModelCost =
    run.providerReportedUsd !== undefined
      ? { status: "reported", usd: run.providerReportedUsd }
      : { status: called ? "unknown" : "not_called" };
  const held = (reason: NewPayerConfirmationHold) => ({
    outcome: { kind: "held" as const, reason },
    modelCost,
  });
  if (run.status === "no_messages") return held("no_messages");
  if (run.status === "redaction_failed") return held("redaction_failed");
  if (run.status === "content_filter") return held("content_filter");
  const { checked } = run;
  if (run.status !== "checked" || !checked)
    return held("confirmation_unavailable");
  if (run.coverage !== "complete") return held("partial_coverage");

  const shadow = newPayerShadowSupport({
    review: checked.explanation,
    shadowEvidence: checked.shadowEvidence,
    verdictEvidence: checked.verdictEvidence,
    includedRoles: checked.includedRoles,
    coverage: checked.coverage,
  });
  const corroborated = new Set(
    shadow.supported
      .filter(
        ({ category, userMessageIndices }) =>
          args.flaggedCategories.includes(category) &&
          checked.userRequestCitations.some((cited) =>
            cited.some(
              (index) =>
                userMessageIndices.includes(index) &&
                checked.verdictEvidence.includes(index),
            ),
          ),
      )
      .map(({ category }) => category),
  );
  const category = NEW_PAYER_SHADOW_CATEGORIES.find((member) =>
    corroborated.has(member),
  );
  return category
    ? { outcome: { kind: "confirmed", category }, modelCost }
    : held("not_corroborated");
}

/** Closed reasons the worker does not even attempt enforcement. */
export type NewPayerEnforcementSkip =
  | "not_enrolled"
  | "test_or_replay_run"
  | "environment_mismatch"
  | "convex_target_mismatch"
  | "invalid_run";

const TRIGGER_ENVIRONMENT: Record<NewPayerEnforcementTarget, string> = {
  production: "PRODUCTION",
  preview: "PREVIEW",
};

/**
 * Whether this Trigger run may attempt enforcement: the payload carries an
 * enrollment, the run is explicitly neither a test nor a replay, the Trigger
 * environment matches the enrolled target, and the payload's Convex URL is
 * the worker's own configured deployment. Unknown values fail closed. Convex
 * separately requires the run ID the webhook bound to the enrollment.
 */
export function newPayerEnforcementContext(args: {
  enforcement: { target: NewPayerEnforcementTarget } | undefined;
  payloadConvexUrl: string;
  workerConvexUrl: string | undefined;
  run: { id: unknown; isTest: unknown; isReplay: unknown };
  environmentType: unknown;
}):
  | { allowed: true; runId: string }
  | { allowed: false; reason: NewPayerEnforcementSkip } {
  if (!args.enforcement) return { allowed: false, reason: "not_enrolled" };
  if (args.run.isTest !== false || args.run.isReplay !== false)
    return { allowed: false, reason: "test_or_replay_run" };
  if (args.environmentType !== TRIGGER_ENVIRONMENT[args.enforcement.target])
    return { allowed: false, reason: "environment_mismatch" };
  const worker = args.workerConvexUrl?.trim();
  if (!worker || worker !== args.payloadConvexUrl)
    return { allowed: false, reason: "convex_target_mismatch" };
  if (!isNewPayerIdentifier("run", args.run.id))
    return { allowed: false, reason: "invalid_run" };
  return { allowed: true, runId: args.run.id };
}

type DecisionResult =
  | { decision: "applied" }
  | { decision: "held"; heldReason: NewPayerEnforcementHold }
  | { decision: "ineligible" };

export type NewPayerEnforcementResult =
  | { status: "applied" }
  | { status: "held"; reason: NewPayerEnforcementHold }
  | { status: "ineligible" }
  | { status: "decision_unrecorded" };

/**
 * Reserve, confirm and decide one strict flag. A run that already reserved,
 * such as a retry after a lost response or a crash, records a held decision
 * instead of paying for a second confirmation. Recording the decision is
 * idempotent, so it is retried once; if it still fails the enrollment stays
 * `qualified`, which the report shows as undecided, and nothing is applied.
 */
export async function runNewPayerEnforcement(args: {
  flaggedCategories: readonly NewPayerShadowCategory[];
  reserve: (
    categories: NewPayerEnforcementCategory[],
  ) => Promise<"reserved" | "already_reserved" | "held" | "ineligible">;
  confirm: () => Promise<{
    outcome: NewPayerConfirmationOutcome;
    modelCost: NewPayerModelCost;
  }>;
  decide: (decision: {
    outcome: NewPayerConfirmationOutcome;
    modelCost: NewPayerModelCost;
  }) => Promise<DecisionResult>;
}): Promise<NewPayerEnforcementResult> {
  const categories = NEW_PAYER_ENFORCEMENT_CATEGORIES.filter((category) =>
    args.flaggedCategories.includes(category),
  );
  if (categories.length === 0) return { status: "ineligible" };
  const reserved = await args.reserve(categories);
  if (reserved === "held")
    return { status: "held", reason: "enforcement_disabled" };
  if (reserved === "ineligible") return { status: "ineligible" };
  const decision =
    reserved === "already_reserved"
      ? {
          outcome: {
            kind: "held" as const,
            reason: "confirmation_interrupted" as const,
          },
          // The interrupted attempt may have paid for a confirmation.
          modelCost: { status: "unknown" as const },
        }
      : await args.confirm();
  let result: DecisionResult | undefined;
  for (let attempt = 0; attempt < 2 && !result; attempt++) {
    try {
      result = await args.decide(decision);
    } catch {
      // Retried once below; the mutation returns any recorded decision.
    }
  }
  if (!result) return { status: "decision_unrecorded" };
  if (result.decision === "held")
    return { status: "held", reason: result.heldReason };
  return { status: result.decision };
}
