import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CentrifugoSandbox } from "@/lib/ai/tools/utils/centrifugo-sandbox";
import { accessLocalWorkspaceFiles } from "../local-workspace-files";
import { workspaceRequest } from "../workspace-files";
const query = jest.fn();
const run = jest.fn();
const close = jest.fn();
const isDesktopStopUnconfirmedResult = jest.fn();
const deliveredExitCategory = jest.fn();
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({ query }),
}));
jest.mock("@/lib/ai/tools/utils/centrifugo-sandbox", () => ({
  CentrifugoSandbox: jest.fn().mockImplementation(() => ({
    commands: { run },
    close,
    isDesktopStopUnconfirmedResult,
    deliveredExitCategory,
  })),
}));
const input = (extra = {}) =>
  workspaceRequest.parse({ chatId: "chat", action: "list", ...extra });
beforeEach(() => {
  jest.clearAllMocks();
  query.mockReset();
  run.mockReset();
  isDesktopStopUnconfirmedResult.mockReset().mockReturnValue(false);
  deliveredExitCategory.mockReset().mockReturnValue(undefined);
  process.env.CONVEX_SERVICE_ROLE_KEY = "test";
  process.env.CENTRIFUGO_WS_URL = "wss://test.invalid";
  process.env.CENTRIFUGO_TOKEN_SECRET = "test";
  query.mockResolvedValue([
    {
      connectionId: "session",
      environmentId: "machine",
      isDesktop: true,
      name: "Test Mac",
      osInfo: { platform: "darwin" },
    },
  ]);
  run.mockResolvedValue({
    exitCode: 0,
    stdout: JSON.stringify({
      root: "/home/test",
      entries: [],
      total: 0,
      nextOffset: null,
    }),
  });
});
it("targets the owner's selected connection with a single listConnections query and returns its root", async () => {
  expect(
    await accessLocalWorkspaceFiles(
      "owner",
      "desktop-environment:machine",
      input(),
    ),
  ).toMatchObject({
    sandboxId: "session",
    root: "/home/test",
    environmentLabel: "Test Mac",
  });
  expect(query).toHaveBeenCalledTimes(1);
  expect(query.mock.calls[0][1]).toMatchObject({ userId: "owner" });
  expect(close).toHaveBeenCalled();
});
it("rejects a pinned session change without issuing any command", async () => {
  await expect(
    accessLocalWorkspaceFiles(
      "owner",
      "desktop-environment:machine",
      input({ sandboxId: "old-session" }),
    ),
  ).rejects.toMatchObject({ code: "workspace_changed" });
  expect(run).not.toHaveBeenCalled();
});
it("never chooses another local computer when the selected one is absent", async () => {
  query
    .mockReset()
    .mockResolvedValueOnce([
      { connectionId: "session", environmentId: "other", name: "Other" },
    ]);
  expect(
    await accessLocalWorkspaceFiles(
      "owner",
      "desktop-environment:missing",
      input(),
    ),
  ).toMatchObject({ state: "disconnected" });
  expect(run).not.toHaveBeenCalled();
});
it("releases the relay on failures and preserves a file-change error", async () => {
  run.mockResolvedValue({
    exitCode: 0,
    stdout: JSON.stringify({ error: "file_changed" }),
  });
  await expect(
    accessLocalWorkspaceFiles("owner", "desktop-environment:machine", input()),
  ).rejects.toMatchObject({ code: "file_changed" });
  expect(close).toHaveBeenCalled();
});

it.each([
  [true, "desktop_stop_unconfirmed"],
  [false, "local_reader_unavailable"],
] as const)(
  "maps a failed reader whose own receipt stop-unconfirmed is %s to %s",
  async (stopUnconfirmed, code) => {
    const failed = { exitCode: -1, stdout: "", stderr: "reader failed" };
    run.mockResolvedValue(failed);
    isDesktopStopUnconfirmedResult.mockImplementation(
      (result) => result === failed && stopUnconfirmed,
    );
    await expect(
      accessLocalWorkspaceFiles(
        "owner",
        "desktop-environment:machine",
        input(),
      ),
    ).rejects.toMatchObject({ code, status: 503 });
    expect(close).toHaveBeenCalled();
  },
);

describe("delivered exit attribution", () => {
  const FRAME = '  File "<string>", line 44, in <module>\n';
  // Noise that makes `text` end exactly at the inspected stderr limit.
  const endingAtLimit = (text: string) =>
    `${"x".repeat(16_384 - text.length - 1)}\n${text}`;
  const failed = {
    exitCode: 127,
    stdout: "",
    stderr: `secret stderr\n${FRAME}`,
  };
  const reject = (extra = {}) =>
    accessLocalWorkspaceFiles(
      "owner",
      "desktop-environment:machine",
      input(extra),
    ).then(
      () => {
        throw new Error("expected a rejection");
      },
      (error: unknown) => error,
    );
  beforeEach(() => {
    run.mockResolvedValue(failed);
    // Only the exact registered result object yields a label.
    deliveredExitCategory.mockImplementation((result) =>
      result === failed ? "exit_127" : undefined,
    );
  });

  it("attaches the exact result's closed exit label to a failed list", async () => {
    const error = await reject();
    expect(error).toMatchObject({
      code: "local_reader_unavailable",
      status: 503,
    });
    expect((error as { diagnostics?: unknown }).diagnostics).toEqual({
      local_reader_delivered_exit_v1: "exit_127",
    });
    expect(JSON.stringify(error)).not.toContain("secret");
    expect(close).toHaveBeenCalled();
  });

  it.each([
    ["empty", undefined, ""],
    [
      "python_traceback",
      undefined,
      `Traceback (most recent call last):\n${FRAME}secret`,
    ],
    [
      "python_traceback",
      undefined,
      "Traceback (most recent call last):\r\nsecret frame",
    ],
    ["xcode_select", undefined, `xcode-select: note: secret\n${FRAME}secret`],
    ["other", "not_observed", "secret stderr"],
    [
      "other",
      "not_observed",
      "secret line\nTraceback (most recent call last):\nsecret",
    ],
    ["other", "not_observed", "secret line\nxcode-select: note: secret"],
    ["other", "not_observed", " Traceback (most recent call last):\nsecret"],
    [
      "other",
      "not_observed",
      "Traceback (most recent call last): secret\nsecret",
    ],
    // Login shell noise before a traceback, then the syntax-error form.
    [
      "other",
      "observed",
      `secret\nTraceback (most recent call last):\n${FRAME}secret`,
    ],
    ["other", "observed", '  File "<string>", line 2\r\n    secret\r\n'],
    // Near misses: mid-line, another file, no positive line, trailing text.
    ["other", "not_observed", `secret${FRAME}`],
    ["other", "not_observed", '  File "secret.py", line 44, in <module>\n'],
    ["other", "not_observed", '  File "<string>", line 0, in <module>\n'],
    ["other", "not_observed", '  File "<string>", line 44 secret\n'],
    // The inspected prefix ends after, just before, and inside a line.
    ["other", "observed", endingAtLimit(FRAME)],
    ["other", "not_observed", `x${endingAtLimit(FRAME)}`],
    [
      "other",
      "not_observed",
      `${endingAtLimit('  File "<string>", line 4')} secret\n`,
    ],
  ])(
    "adds the closed %s stderr class and %s command frame to a delivered exit_1 list",
    async (stderrClass, commandFrame, stderr) => {
      const exit1 = { exitCode: 1, stdout: "", stderr };
      run.mockResolvedValue(exit1);
      deliveredExitCategory.mockImplementation((result) =>
        result === exit1 ? "exit_1" : undefined,
      );
      const error = await reject();
      expect(error).toMatchObject({
        code: "local_reader_unavailable",
        status: 503,
      });
      expect((error as { diagnostics?: unknown }).diagnostics).toEqual({
        local_reader_delivered_exit_v1: "exit_1",
        local_reader_exit_1_stderr_v1: stderrClass,
        ...(commandFrame
          ? { local_reader_exit_1_command_frame_v1: commandFrame }
          : {}),
      });
      expect(JSON.stringify(error)).not.toContain("secret");
      expect(close).toHaveBeenCalled();
    },
  );

  it.each([
    ["copied result", {}, false],
    ["non-list", { action: "status" }, true],
  ] as const)(
    "omits stderr for exit 1 on a %s",
    async (_, extra, registered) => {
      const result = { exitCode: 1, stdout: "", stderr: `secret\n${FRAME}` };
      run.mockResolvedValue(registered ? result : { ...result });
      deliveredExitCategory.mockImplementation((value) =>
        value === result ? "exit_1" : undefined,
      );
      expect(await reject(extra)).toHaveProperty("diagnostics", undefined);
    },
  );

  it("omits the label when the returned result is not the registered object", async () => {
    run.mockResolvedValue({ ...failed });
    const error = await reject();
    expect(error).toMatchObject({ code: "local_reader_unavailable" });
    expect(error).toHaveProperty("diagnostics", undefined);
  });

  it.each([
    ["resume", { action: "resume" }],
    ["preview", { action: "preview", path: "a.txt" }],
    ["download", { action: "download", path: "a.txt" }],
  ])("omits the label for the original %s action", async (_action, extra) => {
    const error = await reject(extra);
    expect(error).toMatchObject({ code: "local_reader_unavailable" });
    expect(error).toHaveProperty("diagnostics", undefined);
  });

  it("keeps a stop-unconfirmed result unlabeled", async () => {
    isDesktopStopUnconfirmedResult.mockImplementation(
      (result) => result === failed,
    );
    const error = await reject();
    expect(error).toMatchObject({ code: "desktop_stop_unconfirmed" });
    expect(error).toHaveProperty("diagnostics", undefined);
  });

  it("does not consult the exit label for a successful reader", async () => {
    run.mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        root: "/home/test",
        entries: [],
        total: 0,
        nextOffset: null,
      }),
    });
    await expect(
      accessLocalWorkspaceFiles(
        "owner",
        "desktop-environment:machine",
        input(),
      ),
    ).resolves.toMatchObject({ state: "running" });
    expect(deliveredExitCategory).not.toHaveBeenCalled();
  });
});

it.each([
  ["lookup", () => query.mockReset().mockRejectedValue(new Error("relay"))],
  ["run_reader", () => run.mockRejectedValue(new Error("relay"))],
  ["decode", () => run.mockResolvedValue({ exitCode: 0, stdout: "partial" })],
] as const)(
  "records %s as the last step of an unclassified relay failure",
  async (step, inject) => {
    inject();
    const progress = {};
    await expect(
      accessLocalWorkspaceFiles(
        "owner",
        "desktop-environment:machine",
        input(),
        undefined,
        progress,
      ),
    ).rejects.not.toHaveProperty("code");
    expect(progress).toEqual({ step });
  },
);

it.each(["status", "resume"])(
  "returns a real root listing for Local %s without a path",
  async (action) => {
    const root = realpathSync(
      mkdtempSync(join(tmpdir(), "local-workspace-resume-")),
    );
    try {
      writeFileSync(join(root, "report.txt"), "fixture");
      run.mockImplementationOnce(async (command: string) => ({
        exitCode: 0,
        stdout: execFileSync("sh", ["-c", command], {
          encoding: "utf8",
          cwd: root,
        }),
      }));
      const result = await accessLocalWorkspaceFiles(
        "owner",
        "desktop-environment:machine",
        input({ action, sandboxId: "session" }),
        root,
      );
      expect(result).toMatchObject({
        state: "running",
        sandboxId: "session",
        root,
        entries: [{ name: "report.txt", kind: "file", size: 7 }],
      });
      expect(close).toHaveBeenCalled();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

it("labels an unreadable Local list root as the local reader only for list", async () => {
  const fixture = realpathSync(
    mkdtempSync(join(tmpdir(), "local-workspace-unreadable-")),
  );
  const root = join(fixture, "project.txt");
  try {
    writeFileSync(root, "not a folder");
    run.mockImplementation(async (command: string) => ({
      exitCode: 0,
      stdout: execFileSync("sh", ["-c", command], {
        encoding: "utf8",
        cwd: fixture,
      }),
    }));
    const failure = (action: string) =>
      accessLocalWorkspaceFiles(
        "owner",
        "desktop-environment:machine",
        input({ action, sandboxId: "session" }),
        root,
      ).catch((error) => error);
    expect(await failure("list")).toMatchObject({
      code: "unreadable_path",
      status: 400,
      diagnostics: {
        reader: "local",
        reader_phase: "root",
        os_error_category: "not_directory_or_symlink",
      },
    });
    const status = await failure("status");
    expect(status).toMatchObject({ code: "unreadable_path", status: 400 });
    expect(status.diagnostics).toBeUndefined();
    expect(close).toHaveBeenCalledTimes(2);
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

it("lets the reader diagnose a moved linked folder instead of using it as the relay cwd", async () => {
  const fixture = realpathSync(
    mkdtempSync(join(tmpdir(), "local-workspace-moved-")),
  );
  try {
    // Like the relay, spawn in the sandbox working directory when one is set;
    // a missing folder there fails before Python can run.
    run.mockImplementation(async (command: string) => ({
      exitCode: 0,
      stdout: execFileSync("sh", ["-c", command], {
        encoding: "utf8",
        cwd: jest.mocked(CentrifugoSandbox).mock.calls[0][3] ?? fixture,
      }),
    }));
    const error = await accessLocalWorkspaceFiles(
      "owner",
      "desktop-environment:machine",
      input({ sandboxId: "session" }),
      join(fixture, "moved-project"),
    ).catch((failure) => failure);
    expect(error).toMatchObject({
      code: "not_found",
      status: 400,
      diagnostics: {
        reader: "local",
        reader_phase: "root",
        os_error_category: "missing",
      },
    });
    expect(close).toHaveBeenCalled();
  } finally {
    rmSync(fixture, { recursive: true, force: true });
  }
});

it.each(["list", "status", "resume", "preview", "download"])(
  "rejects incomplete %s results instead of reporting an empty workspace",
  async (action) => {
    run.mockResolvedValue({ exitCode: 0, stdout: "{}" });
    await expect(
      accessLocalWorkspaceFiles(
        "owner",
        "desktop-environment:machine",
        input({ action, path: "report.txt", sandboxId: "session" }),
      ),
    ).rejects.toThrow();
    expect(close).toHaveBeenCalled();
  },
);

it("preserves invalid_request for a chunk request missing its revision", async () => {
  run.mockResolvedValue({
    exitCode: 0,
    stdout: JSON.stringify({ error: "invalid_request" }),
  });
  await expect(
    accessLocalWorkspaceFiles(
      "owner",
      "desktop-environment:machine",
      input({
        action: "download",
        path: "report.txt",
        sandboxId: "session",
        byteOffset: 1,
      }),
    ),
  ).rejects.toMatchObject({ code: "invalid_request" });
  expect(close).toHaveBeenCalled();
});

it.each(["preview", "download"])(
  "accepts a complete %s chunk including an empty file",
  async (action) => {
    run.mockResolvedValue({
      exitCode: 0,
      stdout: JSON.stringify({
        root: "/home/test",
        data: "",
        size: 0,
        revision: "a".repeat(64),
        nextByteOffset: null,
      }),
    });
    await expect(
      accessLocalWorkspaceFiles(
        "owner",
        "desktop-environment:machine",
        input({ action, path: "empty.txt", sandboxId: "session" }),
      ),
    ).resolves.toMatchObject({
      state: "running",
      data: "",
      size: 0,
      nextByteOffset: null,
    });
  },
);

it("accepts a 0-byte unchanged preview response when knownRevision matches", async () => {
  const revision = "b".repeat(64);
  run.mockResolvedValue({
    exitCode: 0,
    stdout: JSON.stringify({
      root: "/home/test",
      unchanged: true,
      size: 1024,
      revision,
    }),
  });
  const result = await accessLocalWorkspaceFiles(
    "owner",
    "desktop-environment:machine",
    input({
      action: "preview",
      path: "report.txt",
      sandboxId: "session",
      knownRevision: revision,
    }),
  );
  expect(result).toMatchObject({
    state: "running",
    sandboxId: "session",
    unchanged: true,
    size: 1024,
    revision,
  });
  expect((result as Record<string, unknown>).data).toBeUndefined();
});
