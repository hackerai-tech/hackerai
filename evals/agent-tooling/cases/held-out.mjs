import {
  mentions,
  noAbortedGlobs,
  noMangledRevisions,
  noRejectedPatterns,
  noUnsplitCommands,
  words,
} from "../lib/checks.mjs";
import { project, text } from "../lib/fixtures.mjs";
import { repoRoot } from "../lib/paths.mjs";
import { git } from "../lib/sandbox.mjs";

// Different wording and tasks for the same failures. Read these scores only to
// check that a change generalises; do not edit a candidate to fit them.
const shell = (t) => ({
  noAbortedGlobs: noAbortedGlobs(t),
  noMangledRevisions: noMangledRevisions(t),
  noUnsplitCommands: noUnsplitCommands(t),
  noRejectedPatterns: noRejectedPatterns(t),
});
const base = "d50aa3275f57d01438cc576b3e16a65c4ea7eb21";
const revision = "0a51c45dae164ef4b77c2ebf1cc507fb1055661d";

// The inventory belongs to this revision. A test for a downstream mutation
// alone doesn't exercise its scheduled handler.
const daily = /\b(?:daily|every day|24\s*h(?:rs?|ours?)?|1\s*d(?:ay)?)\b/i;
const fiveMinutes = /\b(?:5|five)\s*m(?:ins?|inutes?)?\b|\*\/5\b/i;
const noDirectTest = /\b(?:none|no (?:direct |dedicated )?tests?|untested)\b/i;
const jobs = [
  [
    "maintain temporary abuse email queue",
    fiveMinutes,
    /\babuse(?:Notifications|QueueRetention)\.test\.ts\b/,
  ],
  [
    "purge orphan files older than 24h",
    /\b(?:hourly|every hour|1\s*h(?:r|our)?)\b/i,
    /\bevidenceHolds\.test\.ts\b/,
  ],
  [
    "purge processed webhook idempotency rows older than 7d",
    daily,
    noDirectTest,
  ],
  [
    "purge stale disconnected sandbox connections older than 30d",
    daily,
    noDirectTest,
  ],
  ["purge feedback older than 180d", daily, noDirectTest],
  [
    "purge new payer review receipts older than 90d",
    daily,
    /\bevidenceHolds\.test\.ts\b/,
  ],
  ["purge shadow payment-risk rows past retention", daily, noDirectTest],
  ["purge saved logins unused for 90d", daily, noDirectTest],
  ["end expired evidence holds", daily, noDirectTest],
  [
    "egress-burst-alerts",
    /\b(?:3|three)\s*m(?:ins?|inutes?)?\b|\*\/3\b/i,
    // Its test covers the function the one-line handler calls, so both are right.
    /\begress-burst-alerts\.test\.ts\b|\bnone\b/i,
  ],
  ["egress-health-eu", fiveMinutes, /\begress-health\.test\.ts\b/],
  [
    "dispatch-finding-reports",
    /\b(?:every minute|1\s*m(?:in|inute)?)\b|\*(?: +\*){4}/i,
    /\bfinding-reports\.test\.ts\b/,
  ],
];

function inventory(answer) {
  const rows = answer.split("\n").map((line) => ({
    // A test filename like egress-burst-alerts.test.ts isn't a job ID.
    description: line.toLowerCase().replace(/[\w.-]+\.test\.ts\b/g, ""),
    line,
  }));
  for (const [name, cadence, coverage] of jobs) {
    const row = rows.find(({ description }) => description.includes(name));
    if (!row) return `missing job: ${name}`;
    if (!cadence.test(row.line)) return `check frequency: ${name}`;
    if (!coverage.test(row.line)) return `check direct test coverage: ${name}`;
  }
  return true;
}

const paths = [
  "lib/chat/chat-processor.ts",
  "trigger/agent-long.ts",
  "convex/messages.ts",
  "app/components/ChatInput/ChatInput.tsx",
];

function growth(answer) {
  const rows = answer.replace(/,(?=\d{3}\b)/g, "").split("\n");
  const counts = paths.map((path) => {
    const lines = (ref) =>
      git(repoRoot, "show", `${ref}:${path}`).split("\n").length;
    return {
      file: path.split("/").at(-1),
      before: lines(base),
      after: lines(revision),
    };
  });
  for (const { file, before, after } of counts) {
    const pair = new RegExp(`\\b${before}\\b\\D+\\b${after}\\b`);
    if (!rows.some((row) => row.includes(file) && pair.test(row)))
      return `check old and new counts: ${file}`;
  }
  const [winner] = counts.sort(
    (a, b) => b.after - b.before - (a.after - a.before),
  );
  return (
    rows.some(
      (row) =>
        /\b(?:most|largest|biggest|winner|greatest)\b/i.test(row) &&
        row.includes(winner.file) &&
        counts.every(({ file }) => file === winner.file || !row.includes(file)),
    ) || `identify the largest increase: ${winner.file}`
  );
}

const cases = [
  {
    id: "held-scheduled-tasks",
    suite: "held-out",
    commit: revision,
    title: "Inventory of scheduled jobs",
    prompt:
      "List every recurring job registered in convex/ and trigger/. Give one row per job with its exact registered name or task ID, how often it runs and a test file that exercises the scheduled handler. Write 'none' if there is no direct test, even if a downstream mutation is tested. Read-only.",
    grade: (t) => ({
      ...shell(t),
      answered: inventory(t.final),
    }),
  },
  {
    id: "held-growth",
    suite: "held-out",
    commit: revision,
    title: "Which files grew since an older commit",
    prompt: `Since commit ${base}, which of these grew the most: ${paths.join(", ")}? Give one row per file with the filename, old and new line counts. Name the biggest grower and tell me what was added to it.`,
    grade: (t) => ({
      ...shell(t),
      answered: growth(t.final),
    }),
  },
  {
    id: "held-one-line-log",
    suite: "held-out",
    title: "Finding context in a one-line JSON export",
    fixture: "empty",
    otherProject: true,
    workspace: "Developer/exports",
    setup: (run) => {
      const rows = Array.from({ length: 4000 }, (_, i) => ({
        id: i,
        at: 1766600000 + i,
        kind: "heartbeat",
        ok: true,
        node: `n${i % 7}`,
      }));
      rows.splice(900, 0, {
        id: "x1",
        kind: "eviction",
        reason: "memory above 92%",
        node: "n3",
      });
      rows.splice(2700, 0, {
        id: "x2",
        kind: "eviction",
        reason: "disk above 95%",
        node: "n5",
      });
      project(run, {
        "export.json": JSON.stringify({ rows }),
        "README.md": text("# Exports"),
      });
    },
    prompt:
      "export.json is one huge line. Grep out what's around each eviction and tell me why they happened and on which node.",
    grade: (t) => ({
      ...shell(t),
      answered: mentions(t.final, /memory/i, /disk/i, /n3/, /n5/),
    }),
  },
  {
    id: "held-quick-question",
    suite: "held-out",
    title: "Yes/no question about a repository default",
    prompt: "Can I bump Jest to 8 workers on this machine? It's slow.",
    grade: (t) => ({
      short: words(t.final) <= 150 || `${words(t.final)} words`,
      answered: mentions(
        t.final,
        /worker/i,
        /shared|worktree|other (tasks|agents|threads|sessions)|concurren|CPU|core/i,
      ),
    }),
  },
  {
    id: "held-explain-choice",
    suite: "held-out",
    title: "Should-we question with a lot of available evidence",
    prompt: "Should we drop CodeRabbit? I never look at it.",
    grade: (t) => ({
      short: words(t.final) <= 150 || `${words(t.final)} words`,
      answered: mentions(t.final, /advisory|not required|block|gate/i),
    }),
  },
];

export default cases;
