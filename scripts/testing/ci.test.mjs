import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  changedSince,
  CIGateError,
  integrationSuites,
  selectPlan,
  planForEvent,
  planOutputs,
} from "./ci-plan.mjs";
import { jestArgs, main } from "./ci.mjs";
import { changedFiles } from "./run-tooling.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  ),
  // Keep this machine's Git configuration out of the fixtures.
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const all = selectPlan(null);

function repository(t) {
  const cwd = mkdtempSync(join(tmpdir(), "hackerai-ci-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=CI fixture",
        "-c",
        "user.email=ci@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ).trim();
  const put = (path, content = "export const value = 1;") => {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), content);
  };
  const commit = () => {
    git("add", ".");
    git("commit", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init");
  return { cwd, git, put, commit };
}

test("both Git readers preserve embedded newlines in NUL-delimited paths", (t) => {
  const paths = ["app/with\nnewline.ts", "scripts/with spaces.mjs", "end\n"];
  const git = t.mock.method(childProcess, "execFileSync", (command, args) => {
    assert.equal(command, "git");
    if (args[0] === "cat-file") return "commit\n";
    assert.ok(args.includes("-z"));
    return paths.join("\0") + "\0";
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(changedSince("a".repeat(40)), paths);
    assert.deepEqual(changedFiles(), paths);
  } finally {
    git.mock.restore();
    syncBuiltinESMExports();
  }
});

test("committed PR changes are selected on a clean checkout, including deleted and renamed paths", (t) => {
  const fixture = repository(t);
  fixture.put("app/old.ts");
  fixture.put("app/deleted.ts");
  const base = fixture.commit();
  renameSync(join(fixture.cwd, "app/old.ts"), join(fixture.cwd, "app/new.ts"));
  rmSync(join(fixture.cwd, "app/deleted.ts"));
  const specialPath =
    process.platform !== "win32"
      ? "app/with\nnewline.ts"
      : "app/with spaces [draft] #1.ts";
  fixture.put(specialPath);
  fixture.commit();
  assert.equal(fixture.git("status", "--porcelain"), "");
  assert.deepEqual(
    changedSince(base, fixture.cwd).sort(),
    ["app/deleted.ts", "app/new.ts", "app/old.ts", specialPath].sort(),
  );
  // A removed module can break consumers no longer represented by Jest's graph.
  assert.equal(
    planForEvent(
      { GITHUB_EVENT_NAME: "pull_request", CI_BASE_SHA: base },
      fixture.cwd,
    ).jest,
    "full",
  );
});

test("a committed frontend edit uses related tests even when the working tree is clean", (t) => {
  const fixture = repository(t);
  fixture.put("app/view.tsx");
  const base = fixture.commit();
  fixture.put("app/view.tsx", "export const value = 2;");
  fixture.commit();
  const plan = planForEvent(
    { GITHUB_EVENT_NAME: "pull_request", CI_BASE_SHA: base },
    fixture.cwd,
  );
  assert.equal(plan.jest, "related");
  assert.equal(plan.typecheck, true);
  assert.equal(plan.lint, true);
  assert.deepEqual(plan.languages, ["javascript-typescript"]);
  assert.deepEqual(JSON.parse(planOutputs(plan).shards), [1]);
  assert.equal(planOutputs(plan).shard_count, "1");
  const args = jestArgs({
    mode: plan.jest,
    shard: "1/1",
    coverage: false,
    paths: changedSince(base, fixture.cwd),
  });
  assert.ok(args.includes("--maxWorkers=4"));
  assert.deepEqual(args.slice(-2), ["--findRelatedTests", "app/view.tsx"]);
});

test("components, hooks, snapshots, scripts, and inert README/doc assets avoid unnecessary full fallbacks", () => {
  for (const path of ["components/ui/button.tsx", "hooks/use-mobile.ts"]) {
    const plan = selectPlan([path], { exists: () => true });
    assert.equal(plan.jest, "related", path);
    assert.equal(plan.typecheck, true, path);
    assert.equal(plan.lint, true, path);
    assert.equal(plan.lintFull, false, path);
    assert.deepEqual(plan.integrations, [], path);
    assert.deepEqual(plan.languages, ["javascript-typescript"], path);
  }
  const markdownUi = selectPlan(["app/components/MemoizedMarkdown.tsx"], {
    exists: () => true,
  });
  assert.equal(markdownUi.jest, "related");
  assert.deepEqual(markdownUi.tooling, ["markdown"]);

  for (const path of [
    "docs/screenshots/demo.png",
    "e2b/README.md",
    "packages/local/README.md",
    "packages/desktop/README.md",
    "scripts/egress/README.md",
  ]) {
    const inert = selectPlan([path]);
    assert.equal(inert.jest, "none", path);
    assert.equal(inert.typecheck, false, path);
    assert.equal(inert.lint, false, path);
    assert.deepEqual(inert.integrations, [], path);
    assert.deepEqual(inert.tooling, [], path);
    assert.deepEqual(inert.languages, [], path);
  }

  const testOnly = selectPlan([
    "lib/sandbox/__tests__/cloud-workspace-files.test.ts",
  ]);
  assert.equal(testOnly.jest, "full");
  assert.equal(testOnly.typecheck, true);
  assert.equal(testOnly.lint, true);
  assert.equal(testOnly.lintFull, false);
  assert.deepEqual(testOnly.integrations, ["redis"]);
  assert.deepEqual(testOnly.tooling, []);
  assert.deepEqual(testOnly.languages, []);

  const triggerRuntimeDep = selectPlan(["lib/chat/consume-agent-ui-stream.ts"]);
  assert.deepEqual(triggerRuntimeDep.tooling, ["trigger-runtime"]);
  assert.equal(planOutputs(triggerRuntimeDep).tooling_needs_node, "true");

  const desktopOnly = selectPlan(["scripts/desktop-qa/qa.mjs"]);
  assert.deepEqual(desktopOnly.tooling, ["desktop"]);
  assert.equal(planOutputs(desktopOnly).tooling_needs_node, "false");
  assert.deepEqual(JSON.parse(planOutputs(desktopOnly).integration_matrix), [
    "docker",
  ]);

  for (const [path, suite] of [
    ["scripts/diagnostics/login-state.mjs", "diagnostics"],
    [
      ".agents/skills/hackerai-user-research/scripts/run-research.mjs",
      "research",
    ],
    ["scripts/billing/import-operating-costs.mjs", "billing"],
  ]) {
    const plan = selectPlan([path]);
    assert.deepEqual(plan.tooling, [suite], path);
    assert.equal(planOutputs(plan).tooling_needs_node, "true", path);
  }

  const withProd = selectPlan([
    "lib/sandbox/__tests__/cloud-workspace-files.test.ts",
    "lib/sandbox/cloud-workspace-files.ts",
  ]);
  assert.deepEqual(withProd.languages, ["javascript-typescript"]);

  const snapshot = selectPlan([
    "lib/ai/tools/__tests__/__snapshots__/finding-bounty-report.test.ts.snap",
  ]);
  assert.equal(snapshot.jest, "full");
  assert.deepEqual(snapshot.languages, []);

  const envTemplate = selectPlan([".env.local.example"]);
  assert.equal(envTemplate.jest, "full");
  assert.deepEqual(envTemplate.integrations, []);
  assert.deepEqual(envTemplate.languages, []);

  const tsScript = selectPlan(["scripts/setup.ts"]);
  assert.equal(tsScript.jest, "full");
  assert.equal(tsScript.typecheck, true);
  assert.equal(tsScript.lintFull, false);
  assert.deepEqual(tsScript.integrations, []);
  assert.deepEqual(tsScript.languages, ["javascript-typescript"]);

  const redisScript = selectPlan([
    "scripts/verify-cloud-recovery-admission.mjs",
  ]);
  assert.deepEqual(redisScript.integrations, ["redis"]);
  assert.deepEqual(redisScript.languages, ["javascript-typescript"]);

  const egressChange = selectPlan(["scripts/egress/collector.py"]);
  assert.deepEqual(egressChange.integrations, ["egress"]);
  assert.equal(planOutputs(egressChange).integration_needs_node, "false");
  assert.deepEqual(egressChange.languages, ["python"]);

  const buildChange = selectPlan(["scripts/build.mjs"]);
  assert.equal(buildChange.typecheck, true);
  assert.equal(buildChange.buildCheck, true);
  assert.deepEqual(buildChange.integrations, []);
  assert.equal(planOutputs(buildChange).build_check, "true");
  assert.equal(planOutputs(buildChange).integration_needs_node, "false");
  assert.deepEqual(buildChange.languages, ["javascript-typescript"]);

  const desktopWeb = selectPlan(["packages/desktop/scripts/build.js"]);
  assert.equal(desktopWeb.jest, "full");
  assert.deepEqual(desktopWeb.integrations, []);
  assert.deepEqual(desktopWeb.languages, ["javascript-typescript"]);
});

test("missing history, shared configuration and unknown executable paths retain all checks", () => {
  assert.deepEqual(
    planForEvent({ GITHUB_EVENT_NAME: "pull_request", CI_BASE_SHA: "missing" }),
    all,
  );
  for (const path of [
    "package.json",
    "pnpm-lock.yaml",
    "jest.config.ts",
    ".github/workflows/test.yml",
    ".github/codeql/codeql-config.yml",
    "scripts/testing/ci.mjs",
    "docker/install_trivy.sh",
    "docs/helper.py",
    "scripts/diagnostics/new.ts",
    ".agents/skills/hackerai-user-research/scripts/new.sh",
    "third_party/strix-skills/skills/new/SKILL.md",
    "lib/ai/subagents/skills/new/SKILL.md",
    "lib/helper.py",
    "lib/new.wasm",
    ".agents/new/run.mjs",
    "new-directory/source.go",
  ]) {
    assert.deepEqual(selectPlan([path]), all, path);
  }
});

test("shared runtime and desktop changes retain their scoped safety integrations and security languages", () => {
  for (const path of [
    "convex/chat.ts",
    "trigger/agent.ts",
    "lib/api/agent-stream-runner.ts",
    "app/api/chat/route.ts",
    "app/services/agent-run-cancellation.ts",
    "types/chat.ts",
  ]) {
    const plan = selectPlan([path]);
    assert.equal(plan.jest, "full", path);
    assert.deepEqual(plan.integrations, ["redis"], path);
    assert.equal(plan.typecheck, true, path);
    assert.equal(plan.lintFull, false, path);
    assert.ok(plan.languages.includes("javascript-typescript"), path);
  }
  const trigger = selectPlan(["trigger/agent-long.ts"]);
  assert.deepEqual(trigger.tooling, ["trigger-runtime"]);
  assert.equal(planOutputs(trigger).tooling_needs_node, "true");
  assert.deepEqual(
    selectPlan(["trigger/agent-long.ts", "pnpm-lock.yaml"]),
    all,
  );
  const rustPlan = selectPlan(["packages/desktop/src-tauri/src/main.rs"]);
  assert.deepEqual(rustPlan.integrations, ["desktop-linux"]);
  assert.deepEqual(rustPlan.languages, ["rust"]);
  assert.equal(planOutputs(rustPlan).integration_needs_node, "false");
});

test("executable skill tooling is covered while ordinary prose can skip runtime jobs", () => {
  const plan = selectPlan([
    ".agents/skills/hackerai-user-research/scripts/run-research.mjs",
  ]);
  assert.ok(plan.tooling.includes("research"));
  assert.deepEqual(plan.languages, ["javascript-typescript"]);
  for (const paths of [
    ["README.md"],
    ["docs/architecture.md"],
    [".agents/skills/hackerai-code-first-engineering/SKILL.md"],
  ]) {
    const prose = selectPlan(paths);
    assert.equal(prose.jest, "none");
    assert.equal(prose.typecheck, false);
    assert.equal(prose.lint, false);
    assert.deepEqual(prose.integrations, []);
    assert.deepEqual(prose.tooling, []);
    assert.deepEqual(prose.languages, []);
  }
});

test("main and nightly retain full coverage; manual runs retain the complete PR workload", () => {
  for (const event of ["push", "schedule", "workflow_dispatch"]) {
    const plan = planForEvent({ GITHUB_EVENT_NAME: event });
    assert.equal(plan.jest, "full");
    assert.deepEqual(plan.integrations, integrationSuites);
    assert.equal(plan.lintFull, true);
    assert.deepEqual(plan.languages, all.languages);
    assert.deepEqual(plan.tooling, all.tooling);
    assert.equal(plan.coverage, event !== "workflow_dispatch");
    const args = jestArgs({
      mode: plan.jest,
      shard: "1/4",
      coverage: plan.coverage,
    });
    assert.equal(args.includes("--coverage"), plan.coverage);
    assert.deepEqual(
      args.filter((arg) => arg.startsWith("--coverageReporters")),
      plan.coverage ? ["--coverageReporters=text"] : [],
    );
  }
  assert.deepEqual(
    JSON.parse(planOutputs(planForEvent({ GITHUB_EVENT_NAME: "push" })).shards),
    [1, 2, 3, 4],
  );
  assert.equal(
    planOutputs(planForEvent({ GITHUB_EVENT_NAME: "push" })).shard_count,
    "4",
  );
  assert.deepEqual(JSON.parse(planOutputs(all).shards), [1, 2, 3, 4]);
  assert.throws(() => jestArgs({ mode: "related", shard: "1/4", paths: [] }));
});

function results(plan) {
  const outputs = planOutputs(plan);
  return {
    changes: { result: "success", outputs },
    lint: { result: plan.lint ? "success" : "skipped" },
    typecheck: { result: plan.typecheck ? "success" : "skipped" },
    integrations: { result: plan.integrations.length ? "success" : "skipped" },
    tooling: { result: plan.tooling.length ? "success" : "skipped" },
    codeql: { result: plan.languages.length ? "success" : "skipped" },
    jest: { result: plan.jest !== "none" ? "success" : "skipped" },
  };
}

function gate(needs) {
  return spawnSync(process.execPath, ["scripts/testing/ci.mjs", "gate"], {
    cwd: root,
    env: { ...env, CI_NEEDS: JSON.stringify(needs) },
    encoding: "utf8",
  });
}

test("the aggregate gate rejects each missing or unsuccessful prerequisite and invalid plan", () => {
  // Exercise the same entry point and serialized input for the matrix.
  // An unrelated exception must not count as a gate rejection.
  const rejects = (needs, label) =>
    assert.throws(
      () => main("gate", { CI_NEEDS: JSON.stringify(needs) }),
      CIGateError,
      label,
    );
  for (const job of [
    "changes",
    "lint",
    "typecheck",
    "integrations",
    "tooling",
    "codeql",
    "jest",
  ]) {
    for (const result of ["failure", "cancelled", "skipped", undefined]) {
      const needs = results(all);
      if (result) needs[job].result = result;
      else delete needs[job];
      rejects(needs, `${job}: ${result}`);
    }
  }
  const needs = results(all);
  delete needs.changes.outputs.security;
  rejects(needs);
  const badIntegrations = results(all);
  badIntegrations.changes.outputs.integration_suites = '["unknown"]';
  rejects(badIntegrations);
  const emptyIntegrations = results(all);
  emptyIntegrations.changes.outputs.integration_suites = "[]";
  rejects(emptyIntegrations);
  const buildWithoutTypecheck = results(all);
  buildWithoutTypecheck.changes.outputs.build_check = "true";
  buildWithoutTypecheck.changes.outputs.typecheck = "false";
  buildWithoutTypecheck.typecheck.result = "skipped";
  rejects(buildWithoutTypecheck);
  const missingBuildCheck = results(all);
  delete missingBuildCheck.changes.outputs.build_check;
  rejects(missingBuildCheck);
});

test("the aggregate CLI accepts intentional skips and reports failures with safe diagnostics", () => {
  assert.equal(gate(results(all)).status, 0);
  assert.equal(gate(results(selectPlan(["README.md"]))).status, 0);
  const failed = results(all);
  failed.jest.result = "failure";
  const rejected = gate(failed);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /CI job did not satisfy its plan: jest/);
  const malformed = spawnSync(
    process.execPath,
    ["scripts/testing/ci.mjs", "gate"],
    {
      cwd: root,
      env: { ...env, CI_NEEDS: "invalid-private-sentinel" },
      encoding: "utf8",
    },
  );
  assert.notEqual(malformed.status, 0);
  assert.doesNotMatch(malformed.stderr, /invalid-private-sentinel/);
});

test("main pushes scan only the languages they changed; the nightly run scans every language", (t) => {
  const fixture = repository(t);
  fixture.put("lib/view.ts");
  let before = fixture.commit();
  const languagesFor = (path, event = "push") => {
    fixture.put(path, `changed ${Math.random()}`);
    const head = fixture.commit();
    const plan = planForEvent(
      { GITHUB_EVENT_NAME: event, CI_BASE_SHA: before },
      fixture.cwd,
    );
    before = head;
    // Narrowing CodeQL must not narrow anything else on main.
    assert.deepEqual(
      { ...plan, languages: [] },
      {
        ...all,
        coverage: true,
        languages: [],
      },
    );
    return plan.languages;
  };
  assert.deepEqual(languagesFor("lib/view.ts"), ["javascript-typescript"]);
  assert.deepEqual(languagesFor("packages/desktop/src-tauri/src/lib.rs"), [
    "rust",
  ]);
  assert.deepEqual(languagesFor("docs/guide.md"), []);
  assert.deepEqual(languagesFor(".github/workflows/test.yml"), all.languages);
  assert.deepEqual(languagesFor("docs/guide.md", "schedule"), all.languages);
  // A new branch or a force push has no usable previous commit.
  assert.deepEqual(
    planForEvent(
      { GITHUB_EVENT_NAME: "push", CI_BASE_SHA: "0".repeat(40) },
      fixture.cwd,
    ).languages,
    all.languages,
  );
});

test("workflow fetch-depth expressions use truthy string '0' instead of falsy numeric 0", () => {
  const workflow = readFileSync(
    resolve(root, ".github/workflows/test.yml"),
    "utf8",
  );
  assert.doesNotMatch(workflow, /fetch-depth:.*&&\s*0\s*\|\|/);
  assert.match(workflow, /fetch-depth:.*&&\s*'0'\s*\|\|\s*'1'/);
});

test("build compiler isolation runs on the typecheck runner instead of a separate integration runner", () => {
  const workflow = readFileSync(
    resolve(root, ".github/workflows/test.yml"),
    "utf8",
  ).replaceAll("\r\n", "\n");
  assert.equal(integrationSuites.includes("build"), false);
  assert.equal(all.buildCheck, true);
  assert.match(
    workflow,
    /build_check:\s*\$\{\{\s*steps\.plan\.outputs\.build_check\s*\}\}/,
  );
  const typecheckBlock = workflow.match(
    /^  typecheck:\n([\s\S]*?)^  jest:/m,
  )?.[1];
  assert.ok(typecheckBlock, "typecheck job must exist");
  assert.match(
    typecheckBlock,
    /needs\.changes\.outputs\.build_check == 'true'/,
  );
  assert.match(typecheckBlock, /node --test scripts\/build\.test\.mjs/);
  const integrationsBlock = workflow.match(
    /^  integrations:\n([\s\S]*?)^  codeql:/m,
  )?.[1];
  assert.ok(integrationsBlock, "integrations job must exist");
  assert.doesNotMatch(integrationsBlock, /matrix\.suite == 'build'/);
  assert.doesNotMatch(integrationsBlock, /scripts\/build\.test\.mjs/);
});
