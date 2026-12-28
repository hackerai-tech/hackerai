#!/usr/bin/env node
// Shows how a candidate differs from the configuration agents use now, and
// installs it when asked.
//   node evals/agent-tooling/apply.mjs my-idea            show the changes
//   node evals/agent-tooling/apply.mjs my-idea --write    install, with a backup
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { candidatesDir, repoRoot, stateDir } from "./lib/paths.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    base: { type: "string", default: "baseline" },
    write: { type: "boolean", default: false },
  },
});
const [name] = positionals;
if (!name)
  throw new Error(
    "Usage: apply.mjs <candidate> [--base <candidate>] [--write]",
  );
const candidate = join(candidatesDir, name);
const base = join(candidatesDir, values.base);

// Where each layer of a candidate lives. The T3 Code prompt and MCP schemas
// belong to T3 Code, so they are reported but never installed.
const layers = {
  home: homedir(),
  repo: repoRoot,
  skills: join(homedir(), ".claude/skills"),
};
const read = (path) => (existsSync(path) ? readFileSync(path) : null);
const same = (a, b) => (a && b ? a.equals(b) : a === b);

/** Live settings hold more than the candidate does, so add only its hooks. */
function mergeHooks(live, wanted) {
  const settings = JSON.parse(live ?? "{}");
  for (const [event, entries] of Object.entries(JSON.parse(wanted).hooks)) {
    const current = ((settings.hooks ??= {})[event] ??= []);
    const known = new Set(current.map((entry) => JSON.stringify(entry)));
    current.push(
      ...entries.filter((entry) => !known.has(JSON.stringify(entry))),
    );
  }
  return Buffer.from(JSON.stringify(settings, null, 2) + "\n");
}

const changes = [];
const skipped = [];
for (const path of readdirSync(candidate, { recursive: true }).sort()) {
  const source = join(candidate, path);
  if (statSync(source).isDirectory() || path.includes("__pycache__")) continue;
  const before = read(join(base, path));
  const after = read(source);
  if (same(before, after)) continue;
  const [layer, ...rest] = path.split("/");
  if (!layers[layer] || path.startsWith("home/.claude/memory/")) {
    skipped.push(path);
    continue;
  }
  let target = join(layers[layer], ...rest);
  if (existsSync(target)) target = realpathSync(target);
  const live = read(target);
  if (path === "home/.claude/settings.json") {
    const content = mergeHooks(live, after);
    if (!same(live, content)) changes.push({ target, content });
  } else if (!same(live, after)) {
    if (same(live, before)) changes.push({ target, source });
    else skipped.push(`${path} (changed since the snapshot; merge it by hand)`);
  }
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const backup = join(stateDir, "backups", stamp);
for (const { target, source, content } of changes) {
  if (!values.write) {
    const old = existsSync(target) ? target : "/dev/null";
    const diff = spawnSync("diff", ["-u", old, source ?? "-"], {
      input: content,
      encoding: "utf8",
    });
    process.stdout.write(diff.stdout);
    continue;
  }
  if (existsSync(target)) cpSync(target, join(backup, target));
  mkdirSync(dirname(target), { recursive: true });
  if (source) copyFileSync(source, target);
  else writeFileSync(target, content, { mode: 0o600 });
  console.log(`installed ${target}`);
}
for (const path of skipped) console.log(`not installed: ${path}`);
console.log(
  values.write
    ? `Previous files: ${backup}`
    : `${changes.length} file(s) would change. Add --write to install.`,
);
