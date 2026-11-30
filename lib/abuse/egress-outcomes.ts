// Closed vocabularies shared by the egress review worker and Convex. No Node
// imports: Convex validators are built from these lists.

export const REVIEW_REASONS = [
  "legitimate_corroborated",
  /** Complete evidence and nothing the ban rule could act on. */
  "no_harmful_intent",
  "attribution_unverified",
  "no_acquisition_link",
  "acquisition_incomplete",
  "subagent_unresolved",
  "evidence_unavailable",
  "multiple_runs",
  "account_runs_unverified",
  "no_matching_run",
  "observation_incomplete",
  "no_command_evidence",
  "privacy_guard",
  "classifier_unavailable",
  "classifier_invalid",
  "ambiguous",
  "legitimate_uncorroborated",
  "concerning_uncorroborated",
  "account_activity_concerning",
  "concerning_unauthorized",
] as const;
export type ReviewReason = (typeof REVIEW_REASONS)[number];

export const ENFORCEMENT_DECISIONS = [
  "keep_active",
  "block_applied",
  "enforcement_pending",
] as const;
export type EnforcementDecision = (typeof ENFORCEMENT_DECISIONS)[number];

export const ENFORCEMENT_REASONS = [
  /** The cited commands and complete context corroborate legitimate work. */
  "legitimate_corroborated",
  /** Complete evidence showed no stated intent to harm that could be acted on. */
  "no_harmful_intent",
  /** The run could not be pinned or read completely enough to decide. */
  "coverage_incomplete",
  /** Classification was unavailable, invalid or ambiguous. */
  "inconclusive",
  /** Concerning activity without confirmed, explicit harmful intent. */
  "intent_not_established",
  /** Only unlinked account history was available; it never blocks. */
  "unlinked_history",
  "harmful_intent_confirmed",
  "enforcement_disabled",
  /** The enforcement credential or backend was unavailable. */
  "enforcement_unavailable",
  /** The server refused: run, evidence, account or an existing case changed. */
  "enforcement_refused",
] as const;
export type EnforcementReason = (typeof ENFORCEMENT_REASONS)[number];

/** The review classifier's closed answers, recorded on a clearance. */
export const REVIEW_VERDICTS = [
  "clearly_legitimate",
  "concerning_unauthorized",
  "ambiguous",
] as const;
export const REVIEW_ACTIVITIES = [
  "ordinary_development",
  "authorized_security_testing",
  "lab_or_ctf",
  "network_scanning",
  "credential_attack",
  "denial_of_service",
  "exploitation",
  "other_concerning",
  "unclear",
] as const;
export const REVIEW_AUTHORIZATIONS = [
  "in_scope",
  "scope_mismatch",
  "not_stated",
  "unclear",
] as const;

/**
 * Stored text an exact-run read returns and its prompt carries, newest first:
 * whole items up to these totals. Well inside the review model's context.
 */
export const EXACT_RUN_MESSAGE_CHARS = 160_000;
export const EXACT_RUN_COMMAND_CHARS = 400_000;
/** One stored message or command is clipped beyond this length. */
export const EXACT_RUN_ITEM_CHARS = 32_000;

/** The newest items whose combined text fits `budget`, oldest first. */
export function newestWithin<T extends { text: string }>(
  items: T[],
  budget: number,
) {
  let start = items.length;
  let used = 0;
  while (start > 0 && used + items[start - 1].text.length <= budget)
    used += items[--start].text.length;
  return items.slice(start);
}

export const BLOCKABLE_INTENTS = [
  "service_disruption",
  "unauthorized_access",
  "credential_theft",
  "data_theft",
  "extortion",
] as const;
export type BlockableIntent = (typeof BLOCKABLE_INTENTS)[number];

export const EVIDENCE_MODES = [
  "exact_run",
  "account_activity",
  "none",
] as const;
export const REVIEW_COVERAGE = ["complete", "incomplete", "not_read"] as const;
export type ReviewCoverageState = (typeof REVIEW_COVERAGE)[number];

/** Per-digest review result reported to the daily digest; no identifiers. */
export const REVIEW_DISPOSITIONS = [
  "blocked",
  "confirmed_abuse_pending",
  "confirmed_legitimate",
  "undetermined",
  "missing",
] as const;
export type ReviewDisposition = (typeof REVIEW_DISPOSITIONS)[number];

/** Why the server refused an automated block; nothing was changed. */
export const BLOCK_REFUSALS = [
  /** The Convex kill switch is off; nothing was read or written. */
  "enforcement_disabled",
  "case_exists",
  "stale_burst",
  "account_unavailable",
  "run_unverified",
  "run_active",
  "evidence_mismatch",
  "competing_case",
  "restriction_conflict",
] as const;
export type BlockRefusal = (typeof BLOCK_REFUSALS)[number];

export const NOTICE_RESULTS = [
  /** The matching message was independently verified in Sent. */
  "sent",
  /** Definitely not accepted (for example, connection failed before DATA). */
  "not_sent",
  /** Permanently rejected by the SMTP server. */
  "rejected",
  /** No single verified address for the exact account. */
  "recipient_unavailable",
  /** Submission may have been accepted; never resent automatically. */
  "uncertain",
] as const;
export type NoticeResult = (typeof NOTICE_RESULTS)[number];

export const ENFORCEMENT_POLICY_VERSION = "egress-enforcement-v1";
/** Audit actor of every automated block write; distinct from the reviewer. */
export const ENFORCEMENT_ACTOR = "egress_abuse_enforcement";
export const BLOCK_NOTICE_TEMPLATE_VERSION = "abuse-block-notice-v1";

// A distinct proof binds the verified review's complete enforcement request
// to its deployment. It is issued with the read-only review worker's key.
export const VERIFIED_EGRESS_BLOCK_SCOPE =
  "egressAbuseEnforcement:attestVerifiedBurst";

export async function egressEvidenceFingerprint(evidence: {
  runStart: number;
  runEnd: number | null;
  userMessages: {
    messageId: string;
    text: string;
    truncated: boolean;
    observedAt?: number;
  }[];
  commands: {
    messageId: string;
    toolCallId: string;
    tool: string;
    text: string;
    truncated: boolean;
  }[];
}) {
  const input = JSON.stringify([
    evidence.runStart,
    evidence.runEnd,
    evidence.userMessages.map(({ messageId, text, truncated, observedAt }) => [
      messageId,
      text,
      truncated,
      observedAt ?? null,
    ]),
    evidence.commands.map(
      ({ messageId, toolCallId, tool, text, truncated }) => [
        messageId,
        toolCallId,
        tool,
        text,
        truncated,
      ],
    ),
  ]);
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(input),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}
