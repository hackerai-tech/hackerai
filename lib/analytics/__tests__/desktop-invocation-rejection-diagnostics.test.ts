import {
  classifyNativeInvocationRejection,
  classifyNativeInvocationRejectionMessage,
  desktopInvocationAdmissionDiagnostic,
  desktopInvocationRejectionDiagnostic,
  desktopInvocationSpawnHintDiagnostic,
  desktopInvocationUnknownDiagnostic,
  desktopStreamFenceDiagnostic,
  desktopStreamFenceProcessErrorSourceDiagnostic,
  parseNativeStreamFenceRejection,
  readDesktopInvocationAdmissionDiagnostic,
  readDesktopInvocationRejectionDiagnostic,
  readDesktopInvocationSpawnHintDiagnostic,
  readDesktopInvocationUnknownDiagnostic,
  readDesktopStreamFenceDiagnostic,
  readDesktopStreamFenceProcessErrorSourceDiagnostic,
  type DesktopInvocationRejectionDiagnostic,
  type DesktopInvocationUnknownDiagnostic,
} from "../desktop-invocation-rejection-diagnostics";

const unclassified = (unknownClass: string) => ({
  reason: "unknown",
  admission: null,
  spawnOsCodeHint: null,
  unknownClass,
});

// stream_lifecycle.rs, verbatim.
const PAGE_REPLACED = "Desktop page was replaced before this command started";
const PRIOR_CLEANUP =
  "Desktop is still stopping commands from a previous page. Retry shortly.";
const STOP_UNCONFIRMED =
  "Desktop could not confirm an earlier command stopped. New commands are blocked for this session. Close and reopen Desktop before running more commands.";

describe("classifyNativeInvocationRejection", () => {
  // The native apps' fixed rejection messages and their message classes.
  it.each<[string, string, string | null]>([
    [
      "Invalid Desktop operation authorization",
      "authorization_id_invalid",
      null,
    ],
    ["Invalid Desktop operation", "authorization_precondition", null],
    ["Desktop origin is unavailable", "authorization_precondition", null],
    [
      "Desktop origin is not allowed for native authorization",
      "authorization_precondition",
      null,
    ],
    [
      "Desktop authorization client unavailable",
      "authorization_precondition",
      null,
    ],
    [
      "Desktop operation authorization unavailable",
      "authorization_unavailable",
      null,
    ],
    [
      "Desktop operation was not authorized",
      "authorization_not_approved",
      null,
    ],
    [
      "Invalid Desktop authorization response",
      "authorization_response_invalid",
      null,
    ],
    ["Desktop operation type is missing", "operation_rejected", null],
    ["Desktop operation type is not allowed here", "operation_rejected", null],
    ["Invalid authorized command", "operation_rejected", null],
    // update_safety.rs, command_stdin.rs and lib.rs, verbatim.
    [
      "Desktop update state unavailable",
      "execution_admission",
      "update_state_unavailable",
    ],
    [
      "Desktop is installing an update. Reopen the app before retrying.",
      "execution_admission",
      "update_installing",
    ],
    ["Command stdin exceeds limit", "execution_admission", "stdin_size_limit"],
    [
      "Invalid command stdin encoding",
      "execution_admission",
      "stdin_encoding_invalid",
    ],
    [
      "stream command state lock poisoned",
      "execution_admission",
      "command_state_lock_poisoned",
    ],
    [
      "Command is already running",
      "execution_admission",
      "command_already_running",
    ],
  ])("classifies %p as %s and %s", (message, reason, admission) => {
    const expected = {
      reason,
      admission,
      spawnOsCodeHint: null,
      unknownClass: null,
    };
    expect(classifyNativeInvocationRejection(message)).toBe(reason);
    expect(classifyNativeInvocationRejectionMessage(message)).toEqual(expected);
    // A real Error's own message is read the same way.
    expect(classifyNativeInvocationRejection(new Error(message))).toBe(reason);
    expect(
      classifyNativeInvocationRejectionMessage(new Error(message)),
    ).toEqual(expected);
  });

  // Rust's io::Error Display ends an OS error with " (os error N)". Only that
  // exact final suffix for a reviewed code is a hint; the text before it is
  // never interpreted.
  it.each<[string, string]>([
    ["Failed to spawn: PRIVATE (os error 2)", "code_2"],
    ["Failed to spawn: PRIVATE (os error 3)", "code_3"],
    ["Failed to spawn: PRIVATE (os error 5)", "code_5"],
    ["Failed to spawn: PRIVATE (os error 32)", "code_32"],
    ["Failed to spawn: PRIVATE (os error 87)", "code_87"],
    ["Failed to spawn: PRIVATE (os error 193)", "code_193"],
    ["Failed to spawn: PRIVATE (os error 206)", "code_206"],
    ["Failed to spawn: PRIVATE (os error 267)", "code_267"],
    ["Failed to spawn: PRIVATE (os error 740)", "code_740"],
    ["Failed to spawn: PRIVATE (os error 1260)", "code_1260"],
    // Only the final suffix counts, not one earlier in the OS text.
    ["Failed to spawn: PRIVATE (os error 5) (os error 2)", "code_2"],
    // Every other bounded spawn message is the noncausal `unrecognized`.
    ["Failed to spawn: ", "unrecognized"],
    ["Failed to spawn: PRIVATE", "unrecognized"],
    ["Failed to spawn: (os error 2)", "unrecognized"],
    ["Failed to spawn: PRIVATE (os error 4)", "unrecognized"],
    ["Failed to spawn: PRIVATE (os error 12)", "unrecognized"],
    ["Failed to spawn: PRIVATE (os error 02)", "unrecognized"],
    ["Failed to spawn: PRIVATE (os error -2)", "unrecognized"],
    ["Failed to spawn: PRIVATE (os error 2) ", "unrecognized"],
    ["Failed to spawn: PRIVATE (os error 2)\n", "unrecognized"],
    ["Failed to spawn: PRIVATE (os error 2).", "unrecognized"],
    ["Failed to spawn: PRIVATE (os error 2) PRIVATE", "unrecognized"],
    ["Failed to spawn: PRIVATE (OS error 2)", "unrecognized"],
    ["Failed to spawn: PRIVATE (os error 2", "unrecognized"],
    ["Failed to spawn: PRIVATE(os error 2)", "unrecognized"],
    ["Failed to spawn: PRIVATE (os error ２)", "unrecognized"],
    // Exactly the 1024-character bound.
    [`Failed to spawn: ${"x".repeat(994)} (os error 2)`, "code_2"],
  ])("hints spawn message %p as %s", (message, hint) => {
    const expected = {
      reason: "spawn_failed",
      admission: null,
      spawnOsCodeHint: hint,
      unknownClass: null,
    };
    expect(classifyNativeInvocationRejectionMessage(message)).toEqual(expected);
    expect(
      classifyNativeInvocationRejectionMessage(new Error(message)),
    ).toEqual(expected);
  });

  it.each<[string, string]>([
    // One character over the bound.
    [`Failed to spawn: ${"x".repeat(995)} (os error 2)`, "message_over_limit"],
    ["PRIVATE Failed to spawn: x (os error 2)", "other_string"],
    ["failed to spawn: x (os error 2)", "other_string"],
    ["Process error: x (os error 2)", "other_string"],
    ["Desktop operation was not authorized (os error 2)", "other_string"],
  ])(
    "hints nothing for a spawn suffix outside a bounded spawn message %p",
    (message, unknownClass) => {
      expect(classifyNativeInvocationRejectionMessage(message)).toEqual(
        unclassified(unknownClass),
      );
    },
  );

  it.each<[string, unknown, string]>([
    [
      "a trailing space",
      "Desktop operation was not authorized ",
      "other_string",
    ],
    [
      "a leading space",
      " Desktop operation was not authorized",
      "other_string",
    ],
    [
      "a trailing newline",
      "Invalid Desktop operation authorization\n",
      "other_string",
    ],
    ["a case change", "desktop operation was not authorized", "other_string"],
    ["a truncated message", "Desktop operation was not", "other_string"],
    ["an appended suffix", "Invalid Desktop operation PRIVATE", "other_string"],
    [
      "a spawn message without its separator",
      "Failed to spawn PRIVATE",
      "other_string",
    ],
    ["a lower-case spawn message", "failed to spawn: PRIVATE", "other_string"],
    ["an embedded spawn message", "PRIVATE Failed to spawn: x", "other_string"],
    [
      "an over-long spawn message",
      `Failed to spawn: ${"PRIVATE".repeat(200)}`,
      "message_over_limit",
    ],
    // Tauri runtime and stream-event messages are not rejection classes here.
    [
      "a Tauri ACL message",
      "Command execute_authorized_stream_command not allowed by ACL",
      "other_string",
    ],
    [
      "a Tauri missing command",
      "Command execute_stream_command not found",
      "other_string",
    ],
    [
      "a native timeout event",
      "Command timed out after 30000ms",
      "other_string",
    ],
    ["a native process event", "Process error: PRIVATE", "other_string"],
    ["an empty message", "", "other_string"],
    ["undefined", undefined, "message_unavailable"],
    ["null", null, "message_unavailable"],
    ["a number", 42, "message_unavailable"],
    [
      "a plain object with a known message",
      { message: "Desktop operation was not authorized" },
      "message_unavailable",
    ],
    [
      "an object that stringifies to a known message",
      { toString: () => "Desktop operation was not authorized" },
      "message_unavailable",
    ],
    // Changed admission templates never fall back to a nearby class.
    [
      "a punctuated admission message",
      "Command is already running.",
      "other_string",
    ],
    [
      "a sized stdin message",
      "Command stdin exceeds limit: 4096",
      "other_string",
    ],
    [
      "a truncated update message",
      "Desktop is installing an update.",
      "other_string",
    ],
    [
      "a lower-case admission message",
      "command is already running",
      "other_string",
    ],
    [
      "an over-long admission message",
      `Command is already running${" ".repeat(1024)}`,
      "message_over_limit",
    ],
    [
      "a plain object with an admission message",
      { message: "Invalid command stdin encoding" },
      "message_unavailable",
    ],
    [
      "an object that stringifies to an admission message",
      { toString: () => "Command stdin exceeds limit" },
      "message_unavailable",
    ],
    [
      "an Error inheriting an admission message",
      (() => {
        class InheritedError extends Error {}
        InheritedError.prototype.message = "Command is already running";
        return new InheritedError();
      })(),
      "message_unavailable",
    ],
  ])("classifies %s as unknown", (_case, error, unknownClass) => {
    expect(classifyNativeInvocationRejection(error)).toBe("unknown");
    expect(classifyNativeInvocationRejectionMessage(error)).toEqual(
      unclassified(unknownClass),
    );
  });

  it("never runs a message getter, toString or a throwing proxy trap", () => {
    let reads = 0;
    class GetterError extends Error {}
    Object.defineProperty(GetterError.prototype, "message", {
      get() {
        reads++;
        return "Desktop operation was not authorized";
      },
    });
    const stringified = new Error("Command is already running");
    Object.defineProperty(stringified, "message", {
      get() {
        reads++;
        return "Command is already running";
      },
    });
    stringified.toString = () => {
      reads++;
      return "Command is already running";
    };
    const spawnGetter = new Error("Failed to spawn: x (os error 2)");
    Object.defineProperty(spawnGetter, "message", {
      get() {
        reads++;
        return "Failed to spawn: x (os error 5)";
      },
    });
    const lifecycleGetter = new Error(PAGE_REPLACED);
    Object.defineProperty(lifecycleGetter, "message", {
      get() {
        reads++;
        return STOP_UNCONFIRMED;
      },
    });
    const fail = () => {
      throw new Error("PRIVATE");
    };
    for (const error of [
      new GetterError(),
      stringified,
      spawnGetter,
      lifecycleGetter,
      {
        toString() {
          reads++;
          return "Failed to spawn: x (os error 2)";
        },
      },
      new Proxy(new Error("Command is already running"), {
        get: fail,
        getOwnPropertyDescriptor: fail,
        getPrototypeOf: fail,
      }),
      // A proxy failing only its descriptor read is still nothing.
      new Proxy(new Error("Command stdin exceeds limit"), {
        get: fail,
        getOwnPropertyDescriptor: fail,
      }),
      new Proxy(new Error(PRIOR_CLEANUP), {
        get: fail,
        getOwnPropertyDescriptor: fail,
      }),
    ]) {
      expect(classifyNativeInvocationRejection(error)).toBe("unknown");
      expect(classifyNativeInvocationRejectionMessage(error)).toEqual(
        unclassified("message_unavailable"),
      );
    }
    expect(reads).toBe(0);
  });
});

describe("unknown invocation class", () => {
  // The three stream_lifecycle.rs admission denials as Tauri rejects them, and
  // as an Error's own data message; the coarse reason stays `unknown`.
  it.each<[string, string]>([
    [PAGE_REPLACED, "lifecycle_page_replaced"],
    [PRIOR_CLEANUP, "lifecycle_prior_cleanup_pending"],
    [STOP_UNCONFIRMED, "lifecycle_stop_unconfirmed"],
  ])("classifies the exact lifecycle message %p as %s", (message, cls) => {
    for (const error of [message, new Error(message)]) {
      expect(classifyNativeInvocationRejection(error)).toBe("unknown");
      expect(classifyNativeInvocationRejectionMessage(error)).toEqual(
        unclassified(cls),
      );
    }
  });

  // Exact equality only: near misses are another message, never a guess.
  it.each<[string, string]>([
    ["a prefix", "Desktop page was replaced"],
    ["the first stop sentence", STOP_UNCONFIRMED.split(". ")[0] + "."],
    ["a trailing space", `${PAGE_REPLACED} `],
    ["a trailing newline", `${PRIOR_CLEANUP}\n`],
    ["a leading space", ` ${STOP_UNCONFIRMED}`],
    ["a case change", PAGE_REPLACED.toLowerCase()],
    ["a missing final period", PRIOR_CLEANUP.slice(0, -1)],
    ["a wrapped message", `Error: ${PAGE_REPLACED}`],
    ["an appended detail", `${STOP_UNCONFIRMED} PRIVATE`],
    ["two concatenated messages", `${PAGE_REPLACED}${PRIOR_CLEANUP}`],
    ["an unrelated private string", "PRIVATE canary /Users/PRIVATE/cwd"],
  ])("classifies %s as another message by its source", (_case, message) => {
    expect(classifyNativeInvocationRejectionMessage(message)).toEqual(
      unclassified("other_string"),
    );
    expect(
      classifyNativeInvocationRejectionMessage(new Error(message)),
    ).toEqual(unclassified("other_error_message"));
  });

  it("keeps a coarse class for a spawn message quoting a lifecycle message", () => {
    expect(
      classifyNativeInvocationRejectionMessage(
        `Failed to spawn: ${PAGE_REPLACED}`,
      ),
    ).toEqual({
      reason: "spawn_failed",
      admission: null,
      spawnOsCodeHint: "unrecognized",
      unknownClass: null,
    });
  });

  it("bounds an unlisted message at exactly 1024 characters", () => {
    for (const [length, cls] of [
      [1024, "other_string"],
      [1025, "message_over_limit"],
    ] as const) {
      const message = "x".repeat(length);
      expect(classifyNativeInvocationRejectionMessage(message)).toEqual(
        unclassified(cls),
      );
      expect(
        classifyNativeInvocationRejectionMessage(new Error(message)),
      ).toEqual(
        unclassified(
          cls === "other_string" ? "other_error_message" : "message_over_limit",
        ),
      );
    }
    // An over-long message is never compared, even with a lifecycle start.
    expect(
      classifyNativeInvocationRejectionMessage(
        STOP_UNCONFIRMED.padEnd(1025, " "),
      ),
    ).toEqual(unclassified("message_over_limit"));
  });

  it.each<[string, () => unknown]>([
    [
      "an Error inheriting a lifecycle message",
      () => {
        class InheritedError extends Error {}
        InheritedError.prototype.message = PAGE_REPLACED;
        return new InheritedError();
      },
    ],
    [
      "an Error whose own message is not a string",
      () => {
        const error = new Error("x");
        Object.defineProperty(error, "message", { value: 42 });
        return error;
      },
    ],
    ["a plain lifecycle object", () => ({ message: PAGE_REPLACED })],
    ["a boxed lifecycle string", () => Object(PAGE_REPLACED) as unknown],
    ["a symbol", () => Symbol(PAGE_REPLACED)],
    [
      "a cyclic plain object",
      () => {
        const value: Record<string, unknown> = { message: STOP_UNCONFIRMED };
        value.self = value;
        return value;
      },
    ],
  ])("classifies %s as message_unavailable", (_case, make) => {
    expect(classifyNativeInvocationRejectionMessage(make())).toEqual(
      unclassified("message_unavailable"),
    );
  });

  it("reads a cyclic Error's own message without following its cause", () => {
    const error = new Error(STOP_UNCONFIRMED) as Error & { cause?: unknown };
    error.cause = error;
    expect(classifyNativeInvocationRejectionMessage(error)).toEqual(
      unclassified("lifecycle_stop_unconfirmed"),
    );
  });

  it("reads the message descriptor once and never its value through get", () => {
    let descriptorReads = 0;
    let gets = 0;
    const counted = new Proxy(new Error(PRIOR_CLEANUP), {
      get(target, key, receiver) {
        gets++;
        return Reflect.get(target, key, receiver);
      },
      getOwnPropertyDescriptor(target, key) {
        if (key === "message") descriptorReads++;
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    expect(classifyNativeInvocationRejectionMessage(counted)).toEqual(
      unclassified("lifecycle_prior_cleanup_pending"),
    );
    expect(descriptorReads).toBe(1);
    expect(gets).toBe(0);
  });

  it("never echoes the message in any class", () => {
    const canary = "PRIVATE canary C:\\Users\\PRIVATE";
    for (const error of [
      canary,
      new Error(canary),
      canary.repeat(100),
      { message: canary },
    ])
      expect(
        JSON.stringify(classifyNativeInvocationRejectionMessage(error)),
      ).not.toContain("PRIVATE");
  });
});

describe("desktopInvocationUnknownDiagnostic", () => {
  const classes = [
    "lifecycle_page_replaced",
    "lifecycle_prior_cleanup_pending",
    "lifecycle_stop_unconfirmed",
    "other_string",
    "other_error_message",
    "message_over_limit",
    "message_unavailable",
  ];
  const authorizedUnknown = desktopInvocationRejectionDiagnostic(
    "unknown",
    "authorized_native",
  );

  it.each(classes)("refines an authorized unknown with %s", (cls) => {
    const group = desktopInvocationUnknownDiagnostic(authorizedUnknown, cls);
    expect(group).toEqual({
      desktop_invocation_unknown_version: 1,
      desktop_invocation_unknown_class: cls,
    });
    expect(Object.isFrozen(group)).toBe(true);
  });

  it.each<[string, unknown]>([
    ["no class", null],
    [
      "a compatibility unknown",
      desktopInvocationRejectionDiagnostic("unknown", "compatibility_native"),
    ],
    [
      "a published legacy unknown",
      desktopInvocationRejectionDiagnostic(
        "unknown",
        "published_legacy_native",
      ),
    ],
    [
      "an unselected unknown",
      desktopInvocationRejectionDiagnostic("unknown", "not_selected"),
    ],
    [
      "an authorized spawn failure",
      desktopInvocationRejectionDiagnostic("spawn_failed", "authorized_native"),
    ],
    [
      "an authorized admission rejection",
      desktopInvocationRejectionDiagnostic(
        "execution_admission",
        "authorized_native",
      ),
    ],
    [
      "an authorized approval rejection",
      desktopInvocationRejectionDiagnostic(
        "authorization_not_approved",
        "authorized_native",
      ),
    ],
  ])("never refines %s", (_case, rejection) => {
    for (const cls of classes)
      expect(
        desktopInvocationUnknownDiagnostic(
          rejection as DesktopInvocationRejectionDiagnostic | null,
          cls,
        ),
      ).toBeNull();
  });

  it.each<[string, unknown]>([
    ["no class", null],
    ["an undefined class", undefined],
    ["the coarse reason", "unknown"],
    ["a raw lifecycle message", PAGE_REPLACED],
    ["a private value", "PRIVATE"],
    ["a number", 1],
  ])("builds nothing for %s", (_case, cls) => {
    expect(
      desktopInvocationUnknownDiagnostic(authorizedUnknown, cls),
    ).toBeNull();
  });
});

describe("readDesktopInvocationUnknownDiagnostic", () => {
  const authorizedUnknown = desktopInvocationRejectionDiagnostic(
    "unknown",
    "authorized_native",
  );
  const group = {
    desktop_invocation_unknown_version: 1,
    desktop_invocation_unknown_class: "lifecycle_stop_unconfirmed",
  };

  it("copies only the complete group's data values", () => {
    const read = readDesktopInvocationUnknownDiagnostic(
      { ...group, message: STOP_UNCONFIRMED, cwd: "PRIVATE" },
      authorizedUnknown,
    );
    expect(read).toEqual(group);
    expect(Object.isFrozen(read)).toBe(true);
  });

  it.each<[string, unknown]>([
    ["no source", undefined],
    ["a string source", "PRIVATE"],
    ["an empty bag", {}],
    [
      "a missing class",
      { ...group, desktop_invocation_unknown_class: undefined },
    ],
    [
      "a missing version",
      { ...group, desktop_invocation_unknown_version: undefined },
    ],
    ["a string version", { ...group, desktop_invocation_unknown_version: "1" }],
    [
      "an unsupported version",
      { ...group, desktop_invocation_unknown_version: 2 },
    ],
    [
      "a raw lifecycle message as class",
      { ...group, desktop_invocation_unknown_class: STOP_UNCONFIRMED },
    ],
    [
      "an unlisted class",
      { ...group, desktop_invocation_unknown_class: "lifecycle_other" },
    ],
    [
      "an inherited group",
      Object.create(group as object) as Record<string, unknown>,
    ],
  ])("reads nothing for %s", (_case, source) => {
    expect(
      readDesktopInvocationUnknownDiagnostic(source, authorizedUnknown),
    ).toBeNull();
  });

  it("never reads a source without a validated authorized unknown class", () => {
    const fail = () => {
      throw new Error("PRIVATE");
    };
    const hostile = new Proxy(
      { ...group },
      { get: fail, getOwnPropertyDescriptor: fail, ownKeys: fail },
    );
    let reads = 0;
    const counted = new Proxy(
      { ...group },
      {
        getOwnPropertyDescriptor(target, key) {
          reads++;
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      },
    );
    for (const other of [
      null,
      desktopInvocationRejectionDiagnostic("unknown", "not_selected"),
      desktopInvocationRejectionDiagnostic("unknown", "compatibility_native"),
      desktopInvocationRejectionDiagnostic("spawn_failed", "authorized_native"),
      // A forged unvalidated group naming another adapter never qualifies.
      {
        desktop_invocation_rejection_version: 1,
        desktop_invocation_rejection_reason: "unknown",
        desktop_invocation_rejection_adapter: "legacy_loopback",
      } as unknown as DesktopInvocationRejectionDiagnostic,
    ]) {
      expect(readDesktopInvocationUnknownDiagnostic(hostile, other)).toBeNull();
      expect(readDesktopInvocationUnknownDiagnostic(counted, other)).toBeNull();
    }
    expect(reads).toBe(0);
  });

  it("never runs an accessor and survives a throwing proxy", () => {
    let reads = 0;
    const accessor = { ...group };
    Object.defineProperty(accessor, "desktop_invocation_unknown_class", {
      enumerable: true,
      get() {
        reads++;
        return "lifecycle_page_replaced";
      },
    });
    expect(
      readDesktopInvocationUnknownDiagnostic(accessor, authorizedUnknown),
    ).toBeNull();
    expect(reads).toBe(0);
    const fail = () => {
      throw new Error("PRIVATE");
    };
    expect(
      readDesktopInvocationUnknownDiagnostic(
        new Proxy(
          { ...group },
          { get: fail, getOwnPropertyDescriptor: fail, ownKeys: fail },
        ),
        authorizedUnknown,
      ),
    ).toBeNull();
  });
});

describe("stream fence origin", () => {
  const origins = [
    "owner_timeout",
    "owner_process_error",
    "owner_stop_requested",
    "owner_delivery_failed",
    "owner_outcome_missing",
    "cancel_wait_timeout",
  ];
  const authorizedUnknown = desktopInvocationRejectionDiagnostic(
    "unknown",
    "authorized_native",
  );
  const stopUnconfirmed = desktopInvocationUnknownDiagnostic(
    authorizedUnknown,
    "lifecycle_stop_unconfirmed",
  );
  const group = {
    desktop_stream_fence_version: 1,
    desktop_stream_fence_origin: "owner_timeout",
  };

  const rejection = (streamFence: unknown) => ({
    message: STOP_UNCONFIRMED,
    streamFence,
  });

  it.each(origins)(
    "unwraps the exact message and joins the closed %s origin",
    (origin) => {
      const parsed = parseNativeStreamFenceRejection(
        rejection({ version: 1, origin }),
      );
      expect(parsed).toEqual({ message: STOP_UNCONFIRMED, origin });
      expect(Object.isFrozen(parsed)).toBe(true);
      // The unwrapped message classifies exactly as the original string.
      expect(classifyNativeInvocationRejectionMessage(parsed!.message)).toEqual(
        classifyNativeInvocationRejectionMessage(STOP_UNCONFIRMED),
      );
      const diagnostic = desktopStreamFenceDiagnostic(
        authorizedUnknown,
        stopUnconfirmed,
        parsed!.origin,
      );
      expect(diagnostic).toEqual({
        desktop_stream_fence_version: 1,
        desktop_stream_fence_origin: origin,
      });
      expect(Object.isFrozen(diagnostic)).toBe(true);
    },
  );

  it.each<[string, () => unknown]>([
    ["an unlisted origin", () => ({ version: 1, origin: "PRIVATE" })],
    ["a numeric origin", () => ({ version: 1, origin: 0 })],
    ["an unsupported version", () => ({ version: 2, origin: "owner_timeout" })],
    ["a string version", () => ({ version: "1", origin: "owner_timeout" })],
    ["a missing version", () => ({ origin: "owner_timeout" })],
    ["a missing origin", () => ({ version: 1 })],
    [
      "an extra field",
      () => ({ version: 1, origin: "owner_timeout", pid: 4242 }),
    ],
    [
      "an extra symbol",
      () => ({ version: 1, origin: "owner_timeout", [Symbol("x")]: 1 }),
    ],
    [
      "an inherited origin",
      () => Object.create({ version: 1, origin: "owner_timeout" }),
    ],
    [
      "a null-prototype origin",
      () =>
        Object.assign(Object.create(null), {
          version: 1,
          origin: "owner_timeout",
        }),
    ],
    ["a string", () => "owner_timeout"],
    ["an array", () => [1, "owner_timeout"]],
    ["null", () => null],
  ])("keeps only the exact message beside %s", (_case, streamFence) => {
    expect(parseNativeStreamFenceRejection(rejection(streamFence()))).toEqual({
      message: STOP_UNCONFIRMED,
      origin: null,
    });
  });

  it.each<[string, () => unknown]>([
    ["the original string", () => STOP_UNCONFIRMED],
    ["an Error", () => new Error(STOP_UNCONFIRMED)],
    ["null", () => null],
    ["an array", () => [STOP_UNCONFIRMED, { version: 1, origin: "x" }]],
    [
      "another lifecycle message",
      () => ({
        message: PAGE_REPLACED,
        streamFence: { version: 1, origin: "owner_timeout" },
      }),
    ],
    [
      "a message with a private suffix",
      () => ({
        message: `${STOP_UNCONFIRMED} PRIVATE`,
        streamFence: { version: 1, origin: "owner_timeout" },
      }),
    ],
    ["a missing origin", () => ({ message: STOP_UNCONFIRMED })],
    [
      "an extra field",
      () => ({
        ...rejection({ version: 1, origin: "owner_timeout" }),
        pid: 4242,
      }),
    ],
    [
      "an inherited rejection",
      () => Object.create(rejection({ version: 1, origin: "owner_timeout" })),
    ],
  ])("reads nothing from %s", (_case, error) => {
    expect(parseNativeStreamFenceRejection(error())).toBeNull();
  });

  it("never runs an accessor and survives a throwing proxy", () => {
    let reads = 0;
    const counted = (target: Record<string, unknown>, key: string) => {
      const value = target[key];
      Object.defineProperty(target, key, {
        enumerable: true,
        get() {
          reads++;
          return value;
        },
      });
      return target;
    };
    expect(
      parseNativeStreamFenceRejection(
        counted(rejection({ version: 1, origin: "owner_timeout" }), "message"),
      ),
    ).toBeNull();
    expect(
      parseNativeStreamFenceRejection(
        rejection(counted({ version: 1, origin: "owner_timeout" }, "origin")),
      ),
    ).toEqual({ message: STOP_UNCONFIRMED, origin: null });
    expect(reads).toBe(0);
    const fail = () => {
      throw new Error("PRIVATE");
    };
    const hostile = () =>
      new Proxy(rejection({ version: 1, origin: "owner_timeout" }), {
        getPrototypeOf: fail,
        ownKeys: fail,
        get: fail,
        getOwnPropertyDescriptor: fail,
      });
    expect(parseNativeStreamFenceRejection(hostile())).toBeNull();
    expect(parseNativeStreamFenceRejection(rejection(hostile()))).toEqual({
      message: STOP_UNCONFIRMED,
      origin: null,
    });
  });

  it.each<[string, unknown, unknown]>([
    ["no rejection", null, stopUnconfirmed],
    ["no unknown class", authorizedUnknown, null],
    [
      "a page replacement class",
      authorizedUnknown,
      desktopInvocationUnknownDiagnostic(
        authorizedUnknown,
        "lifecycle_page_replaced",
      ),
    ],
    [
      "a prior cleanup class",
      authorizedUnknown,
      desktopInvocationUnknownDiagnostic(
        authorizedUnknown,
        "lifecycle_prior_cleanup_pending",
      ),
    ],
    [
      "an other string class",
      authorizedUnknown,
      desktopInvocationUnknownDiagnostic(authorizedUnknown, "other_string"),
    ],
    [
      "a compatibility unknown",
      desktopInvocationRejectionDiagnostic("unknown", "compatibility_native"),
      stopUnconfirmed,
    ],
    [
      "a published legacy unknown",
      desktopInvocationRejectionDiagnostic(
        "unknown",
        "published_legacy_native",
      ),
      stopUnconfirmed,
    ],
    [
      "an authorized approval rejection",
      desktopInvocationRejectionDiagnostic(
        "authorization_not_approved",
        "authorized_native",
      ),
      stopUnconfirmed,
    ],
    [
      "a forged unknown group of another version",
      authorizedUnknown,
      {
        desktop_invocation_unknown_version: 2,
        desktop_invocation_unknown_class: "lifecycle_stop_unconfirmed",
      },
    ],
  ])("never joins %s", (_case, rejection, unknown) => {
    const groups = [
      rejection as DesktopInvocationRejectionDiagnostic | null,
      unknown as DesktopInvocationUnknownDiagnostic | null,
    ] as const;
    for (const origin of origins) {
      expect(desktopStreamFenceDiagnostic(...groups, origin)).toBeNull();
      expect(
        readDesktopStreamFenceDiagnostic(
          { ...group, desktop_stream_fence_origin: origin },
          ...groups,
        ),
      ).toBeNull();
    }
  });

  it("reads only the complete group's own data values within the gate", () => {
    const read = readDesktopStreamFenceDiagnostic(
      { ...group, message: "PRIVATE", pid: 4242 },
      authorizedUnknown,
      stopUnconfirmed,
    );
    expect(read).toEqual(group);
    expect(Object.isFrozen(read)).toBe(true);
    for (const source of [
      undefined,
      "PRIVATE",
      {},
      { ...group, desktop_stream_fence_version: 2 },
      { ...group, desktop_stream_fence_version: "1" },
      { ...group, desktop_stream_fence_origin: "PRIVATE" },
      { ...group, desktop_stream_fence_origin: undefined },
      Object.create(group),
    ])
      expect(
        readDesktopStreamFenceDiagnostic(
          source,
          authorizedUnknown,
          stopUnconfirmed,
        ),
      ).toBeNull();
  });

  it("never reads a source outside the gate or runs an accessor within it", () => {
    let reads = 0;
    const counted = new Proxy(
      { ...group },
      {
        getOwnPropertyDescriptor(target, key) {
          reads++;
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      },
    );
    const pageReplaced = desktopInvocationUnknownDiagnostic(
      authorizedUnknown,
      "lifecycle_page_replaced",
    );
    expect(
      readDesktopStreamFenceDiagnostic(
        counted,
        authorizedUnknown,
        pageReplaced,
      ),
    ).toBeNull();
    expect(
      readDesktopStreamFenceDiagnostic(counted, null, stopUnconfirmed),
    ).toBeNull();
    expect(reads).toBe(0);

    let gets = 0;
    const accessor = { ...group } as Record<string, unknown>;
    Object.defineProperty(accessor, "desktop_stream_fence_origin", {
      enumerable: true,
      get() {
        gets++;
        return "owner_timeout";
      },
    });
    expect(
      readDesktopStreamFenceDiagnostic(
        accessor,
        authorizedUnknown,
        stopUnconfirmed,
      ),
    ).toBeNull();
    expect(gets).toBe(0);
    const fail = () => {
      throw new Error("PRIVATE");
    };
    expect(
      readDesktopStreamFenceDiagnostic(
        new Proxy(
          { ...group },
          { get: fail, getOwnPropertyDescriptor: fail, ownKeys: fail },
        ),
        authorizedUnknown,
        stopUnconfirmed,
      ),
    ).toBeNull();
  });

  describe("stop cleanup failure", () => {
    const failures = [
      "tree_unconfirmed",
      "leader_wait_timed_out",
      "leader_wait_failed",
      "tree_and_leader_wait_timed_out",
      "tree_and_leader_wait_failed",
    ];
    const stop = { version: 1, origin: "owner_stop_requested" };
    const sibling = (
      streamFenceCleanup: unknown,
      streamFence: unknown = stop,
    ) => ({
      message: STOP_UNCONFIRMED,
      streamFence,
      streamFenceCleanup,
    });
    const stopGroup = {
      desktop_stream_fence_version: 1,
      desktop_stream_fence_origin: "owner_stop_requested",
    };
    const cleanupGroup = {
      desktop_stream_fence_cleanup_version: 1,
      desktop_stream_fence_cleanup_failure: "tree_unconfirmed",
    };
    // Counts every own-key, descriptor, prototype or value access.
    const watched = (target: object) => {
      const reads = { count: 0 };
      const count = <T>(value: T) => {
        reads.count++;
        return value;
      };
      const proxy = new Proxy(target, {
        get: (object, key) => count(Reflect.get(object, key)),
        getOwnPropertyDescriptor: (object, key) =>
          count(Reflect.getOwnPropertyDescriptor(object, key)),
        getPrototypeOf: (object) => count(Reflect.getPrototypeOf(object)),
        ownKeys: (object) => count(Reflect.ownKeys(object)),
      });
      return { proxy, reads };
    };

    it.each(failures)(
      "unwraps the exact message beside the stop origin and its %s failure",
      (failure) => {
        const parsed = parseNativeStreamFenceRejection(
          sibling({ version: 1, failure }),
        );
        expect(parsed).toEqual({
          message: STOP_UNCONFIRMED,
          origin: "owner_stop_requested",
          cleanupFailure: failure,
        });
        expect(Object.isFrozen(parsed)).toBe(true);
        const diagnostic = desktopStreamFenceDiagnostic(
          authorizedUnknown,
          stopUnconfirmed,
          parsed!.origin,
          parsed!.cleanupFailure,
        );
        expect(diagnostic).toEqual({
          ...stopGroup,
          desktop_stream_fence_cleanup_version: 1,
          desktop_stream_fence_cleanup_failure: failure,
        });
        expect(Object.isFrozen(diagnostic)).toBe(true);
      },
    );

    it("keeps the exact v1 shape from an older native app unchanged", () => {
      const parsed = parseNativeStreamFenceRejection(rejection(stop));
      expect(parsed).toEqual({
        message: STOP_UNCONFIRMED,
        origin: "owner_stop_requested",
      });
      expect(parsed).not.toHaveProperty("cleanupFailure");
      expect(
        desktopStreamFenceDiagnostic(
          authorizedUnknown,
          stopUnconfirmed,
          parsed!.origin,
          parsed!.cleanupFailure,
        ),
      ).toEqual(stopGroup);
    });

    it.each(
      origins.filter(
        (origin) =>
          origin !== "owner_stop_requested" && origin !== "owner_timeout",
      ),
    )("never reads a cleanup sibling beside the %s origin", (origin) => {
      const cleanup = watched({ version: 1, failure: "tree_unconfirmed" });
      const parsed = parseNativeStreamFenceRejection(
        sibling(cleanup.proxy, { version: 1, origin }),
      );
      expect(parsed).toEqual({ message: STOP_UNCONFIRMED, origin });
      expect(parsed).not.toHaveProperty("cleanupFailure");
      expect(cleanup.reads.count).toBe(0);
      // Nor does the group admit one.
      expect(
        desktopStreamFenceDiagnostic(
          authorizedUnknown,
          stopUnconfirmed,
          origin,
          "tree_unconfirmed",
        ),
      ).toEqual({ ...group, desktop_stream_fence_origin: origin });
    });

    it("never reads a cleanup sibling beside a malformed origin", () => {
      const cleanup = watched({ version: 1, failure: "tree_unconfirmed" });
      expect(
        parseNativeStreamFenceRejection(
          sibling(cleanup.proxy, {
            version: 2,
            origin: "owner_stop_requested",
          }),
        ),
      ).toEqual({ message: STOP_UNCONFIRMED, origin: null });
      expect(cleanup.reads.count).toBe(0);
    });

    const fail = () => {
      throw new Error("PRIVATE");
    };
    it.each<[string, () => unknown]>([
      ["an unlisted failure", () => ({ version: 1, failure: "PRIVATE" })],
      ["a numeric failure", () => ({ version: 1, failure: 1 })],
      [
        "an unsupported version",
        () => ({ version: 2, failure: "tree_unconfirmed" }),
      ],
      [
        "a string version",
        () => ({ version: "1", failure: "tree_unconfirmed" }),
      ],
      ["a missing version", () => ({ failure: "tree_unconfirmed" })],
      ["a missing failure", () => ({ version: 1 })],
      [
        "an extra field",
        () => ({ version: 1, failure: "tree_unconfirmed", pid: 4242 }),
      ],
      [
        "an extra symbol",
        () => ({ version: 1, failure: "tree_unconfirmed", [Symbol("x")]: 1 }),
      ],
      [
        "an inherited failure",
        () => Object.create({ version: 1, failure: "tree_unconfirmed" }),
      ],
      [
        "a null-prototype failure",
        () =>
          Object.assign(Object.create(null), {
            version: 1,
            failure: "tree_unconfirmed",
          }),
      ],
      [
        "a failure getter",
        () =>
          Object.defineProperty({ version: 1 }, "failure", {
            enumerable: true,
            get: fail,
          }),
      ],
      [
        "a throwing proxy",
        () =>
          new Proxy(
            { version: 1, failure: "tree_unconfirmed" },
            {
              getPrototypeOf: fail,
              ownKeys: fail,
              get: fail,
              getOwnPropertyDescriptor: fail,
            },
          ),
      ],
      ["a string", () => "tree_unconfirmed"],
      ["an array", () => [1, "tree_unconfirmed"]],
      ["null", () => null],
      ["undefined", () => undefined],
    ])(
      "keeps the exact message and stop origin beside %s",
      (_case, cleanup) => {
        const parsed = parseNativeStreamFenceRejection(sibling(cleanup()));
        expect(parsed).toEqual({
          message: STOP_UNCONFIRMED,
          origin: "owner_stop_requested",
        });
        expect(parsed).not.toHaveProperty("cleanupFailure");
      },
    );

    it("keeps the exact message and stop origin beside a cleanup accessor", () => {
      let gets = 0;
      const error = Object.defineProperty(
        rejection(stop),
        "streamFenceCleanup",
        {
          enumerable: true,
          get() {
            gets++;
            return { version: 1, failure: "tree_unconfirmed" };
          },
        },
      );
      expect(parseNativeStreamFenceRejection(error)).toEqual({
        message: STOP_UNCONFIRMED,
        origin: "owner_stop_requested",
      });
      expect(gets).toBe(0);
    });

    it.each<[string, () => unknown]>([
      [
        "a cleanup without an origin",
        () => ({
          message: STOP_UNCONFIRMED,
          streamFenceCleanup: { version: 1, failure: "tree_unconfirmed" },
        }),
      ],
      [
        "an extra field beside the sibling",
        () => ({
          ...sibling({ version: 1, failure: "tree_unconfirmed" }),
          pid: 4242,
        }),
      ],
      [
        "a sibling beside another message",
        () => ({
          ...sibling({ version: 1, failure: "tree_unconfirmed" }),
          message: PAGE_REPLACED,
        }),
      ],
      [
        "an inherited sibling",
        () =>
          Object.create(sibling({ version: 1, failure: "tree_unconfirmed" })),
      ],
    ])("reads nothing from %s", (_case, error) => {
      expect(parseNativeStreamFenceRejection(error())).toBeNull();
    });

    it("joins only a listed failure to a validated stop origin", () => {
      for (const failure of ["PRIVATE", 1, undefined, null])
        expect(
          desktopStreamFenceDiagnostic(
            authorizedUnknown,
            stopUnconfirmed,
            "owner_stop_requested",
            failure,
          ),
        ).toEqual(stopGroup);
      expect(
        desktopStreamFenceDiagnostic(
          authorizedUnknown,
          desktopInvocationUnknownDiagnostic(
            authorizedUnknown,
            "lifecycle_page_replaced",
          ),
          "owner_stop_requested",
          "tree_unconfirmed",
        ),
      ).toBeNull();
    });

    it("reads the cleanup pair only beside the stop origin on an acknowledged terminal", () => {
      const source = { ...stopGroup, ...cleanupGroup, message: "PRIVATE" };
      const read = readDesktopStreamFenceDiagnostic(
        source,
        authorizedUnknown,
        stopUnconfirmed,
        true,
      );
      expect(read).toEqual({ ...stopGroup, ...cleanupGroup });
      expect(Object.isFrozen(read)).toBe(true);
      // Without an acknowledged terminal, or beside another origin, the
      // cleanup keys are never read and the origin pair stays as before.
      for (const [base, acknowledged] of [
        [stopGroup, false],
        [stopGroup, undefined],
        [
          { ...group, desktop_stream_fence_origin: "owner_process_error" },
          true,
        ],
        [
          { ...group, desktop_stream_fence_origin: "cancel_wait_timeout" },
          true,
        ],
      ] as const) {
        let reads = 0;
        const counted = new Proxy(
          { ...base, ...cleanupGroup },
          {
            getOwnPropertyDescriptor(target, key) {
              if (typeof key === "string" && key in cleanupGroup) reads++;
              return Reflect.getOwnPropertyDescriptor(target, key);
            },
          },
        );
        expect(
          readDesktopStreamFenceDiagnostic(
            counted,
            authorizedUnknown,
            stopUnconfirmed,
            acknowledged,
          ),
        ).toEqual(base);
        expect(reads).toBe(0);
      }
    });

    it("drops only an invalid or hostile cleanup pair", () => {
      let gets = 0;
      const accessor = { ...stopGroup } as Record<string, unknown>;
      for (const key of Object.keys(cleanupGroup))
        Object.defineProperty(accessor, key, {
          enumerable: true,
          get() {
            gets++;
            return cleanupGroup[key as keyof typeof cleanupGroup];
          },
        });
      for (const source of [
        { ...stopGroup },
        {
          ...stopGroup,
          ...cleanupGroup,
          desktop_stream_fence_cleanup_version: 2,
        },
        {
          ...stopGroup,
          ...cleanupGroup,
          desktop_stream_fence_cleanup_version: "1",
        },
        {
          ...stopGroup,
          ...cleanupGroup,
          desktop_stream_fence_cleanup_failure: "PRIVATE",
        },
        { ...stopGroup, desktop_stream_fence_cleanup_version: 1 },
        Object.assign(Object.create(cleanupGroup), stopGroup),
        accessor,
        new Proxy(
          { ...stopGroup, ...cleanupGroup },
          {
            get: fail,
            getOwnPropertyDescriptor(target, key) {
              if (typeof key === "string" && key in cleanupGroup) fail();
              return Reflect.getOwnPropertyDescriptor(target, key);
            },
          },
        ),
      ])
        expect(
          readDesktopStreamFenceDiagnostic(
            source,
            authorizedUnknown,
            stopUnconfirmed,
            true,
          ),
        ).toEqual(stopGroup);
      expect(gets).toBe(0);
    });

    describe("owner timeout", () => {
      const timeout = { version: 1, origin: "owner_timeout" };
      const timeoutGroup = {
        desktop_stream_fence_version: 1,
        desktop_stream_fence_origin: "owner_timeout",
      };
      // Every explicit-stop-only sibling a native app could spoof beside it.
      const stopOnly = {
        streamFenceWindowsTaskkill: {
          version: 2,
          outcome: "nonzero_exit",
          exitCode: 128,
          rootReport: "requested_pid_not_found",
        },
        streamFenceStopRequestSource: { version: 1, source: "cancel_ipc" },
      };
      const stopOnlyGroups = {
        desktop_stream_fence_windows_taskkill_version: 1,
        desktop_stream_fence_windows_taskkill_outcome: "nonzero_exit",
        desktop_stream_fence_windows_taskkill_exit_code: 128,
        desktop_stream_fence_windows_taskkill_root_report_version: 1,
        desktop_stream_fence_windows_taskkill_root_report:
          "requested_pid_not_found",
        desktop_stream_fence_stop_request_source_version: 1,
        desktop_stream_fence_stop_request_source: "cancel_ipc",
      };

      it.each(failures)(
        "unwraps the exact message beside the timeout origin and its %s failure",
        (failure) => {
          const parsed = parseNativeStreamFenceRejection(
            sibling({ version: 1, failure }, timeout),
          );
          expect(parsed).toEqual({
            message: STOP_UNCONFIRMED,
            origin: "owner_timeout",
            cleanupFailure: failure,
          });
          expect(Object.isFrozen(parsed)).toBe(true);
          const diagnostic = desktopStreamFenceDiagnostic(
            authorizedUnknown,
            stopUnconfirmed,
            parsed!.origin,
            parsed!.cleanupFailure,
          );
          expect(diagnostic).toEqual({
            ...timeoutGroup,
            desktop_stream_fence_cleanup_version: 1,
            desktop_stream_fence_cleanup_failure: failure,
          });
          expect(Object.isFrozen(diagnostic)).toBe(true);
        },
      );

      it("keeps the origin alone from a native app without the timeout's leg", () => {
        const parsed = parseNativeStreamFenceRejection(rejection(timeout));
        expect(parsed).toEqual({
          message: STOP_UNCONFIRMED,
          origin: "owner_timeout",
        });
        expect(parsed).not.toHaveProperty("cleanupFailure");
        expect(
          desktopStreamFenceDiagnostic(
            authorizedUnknown,
            stopUnconfirmed,
            parsed!.origin,
            parsed!.cleanupFailure,
          ),
        ).toEqual(timeoutGroup);
      });

      it("keeps the exact message and timeout origin beside a malformed or hostile leg", () => {
        let gets = 0;
        const accessor = Object.defineProperty({ version: 1 }, "failure", {
          enumerable: true,
          get() {
            gets++;
            return "tree_unconfirmed";
          },
        });
        for (const cleanup of [
          { version: 1, failure: "PRIVATE" },
          { version: 2, failure: "tree_unconfirmed" },
          { version: 1, failure: "tree_unconfirmed", pid: 4242 },
          Object.create({ version: 1, failure: "tree_unconfirmed" }),
          accessor,
          new Proxy(
            { version: 1, failure: "tree_unconfirmed" },
            {
              getPrototypeOf: fail,
              ownKeys: fail,
              get: fail,
              getOwnPropertyDescriptor: fail,
            },
          ),
          "tree_unconfirmed",
          null,
        ])
          expect(
            parseNativeStreamFenceRejection(sibling(cleanup, timeout)),
          ).toEqual({ message: STOP_UNCONFIRMED, origin: "owner_timeout" });
        expect(gets).toBe(0);
        // A leg beside a malformed timeout origin is never read.
        const watchedLeg = watched({ version: 1, failure: "tree_unconfirmed" });
        expect(
          parseNativeStreamFenceRejection(
            sibling(watchedLeg.proxy, { version: 2, origin: "owner_timeout" }),
          ),
        ).toEqual({ message: STOP_UNCONFIRMED, origin: null });
        expect(watchedLeg.reads.count).toBe(0);
      });

      it("drops a leg whose read changes the validated timeout origin", () => {
        const mutations: [string, (error: Record<string, unknown>) => void][] =
          [
            [
              "origin",
              (error) =>
                Object.assign(error.streamFence as object, {
                  origin: "owner_process_error",
                }),
            ],
            [
              "version",
              (error) =>
                Object.assign(error.streamFence as object, { version: 2 }),
            ],
            [
              "replaced fence",
              (error) => {
                error.streamFence = {
                  version: 1,
                  origin: "owner_stop_requested",
                };
              },
            ],
          ];
        for (const [name, mutate] of mutations) {
          const error: Record<string, unknown> = sibling(null, { ...timeout });
          error.streamFenceCleanup = new Proxy(
            { version: 1, failure: "tree_unconfirmed" },
            {
              getOwnPropertyDescriptor(target, key) {
                mutate(error);
                return Reflect.getOwnPropertyDescriptor(target, key);
              },
            },
          );
          expect([name, parseNativeStreamFenceRejection(error)]).toEqual([
            name,
            { message: STOP_UNCONFIRMED, origin: "owner_timeout" },
          ]);
        }
        // A stable proxy leg is still joined.
        expect(
          parseNativeStreamFenceRejection(
            sibling(
              new Proxy({ version: 1, failure: "tree_unconfirmed" }, {}),
              timeout,
            ),
          ),
        ).toEqual({
          message: STOP_UNCONFIRMED,
          origin: "owner_timeout",
          cleanupFailure: "tree_unconfirmed",
        });
      });

      const timeoutTree = {
        message: STOP_UNCONFIRMED,
        origin: "owner_timeout",
        cleanupFailure: "tree_unconfirmed",
      };
      const notFoundReceipt = {
        outcome: "nonzero_exit",
        exitCode: 128,
        rootReport: "requested_pid_not_found",
      };
      // The timeout's own taskkill and root report groups, never a source.
      const timeoutTaskkillGroups = {
        desktop_stream_fence_windows_taskkill_version: 1,
        desktop_stream_fence_windows_taskkill_outcome: "nonzero_exit",
        desktop_stream_fence_windows_taskkill_exit_code: 128,
        desktop_stream_fence_windows_taskkill_root_report_version: 1,
        desktop_stream_fence_windows_taskkill_root_report:
          "requested_pid_not_found",
      };

      it("joins its own taskkill receipt only beside its tree_unconfirmed leg, never a stop source", () => {
        for (const failure of failures) {
          const taskkill = watched({ ...stopOnly.streamFenceWindowsTaskkill });
          const source = watched({ ...stopOnly.streamFenceStopRequestSource });
          const phase = watched({ version: 1, phase: "owner_cleanup" });
          const parsed = parseNativeStreamFenceRejection({
            ...sibling({ version: 1, failure }, timeout),
            streamFenceWindowsTaskkill: taskkill.proxy,
            // Spoofed explicit-stop and cancellation-wait siblings.
            streamFenceStopRequestSource: source.proxy,
            streamFenceCancelWaitOwnerPhase: phase.proxy,
          });
          const tree = failure === "tree_unconfirmed";
          expect([failure, parsed]).toEqual([
            failure,
            {
              ...timeoutTree,
              cleanupFailure: failure,
              ...(tree && { windowsTaskkill: notFoundReceipt }),
            },
          ]);
          expect(Object.isFrozen(parsed)).toBe(true);
          // Another leg never reads the receipt; no timeout reads a source
          // or phase.
          expect([failure, source.reads.count, phase.reads.count]).toEqual([
            failure,
            0,
            0,
          ]);
          if (!tree)
            expect([failure, taskkill.reads.count]).toEqual([failure, 0]);
          // The group admits the same, even when a source is offered directly.
          const diagnostic = desktopStreamFenceDiagnostic(
            authorizedUnknown,
            stopUnconfirmed,
            "owner_timeout",
            failure,
            notFoundReceipt,
            "owner_cleanup",
            "cancel_ipc",
          );
          expect([failure, diagnostic]).toEqual([
            failure,
            {
              ...timeoutGroup,
              ...cleanupGroup,
              desktop_stream_fence_cleanup_failure: failure,
              ...(tree && timeoutTaskkillGroups),
            },
          ]);
        }
        // Every finite receipt a timeout's taskkill can report.
        for (const [receipt, parsedReceipt] of [
          [
            {
              ...stopOnly.streamFenceWindowsTaskkill,
              rootReport: "unclassified",
            },
            { ...notFoundReceipt, rootReport: "unclassified" },
          ],
          [
            { version: 1, outcome: "nonzero_exit", exitCode: 128 },
            { outcome: "nonzero_exit", exitCode: 128 },
          ],
          [
            { version: 1, outcome: "nonzero_exit" },
            { outcome: "nonzero_exit" },
          ],
          [
            { version: 1, outcome: "output_error" },
            { outcome: "output_error" },
          ],
        ])
          expect(
            parseNativeStreamFenceRejection({
              ...sibling({ version: 1, failure: "tree_unconfirmed" }, timeout),
              streamFenceWindowsTaskkill: receipt,
            }),
          ).toEqual({ ...timeoutTree, windowsTaskkill: parsedReceipt });
        // An explicit stop's same receipts are unchanged.
        expect(
          parseNativeStreamFenceRejection({
            ...sibling({ version: 1, failure: "tree_unconfirmed" }),
            ...stopOnly,
          }),
        ).toEqual({
          message: STOP_UNCONFIRMED,
          origin: "owner_stop_requested",
          cleanupFailure: "tree_unconfirmed",
          windowsTaskkill: {
            outcome: "nonzero_exit",
            exitCode: 128,
            rootReport: "requested_pid_not_found",
          },
          stopRequestSource: "cancel_ipc",
        });
      });

      it("drops only a malformed or hostile taskkill receipt beside its leg", () => {
        let gets = 0;
        const accessor = Object.defineProperty(
          { version: 2, outcome: "nonzero_exit", rootReport: "unclassified" },
          "exitCode",
          {
            enumerable: true,
            get() {
              gets++;
              return 128;
            },
          },
        );
        for (const receipt of [
          { ...stopOnly.streamFenceWindowsTaskkill, exitCode: 255 },
          { ...stopOnly.streamFenceWindowsTaskkill, version: 3 },
          { ...stopOnly.streamFenceWindowsTaskkill, pid: 4242 },
          { ...stopOnly.streamFenceWindowsTaskkill, stderr: "PRIVATE" },
          { version: 1, outcome: "output_error", exitCode: 1 },
          { version: 1, outcome: "nonzero_exit", exitCode: 0 },
          { version: 1, outcome: "PRIVATE" },
          Object.create(stopOnly.streamFenceWindowsTaskkill),
          accessor,
          new Proxy(stopOnly.streamFenceWindowsTaskkill, {
            getPrototypeOf: fail,
            ownKeys: fail,
            get: fail,
            getOwnPropertyDescriptor: fail,
          }),
          "requested_pid_not_found",
          null,
        ])
          expect(
            parseNativeStreamFenceRejection({
              ...sibling({ version: 1, failure: "tree_unconfirmed" }, timeout),
              streamFenceWindowsTaskkill: receipt,
            }),
          ).toEqual(timeoutTree);
        expect(gets).toBe(0);
      });

      it("drops a receipt whose read changes the validated timeout pairs", () => {
        const mutations: [string, (error: Record<string, unknown>) => void][] =
          [
            [
              "origin",
              (error) =>
                Object.assign(error.streamFence as object, {
                  origin: "owner_stop_requested",
                }),
            ],
            [
              "version",
              (error) =>
                Object.assign(error.streamFence as object, { version: 2 }),
            ],
            [
              "replaced fence",
              (error) => {
                error.streamFence = {
                  version: 1,
                  origin: "owner_process_error",
                };
              },
            ],
            [
              "cleanup",
              (error) =>
                Object.assign(error.streamFenceCleanup as object, {
                  failure: "tree_and_leader_wait_timed_out",
                }),
            ],
            [
              "replaced cleanup",
              (error) => {
                error.streamFenceCleanup = {
                  version: 2,
                  failure: "tree_unconfirmed",
                };
              },
            ],
          ];
        for (const [name, mutate] of mutations) {
          const error: Record<string, unknown> = sibling(
            { version: 1, failure: "tree_unconfirmed" },
            { ...timeout },
          );
          error.streamFenceWindowsTaskkill = new Proxy(
            { ...stopOnly.streamFenceWindowsTaskkill },
            {
              getOwnPropertyDescriptor(target, key) {
                mutate(error);
                return Reflect.getOwnPropertyDescriptor(target, key);
              },
            },
          );
          // Only the receipt drops; the pairs validated before it remain.
          expect([name, parseNativeStreamFenceRejection(error)]).toEqual([
            name,
            timeoutTree,
          ]);
        }
        // A stable proxy receipt is still joined.
        expect(
          parseNativeStreamFenceRejection({
            ...sibling({ version: 1, failure: "tree_unconfirmed" }, timeout),
            streamFenceWindowsTaskkill: new Proxy(
              { ...stopOnly.streamFenceWindowsTaskkill },
              {},
            ),
          }),
        ).toEqual({ ...timeoutTree, windowsTaskkill: notFoundReceipt });
      });

      it("drops a receipt when the final fence read changes the cleanup", () => {
        // [case, cleanup a fence trap writes once the receipt was read, parsed]
        for (const [name, written, parsed] of [
          [
            "changed",
            { version: 1, failure: "leader_wait_failed" },
            timeoutTree,
          ],
          [
            "stable",
            { version: 1, failure: "tree_unconfirmed" },
            { ...timeoutTree, windowsTaskkill: notFoundReceipt },
          ],
        ] as const) {
          let armed = false;
          const error: Record<string, unknown> = sibling(
            { version: 1, failure: "tree_unconfirmed" },
            new Proxy(
              { ...timeout },
              {
                getOwnPropertyDescriptor(target, key) {
                  if (armed) error.streamFenceCleanup = { ...written };
                  return Reflect.getOwnPropertyDescriptor(target, key);
                },
              },
            ),
          );
          error.streamFenceWindowsTaskkill = new Proxy(
            { ...stopOnly.streamFenceWindowsTaskkill },
            {
              getOwnPropertyDescriptor(target, key) {
                armed = true;
                return Reflect.getOwnPropertyDescriptor(target, key);
              },
            },
          );
          expect([name, parseNativeStreamFenceRejection(error)]).toEqual([
            name,
            parsed,
          ]);
        }
      });

      it("reads the leg only beside a validated timeout origin on an acknowledged terminal", () => {
        const read = readDesktopStreamFenceDiagnostic(
          { ...timeoutGroup, ...cleanupGroup, message: "PRIVATE" },
          authorizedUnknown,
          stopUnconfirmed,
          true,
        );
        expect(read).toEqual({ ...timeoutGroup, ...cleanupGroup });
        expect(Object.isFrozen(read)).toBe(true);
        // Without an acknowledged terminal, or a valid origin, nothing beyond
        // the validated origin is read.
        for (const [base, acknowledged, kept] of [
          [timeoutGroup, false, timeoutGroup],
          [timeoutGroup, undefined, timeoutGroup],
          [{ ...timeoutGroup, desktop_stream_fence_version: 2 }, true, null],
        ] as const) {
          let reads = 0;
          const counted = new Proxy(
            { ...base, ...cleanupGroup },
            {
              getOwnPropertyDescriptor(target, key) {
                if (typeof key === "string" && key in cleanupGroup) reads++;
                return Reflect.getOwnPropertyDescriptor(target, key);
              },
            },
          );
          expect(
            readDesktopStreamFenceDiagnostic(
              counted,
              authorizedUnknown,
              stopUnconfirmed,
              acknowledged,
            ),
          ).toEqual(kept);
          expect(reads).toBe(0);
        }
        // Outside the authorized lifecycle_stop_unconfirmed gate, nothing.
        expect(
          readDesktopStreamFenceDiagnostic(
            { ...timeoutGroup, ...cleanupGroup },
            authorizedUnknown,
            desktopInvocationUnknownDiagnostic(
              authorizedUnknown,
              "lifecycle_page_replaced",
            ),
            true,
          ),
        ).toBeNull();
      });

      it("keeps its own taskkill groups only beside its tree_unconfirmed pair, never a spoofed source", () => {
        const sourceKeys = [
          "desktop_stream_fence_stop_request_source_version",
          "desktop_stream_fence_stop_request_source",
        ];
        for (const failure of failures) {
          const reads = { taskkill: 0, source: 0 };
          const counted = new Proxy(
            {
              ...timeoutGroup,
              ...cleanupGroup,
              desktop_stream_fence_cleanup_failure: failure,
              ...stopOnlyGroups,
              desktop_stream_fence_cancel_wait_owner_phase_version: 1,
              desktop_stream_fence_cancel_wait_owner_phase: "owner_cleanup",
              message: "PRIVATE",
            },
            {
              getOwnPropertyDescriptor(target, key) {
                if (typeof key === "string" && sourceKeys.includes(key))
                  reads.source++;
                else if (
                  typeof key === "string" &&
                  key in timeoutTaskkillGroups
                )
                  reads.taskkill++;
                return Reflect.getOwnPropertyDescriptor(target, key);
              },
            },
          );
          const tree = failure === "tree_unconfirmed";
          const read = readDesktopStreamFenceDiagnostic(
            counted,
            authorizedUnknown,
            stopUnconfirmed,
            true,
          );
          expect([failure, read]).toEqual([
            failure,
            {
              ...timeoutGroup,
              ...cleanupGroup,
              desktop_stream_fence_cleanup_failure: failure,
              ...(tree && timeoutTaskkillGroups),
            },
          ]);
          expect(Object.isFrozen(read)).toBe(true);
          // Another leg never reads the taskkill keys; no timeout reads a
          // source.
          expect([failure, reads.source]).toEqual([failure, 0]);
          if (!tree) expect([failure, reads.taskkill]).toEqual([failure, 0]);
        }
        // Every finite group a timeout's taskkill can report.
        for (const groups of [
          {
            ...timeoutTaskkillGroups,
            desktop_stream_fence_windows_taskkill_root_report: "unclassified",
          },
          {
            desktop_stream_fence_windows_taskkill_version: 1,
            desktop_stream_fence_windows_taskkill_outcome: "nonzero_exit",
            desktop_stream_fence_windows_taskkill_exit_code: 128,
          },
          {
            desktop_stream_fence_windows_taskkill_version: 1,
            desktop_stream_fence_windows_taskkill_outcome: "nonzero_exit",
          },
          {
            desktop_stream_fence_windows_taskkill_version: 1,
            desktop_stream_fence_windows_taskkill_outcome: "output_error",
          },
        ])
          expect(
            readDesktopStreamFenceDiagnostic(
              { ...timeoutGroup, ...cleanupGroup, ...groups },
              authorizedUnknown,
              stopUnconfirmed,
              true,
            ),
          ).toEqual({ ...timeoutGroup, ...cleanupGroup, ...groups });
        // An invalid group, or root report, drops alone.
        for (const [carried, kept] of [
          [
            {
              ...timeoutTaskkillGroups,
              desktop_stream_fence_windows_taskkill_version: 2,
            },
            {},
          ],
          [
            {
              ...timeoutTaskkillGroups,
              desktop_stream_fence_windows_taskkill_outcome: "output_error",
            },
            {},
          ],
          [
            {
              ...timeoutTaskkillGroups,
              desktop_stream_fence_windows_taskkill_exit_code: 255,
            },
            {
              desktop_stream_fence_windows_taskkill_version: 1,
              desktop_stream_fence_windows_taskkill_outcome: "nonzero_exit",
              desktop_stream_fence_windows_taskkill_exit_code: 255,
            },
          ],
        ] as const)
          expect(
            readDesktopStreamFenceDiagnostic(
              { ...timeoutGroup, ...cleanupGroup, ...carried },
              authorizedUnknown,
              stopUnconfirmed,
              true,
            ),
          ).toEqual({ ...timeoutGroup, ...cleanupGroup, ...kept });
        // An explicit stop's same groups are still kept.
        expect(
          readDesktopStreamFenceDiagnostic(
            { ...stopGroup, ...cleanupGroup, ...stopOnlyGroups },
            authorizedUnknown,
            stopUnconfirmed,
            true,
          ),
        ).toEqual({ ...stopGroup, ...cleanupGroup, ...stopOnlyGroups });
      });

      it("drops only an invalid or hostile leg pair", () => {
        let gets = 0;
        const accessor = { ...timeoutGroup } as Record<string, unknown>;
        for (const key of Object.keys(cleanupGroup))
          Object.defineProperty(accessor, key, {
            enumerable: true,
            get() {
              gets++;
              return cleanupGroup[key as keyof typeof cleanupGroup];
            },
          });
        for (const source of [
          {
            ...timeoutGroup,
            ...cleanupGroup,
            desktop_stream_fence_cleanup_version: 2,
          },
          {
            ...timeoutGroup,
            ...cleanupGroup,
            desktop_stream_fence_cleanup_failure: "PRIVATE",
          },
          Object.assign(Object.create(cleanupGroup), timeoutGroup),
          accessor,
          new Proxy(
            { ...timeoutGroup, ...cleanupGroup },
            {
              get: fail,
              getOwnPropertyDescriptor(target, key) {
                if (typeof key === "string" && key in cleanupGroup) fail();
                return Reflect.getOwnPropertyDescriptor(target, key);
              },
            },
          ),
        ])
          expect(
            readDesktopStreamFenceDiagnostic(
              source,
              authorizedUnknown,
              stopUnconfirmed,
              true,
            ),
          ).toEqual(timeoutGroup);
        expect(gets).toBe(0);
      });

      it("drops a leg pair whose read changes the validated timeout pair", () => {
        const read = (mutation: Record<string, unknown>) =>
          readDesktopStreamFenceDiagnostic(
            new Proxy<Record<string, unknown>>(
              { ...timeoutGroup, ...cleanupGroup },
              {
                getOwnPropertyDescriptor(target, key) {
                  if (typeof key === "string" && key in cleanupGroup)
                    Object.assign(target, mutation);
                  return Reflect.getOwnPropertyDescriptor(target, key);
                },
              },
            ),
            authorizedUnknown,
            stopUnconfirmed,
            true,
          );
        for (const mutation of [
          { desktop_stream_fence_origin: "owner_process_error" },
          { desktop_stream_fence_origin: "owner_stop_requested" },
          { desktop_stream_fence_version: 2 },
        ])
          expect([mutation, read(mutation)]).toEqual([mutation, timeoutGroup]);
        // A stable reading keeps the complete pair.
        expect(read({})).toEqual({ ...timeoutGroup, ...cleanupGroup });
      });

      it("drops a taskkill or root report group whose read changes the validated timeout pairs", () => {
        const exit = "desktop_stream_fence_windows_taskkill_exit_code";
        const root = "desktop_stream_fence_windows_taskkill_root_report";
        // Mutate the source once its `trigger` key is read.
        const read = (trigger: string, mutation: Record<string, unknown>) =>
          readDesktopStreamFenceDiagnostic(
            new Proxy<Record<string, unknown>>(
              { ...timeoutGroup, ...cleanupGroup, ...timeoutTaskkillGroups },
              {
                getOwnPropertyDescriptor(target, key) {
                  if (key === trigger) Object.assign(target, mutation);
                  return Reflect.getOwnPropertyDescriptor(target, key);
                },
              },
            ),
            authorizedUnknown,
            stopUnconfirmed,
            true,
          );
        const taskkillOnly = {
          desktop_stream_fence_windows_taskkill_version: 1,
          desktop_stream_fence_windows_taskkill_outcome: "nonzero_exit",
          desktop_stream_fence_windows_taskkill_exit_code: 128,
        };
        const pairs = { ...timeoutGroup, ...cleanupGroup };
        for (const mutation of [
          { desktop_stream_fence_origin: "owner_stop_requested" },
          { desktop_stream_fence_version: 2 },
          { desktop_stream_fence_cleanup_failure: "leader_wait_failed" },
          { desktop_stream_fence_cleanup_version: 2 },
        ]) {
          // While reading the taskkill group: only that group drops.
          expect([mutation, read(exit, mutation)]).toEqual([mutation, pairs]);
          // While reading the root report: only that pair drops.
          expect([mutation, read(root, mutation)]).toEqual([
            mutation,
            { ...pairs, ...taskkillOnly },
          ]);
        }
        // A stable reading keeps every group.
        expect(read(root, {})).toEqual({ ...pairs, ...timeoutTaskkillGroups });
      });

      it("drops a codeless group when the final check's cleanup or origin read changes the other", () => {
        const outputError = {
          desktop_stream_fence_windows_taskkill_version: 1,
          desktop_stream_fence_windows_taskkill_outcome: "output_error",
        };
        const pairs = { ...timeoutGroup, ...cleanupGroup };
        // [case, pair whose read writes, what it writes, kept], each trap
        // armed only once the group was read.
        for (const [name, trigger, written, kept] of [
          [
            "stable",
            { ...timeoutGroup, ...cleanupGroup },
            pairs,
            { ...pairs, ...outputError },
          ],
          [
            "cleanup read changes the origin",
            cleanupGroup,
            { desktop_stream_fence_origin: "owner_stop_requested" },
            pairs,
          ],
          [
            "origin read changes the cleanup",
            timeoutGroup,
            { desktop_stream_fence_cleanup_failure: "leader_wait_failed" },
            pairs,
          ],
        ] as const) {
          let armed = false;
          const source = new Proxy<Record<string, unknown>>(
            { ...pairs, ...outputError },
            {
              getOwnPropertyDescriptor(target, key) {
                if (key === "desktop_stream_fence_windows_taskkill_outcome")
                  armed = true;
                else if (armed && typeof key === "string" && key in trigger)
                  Object.assign(target, written);
                return Reflect.getOwnPropertyDescriptor(target, key);
              },
            },
          );
          expect([
            name,
            readDesktopStreamFenceDiagnostic(
              source,
              authorizedUnknown,
              stopUnconfirmed,
              true,
            ),
          ]).toEqual([name, kept]);
        }
      });
    });

    describe("Windows taskkill receipt", () => {
      const treeCleanup = { version: 1, failure: "tree_unconfirmed" };
      const withTaskkill = (
        streamFenceWindowsTaskkill: unknown,
        streamFenceCleanup: unknown = treeCleanup,
      ) => ({
        ...sibling(streamFenceCleanup),
        streamFenceWindowsTaskkill,
      });
      const treeParsed = {
        message: STOP_UNCONFIRMED,
        origin: "owner_stop_requested",
        cleanupFailure: "tree_unconfirmed",
      };
      const taskkillGroup = {
        desktop_stream_fence_windows_taskkill_version: 1,
        desktop_stream_fence_windows_taskkill_outcome: "nonzero_exit",
        desktop_stream_fence_windows_taskkill_exit_code: 128,
      };

      // [native receipt, parsed receipt, analytics group]
      it.each<[unknown, unknown, Record<string, unknown>]>([
        [
          { version: 1, outcome: "nonzero_exit", exitCode: 128 },
          { outcome: "nonzero_exit", exitCode: 128 },
          taskkillGroup,
        ],
        [
          { version: 1, outcome: "nonzero_exit", exitCode: -2147483648 },
          { outcome: "nonzero_exit", exitCode: -2147483648 },
          {
            ...taskkillGroup,
            desktop_stream_fence_windows_taskkill_exit_code: -2147483648,
          },
        ],
        [
          { version: 1, outcome: "nonzero_exit", exitCode: 2147483647 },
          { outcome: "nonzero_exit", exitCode: 2147483647 },
          {
            ...taskkillGroup,
            desktop_stream_fence_windows_taskkill_exit_code: 2147483647,
          },
        ],
        [
          { version: 1, outcome: "nonzero_exit" },
          { outcome: "nonzero_exit" },
          {
            desktop_stream_fence_windows_taskkill_version: 1,
            desktop_stream_fence_windows_taskkill_outcome: "nonzero_exit",
          },
        ],
        [
          { version: 1, outcome: "output_error" },
          { outcome: "output_error" },
          {
            desktop_stream_fence_windows_taskkill_version: 1,
            desktop_stream_fence_windows_taskkill_outcome: "output_error",
          },
        ],
      ])(
        "joins %j only to a tree_unconfirmed stop",
        (receipt, windowsTaskkill, expected) => {
          const parsed = parseNativeStreamFenceRejection(withTaskkill(receipt));
          expect(parsed).toEqual({ ...treeParsed, windowsTaskkill });
          expect(Object.isFrozen(parsed!.windowsTaskkill)).toBe(true);
          const diagnostic = desktopStreamFenceDiagnostic(
            authorizedUnknown,
            stopUnconfirmed,
            parsed!.origin,
            parsed!.cleanupFailure,
            parsed!.windowsTaskkill,
          );
          expect(diagnostic).toEqual({
            ...stopGroup,
            ...cleanupGroup,
            ...expected,
          });
          expect(Object.isFrozen(diagnostic)).toBe(true);
          // Another cleanup failure never admits the group.
          expect(
            desktopStreamFenceDiagnostic(
              authorizedUnknown,
              stopUnconfirmed,
              "owner_stop_requested",
              "tree_and_leader_wait_failed",
              parsed!.windowsTaskkill,
            ),
          ).toEqual({
            ...stopGroup,
            desktop_stream_fence_cleanup_version: 1,
            desktop_stream_fence_cleanup_failure: "tree_and_leader_wait_failed",
          });
        },
      );

      const ok = { version: 1, outcome: "nonzero_exit", exitCode: 1 };
      it.each<[string, () => unknown]>([
        ["a zero code", () => ({ ...ok, exitCode: 0 })],
        ["a negative zero code", () => ({ ...ok, exitCode: -0 })],
        ["a fractional code", () => ({ ...ok, exitCode: 1.5 })],
        ["a code above i32", () => ({ ...ok, exitCode: 2147483648 })],
        ["a code below i32", () => ({ ...ok, exitCode: -2147483649 })],
        ["a string code", () => ({ ...ok, exitCode: "1" })],
        ["a NaN code", () => ({ ...ok, exitCode: Number.NaN })],
        ["a null code", () => ({ ...ok, exitCode: null })],
        [
          "a code beside output_error",
          () => ({ ...ok, outcome: "output_error" }),
        ],
        ["an unlisted outcome", () => ({ version: 1, outcome: "PRIVATE" })],
        ["an unsupported version", () => ({ ...ok, version: 2 })],
        ["a missing version", () => ({ outcome: "output_error" })],
        ["an extra field", () => ({ ...ok, pid: 4242 })],
        ["an extra symbol", () => ({ ...ok, [Symbol("x")]: 1 })],
        ["an inherited receipt", () => Object.create(ok)],
        [
          "a throwing proxy",
          () =>
            new Proxy(ok, {
              getPrototypeOf: fail,
              ownKeys: fail,
              get: fail,
              getOwnPropertyDescriptor: fail,
            }),
        ],
        ["a string", () => "nonzero_exit"],
        ["null", () => null],
      ])(
        "keeps the exact message, origin and cleanup beside %s",
        (_case, receipt) => {
          const parsed = parseNativeStreamFenceRejection(
            withTaskkill(receipt()),
          );
          expect(parsed).toEqual(treeParsed);
          expect(parsed).not.toHaveProperty("windowsTaskkill");
        },
      );

      it("never runs a code getter, even one returning a valid status", () => {
        let gets = 0;
        const receipt = Object.defineProperty(
          { version: 1, outcome: "nonzero_exit" },
          "exitCode",
          {
            enumerable: true,
            get() {
              gets++;
              return 1;
            },
          },
        );
        const parsed = parseNativeStreamFenceRejection(withTaskkill(receipt));
        expect(parsed).toEqual(treeParsed);
        expect(parsed).not.toHaveProperty("windowsTaskkill");
        expect(gets).toBe(0);
      });

      it("never reads a receipt beside another cleanup failure or without one", () => {
        const receipt = watched({ ...ok });
        expect(
          parseNativeStreamFenceRejection(
            withTaskkill(receipt.proxy, {
              version: 1,
              failure: "leader_wait_failed",
            }),
          ),
        ).toEqual({ ...treeParsed, cleanupFailure: "leader_wait_failed" });
        expect(
          parseNativeStreamFenceRejection(
            withTaskkill(receipt.proxy, { version: 2, failure: "PRIVATE" }),
          ),
        ).toEqual({
          message: STOP_UNCONFIRMED,
          origin: "owner_stop_requested",
        });
        expect(receipt.reads.count).toBe(0);
        // An unnegotiated shape is never unwrapped at all.
        expect(
          parseNativeStreamFenceRejection({
            ...rejection(stop),
            streamFenceWindowsTaskkill: ok,
          }),
        ).toBeNull();
        expect(
          parseNativeStreamFenceRejection({ ...withTaskkill(ok), pid: 4242 }),
        ).toBeNull();
      });

      it("reads the group only beside a tree_unconfirmed pair on an acknowledged terminal", () => {
        const source = {
          ...stopGroup,
          ...cleanupGroup,
          ...taskkillGroup,
          message: "PRIVATE",
        };
        const read = readDesktopStreamFenceDiagnostic(
          source,
          authorizedUnknown,
          stopUnconfirmed,
          true,
        );
        expect(read).toEqual({
          ...stopGroup,
          ...cleanupGroup,
          ...taskkillGroup,
        });
        expect(Object.isFrozen(read)).toBe(true);
        // Otherwise no taskkill key is read and the prior pairs stay as before.
        const otherCleanup = {
          ...stopGroup,
          desktop_stream_fence_cleanup_version: 1,
          desktop_stream_fence_cleanup_failure: "leader_wait_failed",
        };
        for (const [base, acknowledged] of [
          [otherCleanup, true],
          [stopGroup, false],
          [group, true],
        ] as const) {
          let reads = 0;
          const counted = new Proxy(
            { ...base, ...taskkillGroup },
            {
              getOwnPropertyDescriptor(target, key) {
                if (typeof key === "string" && key in taskkillGroup) reads++;
                return Reflect.getOwnPropertyDescriptor(target, key);
              },
            },
          );
          expect(
            readDesktopStreamFenceDiagnostic(
              counted,
              authorizedUnknown,
              stopUnconfirmed,
              acknowledged,
            ),
          ).toEqual(base);
          expect(reads).toBe(0);
        }
      });

      it("drops only an invalid or hostile taskkill group", () => {
        const pairs = { ...stopGroup, ...cleanupGroup };
        const outputError = {
          desktop_stream_fence_windows_taskkill_version: 1,
          desktop_stream_fence_windows_taskkill_outcome: "output_error",
        };
        let gets = 0;
        const accessor = Object.defineProperty(
          { ...pairs, ...taskkillGroup },
          "desktop_stream_fence_windows_taskkill_exit_code",
          {
            enumerable: true,
            get() {
              gets++;
              return 128;
            },
          },
        );
        const code = (value: unknown) => ({
          desktop_stream_fence_windows_taskkill_exit_code: value,
        });
        for (const source of [
          { ...pairs, ...outputError, ...code(1) },
          { ...pairs, ...taskkillGroup, ...code(0) },
          { ...pairs, ...taskkillGroup, ...code("128") },
          { ...pairs, ...taskkillGroup, ...code(undefined) },
          {
            ...pairs,
            ...taskkillGroup,
            desktop_stream_fence_windows_taskkill_version: 2,
          },
          {
            ...pairs,
            ...taskkillGroup,
            desktop_stream_fence_windows_taskkill_outcome: "PRIVATE",
          },
          { ...pairs, ...code(128) },
          accessor,
          new Proxy(
            { ...pairs, ...taskkillGroup },
            {
              getOwnPropertyDescriptor(target, key) {
                if (typeof key === "string" && key in taskkillGroup) fail();
                return Reflect.getOwnPropertyDescriptor(target, key);
              },
            },
          ),
        ])
          expect(
            readDesktopStreamFenceDiagnostic(
              source,
              authorizedUnknown,
              stopUnconfirmed,
              true,
            ),
          ).toEqual(pairs);
        expect(gets).toBe(0);
      });

      describe("root report", () => {
        const notFound = {
          version: 2,
          outcome: "nonzero_exit",
          exitCode: 128,
          rootReport: "requested_pid_not_found",
        };
        const rootPair = (report: string) => ({
          desktop_stream_fence_windows_taskkill_root_report_version: 1,
          desktop_stream_fence_windows_taskkill_root_report: report,
        });
        const code = (exitCode: number) => ({
          ...taskkillGroup,
          desktop_stream_fence_windows_taskkill_exit_code: exitCode,
        });

        // [native v2 receipt, parsed receipt, analytics groups]
        it.each<[unknown, unknown, Record<string, unknown>]>([
          [
            notFound,
            {
              outcome: "nonzero_exit",
              exitCode: 128,
              rootReport: "requested_pid_not_found",
            },
            { ...code(128), ...rootPair("requested_pid_not_found") },
          ],
          [
            { ...notFound, rootReport: "unclassified" },
            {
              outcome: "nonzero_exit",
              exitCode: 128,
              rootReport: "unclassified",
            },
            { ...code(128), ...rootPair("unclassified") },
          ],
          [
            { ...notFound, exitCode: 255, rootReport: "unclassified" },
            {
              outcome: "nonzero_exit",
              exitCode: 255,
              rootReport: "unclassified",
            },
            { ...code(255), ...rootPair("unclassified") },
          ],
        ])(
          "joins the v2 receipt %j beside the unchanged v1 group",
          (receipt, windowsTaskkill, expected) => {
            const parsed = parseNativeStreamFenceRejection(
              withTaskkill(receipt),
            );
            expect(parsed).toEqual({ ...treeParsed, windowsTaskkill });
            expect(Object.isFrozen(parsed!.windowsTaskkill)).toBe(true);
            const diagnostic = desktopStreamFenceDiagnostic(
              authorizedUnknown,
              stopUnconfirmed,
              parsed!.origin,
              parsed!.cleanupFailure,
              parsed!.windowsTaskkill,
            );
            expect(diagnostic).toEqual({
              ...stopGroup,
              ...cleanupGroup,
              ...expected,
            });
            // The property-bag reader keeps exactly the same groups.
            expect(
              readDesktopStreamFenceDiagnostic(
                { ...diagnostic, message: "PRIVATE" },
                authorizedUnknown,
                stopUnconfirmed,
                true,
              ),
            ).toEqual(diagnostic);
          },
        );

        it("keeps accepting an older native app's exact v1 receipt without a root report", () => {
          const parsed = parseNativeStreamFenceRejection(
            withTaskkill({
              version: 1,
              outcome: "nonzero_exit",
              exitCode: 128,
            }),
          );
          expect(parsed?.windowsTaskkill).toEqual({
            outcome: "nonzero_exit",
            exitCode: 128,
          });
          expect(
            desktopStreamFenceDiagnostic(
              authorizedUnknown,
              stopUnconfirmed,
              parsed!.origin,
              parsed!.cleanupFailure,
              parsed!.windowsTaskkill,
            ),
          ).toEqual({ ...stopGroup, ...cleanupGroup, ...taskkillGroup });
        });

        it.each<[string, () => unknown]>([
          ["not found beside exit 255", () => ({ ...notFound, exitCode: 255 })],
          ["not found beside exit 1", () => ({ ...notFound, exitCode: 1 })],
          [
            "not found beside a negative code",
            () => ({ ...notFound, exitCode: -128 }),
          ],
          [
            "an unlisted report",
            () => ({ ...notFound, rootReport: "PRIVATE" }),
          ],
          [
            "a raw taskkill line",
            () => ({
              ...notFound,
              rootReport: 'ERROR: The process "4242" not found.',
            }),
          ],
          ["a null report", () => ({ ...notFound, rootReport: null })],
          ["a boolean report", () => ({ ...notFound, rootReport: true })],
          ["a v1 receipt with a report", () => ({ ...notFound, version: 1 })],
          ["a v3 receipt", () => ({ ...notFound, version: 3 })],
          [
            "a v2 receipt without a report",
            () => ({ version: 2, outcome: "nonzero_exit", exitCode: 128 }),
          ],
          [
            "a v2 receipt without a code",
            () => ({
              version: 2,
              outcome: "nonzero_exit",
              rootReport: "unclassified",
            }),
          ],
          [
            "a v2 output_error",
            () => ({ ...notFound, outcome: "output_error" }),
          ],
          ["a v2 zero code", () => ({ ...notFound, exitCode: 0 })],
          ["a v2 string code", () => ({ ...notFound, exitCode: "128" })],
          ["an extra pid", () => ({ ...notFound, pid: 4242 })],
          ["an extra stderr", () => ({ ...notFound, stderr: "PRIVATE" })],
          [
            "an accessor report",
            () =>
              Object.defineProperty(
                { version: 2, outcome: "nonzero_exit", exitCode: 128 },
                "rootReport",
                { enumerable: true, get: fail },
              ),
          ],
          ["an inherited v2 receipt", () => Object.create(notFound)],
        ])("drops only the taskkill receipt for %s", (_case, receipt) => {
          const parsed = parseNativeStreamFenceRejection(
            withTaskkill(receipt()),
          );
          expect(parsed).toEqual(treeParsed);
          expect(parsed).not.toHaveProperty("windowsTaskkill");
        });

        it("never classifies an unchecked report beside another code or outcome", () => {
          const build = (windowsTaskkill: Record<string, unknown>) =>
            desktopStreamFenceDiagnostic(
              authorizedUnknown,
              stopUnconfirmed,
              "owner_stop_requested",
              "tree_unconfirmed",
              windowsTaskkill as never,
            );
          // A positive report beside another code drops alone; 255 is never
          // read as the tree's state.
          expect(
            build({
              outcome: "nonzero_exit",
              exitCode: 255,
              rootReport: "requested_pid_not_found",
            }),
          ).toEqual({ ...stopGroup, ...cleanupGroup, ...code(255) });
          expect(
            build({
              outcome: "nonzero_exit",
              exitCode: 128,
              rootReport: "PRIVATE",
            }),
          ).toEqual({ ...stopGroup, ...cleanupGroup, ...code(128) });
          // Without a code there is no root report at all.
          expect(
            build({ outcome: "nonzero_exit", rootReport: "unclassified" }),
          ).toEqual({
            ...stopGroup,
            ...cleanupGroup,
            desktop_stream_fence_windows_taskkill_version: 1,
            desktop_stream_fence_windows_taskkill_outcome: "nonzero_exit",
          });
          expect(
            build({ outcome: "output_error", rootReport: "unclassified" }),
          ).toEqual({
            ...stopGroup,
            ...cleanupGroup,
            desktop_stream_fence_windows_taskkill_version: 1,
            desktop_stream_fence_windows_taskkill_outcome: "output_error",
          });
        });

        it("reads the pair only beside a validated taskkill code", () => {
          const pairs = { ...stopGroup, ...cleanupGroup };
          const outputError = {
            desktop_stream_fence_windows_taskkill_version: 1,
            desktop_stream_fence_windows_taskkill_outcome: "output_error",
          };
          const root = rootPair("requested_pid_not_found");
          for (const [base, kept] of [
            [
              { ...pairs, ...outputError },
              { ...pairs, ...outputError },
            ],
            [
              {
                ...pairs,
                desktop_stream_fence_windows_taskkill_version: 1,
                desktop_stream_fence_windows_taskkill_outcome: "nonzero_exit",
              },
              {
                ...pairs,
                desktop_stream_fence_windows_taskkill_version: 1,
                desktop_stream_fence_windows_taskkill_outcome: "nonzero_exit",
              },
            ],
            [{ ...pairs, ...code(0) }, pairs],
            [pairs, pairs],
          ] as const) {
            let reads = 0;
            const counted = new Proxy(
              { ...base, ...root },
              {
                getOwnPropertyDescriptor(target, key) {
                  if (typeof key === "string" && key in root) reads++;
                  return Reflect.getOwnPropertyDescriptor(target, key);
                },
              },
            );
            expect(
              readDesktopStreamFenceDiagnostic(
                counted,
                authorizedUnknown,
                stopUnconfirmed,
                true,
              ),
            ).toEqual(kept);
            expect(reads).toBe(0);
          }
        });

        it("joins the report only to the taskkill snapshot it validated", () => {
          const validated = { ...stopGroup, ...cleanupGroup, ...code(128) };
          const root = rootPair("requested_pid_not_found");
          // While the report is read, the bag's code changes or vanishes.
          const changing = (
            change?: (target: Record<string, unknown>) => void,
          ) =>
            new Proxy<Record<string, unknown>>(
              { ...validated, ...root },
              {
                getOwnPropertyDescriptor(target, key) {
                  if (
                    key === "desktop_stream_fence_windows_taskkill_root_report"
                  )
                    change?.(target);
                  return Reflect.getOwnPropertyDescriptor(target, key);
                },
              },
            );
          const read = (source: unknown) =>
            readDesktopStreamFenceDiagnostic(
              source,
              authorizedUnknown,
              stopUnconfirmed,
              true,
            );
          // A stable snapshot keeps the positive report.
          expect(read(changing())).toEqual({ ...validated, ...root });
          for (const change of [
            (target: Record<string, unknown>) => {
              target.desktop_stream_fence_windows_taskkill_exit_code = 255;
            },
            (target: Record<string, unknown>) => {
              delete target.desktop_stream_fence_windows_taskkill_exit_code;
            },
          ])
            // A mixed snapshot keeps only the earlier validated code.
            expect(read(changing(change))).toEqual(validated);
        });

        it("drops only an invalid or hostile root report pair", () => {
          const kept = { ...stopGroup, ...cleanupGroup, ...code(255) };
          let gets = 0;
          const accessor = Object.defineProperty(
            { ...kept, ...rootPair("unclassified") },
            "desktop_stream_fence_windows_taskkill_root_report",
            {
              enumerable: true,
              get() {
                gets++;
                return "unclassified";
              },
            },
          );
          for (const source of [
            { ...kept, ...rootPair("requested_pid_not_found") },
            { ...kept, ...rootPair("PRIVATE") },
            {
              ...kept,
              ...rootPair("unclassified"),
              desktop_stream_fence_windows_taskkill_root_report_version: 2,
            },
            {
              ...kept,
              desktop_stream_fence_windows_taskkill_root_report: "unclassified",
            },
            {
              ...kept,
              desktop_stream_fence_windows_taskkill_root_report_version: 1,
            },
            accessor,
            new Proxy(
              { ...kept, ...rootPair("unclassified") },
              {
                getOwnPropertyDescriptor(target, key) {
                  if (
                    typeof key === "string" &&
                    key.startsWith(
                      "desktop_stream_fence_windows_taskkill_root_report",
                    )
                  )
                    fail();
                  return Reflect.getOwnPropertyDescriptor(target, key);
                },
              },
            ),
          ])
            expect(
              readDesktopStreamFenceDiagnostic(
                source,
                authorizedUnknown,
                stopUnconfirmed,
                true,
              ),
            ).toEqual(kept);
          expect(gets).toBe(0);
        });

        describe("first stop request source", () => {
          const sources = [
            "cancel_ipc",
            "document_invalidation",
            "application_exit",
          ];
          const withSource = (
            streamFenceStopRequestSource: unknown,
            receipt: unknown = notFound,
            cleanup?: unknown,
          ) => ({
            ...withTaskkill(receipt, cleanup),
            streamFenceStopRequestSource,
          });
          const notFoundParsed = {
            ...treeParsed,
            windowsTaskkill: {
              outcome: "nonzero_exit",
              exitCode: 128,
              rootReport: "requested_pid_not_found",
            },
          };
          const reported = {
            ...stopGroup,
            ...cleanupGroup,
            ...code(128),
            ...rootPair("requested_pid_not_found"),
          };
          // Taskkill's same not-found exit code, with an unclassified report.
          const unclassified128 = { ...notFound, rootReport: "unclassified" };
          const unclassifiedReported = {
            ...reported,
            ...rootPair("unclassified"),
          };
          const unclassified255 = { ...unclassified128, exitCode: 255 };
          const unclassified255Reported = {
            ...stopGroup,
            ...cleanupGroup,
            ...code(255),
            ...rootPair("unclassified"),
          };
          // [root report, native v2 receipt, parsed receipt, analytics groups]
          const qualifying = [
            [
              "requested_pid_not_found",
              notFound,
              notFoundParsed.windowsTaskkill,
              reported,
            ],
            [
              "unclassified",
              unclassified128,
              { ...notFoundParsed.windowsTaskkill, rootReport: "unclassified" },
              unclassifiedReported,
            ],
          ] as const;
          const sourcePair = (source: string) => ({
            desktop_stream_fence_stop_request_source_version: 1,
            desktop_stream_fence_stop_request_source: source,
          });
          const build = (
            stopRequestSource: unknown,
            windowsTaskkill: Record<string, unknown> = notFound,
            origin = "owner_stop_requested",
            cleanupFailure: unknown = "tree_unconfirmed",
          ) =>
            desktopStreamFenceDiagnostic(
              authorizedUnknown,
              stopUnconfirmed,
              origin,
              cleanupFailure,
              windowsTaskkill as never,
              null,
              stopRequestSource,
            );
          const read = (source: unknown) =>
            readDesktopStreamFenceDiagnostic(
              source,
              authorizedUnknown,
              stopUnconfirmed,
              true,
            );

          it.each(
            sources.flatMap((source) =>
              qualifying.map((row) => [source, ...row] as const),
            ),
          )(
            "joins the %s source beside its exit 128 %s report and keeps every earlier group",
            (source, _report, receipt, windowsTaskkill, groups) => {
              const parsed = parseNativeStreamFenceRejection(
                withSource({ version: 1, source }, receipt),
              );
              expect(parsed).toEqual({
                ...treeParsed,
                windowsTaskkill,
                stopRequestSource: source,
              });
              expect(Object.isFrozen(parsed)).toBe(true);
              const diagnostic = desktopStreamFenceDiagnostic(
                authorizedUnknown,
                stopUnconfirmed,
                parsed!.origin,
                parsed!.cleanupFailure,
                parsed!.windowsTaskkill,
                parsed!.cancelWaitOwnerPhase,
                parsed!.stopRequestSource,
              );
              expect(diagnostic).toEqual({
                ...groups,
                ...sourcePair(source),
              });
              expect(Object.isFrozen(diagnostic)).toBe(true);
              // The property-bag reader keeps exactly the same groups.
              expect(
                read({ ...diagnostic, message: "PRIVATE", pid: 4242 }),
              ).toEqual(diagnostic);
            },
          );

          it.each(qualifying)(
            "keeps an older native app's v2 %s receipt without the sibling",
            (_report, receipt, windowsTaskkill, groups) => {
              const parsed = parseNativeStreamFenceRejection(
                withTaskkill(receipt),
              );
              expect(parsed).toEqual({ ...treeParsed, windowsTaskkill });
              expect(parsed).not.toHaveProperty("stopRequestSource");
              expect(
                build(parsed!.stopRequestSource, receipt as never),
              ).toEqual(groups);
            },
          );

          it.each<[string, () => unknown]>([
            [
              "a human action",
              () => ({ version: 1, source: "user_clicked_stop" }),
            ],
            ["an unlisted source", () => ({ version: 1, source: "PRIVATE" })],
            ["a numeric source", () => ({ version: 1, source: 0 })],
            [
              "an unsupported version",
              () => ({ version: 2, source: "cancel_ipc" }),
            ],
            [
              "a string version",
              () => ({ version: "1", source: "cancel_ipc" }),
            ],
            ["a missing version", () => ({ source: "cancel_ipc" })],
            ["a missing source", () => ({ version: 1 })],
            [
              "an extra PID",
              () => ({ version: 1, source: "cancel_ipc", pid: 4242 }),
            ],
            [
              "an extra time",
              () => ({ version: 1, source: "cancel_ipc", elapsedMs: 15_000 }),
            ],
            [
              "an extra path",
              () => ({ version: 1, source: "cancel_ipc", cwd: "C:\\PRIVATE" }),
            ],
            [
              "an inherited receipt",
              () => Object.create({ version: 1, source: "cancel_ipc" }),
            ],
            [
              "a null-prototype receipt",
              () =>
                Object.assign(Object.create(null), {
                  version: 1,
                  source: "cancel_ipc",
                }),
            ],
            ["a bare string", () => "cancel_ipc"],
            ["null", () => null],
            [
              "a source accessor",
              () =>
                Object.defineProperty({ version: 1 }, "source", {
                  enumerable: true,
                  get: fail,
                }),
            ],
            [
              "a throwing proxy",
              () =>
                new Proxy(
                  { version: 1, source: "cancel_ipc" },
                  { get: fail, getOwnPropertyDescriptor: fail, ownKeys: fail },
                ),
            ],
          ])(
            "keeps the exact message and every earlier receipt beside %s",
            (_case, receipt) => {
              for (const [, taskkill, windowsTaskkill] of qualifying)
                expect(
                  parseNativeStreamFenceRejection(
                    withSource(receipt(), taskkill),
                  ),
                ).toEqual({ ...treeParsed, windowsTaskkill });
            },
          );

          it("never reads the sibling beside anything but a parsed exit 128 report", () => {
            const tree = { version: 1, failure: "tree_unconfirmed" };
            // [case, native rejection without the sibling, parsed]
            const cases: [string, Record<string, unknown>, unknown][] = [
              [
                "an unclassified exit 255 report",
                withTaskkill(unclassified255),
                {
                  ...treeParsed,
                  windowsTaskkill: {
                    outcome: "nonzero_exit",
                    exitCode: 255,
                    rootReport: "unclassified",
                  },
                },
              ],
              [
                "a v1 exit 128",
                withTaskkill({
                  version: 1,
                  outcome: "nonzero_exit",
                  exitCode: 128,
                }),
                {
                  ...treeParsed,
                  windowsTaskkill: { outcome: "nonzero_exit", exitCode: 128 },
                },
              ],
              [
                "a not-found report beside exit 255",
                withTaskkill({ ...notFound, exitCode: 255 }),
                treeParsed,
              ],
              [
                "a not-found report beside another cleanup failure",
                withTaskkill(notFound, {
                  version: 1,
                  failure: "leader_wait_timed_out",
                }),
                {
                  message: STOP_UNCONFIRMED,
                  origin: "owner_stop_requested",
                  cleanupFailure: "leader_wait_timed_out",
                },
              ],
              [
                "the stop origin alone",
                { message: STOP_UNCONFIRMED, streamFence: stop },
                {
                  message: STOP_UNCONFIRMED,
                  origin: "owner_stop_requested",
                },
              ],
              [
                "the timeout origin",
                {
                  message: STOP_UNCONFIRMED,
                  streamFence: { version: 1, origin: "cancel_wait_timeout" },
                },
                { message: STOP_UNCONFIRMED, origin: "cancel_wait_timeout" },
              ],
              [
                "a malformed origin",
                {
                  ...withTaskkill(notFound),
                  streamFence: { version: 2, origin: "owner_stop_requested" },
                },
                { message: STOP_UNCONFIRMED, origin: null },
              ],
              [
                "a cleanup sibling under another origin",
                {
                  ...withTaskkill(notFound, tree),
                  streamFence: { version: 1, origin: "owner_process_error" },
                },
                { message: STOP_UNCONFIRMED, origin: "owner_process_error" },
              ],
              // A timeout's own exit 128 report joins its leg, but never
              // carries a stop request source.
              [
                "a timeout's tree_unconfirmed leg",
                {
                  ...withTaskkill(notFound, tree),
                  streamFence: { version: 1, origin: "owner_timeout" },
                },
                {
                  ...notFoundParsed,
                  origin: "owner_timeout",
                },
              ],
              [
                "a timeout's unclassified exit 128 report",
                {
                  ...withTaskkill(unclassified128, tree),
                  streamFence: { version: 1, origin: "owner_timeout" },
                },
                {
                  ...treeParsed,
                  origin: "owner_timeout",
                  windowsTaskkill: {
                    outcome: "nonzero_exit",
                    exitCode: 128,
                    rootReport: "unclassified",
                  },
                },
              ],
            ];
            for (const [label, native, parsed] of cases) {
              let reads = 0;
              const receipt = new Proxy(
                { version: 1, source: "cancel_ipc" },
                {
                  getOwnPropertyDescriptor(target, key) {
                    reads++;
                    return Reflect.getOwnPropertyDescriptor(target, key);
                  },
                  ownKeys(target) {
                    reads++;
                    return Reflect.ownKeys(target);
                  },
                },
              );
              expect([
                label,
                parseNativeStreamFenceRejection({
                  ...native,
                  streamFenceStopRequestSource: receipt,
                }),
              ]).toEqual([label, parsed]);
              expect([label, reads]).toEqual([label, 0]);
            }
            // Beside a phase sibling, which a timeout never sends with a
            // report, each is read only beside its own origin.
            expect(
              parseNativeStreamFenceRejection({
                ...withSource({ version: 1, source: "document_invalidation" }),
                streamFenceCancelWaitOwnerPhase: {
                  version: 1,
                  phase: "owner_streaming",
                },
              }),
            ).toEqual({
              ...notFoundParsed,
              stopRequestSource: "document_invalidation",
            });
            // Any further key still rejects the whole shape.
            expect(
              parseNativeStreamFenceRejection({
                ...withSource({ version: 1, source: "cancel_ipc" }),
                pid: 4242,
              }),
            ).toBeNull();
          });

          it("joins a listed source only to a validated exit 128 report", () => {
            for (const source of ["PRIVATE", "", 1, undefined, null, {}])
              for (const [, receipt, , groups] of qualifying)
                expect(build(source, receipt as never)).toEqual(groups);
            expect(build("cancel_ipc", unclassified128)).toEqual({
              ...unclassifiedReported,
              ...sourcePair("cancel_ipc"),
            });
            // Another code, outcome or leg never carries a source.
            expect(build("cancel_ipc", unclassified255)).toEqual(
              unclassified255Reported,
            );
            expect(
              build("cancel_ipc", { ...unclassified128, exitCode: -1 }),
            ).toEqual({
              ...stopGroup,
              ...cleanupGroup,
              ...code(-1),
              ...rootPair("unclassified"),
            });
            expect(build("cancel_ipc", { ...notFound, exitCode: 255 })).toEqual(
              { ...stopGroup, ...cleanupGroup, ...code(255) },
            );
            expect(
              build("cancel_ipc", { outcome: "nonzero_exit", exitCode: 128 }),
            ).toEqual({ ...stopGroup, ...cleanupGroup, ...code(128) });
            for (const receipt of [notFound, unclassified128])
              expect(
                build("cancel_ipc", receipt, undefined, "leader_wait_failed"),
              ).toEqual({
                ...stopGroup,
                desktop_stream_fence_cleanup_version: 1,
                desktop_stream_fence_cleanup_failure: "leader_wait_failed",
              });
            for (const origin of origins.filter(
              (value) => value !== "owner_stop_requested",
            ))
              for (const receipt of [notFound, unclassified128])
                expect(build("cancel_ipc", receipt, origin)).not.toHaveProperty(
                  "desktop_stream_fence_stop_request_source",
                );
            // Only the exact authorized fence rejection admits any group.
            expect(
              desktopStreamFenceDiagnostic(
                authorizedUnknown,
                null,
                "owner_stop_requested",
                "tree_unconfirmed",
                notFound as never,
                null,
                "cancel_ipc",
              ),
            ).toBeNull();
          });

          it("reads the pair only beside a validated exit 128 report on an acknowledged terminal", () => {
            const pair = sourcePair("cancel_ipc");
            for (const [base, acknowledged, kept] of [
              [reported, false, { ...stopGroup }],
              [reported, undefined, { ...stopGroup }],
              [unclassifiedReported, false, { ...stopGroup }],
              [unclassified255Reported, true, unclassified255Reported],
              [
                {
                  ...unclassifiedReported,
                  desktop_stream_fence_windows_taskkill_root_report_version: 2,
                },
                true,
                { ...stopGroup, ...cleanupGroup, ...code(128) },
              ],
              [
                { ...stopGroup, ...cleanupGroup, ...code(128) },
                true,
                { ...stopGroup, ...cleanupGroup, ...code(128) },
              ],
              [
                { ...reported, ...code(255) },
                true,
                { ...stopGroup, ...cleanupGroup, ...code(255) },
              ],
              [
                {
                  ...reported,
                  desktop_stream_fence_cleanup_failure: "leader_wait_failed",
                },
                true,
                {
                  ...stopGroup,
                  desktop_stream_fence_cleanup_version: 1,
                  desktop_stream_fence_cleanup_failure: "leader_wait_failed",
                },
              ],
            ] as const) {
              let reads = 0;
              const counted = new Proxy(
                { ...base, ...pair },
                {
                  getOwnPropertyDescriptor(target, key) {
                    if (typeof key === "string" && key in pair) reads++;
                    return Reflect.getOwnPropertyDescriptor(target, key);
                  },
                },
              );
              // Called directly: a missing flag is the reader's own default.
              expect(
                readDesktopStreamFenceDiagnostic(
                  counted,
                  authorizedUnknown,
                  stopUnconfirmed,
                  acknowledged,
                ),
              ).toEqual(kept);
              expect(reads).toBe(0);
            }
          });

          it("joins the source only to the eligible fence snapshot it validated", () => {
            const pair = sourcePair("application_exit");
            // Reading the source can mutate the bag's previously read fields.
            const changing = (
              change?: (target: Record<string, unknown>) => void,
            ) =>
              new Proxy<Record<string, unknown>>(
                { ...reported, ...pair },
                {
                  getOwnPropertyDescriptor(target, key) {
                    if (key === "desktop_stream_fence_stop_request_source")
                      change?.(target);
                    return Reflect.getOwnPropertyDescriptor(target, key);
                  },
                },
              );
            // A stable snapshot keeps the source.
            expect(read(changing())).toEqual({ ...reported, ...pair });
            for (const change of [
              (target: Record<string, unknown>) => {
                target.desktop_stream_fence_windows_taskkill_root_report =
                  "unclassified";
              },
              (target: Record<string, unknown>) => {
                delete target.desktop_stream_fence_windows_taskkill_root_report_version;
              },
              (target: Record<string, unknown>) => {
                target.desktop_stream_fence_windows_taskkill_exit_code = 255;
              },
              (target: Record<string, unknown>) => {
                target.desktop_stream_fence_windows_taskkill_root_report =
                  "unclassified";
                target.desktop_stream_fence_windows_taskkill_exit_code = 255;
              },
              (target: Record<string, unknown>) => {
                target.desktop_stream_fence_stop_request_source_version = 2;
                target.desktop_stream_fence_stop_request_source = "cancel_ipc";
              },
              (target: Record<string, unknown>) => {
                target.desktop_stream_fence_origin = "owner_timeout";
              },
              (target: Record<string, unknown>) => {
                target.desktop_stream_fence_cleanup_failure =
                  "leader_wait_failed";
              },
            ])
              // A mixed snapshot keeps only the earlier validated report.
              expect(read(changing(change))).toEqual(reported);

            // Likewise from the unclassified exit 128 report.
            const unclassified = (
              change?: (target: Record<string, unknown>) => void,
            ) =>
              new Proxy<Record<string, unknown>>(
                { ...unclassifiedReported, ...pair },
                {
                  getOwnPropertyDescriptor(target, key) {
                    if (key === "desktop_stream_fence_stop_request_source")
                      change?.(target);
                    return Reflect.getOwnPropertyDescriptor(target, key);
                  },
                },
              );
            expect(read(unclassified())).toEqual({
              ...unclassifiedReported,
              ...pair,
            });
            for (const change of [
              (target: Record<string, unknown>) => {
                target.desktop_stream_fence_windows_taskkill_exit_code = 255;
              },
              (target: Record<string, unknown>) => {
                delete target.desktop_stream_fence_windows_taskkill_root_report_version;
                delete target.desktop_stream_fence_windows_taskkill_root_report;
              },
              (target: Record<string, unknown>) => {
                target.desktop_stream_fence_windows_taskkill_root_report =
                  "requested_pid_not_found";
              },
            ])
              expect(read(unclassified(change))).toEqual(unclassifiedReported);
          });

          it("drops only an invalid or hostile source pair", () => {
            let gets = 0;
            const pair = sourcePair("cancel_ipc");
            const accessor = { ...reported } as Record<string, unknown>;
            for (const key of Object.keys(pair))
              Object.defineProperty(accessor, key, {
                enumerable: true,
                get() {
                  gets++;
                  return pair[key as keyof typeof pair];
                },
              });
            for (const source of [
              { ...reported },
              { ...reported, ...sourcePair("PRIVATE") },
              { ...reported, ...sourcePair("user_clicked_stop") },
              {
                ...reported,
                ...pair,
                desktop_stream_fence_stop_request_source_version: 2,
              },
              {
                ...reported,
                ...pair,
                desktop_stream_fence_stop_request_source_version: "1",
              },
              {
                ...reported,
                desktop_stream_fence_stop_request_source: "cancel_ipc",
              },
              {
                ...reported,
                desktop_stream_fence_stop_request_source_version: 1,
              },
              Object.assign(Object.create(pair), reported),
              accessor,
              new Proxy(
                { ...reported, ...pair },
                {
                  getOwnPropertyDescriptor(target, key) {
                    if (typeof key === "string" && key in pair) fail();
                    return Reflect.getOwnPropertyDescriptor(target, key);
                  },
                },
              ),
            ])
              expect(read(source)).toEqual(reported);
            // Beside the unclassified exit 128 report as well.
            const unclassifiedAccessor = { ...unclassifiedReported };
            for (const key of Object.keys(pair))
              Object.defineProperty(
                unclassifiedAccessor,
                key,
                Object.getOwnPropertyDescriptor(accessor, key)!,
              );
            for (const source of [
              { ...unclassifiedReported, ...sourcePair("PRIVATE") },
              {
                ...unclassifiedReported,
                ...pair,
                desktop_stream_fence_stop_request_source_version: 2,
              },
              unclassifiedAccessor,
            ])
              expect(read(source)).toEqual(unclassifiedReported);
            expect(gets).toBe(0);
          });
        });
      });
    });

    describe("Darwin stop source and final group probe", () => {
      const sources = [
        "cancel_ipc",
        "document_invalidation",
        "application_exit",
      ];
      const probes = ["group_visible", "probe_denied", "probe_failed"];
      const tree = { version: 1, failure: "tree_unconfirmed" };
      const withDarwin = (
        streamFenceDarwinStop: unknown,
        streamFenceCleanup: unknown = tree,
      ) => ({ ...sibling(streamFenceCleanup), streamFenceDarwinStop });
      const treeParsed = {
        message: STOP_UNCONFIRMED,
        origin: "owner_stop_requested",
        cleanupFailure: "tree_unconfirmed",
      };
      const treeGroups = { ...stopGroup, ...cleanupGroup };
      const darwinGroup = (source: string, groupProbe: string) => ({
        desktop_stream_fence_darwin_stop_version: 1,
        desktop_stream_fence_darwin_stop_source: source,
        desktop_stream_fence_darwin_stop_group_probe: groupProbe,
      });
      const visible = darwinGroup("cancel_ipc", "group_visible");
      const build = (
        darwinStop: { source: unknown; groupProbe: unknown } | null,
        origin = "owner_stop_requested",
        cleanupFailure: unknown = "tree_unconfirmed",
        windowsTaskkill: Record<string, unknown> | null = null,
      ) =>
        desktopStreamFenceDiagnostic(
          authorizedUnknown,
          stopUnconfirmed,
          origin,
          cleanupFailure,
          windowsTaskkill as never,
          null,
          null,
          darwinStop,
        );
      const read = (source: unknown, acknowledged = true) =>
        readDesktopStreamFenceDiagnostic(
          source,
          authorizedUnknown,
          stopUnconfirmed,
          acknowledged,
        );

      it.each(sources.flatMap((source) => probes.map((p) => [source, p])))(
        "joins the %s source and %s probe to its tree_unconfirmed stop",
        (source, groupProbe) => {
          const parsed = parseNativeStreamFenceRejection(
            withDarwin({ version: 1, source, groupProbe }),
          );
          expect(parsed).toEqual({
            ...treeParsed,
            darwinStop: { source, groupProbe },
          });
          expect(Object.isFrozen(parsed)).toBe(true);
          expect(Object.isFrozen(parsed!.darwinStop)).toBe(true);
          const diagnostic = desktopStreamFenceDiagnostic(
            authorizedUnknown,
            stopUnconfirmed,
            parsed!.origin,
            parsed!.cleanupFailure,
            parsed!.windowsTaskkill,
            parsed!.cancelWaitOwnerPhase,
            parsed!.stopRequestSource,
            parsed!.darwinStop,
          );
          expect(diagnostic).toEqual({
            ...treeGroups,
            ...darwinGroup(source, groupProbe),
          });
          expect(Object.isFrozen(diagnostic)).toBe(true);
          // The property-bag reader keeps exactly the same groups.
          expect(
            read({ ...diagnostic, message: "PRIVATE", pid: 4242 }),
          ).toEqual(diagnostic);
        },
      );

      it("keeps an older native app's tree_unconfirmed cleanup without the sibling", () => {
        const parsed = parseNativeStreamFenceRejection(sibling(tree));
        expect(parsed).toEqual(treeParsed);
        expect(build(parsed!.darwinStop ?? null)).toEqual(treeGroups);
      });

      it.each<[string, () => unknown]>([
        [
          "a human action",
          () => ({
            version: 1,
            source: "user_clicked_stop",
            groupProbe: "group_visible",
          }),
        ],
        [
          "an unlisted source",
          () => ({
            version: 1,
            source: "PRIVATE",
            groupProbe: "group_visible",
          }),
        ],
        [
          "an unlisted probe",
          () => ({
            version: 1,
            source: "cancel_ipc",
            groupProbe: "descendant_survived",
          }),
        ],
        [
          "a raw errno",
          () => ({ version: 1, source: "cancel_ipc", groupProbe: 1 }),
        ],
        [
          "an errno name",
          () => ({ version: 1, source: "cancel_ipc", groupProbe: "EPERM" }),
        ],
        [
          "an unsupported version",
          () => ({
            version: 2,
            source: "cancel_ipc",
            groupProbe: "group_visible",
          }),
        ],
        ["a missing probe", () => ({ version: 1, source: "cancel_ipc" })],
        [
          "a missing source",
          () => ({ version: 1, groupProbe: "group_visible" }),
        ],
        [
          "an extra PID",
          () => ({
            version: 1,
            source: "cancel_ipc",
            groupProbe: "group_visible",
            pid: 4242,
          }),
        ],
        [
          "an extra errno",
          () => ({
            version: 1,
            source: "cancel_ipc",
            groupProbe: "probe_failed",
            errno: 22,
          }),
        ],
        [
          "an inherited receipt",
          () =>
            Object.create({
              version: 1,
              source: "cancel_ipc",
              groupProbe: "group_visible",
            }),
        ],
        [
          "a probe accessor",
          () =>
            Object.defineProperty(
              { version: 1, source: "cancel_ipc" },
              "groupProbe",
              {
                enumerable: true,
                get: fail,
              },
            ),
        ],
        [
          "a throwing proxy",
          () =>
            new Proxy(
              { version: 1, source: "cancel_ipc", groupProbe: "group_visible" },
              { get: fail, getOwnPropertyDescriptor: fail, ownKeys: fail },
            ),
        ],
        ["a bare string", () => "group_visible"],
      ])(
        "keeps the exact message, origin and cleanup beside %s",
        (_case, receipt) => {
          expect(
            parseNativeStreamFenceRejection(withDarwin(receipt())),
          ).toEqual(treeParsed);
        },
      );

      it("never reads the sibling beside another leg, origin or any taskkill sibling", () => {
        // [case, native rejection without the sibling, parsed]
        const cases: [string, Record<string, unknown>, unknown][] = [
          [
            "a combined leg",
            sibling({ version: 1, failure: "tree_and_leader_wait_timed_out" }),
            {
              ...treeParsed,
              cleanupFailure: "tree_and_leader_wait_timed_out",
            },
          ],
          [
            "a leader-only leg",
            sibling({ version: 1, failure: "leader_wait_failed" }),
            { ...treeParsed, cleanupFailure: "leader_wait_failed" },
          ],
          [
            "an owner timeout's tree-only leg",
            sibling(tree, { version: 1, origin: "owner_timeout" }),
            { ...treeParsed, origin: "owner_timeout" },
          ],
          [
            "a cleanup sibling under another origin",
            sibling(tree, { version: 1, origin: "owner_process_error" }),
            { message: STOP_UNCONFIRMED, origin: "owner_process_error" },
          ],
          [
            "a malformed cleanup",
            sibling({ version: 2, failure: "tree_unconfirmed" }),
            { message: STOP_UNCONFIRMED, origin: "owner_stop_requested" },
          ],
          [
            "a valid Windows taskkill sibling",
            {
              ...sibling(tree),
              streamFenceWindowsTaskkill: {
                version: 1,
                outcome: "output_error",
              },
            },
            { ...treeParsed, windowsTaskkill: { outcome: "output_error" } },
          ],
          [
            "an invalid Windows taskkill sibling",
            { ...sibling(tree), streamFenceWindowsTaskkill: "PRIVATE" },
            treeParsed,
          ],
        ];
        for (const [label, native, parsed] of cases) {
          const receipt = watched({
            version: 1,
            source: "cancel_ipc",
            groupProbe: "group_visible",
          });
          expect([
            label,
            parseNativeStreamFenceRejection({
              ...native,
              streamFenceDarwinStop: receipt.proxy,
            }),
          ]).toEqual([label, parsed]);
          expect([label, receipt.reads.count]).toEqual([label, 0]);
        }
        // Without its cleanup sibling, or beside any further key, the whole
        // shape is rejected, as for every earlier sibling.
        expect(
          parseNativeStreamFenceRejection({
            message: STOP_UNCONFIRMED,
            streamFence: stop,
            streamFenceDarwinStop: {
              version: 1,
              source: "cancel_ipc",
              groupProbe: "group_visible",
            },
          }),
        ).toBeNull();
        expect(
          parseNativeStreamFenceRejection({
            ...withDarwin({
              version: 1,
              source: "cancel_ipc",
              groupProbe: "group_visible",
            }),
            pid: 4242,
          }),
        ).toBeNull();
      });

      it("joins a listed pair only to an explicit stop's tree-only leg without a taskkill receipt", () => {
        const listed = { source: "cancel_ipc", groupProbe: "group_visible" };
        expect(build(listed)).toEqual({ ...treeGroups, ...visible });
        for (const darwinStop of [
          { source: "PRIVATE", groupProbe: "group_visible" },
          { source: "cancel_ipc", groupProbe: "PRIVATE" },
          { source: undefined, groupProbe: "group_visible" },
          { source: "cancel_ipc", groupProbe: 1 },
        ])
          expect(build(darwinStop)).toEqual(treeGroups);
        // Platform-exclusive: a taskkill argument, valid or not, wins alone.
        expect(
          build(listed, undefined, undefined, { outcome: "output_error" }),
        ).toEqual({
          ...treeGroups,
          desktop_stream_fence_windows_taskkill_version: 1,
          desktop_stream_fence_windows_taskkill_outcome: "output_error",
        });
        expect(
          build(listed, undefined, undefined, { outcome: "PRIVATE" }),
        ).toEqual(treeGroups);
        for (const leg of [
          "leader_wait_timed_out",
          "leader_wait_failed",
          "tree_and_leader_wait_timed_out",
          "tree_and_leader_wait_failed",
        ])
          expect(build(listed, undefined, leg)).toEqual({
            ...stopGroup,
            desktop_stream_fence_cleanup_version: 1,
            desktop_stream_fence_cleanup_failure: leg,
          });
        for (const origin of origins.filter(
          (value) => value !== "owner_stop_requested",
        ))
          expect(build(listed, origin)).not.toHaveProperty(
            "desktop_stream_fence_darwin_stop_version",
          );
        // Only the exact authorized fence rejection admits any group.
        expect(
          desktopStreamFenceDiagnostic(
            authorizedUnknown,
            null,
            "owner_stop_requested",
            "tree_unconfirmed",
            null,
            null,
            null,
            listed,
          ),
        ).toBeNull();
      });

      it("reads the group only beside an acknowledged stop's tree-only pairs without any taskkill group property", () => {
        const pair = visible;
        const windowsOnly: Record<string, unknown>[] = [
          {
            desktop_stream_fence_windows_taskkill_version: 1,
            desktop_stream_fence_windows_taskkill_outcome: "output_error",
          },
          // Present but invalid still excludes it.
          { desktop_stream_fence_windows_taskkill_version: 2 },
          { desktop_stream_fence_windows_taskkill_outcome: "output_error" },
          { desktop_stream_fence_windows_taskkill_exit_code: 128 },
        ];
        // [property bag, acknowledged, kept]
        const cases: [Record<string, unknown>, boolean | undefined, unknown][] =
          [
            [{ ...treeGroups, ...pair }, true, { ...treeGroups, ...pair }],
            [{ ...treeGroups, ...pair }, false, stopGroup],
            [{ ...treeGroups, ...pair }, undefined, stopGroup],
            ...windowsOnly.map(
              (windows) =>
                [
                  { ...treeGroups, ...windows, ...pair },
                  true,
                  expect.not.objectContaining({
                    desktop_stream_fence_darwin_stop_version: 1,
                  }),
                ] as [Record<string, unknown>, boolean, unknown],
            ),
            [
              {
                ...treeGroups,
                desktop_stream_fence_origin: "owner_timeout",
                ...pair,
              },
              true,
              { ...treeGroups, desktop_stream_fence_origin: "owner_timeout" },
            ],
            [
              {
                ...treeGroups,
                desktop_stream_fence_cleanup_failure:
                  "tree_and_leader_wait_failed",
                ...pair,
              },
              true,
              {
                ...treeGroups,
                desktop_stream_fence_cleanup_failure:
                  "tree_and_leader_wait_failed",
              },
            ],
            [{ ...stopGroup, ...pair }, true, stopGroup],
            [
              {
                ...treeGroups,
                ...pair,
                desktop_stream_fence_darwin_stop_version: 2,
              },
              true,
              treeGroups,
            ],
            [
              { ...treeGroups, ...darwinGroup("PRIVATE", "group_visible") },
              true,
              treeGroups,
            ],
            [
              { ...treeGroups, ...darwinGroup("cancel_ipc", "EPERM") },
              true,
              treeGroups,
            ],
            [Object.assign(Object.create(pair), treeGroups), true, treeGroups],
            // A Windows refinement without its taskkill group is never read or
            // kept, so the projection is still never mixed.
            [
              {
                ...treeGroups,
                ...pair,
                desktop_stream_fence_stop_request_source_version: 1,
                desktop_stream_fence_stop_request_source: "cancel_ipc",
                desktop_stream_fence_windows_taskkill_root_report_version: 1,
                desktop_stream_fence_windows_taskkill_root_report:
                  "unclassified",
              },
              true,
              { ...treeGroups, ...pair },
            ],
          ];
        // Called directly: a missing flag is the reader's own default.
        for (const [source, acknowledged, kept] of cases)
          expect(
            readDesktopStreamFenceDiagnostic(
              source,
              authorizedUnknown,
              stopUnconfirmed,
              acknowledged,
            ),
          ).toEqual(kept);
        // Reading never runs an accessor; a throwing bag keeps the pairs.
        let gets = 0;
        const accessor = { ...treeGroups } as Record<string, unknown>;
        for (const [key, value] of Object.entries(pair))
          Object.defineProperty(accessor, key, {
            enumerable: true,
            get() {
              gets++;
              return value;
            },
          });
        expect(read(accessor)).toEqual(treeGroups);
        expect(gets).toBe(0);
        expect(
          read(
            new Proxy(
              { ...treeGroups, ...pair },
              {
                getOwnPropertyDescriptor(target, key) {
                  if (typeof key === "string" && key in pair) fail();
                  return Reflect.getOwnPropertyDescriptor(target, key);
                },
              },
            ),
          ),
        ).toEqual(treeGroups);
      });

      it("joins the group only to the fence snapshot it validated", () => {
        const changing = (change?: (target: Record<string, unknown>) => void) =>
          new Proxy<Record<string, unknown>>(
            { ...treeGroups, ...visible },
            {
              getOwnPropertyDescriptor(target, key) {
                const descriptor = Reflect.getOwnPropertyDescriptor(
                  target,
                  key,
                );
                if (key === "desktop_stream_fence_darwin_stop_group_probe")
                  change?.(target);
                return descriptor;
              },
            },
          );
        // A stable snapshot keeps the group.
        expect(read(changing())).toEqual({ ...treeGroups, ...visible });
        for (const change of [
          (target: Record<string, unknown>) => {
            target.desktop_stream_fence_origin = "owner_timeout";
          },
          (target: Record<string, unknown>) => {
            target.desktop_stream_fence_cleanup_failure = "leader_wait_failed";
          },
          (target: Record<string, unknown>) => {
            target.desktop_stream_fence_darwin_stop_version = 2;
          },
          (target: Record<string, unknown>) => {
            target.desktop_stream_fence_darwin_stop_source =
              "document_invalidation";
          },
          (target: Record<string, unknown>) => {
            target.desktop_stream_fence_darwin_stop_group_probe =
              "probe_denied";
          },
          (target: Record<string, unknown>) => {
            target.desktop_stream_fence_windows_taskkill_version = 1;
          },
        ])
          expect(read(changing(change))).toEqual(treeGroups);
      });
    });
  });

  describe("process error source", () => {
    const processError = { version: 1, origin: "owner_process_error" };
    const sourceKey = "desktop_stream_fence_process_error_source_v1";
    const processErrorGroup = {
      desktop_stream_fence_version: 1,
      desktop_stream_fence_origin: "owner_process_error",
    };
    /** A plain-looking rejection whose `streamFence` reads as `after` once
     * `trigger` was read, as a hostile proxy could. */
    const switching = (
      target: Record<string, unknown>,
      trigger: string,
      key: string,
      after: unknown,
    ) => {
      let triggered = false;
      return new Proxy(target, {
        getOwnPropertyDescriptor(object, property) {
          const descriptor = Reflect.getOwnPropertyDescriptor(object, property);
          if (property === trigger) triggered = true;
          return property === key && triggered && descriptor
            ? { ...descriptor, value: after }
            : descriptor;
        },
      });
    };

    const unproven = { version: 1, source: "unproven_launch" };
    const launch = { version: 1, path: "unexpected_resume" };
    const launchKey = "desktop_stream_fence_unproven_launch_path_v1";
    const launchError = {
      ...rejection(processError),
      streamFenceProcessErrorSource: unproven,
      streamFenceUnprovenLaunch: launch,
    };
    // Arm the trap only after the new path has been read. Earlier origin
    // checks must see a stable unproven-launch source.
    function changingSourceOnOrigin(
      target: Record<string, unknown>,
      path: string,
      origin: string,
      source: string,
      replacement: unknown,
    ) {
      let armed = false;
      return new Proxy(
        { ...target },
        {
          getOwnPropertyDescriptor(object, key) {
            if (key === path) armed = true;
            if (armed && key === origin) object[source] = replacement;
            return Reflect.getOwnPropertyDescriptor(object, key);
          },
        },
      );
    }

    it("omits the launch path when the native origin read changes the source", () => {
      const error = changingSourceOnOrigin(
        launchError,
        "streamFenceUnprovenLaunch",
        "streamFence",
        "streamFenceProcessErrorSource",
        { version: 1, source: "process_error_cleanup" },
      );
      expect(parseNativeStreamFenceRejection(error)).toEqual({
        message: STOP_UNCONFIRMED,
        origin: "owner_process_error",
        processErrorSource: "unproven_launch",
      });
    });

    it("omits the launch path when the analytics origin read changes the source", () => {
      const bag = changingSourceOnOrigin(
        {
          ...processErrorGroup,
          [sourceKey]: "unproven_launch",
          [launchKey]: launch.path,
        },
        launchKey,
        "desktop_stream_fence_origin",
        sourceKey,
        "process_error_cleanup",
      );
      const fence = desktopStreamFenceDiagnostic(
        authorizedUnknown,
        stopUnconfirmed,
        "owner_process_error",
      );
      expect(
        readDesktopStreamFenceProcessErrorSourceDiagnostic(bag, fence, true),
      ).toEqual({ [sourceKey]: "unproven_launch" });
    });

    it("drops only an invalid launch path and never reads a getter", () => {
      const read = jest.fn(() => "unexpected_resume");
      for (const receipt of [
        { ...launch, version: 2 },
        { ...launch, path: "UNEXPECTED_RESUME" },
        { ...launch, extra: "PRIVATE" },
        Object.create(launch),
        Object.defineProperty({ version: 1 }, "path", { get: read }),
        new Proxy(launch, {
          ownKeys() {
            throw Error("PRIVATE");
          },
        }),
      ]) {
        expect(
          parseNativeStreamFenceRejection({
            ...launchError,
            streamFenceUnprovenLaunch: receipt,
          }),
        ).toEqual({
          message: STOP_UNCONFIRMED,
          origin: "owner_process_error",
          processErrorSource: "unproven_launch",
        });
      }
      expect(read).not.toHaveBeenCalled();
    });

    const countKey = "desktop_stream_fence_resume_count_v1";
    const resumed = {
      version: 2,
      path: "unexpected_resume",
      resumeCount: "zero",
    };

    it.each(["zero", "multiple"])(
      "keeps the v1 path beside the closed v2 %s resume count",
      (resumeCount) => {
        const parsed = parseNativeStreamFenceRejection({
          ...launchError,
          streamFenceUnprovenLaunch: { ...resumed, resumeCount },
        });
        expect(parsed).toEqual({
          message: STOP_UNCONFIRMED,
          origin: "owner_process_error",
          processErrorSource: "unproven_launch",
          unprovenLaunchPath: "unexpected_resume",
          unprovenLaunchResumeCount: resumeCount,
        });
        const fence = desktopStreamFenceDiagnostic(
          authorizedUnknown,
          stopUnconfirmed,
          parsed!.origin,
        );
        const projected = desktopStreamFenceProcessErrorSourceDiagnostic(
          fence,
          parsed!.processErrorSource,
          parsed!.unprovenLaunchPath,
          parsed!.unprovenLaunchResumeCount,
        );
        expect(projected).toEqual({
          [sourceKey]: "unproven_launch",
          [launchKey]: "unexpected_resume",
          [countKey]: resumeCount,
        });
        expect(
          readDesktopStreamFenceProcessErrorSourceDiagnostic(
            { ...processErrorGroup, ...projected },
            fence,
            true,
          ),
        ).toEqual(projected);
      },
    );

    it("drops a malformed v2 receipt whole and a v1 receipt never carries a count", () => {
      const read = jest.fn(() => "zero");
      for (const receipt of [
        { ...resumed, resumeCount: 0 },
        { ...resumed, resumeCount: 2 },
        { ...resumed, resumeCount: "one" },
        { ...resumed, path: "cleanup_unconfirmed" },
        { ...resumed, version: 1 },
        { ...resumed, version: 3 },
        { version: 2, path: "unexpected_resume" },
        { ...resumed, extra: "PRIVATE" },
        Object.create(resumed),
        Object.defineProperty(
          { version: 2, path: "unexpected_resume" },
          "resumeCount",
          { get: read, enumerable: true },
        ),
      ])
        expect(
          parseNativeStreamFenceRejection({
            ...launchError,
            streamFenceUnprovenLaunch: receipt,
          }),
        ).toEqual({
          message: STOP_UNCONFIRMED,
          origin: "owner_process_error",
          processErrorSource: "unproven_launch",
        });
      expect(read).not.toHaveBeenCalled();
      expect(parseNativeStreamFenceRejection(launchError)).toEqual({
        message: STOP_UNCONFIRMED,
        origin: "owner_process_error",
        processErrorSource: "unproven_launch",
        unprovenLaunchPath: "unexpected_resume",
      });
      // The v2 count needs the same source and origin as its path.
      expect(
        parseNativeStreamFenceRejection(
          switching(
            { ...launchError, streamFenceUnprovenLaunch: resumed },
            "streamFenceUnprovenLaunch",
            "streamFenceProcessErrorSource",
            { version: 1, source: "process_error_cleanup" },
          ),
        ),
      ).not.toHaveProperty("unprovenLaunchResumeCount");
    });

    it("reads the resume count only beside an unchanged unexpected resume path", () => {
      const fence = desktopStreamFenceDiagnostic(
        authorizedUnknown,
        stopUnconfirmed,
        "owner_process_error",
      );
      const bag = {
        ...processErrorGroup,
        [sourceKey]: "unproven_launch",
        [launchKey]: "unexpected_resume",
        [countKey]: "multiple",
      };
      const read = (source: unknown) =>
        readDesktopStreamFenceProcessErrorSourceDiagnostic(source, fence, true);
      const pathOnly = {
        [sourceKey]: "unproven_launch",
        [launchKey]: "unexpected_resume",
      };
      expect(read({ ...bag, [countKey]: "PRIVATE" })).toEqual(pathOnly);
      expect(read({ ...bag, [countKey]: 2 })).toEqual(pathOnly);
      expect(read({ ...bag, [launchKey]: "cleanup_unconfirmed" })).toEqual({
        [sourceKey]: "unproven_launch",
        [launchKey]: "cleanup_unconfirmed",
      });
      expect(read({ ...bag, [launchKey]: undefined })).toEqual({
        [sourceKey]: "unproven_launch",
      });
      expect(read({ ...bag, [sourceKey]: "process_error_cleanup" })).toEqual({
        [sourceKey]: "process_error_cleanup",
      });
      expect(
        read(switching(bag, countKey, sourceKey, "process_error_cleanup")),
      ).toEqual({ [sourceKey]: "unproven_launch" });
      expect(
        read(switching(bag, countKey, launchKey, "cleanup_unconfirmed")),
      ).toEqual({ [sourceKey]: "unproven_launch" });
      const getter = jest.fn(() => "zero");
      expect(
        read(
          Object.defineProperty({ ...bag }, countKey, {
            enumerable: true,
            get: getter,
          }),
        ),
      ).toEqual(pathOnly);
      expect(getter).not.toHaveBeenCalled();
      expect(
        desktopStreamFenceProcessErrorSourceDiagnostic(
          fence,
          "unproven_launch",
          "cleanup_unconfirmed",
          "zero",
        ),
      ).not.toHaveProperty(countKey);
    });

    it("requires the same unproven launch source and origin after reading the path", () => {
      const other = { version: 1, source: "process_error_cleanup" };
      const timeout = { version: 1, origin: "owner_timeout" };
      for (const error of [
        { ...launchError, streamFenceProcessErrorSource: other },
        { ...launchError, streamFenceProcessErrorSource: undefined },
        switching(
          launchError,
          "streamFenceUnprovenLaunch",
          "streamFenceProcessErrorSource",
          other,
        ),
        switching(
          launchError,
          "streamFenceUnprovenLaunch",
          "streamFence",
          timeout,
        ),
      ]) {
        const parsed = parseNativeStreamFenceRejection(error);
        expect(parsed?.message).toBe(STOP_UNCONFIRMED);
        expect(parsed).not.toHaveProperty("unprovenLaunchPath");
      }
      const fence = desktopStreamFenceDiagnostic(
        authorizedUnknown,
        stopUnconfirmed,
        "owner_process_error",
      );
      const bag = {
        ...processErrorGroup,
        [sourceKey]: "unproven_launch",
        [launchKey]: launch.path,
      };
      for (const [key, after] of [
        [sourceKey, other.source],
        ["desktop_stream_fence_origin", timeout.origin],
      ]) {
        const result = readDesktopStreamFenceProcessErrorSourceDiagnostic(
          switching(bag, launchKey, key, after),
          fence,
          true,
        );
        expect(result).toEqual({ [sourceKey]: "unproven_launch" });
      }
    });

    it.each(["unproven_launch", "process_error_cleanup"])(
      "keeps the exact message and origin beside the closed %s source",
      (source) => {
        const parsed = parseNativeStreamFenceRejection({
          ...rejection(processError),
          streamFenceProcessErrorSource: { version: 1, source },
        });
        expect(parsed).toEqual({
          message: STOP_UNCONFIRMED,
          origin: "owner_process_error",
          processErrorSource: source,
        });
        const fence = desktopStreamFenceDiagnostic(
          authorizedUnknown,
          stopUnconfirmed,
          parsed!.origin,
        );
        expect(fence).toEqual(processErrorGroup);
        expect(
          desktopStreamFenceProcessErrorSourceDiagnostic(
            fence,
            parsed!.processErrorSource,
          ),
        ).toEqual({ [sourceKey]: source });
      },
    );

    it("drops only the source when reading it changed the validated origin", () => {
      const parsed = parseNativeStreamFenceRejection(
        switching(
          {
            ...rejection(processError),
            streamFenceProcessErrorSource: {
              version: 1,
              source: "unproven_launch",
            },
          },
          "streamFenceProcessErrorSource",
          "streamFence",
          { version: 1, origin: "owner_timeout" },
        ),
      );
      expect(parsed).toEqual({
        message: STOP_UNCONFIRMED,
        origin: "owner_process_error",
      });
    });

    it("reads the property only beside its acknowledged origin, unchanged by the read", () => {
      const fence = desktopStreamFenceDiagnostic(
        authorizedUnknown,
        stopUnconfirmed,
        "owner_process_error",
      );
      const bag = { ...processErrorGroup, [sourceKey]: "unproven_launch" };
      expect(
        readDesktopStreamFenceProcessErrorSourceDiagnostic(bag, fence, true),
      ).toEqual({ [sourceKey]: "unproven_launch" });
      // An unacknowledged terminal, another origin, a different parent bag
      // or a read that changed the origin never keeps it.
      expect(
        readDesktopStreamFenceProcessErrorSourceDiagnostic(bag, fence, false),
      ).toBeNull();
      const timeout = desktopStreamFenceDiagnostic(
        authorizedUnknown,
        stopUnconfirmed,
        "owner_timeout",
      );
      expect(
        desktopStreamFenceProcessErrorSourceDiagnostic(
          timeout,
          "unproven_launch",
        ),
      ).toBeNull();
      expect(
        readDesktopStreamFenceProcessErrorSourceDiagnostic(
          { ...bag, desktop_stream_fence_origin: "owner_timeout" },
          timeout,
          true,
        ),
      ).toBeNull();
      expect(
        readDesktopStreamFenceProcessErrorSourceDiagnostic(
          { ...bag, desktop_stream_fence_origin: "owner_timeout" },
          fence,
          true,
        ),
      ).toBeNull();
      expect(
        readDesktopStreamFenceProcessErrorSourceDiagnostic(
          switching(
            bag,
            sourceKey,
            "desktop_stream_fence_origin",
            "owner_timeout",
          ),
          fence,
          true,
        ),
      ).toBeNull();
      const getter = { ...processErrorGroup } as Record<string, unknown>;
      Object.defineProperty(getter, sourceKey, {
        enumerable: true,
        get() {
          throw new Error("PRIVATE");
        },
      });
      expect(
        readDesktopStreamFenceProcessErrorSourceDiagnostic(getter, fence, true),
      ).toBeNull();
    });
  });

  describe("cancel wait owner phase", () => {
    const phases = [
      "owner_pending",
      "owner_streaming",
      "stop_cleanup_tree_and_leader_pending",
      "stop_cleanup_tree_pending",
      "stop_cleanup_leader_pending",
      "owner_cleanup",
      "terminal_delivery",
      "released",
    ];
    const timedOut = { version: 1, origin: "cancel_wait_timeout" };
    const withPhase = (
      streamFenceCancelWaitOwnerPhase: unknown,
      streamFence: unknown = timedOut,
    ) => ({
      message: STOP_UNCONFIRMED,
      streamFence,
      streamFenceCancelWaitOwnerPhase,
    });
    const timedOutGroup = {
      desktop_stream_fence_version: 1,
      desktop_stream_fence_origin: "cancel_wait_timeout",
    };
    const phaseGroup = {
      desktop_stream_fence_cancel_wait_owner_phase_version: 1,
      desktop_stream_fence_cancel_wait_owner_phase: "stop_cleanup_tree_pending",
    };
    const fail = () => {
      throw new Error("PRIVATE");
    };

    it.each(phases)(
      "unwraps the exact message beside the timeout origin and its %s phase",
      (phase) => {
        const parsed = parseNativeStreamFenceRejection(
          withPhase({ version: 1, phase }),
        );
        expect(parsed).toEqual({
          message: STOP_UNCONFIRMED,
          origin: "cancel_wait_timeout",
          cancelWaitOwnerPhase: phase,
        });
        expect(Object.isFrozen(parsed)).toBe(true);
        const diagnostic = desktopStreamFenceDiagnostic(
          authorizedUnknown,
          stopUnconfirmed,
          parsed!.origin,
          null,
          null,
          parsed!.cancelWaitOwnerPhase,
        );
        expect(diagnostic).toEqual({
          ...timedOutGroup,
          desktop_stream_fence_cancel_wait_owner_phase_version: 1,
          desktop_stream_fence_cancel_wait_owner_phase: phase,
        });
        expect(Object.isFrozen(diagnostic)).toBe(true);
      },
    );

    it("keeps the origin alone from a native app without the sibling", () => {
      const parsed = parseNativeStreamFenceRejection(rejection(timedOut));
      expect(parsed).toEqual({
        message: STOP_UNCONFIRMED,
        origin: "cancel_wait_timeout",
      });
      expect(parsed).not.toHaveProperty("cancelWaitOwnerPhase");
      expect(
        desktopStreamFenceDiagnostic(
          authorizedUnknown,
          stopUnconfirmed,
          parsed!.origin,
          parsed!.cleanupFailure,
          parsed!.windowsTaskkill,
          parsed!.cancelWaitOwnerPhase,
        ),
      ).toEqual(timedOutGroup);
    });

    it.each<[string, () => unknown]>([
      ["an unlisted phase", () => ({ version: 1, phase: "PRIVATE" })],
      ["a numeric phase", () => ({ version: 1, phase: 0 })],
      [
        "an unsupported version",
        () => ({ version: 2, phase: "owner_streaming" }),
      ],
      ["a string version", () => ({ version: "1", phase: "owner_streaming" })],
      ["a missing version", () => ({ phase: "owner_streaming" })],
      ["a missing phase", () => ({ version: 1 })],
      [
        "an extra duration",
        () => ({ version: 1, phase: "owner_streaming", elapsedMs: 15_000 }),
      ],
      [
        "an extra PID",
        () => ({ version: 1, phase: "owner_streaming", pid: 4242 }),
      ],
      [
        "an inherited receipt",
        () => Object.create({ version: 1, phase: "owner_streaming" }),
      ],
      [
        "a null-prototype receipt",
        () =>
          Object.assign(Object.create(null), {
            version: 1,
            phase: "owner_streaming",
          }),
      ],
      ["a bare string", () => "owner_streaming"],
      ["null", () => null],
      [
        "a phase accessor",
        () =>
          Object.defineProperty({ version: 1 }, "phase", {
            enumerable: true,
            get: fail,
          }),
      ],
      [
        "a throwing proxy",
        () =>
          new Proxy(
            { version: 1, phase: "owner_streaming" },
            { get: fail, getOwnPropertyDescriptor: fail, ownKeys: fail },
          ),
      ],
    ])(
      "keeps the exact message and timeout origin beside %s",
      (_case, receipt) => {
        expect(parseNativeStreamFenceRejection(withPhase(receipt()))).toEqual({
          message: STOP_UNCONFIRMED,
          origin: "cancel_wait_timeout",
        });
      },
    );

    it("never reads the sibling beside any other or a malformed origin", () => {
      for (const streamFence of [
        { version: 1, origin: "owner_stop_requested" },
        { version: 1, origin: "owner_timeout" },
        { version: 1, origin: "owner_outcome_missing" },
        { version: 2, origin: "cancel_wait_timeout" },
        { version: 1, origin: "PRIVATE" },
      ]) {
        let reads = 0;
        const receipt = new Proxy(
          { version: 1, phase: "owner_streaming" },
          {
            getOwnPropertyDescriptor(target, key) {
              reads++;
              return Reflect.getOwnPropertyDescriptor(target, key);
            },
            ownKeys(target) {
              reads++;
              return Reflect.ownKeys(target);
            },
          },
        );
        const parsed = parseNativeStreamFenceRejection(
          withPhase(receipt, streamFence),
        );
        expect(parsed).not.toBeNull();
        expect(parsed).not.toHaveProperty("cancelWaitOwnerPhase");
        expect(reads).toBe(0);
      }
      // A stop request's leg stays exactly as before beside a phase sibling.
      expect(
        parseNativeStreamFenceRejection({
          ...withPhase(
            { version: 1, phase: "owner_streaming" },
            { version: 1, origin: "owner_stop_requested" },
          ),
          streamFenceCleanup: { version: 1, failure: "tree_unconfirmed" },
        }),
      ).toEqual({
        message: STOP_UNCONFIRMED,
        origin: "owner_stop_requested",
        cleanupFailure: "tree_unconfirmed",
      });
      // Any further key still rejects the whole shape.
      expect(
        parseNativeStreamFenceRejection({
          ...withPhase({ version: 1, phase: "owner_streaming" }),
          pid: 4242,
        }),
      ).toBeNull();
    });

    it("joins a listed phase only to a validated timeout origin", () => {
      for (const origin of origins.filter(
        (value) => value !== "cancel_wait_timeout",
      ))
        expect(
          desktopStreamFenceDiagnostic(
            authorizedUnknown,
            stopUnconfirmed,
            origin,
            null,
            null,
            "owner_streaming",
          ),
        ).toEqual({
          desktop_stream_fence_version: 1,
          desktop_stream_fence_origin: origin,
        });
      for (const phase of ["PRIVATE", "", 1, undefined, null, {}])
        expect(
          desktopStreamFenceDiagnostic(
            authorizedUnknown,
            stopUnconfirmed,
            "cancel_wait_timeout",
            null,
            null,
            phase,
          ),
        ).toEqual(timedOutGroup);
      // A cleanup leg never joins the timeout origin either.
      expect(
        desktopStreamFenceDiagnostic(
          authorizedUnknown,
          stopUnconfirmed,
          "cancel_wait_timeout",
          "tree_unconfirmed",
          { outcome: "output_error" },
          "owner_pending",
        ),
      ).toEqual({
        ...timedOutGroup,
        desktop_stream_fence_cancel_wait_owner_phase_version: 1,
        desktop_stream_fence_cancel_wait_owner_phase: "owner_pending",
      });
      expect(
        desktopStreamFenceDiagnostic(
          authorizedUnknown,
          null,
          "cancel_wait_timeout",
          null,
          null,
          "owner_pending",
        ),
      ).toBeNull();
    });

    it("reads the phase pair only beside the timeout origin on an acknowledged terminal", () => {
      const read = readDesktopStreamFenceDiagnostic(
        { ...timedOutGroup, ...phaseGroup, message: "PRIVATE" },
        authorizedUnknown,
        stopUnconfirmed,
        true,
      );
      expect(read).toEqual({ ...timedOutGroup, ...phaseGroup });
      expect(Object.isFrozen(read)).toBe(true);
      const stopGroup = {
        desktop_stream_fence_version: 1,
        desktop_stream_fence_origin: "owner_stop_requested",
      };
      for (const [base, acknowledged] of [
        [timedOutGroup, false],
        [timedOutGroup, undefined],
        [group, true],
        [stopGroup, true],
      ] as const) {
        let reads = 0;
        const counted = new Proxy(
          { ...base, ...phaseGroup },
          {
            getOwnPropertyDescriptor(target, key) {
              if (typeof key === "string" && key in phaseGroup) reads++;
              return Reflect.getOwnPropertyDescriptor(target, key);
            },
          },
        );
        expect(
          readDesktopStreamFenceDiagnostic(
            counted,
            authorizedUnknown,
            stopUnconfirmed,
            acknowledged,
          ),
        ).toEqual(base);
        expect(reads).toBe(0);
      }
    });

    it("drops only an invalid or hostile phase pair", () => {
      let gets = 0;
      const accessor = { ...timedOutGroup } as Record<string, unknown>;
      for (const key of Object.keys(phaseGroup))
        Object.defineProperty(accessor, key, {
          enumerable: true,
          get() {
            gets++;
            return phaseGroup[key as keyof typeof phaseGroup];
          },
        });
      for (const source of [
        { ...timedOutGroup },
        {
          ...timedOutGroup,
          ...phaseGroup,
          desktop_stream_fence_cancel_wait_owner_phase_version: 2,
        },
        {
          ...timedOutGroup,
          ...phaseGroup,
          desktop_stream_fence_cancel_wait_owner_phase_version: "1",
        },
        {
          ...timedOutGroup,
          ...phaseGroup,
          desktop_stream_fence_cancel_wait_owner_phase: "PRIVATE",
        },
        {
          ...timedOutGroup,
          desktop_stream_fence_cancel_wait_owner_phase_version: 1,
        },
        Object.assign(Object.create(phaseGroup), timedOutGroup),
        accessor,
        new Proxy(
          { ...timedOutGroup, ...phaseGroup },
          {
            get: fail,
            getOwnPropertyDescriptor(target, key) {
              if (typeof key === "string" && key in phaseGroup) fail();
              return Reflect.getOwnPropertyDescriptor(target, key);
            },
          },
        ),
      ])
        expect(
          readDesktopStreamFenceDiagnostic(
            source,
            authorizedUnknown,
            stopUnconfirmed,
            true,
          ),
        ).toEqual(timedOutGroup);
      expect(gets).toBe(0);
    });
  });
});

describe("desktopInvocationAdmissionDiagnostic", () => {
  const admissionReasons = [
    "update_state_unavailable",
    "update_installing",
    "stdin_size_limit",
    "stdin_encoding_invalid",
    "command_state_lock_poisoned",
    "command_already_running",
  ];

  it.each(admissionReasons)(
    "refines execution_admission from every native command set with %s",
    (admission) => {
      for (const adapter of [
        "authorized_native",
        "compatibility_native",
        "published_legacy_native",
      ]) {
        const group = desktopInvocationAdmissionDiagnostic(
          desktopInvocationRejectionDiagnostic("execution_admission", adapter),
          admission,
        );
        expect(group).toEqual({
          desktop_invocation_admission_version: 1,
          desktop_invocation_admission_reason: admission,
        });
        expect(Object.isFrozen(group)).toBe(true);
      }
    },
  );

  it("never refines another class, or no class", () => {
    for (const [reason, adapter] of [
      ["spawn_failed", "authorized_native"],
      ["unknown", "authorized_native"],
      ["unknown", "not_selected"],
      ["authorization_unavailable", "authorized_native"],
    ])
      expect(
        desktopInvocationAdmissionDiagnostic(
          desktopInvocationRejectionDiagnostic(reason, adapter),
          "command_already_running",
        ),
      ).toBeNull();
    expect(
      desktopInvocationAdmissionDiagnostic(null, "command_already_running"),
    ).toBeNull();
  });

  it.each<[string, unknown]>([
    ["no admission class", null],
    ["an undefined admission class", undefined],
    ["an unlisted admission class", "unknown"],
    ["a raw native message", "Command is already running"],
    ["a private value", "PRIVATE"],
    ["a number", 1],
  ])("builds nothing for %s", (_case, admission) => {
    expect(
      desktopInvocationAdmissionDiagnostic(
        desktopInvocationRejectionDiagnostic(
          "execution_admission",
          "authorized_native",
        ),
        admission,
      ),
    ).toBeNull();
  });
});

describe("readDesktopInvocationAdmissionDiagnostic", () => {
  const rejection = desktopInvocationRejectionDiagnostic(
    "execution_admission",
    "authorized_native",
  );
  const group = {
    desktop_invocation_admission_version: 1,
    desktop_invocation_admission_reason: "stdin_encoding_invalid",
  };

  it("copies only the complete group's data values", () => {
    const read = readDesktopInvocationAdmissionDiagnostic(
      { ...group, stdin: "PRIVATE", message: "PRIVATE" },
      rejection,
    );
    expect(read).toEqual(group);
    expect(Object.isFrozen(read)).toBe(true);
  });

  it.each<[string, unknown]>([
    ["no source", undefined],
    ["a string source", "PRIVATE"],
    ["an empty bag", {}],
    [
      "a missing reason",
      { ...group, desktop_invocation_admission_reason: undefined },
    ],
    [
      "a missing version",
      { ...group, desktop_invocation_admission_version: undefined },
    ],
    [
      "an unsupported version",
      { ...group, desktop_invocation_admission_version: 2 },
    ],
    [
      "a string version",
      { ...group, desktop_invocation_admission_version: "1" },
    ],
    [
      "a raw native message as reason",
      {
        ...group,
        desktop_invocation_admission_reason: "Invalid command stdin encoding",
      },
    ],
    [
      "an inherited group",
      Object.create(group as object) as Record<string, unknown>,
    ],
  ])("reads nothing for %s", (_case, source) => {
    expect(
      readDesktopInvocationAdmissionDiagnostic(source, rejection),
    ).toBeNull();
  });

  it("reads nothing without a validated execution_admission class", () => {
    for (const other of [
      null,
      desktopInvocationRejectionDiagnostic("spawn_failed", "authorized_native"),
      desktopInvocationRejectionDiagnostic("unknown", "not_selected"),
    ])
      expect(
        readDesktopInvocationAdmissionDiagnostic({ ...group }, other),
      ).toBeNull();
  });

  it("never runs an accessor and survives a throwing proxy", () => {
    let reads = 0;
    const accessor = { ...group };
    Object.defineProperty(accessor, "desktop_invocation_admission_reason", {
      enumerable: true,
      get() {
        reads++;
        return "stdin_encoding_invalid";
      },
    });
    expect(
      readDesktopInvocationAdmissionDiagnostic(accessor, rejection),
    ).toBeNull();
    expect(reads).toBe(0);
    const fail = () => {
      throw new Error("PRIVATE");
    };
    expect(
      readDesktopInvocationAdmissionDiagnostic(
        new Proxy(
          { ...group },
          { get: fail, getOwnPropertyDescriptor: fail, ownKeys: fail },
        ),
        rejection,
      ),
    ).toBeNull();
  });
});

describe("spawn OS code hint group", () => {
  const nativeAdapters = [
    "authorized_native",
    "compatibility_native",
    "published_legacy_native",
  ];
  const spawnFailed = desktopInvocationRejectionDiagnostic(
    "spawn_failed",
    "authorized_native",
  );
  const group = {
    desktop_invocation_spawn_hint_version: 1,
    desktop_invocation_spawn_os_code_hint: "code_267",
  };

  it("refines spawn_failed from every native command set", () => {
    for (const adapter of nativeAdapters)
      for (const hint of ["code_2", "unrecognized"]) {
        const built = desktopInvocationSpawnHintDiagnostic(
          desktopInvocationRejectionDiagnostic("spawn_failed", adapter),
          hint,
        );
        expect(built).toEqual({
          desktop_invocation_spawn_hint_version: 1,
          desktop_invocation_spawn_os_code_hint: hint,
        });
        expect(Object.isFrozen(built)).toBe(true);
      }
  });

  it.each<[string, unknown, unknown]>([
    ["no class", null, "code_2"],
    [
      "an admission class",
      desktopInvocationRejectionDiagnostic(
        "execution_admission",
        "authorized_native",
      ),
      "code_2",
    ],
    [
      "an unknown class",
      desktopInvocationRejectionDiagnostic("unknown", "authorized_native"),
      "unrecognized",
    ],
    [
      "an unselected class",
      desktopInvocationRejectionDiagnostic("unknown", "not_selected"),
      "unrecognized",
    ],
    // A forged spawn class without a selected command set never qualifies.
    [
      "an unvalidated unselected spawn class",
      {
        desktop_invocation_rejection_version: 1,
        desktop_invocation_rejection_reason: "spawn_failed",
        desktop_invocation_rejection_adapter: "not_selected",
      },
      "code_2",
    ],
    ["no hint", spawnFailed, null],
    ["an arbitrary code", spawnFailed, "code_4"],
    ["a numeric code", spawnFailed, 2],
    ["a raw suffix", spawnFailed, "(os error 2)"],
    ["a private value", spawnFailed, "PRIVATE"],
  ])("builds nothing for %s", (_case, rejection, hint) => {
    expect(
      desktopInvocationSpawnHintDiagnostic(
        rejection as DesktopInvocationRejectionDiagnostic | null,
        hint,
      ),
    ).toBeNull();
  });

  it("reads only the complete group's data values", () => {
    const read = readDesktopInvocationSpawnHintDiagnostic(
      { ...group, message: "PRIVATE", cwd: "PRIVATE" },
      spawnFailed,
    );
    expect(read).toEqual(group);
    expect(Object.isFrozen(read)).toBe(true);
  });

  it.each<[string, unknown]>([
    ["no source", undefined],
    ["a string source", "PRIVATE"],
    ["an empty bag", {}],
    [
      "a missing hint",
      { ...group, desktop_invocation_spawn_os_code_hint: undefined },
    ],
    [
      "a missing version",
      { ...group, desktop_invocation_spawn_hint_version: undefined },
    ],
    [
      "a string version",
      { ...group, desktop_invocation_spawn_hint_version: "1" },
    ],
    [
      "an unsupported version",
      { ...group, desktop_invocation_spawn_hint_version: 2 },
    ],
    [
      "an unlisted code",
      { ...group, desktop_invocation_spawn_os_code_hint: "code_1" },
    ],
    [
      "a raw suffix",
      { ...group, desktop_invocation_spawn_os_code_hint: " (os error 267)" },
    ],
    [
      "an inherited group",
      Object.create(group as object) as Record<string, unknown>,
    ],
  ])("reads nothing for %s", (_case, source) => {
    expect(
      readDesktopInvocationSpawnHintDiagnostic(source, spawnFailed),
    ).toBeNull();
  });

  it("never reads a source without a validated selected spawn_failed class", () => {
    const fail = () => {
      throw new Error("PRIVATE");
    };
    // Any descriptor read would throw; the gate must come first.
    const hostile = new Proxy(
      { ...group },
      { get: fail, getOwnPropertyDescriptor: fail, ownKeys: fail },
    );
    let reads = 0;
    const counted = new Proxy(
      { ...group },
      {
        getOwnPropertyDescriptor(target, key) {
          reads++;
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      },
    );
    for (const other of [
      null,
      desktopInvocationRejectionDiagnostic(
        "execution_admission",
        "authorized_native",
      ),
      desktopInvocationRejectionDiagnostic("unknown", "not_selected"),
    ]) {
      expect(
        readDesktopInvocationSpawnHintDiagnostic(hostile, other),
      ).toBeNull();
      expect(
        readDesktopInvocationSpawnHintDiagnostic(counted, other),
      ).toBeNull();
    }
    expect(reads).toBe(0);
  });

  it("never runs an accessor and survives a throwing proxy", () => {
    let reads = 0;
    const accessor = { ...group };
    Object.defineProperty(accessor, "desktop_invocation_spawn_os_code_hint", {
      enumerable: true,
      get() {
        reads++;
        return "code_2";
      },
    });
    expect(
      readDesktopInvocationSpawnHintDiagnostic(accessor, spawnFailed),
    ).toBeNull();
    expect(reads).toBe(0);
    const fail = () => {
      throw new Error("PRIVATE");
    };
    expect(
      readDesktopInvocationSpawnHintDiagnostic(
        new Proxy(
          { ...group },
          { get: fail, getOwnPropertyDescriptor: fail, ownKeys: fail },
        ),
        spawnFailed,
      ),
    ).toBeNull();
  });
});

describe("desktopInvocationRejectionDiagnostic", () => {
  it.each([
    "authorization_id_invalid",
    "authorization_precondition",
    "authorization_unavailable",
    "authorization_not_approved",
    "authorization_response_invalid",
    "operation_rejected",
  ])("accepts %s only from the authorized command", (reason) => {
    expect(
      desktopInvocationRejectionDiagnostic(reason, "authorized_native"),
    ).toEqual({
      desktop_invocation_rejection_version: 1,
      desktop_invocation_rejection_reason: reason,
      desktop_invocation_rejection_adapter: "authorized_native",
    });
    for (const adapter of [
      "compatibility_native",
      "published_legacy_native",
      "not_selected",
    ])
      expect(desktopInvocationRejectionDiagnostic(reason, adapter)).toBeNull();
  });

  it("accepts only unknown when no command set was selected", () => {
    expect(
      desktopInvocationRejectionDiagnostic("unknown", "not_selected"),
    ).toEqual({
      desktop_invocation_rejection_version: 1,
      desktop_invocation_rejection_reason: "unknown",
      desktop_invocation_rejection_adapter: "not_selected",
    });
    for (const reason of ["execution_admission", "spawn_failed"])
      expect(
        desktopInvocationRejectionDiagnostic(reason, "not_selected"),
      ).toBeNull();
  });

  it.each(["execution_admission", "spawn_failed", "unknown"])(
    "accepts %s from every native command set",
    (reason) => {
      for (const adapter of [
        "authorized_native",
        "compatibility_native",
        "published_legacy_native",
      ]) {
        const group = desktopInvocationRejectionDiagnostic(reason, adapter);
        expect(group).toMatchObject({
          desktop_invocation_rejection_reason: reason,
          desktop_invocation_rejection_adapter: adapter,
        });
        expect(Object.isFrozen(group)).toBe(true);
      }
    },
  );

  it.each<[unknown, unknown]>([
    ["unknown", undefined],
    ["unknown", "legacy_loopback"],
    ["unknown", "PRIVATE"],
    ["PRIVATE", "authorized_native"],
    ["Desktop operation was not authorized", "authorized_native"],
    [undefined, "authorized_native"],
  ])("builds nothing for reason %p and adapter %p", (reason, adapter) => {
    expect(desktopInvocationRejectionDiagnostic(reason, adapter)).toBeNull();
  });
});

describe("readDesktopInvocationRejectionDiagnostic", () => {
  const group = {
    desktop_invocation_rejection_version: 1,
    desktop_invocation_rejection_reason: "authorization_not_approved",
    desktop_invocation_rejection_adapter: "authorized_native",
  };

  it("copies only the complete group's data values", () => {
    const read = readDesktopInvocationRejectionDiagnostic({
      ...group,
      message: "PRIVATE",
    });
    expect(read).toEqual(group);
    expect(Object.isFrozen(read)).toBe(true);
  });

  it.each<[string, unknown]>([
    ["no source", undefined],
    ["a string source", "PRIVATE"],
    ["an empty bag", {}],
    [
      "a missing reason",
      { ...group, desktop_invocation_rejection_reason: undefined },
    ],
    [
      "a missing adapter",
      { ...group, desktop_invocation_rejection_adapter: undefined },
    ],
    [
      "a missing version",
      { ...group, desktop_invocation_rejection_version: undefined },
    ],
    [
      "an unsupported version",
      { ...group, desktop_invocation_rejection_version: 2 },
    ],
    [
      "a string version",
      { ...group, desktop_invocation_rejection_version: "1" },
    ],
    [
      "a raw native message as reason",
      {
        ...group,
        desktop_invocation_rejection_reason:
          "Desktop operation was not authorized",
      },
    ],
    [
      "an authorization reason from a legacy command",
      {
        ...group,
        desktop_invocation_rejection_adapter: "published_legacy_native",
      },
    ],
    [
      "the file loopback adapter",
      {
        ...group,
        desktop_invocation_rejection_reason: "unknown",
        desktop_invocation_rejection_adapter: "legacy_loopback",
      },
    ],
    [
      "a native class without a selected command set",
      {
        ...group,
        desktop_invocation_rejection_reason: "spawn_failed",
        desktop_invocation_rejection_adapter: "not_selected",
      },
    ],
    [
      "an inherited group",
      Object.create(group as object) as Record<string, unknown>,
    ],
  ])("reads nothing for %s", (_case, source) => {
    expect(readDesktopInvocationRejectionDiagnostic(source)).toBeNull();
  });

  it("never runs an accessor and survives a throwing proxy", () => {
    let reads = 0;
    const accessor = { ...group };
    Object.defineProperty(accessor, "desktop_invocation_rejection_reason", {
      enumerable: true,
      get() {
        reads++;
        return "unknown";
      },
    });
    expect(readDesktopInvocationRejectionDiagnostic(accessor)).toBeNull();
    expect(reads).toBe(0);
    const fail = () => {
      throw new Error("PRIVATE");
    };
    expect(
      readDesktopInvocationRejectionDiagnostic(
        new Proxy(
          { ...group },
          { get: fail, getOwnPropertyDescriptor: fail, ownKeys: fail },
        ),
      ),
    ).toBeNull();
  });
});
