#!/usr/bin/env node
// Copies the live agent configuration into an editable candidate directory.
//   node evals/agent-tooling/snapshot.mjs baseline
//   node evals/agent-tooling/snapshot.mjs my-idea --from baseline
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { candidatesDir, repoRoot, stateDir } from "./lib/paths.mjs";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { from: { type: "string" } },
});
const [name] = positionals;
if (!name) throw new Error("Usage: snapshot.mjs <name> [--from <candidate>]");
const target = join(candidatesDir, name);
if (existsSync(target)) throw new Error(`${target} already exists`);
mkdirSync(candidatesDir, { recursive: true, mode: 0o700 });

if (values.from) {
  cpSync(join(candidatesDir, values.from), target, { recursive: true });
  console.log(target);
  process.exit(0);
}

const home = homedir();
const copy = (from, to, filter) => {
  if (existsSync(from))
    cpSync(from, join(target, to), {
      recursive: true,
      dereference: true,
      filter,
    });
};
const clean = (path) =>
  !/\/(\.trash|synced|__pycache__|node_modules|\.git)(\/|$)/.test(path);
copy(join(home, ".claude/CLAUDE.md"), "home/.claude/CLAUDE.md");
copy(join(home, ".zshrc"), "home/.zshrc");
// Take only the hooks from the live settings; the rest can hold credentials.
const settingsFile = join(home, ".claude/settings.json");
const { hooks } = existsSync(settingsFile)
  ? JSON.parse(readFileSync(settingsFile, "utf8"))
  : {};
if (hooks) {
  mkdirSync(join(target, "home/.claude"), { recursive: true });
  writeFileSync(
    join(target, "home/.claude/settings.json"),
    JSON.stringify({ hooks }, null, 2) + "\n",
  );
  copy(join(home, ".claude/hooks"), "home/.claude/hooks", clean);
}
// Machine-specific folders stay out of this repository: {"memory": "<path>",
// "helpers": ["<path>"]}, both relative to your home.
const configFile = join(stateDir, "snapshot.json");
const { memory, helpers = [] } = existsSync(configFile)
  ? JSON.parse(readFileSync(configFile, "utf8"))
  : {};
if (memory) copy(join(home, memory), "home/.claude/memory", clean);
for (const folder of helpers)
  copy(
    join(home, folder),
    `home/${folder}`,
    (path) =>
      clean(path) && (statSync(path).isDirectory() || /\.(py|md)$/.test(path)),
  );
for (const path of [
  "AGENTS.md",
  "CLAUDE.md",
  "pull_request_template.md",
  ".agents",
  ".claude",
])
  copy(join(repoRoot, path), `repo/${path}`, clean);
const list = (path, options) =>
  existsSync(path) ? readdirSync(path, options) : [];
for (const skill of list(join(home, ".claude/skills")))
  if (
    !skill.startsWith(".") &&
    skill !== "synced" &&
    existsSync(join(home, ".claude/skills", skill))
  )
    copy(join(home, ".claude/skills", skill), `skills/${skill}`, clean);

// The T3 Code prompt and MCP schemas are not files on disk. Recover them from
// the newest recorded requests so trials see the text agents really receive.
const transcripts = list(join(home, ".claude/projects"), {
  recursive: true,
})
  .filter((path) => path.endsWith(".jsonl"))
  .map((path) => join(home, ".claude/projects", path))
  .map((path) => ({ path, time: statSync(path).mtimeMs }))
  .sort((a, b) => b.time - a.time);
let append;
const servers = {};
const addTool = ({ name: full, description, parameters, input_schema }) => {
  const [, server, tool] =
    full?.match(/^mcp__(t3-code|trigger-production)__(.+)$/) ?? [];
  if (server)
    (servers[server] ??= new Map()).has(tool) ||
      servers[server].set(tool, {
        name: tool,
        description,
        inputSchema: parameters ?? input_schema,
      });
};
for (const { path } of transcripts.slice(0, 500)) {
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (line.startsWith('{"type":"api-request-shape"')) {
      const { shape } = JSON.parse(line);
      const system = shape.system.map((part) => part.text).join("\n\n");
      const start = system.indexOf("<runtime_info>");
      if (!append && start >= 0) append = system.slice(start);
      shape.tools?.forEach(addTool);
    } else if (line.includes("<function>{") && line.includes("mcp__")) {
      for (const block of JSON.parse(line).message?.content ?? [])
        for (const part of [block.content ?? []].flat())
          for (const [, json] of (part.text ?? "").matchAll(
            /<function>(\{.*?\})<\/function>/g,
          ))
            try {
              addTool(JSON.parse(json));
            } catch {}
    }
  }
}
if (append) writeFileSync(join(target, "append-system-prompt.md"), append);
mkdirSync(join(target, "mcp"), { recursive: true });
for (const [server, tools] of Object.entries(servers))
  writeFileSync(
    join(target, `mcp/${server}.json`),
    JSON.stringify(
      {
        tools: [...tools.values()].sort((a, b) => a.name.localeCompare(b.name)),
      },
      null,
      2,
    ),
  );
writeFileSync(
  join(target, "candidate.json"),
  JSON.stringify({ env: {} }, null, 2),
);
console.log(
  target,
  Object.fromEntries(
    Object.entries(servers).map(([key, tools]) => [key, tools.size]),
  ),
  `append prompt: ${append?.length ?? 0} chars`,
);
