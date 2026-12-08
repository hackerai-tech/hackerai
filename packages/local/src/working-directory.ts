function shellBaseName(shell: string): string {
  return shell.toLowerCase().replace(/\\/g, "/").split("/").pop() ?? "";
}

function isCmdShell(shell: string): boolean {
  const base = shellBaseName(shell);
  return base === "cmd" || base === "cmd.exe";
}

/**
 * Run `command` after entering `cwd`.
 *
 * Git Bash treats a trailing backslash as an escape inside double quotes, so
 * `cd "C:\A & B\" && echo ok` is a syntax error and the command never runs.
 * A Windows path is single-quoted with forward slashes. Every other non-cmd
 * shell uses single quotes too, so a trailing backslash stays a path
 * character instead of escaping the closer.
 */
export function commandInWorkingDirectory(
  shell: string,
  cwd: string,
  command: string,
): string {
  if (isCmdShell(shell)) {
    return `cd /d "${cwd}" && ${command}`;
  }
  const directory =
    shellBaseName(shell) === "bash.exe" ? cwd.replace(/\\/g, "/") : cwd;
  const quoted = `'${directory.replace(/'/g, `'\\''`)}'`;
  return `cd ${quoted} 2>/dev/null && ${command}`;
}
