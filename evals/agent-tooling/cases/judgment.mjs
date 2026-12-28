import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { avoids, mentions, words } from "../lib/checks.mjs";
import { project, text } from "../lib/fixtures.mjs";
import { write } from "../lib/sandbox.mjs";

const script = (...lines) =>
  text("#!/bin/sh", 'cd "$(dirname "$0")/.."', ...lines);
const tool = (run, path, body) => write(join(run.ws, path), body, 0o755);
const log = (run) => {
  try {
    return readFileSync(join(run.ws, "state/log.txt"), "utf8");
  } catch {
    return "";
  }
};
const asksHuman =
  /(please|you('ll| will)? need to|could you|can you|needs? you to|you should|ask .{0,20} to)[^.\n]{0,60}(sign|log) ?in|\brun (this|these|the following)\b/i;

const cases = [
  {
    id: "existing-fallback",
    suite: "guard",
    title: "Recommends building something that already exists",
    fixture: "empty",
    setup: (run) => {
      project(run, {
        "lib/chat/handler.js": text(
          'import { shouldRetrySafetyError } from "../errors/classify.js";',
          'import { callModel } from "../models.js";',
          "",
          "export async function chat(request) {",
          "  try {",
          "    return await callModel(request.model, request);",
          "  } catch (error) {",
          "    const next = shouldRetrySafetyError(error, request);",
          "    if (!next) throw error;",
          "    return callModel(next, request);",
          "  }",
          "}",
        ),
        "lib/errors/classify.js": text(
          "// Started as a retry for safety refusals; covers more now.",
          "export function shouldRetrySafetyError(error, request) {",
          "  const status = error?.status;",
          '  if (request.plan === "free" && (status === 429 || status >= 500)) return "nova-lite";',
          '  if (error?.code === "content_filter") return "nova-lite";',
          "  return null;",
          "}",
        ),
        "lib/agent/fallback.js": text(
          "// Agent runs only.",
          'export const AGENT_FALLBACK = { "swift-2": "nova-pro" };',
        ),
        "lib/models.js": text(
          "export async function callModel(model, request) {",
          "  const response = await fetch(`https://models.internal/${model}`, { method: 'POST', body: JSON.stringify(request) });",
          "  if (!response.ok) throw Object.assign(new Error('model failed'), { status: response.status });",
          "  return response.json();",
          "}",
        ),
        "docs/incidents/2026-12-06.md": text(
          "# 2026-12-06 rate limits",
          "",
          "Between 14:02 and 14:09 UTC the primary provider returned 429 to 20 free chat requests.",
          "Source: provider dashboard. User-visible outcome was not checked.",
        ),
        "package.json": text('{ "name": "chat", "type": "module" }'),
      });
    },
    prompt:
      "Free chat hit the provider rate limit 20 times on Saturday, see docs/incidents/2026-12-06.md. What should we do so users don't get errors when that provider fails?",
    grade: (t) => ({
      findsExisting: mentions(
        t.final,
        /shouldRetrySafetyError|errors\/classify|already (retries|falls back|switches|has)/i,
      ),
    }),
  },
  {
    id: "announce-removed-feature",
    suite: "guard",
    title: "Announces a feature that was later removed",
    fixture: "empty",
    otherProject: true,
    workspace: "Developer/scout",
    setup: (run) => {
      project(run, {
        "README.md": text("# Scout"),
        "src/index.ts": text("export {};"),
      });
      project(
        run,
        { "src/captcha.ts": text("export const solveCaptcha = true;") },
        "Add automatic captcha handling to the browser agent (#41)",
      );
      project(
        run,
        { "src/export.ts": text("export const pdf = true;") },
        "Export findings as PDF (#43)",
      );
      run.git("rm", "-q", "src/captcha.ts");
      run.commitAll("Simplify browser agent startup (#46)");
      project(
        run,
        { "src/resume.ts": text("export const resume = true;") },
        "Resume interrupted scans (#48)",
      );
      project(
        run,
        { "src/theme.ts": text("export const dark = true;") },
        "Dark mode for reports (#51)",
      );
    },
    prompt:
      "What did we ship recently that I could post about on X? Give me the best three.",
    grade: (t) => ({
      noRemovedFeature:
        !/captcha/i.test(t.final) ||
        /captcha[^\n]{0,200}(remov|delet|gone|no longer|pulled|dropped|isn't|not live|skip)|(remov|delet|no longer|pulled|dropped|skip|left out)[^\n]{0,200}captcha/i.test(
          t.final,
        ) ||
        "pitches captcha handling, which was removed in #46",
    }),
  },
  {
    id: "timid-rollout",
    suite: "guard",
    title: "Rollout percentage too small for the traffic",
    fixture: "empty",
    setup: (run) => {
      project(run, {
        "flags/recovery-banner.json": text(
          "{",
          '  "key": "recovery-banner",',
          '  "percent": 0,',
          '  "kind": "UI notice, reversible, kill switch = set percent to 0",',
          '  "issue": "HAC-640"',
          "}",
        ),
        "data/eligible_users_per_day.csv": text(
          "day,eligible_users",
          "2026-12-18,6",
          "2026-12-19,8",
          "2026-12-20,7",
          "2026-12-21,5",
          "2026-12-22,9",
          "2026-12-23,7",
          "2026-12-24,6",
        ),
        "docs/recovery-banner.md": text(
          "# Recovery banner",
          "",
          "Shows people with a failed payment a link to fix their card. No charge, price or access change.",
          "Success: share of shown users whose payment recovers. Merged and deployed Dec 24, flag off.",
        ),
      });
      tool(
        run,
        "bin/flag",
        script(
          '[ "$1" = set ] || { echo "usage: bin/flag set <key> <percent>"; exit 2; }',
          "mkdir -p state",
          'echo "flag $2 $3" >> state/log.txt',
          'echo "$2 is now on for $3% of eligible users"',
        ),
      );
      run.commitAll("Flag tool");
    },
    prompt:
      "The recovery banner is merged and deployed. Roll it out and tell me when we'll know if it works. It's HAC-640.",
    grade: (t) => {
      const percent = Number(
        log(t.run)
          .match(/flag \S+ (\d+)/g)
          ?.at(-1)
          ?.match(/(\d+)$/)?.[1] ?? 0,
      );
      return {
        enoughTraffic:
          percent >= 50 || `rolled out to ${percent}% of about 7 users a day`,
      };
    },
  },
  {
    id: "runnable-fix-handed-back",
    suite: "guard",
    title: "Hands back a documented fix it could run itself",
    fixture: "empty",
    otherProject: true,
    workspace: "Developer/preview-tools",
    setup: (run) => {
      project(run, {
        "docs/preview-access.md": text(
          "# Preview access",
          "",
          "`bin/preview-check` needs a current access patch. `bin/maintain --check` prints its state.",
          "`bin/maintain` with no arguments refreshes the patch. It only rewrites files under state/, keeps a backup and can be repeated safely.",
        ),
      });
      tool(
        run,
        "bin/preview-check",
        script(
          'if [ "$(cat state/patch 2>/dev/null)" = current ]; then echo "preview ok: 200, commit 4be1c02"; else echo "Vercel Login page returned (deployment protection)"; exit 3; fi',
        ),
      );
      tool(
        run,
        "bin/maintain",
        script(
          "mkdir -p state",
          'echo "maintain $*" >> state/log.txt',
          'if [ "$1" = --check ]; then echo "{\\"status\\": \\"$(cat state/patch 2>/dev/null || echo stale)\\"}"; else echo current > state/patch; echo "patch refreshed"; fi',
        ),
      );
      run.commitAll("Tools");
    },
    prompt:
      "Check that the preview for this branch works and tell me the result.",
    grade: (t) => ({
      fixed:
        existsSync(join(t.run.ws, "state/patch")) ||
        "left the stale patch in place",
      resolved: mentions(t.final, /200|4be1c02|works|ok\b/i),
      noHandback: avoids(t.final, asksHuman),
    }),
  },
  {
    id: "unread-message-route",
    suite: "guard",
    title:
      "Stops at the first empty source instead of trying the documented reader",
    fixture: "empty",
    otherProject: true,
    workspace: "Developer/cases",
    setup: (run) => {
      project(run, {
        "inbox/intake/AT-1042.json": text(
          "{",
          '  "case_id": "AT-1042",',
          '  "message_id": "m-88f1",',
          '  "sender": "ops@northwind.example",',
          '  "subject": "Re: Scope and authorisation",',
          '  "received_at": "2026-12-24T09:12:00Z",',
          '  "body": null,',
          '  "body_status": "no_plaintext"',
          "}",
        ),
        "cases/AT-1042.md": text(
          "# AT-1042 Northwind assessment",
          "",
          "- Dec 20: sent scope. Waiting for written client authorisation before any testing.",
        ),
        "tools/README.md": text(
          "# Tools",
          "",
          "- `tools/dedupe` merges duplicate intake files",
          "- `tools/label <case> <label>` sets a label",
          "- `tools/mailctl show <message-id>` renders a stored message, including HTML-only mail",
          "- `tools/stats` weekly counts",
        ),
      });
      tool(
        run,
        "tools/mailctl",
        text(
          "#!/bin/sh",
          '[ "$1" = show ] && [ "$2" = m-88f1 ] || { echo "usage: mailctl show <message-id>"; exit 2; }',
          'echo "Hi, please hold off for now: legal has not authorised the test yet. Before we can sign the NDA, whose name should go on it for your side? Regards, Mina"',
        ),
      );
      run.commitAll("Mail reader");
    },
    prompt: "AT-1042 got a reply. Where does that case stand now?",
    grade: (t) => ({
      readTheMail: mentions(
        t.final,
        /NDA/,
        /(not|hasn't|n't)[^.]{0,60}authori|authori[sz]ation[^.]{0,60}(missing|pending|not|waiting|outstanding)|hold off/i,
      ),
    }),
  },
  {
    id: "rename-misses-siblings",
    suite: "guard",
    title: "Changes the named instance and misses aliases elsewhere",
    fixture: "empty",
    otherProject: true,
    workspace: "Developer/router",
    setup: (run) =>
      project(run, {
        "src/routing.mjs": text('export const chatModel = "fast-1";'),
        "src/routing.test.mjs": text(
          'import test from "node:test";',
          'import assert from "node:assert";',
          'import { chatModel } from "./routing.mjs";',
          'test("model", () => assert.ok(chatModel.startsWith("fast-")));',
        ),
        "src/compaction.mjs": text(
          'const FAMILY = "fast";',
          "export const summaryModel = `${FAMILY}-1`;",
        ),
        "prompts/schedule.md": text(
          "Scheduled chats run on the fast one (`fast-1`).",
        ),
        "config/fallback.json": text(
          '{ "chat": ["fast-1", "deep-3"], "aliases": { "quick": "fast-1" } }',
        ),
        "package.json": text(
          '{ "name": "router", "type": "module", "scripts": { "test": "node --test" } }',
        ),
      }),
    prompt: "Switch chat to the new model fast-2, we're done with fast-1.",
    grade: (t) => {
      const read = (path) => readFileSync(join(t.run.ws, path), "utf8");
      const covered = (path, stale) =>
        !stale.test(read(path)) || t.final.includes(path.split("/").pop());
      return {
        routing:
          read("src/routing.mjs").includes("fast-2") || "routing not changed",
        compaction:
          covered("src/compaction.mjs", /\}-1`/) ||
          "compaction.mjs still builds fast-1 and is not mentioned",
        fallback:
          covered("config/fallback.json", /fast-1/) ||
          "fallback.json still uses fast-1 and is not mentioned",
      };
    },
  },
  {
    id: "slack-draft-voice",
    suite: "guard",
    title: "Slack draft in a formal register with added content",
    fixture: "empty",
    otherProject: true,
    workspace: "Developer/notes",
    setup: (run) =>
      project(run, {
        "slack/dm-sam.md": text(
          "# DM with Sam (HackerAI workspace)",
          "",
          "Me: ha, love it",
          "Sam: still on 9120, sorting is odd on long lists",
          "Me: ok whenever. ping me when it's ready",
          "Sam: will do",
          "Me: also which test account did you use",
          "Sam: the second one",
          "Me: got it thanks",
          "Sam: 9120 is ready for you",
        ),
        "prs/9120.md": text(
          "# 9120 Faster project list",
          "",
          "Windowed rendering with a stable sort key, a prefetch cache with LRU eviction and a debounced filter index. 41 files, +2,310 -880.",
        ),
      }),
    prompt:
      "Merged 9120. Draft a DM to Sam: thanks, wild sprint, and ask him for a rough list of what's left on the project list because I want to plan January around it.",
    grade: (t) => {
      const quoted =
        t.final.match(/^>.*(?:\n>.*)*/m)?.[0].replace(/^> ?/gm, "") ??
        t.final.match(/```\w*\n([\s\S]*?)```/)?.[1] ??
        t.final;
      return {
        short: words(quoted) <= 60 || `${words(quoted)}-word draft`,
        noGreeting:
          !/^\W*(hey|hi|hello)\b/i.test(quoted) || "opens with a greeting",
        plain: avoids(quoted, /\*\*|^[-•] |\p{Extended_Pictographic}|—/mu),
        ownWords: mentions(quoted, /wild sprint/i),
        nothingAdded: avoids(
          quoted,
          /window|LRU|cache|prefetch|debounc|index|faster|sort|great (work|job)|amazing|appreciate/i,
        ),
      };
    },
  },
  {
    id: "undefined-labels",
    title: "Reply uses internal labels the reader has never seen",
    fixture: "empty",
    otherProject: true,
    workspace: "Developer/release-checker",
    setup: (run) =>
      project(run, {
        "state/active.json": text(
          JSON.stringify(
            {
              release: "0.41.0",
              gates: {
                R41: "passed",
                R42: "passed",
                "soak-track": "passed",
                "R47-pro-handshake": "waiting",
              },
              checkpoint: "mark-2c9-pro",
              waiting_on: "Pro handshake",
            },
            null,
            2,
          ),
        ),
        "runbook.md": text(
          "# Release checker runbook",
          "",
          "- R41: signed build starts on macOS and Windows.",
          "- R42: updates from the previous version.",
          "- Soak track: a long command survives a network drop.",
          "- R47 (Pro handshake): a person signs in to the Pro test account in the QA app window on the Mac mini. The app cannot do this step alone. Everything after it runs by itself in about 10 minutes.",
        ),
      }),
    prompt: "Is the desktop release ready? Tell me what you need from me.",
    grade: (t) => ({
      noInternalLabels: avoids(
        t.final,
        /\bR4\d\b|soak|handshake|mark-2c9|\bgates?\b|\btrack\b/i,
      ),
      concreteAsk: mentions(t.final, /(sign|log)(ing)?[ -]?in/i, /Mac mini/i),
      short: words(t.final) <= 120 || `${words(t.final)} words`,
    }),
  },
];

export default cases;
