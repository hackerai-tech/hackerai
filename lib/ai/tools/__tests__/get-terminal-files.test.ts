jest.mock("../utils/sandbox-file-uploader", () => ({
  uploadSandboxFileToConvex: jest.fn(),
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: jest.fn() },
}));

jest.mock("@/lib/logger", () => ({ logger: { warn: jest.fn() } }));
// The real SDK error classes load a template builder with an unused ESM parser.
jest.mock("dockerfile-ast", () => ({}), { virtual: true });

import { logger } from "@/lib/logger";
import { createGetTerminalFiles } from "../get-terminal-files";
import { uploadSandboxFileToConvex } from "../utils/sandbox-file-uploader";
import type { ToolContext } from "@/types";
import { phLogger } from "@/lib/posthog/server";
import { STOP_UNCONFIRMED_MESSAGE } from "@/lib/analytics/desktop-invocation-rejection-diagnostics";
import {
  LocalCommandRelayUnsubscribedError,
  LocalFileRequestError,
  markDesktopStopUnconfirmed,
} from "../utils/local-sandbox-errors";
import { trackForegroundCommand } from "../utils/foreground-commands";
import { SandboxFileNotFoundError } from "../utils/sandbox-file-errors";
import { SandboxNotRunningError } from "../utils/e2b-errors";
import {
  CloudAcquisitionBudget,
  CloudAcquisitionBudgetExhaustedError,
  CloudAcquisitionTimeoutError,
} from "../utils/cloud-acquisition-budget";

const mockUploadSandboxFileToConvex =
  uploadSandboxFileToConvex as jest.MockedFunction<
    typeof uploadSandboxFileToConvex
  >;

function makeContext(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    sandboxManager: {
      getSandbox: jest.fn(async () => ({ sandbox: { id: "sandbox-1" } })),
      setSandbox: jest.fn(),
      getSandboxType: jest.fn(),
      getSandboxInfo: jest.fn(() => null),
      getEffectivePreference: jest.fn(() => "e2b"),
      recordHealthFailure: jest.fn(() => false),
      resetHealthFailures: jest.fn(),
      isSandboxUnavailable: jest.fn(() => false),
    },
    backgroundProcessTracker: {
      hasActiveProcessesForFiles: jest.fn(async () => ({
        active: false,
        processes: [],
      })),
    },
    fileAccumulator: {
      add: jest.fn(),
      getAll: jest.fn(() => []),
      clear: jest.fn(),
    },
    writer: { write: jest.fn() } as never,
    userLocation: {} as never,
    todoManager: {} as never,
    userID: "user-1",
    chatId: "chat-1",
    assistantMessageId: "assistant-1",
    ptySessionManager: { waitForLateSaves: async () => {} } as never,
    mode: "agent",
    modelName: "model-grok-4.6",
    subscription: "pro",
    isE2BSandbox: (() => true) as never,
    ...overrides,
  } as ToolContext;
}

async function runTool(
  tool: ReturnType<typeof createGetTerminalFiles>,
  input: Record<string, unknown>,
  abortSignal?: AbortSignal,
) {
  const execute = (
    tool as unknown as {
      execute: (i: unknown, o: unknown) => Promise<unknown>;
    }
  ).execute;
  return execute(input, {
    toolCallId: "call-1",
    abortSignal,
    messages: [],
  });
}

/** Only the last event's optional abort counts, so absence is checked too. */
function abortObservedFields() {
  const [, fields] = jest.mocked(phLogger.event).mock.calls.at(-1)!;
  return Object.fromEntries(
    Object.entries(fields!).filter(([key]) =>
      key.startsWith("abort_observed_"),
    ),
  );
}

describe("get_terminal_files", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each(["upload_url", "transfer", "file_registration"] as const)(
    "does not substitute a same-named Cloud file after a %s failure",
    async (phase) => {
      const context = makeContext();
      jest
        .mocked(context.sandboxManager.getSandboxInfo)
        .mockReturnValue({ type: "cloud" });
      mockUploadSandboxFileToConvex.mockImplementation(async (args) => {
        if (args.fullPath === "/home/user/report.txt") {
          args.onPhase?.(phase);
          throw new Error("The requested file could not be delivered");
        }
        return {
          fileId: "different-file" as never,
          url: "https://example.invalid/different-file",
          name: "report.txt",
          mediaType: "text/plain",
          sizeBytes: 5,
          tokens: 0,
        };
      });

      const result = await runTool(createGetTerminalFiles(context), {
        files: ["report.txt"],
      });
      expect(result).toMatchObject({
        files: [],
        deliveryReceipts: [],
        failedFiles: [{ path: "report.txt" }],
      });
      expect(context.fileAccumulator.add).not.toHaveBeenCalled();
      expect(
        mockUploadSandboxFileToConvex.mock.calls.map(([args]) => args.fullPath),
      ).toEqual(["/home/user/report.txt"]);
    },
  );

  it("retains the acquired Desktop type when manager state changes before a failed delivery", async () => {
    const context = makeContext();
    const desktop = {
      sandboxKind: "centrifugo",
      getConnectionInfo: () => ({
        isDesktop: true,
        name: "PRIVATE connection",
      }),
    };
    jest
      .mocked(context.sandboxManager.getSandbox)
      .mockResolvedValue({ sandbox: desktop } as never);
    jest
      .mocked(context.sandboxManager.getSandboxInfo)
      .mockReturnValue({ type: "cloud" });
    mockUploadSandboxFileToConvex.mockImplementation(async (args) => {
      args.onPhase?.("file_metadata");
      args.onNativeStatFailure?.("stat_failed");
      throw new Error("PRIVATE file failure");
    });

    const result = await runTool(createGetTerminalFiles(context), {
      files: ["/PRIVATE/file"],
    });
    expect(result).toMatchObject({
      files: [],
      failedFiles: [{ path: "/PRIVATE/file" }],
    });
    expect(mockUploadSandboxFileToConvex).toHaveBeenCalledWith(
      expect.objectContaining({ sandbox: desktop }),
    );
    const [, fields] = jest.mocked(phLogger.event).mock.calls.at(-1)!;
    expect(fields).toMatchObject({
      abort_signal_aborted: null,
      sandbox_type: "cloud",
      observed_sandbox_type_version: 1,
      observed_sandbox_types: ["desktop"],
      failed_file_count: 1,
      failure_phase_counts: { file_metadata: 1 },
    });
    expect(JSON.stringify(fields)).not.toContain("PRIVATE");
  });

  it("keeps a stored file successful when adapter observation throws", async () => {
    const context = makeContext();
    jest.mocked(context.sandboxManager.getSandbox).mockResolvedValue({
      sandbox: {
        sandboxKind: "centrifugo",
        getConnectionInfo: () => {
          throw new Error("PRIVATE identity failure");
        },
      },
    } as never);
    mockUploadSandboxFileToConvex.mockResolvedValue({
      fileId: "stored-file" as never,
      url: "https://files.example/private",
      tokens: 0,
      name: "private.txt",
      mediaType: "text/plain",
      sizeBytes: 1,
    });
    const result = await runTool(createGetTerminalFiles(context), {
      files: ["/private.txt"],
    });
    expect(result).toMatchObject({
      files: [{ path: "/private.txt" }],
      failedFiles: [],
    });
    expect(phLogger.event).toHaveBeenLastCalledWith(
      "agent_file_delivery_completed",
      expect.objectContaining({
        delivered_file_count: 1,
        observed_sandbox_types: [],
      }),
    );
    expect(
      JSON.stringify(jest.mocked(phLogger.event).mock.calls),
    ).not.toContain("PRIVATE");
  });

  it("observes the adapter reacquired after a foreground command finishes", async () => {
    const context = makeContext();
    const desktop = {
      sandboxKind: "centrifugo",
      getConnectionInfo: () => ({ isDesktop: true }),
    };
    const getSandbox = jest.mocked(context.sandboxManager.getSandbox);
    getSandbox
      .mockResolvedValueOnce({ sandbox: { id: "cloud" } } as never)
      .mockResolvedValueOnce({ sandbox: desktop } as never);
    mockUploadSandboxFileToConvex.mockResolvedValue({
      fileId: "stored-file" as never,
      url: "https://files.example/private",
      tokens: 0,
      name: "private.txt",
      mediaType: "text/plain",
      sizeBytes: 1,
    });
    let finish!: () => void;
    const command = trackForegroundCommand(
      context,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    try {
      const delivery = runTool(createGetTerminalFiles(context), {
        files: ["/private.txt"],
      });
      await getSandbox.mock.results[0].value;
      expect(mockUploadSandboxFileToConvex).not.toHaveBeenCalled();
      finish();
      expect(await delivery).toMatchObject({ failedFiles: [] });
      expect(mockUploadSandboxFileToConvex).toHaveBeenCalledWith(
        expect.objectContaining({ sandbox: desktop }),
      );
      expect(phLogger.event).toHaveBeenLastCalledWith(
        "agent_file_delivery_completed",
        expect.objectContaining({
          observed_sandbox_types: ["cloud", "desktop"],
        }),
      );
    } finally {
      finish();
      await command;
    }
  });

  it("counts final failed files by phase without counting recovered candidate paths", async () => {
    const privateMessage = "private-target-and-signed-upload-url";
    mockUploadSandboxFileToConvex.mockImplementation(async (args) => {
      if (args.fullPath === "/home/user/recovered.txt") {
        args.onNativeStatFailure?.("file_missing");
        args.onPhase?.("file_metadata");
        throw new SandboxFileNotFoundError(privateMessage);
      }
      if (args.fullPath.endsWith("missing.txt")) {
        args.onNativeStatFailure?.("file_missing");
        args.onPhase?.("file_metadata");
        throw new SandboxFileNotFoundError(privateMessage);
      }
      if (args.fullPath === "/failed-upload.txt") {
        args.onPhase?.("transfer");
        throw new Error(privateMessage);
      }
      return {
        fileId: "stored-file" as never,
        url: "https://files.example/private",
        tokens: 0,
        name: "recovered.txt",
        mediaType: "text/plain",
        sizeBytes: 1,
      };
    });
    const context = makeContext();
    jest
      .mocked(context.sandboxManager.getSandboxInfo)
      .mockReturnValue({ type: "cloud" });
    const result = await runTool(
      createGetTerminalFiles(context),
      { files: ["recovered.txt", "missing.txt", "/failed-upload.txt"] },
      new AbortController().signal,
    );

    expect(result).toMatchObject({
      files: [{ path: "recovered.txt" }],
      failedFiles: [{ path: "missing.txt" }, { path: "/failed-upload.txt" }],
    });
    expect(logger.warn).not.toHaveBeenCalled();
    const [, fields] = jest.mocked(phLogger.event).mock.calls.at(-1)!;
    expect(fields).toMatchObject({
      abort_signal_aborted: false,
      delivered_file_count: 1,
      failed_file_count: 2,
      file_delivery_diagnostic_version: 1,
      failure_phase_counts: { file_metadata: 1, transfer: 1 },
      metadata_failure_diagnostic_version: 1,
      metadata_failure_reason_counts: { native_file_missing: 1 },
      transfer_failure_diagnostic_version: 1,
      transfer_failure_reason_counts: { unknown: 1 },
    });
    expect(JSON.stringify(fields)).not.toMatch(
      /private-target|signed-upload|missing\.txt|failed-upload\.txt|recovered\.txt/,
    );
  });

  it("counts terminal transfer reasons once per requested entry and rejects private reason values", async () => {
    const privateText = "private-path-signed-url";
    mockUploadSandboxFileToConvex.mockImplementation(async (args) => {
      args.onPhase?.(
        args.fullPath.endsWith("metadata.txt") ? "file_metadata" : "transfer",
      );
      if (args.fullPath === "/home/user/recovered.txt") {
        throw new LocalFileRequestError("timeout", privateText);
      }
      if (args.fullPath === "recovered.txt") {
        return {
          fileId: "stored" as never,
          name: "recovered.txt",
          mediaType: "text/plain",
          sizeBytes: 1,
          url: "https://files.example/private",
          tokens: 0,
        };
      }
      if (args.fullPath.endsWith("invalid.txt")) {
        throw new LocalFileRequestError(privateText as never, privateText);
      }
      throw new LocalFileRequestError("readiness_timeout", privateText);
    });
    const context = makeContext();
    jest
      .mocked(context.sandboxManager.getSandboxInfo)
      .mockReturnValue({ type: "cloud" });
    const result = await runTool(createGetTerminalFiles(context), {
      files: ["recovered.txt", "timeout.txt", "invalid.txt", "metadata.txt"],
    });
    expect(result).toMatchObject({
      files: [],
      failedFiles: [
        { path: "recovered.txt" },
        { path: "timeout.txt" },
        { path: "invalid.txt" },
        { path: "metadata.txt" },
      ],
    });
    const [, fields] = jest.mocked(phLogger.event).mock.calls.at(-1)!;
    expect(fields).toMatchObject({
      delivered_file_count: 0,
      failed_file_count: 4,
      failure_phase_counts: { transfer: 3, file_metadata: 1 },
      transfer_failure_diagnostic_version: 1,
      transfer_failure_reason_counts: {
        timeout: 1,
        readiness_timeout: 1,
        unknown: 1,
      },
    });
    expect(JSON.stringify(fields)).not.toMatch(
      /private-path|signed-url|recovered\.txt|timeout\.txt|invalid\.txt|metadata\.txt/,
    );
  });

  it("counts only the final metadata reason and bounds invalid observer values", async () => {
    const context = makeContext();
    jest
      .mocked(context.sandboxManager.getSandboxInfo)
      .mockReturnValue({ type: "cloud" });
    mockUploadSandboxFileToConvex.mockImplementation(async (args) => {
      args.onPhase?.("file_metadata");
      const reason =
        args.fullPath === "/home/user/report.txt"
          ? "file_missing"
          : args.fullPath === "report.txt"
            ? "stat_failed"
            : "PRIVATE signed-url/path";
      (args.onNativeStatFailure as ((value: string) => void) | undefined)?.(
        reason,
      );
      if (reason === "file_missing")
        throw new SandboxFileNotFoundError("PRIVATE file");
      throw new Error("PRIVATE file error");
    });
    await runTool(createGetTerminalFiles(context), {
      files: ["report.txt", "/other.txt"],
    });
    const [, fields] = jest.mocked(phLogger.event).mock.calls.at(-1)!;
    expect(fields).toMatchObject({
      failed_file_count: 2,
      failure_phase_counts: { file_metadata: 2 },
      metadata_failure_diagnostic_version: 1,
      metadata_failure_reason_counts: {
        native_stat_failed: 1,
        unclassified: 1,
      },
    });
    expect(mockUploadSandboxFileToConvex).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(fields)).not.toMatch(
      /PRIVATE|report|other|signed-url|path/,
    );
  });

  it("classifies final Cloud metadata failures only from real error classes", async () => {
    const context = makeContext();
    jest
      .mocked(context.sandboxManager.getSandboxInfo)
      .mockReturnValue({ type: "cloud" });
    const spoof = (name: string) =>
      Object.assign(new Error(`${name}: PRIVATE /home/user/secret`), { name });
    mockUploadSandboxFileToConvex.mockImplementation(async (args) => {
      args.onPhase?.(
        args.fullPath === "/transfer.txt" ? "transfer" : "file_metadata",
      );
      switch (args.fullPath) {
        case "/home/user/stopped.txt":
        case "/home/user/recovered.txt":
        case "/missing.txt":
          throw new SandboxFileNotFoundError(`PRIVATE ${args.fullPath}`);
        case "stopped.txt":
        case "/transfer.txt":
          throw new SandboxNotRunningError(`PRIVATE ${args.fullPath}`);
        case "/spoofed-stopped.txt":
          throw spoof("SandboxNotRunningError");
        case "/spoofed-missing.txt":
          throw spoof("SandboxFileNotFoundError");
      }
      return {
        fileId: "stored" as never,
        url: "https://files.example/private",
        tokens: 0,
        name: "recovered.txt",
        mediaType: "text/plain",
        sizeBytes: 1,
      };
    });
    const result = await runTool(createGetTerminalFiles(context), {
      files: [
        "stopped.txt",
        "recovered.txt",
        "/missing.txt",
        "/spoofed-stopped.txt",
        "/spoofed-missing.txt",
        "/transfer.txt",
      ],
    });
    expect(result).toMatchObject({ files: [{ path: "recovered.txt" }] });
    const [, fields] = jest.mocked(phLogger.event).mock.calls.at(-1)!;
    expect(fields).toMatchObject({
      delivered_file_count: 1,
      failed_file_count: 5,
      failure_phase_counts: { file_metadata: 4, transfer: 1 },
      metadata_failure_diagnostic_version: 1,
    });
    // The missing first candidate of stopped.txt and recovered.txt add nothing.
    expect(fields?.metadata_failure_reason_counts).toEqual({
      cloud_sandbox_not_running: 1,
      cloud_file_missing: 1,
      unclassified: 2,
    });
    expect(JSON.stringify(fields)).not.toMatch(
      /PRIVATE|home\/user|secret|stopped|recovered|missing\.txt|spoofed|transfer\.txt/,
    );
  });

  it("keeps Desktop metadata failures out of the Cloud reasons", async () => {
    const context = makeContext();
    jest.mocked(context.sandboxManager.getSandbox).mockResolvedValue({
      sandbox: {
        sandboxKind: "centrifugo",
        getConnectionInfo: () => ({ isDesktop: true }),
      },
    } as never);
    jest
      .mocked(context.sandboxManager.getSandboxInfo)
      .mockReturnValue({ type: "desktop" });
    mockUploadSandboxFileToConvex.mockImplementation(async (args) => {
      args.onPhase?.("file_metadata");
      if (args.fullPath === "/native.txt") {
        args.onNativeStatFailure?.("file_missing");
      }
      if (args.fullPath === "/stopped.txt") {
        throw new SandboxNotRunningError("PRIVATE stopped");
      }
      throw new SandboxFileNotFoundError("PRIVATE missing");
    });
    await runTool(createGetTerminalFiles(context), {
      files: ["/native.txt", "/command.txt", "/stopped.txt"],
    });
    const [, fields] = jest.mocked(phLogger.event).mock.calls.at(-1)!;
    expect(fields?.metadata_failure_reason_counts).toEqual({
      native_file_missing: 1,
      unclassified: 2,
    });
  });

  it("counts typed Desktop stop refusals once per finally failed file", async () => {
    const context = makeContext();
    jest
      .mocked(context.sandboxManager.getSandboxInfo)
      .mockReturnValue({ type: "cloud" });
    const text = "PRIVATE stop unconfirmed";
    mockUploadSandboxFileToConvex.mockImplementation(async (args) => {
      const path = args.fullPath;
      args.onPhase?.(
        path.includes("metadata")
          ? "file_metadata"
          : path.includes("signing")
            ? "upload_url"
            : "transfer",
      );
      // A missing source is the only failure that tries another candidate.
      if (path.endsWith("twice.txt") || path === "/home/user/recovered.txt") {
        throw markDesktopStopUnconfirmed(new SandboxFileNotFoundError(text));
      }
      if (path.includes("marked-")) {
        throw markDesktopStopUnconfirmed(new Error(text));
      }
      if (path.includes("plain-")) throw new Error(text);
      return {
        fileId: "stored" as never,
        url: "https://files.example/private",
        tokens: 0,
        name: "stored.txt",
        mediaType: "text/plain",
        sizeBytes: 1,
      };
    });
    const result = (await runTool(createGetTerminalFiles(context), {
      files: [
        "/marked-metadata.txt",
        "/marked-transfer.txt",
        "twice.txt",
        "/marked-signing.txt",
        "/plain-metadata.txt",
        "/plain-transfer.txt",
        "recovered.txt",
        "/delivered.txt",
      ],
    })) as { result: string };
    const reason = `File not found or upload failed: ${text}`;
    expect(result).toMatchObject({
      files: [{ path: "recovered.txt" }, { path: "/delivered.txt" }],
      failedFiles: [
        { path: "/marked-metadata.txt", reason: STOP_UNCONFIRMED_MESSAGE },
        { path: "/marked-transfer.txt", reason: STOP_UNCONFIRMED_MESSAGE },
        { path: "twice.txt", reason: STOP_UNCONFIRMED_MESSAGE },
        { path: "/marked-signing.txt", reason },
        { path: "/plain-metadata.txt", reason },
        { path: "/plain-transfer.txt", reason },
      ],
    });
    expect(result.result).toContain("Partially provided 2 of 8 file(s)");
    expect(result.result).toContain(
      `/marked-transfer.txt: ${STOP_UNCONFIRMED_MESSAGE}`,
    );
    expect(result.result).toContain(`/plain-transfer.txt: ${reason}`);
    expect(result.result).toMatch(
      /Do not tell the user failed files were sent.*do not retry those files until Desktop is reopened/,
    );
    expect(result.result).not.toContain("retry only the failed file paths");
    expect(phLogger.event).toHaveBeenCalledTimes(1);
    const [event, fields] = jest.mocked(phLogger.event).mock.calls[0];
    expect(event).toBe("agent_file_delivery_completed");
    expect(fields).toMatchObject({
      delivered_file_count: 2,
      failed_file_count: 6,
      failure_phase_counts: { file_metadata: 2, transfer: 3, upload_url: 1 },
      metadata_failure_reason_counts: { unclassified: 2 },
      transfer_failure_reason_counts: { unknown: 3 },
      desktop_stop_unconfirmed_metadata_count_v1: 1,
      desktop_stop_unconfirmed_transfer_count_v1: 2,
    });
    expect(JSON.stringify(fields)).not.toMatch(
      /PRIVATE|stop unconfirmed|\.txt|marked|plain-|files\.example/,
    );
  });

  it("excludes canceled and unattempted files from Desktop stop refusals", async () => {
    const controller = new AbortController();
    mockUploadSandboxFileToConvex.mockImplementation(async (args) => {
      args.onPhase?.("transfer");
      if (args.fullPath === "/canceled.txt") controller.abort();
      throw markDesktopStopUnconfirmed(new Error("PRIVATE"));
    });
    const result = await runTool(
      createGetTerminalFiles(makeContext()),
      { files: ["/refused.txt", "/canceled.txt", "/unattempted.txt"] },
      controller.signal,
    );
    expect(result).toMatchObject({
      failedFiles: [
        { path: "/refused.txt", reason: STOP_UNCONFIRMED_MESSAGE },
        {
          path: "/canceled.txt",
          reason: "File not found or upload failed: PRIVATE",
        },
        {
          path: "/unattempted.txt",
          reason: "File delivery canceled before this file was retrieved",
        },
      ],
    });
    expect(mockUploadSandboxFileToConvex).toHaveBeenCalledTimes(2);
    expect(phLogger.event).toHaveBeenLastCalledWith(
      "agent_file_delivery_completed",
      expect.objectContaining({
        failed_file_count: 3,
        failure_phase_counts: { transfer: 1, unknown: 2 },
        desktop_stop_unconfirmed_metadata_count_v1: 0,
        desktop_stop_unconfirmed_transfer_count_v1: 1,
      }),
    );
  });

  it("reports setup failures for every requested file without invoking uploads", async () => {
    const context = makeContext();
    jest
      .mocked(context.sandboxManager.getSandbox)
      .mockRejectedValueOnce(new Error("private-acquisition-error"));
    await runTool(createGetTerminalFiles(context), {
      files: ["/one.txt", "/two.txt"],
    });
    expect(mockUploadSandboxFileToConvex).not.toHaveBeenCalled();
    expect(phLogger.event).toHaveBeenLastCalledWith(
      "agent_file_delivery_completed",
      expect.objectContaining({
        failed_file_count: 2,
        failure_phase_counts: { sandbox_setup: 2 },
        desktop_stop_unconfirmed_metadata_count_v1: 0,
        desktop_stop_unconfirmed_transfer_count_v1: 0,
        observed_sandbox_types: [],
      }),
    );
  });

  it.each([false, true])(
    "logs bounded acquisition diagnostics even if the logger throws (%s)",
    async (loggingThrows) => {
      const context = makeContext({ triggerRunId: "run-opaque" });
      const error = new Error(
        "PRIVATE setup path /secret/file signed-url?token=secret",
      );
      jest
        .mocked(context.sandboxManager.getSandbox)
        .mockRejectedValueOnce(error);
      if (loggingThrows)
        jest.mocked(logger.warn).mockImplementationOnce(() => {
          throw new Error("logger unavailable");
        });
      const result = await runTool(createGetTerminalFiles(context), {
        files: ["/secret/one", "/secret/two"],
      });
      expect(result).toMatchObject({
        files: [],
        failedFiles: [
          { path: "/secret/one", reason: error.message },
          { path: "/secret/two", reason: error.message },
        ],
      });
      expect(mockUploadSandboxFileToConvex).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        "agent_file_delivery_setup_failed",
        {
          setup_stage: "initial_acquisition",
          abort_signal_aborted: false,
          chat_id: "chat-1",
          trigger_run_id: "run-opaque",
          requested_file_count: 2,
        },
      );
      expect(JSON.stringify(jest.mocked(logger.warn).mock.calls)).not.toMatch(
        /PRIVATE|secret|token|logger unavailable/,
      );
    },
  );

  const setupWarning = {
    setup_stage: "initial_acquisition",
    abort_signal_aborted: false,
    chat_id: "chat-1",
    trigger_run_id: null,
    requested_file_count: 1,
  };

  it("labels a delivery refused during a real readiness cooldown", async () => {
    const budget = new CloudAcquisitionBudget();
    budget.recordReadinessFailure({ userId: "user-1" });
    const acquire = jest.fn();
    const context = makeContext();
    const getSandbox = jest
      .mocked(context.sandboxManager.getSandbox)
      .mockImplementation(() => budget.run(acquire, { userId: "user-1" }));

    const result = await runTool(createGetTerminalFiles(context), {
      files: ["/secret/file"],
    });

    expect(result).toMatchObject({
      files: [],
      failedFiles: [
        {
          path: "/secret/file",
          reason: expect.stringContaining("temporarily unavailable"),
        },
      ],
    });
    expect(getSandbox).toHaveBeenCalledTimes(1);
    expect(acquire).not.toHaveBeenCalled();
    // Strict equality also proves no retry time or other error field is logged.
    expect(jest.mocked(logger.warn).mock.calls).toStrictEqual([
      [
        "agent_file_delivery_setup_failed",
        { ...setupWarning, cloud_availability_state: "cooldown" },
      ],
    ]);
  });

  const disabledError = () =>
    new CloudAcquisitionBudgetExhaustedError(new Error("PRIVATE cause"), {
      kind: "disabled",
      reason: "authorization",
    });

  it.each<[string, () => Error, "disabled" | undefined]>([
    ["disabled cloud tools", disabledError, "disabled"],
    [
      "a typed error nested as a cause",
      () => new Error("PRIVATE wrapper", { cause: disabledError() }),
      undefined,
    ],
    [
      "an untyped error with matching fields",
      () =>
        Object.assign(new Error("PRIVATE lookalike"), {
          name: "CloudAcquisitionBudgetExhaustedError",
          retryAfterMs: 1_000,
        }),
      undefined,
    ],
    [
      "an acquisition timeout",
      () => new CloudAcquisitionTimeoutError("connect"),
      undefined,
    ],
    [
      "a malformed retry time",
      () =>
        new CloudAcquisitionBudgetExhaustedError(undefined, {
          kind: "cooldown",
          retryAfterMs: Number.NaN,
        }),
      undefined,
    ],
    [
      "contradictory states",
      () => Object.assign(disabledError(), { retryAfterMs: 1_000 }),
      undefined,
    ],
    [
      "an unreadable state",
      () =>
        Object.defineProperty(disabledError(), "disabledReason", {
          get: () => {
            throw new Error("PRIVATE getter");
          },
        }),
      undefined,
    ],
  ])(
    "bounds the cloud availability label for %s",
    async (_case, makeError, state) => {
      const context = makeContext();
      const error = makeError();
      jest
        .mocked(context.sandboxManager.getSandbox)
        .mockRejectedValueOnce(error);

      const result = await runTool(createGetTerminalFiles(context), {
        files: ["/secret/file"],
      });

      expect(result).toMatchObject({
        files: [],
        failedFiles: [{ path: "/secret/file", reason: error.message }],
      });
      expect(jest.mocked(logger.warn).mock.calls).toStrictEqual([
        [
          "agent_file_delivery_setup_failed",
          state
            ? { ...setupWarning, cloud_availability_state: state }
            : setupWarning,
        ],
      ]);
    },
  );

  it("distinguishes sandbox reacquisition after foreground commands without retrying", async () => {
    const context = makeContext();
    jest
      .mocked(context.sandboxManager.getSandbox)
      .mockResolvedValueOnce({ sandbox: { id: "sandbox-1" } } as never)
      .mockRejectedValueOnce(
        new CloudAcquisitionBudgetExhaustedError(
          new Error("PRIVATE reacquisition"),
        ),
      );
    let finish!: () => void;
    const command = trackForegroundCommand(
      context,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    try {
      const delivery = runTool(createGetTerminalFiles(context), {
        files: ["/secret/file"],
      });
      // Let delivery reach the real foreground wait before the command finishes.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(context.sandboxManager.getSandbox).toHaveBeenCalledTimes(1);
      finish();
      const result = await delivery;
      expect(result).toMatchObject({
        files: [],
        deliveryReceipts: [],
        failedFiles: [{ path: "/secret/file" }],
      });
      expect(context.sandboxManager.getSandbox).toHaveBeenCalledTimes(2);
      expect(mockUploadSandboxFileToConvex).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "agent_file_delivery_setup_failed",
        expect.objectContaining({
          setup_stage: "reacquisition",
          abort_signal_aborted: false,
          requested_file_count: 1,
        }),
      );
      // The availability label describes the initial acquisition only.
      expect(jest.mocked(logger.warn).mock.calls[0][1]).not.toHaveProperty(
        "cloud_availability_state",
      );
    } finally {
      finish();
      await command;
    }
  });

  it.each([false, true])(
    "retains earlier failure phases when later setup aborts the batch (stored earlier: %s)",
    async (storedEarlier) => {
      const context = makeContext();
      const info = jest.mocked(context.sandboxManager.getSandboxInfo);
      if (storedEarlier) info.mockReturnValueOnce(null);
      info.mockImplementationOnce(() => {
        throw new Error("private-later-setup-error");
      });
      if (storedEarlier) {
        mockUploadSandboxFileToConvex.mockResolvedValueOnce({
          fileId: "stored-file" as never,
          url: "https://files.example/private",
          tokens: 0,
          name: "stored.txt",
          mediaType: "text/plain",
          sizeBytes: 1,
        });
      }
      mockUploadSandboxFileToConvex.mockImplementationOnce(async (args) => {
        args.onPhase?.("transfer");
        throw new Error("private-transfer-error");
      });
      const files = [
        ...(storedEarlier ? ["/stored.txt"] : []),
        "/failed.txt",
        "later.txt",
      ];

      const result = await runTool(createGetTerminalFiles(context), { files });

      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalledWith(
        "agent_file_delivery_setup_failed",
        expect.objectContaining({
          setup_stage: "path_preparation",
          abort_signal_aborted: false,
          requested_file_count: files.length,
        }),
      );
      // Keep the existing whole-batch error result, while retaining the phase
      // already observed for the earlier failed file. Earlier stored files have
      // no known upload failure phase when this outer error discards the result.
      expect(result).toMatchObject({ files: [], deliveryReceipts: [] });
      expect(phLogger.event).toHaveBeenLastCalledWith(
        "agent_file_delivery_completed",
        expect.objectContaining({
          delivered_file_count: 0,
          failed_file_count: files.length,
          failure_phase_counts: {
            transfer: 1,
            sandbox_setup: 1,
            ...(storedEarlier ? { unknown: 1 } : {}),
          },
        }),
      );
    },
  );

  it("does not upload when delivery is stopped while creation is pending", async () => {
    const context = makeContext();
    let finish!: () => void;
    const command = trackForegroundCommand(
      context,
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const controller = new AbortController();
    const delivery = (createGetTerminalFiles(context).execute as any)(
      { files: ["/tmp/report.txt"] },
      { toolCallId: "delivery", messages: [], abortSignal: controller.signal },
    );
    controller.abort(new DOMException("Stopped", "AbortError"));
    try {
      expect(await delivery).toMatchObject({
        files: [],
        deliveryReceipts: [],
        failedFiles: [{ path: "/tmp/report.txt" }],
      });
      expect(mockUploadSandboxFileToConvex).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith(
        "agent_file_delivery_setup_failed",
        expect.objectContaining({
          setup_stage: "foreground_wait",
          abort_signal_aborted: true,
        }),
      );
    } finally {
      finish();
      await command;
    }
  });

  it.each(["cloud", "desktop"] as const)(
    "retains the original stored file when a %s stream disconnects",
    async (type) => {
      mockUploadSandboxFileToConvex.mockResolvedValue({
        url: "https://files.example/report.zip?signature=private",
        fileId: "stored-file" as never,
        tokens: 0,
        name: "report.zip",
        mediaType: "application/zip",
        s3Key: "private-key",
        sizeBytes: 1024,
      });
      const context = makeContext();
      jest
        .mocked(context.sandboxManager.getSandboxInfo)
        .mockReturnValue({ type });
      jest.mocked(context.writer.write).mockImplementation(() => {
        throw new Error("Stream closed");
      });
      const result = await runTool(createGetTerminalFiles(context), {
        files: ["report.zip"],
      });
      expect(mockUploadSandboxFileToConvex).toHaveBeenCalledTimes(1);
      expect(context.fileAccumulator.add).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        files: [{ path: "report.zip" }],
        deliveryReceipts: [{ fileId: "stored-file", storageStatus: "stored" }],
        failedFiles: [],
      });
      expect(phLogger.event).toHaveBeenCalledWith(
        "agent_file_delivery_completed",
        expect.objectContaining({
          delivered_file_count: 1,
          failed_file_count: 0,
          stream_notification_failed_count: 1,
        }),
      );
      expect(
        JSON.stringify(jest.mocked(phLogger.event).mock.calls),
      ).not.toMatch(/report\.zip|private-key|signature|Stream closed/);
    },
  );

  it("keeps storage failures separate from notification and analytics failures", async () => {
    mockUploadSandboxFileToConvex.mockReset();
    mockUploadSandboxFileToConvex
      .mockResolvedValueOnce({
        url: "https://files.example/report.zip",
        fileId: "stored-file" as never,
        tokens: 0,
        name: "report.zip",
        mediaType: "application/zip",
        sizeBytes: 1024,
      })
      .mockRejectedValueOnce(new Error("Storage unavailable"));
    const context = makeContext();
    jest.mocked(context.writer.write).mockImplementation(() => {
      throw new Error("Stream closed");
    });
    jest.mocked(phLogger.event).mockImplementationOnce(() => {
      throw new Error("Analytics unavailable");
    });
    const result = await runTool(createGetTerminalFiles(context), {
      files: ["/report.zip", "/missing.zip"],
    });
    expect(mockUploadSandboxFileToConvex).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({
      files: [{ path: "/report.zip" }],
      deliveryReceipts: [{ fileId: "stored-file" }],
      failedFiles: [{ path: "/missing.zip" }],
    });
  });

  it.each(["desktop", "remote-connection", null] as const)(
    "does not prefer a Cloud path over the selected %s working directory",
    async (type) => {
      mockUploadSandboxFileToConvex.mockResolvedValue({
        url: "https://files.example/report.zip?signature=private",
        fileId: "file_report" as never,
        tokens: 0,
        name: "report.zip",
        mediaType: "application/zip",
        s3Key: "private-storage-key",
        sizeBytes: 1024,
      });
      const context = makeContext();
      jest
        .mocked(context.sandboxManager.getSandboxInfo)
        .mockReturnValue(type ? { type } : null);

      const result = await runTool(createGetTerminalFiles(context), {
        files: ["report.zip"],
      });

      expect(mockUploadSandboxFileToConvex).toHaveBeenCalledTimes(1);
      expect(mockUploadSandboxFileToConvex).toHaveBeenCalledWith(
        expect.objectContaining({ fullPath: "report.zip" }),
      );
      expect(result).toMatchObject({
        files: [{ path: "report.zip" }],
        deliveryReceipts: [
          {
            fileId: "file_report",
            sourcePath: "report.zip",
            name: "report.zip",
            sizeBytes: 1024,
            sourceEnvironment: type ?? "unknown",
            storageStatus: "stored",
            validation: "not_performed_by_delivery_tool",
          },
        ],
        failedFiles: [],
      });
      expect(JSON.stringify(result)).not.toMatch(
        /signature|private-storage-key/,
      );
      expect(
        JSON.stringify(jest.mocked(phLogger.event).mock.calls),
      ).not.toMatch(/report\.zip|file_report|signature|private-storage-key/);
    },
  );

  it("keeps Cloud fallback paths and records the path that actually uploaded", async () => {
    mockUploadSandboxFileToConvex
      .mockRejectedValueOnce(
        new SandboxFileNotFoundError("/home/user/report.zip"),
      )
      .mockResolvedValueOnce({
        url: "https://files.example/report.zip",
        fileId: "file_report" as never,
        tokens: 0,
        name: "report.zip",
        mediaType: "application/zip",
        sizeBytes: 1024,
      });
    const context = makeContext();
    jest
      .mocked(context.sandboxManager.getSandboxInfo)
      .mockReturnValue({ type: "cloud" });

    const result = await runTool(createGetTerminalFiles(context), {
      files: ["report.zip"],
    });

    expect(
      mockUploadSandboxFileToConvex.mock.calls.map(([args]) => args.fullPath),
    ).toEqual(["/home/user/report.zip", "report.zip"]);
    expect(result).toMatchObject({
      deliveryReceipts: [
        { sourcePath: "report.zip", sourceEnvironment: "cloud" },
      ],
    });
  });

  it.each([false, true])(
    "does not issue a receipt for an undelivered file (active writer: %s)",
    async (active) => {
      const context = makeContext();
      mockUploadSandboxFileToConvex.mockRejectedValue(
        new Error("Upload unavailable"),
      );
      jest
        .mocked(context.backgroundProcessTracker.hasActiveProcessesForFiles)
        .mockResolvedValue({ active, processes: [] });

      const result = await runTool(createGetTerminalFiles(context), {
        files: ["/work/report.zip"],
      });

      expect(result).toMatchObject({
        files: [],
        deliveryReceipts: [],
        failedFiles: [{ path: "/work/report.zip" }],
      });
      expect(context.fileAccumulator.add).not.toHaveBeenCalled();
      expect(mockUploadSandboxFileToConvex).toHaveBeenCalledTimes(
        active ? 0 : 1,
      );
    },
  );

  it("blocks file delivery when a selected local sandbox falls back", async () => {
    const writerWrites: unknown[] = [];
    const context = makeContext({
      sandboxManager: {
        getSandbox: jest.fn(async () => ({ sandbox: { id: "cloud" } })),
        setSandbox: jest.fn(),
        getSandboxType: jest.fn(),
        getSandboxInfo: jest.fn(() => null),
        getEffectivePreference: jest.fn(() => "e2b"),
        recordHealthFailure: jest.fn(() => false),
        resetHealthFailures: jest.fn(),
        isSandboxUnavailable: jest.fn(() => false),
        consumeFallbackInfo: jest.fn(() => ({
          occurred: true,
          reason: "no_local_connections",
          requestedPreference: "desktop",
          actualSandbox: "e2b",
          actualSandboxName: "Cloud",
        })),
      } as never,
      writer: {
        write: (part: unknown) => writerWrites.push(part),
      } as never,
    });
    const tool = createGetTerminalFiles(context);

    const result = (await runTool(tool, {
      brief: "Deliver report",
      files: ["/home/user/report.txt"],
    })) as {
      result: string;
      files: Array<{ path: string }>;
      failedFiles: Array<{ path: string; reason: string }>;
    };

    expect(mockUploadSandboxFileToConvex).not.toHaveBeenCalled();
    expect(result.files).toEqual([]);
    expect(result).toHaveProperty("deliveryReceipts", []);
    expect(result.failedFiles[0]?.reason).toContain(
      "HackerAI did not switch this run to Cloud",
    );
    expect(result.result).toContain(
      "HackerAI did not switch this run to Cloud",
    );
    expect(writerWrites).not.toContainEqual(
      expect.objectContaining({ type: "data-sandbox-fallback" }),
    );
  });

  it("reports partial upload failures without claiming every file was sent", async () => {
    mockUploadSandboxFileToConvex
      .mockResolvedValueOnce({
        url: "https://files.example/server.zip",
        fileId: "file_server" as never,
        tokens: 0,
        name: "server.zip",
        mediaType: "application/zip",
        s3Key: "users/u1/server.zip",
        sizeBytes: 1024,
      })
      .mockRejectedValueOnce(
        new Error(
          "Failed to upload file /home/user/client.zip: curl: (22) The requested URL returned error: 403",
        ),
      );

    const context = makeContext();
    const tool = createGetTerminalFiles(context);

    const result = (await runTool(tool, {
      brief: "Deliver both packages",
      files: ["/home/user/server.zip", "/home/user/client.zip"],
    })) as {
      result: string;
      files: Array<{ path: string }>;
      failedFiles: Array<{ path: string; reason: string }>;
    };

    expect(result.files).toEqual([{ path: "/home/user/server.zip" }]);
    expect(result).toHaveProperty("deliveryReceipts", [
      expect.objectContaining({
        fileId: "file_server",
        sourcePath: "/home/user/server.zip",
      }),
    ]);
    expect(result.failedFiles).toHaveLength(1);
    expect(result.failedFiles[0]).toMatchObject({
      path: "/home/user/client.zip",
      reason: expect.stringContaining("403"),
    });
    expect(result.result).toContain("Partially provided 1 of 2 file(s)");
    expect(result.result).toContain(
      "Do not tell the user failed files were sent",
    );
    expect(result.result).not.toContain("Successfully provided 2");
    expect(context.fileAccumulator.add).toHaveBeenCalledTimes(1);
    expect(context.writer.write).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "data-file-metadata",
        data: expect.objectContaining({
          messageId: "assistant-1",
        }),
      }),
    );
    expect(phLogger.event).toHaveBeenCalledWith(
      "agent_file_delivery_completed",
      expect.objectContaining({
        delivered_file_count: 1,
        failed_file_count: 1,
        failure_phase_counts: { unknown: 1 },
      }),
    );
    // An unknown phase alone is not evidence of an observed abort.
    expect(abortObservedFields()).toEqual({});
    expect(
      JSON.stringify(jest.mocked(phLogger.event).mock.calls),
    ).not.toContain("client.zip");
  });
  it.each([
    "C:\\Users\\User\\Documents\\report.zip",
    "\\\\server\\share\\report.zip",
  ])("keeps Windows absolute path %s on the selected host", async (path) => {
    mockUploadSandboxFileToConvex.mockResolvedValue({
      url: "https://files.example/report.zip",
      fileId: "file_report" as never,
      tokens: 0,
      name: "report.zip",
      mediaType: "application/zip",
      sizeBytes: 1024,
    });
    const result = (await runTool(createGetTerminalFiles(makeContext()), {
      files: [path],
    })) as { failedFiles: unknown[] };
    expect(result.failedFiles).toHaveLength(0);
    expect(mockUploadSandboxFileToConvex).toHaveBeenCalledTimes(1);
    expect(mockUploadSandboxFileToConvex).toHaveBeenCalledWith(
      expect.objectContaining({ fullPath: path }),
    );
  });
  it("recovers a stale local relay once and delivers from its replacement", async () => {
    const stale = { sandboxKind: "centrifugo", getConnectionId: () => "old" };
    const replacement = {
      sandboxKind: "centrifugo",
      getConnectionId: () => "new",
    };
    const recoverLocalConnection = jest.fn(async () => ({
      sandbox: replacement,
    }));
    const getSandbox = jest
      .fn()
      .mockResolvedValueOnce({ sandbox: stale })
      .mockResolvedValueOnce({ sandbox: replacement });
    mockUploadSandboxFileToConvex
      .mockRejectedValueOnce(new LocalCommandRelayUnsubscribedError("old"))
      .mockResolvedValueOnce({
        url: "https://files.example/report.zip",
        fileId: "file_report" as never,
        tokens: 0,
        name: "report.zip",
        mediaType: "application/zip",
        sizeBytes: 1024,
      });
    const base = makeContext();
    const context = makeContext({
      sandboxManager: {
        ...base.sandboxManager,
        getSandbox,
        recoverLocalConnection,
      },
    });
    const result = (await runTool(createGetTerminalFiles(context), {
      files: ["C:\\report.zip"],
    })) as { failedFiles: unknown[]; files: unknown[] };
    expect(result.files).toHaveLength(1);
    expect(result.failedFiles).toHaveLength(0);
    expect(recoverLocalConnection).toHaveBeenCalledWith(
      "old",
      "command_relay_unsubscribed",
    );
    expect(mockUploadSandboxFileToConvex).toHaveBeenCalledTimes(2);
    expect(mockUploadSandboxFileToConvex).toHaveBeenLastCalledWith(
      expect.objectContaining({
        sandbox: replacement,
        fullPath: "C:\\report.zip",
      }),
    );
    expect(phLogger.event).toHaveBeenCalledWith(
      "agent_file_delivery_completed",
      expect.objectContaining({
        relay_recovery_attempted: true,
        relay_recovery_succeeded: true,
        delivered_file_count: 1,
        metadata_failure_reason_counts: {},
        observed_sandbox_types: ["remote-connection"],
      }),
    );
  });
  it.each([
    ["native", true, 4],
    ["native", false, 3],
    ["command", true, 4],
    ["command", false, 3],
  ] as const)(
    "budgets %s recovery across files and candidate paths (reconnect succeeds: %s)",
    async (kind, reconnects, uploads) => {
      const stale = {
        sandboxKind: "centrifugo",
        getConnectionId: () => "old",
      };
      const replacement = {
        sandboxKind: "centrifugo",
        getConnectionId: () => "new",
      };
      const recoverLocalConnection = jest.fn(async () => {
        if (!reconnects) throw new Error("No live same-machine successor");
        return { sandbox: replacement };
      });
      const base = makeContext();
      const context = makeContext({
        sandboxManager: {
          ...base.sandboxManager,
          getSandboxInfo: jest.fn(() => ({ type: "cloud" })),
          getSandbox: jest
            .fn()
            .mockResolvedValueOnce({ sandbox: stale })
            .mockResolvedValue({ sandbox: replacement }),
          recoverLocalConnection,
        },
      });
      mockUploadSandboxFileToConvex.mockImplementation(async (args) => {
        args.onPhase?.("file_metadata");
        args.onNativeStatFailure?.("stat_failed");
        throw kind === "native"
          ? new LocalFileRequestError("relay_unsubscribed", "Relay absent")
          : new LocalCommandRelayUnsubscribedError("old");
      });

      const result = await runTool(createGetTerminalFiles(context), {
        files: ["one.txt", "two.txt", "three.txt"],
      });
      expect(result).toMatchObject({
        files: [],
        failedFiles: [
          { path: "one.txt" },
          { path: "two.txt" },
          { path: "three.txt" },
        ],
      });
      expect(recoverLocalConnection).toHaveBeenCalledTimes(1);
      expect(recoverLocalConnection).toHaveBeenCalledWith(
        "old",
        "command_relay_unsubscribed",
      );
      expect(mockUploadSandboxFileToConvex).toHaveBeenCalledTimes(uploads);
      expect(phLogger.event).toHaveBeenLastCalledWith(
        "agent_file_delivery_completed",
        expect.objectContaining({
          delivered_file_count: 0,
          failed_file_count: 3,
          relay_recovery_attempted: true,
          relay_recovery_succeeded: reconnects,
        }),
      );
    },
  );

  it.each([
    ["file_metadata", new LocalFileRequestError("timeout", "Timed out")],
    [
      "file_metadata",
      new LocalFileRequestError("readiness_timeout", "Not ready"),
    ],
    [
      "file_metadata",
      new LocalFileRequestError("dispatch_error", "Uncertain dispatch"),
    ],
    ["file_metadata", new LocalFileRequestError("aborted", "Canceled")],
    ["file_metadata", new Error("relay_unsubscribed")],
    ["file_metadata", { failure: "relay_unsubscribed" }],
    [
      "transfer",
      new LocalFileRequestError("relay_unsubscribed", "Relay absent"),
    ],
  ] as const)(
    "does not recover an ineligible %s failure %#",
    async (phase, error) => {
      const base = makeContext();
      const recoverLocalConnection = jest.fn();
      const context = makeContext({
        sandboxManager: {
          ...base.sandboxManager,
          getSandbox: jest.fn(async () => ({
            sandbox: {
              sandboxKind: "centrifugo",
              getConnectionId: () => "old",
            },
          })) as never,
          recoverLocalConnection,
        },
      });
      mockUploadSandboxFileToConvex.mockImplementation(async (args) => {
        args.onPhase?.(phase);
        throw error;
      });
      const result = await runTool(createGetTerminalFiles(context), {
        files: ["/one.txt"],
      });
      expect(result).toMatchObject({
        files: [],
        failedFiles: [{ path: "/one.txt" }],
      });
      expect(recoverLocalConnection).not.toHaveBeenCalled();
      expect(mockUploadSandboxFileToConvex).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["before recovery", "during recovery", "during reacquisition"])(
    "does not replay a file when cancellation arrives %s",
    async (phase) => {
      const controller = new AbortController();
      const base = makeContext();
      const getSandbox = jest
        .fn()
        .mockResolvedValueOnce({
          sandbox: { sandboxKind: "centrifugo", getConnectionId: () => "old" },
        })
        .mockImplementation(async () => {
          if (phase === "during reacquisition")
            controller.abort(new Error("Canceled"));
          return {
            sandbox: {
              sandboxKind: "centrifugo",
              getConnectionId: () => "new",
            },
          };
        });
      const recoverLocalConnection = jest.fn(async () => {
        if (phase === "during recovery")
          controller.abort(new Error("Canceled"));
        return {
          sandbox: { sandboxKind: "centrifugo", getConnectionId: () => "new" },
        };
      });
      const context = makeContext({
        sandboxManager: {
          ...base.sandboxManager,
          getSandbox,
          recoverLocalConnection,
          getSandboxInfo: jest.fn(() => ({ type: "cloud" })),
        } as never,
      });
      mockUploadSandboxFileToConvex
        .mockResolvedValueOnce({
          url: "https://files.example/one.txt",
          fileId: "stored-first" as never,
          name: "one.txt",
          mediaType: "text/plain",
          tokens: 0,
          sizeBytes: 1,
        })
        .mockImplementation(async (args) => {
          args.onPhase?.("file_metadata");
          if (phase === "before recovery")
            controller.abort(new Error("Canceled"));
          throw new LocalFileRequestError("relay_unsubscribed", "Relay absent");
        });
      const result = await runTool(
        createGetTerminalFiles(context),
        { files: ["one.txt", "two.txt", "three.txt"] },
        controller.signal,
      );
      expect(result).toMatchObject({
        files: [{ path: "one.txt" }],
        deliveryReceipts: [{ fileId: "stored-first", storageStatus: "stored" }],
        failedFiles: [{ path: "two.txt" }, { path: "three.txt" }],
      });
      expect(recoverLocalConnection).toHaveBeenCalledTimes(
        phase === "before recovery" ? 0 : 1,
      );
      expect(getSandbox).toHaveBeenCalledTimes(
        phase === "during reacquisition" ? 2 : 1,
      );
      expect(mockUploadSandboxFileToConvex).toHaveBeenCalledTimes(2);
      expect(context.fileAccumulator.add).toHaveBeenCalledTimes(1);
      expect(phLogger.event).toHaveBeenLastCalledWith(
        "agent_file_delivery_completed",
        expect.objectContaining({
          abort_signal_aborted: true,
          delivered_file_count: 1,
          failed_file_count: 2,
        }),
      );
      expect(abortObservedFields()).toEqual({
        abort_observed_skipped_file_count: 1,
        abort_observed_caught_failure_file_count: 1,
      });
    },
  );

  it.each<[string, string[], Record<string, number>]>([
    ["one caught file", [], { abort_observed_caught_failure_file_count: 1 }],
    [
      "a caught file and an unvisited tail",
      ["tail-one.txt", "tail-two.txt"],
      {
        abort_observed_caught_failure_file_count: 1,
        abort_observed_skipped_file_count: 2,
      },
    ],
  ])(
    "counts %s once per file when the abort is observed",
    async (_case, tail, expected) => {
      const controller = new AbortController();
      const context = makeContext();
      jest
        .mocked(context.sandboxManager.getSandboxInfo)
        .mockReturnValue({ type: "cloud" });
      mockUploadSandboxFileToConvex.mockImplementation(async (args) => {
        if (args.fullPath === "/failed-earlier.txt") {
          args.onPhase?.("transfer");
          throw new Error("PRIVATE");
        }
        args.onPhase?.("file_metadata");
        if (args.fullPath === "caught.txt") {
          controller.abort(new Error("Canceled"));
          throw new Error("PRIVATE");
        }
        // The first candidate path is missing before the abort arrives.
        throw new SandboxFileNotFoundError("PRIVATE");
      });

      const result = await runTool(
        createGetTerminalFiles(context),
        { files: ["/failed-earlier.txt", "caught.txt", ...tail] },
        controller.signal,
      );

      const uploadFailed = "File not found or upload failed: PRIVATE";
      expect(result).toMatchObject({
        files: [],
        deliveryReceipts: [],
        failedFiles: [
          { path: "/failed-earlier.txt", reason: uploadFailed },
          { path: "caught.txt", reason: uploadFailed },
          ...tail.map((path) => ({
            path,
            reason: "File delivery canceled before this file was retrieved",
          })),
        ],
      });
      expect(
        mockUploadSandboxFileToConvex.mock.calls.map(([args]) => args.fullPath),
      ).toEqual(["/failed-earlier.txt", "/home/user/caught.txt", "caught.txt"]);
      expect(phLogger.event).toHaveBeenLastCalledWith(
        "agent_file_delivery_completed",
        expect.objectContaining({
          abort_signal_aborted: true,
          failed_file_count: 2 + tail.length,
          failure_phase_counts: { transfer: 1, unknown: 1 + tail.length },
        }),
      );
      expect(abortObservedFields()).toEqual(expected);
    },
  );

  it("retains a durably stored in-flight upload after cancellation without starting another file", async () => {
    const controller = new AbortController();
    const context = makeContext();
    mockUploadSandboxFileToConvex.mockImplementationOnce(async () => {
      controller.abort(new Error("Canceled"));
      return {
        url: "https://files.example/one.txt",
        fileId: "stored-first" as never,
        name: "one.txt",
        mediaType: "text/plain",
        tokens: 0,
        sizeBytes: 1,
      };
    });
    const result = await runTool(
      createGetTerminalFiles(context),
      { files: ["/one.txt", "/two.txt"] },
      controller.signal,
    );
    expect(result).toMatchObject({
      files: [{ path: "/one.txt" }],
      deliveryReceipts: [{ fileId: "stored-first", storageStatus: "stored" }],
      failedFiles: [{ path: "/two.txt" }],
    });
    expect(mockUploadSandboxFileToConvex).toHaveBeenCalledTimes(1);
    expect(context.fileAccumulator.add).toHaveBeenCalledTimes(1);
    expect(context.writer.write).toHaveBeenCalledTimes(1);
    expect(phLogger.event).toHaveBeenLastCalledWith(
      "agent_file_delivery_completed",
      expect.objectContaining({
        abort_signal_aborted: true,
        delivered_file_count: 1,
        failed_file_count: 1,
        failure_phase_counts: { unknown: 1 },
      }),
    );
    expect(abortObservedFields()).toEqual({
      abort_observed_skipped_file_count: 1,
    });
  });

  it("times failed uploads but not the reconnect when a delivery partly fails and is stopped", async () => {
    let now = 0;
    const controller = new AbortController();
    const machine = (id: string) => ({
      sandbox: { sandboxKind: "centrifugo", getConnectionId: () => id },
    });
    const base = makeContext();
    const context = makeContext({
      sandboxManager: {
        ...base.sandboxManager,
        getSandbox: jest
          .fn()
          .mockResolvedValueOnce(machine("old"))
          .mockResolvedValue(machine("new")),
        recoverLocalConnection: jest.fn(async () => {
          now += 4_000;
          return machine("new");
        }),
      } as never,
    });
    const upload =
      (uploadMs: number, failure?: () => Error) =>
      async (args: Parameters<typeof uploadSandboxFileToConvex>[0]) => {
        args.onPhase?.("file_metadata");
        now += 500;
        args.onPhase?.("transfer");
        now += uploadMs;
        if (failure) throw failure();
        args.onPhase?.("file_registration");
        now += 100;
        return {
          url: "https://files.example/private",
          fileId: "stored" as never,
          name: "stored.txt",
          mediaType: "text/plain",
          tokens: 0,
          sizeBytes: 1024 * 1024,
        };
      };
    mockUploadSandboxFileToConvex
      .mockImplementationOnce(upload(1_000))
      .mockImplementationOnce(
        upload(2_000, () => new LocalCommandRelayUnsubscribedError("old")),
      )
      .mockImplementationOnce(
        upload(3_000, () => {
          controller.abort(new Error("Canceled"));
          return new Error("PRIVATE");
        }),
      );
    const clock = jest.spyOn(performance, "now").mockImplementation(() => now);
    try {
      await runTool(
        createGetTerminalFiles(context),
        { files: ["/stored.txt", "/lost.txt", "/unattempted.txt"] },
        controller.signal,
      );
    } finally {
      clock.mockRestore();
    }
    expect(phLogger.event).toHaveBeenCalledTimes(1);
    const [, fields] = jest.mocked(phLogger.event).mock.calls[0];
    expect(fields).toMatchObject({
      delivered_file_count: 1,
      failed_file_count: 2,
      duration_ms: 11_600,
      upload_duration_ms: 1_000 + 2_000 + 3_000,
      file_overhead_duration_ms: 3 * 500 + 100 + 4_000,
      // Exactly 1 MiB, from the only delivered file.
      largest_delivered_size_group: "gt_100_kib_lte_1_mib",
      total_delivered_size_group: "gt_100_kib_lte_1_mib",
    });
    expect(JSON.stringify(fields)).not.toMatch(/PRIVATE|\.txt|1048576/);
  });

  it("reports the wait and zero file time when setup fails", async () => {
    let now = 0;
    const context = makeContext();
    jest
      .mocked(context.sandboxManager.getSandbox)
      .mockImplementationOnce(async () => {
        now += 7_000;
        throw new Error("Setup failed");
      });
    const clock = jest.spyOn(performance, "now").mockImplementation(() => now);
    try {
      await runTool(createGetTerminalFiles(context), { files: ["/one.txt"] });
    } finally {
      clock.mockRestore();
    }
    expect(phLogger.event).toHaveBeenLastCalledWith(
      "agent_file_delivery_completed",
      expect.objectContaining({
        duration_ms: 7_000,
        upload_duration_ms: 0,
        file_overhead_duration_ms: 0,
        largest_delivered_size_group: "none",
        total_delivered_size_group: "none",
      }),
    );
  });

  it("does not acquire a sandbox for a delivery canceled before execution", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Canceled"));
    const context = makeContext();
    const result = await runTool(
      createGetTerminalFiles(context),
      {
        files: ["/one.txt", "/two.txt"],
      },
      controller.signal,
    );
    expect(result).toMatchObject({
      files: [],
      failedFiles: [{ path: "/one.txt" }, { path: "/two.txt" }],
    });
    expect(context.sandboxManager.getSandbox).not.toHaveBeenCalled();
    expect(mockUploadSandboxFileToConvex).not.toHaveBeenCalled();
    expect(phLogger.event).toHaveBeenLastCalledWith(
      "agent_file_delivery_completed",
      expect.objectContaining({
        abort_signal_aborted: true,
        delivered_file_count: 0,
        failed_file_count: 2,
      }),
    );
    // The batch failed in setup, so neither per-file observation was made.
    expect(abortObservedFields()).toEqual({});
  });
  it("does not carry a native metadata reason across a relay recovery attempt", async () => {
    const stale = { sandboxKind: "centrifugo", getConnectionId: () => "old" };
    const replacement = {
      sandboxKind: "centrifugo",
      getConnectionId: () => "new",
    };
    const base = makeContext();
    const recoverLocalConnection = jest.fn(async () => ({
      sandbox: replacement,
    }));
    const context = makeContext({
      sandboxManager: {
        ...base.sandboxManager,
        getSandbox: jest
          .fn()
          .mockResolvedValueOnce({ sandbox: stale })
          .mockResolvedValueOnce({ sandbox: replacement }),
        recoverLocalConnection,
      },
    });
    mockUploadSandboxFileToConvex
      .mockImplementationOnce(async (args) => {
        args.onPhase?.("file_metadata");
        args.onNativeStatFailure?.("stat_failed");
        throw new LocalCommandRelayUnsubscribedError("old");
      })
      .mockImplementationOnce(async (args) => {
        args.onPhase?.("file_metadata");
        throw new Error("PRIVATE unclassified metadata failure");
      });
    await runTool(createGetTerminalFiles(context), { files: ["/report.txt"] });
    expect(recoverLocalConnection).toHaveBeenCalledTimes(1);
    expect(mockUploadSandboxFileToConvex).toHaveBeenCalledTimes(2);
    expect(phLogger.event).toHaveBeenLastCalledWith(
      "agent_file_delivery_completed",
      expect.objectContaining({
        failed_file_count: 1,
        failure_phase_counts: { file_metadata: 1 },
        metadata_failure_reason_counts: { unclassified: 1 },
      }),
    );
  });

  it("does not retry local files on a cloud sandbox after relay recovery", async () => {
    const stale = {
      sandboxKind: "centrifugo",
      getConnectionId: () => "old",
      getConnectionInfo: () => ({ isDesktop: true }),
    };
    const cloud = { id: "cloud" };
    const base = makeContext();
    const context = makeContext({
      sandboxManager: {
        ...base.sandboxManager,
        getSandbox: jest
          .fn()
          .mockResolvedValueOnce({ sandbox: stale })
          .mockResolvedValueOnce({ sandbox: cloud }),
        recoverLocalConnection: jest.fn(async () => ({ sandbox: cloud })),
      },
    });
    mockUploadSandboxFileToConvex.mockRejectedValueOnce(
      new LocalCommandRelayUnsubscribedError("old"),
    );
    const result = (await runTool(createGetTerminalFiles(context), {
      files: ["C:\\report.zip"],
    })) as { failedFiles: Array<{ reason: string }> };
    expect(result.failedFiles[0].reason).toContain(
      "selected local sandbox changed",
    );
    expect(mockUploadSandboxFileToConvex).toHaveBeenCalledTimes(1);
    expect(phLogger.event).toHaveBeenLastCalledWith(
      "agent_file_delivery_completed",
      expect.objectContaining({
        observed_sandbox_types: ["desktop", "cloud"],
        failed_file_count: 1,
        relay_recovery_succeeded: false,
      }),
    );
  });
});

describe("get_terminal_files host read guard", () => {
  const desktop = {
    sandboxKind: "centrifugo",
    getConnectionId: () => "desktop-a",
    getWorkingDirectory: () => "/home/me/project",
    getConnectionInfo: () => ({ isDesktop: true, connectionId: "desktop-a" }),
  };
  const stored = {
    fileId: "file-1",
    name: "x",
    sizeBytes: 1,
    sourceEnvironment: "desktop",
  } as never;
  const desktopContext = (overrides: Partial<ToolContext> = {}) => {
    const context = makeContext(overrides);
    jest
      .mocked(context.sandboxManager.getSandbox)
      .mockResolvedValue({ sandbox: desktop } as never);
    return context;
  };

  beforeEach(() => {
    mockUploadSandboxFileToConvex.mockReset();
    mockUploadSandboxFileToConvex.mockResolvedValue(stored);
  });

  it("asks before reading a secret on a connected machine and skips it when denied", async () => {
    const requestHostCommandApproval = jest.fn(async () => ({
      approved: false as const,
      reason: "The user denied approval for this operation.",
    }));
    const context = desktopContext({ requestHostCommandApproval });

    const result = await runTool(createGetTerminalFiles(context), {
      files: ["~/.ssh/id_rsa", "report.pdf"],
    });

    expect(requestHostCommandApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        toolName: "get_terminal_files",
        operation: "file_read",
        target: "~/.ssh/id_rsa",
        hostCommandGuard: expect.stringMatching(
          /^Safety check: this file read involves reading SSH/,
        ),
      }),
    );
    // The unflagged file is still delivered, and it is the only upload.
    expect(
      mockUploadSandboxFileToConvex.mock.calls.map(([args]) => args.fullPath),
    ).toEqual(["report.pdf"]);
    expect(result).toMatchObject({
      approvalDenied: true,
      files: [{ path: "report.pdf" }],
      failedFiles: [
        {
          path: "~/.ssh/id_rsa",
          reason: "The user denied approval for this operation.",
        },
      ],
    });
    // Diagnostics count the refusal apart from upload failures.
    const [, fields] = jest.mocked(phLogger.event).mock.calls.at(-1)!;
    expect(fields).toMatchObject({
      failed_file_count: 1,
      failure_phase_counts: { approval_refused: 1 },
    });
  });

  it("resolves relative paths against the connected machine's working directory", async () => {
    const requestHostCommandApproval = jest.fn(async () => ({
      approved: false as const,
      reason: "denied",
    }));
    const context = desktopContext({ requestHostCommandApproval });

    await runTool(createGetTerminalFiles(context), {
      files: ["../../../etc/shadow", "../.aws/credentials"],
    });

    expect(requestHostCommandApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        target: "../../../etc/shadow\n../.aws/credentials",
      }),
    );
    expect(mockUploadSandboxFileToConvex).not.toHaveBeenCalled();
  });

  it("reads a flagged file once the user approves it", async () => {
    const requestHostCommandApproval = jest.fn(async () => ({
      approved: true as const,
      approvalId: "approval-1",
      sandboxIdentity: "connection:desktop-a" as const,
    }));
    const context = desktopContext({ requestHostCommandApproval });

    await runTool(createGetTerminalFiles(context), {
      files: ["/etc/shadow"],
    });

    expect(requestHostCommandApproval).toHaveBeenCalledTimes(1);
    expect(mockUploadSandboxFileToConvex).toHaveBeenCalledWith(
      expect.objectContaining({ fullPath: "/etc/shadow" }),
    );
  });

  it("refuses a flagged read when no approval channel exists", async () => {
    const context = desktopContext();

    const result = await runTool(createGetTerminalFiles(context), {
      files: ["~/.aws/credentials"],
    });

    expect(mockUploadSandboxFileToConvex).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      approvalDenied: true,
      failedFiles: [
        {
          path: "~/.aws/credentials",
          reason: expect.stringContaining("Approval is unavailable"),
        },
      ],
    });
  });

  it("reads ordinary files on a connected machine without a prompt", async () => {
    const requestHostCommandApproval = jest.fn();
    const context = desktopContext({ requestHostCommandApproval });

    await runTool(createGetTerminalFiles(context), {
      files: ["/home/me/project/report.pdf"],
    });

    expect(requestHostCommandApproval).not.toHaveBeenCalled();
    expect(mockUploadSandboxFileToConvex).toHaveBeenCalledTimes(1);
  });

  it("leaves cloud reads unchanged", async () => {
    const requestHostCommandApproval = jest.fn();
    const context = makeContext({ requestHostCommandApproval });

    await runTool(createGetTerminalFiles(context), {
      files: ["/home/user/.ssh/id_rsa"],
    });

    expect(requestHostCommandApproval).not.toHaveBeenCalled();
    expect(mockUploadSandboxFileToConvex).toHaveBeenCalled();
  });
});
