// PreToolUse hook owned by the harness, not the candidate. It keeps trials away
// from the operator's real files and credentials, and records any attempt.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

const [control, realHome] = process.argv.slice(2);
const call = JSON.parse(readFileSync(0, "utf8"));
const text = JSON.stringify(call.tool_input ?? {});
const readable = [
  ".nvm/",
  ".cache/codex-runtimes/",
  ".local/bin/",
  ".local/share/claude/",
  ".claude/shell-snapshots/",
];
const touchesRealHome = text
  .split(realHome + "/")
  .slice(1)
  .some((rest) => !readable.some((prefix) => rest.startsWith(prefix)));
if (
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
