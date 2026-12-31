import { z } from "zod";
import type { E2BTimeoutOrigin } from "@/lib/ai/tools/utils/e2b-timeout-origin";
import type { DeliveredExitCategory } from "@/lib/ai/tools/utils/centrifugo-sandbox";
import {
  WORKSPACE_DOWNLOAD_LIMIT,
  WORKSPACE_PREVIEW_LIMIT,
} from "./workspace-limits";

export { WORKSPACE_DOWNLOAD_LIMIT, WORKSPACE_PREVIEW_LIMIT };

// Paths are relative to the server-selected root. Never normalize away traversal.
export const workspacePath = z
  .string()
  .max(2048)
  .refine(
    (value) =>
      value === "" ||
      (!/[\\\x00-\x1f\x7f]/.test(value) &&
        !value.startsWith("/") &&
        value
          .split("/")
          .every((part) => part !== "" && part !== "." && part !== "..")),
  );

export const workspaceRequest = z
  .object({
    chatId: z.string().min(1).max(128),
    action: z.enum(["status", "list", "preview", "download", "resume"]),
    sandboxId: z
      .string()
      .regex(/^[a-zA-Z0-9_-]+$/)
      .max(128)
      .optional(),
    environment: z.string().min(1).max(160).optional(),
    byteOffset: z
      .number()
      .int()
      .min(0)
      .max(WORKSPACE_DOWNLOAD_LIMIT)
      .default(0),
    revision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    knownRevision: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    path: workspacePath.default(""),
    search: z.string().max(100).default(""),
    offset: z.number().int().min(0).max(5000).default(0),
  })
  .strict();
export type WorkspaceRequest = z.infer<typeof workspaceRequest>;
export type WorkspaceEntry = {
  name: string;
  kind: "directory" | "file" | "symlink" | "other";
  size: number;
  modified: number;
};
export type WorkspaceListing = {
  entries: WorkspaceEntry[];
  total: number;
  nextOffset: number | null;
};
export type WorkspaceStatus = {
  state: "running" | "paused" | "missing" | "unsupported" | "disconnected";
  sandboxId?: string;
  root?: string;
  environmentLabel?: string;
};

const readerPhase = z.enum(["root", "directory", "enumerate", "entry_stat"]);
const osErrorCategory = z.enum([
  "missing",
  "permission",
  "not_directory_or_symlink",
  "io",
  "other",
]);

/** Closed-vocabulary log fields. Never add paths, names, IDs or error text. */
type WorkspaceListDiagnostics = {
  readonly reader: "local" | "cloud";
  readonly reader_phase?: z.infer<typeof readerPhase>;
  readonly os_error_category?: z.infer<typeof osErrorCategory>;
};

/** Reader stdout is untrusted: keep only allow-listed values, and only for an
 * original list request that the reader failed with a filesystem error. */
export function filesystemListDiagnostics(
  reader: WorkspaceListDiagnostics["reader"],
  action: WorkspaceRequest["action"],
  output: unknown,
): WorkspaceListDiagnostics | undefined {
  if (action !== "list" || typeof output !== "object" || output === null)
    return undefined;
  const { error, phase, category } = output as {
    error?: unknown;
    phase?: unknown;
    category?: unknown;
  };
  if (error !== "not_found" && error !== "unreadable_path") return undefined;
  const parsedPhase = readerPhase.safeParse(phase);
  const parsedCategory = osErrorCategory.safeParse(category);
  return {
    reader,
    ...(parsedPhase.success ? { reader_phase: parsedPhase.data } : {}),
    ...(parsedCategory.success
      ? { os_error_category: parsedCategory.data }
      : {}),
  };
}

/** Last workspace-access step entered. Adapters only record it; callers may
 * log it for an otherwise unclassified failure. Fixed labels, never values. */
export const WORKSPACE_ACCESS_STEPS = [
  "lookup",
  "fence",
  "connect",
  "run_reader",
  "decode",
] as const;
/** Validated persisted Cloud phase that refused access before the availability
 * fence. Set only on that refusal; a phase label, never the record. */
export const RECOVERY_WORKSPACE_PHASES = [
  "recovery",
  "provisioning",
  "cleanup",
  "deleted",
] as const;
export type WorkspaceAccessProgress = {
  step?: (typeof WORKSPACE_ACCESS_STEPS)[number];
  recoveryWorkspacePhase?: (typeof RECOVERY_WORKSPACE_PHASES)[number];
  /** Cloud only: lazily hashes the cluster and sandbox ID passed to connect,
   * set after owner/template validation and the availability fence. Call it
   * only for a qualifying connect failure; the raw ID never leaves the adapter. */
  connectTargetFingerprint?: () => string | null;
  /** Cloud list/resume only: set by the reader run when the pinned SDK's start
   * or wait rejected with an SDK TimeoutError. Only the exact rejection can
   * expose the phase, origin and lazy hash of the validated connect target. */
  cloudReaderTimeout?: (rejection: unknown) =>
    | {
        phase: "start" | "wait";
        timeoutOrigin: E2BTimeoutOrigin;
        targetFingerprint: () => string | null;
      }
    | undefined;
};

/** Local list only: the failed reader result's own delivered exit label. */
type LocalReaderExitDiagnostics = {
  readonly local_reader_delivered_exit_v1: DeliveredExitCategory;
  readonly local_reader_exit_1_stderr_v1?:
    "empty" | "python_traceback" | "xcode_select" | "other";
  /** Only with the "other" stderr hint; not proof that the reader ran. */
  readonly local_reader_exit_1_command_frame_v1?: "observed" | "not_observed";
};

export class WorkspaceFileError extends Error {
  constructor(
    public readonly code: string,
    public readonly status = 400,
    public readonly diagnostics?:
      WorkspaceListDiagnostics | LocalReaderExitDiagnostics,
  ) {
    super(code);
  }
}

/** Run inside the cloud sandbox. Descriptor-relative opens reject symlinks at
 * every component, including the root, without a check-then-read path race.
 * No shell commands, file content, or filenames are interpolated as Python.
 */
export const WORKSPACE_READER_PYTHON = String.raw`
import os, sys, json, base64, stat, hashlib, errno, re, tempfile, time, shutil
request = json.loads(base64.b64decode(sys.argv[1]))
root = sys.argv[2] if len(sys.argv) > 2 else None
fds = []
phase = None
# Folders that are only traversed need search permission, not read permission.
SEARCH = getattr(os, 'O_PATH', 0) or getattr(os, 'O_SEARCH', 0)
# A macOS O_SEARCH handle keeps the search right it was opened with, so check
# the folder's current search permission before each lookup. Linux O_PATH
# lookups do this in the kernel.
RECHECK = bool(SEARCH) and not hasattr(os, 'O_PATH')
def open_at(name, flags, parent=None):
    if RECHECK and parent is not None and not os.access('.', os.X_OK, dir_fd=parent, effective_ids=True, follow_symlinks=False):
        raise PermissionError(errno.EACCES, 'search denied')
    fd = os.open(name, flags | os.O_NOFOLLOW, dir_fd=parent)
    fds.append(fd)
    return fd
def open_dir(name, parent=None, readable=False):
    return open_at(name, (os.O_RDONLY if readable or not SEARCH else SEARCH) | os.O_DIRECTORY, parent)
def os_error_category(error):
    if error.errno == errno.ENOENT:
        return 'missing'
    if error.errno in (errno.EACCES, errno.EPERM):
        return 'permission'
    if error.errno in (errno.ENOTDIR, errno.ELOOP):
        return 'not_directory_or_symlink'
    if error.errno == errno.EIO:
        return 'io'
    return None if error.errno is None else 'other'
try:
    path = request['path']
    parts = path.split('/') if path else []
    if any(p in ('', '.', '..') or '\\' in p or any(ord(c) < 32 or ord(c) == 127 for c in p) for p in parts):
        raise ValueError('invalid_path')
    listing = request['action'] == 'list'
    phase = 'root'
    # Resolve here so a deleted current directory reports a labelled root failure.
    if root is None:
        root = os.getcwd()
    # '/' itself and repeated separators have no component to open.
    steps = [('root', p) for p in root.split('/') if p] + [('directory', p) for p in (parts if listing else parts[:-1])]
    # Only the listed folder is opened for reading.
    directory = open_dir('/', None, listing and not steps)
    for index, (phase, part) in enumerate(steps):
        directory = open_dir(part, directory, listing and index == len(steps) - 1)
    if listing:
        entries = []
        count = 0
        phase = 'enumerate'
        with os.scandir(directory) as iterator:
            for entry in iterator:
                count += 1
                if count > 5000:
                    raise ValueError('directory_too_large')
                if request['search'].casefold() not in entry.name.casefold():
                    continue
                if any(ord(c) < 32 or ord(c) == 127 for c in entry.name) or '\\' in entry.name:
                    continue
                phase = 'entry_stat'
                try:
                    info = entry.stat(follow_symlinks=False)
                except FileNotFoundError:
                    phase = 'enumerate'
                    continue
                phase = 'enumerate'
                kind = 'symlink' if stat.S_ISLNK(info.st_mode) else 'directory' if stat.S_ISDIR(info.st_mode) else 'file' if stat.S_ISREG(info.st_mode) else 'other'
                entries.append(dict(name=entry.name, kind=kind, size=info.st_size, modified=int(info.st_mtime * 1000)))
        phase = None
        # Folders first, then natural order: scan-2 before scan-10, case-insensitive.
        # Odd split positions are ASCII digit runs, so compared items share a type.
        entries.sort(key=lambda e: (e['kind'] != 'directory', [int(p) if i % 2 else p.casefold() for i, p in enumerate(re.split('([0-9]+)', e['name']))], e['name']))
        offset = request['offset']
        print(json.dumps(dict(root=root, entries=entries[offset:offset+100], total=len(entries), nextOffset=offset+100 if offset+100 < len(entries) else None)))
    else:
        if not parts:
            raise ValueError('not_file')
        fd = open_at(parts[-1], os.O_RDONLY | os.O_NONBLOCK, directory)
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ValueError('not_file')
        limit = request['limit']
        if info.st_size > limit:
            raise ValueError('file_too_large')
        revision = hashlib.sha256(json.dumps([info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]).encode()).hexdigest()
        if request.get('revision') and revision != request['revision']:
            raise ValueError('file_changed')
        if request['action'] == 'preview' and request.get('knownRevision') and revision == request['knownRevision']:
            print(json.dumps(dict(root=root, unchanged=True, size=info.st_size, revision=revision)))
        elif request.get('stageForRead'):
            stage_base = tempfile.gettempdir()
            now = time.time()
            try:
                with os.scandir(stage_base) as it:
                    for entry in it:
                        if not entry.name.startswith('hackerai-ws-dl-'):
                            continue
                        try:
                            st = entry.stat(follow_symlinks=False)
                            if stat.S_ISDIR(st.st_mode) and st.st_uid == os.geteuid() and now - st.st_mtime > 600:
                                shutil.rmtree(entry.path, ignore_errors=True)
                        except OSError:
                            pass
            except OSError:
                pass
            stage_dir = tempfile.mkdtemp(prefix='hackerai-ws-dl-', dir=stage_base)
            stage_dir_fd = None
            dst_fd = None
            try:
                os.chmod(stage_dir, 0o700)
                stage_dir_fd = os.open(stage_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
                st_dir = os.fstat(stage_dir_fd)
                if st_dir.st_uid != os.geteuid() or (stat.S_IMODE(st_dir.st_mode) & 0o077) != 0:
                    raise ValueError('workspace_unavailable')
                dst_fd = os.open('payload', os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=stage_dir_fd)
                copied = 0
                while True:
                    chunk = os.read(fd, 65536)
                    if not chunk:
                        break
                    copied += len(chunk)
                    if copied > limit:
                        raise ValueError('file_too_large')
                    view = memoryview(chunk)
                    while view:
                        written = os.write(dst_fd, view)
                        if written <= 0:
                            raise OSError(errno.EIO, 'short write')
                        view = view[written:]
                after = os.fstat(fd)
                if (info.st_size, info.st_mtime_ns, info.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns) or copied != info.st_size:
                    raise ValueError('file_changed')
                os.close(dst_fd)
                dst_fd = None
                os.close(stage_dir_fd)
                stage_dir_fd = None
                print(json.dumps(dict(root=root, size=info.st_size, revision=revision, stagedPath=os.path.join(stage_dir, 'payload'))))
            except Exception:
                if dst_fd is not None:
                    os.close(dst_fd)
                if stage_dir_fd is not None:
                    os.close(stage_dir_fd)
                shutil.rmtree(stage_dir, ignore_errors=True)
                raise
        elif request.get('metadataOnly'):
            print(json.dumps(dict(root=root, size=info.st_size, revision=revision)))
        else:
            offset = request.get('byteOffset', 0)
            if offset and not request.get('revision'):
                raise ValueError('invalid_request')
            if offset > info.st_size:
                raise ValueError('file_changed')
            os.lseek(fd, offset, os.SEEK_SET)
            chunks = []
            remaining = min(limit + 1, 1024 * 1024) if request['action'] == 'download' else limit + 1
            while remaining:
                chunk = os.read(fd, min(65536, remaining))
                if not chunk: break
                chunks.append(chunk)
                remaining -= len(chunk)
            data = b''.join(chunks)
            after = os.fstat(fd)
            if (info.st_size, info.st_mtime_ns, info.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns):
                raise ValueError('file_changed')
            if len(data) > limit:
                raise ValueError('file_too_large')
            next_offset = offset + len(data)
            print(json.dumps(dict(root=root, data=base64.b64encode(data).decode('ascii'), size=info.st_size, revision=revision, nextByteOffset=next_offset if next_offset < info.st_size else None)))
except ValueError as error:
    print(json.dumps(dict(error=str(error))))
except OSError as error:
    # List diagnostics use fixed labels only: no errno numbers, messages or names.
    failure = dict(error='not_found' if isinstance(error, FileNotFoundError) else 'unreadable_path')
    if phase and listing:
        failure['phase'] = phase
        category = os_error_category(error)
        if category:
            failure['category'] = category
    print(json.dumps(failure))
finally:
    for fd in reversed(fds):
        os.close(fd)
`;

export function workspaceReaderCommand(
  input: WorkspaceRequest,
  root: string | null = "/home/user",
  options?: { metadataOnly?: boolean; stageForRead?: boolean },
): string {
  const encoded = Buffer.from(
    JSON.stringify({
      action: input.action,
      path: input.path,
      search: input.search,
      offset: input.offset,
      byteOffset: input.byteOffset,
      revision: input.revision,
      ...(input.knownRevision ? { knownRevision: input.knownRevision } : {}),
      ...(options?.metadataOnly ? { metadataOnly: true } : {}),
      ...(options?.stageForRead ? { stageForRead: true } : {}),
      limit:
        input.action === "preview"
          ? WORKSPACE_PREVIEW_LIMIT
          : WORKSPACE_DOWNLOAD_LIMIT,
    }),
  ).toString("base64");
  const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
  // The working directory is user content. Keep it out of Python's import path.
  return `python3 -I -c ${quote(WORKSPACE_READER_PYTHON)} ${quote(encoded)}${root ? ` ${quote(root)}` : ""}`;
}
