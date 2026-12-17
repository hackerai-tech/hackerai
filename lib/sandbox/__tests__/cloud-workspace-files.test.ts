import { Sandbox } from "@e2b/code-interpreter";
import { NotFoundError } from "e2b";
import { accessCloudWorkspaceFiles } from "../cloud-workspace-files";
import {
  workspaceRequest,
  type WorkspaceAccessProgress,
} from "../workspace-files";
import {
  assertCloudWorkspaceAvailable,
  readCloudWorkspaceState,
} from "@/lib/ai/tools/utils/cloud-workspace-guard";
import { E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS } from "@/lib/ai/tools/utils/e2b-lease";

jest.mock("@e2b/code-interpreter", () => ({
  Sandbox: { list: jest.fn(), getInfo: jest.fn(), connect: jest.fn() },
}));
jest.mock("e2b", () => ({ NotFoundError: class extends Error {} }));
jest.mock("@/lib/ai/tools/utils/cloud-workspace-guard", () => ({
  readCloudWorkspaceState: jest.fn(),
  assertCloudWorkspaceAvailable: jest.fn(),
  CloudWorkspaceUnavailableError: class extends Error {},
}));
const input = (extra = {}) =>
  workspaceRequest.parse({ chatId: "chat", action: "list", ...extra });
// The reader's outcome. Like the SDK's Commands.run, a background run returns
// a handle whose wait settles with it; a foreground run settles directly.
const run = jest.fn();
const commands = {
  run: async (cmd: string, opts?: { background?: boolean }) => {
    const result = run(cmd, opts);
    return opts?.background ? { wait: () => result } : result;
  },
};
beforeEach(() => {
  jest.resetAllMocks();
  jest.mocked(readCloudWorkspaceState).mockResolvedValue(null);
  jest.mocked(Sandbox.getInfo).mockResolvedValue({
    sandboxId: "sandbox",
    state: "running",
    metadata: { userID: "owner", template: "terminal-agent-sandbox" },
  } as any);
  jest.mocked(Sandbox.connect).mockResolvedValue({ commands } as any);
  run.mockResolvedValue({
    exitCode: 0,
    stdout: JSON.stringify({ entries: [], total: 0, nextOffset: null }),
  });
});
it("rejects a foreign sandbox before connecting", async () => {
  jest
    .mocked(Sandbox.getInfo)
    .mockResolvedValue({ metadata: { userID: "other" } } as any);
  await expect(
    accessCloudWorkspaceFiles(
      "owner",
      "us-east-1",
      input({ sandboxId: "foreign" }),
    ),
  ).rejects.toMatchObject({ code: "not_found", diagnostics: undefined });
  expect(Sandbox.connect).not.toHaveBeenCalled();
});
it("does not resume paused workspaces until explicitly requested", async () => {
  jest.mocked(Sandbox.getInfo).mockResolvedValue({
    state: "paused",
    metadata: { userID: "owner", template: "terminal-agent-sandbox" },
  } as any);
  expect(
    await accessCloudWorkspaceFiles(
      "owner",
      "us-east-1",
      input({ sandboxId: "sandbox" }),
    ),
  ).toEqual({ state: "paused", sandboxId: "sandbox" });
  expect(Sandbox.connect).not.toHaveBeenCalled();
  expect(
    await accessCloudWorkspaceFiles(
      "owner",
      "us-east-1",
      input({ sandboxId: "sandbox", action: "resume" }),
    ),
  ).toMatchObject({ state: "running", entries: [] });
});
it("does not replace a missing workspace or a pinned expired sandbox", async () => {
  jest
    .mocked(Sandbox.list)
    .mockReturnValue({ nextItems: async () => [], hasNext: false } as any);
  expect(
    await accessCloudWorkspaceFiles("owner", "us-east-1", input()),
  ).toEqual({ state: "missing" });
  jest.mocked(Sandbox.getInfo).mockRejectedValue(new NotFoundError("gone"));
  expect(
    await accessCloudWorkspaceFiles(
      "owner",
      "us-east-1",
      input({ sandboxId: "old" }),
    ),
  ).toEqual({ state: "missing", sandboxId: "old" });
  expect(Sandbox.connect).not.toHaveBeenCalled();
});
it("withholds bytes if recovery or deletion fences the workspace during the read", async () => {
  jest
    .mocked(assertCloudWorkspaceAvailable)
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("fenced"));
  await expect(
    accessCloudWorkspaceFiles(
      "owner",
      "us-east-1",
      input({ sandboxId: "sandbox" }),
    ),
  ).rejects.toThrow("fenced");
});
it("labels unreadable cloud list failures with the cloud reader only for list", async () => {
  run.mockResolvedValue({
    exitCode: 0,
    stdout: JSON.stringify({
      error: "unreadable_path",
      phase: "directory",
      category: "permission",
    }),
  });
  const failure = (action: string) =>
    accessCloudWorkspaceFiles(
      "owner",
      "us-east-1",
      input({ action, sandboxId: "sandbox" }),
    ).catch((error) => error);
  expect(await failure("list")).toMatchObject({
    code: "unreadable_path",
    status: 400,
    diagnostics: {
      reader: "cloud",
      reader_phase: "directory",
      os_error_category: "permission",
    },
  });
  const resume = await failure("resume");
  expect(resume).toMatchObject({ code: "unreadable_path", status: 400 });
  expect(resume.diagnostics).toBeUndefined();
});
it("labels a missing cloud list folder without changing its public status", async () => {
  run.mockResolvedValue({
    exitCode: 0,
    stdout: JSON.stringify({
      error: "not_found",
      phase: "directory",
      category: "missing",
    }),
  });
  await expect(
    accessCloudWorkspaceFiles(
      "owner",
      "us-east-1",
      input({ sandboxId: "sandbox", path: "reports" }),
    ),
  ).rejects.toMatchObject({
    code: "not_found",
    status: 404,
    diagnostics: {
      reader: "cloud",
      reader_phase: "directory",
      os_error_category: "missing",
    },
  });
});
it.each([
  ["lookup", () => jest.mocked(Sandbox.getInfo)],
  ["fence", () => jest.mocked(assertCloudWorkspaceAvailable)],
  ["connect", () => jest.mocked(Sandbox.connect)],
  ["run_reader", () => run],
] as const)(
  "records %s as the last step of an unclassified provider failure",
  async (step, target) => {
    const failure = new Error("provider detail");
    target().mockRejectedValueOnce(failure);
    const progress = {};
    await expect(
      accessCloudWorkspaceFiles(
        "owner",
        "us-east-1",
        input({ sandboxId: "sandbox" }),
        progress,
      ),
    ).rejects.toBe(failure);
    expect(progress).toEqual({ step });
  },
);
it.each([
  // SHA-256 of "e2b-connect:v1:<cluster>:sandbox", the Agent worker's domain.
  [
    "us",
    "us-east-1",
    "8d4da71ba7e364a143197488d6337964d111f0b73e1780471e78cbc3b01f267b",
  ],
  [
    "eu",
    "eu-central-1",
    "5bc26c5bc59101dee88f5aad1999e9230e0a0d9456c2c318b70c1e45b6e1907d",
  ],
] as const)(
  "fingerprints the %s cluster sandbox passed to a failed resume connect",
  async (_cluster, region, expected) => {
    const saved = { ...process.env };
    process.env.E2B_EU_API_KEY = "test-eu-key";
    delete process.env.E2B_EU_TEMPLATE;
    try {
      const failure = new Error("provider detail");
      jest.mocked(Sandbox.connect).mockRejectedValueOnce(failure);
      const progress: WorkspaceAccessProgress = {};
      await expect(
        accessCloudWorkspaceFiles(
          "owner",
          region,
          input({ action: "resume", sandboxId: "sandbox" }),
          progress,
        ),
      ).rejects.toBe(failure);
      expect(jest.mocked(Sandbox.connect).mock.calls[0][0]).toBe("sandbox");
      expect(progress.step).toBe("connect");
      expect(progress.connectTargetFingerprint?.()).toBe(expected);
      // Only the hash is readable; the progress record carries no raw target.
      expect(JSON.stringify(progress)).toBe('{"step":"connect"}');
    } finally {
      process.env = saved;
    }
  },
);
it("reads without changing a running Agent's sandbox timeout", async () => {
  await accessCloudWorkspaceFiles(
    "owner",
    "us-east-1",
    input({ sandboxId: "sandbox" }),
  );
  expect(jest.mocked(Sandbox.connect).mock.calls[0][1]).not.toHaveProperty(
    "timeoutMs",
  );
});

it("applies the short idle-release timeout only when resuming a paused workspace", async () => {
  jest.mocked(Sandbox.getInfo).mockResolvedValue({
    sandboxId: "sandbox",
    state: "paused",
    metadata: { userID: "owner", template: "terminal-agent-sandbox" },
  } as any);

  await accessCloudWorkspaceFiles(
    "owner",
    "us-east-1",
    input({ sandboxId: "sandbox", action: "resume" }),
  );

  expect(jest.mocked(Sandbox.connect).mock.calls[0][1]).toMatchObject({
    timeoutMs: E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS,
    requestTimeoutMs: 30_000,
    retries: 0,
  });
  expect(run.mock.calls[0][1]).toMatchObject({
    timeoutMs: 15_000,
    requestTimeoutMs: 10_000,
    background: true,
  });
});

it("shares one 55s overall deadline across resume discovery, getInfo, connect, and list reader", async () => {
  let now = 1_000_000;
  const nowSpy = jest.spyOn(Date, "now").mockImplementation(() => now);
  try {
    jest.mocked(Sandbox.list).mockReturnValue({
      hasNext: false,
      nextItems: jest.fn(async () => {
        now += 15_000;
        return [
          {
            sandboxId: "discovered-sandbox",
            state: "paused",
            startedAt: new Date(now),
            metadata: {
              userID: "owner",
              template: "terminal-agent-sandbox",
            },
          },
        ];
      }),
    } as any);
    jest.mocked(Sandbox.getInfo).mockImplementation(async () => {
      now += 15_000; // 30s elapsed after discovery + getInfo -> 25s left for connect
      return {
        sandboxId: "discovered-sandbox",
        state: "paused",
        metadata: { userID: "owner", template: "terminal-agent-sandbox" },
      } as any;
    });
    jest.mocked(Sandbox.connect).mockImplementation(async () => {
      now += 18_000; // 48s elapsed after connect -> 7s left for list reader
      return { commands } as any;
    });

    await accessCloudWorkspaceFiles(
      "owner",
      "us-east-1",
      input({ action: "resume" }),
    );

    expect(jest.mocked(Sandbox.connect).mock.calls[0][1]).toMatchObject({
      requestTimeoutMs: 25_000,
      retries: 0,
    });
    expect(run.mock.calls[0][1]).toMatchObject({
      timeoutMs: 7_000,
      requestTimeoutMs: 7_000,
      background: true,
    });

    // If connect exhausts the remaining budget, fail cleanly before starting the reader.
    run.mockClear();
    jest.mocked(Sandbox.connect).mockImplementationOnce(async () => {
      now += 30_000;
      return { commands } as any;
    });
    await expect(
      accessCloudWorkspaceFiles(
        "owner",
        "us-east-1",
        input({ action: "resume" }),
      ),
    ).rejects.toMatchObject({ code: "workspace_unavailable", status: 503 });
    expect(run).not.toHaveBeenCalled();
  } finally {
    nowSpy.mockRestore();
  }
});

it("returns a 0-byte unchanged preview when knownRevision matches", async () => {
  const revision = "c".repeat(64);
  run.mockResolvedValue({
    exitCode: 0,
    stdout: JSON.stringify({
      root: "/home/user",
      unchanged: true,
      size: 8192,
      revision,
    }),
  });
  const result = await accessCloudWorkspaceFiles(
    "owner",
    "us-east-1",
    input({
      action: "preview",
      sandboxId: "sandbox",
      path: "notes.txt",
      knownRevision: revision,
    }),
  );
  expect(result).toEqual({
    state: "running",
    sandboxId: "sandbox",
    root: "/home/user",
    environmentLabel: "Cloud",
    unchanged: true,
    size: 8192,
    revision,
  });
  expect((result as Record<string, unknown>).data).toBeUndefined();
});

it("streams staged binary bytes via E2B files.read without reopening user paths and cleans up", async () => {
  const revision = "d".repeat(64);
  const payload = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00]);
  const stagedDir = "/tmp/hackerai-ws-dl-abc123";
  const stagedPath = `${stagedDir}/payload`;
  const filesRead = jest.fn(async () => {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload.subarray(0, 3));
        controller.enqueue(payload.subarray(3));
        controller.close();
      },
    });
  });
  const filesRemove = jest.fn(async () => {});
  jest.mocked(Sandbox.connect).mockResolvedValue({
    commands,
    files: { read: filesRead, remove: filesRemove },
  } as any);
  run.mockResolvedValue({
    exitCode: 0,
    stdout: JSON.stringify({
      root: "/home/user",
      size: payload.byteLength,
      revision,
      stagedPath,
    }),
  });

  const result = await accessCloudWorkspaceFiles(
    "owner",
    "us-east-1",
    input({
      action: "download",
      sandboxId: "sandbox",
      path: "reports/export.zip",
    }),
    {},
    { streamDownload: true },
  );

  expect(result).toMatchObject({
    kind: "binary_stream",
    state: "running",
    sandboxId: "sandbox",
    size: payload.byteLength,
    revision,
  });
  // Must read only the root-only staged file, never the user-controlled /home/user path.
  expect(filesRead).toHaveBeenCalledWith(stagedPath, {
    format: "stream",
    user: "root",
    gzip: true,
    signal: undefined,
  });

  // Read back exact streamed binary bytes.
  const reader = (
    result as { stream: ReadableStream<Uint8Array> }
  ).stream.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  const combined = new Uint8Array(
    chunks.reduce((acc, c) => acc + c.byteLength, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  expect(Array.from(combined)).toEqual(Array.from(payload));
  expect(filesRemove).toHaveBeenCalledTimes(1);
  expect(filesRemove).toHaveBeenCalledWith(stagedDir, { user: "root" });
});

it("errors the binary stream if E2B emits more bytes than validated metadata size and cleans up", async () => {
  const revision = "e".repeat(64);
  const stagedDir = "/tmp/hackerai-ws-dl-overflow";
  const cancel = jest.fn(async () => {});
  const filesRemove = jest.fn(async () => {});
  let emitted = false;
  const filesRead = jest.fn(async () => ({
    getReader: () => ({
      read: async () =>
        emitted
          ? { done: true, value: undefined }
          : ((emitted = true),
            { done: false, value: new Uint8Array([1, 2, 3, 4, 5]) }),
      cancel,
    }),
  }));
  jest.mocked(Sandbox.connect).mockResolvedValue({
    commands,
    files: { read: filesRead, remove: filesRemove },
  } as any);
  run.mockResolvedValue({
    exitCode: 0,
    stdout: JSON.stringify({
      root: "/home/user",
      size: 3,
      revision,
      stagedPath: `${stagedDir}/payload`,
    }),
  });

  const result = await accessCloudWorkspaceFiles(
    "owner",
    "us-east-1",
    input({ action: "download", sandboxId: "sandbox", path: "growing.bin" }),
    {},
    { streamDownload: true },
  );
  const reader = (
    result as { stream: ReadableStream<Uint8Array> }
  ).stream.getReader();
  await expect(reader.read()).rejects.toMatchObject({ code: "file_changed" });
  expect(cancel).toHaveBeenCalled();
  expect(filesRemove).toHaveBeenCalledWith(stagedDir, { user: "root" });
});

it("errors the binary stream on early EOF when fewer bytes arrive than expected size", async () => {
  const revision = "a".repeat(64);
  const stagedDir = "/tmp/hackerai-ws-dl-short";
  const filesRemove = jest.fn(async () => {});
  const filesRead = jest.fn(async () => {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.close();
      },
    });
  });
  jest.mocked(Sandbox.connect).mockResolvedValue({
    commands,
    files: { read: filesRead, remove: filesRemove },
  } as any);
  run.mockResolvedValue({
    exitCode: 0,
    stdout: JSON.stringify({
      root: "/home/user",
      size: 6,
      revision,
      stagedPath: `${stagedDir}/payload`,
    }),
  });

  const result = await accessCloudWorkspaceFiles(
    "owner",
    "us-east-1",
    input({ action: "download", sandboxId: "sandbox", path: "truncated.bin" }),
    {},
    { streamDownload: true },
  );
  const reader = (
    result as { stream: ReadableStream<Uint8Array> }
  ).stream.getReader();
  expect(await reader.read()).toEqual({
    done: false,
    value: new Uint8Array([1, 2]),
  });
  await expect(reader.read()).rejects.toMatchObject({ code: "file_changed" });
  expect(filesRemove).toHaveBeenCalledWith(stagedDir, { user: "root" });
});

it("cancels the opened stream and removes staged files if the post-open recovery fence fails", async () => {
  const revision = "b".repeat(64);
  const stagedDir = "/tmp/hackerai-ws-dl-fenced";
  const rawCancel = jest.fn(async () => {});
  const filesRemove = jest.fn(async () => {});
  const filesRead = jest.fn(async () => ({
    cancel: rawCancel,
    getReader: jest.fn(),
  }));
  jest.mocked(Sandbox.connect).mockResolvedValue({
    commands,
    files: { read: filesRead, remove: filesRemove },
  } as any);
  run.mockResolvedValue({
    exitCode: 0,
    stdout: JSON.stringify({
      root: "/home/user",
      size: 4,
      revision,
      stagedPath: `${stagedDir}/payload`,
    }),
  });
  jest
    .mocked(assertCloudWorkspaceAvailable)
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("post-open fenced"));

  await expect(
    accessCloudWorkspaceFiles(
      "owner",
      "us-east-1",
      input({ action: "download", sandboxId: "sandbox", path: "secret.bin" }),
      {},
      { streamDownload: true },
    ),
  ).rejects.toThrow("post-open fenced");
  expect(filesRead).toHaveBeenCalledTimes(1);
  expect(rawCancel).toHaveBeenCalledTimes(1);
  expect(filesRemove).toHaveBeenCalledWith(stagedDir, { user: "root" });
});
