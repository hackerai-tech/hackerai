import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { braceRevisions } from "./git-revision-paths.mjs";

test("braces revisions that zsh would mangle", () => {
  for (const [before, after] of [
    ["git show $R:lib/a.ts", "git show ${R}:lib/a.ts"],
    ['git show "$R:app/api/[id]/route.ts" | wc -l', 'git show "${R}:app/api/[id]/route.ts" | wc -l'],
    ["for f in $F; do git show $A:$f | wc -l; done", "for f in $F; do git show ${A}:$f | wc -l; done"],
    ["n=$(git show $R:trigger/x.ts | wc -l)", "n=$(git show ${R}:trigger/x.ts | wc -l)"],
    ["diff <(git show $A:lib/x) <(git show $B:lib/x)", "diff <(git show ${A}:lib/x) <(git show ${B}:lib/x)"],
  ])
    assert.equal(braceRevisions(before), after);
});

test("leaves every other command alone", () => {
  for (const command of [
    "git show ${R}:lib/a.ts",
    "git log $A..$B -- lib",
    "git log --format='$R:lib' -1",
    'echo "$name:lib"',
    "powershell -c $env:PATH; git status",
    "git status && echo $x:t",
    "git commit -m 'costs $five:lib'",
    String.raw`git grep "\$R:lib"`,
  ])
    assert.equal(braceRevisions(command), command);
});

test("the rewritten command reads the right file in zsh", { skip: process.platform !== "darwin" }, () => {
  const run = (command) => execFileSync("zsh", ["-fc", `git() { print -r -- "$2"; }; R=abc; ${command}`], { encoding: "utf8" }).trim();
  assert.equal(run('git show "$R:lib/x"'), "abcib/x");
  assert.equal(run(braceRevisions('git show "$R:lib/x"')), "abc:lib/x");
});
