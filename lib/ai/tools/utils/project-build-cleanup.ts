import path from "node:path";
import type { CentrifugoSandbox } from "./centrifugo-sandbox";
import { classifyHostCommand, classifyHostPath } from "./host-command-guard";

// A directory name alone is not evidence. Require a build-system artifact in
// a direct child of the selected project, before any other command can run.
const outputMarkers = {
  build: ["CMakeCache.txt", ".ninja_log", "asset-manifest.json"],
  dist: [".vite/manifest.json"],
  ".next": ["BUILD_ID"],
} as const;

const removeOutput =
  /^rm[ \t]+(?:-[rR]f?|-f[rR]|--recursive)[ \t]+(?:--[ \t]+)?(["']?)(?:\.\/)?(build|dist|\.next)\1$/;
const removeWindowsOutput =
  /^(?:rd|rmdir)[ \t]+(?:\/s[ \t]+\/q|\/q[ \t]+\/s)[ \t]+("?)(build|dist|\.next)\1$/i;

export async function verifiedProjectBuildCleanup(
  command: string,
  sandbox: CentrifugoSandbox,
  signal?: AbortSignal,
): Promise<string | undefined> {
  // The first clause must match in its entirety. In particular no cd, shell
  // expansion or redirect can change what the metadata check refers to.
  const split = command.indexOf("&&");
  const first = (split < 0 ? command : command.slice(0, split)).replace(
    /^[ \t]+|[ \t]+$/g,
    "",
  );
  const posix = removeOutput.exec(first);
  const match = posix ?? removeWindowsOutput.exec(first);
  if (!match || !sandbox.supportsNativeFileRelay?.()) return;
  if (split >= 0) {
    // The classifier deduplicates identical risks. Independently classify
    // the rest so a second deletion never inherits the first one's check.
    const rest = command.slice(split + 2).trim();
    if (!rest || classifyHostCommand(rest).length) return;
  }
  const windows = sandbox.isWindows();
  const paths = windows ? path.win32 : path.posix;
  const root = sandbox.getWorkingDirectory?.();
  if (
    !root ||
    !(windows ? /^[a-z]:[\\/]/i.test(root) : root.startsWith("/")) ||
    !paths.relative(paths.parse(root).root, root) ||
    root.split(/[\\/]/).some((part) => part === "." || part === "..") ||
    classifyHostPath(root, { access: "write" }).length
  )
    return;
  const target = match[2].toLowerCase() as keyof typeof outputMarkers;
  try {
    if (windows) {
      if ((await sandbox.detectShell(signal)) !== (posix ? "bash" : "cmd"))
        return;
    } else if (!posix) return;
    const markers = await Promise.all(
      outputMarkers[target].map((marker) =>
        sandbox.files.stat(paths.join(root, match[2], marker), {
          signal,
          timeoutMs: 2000,
        }),
      ),
    );
    if (markers.some((entry) => entry.kind === "file")) return root;
  } catch {
    signal?.throwIfAborted();
    // Metadata can be unavailable on an older relay. Keep the normal prompt.
  }
}
