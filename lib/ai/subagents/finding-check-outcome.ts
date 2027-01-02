import {
  securityValidationResultSchema,
  type SecurityValidationResult,
  type SubagentStatus,
} from "./contracts";
import { resultFromPersistedSubagent } from "./persisted-result";

export type FindingCheckOutcome = {
  status: "confirmed" | "refuted" | "inconclusive" | "not_checked";
  /** Why there is no verdict, as a stable code. Absent on a verdict. */
  reason?: string;
  summary: string;
  steps: string[];
  /** Only the files whose existence the server verified. */
  evidence_refs: string[];
  limitations: string[];
  unverified_assumptions: string[];
};

/**
 * The verdict that counts for a saved check. It can be weaker than the one the
 * validator submitted, and there is none when the check has no result.
 */
export const findingCheckVerdict = (
  status: FindingCheckOutcome["status"] | "checking",
): SecurityValidationResult["verdict"] | undefined =>
  status === "refuted"
    ? "rejected"
    : status === "confirmed" || status === "inconclusive"
      ? status
      : undefined;

/**
 * Turn a finished validator run into what the finding may show. Confirmed and
 * refuted are the exception: each needs a completed run, an accepted verdict,
 * verified evidence and an unchanged claim. Everything else is weaker.
 */
export const resolveFindingCheckOutcome = ({
  run,
  claimUnchanged,
}: {
  run: {
    status: SubagentStatus;
    summary?: string;
    structured_result?: unknown;
    failure_code?: string;
    cancel_reason?: string;
  };
  claimUnchanged: boolean;
}): FindingCheckOutcome => {
  const notChecked = (reason: string): FindingCheckOutcome => ({
    status: "not_checked",
    reason,
    summary: (run.summary ?? "The independent check did not finish.").slice(
      0,
      2_000,
    ),
    steps: [],
    evidence_refs: [],
    limitations: [],
    unverified_assumptions: [],
  });
  if (run.status !== "completed")
    return notChecked(run.failure_code ?? run.cancel_reason ?? run.status);

  const result = resultFromPersistedSubagent({
    profile: "security_validation",
    status: run.status,
    structured_result: run.structured_result,
  });
  if (result.profile !== "security_validation" || !result.verdict)
    return notChecked("result_unreadable");

  const checked = result.evidence_verification?.checked_refs ?? [];
  const unavailable = result.evidence_verification?.unavailable_refs ?? [];
  const verifiedRefs = result.evidence_refs.filter((ref) =>
    checked.includes(ref),
  );
  const details = {
    summary: result.summary,
    steps: result.reproduction_steps ?? [],
    evidence_refs: verifiedRefs,
    limitations: result.limitations,
    unverified_assumptions: result.unverified_assumptions ?? [],
  };
  if (result.verdict === "inconclusive")
    return { status: "inconclusive", ...details };
  if (!claimUnchanged)
    return { status: "inconclusive", reason: "finding_changed", ...details };
  if (unavailable.length > 0 || verifiedRefs.length === 0)
    return {
      status: "inconclusive",
      reason: "evidence_unverified",
      ...details,
    };
  // Apply the submission contract again, counting only verified evidence.
  const accepted = securityValidationResultSchema.safeParse({
    ...(run.structured_result as object),
    evidence_refs: verifiedRefs,
  });
  if (!accepted.success) return notChecked("result_unreadable");
  return {
    status: accepted.data.verdict === "confirmed" ? "confirmed" : "refuted",
    ...details,
  };
};
