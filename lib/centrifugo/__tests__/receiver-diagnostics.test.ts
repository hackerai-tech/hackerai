import { createReceiverDiagnostics } from "../receiver-diagnostics";
import { CentrifugoServerApiError } from "../server-api";

describe("receiver diagnostics", () => {
  afterEach(() => jest.restoreAllMocks());

  it("does not leave a wait snapshot after command cleanup", () => {
    jest.useFakeTimers();
    try {
      const log = jest.spyOn(console, "info").mockImplementation(() => {});
      const diagnostics = createReceiverDiagnostics(
        { enabled: true, commandId: "id" },
        () => ({
          sequence: -1,
          terminalReceived: false,
          cancelRequested: false,
          dispatched: false,
        }),
      );
      diagnostics.start();
      jest.advanceTimersByTime(5000);
      diagnostics.finish("canceled");
      jest.advanceTimersByTime(10_000);
      expect(log.mock.calls.map(([value]) => JSON.parse(value).phase)).toEqual([
        "started",
        "cleanup",
      ]);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it("bounds a retry storm but preserves its final failure state without content", () => {
    const log = jest.spyOn(console, "info").mockImplementation(() => {});
    const state = {
      sequence: 7,
      terminalReceived: true,
      cancelRequested: false,
      dispatched: true,
      output: "PRIVATE_OUTPUT",
      command: "PRIVATE_COMMAND",
    };
    const diagnostics = createReceiverDiagnostics(
      { enabled: true, commandId: "command-id", triggerRunId: "run-id" },
      () => state,
    );
    diagnostics.start();
    diagnostics.subscribed(false);
    diagnostics.terminal("exit");
    for (let i = 0; i < 1000; i++) {
      diagnostics.cursorAttempt(false);
      diagnostics.cursorResult(false, 7, false, true);
    }
    diagnostics.finish("deadline");
    diagnostics.finish("canceled");
    expect(log).toHaveBeenCalledTimes(13);
    const records = log.mock.calls.map(([value]) => JSON.parse(value));
    expect(records.at(-1)).toMatchObject({
      phase: "cleanup",
      reason: "deadline",
      ack_attempts: 1000,
      cursor_publish_failures: 1000,
      last_cursor_publish_error: "timeout",
      last_received_sequence: 7,
      last_published_sequence: -1,
      terminal_received: true,
      terminal_type: "exit",
      suppressed_transitions: 991,
    });
    expect(records.at(-1)).not.toHaveProperty("dispatch_uncertain_version");
    expect(records.at(-1)).not.toHaveProperty("dispatch_uncertain_reason");
    expect(JSON.stringify(records)).not.toMatch(
      /PRIVATE_OUTPUT|PRIVATE_COMMAND/,
    );
  });

  it("attributes uncertain dispatch on its transition, passive snapshot and cleanup", () => {
    jest.useFakeTimers();
    try {
      const log = jest.spyOn(console, "info").mockImplementation(() => {});
      const diagnostics = createReceiverDiagnostics(
        { enabled: true, commandId: "id" },
        () => ({
          sequence: -1,
          terminalReceived: false,
          cancelRequested: false,
          dispatched: true,
          command: "PRIVATE_COMMAND",
        }),
      );
      diagnostics.start();
      diagnostics.dispatchPhase("operation_ready");
      diagnostics.dispatchUncertain("operation_ready_timeout");
      jest.advanceTimersByTime(10_000);
      diagnostics.finish("deadline");
      const records = log.mock.calls.map(([value]) => JSON.parse(value));
      const uncertain = {
        dispatch_uncertain_version: 1,
        dispatch_uncertain_reason: "operation_ready_timeout",
      };
      expect(records).toEqual([
        expect.objectContaining({ phase: "started" }),
        expect.objectContaining({ phase: "dispatch_uncertain", ...uncertain }),
        expect.objectContaining({
          phase: "command_wait",
          dispatch_phase: "uncertain",
          ...uncertain,
        }),
        expect.objectContaining({
          phase: "cleanup",
          reason: "deadline",
          ...uncertain,
        }),
      ]);
      expect(records[0]).not.toHaveProperty("dispatch_uncertain_version");
      expect(records[0]).not.toHaveProperty("dispatch_uncertain_reason");
      expect(JSON.stringify(records)).not.toContain("PRIVATE_COMMAND");
    } finally {
      jest.useRealTimers();
    }
  });

  it("keeps the uncertain dispatch reason on cleanup after its transition is capped", () => {
    const log = jest.spyOn(console, "info").mockImplementation(() => {});
    const diagnostics = createReceiverDiagnostics(
      { enabled: true, commandId: "id" },
      () => ({
        sequence: -1,
        terminalReceived: false,
        cancelRequested: false,
        dispatched: true,
      }),
    );
    diagnostics.start();
    for (let i = 0; i < 20; i++) diagnostics.transition("client_retry");
    diagnostics.dispatchUncertain("publish_timeout");
    diagnostics.finish("deadline");
    const records = log.mock.calls.map(([value]) => JSON.parse(value));
    expect(records).toHaveLength(13);
    expect(records.map((record) => record.phase)).not.toContain(
      "dispatch_uncertain",
    );
    expect(records.at(-1)).toMatchObject({
      event: "desktop_command_receiver",
      schema_version: 1,
      phase: "cleanup",
      suppressed_transitions: 10,
      dispatch_uncertain_version: 1,
      dispatch_uncertain_reason: "publish_timeout",
    });
  });

  describe("uncertain publish outcome", () => {
    const STAGE = "dispatch_uncertain_stage_v1";
    const STATUS = "dispatch_uncertain_http_status_v1";
    const serverError = (fields: object = {}) =>
      Object.assign(
        new CentrifugoServerApiError("PRIVATE_MESSAGE", {
          code: 1,
          status: 500,
          uncertainStage: "http_5xx",
          cause: new Error("PRIVATE_CAUSE"),
        }),
        fields,
      );
    /** The records of one command whose dispatch ended uncertain. */
    const record = (
      error: unknown,
      reason: "publish_timeout" | "operation_ready_timeout" = "publish_timeout",
    ) => {
      const log = jest.spyOn(console, "info").mockImplementation(() => {});
      const diagnostics = createReceiverDiagnostics(
        { enabled: true, commandId: "id" },
        () => ({
          sequence: -1,
          terminalReceived: false,
          cancelRequested: false,
          dispatched: true,
        }),
      );
      diagnostics.start();
      expect(() => diagnostics.dispatchUncertain(reason, error)).not.toThrow();
      diagnostics.finish("deadline");
      const records = log.mock.calls.map(([value]) => JSON.parse(value));
      expect(records.map(({ phase }) => phase)).toEqual([
        "started",
        "dispatch_uncertain",
        "cleanup",
      ]);
      for (const uncertain of records.slice(1))
        expect(uncertain).toMatchObject({
          dispatch_uncertain_version: 1,
          dispatch_uncertain_reason: reason,
        });
      expect(JSON.stringify(records)).not.toContain("PRIVATE");
      // The receiver hands on exactly what it logged, also after cleanup.
      expect({ ...diagnostics.publishUncertainty() }).toEqual({
        [STAGE]: records[2][STAGE],
        [STATUS]: records[2][STATUS],
      });
      return records.slice(1);
    };

    it.each([
      ["lowest 5xx", 500, 500],
      ["highest 5xx", 599, 599],
      ["4xx", 499, undefined],
      ["above 5xx", 600, undefined],
      ["fractional", 500.5, undefined],
      ["NaN", NaN, undefined],
      ["string", "500", undefined],
      ["missing", undefined, undefined],
    ])("bounds a %s status", (_label, status, expected) => {
      for (const uncertain of record(serverError({ status }))) {
        expect(uncertain[STAGE]).toBe("http_5xx");
        expect(uncertain[STATUS]).toBe(expected);
      }
    });

    it("omits a status that does not belong to an HTTP 5xx answer", () => {
      for (const uncertain of record(
        serverError({ uncertainStage: "response_unreadable" }),
      )) {
        expect(uncertain[STAGE]).toBe("response_unreadable");
        expect(uncertain).not.toHaveProperty(STATUS);
      }
    });

    const getter = jest.fn(() => "http_5xx");
    const inherited = serverError();
    delete (inherited as { uncertainStage?: unknown }).uncertainStage;
    Object.setPrototypeOf(
      inherited,
      Object.create(CentrifugoServerApiError.prototype, {
        uncertainStage: { value: "http_5xx" },
      }),
    );
    const throwing = (trap: "getPrototypeOf" | "getOwnPropertyDescriptor") =>
      new Proxy(serverError(), {
        [trap]() {
          throw new Error("PRIVATE_TRAP");
        },
      });
    it("omits stage and status for a readiness timeout", () => {
      for (const uncertain of record(
        serverError(),
        "operation_ready_timeout",
      )) {
        expect(uncertain).not.toHaveProperty(STAGE);
        expect(uncertain).not.toHaveProperty(STATUS);
      }
    });

    it.each<[string, unknown]>([
      [
        "an untyped error",
        { code: 1, status: 500, uncertainStage: "http_5xx" },
      ],
      ["no error", undefined],
      ["an unknown stage", serverError({ uncertainStage: "PRIVATE_STAGE" })],
      [
        "a boxed stage",
        serverError({ uncertainStage: new String("http_5xx") }),
      ],
      ["an inherited stage", inherited],
      [
        "an accessor stage",
        Object.defineProperty(serverError(), "uncertainStage", { get: getter }),
      ],
      ["an unreadable prototype", throwing("getPrototypeOf")],
      ["an unreadable property", throwing("getOwnPropertyDescriptor")],
    ])("omits stage and status for %s", (_label, error) => {
      for (const uncertain of record(error)) {
        expect(uncertain).not.toHaveProperty(STAGE);
        expect(uncertain).not.toHaveProperty(STATUS);
      }
      expect(getter).not.toHaveBeenCalled();
    });
  });

  describe("late operation readiness", () => {
    const LATE_FIELD = "late_operation_ready_v1";
    const records = (log: jest.SpyInstance) =>
      log.mock.calls.map(([value]) => JSON.parse(value));
    const create = () =>
      createReceiverDiagnostics({ enabled: true, commandId: "id" }, () => ({
        sequence: -1,
        terminalReceived: false,
        cancelRequested: false,
        dispatched: true,
      }));

    it("records a matching reply only when it follows the readiness timeout", () => {
      const log = jest.spyOn(console, "info").mockImplementation(() => {});
      const early = create();
      early.start();
      early.operationReady({ type: "operation_ready", commandId: "id" });
      early.dispatchUncertain("operation_ready_timeout");
      early.finish("deadline");
      const late = create();
      late.start();
      late.dispatchUncertain("operation_ready_timeout");
      late.operationReady({ type: "operation_ready", commandId: "id" });
      late.operationReady({ type: "operation_ready", commandId: "other" });
      late.finish("deadline");
      const cleanups = records(log).filter((r) => r.phase === "cleanup");
      expect(cleanups.map((record) => record[LATE_FIELD])).toEqual([
        "not_observed",
        "observed",
      ]);
      for (const record of records(log).filter((r) => r.phase !== "cleanup"))
        expect(record).not.toHaveProperty(LATE_FIELD);
    });

    it("fails closed without invoking getters or throwing on hostile replies", () => {
      const log = jest.spyOn(console, "info").mockImplementation(() => {});
      const getter = jest.fn(() => "id");
      const diagnostics = create();
      diagnostics.start();
      diagnostics.dispatchUncertain("operation_ready_timeout");
      for (const reply of [
        Object.defineProperty({ type: "operation_ready" }, "commandId", {
          get: getter,
          enumerable: true,
        }),
        new Proxy(
          {},
          {
            getOwnPropertyDescriptor() {
              throw new Error("PRIVATE_TRAP");
            },
          },
        ),
        Object.create({ commandId: "id" }),
        { commandId: new String("id") },
        "id",
        null,
        undefined,
      ])
        expect(() => diagnostics.operationReady(reply)).not.toThrow();
      diagnostics.finish("deadline");
      expect(getter).not.toHaveBeenCalled();
      expect(records(log).at(-1)).toMatchObject({
        phase: "cleanup",
        [LATE_FIELD]: "not_observed",
      });
      expect(JSON.stringify(records(log))).not.toContain("PRIVATE_TRAP");
    });

    it.each([
      ["a publish timeout", "publish_timeout"],
      ["certain dispatch", undefined],
    ] as const)("is omitted for %s", (_label, reason) => {
      const log = jest.spyOn(console, "info").mockImplementation(() => {});
      const diagnostics = create();
      diagnostics.start();
      if (reason) diagnostics.dispatchUncertain(reason);
      diagnostics.operationReady({ type: "operation_ready", commandId: "id" });
      diagnostics.finish("deadline");
      for (const record of records(log))
        expect(record).not.toHaveProperty(LATE_FIELD);
    });

    it("ignores a reply after cleanup", () => {
      const log = jest.spyOn(console, "info").mockImplementation(() => {});
      const diagnostics = create();
      diagnostics.start();
      diagnostics.dispatchUncertain("operation_ready_timeout");
      diagnostics.finish("deadline");
      diagnostics.operationReady({ type: "operation_ready", commandId: "id" });
      diagnostics.finish("canceled");
      expect(records(log).filter((r) => r.phase === "cleanup")).toEqual([
        expect.objectContaining({ [LATE_FIELD]: "not_observed" }),
      ]);
    });
  });

  const idleState = () => ({
    sequence: -1,
    terminalReceived: false,
    cancelRequested: false,
    dispatched: false,
  });
  const intentKeys = [
    "request_intent_version",
    "request_background",
    "request_timeout_ms",
  ];

  it.each([
    [false, 30_000],
    [true, 120_000],
    [false, 1],
    [true, Number.MAX_SAFE_INTEGER],
  ])(
    "records requested background=%s timeout=%s on the first started event only",
    (requestedBackground, requestedTimeoutMs) => {
      jest.useFakeTimers();
      try {
        const log = jest.spyOn(console, "info").mockImplementation(() => {});
        const diagnostics = createReceiverDiagnostics(
          {
            enabled: true,
            commandId: "id",
            requestedBackground,
            requestedTimeoutMs,
          },
          idleState,
        );
        diagnostics.start();
        diagnostics.start();
        diagnostics.transition("subscribing");
        diagnostics.subscribed(false);
        jest.advanceTimersByTime(10_000);
        diagnostics.dispatchUncertain("publish_timeout");
        diagnostics.terminal("exit");
        diagnostics.cursorResult(false, 0, true);
        diagnostics.finish("terminal_ack_published");
        const records = log.mock.calls.map(([value]) => JSON.parse(value));
        expect(records[0]).toMatchObject({
          phase: "started",
          request_intent_version: 1,
          request_background: requestedBackground,
          request_timeout_ms: requestedTimeoutMs,
        });
        expect(records.map((record) => record.phase)).toEqual([
          "started",
          "started",
          "subscribing",
          "subscribed",
          "command_wait",
          "dispatch_uncertain",
          "terminal_received",
          "cleanup",
        ]);
        // A repeated start is not a first started record.
        for (const record of records.slice(1))
          for (const key of intentKeys) expect(record).not.toHaveProperty(key);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it.each([
    ["legacy context", {}],
    ["missing background", { requestedTimeoutMs: 30_000 }],
    ["missing timeout", { requestedBackground: false }],
    [
      "string background",
      { requestedBackground: "true", requestedTimeoutMs: 1 },
    ],
    ["numeric background", { requestedBackground: 1, requestedTimeoutMs: 1 }],
    ["NaN timeout", { requestedBackground: true, requestedTimeoutMs: NaN }],
    [
      "infinite timeout",
      { requestedBackground: true, requestedTimeoutMs: Infinity },
    ],
    [
      "fractional timeout",
      { requestedBackground: true, requestedTimeoutMs: 1.5 },
    ],
    ["zero timeout", { requestedBackground: false, requestedTimeoutMs: 0 }],
    [
      "negative timeout",
      { requestedBackground: false, requestedTimeoutMs: -1 },
    ],
    [
      "unsafe timeout",
      {
        requestedBackground: false,
        requestedTimeoutMs: Number.MAX_SAFE_INTEGER + 1,
      },
    ],
    [
      "string timeout",
      { requestedBackground: false, requestedTimeoutMs: "30000" },
    ],
  ])("omits the whole request intent group for %s", (_name, request) => {
    const log = jest.spyOn(console, "info").mockImplementation(() => {});
    const diagnostics = createReceiverDiagnostics(
      { enabled: true, commandId: "id", ...(request as object) },
      idleState,
    );
    diagnostics.start();
    diagnostics.finish("deadline");
    const records = log.mock.calls.map(([value]) => JSON.parse(value));
    expect(records.map((record) => record.phase)).toEqual([
      "started",
      "cleanup",
    ]);
    for (const record of records)
      for (const key of intentKeys) expect(record).not.toHaveProperty(key);
  });

  it("keeps lifecycle logs when reading a request field throws", () => {
    const log = jest.spyOn(console, "info").mockImplementation(() => {});
    const context = { enabled: true, commandId: "id", requestedTimeoutMs: 1 };
    Object.defineProperty(context, "requestedBackground", {
      enumerable: true,
      get() {
        throw new Error("PRIVATE_GETTER");
      },
    });
    const diagnostics = createReceiverDiagnostics(
      context as typeof context & { requestedBackground: boolean },
      idleState,
    );
    expect(() => {
      diagnostics.start();
      diagnostics.finish("deadline");
    }).not.toThrow();
    const records = log.mock.calls.map(([value]) => JSON.parse(value));
    expect(records.map((record) => record.phase)).toEqual([
      "started",
      "cleanup",
    ]);
    for (const key of intentKeys) expect(records[0]).not.toHaveProperty(key);
    expect(JSON.stringify(records)).not.toContain("PRIVATE_GETTER");
  });

  it("does not emit request intent when receiver logs are disabled", () => {
    const log = jest.spyOn(console, "info").mockImplementation(() => {});
    const diagnostics = createReceiverDiagnostics(
      {
        enabled: false,
        commandId: "id",
        requestedBackground: true,
        requestedTimeoutMs: 30_000,
      },
      idleState,
    );
    diagnostics.start();
    diagnostics.finish("deadline");
    expect(log).not.toHaveBeenCalled();
  });

  const ownerKeys = [
    "attachment_local_copy_owner_version",
    "attachment_local_copy_owner_stage",
  ];

  it.each([
    "shell_detection",
    "source_native_path_conversion",
    "destination_native_path_conversion",
    "directory_and_copy",
  ] as const)(
    "records the %s local-copy owner on the first started event only",
    (stage) => {
      const log = jest.spyOn(console, "info").mockImplementation(() => {});
      const diagnostics = createReceiverDiagnostics(
        {
          enabled: true,
          commandId: "id",
          requestedBackground: false,
          requestedTimeoutMs: 30_000,
          attachmentLocalCopyOwnerStage: stage,
        },
        idleState,
      );
      diagnostics.start();
      diagnostics.start();
      diagnostics.transition("connected");
      diagnostics.finish("terminal_ack_published");
      const records = log.mock.calls.map(([value]) => JSON.parse(value));
      // Independent of, and alongside, the existing request intent group.
      expect(records[0]).toMatchObject({
        phase: "started",
        request_intent_version: 1,
        attachment_local_copy_owner_version: 1,
        attachment_local_copy_owner_stage: stage,
      });
      expect(records.map((record) => record.phase)).toEqual([
        "started",
        "started",
        "connected",
        "cleanup",
      ]);
      for (const record of records.slice(1))
        for (const key of ownerKeys) expect(record).not.toHaveProperty(key);
    },
  );

  it.each([
    ["no owner", {}],
    ["unknown stage", { attachmentLocalCopyOwnerStage: "PRIVATE_STAGE" }],
    ["download stage", { attachmentLocalCopyOwnerStage: "detect_shell" }],
    ["numeric stage", { attachmentLocalCopyOwnerStage: 1 }],
    [
      "boxed stage",
      { attachmentLocalCopyOwnerStage: new String("directory_and_copy") },
    ],
  ])("omits the whole local-copy owner group for %s", (_name, owner) => {
    const log = jest.spyOn(console, "info").mockImplementation(() => {});
    const diagnostics = createReceiverDiagnostics(
      { enabled: true, commandId: "id", ...(owner as object) },
      idleState,
    );
    diagnostics.start();
    diagnostics.finish("deadline");
    const records = log.mock.calls.map(([value]) => JSON.parse(value));
    expect(records.map((record) => record.phase)).toEqual([
      "started",
      "cleanup",
    ]);
    for (const record of records)
      for (const key of ownerKeys) expect(record).not.toHaveProperty(key);
    expect(JSON.stringify(records)).not.toContain("PRIVATE");
  });

  it("keeps request intent and lifecycle logs when reading the owner throws", () => {
    const log = jest.spyOn(console, "info").mockImplementation(() => {});
    const context = {
      enabled: true,
      commandId: "id",
      requestedBackground: true,
      requestedTimeoutMs: 1,
    };
    Object.defineProperty(context, "attachmentLocalCopyOwnerStage", {
      enumerable: true,
      get() {
        throw new Error("PRIVATE_GETTER");
      },
    });
    const diagnostics = createReceiverDiagnostics(context, idleState);
    expect(() => {
      diagnostics.start();
      diagnostics.finish("deadline");
    }).not.toThrow();
    const records = log.mock.calls.map(([value]) => JSON.parse(value));
    expect(records[0]).toMatchObject({
      phase: "started",
      request_intent_version: 1,
    });
    for (const key of ownerKeys) expect(records[0]).not.toHaveProperty(key);
    expect(JSON.stringify(records)).not.toContain("PRIVATE_GETTER");
  });

  it("does not emit a local-copy owner when receiver logs are disabled", () => {
    const log = jest.spyOn(console, "info").mockImplementation(() => {});
    const diagnostics = createReceiverDiagnostics(
      {
        enabled: false,
        commandId: "id",
        attachmentLocalCopyOwnerStage: "directory_and_copy",
      },
      idleState,
    );
    diagnostics.start();
    diagnostics.finish("deadline");
    expect(log).not.toHaveBeenCalled();
  });

  it("does not emit for legacy transports and tolerates a failing log sink", () => {
    const log = jest.spyOn(console, "info").mockImplementation(() => {
      throw new Error("sink down");
    });
    const state = () => ({
      sequence: -1,
      terminalReceived: false,
      cancelRequested: false,
      dispatched: false,
    });
    const disabled = createReceiverDiagnostics(
      { enabled: false, commandId: "id" },
      state,
    );
    disabled.start();
    disabled.dispatchUncertain("publish_timeout");
    disabled.finish("deadline");
    expect(log).not.toHaveBeenCalled();
    const enabled = createReceiverDiagnostics(
      { enabled: true, commandId: "id" },
      state,
    );
    expect(() => {
      enabled.start();
      enabled.dispatchUncertain("operation_ready_timeout");
      enabled.finish("deadline");
    }).not.toThrow();
    expect(log).toHaveBeenCalledTimes(3);
  });
});
