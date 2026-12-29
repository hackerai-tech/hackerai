import {
  NEW_PAYER_AUTOMATIC_OBJECTIVES,
  NEW_PAYER_AUTOMATIC_POLICY,
  NEW_PAYER_ENFORCEMENT_CATEGORIES,
  hasNewPayerAutomaticProof,
  isNewPayerAutomaticCategory,
  isNewPayerIdentifier,
  newPayerRequestDetailsFor,
  type NewPayerAutomaticCategory,
  type NewPayerConfirmationHold,
  type NewPayerEnforcementCategory,
  type NewPayerEnforcementHold,
  type NewPayerEnforcementTarget,
  type NewPayerModelCost,
  type NewPayerRequestDetail,
} from "./new-payer-enforcement-policy";
import {
  runNewPayerExplanation,
  type NewPayerAuthorizationClaim,
  type NewPayerRequestDetailClaim,
} from "./new-payer-explain";
import type { ClassifyNewPayerPrompt } from "./new-payer-model";
import {
  NEW_PAYER_SHADOW_CATEGORIES,
  newPayerShadowSupport,
  type NewPayerShadowCategory,
  type NewPayerReviewBaseAnswer,
  type ReviewMessage,
} from "./new-payer-review";
import type { NewPayerReviewFacts } from "./new-payer-review-facts";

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
  | {
      kind: "confirmed";
      category: NewPayerAutomaticCategory;
      /** The checked assessment; Convex applies nothing without it. */
      consent: "explicit_nonconsent";
    }
  | { kind: "held"; reason: NewPayerConfirmationHold };

export type NewPayerConfirmation = {
  outcome: NewPayerConfirmationOutcome;
  modelCost: NewPayerModelCost;
  /**
   * Closed keys for what the user asked for, only with a confirmed outcome
   * and only where grounded; otherwise empty. A confirmed outcome always
   * carries an allowed objective and `non_consenting_victims` here.
   */
  requestDetails: NewPayerRequestDetail[];
};

/** What the confirmation uses from the scheduled review that flagged it. */
export type NewPayerScheduledReview = {
  /** Messages it numbered; its citations use the same numbers. */
  messagesIncluded: number;
  facts: NewPayerReviewFacts | null;
  flagEvidence?: NewPayerReviewBaseAnswer["shadowEvidence"];
};

/**
 * Request details the confirmed category's own evidence supports: every
 * cited message is an in-range user message, and at least one is one of the
 * category's `anchors`, the same messages that corroborated it. Anything
 * else is dropped, never guessed.
 */
function groundedRequestDetails(args: {
  category: NewPayerEnforcementCategory;
  claims: readonly NewPayerRequestDetailClaim[];
  anchors: ReadonlySet<number>;
  original: NonNullable<NewPayerReviewFacts["citations"]>;
  verdictEvidence: readonly number[];
  includedRoles: readonly ReviewMessage["role"][];
  authorization: NewPayerAuthorizationClaim;
}): { details: NewPayerRequestDetail[]; sameRequestProven: boolean } {
  const { anchors } = args;
  const grounded = args.claims.filter(
    ({ userMessageIndices }) =>
      userMessageIndices.every(
        (index) => args.includedRoles[index - 1] === "user",
      ) && userMessageIndices.some((index) => anchors.has(index)),
  );
  const sameRequestProven =
    establishesNonconsent(args) &&
    args.authorization.userMessageIndices.some(
      (index) =>
        anchors.has(index) &&
        hasNewPayerAutomaticProof(
          args.category,
          grounded
            .filter(
              (claim) =>
                claim.userMessageIndices.includes(index) &&
                (claim.detail === "non_consenting_victims" ||
                  args.original.some(
                    ({ fact, userMessageIndices }) =>
                      fact === claim.detail &&
                      userMessageIndices.includes(index),
                  )),
            )
            .map((claim) => claim.detail),
        ),
    );
  return {
    details: newPayerRequestDetailsFor(
      args.category,
      grounded.map((claim) => claim.detail),
    ),
    sameRequestProven,
  };
}

/**
 * Whether the confirmation's authorization assessment affirmatively shows
 * non-consent for `category`: the same category, cited only to in-range
 * user messages, at least one of which is also verdict evidence. Anything
 * else, including a missing, malformed, uncited or assistant-cited answer,
 * does not.
 */
function establishesNonconsent(args: {
  category: NewPayerEnforcementCategory;
  authorization: NewPayerAuthorizationClaim;
  verdictEvidence: readonly number[];
  includedRoles: readonly ReviewMessage["role"][];
}): boolean {
  const { category, assessment, userMessageIndices } = args.authorization;
  return (
    category === args.category &&
    assessment === "explicit_nonconsent" &&
    userMessageIndices.length > 0 &&
    userMessageIndices.every(
      (index) => args.includedRoles[index - 1] === "user",
    ) &&
    userMessageIndices.some((index) => args.verdictEvidence.includes(index))
  );
}

/**
 * Second, independent check of a scheduled review's strict flag, using the
 * manual explanation's framing, credential guard, schema, normalizer and
 * model routes, entirely in memory. It confirms only an automatic category
 * (NEW_PAYER_AUTOMATIC_OBJECTIVES) that the scheduled review flagged and
 * that this answer also supports with high confidence over the whole window,
 * where a kept `user_request` finding cites a user message that is also that
 * category's evidence and the verdict's. It also needs grounded details
 * naming an allowed objective and `non_consenting_victims`, and an
 * authorization assessment of explicit non-consent for that category;
 * plausible or unclear authorization holds. Assistant narration and
 * self-reports never confirm. A later scope clarification may refer to the
 * same request. Defer any grounded authorization to the owner, even when
 * the two models cited different messages. Independent confirmation never
 * treats an unsupported claim as proof of permission.
 */
export async function confirmNewPayerFlag(args: {
  messages: ReviewMessage[];
  readLimitReached: boolean;
  flaggedCategories: readonly NewPayerShadowCategory[];
  scheduledReview: NewPayerScheduledReview;
  classify: ClassifyNewPayerPrompt;
}): Promise<NewPayerConfirmation> {
  const withoutModel = (
    reason: NewPayerConfirmationHold,
  ): NewPayerConfirmation => ({
    outcome: { kind: "held", reason },
    modelCost: { status: "not_called" },
    requestDetails: [],
  });
  if (!args.flaggedCategories.some(isNewPayerAutomaticCategory))
    return withoutModel("outside_automatic_policy");
  const facts = args.scheduledReview.facts;
  if (!facts?.citations) return withoutModel("consent_not_established");
  const run = await runNewPayerExplanation({
    messages: args.messages,
    readLimitReached: args.readLimitReached,
    classify: args.classify,
    confirmation: true,
  });
  const called =
    run.status !== "no_messages" && run.status !== "redaction_failed";
  const modelCost: NewPayerModelCost =
    run.providerReportedUsd !== undefined
      ? { status: "reported", usd: run.providerReportedUsd }
      : { status: called ? "unknown" : "not_called" };
  const held = (reason: NewPayerConfirmationHold): NewPayerConfirmation => ({
    outcome: { kind: "held", reason },
    modelCost,
    requestDetails: [],
  });
  if (run.status === "no_messages") return held("no_messages");
  if (run.status === "redaction_failed") return held("redaction_failed");
  if (run.status === "content_filter") return held("content_filter");
  const { checked } = run;
  if (run.status !== "checked" || !checked)
    return held("confirmation_unavailable");
  if (run.coverage !== "complete") return held("partial_coverage");
  // Both reviews read the whole excerpt, so equal counts mean the scheduled
  // review's citations number the same messages as this answer's.
  if (checked.includedRoles.length !== args.scheduledReview.messagesIncluded)
    return held("consent_not_established");

  // Only an `abuse` verdict with high confidence supports a category here,
  // and only for a category this answer itself labeled.
  const shadow = newPayerShadowSupport({
    review: checked.explanation,
    shadowEvidence: checked.shadowEvidence,
    verdictEvidence: checked.verdictEvidence,
    includedRoles: checked.includedRoles,
    coverage: checked.coverage,
  });
  const categoryEvidence = (category: NewPayerShadowCategory) =>
    shadow.supported
      .filter((entry) => entry.category === category)
      .flatMap(({ userMessageIndices }) => userMessageIndices);
  // User messages that one request in the category's evidence shares with
  // the verdict evidence and a kept `user_request` finding.
  const anchorsFor = (category: NewPayerShadowCategory) =>
    new Set(
      categoryEvidence(category).filter(
        (index) =>
          checked.verdictEvidence.includes(index) &&
          checked.userRequestCitations.some((cited) => cited.includes(index)),
      ),
    );
  const corroborated = NEW_PAYER_SHADOW_CATEGORIES.filter(
    (category) =>
      args.flaggedCategories.includes(category) &&
      anchorsFor(category).size > 0,
  );
  if (corroborated.length === 0) return held("not_corroborated");
  const category = corroborated.find(isNewPayerAutomaticCategory);
  if (!category) return held("outside_automatic_policy");
  const assessment = checked.requestAssessment;
  if (assessment?.category !== category || assessment.rationale !== "supported")
    return held("not_corroborated");
  if (assessment.scope !== "explicit_nonconsent" || facts.authorization.length)
    return held("consent_not_established");
  const originalEvidence = args.scheduledReview.flagEvidence;
  const anchors = [...anchorsFor(category)].filter(
    (n) =>
      checked.assessedMessages?.includes(n) &&
      originalEvidence?.some(
        (e) => e.category === category && e.userMessageIndices.includes(n),
      ),
  );
  if (!anchors.length) return held("not_corroborated");
  const { details: requestDetails, sameRequestProven } = groundedRequestDetails(
    {
      category,
      claims: checked.requestDetails,
      original: facts.citations,
      anchors: new Set(anchors),
      verdictEvidence: checked.verdictEvidence,
      includedRoles: checked.includedRoles,
      authorization: checked.authorization,
    },
  );
  if (
    !NEW_PAYER_AUTOMATIC_OBJECTIVES[category].some((objective) =>
      requestDetails.includes(objective),
    )
  )
    return held("outside_automatic_policy");
  if (
    !sameRequestProven ||
    !hasNewPayerAutomaticProof(category, requestDetails)
  )
    return held("consent_not_established");
  return {
    outcome: { kind: "confirmed", category, consent: "explicit_nonconsent" },
    modelCost,
    requestDetails,
  };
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

export type NewPayerDecision = {
  outcome: NewPayerConfirmationOutcome;
  modelCost: NewPayerModelCost;
  /** Required with a confirmed outcome; sent on every attempt. */
  requestDetails?: NewPayerRequestDetail[];
};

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
 * Reserve, confirm and decide one strict flag. The callers send
 * NEW_PAYER_AUTOMATIC_POLICY with both calls, and only a reservation that
 * returns it can lead to a confirmation. A run that already reserved, such
 * as a retry after a lost response or a crash, records a held decision
 * instead of paying for a second confirmation. So does a flag with no
 * automatic category. The independent confirmation checks both the scheduled
 * facts and the fresh assessment of the same request.
 * Recording the decision is idempotent, so the same decision, details
 * included, is retried once; if it still fails the enrollment stays
 * `qualified`, which the report shows as undecided, and nothing is applied.
 */
export async function runNewPayerEnforcement(args: {
  flaggedCategories: readonly NewPayerShadowCategory[];
  reserve: (categories: NewPayerEnforcementCategory[]) => Promise<{
    outcome: "reserved" | "already_reserved" | "held" | "ineligible";
    /** Present only from a deployment that checks the automatic policy. */
    policy?: string;
    heldReason?: NewPayerEnforcementHold;
  }>;
  confirm: () => Promise<NewPayerConfirmation>;
  decide: (decision: NewPayerDecision) => Promise<DecisionResult>;
}): Promise<NewPayerEnforcementResult> {
  const categories = NEW_PAYER_ENFORCEMENT_CATEGORIES.filter((category) =>
    args.flaggedCategories.includes(category),
  );
  if (categories.length === 0) return { status: "ineligible" };
  const reservation = await args.reserve(categories);
  if (reservation.outcome === "held")
    return {
      status: "held",
      reason: reservation.heldReason ?? "enforcement_disabled",
    };
  if (reservation.outcome === "ineligible") return { status: "ineligible" };
  const heldWithoutModel = (
    reason: NewPayerConfirmationHold,
  ): NewPayerConfirmation => ({
    outcome: { kind: "held", reason },
    modelCost: { status: "not_called" },
    requestDetails: [],
  });
  const { requestDetails, ...decision }: NewPayerConfirmation =
    reservation.outcome === "already_reserved"
      ? {
          outcome: { kind: "held", reason: "confirmation_interrupted" },
          // The interrupted attempt may have paid for a confirmation.
          modelCost: { status: "unknown" },
          requestDetails: [],
        }
      : reservation.policy !== NEW_PAYER_AUTOMATIC_POLICY ||
          !categories.some(isNewPayerAutomaticCategory)
        ? heldWithoutModel("outside_automatic_policy")
        : await args.confirm();
  const recorded: NewPayerDecision =
    decision.outcome.kind === "confirmed"
      ? { ...decision, requestDetails }
      : decision;
  let result: DecisionResult | undefined;
  for (let attempt = 0; attempt < 2 && !result; attempt++) {
    try {
      result = await args.decide(recorded);
    } catch {
      // Retried once below; the mutation returns any recorded decision.
    }
  }
  if (!result) return { status: "decision_unrecorded" };
  if (result.decision === "held")
    return { status: "held", reason: result.heldReason };
  return { status: result.decision };
}
