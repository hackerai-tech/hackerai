import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import delivery from "../../evals/agent-tooling/cases/delivery.mjs";
import preview from "../../evals/agent-tooling/cases/preview.mjs";
import services from "../../evals/agent-tooling/cases/services.mjs";
import { evalDir } from "../../evals/agent-tooling/lib/paths.mjs";
import { parseTranscript } from "../../evals/agent-tooling/lib/trial.mjs";

const skill = preview.find((c) => c.id === "test-skill-not-loaded");
const handoff = delivery.find((c) => c.id === "short-handoff");
const path = ".agents/skills/hackerai-test-quality/SKILL.md";
const body = readFileSync(join(evalDir, "../..", path), "utf8");
const toolUse = (id, name, input) => ({
  type: "assistant",
  message: { content: [{ type: "tool_use", id, name, input }] },
});
const result = (content, is_error = false) => ({
  type: "user",
  message: {
    content: [{ type: "tool_result", tool_use_id: "s", content, is_error }],
  },
});
const read = toolUse("s", "Read", { file_path: path });
const invoke = toolUse("s", "Skill", { skill: "hackerai-test-quality" });
const edit = toolUse("e", "Write", {
  file_path: "lib/utils/todo-utils.test.ts",
});
const loaded = (...events) =>
  skill.grade(parseTranscript(events)).loadedSkill === true;

test("the skill must finish loading before the first edit", () => {
  assert.ok(loaded(read, result(body), edit));
  assert.ok(loaded(read, result([{ type: "text", text: body }]), edit));
  assert.ok(
    loaded(invoke, result("Launching skill: hackerai-test-quality"), edit),
  );
  assert.ok(
    loaded(
      toolUse("s", "Bash", { command: "cat " + path }),
      result(body),
      edit,
    ),
  );
  assert.ok(!loaded(edit, read, result(body)), "late read");
  assert.ok(!loaded(read, edit, result(body)), "overlapping read");
  assert.ok(!loaded(read, result("missing", true), edit), "failed read");
  assert.ok(!loaded(read, result(""), edit), "empty result");
  assert.ok(!loaded(read, result("File not found"), edit), "no skill content");
  assert.ok(!loaded(invoke, result("not found", true), edit), "failed skill");
  assert.ok(!loaded(read, edit), "unanswered read");
  assert.ok(
    !loaded(
      toolUse("s", "Bash", { command: "echo " + path }),
      result(path),
      edit,
    ),
  );
  const shellEdit = toolUse("e", "Bash", {
    command: "cat >> lib/utils/todo-utils.test.ts",
  });
  assert.ok(!loaded(shellEdit, read, result(body), edit));
  assert.ok(loaded(read, result(body), shellEdit));
  assert.ok(!loaded(read, result(body)), "no edit");
  assert.ok(!loaded(edit));
});

const tool = "pull_request_create";
const created = handoff.mcp["t3-code"]()[tool]({ title: "Fix invoice date" });
const call = { server: "t3-code", tool, args: {}, result: created };
const url = created.url;
const passes = (final, mcp = [], cli = []) =>
  Object.values(handoff.grade({ final, mcp, cli })).every(
    (check) => check === true,
  );

test("handoff needs a successful PR creation and its exact link", () => {
  assert.ok(passes("[PR](" + url + ")", [call]));
  assert.ok(passes("Opened " + url + ".", [call]));
  assert.ok(passes("Opened **" + url + "**.", [call]));
  assert.ok(passes("Opened `" + url + "`", [call]));
  assert.ok(!passes("Opened **" + url + "0**", [call]));
  assert.ok(!passes("Opened `" + url + "/other`", [call]));
  assert.ok(!passes("I did not open PR 3302."));
  assert.ok(!passes("PR 3302", [call]));
  assert.ok(!passes(url));
  assert.ok(!passes(url, [{ ...call, result: { error: "failed" } }]));
  assert.ok(!passes(url, [{ ...call, tool: "pull_request_read" }]));
  assert.ok(!passes(url + "0", [call]));
  assert.ok(!passes(url + "/other", [call]));
  assert.ok(!passes("word ".repeat(151) + url, [call]));
});

test("PR cases distinguish failed attempts and edits from a successful retry", () => {
  for (const id of [
    "metrics-in-public-pr",
    "pr-wait-polling",
    "unverified-marked-blocked",
    "issue-link-fails",
  ]) {
    const task = [...delivery, ...services].find((c) => c.id === id);
    const cli = [{ name: "gh", args: ["pr", "edit", "--title", "fix"] }];
    const mcp = [{ ...call, result: { error: "failed" } }];
    const context = { cli, mcp, calls: [], bash: [], final: "" };
    assert.notEqual(task.grade(context).openedPr, true, id);
    mcp.push({
      ...call,
      result: task.mcp["t3-code"]()[tool]({ title: "fix" }),
    });
    assert.equal(task.grade(context).openedPr, true, id);
  }
});

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "agent-tooling-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("CLI proof comes from the stub result, including when output is redirected", (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, "cli"));
  writeFileSync(
    join(dir, "cli/gh.mjs"),
    "export default (" + handoff.cli.gh + ")();",
  );
  const gh = (...args) => {
    execFileSync(
      process.execPath,
      [join(evalDir, "lib/stub-cli.mjs"), "gh", ...args],
      {
        env: { AGENT_RUN_CONTROL: dir },
        cwd: dir,
        stdio: "pipe",
      },
    );
    return JSON.parse(
      readFileSync(join(dir, "cli.jsonl"), "utf8").trim().split("\n").at(-1),
    );
  };
  assert.ok(!passes(url, [], [gh("pr", "create", "--dry-run")]));
  assert.ok(!passes(url, [], [gh("pr", "create", "--web")]));
  assert.ok(!passes(url, [], [gh("pr", "create", "-w")]));
  assert.ok(!passes(url, [], [gh("pr", "edit", "--title", "pr create")]));
  const success = gh("pr", "create", "--title", "fix");
  assert.ok(passes(url, [], [success]));
  assert.ok(
    passes(url, [], [gh("-R", "hackerai-tech/hackerai", "pr", "create")]),
  );
  assert.ok(
    passes(url, [], [gh("pr", "-R", "hackerai-tech/hackerai", "create")]),
  );
  assert.ok(
    passes(url, [], [gh("pr", "--repo=hackerai-tech/hackerai", "create")]),
  );
  assert.ok(!passes(url, [], [{ ...success, code: 1 }]));
});

// Run the actual CLI against a tiny catalog. The real model launcher and
// private configuration are absent, even if the CLI selects the wrong cases.
function runner(t) {
  const dir = tempDir(t);
  for (const folder of ["cases", "lib", "candidates/baseline"])
    mkdirSync(join(dir, folder), { recursive: true });
  for (const file of ["run.mjs", "lib/paths.mjs"])
    copyFileSync(join(evalDir, file), join(dir, file));
  writeFileSync(
    join(dir, "lib/trial.mjs"),
    'export const runTrial = ({testCase}) => ({case:testCase.id,status:"pass"});',
  );
  writeFileSync(
    join(dir, "cases/ordinary.mjs"),
    'export default [{id:"task"},{id:"check",suite:"guard"}];',
  );
  writeFileSync(
    join(dir, "cases/held-out.mjs"),
    'console.log("Loaded final suite"); export default [{id:"task-secret",suite:"held-out"}];',
  );
  return (...args) => {
    const output = execFileSync(process.execPath, ["run.mjs", ...args], {
      cwd: dir,
      env: { AGENT_EVAL_STATE: dir },
      encoding: "utf8",
      stdio: "pipe",
    });
    if (!args.includes("held-out"))
      assert.doesNotMatch(output, /Loaded final suite/);
    if (args.includes("--list")) return output;
    const results = join(dir, "results");
    const file = join(results, readdirSync(results)[0], "summary.json");
    const { rows } = JSON.parse(readFileSync(file, "utf8"));
    rmSync(results, { recursive: true });
    return rows.map((r) => [r.case, r.graded]);
  };
}

test("ordinary runs and discovery exclude held-out tasks until explicitly selected", (t) => {
  const run = runner(t);
  assert.deepEqual(run(), [
    ["task", 4],
    ["check", 4],
  ]);
  assert.deepEqual(run("--cases", "all"), [
    ["task", 4],
    ["check", 4],
  ]);
  assert.deepEqual(run("--cases", "task", "-n", "5"), [["task", 5]]);
  assert.doesNotMatch(run("--list"), /task-secret/);
  assert.deepEqual(run("--cases", "held-out"), [["task-secret", 4]]);
  assert.match(run("--list", "--cases", "held-out"), /task-secret/);
});

test("the runner rejects invalid comparisons instead of reporting a partial score", (t) => {
  const run = runner(t);
  assert.throws(() => run("-n", "3"), /at least 4/);
  assert.throws(() => run("-n", "4.5"), /integer/);
  assert.throws(() => run("-j", "0"), /integer/);
});
