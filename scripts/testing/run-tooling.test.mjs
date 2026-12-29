import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  changedFiles,
  runSuites,
  selectSuites,
  suites,
} from "./run-tooling.mjs";

const names = (paths) => selectSuites(paths).map((suite) => suite.name);
test("application changes skip isolated tooling but tooling dependencies and unknown files cannot", () => {
  assert.deepEqual(names(["lib/api/chat-logger.ts", "app/chat/page.tsx"]), []);
  assert.deepEqual(
    names(["scripts/desktop-qa/qa.mjs", "docs/safe-local-diagnostics.md"]),
    ["desktop", "diagnostics", "testing"],
  );
  assert.deepEqual(names([".agents/skills/hackerai-user-research/SKILL.md"]), [
    "research",
  ]);
  assert.deepEqual(names(["scripts/verify-local-dependencies.mjs"]), [
    "desktop",
    "testing",
  ]);
  for (const path of [
    "scripts/markdown/sandbox-download.fixture.tsx",
    "app/components/MemoizedMarkdown.tsx",
    "components/ui/code-action-buttons.tsx",
    "components/ui/tooltip.tsx",
    "lib/chat/markdown-autolinks.ts",
    "lib/chat/sandbox-attachment-links.ts",
  ]) {
    assert.deepEqual(names([path]), ["markdown"], path);
  }
  assert.deepEqual(names(["app/components/MessageItem.tsx"]), []);
  assert.deepEqual(
    names(["components/ui/button.tsx", "hooks/use-mobile.ts"]),
    [],
  );
  assert.deepEqual(names(["lib/billing/operating-costs.ts"]), ["billing"]);
  assert.deepEqual(names(["scripts/billing/import-operating-costs.mjs"]), [
    "billing",
  ]);
  assert.deepEqual(
    names(["trigger/agent-long.ts", "lib/billing/operating-costs.ts"]),
    ["trigger-runtime", "billing"],
  );
  assert.deepEqual(names(["scripts/trigger-runtime/wait-stop.fixture.mjs"]), [
    "trigger-runtime",
  ]);
  // The trigger-runtime fixtures load these application modules.
  for (const path of [
    "lib/ai/tools/wait-for-user.ts",
    "lib/ai/tools/utils/wait-for-user-stop.ts",
    "lib/chat/user-input-questions.ts",
    "lib/chat/agent-user-wait.ts",
    "lib/chat/consume-agent-ui-stream.ts",
  ]) {
    assert.deepEqual(names([path]), ["trigger-runtime"], path);
  }
  assert.deepEqual(names(["lib/ai/tools/utils/sandbox-manager.ts"]), []);
  for (const path of [
    "trigger/new-config.json",
    "scripts/testing/ci.mjs",
    "package.json",
    "pnpm-lock.yaml",
    "jest.setup.js",
    "unknown/helper.mjs",
    "scripts/new-tool.mjs",
    ".github/workflows/test.yml",
  ]) {
    assert.deepEqual(selectSuites([path]), suites);
  }
});

test("collects staged, unstaged, deleted, renamed and untracked paths without quoting corruption", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "test-selection-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Hooks export Git selectors. Never let fixture operations inherit the real
  // repository or its index when creating an isolated temporary repository, or
  // the hooks and ignore rules of this machine's Git configuration.
  const isolatedConfig = {
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const gitEnvironment = {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
    ),
    ...isolatedConfig,
  };
  const git = (...args) =>
    execFileSync("git", args, { cwd: dir, stdio: "pipe", env: gitEnvironment });
  git("init", "-q");
  for (const name of ["partial", "renamed", "deleted"])
    writeFileSync(join(dir, name), "initial");
  git("add", ".");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "fixture",
  );
  writeFileSync(join(dir, "partial"), "staged");
  git("add", "partial");
  writeFileSync(join(dir, "partial"), "initial");
  const newName =
    process.platform !== "win32"
      ? "new name\nwith newline"
      : "new name [draft] #1";
  renameSync(join(dir, "renamed"), join(dir, newName));
  rmSync(join(dir, "deleted"));
  writeFileSync(join(dir, "untracked"), "new");
  assert.deepEqual(
    (() => {
      const inherited = Object.fromEntries(
        Object.entries(process.env).filter(([key]) => key.startsWith("GIT_")),
      );
      for (const key of Object.keys(inherited)) delete process.env[key];
      Object.assign(process.env, isolatedConfig);
      try {
        return changedFiles(dir).sort();
      } finally {
        for (const key of Object.keys(isolatedConfig)) delete process.env[key];
        Object.assign(process.env, inherited);
      }
    })(),
    ["partial", "renamed", newName, "deleted", "untracked"].sort(),
  );
});

test("each tooling runner propagates a real failing Node test instead of reporting success", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "tooling-failure-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "fail.mjs"),
    "import { test } from 'node:test'; test('injected failure', () => { throw Error('expected fixture failure'); });",
  );
  const context = process.env.NODE_TEST_CONTEXT;
  delete process.env.NODE_TEST_CONTEXT;
  t.after(() => {
    if (context !== undefined) process.env.NODE_TEST_CONTEXT = context;
  });
  for (const suite of suites)
    assert.notEqual(runSuites([{ ...suite, files: ["fail.mjs"] }], dir), 0);
  writeFileSync(
    join(dir, "pass.mjs"),
    "import { test } from 'node:test'; test('passing fixture', () => {});",
  );
  assert.equal(
    runSuites(
      [
        { name: "a", files: ["pass.mjs"] },
        { name: "b", files: ["pass.mjs"] },
      ],
      dir,
    ),
    0,
  );
  assert.notEqual(
    runSuites(
      [
        { name: "a", files: ["pass.mjs"] },
        { name: "b", files: ["fail.mjs"] },
      ],
      dir,
    ),
    0,
  );
  assert.throws(() => changedFiles(join(dir, "missing")));
});
