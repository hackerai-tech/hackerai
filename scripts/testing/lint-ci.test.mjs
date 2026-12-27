import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./lint-ci.mjs", import.meta.url));
const cleanEnv = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  ),
  // Keep this machine's Git configuration out of the fixtures.
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "hackerai-lint-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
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
      {
        cwd: root,
        env: cleanEnv,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    ).trim();
  const put = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  const commit = () => {
    git("add", ".");
    git("commit", "-m", "fixture");
    return git("rev-parse", "HEAD");
  };
  git("init");
  put("eslint.config.mjs", 'export default [{rules:{"no-debugger":"error"}}];');
  return {
    root,
    put,
    commit,
    git,
    run: (base, event = "pull_request") =>
      spawnSync(process.execPath, [script], {
        cwd: root,
        env: { ...cleanEnv, GITHUB_EVENT_NAME: event, CI_BASE_SHA: base },
        encoding: "utf8",
      }),
  };
}

test("actual ESLint fails a committed source violation on a clean checkout without fixing it", (t) => {
  const f = fixture(t);
  f.put("app/[route]/page.js", "export const value = 1;\n");
  const base = f.commit();
  f.put("app/[route]/page.js", "debugger;\n");
  f.commit();
  assert.equal(f.git("status", "--porcelain"), "");
  const result = f.run(base);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /no-debugger/);
  assert.equal(f.git("status", "--porcelain"), "");
});

test("config changes, main runs and missing history inspect unchanged sources too", (t) => {
  const f = fixture(t);
  f.put("app/legacy.js", "debugger;\n");
  const base = f.commit();
  f.put(
    "eslint.config.mjs",
    'export default [{rules:{"no-debugger":"error"}}];\n',
  );
  f.commit();
  assert.equal(f.run(base).status, 1);
  assert.equal(f.run("unknown").status, 1);
  assert.equal(f.run(base, "push").status, 1);
  const next = f.git("rev-parse", "HEAD");
  f.put("unknown-config.json", "{}\n");
  f.commit();
  assert.equal(f.run(next).status, 1);
});

test("deleted sources are not lint targets and changed tooling is linted", (t) => {
  const f = fixture(t);
  f.put("app/deleted.js", "debugger;\n");
  const base = f.commit();
  rmSync(join(f.root, "app/deleted.js"));
  f.commit();
  assert.equal(f.run(base).status, 0);
  const next = f.git("rev-parse", "HEAD");
  f.put("scripts/new.mjs", "debugger;\n");
  f.commit();
  assert.equal(f.run(next).status, 1);
});

test("shared runtime PR edits lint only changed files while config changes still lint everything", (t) => {
  const f = fixture(t);
  f.put("app/legacy.js", "debugger;\n");
  f.put("lib/service.js", "export const ok = 1;\n");
  const base = f.commit();
  f.put("lib/service.js", "export const ok = 2;\n");
  f.commit();
  const scoped = f.run(base);
  assert.equal(scoped.status, 0);
  assert.match(scoped.stdout, /Linted 1 source files/);
  const next = f.git("rev-parse", "HEAD");
  f.put("lib/service.js", "debugger;\n");
  f.commit();
  assert.equal(f.run(next).status, 1);
});

test("multithreaded cached full lint matches violations and reuses .eslintcache on warm runs", async (t) => {
  const { existsSync, readFileSync } = await import("node:fs");
  const { lintConcurrency } = await import("./lint-ci.mjs");
  assert.equal(lintConcurrency(50, 8), "off");
  assert.equal(lintConcurrency(51, 8), 4);
  assert.equal(lintConcurrency(51, 2), 2);

  const f = fixture(t);
  const markerPath = join(f.root, ".lint-executions");
  f.put(
    "eslint.config.mjs",
    `import { appendFileSync } from "node:fs";
const markerPlugin = {
  rules: {
    record: {
      create(context) {
        return {
          Program() {
            appendFileSync(${JSON.stringify(markerPath)}, context.filename + "\\n");
          },
        };
      },
    },
  },
};
export default [
  {
    plugins: { marker: markerPlugin },
    rules: { "no-debugger": "error", "marker/record": "error" },
  },
];
`,
  );
  for (let i = 0; i < 55; i++) {
    f.put(`lib/file-${i}.js`, `export const n${i} = ${i};\n`);
  }
  const base = f.commit();
  const readExecutions = () =>
    existsSync(markerPath)
      ? readFileSync(markerPath, "utf8").trim().split("\n").filter(Boolean)
      : [];
  const runCached = () =>
    spawnSync(process.execPath, [script], {
      cwd: f.root,
      env: {
        ...cleanEnv,
        GITHUB_EVENT_NAME: "push",
        CI_BASE_SHA: base,
        CI_ESLINT_CACHE: "1",
      },
      encoding: "utf8",
    });

  const first = runCached();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /Linted 56 source files/);
  assert.equal(existsSync(join(f.root, ".eslintcache")), true);
  assert.equal(readExecutions().length, 56);

  const warm = runCached();
  assert.equal(warm.status, 0, warm.stderr);
  assert.match(warm.stdout, /Linted 56 source files/);
  assert.equal(
    readExecutions().length,
    56,
    "warm cached run must not re-execute lint rules on unchanged files",
  );

  // Content strategy catches an edit even if cache already exists and only re-lints the changed file.
  f.put("lib/file-10.js", "debugger;\n");
  f.commit();
  const broken = runCached();
  assert.equal(broken.status, 1);
  assert.match(broken.stdout, /no-debugger/);
  const afterEdit = readExecutions();
  assert.equal(afterEdit.length, 57);
  assert.match(afterEdit[56], /lib[\\/]file-10\.js$/);
});

test("single ESLint instance filters ignored files in parallel and exits early when no sources apply", (t) => {
  const f = fixture(t);
  f.put(
    "eslint.config.mjs",
    'export default [{ignores:["ignored/**"]},{rules:{"no-debugger":"error"}}];\n',
  );
  for (let i = 0; i < 55; i++) {
    f.put(`lib/ok-${i}.js`, `export const ok${i} = ${i};\n`);
  }
  f.put("ignored/skip.js", "debugger;\n");
  const base = f.commit();

  const full = f.run(base, "push");
  assert.equal(full.status, 0, full.stderr);
  assert.match(full.stdout, /Linted 56 source files/);

  // Non-source change exits early without running ESLint.
  f.put("docs/notes.md", "# notes\n");
  f.commit();
  const none = f.run(base, "pull_request");
  assert.equal(none.status, 0, none.stderr);
  assert.match(none.stdout, /No applicable lint sources\./);
});
