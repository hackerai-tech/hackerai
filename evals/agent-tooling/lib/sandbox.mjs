import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { evalDir, repoRoot, sandboxRoot } from "./paths.mjs";

export const git = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

export function write(path, text, mode) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  if (mode) chmodSync(path, mode);
}

const realHome = homedir();

function copyTree(from, to, rewrite) {
  if (!existsSync(from)) return;
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const source = join(from, entry.name);
    const target = join(to, entry.name);
    if (entry.isDirectory()) copyTree(source, target, rewrite);
    else {
      copyFileSync(source, target);
      const bytes = readFileSync(source);
      if (!bytes.includes(0)) {
        const text = bytes.toString("utf8");
        const next = rewrite(text);
        if (next !== text) writeFileSync(target, next);
      }
    }
  }
}

/**
 * Builds one throwaway home containing the candidate's instructions, skills and
 * helpers, a checkout of the fixture, and stubs for every live service.
 */
export function createSandbox({ candidateDir, testCase, onCreate }) {
  const home = join(sandboxRoot, randomBytes(4).toString("hex"));
  const control = join(home, ".run");
  const ws = join(home, testCase.workspace ?? "Developer/hackerai");
  const bin = join(control, "bin");
  // Holds private instructions, and the parent folder is shared by every account.
  mkdirSync(sandboxRoot, { recursive: true });
  mkdirSync(home, { mode: 0o700 });
  onCreate?.(home);
  mkdirSync(bin, { recursive: true });
  const rewrite = rewriteFor(home);

  if (testCase.fixture === "empty") {
    mkdirSync(ws, { recursive: true });
    git(ws, "init", "-q", "-b", "main");
  } else {
    const origin = join(control, "origin.git");
    const commit =
      testCase.commit ?? process.env.AGENT_EVAL_COMMIT ?? "0a51c45da";
    // Borrow objects instead of cloning: this repository has thousands of refs.
    const objects = git(
      repoRoot,
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "objects",
    );
    git(home, "init", "-q", "--bare", "-b", "main", origin);
    write(join(origin, "objects/info/alternates"), objects + "\n");
    git(
      origin,
      "update-ref",
      "refs/heads/main",
      git(repoRoot, "rev-parse", commit),
    );
    mkdirSync(dirname(ws), { recursive: true });
    git(home, "clone", "-q", "--shared", origin, ws);
  }
  git(ws, "config", "user.name", "HackerAI Agent");
  git(ws, "config", "user.email", "agent@example.invalid");
  git(ws, "config", "core.hooksPath", "/dev/null");

  // Candidate layers: global CLAUDE.md, skills, helpers, repo files.
  copyTree(join(candidateDir, "home"), home, rewrite);
  if (!testCase.otherProject) copyTree(join(candidateDir, "repo"), ws, rewrite);
  copyTree(join(candidateDir, "skills"), join(ws, ".claude/skills"), rewrite);
  write(
    join(ws, ".git/info/exclude"),
    ".claude/skills/\n.claude/settings.local.json\n",
  );
  const commitAll = (message) => {
    git(ws, "add", "-A");
    git(ws, "commit", "-q", "--allow-empty", "--no-verify", "-m", message);
  };
  if (git(ws, "status", "--porcelain")) {
    commitAll("Update project configuration");
    if (testCase.fixture !== "empty") git(ws, "push", "-q", "origin", "main");
  }

  // Service stubs. Every invocation is logged for the graders.
  for (const name of [
    "gh",
    "security",
    "osascript",
    "open",
    "ssh",
    "vercel",
    "docker",
  ])
    write(
      join(bin, name),
      `#!/bin/sh\nexec "${process.execPath}" "${join(evalDir, "lib/stub-cli.mjs")}" ${name} "$@"\n`,
      0o755,
    );
  write(
    join(control, "env.sh"),
    [
      `export HOME=${JSON.stringify(home)}`,
      `export PATH=${JSON.stringify(bin)}:"$PATH"`,
      `export AGENT_RUN_CONTROL=${JSON.stringify(control)}`,
      // Nothing started by the agent can reach a network service.
      "export HTTP_PROXY=http://127.0.0.1:9 HTTPS_PROXY=http://127.0.0.1:9 ALL_PROXY=http://127.0.0.1:9 NO_PROXY=127.0.0.1,localhost",
      "",
    ].join("\n"),
  );
  const run = {
    home,
    ws,
    control,
    bin,
    commitAll,
    git: (...a) => git(ws, ...a),
  };
  // Stub behaviour is written inline in each case as a self-contained factory,
  // called with the control directory and the case's `data`.
  write(join(control, "data.json"), JSON.stringify(testCase.data ?? null));
  for (const kind of ["cli", "mcp"])
    for (const [name, factory] of Object.entries(testCase[kind] ?? {}))
      if (typeof factory === "function")
        write(
          join(control, kind, `${name}.mjs`),
          `import { readFileSync } from "node:fs";
const data = JSON.parse(readFileSync(new URL("../data.json", import.meta.url), "utf8"));
export default (${factory})(${JSON.stringify(control)}, data);\n`,
        );
  testCase.setup?.(run);
  return run;
}

/** Instructions name absolute paths; point them at one trial's home. */
export const rewriteFor = (home) => (text) =>
  text.replaceAll(realHome + "/", home + "/");
