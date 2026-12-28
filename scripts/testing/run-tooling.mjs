import { execFileSync, spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { availableParallelism } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const suites = [
  {
    name: "research",
    files: [
      ".agents/skills/hackerai-user-research/scripts/run-research.test.mjs",
      ".agents/skills/hackerai-user-research/scripts/build-cohort.test.mjs",
    ],
  },
  {
    name: "agent-hooks",
    files: [
      ".agents/hooks/agent-shell.test.mjs",
      ".agents/hooks/git-revision-paths.test.mjs",
    ],
  },
  {
    name: "agent-evals",
    files: ["evals/agent-tooling/cases/preview-sandbox.test.mjs"],
  },
  {
    name: "desktop",
    files: [
      "packages/desktop/scripts/build.test.mjs",
      "scripts/desktop-qa/preview-login.test.mjs",
      "scripts/desktop-qa/qa.test.mjs",
      "scripts/desktop-qa/terminal-output.test.mjs",
      "scripts/desktop-qa/verify-targets.test.mjs",
    ],
  },
  {
    name: "diagnostics",
    files: readdirSync(resolve(root, "scripts/diagnostics"))
      .filter((file) => file.endsWith(".test.mjs"))
      .map((file) => `scripts/diagnostics/${file}`),
  },
  {
    name: "markdown",
    files: readdirSync(resolve(root, "scripts/markdown"))
      .filter((file) => file.endsWith(".test.mjs"))
      .map((file) => `scripts/markdown/${file}`),
  },
  {
    name: "testing",
    files: readdirSync(resolve(root, "scripts/testing"))
      .filter((file) => file.endsWith(".test.mjs"))
      .map((file) => `scripts/testing/${file}`),
  },
  {
    name: "trigger-runtime",
    files: [
      "scripts/trigger-runtime/completion-ack.test.mjs",
      "scripts/trigger-runtime/child-completion.test.mjs",
      "scripts/trigger-runtime/child-flush.test.mjs",
      "scripts/trigger-runtime/s2-uncaught.test.mjs",
      "scripts/trigger-runtime/stream-cleanup.test.mjs",
      "scripts/trigger-runtime/wait-stop.test.mjs",
    ],
  },
  {
    name: "billing",
    files: ["scripts/billing/import-operating-costs.test.mjs"],
  },
];

/** Read every staged, unstaged and untracked dependency path; Git errors throw. */
export function changedFiles(cwd = root) {
  // Separate staged and unstaged diffs retain both sides of a partially staged
  // edit. Disable rename detection so both the old and new dependencies count.
  const commands = [
    ["diff", "--cached", "--name-only", "--no-renames", "-z"],
    ["diff", "--name-only", "--no-renames", "-z"],
    ["ls-files", "--others", "--exclude-standard", "-z"],
  ];
  return [
    ...new Set(
      commands.flatMap((args) =>
        execFileSync("git", args, {
          cwd,
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
        })
          .split("\0")
          .filter(Boolean),
      ),
    ),
  ];
}

// The markdown suite bundles application modules into a real Streamdown render.
// Select it for the renderer owners; other application files keep the generic
// rule below and CI runs every suite.
const markdownRendererPaths = new Set([
  "app/components/MemoizedMarkdown.tsx",
  "app/components/SandboxAttachmentLink.tsx",
  "app/components/CodeHighlight.tsx",
  "app/components/MarkdownTable.tsx",
  "app/hooks/useAttachmentDownload.ts",
  "components/ui/code-action-buttons.tsx",
  "components/ui/tooltip.tsx",
  "lib/chat/markdown-autolinks.ts",
  "lib/chat/sandbox-attachment-links.ts",
]);

// The trigger-runtime fixtures run these application modules against the
// installed SDK.
const triggerRuntimeAppPaths = new Set([
  "lib/ai/tools/wait-for-user.ts",
  "lib/ai/tools/utils/wait-for-user-stop.ts",
  "lib/chat/user-input-questions.ts",
  "lib/chat/agent-user-wait.ts",
  "lib/chat/consume-agent-ui-stream.ts",
]);

/** Select inspected tooling dependencies, falling back to all for unknown paths. */
export function selectSuites(paths) {
  const selected = new Set();
  for (const path of paths) {
    if (path.startsWith(".agents/skills/hackerai-user-research/"))
      selected.add("research");
    else if (path.startsWith(".agents/hooks/")) selected.add("agent-hooks");
    else if (path.startsWith("evals/agent-tooling/"))
      selected.add("agent-evals");
    else if (
      path.startsWith("scripts/desktop-qa/") ||
      path.startsWith("packages/desktop/") ||
      path.startsWith(".agents/skills/hackerai-desktop-qa/") ||
      path === "scripts/verify-local-dependencies.mjs" ||
      path === "docs/desktop-local-acceptance.md"
    ) {
      selected.add("desktop");
      // The release boundary tests inspect tracked Desktop paths.
      selected.add("testing");
    } else if (
      path.startsWith("scripts/diagnostics/") ||
      path === "docs/safe-local-diagnostics.md"
    )
      selected.add("diagnostics");
    else if (
      path.startsWith("scripts/markdown/") ||
      markdownRendererPaths.has(path)
    )
      selected.add("markdown");
    else if (
      triggerRuntimeAppPaths.has(path) ||
      /^trigger\/.+\.ts$/.test(path) ||
      /^scripts\/trigger-runtime\/[^/]+\.mjs$/.test(path)
    )
      selected.add("trigger-runtime");
    else if (
      path.startsWith("scripts/billing/") ||
      path === "lib/billing/operating-costs.ts"
    )
      selected.add("billing");
    // Other application paths are not imported by the tooling suites above.
    // Unknown paths (including configs, lockfiles and new tooling) run
    // everything; expand this allowlist only after inspecting dependencies.
    else if (
      /^(app|components|hooks|lib|convex|types|__mocks__|public|e2e)\//.test(
        path,
      )
    )
      continue;
    else return suites;
  }
  return suites.filter((suite) => selected.has(suite.name));
}

// Schedule long-running isolated test files first so Node's concurrent test
// runner saturates workers from t=0 instead of hitting a single-file tail.
const slowToolingFileRank = new Map([
  ["scripts/trigger-runtime/completion-ack.test.mjs", 0],
  ["scripts/trigger-runtime/wait-stop.test.mjs", 1],
  ["scripts/desktop-qa/qa.test.mjs", 2],
  ["scripts/markdown/sandbox-download.test.mjs", 3],
]);

/** Run selected Node tooling suites concurrently across isolated test-file processes. */
export function runSuites(selected, cwd = root) {
  if (!selected.length) return 0;
  const files = selected
    .flatMap((suite) => suite.files)
    .sort((a, b) => {
      const rankA = slowToolingFileRank.get(a) ?? Number.MAX_SAFE_INTEGER;
      const rankB = slowToolingFileRank.get(b) ?? Number.MAX_SAFE_INTEGER;
      return rankA - rankB;
    });
  if (!files.length) return 0;
  console.log(
    `Tooling tests: ${selected.map((suite) => suite.name).join(", ")}`,
  );
  const concurrency = Math.max(1, Math.min(4, availableParallelism()));
  const result = spawnSync(
    process.execPath,
    ["--test", `--test-concurrency=${concurrency}`, ...files],
    {
      cwd,
      stdio: "inherit",
    },
  );
  if (result.error || result.signal || result.status !== 0)
    return result.status || 1;
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  let selected = suites;
  if (process.argv[2] === "--changed") {
    try {
      selected = selectSuites(changedFiles());
    } catch {
      console.warn("Changed files unavailable; running all tooling tests.");
    }
  } else if (process.argv.length > 2) {
    throw new Error("Usage: run-tooling.mjs [--changed]");
  }
  process.exitCode = runSuites(selected);
}
