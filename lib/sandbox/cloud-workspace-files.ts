import { Sandbox, type CommandHandle } from "@e2b/code-interpreter";
import { NotFoundError } from "e2b";
import { z } from "zod";
import { getE2BClusterRouting } from "@/lib/ai/tools/utils/e2b-cluster";
import { E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS } from "@/lib/ai/tools/utils/e2b-lease";
import { fingerprintE2BTarget } from "@/lib/ai/tools/utils/e2b-target-fingerprint";
import { e2bTimeoutOrigin } from "@/lib/ai/tools/utils/e2b-timeout-origin";
import {
  readCloudWorkspaceState,
  assertCloudWorkspaceAvailable,
  CloudWorkspaceUnavailableError,
} from "@/lib/ai/tools/utils/cloud-workspace-guard";
import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import {
  filesystemListDiagnostics,
  WORKSPACE_DOWNLOAD_LIMIT,
  workspaceReaderCommand,
  WorkspaceFileError,
  type WorkspaceAccessProgress,
  type WorkspaceRequest,
} from "./workspace-files";

export const listingSchema = z.object({
  entries: z
    .array(
      z.object({
        name: z.string().max(255),
        kind: z.enum(["file", "directory", "symlink", "other"]),
        size: z.number().nonnegative(),
        modified: z.number(),
      }),
    )
    .max(100),
  total: z.number().int().min(0).max(5000),
  nextOffset: z.number().int().min(0).max(5000).nullable(),
});

/** The pinned SDK's foreground run is exactly this start (background is read
 * only by run) then one wait on the same handle: one request, deadline and
 * signal, no new timer. Only an SDK TimeoutError records which call rejected;
 * the original rejection is always rethrown unchanged. */
async function runCloudListReader(
  sandbox: Sandbox,
  command: string,
  options: {
    user: "root";
    cwd: string;
    timeoutMs: number;
    requestTimeoutMs: number;
  },
  progress: WorkspaceAccessProgress,
  targetFingerprint: () => string | null,
) {
  const mark = (error: unknown, phase: "start" | "wait") => {
    try {
      const timeoutOrigin = e2bTimeoutOrigin(error);
      if (timeoutOrigin !== undefined)
        progress.cloudReaderTimeout = (rejection) =>
          rejection === error
            ? { phase, timeoutOrigin, targetFingerprint }
            : undefined;
    } catch {
      /* An uninspectable rejection omits only this hint. */
    }
  };
  let handle: CommandHandle;
  try {
    handle = await sandbox.commands.run(command, {
      ...options,
      background: true,
    });
  } catch (error) {
    mark(error, "start");
    throw error;
  }
  try {
    return await handle.wait();
  } catch (error) {
    mark(error, "wait");
    throw error;
  }
}

const STAGED_DOWNLOAD_PATH_PATTERN =
  /^\/(?:(?!\.\.?\/)[A-Za-z0-9._-]+\/)*hackerai-ws-dl-[A-Za-z0-9_-]+\/payload$/;

function createBoundedBinaryStream(
  source: ReadableStream<Uint8Array>,
  expectedSize: number,
  onFinished?: () => Promise<void>,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const maxBytes = Math.min(expectedSize, WORKSPACE_DOWNLOAD_LIMIT);
  let transferred = 0;
  let cleaned = false;
  const finishCleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    await onFinished?.();
  };
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { value, done } = await reader.read();
        if (done) {
          await finishCleanup();
          if (transferred !== expectedSize) {
            controller.error(new WorkspaceFileError("file_changed", 409));
            return;
          }
          controller.close();
          return;
        }
        if (!value || value.byteLength === 0) return;
        transferred += value.byteLength;
        if (transferred > maxBytes) {
          await reader.cancel().catch(() => {});
          await finishCleanup();
          controller.error(new WorkspaceFileError("file_changed", 409));
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        await reader.cancel().catch(() => {});
        await finishCleanup();
        controller.error(error);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {});
      await finishCleanup();
    },
  });
}

export type CloudWorkspaceAccessOptions = {
  /** Stream raw binary bytes via E2B files.read instead of base64-in-JSON chunks. */
  streamDownload?: boolean;
  signal?: AbortSignal;
};

const RESUME_OVERALL_DEADLINE_MS = 55_000;
const LOOKUP_DEFAULT_TIMEOUT_MS = 10_000;
const RESUME_CONNECT_MAX_TIMEOUT_MS = 30_000;
const READER_DEFAULT_TIMEOUT_MS = 15_000;

/** Discover only existing owner workspaces. Never invoke acquisition/create or
 * fall back to a different sandbox after the client has pinned its identity. */
export async function accessCloudWorkspaceFiles(
  userId: string,
  region: TriggerRunRegion | undefined,
  input: WorkspaceRequest,
  progress: WorkspaceAccessProgress = {},
  accessOptions?: CloudWorkspaceAccessOptions,
) {
  // Bound the entire resume chain (discovery, getInfo, connect, list reader)
  // under one overall deadline so slow sequential steps stay inside the route's
  // 60s maxDuration and return mapped error responses.
  const resumeDeadlineMs =
    input.action === "resume" ? Date.now() + RESUME_OVERALL_DEADLINE_MS : null;
  const remainingResumeBudgetMs = (capMs: number): number => {
    if (resumeDeadlineMs === null) return capMs;
    const remaining = resumeDeadlineMs - Date.now();
    if (remaining <= 0) {
      throw new WorkspaceFileError("workspace_unavailable", 503);
    }
    return Math.min(capMs, remaining);
  };

  progress.step = "lookup";
  const state = await readCloudWorkspaceState(userId);
  if (state && state.phase !== "e2b") {
    progress.recoveryWorkspacePhase = state.phase;
    throw new CloudWorkspaceUnavailableError();
  }
  const cluster = getE2BClusterRouting(state?.region ?? region).createCluster;
  const options = {
    ...cluster.connectionOptions,
    requestTimeoutMs: LOOKUP_DEFAULT_TIMEOUT_MS,
  };
  let sandboxId = input.sandboxId ?? state?.destinationId;
  if (state && sandboxId !== state.destinationId)
    throw new WorkspaceFileError("workspace_changed", 409);
  if (!sandboxId) {
    const pages = Sandbox.list({
      ...options,
      requestTimeoutMs: remainingResumeBudgetMs(LOOKUP_DEFAULT_TIMEOUT_MS),
      limit: 100,
      query: {
        metadata: { userID: userId, template: cluster.template },
        state: ["running", "paused"],
      },
    });
    const found = await pages.nextItems();
    // An ambiguous oversized inventory must not silently select a partial result.
    if (pages.hasNext)
      throw new WorkspaceFileError("workspace_unavailable", 503);
    const owned = found.filter(
      (item) =>
        item.metadata?.userID === userId &&
        item.metadata?.template === cluster.template,
    );
    owned.sort(
      (a, b) =>
        Number(b.state === "running") - Number(a.state === "running") ||
        b.startedAt.getTime() - a.startedAt.getTime(),
    );
    sandboxId = owned[0]?.sandboxId;
  }
  if (!sandboxId) return { state: "missing" as const };
  let info;
  try {
    info = await Sandbox.getInfo(sandboxId, {
      ...options,
      requestTimeoutMs: remainingResumeBudgetMs(LOOKUP_DEFAULT_TIMEOUT_MS),
    });
  } catch (error) {
    if (error instanceof NotFoundError)
      return { state: "missing" as const, sandboxId };
    throw error;
  }
  if (
    info.metadata?.userID !== userId ||
    info.metadata?.template !== cluster.template
  )
    throw new WorkspaceFileError("not_found", 404);
  progress.step = "fence";
  await assertCloudWorkspaceAvailable(userId, sandboxId);
  if (
    input.action === "status" ||
    (info.state === "paused" && input.action !== "resume")
  ) {
    return {
      state:
        info.state === "running" ? ("running" as const) : ("paused" as const),
      sandboxId,
    };
  }
  if (!["running", "paused"].includes(info.state))
    return { state: "missing" as const };
  // Reading files must not shorten a concurrently running Agent's sandbox lease.
  // When resuming a paused workspace solely for Workspace Files, apply the short
  // idle-release timeout instead of E2B's 5-minute default, bound the resume RPC
  // to the remaining overall deadline (capped at 30s), and disable SDK retries
  // to avoid overlapping 409 conflicts.
  progress.step = "connect";
  const connectId = sandboxId;
  const connectOptions =
    info.state === "paused"
      ? {
          ...options,
          timeoutMs: E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS,
          requestTimeoutMs: remainingResumeBudgetMs(
            RESUME_CONNECT_MAX_TIMEOUT_MS,
          ),
          retries: 0,
        }
      : {
          ...options,
          requestTimeoutMs: remainingResumeBudgetMs(LOOKUP_DEFAULT_TIMEOUT_MS),
        };
  let sandbox: Sandbox;
  try {
    sandbox = await Sandbox.connect(connectId, connectOptions);
  } catch (error) {
    if (input.action === "resume") {
      // The route reads this only for its qualifying connect failure.
      progress.connectTargetFingerprint = () =>
        fingerprintE2BTarget(cluster.cluster, connectId);
    }
    throw error;
  }
  progress.step = "fence";
  await assertCloudWorkspaceAvailable(userId, sandboxId);
  const request =
    input.action === "resume" ? { ...input, action: "list" as const } : input;
  const shouldStreamDownload =
    request.action === "download" &&
    input.byteOffset === 0 &&
    accessOptions?.streamDownload === true &&
    typeof sandbox.files?.read === "function";
  progress.step = "run_reader";
  // List and resume split the same foreground run to label an SDK timeout;
  // read and download keep the single foreground call. Streaming binary
  // downloads copy directly from the O_NOFOLLOW-validated descriptor into a
  // root-only 0700 staging file outside /home/user so envd never reopens an
  // untrusted user pathname (eliminating symlink TOCTOU).
  const command = workspaceReaderCommand(
    request,
    "/home/user",
    shouldStreamDownload ? { stageForRead: true } : undefined,
  );
  const readerTimeoutMs = remainingResumeBudgetMs(READER_DEFAULT_TIMEOUT_MS);
  const commandOptions = {
    user: "root" as const,
    cwd: "/home/user",
    timeoutMs: readerTimeoutMs,
    // Keep the start-RPC handshake capped at LOOKUP_DEFAULT_TIMEOUT_MS even when
    // Sandbox.connect raised connectionConfig.requestTimeoutMs to 30s for resume.
    requestTimeoutMs: Math.min(LOOKUP_DEFAULT_TIMEOUT_MS, readerTimeoutMs),
  };
  const result =
    request.action === "list"
      ? await runCloudListReader(
          sandbox,
          command,
          commandOptions,
          progress,
          () => fingerprintE2BTarget(cluster.cluster, connectId),
        )
      : await sandbox.commands.run(command, commandOptions);
  if (result.exitCode !== 0)
    throw new WorkspaceFileError("workspace_unavailable", 503);
  progress.step = "decode";
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.stdout);
  } catch {
    throw new WorkspaceFileError("workspace_unavailable", 503);
  }
  if (parsed && typeof parsed === "object" && "error" in parsed) {
    const known = new Set([
      "invalid_path",
      "not_file",
      "file_too_large",
      "directory_too_large",
      "not_found",
      "unreadable_path",
      "file_changed",
      "invalid_request",
    ]);
    const code = String(parsed.error);
    throw new WorkspaceFileError(
      known.has(code) ? code : "workspace_unavailable",
      code === "not_found" ? 404 : 400,
      filesystemListDiagnostics("cloud", input.action, parsed),
    );
  }
  const stagedDirFromParsed =
    shouldStreamDownload &&
    parsed &&
    typeof parsed === "object" &&
    "stagedPath" in parsed &&
    typeof parsed.stagedPath === "string" &&
    STAGED_DOWNLOAD_PATH_PATTERN.test(parsed.stagedPath)
      ? parsed.stagedPath.slice(0, -"/payload".length)
      : undefined;
  let stageCleaned = false;
  const cleanupStaged = async () => {
    if (stageCleaned || !stagedDirFromParsed) return;
    stageCleaned = true;
    try {
      if (typeof sandbox.files?.remove === "function") {
        await sandbox.files.remove(stagedDirFromParsed, { user: "root" });
      } else {
        const quoted = "'" + stagedDirFromParsed.replaceAll("'", "'\\''") + "'";
        await sandbox.commands.run(`rm -rf -- ${quoted}`, {
          user: "root",
          timeoutMs: 5_000,
        });
      }
    } catch {
      // Stale staging directories are also swept opportunistically by the reader.
    }
  };
  // Recheck the recovery/deletion fence before returning any file bytes.
  progress.step = "fence";
  try {
    await assertCloudWorkspaceAvailable(userId, sandboxId);
  } catch (error) {
    await cleanupStaged();
    throw error;
  }
  progress.step = "decode";
  if (request.action === "list")
    return {
      state: "running" as const,
      sandboxId,
      root: "/home/user",
      environmentLabel: "Cloud",
      ...listingSchema.parse(parsed),
    };
  if (shouldStreamDownload) {
    let metadata: { size: number; revision: string; stagedPath: string };
    let rawStream: ReadableStream<Uint8Array>;
    try {
      metadata = z
        .object({
          size: z.number().int().min(0).max(WORKSPACE_DOWNLOAD_LIMIT),
          revision: z.string().regex(/^[a-f0-9]{64}$/),
          stagedPath: z.string().regex(STAGED_DOWNLOAD_PATH_PATTERN),
        })
        .parse(parsed);
      rawStream = await sandbox.files.read(metadata.stagedPath, {
        format: "stream",
        user: "root",
        gzip: true,
        signal: accessOptions?.signal,
      });
    } catch (error) {
      await cleanupStaged();
      throw error;
    }
    // Recheck the recovery/deletion fence after opening the stream so a cleanup
    // claim that arrived while envd opened the file cannot expose its bytes.
    progress.step = "fence";
    try {
      await assertCloudWorkspaceAvailable(userId, sandboxId);
    } catch (error) {
      await rawStream.cancel().catch(() => {});
      await cleanupStaged();
      throw error;
    }
    progress.step = "decode";
    return {
      kind: "binary_stream" as const,
      state: "running" as const,
      sandboxId,
      root: "/home/user",
      environmentLabel: "Cloud",
      size: metadata.size,
      revision: metadata.revision,
      stream: createBoundedBinaryStream(
        rawStream,
        metadata.size,
        cleanupStaged,
      ),
    };
  }
  if (
    request.action === "preview" &&
    input.knownRevision &&
    parsed &&
    typeof parsed === "object" &&
    "unchanged" in parsed &&
    parsed.unchanged === true &&
    "revision" in parsed &&
    parsed.revision === input.knownRevision
  ) {
    const unchanged = z
      .object({
        unchanged: z.literal(true),
        size: z.number().int().min(0).max(WORKSPACE_DOWNLOAD_LIMIT),
        revision: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .parse(parsed);
    return {
      state: "running" as const,
      sandboxId,
      root: "/home/user",
      environmentLabel: "Cloud",
      ...unchanged,
    };
  }
  const file = z
    .object({
      data: z
        .string()
        .max(2_800_000)
        .regex(/^[A-Za-z0-9+/]*={0,2}$/),
      size: z.number().int().min(0).max(WORKSPACE_DOWNLOAD_LIMIT),
      revision: z.string().regex(/^[a-f0-9]{64}$/),
      nextByteOffset: z
        .number()
        .int()
        .min(0)
        .max(WORKSPACE_DOWNLOAD_LIMIT)
        .nullable(),
    })
    .parse(parsed);
  return {
    state: "running" as const,
    sandboxId,
    root: "/home/user",
    environmentLabel: "Cloud",
    ...file,
  };
}
