import { getCvss31Severity, type FindingSeverity } from "./cvss31";

/**
 * CVSS 4.0 base metrics and base score (CVSS-B). Threat, environmental and
 * supplemental metrics are not supported: a bounty report scores the
 * vulnerability as found, and the macrovector method below assumes their
 * defaults (E:A, CR/IR/AR:H, no modified metrics).
 */
export const CVSS40_METRIC_VALUES = {
  attack_vector: ["N", "A", "L", "P"],
  attack_complexity: ["L", "H"],
  attack_requirements: ["N", "P"],
  privileges_required: ["N", "L", "H"],
  user_interaction: ["N", "P", "A"],
  vulnerable_confidentiality: ["H", "L", "N"],
  vulnerable_integrity: ["H", "L", "N"],
  vulnerable_availability: ["H", "L", "N"],
  subsequent_confidentiality: ["H", "L", "N"],
  subsequent_integrity: ["H", "L", "N"],
  subsequent_availability: ["H", "L", "N"],
} as const;

export type Cvss40Metric = keyof typeof CVSS40_METRIC_VALUES;

export type Cvss40Breakdown = {
  [K in Cvss40Metric]: (typeof CVSS40_METRIC_VALUES)[K][number];
};

/** Vector order is fixed by the specification. */
export const CVSS40_METRIC_ABBREVIATIONS = {
  attack_vector: "AV",
  attack_complexity: "AC",
  attack_requirements: "AT",
  privileges_required: "PR",
  user_interaction: "UI",
  vulnerable_confidentiality: "VC",
  vulnerable_integrity: "VI",
  vulnerable_availability: "VA",
  subsequent_confidentiality: "SC",
  subsequent_integrity: "SI",
  subsequent_availability: "SA",
} as const satisfies Record<Cvss40Metric, string>;

const METRICS = Object.keys(CVSS40_METRIC_ABBREVIATIONS) as Cvss40Metric[];

/** Impact metrics: one rated High must be backed by a reproduction step. */
export const CVSS40_IMPACT_METRICS = [
  "vulnerable_confidentiality",
  "vulnerable_integrity",
  "vulnerable_availability",
  "subsequent_confidentiality",
  "subsequent_integrity",
  "subsequent_availability",
] as const satisfies readonly Cvss40Metric[];

export const getCvss40Vector = (metrics: Cvss40Breakdown): string =>
  [
    "CVSS:4.0",
    ...METRICS.map(
      (metric) => `${CVSS40_METRIC_ABBREVIATIONS[metric]}:${metrics[metric]}`,
    ),
  ].join("/");

export type Cvss40ParseResult =
  { ok: true; metrics: Cvss40Breakdown } | { ok: false; error: string };

/**
 * Parse a base vector. The specification requires every base metric, in
 * order, with upper-case values. Threat, environmental and supplemental
 * metrics are rejected rather than ignored, so a stored vector always
 * matches the score computed from it.
 */
export const parseCvss40Vector = (vector: string): Cvss40ParseResult => {
  const parts = vector.trim().split("/");
  if (parts[0] !== "CVSS:4.0") {
    return { ok: false, error: "The vector must start with CVSS:4.0/." };
  }
  const entries = parts.slice(1);
  if (entries.length > METRICS.length) {
    return {
      ok: false,
      error:
        "Only the 11 base metrics are supported; remove threat, environmental and supplemental metrics.",
    };
  }
  const metrics: Partial<Record<Cvss40Metric, string>> = {};
  for (const [index, metric] of METRICS.entries()) {
    const abbreviation = CVSS40_METRIC_ABBREVIATIONS[metric];
    const entry = entries[index];
    if (entry === undefined) {
      return { ok: false, error: `Missing base metric ${abbreviation}.` };
    }
    const [key, value, ...rest] = entry.split(":");
    if (key !== abbreviation || rest.length > 0) {
      return {
        ok: false,
        error: `Expected ${abbreviation} at position ${index + 1}, found "${entry}".`,
      };
    }
    const allowed: readonly string[] = CVSS40_METRIC_VALUES[metric];
    if (!allowed.includes(value)) {
      return {
        ok: false,
        error: `${abbreviation} must be one of ${allowed.join(", ")}.`,
      };
    }
    metrics[metric] = value;
  }
  return { ok: true, metrics: metrics as Cvss40Breakdown };
};

/**
 * Score of the highest-severity vector in each macrovector, from the
 * specification's lookup table (FIRST CVSS v4.0 calculator, cvss_lookup.js).
 * Keys are EQ1..EQ6 levels.
 */
// prettier-ignore
const MACROVECTOR_SCORES: Readonly<Record<string, number>> = {
  "000000": 10, "000001": 9.9, "000010": 9.8, "000011": 9.5, "000020": 9.5, "000021": 9.2,
  "000100": 10, "000101": 9.6, "000110": 9.3, "000111": 8.7, "000120": 9.1, "000121": 8.1,
  "000200": 9.3, "000201": 9, "000210": 8.9, "000211": 8, "000220": 8.1, "000221": 6.8,
  "001000": 9.8, "001001": 9.5, "001010": 9.5, "001011": 9.2, "001020": 9, "001021": 8.4,
  "001100": 9.3, "001101": 9.2, "001110": 8.9, "001111": 8.1, "001120": 8.1, "001121": 6.5,
  "001200": 8.8, "001201": 8, "001210": 7.8, "001211": 7, "001220": 6.9, "001221": 4.8,
  "002001": 9.2, "002011": 8.2, "002021": 7.2, "002101": 7.9, "002111": 6.9, "002121": 5,
  "002201": 6.9, "002211": 5.5, "002221": 2.7,
  "010000": 9.9, "010001": 9.7, "010010": 9.5, "010011": 9.2, "010020": 9.2, "010021": 8.5,
  "010100": 9.5, "010101": 9.1, "010110": 9, "010111": 8.3, "010120": 8.4, "010121": 7.1,
  "010200": 9.2, "010201": 8.1, "010210": 8.2, "010211": 7.1, "010220": 7.2, "010221": 5.3,
  "011000": 9.5, "011001": 9.3, "011010": 9.2, "011011": 8.5, "011020": 8.5, "011021": 7.3,
  "011100": 9.2, "011101": 8.2, "011110": 8, "011111": 7.2, "011120": 7, "011121": 5.9,
  "011200": 8.4, "011201": 7, "011210": 7.1, "011211": 5.2, "011220": 5, "011221": 3,
  "012001": 8.6, "012011": 7.5, "012021": 5.2, "012101": 7.1, "012111": 5.2, "012121": 2.9,
  "012201": 6.3, "012211": 2.9, "012221": 1.7,
  "100000": 9.8, "100001": 9.5, "100010": 9.4, "100011": 8.7, "100020": 9.1, "100021": 8.1,
  "100100": 9.4, "100101": 8.9, "100110": 8.6, "100111": 7.4, "100120": 7.7, "100121": 6.4,
  "100200": 8.7, "100201": 7.5, "100210": 7.4, "100211": 6.3, "100220": 6.3, "100221": 4.9,
  "101000": 9.4, "101001": 8.9, "101010": 8.8, "101011": 7.7, "101020": 7.6, "101021": 6.7,
  "101100": 8.6, "101101": 7.6, "101110": 7.4, "101111": 5.8, "101120": 5.9, "101121": 5,
  "101200": 7.2, "101201": 5.7, "101210": 5.7, "101211": 5.2, "101220": 5.2, "101221": 2.5,
  "102001": 8.3, "102011": 7, "102021": 5.4, "102101": 6.5, "102111": 5.8, "102121": 2.6,
  "102201": 5.3, "102211": 2.1, "102221": 1.3,
  "110000": 9.5, "110001": 9, "110010": 8.8, "110011": 7.6, "110020": 7.6, "110021": 7,
  "110100": 9, "110101": 7.7, "110110": 7.5, "110111": 6.2, "110120": 6.1, "110121": 5.3,
  "110200": 7.7, "110201": 6.6, "110210": 6.8, "110211": 5.9, "110220": 5.2, "110221": 3,
  "111000": 8.9, "111001": 7.8, "111010": 7.6, "111011": 6.7, "111020": 6.2, "111021": 5.8,
  "111100": 7.4, "111101": 5.9, "111110": 5.7, "111111": 5.7, "111120": 4.7, "111121": 2.3,
  "111200": 6.1, "111201": 5.2, "111210": 5.7, "111211": 2.9, "111220": 2.4, "111221": 1.6,
  "112001": 7.1, "112011": 5.9, "112021": 3, "112101": 5.8, "112111": 2.6, "112121": 1.5,
  "112201": 2.3, "112211": 1.3, "112221": 0.6,
  "200000": 9.3, "200001": 8.7, "200010": 8.6, "200011": 7.2, "200020": 7.5, "200021": 5.8,
  "200100": 8.6, "200101": 7.4, "200110": 7.4, "200111": 6.1, "200120": 5.6, "200121": 3.4,
  "200200": 7, "200201": 5.4, "200210": 5.2, "200211": 4, "200220": 4, "200221": 2.2,
  "201000": 8.5, "201001": 7.5, "201010": 7.4, "201011": 5.5, "201020": 6.2, "201021": 5.1,
  "201100": 7.2, "201101": 5.7, "201110": 5.5, "201111": 4.1, "201120": 4.6, "201121": 1.9,
  "201200": 5.3, "201201": 3.6, "201210": 3.4, "201211": 1.9, "201220": 1.9, "201221": 0.8,
  "202001": 6.4, "202011": 5.1, "202021": 2, "202101": 4.7, "202111": 2.1, "202121": 1.1,
  "202201": 2.4, "202211": 0.9, "202221": 0.4,
  "210000": 8.8, "210001": 7.5, "210010": 7.3, "210011": 5.3, "210020": 6, "210021": 5,
  "210100": 7.3, "210101": 5.5, "210110": 5.9, "210111": 4, "210120": 4.1, "210121": 2,
  "210200": 5.4, "210201": 4.3, "210210": 4.5, "210211": 2.2, "210220": 2, "210221": 1.1,
  "211000": 7.5, "211001": 5.5, "211010": 5.8, "211011": 4.5, "211020": 4, "211021": 2.1,
  "211100": 6.1, "211101": 5.1, "211110": 4.8, "211111": 1.8, "211120": 2, "211121": 0.9,
  "211200": 4.6, "211201": 1.8, "211210": 1.7, "211211": 0.7, "211220": 0.8, "211221": 0.2,
  "212001": 5.3, "212011": 2.4, "212021": 1.4, "212101": 2.4, "212111": 1.2, "212121": 0.5,
  "212201": 1, "212211": 0.3, "212221": 0.1,
};

/**
 * Severity level of each value within its metric, as the specification's
 * calculator defines them: steps of 0.1, with SC starting one step below SI
 * and SA. Published scores depend on this floating-point arithmetic at
 * rounding boundaries (x.x5), so the levels, the order of the sums and the
 * 0.1 step below are kept exactly; integer steps change some scores by 0.1.
 */
const LEVEL = {
  attack_vector: { N: 0.0, A: 0.1, L: 0.2, P: 0.3 },
  attack_complexity: { L: 0.0, H: 0.1 },
  attack_requirements: { N: 0.0, P: 0.1 },
  privileges_required: { N: 0.0, L: 0.1, H: 0.2 },
  user_interaction: { N: 0.0, P: 0.1, A: 0.2 },
  vulnerable_confidentiality: { H: 0.0, L: 0.1, N: 0.2 },
  vulnerable_integrity: { H: 0.0, L: 0.1, N: 0.2 },
  vulnerable_availability: { H: 0.0, L: 0.1, N: 0.2 },
  subsequent_confidentiality: { H: 0.1, L: 0.2, N: 0.3 },
  subsequent_integrity: { H: 0.1, L: 0.2, N: 0.3 },
  subsequent_availability: { H: 0.1, L: 0.2, N: 0.3 },
} as const;
const STEP = 0.1;

type MetricGroup = readonly Cvss40Metric[];
const EQ1_METRICS: MetricGroup = [
  "attack_vector",
  "privileges_required",
  "user_interaction",
];
const EQ2_METRICS: MetricGroup = ["attack_complexity", "attack_requirements"];
const EQ3_METRICS: MetricGroup = [
  "vulnerable_confidentiality",
  "vulnerable_integrity",
  "vulnerable_availability",
];
const EQ4_METRICS: MetricGroup = [
  "subsequent_confidentiality",
  "subsequent_integrity",
  "subsequent_availability",
];

type PartialVector = Partial<Cvss40Breakdown>;

/**
 * Highest-severity vectors of each macrovector level, in the specification's
 * order (max_composed.js). Only the entries a base vector can reach are
 * kept: with CR/IR/AR at H, EQ3+EQ6 is 0+0, 1+0 or 2+1, and without the
 * modified Safety values EQ4 is 1 or 2.
 */
const HIGHEST_VECTORS = {
  eq1: {
    0: [
      { attack_vector: "N", privileges_required: "N", user_interaction: "N" },
    ],
    1: [
      { attack_vector: "A", privileges_required: "N", user_interaction: "N" },
      { attack_vector: "N", privileges_required: "L", user_interaction: "N" },
      { attack_vector: "N", privileges_required: "N", user_interaction: "P" },
    ],
    2: [
      { attack_vector: "P", privileges_required: "N", user_interaction: "N" },
      { attack_vector: "A", privileges_required: "L", user_interaction: "P" },
    ],
  },
  eq2: {
    0: [{ attack_complexity: "L", attack_requirements: "N" }],
    1: [
      { attack_complexity: "H", attack_requirements: "N" },
      { attack_complexity: "L", attack_requirements: "P" },
    ],
  },
  eq3eq6: {
    "00": [
      {
        vulnerable_confidentiality: "H",
        vulnerable_integrity: "H",
        vulnerable_availability: "H",
      },
    ],
    "10": [
      {
        vulnerable_confidentiality: "L",
        vulnerable_integrity: "H",
        vulnerable_availability: "H",
      },
      {
        vulnerable_confidentiality: "H",
        vulnerable_integrity: "L",
        vulnerable_availability: "H",
      },
    ],
    "21": [
      {
        vulnerable_confidentiality: "L",
        vulnerable_integrity: "L",
        vulnerable_availability: "L",
      },
    ],
  },
  eq4: {
    1: [
      {
        subsequent_confidentiality: "H",
        subsequent_integrity: "H",
        subsequent_availability: "H",
      },
    ],
    2: [
      {
        subsequent_confidentiality: "L",
        subsequent_integrity: "L",
        subsequent_availability: "L",
      },
    ],
  },
} as const satisfies {
  eq1: Record<number, readonly PartialVector[]>;
  eq2: Record<number, readonly PartialVector[]>;
  eq3eq6: Record<string, readonly PartialVector[]>;
  eq4: Record<number, readonly PartialVector[]>;
};

/** Depth of each macrovector in severity steps, plus one (max_severity.js). */
const DEPTH = {
  eq1: { 0: 1, 1: 4, 2: 5 },
  eq2: { 0: 1, 1: 2 },
  eq3eq6: { "00": 7, "01": 6, "10": 8, "11": 8, "21": 10 },
  eq4: { 0: 6, 1: 5, 2: 4 },
} as const;

type Levels = {
  eq1: 0 | 1 | 2;
  eq2: 0 | 1;
  eq3: 0 | 1 | 2;
  eq4: 1 | 2;
  eq5: 0;
  eq6: 0 | 1;
};

const macrovectorLevels = (v: Cvss40Breakdown): Levels => {
  const networkOrNoPrivilegeOrNoInteraction =
    v.attack_vector === "N" ||
    v.privileges_required === "N" ||
    v.user_interaction === "N";
  const anyVulnerableHigh =
    v.vulnerable_confidentiality === "H" ||
    v.vulnerable_integrity === "H" ||
    v.vulnerable_availability === "H";
  return {
    eq1:
      v.attack_vector === "N" &&
      v.privileges_required === "N" &&
      v.user_interaction === "N"
        ? 0
        : networkOrNoPrivilegeOrNoInteraction && v.attack_vector !== "P"
          ? 1
          : 2,
    eq2: v.attack_complexity === "L" && v.attack_requirements === "N" ? 0 : 1,
    eq3:
      v.vulnerable_confidentiality === "H" && v.vulnerable_integrity === "H"
        ? 0
        : anyVulnerableHigh
          ? 1
          : 2,
    eq4:
      v.subsequent_confidentiality === "H" ||
      v.subsequent_integrity === "H" ||
      v.subsequent_availability === "H"
        ? 1
        : 2,
    // Exploit Maturity defaults to Attacked.
    eq5: 0,
    // With CR/IR/AR at their High default, EQ6 is 0 when any vulnerable
    // system impact is High.
    eq6: anyVulnerableHigh ? 0 : 1,
  };
};

const keyOf = (l: {
  eq1: number;
  eq2: number;
  eq3: number;
  eq4: number;
  eq5: number;
  eq6: number;
}) => `${l.eq1}${l.eq2}${l.eq3}${l.eq4}${l.eq5}${l.eq6}`;

const distance = (
  vector: Cvss40Breakdown,
  highest: PartialVector,
  metrics: MetricGroup,
): number =>
  metrics.reduce((sum, metric) => {
    const levels: Record<string, number> = LEVEL[metric];
    return sum + (levels[vector[metric]] - levels[highest[metric]!]);
  }, 0);

export const calculateCvss40BaseScore = (metrics: Cvss40Breakdown): number => {
  if (CVSS40_IMPACT_METRICS.every((metric) => metrics[metric] === "N")) {
    return 0;
  }

  const levels = macrovectorLevels(metrics);
  const score = MACROVECTOR_SCORES[keyOf(levels)];
  const eq3eq6 = `${levels.eq3}${levels.eq6}` as keyof typeof DEPTH.eq3eq6;

  // Score of the next lower macrovector along each EQ, when one exists.
  const lower = (change: Partial<Record<keyof Levels, number>>) =>
    MACROVECTOR_SCORES[keyOf({ ...levels, ...change })] as number | undefined;
  let lowerEq3eq6: number | undefined;
  if (eq3eq6 === "00") {
    // Two lower neighbours; the specification compares them with a plain
    // ">" and falls back to the second one, including when the first is
    // missing. Kept as specified.
    const viaEq6 = lower({ eq6: 1 });
    const viaEq3 = lower({ eq3: 1 });
    lowerEq3eq6 =
      viaEq6 !== undefined && viaEq3 !== undefined && viaEq6 > viaEq3
        ? viaEq6
        : viaEq3;
  } else if (eq3eq6 === "01" || eq3eq6 === "11") {
    lowerEq3eq6 = lower({ eq3: levels.eq3 + 1 });
  } else if (eq3eq6 === "10") {
    lowerEq3eq6 = lower({ eq6: 1 });
  } else {
    lowerEq3eq6 = undefined;
  }

  // Pick the first highest-severity vector of this macrovector that the
  // scored vector does not exceed on any metric; if none qualifies, the
  // specification keeps the last candidate.
  const candidates = HIGHEST_VECTORS.eq1[levels.eq1].flatMap((eq1) =>
    HIGHEST_VECTORS.eq2[levels.eq2].flatMap((eq2) =>
      HIGHEST_VECTORS.eq3eq6[eq3eq6 as "00" | "10" | "21"].flatMap((eq3) =>
        HIGHEST_VECTORS.eq4[levels.eq4].map((eq4): PartialVector => ({
          ...eq1,
          ...eq2,
          ...eq3,
          ...eq4,
        })),
      ),
    ),
  );
  const highest =
    candidates.find((candidate) =>
      METRICS.every((metric) => distance(metrics, candidate, [metric]) >= 0),
    ) ?? candidates[candidates.length - 1];

  const groups: Array<{
    lowerScore: number | undefined;
    distance: number;
    depth: number;
  }> = [
    {
      lowerScore: lower({ eq1: levels.eq1 + 1 }),
      distance: distance(metrics, highest, EQ1_METRICS),
      depth: DEPTH.eq1[levels.eq1],
    },
    {
      lowerScore: lower({ eq2: levels.eq2 + 1 }),
      distance: distance(metrics, highest, EQ2_METRICS),
      depth: DEPTH.eq2[levels.eq2],
    },
    {
      lowerScore: lowerEq3eq6,
      distance: distance(metrics, highest, EQ3_METRICS),
      depth: DEPTH.eq3eq6[eq3eq6],
    },
    {
      lowerScore: lower({ eq4: levels.eq4 + 1 }),
      distance: distance(metrics, highest, EQ4_METRICS),
      depth: DEPTH.eq4[levels.eq4],
    },
    // EQ5 always contributes a distance of zero, but an existing lower
    // macrovector still counts toward the mean.
    {
      lowerScore: lower({ eq5: 1 }),
      distance: 0,
      depth: 1,
    },
  ];

  const existing = groups.filter((group) => group.lowerScore !== undefined);
  const meanDistance =
    existing.length === 0
      ? 0
      : existing.reduce(
          (sum, group) =>
            sum +
            (score - group.lowerScore!) *
              (group.distance / (group.depth * STEP)),
          0,
        ) / existing.length;

  const value = Math.min(10, Math.max(0, score - meanDistance));
  return Math.round(value * 10) / 10;
};

/** CVSS 4.0 uses the same qualitative scale as 3.1. */
export const getCvss40Severity = (score: number): FindingSeverity =>
  getCvss31Severity(score);

export const calculateCvss40 = (metrics: Cvss40Breakdown) => {
  const score = calculateCvss40BaseScore(metrics);
  return {
    score,
    severity: getCvss40Severity(score),
    vector: getCvss40Vector(metrics),
  };
};

/**
 * Why a metric has its value: cited reproduction steps (numbered from 1),
 * or a stated assumption.
 */
export type Cvss40MetricBasis =
  | { kind: "evidence"; steps: readonly number[]; note?: string }
  | { kind: "assumption"; note: string };

export type Cvss40Basis = Record<Cvss40Metric, Cvss40MetricBasis>;

export type Cvss40BasisIssue = { metric: Cvss40Metric; message: string };

/**
 * Every metric needs a basis. Evidence must cite existing steps, an
 * assumption must say what was assumed, and an impact metric rated High must
 * cite a step: an assumed High impact is how scores drift above what the
 * evidence supports.
 */
export const findCvss40BasisIssues = (
  metrics: Cvss40Breakdown,
  basis: Partial<Cvss40Basis>,
  stepCount: number,
): Cvss40BasisIssue[] => {
  const issues: Cvss40BasisIssue[] = [];
  for (const metric of METRICS) {
    const abbreviation = CVSS40_METRIC_ABBREVIATIONS[metric];
    // Runtime data may not match the type: check every field before use.
    const entry = basis[metric] as
      { kind?: unknown; steps?: unknown; note?: unknown } | null | undefined;
    if (!entry || typeof entry !== "object") {
      issues.push({ metric, message: `${abbreviation} has no basis.` });
      continue;
    }
    if (entry.kind === "evidence") {
      const steps: unknown[] = Array.isArray(entry.steps) ? entry.steps : [];
      if (steps.length === 0) {
        issues.push({ metric, message: `${abbreviation} cites no step.` });
      }
      const unknown = [
        ...new Set(
          steps.filter(
            (step) =>
              typeof step !== "number" ||
              !Number.isInteger(step) ||
              step < 1 ||
              step > stepCount,
          ),
        ),
      ];
      // A citation that is not a step number could be any text, even a
      // secret, so it is not repeated.
      if (unknown.some((step) => !Number.isInteger(step))) {
        issues.push({
          metric,
          message: `${abbreviation} cites an invalid step.`,
        });
      } else if (unknown.length > 0) {
        issues.push({
          metric,
          message: `${abbreviation} cites a step that does not exist: ${unknown.map(String).join(", ")}.`,
        });
      }
    } else if (entry.kind === "assumption") {
      if (typeof entry.note !== "string" || !entry.note.trim()) {
        issues.push({
          metric,
          message: `${abbreviation} is an assumption with no explanation.`,
        });
      }
      if (
        (CVSS40_IMPACT_METRICS as readonly Cvss40Metric[]).includes(metric) &&
        metrics[metric] === "H"
      ) {
        issues.push({
          metric,
          message: `${abbreviation} is rated High, so it must cite a step.`,
        });
      }
    } else {
      issues.push({
        metric,
        message: `${abbreviation} has an unknown basis kind.`,
      });
    }
  }
  return issues;
};
