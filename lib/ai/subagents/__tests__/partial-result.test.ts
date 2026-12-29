import { describe, expect, it } from "@jest/globals";
import {
  SECURITY_TASK_RESULT_MAX_BYTES,
  SECURITY_VALIDATION_RESULT_MAX_BYTES,
} from "../contracts";
import {
  addPartialResultLimitations,
  buildPartialSubagentResult,
  formatDroppedEvidenceLimitations,
} from "../partial-result";

const bytes = (value: unknown) =>
  Buffer.byteLength(JSON.stringify(value), "utf8");

const build = (answers: unknown[]) =>
  buildPartialSubagentResult({
    profile: "security_task",
    answers,
    maxBytes: SECURITY_TASK_RESULT_MAX_BYTES,
  });

describe("partial subagent result", () => {
  it("prefers the newest structured answer over later prose", async () => {
    const result = await build([
      { summary: "Older finding." },
      '```json\n{"summary": "Newest finding."}\n```',
      "I already submitted my result.",
    ]);
    expect(result).toMatchObject({
      task_status: "partial",
      summary: "Partial result: Newest finding.",
    });
  });

  it("keeps a validation's unverified assumptions within the byte limit", async () => {
    const recover = (unverified_assumptions: string[]) =>
      buildPartialSubagentResult({
        profile: "security_validation",
        answers: [
          { verdict: "confirmed", summary: "Finding.", unverified_assumptions },
        ],
        maxBytes: SECURITY_VALIDATION_RESULT_MAX_BYTES,
      });
    expect(await recover(["The account is a normal user."])).toMatchObject({
      verdict: "inconclusive",
      unverified_assumptions: ["The account is a normal user."],
    });
    expect(
      bytes(await recover(Array(8).fill("\u20ac".repeat(500)))),
    ).toBeLessThanOrEqual(SECURITY_VALIDATION_RESULT_MAX_BYTES);
  });

  it("returns nothing without a readable conclusion", async () => {
    expect(await build([])).toBeUndefined();
    expect(await build(["  ", '{"task_status": "comp', {}])).toBeUndefined();
  });

  it("stays within the submission byte limit and keeps the partial notice", async () => {
    const wide = "\u20ac".repeat(500);
    const result = await build([
      {
        summary: "\u20ac".repeat(2_000),
        evidence_refs: Array(8).fill(wide),
        artifacts: [],
        limitations: Array(8).fill(wide),
        next_steps: Array(8).fill(wide),
      },
    ]);
    expect(bytes(result)).toBeLessThanOrEqual(SECURITY_TASK_RESULT_MAX_BYTES);
    expect(result?.limitations[0]).toMatch(/did not submit an accepted/);
  });

  it("shortens a summary that alone exceeds the byte limit", async () => {
    // Each control character takes six bytes once encoded.
    const result = await build([
      { summary: `Finding.${"\u0001".repeat(2_000)}` },
    ]);
    expect(bytes(result)).toBeLessThanOrEqual(SECURITY_TASK_RESULT_MAX_BYTES);
    expect(result?.summary).toMatch(/^Partial result: Finding\./);
    expect(result?.limitations[0]).toMatch(/did not submit an accepted/);
  });

  it("stays within the byte limit after recording further gaps", async () => {
    const wide = "\u20ac".repeat(500);
    const full = await build([
      {
        summary: "Finding.",
        limitations: Array(8).fill(wide),
        next_steps: Array(8).fill(wide),
      },
    ]);
    const result = addPartialResultLimitations(
      full!,
      [`Dropped: ${wide}`, "Late update."],
      SECURITY_TASK_RESULT_MAX_BYTES,
    );
    expect(bytes(result)).toBeLessThanOrEqual(SECURITY_TASK_RESULT_MAX_BYTES);
    expect(result.limitations.slice(0, 3)).toEqual([
      expect.stringMatching(/did not submit an accepted/),
      expect.stringMatching(/^Dropped: /),
      "Late update.",
    ]);
  });

  it("ignores evidence verification claimed by the model", async () => {
    const result = await build([
      {
        summary: "Finding.",
        evidence_verification: { checked_refs: ["/x"], unavailable_refs: [] },
      },
    ]);
    expect(result).not.toHaveProperty("evidence_verification");
  });

  it("budgets verification metadata and keeps a nonempty summary under 8 KiB", async () => {
    const refs = Array.from(
      { length: 8 },
      (_, i) => `file:/${i}${"\u20ac".repeat(230)}${"a".repeat(263)}`,
    );
    const full = await build([{ summary: "Finding.", evidence_refs: refs }]);
    const withVerification = {
      ...full!,
      evidence_refs: [],
      evidence_verification: {
        checked_refs: [],
        unavailable_refs: refs,
        warning:
          "Evidence references could not be verified because the sandbox was unavailable.",
      },
    };
    const bounded = addPartialResultLimitations(
      withVerification,
      [],
      SECURITY_TASK_RESULT_MAX_BYTES,
    );
    expect(bytes(bounded)).toBeLessThanOrEqual(SECURITY_TASK_RESULT_MAX_BYTES);
    expect(bounded.summary.trim().length).toBeGreaterThan(0);
    expect(bounded.limitations[0]).toMatch(/did not submit an accepted/);
  });

  it("splits dropped evidence references on reference boundaries without truncating paths", () => {
    const refA = `/tmp/captures/${"a".repeat(240)}.txt`;
    const refB = `/tmp/captures/${"b".repeat(240)}.txt`;
    const entries = formatDroppedEvidenceLimitations([refA, refB]);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toContain(refA);
    expect(entries[1]).toContain(refB);
    expect(entries.every((entry) => entry.length <= 500)).toBe(true);
  });
});
