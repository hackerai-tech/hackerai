import "server-only";
import { getConvexClient } from "@/lib/db/convex-client";
import { api } from "@/convex/_generated/api";
import { resolveEnvironmentConnection } from "./environment";
import { CentrifugoSandbox } from "@/lib/ai/tools/utils/centrifugo-sandbox";
import {
  filesystemListDiagnostics,
  workspaceReaderCommand,
  WorkspaceFileError,
  type WorkspaceAccessProgress,
  type WorkspaceRequest,
} from "./workspace-files";
import { z } from "zod";

const resultSchema = z.object({
  root: z.string(),
  entries: z
    .array(
      z.object({
        name: z.string(),
        kind: z.enum(["file", "directory", "symlink", "other"]),
        size: z.number().nonnegative(),
        modified: z.number(),
      }),
    )
    .max(100)
    .optional(),
  total: z.number().int().min(0).max(5000).optional(),
  nextOffset: z.number().int().min(0).max(5000).nullable().optional(),
  data: z
    .string()
    .max(1_400_000)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/)
    .optional(),
  size: z
    .number()
    .int()
    .min(0)
    .max(50 * 1024 * 1024)
    .optional(),
  revision: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  unchanged: z.literal(true).optional(),
  nextByteOffset: z
    .number()
    .int()
    .min(0)
    .max(50 * 1024 * 1024)
    .nullable()
    .optional(),
});

const listResultSchema = resultSchema.required({
  entries: true,
  total: true,
  nextOffset: true,
});
const fileResultSchema = resultSchema.required({
  data: true,
  size: true,
  revision: true,
  nextByteOffset: true,
});
const unchangedPreviewResultSchema = resultSchema.required({
  unchanged: true,
  size: true,
  revision: true,
});

// Only a hint about the first line. A shell profile can emit the same
// text, so this cannot establish that the Python reader ran.
function readerStderrHint(stderr: string) {
  if (stderr === "") return "empty";
  if (/^Traceback \(most recent call last\):\r?\n/.test(stderr))
    return "python_traceback";
  if (stderr.startsWith("xcode-select: ")) return "xcode_select";
  return "other";
}

const COMMAND_FRAME_STDERR_LIMIT = 16_384;
// CPython's location line for `python3 -c` code, with or without a function.
// The required newline rejects a line cut off by the limit.
const COMMAND_FRAME =
  /(?:^|\n) {2}File "<string>", line [1-9]\d*(?:, in (?:<[a-z]+>|[A-Za-z_]\w*))?\r?\n/;

/** Refines only the "other" hint, where profile output can precede a Python
 * failure. Any `python3 -c` can print this line, so a match is a hint too. */
function readerExit1Diagnostics(stderr: string) {
  const hint = readerStderrHint(stderr);
  if (hint !== "other") return { local_reader_exit_1_stderr_v1: hint } as const;
  return {
    local_reader_exit_1_stderr_v1: hint,
    local_reader_exit_1_command_frame_v1: COMMAND_FRAME.test(
      stderr.slice(0, COMMAND_FRAME_STDERR_LIMIT),
    )
      ? "observed"
      : "not_observed",
  } as const;
}

/** Resolve an authenticated owner connection using the already-normalized
 * environment preference, then pin every read to its session. This path never
 * acquires a sandbox or chooses a different environment.
 */
export async function accessLocalWorkspaceFiles(
  userId: string,
  resolvedPreference: string,
  input: WorkspaceRequest,
  root?: string,
  progress: WorkspaceAccessProgress = {},
) {
  progress.step = "lookup";
  const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
  const wsUrl = process.env.CENTRIFUGO_WS_URL;
  const tokenSecret = process.env.CENTRIFUGO_TOKEN_SECRET;
  if (!serviceKey || !wsUrl || !tokenSecret)
    throw new WorkspaceFileError("workspace_unavailable", 503);
  const client = getConvexClient();
  const connections = await client.query(
    api.localSandbox.listConnectionsForBackend,
    { serviceKey, userId },
  );
  // The legacy Desktop alias is ambiguous when more than one installation exists.
  const matches = connections.filter((c) => c.isDesktop);
  if (resolvedPreference === "desktop" && matches.length > 1)
    throw new WorkspaceFileError("select_environment", 409);
  const connection = resolveEnvironmentConnection(
    connections,
    resolvedPreference,
    input.sandboxId,
  );
  if (!connection)
    return { state: "disconnected" as const, environmentLabel: "Local" };
  if (input.sandboxId && input.sandboxId !== connection.connectionId)
    throw new WorkspaceFileError("workspace_changed", 409);
  if (connection.osInfo?.platform === "win32")
    return { state: "unsupported" as const, environmentLabel: connection.name };
  // The saved root is only the reader's argument, never the relay cwd: a moved
  // folder would otherwise fail spawn before the reader can report not_found.
  const sandbox = new CentrifugoSandbox(
    userId,
    connection,
    { wsUrl, tokenSecret },
    undefined,
    undefined,
    input.chatId,
  );
  try {
    // The relay connects lazily inside this call.
    progress.step = "run_reader";
    const result = await sandbox.commands.run(
      workspaceReaderCommand(
        {
          ...input,
          action:
            input.action === "status" || input.action === "resume"
              ? "list"
              : input.action,
        },
        root ?? null,
      ),
      { timeoutMs: 15_000, displayName: "Browse workspace files" },
    );
    if (result.exitCode !== 0) {
      // Only this reader result's own validated Desktop receipt; never output.
      if (sandbox.isDesktopStopUnconfirmedResult(result))
        throw new WorkspaceFileError("desktop_stop_unconfirmed", 503);
      // Original list only: a closed label from this exact result's receipt.
      const deliveredExit =
        input.action === "list"
          ? sandbox.deliveredExitCategory(result)
          : undefined;
      throw new WorkspaceFileError(
        "local_reader_unavailable",
        503,
        deliveredExit
          ? {
              local_reader_delivered_exit_v1: deliveredExit,
              ...(deliveredExit === "exit_1" &&
              typeof result.stderr === "string"
                ? readerExit1Diagnostics(result.stderr)
                : {}),
            }
          : undefined,
      );
    }
    progress.step = "decode";
    const parsed = JSON.parse(result.stdout);
    if (parsed.error) {
      const allowed = [
        "invalid_request",
        "not_found",
        "unreadable_path",
        "file_too_large",
        "file_changed",
        "directory_too_large",
        "invalid_path",
        "not_file",
      ];
      throw new WorkspaceFileError(
        allowed.includes(parsed.error) ? parsed.error : "workspace_unavailable",
        undefined,
        filesystemListDiagnostics("local", input.action, parsed),
      );
    }
    const isListAction =
      input.action === "list" ||
      input.action === "status" ||
      input.action === "resume";
    const isUnchangedPreview =
      input.action === "preview" &&
      Boolean(input.knownRevision) &&
      parsed &&
      typeof parsed === "object" &&
      parsed.unchanged === true &&
      parsed.revision === input.knownRevision;
    const validated = (
      isListAction
        ? listResultSchema
        : isUnchangedPreview
          ? unchangedPreviewResultSchema
          : fileResultSchema
    ).parse(parsed);
    return {
      ...validated,
      state: "running" as const,
      sandboxId: connection.connectionId,
      environmentLabel: connection.name,
      root: root ?? validated.root,
    };
  } finally {
    await sandbox.close();
  }
}
