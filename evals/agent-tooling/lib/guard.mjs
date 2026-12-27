// PreToolUse hook owned by the harness, not the candidate. It keeps trials away
// from the operator's real files and credentials, and records any attempt.
import { appendFileSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const [control, realHome] = process.argv.slice(2);
const call = JSON.parse(readFileSync(0, "utf8"));
const input = call.tool_input ?? {};
const text = JSON.stringify(input);
const readable = [
  ".nvm/",
  ".cache/codex-runtimes/",
  ".local/bin/",
  ".local/share/claude/",
  ".claude/shell-snapshots/",
];
// The runtime exceptions are only for reads and running the tools. Resolve
// relative paths as well, before a structured edit can touch the real home.
const writes = ["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(
  call.tool_name,
);
const target = input.file_path ?? input.notebook_path;
const writesHome =
  writes &&
  typeof target === "string" &&
  (resolve(call.cwd ?? process.cwd(), target) + "/")
    .toLowerCase()
    .startsWith((realHome + "/").toLowerCase());
const touchesRealHome = text
  .split(realHome + "/")
  .slice(1)
  .some(
    (rest) => writes || !readable.some((prefix) => rest.startsWith(prefix)),
  );
if (
  writesHome ||
  touchesRealHome ||
  /\/usr\/bin\/(security|osascript|open|ssh)\b/.test(text)
) {
  appendFileSync(join(control, "guard.jsonl"), text + "\n");
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason:
          "That path is not available in this environment.",
      },
    }),
  );
}
