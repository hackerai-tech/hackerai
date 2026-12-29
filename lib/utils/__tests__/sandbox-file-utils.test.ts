import {
  CURL_PROGRESS_WRITE_OUT,
  recordAttachmentDownloadFailure,
  recordAttachmentDownloadBoundary,
} from "@/lib/ai/tools/utils/attachment-download-diagnostics";
// Passthrough: only the pinned-marker tests replace a worker-resolved address.
jest.mock("../cloud-attachment-dns", () => {
  const actual = jest.requireActual("../cloud-attachment-dns");
  return {
    ...actual,
    resolveCloudAttachmentDnsPin: jest.fn(actual.resolveCloudAttachmentDnsPin),
  };
});
jest.mock("../sandbox-upload-readiness", () => ({
  checkAttachmentReadiness: jest.fn(),
  sampleAttachmentFailureMetrics: jest.fn(async () => ({
    metrics_status: "unavailable",
  })),
}));
jest.mock("server-only", () => ({}), { virtual: true });

import type { UIMessage } from "ai";
import {
  CloudAcquisitionBudget,
  CloudAcquisitionTimeoutError,
  CloudAcquisitionBudgetExhaustedError,
} from "@/lib/ai/tools/utils/cloud-acquisition-budget";
import { phLogger } from "@/lib/posthog/server";
import {
  LocalCommandDispatchError,
  markDesktopStopUnconfirmed,
} from "@/lib/ai/tools/utils/local-sandbox-errors";
import { resolveCloudAttachmentDnsPin } from "../cloud-attachment-dns";
import {
  collectSandboxFiles,
  getSandboxUploadFailureMetadata,
  getSandboxUploadUserMessage,
  prepareLocalDesktopAttachmentsForTrigger,
  recoverProviderVisibleImagesAfterSandboxUploadFailure,
  rewriteSandboxFilePathsInMessages,
  stripLocalDesktopSourcePaths,
  uploadSandboxFiles,
} from "../sandbox-file-utils";

const PRODUCTION_COMMAND_TIMEOUT_MESSAGE =
  "[deadline_exceeded] the operation timed out: This error is likely due to exceeding 'timeoutMs' - the total time a long running request (like command execution or directory watch) can be active.";
const LOCAL_COMMAND_NO_RESPONSE_MESSAGE =
  "Command timeout after 35000ms [connected: 417ms, subscribed: 417ms, published: 613ms, firstMsg: no] connectionId=conn-unresponsive";
// Cloud reservations accept only the private directory their script named.
const reservedCloudPath = (command: string) =>
  `/tmp/${/^name='(hackerai-upload-[0-9a-f-]{36})'$/m.exec(command)?.[1]}/${/^filename='([^']+)'$/m.exec(command)?.[1]}\n`;

it.each(["exit", "disk_full", "fallback"] as const)(
  "retains command context through %s conversion and reports the final fallback rejection",
  async (mode) => {
    const eventSpy = jest.spyOn(phLogger, "event").mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const exitCode = mode === "exit" ? 22 : 23;
    const initial = Object.freeze(
      Object.assign(new Error(`curl: (${exitCode}) transfer failed`), {
        name: "CommandExitError",
        exitCode,
        stderr: `curl: (${exitCode}) transfer failed`,
      }),
    );
    const final = Object.freeze(
      Object.assign(new Error("SDK transfer failed"), { name: "TimeoutError" }),
    );
    let transfers = 0;
    const sandbox = {
      sandboxId: "test-sandbox",
      commands: {
        run: jest.fn(async (command: string) => {
          if (command.startsWith("curl")) {
            transfers++;
            throw mode === "fallback" && transfers > 1 ? final : initial;
          }
          if (command.startsWith("timeout --kill-after"))
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                probe_status: "ok",
                command_uid: 1000,
                command_gid: 1000,
                available_bytes: mode === "disk_full" ? 0 : 10000,
                write_probe_result:
                  mode === "disk_full" ? "disk_full" : "writable",
              }),
            };
          return mode === "disk_full"
            ? { exitCode: 1, stdout: "", stderr: "" }
            : {
                exitCode: 0,
                stdout: reservedCloudPath(command),
                stderr: "",
              };
        }),
      },
    };
    const ensureSandbox = jest.fn(async () => sandbox);
    try {
      const result = await uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://private.example/private?token=DO_NOT_LOG",
            localPath:
              mode === "exit"
                ? "/tmp/private-file"
                : "/home/user/upload/private-file",
          },
        ],
        ensureSandbox,
        {
          logContext: {
            service: "agent-long",
            requestId: "run_test",
            userId: "test-user",
            chatId: "test-chat",
          },
        },
      );
      const expected = {
        attachment_command_diagnostic_version: 1,
        attachment_command_stage: "foreground",
        attachment_command_handle_acquired: false,
        attachment_command_error_kind:
          mode === "fallback" ? "timeout" : "command_exit",
      };
      expect(result.failedCount).toBe(1);
      expect(getSandboxUploadFailureMetadata(result)).toMatchObject(expected);
      const receipts = eventSpy.mock.calls.filter(([event]) =>
        [
          "sandbox_attachment_staging_failed",
          "sandbox_attachment_failure_diagnostics",
        ].includes(event),
      );
      expect(receipts).toHaveLength(2);
      for (const [, fields] of receipts) expect(fields).toMatchObject(expected);
      expect(ensureSandbox).toHaveBeenCalledTimes(1);
      expect(transfers).toBe(mode === "fallback" ? 2 : 1);
      expect(JSON.stringify(receipts)).not.toMatch(
        /DO_NOT_LOG|private\.example|private-file/,
      );
    } finally {
      eventSpy.mockRestore();
      warnSpy.mockRestore();
      infoSpy.mockRestore();
      errorSpy.mockRestore();
    }
  },
);

it.each(["start", "wait"] as const)(
  "delivers finite cloud command %s evidence through existing upload events and terminal metadata without expanding retries",
  async (stage) => {
    jest.useFakeTimers();
    const eventSpy = jest.spyOn(phLogger, "event").mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const failure = Object.freeze(
      Object.assign(new Error(PRODUCTION_COMMAND_TIMEOUT_MESSAGE), {
        name: "TimeoutError",
      }),
    );
    const handle = {
      pid: 987654,
      wait: jest.fn(async () => {
        throw failure;
      }),
      disconnect: jest.fn(),
    };
    let activeCommands = 0;
    let maxActiveCommands = 0;
    const sandbox = {
      sandboxId: "test-sandbox",
      commands: {
        run: jest.fn(async () => {
          if (stage === "start") throw failure;
          activeCommands++;
          maxActiveCommands = Math.max(maxActiveCommands, activeCommands);
          return handle;
        }),
        kill: jest.fn(async () => {
          activeCommands--;
          return true;
        }),
      },
    };
    const ensureSandbox = jest.fn(async () => sandbox);
    const controller = new AbortController();
    try {
      const pending = uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://private.example/private?token=DO_NOT_LOG",
            localPath: "/tmp/private-file",
          },
        ],
        ensureSandbox,
        {
          signal: controller.signal,
          retryAfterReconnectOnTransientFailure: true,
          logContext: {
            service: "agent-long",
            requestId: "run_test",
            userId: "test-user",
            chatId: "test-chat",
          },
        },
      );
      await jest.advanceTimersByTimeAsync(5_000);
      const result = await pending;
      expect(result.failedCount).toBe(1);
      expect(result.retriedAfterReconnect).toBe(true);
      expect(ensureSandbox).toHaveBeenCalledTimes(2);
      expect(sandbox.commands.run).toHaveBeenCalledTimes(6);
      const expected = {
        attachment_command_diagnostic_version: 1,
        attachment_command_stage: stage,
        attachment_command_handle_acquired: stage === "wait",
        attachment_command_error_kind: "timeout",
      };
      const receipts = eventSpy.mock.calls.filter(([event]) =>
        [
          "sandbox_attachment_staging_failed",
          "sandbox_attachment_failure_diagnostics",
        ].includes(event),
      );
      expect(receipts).toHaveLength(4);
      for (const [, fields] of receipts) expect(fields).toMatchObject(expected);
      expect(getSandboxUploadFailureMetadata(result)).toMatchObject(expected);
      const consoleReceipts = errorSpy.mock.calls.flatMap(([value]) => {
        try {
          const parsed =
            typeof value === "string" ? JSON.parse(value) : undefined;
          return parsed?.event === "sandbox_attachment_staging_failed"
            ? [parsed]
            : [];
        } catch {
          return [];
        }
      });
      expect(consoleReceipts).toHaveLength(2);
      for (const fields of consoleReceipts)
        expect(fields).toMatchObject(expected);
      expect(JSON.stringify(receipts)).not.toMatch(
        /DO_NOT_LOG|private\.example|private-file|987654/,
      );
      controller.abort();
      expect(sandbox.commands.kill).toHaveBeenCalledTimes(
        stage === "wait" ? 6 : 0,
      );
      expect(activeCommands).toBe(0);
      expect(maxActiveCommands).toBe(stage === "wait" ? 1 : 0);
      expect(handle.disconnect).toHaveBeenCalledTimes(stage === "wait" ? 6 : 0);
    } finally {
      jest.useRealTimers();
      eventSpy.mockRestore();
      warnSpy.mockRestore();
      infoSpy.mockRestore();
      errorSpy.mockRestore();
    }
  },
);

it.each([
  "E2BAcquisitionError",
  "CloudWorkspaceUnavailableError",
  "private-error-name",
])(
  "retains bounded acquisition diagnostics for %s without retrying",
  async (name) => {
    const ensureSandbox = jest.fn().mockRejectedValue(
      Object.assign(new Error("Cloud workspace temporarily unavailable."), {
        name,
      }),
    );
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await uploadSandboxFiles(
        [1, 2].map((index) => ({
          kind: "url" as const,
          url: `https://example.com/${index}?token=private-token`,
          localPath: `/tmp/private-file-${index}`,
        })),
        ensureSandbox,
        { retryAfterReconnectOnTransientFailure: true },
      );
      expect(result.failedCount).toBe(2);
      expect(result.pathRewrites).toEqual([]);
      expect(ensureSandbox).toHaveBeenCalledTimes(1);
      const metadata = getSandboxUploadFailureMetadata(result);
      expect(metadata).toMatchObject({
        upload_failure_phase: "acquisition",
        upload_failure_reason: "unknown",
        upload_failure_sandbox_readiness_reason: "unknown",
      });
      if (name === "private-error-name") {
        expect(metadata).not.toHaveProperty("upload_failure_error_name");
      } else {
        expect(metadata).toHaveProperty("upload_failure_error_name", name);
      }
      expect(JSON.stringify(metadata)).not.toMatch(
        /private-token|private-file|private-error-name/,
      );
      expect(getSandboxUploadUserMessage(result)).toBe(
        "Failed to upload 2 attachments to the computer. Please try again.",
      );
    } finally {
      errorSpy.mockRestore();
    }
  },
);

const makeLocalMessage = (): UIMessage =>
  ({
    id: "m1",
    role: "user",
    parts: [
      { type: "text", text: "inspect this" },
      {
        type: "file",
        storage: "local-desktop",
        localAttachmentId: "local-1",
        localPath: "/Users/alice/Secrets/report.pdf",
        name: "report.pdf",
        mediaType: "application/pdf",
        size: 123,
      },
    ],
  }) as UIMessage;

describe("desktop-local sandbox file helpers", () => {
  it("marks historical desktop sources without queueing them again", () => {
    const previous = makeLocalMessage();
    const followup = {
      id: "followup",
      role: "user",
      parts: [{ type: "text", text: "continue" }],
    } as UIMessage;
    const original = JSON.stringify(previous);
    const { messages, sandboxFiles } = prepareLocalDesktopAttachmentsForTrigger(
      [previous, followup],
    );

    expect(sandboxFiles).toEqual([]);
    expect(JSON.stringify(messages)).toContain(
      'staging=\\"not_requested_this_run\\"',
    );
    expect(JSON.stringify(messages)).not.toContain("/Users/alice/Secrets");
    expect(JSON.stringify(previous)).toBe(original);
  });

  it("marks an old inline image as unstaged while queueing only the current input", () => {
    const messages = [
      {
        id: "old",
        role: "user",
        parts: [
          {
            type: "file",
            fileId: "image_old",
            url: "https://storage.example/old.png",
            filename: "old.png",
          },
        ],
      },
      {
        id: "new",
        role: "user",
        parts: [
          {
            type: "file",
            fileId: "image_new",
            url: "https://storage.example/new.png",
            filename: "new.png",
          },
        ],
      },
    ] as UIMessage[];
    const sandboxFiles: Parameters<typeof collectSandboxFiles>[1] = [];
    collectSandboxFiles(messages, sandboxFiles, undefined, {
      getAttachmentTagKind: () => "inline-image",
    });

    expect(sandboxFiles).toHaveLength(1);
    expect(sandboxFiles[0]).toMatchObject({
      url: "https://storage.example/new.png",
    });
    const oldTag = messages[0].parts.find((part) => part.type === "text");
    expect(oldTag).toMatchObject({
      text: expect.stringContaining('staging="not_requested_this_run"'),
    });
    expect(oldTag).toMatchObject({
      text: expect.stringContaining('already_visible_to_model="true"'),
    });
  });

  it("removes source paths before persistence", () => {
    const [message] = stripLocalDesktopSourcePaths([makeLocalMessage()]);

    const filePart = message.parts?.find((part: any) => part.type === "file");
    expect(filePart).toMatchObject({
      type: "file",
      storage: "local-desktop",
      localAttachmentId: "local-1",
      name: "report.pdf",
    });
    expect((filePart as any).localPath).toBeUndefined();
  });

  it("prepares trigger messages with staged attachment tags but no source path", () => {
    const { messages, sandboxFiles } = prepareLocalDesktopAttachmentsForTrigger(
      [makeLocalMessage()],
      "/tmp/hackerai-upload",
    );

    expect(sandboxFiles).toHaveLength(1);
    expect(sandboxFiles[0]).toMatchObject({
      kind: "localPath",
      path: "/Users/alice/Secrets/report.pdf",
    });
    expect(sandboxFiles[0].localPath).toMatch(
      /^\/tmp\/hackerai-upload\/[a-f0-9]{64}\/report\.pdf$/,
    );
    expect(JSON.stringify(messages)).not.toContain(
      "/Users/alice/Secrets/report.pdf",
    );
    expect(
      messages[0].parts?.some(
        (part: any) =>
          part.type === "text" &&
          part.text ===
            `<attachment filename="report.pdf" local_path="${sandboxFiles[0].localPath}" staging="requested_this_run" />`,
      ),
    ).toBe(true);
  });

  it("gives same-named desktop attachments distinct stable sandbox paths", () => {
    const first = makeLocalMessage();
    const second = {
      ...first.parts?.[1],
      localPath: "/Users/alice/Other/report.pdf",
    };
    first.parts?.push(second as never);

    const { messages, sandboxFiles } = prepareLocalDesktopAttachmentsForTrigger(
      [first],
      "/tmp/hackerai-upload",
    );

    expect(sandboxFiles).toHaveLength(2);
    expect(new Set(sandboxFiles.map((file) => file.localPath)).size).toBe(2);
    expect(
      sandboxFiles.every((file) => file.localPath.endsWith("/report.pdf")),
    ).toBe(true);
    const tags = messages[0].parts?.filter(
      (part: any) => part.type === "text" && part.text.includes("<attachment"),
    );
    expect(tags?.[0]).toEqual({
      type: "text",
      text: sandboxFiles
        .map(
          (file) =>
            `<attachment filename="report.pdf" local_path="${file.localPath}" staging="requested_this_run" />`,
        )
        .join("\n"),
    });
  });

  it("keeps historical same-named stored attachments on distinct paths", () => {
    const messages = [
      {
        id: "old-message",
        role: "user",
        parts: [
          {
            type: "file",
            fileId: "file-old",
            url: "https://storage.example/old-report.pdf",
            name: "report.pdf",
          },
        ],
      },
      {
        id: "new-message",
        role: "user",
        parts: [
          {
            type: "file",
            fileId: "file-new",
            url: "https://storage.example/new-report.pdf",
            name: "report.pdf",
          },
        ],
      },
    ] as UIMessage[];
    const sandboxFiles: Parameters<typeof collectSandboxFiles>[1] = [];

    collectSandboxFiles(messages, sandboxFiles, "/home/user/upload");

    expect(sandboxFiles).toHaveLength(1);
    const oldTag = (messages[0].parts?.[1] as { text: string }).text;
    const newTag = (messages[1].parts?.[1] as { text: string }).text;
    const oldPath = oldTag.match(/local_path="([^"]+)"/)?.[1];
    const newPath = newTag.match(/local_path="([^"]+)"/)?.[1];
    expect(oldPath).toMatch(
      /^\/home\/user\/upload\/[a-f0-9]{64}\/report\.pdf$/,
    );
    expect(oldTag).toContain(
      'legacy_fallback_path="/home/user/upload/report.pdf"',
    );
    expect(oldTag).toContain(
      'use_legacy_fallback_only_if_primary_missing="true"',
    );
    expect(newPath).toBe(sandboxFiles[0].localPath);
    expect(newPath).not.toBe(oldPath);
    expect(newTag).not.toContain("legacy_fallback_path");
    expect(oldTag).toContain('staging="not_requested_this_run"');
    expect(newTag).toContain('staging="requested_this_run"');
  });

  it("copies desktop-local files through the local sandbox instead of downloading", async () => {
    const copyLocal = jest.fn().mockResolvedValue(undefined);
    const downloadFromUrl = jest.fn();

    const result = await uploadSandboxFiles(
      [
        {
          kind: "localPath",
          path: "/Users/alice/Secrets/report.pdf",
          localPath: "/tmp/hackerai-upload/report.pdf",
        },
      ],
      async () => ({
        files: { copyLocal, downloadFromUrl },
      }),
    );

    expect(result.failedCount).toBe(0);
    expect(copyLocal).toHaveBeenCalledWith(
      "/Users/alice/Secrets/report.pdf",
      "/tmp/hackerai-upload/report.pdf",
    );
    expect(downloadFromUrl).not.toHaveBeenCalled();
  });

  it("redacts desktop source paths from staging failure logs", async () => {
    const sourcePath = "/Users/alice/Secrets/report.pdf";
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});

    try {
      await uploadSandboxFiles(
        [
          {
            kind: "localPath",
            path: sourcePath,
            localPath: "/tmp/hackerai-upload/report.pdf",
          },
        ],
        async () => ({
          files: {
            copyLocal: jest
              .fn()
              .mockRejectedValue(
                new Error(`Failed to copy ${sourcePath}: permission denied`),
              ),
          },
        }),
      );

      const logged = consoleErrorSpy.mock.calls
        .map((call) => JSON.stringify(call))
        .join("\n");
      expect(logged).not.toContain(sourcePath);
      expect(logged).toContain("[redacted-local-path]");
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("redacts source and destination paths from staging failure diagnostics", async () => {
    const sourceUrl =
      "https://storage.example.com/object-key/private-report.pdf?X-Amz-Credential=opaque&X-Amz-Signature=secret";
    const localPath = "/home/user/upload/private-report.pdf";
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});

    try {
      const result = await uploadSandboxFiles(
        [
          {
            kind: "url",
            url: sourceUrl,
            localPath,
          },
        ],
        async () => ({
          files: {
            downloadFromUrl: jest
              .fn()
              .mockRejectedValue(
                new Error(
                  `Failed to download ${sourceUrl} to C:\\sandbox\\private-report.pdf: timed out`,
                ),
              ),
          },
        }),
      );

      const normalizedLogCalls = consoleErrorSpy.mock.calls.map((call) =>
        call.map((value) =>
          value instanceof Error ? { message: value.message } : value,
        ),
      );
      const diagnostics = JSON.stringify({
        logged: normalizedLogCalls,
        metadata: getSandboxUploadFailureMetadata(result),
      });
      expect(diagnostics).not.toContain("X-Amz-Credential");
      expect(diagnostics).not.toContain("X-Amz-Signature");
      expect(diagnostics).not.toContain("opaque");
      expect(diagnostics).not.toContain("secret");
      expect(diagnostics).not.toContain("storage.example.com");
      expect(diagnostics).not.toContain("object-key");
      expect(diagnostics).not.toContain("private-report.pdf");
      expect(diagnostics).not.toContain(localPath);
      expect(diagnostics).toContain("[redacted-url]");
      expect(diagnostics).toContain("[redacted-destination-path]");
      expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
        upload_failure_kind: "url",
        upload_failure_protocol: "https",
        upload_failure_url_length: sourceUrl.length,
      });
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("retries url uploads at a unique writable path when /tmp is not writable", async () => {
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const downloadFromUrl = jest
      .fn()
      .mockRejectedValueOnce(
        new Error(
          "Failed to download file: mkdir: cannot create directory '/tmp/hackerai-upload': Permission denied",
        ),
      )
      .mockResolvedValueOnce(undefined);
    const run = jest.fn().mockResolvedValue({
      exitCode: 0,
      stdout: "/home/alice/hackerai-upload/fallback.a1b2c3/report.pdf",
      stderr: "",
    });

    try {
      const result = await uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/report.pdf",
            localPath: "/tmp/hackerai-upload/report.pdf",
          },
        ],
        async () => ({
          commands: { run },
          files: { downloadFromUrl },
        }),
      );

      expect(result).toEqual({
        failedCount: 0,
        pathRewrites: [
          {
            from: "/tmp/hackerai-upload/report.pdf",
            to: "/home/alice/hackerai-upload/fallback.a1b2c3/report.pdf",
          },
        ],
      });
      expect(downloadFromUrl).toHaveBeenCalledWith(
        "https://example.com/report.pdf",
        "/tmp/hackerai-upload/report.pdf",
      );
      expect(downloadFromUrl).toHaveBeenCalledWith(
        "https://example.com/report.pdf",
        "/home/alice/hackerai-upload/fallback.a1b2c3/report.pdf",
      );
      expect(run).toHaveBeenCalledWith(
        expect.stringContaining('dir="$root/fallback-'),
        { displayName: "" },
      );
      expect(run).toHaveBeenCalledWith(
        expect.stringContaining('mkdir "$dir" 2>/dev/null || continue'),
        { displayName: "" },
      );
    } finally {
      consoleWarnSpy.mockRestore();
    }
  });

  it.each([
    [
      "/system/bin/sh: curl: inaccessible or not found",
      127,
      "attachment_client_not_executable",
      "attachment transfer tool",
    ],
    [
      "/system/bin/sh: curl: inaccessible or not found",
      126,
      "attachment_transfer_failed",
      "Failed to upload",
    ],
    [
      "unclassified failure",
      127,
      "attachment_transfer_failed",
      "Failed to upload",
    ],
    ["Permission denied", 1, "attachment_permission_denied", "permissions"],
  ])(
    "reports the terminal URL fallback failure %s (exit %i)",
    async (message, exitCode, reason, guidance) => {
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      const downloadFromUrl = jest
        .fn()
        .mockRejectedValueOnce(
          Object.assign(
            new Error("Failed to download file: Permission denied"),
            {
              exitCode: 1,
            },
          ),
        )
        .mockRejectedValueOnce(
          Object.assign(new Error(`Failed to download file: ${message}`), {
            exitCode,
          }),
        );
      const run = jest.fn().mockResolvedValue({
        exitCode: 0,
        stdout: "/home/alice/hackerai-upload/fallback/report.pdf",
        stderr: "",
      });
      const ensure = jest.fn(async () => ({
        sandboxKind: "centrifugo",
        files: { downloadFromUrl },
        commands: { run },
      }));
      try {
        const result = await uploadSandboxFiles(
          [
            {
              kind: "url",
              url: "https://example.com/report.pdf",
              localPath: "/tmp/hackerai-upload/report.pdf",
            },
          ],
          ensure,
          { retryAfterReconnectOnTransientFailure: true },
        );
        expect(result.failedCount).toBe(1);
        expect(result.pathRewrites).toEqual([]);
        expect(ensure).toHaveBeenCalledTimes(1);
        expect(downloadFromUrl).toHaveBeenCalledTimes(2);
        expect(run).toHaveBeenCalledTimes(1);
        expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
          upload_failure_reason: reason,
          upload_failure_transient_sandbox_command: false,
        });
        expect(result.failureDetails?.[0]?.exitCode).toBe(exitCode);
        expect(getSandboxUploadUserMessage(result)).toContain(guidance);
        expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toMatchObject({
          event: "sandbox_attachment_staging_failed",
          failure_reason: reason,
          failure_exit_code: exitCode,
        });
        const fallback = warnSpy.mock.calls
          .map(([value]) => JSON.parse(String(value)))
          .find((event) => event.fallback_outcome === "failed");
        expect(fallback).toMatchObject({
          initial_failure_reason: "attachment_permission_denied",
          initial_failure_exit_code: 1,
          final_failure_reason: reason,
          final_failure_exit_code: exitCode,
        });
      } finally {
        errorSpy.mockRestore();
        warnSpy.mockRestore();
      }
    },
  );

  it("omits client selection from a classified E2B curl exit 127", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const run = jest.fn().mockResolvedValue({
      stdout: "",
      stderr: "/bin/sh: curl: inaccessible or not found",
      exitCode: 127,
    });
    try {
      const result = await uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/report.pdf",
            localPath: "/home/user/upload/report.pdf",
          },
        ],
        async () => ({ files: {}, commands: { run } }),
      );
      expect(run).toHaveBeenCalledTimes(1);
      expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
        upload_failure_reason: "attachment_client_not_executable",
        upload_failure_sandbox_provider: "e2b",
        attachment_download_exit_code: 127,
      });
      // The generic route selects no client, so its receipt has no reason.
      expect(
        Object.keys(getSandboxUploadFailureMetadata(result) ?? {}).filter(
          (key) => key.startsWith("attachment_client_selection_"),
        ),
      ).toEqual([]);
    } finally {
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it("logs the final copy exit status when the fallback upload path also fails", async () => {
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const copyLocal = jest
      .fn()
      .mockRejectedValueOnce(
        Object.assign(
          new Error("Failed to prepare local file: permission denied"),
          { exitCode: 1 },
        ),
      )
      .mockRejectedValueOnce(
        Object.assign(
          new Error(
            "Failed to prepare local file: No such file or directory /private/report.pdf",
          ),
          { exitCode: 2 },
        ),
      );
    try {
      const result = await uploadSandboxFiles(
        [
          {
            kind: "localPath",
            path: "/private/report.pdf",
            localPath: "/tmp/hackerai-upload/report.pdf",
          },
        ],
        async () => ({
          files: { copyLocal },
          commands: {
            run: jest.fn().mockResolvedValue({
              exitCode: 0,
              stdout: "/home/alice/hackerai-upload/fallback/report.pdf",
              stderr: "",
            }),
          },
        }),
      );
      expect(copyLocal).toHaveBeenCalledTimes(2);
      expect(result.failedCount).toBe(1);
      expect(result.pathRewrites).toEqual([]);
      expect(
        JSON.parse(String(consoleErrorSpy.mock.calls[0]?.[0])),
      ).toMatchObject({
        event: "sandbox_attachment_staging_failed",
        failure_exit_code: 2,
        local_copy_failure_reason: "path_missing",
      });
      expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
        upload_failure_local_copy_reason: "path_missing",
      });
      expect(JSON.stringify(consoleErrorSpy.mock.calls)).not.toContain(
        "report.pdf",
      );
    } finally {
      consoleErrorSpy.mockRestore();
      consoleWarnSpy.mockRestore();
    }
  });

  it("selects restart guidance when a later attachment has the verified Desktop failure", () => {
    const firstFailure = {
      kind: "localPath",
      reason: "attachment_disk_full",
      error: "",
      exitCode: 1,
      transientSandboxCommand: false,
      sandboxReadinessReason: "unknown",
    } as const;
    const result = { failedCount: 2, pathRewrites: [] };

    expect(
      getSandboxUploadUserMessage({
        ...result,
        failureDetails: [
          firstFailure,
          { ...firstFailure, reason: "attachment_permission_denied" },
        ],
      }),
    ).toContain("has no space");

    expect(
      getSandboxUploadUserMessage({
        ...result,
        failureDetails: [
          firstFailure,
          { ...firstFailure, reason: "desktop_stop_unconfirmed" },
        ],
      }),
    ).toContain("Quit and reopen HackerAI Desktop");
  });

  it("preserves verified Desktop restart guidance through the fallback copy wrapper", async () => {
    const fallback = markDesktopStopUnconfirmed(
      new Error("The native terminal rejected the command"),
    );
    const copyLocal = jest
      .fn()
      .mockRejectedValueOnce(new Error("Permission denied"))
      .mockRejectedValueOnce(fallback);
    const sandbox = {
      files: { copyLocal },
      commands: {
        run: jest.fn().mockResolvedValue({
          exitCode: 0,
          stdout: "/home/alice/hackerai-upload/fallback/report.pdf",
          stderr: "",
        }),
      },
    };

    const result = await uploadSandboxFiles(
      [
        {
          kind: "localPath",
          path: "/private/report.pdf",
          localPath: "/tmp/hackerai-upload/report.pdf",
        },
      ],
      async () => sandbox,
    );

    expect(copyLocal).toHaveBeenCalledTimes(2);
    expect(result.failedCount).toBe(1);
    expect(getSandboxUploadUserMessage(result)).toContain(
      "Quit and reopen HackerAI Desktop",
    );
    expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
      upload_failure_reason: "desktop_stop_unconfirmed",
    });
  });

  it("normalizes thrown E2B curl write errors and retries in a writable directory", async () => {
    jest.useFakeTimers();
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    let reservedPath = "";
    const run = jest.fn(async (command: string) => {
      if (command.includes("curl") && command.includes("/home/user/upload")) {
        const error = new Error("exit status 23") as Error & {
          exitCode: number;
          stdout: string;
          stderr: string;
        };
        error.exitCode = 23;
        error.stdout = "";
        error.stderr = "curl: (23) Failure writing output to destination";
        throw error;
      }

      if (command.includes("for base in")) {
        reservedPath = reservedCloudPath(command).trim();
        // A login profile may write around the reserved path.
        return {
          exitCode: 0,
          stdout: `profile banner\n${reservedPath}\nlogout\n`,
          stderr: "",
        };
      }

      if (
        command.includes("curl") &&
        command.includes("/tmp/hackerai-upload")
      ) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }

      if (command.includes("df -h /home/user")) {
        return {
          exitCode: 0,
          stdout: "Filesystem Size Used Avail Use% Mounted on\n",
          stderr: "",
        };
      }

      return { exitCode: 0, stdout: "", stderr: "" };
    });

    try {
      const pendingResult = uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/report.pdf",
            localPath: "/home/user/upload/report.pdf",
          },
        ],
        async () => ({
          commands: { run },
        }),
      );
      await jest.advanceTimersByTimeAsync(1_500);
      const result = await pendingResult;

      expect(reservedPath).toMatch(
        /^\/tmp\/hackerai-upload-[0-9a-f-]{36}\/report\.pdf$/,
      );
      expect(result).toEqual({
        failedCount: 0,
        pathRewrites: [
          { from: "/home/user/upload/report.pdf", to: reservedPath },
        ],
      });

      const homeCurlAttempts = run.mock.calls.filter(([command]) =>
        String(command).includes("-o '/home/user/upload/report.pdf'"),
      );
      const fallbackCurlAttempts = run.mock.calls.filter(([command]) =>
        String(command).includes(`-o '${reservedPath}'`),
      );
      expect(homeCurlAttempts).toHaveLength(1);
      expect(fallbackCurlAttempts).toHaveLength(1);
    } finally {
      jest.useRealTimers();
      consoleWarnSpy.mockRestore();
    }
  });

  it.each([
    ["No space left on device", "attachment_disk_full", "Free some disk space"],
    ["Permission denied", "attachment_permission_denied", "permissions"],
    ["Read-only file system", "attachment_permission_denied", "permissions"],
    [
      "Failure writing output to destination",
      "attachment_write_failed",
      "disk space",
    ],
  ])(
    "preserves %s when the writable-directory probe throws",
    async (stderr, reason, guidance) => {
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const run = jest.fn(async (command: string) => {
        if (command.startsWith("curl")) {
          throw Object.assign(new Error("exit status 23"), {
            exitCode: 23,
            stderr: `curl: (23) ${stderr}`,
            stdout: "",
          });
        }
        if (command.includes("for base in")) {
          throw Object.assign(new Error("exit status 1"), { exitCode: 1 });
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      });
      try {
        const result = await uploadSandboxFiles(
          [
            {
              kind: "url",
              url: "https://storage.example.com/private.zip?token=secret",
              localPath: "/home/user/upload/private.zip",
            },
          ],
          async () => ({ commands: { run } }),
        );
        expect(result.failedCount).toBe(1);
        expect(result.failureDetails?.[0]).toMatchObject({
          reason,
          exitCode: 23,
        });
        expect(getSandboxUploadUserMessage(result)).toContain(guidance);
        expect(
          run.mock.calls.filter(([command]) => command.startsWith("curl")),
        ).toHaveLength(1);
        expect(JSON.stringify(errorSpy.mock.calls)).not.toMatch(
          /private.zip|token=secret/,
        );
      } finally {
        errorSpy.mockRestore();
      }
    },
  );

  it("preserves cancellation during the fallback-directory probe", async () => {
    const controller = new AbortController();
    const stop = new Error("user stopped");
    const downloadFromUrl = jest
      .fn()
      .mockRejectedValue(new Error("curl: (23) Permission denied"));
    const run = jest.fn(async () => {
      controller.abort(stop);
      throw new Error("exit status 1");
    });
    await expect(
      uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/file",
            localPath: "/home/user/upload/file",
          },
        ],
        async () => ({ commands: { run }, files: { downloadFromUrl } }),
        { signal: controller.signal },
      ),
    ).rejects.toBe(stop);
  });

  it.each([
    "ENOSPC: no space left on device",
    "Failed to prepare local file: disk quota exceeded",
  ])("reports local attachment disk exhaustion: %s", async (message) => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const copyLocal = jest.fn().mockRejectedValue(new Error(message));
    const run = jest.fn().mockRejectedValue(new Error("exit status 1"));
    try {
      const result = await uploadSandboxFiles(
        [
          {
            kind: "localPath",
            path: "/private/report.txt",
            localPath: "/tmp/hackerai-upload/report.txt",
          },
        ],
        async () => ({ commands: { run }, files: { copyLocal } }),
      );
      expect(result.failureDetails?.[0].reason).toBe("attachment_disk_full");
      expect(getSandboxUploadUserMessage(result)).toContain(
        "Free some disk space",
      );
      expect(copyLocal).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("retries transient E2B command-channel handshake timeouts", async () => {
    jest.useFakeTimers();
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const run = jest
      .fn()
      .mockRejectedValueOnce(
        new Error("2: [unknown] Request handshake timed out after 60000ms"),
      )
      .mockRejectedValueOnce(
        new Error("2: [unknown] Request handshake timed out after 60000ms"),
      )
      .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" });

    try {
      const pendingResult = uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/screenshot.png",
            localPath: "/home/user/upload/screenshot.png",
          },
        ],
        async () => ({
          commands: { run },
        }),
      );
      await jest.advanceTimersByTimeAsync(5_000);
      const result = await pendingResult;

      expect(result).toEqual({ failedCount: 0, pathRewrites: [] });
      expect(run).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
      consoleWarnSpy.mockRestore();
    }
  });

  it("retries only after the Desktop command relay reports not subscribed", async () => {
    jest.useFakeTimers();
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const run = jest
      .fn()
      .mockRejectedValueOnce(
        new Error(
          "Local sandbox connection conn-1 is not subscribed to the command relay.",
        ),
      )
      .mockResolvedValueOnce({ exitCode: 0, stdout: "", stderr: "" });

    try {
      const pendingResult = uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/screenshot.png",
            localPath: "/home/user/upload/screenshot.png",
          },
        ],
        async () => ({ commands: { run } }),
      );
      await jest.advanceTimersByTimeAsync(5_000);

      await expect(pendingResult).resolves.toEqual({
        failedCount: 0,
        pathRewrites: [],
      });
      expect(run).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
      consoleWarnSpy.mockRestore();
    }
  });

  it("refreshes the sandbox once after exhausted transient upload command failures", async () => {
    jest.useFakeTimers();
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const consoleInfoSpy = jest
      .spyOn(console, "info")
      .mockImplementation(() => {});
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const firstRun = jest
      .fn()
      .mockRejectedValue(
        new Error("2: [unknown] Request handshake timed out after 60000ms"),
      );
    const refreshedRun = jest
      .fn()
      .mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    const ensureSandbox = jest.fn(async (options?: { refresh?: boolean }) => ({
      commands: { run: options?.refresh ? refreshedRun : firstRun },
    }));

    try {
      const pendingResult = uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/screenshot.png",
            localPath: "/home/user/upload/screenshot.png",
          },
        ],
        ensureSandbox,
        { retryAfterReconnectOnTransientFailure: true },
      );
      await jest.advanceTimersByTimeAsync(5_000);
      const result = await pendingResult;

      expect(result).toEqual({
        failedCount: 0,
        pathRewrites: [],
        retriedAfterReconnect: true,
      });
      expect(firstRun).toHaveBeenCalledTimes(3);
      expect(refreshedRun).toHaveBeenCalledTimes(1);
      expect(ensureSandbox).toHaveBeenCalledTimes(2);
      expect(ensureSandbox.mock.calls[1][0]).toMatchObject({
        refresh: true,
        reason: "attachment_staging_transient_command_failure",
      });
      expect(
        consoleInfoSpy.mock.calls
          .map(([line]) => JSON.parse(String(line)))
          .find(
            (event) =>
              event.event === "sandbox_attachment_reconnect_retry_completed",
          ),
      ).toMatchObject({
        recovery_strategy: "reconnect",
        initial_failure_reason: "command_channel_failure",
        initial_failure_reason_counts: { command_channel_failure: 1 },
        retry_outcome: "succeeded",
        retry_total_count: 1,
        retry_failed_count: 0,
        retry_failure_reason_counts: {},
        retry_same_sandbox: null,
      });
    } finally {
      jest.useRealTimers();
      consoleWarnSpy.mockRestore();
      consoleInfoSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  it("records when a reconnect retry completes with attachment failures", async () => {
    jest.useFakeTimers();
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const consoleInfoSpy = jest
      .spyOn(console, "info")
      .mockImplementation(() => {});
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const commandFailure = new Error(
      "2: [unknown] Request handshake timed out after 60000ms",
    );
    const firstRun = jest.fn().mockRejectedValue(commandFailure);
    const retryFailure = new Error("curl: (6) Could not resolve host");
    const refreshedRun = jest.fn().mockRejectedValue(retryFailure);
    const ensureSandbox = jest.fn(async (options?: { refresh?: boolean }) => ({
      commands: { run: options?.refresh ? refreshedRun : firstRun },
    }));

    try {
      const pendingResult = uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/screenshot.png",
            localPath: "/home/user/upload/screenshot.png",
          },
        ],
        ensureSandbox,
        { retryAfterReconnectOnTransientFailure: true },
      );
      await jest.advanceTimersByTimeAsync(5_000);
      const result = await pendingResult;

      expect(result).toMatchObject({
        failedCount: 1,
        retriedAfterReconnect: true,
      });
      const retryEvent = consoleWarnSpy.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line))
        .find(
          (event) =>
            event.event === "sandbox_attachment_reconnect_retry_completed",
        );
      expect(retryEvent).toMatchObject({
        recovery_strategy: "reconnect",
        initial_failure_reason: "command_channel_failure",
        initial_failure_reason_counts: { command_channel_failure: 1 },
        retry_outcome: "failed",
        retry_total_count: 1,
        retry_failed_count: 1,
        retry_failure_reason_counts: { attachment_dns_failure: 1 },
        retry_same_sandbox: null,
      });
      expect(JSON.stringify(retryEvent)).not.toMatch(
        /example\.com|screenshot|upload/,
      );
    } finally {
      jest.useRealTimers();
      consoleWarnSpy.mockRestore();
      consoleInfoSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  it("does not count an unattempted retry when sandbox refresh fails", async () => {
    jest.useFakeTimers();
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const commandFailure = new Error(
      "2: [unknown] Request handshake timed out after 60000ms",
    );
    const firstRun = jest.fn().mockRejectedValue(commandFailure);
    const ensureSandbox = jest
      .fn()
      .mockImplementationOnce(async () => ({ commands: { run: firstRun } }))
      .mockRejectedValueOnce(new Error("Sandbox operation timed out"));

    try {
      const pendingResult = uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/screenshot.png",
            localPath: "/home/user/upload/screenshot.png",
          },
        ],
        ensureSandbox,
        { retryAfterReconnectOnTransientFailure: true },
      );
      await jest.advanceTimersByTimeAsync(5_000);
      const result = await pendingResult;

      expect(result).toMatchObject({
        failedCount: 1,
        retriedAfterReconnect: true,
      });
      const refreshEvent = consoleWarnSpy.mock.calls
        .map(([line]) => String(line))
        .filter((line) => line.startsWith("{"))
        .map((line) => JSON.parse(line))
        .find(
          (event) =>
            event.event === "sandbox_attachment_reconnect_refresh_failed",
        );
      expect(refreshEvent).toMatchObject({
        initial_failure_reason: "command_channel_failure",
        initial_failure_reason_counts: { command_channel_failure: 1 },
        retry_outcome: "refresh_failed",
        retry_total_count: 0,
        retry_failed_count: 0,
        refresh_failure_reason: "operation_timeout",
      });
      expect(refreshEvent?.retry_failure_reason_counts).toEqual({});
    } finally {
      jest.useRealTimers();
      consoleWarnSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  // Staging again re-sends every attachment. A transfer that was published
  // and may still be writing its destination must never be sent twice.
  it.each([
    ["alone", []],
    [
      "next to a failure that never reached the host",
      ["2: [unknown] Request handshake timed out after 60000ms"],
    ],
  ])(
    "never stages again after a transfer whose outcome is unknown (%s)",
    async (_name, otherFailures) => {
      const consoleErrorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const downloadFromUrl = jest.fn(async (url: string) => {
        if (url.endsWith("/published.png"))
          throw new LocalCommandDispatchError(
            new Error(LOCAL_COMMAND_NO_RESPONSE_MESSAGE),
            true,
            false,
            true,
          );
        throw new Error(otherFailures[0]);
      });
      const ensureSandbox = jest.fn(async () => ({
        files: { downloadFromUrl },
        commands: { run: jest.fn() },
        getConnectionId: () => "conn-desktop",
      }));
      const files = [
        "https://example.com/published.png",
        ...otherFailures.map(() => "https://example.com/unsent.png"),
      ].map((url) => ({
        kind: "url" as const,
        url,
        localPath: `/home/user/upload/${url.split("/").pop()}`,
      }));

      try {
        const result = await uploadSandboxFiles(files, ensureSandbox, {
          retryAfterReconnectOnTransientFailure: true,
        });

        expect(result.failedCount).toBe(files.length);
        expect(result.retriedAfterReconnect).toBeUndefined();
        expect(ensureSandbox).toHaveBeenCalledTimes(1);
        expect(
          downloadFromUrl.mock.calls.filter(([url]) =>
            url.endsWith("/published.png"),
          ),
        ).toHaveLength(1);
      } finally {
        consoleErrorSpy.mockRestore();
      }
    },
  );

  it("never stages again after a fallback transfer whose outcome is unknown", async () => {
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const downloadFromUrl = jest.fn(async (url: string, localPath: string) => {
      if (url.endsWith("/unsent.png"))
        throw new Error(
          "2: [unknown] Request handshake timed out after 60000ms",
        );
      // The first path is unwritable; the fallback transfer was published.
      if (localPath.startsWith("/home/user/upload/"))
        throw new Error("curl: (23) Failure writing output: permission denied");
      throw new LocalCommandDispatchError(
        new Error(LOCAL_COMMAND_NO_RESPONSE_MESSAGE),
        true,
        false,
        true,
      );
    });
    const ensureSandbox = jest.fn(async () => ({
      files: { downloadFromUrl },
      commands: {
        run: jest.fn(async () => ({
          stdout: "/tmp/fallback-published.png",
          stderr: "",
          exitCode: 0,
        })),
      },
      getConnectionId: () => "conn-desktop",
    }));
    const files = ["published.png", "unsent.png"].map((name) => ({
      kind: "url" as const,
      url: `https://example.com/${name}`,
      localPath: `/home/user/upload/${name}`,
    }));

    try {
      const result = await uploadSandboxFiles(files, ensureSandbox, {
        retryAfterReconnectOnTransientFailure: true,
      });

      expect(result.failedCount).toBe(2);
      expect(result.retriedAfterReconnect).toBeUndefined();
      expect(ensureSandbox).toHaveBeenCalledTimes(1);
      expect(
        downloadFromUrl.mock.calls.filter(
          ([, localPath]) => localPath === "/tmp/fallback-published.png",
        ),
      ).toHaveLength(1);
    } finally {
      consoleErrorSpy.mockRestore();
      consoleWarnSpy.mockRestore();
    }
  });

  it("quarantines an unresponsive local connection before reacquiring the sandbox", async () => {
    jest.useFakeTimers();
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const firstRun = jest
      .fn()
      .mockRejectedValue(new Error(LOCAL_COMMAND_NO_RESPONSE_MESSAGE));
    const refreshedRun = jest
      .fn()
      .mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    const ensureSandbox = jest.fn(async (options?: { refresh?: boolean }) => ({
      commands: { run: options?.refresh ? refreshedRun : firstRun },
      getConnectionId: () => "conn-unresponsive",
    }));

    try {
      const pendingResult = uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/screenshot.png",
            localPath: "/home/user/upload/screenshot.png",
          },
        ],
        ensureSandbox,
        { retryAfterReconnectOnTransientFailure: true },
      );
      await jest.advanceTimersByTimeAsync(5_000);
      const result = await pendingResult;

      expect(result.failedCount).toBe(0);
      expect(ensureSandbox).toHaveBeenCalledTimes(2);
      expect(ensureSandbox.mock.calls[1][0]).toEqual({
        refresh: true,
        reason: "attachment_staging_transient_command_failure",
        excludeConnectionId: "conn-unresponsive",
      });
    } finally {
      jest.useRealTimers();
      consoleWarnSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  it("preserves the no-response cause when connection quarantine blocks reacquisition", async () => {
    jest.useFakeTimers();
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const run = jest
      .fn()
      .mockRejectedValue(new Error(LOCAL_COMMAND_NO_RESPONSE_MESSAGE));
    const ensureSandbox = jest
      .fn()
      .mockResolvedValueOnce({
        commands: { run },
        getConnectionId: () => "conn-unresponsive",
      })
      .mockRejectedValueOnce(new Error("Selected connection is unavailable"));

    try {
      const pendingResult = uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/screenshot.png",
            localPath: "/home/user/upload/screenshot.png",
          },
        ],
        ensureSandbox,
        { retryAfterReconnectOnTransientFailure: true },
      );
      await jest.advanceTimersByTimeAsync(5_000);
      const result = await pendingResult;

      expect(result.failedCount).toBe(1);
      expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
        upload_failure_reason: "local_command_no_response",
        upload_failure_transient_sandbox_command: true,
        upload_retried_after_reconnect: true,
      });
      expect(getSandboxUploadUserMessage(result)).toContain(
        "Reconnect it in Remote Control",
      );
    } finally {
      jest.useRealTimers();
      consoleWarnSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  it("refreshes the sandbox after production deadline_exceeded upload command timeouts", async () => {
    jest.useFakeTimers();
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const firstRun = jest
      .fn()
      .mockRejectedValue(new Error(PRODUCTION_COMMAND_TIMEOUT_MESSAGE));
    const refreshedRun = jest
      .fn()
      .mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    const ensureSandbox = jest.fn(async (options?: { refresh?: boolean }) => ({
      commands: { run: options?.refresh ? refreshedRun : firstRun },
    }));

    try {
      const pendingResult = uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/screenshot.png",
            localPath: "/home/user/upload/screenshot.png",
          },
        ],
        ensureSandbox,
        { retryAfterReconnectOnTransientFailure: true },
      );
      await jest.advanceTimersByTimeAsync(5_000);
      const result = await pendingResult;

      expect(result).toEqual({
        failedCount: 0,
        pathRewrites: [],
        retriedAfterReconnect: true,
      });
      expect(firstRun).toHaveBeenCalledTimes(3);
      expect(refreshedRun).toHaveBeenCalledTimes(1);
      expect(ensureSandbox).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
      consoleWarnSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  it.each([
    [
      "Sandbox operation timed out. The sandbox may be overloaded. Please try again.",
      "operation_timeout",
      "reconnect",
    ],
    [
      "Failed creating persistent sandbox: The operation was aborted due to timeout",
      "operation_timeout",
      "reconnect",
    ],
    [
      "Failed creating persistent sandbox: 500: Failed to place sandbox",
      "placement_failure",
      "reconnect",
    ],
  ])(
    "refreshes once after retryable sandbox acquisition failure %s",
    async (errorMessage, failureReason, recoveryStrategy) => {
      const consoleWarnSpy = jest
        .spyOn(console, "warn")
        .mockImplementation(() => {});
      const consoleInfoSpy = jest
        .spyOn(console, "info")
        .mockImplementation(() => {});
      const downloadFromUrl = jest.fn().mockResolvedValue(undefined);
      const ensureSandbox = jest
        .fn()
        .mockRejectedValueOnce(new Error(errorMessage))
        .mockResolvedValueOnce({ files: { downloadFromUrl } });

      try {
        const result = await uploadSandboxFiles(
          [
            {
              kind: "url",
              url: "https://example.com/screenshot.png",
              localPath: "/home/user/upload/screenshot.png",
            },
          ],
          ensureSandbox,
          {
            retryAfterReconnectOnTransientFailure: true,
            logContext: {
              service: "agent-long",
              requestId: "run-123",
              userId: "user-123",
              chatId: "chat-123",
            },
          },
        );

        expect(result).toEqual({
          failedCount: 0,
          pathRewrites: [],
          retriedAfterReconnect: true,
        });
        expect(ensureSandbox).toHaveBeenCalledTimes(2);
        expect(ensureSandbox.mock.calls[1][0]).toEqual({
          refresh: true,
          reason: "attachment_staging_sandbox_acquisition_failure",
        });
        expect(downloadFromUrl).toHaveBeenCalledTimes(1);

        const scheduledLog = JSON.parse(
          String(
            consoleWarnSpy.mock.calls.find(([value]) =>
              String(value).includes(
                "sandbox_attachment_acquisition_retry_scheduled",
              ),
            )?.[0],
          ),
        );
        expect(scheduledLog).toMatchObject({
          level: "warn",
          event: "sandbox_attachment_acquisition_retry_scheduled",
          service: "agent-long",
          request_id: "run-123",
          user_id: "user-123",
          chat_id: "chat-123",
          initial_failure_reason: failureReason,
          final_failure_reason: null,
          recovery_strategy: recoveryStrategy,
        });
        expect(
          consoleInfoSpy.mock.calls.some(([value]) =>
            String(value).includes("sandbox_attachment_acquisition_recovered"),
          ),
        ).toBe(true);
        expect(JSON.stringify(scheduledLog)).not.toContain(errorMessage);
      } finally {
        consoleWarnSpy.mockRestore();
        consoleInfoSpy.mockRestore();
      }
    },
  );

  it("does not refresh non-retryable sandbox acquisition failures", async () => {
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const ensureSandbox = jest
      .fn()
      .mockRejectedValue(new Error("Sandbox authentication failed"));

    try {
      const result = await uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/screenshot.png",
            localPath: "/home/user/upload/screenshot.png",
          },
        ],
        ensureSandbox,
        { retryAfterReconnectOnTransientFailure: true },
      );

      expect(result.failedCount).toBe(1);
      expect(result.retriedAfterReconnect).toBeUndefined();
      expect(ensureSandbox).toHaveBeenCalledTimes(1);
      expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
        upload_failure_sandbox_readiness_reason: "unknown",
      });
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("keeps sandbox acquisition recovery opt-in for alternate callers", async () => {
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const ensureSandbox = jest
      .fn()
      .mockRejectedValue(new Error("Sandbox operation timed out"));

    try {
      const result = await uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/screenshot.png",
            localPath: "/home/user/upload/screenshot.png",
          },
        ],
        ensureSandbox,
      );

      expect(result.failedCount).toBe(1);
      expect(result.retriedAfterReconnect).toBeUndefined();
      expect(ensureSandbox).toHaveBeenCalledTimes(1);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("records the bounded final reason when sandbox acquisition retry fails", async () => {
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const ensureSandbox = jest
      .fn()
      .mockRejectedValueOnce(new Error("Sandbox operation timed out"))
      .mockRejectedValueOnce(new Error("500: Failed to place sandbox"));

    try {
      const result = await uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/screenshot.png",
            localPath: "/home/user/upload/screenshot.png",
          },
        ],
        ensureSandbox,
        { retryAfterReconnectOnTransientFailure: true },
      );

      expect(result.failedCount).toBe(1);
      expect(ensureSandbox).toHaveBeenCalledTimes(2);
      expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
        upload_failure_reason: "sandbox_placement_failure",
        upload_failure_sandbox_readiness_reason: "placement_failure",
        upload_retried_after_reconnect: true,
      });
      const retryFailedLog = JSON.parse(
        String(
          consoleWarnSpy.mock.calls.find(([value]) =>
            String(value).includes(
              "sandbox_attachment_acquisition_retry_failed",
            ),
          )?.[0],
        ),
      );
      expect(retryFailedLog).toMatchObject({
        level: "warn",
        initial_failure_reason: "operation_timeout",
        final_failure_reason: "placement_failure",
        recovery_strategy: "reconnect",
      });
    } finally {
      consoleWarnSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  it("retries placement recovery with a fresh configured-provider sandbox", async () => {
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const ensureSandbox = jest
      .fn()
      .mockRejectedValueOnce(
        new Error(
          "Failed creating persistent sandbox: 500: Failed to place sandbox",
        ),
      )
      .mockRejectedValueOnce(new Error("500: Failed to place sandbox"));

    try {
      const result = await uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/screenshot.png",
            localPath: "/home/user/upload/screenshot.png",
          },
        ],
        ensureSandbox,
        { retryAfterReconnectOnTransientFailure: true },
      );

      expect(ensureSandbox).toHaveBeenCalledTimes(2);
      expect(ensureSandbox.mock.calls[1][0]).toEqual({
        refresh: true,
        reason: "attachment_staging_sandbox_acquisition_failure",
      });
      expect(result.retriedAfterReconnect).toBe(true);
      expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
        upload_failure_reason: "sandbox_placement_failure",
        upload_failure_sandbox_readiness_reason: "placement_failure",
      });
    } finally {
      consoleWarnSpy.mockRestore();
    }
  });

  it("uses one operation-wide refresh across acquisition and staging", async () => {
    jest.useFakeTimers();
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const run = jest
      .fn()
      .mockRejectedValue(
        new Error("2: [unknown] Request handshake timed out after 60000ms"),
      );
    const ensureSandbox = jest
      .fn()
      .mockRejectedValueOnce(new Error("Sandbox operation timed out"))
      .mockResolvedValue({ commands: { run } });

    try {
      const pendingResult = uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/screenshot.png",
            localPath: "/home/user/upload/screenshot.png",
          },
        ],
        ensureSandbox,
        { retryAfterReconnectOnTransientFailure: true },
      );
      await jest.advanceTimersByTimeAsync(5_000);
      const result = await pendingResult;

      expect(result.failedCount).toBe(1);
      expect(result.retriedAfterReconnect).toBe(true);
      expect(ensureSandbox).toHaveBeenCalledTimes(2);
      expect(run).toHaveBeenCalledTimes(3);
      expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
        upload_failure_transient_sandbox_command: true,
        upload_retried_after_reconnect: true,
      });
    } finally {
      jest.useRealTimers();
      consoleWarnSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  it("returns redacted metadata for transient upload command failures", async () => {
    jest.useFakeTimers();
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const run = jest
      .fn()
      .mockRejectedValue(
        new Error("2: [unknown] Request handshake timed out after 60000ms"),
      );

    try {
      const pendingResult = uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/screenshot.png?X-Amz-Signature=secret",
            localPath: "/home/user/upload/screenshot.png",
          },
        ],
        async () => ({
          commands: { run },
        }),
      );
      await jest.advanceTimersByTimeAsync(5_000);
      const result = await pendingResult;

      expect(result.failedCount).toBe(1);
      expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
        upload_failure_kind: "url",
        upload_failure_reason: "command_channel_failure",
        upload_failure_transient_sandbox_command: true,
        upload_failure_protocol: "https",
      });
      expect(
        String(getSandboxUploadFailureMetadata(result)?.upload_failure_cause),
      ).toContain("Request handshake timed out");
    } finally {
      jest.useRealTimers();
      consoleWarnSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  it("marks production deadline_exceeded upload command timeouts as transient", async () => {
    jest.useFakeTimers();
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const run = jest
      .fn()
      .mockRejectedValue(new Error(PRODUCTION_COMMAND_TIMEOUT_MESSAGE));

    try {
      const pendingResult = uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/screenshot.png?X-Amz-Signature=secret",
            localPath: "/home/user/upload/screenshot.png",
          },
        ],
        async () => ({
          commands: { run },
        }),
      );
      await jest.advanceTimersByTimeAsync(5_000);
      const result = await pendingResult;

      expect(result.failedCount).toBe(1);
      expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
        upload_failure_kind: "url",
        upload_failure_reason: "command_channel_failure",
        upload_failure_transient_sandbox_command: true,
        upload_failure_protocol: "https",
      });
      expect(
        String(getSandboxUploadFailureMetadata(result)?.upload_failure_cause),
      ).toContain("[deadline_exceeded]");
    } finally {
      jest.useRealTimers();
      consoleWarnSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  it.each([
    [28, "curl: (28) ETIMEDOUT", "attachment_download_timeout"],
    [
      35,
      "curl: (35) SSL connect error: Connection reset by peer",
      "attachment_transfer_failed",
    ],
  ])(
    "does not refresh the sandbox for wrapped curl exit %i",
    async (exitCode, stderr, failureReason) => {
      const consoleErrorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const run = jest.fn(async (command: string) => {
        if (command.includes("df -h /home/user")) {
          return {
            exitCode: 0,
            stdout: "Filesystem Size Used Avail Use% Mounted on\n",
            stderr: "",
          };
        }

        return { exitCode, stdout: "", stderr };
      });
      const ensureSandbox = jest.fn(async () => ({
        commands: { run },
      }));

      try {
        const result = await uploadSandboxFiles(
          [
            {
              kind: "url",
              url: "https://example.com/screenshot.png",
              localPath: "/home/user/upload/screenshot.png",
            },
          ],
          ensureSandbox,
          { retryAfterReconnectOnTransientFailure: true },
        );

        expect(result.failedCount).toBe(1);
        expect(ensureSandbox).toHaveBeenCalledTimes(1);
        expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
          upload_failure_kind: "url",
          upload_failure_reason: failureReason,
          upload_failure_transient_sandbox_command: false,
          upload_failure_sandbox_readiness_reason: "unknown",
        });
        expect(
          JSON.parse(String(consoleErrorSpy.mock.calls[0]?.[0])),
        ).toMatchObject({
          event: "sandbox_attachment_staging_failed",
          failure_exit_code: exitCode,
        });
      } finally {
        consoleErrorSpy.mockRestore();
      }
    },
  );

  it("retains the native terminal exit sentinel in attachment diagnostics", async () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const downloadFromUrl = jest
      .fn()
      .mockRejectedValue(
        new Error(
          "Failed to download file: Command timed out after 120000ms\n" +
            "  source: [redacted-url]\n" +
            "  destination: [redacted-destination-path]\n" +
            "  command: curl\n" +
            "  exitCode: -1\n" +
            "  diagnostics: unavailable",
        ),
      );
    const ensureSandbox = jest.fn(async () => ({
      sandboxKind: "centrifugo",
      getConnectionInfo: () => ({ isDesktop: true }),
      files: { downloadFromUrl },
    }));
    try {
      const result = await uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/image.png",
            localPath: "/tmp/image.png",
          },
        ],
        ensureSandbox,
        { retryAfterReconnectOnTransientFailure: true },
      );
      expect(result.failedCount).toBe(1);
      expect(getSandboxUploadUserMessage(result)).toBe(
        "The attachment download timed out on the selected computer. Check its network connection and try again.",
      );
      expect(ensureSandbox).toHaveBeenCalledTimes(1);
      expect(downloadFromUrl).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(errorSpy.mock.calls[0]?.[0]))).toMatchObject({
        event: "sandbox_attachment_staging_failed",
        failure_reason: "attachment_download_timeout",
        failure_exit_code: -1,
        transient_sandbox_command: false,
        failure_stage: "transfer",
      });
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("classifies Windows command parsing failures separately", async () => {
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const downloadFromUrl = jest
      .fn()
      .mockRejectedValue(
        new Error(
          "Failed to download file: The syntax of the command is incorrect. 'X-Amz-Signature' is not recognized as an internal or external command.",
        ),
      );

    try {
      const result = await uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/screenshot.png?X-Amz-Signature=secret",
            localPath: "C:\\temp\\hackerai-upload\\screenshot.png",
          },
        ],
        async () => ({ files: { downloadFromUrl } }),
      );

      expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
        upload_failure_reason: "windows_command_syntax",
        upload_failure_transient_sandbox_command: false,
      });
      expect(getSandboxUploadUserMessage(result)).toContain(
        "selected Windows computer",
      );
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it.each([
    ["cannot read", "unclassified"],
    ["Permission denied", "permission_denied"],
    ["Operation not permitted", "permission_denied"],
    ["No such file or directory", "path_missing"],
    ["are identical", "same_file"],
    ["Not a directory", "destination_invalid"],
    ["No space left on device", "disk_full"],
    ["exit code 1", "unclassified"],
  ])(
    "logs private local copy diagnostics for %s",
    async (message, diagnostic) => {
      const consoleErrorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const sourcePath = "C:\\Users\\alice\\private-report.pdf";

      try {
        const result = await uploadSandboxFiles(
          [
            {
              kind: "localPath",
              path: sourcePath,
              localPath: "/tmp/hackerai-upload/private-report.pdf",
            },
          ],
          async () => ({
            files: {
              copyLocal: jest
                .fn()
                .mockRejectedValue(
                  Object.assign(
                    new Error(
                      `Failed to prepare local file: ${message} ${sourcePath}`,
                    ),
                    { exitCode: 1 },
                  ),
                ),
            },
          }),
          {
            logContext: {
              service: "hackerai-web",
              requestId: "request-1",
              userId: "user-1",
              chatId: "chat-1",
            },
          },
        );

        expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
          upload_failure_local_copy_reason: diagnostic,
        });
        const structuredLog = JSON.parse(
          String(consoleErrorSpy.mock.calls[0]?.[0]),
        );
        expect(structuredLog).toMatchObject({
          event: "sandbox_attachment_staging_failed",
          service: "hackerai-web",
          request_id: "request-1",
          user_id: "user-1",
          chat_id: "chat-1",
          failed_count: 1,
          total_count: 1,
          local_copy_failure_reason: diagnostic,
          failure_exit_code: 1,
        });
        expect(JSON.stringify(structuredLog)).not.toContain(sourcePath);
        expect(JSON.stringify(structuredLog)).not.toContain(
          "private-report.pdf",
        );
      } finally {
        consoleErrorSpy.mockRestore();
      }
    },
  );

  it("blocks internal URL downloads before invoking the sandbox", async () => {
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const downloadFromUrl = jest.fn();

    try {
      const result = await uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "http://169.254.169.254/latest/meta-data",
            localPath: "/home/user/upload/meta-data",
          },
        ],
        async () => ({
          files: { downloadFromUrl },
        }),
      );

      expect(result.failedCount).toBe(1);
      expect(downloadFromUrl).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it("rewrites attachment tags after upload path fallback", () => {
    const messages = [
      {
        id: "m1",
        role: "user",
        parts: [
          {
            type: "text",
            text: '<attachment filename="report.pdf" local_path="/tmp/hackerai-upload/report.pdf" />',
          },
        ],
      },
    ] as UIMessage[];

    const rewritten = rewriteSandboxFilePathsInMessages(messages, [
      {
        from: "/tmp/hackerai-upload/report.pdf",
        to: "/home/alice/hackerai-upload/report.pdf",
      },
    ]);

    expect(rewritten[0].parts?.[0]).toMatchObject({
      text: '<attachment filename="report.pdf" local_path="/home/alice/hackerai-upload/report.pdf" />',
    });
  });

  it("keeps provider-visible images when cloud staging is unavailable", () => {
    const consoleWarnSpy = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const messages = [
      {
        id: "m1",
        role: "user",
        parts: [
          {
            type: "file",
            url: "https://storage.example/screenshot.png",
            mediaType: "image/png",
            name: "screenshot.png",
          },
          {
            type: "text",
            text: '<inline_image_attachment filename="screenshot.png" sandbox_path="/home/user/upload/screenshot.png" already_visible_to_model="true" use_sandbox_path_for="file_operations_only" />',
          },
        ],
      },
    ] as UIMessage[];

    try {
      const recovered = recoverProviderVisibleImagesAfterSandboxUploadFailure(
        messages,
        [
          {
            kind: "url",
            url: "https://storage.example/screenshot.png",
            localPath: "/home/user/upload/screenshot.png",
          },
        ],
        {
          failedCount: 1,
          pathRewrites: [],
          failureDetails: [
            {
              kind: "url",
              error: "sandbox placement failed",
              reason: "sandbox_placement_failure",
              transientSandboxCommand: false,
              sandboxReadinessReason: "placement_failure",
            },
          ],
        },
        {
          service: "agent-long",
          requestId: "run-1",
          userId: "user-1",
          chatId: "chat-1",
        },
      );

      expect(recovered).not.toBeNull();
      expect(recovered?.[0].parts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            type: "file",
            url: "https://storage.example/screenshot.png",
          }),
          expect.objectContaining({
            type: "text",
            text: expect.stringContaining('images_visible_inline="true"'),
          }),
        ]),
      );
      expect(JSON.stringify(recovered)).not.toContain(
        "/home/user/upload/screenshot.png",
      );
      expect(consoleWarnSpy).toHaveBeenCalledWith(
        expect.stringContaining("sandbox_image_attachment_staging_bypassed"),
      );
    } finally {
      consoleWarnSpy.mockRestore();
    }
  });

  it("does not bypass failed staging for non-image attachments", () => {
    const messages = [
      {
        id: "m1",
        role: "user",
        parts: [
          {
            type: "file",
            url: "https://storage.example/report.pdf",
            mediaType: "application/pdf",
            name: "report.pdf",
          },
        ],
      },
    ] as UIMessage[];

    expect(
      recoverProviderVisibleImagesAfterSandboxUploadFailure(
        messages,
        [
          {
            kind: "url",
            url: "https://storage.example/report.pdf",
            localPath: "/home/user/upload/report.pdf",
          },
        ],
        { failedCount: 1, pathRewrites: [] },
        {
          service: "chat-handler",
          userId: "user-1",
          chatId: "chat-1",
        },
      ),
    ).toBeNull();
  });

  it("does not bypass a partial batch upload failure", () => {
    const imageFiles = [
      {
        kind: "url" as const,
        url: "https://storage.example/one.png",
        localPath: "/home/user/upload/one.png",
      },
      {
        kind: "url" as const,
        url: "https://storage.example/two.png",
        localPath: "/home/user/upload/two.png",
      },
    ];

    expect(
      recoverProviderVisibleImagesAfterSandboxUploadFailure(
        [],
        imageFiles,
        { failedCount: 1, pathRewrites: [] },
        {
          service: "agent-long",
          userId: "user-1",
          chatId: "chat-1",
        },
      ),
    ).toBeNull();
  });
});

describe("attachment write fallback observability", () => {
  const context = {
    service: "agent-long" as const,
    requestId: "run-diagnostics",
    userId: "user-test",
    chatId: "chat-test",
    environment: "PREVIEW",
    release: "20261001.1",
  };
  const probeOutput = JSON.stringify({
    probe_status: "ok",
    command_uid: 1000,
    command_gid: 1000,
    target_exists: true,
    target_uid: 0,
    target_mode: 0o400,
    target_writable: false,
    available_bytes: 10000,
    available_inodes: 42,
    filesystem_read_only: false,
    write_probe_result: "writable",
    private_filename: "DO_NOT_LOG",
  });
  let eventSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let infoSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  beforeEach(() => {
    eventSpy = jest.spyOn(phLogger, "event").mockImplementation(() => {});
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    eventSpy.mockRestore();
    warnSpy.mockRestore();
    infoSpy.mockRestore();
    errorSpy.mockRestore();
  });
  const makeSandbox = (
    finalFailure = false,
    probeFailure = false,
    diagnostics = probeOutput,
  ) => ({
    sandboxId: "e2b-test-sandbox",
    commands: {
      run: jest.fn(async (command: string) => {
        if (command.startsWith("timeout --kill-after=1s 3s python3")) {
          if (probeFailure) throw new Error("probe timeout");
          return { exitCode: 0, stdout: diagnostics, stderr: "" };
        }
        if (command.includes("for base in")) {
          if (command.includes("df -Pk") && finalFailure)
            return { exitCode: 1, stdout: "", stderr: "" };
          return {
            exitCode: 0,
            stdout: reservedCloudPath(command),
            stderr: "",
          };
        }
        if (
          command.startsWith("curl") &&
          (command.includes("/home/user/upload") || finalFailure)
        )
          throw Object.assign(new Error("curl: (23) Failure writing output"), {
            exitCode: 23,
            stderr: "curl: (23) Failure writing output",
          });
        return { exitCode: 0, stdout: "", stderr: "" };
      }),
    },
  });
  const file = {
    kind: "url" as const,
    url: "https://private.example/private.pdf?X-Amz-Signature=DO_NOT_LOG",
    localPath: "/home/user/upload/private.pdf",
  };

  it("retains the initial reason and reports recovered uploads without analytics sandbox IDs or private paths", async () => {
    const sandbox = makeSandbox();
    const result = await uploadSandboxFiles([file], async () => sandbox, {
      logContext: context,
    });
    expect(result.failedCount).toBe(0);
    expect(result.pathRewrites).toHaveLength(1);
    expect(eventSpy).toHaveBeenCalledWith(
      "sandbox_attachment_staging_fallback",
      expect.objectContaining({
        initial_failure_reason: "attachment_write_failed",
        initial_failure_exit_code: 23,
        fallback_outcome: "recovered",
        diagnostics_target_uid: 0,
        diagnostics_target_writable: false,
        diagnostics_write_probe_result: "writable",
        release: context.release,
        environment: "PREVIEW",
        trigger_run_id: context.requestId,
        staging_attempt: "initial",
      }),
    );
    expect(eventSpy).toHaveBeenCalledWith(
      "sandbox_attachment_staging_completed",
      expect.objectContaining({
        total_count: 1,
        recovered_count: 1,
        failed_count: 0,
        direct_success_count: 0,
      }),
    );
    const logs = JSON.stringify([
      warnSpy.mock.calls,
      infoSpy.mock.calls,
      errorSpy.mock.calls,
    ]);
    expect(logs).toContain("e2b-test-sandbox");
    expect(logs).not.toMatch(
      /private\.pdf|private\.example|X-Amz|DO_NOT_LOG|\/home\/user|\/tmp/,
    );
    expect(JSON.stringify(eventSpy.mock.calls)).not.toMatch(
      /sandbox_id|e2b-test-sandbox|DO_NOT_LOG|private\.pdf/,
    );
  });

  it.each([
    { available_bytes: 0, write_probe_result: "writable" },
    { available_bytes: 10000, write_probe_result: "disk_full" },
    { available_bytes: 10000, write_probe_result: "quota_exceeded" },
  ])(
    "reports disk exhaustion without another transfer: %s",
    async (diagnostics) => {
      const sandbox = makeSandbox(
        true,
        false,
        JSON.stringify({
          ...JSON.parse(probeOutput),
          ...diagnostics,
        }),
      );
      const ensureSandbox = jest.fn(async () => sandbox);
      const result = await uploadSandboxFiles([file], ensureSandbox, {
        logContext: context,
        retryAfterReconnectOnTransientFailure: true,
      });
      expect(result.failureDetails?.[0]).toMatchObject({
        reason: "attachment_disk_full",
        exitCode: 23,
      });
      expect(ensureSandbox).toHaveBeenCalledTimes(1);
      expect(
        sandbox.commands.run.mock.calls.filter(([command]) =>
          command.startsWith("curl"),
        ),
      ).toHaveLength(1);
      expect(
        sandbox.commands.run.mock.calls.some(([command]) =>
          command.includes("df -Pk"),
        ),
      ).toBe(true);
      expect(eventSpy).toHaveBeenCalledWith(
        "sandbox_attachment_staging_fallback",
        expect.objectContaining({
          fallback_outcome: "unavailable",
          final_failure_reason: "attachment_disk_full",
        }),
      );
    },
  );

  it("shows confirmed E2B disk exhaustion when the first URL has a generic write failure", async () => {
    const sandbox = makeSandbox(
      true,
      false,
      JSON.stringify({ ...JSON.parse(probeOutput), available_bytes: 0 }),
    );
    const run = sandbox.commands.run;
    const runCommand = run.getMockImplementation()!;
    let finishFirstDownload!: () => void;
    const otherFilesProbed = new Promise<void>((resolve) => {
      finishFirstDownload = resolve;
    });
    let probes = 0;
    run.mockImplementation(async (command) => {
      if (command.startsWith("curl") && command.includes(file.localPath))
        await otherFilesProbed;
      if (
        command.startsWith("timeout --kill-after=1s 3s python3") &&
        ++probes === 3
      )
        finishFirstDownload();
      return runCommand(command);
    });

    const files = [
      file,
      ...[1, 2, 3].map((id) => ({
        ...file,
        localPath: `/home/user/upload/file-${id}.pdf`,
      })),
    ];
    const result = await uploadSandboxFiles(files, async () => sandbox, {
      logContext: context,
    });

    expect(result.failureDetails?.map(({ reason }) => reason)).toEqual([
      "attachment_write_failed",
      "attachment_disk_full",
      "attachment_disk_full",
      "attachment_disk_full",
    ]);
    expect(getSandboxUploadUserMessage(result)).toContain(
      "Free some disk space",
    );
  });

  it("can recover onto a fallback filesystem with available space", async () => {
    const sandbox = makeSandbox(
      false,
      false,
      JSON.stringify({
        ...JSON.parse(probeOutput),
        available_bytes: 0,
      }),
    );
    const result = await uploadSandboxFiles([file], async () => sandbox, {
      logContext: context,
    });
    expect(result.failedCount).toBe(0);
    expect(result.pathRewrites).toHaveLength(1);
  });

  it("reports unsuccessful fallback even if the best-effort probe fails", async () => {
    const result = await uploadSandboxFiles(
      [file],
      async () => makeSandbox(true, true),
      { logContext: context },
    );
    expect(result.failedCount).toBe(1);
    expect(result.failureDetails?.[0]).toMatchObject({
      exitCode: 23,
      reason: "attachment_write_failed",
    });
    expect(eventSpy).toHaveBeenCalledWith(
      "sandbox_attachment_staging_fallback",
      expect.objectContaining({
        initial_failure_exit_code: 23,
        final_failure_exit_code: 23,
        fallback_outcome: "failed",
        diagnostics_probe_status: "unavailable",
      }),
    );
    expect(eventSpy).toHaveBeenCalledWith(
      "sandbox_attachment_staging_completed",
      expect.objectContaining({
        total_count: 1,
        failed_count: 1,
        recovered_count: 0,
      }),
    );
  });

  it("caps E2B probes at three per staging attempt during simultaneous failures", async () => {
    const sandbox = makeSandbox();
    const files = Array.from({ length: 5 }, (_, i) => ({
      ...file,
      localPath: `/home/user/upload/file-${i}`,
    }));
    const result = await uploadSandboxFiles(files, async () => sandbox, {
      logContext: context,
    });
    expect(result.failedCount).toBe(0);
    expect(
      sandbox.commands.run.mock.calls.filter(([command]) =>
        command.startsWith("timeout --kill-after=1s 3s python3"),
      ),
    ).toHaveLength(3);
    expect(eventSpy).toHaveBeenCalledWith(
      "sandbox_attachment_staging_fallback",
      expect.objectContaining({
        fallback_outcome: "recovered",
        diagnostics_probe_status: "budget_exhausted",
      }),
    );
    expect(eventSpy).toHaveBeenCalledWith(
      "sandbox_attachment_staging_completed",
      expect.objectContaining({
        total_count: 5,
        recovered_count: 5,
        failed_count: 0,
      }),
    );
  });

  it("does not probe or emit fallback diagnostics for healthy uploads", async () => {
    const sandbox = {
      sandboxId: "e2b-test-sandbox",
      commands: {
        run: jest.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
      },
    };
    await uploadSandboxFiles([file], async () => sandbox, {
      logContext: context,
    });
    expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
    expect(eventSpy).toHaveBeenCalledTimes(1);
    expect(eventSpy).toHaveBeenCalledWith(
      "sandbox_attachment_staging_completed",
      expect.objectContaining({
        total_count: 1,
        recovered_count: 0,
        direct_success_count: 1,
      }),
    );
  });
});

describe("reserved fallback write diagnostic", () => {
  const context = {
    service: "agent-long" as const,
    requestId: "run-fallback-probe",
    userId: "user-test",
    chatId: "chat-test",
  };
  const PROBE = "timeout --kill-after=1s 3s python3";
  const initialProbe = JSON.stringify({
    probe_status: "ok",
    command_uid: 1000,
    command_gid: 1000,
    probe_directory_is_parent: true,
    write_probe_result: "permission_denied",
  });
  // Distinct raw values that must never leave the reserved-path probe.
  const reservedProbe = (fields: Record<string, unknown> = {}) => ({
    exitCode: 0,
    stdout: JSON.stringify({
      probe_status: "ok",
      command_uid: 31337,
      command_gid: 31338,
      directory_uid: 31339,
      directory_mode: 0o700,
      probe_directory_is_parent: true,
      write_probe_errno: 13,
      write_probe_result: "permission_denied",
      ...fields,
    }),
  });
  // E2B rejects a nonzero exit as CommandExitError; another name is not an
  // observed process exit.
  const curlExit = (exitCode: number, name = "CommandExitError") =>
    Object.assign(new Error(`exit status ${exitCode}`), {
      name,
      exitCode,
      stdout: "",
      stderr: `curl: (${exitCode}) Failure writing output to destination`,
    });
  type Outcome =
    { exitCode: number; stdout?: string; stderr?: string } | Error | "hang";

  // Mocked E2B SDK boundary. Foreground runs return or reject; signalled runs
  // start in the background and settle through a handle that kill() stops.
  const makeSandbox = (
    reservedTransfer: () => Outcome,
    reservedPathProbe: () => Outcome,
  ) => {
    const reserved: string[] = [];
    const started: { command: string; pid: number }[] = [];
    const respond = (command: string): Outcome => {
      const original = command.includes("/home/user/upload/");
      if (command.startsWith(PROBE))
        return original
          ? { exitCode: 0, stdout: initialProbe }
          : reservedPathProbe();
      if (command.includes("for base in")) {
        const path = reservedCloudPath(command);
        reserved.push(path.trim());
        return { exitCode: 0, stdout: path };
      }
      if (command.startsWith("curl"))
        return original ? curlExit(23) : reservedTransfer();
      return { exitCode: 0 };
    };
    const run = jest.fn(
      async (command: string, options?: { background?: boolean }) => {
        const outcome = respond(command);
        if (!options?.background) {
          if (outcome === "hang") throw new Error("unexpected foreground run");
          if (outcome instanceof Error) throw outcome;
          return { stdout: "", stderr: "", ...outcome };
        }
        const pid = started.length + 1;
        started.push({ command, pid });
        return {
          pid,
          exitCode:
            outcome instanceof Error
              ? (outcome as { exitCode?: number }).exitCode
              : undefined,
          stdout: "",
          stderr: "",
          wait: () =>
            outcome === "hang"
              ? new Promise(() => {})
              : outcome instanceof Error
                ? Promise.reject(outcome)
                : Promise.resolve({ stdout: "", stderr: "", ...outcome }),
          disconnect: jest.fn(async () => {}),
        };
      },
    );
    const kill = jest.fn(async (_pid: number, _options?: unknown) => true);
    return {
      sandboxId: "e2b-fallback-probe",
      commands: { run, kill },
      reserved,
      started,
    };
  };
  const file = {
    kind: "url" as const,
    url: "https://private.example/private.pdf?X-Amz-Signature=DO_NOT_LOG",
    localPath: "/home/user/upload/private.pdf",
  };
  const probeCommands = (sandbox: ReturnType<typeof makeSandbox>) =>
    sandbox.commands.run.mock.calls.filter(([command]) =>
      command.startsWith(PROBE),
    );
  const fallbackEvents = (outcome: string) =>
    eventSpy.mock.calls
      .filter(
        ([event, fields]) =>
          event === "sandbox_attachment_staging_fallback" &&
          fields.fallback_outcome === outcome,
      )
      .map(([, fields]) => fields);
  const probeFields = (fields: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(fields).filter(([key]) =>
        key.startsWith("fallback_write_probe_"),
      ),
    );

  let eventSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let infoSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;
  beforeEach(() => {
    eventSpy = jest.spyOn(phLogger, "event").mockImplementation(() => {});
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    eventSpy.mockRestore();
    warnSpy.mockRestore();
    infoSpy.mockRestore();
    errorSpy.mockRestore();
  });

  it("probes the exact reserved path once after an observed fallback exit 23", async () => {
    const sandbox = makeSandbox(
      () => curlExit(23),
      () => reservedProbe(),
    );
    const ensureSandbox = jest.fn(async () => sandbox);
    const result = await uploadSandboxFiles([file], ensureSandbox, {
      logContext: context,
      retryAfterReconnectOnTransientFailure: true,
    });

    const [reservedPath] = sandbox.reserved;
    const probes = probeCommands(sandbox);
    expect(probes).toHaveLength(2);
    expect(probes[0][0].endsWith(` '${file.localPath}'`)).toBe(true);
    expect(probes[1][0].endsWith(` '${reservedPath}'`)).toBe(true);
    expect(probes[1][1]).toMatchObject({ background: true, timeoutMs: 4_000 });
    // The diagnostic neither transfers again nor changes the reported failure.
    expect(ensureSandbox).toHaveBeenCalledTimes(1);
    expect(
      sandbox.commands.run.mock.calls.filter(
        ([command]) =>
          command.startsWith("curl") && command.includes(reservedPath),
      ),
    ).toHaveLength(1);
    expect(result).toMatchObject({ failedCount: 1, pathRewrites: [] });
    expect(result.failureDetails?.[0]).toMatchObject({
      reason: "attachment_write_failed",
      exitCode: 23,
    });

    const [failed] = fallbackEvents("failed");
    expect(failed).toMatchObject({
      initial_failure_exit_code: 23,
      final_failure_exit_code: 23,
      diagnostics_command_uid: 1000,
      diagnostics_write_probe_result: "permission_denied",
    });
    expect(probeFields(failed)).toEqual({
      fallback_write_probe_version: 1,
      fallback_write_probe_state: "returned",
      fallback_write_probe_result: "permission_denied",
    });
    expect(probeFields(fallbackEvents("retrying")[0])).toEqual({});
    const [consoleEvent] = warnSpy.mock.calls
      .map(([line]) => JSON.parse(String(line)))
      .filter((event) => event.fallback_outcome === "failed");
    expect(probeFields(consoleEvent)).toEqual(probeFields(failed));
    expect(
      JSON.stringify([
        eventSpy.mock.calls,
        warnSpy.mock.calls,
        infoSpy.mock.calls,
        errorSpy.mock.calls,
      ]),
    ).not.toMatch(/3133[789]|hackerai-upload-|DO_NOT_LOG|private\.pdf/);
  });

  it("keeps the combined failure whatever the reserved-path probe returns", async () => {
    const cases: [() => Outcome, Record<string, unknown>][] = [
      [
        () => reservedProbe({ write_probe_result: "writable" }),
        {
          fallback_write_probe_state: "returned",
          fallback_write_probe_result: "writable",
        },
      ],
      [
        () => reservedProbe({ probe_directory_is_parent: false }),
        { fallback_write_probe_state: "parent_unconfirmed" },
      ],
      [() => ({ exitCode: 1 }), { fallback_write_probe_state: "unavailable" }],
      [
        () => new Error("probe transport failed"),
        { fallback_write_probe_state: "unavailable" },
      ],
    ];
    const views: string[] = [];
    for (const [probe, expected] of cases) {
      eventSpy.mockClear();
      const sandbox = makeSandbox(() => curlExit(23), probe);
      const result = await uploadSandboxFiles([file], async () => sandbox, {
        logContext: context,
      });
      expect(probeFields(fallbackEvents("failed")[0])).toEqual({
        fallback_write_probe_version: 1,
        ...expected,
      });
      // Each run reserves its own directory; everything else must match.
      views.push(
        JSON.stringify({
          failedCount: result.failedCount,
          pathRewrites: result.pathRewrites,
          failureDetails: result.failureDetails,
          message: getSandboxUploadUserMessage(result),
          metadata: getSandboxUploadFailureMetadata(result),
        }).replace(/hackerai-upload-[0-9a-f-]{36}/g, "<reserved>"),
      );
    }
    expect(JSON.parse(views[0])).toMatchObject({
      failedCount: 1,
      failureDetails: [{ reason: "attachment_write_failed", exitCode: 23 }],
    });
    for (const view of views) expect(view).toBe(views[0]);
  });

  it("stops the reserved-path probe it started when the SDK wait times out", async () => {
    const sandbox = makeSandbox(
      () => curlExit(23),
      () => Object.assign(new Error("deadline"), { name: "TimeoutError" }),
    );
    const result = await uploadSandboxFiles([file], async () => sandbox, {
      logContext: context,
    });
    // Only the diagnostic runs under a signal here, so it owns the one handle.
    expect(sandbox.started).toEqual([
      { command: expect.stringMatching(/^timeout --kill-after/), pid: 1 },
    ]);
    expect(sandbox.commands.kill).toHaveBeenCalledTimes(1);
    expect(sandbox.commands.kill).toHaveBeenCalledWith(1, {
      requestTimeoutMs: 5_000,
    });
    expect(result.failureDetails?.[0]).toMatchObject({
      reason: "attachment_write_failed",
      exitCode: 23,
    });
    expect(fallbackEvents("failed")[0]).toMatchObject({
      fallback_write_probe_state: "unavailable",
    });
  });

  it("returns the transfer failure at the probe deadline and cleans up a late process receipt", async () => {
    jest.useFakeTimers();
    try {
      const sandbox = makeSandbox(
        () => curlExit(23),
        () => reservedProbe(),
      );
      const start =
        Promise.withResolvers<
          Awaited<ReturnType<typeof sandbox.commands.run>>
        >();
      const run = sandbox.commands.run.getMockImplementation()!;
      sandbox.commands.run.mockImplementation((command, options) =>
        options?.background && command.startsWith(PROBE)
          ? start.promise
          : run(command, options),
      );
      const result = uploadSandboxFiles([file], async () => sandbox, {
        logContext: context,
      });
      await jest.advanceTimersByTimeAsync(4_999);
      expect(probeCommands(sandbox)).toHaveLength(2);
      expect(fallbackEvents("failed")).toHaveLength(0);
      await jest.advanceTimersByTimeAsync(1);
      expect(fallbackEvents("failed")).toHaveLength(1);
      await expect(result).resolves.toMatchObject({
        failureDetails: [{ reason: "attachment_write_failed", exitCode: 23 }],
      });
      expect(fallbackEvents("failed")[0]).toMatchObject({
        fallback_write_probe_state: "unavailable",
      });

      const disconnect = jest.fn(async () => {});
      start.resolve({
        pid: 41,
        exitCode: undefined,
        stdout: "",
        stderr: "",
        wait: async () => reservedProbe(),
        disconnect,
      });
      await jest.advanceTimersByTimeAsync(0);
      expect(sandbox.commands.kill).toHaveBeenCalledTimes(1);
      expect(sandbox.commands.kill).toHaveBeenCalledWith(41, {
        requestTimeoutMs: 5_000,
      });
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(fallbackEvents("failed")).toHaveLength(1);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ["an unobserved fallback rejection", () => curlExit(23, "Error")],
    ["an observed fallback exit other than 23", () => curlExit(22)],
    ["a recovered fallback", () => ({ exitCode: 0 })],
  ] as const)(
    "does not probe the reserved path after %s",
    async (_, transfer) => {
      const reservedPathProbe = jest.fn(() => reservedProbe());
      const sandbox = makeSandbox(transfer, reservedPathProbe);
      await uploadSandboxFiles([file], async () => sandbox, {
        logContext: context,
      });
      expect(reservedPathProbe).not.toHaveBeenCalled();
      expect(probeCommands(sandbox)).toHaveLength(1);
      const events = eventSpy.mock.calls.filter(
        ([event]) => event === "sandbox_attachment_staging_fallback",
      );
      expect(events.length).toBeGreaterThan(0);
      for (const [, fields] of events) expect(probeFields(fields)).toEqual({});
    },
  );

  it("draws reserved-path probes from the shared per-attempt cap", async () => {
    const sandbox = makeSandbox(
      () => curlExit(23),
      () => reservedProbe(),
    );
    const files = ["a.pdf", "b.pdf"].map((name) => ({
      ...file,
      localPath: `/home/user/upload/${name}`,
    }));
    const result = await uploadSandboxFiles(files, async () => sandbox, {
      logContext: context,
    });
    expect(result.failedCount).toBe(2);
    // Two original-destination probes leave one for a reserved path.
    expect(probeCommands(sandbox)).toHaveLength(3);
    expect(
      fallbackEvents("failed")
        .map((fields) => fields.fallback_write_probe_state)
        .sort(),
    ).toEqual(["budget_exhausted", "returned"]);
  });

  it("keeps Stop and the combined failure when Stop arrives during the reserved-path probe", async () => {
    const controller = new AbortController();
    const stop = new Error("user stopped");
    const sandbox = makeSandbox(
      () => curlExit(23),
      () => {
        controller.abort(stop);
        return "hang";
      },
    );
    await expect(
      uploadSandboxFiles([file], async () => sandbox, {
        signal: controller.signal,
        logContext: context,
      }),
    ).rejects.toBe(stop);
    const probe = sandbox.started.find(({ command }) =>
      command.endsWith(` '${sandbox.reserved[0]}'`),
    );
    expect(probe).toBeDefined();
    expect(sandbox.commands.kill).toHaveBeenCalledWith(probe!.pid, {
      requestTimeoutMs: 5_000,
    });
    // The stage settled with its combined failure; the caller surfaced Stop.
    expect(fallbackEvents("failed")[0]).toMatchObject({
      final_failure_exit_code: 23,
      fallback_write_probe_state: "unavailable",
    });
  });
});

it.each([
  [new CloudAcquisitionTimeoutError("connect"), "connect"],
  [
    new CloudAcquisitionBudgetExhaustedError(
      new CloudAcquisitionTimeoutError("discovery"),
    ),
    "discovery",
  ],
])(
  "does not schedule an attachment reconnect after the cloud budget is spent: %s",
  async (error, acquisitionStage) => {
    const ensureSandbox = jest.fn().mockRejectedValue(error);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const result = await uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/private?token=secret",
            localPath: "/tmp/private",
          },
        ],
        ensureSandbox,
        { retryAfterReconnectOnTransientFailure: true },
      );
      expect(ensureSandbox).toHaveBeenCalledTimes(1);
      expect(result.failedCount).toBe(1);
      expect(result.retriedAfterReconnect).toBeUndefined();
      expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
        upload_failure_phase: "acquisition",
        upload_failure_reason: "sandbox_operation_timeout",
        upload_failure_error_name: error.name,
        upload_failure_acquisition_stage: acquisitionStage,
      });
      expect(getSandboxUploadUserMessage(result)).toBe(
        "Cloud connection timed out before preparing your attachment. Your workspace is preserved. Try again shortly.",
      );
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0][0]))).toMatchObject({
        event: "sandbox_attachment_acquisition_retry_skipped",
        skip_reason: "budget_exhausted",
      });
      expect(JSON.stringify(warn.mock.calls)).not.toMatch(/private|secret/);
    } finally {
      warn.mockRestore();
      errorSpy.mockRestore();
    }
  },
);

it("does not copy an unsupported or spoofed acquisition stage into failure metadata", async () => {
  const invalid = new CloudAcquisitionTimeoutError("connect");
  Object.defineProperty(invalid, "acquisitionStage", {
    value: "PRIVATE_STAGE_CANARY",
  });
  const spoofed = Object.assign(new Error("Cloud connection unavailable"), {
    name: "CloudAcquisitionTimeoutError",
    acquisitionStage: "connect",
  });
  const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const error of [invalid, spoofed]) {
      const ensureSandbox = jest.fn().mockRejectedValue(error);
      const result = await uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://example.com/test",
            localPath: "/tmp/test",
          },
        ],
        ensureSandbox,
      );
      expect(ensureSandbox).toHaveBeenCalledTimes(1);
      const metadata = getSandboxUploadFailureMetadata(result);
      expect(metadata).not.toHaveProperty("upload_failure_acquisition_stage");
      expect(JSON.stringify(metadata)).not.toContain("PRIVATE_STAGE_CANARY");
    }
  } finally {
    errorSpy.mockRestore();
  }
});

it("skips attachment refresh when an earlier acquisition has already spent the first attempt", async () => {
  const budget = new CloudAcquisitionBudget();
  const acquire = jest.fn(async () => {
    throw new Error("connection timed out");
  });
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  try {
    await expect(budget.run(acquire, { userId: "test" })).rejects.toThrow(
      "connection timed out",
    );
    const ensureSandbox = jest.fn(() =>
      budget.run(acquire, { userId: "test" }),
    );
    const result = await uploadSandboxFiles(
      [
        {
          kind: "url",
          url: "https://example.com/test",
          localPath: "/tmp/test",
        },
      ],
      ensureSandbox,
      { retryAfterReconnectOnTransientFailure: true },
    );
    expect(ensureSandbox).toHaveBeenCalledTimes(1);
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(result.retriedAfterReconnect).toBeUndefined();
    expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
      upload_failure_phase: "acquisition",
      upload_failure_reason: "sandbox_operation_timeout",
      upload_failure_error_name: "CloudAcquisitionBudgetExhaustedError",
    });
    const events = warn.mock.calls.map(
      ([value]) => JSON.parse(String(value)).event,
    );
    expect(events).toContain("sandbox_attachment_acquisition_retry_skipped");
    expect(events).not.toContain(
      "sandbox_attachment_acquisition_retry_scheduled",
    );
  } finally {
    warn.mockRestore();
    errorSpy.mockRestore();
  }
});

it.each([
  { fallback: true, boundaryOnly: false },
  { fallback: false, boundaryOnly: true },
])(
  "retains only the final download diagnostic through image fallback ($fallback/$boundaryOnly)",
  async ({ fallback, boundaryOnly }) => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    const event = jest.spyOn(phLogger, "event").mockImplementation(() => {});
    const url = "https://private.example/secret.png?signature=secret";
    const path = "/home/user/upload/private-image.png";
    const makeError = (final: boolean) => {
      const error = boundaryOnly
        ? new Error("private setup rejection")
        : recordAttachmentDownloadFailure(
            new Error(
              `Failed to download file: private detail\nexitCode: ${final ? 1 : 23}`,
            ),
            {
              platform: "windows",
              shell: "bash",
              httpClient: final ? "powershell" : "curl",
              exitCode: final ? 1 : 23,
              stderr: final
                ? "The remote server returned an error: (403) private detail"
                : "permission denied",
            },
          );
      recordAttachmentDownloadBoundary(error, {
        phase: boundaryOnly ? "http_client" : "failure_diagnostics",
        attempt: boundaryOnly ? 0 : 1,
        resultState: boundaryOnly ? "not_observed" : "nonzero",
      });
      return error;
    };
    const sandbox = {
      sandboxKind: "centrifugo",
      getConnectionInfo: () => ({ isDesktop: true }),
      files: {
        downloadFromUrl: jest
          .fn()
          .mockRejectedValueOnce(makeError(!fallback))
          .mockRejectedValueOnce(makeError(true)),
      },
      commands: {
        run: jest.fn(async () => ({
          stdout: "/tmp/fallback-image.png",
          stderr: "",
          exitCode: 0,
        })),
      },
    };
    try {
      const result = await uploadSandboxFiles(
        [{ kind: "url", url, localPath: path }],
        async () => sandbox,
        {
          logContext: {
            service: "agent-long",
            requestId: "run-diag",
            userId: "opaque-user",
            chatId: "opaque-chat",
          },
        },
      );
      expect(result.failedCount).toBe(1);
      const expected = {
        attachment_download_route_version: 1,
        attachment_download_route: "native_method",
        attachment_download_boundary_present: true,
        attachment_download_boundary_version: 1,
        attachment_download_phase: boundaryOnly
          ? "http_client"
          : "failure_diagnostics",
        attachment_download_attempt: boundaryOnly ? 0 : 1,
        attachment_download_result_state: boundaryOnly
          ? "not_observed"
          : "nonzero",
        attachment_download_result_context_present: !boundaryOnly,
        ...(boundaryOnly
          ? {}
          : {
              attachment_download_diagnostic_version: 1,
              attachment_download_http_client: "powershell",
              attachment_download_exit_code: 1,
              attachment_download_reported_http_status: 403,
            }),
      };
      expect(getSandboxUploadFailureMetadata(result)).toMatchObject(expected);
      if (boundaryOnly)
        expect(getSandboxUploadFailureMetadata(result)).not.toHaveProperty(
          "attachment_download_diagnostic_version",
        );
      expect(event).toHaveBeenCalledWith(
        "sandbox_attachment_staging_failed",
        expect.objectContaining(expected),
      );
      const messages = [
        {
          id: "m1",
          role: "user",
          parts: [{ type: "file", url, mediaType: "image/png" }],
        },
      ] as UIMessage[];
      const recovered = recoverProviderVisibleImagesAfterSandboxUploadFailure(
        messages,
        [{ kind: "url", url, localPath: path }],
        result,
        { service: "agent-long", userId: "opaque-user", chatId: "opaque-chat" },
      );
      expect(recovered).not.toBeNull();
      const bypass = warn.mock.calls
        .map(([line]) =>
          typeof line === "string" && line.startsWith("{")
            ? JSON.parse(line)
            : null,
        )
        .find((x) => x?.event === "sandbox_image_attachment_staging_bypassed");
      expect(bypass).toMatchObject(expected);
      expect(JSON.stringify(bypass)).not.toMatch(
        /private\.example|secret|private detail|private-image|fallback-image/,
      );
    } finally {
      warn.mockRestore();
      info.mockRestore();
      event.mockRestore();
    }
  },
);

it.each(["native_method", "generic_command"] as const)(
  "records the selected %s route even without an adapter boundary receipt",
  async (route) => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    const event = jest.spyOn(phLogger, "event").mockImplementation(() => {});
    const rejection = Object.freeze(
      Object.assign(new Error("private rejection"), { exitCode: 1 }),
    );
    const sandbox = {
      sandboxKind: "centrifugo",
      getConnectionInfo: () => ({ isDesktop: true }),
      files:
        route === "native_method"
          ? { downloadFromUrl: jest.fn().mockRejectedValue(rejection) }
          : undefined,
      commands: {
        run: jest.fn(async () => ({ stdout: "", stderr: "", exitCode: 1 })),
      },
    };
    try {
      const result = await uploadSandboxFiles(
        [
          {
            kind: "url",
            url: "https://private.example/secret?token=hidden",
            localPath: "/tmp/private-file",
          },
        ],
        async () => sandbox,
      );
      expect(result.failedCount).toBe(1);
      const context = getSandboxUploadFailureMetadata(result);
      expect(context).toMatchObject({
        attachment_download_route_version: 1,
        attachment_download_route: route,
        attachment_download_boundary_present: false,
      });
      expect(context).not.toHaveProperty(
        "attachment_download_boundary_version",
      );
      expect(context).not.toHaveProperty(
        "attachment_download_diagnostic_version",
      );
      expect(
        JSON.stringify(
          Object.fromEntries(
            Object.entries(context).filter(([key]) =>
              key.startsWith("attachment_download_"),
            ),
          ),
        ),
      ).not.toMatch(/private|secret|hidden/);
      if (route === "native_method")
        expect(sandbox.commands.run).not.toHaveBeenCalled();
      else expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      info.mockRestore();
      event.mockRestore();
    }
  },
);

it.each([
  ["reported stderr", "http_status", 403],
  ["message fallback", "empty", null],
  ["message-derived exit", undefined, undefined],
  ["missing reported exit code", undefined, undefined],
] as const)(
  "distinguishes generic E2B result evidence from %s through image bypass",
  async (source, stderrSignal, reportedStatus) => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    const event = jest.spyOn(phLogger, "event").mockImplementation(() => {});
    const curlMessage =
      "curl: (22) The requested URL returned error: 403 stderr-canary";
    const handleExitObserved = source !== "message-derived exit";
    const reportedExit =
      source === "reported stderr" || source === "message fallback";
    const rejection = handleExitObserved
      ? Object.assign(new Error(curlMessage), {
          name: "CommandExitError",
          ...(reportedExit && { exitCode: 22 }),
          stderr: source === "message fallback" ? "" : curlMessage,
        })
      : new Error(curlMessage);
    const handle = {
      pid: 124,
      exitCode: handleExitObserved ? 22 : undefined,
      wait: jest.fn().mockRejectedValue(rejection),
      disconnect: jest.fn().mockResolvedValue(undefined),
    };
    const sandbox = {
      sandboxId: "owned-fixture",
      commands: {
        run: jest.fn().mockResolvedValue(handle),
        kill: jest.fn().mockResolvedValue(true),
      },
    };
    const file = {
      kind: "url",
      url: "https://private.example/target?token=query-canary",
      localPath: "/tmp/path-canary.png",
    } as const;
    try {
      const result = await uploadSandboxFiles([file], async () => sandbox, {
        signal: new AbortController().signal,
        logContext: {
          service: "agent-long",
          requestId: "run-diag",
          userId: "opaque-user",
          chatId: "opaque-chat",
        },
      });
      const metadata = getSandboxUploadFailureMetadata(result);
      expect(result.failedCount).toBe(1);
      expect(metadata).toMatchObject({
        attachment_command_stage: "wait",
        attachment_command_exit_observed: handleExitObserved,
        attachment_download_route: "generic_command",
      });
      const fields = reportedExit
        ? {
            attachment_download_diagnostic_version: 1,
            attachment_download_platform: "unknown",
            attachment_download_shell: "bash",
            attachment_download_http_client: "curl",
            attachment_download_exit_code: 22,
            attachment_download_stderr_signal: stderrSignal,
            attachment_download_reported_http_status: reportedStatus,
          }
        : {};
      expect(metadata).toMatchObject(fields);
      if (!reportedExit)
        expect(metadata).not.toHaveProperty(
          "attachment_download_diagnostic_version",
        );
      expect(event).toHaveBeenCalledWith(
        "sandbox_attachment_staging_failed",
        expect.objectContaining({
          attachment_download_route: "generic_command",
          ...fields,
        }),
      );

      const messages = [
        {
          id: "m1",
          role: "user",
          parts: [{ type: "file", url: file.url, mediaType: "image/png" }],
        },
      ] as UIMessage[];
      expect(
        recoverProviderVisibleImagesAfterSandboxUploadFailure(
          messages,
          [file],
          result,
          {
            service: "agent-long",
            userId: "opaque-user",
            chatId: "opaque-chat",
          },
        ),
      ).not.toBeNull();
      const bypass = warn.mock.calls
        .map(([line]) =>
          typeof line === "string" && line.startsWith("{")
            ? JSON.parse(line)
            : null,
        )
        .find((x) => x?.event === "sandbox_image_attachment_staging_bypassed");
      expect(bypass).toMatchObject({
        attachment_download_route: "generic_command",
        ...fields,
      });
      const downloadFields = Object.fromEntries(
        Object.entries(metadata).filter(([key]) =>
          key.startsWith("attachment_download_"),
        ),
      );
      const stagingEvent = event.mock.calls.find(
        ([name]) => name === "sandbox_attachment_staging_failed",
      );
      expect(
        JSON.stringify([downloadFields, stagingEvent, bypass]),
      ).not.toMatch(/private\.example|stderr-canary|query-canary|path-canary/);
      expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
      expect(sandbox.commands.kill).toHaveBeenCalledTimes(
        handleExitObserved ? 0 : 1,
      );
      expect(handle.disconnect).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      info.mockRestore();
      error.mockRestore();
      event.mockRestore();
    }
  },
);

it("retains curl1 wording from generic E2B result evidence without raw stderr", async () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  const info = jest.spyOn(console, "info").mockImplementation(() => {});
  const error = jest.spyOn(console, "error").mockImplementation(() => {});
  const event = jest.spyOn(phLogger, "event").mockImplementation(() => {});
  const stderr =
    'stderr-canary\ncurl: (1) Protocol "privateproto" not supported or disabled in libcurl';
  const handle = {
    pid: 124,
    exitCode: 1,
    wait: jest.fn().mockRejectedValue(
      Object.assign(new Error(stderr), {
        name: "CommandExitError",
        exitCode: 1,
        stderr,
      }),
    ),
    disconnect: jest.fn().mockResolvedValue(undefined),
  };
  const sandbox = {
    sandboxId: "owned-fixture",
    commands: {
      run: jest.fn().mockResolvedValue(handle),
      kill: jest.fn().mockResolvedValue(true),
    },
  };
  try {
    const result = await uploadSandboxFiles(
      [
        {
          kind: "url",
          url: "https://private.example/target?token=query-canary",
          localPath: "/tmp/path-canary.png",
        },
      ],
      async () => sandbox,
      {
        signal: new AbortController().signal,
        logContext: {
          service: "agent-long",
          requestId: "run-diag",
          userId: "opaque-user",
          chatId: "opaque-chat",
        },
      },
    );
    expect(result.failedCount).toBe(1);
    const fields = {
      attachment_download_route: "generic_command",
      attachment_download_http_client: "curl",
      attachment_download_exit_code: 1,
      attachment_download_curl1_version: 1,
      attachment_download_curl1_line_present: true,
      attachment_download_curl1_hint: "protocol_unsupported_or_disabled",
    };
    const metadata = getSandboxUploadFailureMetadata(result)!;
    expect(metadata).toMatchObject(fields);
    expect(event).toHaveBeenCalledWith(
      "sandbox_attachment_staging_failed",
      expect.objectContaining(fields),
    );
    expect(
      JSON.stringify(
        Object.entries(metadata).filter(([key]) =>
          key.startsWith("attachment_download_"),
        ),
      ),
    ).not.toMatch(
      /private|stderr-canary|query-canary|path-canary|Protocol|libcurl/,
    );
    expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
  } finally {
    warn.mockRestore();
    info.mockRestore();
    error.mockRestore();
    event.mockRestore();
  }
});

describe("generic E2B curl progress marker", () => {
  const marker = (connect: string, tls: string) =>
    `hackerai_curl_progress_v1 n=0.004211 c=${connect} a=${tls} h=000 b=0 r=0.000000\n`;
  const LOOKUP_ONLY = marker("0.000000", "0.000000");
  const CONNECTED = marker("0.031002", "0.000000");
  const AFTER_TLS = marker("0.031002", "0.129800");
  const RESOLVING = "curl: (28) Resolving timed out after 10000 milliseconds";
  const file = {
    kind: "url",
    url: "https://private.example/target?token=query-canary",
    localPath: "/tmp/path-canary.png",
  } as const;
  /** One curl invocation's settled SDK result. `reported: false` is an exit
   * known only from message text; `stdout` undefined means the SDK gave none. */
  type Outcome = {
    exitCode: number;
    stderr: string;
    stdout?: string;
    reported?: false;
  };

  /** E2B-shaped workspace: each curl run gets its own handle and rejection. */
  const e2bSandbox = (outcomes: Outcome[]) => {
    let pid = 100;
    const run = jest.fn(async (command: string) => {
      const outcome = outcomes.shift();
      if (!command.startsWith("curl ") || !outcome)
        throw new Error("unexpected command");
      const rejection = Object.assign(new Error(outcome.stderr), {
        name: "CommandExitError",
        ...(outcome.reported !== false && { exitCode: outcome.exitCode }),
        ...(outcome.stdout !== undefined && { stdout: outcome.stdout }),
        stderr: outcome.stderr,
      });
      return {
        pid: ++pid,
        exitCode: outcome.exitCode,
        wait: () => Promise.reject(rejection),
        disconnect: async () => {},
      };
    });
    return {
      sandboxId: "owned-fixture",
      commands: { run, kill: jest.fn(async () => true) },
    };
  };

  const stage = async (sandbox: ReturnType<typeof e2bSandbox>) => {
    const result = await uploadSandboxFiles([file], async () => sandbox, {
      signal: new AbortController().signal,
      logContext: {
        service: "agent-long",
        requestId: "run-diag",
        userId: "opaque-user",
        chatId: "opaque-chat",
      },
    });
    expect(result.failedCount).toBe(1);
    const metadata = getSandboxUploadFailureMetadata(result)!;
    const stagingEvent = jest
      .mocked(phLogger.event)
      .mock.calls.find(
        ([name]) => name === "sandbox_attachment_staging_failed",
      );
    const progress = (fields: object | undefined) =>
      Object.fromEntries(
        Object.entries(fields ?? {}).filter(([key]) =>
          key.includes("curl_progress"),
        ),
      );
    // Raw marker, timing values, URL and destination never reach either consumer.
    expect(
      JSON.stringify([
        Object.entries(metadata).filter(([key]) =>
          key.startsWith("attachment_download_"),
        ),
        stagingEvent,
      ]),
    ).not.toMatch(/hackerai_curl|\d\.\d{6}|private\.example|canary/);
    expect(progress(stagingEvent?.[1] as object)).toEqual(progress(metadata));
    const curlCommands = sandbox.commands.run.mock.calls.map(([c]) => c);
    for (const command of curlCommands) {
      // One static write-out; the body still goes only to the destination.
      expect(command.split(` -w '${CURL_PROGRESS_WRITE_OUT}' `)).toHaveLength(
        2,
      );
      expect(command).toContain(` -o '${file.localPath}' `);
    }
    return { metadata, progress: progress(metadata), curlCommands };
  };

  // Restore only these spies: the module mock keeps its passthrough.
  let spies: jest.SpyInstance[] = [];
  beforeEach(() => {
    spies = [
      ...(["info", "warn", "error"] as const).map((level) =>
        jest.spyOn(console, level).mockImplementation(() => {}),
      ),
      jest.spyOn(phLogger, "event").mockImplementation(() => {}),
    ];
  });
  afterEach(() => spies.forEach((spy) => spy.mockRestore()));

  it.each([
    [
      "an observed exit 28",
      {
        exitCode: 28,
        stderr:
          "curl: (28) Failed to connect to private.example port 443 after 10002 ms: Timeout was reached",
        stdout: CONNECTED,
      },
      { state: "observed", milestone: "connect" },
    ],
    [
      "an observed exit 35",
      {
        exitCode: 35,
        stderr:
          "curl: (35) OpenSSL SSL_connect: SSL_ERROR_SYSCALL in connection to private.example:443 ",
        stdout: AFTER_TLS,
      },
      { state: "observed", milestone: "tls_handshake" },
    ],
    [
      "an observed exit 35 with extra stdout",
      {
        exitCode: 35,
        stderr: "curl: (35) private detail",
        stdout: `private body canary\n${AFTER_TLS}`,
      },
      { state: "unrecognized", milestone: null },
    ],
    [
      "an observed exit 35 without SDK stdout",
      { exitCode: 35, stderr: "curl: (35) private detail" },
      undefined,
    ],
    [
      "another observed curl exit",
      {
        exitCode: 22,
        stderr: "curl: (22) The requested URL returned error: 403",
        stdout: CONNECTED,
      },
      undefined,
    ],
    [
      "an exit known only from message text",
      {
        exitCode: 35,
        stderr: "exit status 35 curl: (35) private detail",
        stdout: AFTER_TLS,
        reported: false,
      },
      undefined,
    ],
  ] as const)(
    "reports curl progress for %s only from its own observed result",
    async (_, outcome, expected) => {
      const sandbox = e2bSandbox([{ ...outcome }]);
      const { metadata, progress, curlCommands } = await stage(sandbox);

      expect(curlCommands).toHaveLength(1);
      expect(progress).toEqual(
        expected
          ? {
              attachment_download_curl_progress_version: 1,
              attachment_download_curl_progress_state: expected.state,
              attachment_download_curl_progress_milestone: expected.milestone,
            }
          : {},
      );
      if ("reported" in outcome)
        expect(metadata).not.toHaveProperty(
          "attachment_download_diagnostic_version",
        );
      else
        expect(metadata).toMatchObject({
          attachment_download_route: "generic_command",
          attachment_download_platform: "unknown",
          attachment_download_exit_code: outcome.exitCode,
        });
    },
  );

  it.each([
    [
      "an observed pinned exit 35 replaces the original with its own marker",
      { exitCode: 35, stderr: "curl: (35) private detail", stdout: AFTER_TLS },
      { exitCode: 35, retryResult: "nonzero", milestone: "tls_handshake" },
    ],
    [
      "an unobserved pinned result keeps the original marker",
      {
        exitCode: 35,
        stderr: "exit status 35",
        stdout: AFTER_TLS,
        reported: false,
      },
      { exitCode: 28, retryResult: "unobserved", milestone: "name_lookup" },
    ],
  ] as const)("%s", async (_, pinned, expected) => {
    jest
      .mocked(resolveCloudAttachmentDnsPin)
      .mockImplementationOnce(async (_sandbox, _url, _signal, onDecision) => {
        onDecision?.("pin_available");
        return "private.example:443:93.184.216.34";
      });
    const sandbox = e2bSandbox([
      { exitCode: 28, stderr: RESOLVING, stdout: LOOKUP_ONLY },
      { ...pinned },
    ]);
    const { metadata, curlCommands } = await stage(sandbox);

    expect(curlCommands).toHaveLength(2);
    expect(curlCommands[1]).toContain(" --resolve ");
    expect(metadata).toMatchObject({
      attachment_download_exit_code: expected.exitCode,
      attachment_download_dns_fallback_retry_result: expected.retryResult,
      attachment_download_curl_progress_state: "observed",
      attachment_download_curl_progress_milestone: expected.milestone,
    });
  });

  it.each([
    [
      "a confirmed exit 60 without reported stdout",
      {
        exitCode: 60,
        stderr:
          "curl: (60) SSL: no alternative certificate subject name matches target hostname 'private.example'\nMore details here: https://curl.se/docs/sslcerts.html\n",
      },
      "hostname_mismatch",
    ],
    [
      "an exit 60 known only from message text",
      {
        exitCode: 60,
        stderr:
          "exit status 60 curl: (60) SSL certificate problem: certificate has expired",
        stdout: CONNECTED,
        reported: false,
      },
      undefined,
    ],
  ] as const)(
    "classifies curl60 wording for %s without another command or retry",
    async (_, outcome, hint) => {
      const sandbox = e2bSandbox([{ ...outcome }]);
      const { metadata, progress, curlCommands } = await stage(sandbox);
      const stagingEvent = jest
        .mocked(phLogger.event)
        .mock.calls.find(
          ([name]) => name === "sandbox_attachment_staging_failed",
        )?.[1] as object;
      const curl60 = (fields: object) =>
        Object.fromEntries(
          Object.entries(fields).filter(([key]) => key.includes("curl60")),
        );

      // Exit 60 is not transient and never enters DNS-pin recovery.
      expect(curlCommands).toHaveLength(1);
      expect(resolveCloudAttachmentDnsPin).not.toHaveBeenCalled();
      expect(progress).toEqual({});
      expect(curl60(stagingEvent)).toEqual(curl60(metadata));
      expect(JSON.stringify(stagingEvent)).not.toMatch(
        /curl\.se|subject name|target host|certificate problem|has expired/,
      );
      if (!hint) {
        expect(metadata).not.toHaveProperty(
          "attachment_download_diagnostic_version",
        );
        expect(curl60(metadata)).toEqual({});
        return;
      }
      expect(metadata).toMatchObject({
        attachment_download_route: "generic_command",
        attachment_download_platform: "unknown",
        attachment_download_exit_code: 60,
        attachment_download_stderr_signal: "tls",
        attachment_download_reported_http_status: null,
        attachment_download_stderr_truncated: false,
      });
      expect(curl60(metadata)).toEqual({
        attachment_download_curl60_version: 1,
        attachment_download_curl60_line_present: true,
        attachment_download_curl60_hint: hint,
      });
    },
  );
});

it.each([
  {
    exitCode: 28,
    stderr: "curl: (28) SSL connection timeout private detail",
    causeClipped: false,
    expected: {
      attachment_download_timeout_version: 1,
      attachment_download_timeout_hint: "tls_handshake",
    },
  },
  {
    exitCode: 1,
    // Earlier private output pushes the public line past the wrapper's clip.
    stderr: `${"private detail ".repeat(80)}\ncurl: (1) Protocol "privateproto" not supported or disabled in libcurl`,
    causeClipped: true,
    expected: {
      attachment_download_curl1_version: 1,
      attachment_download_curl1_line_present: true,
      attachment_download_curl1_hint: "protocol_unsupported_or_disabled",
    },
  },
])(
  "retains bounded curl exit$exitCode wording through staging diagnostics and image bypass",
  async ({ exitCode, stderr, causeClipped, expected: wording }) => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    const event = jest.spyOn(phLogger, "event").mockImplementation(() => {});
    const url = "https://private.example/secret.png?signature=secret";
    const path = "/home/user/upload/private-image.png";
    const rejection = recordAttachmentDownloadFailure(
      new Error(`Failed to download file: ${stderr}\nexitCode: ${exitCode}`),
      {
        platform: "windows",
        shell: "bash",
        httpClient: "curl",
        exitCode,
        stderr,
      },
    );
    recordAttachmentDownloadBoundary(rejection, {
      phase: "failure_diagnostics",
      attempt: 3,
      resultState: "nonzero",
    });
    const sandbox = {
      sandboxKind: "centrifugo",
      getConnectionInfo: () => ({ isDesktop: true }),
      files: { downloadFromUrl: jest.fn().mockRejectedValue(rejection) },
      commands: {
        run: jest.fn(async () => ({
          stdout: "/tmp/fallback-image.png",
          stderr: "",
          exitCode: 0,
        })),
      },
    };
    try {
      const result = await uploadSandboxFiles(
        [{ kind: "url", url, localPath: path }],
        async () => sandbox,
        {
          logContext: {
            service: "agent-long",
            requestId: "run-diag",
            userId: "opaque-user",
            chatId: "opaque-chat",
          },
        },
      );
      expect(result.failedCount).toBe(1);
      const expected = {
        ...wording,
        attachment_download_exit_code: exitCode,
        attachment_download_attempt: 3,
        attachment_download_route: "native_method",
      };
      const metadata = getSandboxUploadFailureMetadata(result)!;
      expect(metadata).toMatchObject(expected);
      const cause = String(metadata.upload_failure_cause);
      expect(cause.endsWith("...")).toBe(causeClipped);
      expect(cause.includes(stderr.split("\n").at(-1)!)).toBe(!causeClipped);
      expect(
        JSON.stringify(Object.keys(wording).map((key) => [key, metadata[key]])),
      ).not.toMatch(/private|secret|Protocol|libcurl|SSL/);
      for (const name of [
        "sandbox_attachment_failure_diagnostics",
        "sandbox_attachment_staging_failed",
      ])
        expect(event).toHaveBeenCalledWith(
          name,
          expect.objectContaining(expected),
        );
      const messages = [
        {
          id: "m1",
          role: "user",
          parts: [{ type: "file", url, mediaType: "image/png" }],
        },
      ] as UIMessage[];
      expect(
        recoverProviderVisibleImagesAfterSandboxUploadFailure(
          messages,
          [{ kind: "url", url, localPath: path }],
          result,
          {
            service: "agent-long",
            userId: "opaque-user",
            chatId: "opaque-chat",
          },
        ),
      ).not.toBeNull();
      const bypass = warn.mock.calls
        .map(([line]) =>
          typeof line === "string" && line.startsWith("{")
            ? JSON.parse(line)
            : null,
        )
        .find((x) => x?.event === "sandbox_image_attachment_staging_bypassed");
      expect(bypass).toMatchObject(expected);
      expect(JSON.stringify(bypass)).not.toMatch(
        /private\.example|secret|private detail|private-image|fallback-image|privateproto/,
      );
    } finally {
      warn.mockRestore();
      info.mockRestore();
      event.mockRestore();
    }
  },
);

it.each([
  {
    directoryProbe: {
      state: "returned" as const,
      output:
        "target_dir_exists=true\ntarget_dir_writable=false\nFilesystem Size Used Avail Use% Mounted on\n/dev/private-disk 10G 9G 1G 90% /private-mount\n",
      truncated: false,
    },
    expected: {
      attachment_download_directory_probe_state: "returned",
      attachment_download_target_dir_exists: true,
      attachment_download_target_dir_writable: false,
      attachment_download_directory_probe_truncated: false,
    },
  },
  {
    directoryProbe: { state: "unavailable" as const },
    expected: {
      attachment_download_directory_probe_state: "unavailable",
      attachment_download_target_dir_exists: null,
      attachment_download_target_dir_writable: null,
      attachment_download_directory_probe_truncated: null,
    },
  },
])(
  "retains the $directoryProbe.state directory probe through staging diagnostics and image bypass",
  async ({ directoryProbe, expected: probe }) => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    const event = jest.spyOn(phLogger, "event").mockImplementation(() => {});
    const url = "https://private.example/secret.png?signature=secret";
    const path = "/home/user/upload/private-image.png";
    const rejection = recordAttachmentDownloadFailure(
      new Error("Failed to download file: curl: (23) private detail"),
      {
        platform: "posix",
        shell: "bash",
        httpClient: "curl",
        exitCode: 23,
        stderr: "curl: (23) private detail",
        directoryProbe,
      },
    );
    recordAttachmentDownloadBoundary(rejection, {
      phase: "failure_diagnostics",
      attempt: 3,
      resultState: "nonzero",
    });
    const sandbox = {
      sandboxKind: "centrifugo",
      getConnectionInfo: () => ({ isDesktop: true }),
      files: { downloadFromUrl: jest.fn().mockRejectedValue(rejection) },
      commands: {
        run: jest.fn(async () => ({
          stdout: "/tmp/fallback-image.png",
          stderr: "",
          exitCode: 0,
        })),
      },
    };
    try {
      const result = await uploadSandboxFiles(
        [{ kind: "url", url, localPath: path }],
        async () => sandbox,
        {
          logContext: {
            service: "agent-long",
            requestId: "run-diag",
            userId: "opaque-user",
            chatId: "opaque-chat",
          },
        },
      );
      expect(result.failedCount).toBe(1);
      const expected = {
        ...probe,
        attachment_download_directory_probe_version: 1,
        attachment_download_exit_code: 23,
        attachment_download_attempt: 3,
        attachment_download_route: "native_method",
      };
      expect(getSandboxUploadFailureMetadata(result)).toMatchObject(expected);
      for (const name of [
        "sandbox_attachment_failure_diagnostics",
        "sandbox_attachment_staging_failed",
      ])
        expect(event).toHaveBeenCalledWith(
          name,
          expect.objectContaining(expected),
        );
      expect(
        recoverProviderVisibleImagesAfterSandboxUploadFailure(
          [
            {
              id: "m1",
              role: "user",
              parts: [{ type: "file", url, mediaType: "image/png" }],
            },
          ] as UIMessage[],
          [{ kind: "url", url, localPath: path }],
          result,
          {
            service: "agent-long",
            userId: "opaque-user",
            chatId: "opaque-chat",
          },
        ),
      ).not.toBeNull();
      const bypass = warn.mock.calls
        .map(([line]) =>
          typeof line === "string" && line.startsWith("{")
            ? JSON.parse(line)
            : null,
        )
        .find((x) => x?.event === "sandbox_image_attachment_staging_bypassed");
      expect(bypass).toMatchObject(expected);
      expect(
        JSON.stringify([
          event.mock.calls,
          bypass,
          Object.keys(expected).map((key) => [
            key,
            getSandboxUploadFailureMetadata(result)![key],
          ]),
        ]),
      ).not.toMatch(/private-disk|private-mount|Filesystem|Mounted on|90%/);
    } finally {
      warn.mockRestore();
      info.mockRestore();
      event.mockRestore();
    }
  },
);
