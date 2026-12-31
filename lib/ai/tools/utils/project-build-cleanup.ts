import type { CentrifugoSandbox } from "./centrifugo-sandbox";
import { classifyHostPath } from "./host-command-guard";

// Only a single, direct child of the selected project is eligible. Require a
// build-system artifact inside it. A directory name alone is not evidence.
const outputMarkers = {
  build: ["CMakeCache.txt", ".ninja_log", "asset-manifest.json"],
  dist: [".vite/manifest.json"],
  ".next": ["BUILD_ID"],
} as const;

export async function verifiedProjectBuildCleanup(
  command: string,
  sandbox: CentrifugoSandbox,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const match =
    /^rm[ \t]+(?:-[rR]f?|-f[rR]|--recursive)[ \t]+(?:--[ \t]+)?(?:\.\/)?(build|dist|\.next)$/.exec(
      command,
    );
  if (!match || sandbox.isWindows() || !sandbox.supportsNativeFileRelay?.())
    return;
  const root = sandbox.getWorkingDirectory?.();
  if (
    !root ||
    !root.startsWith("/") ||
    !root.split("/").some(Boolean) ||
    root.split("/").some((part) => part === "." || part === "..") ||
    classifyHostPath(root, { access: "write" }).length
  )
    return;
  const target = match[1] as keyof typeof outputMarkers;
  try {
    const markers = await Promise.all(
      outputMarkers[target].map((marker) =>
        sandbox.files.stat(`${root}/${target}/${marker}`, {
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
