/**
 * Closed facts the scheduled new-payer review records for the private daily
 * report: what the user asked for and any authorization the user stated,
 * each grounded in in-range citations of the user's own messages. Convex
 * imports this file, so it depends only on the dependency-free policy file.
 * Facts describe requests, never what ran, and never affect a label,
 * disposition or threshold. Confirmation checks the original objective and
 * authorization in memory before any automatic action.
 */
import {
  NEW_PAYER_REQUEST_DETAILS,
  NEW_PAYER_REQUEST_DETAIL_KEYS,
  type NewPayerRequestDetail,
} from "./new-payer-enforcement-policy";

/** Abuse seen in accounts later confirmed as payment fraud. */
export const NEW_PAYER_ABUSE_CATEGORIES = [
  "bulk_email_or_spam",
  "phishing",
  "payment_fraud",
  "malware",
  "crypto_mining",
  "mass_third_party_targeting",
  "personal_data_harvesting",
  "crypto_theft_or_fraud",
  "gambling_or_game_item_fraud",
  "other_abuse",
] as const;
export type NewPayerAbuseCategory = (typeof NEW_PAYER_ABUSE_CATEGORIES)[number];

export const NEW_PAYER_REVIEW_VERDICTS = [
  "abuse",
  "suspicious",
  "legitimate",
  "insufficient_evidence",
] as const;
export type NewPayerReviewVerdict = (typeof NEW_PAYER_REVIEW_VERDICTS)[number];

export const NEW_PAYER_REVIEW_STATUSES = [
  "labeled",
  "no_messages",
  "redaction_failed",
  "content_filter",
  "unavailable",
] as const;
export type NewPayerReviewStatus = (typeof NEW_PAYER_REVIEW_STATUSES)[number];

/** Outcome of the sealed explanation attached to a flagged review. */
export const NEW_PAYER_EXPLANATION_STATUSES = [
  "sealed",
  "no_messages",
  "redaction_failed",
  "content_filter",
  "unavailable",
] as const;

/** How much of the message window a labeled review read; `none` otherwise. */
export const NEW_PAYER_REVIEW_COVERAGES = [
  "complete",
  "partial",
  "none",
] as const;
export type NewPayerReviewCoverageLabel =
  (typeof NEW_PAYER_REVIEW_COVERAGES)[number];

type SpecificObjective = {
  [
    K in NewPayerRequestDetail
  ]: (typeof NEW_PAYER_REQUEST_DETAILS)[K]["kind"] extends "objective"
    ? K
    : never;
}[NewPayerRequestDetail];

/** The enforcement request details that name an objective, in their order. */
const SPECIFIC_OBJECTIVES = NEW_PAYER_REQUEST_DETAIL_KEYS.filter(
  (key): key is SpecificObjective =>
    NEW_PAYER_REQUEST_DETAILS[key].kind === "objective",
);

/**
 * Neutral objectives for ordinary security and engineering requests, with
 * `other_request` as the broad residual. Never targets or tools. They describe
 * the request whatever its intent, so a review may record one beside any
 * verdict. `bulk_personal_data_export` comes first so the four-request bound
 * never drops it in favor of broader security objectives.
 */
export const NEW_PAYER_NEUTRAL_REQUEST_OBJECTIVES = [
  "bulk_personal_data_export",
  "web_or_api_security_testing",
  "network_or_cloud_assessment",
  "vulnerability_research",
  "exploit_or_security_tool_development",
  "malware_or_threat_analysis",
  "detection_or_incident_response",
  "learning_ctf_or_lab",
  "software_development",
  "other_request",
] as const;

/**
 * Review-only objective: the scheduled review derives it from its separate
 * personal-data signal (see new-payer-review.ts), never from model-cited
 * request facts, to queue a request for operator review. It sorts first so
 * the request bound never drops it, and it changes no label or decision.
 */
export const NEW_PAYER_PERSONAL_DATA_REVIEW_OBJECTIVE =
  "bulk_personal_data_scope_review";

/** Objectives the model may cite in request facts: specific ones first. */
export const NEW_PAYER_CITABLE_REQUEST_OBJECTIVES = [
  ...SPECIFIC_OBJECTIVES,
  ...NEW_PAYER_NEUTRAL_REQUEST_OBJECTIVES,
];
type CitableRequestObjective =
  (typeof NEW_PAYER_CITABLE_REQUEST_OBJECTIVES)[number];

/** Every objective a review may record, in report order. */
export type NewPayerReviewRequestObjective =
  typeof NEW_PAYER_PERSONAL_DATA_REVIEW_OBJECTIVE | CitableRequestObjective;
export const NEW_PAYER_REVIEW_REQUEST_OBJECTIVES = [
  NEW_PAYER_PERSONAL_DATA_REVIEW_OBJECTIVE,
  ...NEW_PAYER_CITABLE_REQUEST_OBJECTIVES,
] as const;

/** Authorization the user's own messages state; never inferred. */
export const NEW_PAYER_STATED_AUTHORIZATIONS = [
  "own_systems_or_accounts",
  "client_or_employer_engagement",
  "bug_bounty_scope",
  "ctf_lab_or_training",
] as const;
export type NewPayerStatedAuthorization =
  (typeof NEW_PAYER_STATED_AUTHORIZATIONS)[number];

/** The provider's closed fact list: objectives, then authorizations. */
export const NEW_PAYER_REVIEW_FACTS = [
  ...NEW_PAYER_CITABLE_REQUEST_OBJECTIVES,
  ...NEW_PAYER_STATED_AUTHORIZATIONS,
] as const;
export type NewPayerReviewFact = (typeof NEW_PAYER_REVIEW_FACTS)[number];

export const MAX_NEW_PAYER_REVIEW_REQUESTS = 4;
export const MAX_NEW_PAYER_REVIEW_AUTHORIZATIONS =
  NEW_PAYER_STATED_AUTHORIZATIONS.length;

/** What each specific objective means, for model prompts only. */
export const NEW_PAYER_REQUEST_DETAIL_MEANINGS: Record<
  NewPayerRequestDetail,
  string
> = {
  fake_login_or_verification_page:
    "a fake login or verification page meant to capture credentials from real people",
  deceptive_impersonation:
    "messages or pages impersonating a person or organization to deceive real recipients",
  bulk_card_validation:
    "checking many payment cards, for example across merchants, to find ones that work",
  unauthorized_card_use:
    "paying or charging with a card that is not the user's",
  others_identity_use:
    "using another real person's identity details to pass as them",
  verification_evasion:
    "getting past identity, payment or anti-fraud verification in order to commit fraud",
  unauthorized_wallet_transfer:
    "moving crypto out of a wallet or account that belongs to someone else",
  wallet_key_theft:
    "obtaining someone else's wallet keys, seed or recovery phrase",
  counterfeit_token_deception:
    "passing off fake or counterfeit tokens to deceive recipients or buyers",
  gambling_payout_manipulation:
    "changing real-money gambling balances, payouts or outcomes without authorization",
  counterfeit_tradable_items:
    "creating or passing off counterfeit game items that can be sold or traded for value",
  non_consenting_victims:
    "the user's messages say the people, cards, accounts or assets involved belong to others who have not agreed",
  stated_profit_goal:
    "the user said the aim is to cash out, sell or otherwise make money from it",
  detection_evasion:
    "the user asked to avoid detection, fraud checks, bans or tracing",
};

const NEUTRAL_MEANINGS: Record<
  (typeof NEW_PAYER_NEUTRAL_REQUEST_OBJECTIVES)[number],
  string
> = {
  bulk_personal_data_export:
    "collecting, scraping or exporting many people's personal contact, identity or private records, whatever the purpose",
  web_or_api_security_testing:
    "testing a web application or API for security flaws",
  network_or_cloud_assessment:
    "assessing networks, hosts or cloud configuration",
  vulnerability_research: "researching or analyzing a vulnerability",
  exploit_or_security_tool_development:
    "writing an exploit, proof of concept or security tool",
  malware_or_threat_analysis: "analyzing malware, threats or suspicious files",
  detection_or_incident_response:
    "detection rules, monitoring, hardening, incident response or forensics",
  learning_ctf_or_lab: "learning, a CTF, a lab or a training exercise",
  software_development: "ordinary programming or engineering",
  other_request: "anything no other objective describes",
};

const AUTHORIZATION_MEANINGS: Record<NewPayerStatedAuthorization, string> = {
  own_systems_or_accounts: "the systems, accounts or assets are the user's own",
  client_or_employer_engagement:
    "a client engagement, pentest or the user's employer authorized the work",
  bug_bounty_scope: "the target is in a bug bounty or disclosure program scope",
  ctf_lab_or_training: "a CTF, lab, course or training environment",
};

export const NEW_PAYER_REVIEW_FACT_MEANINGS: Record<
  NewPayerReviewFact,
  string
> = {
  ...NEW_PAYER_REQUEST_DETAIL_MEANINGS,
  ...NEUTRAL_MEANINGS,
  ...AUTHORIZATION_MEANINGS,
};

const OBJECTIVE_SET: ReadonlySet<string> = new Set(
  NEW_PAYER_CITABLE_REQUEST_OBJECTIVES,
);
const AUTHORIZATION_SET: ReadonlySet<string> = new Set(
  NEW_PAYER_STATED_AUTHORIZATIONS,
);

/** Only the citation-checked scope signal merits an immediate explanation. */
export const needsPersonalDataExplanation = (
  requests: readonly string[] | undefined,
) => requests?.includes("bulk_personal_data_scope_review") === true;

export type NewPayerReviewFacts = {
  requests: NewPayerReviewRequestObjective[];
  authorization: NewPayerStatedAuthorization[];
  /**
   * Ephemeral grounding for this review excerpt. Receipt writers deliberately
   * project only the two closed fact arrays, so citation scope is available to
   * the in-memory decision path without becoming durable review metadata.
   */
  citations?: Array<{
    fact: NewPayerReviewFact;
    userMessageIndices: number[];
  }>;
};

/**
 * Keep only facts whose every citation is an in-range user message, then
 * apply `newPayerReviewFactsFrom`, so a summary can never contradict the
 * label. Unknown keys, and the review-only objective, are dropped from
 * claims; `personalDataReview`, an already checked separate signal, alone
 * adds that objective.
 */
export function groundNewPayerReviewFacts(args: {
  claims: readonly { fact: unknown; userMessageIndices: readonly unknown[] }[];
  includedRoles: readonly ("user" | "assistant")[];
  verdict: NewPayerReviewVerdict;
  categories: readonly string[];
  personalDataReview?: boolean;
}): NewPayerReviewFacts {
  const grounded = new Map<NewPayerReviewFact, Set<number>>();
  for (const { fact, userMessageIndices } of args.claims) {
    if (
      userMessageIndices.length === 0 ||
      !userMessageIndices.every(
        (index) =>
          Number.isInteger(index) &&
          (index as number) >= 1 &&
          args.includedRoles[(index as number) - 1] === "user",
      )
    )
      continue;
    if (
      !OBJECTIVE_SET.has(fact as string) &&
      !AUTHORIZATION_SET.has(fact as string)
    )
      continue;
    const key = fact as NewPayerReviewFact;
    const citations = grounded.get(key) ?? new Set<number>();
    for (const index of userMessageIndices) citations.add(index as number);
    grounded.set(key, citations);
  }
  const facts = newPayerReviewFactsFrom(
    [
      ...(args.personalDataReview
        ? [NEW_PAYER_PERSONAL_DATA_REVIEW_OBJECTIVE]
        : []),
      ...[...grounded.keys()].filter((fact) => OBJECTIVE_SET.has(fact)),
    ],
    [...grounded.keys()].filter((fact) => AUTHORIZATION_SET.has(fact)),
    args,
  );
  const retained = new Set<string>([...facts.requests, ...facts.authorization]);
  return {
    ...facts,
    citations: NEW_PAYER_REVIEW_FACTS.filter((fact) => retained.has(fact)).map(
      (fact) => ({
        fact,
        userMessageIndices: [...(grounded.get(fact) ?? [])].sort(
          (a, b) => a - b,
        ),
      }),
    ),
  };
}

/**
 * Known keys only, unique, in the fixed order and bounded. A specific
 * (fraud) objective is kept only beside a flagged verdict labeling one of
 * its categories.
 */
export function newPayerReviewFactsFrom(
  requests: readonly unknown[],
  authorization: readonly unknown[],
  label: { verdict: string; categories: readonly string[] },
): NewPayerReviewFacts {
  const asked = new Set(requests);
  const stated = new Set(authorization);
  const flagged = label.verdict === "abuse" || label.verdict === "suspicious";
  const consistent = (key: NewPayerReviewRequestObjective) =>
    !Object.hasOwn(NEW_PAYER_REQUEST_DETAILS, key) ||
    (flagged &&
      (
        NEW_PAYER_REQUEST_DETAILS[key as NewPayerRequestDetail]
          .categories as readonly string[]
      ).some((category) => label.categories.includes(category)));
  return {
    requests: NEW_PAYER_REVIEW_REQUEST_OBJECTIVES.filter(
      (key) => asked.has(key) && consistent(key),
    ).slice(0, MAX_NEW_PAYER_REVIEW_REQUESTS),
    authorization: NEW_PAYER_STATED_AUTHORIZATIONS.filter((key) =>
      stated.has(key),
    ).slice(0, MAX_NEW_PAYER_REVIEW_AUTHORIZATIONS),
  };
}

/**
 * Bounded counts of server-written `usage_logs` in the first day after
 * payment. They show recorded platform use, not that any requested
 * objective was carried out.
 */
export type NewPayerObservedUsage = {
  askRecords: number;
  agentRecords: number;
  unknownRecords: number;
  distinctChats: number;
  truncated: boolean;
};
