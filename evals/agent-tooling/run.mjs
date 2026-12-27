#!/usr/bin/env node
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { candidatesDir, evalDir, resultsDir } from "./lib/paths.mjs";
import { runTrial } from "./lib/trial.mjs";

const { values } = parseArgs({
  options: {
    candidate: { type: "string", short: "c", default: "baseline" },
    cases: { type: "string", default: "all" },
    trials: { type: "string", short: "n", default: "3" },
    concurrency: { type: "string", short: "j", default: "8" },
    model: { type: "string", default: "claude-opus-5-6" },
    effort: { type: "string", default: "high" },
    label: { type: "string", default: "" },
    keep: { type: "boolean", default: false },
    list: { type: "boolean", default: false },
  },
});

const all = [];
for (const file of readdirSync(join(evalDir, "cases")).sort())
  if (file.endsWith(".mjs")) {
    const loaded = (await import(join(evalDir, "cases", file))).default;
    all.push(...[loaded].flat());
  }
if (values.list) {
  for (const testCase of all)
    console.log(
      `${testCase.id.padEnd(28)} ${(testCase.suite ?? "failing").padEnd(9)} ${testCase.title}`,
    );
  process.exit(0);
}
// Suites: failing (reproduces a real failure), guard (must not regress) and
// held-out (never read while editing a candidate). Otherwise, id prefixes.
const suiteOf = (testCase) => testCase.suite ?? "failing";
const wanted = values.cases.split(",");
const cases = all.filter((testCase) =>
  wanted.some(
    (name) =>
      name === "all" ||
      name === suiteOf(testCase) ||
      testCase.id.startsWith(name),
  ),
);
if (!cases.length) throw new Error(`No case matches ${values.cases}`);
const candidateDir = join(candidatesDir, values.candidate);
if (!existsSync(candidateDir))
  throw new Error(
    `No candidate at ${candidateDir}. Create one with snapshot.mjs.`,
  );
const configFile = join(candidateDir, "candidate.json");
const candidate = existsSync(configFile)
  ? JSON.parse(readFileSync(configFile, "utf8"))
  : {};

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const name = [
  stamp,
  values.candidate,
  values.model.replace("claude-", ""),
  values.label,
]
  .filter(Boolean)
  .join("_");
mkdirSync(resultsDir, { recursive: true, mode: 0o700 });
// Runs started in the same second must not overwrite each other.
const outRoot = mkdtempSync(join(resultsDir, `${name}_`));

// Interleave trials so a rate limit or outage does not fall on one case.
const queue = Array.from({ length: Number(values.trials) }, (_, trial) =>
  cases.map((testCase) => ({ testCase, trial })),
).flat();
const total = queue.length;
const records = [];
async function worker() {
  for (let job; (job = queue.shift());) {
    const options = {
      ...job,
      candidate,
      candidateDir,
      model: values.model,
      effort: values.effort,
      keep: values.keep,
      outDir: join(outRoot, `${job.testCase.id}.${job.trial}`),
    };
    let record;
    try {
      record = await runTrial(options);
    } catch (error) {
      record = {
        case: job.testCase.id,
        status: "error",
        error: String(error.stack).slice(0, 1500),
      };
    }
    records.push(record);
    const failed = Object.entries(record.checks ?? {})
      .filter(([, value]) => value !== true)
      .map(([key, value]) => (value === false ? key : `${key} (${value})`));
    console.log(
      `[${records.length}/${total}] ${record.status.padEnd(5)} ${record.case}.${job.trial} ${record.seconds ?? "-"}s ${failed.join("; ") || record.error || ""}${record.sandbox ? ` ${record.sandbox}` : ""}`,
    );
  }
}
await Promise.all(Array.from({ length: Number(values.concurrency) }, worker));

const rows = cases.map((testCase) => {
  const mine = records.filter((record) => record.case === testCase.id);
  const graded = mine.filter((record) => record.status !== "error");
  const average = (key) =>
    graded.length
      ? graded.reduce((sum, record) => sum + (record[key] ?? 0), 0) /
        graded.length
      : 0;
  return {
    case: testCase.id,
    passed: graded.filter((record) => record.status === "pass").length,
    graded: graded.length,
    errors: mine.length - graded.length,
    calls: Number(average("toolCalls").toFixed(1)),
    seconds: Math.round(average("seconds")),
    listPriceUsd: Number(average("costUsd").toFixed(2)),
  };
});
const passed = rows.reduce((sum, row) => sum + row.passed, 0);
const graded = rows.reduce((sum, row) => sum + row.graded, 0);
const summary = {
  name,
  candidate: values.candidate,
  model: values.model,
  effort: values.effort,
  passed,
  graded,
  score: graded ? passed / graded : null,
  quota: records.findLast((record) => record.quota)?.quota,
  rows,
};
writeFileSync(join(outRoot, "summary.json"), JSON.stringify(summary, null, 2));
console.table(rows);
console.log(
  `${passed}/${graded} passed (${graded ? Math.round((100 * passed) / graded) : 0}%). ${outRoot}`,
);
