import { parsePartialJson } from "ai";
import type { SubagentProfile, SubagentStructuredResult } from "./contracts";
import { resultFromPersistedSubagent } from "./persisted-result";

const MAX_LIMITATIONS = 8;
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
    ["artifacts" in result ? result.artifacts : [], 0],
    [result.evidence_refs, 0],
  ];
  for (const [list, keep] of lists) {
    while (list.length > keep && tooLarge()) list.pop();
  }
  while (result.summary && tooLarge()) {
    result.summary = cut(result.summary, result.summary.length - 100);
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

/** Record further gaps right after the partial notice, within the byte limit. */
export const addPartialResultLimitations = <T extends SubagentStructuredResult>(
  result: T,
  gaps: readonly string[],
  maxBytes: number,
): T => {
  const [notice, ...rest] = result.limitations;
  return fitToBytes(
    {
      ...result,
      limitations: [notice, ...gaps.map((gap) => cut(gap, 500)), ...rest].slice(
        0,
        MAX_LIMITATIONS,
      ),
    },
    maxBytes,
    1 + gaps.length,
  );
};
