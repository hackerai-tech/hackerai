import { randomUUID } from "node:crypto";
import { metrics, type MeterProvider } from "@opentelemetry/api";
import {
  createTerminalRecordStore,
  terminalSandboxInstance,
} from "../terminal-execution-record";
import { recordTerminalMaintenance } from "@/lib/centrifugo/terminal-maintenance-metrics";
import {
  LocalFileRequestError,
  markDesktopStopUnconfirmed,
  NativePathResolutionError,
} from "../local-sandbox-errors";
import { DesktopFileBridgeError } from "@/lib/centrifugo/desktop-file-errors";

type Sample = { name: string; value: number; labels: Record<string, string> };
let samples: Sample[];
function installProvider(throws = false) {
  metrics.disable();
  metrics.setGlobalMeterProvider({
    getMeter: () => ({
      createCounter: (name: string) => ({
        add: (value: number, labels: Record<string, string>) => {
          if (throws) throw new Error("exporter down");
          samples.push({ name, value, labels });
        },
      }),
    }),
  } as unknown as MeterProvider);
}
beforeEach(() => {
  samples = [];
  installProvider();
});
afterEach(() => {
  metrics.disable();
});

function fixture(windows = false, cloud = false) {
  const files = new Map<string, string>();
  const sandbox = {
    ...(!cloud && { sandboxKind: "centrifugo" }),
    sandboxId: "cloud-id",
    isWindows: () => windows,
    supportsNativeFileRelay: () => true,
    getConnectionInfo: () => ({
      connectionId: "private-connection",
      environmentId: "private-environment",
      isDesktop: true,
    }),
    getRelayTrafficSource: () => "agent-long",
    commands: {
      run: jest.fn().mockResolvedValue({
        stdout: '{"complete":true,"scanned":1,"removed":0}',
        exitCode: 0,
      }),
    },
    files: {
      read: jest.fn(async (path: string) => {
        if (!files.has(path)) throw new Error("missing private path");
        return files.get(path)!;
      }),
      write: jest.fn(async (path: string, text: string) => {
        files.set(path, text);
      }),
      list: jest.fn(async () =>
        [...files.keys()].map((path) => ({ name: path.split("/").pop()! })),
      ),
      remove: jest.fn(async (path: string) => {
        files.delete(path);
      }),
    },
  } as any;
  const store = createTerminalRecordStore(
    sandbox,
    "private-user",
    randomUUID(),
  );
  const record = {
    version: 1 as const,
    session: "abcdef12",
    sandboxInstance: terminalSandboxInstance(sandbox),
    command: "private-command",
    pid: 1,
    status: "completed" as const,
    exitCode: 0,
    exitReason: "process_exit",
    createdAt: Date.now(),
    updatedAt: Date.now(),
    output: "private-output é漢🙂",
    outputTruncated: false,
    artifactPaths: ["/private/artifact"],
  };
  return { sandbox, store, record, files };
}
function events(operation: string) {
  return samples.filter(
    (s) => s.name.endsWith("_operations") && s.labels.operation === operation,
  );
}
function bytes(operation: string) {
  return samples.filter(
    (s) =>
      s.name.endsWith("_payload_bytes") && s.labels.operation === operation,
  );
}

test("attributes UTF-8 record writes, recovery reads and Windows retention reads without content", async () => {
  const { sandbox, store, record, files } = fixture(true);
  const path = await store.save(record);
  expect(path).not.toBeNull();
  expect(await store.read(record.session)).toEqual(record);
  await store.prune();
  const size = Buffer.byteLength(JSON.stringify(record), "utf8");
  for (const operation of [
    "checkpoint_write",
    "recovery_read",
    "retention_read",
  ]) {
    expect(bytes(operation)).toEqual([
      expect.objectContaining({
        value: size,
        labels: {
          operation,
          outcome: "success",
          transport: "native_file",
          source: "agent-long",
          reason: "none",
          failure_category: "none",
          file_failure: "none",
          checkpoint_failure_origin: "none",
        },
      }),
    ]);
  }
  expect(events("prune_route")[0].labels).toMatchObject({
    outcome: "fallback",
    reason: "windows",
  });
  expect(events("prune_fallback")[0].labels.outcome).toBe("success");
  expect(sandbox.commands.run).not.toHaveBeenCalled();
  expect(files.get(path!)).toBe(JSON.stringify(record));
  const serialized = JSON.stringify(samples);
  for (const privateValue of [
    "private-user",
    "private-connection",
    "private-environment",
    "private-command",
    "private-output",
    "/private/artifact",
    path!,
  ]) {
    expect(serialized).not.toContain(privateValue);
  }
});

test("a Desktop stop refusal withdraws queued reads from only its own scan", async () => {
  const busy = fixture(true);
  const stopped = fixture(true);
  for (let i = 0; i < 4; i++) {
    const session = i.toString().padStart(8, "0");
    if (i < 3) await busy.store.save({ ...busy.record, session });
    await stopped.store.save({ ...stopped.record, session });
  }

  // Leave exactly one retention slot free. Even peers in the same batch
  // must not start after the first read returns the relay's marked refusal.
  let release!: () => void;
  let ready!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const occupied = new Promise<void>((resolve) => {
    ready = resolve;
  });
  let started = 0;
  busy.sandbox.files.read.mockImplementation(async (path: string) => {
    if (++started === 3) ready();
    await pending;
    return busy.files.get(path);
  });
  const otherScan = busy.store.prune();
  await occupied;
  const controller = new AbortController();
  stopped.sandbox.files.read.mockRejectedValue(
    markDesktopStopUnconfirmed(
      new NativePathResolutionError("command_failed", {
        commandId: randomUUID(),
        receiverMode: "desktop_shared",
      }),
    ),
  );
  try {
    await stopped.store.prune(controller.signal);
    expect(controller.signal.aborted).toBe(false);
    expect(stopped.sandbox.files.read).toHaveBeenCalledTimes(1);
    expect(stopped.sandbox.files.remove).not.toHaveBeenCalled();
    expect(events("retention_read")).toHaveLength(1);
    expect(events("prune_fallback").map((s) => s.labels.outcome)).toEqual([
      "incomplete",
    ]);
  } finally {
    release();
    await otherScan;
  }
  expect(events("retention_read")).toHaveLength(4);
  expect(events("prune_fallback").map((s) => s.labels.outcome)).toEqual([
    "incomplete",
    "success",
  ]);
});

test("counts returned rejected payloads and write attempts on failure, without claiming missing reads transferred bytes", async () => {
  const { sandbox, store, record, files } = fixture();
  files.set(store.pathFor(record.session), "broken é");
  expect(await store.read(record.session)).toBeNull();
  expect(bytes("recovery_read")[0]).toMatchObject({
    value: Buffer.byteLength("broken é"),
    labels: { outcome: "rejected" },
  });
  expect(await store.read("12345678")).toBeNull();
  expect(events("recovery_read")[1].labels.outcome).toBe("failure");
  expect(bytes("recovery_read")).toHaveLength(1);
  sandbox.files.write.mockRejectedValue(new Error("private error contents"));
  expect(await store.save(record)).toBeNull();
  expect(bytes("checkpoint_write")[0]).toMatchObject({
    value: Buffer.byteLength(JSON.stringify(record)),
    labels: { outcome: "failure" },
  });
  expect(JSON.stringify(samples)).not.toContain("private error");
});

test.each(["native_ipc_denied", "filesystem", "unknown"] as const)(
  "retains typed %s checkpoint evidence without changing failure classification or retrying",
  async (fileFailure) => {
    const { sandbox, store, record } = fixture();
    sandbox.files.write.mockRejectedValue(
      new LocalFileRequestError(
        "native_error",
        "private opaque error",
        fileFailure,
      ),
    );
    expect(await store.save(record)).toBeNull();
    expect(sandbox.files.write).toHaveBeenCalledTimes(1);
    expect(sandbox.commands.run).not.toHaveBeenCalled();
    expect(events("checkpoint_write")[0].labels).toMatchObject({
      outcome: "failure",
      transport: "native_file",
      failure_category: "unknown",
      file_failure: fileFailure,
    });
    expect(bytes("checkpoint_write")[0].labels.file_failure).toBe(fileFailure);
    expect(JSON.stringify(samples)).not.toMatch(/private|abcdef12|cloud-id/);
  },
);

test("does not attribute untyped, invalid or throwing file context to a checkpoint", async () => {
  const { sandbox, store, record } = fixture();
  const untyped = Object.assign(new Error("private opaque error"), {
    fileFailure: "native_ipc_denied",
  });
  const invalid = new LocalFileRequestError(
    "native_error",
    "private opaque error",
    "private-unbounded-value" as any,
  );
  const throwing = new LocalFileRequestError(
    "native_error",
    "private opaque error",
  );
  Object.defineProperty(throwing, "fileFailure", {
    get() {
      throw new Error("private accessor error");
    },
  });
  for (const error of [untyped, invalid, throwing]) {
    sandbox.files.write.mockRejectedValueOnce(error);
    await expect(store.save(record)).resolves.toBeNull();
  }
  expect(events("checkpoint_write")).toHaveLength(3);
  expect(events("checkpoint_write").map((s) => s.labels.file_failure)).toEqual([
    "none",
    "none",
    "none",
  ]);
  expect(sandbox.files.write).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(samples)).not.toMatch(/private|abcdef12|cloud-id/);
});

test("validates the optional metric label at the emission boundary", () => {
  const { sandbox } = fixture();
  recordTerminalMaintenance(sandbox, {
    operation: "checkpoint_write",
    outcome: "failure",
    transport: "native_file",
    fileFailure: "private-unbounded-value",
    checkpointFailureOrigin: "private-unbounded-origin",
  } as any);
  expect(events("checkpoint_write")[0].labels.file_failure).toBe("none");
  expect(events("checkpoint_write")[0].labels.checkpoint_failure_origin).toBe(
    "none",
  );
  expect(JSON.stringify(samples)).not.toContain("private");
});

test.each([
  [
    new LocalFileRequestError("native_error", "private opaque error"),
    "local_file_request",
    "none",
  ],
  [
    new DesktopFileBridgeError("native_ipc_denied", "private opaque error"),
    "desktop_file_bridge",
    "native_ipc_denied",
  ],
  [
    new Error("Failed to resolve the Windows file path through Git Bash"),
    "windows_path_resolution",
    "none",
  ],
  [
    new Error("File path exceeds the local file command limit"),
    "command_path_limit",
    "none",
  ],
  [new TypeError("private object or path"), "type_error", "none"],
  [
    new NativePathResolutionError("command_failed"),
    "windows_path_command_failed",
    "none",
  ],
  [
    new NativePathResolutionError("private-unbounded-reason" as any),
    "windows_path_resolution",
    "none",
  ],
  [new RangeError("private output"), "range_error", "none"],
  [new Error("private opaque error"), "other_error", "none"],
  [
    new Error("private prefix: File path exceeds the local file command limit"),
    "other_error",
    "none",
  ],
  ["private thrown value", "thrown_value", "none"],
])(
  "retains bounded checkpoint origin %s without replay or private context",
  async (error, origin, fileFailure) => {
    const { sandbox, store, record } = fixture();
    expect(await store.save(record)).not.toBeNull();
    samples = [];
    sandbox.files.write.mockRejectedValueOnce(error);
    expect(
      await store.save({ ...record, output: "private changed output" }),
    ).toBeNull();
    expect(await store.read(record.session)).toEqual(record);
    expect(sandbox.files.write).toHaveBeenCalledTimes(2);
    expect(sandbox.commands.run).not.toHaveBeenCalled();
    expect(events("checkpoint_write")[0].labels).toMatchObject({
      outcome: "failure",
      checkpoint_failure_origin: origin,
      file_failure: fileFailure,
    });
    expect(bytes("checkpoint_write")[0].labels.checkpoint_failure_origin).toBe(
      origin,
    );
    expect(JSON.stringify(samples)).not.toMatch(
      /private|abcdef12|cloud-id|Git Bash|command limit/,
    );
  },
);

test.each([
  ['{"complete":true}', "success", false],
  ['{"complete":false}', "incomplete", false],
  ['{"unavailable":true}', "fallback", true],
  ["invalid JSON", "failure", false],
])(
  "reports scanner outcome for %s without changing fallback behavior",
  async (stdout, outcome, fallback) => {
    const { sandbox, store, record } = fixture();
    await store.save(record);
    sandbox.commands.run.mockResolvedValue({ stdout, exitCode: 0 });
    await store.prune();
    expect(events("prune_route")[0].labels).toMatchObject({
      outcome,
      transport: "posix_command",
      reason: fallback ? "node_unavailable" : "none",
    });
    expect(sandbox.files.list).toHaveBeenCalledTimes(fallback ? 1 : 0);
    expect(events("prune_fallback")).toHaveLength(fallback ? 1 : 0);
    expect(bytes("retention_read")).toHaveLength(fallback ? 1 : 0);
    await store.prune();
    expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
    expect(events("prune_route")[1].labels.outcome).toBe("throttled");
    expect(await store.read(record.session)).toEqual(record);
  },
);

test("records failed fallback listing and preserves best-effort prune behavior", async () => {
  const { sandbox, store } = fixture(true);
  sandbox.files.list.mockRejectedValue(new Error("disconnected"));
  await expect(store.prune()).resolves.toBeUndefined();
  expect(events("prune_fallback")[0].labels.outcome).toBe("failure");
});

test("distinguishes a rejected record from an attempted write without losing the prior checkpoint", async () => {
  const { sandbox, store, record } = fixture();
  await store.save(record);
  samples = [];
  await expect(
    store.save({ ...record, version: 99 } as any),
  ).resolves.toBeNull();
  expect(events("checkpoint_write")[0].labels.checkpoint_failure_origin).toBe(
    "record_validation",
  );
  expect(bytes("checkpoint_write")).toEqual([]);
  expect(sandbox.files.write).toHaveBeenCalledTimes(1);
  expect(await store.read(record.session)).toEqual(record);
  expect(JSON.stringify(samples)).not.toContain("private");
});

test("exporter failure cannot break save, recovery, or retention", async () => {
  const { sandbox, store, record } = fixture(true);
  installProvider(true);
  expect(await store.save(record)).not.toBeNull();
  expect(await store.read(record.session)).toEqual(record);
  await expect(store.prune()).resolves.toBeUndefined();
  sandbox.files.write.mockRejectedValue(
    new LocalFileRequestError(
      "native_error",
      "private opaque error",
      "native_ipc_denied",
    ),
  );
  await expect(store.save(record)).resolves.toBeNull();
  expect(await store.read(record.session)).toEqual(record);
});

test("does not include cloud activity in local relay metrics", async () => {
  const { store, record } = fixture(false, true);
  await store.save(record);
  await store.read(record.session);
  await store.prune();
  expect(samples).toEqual([]);
});

test("supports late provider registration and ignores invalid payload byte values", () => {
  const { sandbox } = fixture();
  metrics.disable();
  const event = {
    operation: "checkpoint_write" as const,
    outcome: "success" as const,
    transport: "native_file" as const,
  };
  recordTerminalMaintenance(sandbox, { ...event, payloadBytes: 5 });
  installProvider();
  for (const payloadBytes of [-1, NaN, Infinity, 1.5, 0])
    recordTerminalMaintenance(sandbox, { ...event, payloadBytes });
  recordTerminalMaintenance(sandbox, { ...event, payloadBytes: 5 });
  expect(bytes("checkpoint_write")).toHaveLength(1);
  expect(bytes("checkpoint_write")[0].value).toBe(5);
});

test("measures logical payloads over the POSIX command transport and preserves chat source", async () => {
  const { sandbox, record } = fixture();
  sandbox.supportsNativeFileRelay = () => false;
  sandbox.supportsCommandStdin = () => true;
  sandbox.getRelayTrafficSource = () => "chat-handler";
  sandbox.commands.run.mockResolvedValue({ exitCode: 0, stdout: "" });
  const store = createTerminalRecordStore(sandbox, "u", randomUUID());
  expect(await store.save(record)).not.toBeNull();
  sandbox.commands.run.mockResolvedValue({
    exitCode: 0,
    stdout: JSON.stringify(record),
  });
  expect(await store.read(record.session)).toEqual(record);
  for (const operation of ["checkpoint_write", "recovery_read"]) {
    expect(bytes(operation)[0]).toMatchObject({
      value: Buffer.byteLength(JSON.stringify(record)),
      labels: { transport: "posix_command", source: "chat-handler" },
    });
  }
  expect(sandbox.files.write).not.toHaveBeenCalled();
  expect(sandbox.files.read).not.toHaveBeenCalled();
});

test("attributes a failed private checkpoint without retaining shell stderr or identifiers", async () => {
  const { sandbox, record } = fixture();
  sandbox.supportsNativeFileRelay = () => false;
  sandbox.supportsCommandStdin = () => true;
  sandbox.commands.run.mockResolvedValue({
    exitCode: 1,
    stdout: "",
    stderr: "mkdir: /private/customer: Read-only file system; private-output",
  });
  const store = createTerminalRecordStore(
    sandbox,
    "private-user",
    "private-scope",
  );
  expect(await store.save(record)).toBeNull();
  expect(events("checkpoint_write")[0].labels).toMatchObject({
    outcome: "failure",
    transport: "posix_command",
    failure_category: "read_only_filesystem",
  });
  expect(JSON.stringify(samples)).not.toMatch(
    /customer|private-output|private-user|private-scope/,
  );
});
