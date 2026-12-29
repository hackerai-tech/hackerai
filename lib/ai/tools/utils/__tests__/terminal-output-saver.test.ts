import { IncompleteFileWriteError } from "../incomplete-file-write";
import {
  LocalFileRequestError,
  markDesktopStopUnconfirmed,
  NativePathResolutionError,
} from "../local-sandbox-errors";
import {
  isDesktopTerminalWriteBlocked,
  persistenceCommandError,
} from "../persistence-failure";
import { createHash } from "node:crypto";
import { CommandExitError, NotEnoughSpaceError, SandboxError } from "e2b";
import { describe, expect, it, jest } from "@jest/globals";
import { phLogger } from "@/lib/posthog/server";
import {
  classifyTerminalOutputPersistenceFailure,
  FULL_OUTPUT_SAVE_FAILED_MESSAGE,
  MAX_SAVED_TERMINAL_OUTPUT_FILES,
  saveFullOutputToFile,
  saveTruncatedOutput,
} from "../terminal-output-saver";
import { stripAgentOnlyTerminalGuidance } from "@/app/components/tools/shell-tool-utils";

const MB = 1024 * 1024;
const CHAT_ID = "chat_123";
const CHAT_KEY = createHash("sha256")
  .update(CHAT_ID)
  .digest("hex")
  .slice(0, 16);

const createSandbox = ({
  sandboxKind,
  nativeFileRelay = false,
  statSizeBytes,
  listedFiles = [],
}: {
  sandboxKind?: "centrifugo";
  nativeFileRelay?: boolean;
  statSizeBytes?: number;
  listedFiles?: Array<{ name: string }>;
} = {}) => ({
  ...(sandboxKind ? { sandboxKind } : {}),
  ...(sandboxKind
    ? {
        supportsNativeFileRelay: () => nativeFileRelay,
        supportsCommandStdin: () => true,
        isWindows: () => false,
      }
    : {}),
  commands: {
    run: jest.fn(async () => ({
      stdout: "",
      stderr: "",
      exitCode: 0,
    })),
  },
  files: {
    ...(statSizeBytes !== undefined
      ? { stat: jest.fn(async () => ({ sizeBytes: statSizeBytes })) }
      : {}),
    write: jest.fn(async () => undefined),
    list: jest.fn(async () => listedFiles),
    remove: jest.fn(async () => undefined),
  },
});

/** The Computer panel explains the problem without instructing the Agent. */
const expectNoticeForUser = (message: string, reason: string) => {
  const saved = stripAgentOnlyTerminalGuidance(`${message}\ncommand output`);
  expect(saved).toMatch(
    /^\n\[Full terminal output could not be saved\. The output below is truncated\.\]\n/,
  );
  expect(saved).toContain(reason);
  expect(saved).toMatch(/\]\ncommand output$/);
  expect(saved).not.toMatch(/do not|ask the user|tell the user/i);
  const live = stripAgentOnlyTerminalGuidance(`command output${message}`);
  expect(`${live.slice("command output".length)}\ncommand output`).toBe(saved);
};

describe("saveFullOutputToFile", () => {
  it("delegates Windows directory setup to the file adapter", async () => {
    const sandbox = {
      ...createSandbox({ sandboxKind: "centrifugo" }),
      isWindows: () => true,
    };
    sandbox.commands.run.mockRejectedValue(new Error("POSIX mkdir is invalid"));
    expect(await saveFullOutputToFile(sandbox as any, "output")).not.toBeNull();
    expect(sandbox.files.write).toHaveBeenCalledTimes(1);
    expect(sandbox.commands.run).not.toHaveBeenCalled();
  });

  it.each(["saved", "recovered", "failed"] as const)(
    "emits one eligible save outcome for %s, with bounded client context",
    async (result) => {
      const sandbox = {
        ...createSandbox({ sandboxKind: "centrifugo", nativeFileRelay: true }),
        supportsCommandStdin: () => false,
        getConnectionInfo: () => ({
          isDesktop: true,
          name: "PRIVATE host",
          osInfo: { platform: "darwin", hostname: "PRIVATE hostname" },
          capabilities: {
            files: true,
            commandStdin: false,
            operationChannels: true,
          },
        }),
      };
      if (result !== "saved")
        sandbox.files.write.mockRejectedValueOnce(
          new LocalFileRequestError("dispatch_error", "PRIVATE error"),
        );
      if (result === "failed")
        sandbox.files.write.mockRejectedValue(
          new LocalFileRequestError("dispatch_error", "PRIVATE error"),
        );
      const event = jest.spyOn(phLogger, "event").mockImplementation(() => {});
      const info = jest.spyOn(console, "info").mockImplementation(() => {});
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      try {
        await saveFullOutputToFile(sandbox as any, "PRIVATE output");
        // The canonical result is the only PostHog event for every save.
        expect(event.mock.calls.map(([name]) => name)).toEqual([
          "terminal_output_persistence_result",
        ]);
        const outcomes = event.mock.calls;
        const consoleEvents = [...info.mock.calls, ...warn.mock.calls].map(
          ([line]) => JSON.parse(line as string),
        );
        if (result === "saved") expect(consoleEvents).toEqual([]);
        else {
          // Recovered and failed saves keep the structured console event
          // with the same metadata as the canonical result.
          expect(consoleEvents).toHaveLength(1);
          const { timestamp, level, event: name, ...fields } = consoleEvents[0];
          expect(name).toBe("terminal_output_persistence_failure");
          expect(level).toBe(result === "recovered" ? "info" : "warn");
          expect(typeof timestamp).toBe("string");
          expect(outcomes[0][1]).toEqual(fields);
        }
        expect(outcomes[0][1]).toMatchObject({
          result,
          client_surface: "desktop",
          client_platform: "darwin",
          native_file_relay: true,
          command_stdin: false,
        });
        if (result !== "saved")
          expect(outcomes[0][1]).toMatchObject({
            local_file_failure: "dispatch_error",
          });
        expect(JSON.stringify([event.mock.calls, consoleEvents])).not.toContain(
          "PRIVATE",
        );
      } finally {
        event.mockRestore();
        info.mockRestore();
        warn.mockRestore();
      }
    },
  );
  it("does not retry canceled native persistence or classify transport text as filesystem permission", async () => {
    expect(
      classifyTerminalOutputPersistenceFailure(
        new LocalFileRequestError(
          "dispatch_error",
          "PRIVATE permission denied",
        ),
      ),
    ).toBe("transport");
    const sandbox = createSandbox({
      sandboxKind: "centrifugo",
      nativeFileRelay: true,
    });
    sandbox.files.write.mockRejectedValue(
      new LocalFileRequestError("aborted", "PRIVATE canceled path"),
    );
    const event = jest.spyOn(phLogger, "event").mockImplementation(() => {});
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(
        await saveFullOutputToFile(sandbox as any, "PRIVATE output"),
      ).toBeNull();
      expect(sandbox.files.write).toHaveBeenCalledTimes(1);
      expect(event).toHaveBeenCalledWith(
        "terminal_output_persistence_result",
        expect.objectContaining({
          failure_category: "aborted",
          failure_stage: "write_output",
          retry_decision: "not_retryable",
        }),
      );
      expect(JSON.stringify(event.mock.calls)).not.toContain("PRIVATE");
    } finally {
      event.mockRestore();
      warn.mockRestore();
    }
  });

  it("reports the mkdir cause without leaking shell output or retrying an unusable root", async () => {
    const sandbox = createSandbox();
    sandbox.commands.run.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "mkdir: /private/customer-root: Read-only file system",
    });
    const warning = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(
        await saveFullOutputToFile(sandbox as any, "private-output"),
      ).toBeNull();
      const payload = JSON.parse(warning.mock.calls.at(-1)![0] as string);
      expect(payload).toMatchObject({
        failure_category: "read_only_filesystem",
        failure_stage: "ensure_directory",
        attempt_count: 1,
      });
      expect(JSON.stringify(payload)).not.toMatch(
        /customer-root|private-output/,
      );
      expect(sandbox.files.write).not.toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  it.each(["/Users/test/My Project", "C:\\Users\\test\\My Project"])(
    "writes and prunes native artifacts inside %s without shell setup",
    async (project) => {
      const sandbox = {
        ...createSandbox({
          sandboxKind: "centrifugo",
          nativeFileRelay: true,
          listedFiles: Array.from({ length: 12 }, (_, i) => ({
            name: `2026-10-${String(i + 1).padStart(2, "0")}.txt`,
          })),
        }),
        getWorkingDirectory: () => project,
        isWindows: () => project.startsWith("C:"),
      };
      const directory = `${project.replaceAll("\\", "/")}/.hackerai/terminal_full_output/chat-${CHAT_KEY}`;
      const savedPath = await saveFullOutputToFile(
        sandbox as any,
        "output",
        CHAT_ID,
      );
      expect(savedPath?.startsWith(`${directory}/`)).toBe(true);
      expect(sandbox.files.write).toHaveBeenCalledWith(savedPath, "output");
      expect(sandbox.files.list).toHaveBeenCalledWith(directory);
      expect(sandbox.files.remove.mock.calls).toEqual([
        [`${directory}/2026-10-02.txt`],
        [`${directory}/2026-10-01.txt`],
      ]);
      expect(sandbox.commands.run).not.toHaveBeenCalled();
    },
  );
  it("does not attempt a file write when directory creation exits unsuccessfully", async () => {
    const sandbox = createSandbox();
    sandbox.commands.run.mockResolvedValueOnce({
      stdout: "",
      stderr: "private stderr",
      exitCode: 1,
    });
    const eventSpy = jest.spyOn(phLogger, "event").mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        saveFullOutputToFile(sandbox as any, "data", CHAT_ID),
      ).resolves.toBeNull();
      expect(sandbox.files.write).not.toHaveBeenCalled();
      expect(eventSpy).toHaveBeenCalledWith(
        "terminal_output_persistence_result",
        expect.objectContaining({
          failure_stage: "ensure_directory",
          result: "failed",
        }),
      );
      expect(JSON.stringify(eventSpy.mock.calls)).not.toContain(
        "private stderr",
      );
    } finally {
      eventSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });
  it("stores cloud output in a chat-scoped directory", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-07-16T15:30:45.123Z"));
    const sandbox = createSandbox();

    const savedPath = await saveFullOutputToFile(
      sandbox as any,
      "full output",
      CHAT_ID,
    );

    expect(savedPath).toBe(
      `/home/user/terminal_full_output/chat-${CHAT_KEY}/2026-07-16_15-30-45_123Z_11b.txt`,
    );
    expect(sandbox.commands.run).toHaveBeenCalledWith(
      `mkdir -p /home/user/terminal_full_output/chat-${CHAT_KEY}`,
      { timeoutMs: 5000 },
    );
    expect(sandbox.files.write).toHaveBeenCalledWith(savedPath, "full output");
    jest.useRealTimers();
  });

  it("uses the local temporary directory for desktop and remote sandboxes", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-07-16T15:30:45.123Z"));
    const sandbox = createSandbox({ sandboxKind: "centrifugo" });

    const savedPath = await saveFullOutputToFile(
      sandbox as any,
      "full output",
      CHAT_ID,
    );

    expect(savedPath).toMatch(
      new RegExp(`^/tmp/terminal_full_output/chat-${CHAT_KEY}/`),
    );
    expect(sandbox.files.write).not.toHaveBeenCalled();
    expect(
      sandbox.commands.run.mock.calls.some(
        ([, options]) =>
          Buffer.isBuffer(options?.stdin) &&
          options.stdin.toString() === "full output",
      ),
    ).toBe(true);
    expect(
      sandbox.commands.run.mock.calls.map(([command]) => command).join("\n"),
    ).not.toContain("full output");
    jest.useRealTimers();
  });

  it.each([
    [undefined, "unsupported_client"],
    [false, "private_storage_unavailable"],
  ] as const)(
    "fails closed with capability %s and reports %s",
    async (commandStdin, category) => {
      const sandbox = {
        ...createSandbox({ sandboxKind: "centrifugo" }),
        getConnectionInfo: () => ({ capabilities: { commandStdin } }),
      };
      sandbox.supportsCommandStdin = () => false;
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      const eventSpy = jest
        .spyOn(phLogger, "event")
        .mockImplementation(() => {});
      try {
        await expect(
          saveFullOutputToFile(sandbox as any, "private output", CHAT_ID),
        ).resolves.toBeNull();
        expect(sandbox.files.write).not.toHaveBeenCalled();
        expect(sandbox.commands.run).not.toHaveBeenCalled();
        expect(eventSpy).toHaveBeenCalledWith(
          "terminal_output_persistence_result",
          expect.objectContaining({
            result: "failed",
            failure_category: category,
            retry_decision: "not_retryable",
            attempt_count: 1,
          }),
        );
      } finally {
        warnSpy.mockRestore();
        eventSpy.mockRestore();
      }
    },
  );

  it("retries one transient desktop relay failure and records recovery", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-07-16T15:30:45.123Z"));
    const sandbox = createSandbox({
      sandboxKind: "centrifugo",
      nativeFileRelay: true,
    });
    sandbox.files.write
      .mockRejectedValueOnce(new Error("Load failed"))
      .mockResolvedValueOnce(undefined);
    const infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});
    const eventSpy = jest.spyOn(phLogger, "event").mockImplementation(() => {});

    const savePromise = saveFullOutputToFile(
      sandbox as any,
      "full output",
      CHAT_ID,
      {
        service: "agent-long",
        environment: "prod",
        requestId: "run-1",
        triggerRunId: "run-1",
        chatId: CHAT_ID,
      },
    );
    await jest.advanceTimersByTimeAsync(250);

    await expect(savePromise).resolves.toContain(
      `/tmp/terminal_full_output/chat-${CHAT_KEY}/`,
    );
    expect(sandbox.files.write).toHaveBeenCalledTimes(2);
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('"result":"recovered"'),
    );
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('"failure_category":"transport"'),
    );
    expect(eventSpy).toHaveBeenCalledWith(
      "terminal_output_persistence_result",
      expect.objectContaining({
        provider: "desktop",
        attempt_count: 2,
        result: "recovered",
        failure_category: "transport",
        retry_decision: "retried",
      }),
    );

    infoSpy.mockRestore();
    eventSpy.mockRestore();
    jest.useRealTimers();
  });

  it("retries an unknown desktop relay failure once", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-07-16T15:30:45.123Z"));
    const sandbox = createSandbox({
      sandboxKind: "centrifugo",
      nativeFileRelay: true,
    });
    sandbox.files.write
      .mockRejectedValueOnce({ code: "unclassified_desktop_failure" })
      .mockResolvedValueOnce(undefined);
    const infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});

    const savePromise = saveFullOutputToFile(
      sandbox as any,
      "full output",
      CHAT_ID,
    );
    await jest.advanceTimersByTimeAsync(250);

    await expect(savePromise).resolves.toContain(
      `/tmp/terminal_full_output/chat-${CHAT_KEY}/`,
    );
    expect(sandbox.files.write).toHaveBeenCalledTimes(2);
    infoSpy.mockRestore();
    jest.useRealTimers();
  });

  it("only follows a native chunk failure's direct data cause for a Desktop stop", () => {
    const marked = markDesktopStopUnconfirmed(new Error("blocked"));
    const chunk = new IncompleteFileWriteError(0, 2, "write", {
      cause: marked,
    });
    expect(isDesktopTerminalWriteBlocked(chunk)).toBe(true);
    expect(
      isDesktopTerminalWriteBlocked(new Error("wrapped", { cause: marked })),
    ).toBe(false);
    expect(
      isDesktopTerminalWriteBlocked(
        new IncompleteFileWriteError(0, 2, "write", {
          cause: new Error("blocked"),
        }),
      ),
    ).toBe(false);
    const getter = jest.fn(() => marked);
    Object.defineProperty(chunk, "cause", { get: getter });
    expect(isDesktopTerminalWriteBlocked(chunk)).toBe(false);
    expect(getter).not.toHaveBeenCalled();
  });

  // HAC-311: the relay marks an error only from its own receipt of Desktop's
  // native stop-unconfirmed frame. A second save would hit the same blocked
  // setup command. Unmarked twins still retry.
  it.each([
    [
      "native path resolution",
      () =>
        new NativePathResolutionError("command_failed", {
          commandId: "0f8fad5b-d9cb-469f-a165-70867728950e",
          receiverMode: "desktop_isolated",
        }),
    ],
    [
      "shell persistence command",
      () =>
        persistenceCommandError("Failed to create directory", {
          exitCode: -1,
          stderr: "PRIVATE /Users/someone/project stderr",
        }),
    ],
  ] as const)(
    "skips the retry only for a %s failure marked stop-unconfirmed",
    async (_source, createError) => {
      jest.useFakeTimers();
      const event = jest.spyOn(phLogger, "event").mockImplementation(() => {});
      const info = jest.spyOn(console, "info").mockImplementation(() => {});
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      const save = async (error: Error) => {
        const sandbox = createSandbox({
          sandboxKind: "centrifugo",
          nativeFileRelay: true,
        });
        // A replayed write would succeed, exposing any false recovery.
        sandbox.files.write
          .mockRejectedValueOnce(error)
          .mockResolvedValueOnce(undefined);
        const terminalWriter = jest.fn(async () => undefined);
        const message = saveTruncatedOutput({
          handler: {
            wasTruncated: () => true,
            getFullOutput: () => "PRIVATE output",
            wasFullOutputCapped: () => false,
          } as any,
          sandbox: sandbox as any,
          terminalWriter,
          scopeId: CHAT_ID,
        });
        await jest.advanceTimersByTimeAsync(250);
        return { message: await message, writes: sandbox.files.write };
      };
      try {
        const control = createError();
        expect(classifyTerminalOutputPersistenceFailure(control)).toBe(
          "unknown",
        );
        const unmarked = await save(control);
        expect(unmarked.writes).toHaveBeenCalledTimes(2);
        expect(unmarked.message).not.toBe(FULL_OUTPUT_SAVE_FAILED_MESSAGE);
        expect(event.mock.calls.at(-1)?.[1]).toMatchObject({
          result: "recovered",
          retry_decision: "retried",
          attempt_count: 2,
        });
        expect(event.mock.calls.at(-1)?.[1]).not.toHaveProperty(
          "desktop_stop_unconfirmed",
        );

        event.mockClear();
        info.mockClear();
        warn.mockClear();
        const marked = await save(markDesktopStopUnconfirmed(createError()));
        expect(marked.writes).toHaveBeenCalledTimes(1);
        expect(marked.message).toBe(FULL_OUTPUT_SAVE_FAILED_MESSAGE);
        expect(event.mock.calls).toHaveLength(1);
        const [name, fields] = event.mock.calls[0];
        expect(name).toBe("terminal_output_persistence_result");
        expect(fields).toMatchObject({
          provider: "desktop",
          result: "failed",
          failure_category: "unknown",
          retry_decision: "not_retryable",
          attempt_count: 1,
          desktop_stop_unconfirmed: true,
        });
        expect(info).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledTimes(1);
        const logged = JSON.parse(warn.mock.calls[0][0] as string);
        expect(logged).toMatchObject({ desktop_stop_unconfirmed: true });
        expect(logged).not.toHaveProperty("desktop_output_write_origin_v1");
        expect(JSON.stringify([event.mock.calls, logged])).not.toMatch(
          /PRIVATE|someone|0f8fad5b/,
        );
      } finally {
        event.mockRestore();
        info.mockRestore();
        warn.mockRestore();
        jest.useRealTimers();
      }
    },
  );

  // Only a Desktop write that stays unknown after its retry carries the final
  // error's bounded origin; the first error and private text never leak.
  const nativeFilesystemError = () =>
    new LocalFileRequestError(
      "native_error",
      "PRIVATE native write",
      "filesystem",
    );
  const chunkedPathError = () =>
    new IncompleteFileWriteError(1, 3, "write", {
      cause: new NativePathResolutionError("command_failed", {
        commandId: "PRIVATE-command",
        receiverMode: "desktop_isolated",
      }),
    });
  it.each([
    [
      "a direct native_error",
      chunkedPathError,
      nativeFilesystemError,
      "unknown",
      {
        desktop_output_write_origin_v1: "local_file_request",
        desktop_output_chunked_v1: false,
        desktop_output_file_failure_v1: "filesystem",
      },
    ],
    [
      "a native_error with an invalid file failure",
      chunkedPathError,
      () =>
        new LocalFileRequestError(
          "native_error",
          "PRIVATE native write",
          "PRIVATE_failure" as any,
        ),
      "unknown",
      {
        desktop_output_write_origin_v1: "local_file_request",
        desktop_output_chunked_v1: false,
      },
    ],
    [
      "a chunk wrapper's own cause",
      nativeFilesystemError,
      chunkedPathError,
      "unknown",
      {
        desktop_output_write_origin_v1: "windows_path_command_failed",
        desktop_output_chunked_v1: true,
      },
    ],
    [
      "a chunked native refusal",
      chunkedPathError,
      () =>
        new IncompleteFileWriteError(0, 2, "write", {
          cause: nativeFilesystemError(),
        }),
      "unknown",
      {
        desktop_output_write_origin_v1: "local_file_request",
        desktop_output_chunked_v1: true,
        desktop_output_file_failure_v1: "filesystem",
      },
    ],
    [
      "an accessor in place of a chunk cause (omitted)",
      nativeFilesystemError,
      () =>
        Object.defineProperty(chunkedPathError(), "cause", {
          get: nativeFilesystemError,
        }),
      "unknown",
      {},
    ],
    [
      "a non-unknown retry failure (omitted)",
      chunkedPathError,
      () => new LocalFileRequestError("dispatch_error", "PRIVATE relay"),
      "transport",
      {},
    ],
    ["a recovered retry (omitted)", chunkedPathError, null, "unknown", {}],
  ] as const)(
    "bounds the final Desktop write origin for %s",
    async (_case, firstError, retryError, category, expected) => {
      jest.useFakeTimers();
      const sandbox = createSandbox({
        sandboxKind: "centrifugo",
        nativeFileRelay: true,
      });
      sandbox.files.write.mockRejectedValueOnce(firstError());
      if (retryError) sandbox.files.write.mockRejectedValueOnce(retryError());
      const event = jest.spyOn(phLogger, "event").mockImplementation(() => {});
      const info = jest.spyOn(console, "info").mockImplementation(() => {});
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      const desktopOutputFields = (fields: object) =>
        Object.fromEntries(
          Object.entries(fields).filter(([key]) =>
            key.startsWith("desktop_output_"),
          ),
        );
      try {
        const saved = saveFullOutputToFile(
          sandbox as any,
          "PRIVATE output",
          CHAT_ID,
        );
        await jest.advanceTimersByTimeAsync(250);
        const result = await saved;
        if (retryError) expect(result).toBeNull();
        else expect(result).not.toBeNull();
        expect(sandbox.files.write).toHaveBeenCalledTimes(2);
        expect(event.mock.calls).toHaveLength(1);
        const fields = event.mock.calls[0][1] as object;
        expect(fields).toMatchObject({
          provider: "desktop",
          result: retryError ? "failed" : "recovered",
          failure_category: category,
          failure_stage: "write_output",
          retry_decision: "retried",
          attempt_count: 2,
        });
        const logs = [...info.mock.calls, ...warn.mock.calls];
        expect(logs).toHaveLength(1);
        const logged = JSON.parse(logs[0][0] as string);
        expect(desktopOutputFields(fields)).toEqual(expected);
        expect(desktopOutputFields(logged)).toEqual(expected);
        expect(JSON.stringify([event.mock.calls, logged])).not.toContain(
          "PRIVATE",
        );
      } finally {
        event.mockRestore();
        info.mockRestore();
        warn.mockRestore();
        jest.useRealTimers();
      }
    },
  );

  it("classifies inactive desktop connections as relay unavailable", () => {
    expect(
      classifyTerminalOutputPersistenceFailure({
        reason: "connection_inactive",
      }),
    ).toBe("relay_unavailable");
  });

  it("does not repeat a completed desktop relay timeout", async () => {
    const sandbox = createSandbox({
      sandboxKind: "centrifugo",
      nativeFileRelay: true,
    });
    sandbox.files.write.mockRejectedValueOnce(
      new Error(
        "Desktop file request timed out after 120000ms path=/private/user/evidence.txt",
      ),
    );
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const eventSpy = jest.spyOn(phLogger, "event").mockImplementation(() => {});

    await expect(
      saveFullOutputToFile(sandbox as any, "private command output", CHAT_ID, {
        service: "chat-handler",
        environment: "production",
        requestId: "request-1",
        chatId: CHAT_ID,
      }),
    ).resolves.toBeNull();

    expect(sandbox.files.write).toHaveBeenCalledTimes(1);
    const payload = String(warnSpy.mock.calls[0]?.[0]);
    expect(payload).toContain('"failure_category":"timeout"');
    expect(payload).toContain('"retry_decision":"skipped_timeout"');
    expect(payload).not.toContain("private command output");
    expect(payload).not.toContain("/private/user/evidence.txt");
    expect(eventSpy).toHaveBeenCalledWith(
      "terminal_output_persistence_result",
      expect.objectContaining({
        provider: "desktop",
        attempt_count: 1,
        result: "failed",
        failure_category: "timeout",
        retry_decision: "skipped_timeout",
      }),
    );

    warnSpy.mockRestore();
    eventSpy.mockRestore();
  });

  it.each(["size_mismatch", "probe_failed"] as const)(
    "does not replay an uncertain write after %s",
    async (verification) => {
      const sandbox = createSandbox({
        sandboxKind: "centrifugo",
        nativeFileRelay: true,
        statSizeBytes: 1,
      });
      sandbox.files.write.mockRejectedValueOnce(
        new LocalFileRequestError("timeout", "PRIVATE output path"),
      );
      if (verification === "probe_failed")
        (sandbox.files.stat as jest.Mock<any>).mockRejectedValueOnce(
          new LocalFileRequestError("relay_unsubscribed", "PRIVATE host"),
        );
      const event = jest.spyOn(phLogger, "event").mockImplementation(() => {});
      try {
        expect(await saveFullOutputToFile(sandbox as any, "output")).toBeNull();
        expect(sandbox.files.write).toHaveBeenCalledTimes(1);
        expect(
          event.mock.calls.filter(
            ([name]) => name === "terminal_output_persistence_result",
          ),
        ).toHaveLength(1);
        expect(event).toHaveBeenCalledWith(
          "terminal_output_persistence_result",
          expect.objectContaining({
            result: "failed",
            timeout_verification: verification,
            ...(verification === "probe_failed"
              ? { verification_failure_category: "relay_unavailable" }
              : {}),
          }),
        );
        expect(JSON.stringify(event.mock.calls)).not.toContain("PRIVATE");
      } finally {
        event.mockRestore();
      }
    },
  );

  it("accepts a completed desktop write whose timeout only lost the ack", async () => {
    const output = "full output";
    const sandbox = createSandbox({
      sandboxKind: "centrifugo",
      nativeFileRelay: true,
      statSizeBytes: Buffer.byteLength(output),
    });
    sandbox.files.write.mockRejectedValueOnce(
      new Error("Desktop file request timed out after 120000ms"),
    );
    const infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});

    await expect(
      saveFullOutputToFile(sandbox as any, output, CHAT_ID),
    ).resolves.toContain(`/tmp/terminal_full_output/chat-${CHAT_KEY}/`);

    expect(sandbox.files.write).toHaveBeenCalledTimes(1);
    expect((sandbox.files as any).stat).toHaveBeenCalledTimes(1);
    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringContaining('"retry_decision":"verified_after_timeout"'),
    );

    infoSpy.mockRestore();
  });

  it("uses an unscoped directory when no chat identifier is available", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-07-16T15:30:45.123Z"));
    const sandbox = createSandbox();

    const savedPath = await saveFullOutputToFile(sandbox as any, "full output");

    expect(savedPath).toBe(
      "/home/user/terminal_full_output/chat-unscoped/2026-07-16_15-30-45_123Z_11b.txt",
    );
    expect(sandbox.commands.run).toHaveBeenCalledWith(
      "mkdir -p /home/user/terminal_full_output/chat-unscoped",
      { timeoutMs: 5000 },
    );
    jest.useRealTimers();
  });

  it.each([
    [
      "a generic write permission failure",
      (sandbox: ReturnType<typeof createSandbox>) =>
        sandbox.files.write.mockRejectedValueOnce(
          new Error("Permission denied"),
        ),
      1,
      "",
    ],
    [
      "an E2B mkdir permission exit",
      (sandbox: ReturnType<typeof createSandbox>) =>
        sandbox.commands.run.mockRejectedValueOnce(
          new CommandExitError({
            exitCode: 1,
            error: "exit status 1",
            stdout: "",
            stderr:
              "mkdir: cannot create directory 'PRIVATE': Permission denied",
          }),
        ),
      0,
      "\n[Cloud workspace permissions blocked creation of the output folder. Tell the user. Do not change permissions or ownership to work around this.]",
    ],
    [
      "an opaque E2B NotEnoughSpaceError write",
      (sandbox: ReturnType<typeof createSandbox>) =>
        sandbox.files.write.mockRejectedValueOnce(
          new NotEnoughSpaceError("PRIVATE opaque envd body"),
        ),
      1,
      "\n[The Cloud workspace is out of storage space. Tell the user before attempting more writes. Do not delete files without their permission.]",
    ],
  ] as const)(
    "tells the agent when truncated output could not be persisted after %s",
    async (_source, arrange, writeCalls, guidance) => {
      const sandbox = createSandbox();
      arrange(sandbox);
      const terminalWriter = jest.fn(async () => undefined);
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      const handler = {
        wasTruncated: () => true,
        getFullOutput: () => "full output",
        wasFullOutputCapped: () => false,
      };

      try {
        const message = await saveTruncatedOutput({
          handler: handler as any,
          sandbox: sandbox as any,
          terminalWriter,
          scopeId: CHAT_ID,
        });
        expect(message).toBe(FULL_OUTPUT_SAVE_FAILED_MESSAGE + guidance);
        expectNoticeForUser(message, guidance.split(" Tell the user")[0]);
        expect(terminalWriter.mock.calls).toEqual([[message]]);
        expect(message).not.toMatch(/PRIVATE|exit status|envd|cannot create/);
        expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
        expect(sandbox.files.write).toHaveBeenCalledTimes(writeCalls);
        expect(sandbox.files.list).not.toHaveBeenCalled();
        expect(sandbox.files.remove).not.toHaveBeenCalled();
      } finally {
        warnSpy.mockRestore();
      }
      expect(FULL_OUTPUT_SAVE_FAILED_MESSAGE).toContain(
        "Do not rerun the original command unchanged",
      );
      expect(FULL_OUTPUT_SAVE_FAILED_MESSAGE).toContain(
        "use a safe, read-only follow-up",
      );
    },
  );

  it.each([
    [true, undefined],
    [false, undefined],
    [true, false],
    [false, false],
  ])(
    "explains unavailable private storage (Desktop=%s, commandStdin=%s) without unsafe fallback",
    async (isDesktop, commandStdin) => {
      const sandbox = {
        ...createSandbox({ sandboxKind: "centrifugo" }),
        supportsCommandStdin: () => false,
        getConnectionInfo: () => ({
          isDesktop,
          capabilities: { commandStdin },
        }),
      };
      const terminalWriter = jest.fn(async () => undefined);
      const message = await saveTruncatedOutput({
        handler: {
          wasTruncated: () => true,
          getFullOutput: () => "full output",
        } as any,
        sandbox: sandbox as any,
        terminalWriter,
      });
      expect(message).toContain(
        commandStdin === false
          ? "startup storage diagnostics"
          : isDesktop
            ? "restart or update the Desktop app"
            : "private-storage startup error",
      );
      if (commandStdin === false) {
        expect(message).not.toMatch(/up-to-date|update/);
        expect(message).toContain(
          "resolve the reported ownership or filesystem problem",
        );
      }
      expect(message).toContain("Do not rerun the original command unchanged");
      expectNoticeForUser(
        message,
        commandStdin === false
          ? "then restart and reconnect the client.]"
          : isDesktop
            ? "Restart or update the Desktop app and reconnect this computer.]"
            : "Reconnect an up-to-date local client; if it persists, check the local client's private-storage startup error.]",
      );
      expect(terminalWriter).toHaveBeenCalledWith(message);
      expect(sandbox.commands.run).not.toHaveBeenCalled();
      expect(sandbox.files.write).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      label: "the oldest files beyond the count limit",
      sizes: Array.from(
        { length: MAX_SAVED_TERMINAL_OUTPUT_FILES + 2 },
        () => 10,
      ),
      removed: [101, 102],
    },
    {
      label: "everything older once the size limit is reached",
      // 20 + 20 MB fit, 15 MB does not, and the small older one goes with it.
      sizes: [20 * MB, 20 * MB, 15 * MB, 10],
      removed: [3, 4],
    },
    {
      label: "nothing newer than a single file over the size limit",
      sizes: [60 * MB, 10],
      removed: [2],
    },
    {
      label: "files saved before names carried a size, as before",
      sizes: Array.from({ length: 12 }, () => undefined),
      removed: [11, 12],
    },
  ])("removes $label", async ({ sizes, removed }) => {
    // Index 1 is the newest file. List them shuffled, as a directory can be.
    const names = sizes.map((size, index) => {
      const day = new Date(Date.UTC(2026, 6, 16) - index * 86_400_000);
      const stamp = `${day.toISOString().slice(0, 10)}_00-00-00_000Z`;
      return size === undefined ? `${stamp}.txt` : `${stamp}_${size}b.txt`;
    });
    const sandbox = createSandbox({
      listedFiles: names.toReversed().map((name) => ({ name })),
    });

    await saveFullOutputToFile(sandbox as any, "full output", CHAT_ID);

    expect(sandbox.files.remove.mock.calls).toEqual(
      removed.map((position) => [
        `/home/user/terminal_full_output/chat-${CHAT_KEY}/${names[position - 1]}`,
      ]),
    );
  });

  it("keeps the file it just saved when newer overlapping saves fill the size limit", async () => {
    const newer = [3, 2, 1].map(
      (day) => `2099-01-0${day}_00-00-00_000Z_${20 * MB}b.txt`,
    );
    const sandbox = createSandbox();
    const written = sandbox.files.write.mock.calls as unknown as string[][];
    sandbox.files.list.mockImplementation(async () =>
      [written[0][0].split("/").at(-1)!, ...newer].map((name) => ({ name })),
    );

    await saveFullOutputToFile(sandbox as any, "full output", CHAT_ID);

    expect(sandbox.files.remove.mock.calls).toEqual([
      [`/home/user/terminal_full_output/chat-${CHAT_KEY}/${newer[2]}`],
    ]);
  });

  it("still returns the saved path when retention cleanup fails", async () => {
    jest.useFakeTimers().setSystemTime(new Date("2026-07-16T15:30:45.123Z"));
    const sandbox = createSandbox();
    sandbox.files.list.mockRejectedValueOnce(new Error("relay unavailable"));
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    const savedPath = await saveFullOutputToFile(
      sandbox as any,
      "full output",
      CHAT_ID,
    );

    expect(savedPath).toContain(
      `/home/user/terminal_full_output/chat-${CHAT_KEY}/`,
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        '"event":"terminal_output_retention_prune_failed"',
      ),
    );

    warnSpy.mockRestore();
    jest.useRealTimers();
  });

  it("enables gzip upload with an abort signal for cloud outputs >= 1 KiB while keeping Desktop writes uncompressed", async () => {
    const largeOutput = "nmap scan line 10.0.0.1:443 open https\n".repeat(120);
    const cloudSandbox = createSandbox();
    const cloudSavedPath = await saveFullOutputToFile(
      cloudSandbox as any,
      largeOutput,
      CHAT_ID,
    );
    expect(cloudSavedPath).toContain(
      `/home/user/terminal_full_output/chat-${CHAT_KEY}/`,
    );
    expect(cloudSandbox.files.write).toHaveBeenCalledWith(
      cloudSavedPath,
      largeOutput,
      expect.objectContaining({
        gzip: true,
        signal: expect.any(AbortSignal),
      }),
    );

    const desktopSandbox = createSandbox({
      sandboxKind: "centrifugo",
      nativeFileRelay: true,
    });
    const desktopSavedPath = await saveFullOutputToFile(
      desktopSandbox as any,
      largeOutput,
      CHAT_ID,
    );
    expect(desktopSavedPath).not.toBeNull();
    expect(desktopSandbox.files.write).toHaveBeenCalledWith(
      desktopSavedPath,
      largeOutput,
    );
  });

  it("does not double-write a cloud gzip save after a non-encoding failure like ENOSPC", async () => {
    const largeOutput = "line\n".repeat(400);
    const cloudSandbox = createSandbox();
    cloudSandbox.files.write.mockRejectedValueOnce(
      new Error("ENOSPC: no space left on device"),
    );
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const eventSpy = jest.spyOn(phLogger, "event").mockImplementation(() => {});
    try {
      await expect(
        saveFullOutputToFile(cloudSandbox as any, largeOutput, CHAT_ID),
      ).resolves.toBeNull();
      expect(cloudSandbox.files.write).toHaveBeenCalledTimes(1);
      expect(eventSpy).toHaveBeenCalledWith(
        "terminal_output_persistence_result",
        expect.objectContaining({
          provider: "e2b",
          result: "failed",
          failure_category: "no_space",
        }),
      );
    } finally {
      warnSpy.mockRestore();
      eventSpy.mockRestore();
    }
  });
});

describe("terminal output cloud write diagnostics", () => {
  const CLOUD_KEYS = [
    "cloud_error_kind",
    "cloud_http_status",
    "cloud_type_error_signal",
    "cloud_transport_code",
  ];
  const LARGE_OUTPUT = "PRIVATE output line\n".repeat(100);

  // Returns the PostHog result and the parsed console line for one save.
  const runSave = async (
    sandbox: ReturnType<typeof createSandbox>,
    output = LARGE_OUTPUT,
  ) => {
    jest.useFakeTimers();
    const event = jest.spyOn(phLogger, "event").mockImplementation(() => {});
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const saved = saveFullOutputToFile(sandbox as any, output, CHAT_ID);
      await jest.advanceTimersByTimeAsync(250);
      const result = await saved;
      expect(event).toHaveBeenCalledTimes(1);
      expect(event.mock.calls[0][0]).toBe("terminal_output_persistence_result");
      const logs = [...info.mock.calls, ...warn.mock.calls].map(([line]) =>
        JSON.parse(line as string),
      );
      expect(JSON.stringify([event.mock.calls, logs])).not.toMatch(
        /PRIVATE|10\.0\.0\.5/,
      );
      return {
        result,
        fields: event.mock.calls[0][1] as Record<string, unknown>,
        log: logs[0],
      };
    } finally {
      event.mockRestore();
      info.mockRestore();
      warn.mockRestore();
      jest.useRealTimers();
    }
  };

  const expectNoCloudFields = (...records: Array<Record<string, unknown>>) => {
    for (const record of records)
      for (const key of CLOUD_KEYS) expect(record).not.toHaveProperty(key);
  };

  it.each([
    [
      "fetch transport",
      () =>
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("PRIVATE connect 10.0.0.5:49983"), {
            code: "ECONNRESET",
            host: "PRIVATE.e2b.app",
            cause: { code: "PRIVATE_DEEP" },
          }),
        }),
      {
        cloud_error_kind: "other_error",
        cloud_http_status: "none",
        cloud_type_error_signal: "fetch_failed",
        cloud_transport_code: "ECONNRESET",
      },
    ],
    [
      "SDK",
      () =>
        Object.assign(new SandboxError("502: PRIVATE upstream body"), {
          statusCode: 502,
        }),
      { cloud_error_kind: "sandbox_error", cloud_http_status: 502 },
    ],
  ] as const)(
    "adds cloud context to an unknown %s failure of a compressed E2B write",
    async (_source, createError, expected) => {
      const sandbox = createSandbox();
      const error = createError();
      sandbox.files.write.mockRejectedValue(error);
      const { result, fields, log } = await runSave(sandbox);

      expect(result).toBeNull();
      expect(sandbox.files.write).toHaveBeenCalledTimes(1);
      expect(sandbox.files.write).toHaveBeenCalledWith(
        expect.any(String),
        LARGE_OUTPUT,
        expect.objectContaining({ gzip: true }),
      );
      const { timestamp, level, event: name, ...logged } = log;
      expect(name).toBe("terminal_output_persistence_failure");
      expect(logged).toEqual(fields);
      // Keep the cloud fields bounded on both sinks.
      expect(
        Object.fromEntries(
          CLOUD_KEYS.filter((key) => key in fields).map((key) => [
            key,
            fields[key],
          ]),
        ),
      ).toStrictEqual(expected);
      expect(fields).toMatchObject({
        provider: "e2b",
        sandbox_provider: "e2b",
        result: "failed",
        failure_category: "unknown",
        failure_stage: "write_output",
        retry_decision: "not_retryable",
        attempt_count: 1,
      });
    },
  );

  it("omits cloud context for an unknown E2B mkdir failure", async () => {
    const sandbox = createSandbox();
    sandbox.commands.run.mockResolvedValue({
      exitCode: 1,
      stdout: "",
      stderr: "PRIVATE opaque stderr",
    });
    const { fields, log } = await runSave(sandbox);
    expect(fields).toMatchObject({
      failure_category: "unknown",
      failure_stage: "ensure_directory",
    });
    expect(sandbox.files.write).not.toHaveBeenCalled();
    expectNoCloudFields(fields, log);
  });

  const DIRECTORY_KEYS = [
    "directory_error_kind_v1",
    "directory_exit_category_v1",
  ];

  // E2B rejects a nonzero foreground command with CommandExitError, whose
  // message is only the SDK's exit status. The stderr cause stays private.
  it.each([
    [
      "permission-denied command exit",
      () =>
        new CommandExitError({
          exitCode: 1,
          error: "exit status 1",
          stdout: "",
          stderr: "mkdir: cannot create directory 'PRIVATE': Permission denied",
        }),
      {
        directory_error_kind_v1: "command_exit",
        directory_exit_category_v1: "permission",
      },
    ],
    [
      "opaque command exit",
      () =>
        new CommandExitError({
          exitCode: 1,
          error: "exit status 1",
          stdout: "",
          stderr: "PRIVATE opaque stderr",
        }),
      {
        directory_error_kind_v1: "command_exit",
        directory_exit_category_v1: "unknown",
      },
    ],
    [
      "unreachable sandbox",
      () =>
        Object.assign(new Error("PRIVATE"), {
          name: "SandboxUnreachableError",
        }),
      { directory_error_kind_v1: "sandbox_unreachable" },
    ],
    [
      "sandbox stopped",
      () =>
        Object.assign(new Error("PRIVATE"), { name: "SandboxNotRunningError" }),
      { directory_error_kind_v1: "sandbox_not_running" },
    ],
    [
      "fetch failure",
      () => new TypeError("fetch failed"),
      { directory_error_kind_v1: "fetch_failed" },
    ],
    [
      "command with an accessor instead of data",
      () =>
        Object.assign(new Error("PRIVATE"), {
          name: "CommandExitError",
          result: {
            get stderr() {
              throw new Error("PRIVATE");
            },
          },
        }),
      { directory_error_kind_v1: "command_exit" },
    ],
    [
      "opaque SDK",
      () => new SandboxError("PRIVATE opaque envd body"),
      { directory_error_kind_v1: "sandbox_error" },
    ],
  ] as const)(
    "reports a bounded kind for an unknown rejected E2B mkdir %s failure",
    async (_source, createError, expected) => {
      const sandbox = createSandbox();
      sandbox.commands.run.mockRejectedValue(createError());
      const { result, fields, log } = await runSave(sandbox);

      expect(result).toBeNull();
      expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
      expect(sandbox.files.write).not.toHaveBeenCalled();
      const { timestamp, level, event: name, ...logged } = log;
      expect(name).toBe("terminal_output_persistence_failure");
      expect(level).toBe("warn");
      expect(typeof timestamp).toBe("string");
      expect(logged).toEqual(fields);
      expect(
        Object.fromEntries(
          DIRECTORY_KEYS.filter((key) => key in fields).map((key) => [
            key,
            fields[key],
          ]),
        ),
      ).toStrictEqual(expected);
      expectNoCloudFields(fields, log);
      // The exit category refines the diagnostic only, not the category.
      expect(fields).toMatchObject({
        provider: "e2b",
        sandbox_provider: "e2b",
        result: "failed",
        failure_category: "unknown",
        failure_stage: "ensure_directory",
        retry_decision: "not_retryable",
        attempt_count: 1,
      });
      expect(JSON.stringify([fields, log])).not.toMatch(
        /exit status|denied|cannot create|stderr|envd/i,
      );
    },
  );

  it.each([
    [
      "resolved nonzero mkdir",
      (sandbox: ReturnType<typeof createSandbox>) =>
        sandbox.commands.run.mockResolvedValue({
          exitCode: 1,
          stdout: "",
          stderr: "PRIVATE opaque stderr",
        }),
      { failure_category: "unknown", failure_stage: "ensure_directory" },
    ],
    [
      "classified rejected mkdir",
      (sandbox: ReturnType<typeof createSandbox>) =>
        sandbox.commands.run.mockRejectedValue(
          new CommandExitError({
            exitCode: 1,
            error: "PRIVATE Permission denied",
            stdout: "",
            stderr: "PRIVATE opaque stderr",
          }),
        ),
      { failure_category: "permission", failure_stage: "ensure_directory" },
    ],
    [
      "unknown write",
      (sandbox: ReturnType<typeof createSandbox>) =>
        sandbox.files.write.mockRejectedValue(
          new SandboxError("PRIVATE opaque envd body"),
        ),
      { failure_category: "unknown", failure_stage: "write_output" },
    ],
  ] as const)(
    "omits the directory diagnostic for an E2B %s failure",
    async (_source, arrange, expected) => {
      const sandbox = createSandbox();
      arrange(sandbox);
      const { result, fields, log } = await runSave(sandbox);
      expect(result).toBeNull();
      expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
      expect(fields).toMatchObject({
        provider: "e2b",
        result: "failed",
        attempt_count: 1,
        ...expected,
      });
      expect(log).toMatchObject(expected);
      for (const record of [fields, log])
        for (const key of DIRECTORY_KEYS)
          expect(record).not.toHaveProperty(key);
    },
  );

  it.each([
    [
      "transport",
      Object.assign(new TypeError("fetch failed"), { code: "ECONNRESET" }),
    ],
    ["no_space", new Error("ENOSPC: no space left on device")],
  ])(
    "omits cloud context for a classified %s E2B write failure",
    async (category, error) => {
      const sandbox = createSandbox();
      sandbox.files.write.mockRejectedValue(error);
      const { fields, log } = await runSave(sandbox);
      expect(fields).toMatchObject({
        provider: "e2b",
        failure_category: category,
        failure_stage: "write_output",
      });
      expectNoCloudFields(fields, log);
    },
  );

  // E2B maps an envd 507 to NotEnoughSpaceError without setting statusCode,
  // and its message is only the opaque response body.
  it.each([
    ["as envd raises it", undefined, "none"],
    ["with an API status", 507, 507],
  ] as const)(
    "reports an opaque E2B NotEnoughSpaceError write %s as no_space with cloud context",
    async (_shape, statusCode, cloudStatus) => {
      const error = new NotEnoughSpaceError("PRIVATE opaque envd body");
      if (statusCode !== undefined) error.statusCode = statusCode;
      const sandbox = createSandbox();
      sandbox.files.write.mockRejectedValue(error);
      const { result, fields, log } = await runSave(sandbox);

      expect(result).toBeNull();
      expect(sandbox.files.write).toHaveBeenCalledTimes(1);
      const { timestamp, level, event: name, ...logged } = log;
      expect(name).toBe("terminal_output_persistence_failure");
      expect(level).toBe("warn");
      expect(typeof timestamp).toBe("string");
      expect(logged).toEqual(fields);
      expect(
        Object.fromEntries(
          CLOUD_KEYS.filter((key) => key in fields).map((key) => [
            key,
            fields[key],
          ]),
        ),
      ).toStrictEqual({
        cloud_error_kind: "no_space",
        cloud_http_status: cloudStatus,
      });
      expect(fields).toMatchObject({
        provider: "e2b",
        sandbox_provider: "e2b",
        result: "failed",
        failure_category: "no_space",
        failure_stage: "write_output",
        retry_decision: "not_retryable",
        attempt_count: 1,
      });
    },
  );

  it("keeps a near-match for the SDK disk-space signal unknown", async () => {
    const sandbox = createSandbox();
    sandbox.files.write.mockRejectedValue(
      Object.assign(new Error("PRIVATE opaque body"), {
        name: "NotEnoughSpaceErrorExtra",
      }),
    );
    const { fields, log } = await runSave(sandbox);
    expect(fields).toMatchObject({
      provider: "e2b",
      result: "failed",
      failure_category: "unknown",
      failure_stage: "write_output",
      retry_decision: "not_retryable",
      attempt_count: 1,
      cloud_error_kind: "other_error",
    });
    expect(log).toMatchObject({ failure_category: "unknown" });
  });

  it.each([
    ["Desktop", true],
    ["local", false],
  ])(
    "omits cloud context for an unknown %s write failure",
    async (_surface, nativeFileRelay) => {
      const sandbox = createSandbox({
        sandboxKind: "centrifugo",
        nativeFileRelay,
      });
      const error = new TypeError("fetch failed", {
        cause: { code: "ECONNRESET" },
      });
      sandbox.files.write.mockRejectedValue(error);
      sandbox.commands.run.mockRejectedValue(error);
      const { fields, log } = await runSave(sandbox);
      expect(fields).toMatchObject({
        provider: nativeFileRelay ? "desktop" : "centrifugo",
        result: "failed",
        failure_category: "unknown",
        failure_stage: "write_output",
      });
      expectNoCloudFields(fields, log);
    },
  );

  it("omits cloud context from a successful E2B save", async () => {
    const { result, fields, log } = await runSave(createSandbox());
    expect(result).not.toBeNull();
    expect(fields).toMatchObject({ provider: "e2b", result: "saved" });
    expect(log).toBeUndefined();
    expectNoCloudFields(fields);
  });
});

describe("classifyTerminalOutputPersistenceFailure", () => {
  it.each([
    ["Desktop file request timed out after 120000ms", "timeout"],
    ["Load failed", "transport"],
    [
      "Local sandbox connection is not subscribed to the file relay",
      "relay_unavailable",
    ],
    ["Direct file mutation path is outside its allowed root", "permission"],
    ["Path is outside the allowed project folder: /tmp/output", "permission"],
    ["ENOSPC: no space left on device", "no_space"],
    ["opaque failure", "unknown"],
  ])("classifies %s as %s", (message, category) => {
    expect(classifyTerminalOutputPersistenceFailure(new Error(message))).toBe(
      category,
    );
  });
});

it.each([
  ["bash: syntax error near unexpected token PRIVATE", "shell_syntax"],
  ["base64: command not found PRIVATE", "missing_utility"],
])(
  "classifies shell diagnostics without including content: %s",
  (message, category) => {
    expect(classifyTerminalOutputPersistenceFailure(new Error(message))).toBe(
      category,
    );
  },
);
