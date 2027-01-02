/** @jest-environment node */
import { afterEach, describe, expect, it } from "@jest/globals";
import type { UIMessage } from "ai";
import { MAX_TOKENS_PAID } from "@/lib/token-limits";

process.env.NEXT_PUBLIC_CONVEX_URL = "https://example.convex.cloud";

const sharedMutation = jest.fn();
const sharedQuery = jest.fn();
const sharedAction = jest.fn();
const sharedPhEvent = jest.fn();
const sharedModerate = jest.fn();
const sharedCompactMessageForStorage = jest.fn();
const actualMessagePersistenceDiagnostics = jest.requireActual<
  typeof import("../message-persistence-diagnostics")
>("../message-persistence-diagnostics");
const actualConvexValueSanitizer = jest.requireActual<
  typeof import("../convex-value-sanitizer")
>("../convex-value-sanitizer");
const sharedGetMessagePersistenceDiagnostics = jest.fn(
  actualMessagePersistenceDiagnostics.getMessagePersistenceDiagnostics,
);
const sharedSanitizeForConvexValue = jest.fn(
  actualConvexValueSanitizer.sanitizeForConvexValue,
);

jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("../message-persistence-diagnostics", () => ({
  getMessagePersistenceDiagnostics: (...args: unknown[]) =>
    sharedGetMessagePersistenceDiagnostics(
      ...(args as Parameters<
        typeof actualMessagePersistenceDiagnostics.getMessagePersistenceDiagnostics
      >),
    ),
}));
jest.mock("../convex-value-sanitizer", () => ({
  sanitizeForConvexValue: (...args: unknown[]) =>
    sharedSanitizeForConvexValue(
      ...(args as Parameters<
        typeof actualConvexValueSanitizer.sanitizeForConvexValue
      >),
    ),
}));
jest.mock("@/lib/moderation", () => ({
  getModerationResult: (...args: unknown[]) => sharedModerate(...args),
}));
jest.mock("convex/browser", () => ({
  ConvexHttpClient: class {
    mutation = (...args: unknown[]) => sharedMutation(...args);
    query = (...args: unknown[]) => sharedQuery(...args);
    action = (...args: unknown[]) => sharedAction(...args);
  },
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    event: (...args: unknown[]) => sharedPhEvent(...args),
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
    flush: jest.fn(),
  },
}));
jest.mock("@/lib/chat/compaction/prune-tool-outputs", () => ({
  compactMessageForStorage: (...args: unknown[]) =>
    sharedCompactMessageForStorage(...args),
}));

const UNLOADED_SERVICE_KEY = Symbol("unloaded-service-key");
let actionsModule: typeof import("../actions") | undefined;
let loadedServiceKey: string | undefined | typeof UNLOADED_SERVICE_KEY =
  UNLOADED_SERVICE_KEY;

const loadSaveMessageWithMocks = async () => {
  process.env.NEXT_PUBLIC_CONVEX_URL = "https://example.convex.cloud";

  sharedMutation.mockReset().mockResolvedValue({ id: "message-1" });
  sharedQuery.mockReset();
  sharedAction.mockReset();
  sharedPhEvent.mockReset();
  sharedModerate.mockReset().mockResolvedValue({
    shouldUncensorResponse: false,
    allowsFreeAbliteration: false,
    moderationText: "",
  });
  sharedGetMessagePersistenceDiagnostics
    .mockReset()
    .mockImplementation(
      actualMessagePersistenceDiagnostics.getMessagePersistenceDiagnostics,
    );
  sharedSanitizeForConvexValue
    .mockReset()
    .mockImplementation(actualConvexValueSanitizer.sanitizeForConvexValue);
  sharedCompactMessageForStorage
    .mockReset()
    .mockImplementation((message: any) => {
      const sizeBytes = JSON.stringify(message.parts).length;
      return {
        message,
        compacted: false,
        beforeSizeBytes: sizeBytes,
        afterSizeBytes: sizeBytes,
        strippedUiOnlyFields: false,
        prunedCount: 0,
      };
    });

  const currentServiceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
  if (!actionsModule || loadedServiceKey !== currentServiceKey) {
    jest.resetModules();
    actionsModule = await import("../actions");
    loadedServiceKey = currentServiceKey;
  }
  const {
    commitFreeAskRegenerateChain,
    deleteAllChatsForBackend,
    deleteChatForBackend,
    fenceAndGetActiveAgentResourcesForUser,
    getChatById,
    getProjectById,
    getMessagesByChatId,
    getNotes,
    handleInitialChatAndUserMessage,
    saveChat,
    saveMessage,
    setActiveTriggerRun,
    updateChat,
    updateChatTitle,
    validateFreeAskRegenerateChain,
  } = actionsModule;
  return {
    commitFreeAskRegenerateChain,
    deleteAllChatsForBackend,
    deleteChatForBackend,
    validateFreeAskRegenerateChain,
    fenceAndGetActiveAgentResourcesForUser,
    getChatById,
    getProjectById,
    getMessagesByChatId,
    getNotes,
    handleInitialChatAndUserMessage,
    mockCompactMessageForStorage: sharedCompactMessageForStorage,
    mockMutation: sharedMutation,
    mockPhEvent: sharedPhEvent,
    mockModerate: sharedModerate,
    mockQuery: sharedQuery,
    saveChat,
    saveMessage,
    setActiveTriggerRun,
    updateChat,
    updateChatTitle,
  };
};

describe("deferred free Ask regeneration chain callers", () => {
  const originalServiceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
  afterEach(() => {
    if (originalServiceKey === undefined)
      delete process.env.CONVEX_SERVICE_ROLE_KEY;
    else process.env.CONVEX_SERVICE_ROLE_KEY = originalServiceKey;
  });
  const load = async () => {
    process.env.CONVEX_SERVICE_ROLE_KEY = "server-only-service-key";
    return loadSaveMessageWithMocks();
  };

  const mismatch = () =>
    Object.assign(new Error("ConvexError"), {
      data: { code: "REGENERATE_CHAIN_MISMATCH", message: "changed" },
    }) as never;
  const todos = [{ id: "t1", content: "Retest", status: "pending" as const }];

  it("validates read-only with the server's own service key and the exact chain", async () => {
    const { validateFreeAskRegenerateChain, mockQuery, mockMutation } =
      await load();
    mockQuery.mockResolvedValueOnce(null as never);

    await validateFreeAskRegenerateChain({
      chatId: "chat-1",
      userId: "user-1",
      expectedAssistantIds: ["a1", "a2"],
    });

    expect(mockMutation).not.toHaveBeenCalled();
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockQuery.mock.calls[0][1]).toEqual({
      serviceKey: "server-only-service-key",
      chatId: "chat-1",
      userId: "user-1",
      expectedAssistantIds: ["a1", "a2"],
    });
  });

  it("commits with the saved replacement and final todos without forcing resetSummary", async () => {
    const { commitFreeAskRegenerateChain, mockMutation } = await load();
    mockMutation.mockResolvedValueOnce(null as never);

    await commitFreeAskRegenerateChain({
      chatId: "chat-1",
      userId: "user-1",
      expectedAssistantIds: ["a1", "a2"],
      replacementAssistantId: "r1",
      todos,
    });

    expect(mockMutation).toHaveBeenCalledTimes(1);
    expect(mockMutation.mock.calls[0][1]).toEqual({
      serviceKey: "server-only-service-key",
      chatId: "chat-1",
      userId: "user-1",
      expectedAssistantIds: ["a1", "a2"],
      replacementAssistantId: "r1",
      todos,
    });
  });

  it("commit forwards the server's superseded primary attempt only when given", async () => {
    const { commitFreeAskRegenerateChain, mockMutation } = await load();
    mockMutation.mockResolvedValue(null as never);
    const base = {
      chatId: "chat-1",
      userId: "user-1",
      expectedAssistantIds: ["a1"],
      replacementAssistantId: "retry-1",
    };

    await commitFreeAskRegenerateChain({
      ...base,
      supersededAssistantId: "primary-1",
    });
    await commitFreeAskRegenerateChain(base);

    expect(mockMutation.mock.calls[0][1]).toMatchObject({
      replacementAssistantId: "retry-1",
      supersededAssistantId: "primary-1",
    });
    expect(mockMutation.mock.calls[0][1]).not.toHaveProperty("resetSummary");
    expect(mockMutation.mock.calls[1][1]).not.toHaveProperty(
      "supersededAssistantId",
    );
  });

  it("commit omits todos when none were given", async () => {
    const { commitFreeAskRegenerateChain, mockMutation } = await load();
    mockMutation.mockResolvedValueOnce(null as never);
    await commitFreeAskRegenerateChain({
      chatId: "chat-1",
      userId: "user-1",
      expectedAssistantIds: ["a1"],
      replacementAssistantId: "r1",
    });
    expect(mockMutation.mock.calls[0][1]).not.toHaveProperty("todos");
  });

  it.each(["validate", "commit"] as const)(
    "%s turns a changed chain into a definitive, recoverable chat refusal",
    async (phase) => {
      const loaded = await load();
      const args = {
        chatId: "chat-1",
        userId: "user-1",
        expectedAssistantIds: ["a1"],
      };
      const call =
        phase === "validate"
          ? (loaded.mockQuery.mockRejectedValueOnce(mismatch()),
            loaded.validateFreeAskRegenerateChain(args))
          : (loaded.mockMutation.mockRejectedValueOnce(mismatch()),
            loaded.commitFreeAskRegenerateChain({
              ...args,
              replacementAssistantId: "r1",
            }));

      await expect(call).rejects.toMatchObject({
        type: "bad_request",
        surface: "chat",
        metadata: { regenerate_chain_mismatch: true },
      });
    },
  );

  it("maps an ownership refusal to forbidden, not a chain mismatch", async () => {
    const { validateFreeAskRegenerateChain, mockQuery } = await load();
    jest.spyOn(console, "warn").mockImplementation(() => {});
    mockQuery.mockRejectedValueOnce(
      Object.assign(new Error("ConvexError"), {
        data: { code: "CHAT_UNAUTHORIZED", message: "no" },
      }) as never,
    );

    const error = await validateFreeAskRegenerateChain({
      chatId: "chat-1",
      userId: "user-1",
      expectedAssistantIds: ["a1"],
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ type: "forbidden", surface: "chat" });
    expect(error).not.toMatchObject({
      metadata: { regenerate_chain_mismatch: true },
    });
  });

  it("never exposes the service key in a refusal or its logs", async () => {
    const {
      validateFreeAskRegenerateChain,
      commitFreeAskRegenerateChain,
      mockQuery,
      mockMutation,
    } = await load();
    const logged: string[] = [];
    for (const method of ["warn", "error", "info", "log"] as const)
      jest.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(" "));
      });
    mockQuery.mockRejectedValueOnce(mismatch());
    mockQuery.mockRejectedValueOnce(new Error("upstream 500") as never);
    mockMutation.mockRejectedValueOnce(mismatch());
    mockMutation.mockRejectedValueOnce(new Error("upstream 500") as never);
    const args = {
      chatId: "chat-1",
      userId: "user-1",
      expectedAssistantIds: ["a1"],
    };

    const errors = await Promise.all([
      validateFreeAskRegenerateChain(args).catch((caught: unknown) => caught),
      validateFreeAskRegenerateChain(args).catch((caught: unknown) => caught),
      commitFreeAskRegenerateChain({
        ...args,
        replacementAssistantId: "r1",
      }).catch((caught: unknown) => caught),
      commitFreeAskRegenerateChain({
        ...args,
        replacementAssistantId: "r1",
      }).catch((caught: unknown) => caught),
    ]);
    const visible = JSON.stringify(
      errors.map((error) => ({
        message: (error as Error).message,
        cause: (error as { cause?: unknown }).cause,
        metadata: (error as { metadata?: unknown }).metadata,
      })),
    );
    expect(visible).not.toContain("server-only-service-key");
    expect(logged.join("\n")).not.toContain("server-only-service-key");
    jest.restoreAllMocks();
  });
});

describe("getChatById retry result diagnostics", () => {
  it.each([
    ["00000000-0000-4000-8000-000000000001", { privateResult: "do not log" }],
    ["private request value", null],
  ])(
    "reports a returned read after an existing retry: %s",
    async (id, result) => {
      const { getChatById, mockQuery, mockMutation } =
        await loadSaveMessageWithMocks();
      mockQuery
        .mockRejectedValueOnce(new TypeError("fetch failed") as never)
        .mockResolvedValueOnce(result as never);
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      const info = jest.spyOn(console, "info").mockImplementation(() => {});
      try {
        await expect(getChatById({ id })).resolves.toBe(result);
        expect(mockQuery).toHaveBeenCalledTimes(2);
        expect(mockQuery.mock.calls[0][1]).toBe(mockQuery.mock.calls[1][1]);
        expect(mockMutation).not.toHaveBeenCalled();
        expect(info).toHaveBeenCalledTimes(1);
        const event = JSON.parse(String(info.mock.calls[0][0]));
        expect(event).toMatchObject({
          event: "chat_fetch_retry_result",
          db_operation: "chats.getChatById",
          outcome: "read_succeeded",
          attempts: 2,
          retry_reason: "network_fetch_failed",
        });
        expect(event.chat_id).toBe(id.startsWith("00000000") ? id : undefined);
        expect(Object.keys(event).sort()).toEqual(
          [
            "level",
            "event",
            "service",
            "timestamp",
            "db_operation",
            "outcome",
            "attempts",
            "retry_reason",
            ...(result === null ? [] : ["chat_id"]),
          ].sort(),
        );
        expect(JSON.stringify(event)).not.toMatch(
          /private request value|privateResult|do not log|serviceKey|fetch failed/,
        );
      } finally {
        warn.mockRestore();
        info.mockRestore();
      }
    },
  );

  it("never serializes an object that coerces to an identifier", async () => {
    const { getChatById, mockQuery } = await loadSaveMessageWithMocks();
    const id = {
      toString: () => "00000000-0000-4000-8000-000000000001",
      privateContent: "do not log",
    };
    mockQuery
      .mockRejectedValueOnce(new TypeError("fetch failed") as never)
      .mockResolvedValueOnce(null as never);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    try {
      await expect(
        getChatById({ id: id as unknown as string }),
      ).resolves.toBeNull();
      expect(info).toHaveBeenCalledTimes(1);
      const event = JSON.parse(String(info.mock.calls[0][0]));
      expect(event).not.toHaveProperty("chat_id");
      expect(JSON.stringify(event)).not.toMatch(/privateContent|do not log/);
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("reports exhaustion once without adding attempts or replacing the database error", async () => {
    const { getChatById, mockQuery } = await loadSaveMessageWithMocks();
    mockQuery.mockRejectedValue(new TypeError("fetch failed") as never);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    try {
      await expect(getChatById({ id: "chat-1" })).rejects.toMatchObject({
        type: "offline",
        surface: "database",
        statusCode: 503,
        metadata: {
          db_operation: "chats.getChatById",
          db_retry_reason: "network_fetch_failed",
        },
      });
      expect(mockQuery).toHaveBeenCalledTimes(3);
      expect(info).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(info.mock.calls[0][0]))).toMatchObject({
        event: "chat_fetch_retry_result",
        outcome: "retry_exhausted",
        attempts: 3,
      });
    } finally {
      warn.mockRestore();
      error.mockRestore();
      info.mockRestore();
    }
  });

  it("distinguishes a later authorization rejection without retrying it", async () => {
    const { getChatById, mockQuery } = await loadSaveMessageWithMocks();
    mockQuery
      .mockRejectedValueOnce(new TypeError("fetch failed") as never)
      .mockRejectedValueOnce(
        Object.assign(new Error("private guard"), {
          data: { code: "CHAT_UNAUTHORIZED" },
        }) as never,
      );
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    try {
      await expect(getChatById({ id: "chat-1" })).rejects.toMatchObject({
        type: "forbidden",
        surface: "chat",
      });
      expect(mockQuery).toHaveBeenCalledTimes(2);
      expect(info).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(info.mock.calls[0][0]))).toMatchObject({
        outcome: "non_retryable_error",
        attempts: 2,
      });
      expect(String(info.mock.calls[0][0])).not.toContain("private guard");
    } finally {
      warn.mockRestore();
      error.mockRestore();
      info.mockRestore();
    }
  });

  it("keeps first-attempt reads quiet", async () => {
    const { getChatById, mockQuery } = await loadSaveMessageWithMocks();
    mockQuery.mockResolvedValueOnce(null as never);
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    try {
      await expect(getChatById({ id: "chat-1" })).resolves.toBeNull();
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(info).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
    }
  });

  it.each([true, false])(
    "preserves the read outcome when diagnostic logging throws: recovered=%s",
    async (recovered) => {
      const { getChatById, mockQuery } = await loadSaveMessageWithMocks();
      mockQuery.mockRejectedValue(new TypeError("fetch failed") as never);
      if (recovered)
        mockQuery
          .mockRejectedValueOnce(new TypeError("fetch failed") as never)
          .mockResolvedValueOnce(null as never);
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      const error = jest.spyOn(console, "error").mockImplementation(() => {});
      const info = jest.spyOn(console, "info").mockImplementation(() => {
        throw new Error("diagnostic unavailable");
      });
      try {
        const read = getChatById({ id: "chat-1" });
        if (recovered) await expect(read).resolves.toBeNull();
        else
          await expect(read).rejects.toMatchObject({
            type: "offline",
            surface: "database",
          });
        expect(mockQuery).toHaveBeenCalledTimes(recovered ? 2 : 3);
        expect(info).toHaveBeenCalledTimes(1);
      } finally {
        warn.mockRestore();
        error.mockRestore();
        info.mockRestore();
      }
    },
  );
});

describe("getChatById response-body termination", () => {
  const parseLines = (spy: { mock: { calls: unknown[][] } }) =>
    spy.mock.calls.map(([line]) => JSON.parse(String(line)));

  it("retries a terminated body on the final allowed attempt and returns a later null read", async () => {
    const { getChatById, mockQuery, mockMutation } =
      await loadSaveMessageWithMocks();
    mockQuery
      .mockRejectedValueOnce(new TypeError("terminated") as never)
      .mockRejectedValueOnce(new TypeError("terminated") as never)
      .mockResolvedValueOnce(null as never);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    try {
      await expect(getChatById({ id: "chat-1" })).resolves.toBeNull();
      expect(mockQuery).toHaveBeenCalledTimes(3);
      expect(mockQuery.mock.calls[2][1]).toBe(mockQuery.mock.calls[0][1]);
      expect(mockMutation).not.toHaveBeenCalled();
      expect(parseLines(warn)).toEqual([
        expect.objectContaining({
          event: "chat_fetch_retry_scheduled",
          retry_reason: "network_response_terminated",
          attempt: 1,
        }),
        expect.objectContaining({
          event: "chat_fetch_retry_scheduled",
          retry_reason: "network_response_terminated",
          attempt: 2,
        }),
      ]);
      expect(parseLines(info)).toEqual([
        expect.objectContaining({
          event: "chat_fetch_retry_result",
          outcome: "read_succeeded",
          attempts: 3,
          retry_reason: "network_response_terminated",
        }),
      ]);
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("rejects after three terminated bodies as a database availability error", async () => {
    const { getChatById, mockQuery } = await loadSaveMessageWithMocks();
    mockQuery.mockRejectedValue(new TypeError("terminated") as never);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    try {
      await expect(getChatById({ id: "chat-1" })).rejects.toMatchObject({
        type: "offline",
        surface: "database",
        statusCode: 503,
        metadata: {
          db_operation: "chats.getChatById",
          db_error_name: "TypeError",
          db_error_message: "terminated",
          db_retry_reason: "network_response_terminated",
        },
      });
      expect(mockQuery).toHaveBeenCalledTimes(3);
      expect(parseLines(info)).toEqual([
        expect.objectContaining({
          outcome: "retry_exhausted",
          attempts: 3,
          retry_reason: "network_response_terminated",
        }),
      ]);
    } finally {
      warn.mockRestore();
      error.mockRestore();
      info.mockRestore();
    }
  });

  it.each([
    ["plain Error", new Error("terminated")],
    ["string", "terminated"],
    ["other TypeError", new TypeError("unrelated failure")],
    [
      "structured TypeError",
      Object.assign(new TypeError("terminated"), {
        data: { code: "INVALID_ARGUMENT" },
      }),
    ],
  ])("does not retry a %s rejection", async (_label, failure) => {
    const { getChatById, mockQuery } = await loadSaveMessageWithMocks();
    mockQuery.mockRejectedValue(failure as never);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    try {
      await expect(getChatById({ id: "chat-1" })).rejects.toMatchObject({
        type: "bad_request",
        surface: "database",
        metadata: { db_retry_reason: undefined },
      });
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
      expect(info).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
      info.mockRestore();
    }
  });
});

describe("saveMessage retry acknowledgement diagnostics", () => {
  it.each([
    [null, "acknowledged"],
    ["stale_run", "stale_run"],
    [{ privateResult: "do not log" }, "unrecognized_ack"],
  ])(
    "reports one bounded acknowledgement after retries: %s",
    async (result, acknowledgement) => {
      const { saveMessage, mockMutation } = await loadSaveMessageWithMocks();
      mockMutation
        .mockRejectedValueOnce(
          new Error("[Request ID: abc] Server Error") as never,
        )
        .mockRejectedValueOnce(
          new Error("[Request ID: def] Server Error") as never,
        )
        .mockResolvedValueOnce(result as never);
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      const info = jest.spyOn(console, "info").mockImplementation(() => {});
      try {
        await expect(
          saveMessage({
            chatId: "chat-1",
            userId: "user-1",
            message: {
              id: "message-1",
              role: "user",
              parts: [{ type: "text", text: "private message" }],
            },
            usage: { privateUsage: "do not log" },
          }),
        ).resolves.toBe(result);
        expect(mockMutation).toHaveBeenCalledTimes(3);
        expect(info).toHaveBeenCalledTimes(1);
        expect(JSON.parse(String(info.mock.calls[0][0]))).toEqual({
          level: "info",
          event: "message_save_retry_acknowledged",
          service: "chat-handler",
          timestamp: expect.any(String),
          db_operation: "messages.saveMessage",
          attempts: 3,
          acknowledgement,
          chat_id: "chat-1",
          user_id: "user-1",
          message_id: "message-1",
        });
      } finally {
        warn.mockRestore();
        info.mockRestore();
      }
    },
  );

  it("keeps an acknowledged mutation successful when diagnostic logging throws", async () => {
    const { saveMessage, mockMutation } = await loadSaveMessageWithMocks();
    mockMutation
      .mockRejectedValueOnce(
        new Error("[Request ID: abc] Server Error") as never,
      )
      .mockResolvedValueOnce(null as never);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const info = jest.spyOn(console, "info").mockImplementation(() => {
      throw new Error("logger offline");
    });
    try {
      await expect(
        saveMessage({
          chatId: "chat-1",
          userId: "user-1",
          message: { id: "message-1", role: "user", parts: [] },
        }),
      ).resolves.toBeNull();
      expect(mockMutation).toHaveBeenCalledTimes(2);
      expect(info).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("keeps first-attempt acknowledgements quiet", async () => {
    const { saveMessage, mockMutation } = await loadSaveMessageWithMocks();
    mockMutation.mockResolvedValueOnce(null as never);
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    try {
      await expect(
        saveMessage({
          chatId: "chat-1",
          userId: "user-1",
          message: { id: "message-1", role: "user", parts: [] },
        }),
      ).resolves.toBeNull();
      expect(info).not.toHaveBeenCalled();
      expect(mockMutation).toHaveBeenCalledTimes(1);
    } finally {
      info.mockRestore();
    }
  });

  it("does not report acknowledgement when retries are exhausted", async () => {
    const { saveMessage, mockMutation } = await loadSaveMessageWithMocks();
    mockMutation.mockRejectedValue(
      new Error("[Request ID: abc] Server Error") as never,
    );
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    try {
      await expect(
        saveMessage({
          chatId: "chat-1",
          userId: "user-1",
          message: { id: "message-1", role: "user", parts: [] },
        }),
      ).rejects.toMatchObject({ surface: "database" });
      expect(mockMutation).toHaveBeenCalledTimes(3);
      expect(info).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
      info.mockRestore();
    }
  });
});

describe("saveMessage retry backend request receipts", () => {
  const REQUEST_A = "0123456789abcdef";
  const REQUEST_B = "fedcba9876543210";
  const REQUEST_C = "a1b2c3d4e5f60718";
  const convexServerError = (requestId: string) =>
    new Error(`[Request ID: ${requestId}] Server Error`);
  const syntheticMessage = {
    id: "message-receipt-1",
    role: "assistant" as const,
    parts: [{ type: "text" as const, text: "synthetic canary body" }],
  };
  const retryEventsFrom = (warn: { mock: { calls: unknown[][] } }) =>
    warn.mock.calls
      .map(([line]) => JSON.parse(String(line)))
      .filter((payload) => payload.event === "message_save_retry_scheduled");

  it("attributes each retried attempt to its own backend request before recovery", async () => {
    const { saveMessage, mockMutation } = await loadSaveMessageWithMocks();
    const privateTail = "synthetic-private-tail-canary";
    mockMutation
      .mockRejectedValueOnce(
        new Error(
          `[Request ID: ${REQUEST_A}] Server Error: ${privateTail}`,
        ) as never,
      )
      .mockRejectedValueOnce(convexServerError(REQUEST_B) as never)
      .mockResolvedValueOnce(null as never);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const info = jest.spyOn(console, "info").mockImplementation(() => {});
    try {
      await expect(
        saveMessage({
          chatId: "chat-1",
          userId: "user-1",
          message: syntheticMessage,
        }),
      ).resolves.toBeNull();
      expect(mockMutation).toHaveBeenCalledTimes(3);
      const [firstArgs, ...retryArgs] = mockMutation.mock.calls.map(
        ([, args]) => args,
      );
      expect(firstArgs).toMatchObject({
        id: "message-receipt-1",
        parts: syntheticMessage.parts,
      });
      expect(retryArgs).toEqual([firstArgs, firstArgs]);
      const retryEvents = retryEventsFrom(warn);
      for (const event of retryEvents) {
        expect(JSON.stringify(event)).not.toContain(privateTail);
        expect(JSON.stringify(event)).not.toContain("synthetic canary body");
      }
      expect(
        retryEvents.map((event) => ({
          db_operation: event.db_operation,
          message_id: event.message_id,
          attempt: event.attempt,
          next_attempt: event.next_attempt,
          db_request_id: event.db_request_id,
        })),
      ).toEqual([
        {
          db_operation: "messages.saveMessage",
          message_id: "message-receipt-1",
          attempt: 1,
          next_attempt: 2,
          db_request_id: REQUEST_A,
        },
        {
          db_operation: "messages.saveMessage",
          message_id: "message-receipt-1",
          attempt: 2,
          next_attempt: 3,
          db_request_id: REQUEST_B,
        },
      ]);
      const acknowledgements = info.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter(
          (payload) => payload.event === "message_save_retry_acknowledged",
        );
      expect(acknowledgements).toEqual([
        expect.objectContaining({
          attempts: 3,
          message_id: "message-receipt-1",
        }),
      ]);
    } finally {
      warn.mockRestore();
      info.mockRestore();
    }
  });

  it("keeps the exhausted third attempt's request on the final database error", async () => {
    const { saveMessage, mockMutation } = await loadSaveMessageWithMocks();
    mockMutation
      .mockRejectedValueOnce(convexServerError(REQUEST_A) as never)
      .mockRejectedValueOnce(convexServerError(REQUEST_B) as never)
      .mockRejectedValueOnce(convexServerError(REQUEST_C) as never);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const thrown = await saveMessage({
        chatId: "chat-1",
        userId: "user-1",
        message: syntheticMessage,
      }).catch((caught) => caught);

      expect(thrown).toMatchObject({
        type: "offline",
        surface: "database",
        metadata: expect.objectContaining({
          db_operation: "messages.saveMessage",
          message_id: "message-receipt-1",
          db_request_id: REQUEST_C,
        }),
      });
      expect(mockMutation).toHaveBeenCalledTimes(3);
      expect(
        retryEventsFrom(warn).map((event) => [
          event.attempt,
          event.db_request_id,
        ]),
      ).toEqual([
        [1, REQUEST_A],
        [2, REQUEST_B],
      ]);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it.each([
    ["non-hex marker", "[Request ID: privatecanary] Server Error"],
    ["overlong hex", "[Request ID: 0123456789abcdef0] Server Error"],
    ["short hex", "[Request ID: 0123456789abcde] Server Error"],
    [
      "16 characters with non-hex",
      "[Request ID: 0123456789abcdeg] Server Error",
    ],
    ["missing marker", "fetch failed"],
    [
      "marker outside the receipt prefix",
      "fetch failed privatecanary [Request ID: 0123456789abcdef]",
    ],
  ])(
    "omits the retry request ID for a %s without changing recovery",
    async (_case, message) => {
      const { saveMessage, mockMutation } = await loadSaveMessageWithMocks();
      mockMutation
        .mockRejectedValueOnce(new Error(message) as never)
        .mockRejectedValueOnce(new Error(message) as never)
        .mockResolvedValueOnce(null as never);
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      const info = jest.spyOn(console, "info").mockImplementation(() => {});
      try {
        await expect(
          saveMessage({
            chatId: "chat-1",
            userId: "user-1",
            message: syntheticMessage,
          }),
        ).resolves.toBeNull();
        expect(mockMutation).toHaveBeenCalledTimes(3);
        const retryEvents = retryEventsFrom(warn);
        expect(retryEvents.map((event) => event.attempt)).toEqual([1, 2]);
        for (const event of retryEvents) {
          expect(event).not.toHaveProperty("db_request_id");
          expect(JSON.stringify(event)).not.toContain("privatecanary");
        }
      } finally {
        warn.mockRestore();
        info.mockRestore();
      }
    },
  );
});

describe("saveMessage lone-surrogate failure diagnostic", () => {
  const FIELD = "user_text_lone_surrogate_v1";
  const CANARY = "synthetic private prompt";
  const genericServerError = () =>
    new Error("[Request ID: 0123456789abcdef] Server Error");
  const userText = (text: string) => ({
    id: "message-1",
    role: "user" as "user" | "assistant",
    parts: [{ type: "text", text: `${CANARY} ${text}` }] as UIMessage["parts"],
  });

  const failSave = async (
    message: ReturnType<typeof userText>,
    failure: () => Error = genericServerError,
  ) => {
    const { saveMessage, mockMutation, mockPhEvent } =
      await loadSaveMessageWithMocks();
    mockMutation.mockImplementation(async () => {
      throw failure();
    });
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const thrown = await saveMessage({
        chatId: "chat-1",
        userId: "user-1",
        message,
      }).catch((caught: unknown) => caught);
      return {
        thrown: thrown as { metadata: Record<string, unknown> },
        sentParts: mockMutation.mock.calls.map(
          ([, args]) => (args as { parts: unknown }).parts,
        ),
        failureLines: error.mock.calls
          .filter(([event]) => event === "database_operation_failed")
          .map(([, line]) => JSON.parse(String(line))),
        errorCount: error.mock.calls.length,
        warnLines: warn.mock.calls.map(([line]) => JSON.parse(String(line))),
        phEvents: mockPhEvent.mock.calls,
        consoleOutput: JSON.stringify([error.mock.calls, warn.mock.calls]),
      };
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  };

  it.each([
    ["lone high surrogate", "\uD800", true],
    ["lone low surrogate", "\uDC00", true],
    ["valid supplementary pair", "😀", false],
  ])(
    "adds only a boolean to the final log line for a %s",
    async (_case, text, expected) => {
      const message = userText(text);
      const result = await failSave(message);

      expect(result.thrown).toMatchObject({
        type: "offline",
        surface: "database",
      });
      // Every send carries the original text; the diagnostic never repairs it.
      expect(result.sentParts).toEqual([
        message.parts,
        message.parts,
        message.parts,
      ]);
      expect(result.thrown.metadata).not.toHaveProperty(FIELD);
      expect(result.errorCount).toBe(1);
      expect(result.failureLines).toEqual([
        {
          ...JSON.parse(JSON.stringify(result.thrown.metadata)),
          level: "error",
          event: "database_operation_failed",
          service: "chat-handler",
          timestamp: expect.any(String),
          [FIELD]: expected,
        },
      ]);
      expect(result.warnLines.map((line) => line.event)).toEqual([
        "message_save_retry_scheduled",
        "message_save_retry_scheduled",
      ]);
      for (const line of result.warnLines) {
        expect(line).not.toHaveProperty(FIELD);
      }
      expect(result.phEvents.map(([event]) => event)).toEqual([
        "database_operation_failed",
      ]);
      expect(result.phEvents[0][1]).not.toHaveProperty(FIELD);
      expect(result.consoleOutput).not.toContain(CANARY);
    },
  );

  it.each([
    [
      "an assistant message",
      { ...userText("\uD800"), role: "assistant" as const },
      genericServerError,
      3,
    ],
    [
      "a user message with mixed parts",
      {
        ...userText("\uD800"),
        parts: [
          ...userText("\uD800").parts,
          { type: "file", mediaType: "text/plain", url: "https://x.test/a" },
        ] as UIMessage["parts"],
      },
      genericServerError,
      3,
    ],
    [
      "an exhausted non-generic retry",
      userText("\uD800"),
      () => new Error("fetch failed"),
      3,
    ],
    [
      "a structured non-retryable failure",
      userText("\uD800"),
      () =>
        Object.assign(genericServerError(), {
          data: { code: "MESSAGE_SAVE_FAILED", failureStage: "insert_message" },
        }),
      1,
    ],
  ])("omits the field for %s", async (_case, message, failure, sends) => {
    const result = await failSave(message, failure);

    expect(result.sentParts).toHaveLength(sends);
    expect(result.failureLines).toHaveLength(1);
    expect(result.failureLines[0]).not.toHaveProperty(FIELD);
  });
});

describe("fenceAndGetActiveAgentResourcesForUser", () => {
  it("distinguishes unavailable notes from a successful empty snapshot for strict callers", async () => {
    const { getNotes, mockQuery } = await loadSaveMessageWithMocks();
    const opts = { userId: "user", subscription: "pro" as const };
    mockQuery.mockRejectedValue(new Error("database unavailable"));
    await expect(getNotes(opts)).resolves.toEqual([]);
    await expect(getNotes({ ...opts, throwOnError: true })).rejects.toThrow(
      "database unavailable",
    );
    mockQuery.mockResolvedValue([]);
    await expect(getNotes({ ...opts, throwOnError: true })).resolves.toEqual(
      [],
    );
  });
  it("collects active resources while advancing through fence cursors", async () => {
    const { fenceAndGetActiveAgentResourcesForUser, mockMutation, mockQuery } =
      await loadSaveMessageWithMocks();
    const calls: string[] = [];
    mockQuery.mockResolvedValue({
      runs: [{ chat_id: "chat-1", trigger_run_id: "child-validation-run-1" }],
      hasMore: false,
    });
    mockMutation
      .mockImplementationOnce(async () => {
        calls.push("fence-1");
        return {
          fencedChats: 100,
          isDone: false,
          continueCursor: "cursor-1",
          resources: [{ chatId: "chat-1", triggerRunId: "run-1" }],
        };
      })
      .mockImplementationOnce(async () => {
        calls.push("fence-2");
        return {
          fencedChats: 1,
          isDone: true,
          continueCursor: "",
          resources: [
            { chatId: "chat-2", approvalSessionId: "approval-session-2" },
          ],
        };
      });

    await expect(
      fenceAndGetActiveAgentResourcesForUser({ userId: "user-1" }),
    ).resolves.toEqual({
      resources: [
        { chatId: "chat-1", triggerRunId: "run-1" },
        { chatId: "chat-2", approvalSessionId: "approval-session-2" },
        { chatId: "chat-1", triggerRunId: "child-validation-run-1" },
      ],
      hasMore: false,
    });
    expect(calls).toEqual(["fence-1", "fence-2"]);
    expect(mockMutation).toHaveBeenNthCalledWith(
      1,
      expect.anything(),
      expect.objectContaining({ cursor: null }),
    );
    expect(mockMutation).toHaveBeenNthCalledWith(
      2,
      expect.anything(),
      expect.objectContaining({ cursor: "cursor-1" }),
    );
    expect(mockQuery).toHaveBeenCalledTimes(1);
    expect(mockQuery.mock.calls[0]?.[1]).toEqual({
      serviceKey: undefined,
      userId: "user-1",
      limit: 100,
    });
  });
});

describe("saveChat", () => {
  it.each([
    ["[Request ID: abc] Server Error", "convex_server_error"],
    ["Too many writes per second", "convex_write_rate_limited"],
  ])("retries '%s' before saving a new chat", async (message, retryReason) => {
    const { saveChat, mockMutation } = await loadSaveMessageWithMocks();
    const convexError = new Error(message);
    mockMutation
      .mockRejectedValueOnce(convexError as never)
      .mockRejectedValueOnce(convexError as never)
      .mockResolvedValueOnce("chat-doc-1" as never);

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await expect(
        saveChat({
          id: "chat-1",
          userId: "user-1",
          title: "hello",
        }),
      ).resolves.toBe("chat-doc-1");

      expect(mockMutation).toHaveBeenCalledTimes(3);
      // The backend returns the existing chat only for the same id and owner.
      expect(
        mockMutation.mock.calls.map(([, args]) => [args.id, args.userId]),
      ).toEqual(Array(3).fill(["chat-1", "user-1"]));
      const retryEvents = warnSpy.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter((payload) => payload.event === "chat_save_retry_scheduled");

      expect(retryEvents).toHaveLength(2);
      expect(retryEvents[0]).toMatchObject({
        retry_reason: retryReason,
        attempt: 1,
        next_attempt: 2,
        retry_delay_ms: 0,
        chat_id: "chat-1",
        user_id: "user-1",
        title_length: 5,
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it.each([
    {
      label: "generic Convex server errors",
      message: "[Request ID: abc] Server Error",
      data: undefined,
      requestId: "abc",
      retryReason: "convex_server_error",
    },
    {
      label: "generic write limits",
      message: "Too many writes per second",
      data: undefined,
      requestId: undefined,
      retryReason: "convex_write_rate_limited",
    },
    {
      label: "write limits wrapped by the chat mutation",
      message: "[Request ID: abc] Server Error",
      data: {
        code: "CHAT_SAVE_FAILED",
        causeMessage: "Too many writes per second",
      },
      requestId: "abc",
      retryReason: "convex_write_rate_limited",
    },
  ])(
    "classifies exhausted $label as transient database failures",
    async ({ message, data, requestId, retryReason }) => {
      const { saveChat, mockMutation, mockPhEvent } =
        await loadSaveMessageWithMocks();
      const convexError = Object.assign(new Error(message), data && { data });
      mockMutation.mockRejectedValue(convexError as never);

      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});

      try {
        const thrown = await saveChat({
          id: "chat-1",
          userId: "user-1",
          title: "hello",
        }).catch((error) => error);

        expect(thrown).toMatchObject({
          type: "offline",
          surface: "database",
          statusCode: 503,
          metadata: expect.objectContaining({
            db_operation: "chats.saveChat",
            db_error_name: "Error",
            db_error_message: message,
            db_request_id: requestId,
            db_retry_reason: retryReason,
            chat_id: "chat-1",
            user_id: "user-1",
            title_length: 5,
          }),
        });
        expect(mockMutation).toHaveBeenCalledTimes(3);
        expect(mockPhEvent).toHaveBeenCalledWith(
          "database_operation_failed",
          expect.objectContaining({
            db_operation: "chats.saveChat",
            db_retry_reason: retryReason,
            chat_id: "chat-1",
            user_id: "user-1",
            userId: "user-1",
          }),
        );
        expect(errorSpy).toHaveBeenCalledTimes(1);
      } finally {
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }
    },
  );

  it.each([
    {
      label: "chat ownership denials",
      message: "Chat id belongs to another user",
      data: { code: "CHAT_UNAUTHORIZED" },
      statusCode: 403,
    },
    {
      label: "invalid arguments",
      message: "ArgumentValidationError: Value does not match validator",
      data: undefined,
      statusCode: 400,
    },
    {
      label: "document size limits",
      message: "Value is too large (1.5 MiB > maximum size 1 MiB)",
      data: undefined,
      statusCode: 400,
    },
  ])("does not retry $label", async ({ message, data, statusCode }) => {
    const { saveChat, mockMutation } = await loadSaveMessageWithMocks();
    mockMutation.mockRejectedValue(
      Object.assign(new Error(message), data && { data }) as never,
    );

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      const thrown = await saveChat({
        id: "chat-1",
        userId: "user-1",
        title: "hello",
      }).catch((error) => error);

      expect(thrown).toMatchObject({ statusCode });
      expect(thrown.metadata.db_retry_reason).toBeUndefined();
      expect(mockMutation).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("emits queryable PostHog metadata when chat creation still fails", async () => {
    const { saveChat, mockMutation, mockPhEvent } =
      await loadSaveMessageWithMocks();
    const convexError = new Error("[Request ID: abc] Server Error") as Error & {
      data?: unknown;
    };
    convexError.name = "ConvexError";
    convexError.data = {
      code: "CHAT_SAVE_FAILED",
      message: "Failed to save chat",
      failureStage: "insert_chat",
      causeName: "WorkerOverloaded",
      causeMessage: "Worker overloaded",
    };
    mockMutation.mockRejectedValue(convexError as never);

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      const thrown = await saveChat({
        id: "chat-1",
        userId: "user-1",
        title: "x".repeat(100),
      }).catch((error) => error);

      expect(thrown).toMatchObject({
        type: "offline",
        surface: "database",
        statusCode: 503,
        metadata: expect.objectContaining({
          db_operation: "chats.saveChat",
          db_error_name: "ConvexError",
          db_error_message: "[Request ID: abc] Server Error",
          db_request_id: "abc",
          db_error_code: "CHAT_SAVE_FAILED",
          db_failure_stage: "insert_chat",
          db_retry_reason: "worker_overloaded",
          chat_id: "chat-1",
          user_id: "user-1",
          title_length: 100,
        }),
      });

      expect(mockPhEvent).toHaveBeenCalledWith(
        "database_operation_failed",
        expect.objectContaining({
          db_operation: "chats.saveChat",
          db_request_id: "abc",
          db_error_code: "CHAT_SAVE_FAILED",
          db_failure_stage: "insert_chat",
          db_retry_reason: "worker_overloaded",
          chat_id: "chat-1",
          user_id: "user-1",
          userId: "user-1",
          title_length: 100,
        }),
      );
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

describe("getProjectById", () => {
  it("recovers a project lookup after one transient network failure with unchanged arguments", async () => {
    const { getProjectById, mockQuery, mockMutation } =
      await loadSaveMessageWithMocks();
    const project = {
      id: "project-1",
      user_id: "user-1",
      folder_path: "/private-fixture",
    };
    mockQuery
      .mockRejectedValueOnce(new TypeError("fetch failed") as never)
      .mockResolvedValueOnce(project as never);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        getProjectById({ id: "project-1", userId: "user-1" }),
      ).resolves.toBe(project);
      expect(mockQuery).toHaveBeenCalledTimes(2);
      expect(mockQuery.mock.calls[0][1] === mockQuery.mock.calls[1][1]).toBe(
        true,
      );
      expect(mockMutation).not.toHaveBeenCalled();
      const event = JSON.parse(String(warn.mock.calls[0][0]));
      expect(event).toMatchObject({
        event: "project_fetch_retry_scheduled",
        project_id: "project-1",
        user_id: "user-1",
        retry_reason: "network_fetch_failed",
        attempt: 1,
        next_attempt: 2,
      });
      expect(JSON.stringify(event)).not.toContain("/private-fixture");
      expect(error).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("does not retry a structured project guard even when its message mentions fetch failure", async () => {
    const { getProjectById, mockQuery } = await loadSaveMessageWithMocks();
    mockQuery.mockRejectedValue(
      Object.assign(new TypeError("fetch failed"), {
        data: { code: "PROJECT_ACCESS_DENIED", message: "fetch failed" },
      }) as never,
    );
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        getProjectById({ id: "project-1", userId: "user-1" }),
      ).rejects.toBeInstanceOf(Error);
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it.each([new Error("fetch failed"), new TypeError("invalid query argument")])(
    "does not retry a non-transport error: %p",
    async (failure) => {
      const { getProjectById, mockQuery } = await loadSaveMessageWithMocks();
      mockQuery.mockRejectedValue(failure as never);
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      const error = jest.spyOn(console, "error").mockImplementation(() => {});
      try {
        await expect(
          getProjectById({ id: "project-1", userId: "user-1" }),
        ).rejects.toBeInstanceOf(Error);
        expect(mockQuery).toHaveBeenCalledTimes(1);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
        error.mockRestore();
      }
    },
  );

  it("keeps a missing project authoritative without retrying", async () => {
    const { getProjectById, mockQuery } = await loadSaveMessageWithMocks();
    mockQuery.mockResolvedValue(null as never);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await expect(
        getProjectById({ id: "project-1", userId: "user-1" }),
      ).resolves.toBeNull();
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("exhausts exactly one retry before preserving the database failure contract", async () => {
    const { getProjectById, mockQuery, mockMutation } =
      await loadSaveMessageWithMocks();
    mockQuery.mockRejectedValue(new TypeError("fetch failed") as never);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        getProjectById({ id: "project-1", userId: "user-1" }),
      ).rejects.toMatchObject({
        type: "offline",
        metadata: { db_operation: "projects.getProjectForBackend" },
      });
      expect(mockQuery).toHaveBeenCalledTimes(2);
      expect(mockMutation).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("does not let retry diagnostics prevent a successful project read", async () => {
    const { getProjectById, mockQuery } = await loadSaveMessageWithMocks();
    const project = { id: "project-1", user_id: "user-1" };
    mockQuery
      .mockRejectedValueOnce(new TypeError("fetch failed") as never)
      .mockResolvedValueOnce(project as never);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {
      throw new Error("diagnostic sink unavailable");
    });
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        getProjectById({ id: "project-1", userId: "user-1" }),
      ).resolves.toBe(project);
      expect(mockQuery).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
      error.mockRestore();
    }
  });
});

describe("getChatById", () => {
  const cloudflareBadGatewayPage = `<!DOCTYPE html>
    <html><head><title>502 Bad Gateway</title></head>
    <body>cloudflare PRIVATE_UPSTREAM_BODY</body></html>`;

  it("recovers a standard Cloudflare 502 lookup within the existing retry budget", async () => {
    const { getChatById, mockQuery } = await loadSaveMessageWithMocks();
    mockQuery
      .mockRejectedValueOnce(new Error(cloudflareBadGatewayPage) as never)
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" } as never);
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(getChatById({ id: "chat-1" })).resolves.toEqual({
        id: "chat-1",
        user_id: "user-1",
      });
      expect(mockQuery).toHaveBeenCalledTimes(2);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warnSpy.mock.calls[0][0]))).toMatchObject({
        event: "chat_fetch_retry_scheduled",
        retry_reason: "convex_upstream_http_5xx",
        attempt: 1,
        next_attempt: 2,
      });
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it.each([
    "<html><title>502 Bad Gateway</title><body>unrelated host</body></html>",
    "<html><title>403 Forbidden</title><body>cloudflare</body></html>",
    "Cloudflare 502 Bad Gateway",
    "[Request ID: 7f4291c0] ArgumentValidationError: Object is missing a field",
    "Value is too large (1429551 bytes > maximum size 1048576 bytes)",
  ])("does not add retries for an unrelated failure: %s", async (message) => {
    const { getChatById, mockQuery } = await loadSaveMessageWithMocks();
    mockQuery.mockRejectedValue(new Error(message) as never);
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(getChatById({ id: "chat-1" })).rejects.toMatchObject({
        type: "bad_request",
        metadata: expect.not.objectContaining({
          db_error_kind: "convex_upstream_http_error",
        }),
      });
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(warnSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("retries transient Convex fetch failures before returning a chat", async () => {
    const { getChatById, mockQuery } = await loadSaveMessageWithMocks();
    const fetchError = new TypeError("fetch failed");
    mockQuery
      .mockRejectedValueOnce(fetchError as never)
      .mockRejectedValueOnce(fetchError as never)
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" } as never);

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await expect(getChatById({ id: "chat-1" })).resolves.toEqual({
        id: "chat-1",
        user_id: "user-1",
      });

      expect(mockQuery).toHaveBeenCalledTimes(3);
      const retryEvents = warnSpy.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter((payload) => payload.event === "chat_fetch_retry_scheduled");

      expect(retryEvents).toHaveLength(2);
      expect(retryEvents[0]).toMatchObject({
        retry_reason: "network_fetch_failed",
        attempt: 1,
        next_attempt: 2,
        retry_delay_ms: 0,
        chat_id: "chat-1",
      });
      expect(retryEvents[1]).toMatchObject({
        retry_reason: "network_fetch_failed",
        attempt: 2,
        next_attempt: 3,
        retry_delay_ms: 0,
        chat_id: "chat-1",
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it.each(["429 Too Many Requests", "HTTP 429", '{"status":429}'])(
    "retries a rate limited chat read: %s",
    async (message) => {
      const { getChatById, mockQuery } = await loadSaveMessageWithMocks();
      mockQuery
        .mockRejectedValueOnce(new Error(message) as never)
        .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" } as never);
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

      try {
        await expect(getChatById({ id: "chat-1" })).resolves.toMatchObject({
          id: "chat-1",
        });
        expect(JSON.parse(String(warnSpy.mock.calls[0][0]))).toMatchObject({
          event: "chat_fetch_retry_scheduled",
          retry_reason: "convex_rate_limited",
        });
      } finally {
        warnSpy.mockRestore();
      }
    },
  );

  it("retries Convex queue saturation failures before returning a chat", async () => {
    const { getChatById, mockQuery } = await loadSaveMessageWithMocks();
    const queueError = new Error(
      "ExpiredInQueue: Too many concurrent requests",
    );
    mockQuery
      .mockRejectedValueOnce(queueError as never)
      .mockRejectedValueOnce(queueError as never)
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" } as never);

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await expect(getChatById({ id: "chat-1" })).resolves.toEqual({
        id: "chat-1",
        user_id: "user-1",
      });

      expect(mockQuery).toHaveBeenCalledTimes(3);
      const retryEvents = warnSpy.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter((payload) => payload.event === "chat_fetch_retry_scheduled");

      expect(retryEvents).toHaveLength(2);
      expect(retryEvents[0]).toMatchObject({
        retry_reason: "convex_queue_saturated",
        attempt: 1,
        next_attempt: 2,
        retry_delay_ms: 0,
        chat_id: "chat-1",
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("classifies exhausted transient fetch failures as database availability errors", async () => {
    const { getChatById, mockPhEvent, mockQuery } =
      await loadSaveMessageWithMocks();
    mockQuery.mockRejectedValue(new TypeError("fetch failed") as never);

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      const thrown = await getChatById({ id: "chat-1" }).catch(
        (error) => error,
      );

      expect(thrown).toMatchObject({
        type: "offline",
        surface: "database",
        statusCode: 503,
        metadata: expect.objectContaining({
          db_operation: "chats.getChatById",
          db_error_name: "TypeError",
          db_error_message: "fetch failed",
          db_retry_reason: "network_fetch_failed",
          chat_id: "chat-1",
        }),
      });
      expect(mockQuery).toHaveBeenCalledTimes(3);
      expect(mockPhEvent).toHaveBeenCalledWith(
        "database_operation_failed",
        expect.objectContaining({
          db_operation: "chats.getChatById",
          db_error_name: "TypeError",
          db_error_message: "fetch failed",
          db_retry_reason: "network_fetch_failed",
          chat_id: "chat-1",
        }),
      );
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it.each([
    {
      status: 520,
      page: `<!DOCTYPE html>
        <html><head><title>haiusercontent.com | 520: Web server is returning an unknown error</title></head>
        <body>Error code 520 Cloudflare Ray ID: <strong>a18f8f8c09cee629</strong> Your IP: 192.0.2.1</body></html>`,
      rayId: "a18f8f8c09cee629",
    },
    { status: 502, page: cloudflareBadGatewayPage, rayId: undefined },
  ])(
    "classifies and sanitizes exhausted Cloudflare $status lookups",
    async ({ status, page, rayId }) => {
      const { getChatById, mockPhEvent, mockQuery } =
        await loadSaveMessageWithMocks();
      const cloudflareError = new Error(page);
      mockQuery.mockRejectedValue(cloudflareError as never);

      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});

      try {
        const thrown = await getChatById({ id: "chat-1" }).catch(
          (error) => error,
        );

        expect(thrown).toMatchObject({
          type: "offline",
          surface: "database",
          statusCode: 503,
          metadata: expect.objectContaining({
            db_operation: "chats.getChatById",
            db_error_message: `Convex upstream returned HTTP ${status}`,
            db_error_kind: "convex_upstream_http_error",
            db_upstream_status_code: status,
            db_upstream_ray_id: rayId,
            db_retry_reason: "convex_upstream_http_5xx",
          }),
        });
        expect(mockQuery).toHaveBeenCalledTimes(3);
        expect(JSON.stringify(thrown.metadata)).not.toContain("192.0.2.1");
        expect(thrown.message).not.toContain("192.0.2.1");
        expect(thrown.cause).toBe(
          `Database temporarily unavailable: chats.getChatById: Convex upstream returned HTTP ${status}`,
        );
        expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("192.0.2.1");
        expect(mockPhEvent).toHaveBeenCalledWith(
          "database_operation_failed",
          expect.objectContaining({
            db_error_message: `Convex upstream returned HTTP ${status}`,
            db_upstream_status_code: status,
            db_upstream_ray_id: rayId,
          }),
        );
        expect(errorSpy).toHaveBeenCalledTimes(1);
        const terminalDiagnostics = JSON.stringify({
          metadata: thrown.metadata,
          logs: errorSpy.mock.calls,
          events: mockPhEvent.mock.calls,
        });
        expect(terminalDiagnostics).not.toContain("PRIVATE_UPSTREAM_BODY");
      } finally {
        warnSpy.mockRestore();
        errorSpy.mockRestore();
      }
    },
  );
});

describe("updateChat", () => {
  it("retries transient fetch failures before updating final chat metadata", async () => {
    const { mockMutation, updateChat } = await loadSaveMessageWithMocks();
    const fetchError = new TypeError("fetch failed");
    mockMutation
      .mockRejectedValueOnce(fetchError as never)
      .mockRejectedValueOnce(fetchError as never)
      .mockResolvedValueOnce("chat-doc-1" as never);
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await expect(
        updateChat({ chatId: "chat-1", finishReason: "stop" }),
      ).resolves.toBe("chat-doc-1");

      expect(mockMutation).toHaveBeenCalledTimes(3);
      const retryEvents = warnSpy.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter((payload) => payload.event === "chat_update_retry_scheduled");
      expect(retryEvents).toHaveLength(2);
      expect(retryEvents[0]).toMatchObject({
        db_operation: "chats.updateChat",
        retry_reason: "network_fetch_failed",
        attempt: 1,
        next_attempt: 2,
        retry_delay_ms: 0,
        chat_id: "chat-1",
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("does not retry non-transient update failures", async () => {
    const { mockMutation, updateChat } = await loadSaveMessageWithMocks();
    mockMutation.mockRejectedValue(new Error("Invalid todos") as never);
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(updateChat({ chatId: "chat-1" })).rejects.toMatchObject({
        type: "bad_request",
        surface: "database",
        metadata: expect.objectContaining({
          db_operation: "chats.updateChat",
          chat_id: "chat-1",
        }),
      });
      expect(mockMutation).toHaveBeenCalledTimes(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  // A failed finish-time update ends the save loop before it starts, so the
  // terminal log must say which finish leg it was, how that leg ended, and how
  // many mutations actually ran. It must not change the write or the error.
  const writeLimitMessage =
    "Too many writes per second. Your deployment is limited to 8 MiB bytes written per 1 second.";
  // Without a Server Error prefix the existing classifier does not retry it.
  const writeLimitError = (prefix = "Uncaught Error:") =>
    new Error(`${prefix} ${writeLimitMessage}`);
  const finishFieldNames = [
    "finish_phase",
    "finish_outcome",
    "db_attempt_count",
  ];

  const runUpdateChat = async (failures: Error[], finishContext?: unknown) => {
    const { mockMutation, mockPhEvent, updateChat } =
      await loadSaveMessageWithMocks();
    for (const failure of failures) {
      mockMutation.mockRejectedValueOnce(failure as never);
    }
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const args = { chatId: "chat-1", finishReason: "stop" };
      const thrown = await (
        finishContext === undefined
          ? updateChat(args)
          : updateChat(args, finishContext as never)
      ).catch((error) => error);
      const terminalLogs = errorSpy.mock.calls
        .filter(([event]) => event === "database_operation_failed")
        .map(([, line]) => JSON.parse(String(line)));
      return {
        thrown,
        terminalLogs,
        mutationCalls: mockMutation.mock.calls,
        phEvents: mockPhEvent.mock.calls,
      };
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  };

  it("recognizes a write limit beyond the log cutoff without exposing the suffix", async () => {
    const prefix = "x".repeat(500);
    const { terminalLogs, thrown, phEvents } = await runUpdateChat(
      [writeLimitError(prefix)],
      { phase: "primary", outcome: "success" },
    );

    expect(terminalLogs[0]).toMatchObject({
      db_error_message: `${prefix}...`,
      finish_phase: "primary",
      finish_outcome: "success",
      db_attempt_count: 1,
    });
    expect(
      JSON.stringify({
        terminalLogs,
        phEvents,
        metadata: thrown.metadata,
        cause: thrown.cause,
      }),
    ).not.toContain("Too many writes per second");
  });

  it.each(["causeMessage", "message", "causeName"])(
    "recognizes a write limit beyond the structured %s cutoff without exposing the cause",
    async (key) => {
      const failure = Object.assign(new Error("Convex error"), {
        data: {
          [key]: "x".repeat(500) + " PRIVATE_SUFFIX " + writeLimitMessage,
        },
      });
      const { terminalLogs, thrown, phEvents } = await runUpdateChat(
        [failure],
        { phase: "provider_retry", outcome: "error" },
      );

      expect(terminalLogs[0]).toMatchObject({
        db_error_message: "Convex error",
        finish_phase: "provider_retry",
        finish_outcome: "error",
        db_attempt_count: 1,
      });
      expect(
        JSON.stringify({
          terminalLogs,
          phEvents,
          metadata: thrown.metadata,
          cause: thrown.cause,
        }),
      ).not.toMatch(/PRIVATE_SUFFIX|Too many writes per second/);
    },
  );

  it.each([
    {
      name: "a first-attempt write limit",
      failures: () => [writeLimitError()],
      context: { phase: "provider_retry", outcome: "aborted" },
      attempts: 1,
    },
    {
      name: "a write limit in the structured Convex cause",
      failures: () => [
        Object.assign(new Error("Convex error"), {
          data: { causeMessage: writeLimitMessage },
        }),
      ],
      context: { phase: "primary", outcome: "error" },
      attempts: 1,
    },
    {
      name: "a write limit after a retried transient failure",
      failures: () => [new TypeError("fetch failed"), writeLimitError()],
      context: { phase: "primary", outcome: "success" },
      attempts: 2,
    },
    {
      name: "an exhausted retryable write limit",
      failures: () =>
        [1, 2, 3].map(() =>
          writeLimitError("[Request ID: 0123456789abcdef] Server Error"),
        ),
      context: { phase: "provider_retry", outcome: "error" },
      attempts: 3,
    },
  ])(
    "logs the finish leg, outcome and actual attempts for $name",
    async ({ failures, context, attempts }) => {
      const marked = await runUpdateChat(failures(), context);
      const unmarked = await runUpdateChat(failures());

      expect(marked.terminalLogs).toHaveLength(1);
      expect(marked.terminalLogs[0]).toMatchObject({
        db_operation: "chats.updateChat",
        chat_id: "chat-1",
        finish_phase: context.phase,
        finish_outcome: context.outcome,
        db_attempt_count: attempts,
      });
      expect(marked.mutationCalls).toHaveLength(attempts);

      // Mutation input, attempts, rejection and PostHog event are unchanged.
      expect(marked.mutationCalls).toEqual(unmarked.mutationCalls);
      expect(marked.thrown).toMatchObject({
        type: unmarked.thrown.type,
        surface: unmarked.thrown.surface,
        message: unmarked.thrown.message,
        cause: unmarked.thrown.cause,
      });
      expect(marked.thrown.metadata).toEqual(unmarked.thrown.metadata);
      expect(marked.phEvents).toEqual(unmarked.phEvents);
      for (const field of finishFieldNames) {
        expect(unmarked.terminalLogs[0]).not.toHaveProperty(field);
        expect(marked.thrown.metadata).not.toHaveProperty(field);
      }
    },
  );

  it.each([
    {
      name: "a non-write-limit failure",
      failures: () => [new Error("Invalid todos")],
      context: { phase: "primary", outcome: "error" },
    },
    {
      name: "a write-limit phrase only inside a redacted credential or unrelated field",
      failures: () => [
        Object.assign(new Error("Convex error"), {
          data: {
            causeMessage: `password="${writeLimitMessage}"`,
            prompt: writeLimitMessage,
          },
        }),
      ],
      context: { phase: "primary", outcome: "error" },
      leaked: [writeLimitMessage],
    },
    {
      name: "an unrecognized phase",
      failures: () => [writeLimitError()],
      context: { phase: "prompt text", outcome: "success" },
      leaked: ["prompt text"],
    },
    {
      name: "an unrecognized outcome",
      failures: () => [writeLimitError()],
      context: { phase: "primary", outcome: "secret output" },
      leaked: ["secret output"],
    },
  ])("adds no unverified finish facts for $name", async (testCase) => {
    const { terminalLogs, mutationCalls } = await runUpdateChat(
      testCase.failures(),
      testCase.context,
    );

    expect(terminalLogs).toHaveLength(1);
    expect(terminalLogs[0]).not.toHaveProperty("finish_phase");
    expect(terminalLogs[0]).not.toHaveProperty("finish_outcome");
    if (testCase.leaked) {
      const serialized = JSON.stringify({ terminalLogs, mutationCalls });
      for (const value of testCase.leaked) {
        expect(serialized).not.toContain(value);
      }
    }
    expect(terminalLogs[0]).not.toHaveProperty("db_attempt_count");
  });

  it("preserves the write failure if the finish context cannot be read", async () => {
    const { thrown, terminalLogs } = await runUpdateChat([writeLimitError()], {
      get phase() {
        throw new Error("unreadable");
      },
      outcome: "error",
    });
    expect(thrown.cause).toContain(writeLimitMessage);
    expect(terminalLogs).toHaveLength(1);
    for (const field of finishFieldNames)
      expect(terminalLogs[0]).not.toHaveProperty(field);
  });
});

describe("updateChatTitle", () => {
  it("sends only title fields through the title-specific mutation", async () => {
    const { mockMutation, updateChatTitle } = await loadSaveMessageWithMocks();

    await expect(
      updateChatTitle({ chatId: "chat-1", title: "Generated Title" }),
    ).resolves.toEqual({ id: "message-1" });

    expect(mockMutation).toHaveBeenCalledTimes(1);
    const mutationArgs = mockMutation.mock.calls[0]?.[1] as Record<
      string,
      unknown
    >;
    expect(mutationArgs).toMatchObject({
      chatId: "chat-1",
      title: "Generated Title",
    });
    expect(Object.keys(mutationArgs).sort()).toEqual([
      "chatId",
      "serviceKey",
      "title",
    ]);
  });
});

describe("setActiveTriggerRun", () => {
  it("returns the explicit Convex association result", async () => {
    const { mockMutation, setActiveTriggerRun } =
      await loadSaveMessageWithMocks();
    mockMutation.mockResolvedValue("deleting" as never);

    await expect(
      setActiveTriggerRun({
        chatId: "chat-1",
        triggerRunId: "run-1",
      }),
    ).resolves.toBe("deleting");
  });

  it("preserves transient database failures with queryable run metadata", async () => {
    const { mockMutation, setActiveTriggerRun } =
      await loadSaveMessageWithMocks();
    mockMutation.mockRejectedValue(new TypeError("fetch failed") as never);
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(
        setActiveTriggerRun({
          chatId: "chat-1",
          triggerRunId: "run-1",
          expectedRunId: "run-0",
        }),
      ).rejects.toMatchObject({
        type: "offline",
        surface: "database",
        statusCode: 503,
        metadata: expect.objectContaining({
          db_operation: "chats.setActiveTriggerRun",
          db_retry_reason: "network_fetch_failed",
          chat_id: "chat-1",
          trigger_run_id: "run-1",
          expected_run_id: "run-0",
        }),
      });
    } finally {
      errorSpy.mockRestore();
    }
  });
});

describe("saveMessage", () => {
  it.each([
    "file_missing",
    "file_lookup_failed",
    "file_not_owned",
    "private-file-name",
  ])("logs only an allowlisted file validation reason: %s", async (reason) => {
    const { saveMessage, mockMutation, mockPhEvent } =
      await loadSaveMessageWithMocks();
    const failure = Object.assign(
      new Error("[Request ID: file-check] Server Error"),
      {
        data: {
          code: "MESSAGE_SAVE_FAILED",
          failureStage: "validate_new_message_file_ownership",
          fileValidationReason: reason,
        },
      },
    );
    mockMutation.mockRejectedValue(failure as never);
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const error = await saveMessage({
        chatId: "chat-1",
        userId: "user-1",
        message: {
          id: "message-1",
          role: "user",
          parts: [{ type: "text", text: "attachment" }],
        },
      }).catch((e: unknown) => e);
      expect(mockMutation).toHaveBeenCalledTimes(1);
      const diagnostics = mockPhEvent.mock.calls.find(
        (call) => call[0] === "database_operation_failed",
      )?.[1];
      expect(diagnostics).toBeDefined();
      expect(diagnostics?.db_file_validation_reason).toBe(
        reason === "private-file-name" ? undefined : reason,
      );
      expect(diagnostics?.db_failure_stage).toBe(
        "validate_new_message_file_ownership",
      );
      expect(error).toMatchObject({ type: "bad_request", surface: "database" });
      const { serializeChatSDKErrorForStream } = await import("@/lib/errors");
      const wireError = serializeChatSDKErrorForStream(
        error as import("@/lib/errors").ChatSDKError,
      );
      expect(wireError).toContain(
        "Something went wrong. Please try again later.",
      );
      expect(wireError).not.toContain(reason);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("forwards the durable Trigger run ID to Convex", async () => {
    const { saveMessage, mockMutation } = await loadSaveMessageWithMocks();

    await saveMessage({
      chatId: "chat-1",
      userId: "user-1",
      message: {
        id: "message-1",
        role: "assistant",
        parts: [{ type: "text", text: "partial output" }],
      },
      finishReason: "trigger_crashed_client_saved",
      triggerRunId: "run-1",
    });

    expect(mockMutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        finishReason: "trigger_crashed_client_saved",
        triggerRunId: "run-1",
      }),
    );
  });

  it("sanitizes assistant parts before storage compaction", async () => {
    const { saveMessage, mockCompactMessageForStorage } =
      await loadSaveMessageWithMocks();
    const circularOutput: Record<string, unknown> = { ok: true };
    circularOutput.self = circularOutput;

    await expect(
      saveMessage({
        chatId: "chat-1",
        userId: "user-1",
        message: {
          id: "message-1",
          role: "assistant",
          parts: [
            {
              type: "tool-run_terminal_cmd",
              state: "output-available",
              input: { command: "echo hi" },
              output: circularOutput,
            } as any,
          ],
        },
      }),
    ).resolves.toBeDefined();

    const compactedMessage = mockCompactMessageForStorage.mock
      .calls[0]?.[0] as {
      parts: Array<{ output?: unknown }>;
    };

    expect(compactedMessage.parts[0].output).toEqual({
      ok: true,
      self: "[Circular]",
    });
    expect(() => JSON.stringify(compactedMessage.parts)).not.toThrow();
  });

  it("retains preview references even when storage compaction prunes the tool output", async () => {
    const { saveMessage, mockMutation, mockCompactMessageForStorage } =
      await loadSaveMessageWithMocks();
    mockCompactMessageForStorage.mockImplementation((message: any) => ({
      message: {
        ...message,
        parts: [{ ...message.parts[0], output: "[File: view preview.jpg]" }],
      },
      compacted: true,
      beforeSizeBytes: 900_000,
      afterSizeBytes: 100,
      strippedUiOnlyFields: true,
      prunedCount: 1,
    }));
    await saveMessage({
      chatId: "chat-1",
      userId: "user-1",
      message: {
        id: "message-1",
        role: "assistant",
        parts: [
          {
            type: "tool-file",
            toolCallId: "tool-1",
            state: "output-available",
            input: { action: "view", path: "preview.jpg" },
            output: { previewFiles: [{ fileId: "preview-1" }] },
          },
        ],
      } as any,
    });
    expect(mockMutation.mock.calls[0]?.[1]).toMatchObject({
      previewFileIds: ["preview-1"],
      parts: [expect.objectContaining({ output: "[File: view preview.jpg]" })],
    });
  });

  it("removes OpenRouter reasoning metadata before storage compaction", async () => {
    const { saveMessage, mockCompactMessageForStorage } =
      await loadSaveMessageWithMocks();

    await expect(
      saveMessage({
        chatId: "chat-1",
        userId: "user-1",
        message: {
          id: "message-1",
          role: "assistant",
          parts: [
            {
              type: "reasoning",
              state: "done",
              text: "private chain of thought",
              providerMetadata: {
                openrouter: {
                  reasoning_details: [
                    {
                      type: "reasoning.text",
                      text: "private chain of thought",
                    },
                  ],
                },
              },
            },
            {
              type: "tool-run_terminal_cmd",
              state: "output-available",
              toolCallId: "call-1",
              input: { command: "echo hi" },
              output: { result: { exitCode: 0, output: "hi" } },
              callProviderMetadata: {
                openrouter: {
                  reasoning_details: [
                    { type: "reasoning.text", text: "private tool thought" },
                  ],
                },
              },
              providerMetadata: {
                google: { thought_signature: "gemini-signature" },
              },
            },
          ],
        },
      }),
    ).resolves.toBeDefined();

    const compactedMessage = mockCompactMessageForStorage.mock
      .calls[0]?.[0] as {
      parts: Array<Record<string, unknown>>;
    };

    expect(compactedMessage.parts).toHaveLength(2);
    expect(compactedMessage.parts[0]).toMatchObject({
      type: "reasoning",
      state: "done",
      text: "private chain of thought",
    });
    expect(compactedMessage.parts[0].providerMetadata).toBeUndefined();
    expect(compactedMessage.parts[1].type).toBe("tool-run_terminal_cmd");
    expect(compactedMessage.parts[1].providerMetadata).toEqual({
      google: { thought_signature: "gemini-signature" },
    });
    expect(compactedMessage.parts[1].callProviderMetadata).toBeUndefined();
    expect(JSON.stringify(compactedMessage.parts)).not.toContain(
      "reasoning_details",
    );
  });

  it("sanitizes usage metadata before saving", async () => {
    const { saveMessage, mockMutation } = await loadSaveMessageWithMocks();
    const invalidUsageKey = "$provider\nraw";

    await expect(
      saveMessage({
        chatId: "chat-1",
        userId: "user-1",
        message: {
          id: "message-1",
          role: "assistant",
          parts: [{ type: "text", text: "done" }],
        },
        usage: {
          inputTokens: 12,
          [invalidUsageKey]: { ok: true },
        },
      }),
    ).resolves.toBeDefined();

    const mutationArgs = mockMutation.mock.calls[0]?.[1] as {
      usage?: Record<string, unknown>;
    };
    expect(mutationArgs.usage?.inputTokens).toBe(12);
    expect(mutationArgs.usage?.[invalidUsageKey]).toBeUndefined();

    const renamedFields = mutationArgs.usage?._convex_renamed_fields as Array<{
      storedKey: string;
      originalKey: string;
    }>;
    const renamedUsageField = renamedFields.find(
      (field) => field.originalKey === invalidUsageKey,
    );
    expect(renamedUsageField?.storedKey).toMatch(/^field_provider_raw_/);
    expect(mutationArgs.usage?.[renamedUsageField!.storedKey]).toEqual({
      ok: true,
    });
  });

  it("retries transient Convex WorkerOverloaded save failures before surfacing an error", async () => {
    const { saveMessage, mockMutation } = await loadSaveMessageWithMocks();
    const convexError = new Error("[Request ID: abc] Server Error") as Error & {
      data?: unknown;
    };
    convexError.name = "ConvexError";
    convexError.data = {
      code: "MESSAGE_SAVE_FAILED",
      message: "Failed to save message",
      failureStage: "insert_message",
      causeName: "WorkerOverloaded",
      causeMessage: "Worker overloaded",
    };
    mockMutation
      .mockRejectedValueOnce(convexError as never)
      .mockRejectedValueOnce(convexError as never)
      .mockResolvedValueOnce({ id: "message-1" } as never);

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await expect(
        saveMessage({
          chatId: "chat-1",
          userId: "user-1",
          message: {
            id: "message-1",
            role: "assistant",
            parts: [{ type: "text", text: "done" }],
          },
        }),
      ).resolves.toEqual({ id: "message-1" });

      expect(mockMutation).toHaveBeenCalledTimes(3);
      const retryEvents = warnSpy.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter((payload) => payload.event === "message_save_retry_scheduled");
      expect(retryEvents).toHaveLength(2);
      expect(retryEvents[0]).toMatchObject({
        retry_reason: "worker_overloaded",
        attempt: 1,
        next_attempt: 2,
        retry_delay_ms: 0,
        chat_id: "chat-1",
        message_id: "message-1",
      });
      expect(retryEvents[1]).toMatchObject({
        retry_reason: "worker_overloaded",
        attempt: 2,
        next_attempt: 3,
        retry_delay_ms: 0,
        chat_id: "chat-1",
        message_id: "message-1",
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("retries and classifies exhausted Convex write-rate limits as unavailable", async () => {
    const { saveMessage, mockMutation, mockPhEvent } =
      await loadSaveMessageWithMocks();
    const writeRateError = new Error(
      "[Request ID: abc] Server Error",
    ) as Error & {
      data?: unknown;
    };
    writeRateError.name = "ConvexError";
    writeRateError.data = {
      code: "MESSAGE_SAVE_FAILED",
      message: "Failed to save message",
      failureStage: "insert_message",
      causeName: "TooManyWrites",
      causeMessage:
        "Too many writes per second. Your deployment is limited to 8 MiB bytes written per 1 second.",
    };
    mockMutation.mockRejectedValue(writeRateError as never);

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      const thrown = await saveMessage({
        chatId: "chat-1",
        userId: "user-1",
        message: {
          id: "message-1",
          role: "user",
          parts: [{ type: "text", text: "hello" }],
        },
      }).catch((error) => error);

      expect(thrown).toMatchObject({
        type: "offline",
        surface: "database",
        statusCode: 503,
        metadata: expect.objectContaining({
          db_operation: "messages.saveMessage",
          db_retry_reason: "convex_write_rate_limited",
        }),
      });
      expect(mockMutation).toHaveBeenCalledTimes(3);

      const retryEvents = warnSpy.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter((payload) => payload.event === "message_save_retry_scheduled");
      expect(retryEvents).toHaveLength(2);
      expect(retryEvents[0]).toMatchObject({
        retry_reason: "convex_write_rate_limited",
        attempt: 1,
        next_attempt: 2,
        retry_delay_ms: 0,
        chat_id: "chat-1",
        message_id: "message-1",
      });
      expect(mockPhEvent).toHaveBeenCalledWith(
        "database_operation_failed",
        expect.objectContaining({
          db_operation: "messages.saveMessage",
          db_retry_reason: "convex_write_rate_limited",
        }),
      );
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("maps Convex message-size rejections to a user-facing bad request", async () => {
    const { saveMessage, mockMutation } = await loadSaveMessageWithMocks();
    const convexError = new Error("[Request ID: abc] Server Error") as Error & {
      data?: unknown;
    };
    convexError.name = "ConvexError";
    convexError.data = {
      code: "MESSAGE_TOO_LARGE",
      message: "Message is too large to save",
      failureStage: "prepare_insert_message",
    };
    mockMutation.mockRejectedValueOnce(convexError as never);

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(
        saveMessage({
          chatId: "chat-1",
          userId: "user-1",
          message: {
            id: "message-1",
            role: "user",
            parts: [{ type: "text", text: "x".repeat(990 * 1024) }],
          },
        }),
      ).rejects.toMatchObject({
        type: "bad_request",
        surface: "api",
        statusCode: 400,
        cause:
          "Your message is too large to save. Please shorten it or attach the content as a file instead.",
        metadata: expect.objectContaining({
          db_operation: "messages.saveMessage",
          db_error_code: "MESSAGE_TOO_LARGE",
        }),
      });

      const warnEvents = warnSpy.mock.calls.map(([line]) => {
        const payload = JSON.parse(String(line));
        return payload.event;
      });
      expect(warnEvents).toContain("message_save_rejected_too_large");
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("treats wrapped canceled-chat message saves as warnings", async () => {
    const { saveMessage, mockMutation } = await loadSaveMessageWithMocks();
    const convexError = new Error("[Request ID: abc] Server Error") as Error & {
      data?: unknown;
    };
    convexError.name = "ConvexError";
    convexError.data = {
      code: "MESSAGE_SAVE_FAILED",
      message: "Failed to save message",
      failureStage: "verify_chat_writable_for_insert",
      causeData: {
        code: "CHAT_CANCELED",
        message: "This chat is no longer accepting new messages",
      },
    };
    mockMutation.mockRejectedValueOnce(convexError as never);

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(
        saveMessage({
          chatId: "chat-1",
          userId: "user-1",
          message: {
            id: "message-1",
            role: "user",
            parts: [{ type: "text", text: "next prompt" }],
          },
        }),
      ).rejects.toMatchObject({
        type: "bad_request",
        surface: "chat",
        statusCode: 400,
        cause:
          "This chat was stopped before your message could be saved. Please send it again.",
        metadata: expect.objectContaining({
          db_operation: "messages.saveMessage",
          db_error_code: "MESSAGE_SAVE_FAILED",
          db_cause_error_code: "CHAT_CANCELED",
          db_failure_stage: "verify_chat_writable_for_insert",
        }),
      });

      const warnEvents = warnSpy.mock.calls.map(([line]) => {
        const payload = JSON.parse(String(line));
        return payload.event;
      });
      expect(warnEvents).toContain("message_save_rejected_chat_canceled");
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("classifies nested message ownership denials without logging Convex error data", async () => {
    const { saveMessage, mockMutation } = await loadSaveMessageWithMocks();
    const convexError = new Error("[Request ID: abc] Server Error") as Error & {
      data?: unknown;
    };
    convexError.name = "ConvexError";
    convexError.data = {
      code: "MESSAGE_SAVE_FAILED",
      message: "Failed to save message",
      failureStage: "verify_existing_message_ownership",
      causeData: {
        code: "MESSAGE_UNAUTHORIZED",
        message: "You don't have permission to update this message",
      },
      causeMessage:
        '{"code":"MESSAGE_UNAUTHORIZED","message":"You don\'t have permission to update this message"}',
      chatId: "nested-chat-id",
      messageId: "nested-message-id",
      operation: "messages.saveMessage",
    };
    mockMutation.mockRejectedValueOnce(convexError as never);

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      const thrown = await saveMessage({
        chatId: "test1",
        userId: "user-1",
        message: {
          id: "1",
          role: "user",
          parts: [{ type: "text", text: "hi" }],
        },
      }).catch((error) => error);

      expect(thrown).toMatchObject({
        type: "forbidden",
        surface: "chat",
        statusCode: 403,
        metadata: expect.objectContaining({
          db_operation: "messages.saveMessage",
          db_error_name: "ConvexError",
          db_error_message: "[Request ID: abc] Server Error",
          db_error_code: "MESSAGE_SAVE_FAILED",
          db_cause_error_code: "MESSAGE_UNAUTHORIZED",
          db_failure_stage: "verify_existing_message_ownership",
        }),
      });
      expect(thrown.metadata).not.toHaveProperty("db_error_data");

      const warnPayloads = warnSpy.mock.calls.map(([line]) =>
        JSON.parse(String(line)),
      );
      const accessDeniedPayload = warnPayloads.find(
        (payload) => payload.event === "chat_access_denied",
      );
      expect(accessDeniedPayload).toMatchObject({
        level: "warn",
        db_operation: "messages.saveMessage",
        db_error_code: "MESSAGE_SAVE_FAILED",
        db_cause_error_code: "MESSAGE_UNAUTHORIZED",
        db_failure_stage: "verify_existing_message_ownership",
        chat_id: "test1",
        user_id: "user-1",
        message_id: "1",
      });
      expect(accessDeniedPayload).not.toHaveProperty("db_error_data");
      expect(JSON.stringify(accessDeniedPayload)).not.toContain("causeData");
      expect(JSON.stringify(accessDeniedPayload)).not.toContain(
        "You don't have permission to update this message",
      );
      expect(JSON.stringify(accessDeniedPayload)).not.toContain(
        "nested-chat-id",
      );
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

describe("getMessagesByChatId", () => {
  it.each([
    { mode: "agent" as const, saved: true },
    { mode: "ask" as const, saved: false },
  ])(
    "tells $mode that the request behind the new message was stopped",
    async ({ mode, saved }) => {
      const { getMessagesByChatId, mockQuery } =
        await loadSaveMessageWithMocks();
      const next = {
        id: "next",
        role: "user" as const,
        parts: [{ type: "text" as const, text: "Run the second command" }],
      };
      // The stopped request and its thinking-only reply sit on separate pages.
      mockQuery
        .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
        .mockResolvedValueOnce({
          page: [
            ...(saved ? [next] : []),
            {
              id: "stopped-reply",
              role: "assistant",
              parts: [{ type: "reasoning", text: "Starting." }],
              user_stopped: true,
            },
          ],
          isDone: false,
          continueCursor: "next-page",
        })
        .mockResolvedValueOnce({
          page: [
            {
              id: "stopped",
              role: "user",
              parts: [{ type: "text", text: "Run the first command" }],
            },
          ],
          isDone: true,
          continueCursor: null,
        });

      const { truncatedMessages } = await getMessagesByChatId({
        chatId: "chat-1",
        userId: "user-1",
        subscription: "pro",
        mode,
        newMessages: saved ? [] : [next],
      });

      expect(truncatedMessages[0].parts).toEqual([
        { type: "text", text: "Run the first command" },
        {
          type: "text",
          text: expect.stringContaining("The user stopped this request"),
        },
      ]);
      expect(truncatedMessages.at(-1)).toEqual(next);
    },
  );

  it("regenerates a stopped request without calling it stopped", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const request = {
      id: "stopped",
      role: "user" as const,
      parts: [{ type: "text" as const, text: "Run the command" }],
    };
    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: [{ ...request, user_stopped: true }],
        isDone: true,
        continueCursor: null,
      });

    const { truncatedMessages } = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      mode: "agent",
      regenerate: true,
      newMessages: [request],
    });

    expect(truncatedMessages).toEqual([request]);
  });

  it.each(["ask", "agent"] as const)(
    "regenerates %s from the saved user turn when discarded answers exceed the history budget",
    async (mode) => {
      const { getMessagesByChatId, mockQuery } =
        await loadSaveMessageWithMocks();
      const history = [
        {
          id: "old-user",
          role: "user",
          parts: [{ type: "text", text: "Earlier question" }],
        },
        {
          id: "old-answer",
          role: "assistant",
          parts: [{ type: "text", text: "Earlier answer" }],
        },
        {
          id: "retry-user",
          role: "user",
          parts: [{ type: "text", text: "Reply OK" }],
        },
      ];
      const discardedAnswers = [
        {
          id: "draft",
          role: "assistant",
          parts: [{ type: "text", text: "Discard this draft" }],
        },
        {
          id: "oversized-answer",
          role: "assistant",
          parts: [
            {
              type: "tool-test",
              toolCallId: "test-call",
              state: "output-available",
              input: {},
              output: { text: "\u0001".repeat(100_001) },
            },
          ],
        },
      ];
      mockQuery
        .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
        .mockResolvedValueOnce({
          page: [...history, ...discardedAnswers].reverse(),
          isDone: true,
          continueCursor: null,
        });
      const result = await getMessagesByChatId({
        chatId: "chat-1",
        userId: "user-1",
        subscription: "free",
        mode,
        regenerate: true,
        newMessages: [
          {
            id: "untrusted-client-turn",
            role: "user",
            parts: [{ type: "text", text: "Must not replace saved history" }],
          },
        ],
      });
      expect(result.truncatedMessages).toEqual(history);
    },
  );

  it("backfills the user turn when the first regeneration page contains only discarded answers", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const user = {
      id: "retry-user",
      role: "user",
      parts: [{ type: "text", text: "Reply OK" }],
    };
    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: [
          {
            id: "oversized-answer",
            role: "assistant",
            parts: [
              {
                type: "tool-test",
                toolCallId: "test-call",
                state: "output-available",
                input: {},
                output: { text: "\u0001".repeat(100_001) },
              },
            ],
          },
        ],
        isDone: false,
        continueCursor: "next-page",
      })
      .mockResolvedValueOnce({
        page: [user],
        isDone: true,
        continueCursor: null,
      });
    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "free",
      mode: "agent",
      regenerate: true,
      newMessages: [],
    });
    expect(result.truncatedMessages).toEqual([user]);
    expect(mockQuery).toHaveBeenCalledTimes(3);
    expect(mockQuery.mock.calls[2]?.[1]).toMatchObject({
      paginationOpts: { numItems: 64, cursor: "next-page" },
    });
  });

  it("keeps the history budget for an oversized user turn during regeneration", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: [
          {
            id: "answer",
            role: "assistant",
            parts: [{ type: "text", text: "Replace me" }],
          },
          {
            id: "oversized-user",
            role: "user",
            parts: [
              { type: "text", text: "\u0001".repeat(MAX_TOKENS_PAID + 1) },
            ],
          },
        ],
        isDone: true,
        continueCursor: null,
      });
    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "free",
      mode: "agent",
      regenerate: true,
      newMessages: [],
    });
    expect(result.truncatedMessages).toEqual([]);
  });

  it("keeps the bounded page cap when regeneration backfills through discarded answers", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    mockQuery.mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" });
    for (let page = 0; page < 8; page++) {
      mockQuery.mockResolvedValueOnce({
        page: [
          {
            id: `answer-${page}`,
            role: "assistant",
            parts: [{ type: "text", text: "Discard me" }],
          },
        ],
        isDone: false,
        continueCursor: `page-${page + 1}`,
      });
    }
    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "free",
      mode: "agent",
      regenerate: true,
      newMessages: [],
    });
    expect(result.truncatedMessages).toEqual([]);
    expect(result.historyTruncated).toBe(true);
    expect(mockQuery).toHaveBeenCalledTimes(9);
  });

  const oversizedHistory = (): UIMessage[] => {
    const parts: UIMessage["parts"] = [];
    for (let index = 0; index < 56; index++) {
      parts.push(
        { type: "step-start" },
        {
          type: "tool-run_terminal_cmd",
          toolCallId: `fixture-call-${index}`,
          state: "output-available",
          input: { command: "synthetic read-only fixture" },
          output: {
            stdout: "\u0001".repeat(1_800),
            ...(index === 0 && {
              result: { session: "term_fixture_123", pid: 12345 },
            }),
          },
        },
      );
    }
    for (let index = 0; index < 24; index++)
      parts.push({ type: "text", text: `Latest evidence ${index}.` });
    for (let index = 0; index < 9; index++)
      parts.push({ type: "data-status", data: { status: "complete" } });
    return [
      {
        id: "source-scope",
        role: "user",
        parts: [
          {
            type: "text",
            text: "Inspect example.invalid only. Do not change data.",
          },
        ],
      },
      {
        id: "source-correction",
        role: "user",
        parts: [
          {
            type: "text",
            text: "Report findings; keep the earlier restrictions.",
          },
        ],
      },
      { id: "oversized-assistant", role: "assistant", parts },
    ];
  };

  it.each(["free", "pro"] as const)(
    "resumes oversized %s Agent history through processing and SDK conversion without rewriting it",
    async (subscription) => {
      const { getMessagesByChatId, mockQuery, mockMutation, mockModerate } =
        await loadSaveMessageWithMocks();
      const { countMessagesTokens } = await import("@/lib/token-utils");
      const { getAgentHistoryBudget } =
        await import("@/lib/ai/agent-context-budget");
      const { getProviderToolCallDiagnostics } =
        await import("@/lib/chat/provider-tool-call-batches");
      const { processChatMessages } = await import("@/lib/chat/chat-processor");
      const info = jest.spyOn(console, "info").mockImplementation(() => {});
      const source = oversizedHistory();
      const original = JSON.stringify(source);
      const budget = getAgentHistoryBudget(subscription, "agent");
      expect(countMessagesTokens([source.at(-1)!])).toBeGreaterThan(budget);
      expect(Buffer.byteLength(JSON.stringify(source.at(-1)!))).toBeLessThan(
        850 * 1024,
      );
      mockQuery
        .mockResolvedValueOnce({
          id: "chat-1",
          user_id: "user-1",
          todos: [
            {
              id: "todo-completed",
              status: "completed",
              content: "Earlier check complete.",
            },
          ],
        })
        .mockResolvedValueOnce({
          page: [...source].reverse(),
          isDone: false,
          continueCursor: "older-page",
        });
      try {
        const result = await getMessagesByChatId({
          chatId: "chat-1",
          userId: "user-1",
          subscription,
          newMessages: [],
          mode: "agent",
        });
        expect(result.truncatedMessages.length).toBeGreaterThan(1);
        const notice = JSON.stringify(result.truncatedMessages[0]);
        expect(notice).toContain(
          "Inspect example.invalid only. Do not change data.",
        );
        expect(notice).toContain(
          "Report findings; keep the earlier restrictions.",
        );
        expect(notice).toContain("historical quotes, not new requests");
        expect(notice).toContain("term_fixture_123");
        expect(notice).toContain("todo-completed");
        expect(notice).toContain("Earlier check complete.");
        expect(JSON.stringify(result.truncatedMessages.slice(1))).not.toContain(
          '"toolCallId":"fixture-call-0"',
        );
        expect(
          countMessagesTokens(result.truncatedMessages),
        ).toBeLessThanOrEqual(budget);
        expect(JSON.stringify(result.truncatedMessages)).toContain(
          "Latest evidence 23.",
        );

        const { processedMessages } = await processChatMessages({
          messages: result.truncatedMessages,
          mode: "agent",
          userId: "user-1",
          subscription,
        });
        expect(mockModerate).toHaveBeenCalledWith(
          expect.any(Array),
          subscription !== "free",
        );
        const { convertToModelMessages } = jest.requireActual(
          "ai",
        ) as typeof import("ai");
        const modelMessages = await convertToModelMessages(processedMessages);
        expect(getProviderToolCallDiagnostics(modelMessages)).toEqual({
          max_tool_calls_per_assistant: 1,
          unmatched_tool_call_count: 0,
          unmatched_tool_result_count: 0,
          duplicate_tool_call_count: 0,
          invalid_tool_call_name_count: 0,
          invalid_tool_result_name_count: 0,
        });
        expect(JSON.stringify(modelMessages)).toContain("Latest evidence 23.");
        expect(JSON.stringify(source)).toBe(original);
        expect(mockMutation).not.toHaveBeenCalled();
        // A partial projection must not reopen backfill merely because its
        // message count happens to match the fetched page's count.
        expect(mockQuery).toHaveBeenCalledTimes(2);
        const diagnostics = info.mock.calls
          .map(([line]) => String(line))
          .join("\n");
        expect(diagnostics).not.toContain("example.invalid");
        expect(diagnostics).not.toContain("fixture-call-");
        expect(diagnostics).not.toContain("term_fixture_123");
        expect(diagnostics).not.toContain("Earlier check complete.");
      } finally {
        info.mockRestore();
      }
    },
  );

  it("keeps bounded history usable when its diagnostic logger throws", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const source = oversizedHistory();
    const info = jest.spyOn(console, "info").mockImplementation(() => {
      throw new Error("logger unavailable");
    });
    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: [...source].reverse(),
        isDone: true,
        continueCursor: null,
      });
    try {
      const result = await getMessagesByChatId({
        chatId: "chat-1",
        userId: "user-1",
        subscription: "free",
        newMessages: [],
        mode: "agent",
      });
      expect(result.truncatedMessages.length).toBeGreaterThan(1);
    } finally {
      info.mockRestore();
    }
  });

  it("includes interrupted-tool repair in the shared projection budget", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const { countMessagesTokens } = await import("@/lib/token-utils");
    const { getAgentHistoryBudget } =
      await import("@/lib/ai/agent-context-budget");
    const source = oversizedHistory();
    for (let index = 0; index < 160; index++)
      source.at(-1)!.parts.push(
        { type: "step-start" },
        {
          type: "tool-run_terminal_cmd",
          toolCallId: `interrupted-${index}`,
          state: "input-available",
          input: { command: "fixture" },
        },
      );
    const original = JSON.stringify(source);
    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: [...source].reverse(),
        isDone: true,
        continueCursor: null,
      });
    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "free",
      newMessages: [],
      mode: "agent",
    });
    expect(result.truncatedMessages.length).toBeGreaterThan(1);
    expect(countMessagesTokens(result.truncatedMessages)).toBeLessThanOrEqual(
      getAgentHistoryBudget("free", "agent"),
    );
    expect(JSON.stringify(source)).toBe(original);
  });

  it("does not reopen backfill after partially projecting a two-record history", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const source = oversizedHistory();
    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: [source.at(-1), source[0]],
        isDone: false,
        continueCursor: "older-page",
      })
      .mockResolvedValueOnce({ page: [], isDone: true, continueCursor: null });
    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "free",
      newMessages: [],
      mode: "agent",
    });
    expect(result.truncatedMessages).toHaveLength(2);
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it("backfills source user instructions before recovering an oversized assistant tail", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const source = oversizedHistory();
    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: [
          source.at(-1),
          {
            id: "automatic-continue",
            role: "user",
            metadata: { isAutoContinue: true },
            parts: [{ type: "text", text: "Continue automatically." }],
          },
        ],
        isDone: false,
        continueCursor: "source-page",
      })
      .mockResolvedValueOnce({
        page: source.slice(0, -1).reverse(),
        isDone: true,
        continueCursor: null,
      });
    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "free",
      newMessages: [],
      mode: "agent",
    });
    expect(result.truncatedMessages.length).toBeGreaterThan(1);
    expect(JSON.stringify(result.truncatedMessages[0])).toContain(
      "Inspect example.invalid only. Do not change data.",
    );
    expect(JSON.stringify(result.truncatedMessages[0])).toContain(
      "Report findings; keep the earlier restrictions.",
    );
    expect(mockQuery.mock.calls[2]?.[1]).toMatchObject({
      paginationOpts: { numItems: 64, cursor: "source-page" },
    });
    expect(mockQuery).toHaveBeenCalledTimes(3);
  });

  it("keeps the bounded page cap when oversized history has no source user instructions", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const assistant = oversizedHistory().at(-1)!;
    mockQuery.mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" });
    for (let page = 0; page < 8; page++) {
      mockQuery.mockResolvedValueOnce({
        page: [{ ...assistant, id: `assistant-page-${page}` }],
        isDone: false,
        continueCursor: `older-page-${page + 1}`,
      });
    }
    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "free",
      newMessages: [],
      mode: "agent",
    });
    expect(result.truncatedMessages).toEqual([]);
    expect(result.historyTruncated).toBe(true);
    expect(mockQuery).toHaveBeenCalledTimes(9);
  });

  it("backfills 110 short messages in 3 adaptive pages without losing message #1", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const allDesc = Array.from({ length: 110 }, (_, idx) => {
      const msgNumber = 110 - idx;
      return {
        id: `msg-${msgNumber}`,
        role: msgNumber % 2 === 1 ? ("user" as const) : ("assistant" as const),
        parts: [
          {
            type: "text" as const,
            text:
              msgNumber === 1
                ? "Initial constraint: only test staging.example.test."
                : `Short turn ${msgNumber}`,
          },
        ],
      };
    });

    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: allDesc.slice(0, 24),
        isDone: false,
        continueCursor: "p2",
      })
      .mockResolvedValueOnce({
        page: allDesc.slice(24, 88),
        isDone: false,
        continueCursor: "p3",
      })
      .mockResolvedValueOnce({
        page: allDesc.slice(88),
        isDone: true,
        continueCursor: null,
      });

    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      newMessages: [],
      mode: "agent",
    });

    expect(result.historyTruncated).toBe(false);
    expect(result.truncatedMessages).toHaveLength(110);
    expect(result.truncatedMessages[0].id).toBe("msg-1");
    expect(result.truncatedMessages.at(-1)?.id).toBe("msg-110");
    expect(
      mockQuery.mock.calls
        .slice(1)
        .map((call) => call[1].paginationOpts.numItems),
    ).toEqual([24, 64, 96]);
  });

  it("backfills 140 messages back to a saved summary cutoff without dropping intermediate turns", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    // Messages #30..#140 in descending order (111 messages)
    const afterSummaryDesc = Array.from({ length: 111 }, (_, idx) => {
      const msgNumber = 140 - idx;
      return {
        id: `msg-${msgNumber}`,
        role: msgNumber % 2 === 1 ? ("user" as const) : ("assistant" as const),
        parts: [{ type: "text" as const, text: `Turn ${msgNumber}` }],
      };
    });

    mockQuery
      .mockResolvedValueOnce({
        id: "chat-1",
        user_id: "user-1",
        latest_summary_id: "summary-30",
      })
      .mockResolvedValueOnce({
        summary_text: "Summary through msg 30.",
        summary_up_to_message_id: "msg-30",
      })
      .mockResolvedValueOnce({
        page: afterSummaryDesc.slice(0, 24),
        isDone: false,
        continueCursor: "p2",
      })
      .mockResolvedValueOnce({
        page: afterSummaryDesc.slice(24, 88),
        isDone: false,
        continueCursor: "p3",
      })
      .mockResolvedValueOnce({
        page: afterSummaryDesc.slice(88),
        isDone: true,
        continueCursor: null,
      });

    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      newMessages: [],
      mode: "agent",
    });

    expect(result.historyTruncated).toBe(true);
    // [summaryMessage, msg-31..msg-140] -> 1 + 110 = 111 messages
    expect(result.truncatedMessages).toHaveLength(111);
    expect(result.truncatedMessages[1].id).toBe("msg-31");
    expect(result.truncatedMessages.at(-1)?.id).toBe("msg-140");
  });

  it("loads an exact 400-message chat without marking historyTruncated and caps 401+ messages at 400", async () => {
    const makeDesc = (total: number) =>
      Array.from({ length: total }, (_, idx) => {
        const msgNumber = total - idx;
        return {
          id: `msg-${msgNumber}`,
          role:
            msgNumber % 2 === 1 ? ("user" as const) : ("assistant" as const),
          parts: [{ type: "text" as const, text: `m${msgNumber}` }],
        };
      });

    const runWithTotal = async (total: number) => {
      const { getMessagesByChatId, mockQuery } =
        await loadSaveMessageWithMocks();
      const desc = makeDesc(total);
      let offset = 0;
      mockQuery.mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" });
      mockQuery.mockImplementation(async (_queryRef, args: any) => {
        const take = args.paginationOpts.numItems as number;
        const slice = desc.slice(offset, offset + take);
        offset += slice.length;
        const isDone = offset >= desc.length;
        return {
          page: slice,
          isDone,
          continueCursor: isDone ? null : `cursor-${offset}`,
        };
      });
      const result = await getMessagesByChatId({
        chatId: "chat-1",
        userId: "user-1",
        subscription: "pro",
        newMessages: [],
        mode: "agent",
      });
      const requestedSizes = mockQuery.mock.calls
        .slice(1)
        .map((call) => call[1].paginationOpts.numItems);
      return { result, requestedSizes };
    };

    const exact = await runWithTotal(400);
    expect(exact.result.historyTruncated).toBe(false);
    expect(exact.result.truncatedMessages).toHaveLength(400);
    expect(exact.result.truncatedMessages[0].id).toBe("msg-1");
    expect(exact.requestedSizes).toEqual([24, 64, 96, 96, 96, 25]);

    const overCap = await runWithTotal(420);
    expect(overCap.result.historyTruncated).toBe(true);
    expect(overCap.result.truncatedMessages).toHaveLength(400);
    expect(overCap.result.truncatedMessages[0].id).toBe("msg-21");
    expect(overCap.result.truncatedMessages.at(-1)?.id).toBe("msg-420");
    expect(overCap.requestedSizes).toEqual([24, 64, 96, 96, 96, 25]);
  });

  it("stops backfill at the 16 MiB byte cap and marks historyTruncated", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    // Large reasoning part contributes to serialized payload bytes while
    // getMessageTokenCountWithFiles excludes reasoning parts from token count.
    const heavyReasoningMessage = (id: string) => ({
      id,
      role: "assistant" as const,
      parts: [
        { type: "reasoning", text: "r".repeat(9 * 1024 * 1024) },
        { type: "text", text: "short" },
      ],
    });
    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: [heavyReasoningMessage("m-2")],
        isDone: false,
        continueCursor: "p2",
      })
      .mockResolvedValueOnce({
        page: [heavyReasoningMessage("m-1")],
        isDone: false,
        continueCursor: "p3",
      });

    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      newMessages: [],
      mode: "agent",
    });

    expect(result.historyTruncated).toBe(true);
    expect(result.truncatedMessages.map((m) => m.id)).toEqual(["m-1", "m-2"]);
    // Stopped right after page 2 crossed 16 MiB instead of fetching page 3.
    expect(mockQuery).toHaveBeenCalledTimes(3);
  });

  it("deduplicates overlapping client messages on the saved-summary path", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const preCutoff: UIMessage = {
      id: "msg-1",
      role: "user",
      parts: [{ type: "text", text: "Pre-summary message" }],
    };
    const storedAfterCutoff: UIMessage = {
      id: "msg-31",
      role: "user",
      parts: [{ type: "text", text: "Already persisted turn" }],
    };
    const unseenClientTurn: UIMessage = {
      id: "msg-32",
      role: "user",
      parts: [{ type: "text", text: "Fresh client turn" }],
    };

    mockQuery
      .mockResolvedValueOnce({
        id: "chat-1",
        user_id: "user-1",
        latest_summary_id: "summary-30",
      })
      .mockResolvedValueOnce({
        summary_text: "Summary through msg 30.",
        summary_up_to_message_id: "msg-30",
        retained_tail: {
          start_message_id: "msg-31",
          start_part_index: 0,
          budget_tokens: 4_000,
          retained_tokens: 20,
          retained_message_count: 1,
          retained_part_count: 1,
          projected_part_count: 0,
          strategy: "token_budgeted_tail_v1",
        },
      })
      .mockResolvedValueOnce({
        page: [
          storedAfterCutoff,
          {
            id: "msg-30",
            role: "assistant",
            parts: [{ type: "text", text: "Cutoff reply" }],
          },
        ],
        isDone: true,
        continueCursor: null,
      });

    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      newMessages: [preCutoff, storedAfterCutoff, unseenClientTurn],
      mode: "agent",
    });

    expect(result.truncatedMessages.slice(1).map((m) => m.id)).toEqual([
      "msg-31",
      "msg-32",
    ]);
  });

  it("reuses per-message token counts across backfill pages instead of retokenizing earlier pages", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    let pageOneTextReads = 0;
    const pageOnePart: Record<string, unknown> = { type: "text" };
    Object.defineProperty(pageOnePart, "text", {
      enumerable: true,
      get() {
        pageOneTextReads++;
        return "page-one-unique-marker";
      },
    });
    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: [{ id: "msg-3", role: "user", parts: [pageOnePart] }],
        isDone: false,
        continueCursor: "p2",
      })
      .mockResolvedValueOnce({
        page: [
          {
            id: "msg-2",
            role: "assistant",
            parts: [{ type: "text", text: "page-two" }],
          },
        ],
        isDone: false,
        continueCursor: "p3",
      })
      .mockResolvedValueOnce({
        page: [
          {
            id: "msg-1",
            role: "user",
            parts: [{ type: "text", text: "page-three" }],
          },
        ],
        isDone: true,
        continueCursor: null,
      });

    await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      newMessages: [],
      mode: "agent",
    });

    // 1 read for page-1 byte accounting + 1 read for initial tokenization;
    // pages 2 and 3 must reuse the cached token count instead of retokenizing.
    expect(pageOneTextReads).toBe(2);
  });

  it("recalculates Ask-mode attachment tokens after an initial file-token lookup failure recovers on a later page", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const { countMessagesTokens } = await import("@/lib/token-utils");
    const newAttachmentMessage: UIMessage = {
      id: "client-attach",
      role: "user",
      parts: [
        { type: "text", text: "Analyze attached file" },
        {
          type: "file",
          fileId: "file-large" as any,
          mediaType: "text/plain",
          url: "https://example.invalid/large.txt",
        } as any,
      ],
    };
    const page1Desc = Array.from({ length: 24 }, (_, idx) => ({
      id: `recent-${24 - idx}`,
      role: idx % 2 === 0 ? ("assistant" as const) : ("user" as const),
      parts: [{ type: "text" as const, text: `Short ${24 - idx}` }],
    }));
    const olderHugeTurn = {
      id: "older-huge",
      role: "assistant" as const,
      parts: [
        {
          type: "file" as const,
          fileId: "file-older" as any,
          mediaType: "text/plain",
          url: "https://example.invalid/older.txt",
        },
      ],
    };

    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      // Page 1 history
      .mockResolvedValueOnce({
        page: page1Desc,
        fileTokens: [],
        isDone: false,
        continueCursor: "p2",
      })
      // Page 1 getFileTokensByIds for client attachment fails transiently
      .mockRejectedValueOnce(new Error("transient lookup failure"))
      // Page 2 history brings in an older 180k-token file turn
      .mockResolvedValueOnce({
        page: [olderHugeTurn],
        fileTokens: [{ fileId: "file-older", tokenSize: 180_000 }],
        isDone: true,
        continueCursor: null,
      })
      // Page 2 retries getFileTokensByIds for client attachment and succeeds (100k tokens)
      .mockResolvedValueOnce([100_000]);

    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      newMessages: [newAttachmentMessage],
      mode: "ask",
    });

    // Total budget in Ask mode for Pro is 276,000 tokens; 180k + 100k exceeds it,
    // so older-huge must be truncated once file-large resolves to 100k tokens.
    expect(result.historyTruncated).toBe(true);
    expect(result.truncatedMessages.some((m) => m.id === "older-huge")).toBe(
      false,
    );
    expect(result.truncatedMessages.at(-1)?.id).toBe("client-attach");
    expect(
      countMessagesTokens(result.truncatedMessages, result.fileTokens),
    ).toBeLessThanOrEqual(MAX_TOKENS_PAID);
  });

  it("does not resume an oversized assistant without source user instructions", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: [oversizedHistory().at(-1)],
        isDone: true,
        continueCursor: null,
      });
    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "free",
      newMessages: [],
      mode: "agent",
    });
    expect(result.truncatedMessages).toEqual([]);
  });

  it("preserves the stored-summary path for oversized Agent history", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const source = oversizedHistory();
    mockQuery
      .mockResolvedValueOnce({
        id: "chat-1",
        user_id: "user-1",
        latest_summary_id: "summary-1",
      })
      .mockResolvedValueOnce({
        summary_text: "Stored summary.",
        summary_up_to_message_id: "source-scope",
      })
      .mockResolvedValueOnce({
        page: [...source].reverse(),
        isDone: true,
        continueCursor: null,
      });
    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "free",
      newMessages: [],
      mode: "agent",
    });
    expect(result.truncatedMessages).toHaveLength(1);
    expect(JSON.stringify(result.truncatedMessages)).toContain(
      "Stored summary.",
    );
    expect(JSON.stringify(result.truncatedMessages)).not.toContain(
      "Only a bounded tail of saved history",
    );
    expect(mockQuery).toHaveBeenCalledTimes(3);
  });

  it.each(["retained_tail", "fallback_after_cutoff"] as const)(
    "preserves data-agent-steer and internal step-start boundaries on summary reload (%s)",
    async (reloadPath) => {
      const { getMessagesByChatId, mockQuery } =
        await loadSaveMessageWithMocks();
      const { createAgentSteerPart } = await import("@/lib/chat/agent-steer");
      const steerPart = createAgentSteerPart({
        id: "steer-reload-1",
        text: "Stay on staging only.",
      });
      const stepTool = (id: string) => ({
        type: "tool-run_terminal_cmd",
        toolCallId: id,
        state: "output-available",
        input: { command: `cmd-${id}` },
        output: { stdout: "ok" },
      });
      const assistantMessage = {
        id: "assistant-tail",
        role: "assistant" as const,
        parts: [
          { type: "step-start" },
          stepTool("step-1"),
          { type: "step-start" },
          steerPart,
          stepTool("step-2"),
        ],
      };

      mockQuery
        .mockResolvedValueOnce({
          id: "chat-1",
          user_id: "user-1",
          latest_summary_id: "summary-1",
        })
        .mockResolvedValueOnce({
          summary_text: "Stored summary.",
          summary_up_to_message_id: "cutoff-msg",
          retained_tail: {
            start_message_id:
              reloadPath === "retained_tail"
                ? "assistant-tail"
                : "missing-start-id",
            start_part_index: 0,
            budget_tokens: 4_000,
            retained_tokens: 100,
            retained_message_count: 1,
            retained_part_count: 3,
            projected_part_count: 0,
            strategy: "token_budgeted_tail_v1",
          },
        })
        .mockResolvedValueOnce({
          page: [
            assistantMessage,
            {
              id: "cutoff-msg",
              role: "user",
              parts: [{ type: "text", text: "Earlier prompt" }],
            },
          ],
          isDone: true,
          continueCursor: null,
        });

      const result = await getMessagesByChatId({
        chatId: "chat-1",
        userId: "user-1",
        subscription: "pro",
        newMessages: [],
        mode: "agent",
      });

      expect(result.truncatedMessages).toHaveLength(2);
      expect(result.truncatedMessages[1].id).toBe("assistant-tail");
      expect(result.truncatedMessages[1].parts).toEqual([
        stepTool("step-1"),
        { type: "step-start" },
        steerPart,
        stepTool("step-2"),
      ]);
    },
  );

  it("preserves an unseen client user turn instead of replacing it with a history notice", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const source = oversizedHistory();
    const followup: UIMessage = {
      id: "new-user",
      role: "user",
      parts: [{ type: "text", text: "Stop the earlier work." }],
    };
    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: [...source].reverse(),
        isDone: true,
        continueCursor: null,
      });
    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "free",
      newMessages: [...source, followup],
      mode: "agent",
    });
    expect(result.truncatedMessages).toEqual([followup]);
  });

  it.each([
    {
      name: "empty history",
      hasClientMessages: false,
      mode: "agent",
      regenerate: false,
      page: [],
      fileTokens: [],
      before: 0,
      reason: "no_candidate_messages",
    },
    {
      name: "over-budget history",
      hasClientMessages: false,
      mode: "ask",
      regenerate: false,
      page: [
        {
          id: "private-message",
          role: "user",
          parts: [{ type: "file", fileId: "private-file" }],
        },
      ],
      fileTokens: [{ fileId: "private-file", tokenSize: 1_000_000 }],
      before: 0,
      reason: "token_projection_empty",
    },
    {
      name: "assistant-only regeneration",
      hasClientMessages: false,
      mode: "agent",
      regenerate: true,
      page: [
        {
          id: "private-message",
          role: "assistant",
          parts: [{ type: "text", text: "private-content" }],
        },
      ],
      fileTokens: [],
      before: 0,
      reason: "regenerate_removed_all",
    },
    {
      name: "oversized Agent tool history",
      hasClientMessages: false,
      mode: "agent",
      regenerate: false,
      page: [
        {
          id: "private-assistant",
          role: "assistant",
          parts: [
            { type: "step-start" },
            { type: "text", text: "private-assistant-canary" },
            {
              type: "tool-private-name",
              toolCallId: "private-call",
              state: "output-available",
              input: {},
              output: { text: "\u0001".repeat(100_001) },
            },
            { untyped: "private-shape-canary" },
          ],
        },
        {
          id: "private-user",
          role: "user",
          parts: [{ type: "text", text: "private-user-canary" }],
        },
      ],
      fileTokens: [],
      before: 0,
      reason: "token_projection_empty",
    },
    {
      name: "empty regeneration candidate with ignored client messages",
      hasClientMessages: true,
      mode: "agent",
      regenerate: true,
      page: [],
      fileTokens: [],
      before: 0,
      reason: "no_candidate_messages",
    },
  ] as const)(
    "diagnoses $name without changing its empty return",
    async ({
      mode,
      regenerate,
      page,
      fileTokens,
      before,
      reason,
      hasClientMessages,
    }) => {
      const { getMessagesByChatId, mockQuery } =
        await loadSaveMessageWithMocks();
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      const newMessages = hasClientMessages
        ? [
            {
              id: "client-only",
              role: "user" as const,
              parts: [
                { type: "text" as const, text: "private-client-content" },
              ],
            },
          ]
        : [];
      try {
        mockQuery
          .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
          .mockResolvedValueOnce({
            page,
            fileTokens,
            isDone: true,
            continueCursor: null,
          });
        const result = await getMessagesByChatId({
          chatId: "chat-1",
          userId: "user-1",
          subscription: "pro",
          newMessages,
          regenerate,
          mode,
        });
        expect(result.truncatedMessages).toEqual([]);
        expect(mockQuery).toHaveBeenCalledTimes(2);
        const events = warnSpy.mock.calls
          .map(([line]) => JSON.parse(String(line)))
          .filter((event) => event.event === "chat_history_projection_empty");
        expect(events).toEqual([
          {
            level: "warn",
            event: "chat_history_projection_empty",
            service: "chat-handler",
            timestamp: expect.any(String),
            chat_id: "chat-1",
            user_id: "user-1",
            mode,
            regenerate,
            fetched_messages_count: page.length,
            new_messages_count: newMessages.length,
            projected_messages_before_regenerate_count: before,
            projected_messages_count: 0,
            pages_fetched: 1,
            projection_reason: reason,
            ...(reason === "token_projection_empty"
              ? {
                  projection_budget_tokens: MAX_TOKENS_PAID,
                  projection_blocked_message_tokens:
                    mode === "agent" ? expect.any(Number) : 1_000_000,
                  projection_blocked_message_role:
                    mode === "agent" ? "assistant" : "user",
                  projection_blocked_message_part_count:
                    mode === "agent" ? 4 : 1,
                  projection_blocked_text_part_count: mode === "agent" ? 1 : 0,
                  projection_blocked_tool_part_count: mode === "agent" ? 1 : 0,
                  projection_blocked_file_part_count: mode === "agent" ? 0 : 1,
                  projection_blocked_other_part_count: mode === "agent" ? 2 : 0,
                }
              : {}),
          },
        ]);
        const serializedEvents = JSON.stringify(events);
        expect(serializedEvents).not.toContain("private-");
        if (reason === "token_projection_empty") {
          expect(events[0].projection_blocked_message_tokens).toBeGreaterThan(
            events[0].projection_budget_tokens,
          );
        }
      } finally {
        warnSpy.mockRestore();
      }
    },
  );

  it("keeps an empty history return when projection diagnostics fail", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {
      throw new Error("logger unavailable");
    });
    try {
      mockQuery
        .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
        .mockResolvedValueOnce({
          page: [],
          isDone: true,
          continueCursor: null,
        });
      await expect(
        getMessagesByChatId({
          chatId: "chat-1",
          userId: "user-1",
          subscription: "pro",
          newMessages: [],
          mode: "agent",
        }),
      ).resolves.toMatchObject({ truncatedMessages: [] });
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(mockQuery).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it.each([false, true])(
    "does not log an empty projection when summary=%s returns usable history",
    async (hasSummary) => {
      const { getMessagesByChatId, mockQuery } =
        await loadSaveMessageWithMocks();
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      const message = {
        id: "message-1",
        role: "user" as const,
        parts: [{ type: "text" as const, text: "private-content" }],
      };
      try {
        mockQuery.mockResolvedValueOnce({
          id: "chat-1",
          user_id: "user-1",
          ...(hasSummary ? { latest_summary_id: "summary-1" } : {}),
        });
        if (hasSummary)
          mockQuery.mockResolvedValueOnce({
            summary_text: "private-summary",
            summary_up_to_message_id: "prior-message",
          });
        mockQuery.mockResolvedValueOnce({
          page: hasSummary ? [] : [message],
          isDone: true,
          continueCursor: null,
        });
        const result = await getMessagesByChatId({
          chatId: "chat-1",
          userId: "user-1",
          subscription: "pro",
          newMessages: [],
          mode: "agent",
        });
        if (hasSummary)
          expect(result.truncatedMessages).toEqual([
            expect.objectContaining({
              role: "user",
              parts: [
                expect.objectContaining({
                  text: expect.stringContaining("private-summary"),
                }),
              ],
            }),
          ]);
        else expect(result.truncatedMessages).toEqual([message]);
        expect(warnSpy).not.toHaveBeenCalled();
        expect(mockQuery).toHaveBeenCalledTimes(hasSummary ? 3 : 2);
      } finally {
        warnSpy.mockRestore();
      }
    },
  );

  it.each([false, true])(
    "uses only backend provenance and disables inheritance on regenerate=%s",
    async (regenerate) => {
      const { getMessagesByChatId, mockQuery } =
        await loadSaveMessageWithMocks();
      const message = {
        id: "u",
        role: "user" as const,
        parts: [{ type: "text" as const, text: "continue" }],
      };
      const evidence = [
        { id: "a", completed: true, independent: true },
        { id: "b", completed: true, independent: true },
      ];
      mockQuery
        .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
        .mockResolvedValueOnce({
          page: [message],
          abliterationHistory: evidence,
          isDone: true,
          continueCursor: null,
        });
      const result = await getMessagesByChatId({
        chatId: "chat-1",
        userId: "user-1",
        subscription: "pro",
        newMessages: [],
        regenerate,
        mode: "agent",
      });
      expect(result.independentAbliterationResponses).toBe(regenerate ? 0 : 2);
      expect(result.truncatedMessages).toEqual([message]);
      expect(JSON.stringify(result.truncatedMessages)).not.toContain(
        "independent",
      );
      expect(mockQuery).toHaveBeenCalledTimes(2);
    },
  );
  it("ignores routing claims in client message metadata", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    mockQuery.mockResolvedValueOnce(null);
    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      newMessages: [
        {
          id: "a",
          role: "assistant",
          parts: [{ type: "text", text: "answer" }],
          metadata: {
            abliterationRouting: {
              version: 1,
              source: "moderation",
              completed: true,
            },
          },
        },
      ],
      mode: "agent",
    });
    expect(result.independentAbliterationResponses).toBe(0);
  });

  it("logs empty prompts as warnings instead of errors", async () => {
    const { getMessagesByChatId } = await loadSaveMessageWithMocks();
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(
        getMessagesByChatId({
          chatId: "chat-empty",
          userId: "user-1",
          subscription: "free",
          newMessages: [],
          regenerate: true,
          mode: "ask",
        }),
      ).rejects.toMatchObject({
        type: "bad_request",
        surface: "api",
        statusCode: 400,
        metadata: expect.objectContaining({
          empty_prompt: true,
          all_messages_count: 0,
          new_messages_count: 0,
        }),
      });

      const warnPayloads = warnSpy.mock.calls.map(([line]) =>
        JSON.parse(String(line)),
      );
      expect(warnPayloads).toContainEqual(
        expect.objectContaining({
          level: "warn",
          event: "chat_prompt_empty",
          chat_id: "chat-empty",
          user_id: "user-1",
          all_messages_count: 0,
          new_messages_count: 0,
        }),
      );
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("treats chat history authorization denials as warnings and forbidden chat errors", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const convexError = new Error("[Request ID: abc] Server Error") as Error & {
      data?: unknown;
    };
    convexError.name = "ConvexError";
    convexError.data = {
      code: "CHAT_UNAUTHORIZED",
      message: "You don't have permission to access this chat",
    };

    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockRejectedValueOnce(convexError);

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(
        getMessagesByChatId({
          chatId: "chat-1",
          userId: "user-1",
          subscription: "free",
          newMessages: [],
          regenerate: true,
          mode: "ask",
        }),
      ).rejects.toMatchObject({
        type: "forbidden",
        surface: "chat",
        statusCode: 403,
        metadata: expect.objectContaining({
          db_operation: "messages.getMessagesPageForBackend",
          db_error_code: "CHAT_UNAUTHORIZED",
        }),
      });

      const warnEvents = warnSpy.mock.calls.map(([line]) => {
        const payload = JSON.parse(String(line));
        return payload.event;
      });

      expect(warnEvents).toContain("chat_history_fetch_failed");
      expect(warnEvents).toContain("chat_access_denied");
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it.each([false, true])(
    "merges an unpersisted retry without replaying saved client history (local files: %s)",
    async (localFiles) => {
      const { getMessagesByChatId, mockQuery } =
        await loadSaveMessageWithMocks();
      const oldUser = {
        id: "old-user",
        role: "user" as const,
        parts: [{ type: "text" as const, text: "stored prompt" }],
      };
      const oldAssistant = {
        id: "old-assistant",
        role: "assistant" as const,
        parts: [{ type: "text" as const, text: "stored answer" }],
      };
      const newUser = {
        id: "pending-user",
        role: "user" as const,
        parts: [
          { type: "text" as const, text: "new request" },
          ...(localFiles
            ? [
                {
                  type: "file" as const,
                  mediaType: "text/plain",
                  url: "",
                  storage: "local-desktop",
                  localAttachmentId: "fixture",
                  localPath: "/fixtures/notes.txt",
                },
              ]
            : []),
        ],
      };
      mockQuery
        .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
        .mockResolvedValueOnce({
          page: [oldAssistant, oldUser],
          isDone: true,
          continueCursor: null,
        });
      const result = await getMessagesByChatId({
        chatId: "chat-1",
        userId: "user-1",
        subscription: "pro",
        mode: "ask",
        regenerate: false,
        newMessages: [
          { ...oldUser, parts: [{ type: "text", text: "stale client copy" }] },
          oldAssistant,
          newUser,
          newUser,
        ],
        useClientMessagesForRegenerate: true,
      });
      expect(result.truncatedMessages).toEqual([
        oldUser,
        oldAssistant,
        newUser,
      ]);
    },
  );

  it("merges slim restageable local-desktop user messages into authoritative Convex history on regenerate", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const oldUser = {
      id: "old-user",
      role: "user" as const,
      parts: [{ type: "text" as const, text: "earlier turn" }],
    };
    const oldAssistant = {
      id: "old-assistant",
      role: "assistant" as const,
      parts: [{ type: "text" as const, text: "earlier tool output" }],
    };
    const storedUser2 = {
      id: "user-2",
      role: "user" as const,
      parts: [
        { type: "text" as const, text: "analyze fixture" },
        {
          type: "file" as const,
          mediaType: "text/plain",
          url: "",
          storage: "local-desktop",
          localAttachmentId: "fixture",
        },
      ],
    };
    const clientUser2WithLocalPath = {
      ...storedUser2,
      parts: [
        { type: "text" as const, text: "analyze fixture" },
        {
          type: "file" as const,
          mediaType: "text/plain",
          url: "",
          storage: "local-desktop",
          localAttachmentId: "fixture",
          localPath: "/fixtures/notes.txt",
        },
      ],
    };
    const staleTrailingAssistant = {
      id: "assistant-2",
      role: "assistant" as const,
      parts: [{ type: "text" as const, text: "answer being regenerated" }],
    };

    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: [staleTrailingAssistant, storedUser2, oldAssistant, oldUser],
        isDone: true,
        continueCursor: null,
      });

    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      mode: "agent",
      regenerate: true,
      newMessages: [clientUser2WithLocalPath],
      useClientMessagesForRegenerate: true,
    });

    expect(result.truncatedMessages).toEqual([
      oldUser,
      oldAssistant,
      clientUser2WithLocalPath,
    ]);
  });

  it("preserves backend providerMetadata on assistant messages during local-desktop regenerate even when client history was stripped", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const storedUserWithLocalFile = {
      id: "user-1",
      role: "user" as const,
      parts: [
        { type: "text" as const, text: "analyze file" },
        {
          type: "file" as const,
          mediaType: "text/plain",
          url: "",
          storage: "local-desktop",
          localAttachmentId: "att-1",
        },
      ],
    };
    const clientUserWithLocalFile = {
      ...storedUserWithLocalFile,
      parts: [
        { type: "text" as const, text: "analyze file" },
        {
          type: "file" as const,
          mediaType: "text/plain",
          url: "",
          storage: "local-desktop",
          localAttachmentId: "att-1",
          localPath: "/Users/me/report.txt",
        },
      ],
    };
    const strippedClientAssistant = {
      id: "assistant-1",
      role: "assistant" as const,
      parts: [
        { type: "reasoning" as const, text: "checking auth" },
        {
          type: "tool-file" as const,
          toolCallId: "call-1",
          state: "output-available" as const,
          input: { action: "read", path: "/app/a.ts" },
          output: { content: "     1|ok" },
        },
        { type: "text" as const, text: "done" },
      ],
    };
    const backendAssistantWithMetadata = {
      id: "assistant-1",
      role: "assistant" as const,
      parts: [
        {
          type: "reasoning" as const,
          text: "checking auth",
          providerMetadata: { google: { thoughtSignature: "sig-reasoning" } },
        },
        {
          type: "tool-file" as const,
          toolCallId: "call-1",
          state: "output-available" as const,
          input: { action: "read", path: "/app/a.ts" },
          output: { content: "     1|ok" },
          callProviderMetadata: { google: { thoughtSignature: "sig-call" } },
          resultProviderMetadata: { openai: { itemId: "rs_123" } },
        },
        {
          type: "text" as const,
          text: "done",
          providerMetadata: { openai: { itemId: "msg_123" } },
        },
      ],
    };
    const followUpUser = {
      id: "user-2",
      role: "user" as const,
      parts: [{ type: "text" as const, text: "try again" }],
    };

    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: [
          followUpUser,
          backendAssistantWithMetadata,
          storedUserWithLocalFile,
        ],
        isDone: true,
        continueCursor: null,
      });

    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      mode: "agent",
      regenerate: true,
      useClientMessagesForRegenerate: true,
      newMessages: [
        clientUserWithLocalFile,
        strippedClientAssistant,
        followUpUser,
      ] as any,
    });

    expect(result.truncatedMessages).toHaveLength(3);
    expect((result.truncatedMessages[0].parts[1] as any).localPath).toBe(
      "/Users/me/report.txt",
    );
    expect(result.truncatedMessages[1].parts).toEqual(
      backendAssistantWithMetadata.parts,
    );
  });

  it("rejects minimal-payload local-desktop regeneration when authoritative Convex history cannot be read", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const user1WithLocalPath = {
      id: "user-1",
      role: "user" as const,
      parts: [
        { type: "text" as const, text: "scan target" },
        {
          type: "file" as const,
          mediaType: "text/plain",
          url: "",
          storage: "local-desktop",
          localAttachmentId: "fixture",
          localPath: "/fixtures/notes.txt",
        },
      ],
    };
    const user2 = {
      id: "user-2",
      role: "user" as const,
      parts: [{ type: "text" as const, text: "summarize the findings above" }],
    };

    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockRejectedValue(new Error("Convex backend unavailable"));

    await expect(
      getMessagesByChatId({
        chatId: "chat-1",
        userId: "user-1",
        subscription: "pro",
        mode: "ask",
        regenerate: true,
        newMessages: [user1WithLocalPath, user2],
        useClientMessagesForRegenerate: true,
      }),
    ).rejects.toThrow(/messages\.getMessagesPageForBackend|database/i);
  });

  it("does not append client history older than the fetched page", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const message = (id: string) => ({
      id,
      role: "user" as const,
      parts: [{ type: "text" as const, text: id }],
    });
    const older = message("older-client-row");
    const stored = message("latest-stored-row");
    const pending = message("pending-row");
    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: [stored],
        isDone: true,
        continueCursor: null,
      });
    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      mode: "ask",
      regenerate: false,
      newMessages: [older, stored, pending],
    });
    expect(result.truncatedMessages).toEqual([stored, pending]);
  });

  it("retries transient chat history page fetches before falling back", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const existingMessage = {
      id: "existing-message-1",
      role: "user" as const,
      parts: [{ type: "text" as const, text: "previous prompt" }],
    };
    const newMessage = {
      id: "new-message-1",
      role: "user" as const,
      parts: [{ type: "text" as const, text: "next prompt" }],
    };
    const convexError = new Error(
      "InternalServerError: Your request couldn't be completed. Try again later",
    );

    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockRejectedValueOnce(convexError)
      .mockResolvedValueOnce({
        page: [existingMessage],
        isDone: true,
        continueCursor: null,
      });

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const result = await getMessagesByChatId({
        chatId: "chat-1",
        userId: "user-1",
        subscription: "free",
        newMessages: [newMessage],
        mode: "ask",
      });

      expect(result.truncatedMessages).toEqual([existingMessage, newMessage]);
      expect(mockQuery).toHaveBeenCalledTimes(3);

      const retryEvents = warnSpy.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter(
          (payload) => payload.event === "chat_history_fetch_retry_scheduled",
        );

      expect(retryEvents).toHaveLength(1);
      expect(retryEvents[0]).toMatchObject({
        db_operation: "messages.getMessagesPageForBackend",
        retry_reason: "convex_server_error",
        attempt: 1,
        next_attempt: 2,
        retry_delay_ms: 0,
        chat_id: "chat-1",
        user_id: "user-1",
        page_size: 24,
        cursor_present: false,
      });
    } finally {
      warnSpy.mockRestore();
    }
  });

  it.each(["ask", "agent"] as const)(
    "recovers a terminated history response in %s without losing or duplicating pages",
    async (mode) => {
      const { getMessagesByChatId, mockQuery } =
        await loadSaveMessageWithMocks();
      const older = {
        id: "older",
        role: "user" as const,
        parts: [{ type: "text" as const, text: "old" }],
      };
      const newer = {
        id: "newer",
        role: "user" as const,
        parts: [{ type: "text" as const, text: "new" }],
      };
      mockQuery
        .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
        .mockResolvedValueOnce({
          page: [newer],
          isDone: false,
          continueCursor: "page-2",
        })
        .mockRejectedValueOnce(new TypeError("terminated"))
        .mockResolvedValueOnce({
          page: [older],
          isDone: true,
          continueCursor: null,
        });
      const result = await getMessagesByChatId({
        chatId: "chat-1",
        userId: "user-1",
        subscription: "pro",
        newMessages: [],
        mode,
      });
      expect(result.truncatedMessages).toEqual([older, newer]);
      expect(mockQuery).toHaveBeenCalledTimes(4);
      expect(mockQuery.mock.calls[2][1]).toEqual(mockQuery.mock.calls[3][1]);
    },
  );

  it("shares two retries across pages and error reasons, preserving terminal failure", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const message = {
      id: "message",
      role: "user" as const,
      parts: [{ type: "text" as const, text: "old" }],
    };
    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockRejectedValueOnce(new Error("fetch failed"))
      .mockResolvedValueOnce({
        page: [message],
        isDone: false,
        continueCursor: "page-2",
      })
      .mockRejectedValueOnce(new TypeError("terminated"))
      .mockResolvedValueOnce({
        page: [],
        isDone: false,
        continueCursor: "page-3",
      })
      .mockRejectedValueOnce(new TypeError("terminated"));
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        getMessagesByChatId({
          chatId: "chat-1",
          userId: "user-1",
          subscription: "pro",
          newMessages: [],
          mode: "agent",
        }),
      ).rejects.toMatchObject({
        type: "offline",
        surface: "database",
        metadata: expect.objectContaining({
          db_retry_reason: "network_response_terminated",
        }),
      });
      expect(mockQuery).toHaveBeenCalledTimes(6);
      const retries = warnSpy.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter(
          (event) => event.event === "chat_history_fetch_retry_scheduled",
        );
      expect(retries).toHaveLength(2);
      expect(retries.map((event) => event.history_retry_count)).toEqual([1, 2]);
      expect(errorSpy).toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it.each([
    new Error("terminated"),
    new TypeError("unrelated failure"),
    Object.assign(new TypeError("terminated"), {
      data: { code: "CHAT_UNAUTHORIZED" },
    }),
  ])(
    "does not retry unrelated or structured history errors: %s",
    async (failure) => {
      const { getMessagesByChatId, mockQuery } =
        await loadSaveMessageWithMocks();
      mockQuery
        .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
        .mockRejectedValue(failure);
      await expect(
        getMessagesByChatId({
          chatId: "chat-1",
          userId: "user-1",
          subscription: "pro",
          newMessages: [],
          mode: "agent",
        }),
      ).rejects.toThrow();
      expect(mockQuery).toHaveBeenCalledTimes(2);
    },
  );

  it("completes four pages with two retries without renewing the budget", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const messages = [0, 1, 2, 3].map((i) => ({
      id: `message-${i}`,
      role: "user" as const,
      parts: [{ type: "text" as const, text: `message ${i}` }],
    }));
    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockRejectedValueOnce(new TypeError("terminated"))
      .mockResolvedValueOnce({
        page: [messages[3]],
        isDone: false,
        continueCursor: "page-2",
      })
      .mockResolvedValueOnce({
        page: [messages[2]],
        isDone: false,
        continueCursor: "page-3",
      })
      .mockResolvedValueOnce({
        page: [messages[1]],
        isDone: false,
        continueCursor: "page-4",
      })
      .mockRejectedValueOnce(new Error("fetch failed"))
      .mockResolvedValueOnce({
        page: [messages[0]],
        isDone: true,
        continueCursor: null,
      });
    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      newMessages: [],
      mode: "agent",
      regenerate: true,
    });
    expect(result.truncatedMessages).toEqual(messages);
    expect(mockQuery).toHaveBeenCalledTimes(7);
    expect(mockQuery.mock.calls[5][1]).toEqual(mockQuery.mock.calls[6][1]);
  });

  it.each([false, true])(
    "exhausts repeated response terminations with client messages=%s",
    async (hasClientMessages) => {
      const { getMessagesByChatId, mockQuery } =
        await loadSaveMessageWithMocks();
      const messages = [
        {
          id: "new-message",
          role: "user" as const,
          parts: [{ type: "text" as const, text: "hello" }],
        },
      ];
      mockQuery
        .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
        .mockRejectedValue(new TypeError("terminated"));
      const result = getMessagesByChatId({
        chatId: "chat-1",
        userId: "user-1",
        subscription: "pro",
        newMessages: hasClientMessages ? messages : [],
        mode: "ask",
      });
      if (hasClientMessages) {
        await expect(result).resolves.toMatchObject({
          truncatedMessages: messages,
        });
      } else {
        await expect(result).rejects.toMatchObject({
          type: "offline",
          surface: "database",
        });
      }
      expect(mockQuery).toHaveBeenCalledTimes(4);
    },
  );

  it("does not add terminated-response retries to writes", async () => {
    const { saveMessage, mockMutation } = await loadSaveMessageWithMocks();
    mockMutation.mockRejectedValue(new TypeError("terminated"));
    await expect(
      saveMessage({
        chatId: "chat-1",
        userId: "user-1",
        message: {
          id: "message-1",
          role: "user",
          parts: [{ type: "text", text: "hello" }],
        },
      }),
    ).rejects.toThrow();
    expect(mockMutation).toHaveBeenCalledTimes(1);
  });

  it("reuses file token metadata returned with existing history pages", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const fileId = "file-existing";
    const existingMessage = {
      id: "existing-message-with-file",
      role: "user" as const,
      parts: [{ type: "file" as const, fileId }],
    };

    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: [existingMessage],
        fileTokens: [{ fileId, tokenSize: 321 }],
        isDone: true,
        continueCursor: null,
      });

    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      newMessages: [],
      mode: "ask",
    });

    expect(result.truncatedMessages).toEqual([existingMessage]);
    expect(result.fileTokens).toEqual({ [fileId]: 321 });
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it("ignores returned file token metadata in agent mode", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const fileId = "file-from-ask-mode";
    const existingMessage = {
      id: "existing-message-with-file",
      role: "user" as const,
      parts: [{ type: "file" as const, fileId }],
    };

    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: [existingMessage],
        fileTokens: [{ fileId, tokenSize: 200_001 }],
        isDone: true,
        continueCursor: null,
      });

    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      newMessages: [],
      mode: "agent",
    });

    expect(result.truncatedMessages).toEqual([existingMessage]);
    expect(result.fileTokens).toEqual({});
    expect(mockQuery).toHaveBeenCalledTimes(2);
  });

  it("preserves a valid pre-cutoff stored summary while regenerating and strips the trailing assistant", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const cutoffAssistant = {
      id: "assistant-cutoff",
      role: "assistant" as const,
      parts: [{ type: "text" as const, text: "earlier findings" }],
    };
    const lastUserMessage = {
      id: "user-message-2",
      role: "user" as const,
      parts: [{ type: "text" as const, text: "do recon on hackerai.co" }],
    };
    const trailingAssistant = {
      id: "assistant-regenerated",
      role: "assistant" as const,
      parts: [{ type: "text" as const, text: "stale answer to replace" }],
    };

    mockQuery
      .mockResolvedValueOnce({
        id: "chat-1",
        user_id: "user-1",
        latest_summary_id: "summary-1",
      })
      .mockResolvedValueOnce({
        id: "summary-1",
        summary_text: "Confirmed scope: app.example.invalid",
        summary_up_to_message_id: "assistant-cutoff",
      })
      .mockResolvedValueOnce({
        page: [trailingAssistant, lastUserMessage, cutoffAssistant],
        isDone: true,
        continueCursor: "",
      });

    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      newMessages: [],
      regenerate: true,
      mode: "agent",
    });

    expect(result.truncatedMessages).toHaveLength(2);
    expect(JSON.stringify(result.truncatedMessages[0])).toContain(
      "Confirmed scope: app.example.invalid",
    );
    expect(result.truncatedMessages[1]).toEqual(lastUserMessage);
    expect(JSON.stringify(result.truncatedMessages)).not.toContain(
      "stale answer to replace",
    );
    expect(mockQuery).toHaveBeenCalledTimes(3);
  });

  it("discards a stored summary during regenerate when it covers the replaced assistant response", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const userMessage = {
      id: "user-message-1",
      role: "user" as const,
      parts: [{ type: "text" as const, text: "do recon on hackerai.co" }],
    };
    const replacedAssistant = {
      id: "assistant-replaced",
      role: "assistant" as const,
      parts: [{ type: "text" as const, text: "replaced assistant response" }],
    };

    mockQuery
      .mockResolvedValueOnce({
        id: "chat-1",
        user_id: "user-1",
        latest_summary_id: "summary-1",
      })
      .mockResolvedValueOnce({
        id: "summary-1",
        summary_text: "Summary containing replaced assistant response",
        summary_up_to_message_id: "assistant-replaced",
      })
      .mockResolvedValueOnce({
        page: [replacedAssistant],
        isDone: true,
        continueCursor: "",
      })
      .mockResolvedValueOnce({
        page: [replacedAssistant, userMessage],
        isDone: true,
        continueCursor: "",
      });

    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      newMessages: [],
      regenerate: true,
      mode: "agent",
    });

    expect(result.truncatedMessages).toEqual([userMessage]);
    expect(JSON.stringify(result.truncatedMessages)).not.toContain(
      "context_summary",
    );
    expect(mockQuery).toHaveBeenCalledTimes(4);
  });

  it("discards an orphaned stored summary during regenerate when its cutoff message is missing", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const lastUserMessage = {
      id: "user-message-1",
      role: "user" as const,
      parts: [{ type: "text" as const, text: "do recon on hackerai.co" }],
    };

    mockQuery
      .mockResolvedValueOnce({
        id: "chat-1",
        user_id: "user-1",
        latest_summary_id: "summary-1",
      })
      .mockResolvedValueOnce({
        id: "summary-1",
        summary_text: "Orphaned summary",
        summary_up_to_message_id: "deleted-cutoff",
      })
      .mockResolvedValueOnce({
        page: [lastUserMessage],
        isDone: true,
        continueCursor: "",
      })
      .mockResolvedValueOnce({
        page: [lastUserMessage],
        isDone: true,
        continueCursor: "",
      });

    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      newMessages: [],
      regenerate: true,
      mode: "agent",
    });

    expect(result.truncatedMessages).toEqual([lastUserMessage]);
    expect(JSON.stringify(result.truncatedMessages)).not.toContain(
      "context_summary",
    );
  });

  it("captures dropped Turn 1 messages in preSummarizationDroppedMessages while keeping truncatedMessages within budget", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const { countMessagesTokens } = await import("@/lib/token-utils");
    const { getAgentHistoryBudget } =
      await import("@/lib/ai/agent-context-budget");
    const budget = getAgentHistoryBudget("free", "agent");
    // Build Turn 1 + Turn 2 so combined tokens exceed budget while Turn 2 fits.
    // Repeat a simple single-token word so token count is predictable.
    const repeatTokens = (word: string, count: number) =>
      `${word} `.repeat(count).trim();
    const turn1User = {
      id: "turn-1-user",
      role: "user" as const,
      parts: [
        {
          type: "text" as const,
          text: `Scope target alpha.example.invalid ${repeatTokens("scope", Math.floor(budget * 0.25))}`,
        },
      ],
    };
    const turn1Assistant = {
      id: "turn-1-assistant",
      role: "assistant" as const,
      parts: [
        {
          type: "text" as const,
          text: repeatTokens("recon", Math.floor(budget * 0.85)),
        },
      ],
    };
    const turn2User = {
      id: "turn-2-user",
      role: "user" as const,
      parts: [{ type: "text" as const, text: "Continue testing /admin" }],
    };

    const totalTokens = countMessagesTokens([
      turn1User,
      turn1Assistant,
      turn2User,
    ]);
    expect(totalTokens).toBeGreaterThan(budget);
    expect(
      countMessagesTokens([turn1Assistant, turn2User]),
    ).toBeLessThanOrEqual(budget);

    mockQuery
      .mockResolvedValueOnce({ id: "chat-1", user_id: "user-1" })
      .mockResolvedValueOnce({
        page: [turn2User, turn1Assistant, turn1User],
        isDone: true,
        continueCursor: "",
      });

    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "free",
      newMessages: [],
      mode: "agent",
    });

    expect(result.truncatedMessages.map((m) => m.id)).toEqual([
      "turn-1-assistant",
      "turn-2-user",
    ]);
    expect(countMessagesTokens(result.truncatedMessages)).toBeLessThanOrEqual(
      budget,
    );
    expect(result.preSummarizationDroppedMessages?.map((m) => m.id)).toEqual([
      "turn-1-user",
    ]);
  });

  it("refreshes preserved user quotes when deferredAskEdit edits a quoted question", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const cutoffAssistant = {
      id: "assistant-cutoff",
      role: "assistant" as const,
      parts: [{ type: "text" as const, text: "earlier" }],
    };
    const editedUser = {
      id: "user-edit-1",
      role: "user" as const,
      parts: [
        { type: "text" as const, text: "Test old-target.example.invalid" },
      ],
    };

    mockQuery
      .mockResolvedValueOnce({
        id: "chat-1",
        user_id: "user-1",
        latest_summary_id: "summary-1",
      })
      .mockResolvedValueOnce({
        id: "summary-1",
        summary_text:
          'Earlier summary\n<preserved_user_message>\n{"messageId":"user-edit-1","text":"Test old-target.example.invalid","truncated":false}\n</preserved_user_message>',
        summary_up_to_message_id: "assistant-cutoff",
      })
      .mockResolvedValueOnce({
        page: [editedUser, cutoffAssistant],
        isDone: true,
        continueCursor: "",
      });

    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      newMessages: [],
      deferredAskEdit: {
        messageId: "user-edit-1",
        newContent: "Test new-target.example.invalid",
        fileIds: [],
      },
      mode: "ask",
    });

    const serialized = JSON.stringify(result.truncatedMessages);
    expect(serialized).toContain("new-target.example.invalid");
    expect(serialized).not.toContain("old-target.example.invalid");
  });

  it("refetches without summary during regenerate when summary projection omits the latest user question", async () => {
    const { getMessagesByChatId, mockQuery } = await loadSaveMessageWithMocks();
    const userQuestion = {
      id: "user-cutoff",
      role: "user" as const,
      parts: [
        { type: "text" as const, text: "Important question to regenerate" },
      ],
    };
    const trailingAssistant = {
      id: "asst-trailing",
      role: "assistant" as const,
      parts: [{ type: "text" as const, text: "Old reply" }],
    };

    mockQuery
      .mockResolvedValueOnce({
        id: "chat-1",
        user_id: "user-1",
        latest_summary_id: "summary-1",
      })
      .mockResolvedValueOnce({
        id: "summary-1",
        summary_text: "Legacy summary up to the question itself",
        summary_up_to_message_id: "user-cutoff",
      })
      .mockResolvedValueOnce({
        page: [trailingAssistant, userQuestion],
        isDone: true,
        continueCursor: "",
      })
      .mockResolvedValueOnce({
        page: [trailingAssistant, userQuestion],
        isDone: true,
        continueCursor: "",
      });

    const result = await getMessagesByChatId({
      chatId: "chat-1",
      userId: "user-1",
      subscription: "pro",
      newMessages: [],
      regenerate: true,
      mode: "ask",
    });

    expect(result.truncatedMessages).toEqual([userQuestion]);
    expect(JSON.stringify(result.truncatedMessages)).not.toContain(
      "context_summary",
    );
  });
});

describe("deleteChatForBackend", () => {
  it("retries generic Convex server errors before deleting a chat", async () => {
    const { deleteChatForBackend, mockMutation } =
      await loadSaveMessageWithMocks();
    const convexError = new Error("[Request ID: abc] Server Error");
    mockMutation
      .mockRejectedValueOnce(convexError as never)
      .mockResolvedValueOnce({ deleted: true } as never);

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await expect(
        deleteChatForBackend({
          chatId: "chat-1",
          userId: "user-1",
          expectedTriggerRunId: null,
          expectedApprovalSessionId: null,
        }),
      ).resolves.toEqual({ deleted: true });

      expect(mockMutation).toHaveBeenCalledTimes(2);
      const retryEvents = warnSpy.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter((payload) => payload.event === "chat_deletion_retry_scheduled");
      expect(retryEvents).toEqual([
        expect.objectContaining({
          db_operation: "chats.deleteChatForBackend",
          retry_reason: "convex_server_error",
          attempt: 1,
          next_attempt: 2,
          retry_delay_ms: 0,
          chat_id: "chat-1",
          user_id: "user-1",
        }),
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("classifies Convex access denials as warnings and forbidden chat errors", async () => {
    const { deleteChatForBackend, mockMutation } =
      await loadSaveMessageWithMocks();
    const convexError = new Error("[Request ID: abc] Server Error") as Error & {
      data?: unknown;
    };
    convexError.name = "ConvexError";
    convexError.data = {
      code: "ACCESS_DENIED",
      message: "Unauthorized: Chat does not belong to user",
    };
    mockMutation.mockRejectedValueOnce(convexError as never);

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(
        deleteChatForBackend({
          chatId: "chat-1",
          userId: "user-1",
          expectedTriggerRunId: "run-1",
          expectedApprovalSessionId: "approval-session-1",
        }),
      ).rejects.toMatchObject({
        type: "forbidden",
        surface: "chat",
        statusCode: 403,
        metadata: expect.objectContaining({
          db_operation: "chats.deleteChatForBackend",
          db_error_code: "ACCESS_DENIED",
        }),
      });

      const warnEvents = warnSpy.mock.calls.map(([line]) => {
        const payload = JSON.parse(String(line));
        return payload.event;
      });
      expect(mockMutation).toHaveBeenCalledTimes(1);
      expect(warnEvents).toContain("chat_access_denied");
      expect(warnEvents).not.toContain("chat_deletion_retry_scheduled");
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

describe("deleteAllChatsForBackend", () => {
  it("retries Convex optimistic concurrency conflicts", async () => {
    const { deleteAllChatsForBackend, mockMutation } =
      await loadSaveMessageWithMocks();
    const convexError = new Error(
      JSON.stringify({
        code: "OptimisticConcurrencyControlFailure",
        message: "Documents changed while this mutation was being run",
      }),
    );
    mockMutation
      .mockRejectedValueOnce(convexError as never)
      .mockResolvedValueOnce(undefined as never);

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    try {
      await expect(
        deleteAllChatsForBackend({ userId: "user-1" }),
      ).resolves.toBeUndefined();

      expect(mockMutation).toHaveBeenCalledTimes(2);
      const retryEvents = warnSpy.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter((payload) => payload.event === "chat_deletion_retry_scheduled");
      expect(retryEvents).toEqual([
        expect.objectContaining({
          db_operation: "chats.deleteAllChatsForBackend",
          retry_reason: "optimistic_concurrency_conflict",
          attempt: 1,
          next_attempt: 2,
          retry_delay_ms: 0,
          user_id: "user-1",
        }),
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("classifies an exhausted optimistic concurrency retry as transient", async () => {
    const { deleteAllChatsForBackend, mockMutation } =
      await loadSaveMessageWithMocks();
    const convexError = new Error(
      JSON.stringify({
        code: "OptimisticConcurrencyControlFailure",
        message: "Documents changed while this mutation was being run",
      }),
    );
    mockMutation.mockRejectedValue(convexError as never);

    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      await expect(
        deleteAllChatsForBackend({ userId: "user-1" }),
      ).rejects.toMatchObject({
        type: "offline",
        surface: "database",
        statusCode: 503,
        metadata: expect.objectContaining({
          db_operation: "chats.deleteAllChatsForBackend",
          db_retry_reason: "optimistic_concurrency_conflict",
        }),
      });

      expect(mockMutation).toHaveBeenCalledTimes(3);
      const retryEvents = warnSpy.mock.calls
        .map(([line]) => JSON.parse(String(line)))
        .filter((payload) => payload.event === "chat_deletion_retry_scheduled");
      expect(retryEvents).toEqual([
        expect.objectContaining({ attempt: 1, next_attempt: 2 }),
        expect.objectContaining({ attempt: 2, next_attempt: 3 }),
      ]);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

it("persists server routing markers alongside usage only for assistant messages", async () => {
  const { saveMessage, mockMutation } = await loadSaveMessageWithMocks();
  const marker = {
    version: 1 as const,
    source: "moderation" as const,
    completed: true,
  };
  for (const role of ["assistant", "user"] as const) {
    await saveMessage({
      chatId: "chat",
      userId: "user",
      message: { id: role, role, parts: [{ type: "text", text: "ok" }] },
      usage: { inputTokens: 12 },
      abliterationRouting: marker,
    });
  }
  expect(mockMutation.mock.calls[0][1].usage).toEqual({
    inputTokens: 12,
    abliterationRouting: marker,
  });
  expect(mockMutation.mock.calls[1][1].usage).toEqual({ inputTokens: 12 });
});

describe("initial chat persistence diagnostics", () => {
  const messages = [
    {
      id: "message-1",
      parts: [{ type: "text" as const, text: "private-canary" }],
    },
  ];

  it.each([
    ["an emoji split by the title cap", "a".repeat(99) + "😀", "a".repeat(99)],
    [
      "an emoji fitting at the title cap",
      "a".repeat(98) + "😀tail",
      "a".repeat(98) + "😀",
    ],
    ["BMP text at the title cap", "界".repeat(101), "界".repeat(100)],
    ["a short title", "Hello 😀", "Hello 😀"],
  ])("persists a valid Unicode title for %s", async (_label, text, title) => {
    const { handleInitialChatAndUserMessage, mockMutation } =
      await loadSaveMessageWithMocks();
    await handleInitialChatAndUserMessage({
      chatId: "chat-1",
      userId: "user-1",
      messages: [{ id: "message-1", parts: [{ type: "text", text }] }],
      chat: null,
    });

    const savedTitle = (mockMutation.mock.calls[0][1] as { title: string })
      .title;
    expect(savedTitle).toBe(title);
    expect(Buffer.from(savedTitle, "utf8").toString("utf8")).toBe(savedTitle);
    expect(savedTitle.length).toBeLessThanOrEqual(100);
    expect(mockMutation.mock.calls[1][1]).toEqual(
      expect.objectContaining({ parts: [{ type: "text", text }] }),
    );
  });

  it.each([
    ["save_chat", null, false, "chats:saveChat"],
    [
      "reset_stream",
      { user_id: "user-1" },
      true,
      "chatStreams:prepareForNewStream",
    ],
    ["save_user_message", { user_id: "user-1" }, false, "messages:saveMessage"],
  ] as const)(
    "reports %s while that persistence operation is still waiting",
    async (step, chat, regenerate, operation) => {
      const { handleInitialChatAndUserMessage, mockMutation } =
        await loadSaveMessageWithMocks();
      let finish!: (value: any) => void;
      mockMutation.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const onPersistenceStep = jest.fn();
      let settled = false;
      const pending = handleInitialChatAndUserMessage({
        chatId: "chat-1",
        userId: "user-1",
        messages,
        chat,
        regenerate,
        onPersistenceStep,
      }).then(() => {
        settled = true;
      });
      await Promise.resolve();
      expect(settled).toBe(false);
      expect(onPersistenceStep.mock.calls).toEqual([[step]]);
      const { getFunctionName } = await import("convex/server");
      expect(getFunctionName(mockMutation.mock.calls[0]![0] as any)).toBe(
        operation,
      );
      finish({ id: "message-1" });
      await pending;
      expect(settled).toBe(true);
    },
  );

  it("persists the selected environment with the first task write", async () => {
    const { handleInitialChatAndUserMessage, mockMutation } =
      await loadSaveMessageWithMocks();
    await handleInitialChatAndUserMessage({
      chatId: "chat-1",
      userId: "user-1",
      messages,
      chat: null,
      sandboxType: "desktop",
    });
    expect(mockMutation.mock.calls[0][1]).toEqual(
      expect.objectContaining({ sandboxType: "desktop" }),
    );
  });

  it("persists the chat and message in order even if diagnostic reporting throws", async () => {
    const { handleInitialChatAndUserMessage, mockMutation } =
      await loadSaveMessageWithMocks();
    await expect(
      handleInitialChatAndUserMessage({
        chatId: "chat-1",
        userId: "user-1",
        messages,
        chat: null,
        onPersistenceStep: () => {
          throw new Error("diagnostic unavailable");
        },
      }),
    ).resolves.toBeUndefined();
    const { getFunctionName } = await import("convex/server");
    expect(
      mockMutation.mock.calls.map(([fn]) => getFunctionName(fn as any)),
    ).toEqual(["chats:saveChat", "messages:saveMessage"]);
  });
});

describe("regenerated chat initialization", () => {
  const args = {
    chatId: "chat-1",
    userId: "user-1",
    messages: [
      {
        id: "user-message-1",
        parts: [
          { type: "text" as const, text: "Retest the synthetic finding" },
        ],
      },
    ],
    regenerate: true,
    chat: { user_id: "user-1", canceled_at: 123 },
  };

  it("awaits cancellation cleanup without inserting another user message", async () => {
    const { handleInitialChatAndUserMessage, mockMutation } =
      await loadSaveMessageWithMocks();
    let completeCleanup!: (value: null) => void;
    mockMutation.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          completeCleanup = resolve;
        }),
    );
    let ready = false;
    const initialization = handleInitialChatAndUserMessage(args).then(() => {
      ready = true;
    });
    await Promise.resolve();
    expect(ready).toBe(false);
    expect(mockMutation).toHaveBeenCalledTimes(1);
    expect(mockMutation.mock.calls[0]?.[1]).toEqual({
      serviceKey: undefined,
      chatId: "chat-1",
    });
    completeCleanup(null);
    await initialization;
    expect(ready).toBe(true);
    expect(mockMutation).toHaveBeenCalledTimes(1);
    const { getFunctionName } = await import("convex/server");
    expect(getFunctionName(mockMutation.mock.calls[0]![0] as any)).toBe(
      "chatStreams:prepareForNewStream",
    );
  });

  it("does not clear another owner's cancellation state", async () => {
    const { handleInitialChatAndUserMessage, mockMutation } =
      await loadSaveMessageWithMocks();
    const onPersistenceStep = jest.fn();
    await expect(
      handleInitialChatAndUserMessage({
        ...args,
        userId: "other-user",
        onPersistenceStep,
      }),
    ).rejects.toThrow();
    expect(mockMutation).not.toHaveBeenCalled();
    expect(onPersistenceStep).not.toHaveBeenCalled();
  });

  it("stops initialization when cancellation cleanup fails", async () => {
    const { handleInitialChatAndUserMessage, mockMutation } =
      await loadSaveMessageWithMocks();
    mockMutation.mockRejectedValue(new Error("Unavailable"));
    await expect(handleInitialChatAndUserMessage(args)).rejects.toThrow();
    expect(mockMutation).toHaveBeenCalledTimes(1);
  });
});

describe("saveMessage cancellation", () => {
  it("aborts a retry wait before a second mutation is sent", async () => {
    const { saveMessage, mockMutation } = await loadSaveMessageWithMocks();
    jest.useFakeTimers();
    const controller = new AbortController();
    mockMutation.mockRejectedValue(new TypeError("fetch failed") as never);
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const pending = saveMessage({
        chatId: "chat",
        userId: "owner",
        message: {
          id: "assistant",
          role: "assistant",
          parts: [{ type: "text", text: "progress" }],
        },
        signal: controller.signal,
      });
      const rejected = expect(pending).rejects.toBeDefined();
      for (let i = 0; i < 20 && warn.mock.calls.length === 0; i++)
        await Promise.resolve();
      expect(warn).toHaveBeenCalled();
      controller.abort(new Error("fixture deadline"));
      await rejected;
      await jest.runOnlyPendingTimersAsync();
      expect(mockMutation).toHaveBeenCalledTimes(1);
    } finally {
      warn.mockRestore();
      error.mockRestore();
      jest.useRealTimers();
    }
  });
});

describe("saveMessage lazy diagnostics and sanitization fast path", () => {
  it("skips persistence diagnostics and duplicate part sanitization on normal assistant and user saves", async () => {
    const { saveMessage } = await loadSaveMessageWithMocks();
    const assistantParts = [
      { type: "text", text: "normal assistant response" },
    ] as any;
    await saveMessage({
      chatId: "chat-fast",
      userId: "user-fast",
      message: {
        id: "msg-assistant",
        role: "assistant",
        parts: assistantParts,
      },
    });

    expect(sharedGetMessagePersistenceDiagnostics).not.toHaveBeenCalled();
    expect(
      sharedSanitizeForConvexValue.mock.calls.filter(([arg]) =>
        Array.isArray(arg),
      ),
    ).toHaveLength(1);

    sharedGetMessagePersistenceDiagnostics.mockClear();
    sharedSanitizeForConvexValue.mockClear();

    await saveMessage({
      chatId: "chat-fast",
      userId: "user-fast",
      message: {
        id: "msg-user",
        role: "user",
        parts: [{ type: "text", text: "normal user prompt" }] as any,
      },
    });

    expect(sharedGetMessagePersistenceDiagnostics).not.toHaveBeenCalled();
    expect(
      sharedSanitizeForConvexValue.mock.calls.filter(([arg]) =>
        Array.isArray(arg),
      ),
    ).toHaveLength(1);
  });

  it("still re-sanitizes compacted parts and warns when assistant payload exceeds 850 KiB", async () => {
    const { saveMessage, mockCompactMessageForStorage } =
      await loadSaveMessageWithMocks();
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});

    const oversizedText = "x".repeat(860 * 1024);
    mockCompactMessageForStorage.mockImplementationOnce((message: any) => {
      const compactedParts = [{ type: "text", text: oversizedText }];
      const afterSizeBytes = Buffer.byteLength(
        JSON.stringify(compactedParts),
        "utf-8",
      );
      return {
        message: { ...message, parts: compactedParts },
        compacted: true,
        beforeSizeBytes: afterSizeBytes + 1024,
        afterSizeBytes,
        strippedUiOnlyFields: false,
        prunedCount: 1,
      };
    });

    try {
      await saveMessage({
        chatId: "chat-large",
        userId: "user-large",
        message: {
          id: "msg-large",
          role: "assistant",
          parts: [{ type: "text", text: "seed" }] as any,
        },
      });

      expect(sharedGetMessagePersistenceDiagnostics).toHaveBeenCalledTimes(1);
      expect(
        sharedSanitizeForConvexValue.mock.calls.filter(([arg]) =>
          Array.isArray(arg),
        ),
      ).toHaveLength(2);
      const warnEvents = warnSpy.mock.calls
        .map(([line]) => {
          try {
            return JSON.parse(String(line));
          } catch {
            return null;
          }
        })
        .filter((payload) => payload?.event === "large_message_save_attempt");
      expect(warnEvents).toHaveLength(1);
      expect(warnEvents[0].parts_size_bytes).toBeGreaterThan(850 * 1024);
    } finally {
      warnSpy.mockRestore();
      infoSpy.mockRestore();
    }
  });

  it("computes diagnostics once lazily on retry and reuses them through final failure", async () => {
    const { saveMessage, mockMutation } = await loadSaveMessageWithMocks();
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    mockMutation.mockRejectedValue(new TypeError("fetch failed") as never);

    try {
      const caught = await saveMessage({
        chatId: "chat-retry",
        userId: "user-retry",
        message: {
          id: "msg-retry",
          role: "assistant",
          parts: [{ type: "text", text: "retry payload" }] as any,
        },
      }).catch((error) => error);

      expect(caught).toBeDefined();
      expect(sharedGetMessagePersistenceDiagnostics).toHaveBeenCalledTimes(1);
      const retryEvents = warnSpy.mock.calls
        .map(([line]) => {
          try {
            return JSON.parse(String(line));
          } catch {
            return null;
          }
        })
        .filter((payload) => payload?.event === "message_save_retry_scheduled");
      expect(retryEvents).toHaveLength(2);
      expect(retryEvents[0].part_count).toBe(1);
      expect(retryEvents[1].part_count).toBe(1);
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("still computes fallback diagnostics when preparation throws before partsForSave updates", async () => {
    const { saveMessage, mockCompactMessageForStorage } =
      await loadSaveMessageWithMocks();
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    mockCompactMessageForStorage.mockImplementationOnce(() => {
      throw new Error("compaction boom");
    });

    try {
      const originalParts = [{ type: "text", text: "original parts" }] as any;
      const caught = await saveMessage({
        chatId: "chat-boom",
        userId: "user-boom",
        message: {
          id: "msg-boom",
          role: "assistant",
          parts: originalParts,
        },
      }).catch((error) => error);

      expect(caught).toBeDefined();
      expect(sharedGetMessagePersistenceDiagnostics).toHaveBeenCalledTimes(1);
      expect(sharedGetMessagePersistenceDiagnostics).toHaveBeenCalledWith(
        originalParts,
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});
