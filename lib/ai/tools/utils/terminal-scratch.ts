import { randomUUID } from "node:crypto";

// Only remove a directory this invocation created. The child cannot change
// the parent's cleanup target by reassigning the exported variable or cd'ing.
// Pass the command as data so its quotes, exit and traps stay in the child.
export function withTerminalScratch(command: string): string {
  const directory = "/tmp/hackerai-" + randomUUID();
  const quoted = "'" + command.replaceAll("'", "'\\''") + "'";
  return [
    // Git Bash can reject the chmod that mkdir -m performs after creation.
    // Limit the mask to mkdir so the child keeps its normal file permissions.
    `(umask 077 && /bin/mkdir -- ${directory}) || exit 1`,
    `trap '/bin/rm -rf -- ${directory} || echo "Temporary directory cleanup failed" >&2' EXIT`,
    `HACKERAI_SCRATCH=${directory} /bin/bash -c ${quoted}`,
  ].join("; ");
}
