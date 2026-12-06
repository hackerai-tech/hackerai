// Copyright FIRST, Red Hat, and contributors
// SPDX-License-Identifier: BSD-2-Clause
//
// Redistribution and use in source and binary forms, with or without
// modification, are permitted provided that the following conditions are met:
//
// 1. Redistributions of source code must retain the above copyright notice, this
//    list of conditions and the following disclaimer.
//
// 2. Redistributions in binary form must reproduce the above copyright notice,
//    this list of conditions and the following disclaimer in the documentation
//    and/or other materials provided with the distribution.
//
// THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
// AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
// IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
// DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE
// FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
// DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
// SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
// CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
// OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
// OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
//
// Test-only reference for the CVSS 4.0 base score: a close port of the FIRST
// CVSS v4.0 calculator (cvss_score.js, cvss_lookup.js, max_composed.js,
// max_severity.js; https://www.first.org/cvss/calculator/4.0). Its control
// flow and its 0.1-step severity levels are kept as published, with implicit
// globals made local, so it stays an independent check on
// lib/findings/cvss40.ts. Do not import it from application code.
"use strict";

// prettier-ignore
const cvssLookup = {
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

const maxComposed = {
  eq1: {
    0: ["AV:N/PR:N/UI:N/"],
    1: ["AV:A/PR:N/UI:N/", "AV:N/PR:L/UI:N/", "AV:N/PR:N/UI:P/"],
    2: ["AV:P/PR:N/UI:N/", "AV:A/PR:L/UI:P/"],
  },
  eq2: {
    0: ["AC:L/AT:N/"],
    1: ["AC:H/AT:N/", "AC:L/AT:P/"],
  },
  eq3: {
    0: {
      0: ["VC:H/VI:H/VA:H/CR:H/IR:H/AR:H/"],
      1: ["VC:H/VI:H/VA:L/CR:M/IR:M/AR:H/", "VC:H/VI:H/VA:H/CR:M/IR:M/AR:M/"],
    },
    1: {
      0: ["VC:L/VI:H/VA:H/CR:H/IR:H/AR:H/", "VC:H/VI:L/VA:H/CR:H/IR:H/AR:H/"],
      1: [
        "VC:L/VI:H/VA:L/CR:H/IR:M/AR:H/",
        "VC:L/VI:H/VA:H/CR:H/IR:M/AR:M/",
        "VC:H/VI:L/VA:H/CR:M/IR:H/AR:M/",
        "VC:H/VI:L/VA:L/CR:M/IR:H/AR:H/",
        "VC:L/VI:L/VA:H/CR:H/IR:H/AR:M/",
      ],
    },
    2: { 1: ["VC:L/VI:L/VA:L/CR:H/IR:H/AR:H/"] },
  },
  eq4: {
    0: ["SC:H/SI:S/SA:S/"],
    1: ["SC:H/SI:H/SA:H/"],
    2: ["SC:L/SI:L/SA:L/"],
  },
  eq5: {
    0: ["E:A/"],
    1: ["E:P/"],
    2: ["E:U/"],
  },
};

const maxSeverity = {
  eq1: { 0: 1, 1: 4, 2: 5 },
  eq2: { 0: 1, 1: 2 },
  eq3eq6: { 0: { 0: 7, 1: 6 }, 1: { 0: 8, 1: 8 }, 2: { 1: 10 } },
  eq4: { 0: 6, 1: 5, 2: 4 },
  eq5: { 0: 1, 1: 1, 2: 1 },
};

// The calculator's defaults: base metrics as given, everything else "X".
// prettier-ignore
const NOT_DEFINED = [
  "S", "AU", "R", "V", "RE", "U", "MAV", "MAC", "MAT", "MPR", "MUI", "MVC",
  "MVI", "MVA", "MSC", "MSI", "MSA", "CR", "IR", "AR", "E",
];

function m(cvssSelected, metric) {
  const selected = cvssSelected[metric];
  if (metric === "E" && selected === "X") return "A";
  if (metric === "CR" && selected === "X") return "H";
  if (metric === "IR" && selected === "X") return "H";
  if (metric === "AR" && selected === "X") return "H";
  if (Object.keys(cvssSelected).includes("M" + metric)) {
    const modified = cvssSelected["M" + metric];
    if (modified !== "X") return modified;
  }
  return selected;
}

function extractValueMetric(metric, str) {
  const extracted = str.slice(str.indexOf(metric) + metric.length + 1);
  return extracted.indexOf("/") > 0
    ? extracted.substring(0, extracted.indexOf("/"))
    : extracted;
}

function macroVector(s) {
  let eq1, eq2, eq3, eq4, eq5, eq6;
  if (m(s, "AV") == "N" && m(s, "PR") == "N" && m(s, "UI") == "N") {
    eq1 = "0";
  } else if (
    (m(s, "AV") == "N" || m(s, "PR") == "N" || m(s, "UI") == "N") &&
    !(m(s, "AV") == "N" && m(s, "PR") == "N" && m(s, "UI") == "N") &&
    !(m(s, "AV") == "P")
  ) {
    eq1 = "1";
  } else if (
    m(s, "AV") == "P" ||
    !(m(s, "AV") == "N" || m(s, "PR") == "N" || m(s, "UI") == "N")
  ) {
    eq1 = "2";
  }

  if (m(s, "AC") == "L" && m(s, "AT") == "N") {
    eq2 = "0";
  } else if (!(m(s, "AC") == "L" && m(s, "AT") == "N")) {
    eq2 = "1";
  }

  if (m(s, "VC") == "H" && m(s, "VI") == "H") {
    eq3 = 0;
  } else if (
    !(m(s, "VC") == "H" && m(s, "VI") == "H") &&
    (m(s, "VC") == "H" || m(s, "VI") == "H" || m(s, "VA") == "H")
  ) {
    eq3 = 1;
  } else if (!(m(s, "VC") == "H" || m(s, "VI") == "H" || m(s, "VA") == "H")) {
    eq3 = 2;
  }

  if (m(s, "MSI") == "S" || m(s, "MSA") == "S") {
    eq4 = 0;
  } else if (
    !(m(s, "MSI") == "S" || m(s, "MSA") == "S") &&
    (m(s, "SC") == "H" || m(s, "SI") == "H" || m(s, "SA") == "H")
  ) {
    eq4 = 1;
  } else if (
    !(m(s, "MSI") == "S" || m(s, "MSA") == "S") &&
    !(m(s, "SC") == "H" || m(s, "SI") == "H" || m(s, "SA") == "H")
  ) {
    eq4 = 2;
  }

  if (m(s, "E") == "A") {
    eq5 = 0;
  } else if (m(s, "E") == "P") {
    eq5 = 1;
  } else if (m(s, "E") == "U") {
    eq5 = 2;
  }

  if (
    (m(s, "CR") == "H" && m(s, "VC") == "H") ||
    (m(s, "IR") == "H" && m(s, "VI") == "H") ||
    (m(s, "AR") == "H" && m(s, "VA") == "H")
  ) {
    eq6 = 0;
  } else {
    eq6 = 1;
  }

  return eq1 + eq2 + eq3 + eq4 + eq5 + eq6;
}

function getEQMaxes(macro, eq) {
  return maxComposed["eq" + eq][macro[eq - 1]];
}

function cvssScore(cvssSelected, lookup, maxSeverityData, macroVectorResult) {
  const AV_levels = { N: 0.0, A: 0.1, L: 0.2, P: 0.3 };
  const PR_levels = { N: 0.0, L: 0.1, H: 0.2 };
  const UI_levels = { N: 0.0, P: 0.1, A: 0.2 };
  const AC_levels = { L: 0.0, H: 0.1 };
  const AT_levels = { N: 0.0, P: 0.1 };
  const VC_levels = { H: 0.0, L: 0.1, N: 0.2 };
  const VI_levels = { H: 0.0, L: 0.1, N: 0.2 };
  const VA_levels = { H: 0.0, L: 0.1, N: 0.2 };
  const SC_levels = { H: 0.1, L: 0.2, N: 0.3 };
  const SI_levels = { S: 0.0, H: 0.1, L: 0.2, N: 0.3 };
  const SA_levels = { S: 0.0, H: 0.1, L: 0.2, N: 0.3 };
  const CR_levels = { H: 0.0, M: 0.1, L: 0.2 };
  const IR_levels = { H: 0.0, M: 0.1, L: 0.2 };
  const AR_levels = { H: 0.0, M: 0.1, L: 0.2 };

  if (
    ["VC", "VI", "VA", "SC", "SI", "SA"].every(
      (metric) => m(cvssSelected, metric) == "N",
    )
  ) {
    return 0.0;
  }

  let value = lookup[macroVectorResult];

  const eq1 = parseInt(macroVectorResult[0]);
  const eq2 = parseInt(macroVectorResult[1]);
  const eq3 = parseInt(macroVectorResult[2]);
  const eq4 = parseInt(macroVectorResult[3]);
  const eq5 = parseInt(macroVectorResult[4]);
  const eq6 = parseInt(macroVectorResult[5]);

  const eq1_next_lower_macro = "".concat(eq1 + 1, eq2, eq3, eq4, eq5, eq6);
  const eq2_next_lower_macro = "".concat(eq1, eq2 + 1, eq3, eq4, eq5, eq6);

  let eq3eq6_next_lower_macro;
  let eq3eq6_next_lower_macro_left;
  let eq3eq6_next_lower_macro_right;
  if (eq3 == 1 && eq6 == 1) {
    eq3eq6_next_lower_macro = "".concat(eq1, eq2, eq3 + 1, eq4, eq5, eq6);
  } else if (eq3 == 0 && eq6 == 1) {
    eq3eq6_next_lower_macro = "".concat(eq1, eq2, eq3 + 1, eq4, eq5, eq6);
  } else if (eq3 == 1 && eq6 == 0) {
    eq3eq6_next_lower_macro = "".concat(eq1, eq2, eq3, eq4, eq5, eq6 + 1);
  } else if (eq3 == 0 && eq6 == 0) {
    eq3eq6_next_lower_macro_left = "".concat(eq1, eq2, eq3, eq4, eq5, eq6 + 1);
    eq3eq6_next_lower_macro_right = "".concat(eq1, eq2, eq3 + 1, eq4, eq5, eq6);
  } else {
    eq3eq6_next_lower_macro = "".concat(eq1, eq2, eq3 + 1, eq4, eq5, eq6 + 1);
  }

  const eq4_next_lower_macro = "".concat(eq1, eq2, eq3, eq4 + 1, eq5, eq6);
  const eq5_next_lower_macro = "".concat(eq1, eq2, eq3, eq4, eq5 + 1, eq6);

  const score_eq1_next_lower_macro = lookup[eq1_next_lower_macro];
  const score_eq2_next_lower_macro = lookup[eq2_next_lower_macro];

  let score_eq3eq6_next_lower_macro;
  if (eq3 == 0 && eq6 == 0) {
    const left = lookup[eq3eq6_next_lower_macro_left];
    const right = lookup[eq3eq6_next_lower_macro_right];
    score_eq3eq6_next_lower_macro = left > right ? left : right;
  } else {
    score_eq3eq6_next_lower_macro = lookup[eq3eq6_next_lower_macro];
  }

  const score_eq4_next_lower_macro = lookup[eq4_next_lower_macro];
  const score_eq5_next_lower_macro = lookup[eq5_next_lower_macro];

  const eq1_maxes = getEQMaxes(macroVectorResult, 1);
  const eq2_maxes = getEQMaxes(macroVectorResult, 2);
  const eq3_eq6_maxes = getEQMaxes(macroVectorResult, 3)[macroVectorResult[5]];
  const eq4_maxes = getEQMaxes(macroVectorResult, 4);
  const eq5_maxes = getEQMaxes(macroVectorResult, 5);

  const max_vectors = [];
  for (const eq1_max of eq1_maxes) {
    for (const eq2_max of eq2_maxes) {
      for (const eq3_eq6_max of eq3_eq6_maxes) {
        for (const eq4_max of eq4_maxes) {
          for (const eq5max of eq5_maxes) {
            max_vectors.push(
              eq1_max + eq2_max + eq3_eq6_max + eq4_max + eq5max,
            );
          }
        }
      }
    }
  }

  let d = {};
  for (let i = 0; i < max_vectors.length; i++) {
    const max_vector = max_vectors[i];
    const dist = (levels, metric) =>
      levels[m(cvssSelected, metric)] -
      levels[extractValueMetric(metric, max_vector)];
    d = {
      AV: dist(AV_levels, "AV"),
      PR: dist(PR_levels, "PR"),
      UI: dist(UI_levels, "UI"),
      AC: dist(AC_levels, "AC"),
      AT: dist(AT_levels, "AT"),
      VC: dist(VC_levels, "VC"),
      VI: dist(VI_levels, "VI"),
      VA: dist(VA_levels, "VA"),
      SC: dist(SC_levels, "SC"),
      SI: dist(SI_levels, "SI"),
      SA: dist(SA_levels, "SA"),
      CR: dist(CR_levels, "CR"),
      IR: dist(IR_levels, "IR"),
      AR: dist(AR_levels, "AR"),
    };
    if (Object.values(d).some((met) => met < 0)) {
      continue;
    }
    break;
  }

  const current_severity_distance_eq1 = d.AV + d.PR + d.UI;
  const current_severity_distance_eq2 = d.AC + d.AT;
  const current_severity_distance_eq3eq6 =
    d.VC + d.VI + d.VA + d.CR + d.IR + d.AR;
  const current_severity_distance_eq4 = d.SC + d.SI + d.SA;

  const step = 0.1;

  const available_distance_eq1 = value - score_eq1_next_lower_macro;
  const available_distance_eq2 = value - score_eq2_next_lower_macro;
  const available_distance_eq3eq6 = value - score_eq3eq6_next_lower_macro;
  const available_distance_eq4 = value - score_eq4_next_lower_macro;
  const available_distance_eq5 = value - score_eq5_next_lower_macro;

  let n_existing_lower = 0;
  let normalized_severity_eq1 = 0;
  let normalized_severity_eq2 = 0;
  let normalized_severity_eq3eq6 = 0;
  let normalized_severity_eq4 = 0;
  let normalized_severity_eq5 = 0;

  const maxSeverity_eq1 = maxSeverityData.eq1[eq1] * step;
  const maxSeverity_eq2 = maxSeverityData.eq2[eq2] * step;
  const maxSeverity_eq3eq6 = maxSeverityData.eq3eq6[eq3][eq6] * step;
  const maxSeverity_eq4 = maxSeverityData.eq4[eq4] * step;

  if (!isNaN(available_distance_eq1)) {
    n_existing_lower = n_existing_lower + 1;
    normalized_severity_eq1 =
      available_distance_eq1 *
      (current_severity_distance_eq1 / maxSeverity_eq1);
  }
  if (!isNaN(available_distance_eq2)) {
    n_existing_lower = n_existing_lower + 1;
    normalized_severity_eq2 =
      available_distance_eq2 *
      (current_severity_distance_eq2 / maxSeverity_eq2);
  }
  if (!isNaN(available_distance_eq3eq6)) {
    n_existing_lower = n_existing_lower + 1;
    normalized_severity_eq3eq6 =
      available_distance_eq3eq6 *
      (current_severity_distance_eq3eq6 / maxSeverity_eq3eq6);
  }
  if (!isNaN(available_distance_eq4)) {
    n_existing_lower = n_existing_lower + 1;
    normalized_severity_eq4 =
      available_distance_eq4 *
      (current_severity_distance_eq4 / maxSeverity_eq4);
  }
  if (!isNaN(available_distance_eq5)) {
    n_existing_lower = n_existing_lower + 1;
    normalized_severity_eq5 = available_distance_eq5 * 0;
  }

  const mean_distance =
    n_existing_lower == 0
      ? 0
      : (normalized_severity_eq1 +
          normalized_severity_eq2 +
          normalized_severity_eq3eq6 +
          normalized_severity_eq4 +
          normalized_severity_eq5) /
        n_existing_lower;

  value -= mean_distance;
  if (value < 0) value = 0.0;
  if (value > 10) value = 10.0;
  return Math.round(value * 10) / 10;
}

/** Score base metrics given by abbreviation, e.g. { AV: "N", ... }. */
function scoreBaseVector(baseMetrics) {
  const selected = { ...baseMetrics };
  for (const metric of NOT_DEFINED) selected[metric] = "X";
  return cvssScore(selected, cvssLookup, maxSeverity, macroVector(selected));
}

module.exports = { scoreBaseVector };
