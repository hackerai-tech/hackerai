import { parsePartialJson } from "ai";
import type {
  EvidenceVerification,
  SubagentProfile,
  SubagentStructuredResult,
} from "./contracts";
import { resultFromPersistedSubagent } from "./persisted-result";

const MAX_LIMITATIONS = 8;
const MAX_LIMITATION_CHARS = 500;
const MIN_SUMMARY = "Partial result.";
const PARTIAL_NOTICE =
  "The subagent did not submit an accepted final result. This was recovered from its last answer and may be incomplete.";

const asPayload = (value: unknown): Record<string, unknown> | undefined => {
  const payload = value as Record<string, unknown> | null;
  return typeof payload?.summary === "string" && payload.summary.trim()
    ? payload
    : undefined;
};

const unfenced = (text: string): string =>
  text.match(/```(?:json)?\s*([\s\S]*?)(?:```|$)/)?.[1] ?? text;

/** Newest structured answer first, then the newest prose conclusion. */
const findPayload = async (
  answers: readonly unknown[],
): Promise<Record<string, unknown> | undefined> => {
  let prose: string | undefined;
  for (const answer of [...answers].reverse()) {
    if (typeof answer !== "string") {
      const payload = asPayload(answer);
      if (payload) return payload;
      continue;
    }
    const text = unfenced(answer).trim();
    const payload = asPayload((await parsePartialJson(text)).value);
    if (payload) return payload;
    if (text && !/^[{[]/.test(text)) prose ??= answer;
  }
  return prose === undefined ? undefined : { summary: prose };
};

/** Cut text without leaving half of a surrogate pair, which cannot be stored. */
const cut = (text: string, maxLength: number): string =>
  text.slice(0, maxLength).replace(/[\uD800-\uDBFF]$/, "");

const fitToBytes = <T extends SubagentStructuredResult>(
  result: T,
  maxBytes: number,
  noticeCount = 1,
): T => {
  const tooLarge = () =>
    Buffer.byteLength(JSON.stringify(result), "utf8") > maxBytes;
  if ("coverage" in result && tooLarge()) delete result.coverage;
  if ("observed_impact" in result && tooLarge()) delete result.observed_impact;
  const lists: Array<[unknown[], number]> = [
    ["next_steps" in result ? result.next_steps : [], 0],
    ["reproduction_steps" in result ? result.reproduction_steps : [], 0],
    [result.limitations, noticeCount], // Keep the server's own notices.
    [
      "unverified_assumptions" in result
        ? (result.unverified_assumptions ?? [])
        : [],
      0,
    ],
    ["artifacts" in result ? result.artifacts : [], 0],
    [result.evidence_refs, 0],
  ];
  for (const [list, keep] of lists) {
    while (list.length > keep && tooLarge()) list.pop();
  }
  while (result.summary.length > MIN_SUMMARY.length && tooLarge()) {
    const nextLength = Math.max(
      MIN_SUMMARY.length,
      result.summary.length - 100,
    );
    result.summary = cut(result.summary, nextLength).trimEnd() || MIN_SUMMARY;
  }
  if (!result.summary.trim()) {
    result.summary = MIN_SUMMARY;
  }
  if (tooLarge() && "evidence_verification" in result) {
    const record = result as T & {
      evidence_verification?: EvidenceVerification;
    };
    const verification = record.evidence_verification;
    if (verification) {
      const nextVerification: EvidenceVerification = {
        ...verification,
        checked_refs: [...verification.checked_refs],
        unavailable_refs: [...verification.unavailable_refs],
      };
      record.evidence_verification = nextVerification;
      while (nextVerification.checked_refs.length > 0 && tooLarge()) {
        nextVerification.checked_refs.pop();
      }
      while (nextVerification.unavailable_refs.length > 0 && tooLarge()) {
        nextVerification.unavailable_refs.pop();
      }
      while (
        nextVerification.warning &&
        nextVerification.warning.length > 40 &&
        tooLarge()
      ) {
        nextVerification.warning = cut(
          nextVerification.warning,
          Math.max(40, nextVerification.warning.length - 100),
        );
      }
      if (tooLarge()) {
        delete nextVerification.warning;
      }
      if (tooLarge()) {
        delete record.evidence_verification;
      }
    }
  }
  while (result.limitations.length > 1 && tooLarge()) {
    result.limitations.pop();
  }
  return result;
};

/**
 * Bound a child's unaccepted final answers into a result the parent can use
 * without mistaking it for a completed submission. Returns nothing when the
 * child never wrote a conclusion.
 */
export const buildPartialSubagentResult = async ({
  profile,
  answers,
  maxBytes,
}: {
  profile: SubagentProfile;
  /** Rejected submissions and concluding text, oldest first. */
  answers: readonly unknown[];
  maxBytes: number;
}): Promise<SubagentStructuredResult | undefined> => {
  const payload = await findPayload(answers);
  if (!payload) return undefined;
  const bounded = resultFromPersistedSubagent({
    profile,
    status: "completed",
    structured_result: {
      ...payload,
      // Only the server records verification.
      evidence_verification: undefined,
      coverage: Array.isArray(payload.coverage)
        ? payload.coverage.filter((entry) => entry?.evidence_refs?.length > 0)
        : undefined,
    },
  });
  const shared = {
    summary: cut(`Partial result: ${bounded.summary}`, 2_000),
    evidence_refs: bounded.evidence_refs,
  };
  if (bounded.profile === "security_validation") {
    const notice = bounded.verdict
      ? `${PARTIAL_NOTICE} Its unaccepted verdict was ${bounded.verdict}.`
      : PARTIAL_NOTICE;
    return fitToBytes(
      {
        ...shared,
        verdict: "inconclusive",
        confidence: "low",
        ...(bounded.observed_impact
          ? { observed_impact: bounded.observed_impact }
          : {}),
        reproduction_steps: bounded.reproduction_steps ?? [],
        limitations: [notice, ...bounded.limitations].slice(0, MAX_LIMITATIONS),
        ...(bounded.unverified_assumptions
          ? { unverified_assumptions: bounded.unverified_assumptions }
          : {}),
        recommended_severity: bounded.recommended_severity ?? "info",
      },
      maxBytes,
    );
  }
  return fitToBytes(
    {
      ...shared,
      task_status: "partial",
      artifacts: bounded.artifacts,
      limitations: [PARTIAL_NOTICE, ...bounded.limitations].slice(
        0,
        MAX_LIMITATIONS,
      ),
      next_steps: bounded.next_steps,
      ...(bounded.coverage ? { coverage: bounded.coverage } : {}),
    },
    maxBytes,
  );
};

/**
 * Pack dropped evidence references into bounded limitation entries at whole
 * reference boundaries so no reference is truncated mid-path.
 */
export const formatDroppedEvidenceLimitations = (
  droppedRefs: readonly string[],
): string[] => {
  if (droppedRefs.length === 0) return [];
  const entries: string[] = [];
  const firstPrefix = "Evidence references dropped as missing or unreadable: ";
  const nextPrefix = "Dropped evidence references: ";
  const shortPrefix = "Dropped: ";
  let current = "";
  for (const rawRef of droppedRefs) {
    const ref = cut(rawRef.trim(), MAX_LIMITATION_CHARS);
    if (!ref) continue;
    if (current && current.length + 2 + ref.length <= MAX_LIMITATION_CHARS) {
      current = `${current}, ${ref}`;
      continue;
    }
    if (current) entries.push(current);
    const preferredPrefix = entries.length === 0 ? firstPrefix : nextPrefix;
    if (preferredPrefix.length + ref.length <= MAX_LIMITATION_CHARS) {
      current = `${preferredPrefix}${ref}`;
    } else if (shortPrefix.length + ref.length <= MAX_LIMITATION_CHARS) {
      current = `${shortPrefix}${ref}`;
    } else {
      current = ref;
    }
  }
  if (current) entries.push(current);
  return entries;
};

/** Record further gaps right after the partial notice, within the byte limit. */
export const addPartialResultLimitations = <T extends SubagentStructuredResult>(
  result: T,
  gaps: readonly string[],
  maxBytes: number,
): T => {
  const [notice, ...rest] = result.limitations;
  const boundedGaps = gaps.map((gap) => cut(gap, MAX_LIMITATION_CHARS));
  const limitations = [notice, ...boundedGaps, ...rest].slice(
    0,
    MAX_LIMITATIONS,
  );
  return fitToBytes(
    {
      ...result,
      limitations,
    },
    maxBytes,
    Math.min(limitations.length, 1 + boundedGaps.length),
  );
};
