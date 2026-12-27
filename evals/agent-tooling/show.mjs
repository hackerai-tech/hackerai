#!/usr/bin/env node
// Prints one trial as a readable list of steps: show.mjs <trial directory> [output characters]
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseTranscript } from "./lib/trial.mjs";

const [dir, limit = "300"] = process.argv.slice(2);
const events = readFileSync(join(dir, "transcript.jsonl"), "utf8")
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line));
const { calls, final } = parseTranscript(events);
for (const call of calls) {
  console.log(
    `\n${call.isError ? "✗" : "•"} ${call.name} ${call.input.command ?? JSON.stringify(call.input)}`.slice(
      0,
      900,
    ),
  );
  console.log(call.output.slice(0, Number(limit)).replace(/^/gm, "    "));
}
console.log(`\n=== final\n${final}`);
const { checks, error } = JSON.parse(
  readFileSync(join(dir, "record.json"), "utf8"),
);
console.log("\n=== checks", checks ?? error);
