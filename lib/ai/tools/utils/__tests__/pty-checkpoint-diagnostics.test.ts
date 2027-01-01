import { phLogger } from "@/lib/posthog/server";
import { createCommandSessionHandle } from "../command-session-handle";
import { PtySessionManager, type PtySession } from "../pty-session-manager";
import {
  createTerminalRecordStore,
  type TerminalExecutionRecord,
} from "../terminal-execution-record";
import type { AnySandbox } from "@/types";
import {
  checkpointCommandContext,
  checkpointCloudErrorContext,
  checkpointLocalFileTimeoutContext,
  checkpointNativeFilesystemErrorContext,
  PersistenceError,
  persistenceCommandError,
} from "../persistence-failure";
import {
  LocalFileRequestError,
  NativePathResolutionError,
} from "../local-sandbox-errors";
import { IncompleteFileWriteError } from "../incomplete-file-write";

it.each(["Mkdir", "Open", "Write", "Flush"])(
  "projects the fixed %s primitive without native private text",
  (phase) => {
    const fields = checkpointNativeFilesystemErrorContext(
      new Error(
        `${phase} error: ${"PRIVATE_PATH".repeat(20_000)} (os error 13)`,
      ),
    );
    expect(fields).toEqual({
      native_filesystem_diagnostic_version: 2,
      native_filesystem_reported_platform: "unknown",
      native_filesystem_phase: phase.toLowerCase(),
      native_filesystem_os_error_code_hint: 13,
      native_filesystem_os_error_code_shape: "integer",
    });
    expect(JSON.stringify(fields)).not.toContain("PRIVATE");
  },
);

it.each([
  ["(os error 0)", 0, "integer"],
  ["(os error 65535)", 65535, "integer"],
  ["(os error 65536)", "none", "other"],
  ["(os error 100000)", "none", "other"],
  ["(os error -1)", "none", "other"],
  ["(os error 1.5)", "none", "other"],
  ["(os error PRIVATE)", "none", "other"],
  ["(os error 13)\n", "none", "other"],
  ["(os error 13) trailing", "none", "other"],
  ["PRIVATE_DETAIL", "none", "absent"],
])("bounds a terminal native OS-code hint %s", (suffix, hint, shape) => {
  expect(
    checkpointNativeFilesystemErrorContext(new Error(`Open error: ${suffix}`)),
  ).toMatchObject({
    native_filesystem_os_error_code_hint: hint,
    native_filesystem_os_error_code_shape: shape,
  });
});

it("does not coerce native messages or inspect accessors, causes or stacks", () => {
  const getter = jest.fn(() => {
    throw new Error("PRIVATE_ACCESSOR");
  });
  const stringify = jest.fn(() => "PRIVATE_COERCION");
  const error = Object.defineProperties(
    {},
    {
      message: { get: getter },
      cause: { get: getter },
      stack: { get: getter },
      toString: { value: stringify },
    },
  );
  expect(checkpointNativeFilesystemErrorContext(error)).toMatchObject({
    native_filesystem_phase: "unreadable",
    native_filesystem_os_error_code_shape: "unreadable",
  });
  expect(
    checkpointNativeFilesystemErrorContext({ message: error }),
  ).toMatchObject({
    native_filesystem_phase: "other",
    native_filesystem_os_error_code_shape: "other",
  });
  expect(checkpointNativeFilesystemErrorContext({})).toMatchObject({
    native_filesystem_phase: "none",
    native_filesystem_os_error_code_shape: "absent",
  });
  expect(
    checkpointNativeFilesystemErrorContext(
      new Proxy(
        {},
        {
          getOwnPropertyDescriptor: getter,
        },
      ),
    ),
  ).toMatchObject({
    native_filesystem_phase: "unreadable",
    native_filesystem_os_error_code_shape: "unreadable",
  });
  expect(
    checkpointNativeFilesystemErrorContext(new Error("PRIVATE_OTHER")),
  ).toMatchObject({ native_filesystem_phase: "other" });
  expect(getter).toHaveBeenCalledTimes(1); // Descriptor trap only, never accessors.
  expect(stringify).not.toHaveBeenCalled();
});

it("bounds optional native path receipt context without invoking getters", () => {
  const error = new NativePathResolutionError("empty_output", {
    commandId: "PRIVATE_ID",
    receiverMode: "PRIVATE_MODE" as any,
  });
  const getter = jest.fn(() => "PRIVATE_GETTER");
  Object.defineProperty(error, "commandContext", { get: getter });
  expect(checkpointCommandContext(error)).not.toHaveProperty(
    "native_path_command_id",
  );
  expect(getter).not.toHaveBeenCalled();
  const invalid = new NativePathResolutionError("empty_output", {
    commandId: "PRIVATE_ID",
    receiverMode: "PRIVATE_MODE" as any,
  });
  expect(JSON.stringify(checkpointCommandContext(invalid))).not.toContain(
    "PRIVATE",
  );
});

it("keeps existing command fields when optional native type inspection is unreadable", () => {
  let prototypeReads = 0;
  const error = new Proxy(
    new PersistenceError("Failed to write file", "unknown", 1),
    {
      getPrototypeOf(target) {
        if (++prototypeReads > 1)
          throw new Error("PRIVATE optional inspection");
        return Reflect.getPrototypeOf(target);
      },
    },
  );
  expect(checkpointCommandContext(error)).toEqual({
    command_stage: "write_file",
    command_exit_code: 1,
    command_exit_code_shape: "exit_status",
  });
});

it("accepts only a fixed prepare marker on the owning private-artifact error", () => {
  const error = persistenceCommandError(
    "Private terminal artifact operation failed",
    {
      exitCode: 1,
      stderr: "PRIVATE_PREFIX\nHA_PRIVATE_PREPARE:temporary_create\n",
    },
    true,
    "prepare",
  );
  expect(checkpointCommandContext(error)).toMatchObject({
    private_artifact_prepare_step: "temporary_create",
    private_artifact_write_phase: "prepare",
    command_exit_code: 1,
  });
  expect(JSON.stringify(error)).not.toContain("PRIVATE_PREFIX");
  for (const phase of ["append", "commit"] as const)
    expect(
      checkpointCommandContext(
        persistenceCommandError(
          "Private terminal artifact operation failed",
          { exitCode: 1, stderr: "HA_PRIVATE_PREPARE:temporary_create\n" },
          true,
          phase,
        ),
      ),
    ).not.toHaveProperty("private_artifact_prepare_step");
  expect(
    checkpointCommandContext(
      persistenceCommandError(
        "Private terminal artifact operation failed",
        { exitCode: 1, stderr: "HA_PRIVATE_PREPARE:PRIVATE_VALUE\n" },
        true,
        "prepare",
      ),
    ),
  ).not.toHaveProperty("private_artifact_prepare_step");
  const getStderr = jest.fn(() => {
    throw new Error("PRIVATE accessor");
  });
  const unsafe = { exitCode: 73 };
  Object.defineProperty(unsafe, "stderr", { get: getStderr });
  expect(
    persistenceCommandError(
      "Private terminal artifact operation failed",
      unsafe,
      true,
      "prepare",
    ).persistenceCategory,
  ).toBe("unsafe_artifact");
  expect(getStderr).not.toHaveBeenCalled();
});

jest.mock("@/lib/posthog/server", () => ({
  phLogger: { info: jest.fn() },
}));

describe("unconfirmed terminal checkpoint diagnostics", () => {
  const sessions: { manager: PtySessionManager; session: PtySession }[] = [];
  const info = jest.mocked(phLogger.info);

  beforeEach(() => {
    jest.useFakeTimers();
    info.mockReset();
  });
  afterEach(async () => {
    for (const { manager, session } of sessions.splice(0))
      await manager.close(session.chatId, session.sessionId);
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  /** Create an owned command session, optionally backed by the real record store. */
  async function fixture(
    save: (record: TerminalExecutionRecord) => Promise<string | null>,
    manager = new PtySessionManager(),
    suppliedStore?: ReturnType<typeof createTerminalRecordStore>,
  ) {
    const kill = jest.fn(async () => true);
    const handle = createCommandSessionHandle({ kill });
    const store =
      suppliedStore ??
      createTerminalRecordStore(
        { sandboxId: "PRIVATE_SANDBOX" } as unknown as AnySandbox,
        "PRIVATE_USER",
        "PRIVATE_SCOPE",
      );
    const session = await manager.create("PRIVATE_SCOPE", {
      createHandle: async () => handle,
      cols: 120,
      rows: 30,
      kind: "command",
      sandboxIdentity: "e2b",
      originalCommand: "PRIVATE_COMMAND",
      workingDirectory: "/PRIVATE_DIRECTORY",
      executionRecord: {
        sandboxInstance: "PRIVATE_SANDBOX",
        artifactPaths: ["/PRIVATE_ARTIFACT"],
        checkpointOnStart: false,
        checkpointOnOutput: false,
        pruneOnStart: false,
        save,
        prune: async () => {},
        reportCheckpointIssue: store.reportCheckpointIssue,
      },
    });
    sessions.push({ manager, session });
    handle.emitText("PRIVATE_OUTPUT");
    return { manager, session, handle, kill };
  }

  /** Model a failed cloud or native write without executing customer commands. */
  function failingStore(
    error: unknown,
    local = false,
    ownerRunId?: unknown,
    getConnectionInfo?: () => unknown,
  ) {
    const write = jest
      .fn<Promise<void>, [string, string]>()
      .mockRejectedValue(error);
    const metadata = jest.fn<unknown, []>(() => ({}));
    const store = createTerminalRecordStore(
      {
        sandboxId: "PRIVATE_SANDBOX",
        files: { write },
        ...(local
          ? {
              sandboxKind: "centrifugo",
              getConnectionInfo: metadata,
              getConnectionId: () => "PRIVATE_CONNECTION",
              getWorkingDirectory: () => "C:/PRIVATE_FOLDER",
              isWindows: () => true,
              supportsNativeFileRelay: () => true,
            }
          : {}),
      } as unknown as AnySandbox,
      "PRIVATE_USER",
      "PRIVATE_SCOPE",
      ownerRunId as string | undefined,
    );
    // Identity setup precedes the optional failure-context metadata read.
    if (getConnectionInfo) metadata.mockImplementation(getConnectionInfo);
    return { store, write };
  }

  const ownerRunId = "run_0123456789abcdefghijklmn";
  it("correlates only the owning cloud no-space checkpoint without another event or I/O", async () => {
    const error = Object.assign(new Error("PRIVATE_PATH"), {
      name: "NotEnoughSpaceError",
    });
    const { store, write } = failingStore(error, false, ownerRunId);
    const { manager, session } = await fixture(store.save, undefined, store);
    await manager.checkpoint(session);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0][1]).toMatchObject({
      checkpoint_backend: "cloud",
      cloud_error_kind: "no_space",
      checkpoint_owner_diagnostic_version: 1,
      checkpoint_owner_run_status: "recorded",
      checkpoint_owner_trigger_run_id: ownerRunId,
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE_");
    expect(info.mock.calls[0][1]).not.toHaveProperty("cloud_sandbox_id");
    await manager.checkpoint(session);
    expect(info).toHaveBeenCalledTimes(1);
    info.mockClear();
    store.reportCheckpointIssue({
      terminalSessionId: "12345678",
      sessionKind: "command",
      reason: "save_unacknowledged",
    });
    expect(info.mock.calls[0][1]).not.toHaveProperty(
      "checkpoint_owner_trigger_run_id",
    );
    write.mockResolvedValue(undefined);
    await manager.checkpoint(session);
    info.mockClear();
    store.reportCheckpointIssue({
      terminalSessionId: session.sessionId,
      sessionKind: "command",
      reason: "save_unacknowledged",
    });
    expect(info.mock.calls[0][1]).not.toHaveProperty(
      "checkpoint_owner_trigger_run_id",
    );
  });

  it.each(["PRIVATE_SCOPE", "run_" + "x".repeat(41), undefined])(
    "censors missing or malformed run context without hiding the no-space condition (%s)",
    async (id) => {
      const { store } = failingStore(
        Object.assign(new Error("PRIVATE_PATH"), {
          name: "NotEnoughSpaceError",
        }),
        false,
        id,
      );
      const { manager, session } = await fixture(store.save, undefined, store);
      await manager.checkpoint(session);
      expect(info.mock.calls[0][1]).toMatchObject({
        cloud_error_kind: "no_space",
        checkpoint_owner_diagnostic_version: 1,
        checkpoint_owner_run_status: "unavailable",
      });
      expect(info.mock.calls[0][1]).not.toHaveProperty(
        "checkpoint_owner_trigger_run_id",
      );
      expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE_");
    },
  );

  it("does not coerce optional run context while reporting a cloud disk failure", async () => {
    const coercion = jest.fn(() => {
      throw new Error("PRIVATE_COERCION");
    });
    const { store } = failingStore(
      Object.assign(new Error("PRIVATE_PATH"), { name: "NotEnoughSpaceError" }),
      false,
      { toString: coercion },
    );
    const { manager, session } = await fixture(store.save, undefined, store);
    await manager.checkpoint(session);
    expect(info.mock.calls[0][1]).toMatchObject({
      cloud_error_kind: "no_space",
      checkpoint_owner_run_status: "unavailable",
    });
    expect(coercion).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "omits new owner fields for native failure or unrelated cloud error (local=%s)",
    async (local) => {
      const { store } = failingStore(
        Object.assign(new Error("PRIVATE_PATH"), {
          name: local ? "NotEnoughSpaceError" : "TimeoutError",
        }),
        local,
        ownerRunId,
      );
      const { manager, session } = await fixture(store.save, undefined, store);
      await manager.checkpoint(session);
      expect(info.mock.calls[0][1]).not.toHaveProperty(
        "checkpoint_owner_diagnostic_version",
      );
      expect(info.mock.calls[0][1]).not.toHaveProperty(
        "checkpoint_owner_trigger_run_id",
      );
      expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE_");
    },
  );

  it("adds bounded filesystem context to the existing owning checkpoint warning", async () => {
    const { store, write } = failingStore(
      new LocalFileRequestError(
        "native_error",
        "Open error: PRIVATE_NATIVE_PATH (os error 13)",
        "filesystem",
      ),
      true,
    );
    const { manager, session } = await fixture(store.save, undefined, store);
    await manager.checkpoint(session);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0][0]).toBe(
      "terminal_record_checkpoint_unconfirmed",
    );
    expect(info.mock.calls[0][1]).toMatchObject({
      failure_category: "unknown",
      checkpoint_failure_origin: "local_file_request",
      file_failure: "filesystem",
      native_filesystem_diagnostic_version: 2,
      native_filesystem_reported_platform: "unknown",
      native_filesystem_phase: "open",
      native_filesystem_os_error_code_hint: 13,
      native_filesystem_os_error_code_shape: "integer",
      checkpoint_owner_diagnostic_version: 1,
      checkpoint_owner_run_status: "unavailable",
    });
    expect(info.mock.calls[0][1]).not.toHaveProperty(
      "checkpoint_owner_trigger_run_id",
    );
    expect(JSON.stringify(info.mock.calls)).not.toContain(
      "PRIVATE_NATIVE_PATH",
    );
    await manager.checkpoint(session);
    expect(info).toHaveBeenCalledTimes(1);
    info.mockClear();
    store.reportCheckpointIssue({
      terminalSessionId: "abcdef12",
      sessionKind: "command",
      reason: "save_unacknowledged",
    });
    expect(info.mock.calls[0][1]).not.toHaveProperty(
      "native_filesystem_diagnostic_version",
    );
    expect(info.mock.calls[0][1]).not.toHaveProperty(
      "checkpoint_owner_diagnostic_version",
    );
    write.mockResolvedValue(undefined);
    await manager.checkpoint(session);
    info.mockClear();
    store.reportCheckpointIssue({
      terminalSessionId: session.sessionId,
      sessionKind: "command",
      reason: "save_unacknowledged",
    });
    expect(info.mock.calls[0][1]).not.toHaveProperty(
      "native_filesystem_diagnostic_version",
    );
    expect(info.mock.calls[0][1]).not.toHaveProperty(
      "checkpoint_owner_diagnostic_version",
    );
  });

  it.each([
    [() => ({ osInfo: { platform: "win32" } }), "windows"],
    [() => ({ osInfo: { platform: "windows" } }), "windows"],
    [() => ({ osInfo: { platform: "darwin" } }), "macos"],
    [() => ({ osInfo: { platform: "macos" } }), "macos"],
    [() => ({ osInfo: { platform: "linux" } }), "linux"],
    [() => ({ osInfo: { platform: "PRIVATE_PLATFORM" } }), "unknown"],
    [() => ({ osInfo: { platform: { toString: () => "win32" } } }), "unknown"],
    [() => ({}), "unknown"],
    [
      () => {
        throw new Error("PRIVATE_CONNECTION");
      },
      "unknown",
    ],
  ])(
    "retains the failed native checkpoint with bounded reported platform %s",
    async (getInfo, platform) => {
      const getConnectionInfo = jest.fn(getInfo as () => unknown);
      const { store, write } = failingStore(
        new LocalFileRequestError(
          "native_error",
          "Write error: PRIVATE (os error 112)",
          "filesystem",
        ),
        true,
        ownerRunId,
        getConnectionInfo,
      );
      const { manager, session } = await fixture(store.save, undefined, store);
      await manager.checkpoint(session);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info.mock.calls[0][1]).toMatchObject({
        native_filesystem_diagnostic_version: 2,
        native_filesystem_reported_platform: platform,
        native_filesystem_phase: "write",
        native_filesystem_os_error_code_hint: 112,
        checkpoint_owner_diagnostic_version: 1,
        checkpoint_owner_run_status: "recorded",
        checkpoint_owner_trigger_run_id: ownerRunId,
      });
      expect(write).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE");
    },
  );

  it("does not inspect connection metadata accessors or coerce platform values", async () => {
    const getter = jest.fn(() => {
      throw new Error("PRIVATE_ACCESSOR");
    });
    const stringify = jest.fn(() => "win32");
    const candidates = [
      Object.defineProperty({}, "osInfo", { get: getter }),
      { osInfo: Object.defineProperty({}, "platform", { get: getter }) },
      { osInfo: { platform: { toString: stringify } } },
      { osInfo: { platform: "linux" + "PRIVATE".repeat(1000) } },
    ];
    for (const connection of candidates) {
      const { store } = failingStore(
        new LocalFileRequestError(
          "native_error",
          "Write error: PRIVATE (os error 112)",
          "filesystem",
        ),
        true,
        undefined,
        () => connection,
      );
      const { manager, session } = await fixture(store.save, undefined, store);
      await manager.checkpoint(session);
      expect(info.mock.calls.at(-1)?.[1]).toMatchObject({
        native_filesystem_reported_platform: "unknown",
        native_filesystem_os_error_code_hint: 112,
      });
    }
    expect(getter).not.toHaveBeenCalled();
    expect(stringify).not.toHaveBeenCalled();
    expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE");
  });

  it.each([
    [
      new LocalFileRequestError(
        "native_error",
        "Open error: PRIVATE (os error 13)",
        "filesystem",
      ),
      false,
    ],
    [
      new LocalFileRequestError(
        "native_error",
        "Open error: PRIVATE (os error 13)",
        "unknown",
      ),
      true,
    ],
    [
      new LocalFileRequestError(
        "native_error",
        "Open error: permission denied (os error 13)",
        "filesystem",
      ),
      true,
    ],
    [new Error("Open error: PRIVATE (os error 13)"), true],
  ])(
    "keeps native filesystem fields outside unrelated failure scopes",
    async (error, local) => {
      const { store } = failingStore(error, local, ownerRunId);
      const { manager, session } = await fixture(store.save, undefined, store);
      await manager.checkpoint(session);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info.mock.calls[0][1]).not.toHaveProperty(
        "native_filesystem_diagnostic_version",
      );
      expect(info.mock.calls[0][1]).not.toHaveProperty(
        "checkpoint_owner_diagnostic_version",
      );
    },
  );

  it.each([
    ...[
      [-1, "sentinel_minus_one"],
      [-9, "negative_integer"],
      [1_000_000, "out_of_range"],
      [NaN, "non_integer"],
      ["PRIVATE_EXIT_CODE", "non_numeric"],
    ].map(([exitCode, shape]) => [
      Object.defineProperty(
        new PersistenceError(
          "Private terminal artifact operation failed",
          "unknown",
        ),
        "exitCode",
        { value: exitCode },
      ),
      {
        failure_category: "unknown",
        checkpoint_failure_origin: "other_error",
        command_stage: "private_artifact",
        command_exit_code: "other",
        command_exit_code_shape: shape,
      },
    ]),
    [
      Object.defineProperty(
        new PersistenceError(
          "Private terminal artifact operation failed",
          "unknown",
          1,
        ),
        "privateArtifactWritePhase",
        { value: "append" },
      ),
      {
        failure_category: "unknown",
        command_stage: "private_artifact",
        command_exit_code: 1,
        private_artifact_write_phase: "append",
      },
    ],
    [
      persistenceCommandError("Failed to write file", {
        exitCode: 17,
        stderr: "PRIVATE_STDERR",
      }),
      {
        failure_category: "unknown",
        checkpoint_failure_origin: "other_error",
        command_stage: "write_file",
        command_exit_code: 17,
      },
    ],
    [
      persistenceCommandError("Failed to decode file", { exitCode: 1 }),
      {
        failure_category: "unknown",
        checkpoint_failure_origin: "other_error",
        command_stage: "decode_file",
        command_exit_code: 1,
      },
    ],
    [
      new LocalFileRequestError("timeout", "PRIVATE_TIMEOUT"),
      {
        failure_category: "timeout",
        checkpoint_failure_origin: "local_file_request",
        command_stage: "none",
        command_exit_code: "none",
      },
    ],
  ])(
    "retains finite failed-write context on the existing session diagnostic",
    async (error, expected) => {
      const { store } = failingStore(error);
      const { manager, session } = await fixture(store.save, undefined, store);
      for (let i = 0; i < 3; i++) await manager.checkpoint(session);
      expect(session.recordPersistenceFailed).toBe(true);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledWith(
        "terminal_record_checkpoint_unconfirmed",
        expect.objectContaining({
          reason: "save_unacknowledged",
          terminal_session_id: session.sessionId,
          checkpoint_backend: "cloud",
          checkpoint_transport: "native_file",
          file_failure: "none",
          ...expected,
        }),
      );
      expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE_");
    },
  );

  /** The adapter sets changeUnconfirmed once a change's publication starts. */
  const localFileError = (
    failure: LocalFileRequestError["failure"],
    changeUnconfirmed: unknown,
  ) =>
    Object.assign(new LocalFileRequestError(failure, "PRIVATE timed out"), {
      changeUnconfirmed,
    });

  it.each([
    ["timeout", false, "request_before_publication"],
    ["timeout", true, "request_publication_started"],
    ["readiness_timeout", false, "readiness_before_publication"],
    ["readiness_timeout", true, "readiness_publication_started"],
  ] as const)(
    "separates a local %s with publication started=%s on the existing warning",
    async (failure, started, phase) => {
      const { store, write } = failingStore(
        localFileError(failure, started),
        true,
      );
      const { manager, session } = await fixture(store.save, undefined, store);
      await manager.checkpoint(session);
      expect(session.recordPersistenceFailed).toBe(true);
      expect(write).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledWith(
        "terminal_record_checkpoint_unconfirmed",
        expect.objectContaining({
          reason: "save_unacknowledged",
          failure_category: "timeout",
          checkpoint_failure_origin: "local_file_request",
          checkpoint_backend: "local",
          checkpoint_transport: "native_file",
          local_file_timeout_phase_v1: phase,
        }),
      );
      expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE");
    },
  );

  it.each([
    ["cloud backend", localFileError("timeout", true), false],
    ["other local failure", localFileError("dispatch_error", true), true],
    ["malformed marker", localFileError("timeout", "PRIVATE_MARKER"), true],
    [
      "untyped lookalike",
      Object.assign(new Error("PRIVATE timed out"), {
        failure: "timeout",
        changeUnconfirmed: true,
      }),
      true,
    ],
    [
      "chunked write",
      new IncompleteFileWriteError(0, 2, "write", {
        cause: localFileError("timeout", true),
      }),
      true,
    ],
  ])("omits the local timeout phase for a %s", async (_case, error, local) => {
    const { store, write } = failingStore(error, local);
    const { manager, session } = await fixture(store.save, undefined, store);
    await manager.checkpoint(session);
    expect(session.recordPersistenceFailed).toBe(true);
    expect(write).toHaveBeenCalledTimes(1);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0][1]).toHaveProperty("failure_category");
    expect(info.mock.calls[0][1]).not.toHaveProperty(
      "local_file_timeout_phase_v1",
    );
    expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE");
  });

  it("omits an inapplicable or unreadable final wait but keeps the timeout phase", async () => {
    const withWait = (
      failure: LocalFileRequestError["failure"],
      started: boolean,
      dispatchWait: unknown,
    ) => Object.assign(localFileError(failure, started), { dispatchWait });
    const getter = jest.fn(() => "result_after_ready");
    const accessor = Object.defineProperty(
      localFileError("timeout", true),
      "dispatchWait",
      { get: getter },
    );
    const throwing = new Proxy(localFileError("timeout", true), {
      getOwnPropertyDescriptor(target, property) {
        if (property === "dispatchWait") throw new Error("PRIVATE_TRAP");
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    });
    for (const [error, phase] of [
      [
        withWait("timeout", true, "PRIVATE_WAIT"),
        "request_publication_started",
      ],
      [accessor, "request_publication_started"],
      [throwing, "request_publication_started"],
      [
        withWait("timeout", false, "result_after_ready"),
        "request_before_publication",
      ],
      [
        withWait("readiness_timeout", true, "result_after_ready"),
        "readiness_publication_started",
      ],
      [withWait("dispatch_error", true, "result_after_ready"), undefined],
    ] as const) {
      info.mockClear();
      const { store } = failingStore(error, true);
      const { manager, session } = await fixture(store.save, undefined, store);
      await manager.checkpoint(session);
      expect(info).toHaveBeenCalledTimes(1);
      const fields = info.mock.calls[0][1];
      expect(fields?.local_file_timeout_phase_v1).toBe(phase);
      expect(fields).not.toHaveProperty("local_file_timeout_wait_v1");
      expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE");
    }
    expect(getter).not.toHaveBeenCalled();
  });

  it("omits an inapplicable or unreadable publish uncertainty but keeps the wait", async () => {
    const unacknowledged = (
      publishUncertainty?: unknown,
      dispatchWait = "publish_unacknowledged",
    ) =>
      Object.assign(localFileError("timeout", true), {
        dispatchWait,
        ...(publishUncertainty === undefined ? {} : { publishUncertainty }),
      });
    const getter = jest.fn(() => "http_5xx");
    const accessor = Object.defineProperty(
      unacknowledged(),
      "publishUncertainty",
      { get: getter },
    );
    const throwing = new Proxy(unacknowledged("http_5xx"), {
      getOwnPropertyDescriptor(target, property) {
        if (property === "publishUncertainty") throw new Error("PRIVATE_TRAP");
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    });
    for (const [error, wait] of [
      [unacknowledged(), "publish_unacknowledged"],
      [unacknowledged("PRIVATE_STAGE"), "publish_unacknowledged"],
      [accessor, "publish_unacknowledged"],
      [throwing, "publish_unacknowledged"],
      [unacknowledged("http_5xx", "result_after_ready"), "result_after_ready"],
    ] as const) {
      info.mockClear();
      const { store } = failingStore(error, true);
      const { manager, session } = await fixture(store.save, undefined, store);
      await manager.checkpoint(session);
      expect(info).toHaveBeenCalledTimes(1);
      const fields = info.mock.calls[0][1];
      expect(fields).toMatchObject({
        local_file_timeout_phase_v1: "request_publication_started",
        local_file_timeout_wait_v1: wait,
      });
      expect(fields).not.toHaveProperty("local_file_publish_uncertainty_v1");
      expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE");
    }
    expect(getter).not.toHaveBeenCalled();
  });

  const publishFailure = (fields: Record<string, unknown> = {}) =>
    Object.assign(localFileError("timeout", true), {
      dispatchWait: "publish_unacknowledged",
      publishUncertainty: "http_5xx",
      ...fields,
    });

  it("omits a missing, malformed or unreadable publish status but keeps the other fields", async () => {
    const getter = jest.fn(() => 503);
    const accessor = Object.defineProperty(
      publishFailure(),
      "publishHttpStatus",
      { get: getter },
    );
    const throwing = new Proxy(publishFailure({ publishHttpStatus: 503 }), {
      getOwnPropertyDescriptor(target, property) {
        if (property === "publishHttpStatus") throw new Error("PRIVATE_TRAP");
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    });
    for (const error of [
      publishFailure(),
      ...[499, 600, 503.5, NaN, "503", "PRIVATE_STATUS"].map(
        (publishHttpStatus) => publishFailure({ publishHttpStatus }),
      ),
      accessor,
      throwing,
    ]) {
      info.mockClear();
      const { store, write } = failingStore(error, true);
      const { manager, session } = await fixture(store.save, undefined, store);
      await manager.checkpoint(session);
      expect(write).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledTimes(1);
      const fields = info.mock.calls[0][1];
      expect(fields).toMatchObject({
        local_file_timeout_wait_v1: "publish_unacknowledged",
        local_file_publish_uncertainty_v1: "http_5xx",
        checkpoint_record_size_band_v1: "up_to_8_kib",
      });
      expect(fields).not.toHaveProperty("local_file_publish_http_status_v1");
      expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE");
    }
    expect(getter).not.toHaveBeenCalled();
  });

  it.each([
    ["another uncertainty", { publishUncertainty: "response_timeout" }],
    ["an unknown uncertainty", { publishUncertainty: "PRIVATE_STAGE" }],
    ["another wait", { dispatchWait: "result_after_ready" }],
    ["an unpublished change", { changeUnconfirmed: false }],
  ])(
    "omits the publish status and size band for %s",
    (_case, fields: Record<string, unknown>) => {
      const context = checkpointLocalFileTimeoutContext(
        publishFailure({ publishHttpStatus: 503, ...fields }),
        1,
      );
      expect(context).toHaveProperty("local_file_timeout_phase_v1");
      expect(context).not.toHaveProperty("local_file_publish_http_status_v1");
      expect(context).not.toHaveProperty("checkpoint_record_size_band_v1");
    },
  );

  it.each([
    [1, "up_to_8_kib"],
    [8 * 1024, "up_to_8_kib"],
    [8 * 1024 + 1, "over_8_to_32_kib"],
    [32 * 1024, "over_8_to_32_kib"],
    [32 * 1024 + 1, "over_32_to_128_kib"],
    [128 * 1024, "over_32_to_128_kib"],
    [128 * 1024 + 1, "over_128_kib"],
    [undefined, undefined],
    [0, undefined],
    [-1, undefined],
    [1.5, undefined],
    [NaN, undefined],
    [Infinity, undefined],
  ])("reports %s record bytes only as the size band %s", (bytes, band) => {
    // Exact fields: the byte count itself must never be reported.
    expect(
      checkpointLocalFileTimeoutContext(
        publishFailure({ publishHttpStatus: 599 }),
        bytes,
      ),
    ).toStrictEqual({
      local_file_timeout_phase_v1: "request_publication_started",
      local_file_timeout_wait_v1: "publish_unacknowledged",
      local_file_publish_uncertainty_v1: "http_5xx",
      local_file_publish_http_status_v1: 599,
      ...(band && { checkpoint_record_size_band_v1: band }),
    });
  });

  it("keeps the existing timeout fields when the publication marker is unreadable", async () => {
    const getter = jest.fn(() => true);
    const accessor = Object.defineProperty(
      new LocalFileRequestError("timeout", "PRIVATE_TIMEOUT"),
      "changeUnconfirmed",
      { get: getter },
    );
    const throwing = new Proxy(localFileError("timeout", true), {
      getOwnPropertyDescriptor() {
        throw new Error("PRIVATE_TRAP");
      },
    });
    for (const error of [accessor, throwing]) {
      info.mockClear();
      const { store } = failingStore(error, true);
      const { manager, session } = await fixture(store.save, undefined, store);
      await manager.checkpoint(session);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info.mock.calls[0][1]).toMatchObject({
        failure_category: "timeout",
        checkpoint_failure_origin: "local_file_request",
      });
      expect(info.mock.calls[0][1]).not.toHaveProperty(
        "local_file_timeout_phase_v1",
      );
      expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE");
    }
    expect(getter).not.toHaveBeenCalled();
  });

  it("omits private or inapplicable phases without invoking diagnostic getters", () => {
    const error = new PersistenceError(
      "Private terminal artifact operation failed",
      "unknown",
      1,
    );
    const getter = jest.fn(() => "PRIVATE_PHASE");
    Object.defineProperty(error, "privateArtifactWritePhase", {
      get: getter,
      configurable: true,
    });
    expect(checkpointCommandContext(error)).not.toHaveProperty(
      "private_artifact_write_phase",
    );
    expect(getter).not.toHaveBeenCalled();
    const unreadablePhase = new Proxy(error, {
      getOwnPropertyDescriptor(target, property) {
        if (property === "privateArtifactWritePhase")
          throw new Error("PRIVATE_TRAP");
        return Reflect.getOwnPropertyDescriptor(target, property);
      },
    });
    expect(checkpointCommandContext(unreadablePhase)).toEqual({
      command_stage: "private_artifact",
      command_exit_code: 1,
      command_exit_code_shape: "exit_status",
    });
    Object.defineProperty(error, "privateArtifactWritePhase", {
      value: "PRIVATE_PHASE",
    });
    expect(JSON.stringify(checkpointCommandContext(error))).not.toContain(
      "PRIVATE_",
    );
    const unrelated = Object.assign(
      new PersistenceError("Failed to write file", "unknown", 1),
      { privateArtifactWritePhase: "prepare" },
    );
    expect(checkpointCommandContext(unrelated)).not.toHaveProperty(
      "private_artifact_write_phase",
    );
  });

  it("does not attribute another session's failure or retain it after successful recovery", async () => {
    const { store, write } = failingStore(
      persistenceCommandError("Failed to write file", { exitCode: 4 }),
    );
    const { manager, session } = await fixture(store.save, undefined, store);
    await manager.checkpoint(session);
    const report = (
      id: string,
      reason: "save_unacknowledged" | "wait_deadline" = "save_unacknowledged",
    ) =>
      store.reportCheckpointIssue({
        terminalSessionId: id,
        sessionKind: "command",
        reason,
      });
    info.mockClear();
    report("abcdef12");
    report(session.sessionId, "wait_deadline");
    for (const [, fields] of info.mock.calls)
      expect(fields).not.toHaveProperty("failure_category");
    write.mockResolvedValue(undefined);
    await manager.checkpoint(session);
    expect(session.recordPersistenceFailed).toBe(false);
    info.mockClear();
    report(session.sessionId);
    expect(info.mock.calls[0][1]).not.toHaveProperty("failure_category");
  });

  it("rejects private or malformed command details and never invokes optional error accessors", () => {
    const error = new PersistenceError("PRIVATE_MESSAGE", "unknown", 1000000);
    expect(checkpointCommandContext(error)).toEqual({
      command_stage: "other",
      command_exit_code: "other",
      command_exit_code_shape: "out_of_range",
    });
    const getter = jest.fn(() => {
      throw new Error("PRIVATE_GETTER");
    });
    Object.defineProperty(error, "message", { get: getter });
    Object.defineProperty(error, "exitCode", { get: getter });
    expect(checkpointCommandContext(error)).toEqual({
      command_stage: "other",
      command_exit_code: "none",
      command_exit_code_shape: "none",
    });
    expect(getter).not.toHaveBeenCalled();
  });

  it.each([
    [
      Object.assign(new Error("PRIVATE_PATH"), {
        name: "FileNotFoundError",
        statusCode: 404,
      }),
      "file_not_found",
      404,
    ],
    [
      Object.assign(new Error("PRIVATE_SANDBOX"), {
        name: "SandboxNotFoundError",
        statusCode: 404,
      }),
      "sandbox_not_found",
      404,
    ],
    [
      new Error("Expected to receive information about written file"),
      "empty_write_response",
      "none",
    ],
  ])(
    "retains the closed cloud SDK failure kind and HTTP status without private text",
    async (error, kind, status) => {
      const { store } = failingStore(error);
      const { manager, session } = await fixture(store.save, undefined, store);
      await manager.checkpoint(session);
      expect(session.recordPersistenceFailed).toBe(true);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledWith(
        "terminal_record_checkpoint_unconfirmed",
        expect.objectContaining({
          cloud_error_kind: kind,
          cloud_http_status: status,
        }),
      );
      expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE_");
    },
  );

  it("keeps malformed cloud metadata finite without evaluating error accessors", () => {
    const error = Object.assign(new Error("PRIVATE_MESSAGE"), {
      name: "PRIVATE_ERROR_KIND",
      statusCode: "PRIVATE_STATUS",
    });
    expect(checkpointCloudErrorContext(error)).toEqual({
      cloud_error_kind: "other_error",
      cloud_http_status: "other",
    });
    const getter = jest.fn(() => {
      throw new Error("PRIVATE_GETTER");
    });
    for (const key of ["name", "message", "statusCode"])
      Object.defineProperty(error, key, { get: getter });
    expect(checkpointCloudErrorContext(error)).toEqual({
      cloud_error_kind: "other_error",
      cloud_http_status: "none",
    });
    expect(getter).not.toHaveBeenCalled();
    expect(
      checkpointCloudErrorContext({ name: "SandboxError", statusCode: 600 }),
    ).toEqual({
      cloud_error_kind: "sandbox_error",
      cloud_http_status: "other",
    });
  });

  it.each([
    ["TimeoutError", "dom_timeout"],
    ["AbortError", "dom_abort"],
    ["PRIVATE_NAME", "other_error"],
  ])("projects only the native DOM exception subtype (%s)", (name, kind) => {
    const error = new DOMException("PRIVATE_MESSAGE", name);
    const getter = jest.fn(() => {
      throw new Error("PRIVATE_GETTER");
    });
    Object.defineProperty(error, "name", { get: getter });
    Object.defineProperty(error, "message", { get: getter });
    expect(checkpointCloudErrorContext(error)).toEqual({
      cloud_error_kind: kind,
      cloud_http_status: "none",
    });
    expect(getter).not.toHaveBeenCalled();
    expect(JSON.stringify(checkpointCloudErrorContext(error))).not.toContain(
      "PRIVATE",
    );
  });

  it("does not trust a forged native DOM prototype", () => {
    expect(
      checkpointCloudErrorContext(Object.create(DOMException.prototype)),
    ).toEqual({
      cloud_error_kind: "unreadable_error",
      cloud_http_status: "none",
    });
  });

  it.each([
    [
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("PRIVATE_HOST"), { code: "ECONNRESET" }),
      }),
      "fetch_failed",
      "ECONNRESET",
    ],
    [new TypeError("PRIVATE_SDK_DETAIL"), "other_type_error", "none"],
    [
      Object.assign(new TypeError("PRIVATE_SDK_DETAIL"), {
        code: "PRIVATE_CODE",
      }),
      "other_type_error",
      "other",
    ],
  ])(
    "distinguishes cloud fetch failures on the existing capped diagnostic without exposing their causes",
    async (error, signal, code) => {
      const { store, write } = failingStore(error);
      const { manager, session } = await fixture(store.save, undefined, store);
      for (let i = 0; i < 3; i++) await manager.checkpoint(session);
      expect(session.recordPersistenceFailed).toBe(true);
      expect(write).toHaveBeenCalledTimes(3);
      expect(info).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenCalledWith(
        "terminal_record_checkpoint_unconfirmed",
        expect.objectContaining({
          checkpoint_backend: "cloud",
          checkpoint_failure_origin: "type_error",
          cloud_type_error_signal: signal,
          cloud_transport_code: code,
        }),
      );
      expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE_");
    },
  );

  it("reads only a direct transport code or the first cause, with root precedence", () => {
    const nested = new TypeError("fetch failed", {
      cause: new Error("PRIVATE_CAUSE", {
        cause: { code: "ECONNRESET" },
      }),
    });
    expect(checkpointCloudErrorContext(nested)).toMatchObject({
      cloud_type_error_signal: "fetch_failed",
      cloud_transport_code: "none",
    });
    Object.assign(nested, { code: "ETIMEDOUT" });
    expect(checkpointCloudErrorContext(nested)).toMatchObject({
      cloud_transport_code: "ETIMEDOUT",
    });
    // SDK HTTP errors retain their existing vocabulary; TypeError-only fields
    // must not imply network attribution for every cloud failure.
    expect(
      checkpointCloudErrorContext({ name: "TimeoutError", statusCode: 504 }),
    ).toEqual({ cloud_error_kind: "timeout", cloud_http_status: 504 });
  });

  it("does not invoke TypeError message/code/cause getters or expose proxy failures", () => {
    const getter = jest.fn(() => {
      throw new Error("PRIVATE_GETTER");
    });
    const error = new TypeError("PRIVATE_MESSAGE");
    Object.defineProperty(error, "message", { get: getter });
    Object.defineProperty(error, "code", { get: getter, configurable: true });
    expect(checkpointCloudErrorContext(error)).toMatchObject({
      cloud_type_error_signal: "unreadable",
      cloud_transport_code: "unreadable",
    });
    delete (error as unknown as { code?: unknown }).code;
    Object.defineProperty(error, "cause", { get: getter, configurable: true });
    expect(checkpointCloudErrorContext(error)).toMatchObject({
      cloud_transport_code: "unreadable",
    });
    expect(getter).not.toHaveBeenCalled();
    const reflect = jest.fn(() => {
      throw new Error("PRIVATE_PROXY");
    });
    Object.defineProperty(error, "cause", {
      value: new Proxy({}, { getOwnPropertyDescriptor: reflect }),
    });
    expect(checkpointCloudErrorContext(error)).toMatchObject({
      cloud_transport_code: "unreadable",
    });
    expect(reflect).toHaveBeenCalledTimes(1);
    expect(getter).not.toHaveBeenCalled();
    expect(JSON.stringify(checkpointCloudErrorContext(error))).not.toContain(
      "PRIVATE_",
    );
  });

  it("ignores inherited TypeError metadata without invoking it", () => {
    const getter = jest.fn(() => "ECONNRESET");
    const error = new TypeError("fetch failed");
    Object.setPrototypeOf(
      error,
      Object.create(TypeError.prototype, {
        code: { get: getter },
        cause: { get: getter },
      }),
    );
    expect(checkpointCloudErrorContext(error)).toMatchObject({
      cloud_type_error_signal: "fetch_failed",
      cloud_transport_code: "none",
    });
    expect(getter).not.toHaveBeenCalled();
  });

  it("does not attribute cloud SDK fields to a local transport failure", async () => {
    const { store } = failingStore(
      Object.assign(new Error("PRIVATE_MESSAGE"), {
        name: "FileNotFoundError",
        statusCode: 404,
      }),
      true,
    );
    const { manager, session } = await fixture(store.save, undefined, store);
    await manager.checkpoint(session);
    expect(session.recordPersistenceFailed).toBe(true);
    expect(info).toHaveBeenCalledTimes(1);
    const fields = info.mock.calls[0][1];
    expect(fields).toMatchObject({
      checkpoint_backend: "local",
      reason: "save_unacknowledged",
    });
    expect(fields).not.toHaveProperty("cloud_error_kind");
    expect(fields).not.toHaveProperty("cloud_http_status");
    expect(fields).not.toHaveProperty("cloud_type_error_signal");
    expect(fields).not.toHaveProperty("cloud_transport_code");
    expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE_");
  });

  it("keeps malformed record rejection best effort without retaining unrelated context", async () => {
    const { store } = failingStore(new Error("PRIVATE_FAILURE"));
    await expect(
      store.save(null as unknown as TerminalExecutionRecord),
    ).resolves.toBeNull();
    store.reportCheckpointIssue({
      terminalSessionId: "abcdef12",
      sessionKind: "command",
      reason: "save_unacknowledged",
    });
    expect(info.mock.calls[0][1]).not.toHaveProperty("failure_category");
    expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE_");
  });

  it("distinguishes unacknowledged saves from thrown writes without leaking record content", async () => {
    const save = jest
      .fn<Promise<string | null>, [TerminalExecutionRecord]>()
      .mockResolvedValue(null);
    const { manager, session } = await fixture(save);
    await manager.checkpoint(session);
    expect(session.recordPersistenceFailed).toBe(true);
    save.mockRejectedValueOnce(new Error("PRIVATE_PROVIDER_ERROR"));
    await manager.checkpoint(session);
    expect(session.recordPersistenceFailed).toBe(true);
    expect(info.mock.calls).toEqual([
      [
        "terminal_record_checkpoint_unconfirmed",
        {
          terminal_scope_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
          terminal_session_id: session.sessionId,
          session_kind: "command",
          reason: "save_unacknowledged",
          diagnostic_version: 1,
          diagnostic_scope: "first_reason_per_terminal_session",
        },
      ],
      [
        "terminal_record_checkpoint_unconfirmed",
        {
          terminal_scope_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
          terminal_session_id: session.sessionId,
          session_kind: "command",
          reason: "checkpoint_threw",
          diagnostic_version: 1,
          diagnostic_scope: "first_reason_per_terminal_session",
        },
      ],
    ]);
    expect(JSON.stringify(info.mock.calls)).not.toContain("PRIVATE_");
  });

  it("bounds diagnostics by distinct reason across repeated polling and retries", async () => {
    const save = jest
      .fn<Promise<string | null>, [TerminalExecutionRecord]>()
      .mockResolvedValue(null);
    const { manager, session } = await fixture(save);
    for (let i = 0; i < 4; i++) await manager.checkpoint(session);
    for (let i = 0; i < 4; i++) {
      save.mockRejectedValueOnce(new Error("PRIVATE_PROVIDER_ERROR"));
      await manager.checkpoint(session);
    }
    let release!: (path: string | null) => void;
    save.mockImplementationOnce(
      () => new Promise((resolve) => (release = resolve)),
    );
    const writing = manager.checkpoint(session);
    await jest.advanceTimersByTimeAsync(2_100);
    await writing;
    for (let i = 0; i < 4; i++) {
      const polling = manager.checkpoint(session);
      await jest.advanceTimersByTimeAsync(2_100);
      await polling;
    }
    release(null);
    await jest.advanceTimersByTimeAsync(0);
    expect(info.mock.calls.map(([, fields]) => fields?.reason)).toEqual([
      "save_unacknowledged",
      "checkpoint_threw",
      "wait_deadline",
    ]);
  });

  it("reports a wait deadline while the original write continues and a stopped snapshot is coalesced", async () => {
    let release!: () => void;
    const firstWrite = new Promise<void>((resolve) => (release = resolve));
    const records: TerminalExecutionRecord[] = [];
    const save = jest.fn(async (record: TerminalExecutionRecord) => {
      records.push(record);
      if (records.length === 1) await firstWrite;
      return "/PRIVATE_RECEIPT";
    });
    const { manager, session, kill } = await fixture(save);
    const checkpoint = manager.checkpoint(session);
    const stopping = manager.close(session.chatId, session.sessionId);
    await jest.advanceTimersByTimeAsync(2_100);
    await Promise.all([checkpoint, stopping]);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(session.recordPersistenceFailed).not.toBe(true);
    expect(session).toMatchObject({ recordPersistenceStatus: "pending" });
    expect(info).toHaveBeenCalledWith(
      "terminal_record_checkpoint_unconfirmed",
      expect.objectContaining({ reason: "wait_deadline" }),
    );
    expect(info).toHaveBeenCalledTimes(1);
    release();
    await jest.advanceTimersByTimeAsync(0);
    expect(session.recordPersistenceFailed).toBe(false);
    expect(session).toMatchObject({ recordPersistenceStatus: "saved" });
    expect(records.map((record) => record.status)).toEqual([
      "running",
      "stopped",
    ]);
    expect(save).toHaveBeenCalledTimes(2);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("reports an unacknowledged save that arrives after its first wait deadline", async () => {
    let release!: (path: string | null) => void;
    const save = jest.fn(
      () => new Promise<string | null>((resolve) => (release = resolve)),
    );
    const { manager, session } = await fixture(save);
    const writing = manager.checkpoint(session);
    try {
      await jest.advanceTimersByTimeAsync(2_100);
      await writing;
      expect(session.recordPersistenceFailed).not.toBe(true);
      expect(session).toMatchObject({ recordPersistenceStatus: "pending" });
      expect(info.mock.calls.map(([, fields]) => fields?.reason)).toEqual([
        "wait_deadline",
      ]);
      release(null);
      await jest.advanceTimersByTimeAsync(0);
      expect(session.recordPersistenceFailed).toBe(true);
      expect(session).toMatchObject({ recordPersistenceStatus: "failed" });
      expect(info.mock.calls.map(([, fields]) => fields?.reason)).toEqual([
        "wait_deadline",
        "save_unacknowledged",
      ]);
    } finally {
      release(null);
      await jest.advanceTimersByTimeAsync(0);
      save.mockResolvedValue(null);
    }
  });

  it("preserves persistence results when the diagnostic sink throws", async () => {
    info.mockImplementation(() => {
      throw new Error("PRIVATE_SINK_ERROR");
    });
    const save = jest
      .fn<Promise<string | null>, [TerminalExecutionRecord]>()
      .mockResolvedValue(null);
    const { manager, session } = await fixture(save);
    await expect(manager.checkpoint(session)).resolves.toBeUndefined();
    expect(session.recordPersistenceFailed).toBe(true);
    expect(info).toHaveBeenCalledTimes(1);
    save.mockResolvedValue("/PRIVATE_RECEIPT");
    await expect(manager.checkpoint(session)).resolves.toBeUndefined();
    expect(session.recordPersistenceFailed).toBe(false);
    expect(info).toHaveBeenCalledTimes(1);
  });

  it("keeps successful and unchanged checkpoints quiet", async () => {
    const save = jest.fn(async () => "/PRIVATE_RECEIPT");
    const { manager, session } = await fixture(save);
    for (let i = 0; i < 4; i++) await manager.checkpoint(session);
    expect(session.recordPersistenceFailed).toBe(false);
    expect(save).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalled();
  });

  it("keeps the diagnostic budget separate for sessions in the same terminal scope", async () => {
    const manager = new PtySessionManager();
    const save = jest.fn(async () => null);
    const first = await fixture(save, manager);
    const second = await fixture(save, manager);
    await manager.checkpoint(first.session);
    await manager.checkpoint(second.session);
    expect(
      info.mock.calls.map(([, fields]) => fields?.terminal_session_id),
    ).toEqual([first.session.sessionId, second.session.sessionId]);
    expect(first.session.sessionId).not.toBe(second.session.sessionId);
    expect(
      new Set(
        info.mock.calls.map(([, fields]) => fields?.terminal_scope_fingerprint),
      ).size,
    ).toBe(1);
  });
});
