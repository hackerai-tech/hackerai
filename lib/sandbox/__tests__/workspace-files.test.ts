import { execFileSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  mkdirSync,
  statSync,
  writeFileSync,
  symlinkSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  filesystemListDiagnostics,
  WORKSPACE_READER_PYTHON,
  workspaceReaderCommand,
  workspaceRequest,
} from "../workspace-files";

describe("workspace reader filesystem boundary", () => {
  let fixture: string;
  let root: string;
  beforeEach(() => {
    fixture = realpathSync(mkdtempSync(join(tmpdir(), "workspace-reader-")));
    root = join(fixture, "workspace");
    mkdirSync(root);
  });
  afterEach(() => rmSync(fixture, { recursive: true, force: true }));
  // `program` replaces the reader with a harness that runs it.
  const read = (
    input: Record<string, unknown>,
    program = [WORKSPACE_READER_PYTHON],
  ) =>
    JSON.parse(
      execFileSync(
        "python3",
        [
          "-c",
          ...program,
          Buffer.from(
            JSON.stringify({
              action: "list",
              path: "",
              search: "",
              offset: 0,
              limit: 1024,
              ...input,
            }),
          ).toString("base64"),
          root,
        ],
        { encoding: "utf8", maxBuffer: 2 * 1024 * 1024 },
      ),
    );

  it("lists the working directory independently of Python environment settings", () => {
    writeFileSync(join(root, "report.txt"), "fixture");
    const request = workspaceRequest.parse({ chatId: "chat", action: "list" });
    const output = execFileSync(
      "sh",
      ["-c", workspaceReaderCommand(request, null)],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          PYTHONHOME: join(fixture, "missing-python-home"),
        },
      },
    );
    expect(JSON.parse(output)).toMatchObject({
      root,
      entries: [{ name: "report.txt", kind: "file", size: 7 }],
    });
  });

  it("opens the filesystem root and roots written with repeated separators", () => {
    mkdirSync(join(root, "reports"));
    writeFileSync(join(root, "reports", "report.txt"), "fixture");
    const request = workspaceRequest.parse({
      chatId: "chat",
      action: "list",
      search: "tmp",
    });
    const fromSlash = JSON.parse(
      execFileSync("sh", ["-c", workspaceReaderCommand(request, null)], {
        cwd: "/",
        encoding: "utf8",
      }),
    );
    const rootListing = {
      root: "/",
      entries: expect.arrayContaining([
        expect.objectContaining({ name: "tmp" }),
      ]),
    };
    expect(fromSlash).toMatchObject(rootListing);
    root = "/";
    expect(read({ search: "tmp" })).toMatchObject(rootListing);
    root = `/${fixture}//workspace/`;
    expect(read({ path: "reports" }).entries).toEqual([
      expect.objectContaining({ name: "report.txt", kind: "file", size: 7 }),
    ]);
  });

  it("labels a missing root separately from a missing nested folder", () => {
    const missing = { error: "not_found", category: "missing" };
    expect(read({ path: "gone" })).toEqual({ ...missing, phase: "directory" });
    // Non-list actions keep the original reader body.
    expect(read({ action: "download", path: "gone/report.txt" })).toEqual({
      error: "not_found",
    });
    root = join(fixture, "moved");
    expect(read({})).toEqual({ ...missing, phase: "root" });
  });

  it("reports a deleted current directory as a missing root", () => {
    const request = workspaceRequest.parse({ chatId: "chat", action: "list" });
    const output = execFileSync(
      "sh",
      ["-c", `rmdir "$PWD" && ${workspaceReaderCommand(request, null)}`],
      { cwd: root, encoding: "utf8" },
    );
    expect(JSON.parse(output)).toEqual({
      error: "not_found",
      phase: "root",
      category: "missing",
    });
  });

  it("lists actual nested files with metadata and reads exact binary bytes", () => {
    mkdirSync(join(root, "reports"));
    const bytes = Buffer.from([0, 255, 128, 34, 10]);
    writeFileSync(join(root, "reports", "quote'$(touch nope).bin"), bytes);
    expect(read({}).entries).toEqual([
      expect.objectContaining({ name: "reports", kind: "directory" }),
    ]);
    expect(read({ path: "reports" }).entries[0]).toMatchObject({
      kind: "file",
      size: 5,
    });
    expect(
      Buffer.from(
        read({ action: "download", path: "reports/quote'$(touch nope).bin" })
          .data,
        "base64",
      ),
    ).toEqual(bytes);
  });

  it("rejects traversal, absolute paths, symlink files, symlink directories and a symlink root", () => {
    writeFileSync(join(fixture, "outside"), "PRIVATE");
    symlinkSync(join(fixture, "outside"), join(root, "link"));
    symlinkSync(fixture, join(root, "outside-dir"));
    expect(read({ action: "download", path: "link" })).toEqual({
      error: "unreadable_path",
    });
    expect(read({ action: "download", path: "outside-dir/outside" })).toEqual({
      error: "unreadable_path",
    });
    expect(read({ action: "download", path: "../outside" })).toEqual({
      error: "invalid_path",
    });
    expect(read({ action: "download", path: "/etc/passwd" })).toEqual({
      error: "invalid_path",
    });
    const linked = join(fixture, "linked");
    symlinkSync(root, linked);
    root = linked;
    const symlinkRoot = {
      error: "unreadable_path",
      phase: "root",
      category: "not_directory_or_symlink",
    };
    expect(read({})).toEqual(symlinkRoot);
    // A symlink is also rejected where the root is only traversed.
    expect(read({ path: "outside-dir" })).toEqual(symlinkRoot);
    expect(read({ action: "download", path: "link" })).toEqual({
      error: "unreadable_path",
    });
  });

  it("labels the list phase that hit a file where a directory was expected", () => {
    writeFileSync(join(root, "report.txt"), "fixture");
    const notDirectory = {
      error: "unreadable_path",
      category: "not_directory_or_symlink",
    };
    expect(read({ path: "report.txt" })).toEqual({
      ...notDirectory,
      phase: "directory",
    });
    // Non-list actions keep the original reader body.
    expect(read({ action: "download", path: "report.txt/x" })).toEqual({
      error: "unreadable_path",
    });
    root = join(root, "report.txt");
    expect(read({})).toEqual({ ...notDirectory, phase: "root" });
  });

  // Root bypasses directory search permission, so this cannot fail there.
  (process.getuid?.() === 0 ? it.skip : it)(
    "labels a per-entry stat permission failure separately from opening the folder",
    () => {
      mkdirSync(join(root, "locked"));
      writeFileSync(join(root, "locked", "report.txt"), "fixture");
      chmodSync(join(root, "locked"), 0o444);
      try {
        expect(read({ path: "locked" })).toEqual({
          error: "unreadable_path",
          phase: "entry_stat",
          category: "permission",
        });
      } finally {
        chmodSync(join(root, "locked"), 0o755);
      }
    },
  );

  describe("folder permissions", () => {
    let gate: string;
    let inner: string;
    let reports: string;
    let report: string;
    beforeEach(() => {
      // fixture/gate/workspace/inner/reports/report.txt
      gate = join(fixture, "gate");
      root = join(gate, "workspace");
      inner = join(root, "inner");
      reports = join(inner, "reports");
      report = join(reports, "report.txt");
      mkdirSync(reports, { recursive: true });
      writeFileSync(report, "fixture");
    });
    afterEach(() => {
      // Restore traversal and listing before the enclosing fixture cleanup.
      for (const folder of [gate, root, inner, reports])
        chmodSync(folder, 0o755);
    });
    const denied = (phase: string) => ({
      error: "unreadable_path",
      phase,
      category: "permission",
    });
    const reportContents = (action = "download") =>
      Buffer.from(
        read({ action, path: "inner/reports/report.txt" }).data ?? "",
        "base64",
      ).toString();
    // Root bypasses folder permissions, so these cannot fail there.
    const unprivileged = process.getuid?.() === 0 ? it.skip : it;

    unprivileged(
      "lists and reads a workspace below folders that allow only search",
      () => {
        chmodSync(gate, 0o111);
        chmodSync(inner, 0o111);
        expect(read({}).entries).toEqual([
          expect.objectContaining({ name: "inner", kind: "directory" }),
        ]);
        expect(read({ path: "inner/reports" }).entries).toEqual([
          expect.objectContaining({ name: "report.txt", kind: "file" }),
        ]);
        expect(reportContents("download")).toBe("fixture");
        expect(reportContents("preview")).toBe("fixture");
      },
    );

    unprivileged(
      "denies folders the reader cannot search or list, and unreadable files",
      () => {
        chmodSync(gate, 0o600);
        expect(read({})).toEqual(denied("root"));
        chmodSync(gate, 0o755);

        chmodSync(inner, 0o600);
        expect(read({ path: "inner/reports" })).toEqual(denied("directory"));
        expect(
          read({ action: "download", path: "inner/reports/report.txt" }),
        ).toEqual({ error: "unreadable_path" });
        chmodSync(inner, 0o755);

        // A folder that can be searched but not read hides its listing only.
        chmodSync(reports, 0o311);
        expect(read({ path: "inner/reports" })).toEqual(denied("directory"));
        expect(reportContents()).toBe("fixture");
        chmodSync(root, 0o311);
        expect(read({})).toEqual(denied("root"));
        chmodSync(root, 0o755);

        chmodSync(report, 0o200);
        expect(
          read({ action: "download", path: "inner/reports/report.txt" }),
        ).toEqual({ error: "unreadable_path" });
      },
    );

    // An open search handle must not outlive a later permission change.
    const REVOKE_AFTER_OPEN = String.raw`
import os, sys
reader, folder = sys.argv[1], sys.argv[2]
sys.argv = sys.argv[:1] + sys.argv[3:]
real_open = os.open
def open_then_revoke(name, *args, **kwargs):
    fd = real_open(name, *args, **kwargs)
    if name == os.path.basename(folder):
        os.chmod(folder, 0o600)
    return fd
os.open = open_then_revoke
exec(reader, dict(__name__='__main__'))
`;
    unprivileged(
      "denies a folder whose search permission is revoked after it opens",
      () => {
        const revoking = (folder: string) => [
          REVOKE_AFTER_OPEN,
          WORKSPACE_READER_PYTHON,
          folder,
        ];
        expect(read({ path: "inner/reports" }, revoking(inner))).toEqual(
          denied("directory"),
        );
        chmodSync(inner, 0o755);
        expect(
          read(
            { action: "download", path: "inner/reports/report.txt" },
            revoking(reports),
          ),
        ).toEqual({ error: "unreadable_path" });
      },
    );
  });

  it.each([
    [
      "allow-listed reader labels",
      "list",
      {
        error: "unreadable_path",
        phase: "enumerate",
        category: "io",
      },
      { reader: "local", reader_phase: "enumerate", os_error_category: "io" },
    ],
    [
      "an older reader without labels",
      "list",
      { error: "unreadable_path" },
      { reader: "local" },
    ],
    [
      "unexpected label values and fields",
      "list",
      {
        error: "unreadable_path",
        phase: "/home/user/private",
        category: 13,
        errno: 13,
        message: "Permission denied: '/home/user/private'",
      },
      { reader: "local" },
    ],
    [
      "a missing list folder",
      "list",
      { error: "not_found", phase: "root", category: "missing" },
      { reader: "local", reader_phase: "root", os_error_category: "missing" },
    ],
    [
      "another error code",
      "list",
      { error: "file_changed", phase: "root", category: "missing" },
      undefined,
    ],
    [
      "a malformed error code",
      "list",
      { error: { toString: "not_found" }, phase: "root", category: "missing" },
      undefined,
    ],
    [
      "a status request listed by the reader",
      "status",
      { error: "unreadable_path", phase: "root", category: "permission" },
      undefined,
    ],
    [
      "a missing file preview",
      "preview",
      { error: "not_found", phase: "directory", category: "missing" },
      undefined,
    ],
    ["non-object output", "list", "unreadable_path", undefined],
  ] as const)(
    "keeps only closed list diagnostics for %s",
    (_case, action, output, expected) => {
      expect(filesystemListDiagnostics("local", action, output)).toEqual(
        expected,
      );
    },
  );

  it("downloads larger files in revision-pinned chunks and rejects changes between chunks", () => {
    const bytes = Buffer.alloc(3 * 1024 * 1024, 42);
    writeFileSync(join(root, "large.bin"), bytes);
    const first = read({
      action: "download",
      path: "large.bin",
      limit: bytes.length,
    });
    expect(first.nextByteOffset).toBe(1024 * 1024);
    const second = read({
      action: "download",
      path: "large.bin",
      limit: bytes.length,
      byteOffset: first.nextByteOffset,
      revision: first.revision,
    });
    expect(Buffer.from(second.data, "base64")).toEqual(
      bytes.subarray(1024 * 1024, 2 * 1024 * 1024),
    );
    writeFileSync(join(root, "large.bin"), Buffer.alloc(bytes.length, 24));
    expect(
      read({
        action: "download",
        path: "large.bin",
        limit: bytes.length,
        byteOffset: first.nextByteOffset,
        revision: first.revision,
      }),
    ).toEqual({ error: "file_changed" });
  });

  it("paginates and searches a folder without recursively inspecting children", () => {
    for (let i = 0; i < 103; i++)
      writeFileSync(
        join(root, `report-${String(i).padStart(3, "0")}.txt`),
        "x",
      );
    const first = read({});
    const second = read({ offset: first.nextOffset });
    expect(first.entries).toHaveLength(100);
    expect(second.entries).toHaveLength(3);
    expect(second.nextOffset).toBeNull();
    expect(
      read({ search: "REPORT-102" }).entries.map(
        (entry: { name: string }) => entry.name,
      ),
    ).toEqual(["report-102.txt"]);
  });

  it("lists folders first, then names in numeric and case-insensitive order", () => {
    for (const name of ["scan-10.txt", "scan-2.txt", "Beta.txt", "alpha.txt"])
      writeFileSync(join(root, name), "x");
    mkdirSync(join(root, "run-10"));
    mkdirSync(join(root, "run-9"));
    expect(
      read({}).entries.map((entry: { name: string }) => entry.name),
    ).toEqual([
      "run-9",
      "run-10",
      "alpha.txt",
      "Beta.txt",
      "scan-2.txt",
      "scan-10.txt",
    ]);
  });

  it("rejects oversized files and special files instead of hanging or returning partial downloads", () => {
    writeFileSync(join(root, "large"), Buffer.alloc(1025));
    expect(read({ action: "download", path: "large" })).toEqual({
      error: "file_too_large",
    });
    execFileSync("mkfifo", [join(root, "pipe")]);
    expect(read({ action: "download", path: "pipe" })).toEqual({
      error: "not_file",
    });
  });

  it.each([
    "../secret",
    "a/../b",
    "/etc/passwd",
    "a//b",
    "a/./b",
    "a\\b",
    "a\0b",
  ])("rejects unsafe request path %s before provider I/O", (path) => {
    expect(
      workspaceRequest.safeParse({ chatId: "chat", action: "list", path })
        .success,
    ).toBe(false);
  });

  it("short-circuits preview with 0 content bytes when knownRevision matches and re-reads after edit", () => {
    const filePath = join(root, "notes.txt");
    writeFileSync(filePath, "initial contents");

    const first = read({ action: "preview", path: "notes.txt" });
    expect(Buffer.from(first.data, "base64").toString("utf8")).toBe(
      "initial contents",
    );
    expect(first.revision).toMatch(/^[a-f0-9]{64}$/);

    const unchanged = read({
      action: "preview",
      path: "notes.txt",
      knownRevision: first.revision,
    });
    expect(unchanged).toEqual({
      root,
      unchanged: true,
      size: 16,
      revision: first.revision,
    });
    expect(unchanged.data).toBeUndefined();

    // After the file changes, knownRevision no longer matches and fresh bytes are returned.
    writeFileSync(filePath, "updated contents with more bytes");
    const updated = read({
      action: "preview",
      path: "notes.txt",
      knownRevision: first.revision,
    });
    expect(updated.unchanged).toBeUndefined();
    expect(updated.revision).not.toBe(first.revision);
    expect(Buffer.from(updated.data, "base64").toString("utf8")).toBe(
      "updated contents with more bytes",
    );
  });

  it("validates regular files and returns metadataOnly without reading or base64-encoding bytes", () => {
    writeFileSync(join(root, "binary.dat"), Buffer.from([1, 2, 3, 4, 5]));
    const meta = read({
      action: "download",
      path: "binary.dat",
      metadataOnly: true,
    });
    expect(meta).toEqual({
      root,
      size: 5,
      revision: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(meta.data).toBeUndefined();

    writeFileSync(join(fixture, "secret"), "PRIVATE");
    symlinkSync(join(fixture, "secret"), join(root, "link.dat"));
    expect(
      read({ action: "download", path: "link.dat", metadataOnly: true }),
    ).toEqual({ error: "unreadable_path" });
  });

  it("stages validated regular files into a 0700 directory via O_NOFOLLOW and rejects symlinks", () => {
    const bytes = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x42]);
    writeFileSync(join(root, "artifact.bin"), bytes);

    const staged = read({
      action: "download",
      path: "artifact.bin",
      stageForRead: true,
    });
    expect(staged).toEqual({
      root,
      size: bytes.length,
      revision: expect.stringMatching(/^[a-f0-9]{64}$/),
      stagedPath: expect.stringMatching(
        /hackerai-ws-dl-[A-Za-z0-9_-]+\/payload$/,
      ),
    });
    expect(staged.data).toBeUndefined();
    const stagedDir = dirname(staged.stagedPath);
    try {
      expect(readFileSync(staged.stagedPath)).toEqual(bytes);
      expect(statSync(stagedDir).mode & 0o777).toBe(0o700);
      expect(statSync(staged.stagedPath).mode & 0o777).toBe(0o600);
    } finally {
      rmSync(stagedDir, { recursive: true, force: true });
    }

    writeFileSync(join(fixture, "outside.bin"), "PRIVATE");
    symlinkSync(join(fixture, "outside.bin"), join(root, "evil-link.bin"));
    expect(
      read({ action: "download", path: "evil-link.bin", stageForRead: true }),
    ).toEqual({ error: "unreadable_path" });
  });

  it("enforces an explicit revision before metadataOnly and stageForRead shortcuts", () => {
    const targetPath = join(root, "pinned.txt");
    writeFileSync(targetPath, "v1");
    const initial = read({
      action: "download",
      path: "pinned.txt",
      metadataOnly: true,
    });
    expect(initial.revision).toMatch(/^[a-f0-9]{64}$/);

    writeFileSync(targetPath, "v2-updated");
    expect(
      read({
        action: "download",
        path: "pinned.txt",
        metadataOnly: true,
        revision: initial.revision,
      }),
    ).toEqual({ error: "file_changed" });
    expect(
      read({
        action: "download",
        path: "pinned.txt",
        stageForRead: true,
        revision: initial.revision,
      }),
    ).toEqual({ error: "file_changed" });

    const current = read({
      action: "download",
      path: "pinned.txt",
      metadataOnly: true,
    });
    expect(
      read({
        action: "download",
        path: "pinned.txt",
        metadataOnly: true,
        revision: current.revision,
      }),
    ).toEqual(current);
  });
});
