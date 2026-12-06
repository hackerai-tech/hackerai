/** @jest-environment node */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  calculateCvss40,
  calculateCvss40BaseScore,
  CVSS40_METRIC_ABBREVIATIONS,
  findCvss40BasisIssues,
  parseCvss40Vector,
  type Cvss40Basis,
  type Cvss40Breakdown,
  type Cvss40Metric,
} from "../cvss40";

const { scoreBaseVector } =
  require("./fixtures/cvss40-first-reference.cjs") as {
    scoreBaseVector: (metrics: Record<string, string>) => number;
  };

const parse = (vector: string): Cvss40Breakdown => {
  const result = parseCvss40Vector(vector);
  if (!result.ok) throw new Error(result.error);
  return result.metrics;
};

describe("CVSS 4.0 base score", () => {
  // Read from the FIRST CVSS v4.0 calculator
  // (https://www.first.org/cvss/calculator/4.0) on 2026-12-06 by entering
  // each vector and copying the displayed score.
  test.each([
    [
      "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N",
      9.3,
      "critical",
    ],
    [
      "CVSS:4.0/AV:N/AC:L/AT:N/PR:L/UI:N/VC:L/VI:L/VA:N/SC:N/SI:N/SA:N",
      5.3,
      "medium",
    ],
    [
      "CVSS:4.0/AV:N/AC:L/AT:N/PR:L/UI:N/VC:H/VI:H/VA:N/SC:N/SI:N/SA:N",
      8.6,
      "high",
    ],
    [
      "CVSS:4.0/AV:N/AC:L/AT:N/PR:L/UI:N/VC:L/VI:N/VA:N/SC:N/SI:N/SA:N",
      5.3,
      "medium",
    ],
    [
      "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:P/VC:N/VI:N/VA:N/SC:L/SI:L/SA:N",
      5.3,
      "medium",
    ],
    [
      "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:A/VC:N/VI:N/VA:N/SC:H/SI:H/SA:N",
      6.3,
      "medium",
    ],
    [
      "CVSS:4.0/AV:L/AC:L/AT:N/PR:L/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N",
      8.5,
      "high",
    ],
    [
      "CVSS:4.0/AV:P/AC:H/AT:P/PR:H/UI:A/VC:L/VI:N/VA:N/SC:N/SI:N/SA:N",
      1,
      "low",
    ],
    [
      "CVSS:4.0/AV:A/AC:H/AT:N/PR:N/UI:N/VC:H/VI:N/VA:H/SC:N/SI:N/SA:N",
      6.1,
      "medium",
    ],
    [
      "CVSS:4.0/AV:N/AC:L/AT:P/PR:N/UI:N/VC:H/VI:L/VA:L/SC:H/SI:H/SA:H",
      9.2,
      "critical",
    ],
    [
      "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:N/VI:N/VA:N/SC:N/SI:N/SA:N",
      0,
      "info",
    ],
    [
      "CVSS:4.0/AV:P/AC:H/AT:P/PR:H/UI:A/VC:N/VI:N/VA:N/SC:L/SI:N/SA:N",
      1,
      "low",
    ],
    [
      "CVSS:4.0/AV:N/AC:H/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:H/SI:H/SA:H",
      9.5,
      "critical",
    ],
    [
      "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:L/VI:N/VA:N/SC:N/SI:N/SA:N",
      6.9,
      "medium",
    ],
  ] as const)(
    "%s scores %s as on the FIRST calculator",
    (vector, score, severity) => {
      const result = calculateCvss40(parse(vector));
      expect(result).toEqual({ score, severity, vector });
    },
  );

  it("matches the FIRST reference on every one of the 104,976 base vectors", () => {
    // Value order per metric, as in the specification. The digest below was
    // computed in the FIRST calculator page by running its own cvss_score()
    // over every base vector in this order, joining scores formatted with
    // one decimal by ",", and hashing with SHA-256.
    const order: Array<[Cvss40Metric, readonly string[]]> = [
      ["attack_vector", ["N", "A", "L", "P"]],
      ["attack_complexity", ["L", "H"]],
      ["attack_requirements", ["N", "P"]],
      ["privileges_required", ["N", "L", "H"]],
      ["user_interaction", ["N", "P", "A"]],
      ["vulnerable_confidentiality", ["H", "L", "N"]],
      ["vulnerable_integrity", ["H", "L", "N"]],
      ["vulnerable_availability", ["H", "L", "N"]],
      ["subsequent_confidentiality", ["H", "L", "N"]],
      ["subsequent_integrity", ["H", "L", "N"]],
      ["subsequent_availability", ["H", "L", "N"]],
    ];
    const scores: string[] = [];
    const mismatches: string[] = [];
    const visit = (index: number, partial: Record<string, string>) => {
      if (index === order.length) {
        const metrics = partial as Cvss40Breakdown;
        const ours = calculateCvss40BaseScore(metrics);
        const reference = scoreBaseVector(
          Object.fromEntries(
            order.map(([metric]) => [
              CVSS40_METRIC_ABBREVIATIONS[metric],
              metrics[metric],
            ]),
          ),
        );
        if (ours !== reference && mismatches.length < 5) {
          mismatches.push(
            `${calculateCvss40(metrics).vector}: ${ours} vs ${reference}`,
          );
        }
        scores.push(ours.toFixed(1));
        return;
      }
      const [metric, values] = order[index];
      for (const value of values)
        visit(index + 1, { ...partial, [metric]: value });
    };
    visit(0, {});

    expect(mismatches).toEqual([]);
    expect(scores).toHaveLength(104_976);
    expect(createHash("sha256").update(scores.join(",")).digest("hex")).toBe(
      "cc6d403f2e6b89abd6997c0ea6f902cfa80d39cfafb8ee63e62e11434f76e016",
    );
  });
});

describe("CVSS 4.0 vector parsing", () => {
  it("round-trips a base vector", () => {
    const vector =
      "CVSS:4.0/AV:A/AC:H/AT:P/PR:H/UI:A/VC:L/VI:N/VA:H/SC:L/SI:H/SA:N";
    expect(calculateCvss40(parse(vector)).vector).toBe(vector);
  });

  test.each([
    ["a 3.1 vector", "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H"],
    [
      "a missing metric",
      "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N",
    ],
    [
      "metrics out of order",
      "CVSS:4.0/AC:L/AV:N/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N",
    ],
    [
      "a lower-case value",
      "CVSS:4.0/AV:n/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N",
    ],
    [
      "a 3.1 value",
      "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:R/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N",
    ],
    [
      "Safety outside the modified metrics",
      "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:S/SA:N",
    ],
    [
      "a threat metric",
      "CVSS:4.0/AV:N/AC:L/AT:N/PR:N/UI:N/VC:H/VI:H/VA:H/SC:N/SI:N/SA:N/E:P",
    ],
  ])("rejects %s", (_name, vector) => {
    expect(parseCvss40Vector(vector).ok).toBe(false);
  });
});

describe("CVSS 4.0 metric basis", () => {
  const metrics = parse(
    "CVSS:4.0/AV:N/AC:L/AT:N/PR:L/UI:N/VC:H/VI:L/VA:N/SC:N/SI:N/SA:N",
  );
  const evidence = (...steps: number[]) => ({
    kind: "evidence" as const,
    steps,
  });
  const assumption = (note: string) => ({ kind: "assumption" as const, note });
  const valid: Cvss40Basis = {
    attack_vector: evidence(2),
    attack_complexity: evidence(2),
    attack_requirements: assumption("No precondition observed"),
    privileges_required: evidence(2),
    user_interaction: evidence(2),
    vulnerable_confidentiality: evidence(2),
    vulnerable_integrity: evidence(3, 4),
    vulnerable_availability: assumption("Availability not tested"),
    subsequent_confidentiality: assumption("Downstream not tested"),
    subsequent_integrity: assumption("Downstream not tested"),
    subsequent_availability: assumption("Downstream not tested"),
  };

  it("accepts a basis where every metric is cited or explained", () => {
    expect(findCvss40BasisIssues(metrics, valid, 4)).toEqual([]);
  });

  it("requires a High impact to cite a step", () => {
    expect(
      findCvss40BasisIssues(
        metrics,
        {
          ...valid,
          vulnerable_confidentiality: assumption("Probably all drafts"),
        },
        4,
      ),
    ).toEqual([
      {
        metric: "vulnerable_confidentiality",
        message: "VC is rated High, so it must cite a step.",
      },
    ]);
  });

  it("flags missing metrics, steps that do not exist and empty notes", () => {
    const { attack_vector: _omitted, ...partial } = valid;
    const issues = findCvss40BasisIssues(
      metrics,
      {
        ...partial,
        vulnerable_integrity: evidence(5),
        attack_requirements: assumption("  "),
        attack_complexity: evidence(),
      },
      4,
    );
    expect(issues.map((issue) => issue.metric)).toEqual([
      "attack_vector",
      "attack_complexity",
      "attack_requirements",
      "vulnerable_integrity",
    ]);
  });
});

describe("CVSS 4.0 metric basis at runtime", () => {
  const metrics = parse(
    "CVSS:4.0/AV:N/AC:L/AT:N/PR:L/UI:N/VC:L/VI:L/VA:N/SC:N/SI:N/SA:N",
  );

  it("reports an unknown basis kind instead of throwing", () => {
    const basis = {
      attack_vector: { kind: "guess", note: "x" },
      attack_complexity: { kind: "evidence", steps: "1" },
      attack_requirements: { kind: "assumption", note: 7 },
      privileges_required: null,
    } as unknown as Partial<Cvss40Basis>;
    const issues = findCvss40BasisIssues(metrics, basis, 2);
    expect(issues.slice(0, 4)).toEqual([
      { metric: "attack_vector", message: "AV has an unknown basis kind." },
      { metric: "attack_complexity", message: "AC cites no step." },
      {
        metric: "attack_requirements",
        message: "AT is an assumption with no explanation.",
      },
      { metric: "privileges_required", message: "PR has no basis." },
    ]);
  });

  it("lists each missing step once", () => {
    const issues = findCvss40BasisIssues(
      metrics,
      { attack_vector: { kind: "evidence", steps: [9, 9, 1, 0, 0] } },
      2,
    );
    expect(issues[0]).toEqual({
      metric: "attack_vector",
      message: "AV cites a step that does not exist: 9, 0.",
    });
  });

  it("does not echo a step citation that is not a number", () => {
    const issues = findCvss40BasisIssues(
      metrics,
      {
        attack_vector: {
          kind: "evidence",
          steps: ["secret123456", 9] as unknown as number[],
        },
      },
      2,
    );
    expect(issues[0]).toEqual({
      metric: "attack_vector",
      message: "AV cites an invalid step.",
    });
  });
});

describe("FIRST reference fixture", () => {
  it("carries the full BSD-2-Clause notice", () => {
    const source = readFileSync(
      join(__dirname, "fixtures", "cvss40-first-reference.cjs"),
      "utf8",
    );
    for (const clause of [
      "Copyright FIRST, Red Hat, and contributors",
      "Redistributions of source code must retain the above copyright notice",
      "Redistributions in binary form must reproduce the above copyright notice",
      'THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"',
      "EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.",
    ]) {
      expect(source.replace(/\r?\n\/\/ ?/g, " ")).toContain(clause);
    }
  });
});
