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
    todos: savedTodos,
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

describe("useChatHandlers free Ask history changes", () => {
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

  const renderReplacement = () => {
    const regenerate = jest.fn(async () => undefined);
    const hook = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages: savedTranscript,
        sendMessage: mockSendMessage,
        stop: jest.fn(),
        regenerate,
        setMessages: jest.fn(),
        isExistingChat: true,
        isUserMessagePersisted: async () => true,
        status: "ready",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
      }),
    );
    return { ...hook, regenerate };
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockSubscription = "free";
  });

  it.each(["handleRegenerate", "handleRetry"] as const)(
    "%s replaces a free Ask answer through the ordinary regenerate path",
    async (handler) => {
      const { result, regenerate } = renderReplacement();

      await act(async () => {
        await result.current[handler]();
      });

      expect(mockMutation).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: "chat-1", resetSummary: true }),
      );
      expect(regenerate).toHaveBeenCalledWith({
        body: expect.objectContaining({ mode: "ask", regenerate: true }),
      });
    },
  );

  it("edits the latest free Ask message", async () => {
    const { result, regenerate } = renderReplacement();

    await act(async () => {
      await result.current.handleEditMessage("user-1", "Revised question");
    });

    expect(mockMutation).toHaveBeenCalled();
    expect(regenerate).toHaveBeenCalledWith({
      body: expect.objectContaining({ regenerate: true }),
    });
  });
});
