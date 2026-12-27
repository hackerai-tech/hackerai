import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const hook = fileURLToPath(new URL("./agent-shell.sh", import.meta.url));
const skip = spawnSync("zsh", ["-c", "true"]).status !== 0 && "zsh missing";

// Claude Code sources the env file after defining its own `grep` function.
function run(command) {
  const dir = mkdtempSync(join(tmpdir(), "agent shell-"));
  try {
    const env = join(dir, "env.sh");
    writeFileSync(env, "");
    execFileSync("sh", [hook], { env: { ...process.env, CLAUDE_ENV_FILE: env } });
    const script = `grep() { print -r -- "$@"; }; source "$1"; source "$1"; ${command}`;
    return execFileSync("zsh", ["-fc", script, "zsh", env], { cwd: dir, encoding: "utf8" }).trim();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("an unmatched glob reaches the command", { skip }, () => {
  assert.equal(run("echo --include=*.ts; echo next"), "--include=*.ts\nnext");
});

test("a file list in a variable splits into words", { skip }, () => {
  assert.equal(run('F="a.ts b.ts"; set -- $F; echo $#'), "2");
});

test("only a large context pattern switches grep to the Perl engine", { skip }, () => {
  assert.equal(run("grep -noE '.{0,200}x.{0,200}' a.js"), "-noP .{0,200}x.{0,200} a.js");
  assert.equal(run("grep -rnE 'a|b' lib"), "-rnE a|b lib");
  assert.equal(run("grep -obiE '.{0,9}x' a.js"), "-obiP .{0,9}x a.js");
  assert.equal(run("grep -eE '.{0,9}x' a.js"), "-eE .{0,9}x a.js");
  assert.equal(run("grep -n 'Error.{0,5}' -- -E"), "-n Error.{0,5} -- -E");
});

test("preserves arguments consumed by grep options", { skip }, () => {
  assert.equal(
    run("grep -E -e '-E' -e '.{0,9}x' input.js"),
    "-P -e -E -e .{0,9}x input.js",
  );
  assert.equal(
    run("grep -nEf -E --regexp -E -e'.{0,9}x' input.js"),
    "-nPf -E --regexp -E -e.{0,9}x input.js",
  );
});
