"use client";

import { useId } from "react";
import { ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  findingCheckAction,
  findingCheckReason,
  findingCheckState,
  hasFindingCheckResult,
  isCheckableSeverity,
  type FindingCheckState,
  type FindingCheckView,
} from "@/lib/findings/independent-check";
import type { FindingDetailRecord } from "@/types/finding";
import {
  AssessmentDetails,
  EvidenceList,
  StepList,
  TextList,
  type AssessmentField,
} from "./FindingAssessment";
import { FindingCheckBadge } from "./FindingCheckBadge";
import { useFindingFollowupDraft } from "./FindingFollowupActions";
import { FindingRelativeTime } from "./FindingTime";

const EXPLANATIONS: Record<Exclude<FindingCheckState, "outdated">, string> = {
  checking:
    "A separate Agent is testing this finding without seeing the first Agent's proof. The result appears here.",
  confirmed:
    "A separate Agent reproduced this finding on its own, without seeing the first Agent's proof.",
  refuted:
    "A separate Agent tested this finding and found evidence against it. The finding stays open, with its severity, until you decide.",
  inconclusive:
    "A separate Agent tested this finding and could neither confirm nor refute it.",
  not_checked: "No separate Agent has confirmed or refuted this finding.",
};

/** What an outdated check had found, so its result is not read as current. */
const OUTDATED_RESULTS: Record<string, string> = {
  confirmed: "had confirmed the finding",
  refuted: "had refuted the finding",
  inconclusive: "had been inconclusive",
};

const explain = (
  check: FindingCheckView,
  status: FindingDetailRecord["status"],
) => {
  const state = findingCheckState(check);
  if (state === "refuted") {
    return status === "active"
      ? EXPLANATIONS.refuted
      : "A separate Agent tested this finding and found evidence against it.";
  }
  if (state !== "outdated") return EXPLANATIONS[state];
  const found = OUTDATED_RESULTS[check.status];
  return found
    ? `The finding was edited after this check, which ${found}. The result below may no longer apply.`
    : "The finding was edited after this check started.";
};

/** The result's own words; each list appears only when it has something. */
const resultFields = (check: FindingCheckView): AssessmentField[] => {
  const refuted = check.status === "refuted";
  return [
    ...(check.summary
      ? [{ label: refuted ? "Reason" : "Result", value: check.summary }]
      : []),
    ...(check.steps?.length
      ? [
          {
            label:
              check.status === "confirmed" ? "Proven steps" : "Steps performed",
            value: <StepList steps={check.steps} />,
          },
        ]
      : []),
    ...(check.evidence_refs?.length
      ? [
          {
            label: refuted ? "Counterevidence" : "Verified evidence",
            value: (
              <EvidenceList
                refs={check.evidence_refs}
                verification={{
                  checked_refs: check.evidence_refs,
                  unavailable_refs: [],
                }}
              />
            ),
          },
        ]
      : []),
    ...(check.unverified_assumptions?.length
      ? [
          {
            label: "Unverified assumptions",
            value: <TextList items={check.unverified_assumptions} />,
          },
        ]
      : []),
    ...(check.limitations?.length
      ? [{ label: "Limits", value: <TextList items={check.limitations} /> }]
      : []),
  ];
};

/**
 * The independent check of a finding, at the top of its Overview. It reports
 * the result and offers what the user can do next; it never changes the
 * finding.
 */
export function FindingIndependentCheck({
  finding,
  check,
  onCloseAsFalsePositive,
}: {
  finding: FindingDetailRecord;
  check: FindingCheckView;
  /** Opens the closing form. Omit where the finding cannot be closed. */
  onCloseAsFalsePositive?: () => void;
}) {
  const headingId = useId();
  const { prepare, dialog } = useFindingFollowupDraft(finding);
  const state = findingCheckState(check);
  const reason = findingCheckReason(check);
  const canClose = state === "refuted" && onCloseAsFalsePositive !== undefined;
  const canCheck =
    finding.status !== "closed" &&
    (state === "not_checked" || state === "outdated") &&
    isCheckableSeverity(finding.severity);
  return (
    <section
      aria-labelledby={headingId}
      className="space-y-4 rounded-xl border border-border p-4"
    >
      <div className="space-y-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5">
          <h3
            id={headingId}
            className="text-sm font-semibold leading-5 text-foreground"
          >
            Independent check
          </h3>
          <FindingCheckBadge state={state} />
          {check.finished_at ? (
            <span className="text-xs text-muted-foreground">
              <FindingRelativeTime timestamp={check.finished_at} />
            </span>
          ) : null}
        </div>
        <p className="text-sm leading-6 text-muted-foreground">
          {explain(check, finding.status)}
        </p>
        {reason ? (
          <p className="text-sm leading-6 text-foreground">{reason}</p>
        ) : null}
      </div>
      {hasFindingCheckResult(check) ? (
        <AssessmentDetails fields={resultFields(check)} />
      ) : null}
      {canCheck || canClose ? (
        <div className="flex flex-wrap gap-2">
          {canCheck ? (
            <Button
              variant="outline"
              size="sm"
              className="h-11 @min-[520px]:h-8"
              onClick={() => prepare("check")}
            >
              <ShieldCheck className="size-4" aria-hidden="true" />
              {findingCheckAction(check)}
            </Button>
          ) : null}
          {canClose ? (
            <Button
              variant="outline"
              size="sm"
              className="h-11 @min-[520px]:h-8"
              onClick={onCloseAsFalsePositive}
            >
              Close as false positive…
            </Button>
          ) : null}
        </div>
      ) : null}
      {dialog}
    </section>
  );
}
