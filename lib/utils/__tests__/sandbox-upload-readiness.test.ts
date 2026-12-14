jest.mock("server-only", () => ({}), { virtual: true });
// The SDK's template builder imports an ESM parser unused by error handling.
jest.mock("dockerfile-ast", () => ({}), { virtual: true });

import {
  uploadSandboxFiles,
  getSandboxUploadFailureMetadata,
  getSandboxUploadUserMessage,
} from "../sandbox-file-utils";
import {
  checkAttachmentReadiness,
  sampleAttachmentFailureMetrics,
} from "../sandbox-upload-readiness";
import { phLogger } from "@/lib/posthog/server";
import { AttachmentCommandCleanupError } from "@/lib/ai/tools/utils/attachment-command";
import { realpathSync } from "node:fs";
import {
  InvalidArgumentError,
  Sandbox,
  SandboxUnreachableError,
  TimeoutError,
} from "@e2b/code-interpreter";

const files = [1, 2, 3].map((index) => ({
  kind: "url" as const,
  url: `https://example.com/private-${index}?token=secret`,
  localPath: `/home/user/upload/private-${index}`,
}));
const context = {
  service: "agent-long" as const,
  requestId: "run-test",
  userId: "user-test",
  chatId: "chat-test",
};
const ok = { exitCode: 0, stdout: "", stderr: "" };

beforeEach(() => {
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(phLogger, "event").mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it("stops an unhealthy batch after one probe and one reconnect, preserving the workspace", async () => {
  const now = Date.UTC(2026, 10, 1, 15, 36, 42);
  jest.spyOn(Date, "now").mockReturnValue(now);
  const run = jest
    .fn()
    .mockRejectedValue(new Error("Request handshake timed out after 5000ms"));
  const sandbox = {
    sandboxId: "preserved-workspace",
    commands: { run },
    kill: jest.fn(),
    getMetrics: jest.fn().mockResolvedValue([
      {
        timestamp: new Date(now - 480_000),
        cpuUsedPct: 99,
        memUsed: 900,
        memTotal: 1000,
        diskUsed: 30,
        diskTotal: 100,
      },
    ]),
  };
  const ensure = jest.fn(async () => sandbox);
  const result = await uploadSandboxFiles(files, ensure, {
    retryAfterReconnectOnTransientFailure: true,
    logContext: context,
  });
  expect(result.failedCount).toBe(3);
  expect(run).toHaveBeenCalledTimes(2);
  expect(run.mock.calls.every(([command]) => command === "true")).toBe(true);
  expect(ensure).toHaveBeenCalledTimes(2);
  expect(sandbox.kill).not.toHaveBeenCalled();
  expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
    upload_failure_phase: "readiness",
    upload_failure_reason: "command_channel_failure",
    upload_failure_readiness_probe_reason: "operation_timeout",
    upload_retried_after_reconnect: true,
  });
  expect(phLogger.event).toHaveBeenCalledWith(
    "sandbox_attachment_reconnect",
    expect.objectContaining({
      same_sandbox: true,
      recovery_strategy: "reconnect",
    }),
  );
  expect(phLogger.event).toHaveBeenCalledWith(
    "sandbox_attachment_failure_diagnostics",
    expect.objectContaining({
      cpu_used_pct: 99,
      memory_used_bytes: 900,
      metrics_sample_age_ms: 480_000,
      readiness_probe_reason: "operation_timeout",
    }),
  );
  const diagnostics = jest
    .mocked(phLogger.event)
    .mock.calls.filter(
      ([event]) => event === "sandbox_attachment_failure_diagnostics",
    );
  expect(diagnostics.map(([, fields]) => fields.staging_attempt)).toEqual([
    "initial",
    "reconnect_retry",
  ]);
  expect(diagnostics.map(([, fields]) => fields.metrics_sample_age_ms)).toEqual(
    [480_000, 480_000],
  );
  expect(sandbox.getMetrics).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(jest.mocked(phLogger.event).mock.calls)).not.toMatch(
    /private-|secret|preserved-workspace/,
  );
});

it.each(
  [
    {
      reason: "permission_denied",
      message:
        "[invalid_argument] error starting process 'private-command': fork/exec /private/shell: permission denied",
    },
    {
      reason: "process_start_missing_path",
      message:
        "[invalid_argument] error starting process '/private/shell -l -c true': open /private/device: no such file or directory",
    },
  ].flatMap((failure) =>
    (["agent-long", "chat-handler"] as const).map((service) => ({
      ...failure,
      service,
    })),
  ),
)(
  "attributes $reason readiness in $service without changing recovery or exposing paths",
  async ({ service, message, reason }) => {
    const sandbox = {
      sandboxId: "preserved-workspace",
      commands: {
        run: jest.fn().mockRejectedValue(new Error(message)),
      },
      kill: jest.fn(),
    };
    const ensure = jest.fn(async () => sandbox);
    const result = await uploadSandboxFiles(files, ensure, {
      retryAfterReconnectOnTransientFailure: true,
      logContext: { ...context, service },
    });
    expect(result.failedCount).toBe(3);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
    expect(sandbox.kill).not.toHaveBeenCalled();
    expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
      upload_failure_phase: "readiness",
      upload_failure_reason: "unknown",
      upload_failure_sandbox_readiness_reason: "unknown",
      upload_failure_transient_sandbox_command: false,
      upload_failure_readiness_probe_reason: reason,
    });
    expect(getSandboxUploadUserMessage(result)).toBe(
      "Failed to upload 3 attachments to the computer. Please try again.",
    );
    for (const event of [
      "sandbox_attachment_failure_diagnostics",
      "sandbox_attachment_staging_failed",
    ]) {
      const calls = jest
        .mocked(phLogger.event)
        .mock.calls.filter(([name]) => name === event);
      expect(calls).toHaveLength(1);
      expect(calls[0][1]).toMatchObject({
        readiness_probe_reason: reason,
        service,
        request_id: context.requestId,
      });
    }
    const logs = [console.warn, console.error].flatMap(
      (logger) => jest.mocked(logger).mock.calls,
    );
    expect(logs.map(([payload]) => JSON.parse(payload))).toEqual([
      expect.objectContaining({
        event: "sandbox_attachment_failure_diagnostics",
        readiness_probe_reason: reason,
      }),
      expect.objectContaining({
        event: "sandbox_attachment_staging_failed",
        readiness_probe_reason: reason,
      }),
    ]);
    expect(
      JSON.stringify([logs, jest.mocked(phLogger.event).mock.calls]),
    ).not.toMatch(/private-command|\/private|private-|secret|invalid_argument/);
  },
);

it.each([
  "private failure detail",
  "[invalid_argument] error downloading file: open /private/source: no such file or directory",
])(
  "keeps unrecognized readiness causes unknown without trusting error properties: %s",
  async (message) => {
    const run = jest.fn().mockRejectedValue(
      Object.assign(new Error(message), {
        readinessProbeReason: "private-label",
      }),
    );
    const result = await uploadSandboxFiles(
      files,
      async () => ({ commands: { run } }),
      { logContext: context },
    );
    expect(run).toHaveBeenCalledTimes(1);
    expect(getSandboxUploadFailureMetadata(result)).toHaveProperty(
      "upload_failure_readiness_probe_reason",
      "unknown",
    );
    expect(JSON.stringify(jest.mocked(phLogger.event).mock.calls)).not.toMatch(
      /private failure detail|private-label|\/private\/source/,
    );
  },
);

it.each([
  ["AuthenticationError", "authentication"],
  ["InvalidArgumentError", "invalid_argument"],
  ["Error", "other_error"],
])(
  "records only the bounded SDK class for an unknown E2B readiness start rejection",
  async (name, errorKind) => {
    const error = Object.assign(new Error("private-sdk-canary"), { name });
    const run = jest.fn().mockRejectedValue(error);
    const ensure = jest.fn(async () => ({ commands: { run } }));
    const { signal } = new AbortController();
    const result = await uploadSandboxFiles(files, ensure, {
      signal,
      logContext: context,
      retryAfterReconnectOnTransientFailure: true,
    });

    expect(result.failedCount).toBe(files.length);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toBe("true");
    expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
      upload_failure_phase: "readiness",
      upload_failure_readiness_probe_reason: "unknown",
      attachment_command_stage: "start",
      attachment_command_error_kind: "other",
    });

    for (const event of [
      "sandbox_attachment_failure_diagnostics",
      "sandbox_attachment_staging_failed",
    ]) {
      expect(phLogger.event).toHaveBeenCalledWith(
        event,
        expect.objectContaining({
          e2b_readiness_start_error_kind: errorKind,
        }),
      );
    }
    const consoleDiagnostics = [console.warn, console.error]
      .flatMap((logger) => jest.mocked(logger).mock.calls)
      .map(([payload]) => JSON.parse(payload));
    expect(consoleDiagnostics).toHaveLength(2);
    expect(consoleDiagnostics).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event: "sandbox_attachment_failure_diagnostics",
          e2b_readiness_start_error_kind: errorKind,
        }),
        expect.objectContaining({
          event: "sandbox_attachment_staging_failed",
          e2b_readiness_start_error_kind: errorKind,
        }),
      ]),
    );
    expect(
      JSON.stringify([
        consoleDiagnostics,
        jest.mocked(phLogger.event).mock.calls,
      ]),
    ).not.toMatch(/private-sdk-|private-[0-9]|token=secret/);
  },
);

it("omits the E2B start class for a foreground readiness rejection", async () => {
  const error = Object.assign(new Error("fixture"), {
    name: "InvalidArgumentError",
  });
  const run = jest.fn().mockRejectedValue(error);
  const result = await uploadSandboxFiles(
    files,
    async () => ({ commands: { run } }),
    {
      logContext: context,
    },
  );

  expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
    upload_failure_phase: "readiness",
    attachment_command_stage: "foreground",
  });
  const [, failed] = jest
    .mocked(phLogger.event)
    .mock.calls.find(([name]) => name === "sandbox_attachment_staging_failed")!;
  expect(failed).not.toHaveProperty("e2b_readiness_start_error_kind");
});

describe("E2B readiness missing-path operand", () => {
  // Mirrors envd's InvalidArgument start rejection; the paths are canaries.
  const startRejection = (operand: string) =>
    `[invalid_argument] error starting process '/bin/bash -l -c true private-cmd-canary': open ${operand}: no such file or directory`;
  const devNull = startRejection("/dev/null");
  const PRIVACY_CANARY =
    /\/dev\/null|canary|\[invalid_argument\]|error starting process|no such file|private-[0-9]|token=secret/;
  const GENERIC_GUIDANCE =
    "Failed to upload 3 attachments to the computer. Please try again.";

  // A caller signal selects the adapter's background start stage.
  const stageWithStartRejection = async (
    sandbox: object,
    foreground = false,
  ) => {
    const ensure = jest.fn(async () => sandbox);
    const result = await uploadSandboxFiles(files, ensure, {
      ...(!foreground && { signal: new AbortController().signal }),
      retryAfterReconnectOnTransientFailure: true,
      logContext: context,
    });
    const events = (name: string) =>
      jest
        .mocked(phLogger.event)
        .mock.calls.filter(([event]) => event === name)
        .map(([, fields]) => fields);
    const logs = [console.warn, console.error]
      .flatMap((logger) => jest.mocked(logger).mock.calls)
      .map(([payload]) => JSON.parse(payload));
    return { ensure, result, events, logs };
  };

  it("projects a genuine SDK start rejection for the null device", async () => {
    // Drive the pinned SDK's own Commands.start -> handleRpcError mapping,
    // replacing only the envd RPC stream; no request leaves the test.
    const { ConnectError, Code } = jest.requireActual(
      require.resolve("@connectrpc/connect", {
        paths: [realpathSync(require.resolve("e2b"))],
      }),
    );
    const sandbox = new Sandbox({
      sandboxId: "workspace-test",
      envdVersion: "0.4.0",
      apiKey: "e2b_test_offline",
    });
    const start = jest.fn(() => ({
      [Symbol.asyncIterator]: () => ({
        next: () =>
          Promise.reject(
            new ConnectError(
              devNull.replace(/^\[invalid_argument\] /, ""),
              Code.InvalidArgument,
            ),
          ),
      }),
    }));
    (sandbox.commands as unknown as { rpc: unknown }).rpc = { start };
    sandbox.getMetrics = jest.fn().mockResolvedValue([]);
    await expect(
      sandbox.commands.run("true", { background: true }),
    ).rejects.toBeInstanceOf(InvalidArgumentError);
    start.mockClear();

    const { ensure, result, events, logs } =
      await stageWithStartRejection(sandbox);

    expect(ensure).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0][0]).toMatchObject({
      process: { args: ["-l", "-c", "true"] },
    });
    expect(result.failedCount).toBe(files.length);
    expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
      upload_failure_phase: "readiness",
      upload_failure_readiness_probe_reason: "process_start_missing_path",
      attachment_command_stage: "start",
      attachment_command_handle_acquired: false,
      attachment_command_error_kind: "other",
    });
    expect(getSandboxUploadFailureMetadata(result)).not.toHaveProperty(
      "e2b_readiness_missing_path_v1",
    );
    // Retrying cannot start this workspace's probe, so do not suggest it.
    expect(getSandboxUploadUserMessage(result)).toBe(
      "Your Cloud workspace couldn’t start the attachment check. Contact HackerAI support and include the chat link.",
    );
    const [diagnostics] = events("sandbox_attachment_failure_diagnostics");
    expect(diagnostics).toMatchObject({
      readiness_probe_reason: "process_start_missing_path",
      e2b_readiness_missing_path_v1: "dev_null",
    });
    expect(diagnostics).not.toHaveProperty("e2b_readiness_start_error_kind");
    expect(logs).toEqual([
      expect.objectContaining({
        event: "sandbox_attachment_failure_diagnostics",
        e2b_readiness_missing_path_v1: "dev_null",
      }),
      expect.not.objectContaining({
        e2b_readiness_missing_path_v1: expect.anything(),
      }),
    ]);
    const [failed] = events("sandbox_attachment_staging_failed");
    expect(failed).not.toHaveProperty("e2b_readiness_missing_path_v1");
    expect(
      JSON.stringify([logs, jest.mocked(phLogger.event).mock.calls]),
    ).not.toMatch(PRIVACY_CANARY);
  });

  it.each([
    ["another operand", startRejection("/private-0-canary/dev"), "other_path"],
    ["a null-device prefix", startRejection("/dev/null.canary"), "other_path"],
    ["a null-device suffix", startRejection("/canary/dev/null"), "other_path"],
    [
      "a repeated operand",
      startRejection("/canary: open /dev/null"),
      undefined,
    ],
    [
      "a repeated terminal cause",
      startRejection("/dev/null: no such file or directory"),
      undefined,
    ],
    ["an empty operand", startRejection(""), undefined],
    ["a padded operand", startRejection(" /dev/null"), undefined],
    ["a control character", startRejection("/dev\u0000/null"), undefined],
  ])("bounds %s from a genuine SDK error", async (_case, message, expected) => {
    const run = jest.fn().mockRejectedValue(new InvalidArgumentError(message));
    const { events, logs, result } = await stageWithStartRejection({
      commands: { run },
    });

    expect(run).toHaveBeenCalledTimes(1);
    expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
      upload_failure_readiness_probe_reason: "process_start_missing_path",
      attachment_command_stage: "start",
    });
    const [diagnostics] = events("sandbox_attachment_failure_diagnostics");
    if (expected) {
      expect(diagnostics.e2b_readiness_missing_path_v1).toBe(expected);
    } else {
      expect(diagnostics).not.toHaveProperty("e2b_readiness_missing_path_v1");
    }
    expect(getSandboxUploadUserMessage(result)).toBe(GENERIC_GUIDANCE);
    expect(
      JSON.stringify([logs, jest.mocked(phLogger.event).mock.calls]),
    ).not.toMatch(PRIVACY_CANARY);
  });

  const accessorMessage = () => {
    const error = new InvalidArgumentError("fixture");
    Object.defineProperty(error, "message", { get: () => devNull });
    return error;
  };
  const inheritedMessage = () => {
    const error = new InvalidArgumentError("fixture");
    delete (error as { message?: string }).message;
    return Object.setPrototypeOf(
      error,
      Object.create(InvalidArgumentError.prototype, {
        message: { value: devNull },
      }),
    );
  };
  const inheritedName = () => {
    class ForeignError extends Error {}
    ForeignError.prototype.name = "InvalidArgumentError";
    return new ForeignError(devNull);
  };

  it.each([
    ["a foreign error class", () => new Error(devNull)],
    ["an inherited SDK name", inheritedName],
    [
      "a forged SDK prototype",
      () =>
        Object.assign(Object.create(InvalidArgumentError.prototype), {
          message: devNull,
        }),
    ],
    [
      "a wrapper around a genuine SDK error",
      () => new Error(devNull, { cause: new InvalidArgumentError(devNull) }),
    ],
    ["an accessor message", accessorMessage],
    ["an inherited message", inheritedMessage],
  ])("omits the operand for %s", async (_case, createError) => {
    const run = jest.fn().mockRejectedValue(createError());
    const { events, logs, result } = await stageWithStartRejection({
      commands: { run },
    });

    expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
      upload_failure_readiness_probe_reason: "process_start_missing_path",
      attachment_command_stage: "start",
    });
    const [diagnostics] = events("sandbox_attachment_failure_diagnostics");
    expect(diagnostics).not.toHaveProperty("e2b_readiness_missing_path_v1");
    expect(getSandboxUploadUserMessage(result)).toBe(GENERIC_GUIDANCE);
    expect(
      JSON.stringify([logs, jest.mocked(phLogger.event).mock.calls]),
    ).not.toMatch(PRIVACY_CANARY);
  });

  it.each([
    [
      "a prefixed message",
      false,
      () => new InvalidArgumentError(`wrapped ${devNull}`),
      {
        readiness_probe_reason: "unknown",
        attachment_command_stage: "start",
        e2b_readiness_start_error_kind: "invalid_argument",
      },
    ],
    [
      "a non-Error object",
      false,
      () => ({ name: "InvalidArgumentError", message: devNull }),
      {
        readiness_probe_reason: "unknown",
        attachment_command_stage: "start",
        e2b_readiness_start_error_kind: "invalid_argument",
      },
    ],
    [
      "a foreground rejection",
      true,
      () => new InvalidArgumentError(devNull),
      {
        readiness_probe_reason: "process_start_missing_path",
        attachment_command_stage: "foreground",
      },
    ],
  ])(
    "omits the operand for %s",
    async (_case, foreground, createError, existing) => {
      const run = jest.fn().mockRejectedValue(createError());
      const { events, logs, result } = await stageWithStartRejection(
        { commands: { run } },
        foreground,
      );
      const [diagnostics] = events("sandbox_attachment_failure_diagnostics");
      expect(diagnostics).toMatchObject(existing);
      expect(diagnostics).not.toHaveProperty("e2b_readiness_missing_path_v1");
      expect(getSandboxUploadUserMessage(result)).toBe(GENERIC_GUIDANCE);
      expect(
        JSON.stringify([logs, jest.mocked(phLogger.event).mock.calls]),
      ).not.toMatch(PRIVACY_CANARY);
    },
  );
});

describe("E2B readiness start timeout origin", () => {
  const LABEL = "e2b_readiness_start_timeout_origin_v1";
  const PRIVACY_CANARY =
    /canary|handshake|likely due|exceeding|\[canceled\]|\[deadline_exceeded\]|private-[0-9]|token=secret/;

  // Drive the pinned SDK's own Commands.start -> handleRpcError mapping,
  // replacing only the envd RPC stream; no request leaves the test.
  const sdkSandbox = (code: "Canceled" | "DeadlineExceeded", text: string) => {
    const { ConnectError, Code } = jest.requireActual(
      require.resolve("@connectrpc/connect", {
        paths: [realpathSync(require.resolve("e2b"))],
      }),
    );
    const sandbox = new Sandbox({
      sandboxId: "workspace-test",
      envdVersion: "0.4.0",
      apiKey: "e2b_test_offline",
    });
    const start = jest.fn(() => ({
      [Symbol.asyncIterator]: () => ({
        next: () => Promise.reject(new ConnectError(text, Code[code])),
      }),
    }));
    (sandbox.commands as unknown as { rpc: unknown }).rpc = { start };
    sandbox.getMetrics = jest.fn().mockResolvedValue([]);
    return { sandbox, start };
  };
  const genuineTimeout = async (
    code: "Canceled" | "DeadlineExceeded",
    text: string,
  ) =>
    (await sdkSandbox(code, text)
      .sandbox.commands.run("true", { background: true })
      .catch((error: unknown) => error)) as TimeoutError;
  const genuineDeadline = () =>
    genuineTimeout("DeadlineExceeded", "the operation timed out canary");

  // A caller signal selects the adapter's background start stage.
  const stage = async (sandbox: object, foreground = false) => {
    const ensure = jest.fn(async () => sandbox);
    const result = await uploadSandboxFiles(files, ensure, {
      ...(!foreground && { signal: new AbortController().signal }),
      retryAfterReconnectOnTransientFailure: true,
      logContext: context,
    });
    const events = (name: string) =>
      jest
        .mocked(phLogger.event)
        .mock.calls.filter(([event]) => event === name)
        .map(([, fields]) => fields);
    // Diagnostics are JSON; retry notices are existing prose outside scope.
    const logs = [console.warn, console.error]
      .flatMap((logger) => jest.mocked(logger).mock.calls)
      .map(([payload]) => String(payload))
      .filter((payload) => payload.startsWith("{"))
      .map((payload) => JSON.parse(payload));
    const labels = [
      ...events("sandbox_attachment_failure_diagnostics"),
      ...logs.filter(
        ({ event }) => event === "sandbox_attachment_failure_diagnostics",
      ),
    ].map((fields) => fields[LABEL]);
    const unlabeled = [
      ...events("sandbox_attachment_staging_failed"),
      ...logs.filter(
        ({ event }) => event !== "sandbox_attachment_failure_diagnostics",
      ),
    ];
    expect(unlabeled.length).toBeGreaterThan(0);
    for (const fields of unlabeled) expect(fields).not.toHaveProperty(LABEL);
    expect(getSandboxUploadFailureMetadata(result)).not.toHaveProperty(LABEL);
    expect(
      JSON.stringify([logs, jest.mocked(phLogger.event).mock.calls]),
    ).not.toMatch(PRIVACY_CANARY);
    return { ensure, result, events, labels };
  };

  it.each([
    ["Canceled", "Request handshake timed out after 5000ms", "rpc_canceled"],
    ["DeadlineExceeded", "the operation timed out", "rpc_deadline"],
  ] as const)(
    "labels both attempts of a genuine SDK %s start timeout",
    async (code, text, origin) => {
      const { sandbox, start } = sdkSandbox(code, `${text} canary`);
      await expect(
        sandbox.commands.run("true", { background: true }),
      ).rejects.toBeInstanceOf(TimeoutError);
      start.mockClear();

      const { ensure, result, events, labels } = await stage(sandbox);

      expect(ensure).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenCalledTimes(2);
      expect(result.failedCount).toBe(files.length);
      expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
        upload_failure_phase: "readiness",
        upload_failure_readiness_probe_reason: "operation_timeout",
        upload_retried_after_reconnect: true,
        attachment_command_stage: "start",
        attachment_command_handle_acquired: false,
        attachment_command_error_kind: "timeout",
      });
      const diagnostics = events("sandbox_attachment_failure_diagnostics");
      expect(diagnostics.map((fields) => fields?.staging_attempt)).toEqual([
        "initial",
        "reconnect_retry",
      ]);
      for (const fields of diagnostics) {
        expect(fields).toMatchObject({
          readiness_probe_reason: "operation_timeout",
          [LABEL]: origin,
        });
        expect(fields).not.toHaveProperty("e2b_readiness_start_error_kind");
        expect(fields).not.toHaveProperty("e2b_readiness_missing_path_v1");
      }
      expect(labels).toEqual([origin, origin, origin, origin]);
    },
  );

  it.each([
    ["unsupported text", async () => new TimeoutError("canary")],
    [
      "an accessor message",
      async () => {
        const { message } = await genuineDeadline();
        const error = new TimeoutError("fixture");
        Object.defineProperty(error, "message", { get: () => message });
        return error;
      },
    ],
  ])(
    "leaves a genuine SDK start timeout with %s unclassified",
    async (_case, createError) => {
      const run = jest.fn().mockRejectedValue(await createError());
      const { labels } = await stage({ commands: { run } });
      expect(run.mock.calls[0][0]).toBe("true");
      expect(labels.length).toBeGreaterThan(0);
      expect(new Set(labels)).toEqual(new Set(["unclassified"]));
    },
  );

  it.each([
    [
      "a foreign error with the SDK name and text",
      async () =>
        Object.assign(new Error((await genuineDeadline()).message), {
          name: "TimeoutError",
        }),
    ],
    [
      "a genuine timeout carrying a cause",
      async () =>
        Object.assign(await genuineDeadline(), { cause: new Error("canary") }),
    ],
    [
      "an SDK unreachable wrapper",
      async () =>
        new SandboxUnreachableError("canary", {
          cause: await genuineDeadline(),
        }),
    ],
  ])("omits the origin for %s", async (_case, createError) => {
    const run = jest.fn().mockRejectedValue(await createError());
    const { events, labels } = await stage({ commands: { run } });
    const [diagnostics] = events("sandbox_attachment_failure_diagnostics");
    expect(diagnostics).toMatchObject({
      readiness_probe_reason: "operation_timeout",
      attachment_command_stage: "start",
    });
    expect(labels.every((label) => label === undefined)).toBe(true);
  });

  it("omits the origin for a foreground readiness timeout", async () => {
    const run = jest.fn().mockRejectedValue(await genuineDeadline());
    const { events, labels } = await stage({ commands: { run } }, true);
    const [diagnostics] = events("sandbox_attachment_failure_diagnostics");
    expect(diagnostics).toMatchObject({
      readiness_probe_reason: "operation_timeout",
      attachment_command_stage: "foreground",
    });
    expect(labels.every((label) => label === undefined)).toBe(true);
  });

  it("omits the origin once the readiness command has a process", async () => {
    const timeout = await genuineDeadline();
    const handle = {
      pid: 7,
      exitCode: undefined,
      stdout: "",
      stderr: "",
      wait: jest.fn().mockRejectedValue(timeout),
      disconnect: jest.fn().mockResolvedValue(undefined),
    };
    const kill = jest.fn().mockResolvedValue(true);
    const run = jest.fn().mockResolvedValue(handle);
    const { events, labels } = await stage({ commands: { run, kill } });
    const [diagnostics] = events("sandbox_attachment_failure_diagnostics");
    expect(diagnostics).toMatchObject({
      readiness_probe_reason: "operation_timeout",
      attachment_command_stage: "wait",
      attachment_command_handle_acquired: true,
      attachment_command_error_kind: "timeout",
    });
    expect(labels.every((label) => label === undefined)).toBe(true);
  });

  it("omits the origin for a transfer start timeout", async () => {
    // Not transient, so the transfer is neither retried nor reconnected.
    const timeout = await genuineTimeout("Canceled", "canary");
    const run = jest.fn(async (command: string) => {
      if (command.startsWith("curl ")) throw timeout;
      return {
        pid: 7,
        wait: jest.fn().mockResolvedValue(ok),
        disconnect: jest.fn().mockResolvedValue(undefined),
      };
    });
    const { events, labels } = await stage({ commands: { run } });
    expect(run.mock.calls[0][0]).toBe("true");
    const diagnostics = events("sandbox_attachment_failure_diagnostics");
    expect(diagnostics.length).toBeGreaterThan(0);
    for (const fields of diagnostics)
      expect(fields).toMatchObject({
        failure_phase: "transfer",
        attachment_command_stage: "start",
        attachment_command_error_kind: "timeout",
      });
    expect(labels.every((label) => label === undefined)).toBe(true);
  });
});

it("does not grant an extra reconnect after acquisition consumed the batch budget", async () => {
  const run = jest.fn().mockRejectedValue(new Error("operation timed out"));
  const ensure = jest
    .fn()
    .mockRejectedValueOnce(new Error("Failed to place sandbox"))
    .mockResolvedValue({ commands: { run } });
  const result = await uploadSandboxFiles(files, ensure, {
    retryAfterReconnectOnTransientFailure: true,
    logContext: context,
  });
  expect(ensure).toHaveBeenCalledTimes(2);
  expect(run).toHaveBeenCalledTimes(1);
  expect(result.failedCount).toBe(3);
  expect(result.retriedAfterReconnect).toBe(true);
  expect(getSandboxUploadFailureMetadata(result)).toHaveProperty(
    "upload_failure_readiness_probe_reason",
    "operation_timeout",
  );
});

it("stages every attachment only after the reconnected command channel proves ready", async () => {
  const first = {
    sandboxId: "same",
    commands: {
      run: jest
        .fn()
        .mockRejectedValue(
          new Error("Request handshake timed out after 5000ms"),
        ),
    },
  };
  const run = jest.fn().mockResolvedValue(ok);
  const second = { sandboxId: "same", commands: { run } };
  const ensure = jest
    .fn()
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(second);
  const result = await uploadSandboxFiles(files, ensure, {
    retryAfterReconnectOnTransientFailure: true,
  });
  expect(result.failedCount).toBe(0);
  expect(run.mock.calls[0][0]).toBe("true");
  expect(
    run.mock.calls.filter(([command]) => command.startsWith("curl ")),
  ).toHaveLength(3);
});

it("does not reconnect or stage after Stop arrives during readiness", async () => {
  const controller = new AbortController();
  const sandbox = {
    commands: {
      run: jest.fn(async () => {
        controller.abort();
        throw controller.signal.reason;
      }),
    },
  };
  const ensure = jest.fn(async () => sandbox);
  await expect(
    uploadSandboxFiles(files, ensure, {
      signal: controller.signal,
      retryAfterReconnectOnTransientFailure: true,
    }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(ensure).toHaveBeenCalledTimes(1);
  expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
});

it.each([
  [
    "The selected computer is disconnected. Reconnect that computer to continue this task.",
    "local_command_unavailable",
    "Reconnect it in Remote Control",
  ],
  [
    "Selected connection is unavailable",
    "local_command_unavailable",
    "Reconnect it in Remote Control",
  ],
])(
  "preserves disconnected acquisition guidance: %s",
  async (message, reason, guidance) => {
    const ensure = jest.fn().mockRejectedValue(new Error(message));
    const result = await uploadSandboxFiles(files, ensure, {
      retryAfterReconnectOnTransientFailure: true,
    });
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
      upload_failure_phase: "acquisition",
      upload_failure_reason: reason,
    });
    expect(getSandboxUploadFailureMetadata(result)).not.toHaveProperty(
      "upload_failure_readiness_probe_reason",
    );
    expect(getSandboxUploadUserMessage(result)).toContain(guidance);
  },
);

it.each([
  [
    "Failed to download file: curl: (6) Could not resolve host: example.com",
    "attachment_dns_failure",
    "DNS",
  ],
  [
    "Failed to download file: curl: (6) getaddrinfo() thread failed to start",
    "attachment_resource_exhausted",
    "system resources",
  ],
  [
    "No supported Windows attachment transfer client is available",
    "attachment_client_unavailable",
    "Install one",
  ],
])(
  "classifies transfer failure without a reconnect: %s",
  async (message, reason, guidance) => {
    const sandbox = {
      sandboxKind: "centrifugo",
      files: {
        downloadFromUrl: jest.fn().mockRejectedValue(new Error(message)),
      },
    };
    const ensure = jest.fn(async () => sandbox);
    const result = await uploadSandboxFiles(files, ensure, {
      retryAfterReconnectOnTransientFailure: true,
    });
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(getSandboxUploadFailureMetadata(result)).toMatchObject({
      upload_failure_reason: reason,
    });
    expect(getSandboxUploadFailureMetadata(result)).not.toHaveProperty(
      "upload_failure_readiness_probe_reason",
    );
    expect(getSandboxUploadUserMessage(result)).toContain(guidance);
  },
);

it("bounds stalled metrics and filters untrusted fields", async () => {
  jest.useFakeTimers();
  const stalled = sampleAttachmentFailureMetrics({
    getMetrics: () => new Promise(() => {}),
  } as any);
  await jest.advanceTimersByTimeAsync(1000);
  await expect(stalled).resolves.toEqual({ metrics_status: "unavailable" });
  const result = await sampleAttachmentFailureMetrics({
    getMetrics: async () => [
      {
        cpuUsedPct: 10,
        memUsed: NaN,
        diskUsed: -1,
        path: "private",
        command: "private",
      },
    ],
  } as any);
  expect(result).toEqual({ metrics_status: "available", cpu_used_pct: 10 });
  expect(jest.getTimerCount()).toBe(0);
});

it.each([
  ["old", -480_000, 480_000],
  ["future", 500, -500],
] as const)(
  "reports the selected %s metrics sample age",
  async (_, offset, age) => {
    const now = Date.UTC(2026, 10, 1, 15, 36, 42);
    jest.spyOn(Date, "now").mockReturnValue(now);
    const getMetrics = jest.fn().mockResolvedValue([
      { timestamp: new Date(now - 600_000), cpuUsedPct: 90 },
      { timestamp: new Date(now + offset), cpuUsedPct: 10, path: "private" },
    ]);

    await expect(
      sampleAttachmentFailureMetrics({ getMetrics } as any),
    ).resolves.toEqual({
      metrics_status: "available",
      metrics_sample_age_ms: age,
      cpu_used_pct: 10,
    });
    expect(getMetrics).toHaveBeenCalledTimes(1);
    expect(getMetrics).toHaveBeenCalledWith({
      requestTimeoutMs: 1_000,
      start: new Date(now - 5 * 60_000),
      end: new Date(now),
    });
  },
);

it.each([undefined, new Date(NaN), "2026-11-01T15:36:42Z", 1_793_547_402_000])(
  "retains numeric metrics without guessing an invalid sample timestamp: %p",
  async (timestamp) => {
    await expect(
      sampleAttachmentFailureMetrics({
        getMetrics: async () => [{ timestamp, cpuUsedPct: 10 }],
      } as any),
    ).resolves.toEqual({ metrics_status: "available", cpu_used_pct: 10 });
  },
);

it("retains a wrapped E2B 504 after the acquisition budget is spent", async () => {
  const { CloudAcquisitionBudgetExhaustedError } =
    await import("@/lib/ai/tools/utils/cloud-acquisition-budget");
  const cause = Object.assign(new Error("Cloud sandbox unavailable"), {
    name: "E2BAcquisitionError",
    diagnostics: {
      e2b_phase: "connect",
      e2b_error_category: "transient",
      e2b_http_status: 504,
    },
  });
  const ensure = jest
    .fn()
    .mockRejectedValue(new CloudAcquisitionBudgetExhaustedError(cause));
  const result = await uploadSandboxFiles(files, ensure, {
    retryAfterReconnectOnTransientFailure: true,
  });
  expect(ensure).toHaveBeenCalledTimes(1);
  expect(result.failedCount).toBe(3);
  expect(result.failureDetails).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        phase: "acquisition",
        reason: "sandbox_operation_timeout",
        sandboxReadinessReason: "operation_timeout",
      }),
    ]),
  );
  expect(getSandboxUploadUserMessage(result)).toBe(
    "Cloud connection timed out before preparing your attachment. Your workspace is preserved. Try again shortly.",
  );
});

it.each(["the refusing acquisition", "a later blocked acquisition"])(
  "does not promise a retry when E2B refuses to restore hung memory: %s",
  async (label) => {
    const { CloudAcquisitionBudgetExhaustedError } =
      await import("@/lib/ai/tools/utils/cloud-acquisition-budget");
    const refused = Object.assign(new Error("needs recovery"), {
      name: "E2BAcquisitionError",
      diagnostics: {
        e2b_phase: "connect",
        e2b_error_category: "transient",
        e2b_http_status: 409,
        e2b_connect_conflict_message_signal: "guest_agent_unresponsive",
      },
    });
    const ensure = jest.fn().mockRejectedValue(
      label === "the refusing acquisition"
        ? refused
        : new CloudAcquisitionBudgetExhaustedError(refused, {
            kind: "disabled",
            reason: "workspace_recovery_required",
          }),
    );
    const result = await uploadSandboxFiles(files, ensure, {
      retryAfterReconnectOnTransientFailure: true,
    });
    const message = getSandboxUploadUserMessage(result);
    expect(message).toContain("needs recovery");
    expect(message).toContain("workspace recovery prompt");
    expect(message).not.toMatch(/try again shortly|please try again/i);
  },
);

const timeoutError = (message: string) =>
  Object.assign(new Error(message), { name: "TimeoutError" });

/** Models the SDK's two budgets: requestTimeoutMs bounds only the wait for a
 * process ID; timeoutMs bounds the whole command from its start. */
function timedCloudSandbox({
  startMs,
  exitMs,
}: {
  startMs: number;
  exitMs: number;
}) {
  const kill = jest.fn(async () => true);
  const run = jest.fn(
    (
      command: string,
      options: { timeoutMs: number; requestTimeoutMs: number },
    ) =>
      new Promise((resolve, reject) => {
        const timers: ReturnType<typeof setTimeout>[] = [];
        const handle = {
          pid: 4242,
          exitCode: undefined as number | undefined,
          wait: () =>
            new Promise((settle, fail) => {
              if (command !== "true") {
                handle.exitCode = 0;
                return settle(ok);
              }
              timers.push(
                setTimeout(() => {
                  handle.exitCode = 0;
                  settle(ok);
                }, exitMs - startMs),
                setTimeout(
                  () =>
                    fail(
                      timeoutError(
                        "[deadline_exceeded] the operation timed out",
                      ),
                    ),
                  options.timeoutMs - startMs,
                ),
              );
            }),
          disconnect: async () => timers.forEach(clearTimeout),
        };
        if (command !== "true") return resolve(handle);
        if (startMs >= options.requestTimeoutMs)
          setTimeout(
            () =>
              reject(
                timeoutError(
                  `Request handshake timed out after ${options.requestTimeoutMs}ms`,
                ),
              ),
            options.requestTimeoutMs,
          );
        else setTimeout(() => resolve(handle), startMs);
      }),
  );
  return { sandboxId: "timed-workspace", commands: { run, kill } };
}

const probe = (
  sandbox: ReturnType<typeof timedCloudSandbox>,
  signal = new AbortController().signal,
) => {
  const settled = jest.fn();
  checkAttachmentReadiness(sandbox as any, signal).then(settled, settled);
  return settled;
};

it("stages attachments once after a healthy login shell that needs six seconds", async () => {
  jest.useFakeTimers();
  const sandbox = timedCloudSandbox({ startMs: 200, exitMs: 6_000 });
  const ensure = jest.fn(async () => sandbox);
  const pending = uploadSandboxFiles(files, ensure, {
    signal: new AbortController().signal,
    retryAfterReconnectOnTransientFailure: true,
  });
  await jest.advanceTimersByTimeAsync(6_000);
  const result = await pending;

  expect(result.failedCount).toBe(0);
  expect(result.retriedAfterReconnect).toBeUndefined();
  expect(ensure).toHaveBeenCalledTimes(1);
  expect(
    sandbox.commands.run.mock.calls.filter(([command]) => command === "true"),
  ).toHaveLength(1);
  expect(sandbox.commands.kill).not.toHaveBeenCalled();
  expect(jest.getTimerCount()).toBe(0);
});

it("still fails after five seconds when the command channel yields no process", async () => {
  jest.useFakeTimers();
  const sandbox = timedCloudSandbox({ startMs: 60_000, exitMs: 60_000 });
  const settled = probe(sandbox);

  await jest.advanceTimersByTimeAsync(4_999);
  expect(settled).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(settled).toHaveBeenCalledWith(
    expect.objectContaining({
      message: "Request handshake timed out after 5000ms",
    }),
  );
  expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
  expect(sandbox.commands.kill).not.toHaveBeenCalled();
});

it("kills only its own probe when a started login shell exhausts thirty seconds", async () => {
  jest.useFakeTimers();
  const sandbox = timedCloudSandbox({ startMs: 200, exitMs: 120_000 });
  const settled = probe(sandbox);

  await jest.advanceTimersByTimeAsync(29_999);
  expect(settled).not.toHaveBeenCalled();
  expect(sandbox.commands.kill).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(1);
  expect(settled).toHaveBeenCalledWith(
    expect.objectContaining({ name: "TimeoutError" }),
  );
  expect(sandbox.commands.kill).toHaveBeenCalledTimes(1);
  expect(sandbox.commands.kill).toHaveBeenCalledWith(4242, {
    requestTimeoutMs: 5_000,
  });
  expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});

it("stops a slow probe immediately by killing only its own process", async () => {
  jest.useFakeTimers();
  const controller = new AbortController();
  const stop = new Error("user stopped");
  const sandbox = timedCloudSandbox({ startMs: 200, exitMs: 20_000 });
  const settled = probe(sandbox, controller.signal);

  await jest.advanceTimersByTimeAsync(2_000);
  controller.abort(stop);
  await jest.advanceTimersByTimeAsync(0);
  expect(settled).toHaveBeenCalledWith(stop);
  expect(sandbox.commands.kill).toHaveBeenCalledTimes(1);
  expect(sandbox.commands.kill).toHaveBeenCalledWith(4242, {
    requestTimeoutMs: 5_000,
  });
  expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
});

it("does not probe a sandbox that is not an E2B workspace", async () => {
  const run = jest.fn();
  await expect(
    checkAttachmentReadiness({
      sandboxKind: "centrifugo",
      commands: { run },
    } as any),
  ).resolves.toBeUndefined();
  expect(run).not.toHaveBeenCalled();
});

describe("unconfirmed Cloud attachment cleanup", () => {
  const EVENT = "sandbox_attachment_cleanup_unconfirmed";
  const PRIVATE =
    /private-|secret|canary|\/home\/user|timed out|could not be confirmed|Invalid attachment/;
  // Only the E2B SDK surface is mocked; the real adapter owns cleanup.
  const cloudSandbox = (
    kill: () => Promise<unknown>,
    wait: () => Promise<unknown> = async () => {
      throw new TimeoutError("[deadline_exceeded] the operation timed out");
    },
  ) => ({
    sandboxId: "workspace-test",
    commands: {
      run: jest.fn(async (_command: string) => ({
        pid: 7,
        exitCode: undefined,
        stdout: "",
        stderr: "",
        wait,
        disconnect: async () => {},
      })),
      kill: jest.fn(kill),
    },
    getMetrics: jest.fn().mockResolvedValue([]),
  });
  const cleanupEvents = () =>
    jest
      .mocked(phLogger.event)
      .mock.calls.filter(([event]) => event === EVENT)
      .map(([, fields]) => fields);
  const stopDuringReadiness = async (receipt: unknown) => {
    const controller = new AbortController();
    const stop = new Error("user stopped");
    const sandbox = cloudSandbox(
      async () => receipt,
      () => new Promise(() => controller.abort(stop)),
    );
    const ensure = jest.fn(async () => sandbox);
    const error = await uploadSandboxFiles(files, ensure, {
      signal: controller.signal,
      retryAfterReconnectOnTransientFailure: true,
      logContext: context,
    }).catch((rejection: unknown) => rejection);
    expect(ensure).toHaveBeenCalledTimes(1);
    expect(sandbox.commands.run.mock.calls.map(([command]) => command)).toEqual(
      ["true"],
    );
    expect(sandbox.commands.kill).toHaveBeenCalledTimes(1);
    return { error, stop };
  };

  it("reports only the reconnect retry's failed readiness cleanup and does not replay", async () => {
    const killError = new Error("private-kill canary /home/user/upload");
    const first = cloudSandbox(async () => false);
    const second = cloudSandbox(async () => {
      throw killError;
    });
    const ensure = jest
      .fn()
      .mockResolvedValueOnce(first)
      .mockResolvedValueOnce(second);

    const error = await uploadSandboxFiles(files, ensure, {
      signal: new AbortController().signal,
      retryAfterReconnectOnTransientFailure: true,
      logContext: context,
    }).catch((rejection: unknown) => rejection);

    expect(error).toBeInstanceOf(AttachmentCommandCleanupError);
    expect((error as Error).cause).toBe(killError);
    expect(ensure).toHaveBeenCalledTimes(2);
    expect(ensure).toHaveBeenLastCalledWith(
      expect.objectContaining({ refresh: true }),
    );
    expect(phLogger.event).toHaveBeenCalledWith(
      "sandbox_attachment_reconnect",
      expect.objectContaining({ same_sandbox: true }),
    );
    for (const sandbox of [first, second]) {
      expect(
        sandbox.commands.run.mock.calls.map(([command]) => command),
      ).toEqual(["true"]);
      expect(sandbox.commands.kill).toHaveBeenCalledTimes(1);
      expect(sandbox.commands.kill).toHaveBeenCalledWith(7, {
        requestTimeoutMs: 5_000,
      });
    }
    expect(cleanupEvents()).toEqual([
      expect.objectContaining({
        userId: context.userId,
        service: context.service,
        request_id: context.requestId,
        chat_id: context.chatId,
        trigger_run_id: context.requestId,
        staging_attempt: "reconnect_retry",
        cleanup_phase: "readiness",
        attachment_command_cleanup_outcome: "failed",
        cancellation_requested: false,
      }),
    ]);
    expect(JSON.stringify(cleanupEvents())).not.toMatch(PRIVATE);
  });

  it("reports an initial invalid Stop receipt once without reconnecting", async () => {
    const { error } = await stopDuringReadiness("yes");

    expect(error).toBeInstanceOf(AttachmentCommandCleanupError);
    expect(cleanupEvents()).toEqual([
      expect.objectContaining({
        request_id: context.requestId,
        staging_attempt: "initial",
        cleanup_phase: "readiness",
        attachment_command_cleanup_outcome: "invalid_receipt",
        cancellation_requested: true,
      }),
    ]);
    expect(JSON.stringify(cleanupEvents())).not.toMatch(PRIVATE);
  });

  it.each([true, false])(
    "does not report a confirmed Stop cleanup receipt (%s)",
    async (receipt) => {
      const { error, stop } = await stopDuringReadiness(receipt);
      expect(error).toBe(stop);
      expect(cleanupEvents()).toEqual([]);
    },
  );

  it("keeps the cleanup refusal when the event logger throws", async () => {
    jest.mocked(phLogger.event).mockImplementation(() => {
      throw new Error("logger unavailable");
    });
    const { error } = await stopDuringReadiness(undefined);
    expect(error).toBeInstanceOf(AttachmentCommandCleanupError);
    expect(phLogger.event).toHaveBeenCalledWith(EVENT, expect.anything());
  });
});
