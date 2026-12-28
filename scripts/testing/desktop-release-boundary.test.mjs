import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function workflow(name, read = readFileSync) {
  return read(
    resolve(root, `.github/workflows/${name}.yml`),
    "utf8",
  ).replaceAll("\r\n", "\n");
}

function triggers(source) {
  const match = source.match(/^on:[ \t]*\n((?:^[ \t]+.*\n|^\n)*)/m);
  assert.ok(match, "workflow must declare triggers");
  return match[1];
}

test("LF and CRLF preserve trigger boundaries and reject missing declarations", () => {
  for (const eol of ["\n", "\r\n"]) {
    const source = workflow("fixture", () =>
      ["on:", "  repository_dispatch:", "jobs:", "  build:", ""].join(eol),
    );
    assert.equal(triggers(source), "  repository_dispatch:\n");
    const invalid = workflow("fixture", () =>
      ["jobs:", "  repository_dispatch:", ""].join(eol),
    );
    assert.throws(() => triggers(invalid), /workflow must declare triggers/);
  }
});

test("Desktop release and signing workflows cannot run branch-selected code", () => {
  const promotion = workflow("desktop-promote");
  const build = workflow("desktop-build");
  const request = workflow("desktop-build-request");

  assert.match(triggers(promotion), /^  repository_dispatch:/m);
  assert.doesNotMatch(triggers(promotion), /^  workflow_dispatch:/m);
  assert.match(triggers(build), /^  repository_dispatch:/m);
  assert.match(triggers(build), /^  workflow_run:/m);
  assert.doesNotMatch(triggers(build), /^  workflow_dispatch:/m);
  assert.doesNotMatch(triggers(build), /^  push:/m);
  assert.doesNotMatch(build, /^      contents: write$/m);
  assert.match(triggers(request), /^  push:/m);
  assert.match(triggers(request), /^    branches: \[main\]$/m);
  assert.doesNotMatch(request, /^\s+contents: write$/m);
});

function events(source) {
  const sections = {};
  let name;
  for (const line of triggers(source).split("\n")) {
    const event = line.match(/^  ([a-z_]+):/);
    if (event) sections[(name = event[1])] = [];
    else if (name) sections[name].push(line);
  }
  return sections;
}

function tracked(pathspecs) {
  return execFileSync("git", ["ls-files", "-z", "--", ...pathspecs], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter(Boolean);
}

test("main pushes skip packaging and candidate builds only for the Desktop README", () => {
  for (const [name, own] of [
    ["desktop-pr-build", ".github/workflows/desktop-pr-build.yml"],
    ["desktop-build-request", ".github/workflows/desktop-build-request.yml"],
  ]) {
    const push = events(workflow(name)).push;
    assert.ok(push, `${name} must run on main pushes`);
    const paths = push
      .map((line) => line.match(/^      - "(.+)"$/)?.[1])
      .filter(Boolean);
    const subtree = paths.indexOf("packages/desktop/**");
    assert.ok(subtree >= 0, `${name} must build Desktop source changes`);
    assert.ok(paths.includes(own), `${name} must build its own changes`);
    assert.deepEqual(
      paths.filter((path) => path.startsWith("!")),
      ["!packages/desktop/README.md"],
      `${name} must exclude only the exact Desktop README`,
    );
    // GitHub applies path filters in order; an earlier exclusion is re-included.
    assert.ok(paths.indexOf("!packages/desktop/README.md") > subtree);
  }
});

test("PR and merge-group detection always reports and ignores only the Desktop README", () => {
  const source = workflow("desktop-pr-build");
  const on = events(source);
  for (const event of ["pull_request", "merge_group", "workflow_dispatch"])
    assert.ok(on[event], `Desktop PR Builds must run on ${event}`);
  for (const event of ["pull_request", "merge_group"])
    assert.ok(
      !on[event].some((line) => /^\s+paths(-ignore)?:/.test(line)),
      `${event} must always report the gate`,
    );
  assert.match(source, /^    name: Desktop PR builds\n    if: always\(\)$/m);

  const command = source.match(
    /git diff --name-only "\$BASE_SHA\.\.\.\$HEAD_SHA" -- \\\n([\s\S]*?) > changed-desktop-paths\.txt/,
  );
  assert.ok(command, "PR detection must diff the declared Desktop paths");
  const pathspecs = command[1]
    .split(/\s+/)
    .filter((token) => token && token !== "\\")
    .map((token) => token.replace(/^'(.*)'$/, "$1"));
  assert.deepEqual(
    pathspecs.filter((spec) => /^:(\(exclude|!|\^)/.test(spec)),
    [":(exclude)packages/desktop/README.md"],
  );
  const selected = new Set(tracked(pathspecs));

  assert.deepEqual(tracked(["packages/desktop/README.md"]), [
    "packages/desktop/README.md",
  ]);
  assert.deepEqual(
    tracked(["packages/desktop"]).filter((path) => !selected.has(path)),
    ["packages/desktop/README.md"],
  );
  for (const path of [
    "packages/desktop/src-tauri/src/main.rs",
    "packages/desktop/src-tauri/tauri.conf.json",
    "package.json",
    "pnpm-lock.yaml",
    ".github/workflows/desktop-pr-build.yml",
    ".github/workflows/desktop-build.yml",
  ])
    assert.ok(selected.has(path), `${path} must trigger Desktop packaging`);
});
