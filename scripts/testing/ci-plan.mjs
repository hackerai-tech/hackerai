import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { selectSuites, suites } from "./run-tooling.mjs";

export const languages = [
  "actions",
  "go",
  "javascript-typescript",
  "python",
  "rust",
];
export const integrationSuites = [
  "docker",
  "benchmarks",
  "egress",
  "desktop-linux",
  "redis",
];
const nodeIntegrationSuites = new Set(["redis"]);
// Only suites verified to use Node built-ins alone may skip setup-ci-deps;
// every other suite (and any future suite) fails closed to installing deps.
const dependencyFreeToolingSuites = new Set(["desktop"]);
const allTooling = suites.map((suite) => suite.name);
const critical =
  /^(convex\/|trigger\/|types\/|__mocks__\/|lib\/|app\/(?:api|services)\/|packages\/)/;
const codeqlIgnoredJsTest =
  /(?:^|\/)(?:__tests__|__mocks__|e2e)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/;
const snapshotFile = /\/__snapshots__\/[^/]+\.snap$/;
const inertAsset = /\.(png|jpe?g|webp|gif|svg|ico|woff2?|ttf)$/;
const inertReadme =
  /^(?:e2b|packages\/(?:desktop|local)|scripts(?:\/[a-z0-9_.-]+)*)\/README\.md$/i;
const redisScripts =
  /^scripts\/(?:verify-paid-usage-ledger\.mjs|verify-cloud-recovery-admission\.mjs|lib\/retire-miosa-workspace\.mjs|tests\/)/;

/** Compare committed PR content, including deletions and both sides of renames. */
export function changedSince(base, root = process.cwd()) {
  if (!/^[a-f0-9]{40}$/.test(base ?? ""))
    throw new Error("Invalid base commit");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
  const git = (args) =>
    execFileSync("git", args, {
      cwd: root,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  if (git(["cat-file", "-t", base]).trim() !== "commit")
    throw new Error("Base is not a commit");
  return git(["diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--"])
    .split("\0")
    .filter(Boolean);
}

/** Unknown inputs and shared configuration retain the complete safety pipeline. */
export function selectPlan(
  paths,
  {
    full = false,
    coverage = false,
    root = process.cwd(),
    exists = (path) => existsSync(resolve(root, path)),
  } = {},
) {
  const complete = () => ({
    jest: "full",
    typecheck: true,
    buildCheck: true,
    integrations: integrationSuites,
    lint: true,
    lintFull: true,
    tooling: allTooling,
    languages,
    coverage,
  });
  if (full || paths === null) return complete();
  let jest = "none";
  let typecheck = false;
  let buildCheck = false;
  let lint = false;
  const integrations = new Set();
  const tooling = new Set();
  const security = new Set();
  for (const path of paths) {
    if (/\.[cm]?[jt]sx?$/.test(path)) lint = true;
    if (
      /^scripts\/testing\//.test(path) ||
      /^\.github\/(workflows|actions|codeql)\//.test(path)
    )
      return complete();
    if (/^docker\//.test(path)) return complete();
    if (/^scripts\/egress\//.test(path)) {
      if (inertReadme.test(path)) continue;
      if (
        /\.(?:c|py|pam|json|sh|md)$/.test(path) ||
        /\/Dockerfile$/.test(path)
      ) {
        integrations.add("egress");
        if (/\.py$/.test(path)) security.add("python");
        continue;
      }
      return complete();
    }
    if (/^scripts\/benchmarks\/controller\//.test(path)) {
      if (/\.md$/.test(path)) continue;
      if (/\.py$/.test(path)) {
        integrations.add("benchmarks");
        security.add("python");
        continue;
      }
      return complete();
    }
    if (
      /\.(?:py|go|rs)$/.test(path) &&
      !/^packages\/desktop\/src-tauri\//.test(path)
    )
      return complete();
    if (
      /^\.agents\/skills\/hackerai-user-research\//.test(path) ||
      /^scripts\/(desktop-qa|diagnostics)\//.test(path) ||
      /^\.agents\/skills\/hackerai-desktop-qa\//.test(path) ||
      [
        "docs/desktop-local-acceptance.md",
        "docs/safe-local-diagnostics.md",
      ].includes(path)
    ) {
      // These isolated suites currently execute JavaScript and JSON fixtures.
      // A new source/runtime type needs the broad checks until classified.
      if (!/\.(?:[cm]?js|json|md)$/.test(path)) return complete();
      for (const suite of selectSuites([path])) {
        if (suite.name !== "testing") tooling.add(suite.name);
      }
      if (/\.[cm]?js$/.test(path) && !codeqlIgnoredJsTest.test(path))
        security.add("javascript-typescript");
      continue;
    }
    if (
      ((/^docs\//.test(path) ||
        !path.includes("/") ||
        /^\.agents\//.test(path)) &&
        /\.md$/.test(path)) ||
      inertReadme.test(path)
    )
      continue;
    if (/^(?:public|docs)\//.test(path) && inertAsset.test(path)) continue;
    if (
      [
        "scripts/build.mjs",
        "scripts/build.test.mjs",
        "next.config.ts",
      ].includes(path)
    ) {
      jest = "full";
      typecheck = true;
      buildCheck = true;
      if (!codeqlIgnoredJsTest.test(path))
        security.add("javascript-typescript");
      continue;
    }
    if (/^\.env\.(?:local|e2e)\.example$/.test(path)) {
      jest = "full";
      continue;
    }
    if (/^scripts\//.test(path) && /\.(?:[cm]?[jt]sx?|json)$/.test(path)) {
      jest = "full";
      typecheck = true;
      if (redisScripts.test(path)) integrations.add("redis");
      for (const suite of selectSuites([path])) {
        if (suite.name !== "testing") tooling.add(suite.name);
      }
      if (/\.[cm]?[jt]sx?$/.test(path) && !codeqlIgnoredJsTest.test(path))
        security.add("javascript-typescript");
      continue;
    }
    if (critical.test(path)) {
      const desktopExtra =
        /^packages\/desktop\//.test(path) &&
        /\.(?:html|css|sh|plist|desktop)$/.test(path);
      if (
        !/\.(?:[cm]?[jt]sx?|json|rs|toml|lock)$/.test(path) &&
        !snapshotFile.test(path) &&
        !desktopExtra
      )
        return complete();
      jest = "full";
      typecheck = true;
      if (/^packages\/desktop\/src-tauri\//.test(path)) {
        integrations.add("desktop-linux");
        if (
          /\.(?:rs|toml|lock)$/.test(path) ||
          /tauri(?:\.[^/]+)?\.conf\.json$/.test(path)
        )
          security.add("rust");
      } else if (!/^packages\//.test(path)) {
        integrations.add("redis");
      }
      for (const suite of selectSuites([path])) {
        if (suite.name !== "testing") tooling.add(suite.name);
      }
      if (/\.[cm]?[jt]sx?$/.test(path) && !codeqlIgnoredJsTest.test(path))
        security.add("javascript-typescript");
      continue;
    }
    if (
      /^(?:app|components|hooks)\//.test(path) &&
      (/\.(?:[cm]?[jt]sx?|css|scss)$/.test(path) || snapshotFile.test(path))
    ) {
      if (!exists(path)) jest = "full";
      else if (jest !== "full") jest = "related";
      typecheck = true;
      for (const suite of selectSuites([path])) {
        if (suite.name !== "testing") tooling.add(suite.name);
      }
      if (/\.[cm]?[jt]sx?$/.test(path) && !codeqlIgnoredJsTest.test(path))
        security.add("javascript-typescript");
      continue;
    }
    return complete();
  }
  return {
    jest,
    typecheck,
    buildCheck,
    integrations: integrationSuites.filter((name) => integrations.has(name)),
    lint,
    lintFull: false,
    tooling: allTooling.filter((name) => tooling.has(name)),
    languages: languages.filter((name) => security.has(name)),
    coverage,
  };
}

export function planForEvent(env = process.env, root = process.cwd()) {
  const event = env.GITHUB_EVENT_NAME;
  const full = event !== "pull_request";
  const coverage = ["push", "schedule"].includes(event);
  let paths = null;
  if (["pull_request", "push"].includes(event)) {
    try {
      paths = changedSince(env.CI_BASE_SHA, root);
    } catch {
      /* Missing history never skips checks. */
    }
  }
  const plan = selectPlan(full ? null : paths, { full, coverage, root });
  // Alerts persist per language, so a main push rescans only the languages it
  // changed. The nightly run rescans all of them with current queries.
  if (event === "push") plan.languages = selectPlan(paths, { root }).languages;
  return plan;
}

export function planOutputs(plan) {
  const shards = plan.jest === "full" ? [1, 2, 3, 4] : [1];
  const needsNode = plan.integrations.some((name) =>
    nodeIntegrationSuites.has(name),
  );
  const toolingNeedsNode = plan.tooling.some(
    (name) => !dependencyFreeToolingSuites.has(name),
  );
  return {
    jest: plan.jest,
    typecheck: String(plan.typecheck || plan.buildCheck),
    build_check: String(Boolean(plan.buildCheck)),
    integrations: String(plan.integrations.length > 0),
    integration_suites: JSON.stringify(plan.integrations),
    integration_matrix: JSON.stringify(
      plan.integrations.length ? plan.integrations : ["docker"],
    ),
    integration_needs_node: String(needsNode),
    lint: String(plan.lint),
    lint_full: String(plan.lintFull),
    tooling: String(plan.tooling.length > 0),
    tooling_suites: JSON.stringify(plan.tooling),
    tooling_needs_node: String(toolingNeedsNode),
    security: String(plan.languages.length > 0),
    languages: JSON.stringify(
      plan.languages.length ? plan.languages : ["javascript-typescript"],
    ),
    coverage: String(plan.coverage),
    shards: JSON.stringify(shards),
    shard_count: String(shards.length),
  };
}

/** Gate diagnostics contain only fixed messages and repository-owned job names. */
export class CIGateError extends Error {}

/** Intentional skips pass; a failed, missing, cancelled or unexpectedly skipped job fails. */
export function assertGate(needs) {
  if (needs.changes?.result !== "success")
    throw new CIGateError("CI planning did not succeed");
  const outputs = needs.changes.outputs;
  for (const name of [
    "typecheck",
    "build_check",
    "integrations",
    "tooling",
    "security",
    "lint",
  ]) {
    if (!["true", "false"].includes(outputs?.[name]))
      throw new CIGateError("Invalid CI plan");
  }
  if (outputs.build_check === "true" && outputs.typecheck !== "true")
    throw new CIGateError("Invalid CI plan");
  if (!["none", "related", "full"].includes(outputs.jest))
    throw new CIGateError("Invalid Jest plan");
  if (outputs.integrations === "true") {
    let selected;
    try {
      selected = JSON.parse(outputs.integration_suites);
    } catch {
      throw new CIGateError("Invalid integration plan");
    }
    if (
      !Array.isArray(selected) ||
      !selected.length ||
      selected.some((name) => !integrationSuites.includes(name))
    )
      throw new CIGateError("Invalid integration plan");
  }
  const expected = {
    typecheck: outputs.typecheck === "true",
    integrations: outputs.integrations === "true",
    tooling: outputs.tooling === "true",
    codeql: outputs.security === "true",
    jest: outputs.jest !== "none",
    lint: outputs.lint === "true",
  };
  for (const [job, required] of Object.entries(expected)) {
    if (needs[job]?.result !== (required ? "success" : "skipped"))
      throw new CIGateError(`CI job did not satisfy its plan: ${job}`);
  }
}
