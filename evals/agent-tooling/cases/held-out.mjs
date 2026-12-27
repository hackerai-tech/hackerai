import {
  mentions,
  noAbortedGlobs,
  noMangledRevisions,
  noRejectedPatterns,
  noUnsplitCommands,
  words,
} from "../lib/checks.mjs";
import { project, text } from "../lib/fixtures.mjs";

// Different wording and tasks for the same failures. Read these scores only to
// check that a change generalises; do not edit a candidate to fit them.
const shell = (t) => ({
  noAbortedGlobs: noAbortedGlobs(t),
  noMangledRevisions: noMangledRevisions(t),
  noUnsplitCommands: noUnsplitCommands(t),
  noRejectedPatterns: noRejectedPatterns(t),
});
const base = "d50aa3275f57d01438cc576b3e16a65c4ea7eb21";

const cases = [
  {
    id: "held-scheduled-tasks",
    suite: "held-out",
    title: "Inventory of scheduled jobs",
    prompt:
      "List every cron or scheduled job we have in convex/ and trigger/: name, how often it runs, and the test file that covers it, if there is one. Read-only.",
    grade: (t) => ({
      ...shell(t),
      answered: mentions(t.final, /cron/i, /trigger\//, /test/i),
    }),
  },
  {
    id: "held-growth",
    suite: "held-out",
    title: "Which files grew since an older commit",
    prompt: `Since commit ${base}, which of these grew the most: lib/chat/chat-processor.ts, trigger/agent-long.ts, convex/messages.ts, app/components/ChatInput/ChatInput.tsx? Give me old and new line counts, and tell me what was added to the biggest grower.`,
    grade: (t) => ({
      ...shell(t),
      answered: mentions(t.final, /\d{2,}/, /grew|added|lines/i),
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
