import type { FunctionReturnType } from "convex/server";
import type { api } from "@/convex/_generated/api";

/** The latest independent check of a finding, as its owner reads it. */
export type FindingCheckView = NonNullable<
  FunctionReturnType<typeof api.findingIndependentChecks.getLatestCheck>
>;
type CheckStatus = Pick<FindingCheckView, "status" | "outdated">;
export type FindingCheckState = FindingCheckView["status"] | "outdated";

/** A running check stays Checking: a second one cannot start before it ends. */
export const findingCheckState = ({
  status,
  outdated,
}: CheckStatus): FindingCheckState =>
  outdated && status !== "checking" ? "outdated" : status;

export const FINDING_CHECK_LABELS: Record<FindingCheckState, string> = {
  checking: "Checking",
  confirmed: "Confirmed by independent check",
  refuted: "Refuted by independent check",
  inconclusive: "Inconclusive",
  not_checked: "Not checked",
  outdated: "Outdated",
};

/** Only these severities can be checked; the server enforces the same rule. */
export const isCheckableSeverity = (severity: string) =>
  severity === "high" || severity === "critical";

/** A check record has an origin; a finding never checked has none. */
export const findingCheckAction = ({
  origin,
}: Pick<FindingCheckView, "origin">) =>
  origin ? "Check again" : "Check independently";

export const hasFindingCheckResult = ({
  status,
}: Pick<FindingCheckView, "status">) =>
  status === "confirmed" || status === "refuted" || status === "inconclusive";

/** The result as one line of text; empty while there is none. */
export const findingCheckResultLabel = (check: CheckStatus) =>
  hasFindingCheckResult(check)
    ? `${FINDING_CHECK_LABELS[check.status]}${check.outdated ? " (outdated)" : ""}`
    : "";

const TIMED_OUT = "The check ran out of time before it reached a result.";
const CANCELED = "The check was canceled before it reached a result.";
const LIMIT = "The check stopped because your account reached a usage limit.";
const REASONS: Record<string, string> = {
  finding_changed:
    "The finding was edited while it was being checked, so the result does not count as a verdict.",
  evidence_unverified:
    "The evidence files behind the result could not be verified, so it does not count as a verdict.",
  spend_cap: "The check reached its spending limit before it had a result.",
  billing_limit: LIMIT,
  rate_limit: LIMIT,
  timed_out: TIMED_OUT,
  active_time_limit: TIMED_OUT,
  queue_timeout: TIMED_OUT,
  runtime_watchdog_timeout: TIMED_OUT,
  canceled: CANCELED,
  parent_requested: CANCELED,
  parent_or_user_canceled: CANCELED,
  parent_ended: "The task that started the check ended first.",
  child_trigger_failed: "The check could not be started.",
};

/** Plain words for a stored reason code; an unknown code is never shown. */
export const findingCheckReason = ({
  status,
  reason,
}: Pick<FindingCheckView, "status" | "reason">): string | undefined =>
  reason === undefined
    ? undefined
    : ((Object.hasOwn(REASONS, reason) ? REASONS[reason] : undefined) ??
      (status === "not_checked"
        ? "The check ended before it had a result."
        : undefined));

/** What the finding shows after a check, in the words the user reads there. */
export const findingCheckShown = (
  check: CheckStatus & Pick<FindingCheckView, "reason">,
) => ({
  result: FINDING_CHECK_LABELS[findingCheckState(check)],
  reason:
    findingCheckReason(check) ??
    (check.outdated
      ? "The finding was edited after this check started, so the result may no longer apply."
      : undefined),
});

const SCOPE_REFUSAL =
  "HackerAI could not read every limit you set in this task, because it was summarized or has an attached document. No check was started.";
/** Why a check the user asked for did not start, for the user and the Agent. */
export const FINDING_CHECK_REFUSALS: Record<string, string> = {
  not_requested:
    "This check starts only from Check independently or Check again on the finding.",
  already_checking: "A check of this finding is already running.",
  already_checked_in_run:
    "This finding was already checked in this task. After this reply, use Check again on the finding to start another.",
  severity: "Only High and Critical findings can be checked independently.",
  free_plan: "Independent checks need a paid plan.",
  finding_missing: "The finding is not available in this chat.",
  finding_changed: "The finding changed just now. Try the check again.",
  scope_unavailable: SCOPE_REFUSAL,
  active_limit: "Too many Agents are running in this task. Try again later.",
  total_limit: "This task reached its limit of Agents.",
  spend_limit: "This task reached its spending limit for Agents.",
};
export const FINDING_CHECK_NOT_STARTED = "The check could not be started.";

/**
 * The exact words that authorize a check on demand of one finding. The server
 * looks for them in what the user asks for now before it spends anything.
 */
export const findingCheckRequest = (findingId: string) =>
  `check_finding_independently with finding_id ${JSON.stringify(findingId)}`;
