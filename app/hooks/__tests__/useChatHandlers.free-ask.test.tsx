import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { toast } from "sonner";
import type { ChatMessage } from "@/types";

jest.mock("@/lib/analytics/client", () => ({
  getIdentifiedAnalyticsUserId: () => "test-user",
  captureQueuedAuthenticatedEvent: jest.fn(),
  captureAuthenticatedEvent: jest.fn(),
}));

jest.mock("@/convex/_generated/api", () => ({
  api: {
    chatStreams: {
      cancelStreamFromClient: "cancelStreamFromClient",
      markMessageUserStopped: "markMessageUserStopped",
    },
    agentSteers: { create: "createAgentSteer" },
    messages: {
      deleteLastAssistantMessage: "deleteLastAssistantMessage",
      regenerateWithNewContent: "regenerateWithNewContent",
      saveAssistantMessage: "saveAssistantMessage",
    },
  },
}));

// Every Convex mutation (including deleteLastAssistantMessage) lands here.
const mockMutation = jest.fn(async (_args?: unknown) => null);
jest.mock("convex/react", () => ({
  useConvexAuth: () => ({ isLoading: false, isAuthenticated: true }),
  useMutation: () => mockMutation,
}));

const mockSendMessage = jest.fn(async () => undefined);
const mockClearInput = jest.fn();
const mockClearUploadedFiles = jest.fn();
const mockSetTodos = jest.fn();
const savedTodos = [
  {
    id: "todo-1",
    content: "Saved todo",
    status: "completed",
    sourceMessageId: "assistant-1",
  },
];
let mockTodos = savedTodos;
let mockInput = "";
let mockUploadedFiles: unknown[] = [];
let mockSubscription = "free";
let mockAccountCreatedAt: string | undefined;
let mockMessageQueue: unknown[] = [];
const mockRemoveQueuedMessage = jest.fn();

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { createdAt: mockAccountCreatedAt } }),
}));

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    getInput: () => mockInput,
    uploadedFiles: mockUploadedFiles,
    getUploadedFiles: () => mockUploadedFiles,
    chatMode: "ask",
    clearInput: mockClearInput,
    clearUploadedFiles: mockClearUploadedFiles,
    todos: mockTodos,
    setTodos: mockSetTodos,
    isUploadingFiles: false,
    subscription: mockSubscription,
    queueMessage: jest.fn(),
    messageQueue: mockMessageQueue,
    removeQueuedMessage: mockRemoveQueuedMessage,
    queueBehavior: "queue",
    sandboxPreference: "e2b",
    agentPermissionMode: "ask_approval",
    selectedModel: "auto",
    sidebarOpen: false,
    sidebarContent: null,
    openSidebar: jest.fn(),
    closeSidebar: jest.fn(),
  }),
}));

jest.mock("@/app/components/DataStreamProvider", () => ({
  useDataStreamDispatch: () => ({ setIsAutoResuming: jest.fn() }),
}));

jest.mock("@/app/hooks/useTauri", () => ({
  isTauriEnvironment: () => false,
}));

const { useChatHandlers } =
  require("../useChatHandlers") as typeof import("../useChatHandlers");

const attachment = {
  file: new File(["scope"], "scope.txt", { type: "text/plain" }),
  uploaded: true,
  fileId: "file-1",
  tokens: 10,
};

function renderHandlers(
  sendAdmittedMessage: (
    message: unknown,
    options?: unknown,
    kind?: "goal" | "ask",
  ) => Promise<void>,
  chatId = "chat-1",
  hasManuallyStoppedRef = { current: false },
) {
  return renderHook(
    ({ id }) =>
      useChatHandlers({
        chatId: id,
        messages: [] as ChatMessage[],
        sendMessage: mockSendMessage,
        sendAdmittedMessage,
        stop: jest.fn(),
        regenerate: jest.fn(),
        setMessages: jest.fn(),
        isExistingChat: true,
        status: "ready",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef,
      }),
    { initialProps: { id: chatId } },
  );
}

const submit = (handlers: { handleSubmit: (e: never) => Promise<boolean> }) =>
  handlers.handleSubmit({ preventDefault: jest.fn() } as never);

describe("useChatHandlers free Ask admission", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockInput = "Summarize the recon notes";
    mockUploadedFiles = [attachment];
    mockSubscription = "free";
    mockAccountCreatedAt = undefined;
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: true,
    });
  });

  it("keeps the submitted text and attachments when an account gate refuses the Ask", async () => {
    const errorToast = jest.spyOn(toast, "error").mockReturnValue(0);
    const sendAdmittedMessage = jest.fn(async () => {
      throw new Error("Accept the Terms of Service to continue.");
    });
    const { result } = renderHandlers(sendAdmittedMessage);

    let accepted: boolean | undefined;
    await act(async () => {
      accepted = await submit(result.current);
    });

    expect(accepted).toBe(false);
    expect(sendAdmittedMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Summarize the recon notes",
        files: [expect.objectContaining({ fileId: "file-1" })],
      }),
      expect.objectContaining({
        body: expect.objectContaining({ mode: "ask" }),
      }),
      "ask",
    );
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(mockClearInput).not.toHaveBeenCalled();
    expect(mockClearUploadedFiles).not.toHaveBeenCalled();
    expect(errorToast).toHaveBeenCalledWith(
      "Accept the Terms of Service to continue.",
    );
    errorToast.mockRestore();
  });

  it("keeps a paid account's Ask draft when the Terms gate refuses it", async () => {
    mockSubscription = "pro";
    mockAccountCreatedAt = "2026-12-09T10:00:00.000Z";
    const refused = jest.fn(async () => {
      throw new Error("Accept the Terms of Service to continue.");
    });

    try {
      const { result } = renderHandlers(refused);
      await act(async () => {
        expect(await submit(result.current)).toBe(false);
      });
      expect(mockClearInput).not.toHaveBeenCalled();
      expect(mockClearUploadedFiles).not.toHaveBeenCalled();
      expect(mockSendMessage).not.toHaveBeenCalled();
    } finally {
      mockSubscription = "free";
      mockAccountCreatedAt = undefined;
    }
  });

  it("clears the draft once the Ask is admitted, without waiting for the reply", async () => {
    let admit!: () => void;
    const sendAdmittedMessage = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          admit = resolve;
        }),
    );
    const { result } = renderHandlers(sendAdmittedMessage);

    let submission!: Promise<boolean>;
    await act(async () => {
      submission = submit(result.current);
    });
    expect(mockClearInput).not.toHaveBeenCalled();

    await act(async () => {
      admit();
      expect(await submission).toBe(true);
    });
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(mockClearInput).toHaveBeenCalledTimes(1);
    expect(mockClearUploadedFiles).toHaveBeenCalledTimes(1);
  });

  it.each(["a newer draft", "another chat"])(
    "does not clear %s typed while admission is pending",
    async (change) => {
      let admit!: () => void;
      const sendAdmittedMessage = jest.fn(
        () =>
          new Promise<void>((resolve) => {
            admit = resolve;
          }),
      );
      const { result, rerender } = renderHandlers(sendAdmittedMessage);

      let submission!: Promise<boolean>;
      await act(async () => {
        submission = submit(result.current);
      });
      if (change === "a newer draft") mockInput = "A different question";
      else rerender({ id: "chat-2" });

      await act(async () => {
        admit();
        await submission;
      });
      expect(mockClearInput).not.toHaveBeenCalled();
      expect(mockClearUploadedFiles).not.toHaveBeenCalled();
    },
  );
});

describe("useChatHandlers Send now for a queued free Ask", () => {
  const queuedFile = {
    url: "https://files.test/scope.txt",
    mediaType: "text/plain",
    filename: "scope.txt",
    fileId: "file-1",
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockMessageQueue.splice(0, mockMessageQueue.length, {
      id: "queued-1",
      text: "Continue the scan",
      files: [queuedFile],
      timestamp: 1,
    });
  });

  afterAll(() => {
    mockMessageQueue.splice(0, mockMessageQueue.length);
  });

  it("keeps a queued local attachment when Send now cannot access its path", async () => {
    mockMessageQueue.splice(0, mockMessageQueue.length, {
      id: "queued-1",
      text: "Continue the scan",
      files: [
        {
          ...queuedFile,
          storage: "local-desktop",
          localAttachmentId: "native-file",
        },
      ],
      timestamp: 1,
    });
    const sendAdmittedMessage = jest.fn(async () => {});
    const { result } = renderHandlers(sendAdmittedMessage);

    await act(async () => result.current.handleSendNow("queued-1"));

    expect(sendAdmittedMessage).not.toHaveBeenCalled();
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(mockRemoveQueuedMessage).not.toHaveBeenCalled();
  });

  it("keeps the queued text and files and holds the queue when the Ask is refused", async () => {
    const errorToast = jest.spyOn(toast, "error").mockReturnValue(0);
    const sendAdmittedMessage = jest.fn(async () => {
      throw new Error("Accept the Terms of Service to continue.");
    });
    const stopped = { current: false };
    const { result } = renderHandlers(sendAdmittedMessage, "chat-1", stopped);

    await act(async () => {
      await result.current.handleSendNow("queued-1");
    });

    expect(sendAdmittedMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Continue the scan",
        files: [queuedFile],
      }),
      expect.objectContaining({
        body: expect.objectContaining({ mode: "ask" }),
        onAdmitted: expect.any(Function),
      }),
      "ask",
    );
    expect(mockRemoveQueuedMessage).not.toHaveBeenCalled();
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(stopped.current).toBe(true);
    expect(errorToast).toHaveBeenCalledWith(
      "Accept the Terms of Service to continue.",
    );
    errorToast.mockRestore();
  });

  it("retires the queued item only when the Ask is admitted", async () => {
    let admit!: () => void;
    const sendAdmittedMessage = jest.fn(
      (_message: unknown, options?: unknown) =>
        new Promise<void>((resolve) => {
          admit = () => {
            (options as { onAdmitted: () => void }).onAdmitted();
            resolve();
          };
        }),
    );
    const stopped = { current: false };
    const { result } = renderHandlers(sendAdmittedMessage, "chat-1", stopped);

    let sending!: Promise<void>;
    await act(async () => {
      sending = result.current.handleSendNow("queued-1");
    });
    expect(mockRemoveQueuedMessage).not.toHaveBeenCalled();

    await act(async () => {
      admit();
      await sending;
    });
    expect(mockRemoveQueuedMessage).toHaveBeenCalledTimes(1);
    expect(mockRemoveQueuedMessage).toHaveBeenCalledWith("queued-1");
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(stopped.current).toBe(false);
  });
});

describe("useChatHandlers free Ask replacement admission", () => {
  const savedTranscript = [
    {
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Explain SSRF" }],
    },
    {
      id: "assistant-1",
      role: "assistant",
      parts: [{ type: "text", text: "Saved answer" }],
    },
  ] as ChatMessage[];

  type RegenerateAdmitted = (options: {
    body: Record<string, unknown> & { agentRunRequestId: string };
    onAdmitted?: () => void;
  }) => Promise<"admitted" | "refused" | "settled">;

  // A live transcript so functional updates are applied like React would.
  let transcript: ChatMessage[];
  const sdkRemovesLastAssistant = () => {
    if (transcript.at(-1)?.role === "assistant")
      transcript = transcript.slice(0, -1);
  };
  const newUserMessage = {
    id: "user-new",
    role: "user",
    parts: [{ type: "text", text: "A newer question" }],
  } as ChatMessage;
  const newAssistant = {
    id: "assistant-new",
    role: "assistant",
    parts: [{ type: "text", text: "New streamed answer" }],
  } as ChatMessage;

  const renderRegeneration = (
    regenerateAdmitted: RegenerateAdmitted | undefined,
    {
      persisted = true,
      chatId = "chat-1",
      messages = savedTranscript,
    }: { persisted?: boolean; chatId?: string; messages?: ChatMessage[] } = {},
  ) => {
    transcript = messages;
    const setMessages = jest.fn(
      (update: ChatMessage[] | ((current: ChatMessage[]) => ChatMessage[])) => {
        transcript = typeof update === "function" ? update(transcript) : update;
      },
    );
    const regenerate = jest.fn(async () => undefined);
    type Props = {
      id: string;
      shown?: ChatMessage[];
      status?: "ready" | "streaming";
    };
    const hook = renderHook(
      ({ id, shown = messages, status = "ready" }: Props) =>
        useChatHandlers({
          chatId: id,
          messages: shown,
          sendMessage: mockSendMessage,
          regenerateAdmitted,
          stop: jest.fn(),
          regenerate,
          setMessages,
          isExistingChat: true,
          isUserMessagePersisted: async () => persisted,
          status,
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
        }),
      { initialProps: { id: chatId } as Props },
    );
    return { ...hook, setMessages, regenerate };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockTodos = savedTodos;
    mockSubscription = "free";
  });

  it.each(["handleRegenerate", "handleRetry"] as const)(
    "%s changes nothing before admission and restores the saved answer on a Terms refusal",
    async (handler) => {
      const errorToast = jest.spyOn(toast, "error").mockReturnValue(0);
      let setMessagesBeforeRequest = -1;
      const regenerateAdmitted = jest.fn<RegenerateAdmitted>(async () => {
        // While the request is pending, nothing local has been cleaned up.
        setMessagesBeforeRequest = setMessages.mock.calls.length;
        expect(mockSetTodos).not.toHaveBeenCalled();
        sdkRemovesLastAssistant();
        throw new Error("Accept the updated Terms to continue.");
      });
      const { result, setMessages, regenerate } =
        renderRegeneration(regenerateAdmitted);

      await act(async () => {
        await result.current[handler]();
      });

      // No client deletion, no ordinary regenerate: nothing destructive ran.
      expect(mockMutation).not.toHaveBeenCalled();
      expect(setMessagesBeforeRequest).toBe(0);
      expect(regenerate).not.toHaveBeenCalled();
      expect(regenerateAdmitted).toHaveBeenCalledWith({
        body: expect.objectContaining({
          regenerate: true,
          deferredRegenerateAssistantIds: ["assistant-1"],
          agentRunRequestId: expect.any(String),
        }),
        onAdmitted: expect.any(Function),
      });
      // Only the SDK's optimistic removal is undone; todos were never touched.
      expect(transcript).toEqual(savedTranscript);
      expect(mockSetTodos).not.toHaveBeenCalled();
      expect(errorToast).toHaveBeenCalledWith(
        "Accept the updated Terms to continue.",
      );
      errorToast.mockRestore();
    },
  );

  it("restores the saved answer after a definite non-gate refusal", async () => {
    const regenerateAdmitted = jest.fn<RegenerateAdmitted>(async () => {
      sdkRemovesLastAssistant();
      return "refused";
    });
    const { result } = renderRegeneration(regenerateAdmitted);

    await act(async () => {
      await result.current.handleRegenerate();
    });

    expect(transcript).toEqual(savedTranscript);
  });

  it("leaves an uncertain outcome to the existing in-thread handling", async () => {
    const regenerateAdmitted = jest.fn<RegenerateAdmitted>(async () => {
      sdkRemovesLastAssistant();
      return "settled";
    });
    const { result } = renderRegeneration(regenerateAdmitted);

    await act(async () => {
      await result.current.handleRegenerate();
    });

    expect(transcript).toEqual([savedTranscript[0]]);
  });

  it("never overwrites a newer message when Terms are refused", async () => {
    const errorToast = jest.spyOn(toast, "error").mockReturnValue(0);
    const regenerateAdmitted = jest.fn<RegenerateAdmitted>(async () => {
      sdkRemovesLastAssistant();
      transcript = [...transcript, newUserMessage];
      throw new Error("Accept the updated Terms to continue.");
    });
    const { result } = renderRegeneration(regenerateAdmitted);

    await act(async () => {
      await result.current.handleRegenerate();
    });

    expect(transcript).toEqual([savedTranscript[0], newUserMessage]);
    errorToast.mockRestore();
  });

  it("never overwrites a same-ID revision of text or attachments when Terms are refused", async () => {
    const errorToast = jest.spyOn(toast, "error").mockReturnValue(0);
    const revisedUser = {
      ...savedTranscript[0],
      parts: [
        { type: "text", text: "Explain blind SSRF instead" },
        {
          type: "file",
          mediaType: "text/plain",
          filename: "scope.txt",
          url: "",
          fileId: "file-2",
        },
      ],
    } as ChatMessage;
    const regenerateAdmitted = jest.fn<RegenerateAdmitted>(async () => {
      sdkRemovesLastAssistant();
      // Same IDs as the expected post-removal state, different content.
      transcript = [revisedUser];
      throw new Error("Accept the updated Terms to continue.");
    });
    const { result } = renderRegeneration(regenerateAdmitted);

    await act(async () => {
      await result.current.handleRegenerate();
    });

    expect(transcript).toEqual([revisedUser]);
    errorToast.mockRestore();
  });

  it("cleans up at admission by exact old IDs, keeping the new streamed answer", async () => {
    const regenerateAdmitted = jest.fn<RegenerateAdmitted>(
      async ({ onAdmitted }) => {
        sdkRemovesLastAssistant();
        // Even a reply that is already visible must survive the cleanup.
        transcript = [...transcript, newAssistant];
        expect(mockSetTodos).not.toHaveBeenCalled();
        onAdmitted?.();
        return "admitted";
      },
    );
    const { result } = renderRegeneration(regenerateAdmitted, {
      messages: [
        ...savedTranscript,
        {
          id: "continue-1",
          role: "user",
          metadata: { isAutoContinue: true },
          parts: [{ type: "text", text: "continue" }],
        },
        {
          id: "assistant-2",
          role: "assistant",
          parts: [{ type: "text", text: "Saved continuation" }],
        },
      ] as ChatMessage[],
    });

    await act(async () => {
      await result.current.handleRegenerate();
    });

    expect(mockMutation).not.toHaveBeenCalled();
    expect(transcript).toEqual([savedTranscript[0], newAssistant]);
    // Todos from the old chain are removed only at admission.
    expect(mockSetTodos).toHaveBeenCalledTimes(1);
    expect(mockSetTodos).toHaveBeenCalledWith([]);
  });

  it("does not clean up or restore a chat the user has left", async () => {
    let settle!: (outcome: "admitted") => void;
    let admit: (() => void) | undefined;
    const regenerateAdmitted = jest.fn<RegenerateAdmitted>(
      ({ onAdmitted }) =>
        new Promise((resolve) => {
          admit = onAdmitted;
          settle = resolve;
        }),
    );
    const { result, rerender, setMessages } =
      renderRegeneration(regenerateAdmitted);

    let regenerating!: Promise<void>;
    await act(async () => {
      regenerating = result.current.handleRegenerate();
    });
    rerender({ id: "chat-2" });
    await act(async () => {
      admit?.();
      settle("admitted");
      await regenerating;
    });

    expect(setMessages).not.toHaveBeenCalled();
    expect(mockSetTodos).not.toHaveBeenCalled();
    expect(mockMutation).not.toHaveBeenCalled();
  });

  it("keeps saved progress after an unconfirmed request instead of retrying", async () => {
    const errorToast = jest.spyOn(toast, "error").mockReturnValue(0);
    const regenerateAdmitted = jest.fn<RegenerateAdmitted>(
      async () => "admitted",
    );
    const { result, setMessages, regenerate } = renderRegeneration(
      regenerateAdmitted,
      { persisted: false },
    );

    await act(async () => {
      await result.current.handleRetry();
    });

    expect(regenerateAdmitted).not.toHaveBeenCalled();
    expect(regenerate).not.toHaveBeenCalled();
    expect(mockMutation).not.toHaveBeenCalled();
    expect(setMessages).not.toHaveBeenCalled();
    expect(errorToast).toHaveBeenCalledWith(
      "Could not retry yet. Your saved answer is unchanged.",
      expect.anything(),
    );
    errorToast.mockRestore();
  });

  it.each(["handleRegenerate", "handleRetry"] as const)(
    "%s refuses a chain beyond the deferred bound without touching anything",
    async (handler) => {
      const errorToast = jest.spyOn(toast, "error").mockReturnValue(0);
      const longChain = [
        savedTranscript[0],
        ...Array.from({ length: 257 }, (_, index) => ({
          id: `assistant-${index}`,
          role: "assistant",
          parts: [{ type: "text", text: `Part ${index}` }],
        })),
      ] as ChatMessage[];
      const regenerateAdmitted = jest.fn<RegenerateAdmitted>(
        async () => "admitted",
      );
      const { result, setMessages, regenerate } = renderRegeneration(
        regenerateAdmitted,
        { messages: longChain },
      );

      await act(async () => {
        await result.current[handler]();
      });

      expect(mockMutation).not.toHaveBeenCalled();
      expect(regenerate).not.toHaveBeenCalled();
      expect(regenerateAdmitted).not.toHaveBeenCalled();
      expect(setMessages).not.toHaveBeenCalled();
      expect(mockSetTodos).not.toHaveBeenCalled();
      expect(errorToast).toHaveBeenCalledWith(
        "This answer is too long to rerun. It is unchanged.",
        expect.objectContaining({
          description: "Send a new message to continue.",
        }),
      );
      errorToast.mockRestore();
    },
  );
  const keptFile = {
    type: "file",
    mediaType: "text/plain",
    filename: "scope.txt",
    url: "",
    fileId: "file-1",
  };
  const droppedFile = { ...keptFile, filename: "old.txt", fileId: "file-2" };
  const editTranscript = [
    {
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Explain SSRF" }, keptFile, droppedFile],
    },
    {
      id: "assistant-1",
      role: "assistant",
      parts: [{ type: "text", text: "Saved answer" }],
    },
  ] as ChatMessage[];
  const renderEdit = (
    regenerateAdmitted: RegenerateAdmitted | undefined,
    messages: ChatMessage[] = editTranscript,
  ) => renderRegeneration(regenerateAdmitted, { messages });

  const edit = (handlers: {
    handleEditMessage: (
      id: string,
      text: string,
      fileIds?: string[],
    ) => Promise<void>;
  }) => handlers.handleEditMessage("user-1", "Explain blind SSRF", ["file-1"]);

  const expectNotAdmitted = async (editing: Promise<void>) => {
    await expect(editing).rejects.toMatchObject({
      name: "EditNotAdmittedError",
    });
  };

  it("keeps the saved question, answer and draft when the daily limit refuses the edit", async () => {
    const errorToast = jest.spyOn(toast, "error").mockReturnValue(0);
    const regenerateAdmitted = jest.fn<RegenerateAdmitted>(async () => {
      sdkRemovesLastAssistant();
      return "refused";
    });
    const { result, regenerate } = renderEdit(regenerateAdmitted);

    await act(async () => {
      await expectNotAdmitted(edit(result.current));
    });

    // Nothing destructive ran: no edit mutation and no ordinary regenerate.
    expect(mockMutation).not.toHaveBeenCalled();
    expect(regenerate).not.toHaveBeenCalled();
    expect(regenerateAdmitted).toHaveBeenCalledTimes(1);
    const { body } = regenerateAdmitted.mock.calls[0][0];
    expect(body).toEqual({
      mode: "ask",
      messages: [],
      regenerate: true,
      agentRunRequestId: expect.any(String),
      sandboxPreference: "e2b",
      agentPermissionMode: "ask_approval",
      selectedModel: "auto",
      todos: [],
      deferredAskEdit: {
        messageId: "user-1",
        newContent: "Explain blind SSRF",
        fileIds: ["file-1"],
        expectedAssistantIds: ["assistant-1"],
      },
    });
    expect(transcript).toEqual(editTranscript);
    expect(mockSetTodos).not.toHaveBeenCalled();
    // The limit error is shown in-thread; no second notice.
    expect(errorToast).not.toHaveBeenCalled();
    errorToast.mockRestore();
  });

  it("reports a Terms refusal once and keeps the saved pair", async () => {
    const errorToast = jest.spyOn(toast, "error").mockReturnValue(0);
    const regenerateAdmitted = jest.fn<RegenerateAdmitted>(async () => {
      sdkRemovesLastAssistant();
      throw new Error("Accept the updated Terms to continue.");
    });
    const { result } = renderEdit(regenerateAdmitted);

    await act(async () => {
      await expectNotAdmitted(edit(result.current));
    });

    expect(transcript).toEqual(editTranscript);
    expect(errorToast).toHaveBeenCalledTimes(1);
    expect(errorToast).toHaveBeenCalledWith(
      "Accept the updated Terms to continue.",
    );
    errorToast.mockRestore();
  });

  it("applies the revision at admission and keeps the new streamed answer", async () => {
    const retained = {
      ...savedTodos[0],
      id: "earlier",
      sourceMessageId: "earlier-answer",
    };
    mockTodos = [...savedTodos, retained];
    const regenerateAdmitted = jest.fn<RegenerateAdmitted>(
      async ({ onAdmitted }) => {
        sdkRemovesLastAssistant();
        transcript = [...transcript, newAssistant];
        // Nothing local changes before admission.
        expect(transcript[0]).toBe(editTranscript[0]);
        expect(mockSetTodos).not.toHaveBeenCalled();
        onAdmitted?.();
        return "admitted";
      },
    );
    const { result } = renderEdit(regenerateAdmitted, [
      ...editTranscript,
      {
        id: "continue-1",
        role: "user",
        metadata: { isAutoContinue: true },
        parts: [{ type: "text", text: "continue" }],
      },
      {
        id: "assistant-2",
        role: "assistant",
        parts: [{ type: "text", text: "Saved continuation" }],
      },
    ] as ChatMessage[]);

    await act(async () => {
      await edit(result.current);
    });

    expect(mockMutation).not.toHaveBeenCalled();
    expect(
      regenerateAdmitted.mock.calls[0][0].body.deferredAskEdit,
    ).toMatchObject({ expectedAssistantIds: ["assistant-2", "assistant-1"] });
    expect(transcript).toEqual([
      {
        ...editTranscript[0],
        parts: [{ type: "text", text: "Explain blind SSRF" }, keptFile],
      },
      newAssistant,
    ]);
    expect(mockSetTodos).toHaveBeenCalledTimes(1);
    expect(mockSetTodos).toHaveBeenCalledWith([retained]);
    expect(regenerateAdmitted.mock.calls[0][0].body.todos).toEqual([retained]);
  });

  it("replaces the saved answer too when an edit interrupts its rerun", async () => {
    let stoppedBeforeEdit: unknown[][] = [];
    const regenerateAdmitted = jest.fn<RegenerateAdmitted>(
      async ({ onAdmitted }) => {
        stoppedBeforeEdit = [...mockMutation.mock.calls];
        onAdmitted?.();
        return "admitted";
      },
    );
    const { result, rerender } = renderEdit(regenerateAdmitted);

    await act(async () => {
      await result.current.handleRegenerate();
    });
    // The old answer has left the page, but stays saved until the rerun is.
    rerender({
      id: "chat-1",
      shown: [editTranscript[0], newAssistant],
      status: "streaming",
    });
    await act(async () => {
      await edit(result.current);
    });

    // The rerun is stopped, without saving it, before the edit is sent.
    expect(stoppedBeforeEdit).toEqual([
      [expect.objectContaining({ chatId: "chat-1", skipSave: true })],
    ]);
    expect(
      regenerateAdmitted.mock.calls[1][0].body.deferredAskEdit,
    ).toMatchObject({ expectedAssistantIds: ["assistant-new", "assistant-1"] });
  });

  it("refuses an edit that would replace too many answers before stopping the rerun", async () => {
    const errorToast = jest.spyOn(toast, "error").mockReturnValue(0);
    const regenerateAdmitted = jest.fn<RegenerateAdmitted>(
      async ({ onAdmitted }) => {
        onAdmitted?.();
        return "admitted";
      },
    );
    const longAnswer = Array.from({ length: 256 }, (_, index) => ({
      id: `assistant-${index}`,
      role: "assistant",
      parts: [{ type: "text", text: `Part ${index}` }],
    })) as ChatMessage[];
    const { result, rerender } = renderEdit(regenerateAdmitted, [
      editTranscript[0],
      ...longAnswer,
    ]);

    await act(async () => {
      await result.current.handleRegenerate();
    });
    rerender({
      id: "chat-1",
      shown: [editTranscript[0], newAssistant],
      status: "streaming",
    });
    await act(async () => {
      await expectNotAdmitted(edit(result.current));
    });

    expect(regenerateAdmitted).toHaveBeenCalledTimes(1);
    expect(mockMutation).not.toHaveBeenCalled();
    expect(errorToast).toHaveBeenCalledTimes(1);
    errorToast.mockRestore();
  });

  it("sends an empty expected chain for a question without a saved answer", async () => {
    const regenerateAdmitted = jest.fn<RegenerateAdmitted>(
      async ({ onAdmitted }) => {
        onAdmitted?.();
        return "admitted";
      },
    );
    const { result } = renderEdit(regenerateAdmitted, [editTranscript[0]]);

    await act(async () => {
      await edit(result.current);
    });

    expect(
      regenerateAdmitted.mock.calls[0][0].body.deferredAskEdit,
    ).toMatchObject({ expectedAssistantIds: [] });
    expect(transcript[0].parts).toEqual([
      { type: "text", text: "Explain blind SSRF" },
      keptFile,
    ]);
  });

  it("does not replay or restore an unknown outcome", async () => {
    const regenerateAdmitted = jest.fn<RegenerateAdmitted>(async () => {
      sdkRemovesLastAssistant();
      return "settled";
    });
    const { result, regenerate } = renderEdit(regenerateAdmitted);

    await act(async () => {
      await expectNotAdmitted(edit(result.current));
    });

    expect(regenerateAdmitted).toHaveBeenCalledTimes(1);
    expect(regenerate).not.toHaveBeenCalled();
    expect(mockMutation).not.toHaveBeenCalled();
    expect(transcript).toEqual([editTranscript[0]]);
  });

  it("never overwrites a later revision of the question when refused", async () => {
    const errorToast = jest.spyOn(toast, "error").mockReturnValue(0);
    const revisedUser = {
      ...editTranscript[0],
      parts: [{ type: "text", text: "A later revision" }],
    } as ChatMessage;
    const regenerateAdmitted = jest.fn<RegenerateAdmitted>(async () => {
      sdkRemovesLastAssistant();
      transcript = [revisedUser];
      throw new Error("Accept the updated Terms to continue.");
    });
    const { result } = renderEdit(regenerateAdmitted);

    await act(async () => {
      await expectNotAdmitted(edit(result.current));
    });

    expect(transcript).toEqual([revisedUser]);
    errorToast.mockRestore();
  });

  it("does not revise or clean up a chat the user has left", async () => {
    let settle!: (outcome: "admitted") => void;
    let admit: (() => void) | undefined;
    const regenerateAdmitted = jest.fn<RegenerateAdmitted>(
      ({ onAdmitted }) =>
        new Promise((resolve) => {
          admit = onAdmitted;
          settle = resolve;
        }),
    );
    const { result, rerender, setMessages } = renderEdit(regenerateAdmitted);

    let editing!: Promise<void>;
    await act(async () => {
      editing = edit(result.current);
    });
    rerender({ id: "chat-2" });
    await act(async () => {
      admit?.();
      settle("admitted");
      await editing;
    });

    expect(setMessages).not.toHaveBeenCalled();
    expect(mockSetTodos).not.toHaveBeenCalled();
    expect(mockMutation).not.toHaveBeenCalled();
  });

  it("refuses rather than deleting when admission-aware delivery is unavailable", async () => {
    const { result, setMessages, regenerate } = renderEdit(undefined);

    await act(async () => {
      await expect(edit(result.current)).rejects.toThrow();
    });

    expect(mockMutation).not.toHaveBeenCalled();
    expect(regenerate).not.toHaveBeenCalled();
    expect(setMessages).not.toHaveBeenCalled();
    expect(mockSetTodos).not.toHaveBeenCalled();
  });
});
