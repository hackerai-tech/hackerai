/** @jest-environment node */
import { SECURITY_VALIDATION_RESULT_MAX_BYTES } from "../contracts";
import { resolveFindingCheckOutcome } from "../finding-check-outcome";
import { buildPartialSubagentResult } from "../partial-result";

const REF = "/tmp/check/pair.txt";
const result = (overrides: Record<string, unknown> = {}) => ({
  verdict: "confirmed",
  confidence: "high",
  summary: "The control returned 403 and the payload 200.",
  reproduction_steps: ["Send the control", "Send the payload"],
  evidence_refs: [REF],
  limitations: [],
  recommended_severity: "high",
  evidence_verification: { checked_refs: [REF], unavailable_refs: [] },
  ...overrides,
});
const resolve = (
  structured_result: unknown,
  run: Partial<Parameters<typeof resolveFindingCheckOutcome>[0]["run"]> = {},
  claimUnchanged = true,
) =>
  resolveFindingCheckOutcome({
    run: { status: "completed", structured_result, ...run },
    claimUnchanged,
  });

describe("the result a finding may show", () => {
  it.each([
    ["confirmed", "confirmed"],
    ["rejected", "refuted"],
    ["inconclusive", "inconclusive"],
  ])("maps an accepted, verified %s verdict to %s", (verdict, status) => {
    expect(resolve(result({ verdict }))).toMatchObject({ status });
  });

  describe.each(["confirmed", "rejected"])("a %s verdict", (verdict) => {
    it.each([
      ["no verification record", { evidence_verification: undefined }],
      [
        "only references that are not files",
        {
          evidence_refs: ["https://example.test/log"],
          evidence_verification: undefined,
        },
      ],
      [
        "a checked file it does not cite",
        {
          evidence_verification: {
            checked_refs: ["/tmp/other"],
            unavailable_refs: [],
          },
        },
      ],
      [
        "one capture that could not be checked",
        {
          evidence_verification: {
            checked_refs: [REF],
            unavailable_refs: ["/tmp/lost.txt"],
          },
        },
      ],
    ])("is inconclusive with %s", (_name, evidence) => {
      expect(resolve(result({ verdict, ...evidence }))).toMatchObject({
        status: "inconclusive",
        reason: "evidence_unverified",
      });
    });

    it("lists only verified references", () => {
      expect(
        resolve(
          result({ verdict, evidence_refs: [REF, "https://example.test"] }),
        ).evidence_refs,
      ).toEqual([REF]);
    });

    it.each([
      ["no steps", { reproduction_steps: [] }],
      ["an untested assumption", { unverified_assumptions: ["Same tenant"] }],
      ["no confidence", { confidence: "certain" }],
    ])("is not a verdict with %s", (_name, invalid) => {
      expect(["inconclusive", "not_checked"]).toContain(
        resolve(result({ verdict, ...invalid })).status,
      );
    });

    it.each(["failed", "timed_out", "canceled", "running", "queued"] as const)(
      "is dropped when the run is %s",
      (status) => {
        expect(resolve(result({ verdict }), { status })).toMatchObject({
          status: "not_checked",
          reason: status,
          evidence_refs: [],
        });
      },
    );

    it("is inconclusive when recovered as a partial result", async () => {
      const partial = await buildPartialSubagentResult({
        profile: "security_validation",
        answers: [result({ verdict })],
        maxBytes: SECURITY_VALIDATION_RESULT_MAX_BYTES,
      });
      const outcome = resolve({
        ...partial,
        evidence_verification: { checked_refs: [REF], unavailable_refs: [] },
      });
      expect(outcome.status).toBe("inconclusive");
      expect(outcome.summary).toMatch(/^Partial result/);
    });
  });

  it.each([undefined, null, "confirmed", {}])(
    "does not read a verdict from %j",
    (value) => {
      expect(resolve(value)).toMatchObject({
        status: "not_checked",
        reason: "result_unreadable",
      });
    },
  );
});
