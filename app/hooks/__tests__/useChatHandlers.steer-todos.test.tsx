import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { useState } from "react";
import type { ChatMessage, QueuedMessage, QueueBehavior, Todo } from "@/types";
import { fetchAgentLongStream } from "@/lib/chat/agent-long-transport";
import { toast } from "sonner";
import { AgentReplyConflictError } from "@/lib/chat/agent-user-wait";
import {
  GoalSubmissionUnconfirmedError,
  RetestReminderRefusedError,
} from "@/lib/chat/goal-submission";
import { ConvexError } from "convex/values";

jest.mock("@/lib/utils/client-token-validation", () => ({
  ...jest.requireActual<typeof import("@/lib/utils/client-token-validation")>(
    "@/lib/utils/client-token-validation",
  ),
  getInputTokenLimitStatus: jest.fn(
    jest.requireActual<typeof import("@/lib/utils/client-token-validation")>(
      "@/lib/utils/client-token-validation",
    ).getInputTokenLimitStatus,
  ),
}));

const mockCaptureAuthenticatedEvent = jest.fn();
const mockCaptureCancellationEvent = jest.fn();
const mockStableAnalyticsScope = Symbol("analytics-scope");
let mockGetPermittedAnalyticsScope: () => symbol | null = () =>
  mockStableAnalyticsScope;
jest.mock("@/lib/analytics/client", () => ({
  getIdentifiedAnalyticsUserId: () => "test-user",
  getPermittedAnalyticsScope: () => mockGetPermittedAnalyticsScope(),
  captureQueuedAuthenticatedEvent: (...args: unknown[]) =>
    mockCaptureCancellationEvent(...args),
  captureAuthenticatedEvent: (...args: unknown[]) =>
    mockCaptureAuthenticatedEvent(...args),
}));

// Delegates to the real committed provider state unless a test makes it throw.
let mockProviderStateFailure: Error | undefined;
jest.mock("@/lib/auth/convex-auth-diagnostics", () => {
  const actual = jest.requireActual<
    typeof import("@/lib/auth/convex-auth-diagnostics")
  >("@/lib/auth/convex-auth-diagnostics");
  return {
    ...actual,
    readConvexAuthProviderState: () => {
      if (mockProviderStateFailure) throw mockProviderStateFailure;
      return actual.readConvexAuthProviderState();
    },
  };
});

const mockCancelDesktopRunLocally = jest.fn(
  async (_chatId: string, _runId: string) => undefined,
);
jest.mock("@/app/services/desktop-command-cancellation", () => ({
  cancelDesktopRunLocally: (...args: [string, string]) =>
    mockCancelDesktopRunLocally(...args),
}));

const mockCancelStream = jest.fn<() => Promise<boolean | null>>(
  async () => null,
);
const mockMarkUserStopped = jest.fn<
  (args: {
    chatId: string;
    messageId: string;
    role: "user" | "assistant";
  }) => Promise<boolean>
>(async () => false);
const mockSaveAssistantMessage = jest.fn(async () => null);
const mockDeleteLastAssistantMessage = jest.fn(async () => null);
const mockRegenerateWithNewContent = jest.fn<
  () => Promise<null | { goalGeneration: number }>
>(async () => null);
const mockRemoveQueuedMessage = jest.fn();
const mockCreateAgentSteer = jest.fn<
  (args: {
    chatId: string;
    id: string;
    text: string;
    sentAt: number;
  }) => Promise<string>
>(async () => "pending");
let mockAgentSteeringEnabled = false;
const mockQueueMessage = jest.fn();
const mockSendMessage = jest.fn(async () => undefined);
const mockStop = jest.fn();
const mockSetMessages = jest.fn();
const mockSetTodos = jest.fn();
const mockClearInput = jest.fn();
const mockSetChatMode = jest.fn();
const mockClearUploadedFiles = jest.fn();
const mockResetAutoContinueCount = jest.fn();
let mockInput = "";
let mockUploadedFiles: any[] = [];
let mockSandboxPreference = "e2b";
let mockChatMode = "agent";
let mockAgentPermissionMode = "full_access";
let mockQueueBehavior: QueueBehavior = "queue";
let mockMessageQueue: QueuedMessage[];
let mockQueuedDeliveryStatus: "failed" | undefined;

const todos: Todo[] = [
  {
    id: "todo-1",
    content: "Keep this task",
    status: "in_progress",
    sourceMessageId: "assistant-1",
  },
];
let mockCurrentTodos: unknown = todos;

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

const mockPostHogCapture = jest.fn();
jest.mock("posthog-js", () => ({
  __esModule: true,
  default: {
    __loaded: true,
    capture: (...args: unknown[]) => mockPostHogCapture(...args),
  },
}));

let mockIsAuthenticated = true;
jest.mock("convex/react", () => ({
  useConvexAuth: () => ({
    isLoading: false,
    isAuthenticated: mockIsAuthenticated,
  }),
  useMutation: (mutation: string) => {
    switch (mutation) {
      case "cancelStreamFromClient":
        return mockCancelStream;
      case "markMessageUserStopped":
        return mockMarkUserStopped;
      case "saveAssistantMessage":
        return mockSaveAssistantMessage;
      case "deleteLastAssistantMessage":
        return mockDeleteLastAssistantMessage;
      case "regenerateWithNewContent":
        return mockRegenerateWithNewContent;
      case "createAgentSteer":
        return mockCreateAgentSteer;
      default:
        throw new Error(`Unexpected mutation: ${mutation}`);
    }
  },
}));

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    getInput: () => mockInput,
    uploadedFiles: mockUploadedFiles,
    getUploadedFiles: () => mockUploadedFiles,
    chatMode: mockChatMode,
    setChatMode: mockSetChatMode,
    clearInput: mockClearInput,
    clearUploadedFiles: mockClearUploadedFiles,
    todos: mockCurrentTodos,
    setTodos: mockSetTodos,
    isUploadingFiles: false,
    subscription: "pro",
    queueMessage: mockQueueMessage,
    messageQueue: mockMessageQueue.map((message) => ({
      ...message,
      deliveryStatus: message.deliveryStatus ?? mockQueuedDeliveryStatus,
    })),
    removeQueuedMessage: mockRemoveQueuedMessage,
    queueBehavior: mockQueueBehavior,
    agentSteeringEnabled: mockAgentSteeringEnabled,
    sandboxPreference: mockSandboxPreference,
    agentPermissionMode: mockAgentPermissionMode,
    selectedModel: "hackerai-fast",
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

const messages: ChatMessage[] = [
  {
    id: "user-1",
    role: "user",
    parts: [{ type: "text", text: "Start the task" }],
  },
  {
    id: "assistant-1",
    role: "assistant",
    parts: [
      {
        type: "tool-todo_write",
        toolCallId: "todo-call-1",
        state: "output-available",
        input: { todos },
        output: { currentTodos: todos },
      },
    ],
  },
];

describe("useChatHandlers steer todo handoff", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest
      .mocked(
        require("@/lib/utils/client-token-validation").getInputTokenLimitStatus,
      )
      .mockImplementation(
        jest.requireActual<
          typeof import("@/lib/utils/client-token-validation")
        >("@/lib/utils/client-token-validation").getInputTokenLimitStatus,
      );
    mockQueueMessage.mockReset();
    mockQueueMessage.mockReturnValue("queued-1");
    mockInput = "";
    mockCurrentTodos = todos;
    mockUploadedFiles = [];
    mockSandboxPreference = "e2b";
    mockChatMode = "agent";
    mockAgentPermissionMode = "full_access";
    mockQueueBehavior = "queue";
    mockAgentSteeringEnabled = false;
    mockCreateAgentSteer.mockResolvedValue("pending");
    mockQueuedDeliveryStatus = undefined;
    mockMessageQueue = [
      { id: "queued-1", text: "Change direction", files: [], timestamp: 123 },
    ];
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: true,
    });
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: jest.fn(
        async (url: unknown) =>
          ({
            ok: true,
            status: String(url).includes("/resume?") ? 204 : 200,
          }) as Response,
      ),
    });
  });

  it.each([false, true])(
    "allows only the wait reply while the computer is disconnected (structured=%s)",
    async (structured) => {
      mockInput = structured ? "Unsent ordinary draft" : "/goal pause";
      const { result } = renderHook(() =>
        useChatHandlers({
          chatId: "chat-1",
          messages,
          sendMessage: mockSendMessage,
          stop: mockStop,
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: true,
          status: "streaming",
          goalState: "needs_input",
          sendDisabledReason: "Reconnect your computer",
          activeTriggerRunRef: { current: "run-1" },
          pendingUserWait: {
            runId: "run-1",
            toolCallId: "tool-1",
            status: "waiting",
            published: true,
          },
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
        }),
      );
      await act(async () => result.current.handleSendNow("queued-1"));
      expect(mockCancelStream).not.toHaveBeenCalled();
      expect(mockStop).not.toHaveBeenCalled();
      expect(mockRemoveQueuedMessage).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      await act(async () => {
        expect(
          await result.current.handleSubmit(
            { preventDefault: jest.fn() } as any,
            structured ? "/goal pause" : undefined,
            structured,
          ),
        ).toBe(true);
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledWith(
        "/api/agent/reply",
        expect.objectContaining({
          body: JSON.stringify({
            chatId: "chat-1",
            runId: "run-1",
            toolCallId: "tool-1",
            waitWasPublished: true,
            text: "/goal pause",
          }),
        }),
      );
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockClearInput).toHaveBeenCalledTimes(structured ? 0 : 1);
    },
  );

  it.each([
    { status: 400, conflict: false },
    { status: 409, conflict: false },
    { status: 425, conflict: false },
    { status: 409, conflict: true },
  ])(
    "retains a rejected reply and permits resubmission after HTTP $status (conflict=$conflict)",
    async ({ status, conflict }) => {
      jest.useFakeTimers();
      const errorToast = jest.spyOn(toast, "error").mockReturnValue(0);
      try {
        mockInput = "Keep this answer";
        jest.mocked(global.fetch).mockResolvedValue({
          ok: false,
          status,
          ...(conflict
            ? { json: async () => ({ error: "reply_conflict" }) }
            : {}),
        } as Response);
        const { result } = renderHook(() =>
          useChatHandlers({
            chatId: "chat-1",
            messages,
            sendMessage: mockSendMessage,
            stop: mockStop,
            regenerate: jest.fn(),
            setMessages: mockSetMessages,
            isExistingChat: true,
            status: "streaming",
            pendingUserWait: {
              runId: "run-1",
              toolCallId: "tool-1",
              status: "waiting",
            },
            isSendingNowRef: { current: false },
            hasManuallyStoppedRef: { current: false },
          }),
        );
        let submission!: Promise<boolean | Error>;
        await act(async () => {
          submission = result.current
            .handleSubmit(
              { preventDefault: jest.fn() } as any,
              conflict ? mockInput : undefined,
              conflict,
            )
            .catch((error) => error);
          await jest.advanceTimersByTimeAsync(0);
        });
        if (status === 425) {
          for (const [index, delay] of [250, 500, 750].entries()) {
            expect(fetch).toHaveBeenCalledTimes(index + 1);
            await act(async () => {
              await jest.advanceTimersByTimeAsync(delay - 1);
            });
            expect(fetch).toHaveBeenCalledTimes(index + 1);
            await act(async () => {
              await jest.advanceTimersByTimeAsync(1);
            });
          }
        }
        if (conflict)
          expect(await submission).toBeInstanceOf(AgentReplyConflictError);
        else expect(await submission).toBe(false);
        expect(fetch).toHaveBeenCalledTimes(status === 425 ? 4 : 1);
        expect(mockClearInput).not.toHaveBeenCalled();
        if (status === 409)
          expect(errorToast).toHaveBeenCalledWith(
            "Could not send your reply",
            expect.objectContaining({
              description: expect.stringContaining(
                conflict ? "Retry that same answer" : "This wait has ended",
              ),
            }),
          );
        jest
          .mocked(global.fetch)
          .mockResolvedValue({ ok: true, status: 200 } as Response);
        await act(async () => {
          expect(
            await result.current.handleSubmit({
              preventDefault: jest.fn(),
            } as any),
          ).toBe(true);
        });
        expect(mockClearInput).toHaveBeenCalledTimes(1);
      } finally {
        errorToast.mockRestore();
        jest.useRealTimers();
      }
    },
  );

  it.each(["rejected", "network", "success", "newer-stop"])(
    "preserves Stop intent across a %s wait reply",
    async (outcome) => {
      mockInput = "Beta";
      const hasManuallyStoppedRef = { current: true };
      let resolveReply!: (value: Response) => void;
      let rejectReply!: (error: Error) => void;
      jest.mocked(global.fetch).mockImplementationOnce(
        () =>
          new Promise<Response>((resolve, reject) => {
            resolveReply = resolve;
            rejectReply = reject;
          }),
      );
      const { result } = renderHook(() =>
        useChatHandlers({
          chatId: "chat-1",
          messages,
          sendMessage: mockSendMessage,
          stop: mockStop,
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: true,
          status: "ready",
          pendingUserWait: {
            runId: "run-1",
            toolCallId: "tool-1",
            status: "waiting",
          },
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef,
        }),
      );
      let submission!: Promise<boolean>;
      await act(async () => {
        submission = result.current.handleSubmit({
          preventDefault: jest.fn(),
        } as any);
      });
      expect(hasManuallyStoppedRef.current).toBe(true);
      if (outcome === "newer-stop") {
        await act(async () => {
          await result.current.handleStop();
        });
      }
      await act(async () => {
        if (outcome === "network") rejectReply(new Error("Connection lost"));
        else
          resolveReply({
            ok: outcome !== "rejected",
            status: outcome === "rejected" ? 500 : 200,
          } as Response);
        expect(await submission).toBe(
          outcome === "success" || outcome === "newer-stop",
        );
      });
      expect(hasManuallyStoppedRef.current).toBe(outcome !== "success");
    },
  );

  it("does not clear a reply draft after the chat unmounts", async () => {
    mockInput = "Use option A";
    let resolveReply!: (response: Response) => void;
    jest
      .mocked(global.fetch)
      .mockImplementationOnce(
        () => new Promise<Response>((resolve) => (resolveReply = resolve)),
      );
    const { result, unmount } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "streaming",
        pendingUserWait: {
          runId: "run-1",
          toolCallId: "tool-1",
          status: "waiting",
        },
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
      }),
    );
    let submission!: Promise<boolean>;
    act(() => {
      submission = result.current.handleSubmit({
        preventDefault: jest.fn(),
      } as any);
    });
    await waitFor(() => expect(global.fetch).toHaveBeenCalledTimes(1));
    unmount();
    await act(async () => {
      resolveReply({ ok: true, status: 200 } as Response);
      expect(await submission).toBe(true);
    });
    expect(mockClearInput).not.toHaveBeenCalled();
  });

  it.each([
    "/goal pause",
    "/goal stop",
    "/goal clear",
    "A new bounded follow-up",
  ])("retains the active response before admitting %s", async (input) => {
    mockInput = input;
    mockMessageQueue = [];
    const calls: string[] = [];
    let finishSave!: (value: null) => void;
    mockSaveAssistantMessage.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSave = resolve;
        }),
    );
    jest.mocked(global.fetch).mockImplementation(async (url, options) => {
      const path = String(url);
      if (path.startsWith("/api/agent-goal?"))
        return {
          ok: true,
          json: async () => ({ goal: { generation: 4, activeRunId: "run-1" } }),
        } as Response;
      if (path === "/api/agent/cancel")
        return {
          ok: true,
          json: async () => ({ outcome: "canceled", runId: "run-1" }),
        } as Response;
      if (path === "/api/agent-goal") {
        calls.push("goal-control");
        expect(JSON.parse(String(options?.body))).toMatchObject({
          generation: 4,
        });
        return {
          ok: true,
          json: async () => ({
            state: input === "/goal clear" ? "canceled" : "paused",
          }),
        } as Response;
      }
      return { ok: true, status: 200 } as Response;
    });
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "streaming",
        goalState: "running",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
        activeTriggerRunRef: { current: "run-1" },
      }),
    );
    let submission!: Promise<boolean>;
    act(() => {
      submission = result.current.handleSubmit({
        preventDefault: jest.fn(),
      } as any);
    });
    await waitFor(() => expect(mockSaveAssistantMessage).toHaveBeenCalled());
    expect(calls).toEqual([]);
    expect(mockSendMessage).not.toHaveBeenCalled();
    await act(async () => {
      finishSave(null);
      expect(await submission).toBe(true);
    });
    expect(calls).toEqual(["goal-control"]);
    if (input.startsWith("/goal"))
      expect(mockSendMessage).not.toHaveBeenCalled();
    else
      expect(mockSendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: input }),
        expect.anything(),
      );
    expect(mockQueueMessage).not.toHaveBeenCalled();
  });

  it.each(["/goal clear", "Follow-up after failed save"])(
    "keeps %s when the active response cannot be saved",
    async (input) => {
      mockInput = input;
      mockMessageQueue = [];
      mockSaveAssistantMessage.mockRejectedValueOnce(
        new Error("Synthetic partial save failure"),
      );
      jest.mocked(global.fetch).mockImplementation(
        async (url) =>
          ({
            ok: true,
            json: async () =>
              String(url).startsWith("/api/agent-goal?")
                ? { goal: { generation: 4, activeRunId: "run-1" } }
                : { outcome: "canceled" },
          }) as Response,
      );
      const { result } = renderHook(() =>
        useChatHandlers({
          chatId: "chat-1",
          messages,
          sendMessage: mockSendMessage,
          stop: mockStop,
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: true,
          status: "streaming",
          goalState: "running",
          goalGeneration: 4,
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
          activeTriggerRunRef: { current: "run-1" },
        }),
      );
      await act(async () => {
        expect(
          await result.current.handleSubmit({
            preventDefault: jest.fn(),
          } as any),
        ).toBe(false);
      });
      expect(fetch).not.toHaveBeenCalledWith(
        "/api/agent-goal",
        expect.anything(),
      );
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockQueueMessage).not.toHaveBeenCalled();
      expect(mockClearInput).not.toHaveBeenCalled();
    },
  );

  it.each([
    { generation: 5, activeRunId: "run-1" },
    { generation: 4, activeRunId: "replacement-run" },
  ])("rejects a goal control after replacement: %p", async (goal) => {
    mockInput = "/goal clear";
    jest.mocked(global.fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ goal }),
    } as Response);
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "streaming",
        goalState: "running",
        goalGeneration: 4,
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
        activeTriggerRunRef: { current: "run-1" },
      }),
    );
    await act(async () => {
      expect(
        await result.current.handleSubmit({ preventDefault: jest.fn() } as any),
      ).toBe(false);
    });
    expect(mockStop).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalledWith(
      "/api/agent-goal",
      expect.anything(),
    );
    expect(mockClearInput).not.toHaveBeenCalled();
  });

  it("keeps the command and explains a dropped connection", async () => {
    const errorToast = jest.spyOn(toast, "error").mockReturnValue(0);
    mockInput = "/goal pause";
    jest
      .mocked(global.fetch)
      .mockRejectedValue(new TypeError("Failed to fetch"));
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "ready",
        goalState: "running",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
      }),
    );
    await act(async () => {
      expect(
        await result.current.handleSubmit({ preventDefault: jest.fn() } as any),
      ).toBe(false);
    });
    expect(errorToast).toHaveBeenCalledWith(
      "Goal control failed. Your draft is saved. Check your connection and try again.",
    );
    errorToast.mockRestore();
    expect(mockClearInput).not.toHaveBeenCalled();
  });

  it("targets the persisted continuation when the local stream still identifies its predecessor", async () => {
    mockInput = "/goal pause";
    jest.mocked(global.fetch).mockImplementation(
      async (url) =>
        ({
          ok: true,
          json: async () =>
            String(url).startsWith("/api/agent-goal?")
              ? { goal: { generation: 4, activeRunId: "successor-run" } }
              : { state: "paused", outcome: "canceled" },
        }) as Response,
    );
    const activeRunRef = { current: "predecessor-run" };
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "streaming",
        goalState: "running",
        goalGeneration: 4,
        persistedTriggerRunId: "successor-run",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
        activeTriggerRunRef: activeRunRef,
      }),
    );
    await act(async () => {
      expect(
        await result.current.handleSubmit({ preventDefault: jest.fn() } as any),
      ).toBe(true);
    });
    expect(fetch).toHaveBeenCalledWith(
      "/api/agent/cancel",
      expect.objectContaining({
        body: JSON.stringify({
          chatId: "chat-1",
          expectedTriggerRunId: "successor-run",
        }),
      }),
    );
    expect(mockSaveAssistantMessage).toHaveBeenCalled();
  });

  it("does not stop or normalize a different run whose start is still pending", async () => {
    let finishStart!: (response: Response) => void;
    const controller = new AbortController();
    jest.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finishStart = resolve;
        }),
    );
    const stream = fetchAgentLongStream({
      method: "POST",
      body: JSON.stringify({ chatId: "chat-1" }),
      signal: controller.signal,
    }).catch((error: Error) => error);
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "streaming",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
        activeTriggerRunRef: { current: "goal-run" },
      }),
    );
    let stopped!: Promise<boolean>;
    act(() => {
      stopped = result.current.handleStop({
        requireSavedResponse: true,
        expectedTriggerRunId: "goal-run",
      });
    });
    expect(mockStop).not.toHaveBeenCalled();
    await act(async () => {
      finishStart({
        ok: true,
        json: async () => ({
          runId: "new-unrelated-run",
          publicAccessToken: "synthetic",
        }),
      } as Response);
      controller.abort();
      expect(await stopped).toBe(false);
    });
    expect(await stream).toMatchObject({ name: "AbortError" });
    expect(mockStop).not.toHaveBeenCalled();
    expect(mockSaveAssistantMessage).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  describe("explicit Stop marker", () => {
    const renderStopHook = ({
      mode,
      runId,
      currentMessages = messages,
      status = "streaming",
      sendQueuedMessage,
    }: {
      mode: "ask" | "agent";
      runId?: string;
      currentMessages?: ChatMessage[];
      status?: "streaming" | "ready";
      sendQueuedMessage?: Parameters<
        typeof useChatHandlers
      >[0]["sendQueuedMessage"];
    }) => {
      mockChatMode = mode;
      return renderHook(() =>
        useChatHandlers({
          chatId: "chat-1",
          messages: currentMessages,
          sendMessage: mockSendMessage,
          sendQueuedMessage,
          stop: mockStop,
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: true,
          status,
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
          activeTriggerRunRef: { current: runId },
        }),
      );
    };
    const renderStop = (options: Parameters<typeof renderStopHook>[0]) =>
      renderStopHook(options).result;
    const stop = async (
      result: { current: ReturnType<typeof useChatHandlers> },
      options?: Parameters<ReturnType<typeof useChatHandlers>["handleStop"]>[0],
    ) => {
      let stopped: boolean | undefined;
      await act(async () => {
        stopped = await result.current.handleStop(options);
      });
      return stopped;
    };
    const localMarkerUpdate = () =>
      mockSetMessages.mock.calls
        .map(([update]) => update)
        .find(
          (update): update is (prev: ChatMessage[]) => ChatMessage[] =>
            typeof update === "function",
        );

    it("marks the partial Ask reply only after Convex confirms it stopped a running stream", async () => {
      let finishCancel!: (wasRunning: boolean) => void;
      mockCancelStream.mockImplementationOnce(
        () => new Promise((resolve) => (finishCancel = resolve)),
      );
      mockMarkUserStopped.mockResolvedValueOnce(true);
      const result = renderStop({ mode: "ask" });
      let stopping!: Promise<boolean>;
      act(() => {
        stopping = result.current.handleStop();
      });
      await waitFor(() => expect(mockCancelStream).toHaveBeenCalled());
      expect(mockMarkUserStopped).not.toHaveBeenCalled();
      await act(async () => {
        finishCancel(true);
        expect(await stopping).toBe(true);
      });
      expect(mockMarkUserStopped).toHaveBeenCalledWith({
        chatId: "chat-1",
        messageId: "assistant-1",
        role: "assistant",
      });
      expect(localMarkerUpdate()?.(messages)).toEqual([
        messages[0],
        { ...messages[1], metadata: { userStopped: true } },
      ]);
    });

    it.each([
      {
        label: "a new message",
        send: (handlers: ReturnType<typeof useChatHandlers>) =>
          handlers.handleSubmit({ preventDefault: jest.fn() } as any),
      },
      {
        label: "Send now",
        send: (handlers: ReturnType<typeof useChatHandlers>) =>
          handlers.handleSendNow("queued-1"),
      },
      {
        label: "Send now through the saved queue",
        savedQueue: true,
        send: (handlers: ReturnType<typeof useChatHandlers>) =>
          handlers.handleSendNow("queued-1"),
      },
    ])(
      "holds $label until the Stop before it is saved, or for five seconds",
      async ({ send, savedQueue }) => {
        mockInput = "Do something else";
        for (const saved of [true, false]) {
          jest.useFakeTimers();
          try {
            mockSendMessage.mockClear();
            const sent = savedQueue ? jest.fn(async () => {}) : mockSendMessage;
            let finishMark!: (marked: boolean) => void;
            mockMarkUserStopped.mockImplementationOnce(
              () => new Promise((resolve) => (finishMark = resolve)),
            );
            const result = renderStop({
              mode: "agent",
              runId: "run-1",
              status: "ready",
              sendQueuedMessage: savedQueue ? sent : undefined,
            });
            await act(async () => {
              void result.current.handleStop();
              void send(result.current);
              await jest.advanceTimersByTimeAsync(4_900);
            });
            expect(finishMark).toBeDefined();
            expect(sent).not.toHaveBeenCalled();

            await act(async () => {
              if (saved) finishMark(true);
              await jest.advanceTimersByTimeAsync(saved ? 0 : 200);
            });
            expect(sent).toHaveBeenCalledTimes(1);
          } finally {
            jest.useRealTimers();
          }
        }
      },
    );

    it.each([
      { change: "edited", text: "Edited direction" },
      { change: "removed", text: undefined },
    ])(
      "honors a queued message $change while Send now waits for a Stop",
      async ({ text }) => {
        let finishMark!: (marked: boolean) => void;
        mockMarkUserStopped.mockImplementationOnce(
          () => new Promise((resolve) => (finishMark = resolve)),
        );
        const { result, rerender } = renderStopHook({
          mode: "agent",
          runId: "run-1",
          status: "ready",
        });
        let sending!: Promise<unknown>;
        act(() => {
          void result.current.handleStop();
          sending = result.current.handleSendNow("queued-1");
        });
        await waitFor(() => expect(finishMark).toBeDefined());
        mockMessageQueue = text ? [{ ...mockMessageQueue[0], text }] : [];
        rerender();
        await act(async () => {
          finishMark(true);
          await sending;
        });

        expect(
          (mockSendMessage.mock.calls as unknown[][]).map(
            ([message]) => message,
          ),
        ).toEqual(text ? [expect.objectContaining({ text })] : []);
      },
    );

    it("anchors a Stop before any reply to the user's request", async () => {
      mockCancelStream.mockResolvedValueOnce(true);
      mockMarkUserStopped.mockResolvedValueOnce(true);
      const result = renderStop({
        mode: "ask",
        currentMessages: [messages[0]],
      });
      expect(await stop(result)).toBe(true);
      expect(mockMarkUserStopped).toHaveBeenCalledWith({
        chatId: "chat-1",
        messageId: "user-1",
        role: "user",
      });
    });

    it.each([
      { label: "already finished", cancel: () => Promise.resolve(false) },
      {
        label: "failed",
        cancel: () => Promise.reject(new Error("Synthetic cancel failure")),
      },
    ])("leaves no marker when Ask cancellation $label", async ({ cancel }) => {
      const log = jest.spyOn(console, "error").mockImplementation(() => {});
      try {
        mockCancelStream.mockImplementationOnce(cancel);
        const result = renderStop({ mode: "ask" });
        await stop(result);
        expect(mockMarkUserStopped).not.toHaveBeenCalled();
        expect(localMarkerUpdate()).toBeUndefined();
      } finally {
        log.mockRestore();
      }
    });

    it("marks the reply after the exact Agent run is canceled", async () => {
      mockMarkUserStopped.mockResolvedValueOnce(true);
      const result = renderStop({ mode: "agent", runId: "run-1" });
      expect(await stop(result)).toBe(true);
      expect(fetch).toHaveBeenCalledWith(
        "/api/agent/cancel",
        expect.objectContaining({
          body: JSON.stringify({
            chatId: "chat-1",
            expectedTriggerRunId: "run-1",
          }),
        }),
      );
      expect(mockMarkUserStopped).toHaveBeenCalledWith({
        chatId: "chat-1",
        messageId: "assistant-1",
        role: "assistant",
      });
    });

    it.each([
      {
        label: "stale",
        response: {
          ok: false,
          status: 409,
          json: async () => ({ reason: "stale_run", activeTriggerRunId: null }),
        },
      },
      {
        label: "rejected",
        response: { ok: false, status: 400, json: async () => ({}) },
      },
    ])(
      "leaves no marker when the Agent cancellation is $label",
      async ({ response }) => {
        const log = jest.spyOn(console, "error").mockImplementation(() => {});
        try {
          jest.mocked(global.fetch).mockResolvedValue(response as Response);
          const result = renderStop({ mode: "agent", runId: "run-1" });
          expect(await stop(result)).toBe(false);
          expect(mockMarkUserStopped).not.toHaveBeenCalled();
        } finally {
          log.mockRestore();
        }
      },
    );

    it("leaves goal controls unmarked even when their run is canceled", async () => {
      const result = renderStop({ mode: "agent", runId: "run-1" });
      expect(
        await stop(result, {
          requireSavedResponse: true,
          expectedTriggerRunId: "run-1",
        }),
      ).toBe(true);
      expect(mockMarkUserStopped).not.toHaveBeenCalled();
    });

    it.each([
      { label: "refused", mark: () => Promise.resolve(false) },
      {
        label: "failed",
        mark: () => Promise.reject(new Error("Synthetic marker failure")),
      },
    ])(
      "keeps a successful Stop when the marker is $label",
      async ({ mark }) => {
        const log = jest.spyOn(console, "error").mockImplementation(() => {});
        try {
          mockCancelStream.mockResolvedValueOnce(true);
          mockMarkUserStopped.mockImplementationOnce(mark);
          const result = renderStop({ mode: "ask" });
          expect(await stop(result)).toBe(true);
          expect(mockMarkUserStopped).toHaveBeenCalledTimes(1);
          expect(localMarkerUpdate()).toBeUndefined();
        } finally {
          log.mockRestore();
        }
      },
    );
  });

  const renderSummarySteer = (isSummarizing = true, runId = "run-1") => {
    const isSendingNowRef = { current: false };
    const hasManuallyStoppedRef = { current: false };
    const hook = renderHook(
      ({ isSummarizing, chatId, currentMessages }) =>
        useChatHandlers({
          chatId,
          messages: currentMessages,
          sendMessage: mockSendMessage,
          stop: mockStop,
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: true,
          status: "streaming",
          isSummarizing,
          isSendingNowRef,
          hasManuallyStoppedRef,
          activeTriggerRunRef: { current: runId },
        }),
      {
        initialProps: {
          isSummarizing,
          chatId: "chat-1",
          currentMessages: messages,
        },
      },
    );
    return { ...hook, isSendingNowRef, hasManuallyStoppedRef };
  };

  it("finishes summarizing before Send now cancels and sends exactly once", async () => {
    const { result, rerender } = renderSummarySteer();
    await act(async () => result.current.handleSendNow("queued-1"));
    expect(result.current.hasPendingSummarySteer).toBe(true);
    expect(mockStop).not.toHaveBeenCalled();
    expect(mockCancelStream).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(mockRemoveQueuedMessage).not.toHaveBeenCalled();

    // A summary heartbeat must not release the pending steer.
    rerender({
      isSummarizing: true,
      chatId: "chat-1",
      currentMessages: messages,
    });
    expect(mockSendMessage).not.toHaveBeenCalled();
    const completedMessages: ChatMessage[] = [
      ...messages.slice(0, -1),
      { ...messages[1], parts: [{ type: "text", text: "Latest progress" }] },
    ];
    await act(async () => {
      rerender({
        isSummarizing: false,
        chatId: "chat-1",
        currentMessages: completedMessages,
      });
    });
    expect(mockStop).toHaveBeenCalledTimes(1);
    expect(mockSaveAssistantMessage).toHaveBeenCalledWith(
      expect.objectContaining({ parts: completedMessages[1].parts }),
    );
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Change direction" }),
      expect.any(Object),
    );
    rerender({
      isSummarizing: false,
      chatId: "chat-1",
      currentMessages: completedMessages,
    });
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
  });

  it("waits for an edit that outlasts compaction and sends only the saved revision", async () => {
    const { result, rerender } = renderSummarySteer();
    await act(async () => result.current.handleSendNow("queued-1"));
    const queued = mockMessageQueue.find((item) => item.id === "queued-1")!;
    mockMessageQueue = [{ ...queued, editId: "editing", held: true }];
    const completed = {
      isSummarizing: false,
      chatId: "chat-1",
      currentMessages: messages,
    };
    await act(async () => rerender(completed));
    expect(mockStop).not.toHaveBeenCalled();
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(result.current.hasPendingSummarySteer).toBe(true);

    mockMessageQueue = [{ ...queued, text: "Use Wednesday" }];
    await act(async () => rerender(completed));
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Use Wednesday" }),
      expect.any(Object),
    );
    expect(result.current.hasPendingSummarySteer).toBe(false);
  });

  it("keeps a deferred Send now until the server's queued message has a run", async () => {
    const { result, rerender } = renderSummarySteer();
    await act(async () => result.current.handleSendNow("queued-1"));
    expect(result.current.hasPendingSummarySteer).toBe(true);
    // The server claims an earlier row before the summary settles.
    mockMessageQueue = [
      {
        id: "queued-0",
        text: "Sent by the server",
        files: [],
        timestamp: 1,
        dispatching: true,
      },
      ...mockMessageQueue,
    ];
    await act(async () => {
      rerender({
        isSummarizing: false,
        chatId: "chat-1",
        currentMessages: messages,
      });
    });
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(result.current.hasPendingSummarySteer).toBe(true);
    // Its run is attached and the row is gone: the deferred send proceeds.
    mockMessageQueue = mockMessageQueue.slice(1);
    await act(async () => {
      rerender({
        isSummarizing: false,
        chatId: "chat-1",
        currentMessages: messages,
      });
    });
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
    expect(result.current.hasPendingSummarySteer).toBe(false);
  });

  it.each(["submission", "Send now"])(
    "retains a summary steer chosen by %s until an earlier handoff releases",
    async (source) => {
      jest.useFakeTimers();
      try {
        const { result, rerender } = renderSummarySteer();
        rerender({
          isSummarizing: false,
          chatId: "chat-1",
          currentMessages: messages,
        });
        await act(async () => result.current.handleSendNow("queued-1"));
        expect(mockSendMessage).toHaveBeenCalledTimes(1);
        const second = { id: "queued-2", text: "Second", timestamp: 124 };
        mockMessageQueue = [...mockMessageQueue, second];
        mockQueueMessage.mockReturnValueOnce("queued-2");
        mockInput = "Second";
        rerender({
          isSummarizing: true,
          chatId: "chat-1",
          currentMessages: messages,
        });
        await act(async () => {
          if (source === "Send now")
            await result.current.handleSendNow("queued-2");
          else
            await result.current.handleSubmit({
              preventDefault: jest.fn(),
            } as any);
        });
        await act(async () => {
          rerender({
            isSummarizing: false,
            chatId: "chat-1",
            currentMessages: messages,
          });
        });
        expect(result.current.hasPendingSummarySteer).toBe(true);
        expect(mockSendMessage).toHaveBeenCalledTimes(1);
        await act(async () => jest.advanceTimersByTime(200));
        expect(mockSendMessage).toHaveBeenCalledTimes(2);
        expect(mockSendMessage).toHaveBeenLastCalledWith(
          expect.objectContaining({ text: "Second" }),
          expect.any(Object),
        );
        expect(result.current.hasPendingSummarySteer).toBe(false);
        await act(async () => jest.advanceTimersByTime(200));
        expect(mockSendMessage).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it.each(["queue", "stop-and-send"] as const)(
    "queues a new %s submission during summarization and steers immediately afterward",
    async (behavior) => {
      mockQueueBehavior = behavior;
      mockInput = "Change direction";
      mockMessageQueue = [
        { id: "older", text: "Older queued message", timestamp: 100 },
      ];
      mockQueueMessage.mockImplementationOnce(() => {
        mockMessageQueue = [
          ...mockMessageQueue,
          { id: "queued-1", text: mockInput, files: [], timestamp: 123 },
        ];
        return "queued-1";
      });
      const { result, rerender } = renderSummarySteer();
      await act(async () => {
        expect(
          await result.current.handleSubmit({
            preventDefault: jest.fn(),
          } as any),
        ).toBe(true);
      });
      expect(mockQueueMessage).toHaveBeenCalledWith("Change direction", []);
      expect(mockClearInput).toHaveBeenCalledTimes(1);
      expect(mockClearUploadedFiles).toHaveBeenCalledTimes(1);
      expect(mockStop).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(mockSendMessage).not.toHaveBeenCalled();
      await act(async () => {
        rerender({
          isSummarizing: false,
          chatId: "chat-1",
          currentMessages: messages,
        });
      });
      expect(mockSendMessage).toHaveBeenCalledTimes(1);
      expect(mockSendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: "Change direction" }),
        expect.any(Object),
      );
    },
  );

  describe("mid-run steering", () => {
    beforeEach(() => {
      mockAgentSteeringEnabled = true;
      mockQueueBehavior = "steer";
      mockInput = "Use the staging host";
      mockMessageQueue = [];
    });

    const submit = async (
      result: { current: ReturnType<typeof useChatHandlers> },
      event: Record<string, unknown> = {},
    ) => {
      let accepted: boolean | undefined;
      await act(async () => {
        accepted = await result.current.handleSubmit({
          preventDefault: jest.fn(),
          ...event,
        } as any);
      });
      return accepted;
    };

    it("sends Enter into the running Agent without stopping or queueing", async () => {
      const { result } = renderSummarySteer(false);
      expect(await submit(result)).toBe(true);
      expect(mockCreateAgentSteer).toHaveBeenCalledWith({
        chatId: "chat-1",
        id: expect.any(String),
        text: "Use the staging host",
        sentAt: expect.any(Number),
        settings: {
          agentPermissionMode: "full_access",
          sandboxPreference: "e2b",
          selectedModel: "hackerai-fast",
        },
      });
      // The submission carries the steer's ID so its read can be joined.
      const [{ id: steerId }] = mockCreateAgentSteer.mock.calls[0];
      expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledWith(
        "chat_user_submission",
        expect.objectContaining({ steered: true, follow_up_id: steerId }),
      );
      expect(mockQueueMessage).not.toHaveBeenCalled();
      expect(mockStop).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockClearInput).toHaveBeenCalledTimes(1);
    });

    it("marks each accepted steer or queued follow-up for one reveal", async () => {
      const { result } = renderSummarySteer(false);
      expect(result.current.submittedFollowUp).toBeNull();

      expect(await submit(result)).toBe(true);
      const [{ id: steerId }] = mockCreateAgentSteer.mock.calls[0];
      const steered = result.current.submittedFollowUp;
      expect(steered).toEqual({ chatId: "chat-1", id: steerId });

      expect(await submit(result, { metaKey: true })).toBe(true);
      expect(result.current.submittedFollowUp).toEqual({
        chatId: "chat-1",
        id: "queued-1",
      });

      // A refused submission marks nothing new.
      mockQueueMessage.mockReturnValueOnce(undefined);
      const queued = result.current.submittedFollowUp;
      expect(await submit(result, { metaKey: true })).toBe(false);
      expect(result.current.submittedFollowUp).toBe(queued);
    });

    it("records the approval mode a steer was sent under", async () => {
      // If the run ends unread, the steer is queued and must not later start
      // with more permission than the user chose.
      mockAgentPermissionMode = "ask_approval";
      const { result } = renderSummarySteer(false);
      expect(await submit(result)).toBe(true);
      expect(mockCreateAgentSteer).toHaveBeenCalledWith(
        expect.objectContaining({
          settings: expect.objectContaining({
            agentPermissionMode: "ask_approval",
          }),
        }),
      );
    });

    it("queues with Cmd/Ctrl+Enter instead of steering", async () => {
      const { result } = renderSummarySteer(false);
      expect(await submit(result, { metaKey: true })).toBe(true);
      expect(mockCreateAgentSteer).not.toHaveBeenCalled();
      expect(mockQueueMessage).toHaveBeenCalledWith("Use the staging host", []);
    });

    it("queues the message when the run ended before it could steer", async () => {
      mockCreateAgentSteer.mockResolvedValueOnce("no_active_run");
      const { result } = renderSummarySteer(false);
      expect(await submit(result)).toBe(true);
      expect(mockQueueMessage).toHaveBeenCalledWith("Use the staging host", []);
      expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledWith(
        "chat_user_submission",
        expect.objectContaining({
          queued: true,
          follow_up_id: "queued-1",
          steer_fell_back: true,
        }),
      );
      expect(mockStop).not.toHaveBeenCalled();
    });

    it("does not queue a follow-up after leaving the task and coming back", async () => {
      const infoToast = jest.spyOn(toast, "info").mockReturnValue(0);
      let endRun!: () => void;
      mockCreateAgentSteer.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            endRun = () => resolve("no_active_run");
          }),
      );
      const { result, rerender } = renderSummarySteer(false);
      let submission!: Promise<boolean>;
      act(() => {
        submission = result.current.handleSubmit({
          preventDefault: jest.fn(),
        } as any);
      });
      await waitFor(() => expect(mockCreateAgentSteer).toHaveBeenCalled());
      for (const chatId of ["chat-2", "chat-1"])
        rerender({ isSummarizing: false, chatId, currentMessages: messages });
      await act(async () => {
        endRun();
        expect(await submission).toBe(false);
      });

      expect(mockQueueMessage).not.toHaveBeenCalled();
      expect(infoToast).toHaveBeenCalledWith(
        "Your message was not sent",
        expect.anything(),
      );
      infoToast.mockRestore();
    });

    it("moves a queued message into the running Agent from its Steer button", async () => {
      mockMessageQueue = [
        { id: "queued-1", text: "Change direction", files: [], timestamp: 1 },
      ];
      const { result, isSendingNowRef } = renderSummarySteer(false);
      await act(async () => result.current.handleSendNow("queued-1"));
      // A steer that is never read returns to its original queue position.
      expect(mockCreateAgentSteer).toHaveBeenCalledWith(
        expect.objectContaining({ text: "Change direction", sentAt: 1 }),
      );
      // The steer gets its own ID; the event links it to the queued row.
      const [{ id: steerId }] = mockCreateAgentSteer.mock.calls[0];
      expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledWith(
        "agent_follow_up",
        expect.objectContaining({
          action: "queued_row_steered",
          follow_up_id: steerId,
          queued_follow_up_id: "queued-1",
        }),
      );
      expect(mockRemoveQueuedMessage).toHaveBeenCalledWith("queued-1");
      expect(mockStop).not.toHaveBeenCalled();
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(isSendingNowRef.current).toBe(false);
    });

    it("queues a follow-up with attachments instead of stopping the run", async () => {
      mockUploadedFiles = [
        {
          file: new File(["scan"], "scan.txt"),
          uploaded: true,
          fileId: "scan-file",
        },
      ];
      const { result } = renderSummarySteer(false);
      expect(await submit(result)).toBe(true);
      expect(mockCreateAgentSteer).not.toHaveBeenCalled();
      expect(mockQueueMessage).toHaveBeenCalledWith("Use the staging host", [
        expect.objectContaining({ fileId: "scan-file" }),
      ]);
      expect(mockStop).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
    });

    it("only queues attachments sent during summarization", async () => {
      mockUploadedFiles = [
        {
          file: new File(["scan"], "scan.txt"),
          uploaded: true,
          fileId: "scan-file",
        },
      ];
      const { result, rerender } = renderSummarySteer(true);
      expect(await submit(result)).toBe(true);
      expect(mockQueueMessage).toHaveBeenCalledTimes(1);
      expect(result.current.hasPendingSummarySteer).toBe(false);
      await act(async () => {
        rerender({
          isSummarizing: false,
          chatId: "chat-1",
          currentMessages: messages,
        });
      });
      expect(mockStop).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(mockSendMessage).not.toHaveBeenCalled();
    });

    it("only queues a Cmd/Ctrl+Enter follow-up sent during summarization", async () => {
      const { result, rerender } = renderSummarySteer(true);
      expect(await submit(result, { metaKey: true })).toBe(true);
      expect(mockQueueMessage).toHaveBeenCalledWith("Use the staging host", []);
      expect(result.current.hasPendingSummarySteer).toBe(false);
      await act(async () => {
        rerender({
          isSummarizing: false,
          chatId: "chat-1",
          currentMessages: messages,
        });
      });
      expect(mockCreateAgentSteer).not.toHaveBeenCalled();
      expect(mockStop).not.toHaveBeenCalled();
    });

    it("still stops the run for a Stop & send deferred by summarization", async () => {
      mockQueueBehavior = "stop-and-send";
      mockQueueMessage.mockImplementationOnce(() => {
        mockMessageQueue = [
          { id: "queued-1", text: mockInput, files: [], timestamp: 123 },
        ];
        return "queued-1";
      });
      const { result, rerender } = renderSummarySteer(true);
      expect(await submit(result)).toBe(true);
      expect(result.current.hasPendingSummarySteer).toBe(true);
      await act(async () => {
        rerender({
          isSummarizing: false,
          chatId: "chat-1",
          currentMessages: messages,
        });
      });
      expect(mockCreateAgentSteer).not.toHaveBeenCalled();
      expect(mockStop).toHaveBeenCalledTimes(1);
    });

    it("keeps a queued message edited while its steer was pending", async () => {
      mockMessageQueue = [
        { id: "queued-1", text: "Change direction", files: [], timestamp: 1 },
      ];
      let accept!: (outcome: string) => void;
      mockCreateAgentSteer.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            accept = resolve;
          }),
      );
      const { result, rerender } = renderSummarySteer(false);
      let sending!: Promise<void>;
      act(() => {
        sending = result.current.handleSendNow("queued-1");
      });
      mockMessageQueue = [
        { id: "queued-1", text: "Edited meanwhile", files: [], timestamp: 1 },
      ];
      rerender({
        isSummarizing: false,
        chatId: "chat-1",
        currentMessages: messages,
      });
      await act(async () => {
        accept("pending");
        await sending;
      });
      expect(mockRemoveQueuedMessage).not.toHaveBeenCalled();
    });

    it("marks the run Stop cancels so its unread steers come back held", async () => {
      const { wasRunStopped } = jest.requireActual<
        typeof import("@/app/hooks/useUnreadSteerRequeue")
      >("@/app/hooks/useUnreadSteerRequeue");
      const { result } = renderSummarySteer(false, "run-stop-check");
      expect(wasRunStopped("run-stop-check")).toBe(false);
      await act(async () => {
        await result.current.handleStop();
      });
      expect(wasRunStopped("run-stop-check")).toBe(true);
    });

    it("keeps a queued message queued when the run refuses the steer", async () => {
      mockCreateAgentSteer.mockResolvedValueOnce("no_active_run");
      mockMessageQueue = [
        { id: "queued-1", text: "Change direction", files: [], timestamp: 1 },
      ];
      const { result } = renderSummarySteer(false);
      const releaseVersion = result.current.sendNowReleaseVersion;
      await act(async () => result.current.handleSendNow("queued-1"));
      // Automatic delivery rechecks once the hold is released.
      expect(result.current.sendNowReleaseVersion).toBeGreaterThan(
        releaseVersion,
      );
      expect(mockRemoveQueuedMessage).not.toHaveBeenCalled();
      expect(mockStop).not.toHaveBeenCalled();
      expect(fetch).not.toHaveBeenCalled();
      expect(mockSendMessage).not.toHaveBeenCalled();
    });

    it("never starts a queued message while the server is sending an earlier one", async () => {
      mockMessageQueue = [
        {
          id: "queued-1",
          text: "Sent by the server",
          files: [],
          timestamp: 1,
          dispatching: true,
        },
        { id: "queued-2", text: "Next", files: [], timestamp: 2 },
      ];
      const { result } = renderSummarySteer(false);
      for (const id of ["queued-1", "queued-2"])
        await act(async () => result.current.handleSendNow(id));
      expect(mockCreateAgentSteer).not.toHaveBeenCalled();
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockStop).not.toHaveBeenCalled();
      expect(mockRemoveQueuedMessage).not.toHaveBeenCalled();
    });

    it("queues a new message behind one the server is sending", async () => {
      mockMessageQueue = [
        {
          id: "queued-1",
          text: "Sent by the server",
          files: [],
          timestamp: 1,
          dispatching: true,
        },
      ];
      // No run is active yet: the server has not attached its run.
      const { result } = renderHook(() =>
        useChatHandlers({
          chatId: "chat-1",
          messages,
          sendMessage: mockSendMessage,
          stop: mockStop,
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: true,
          status: "ready",
          isSummarizing: false,
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
          activeTriggerRunRef: { current: null },
        }),
      );
      expect(await submit(result)).toBe(true);
      expect(mockQueueMessage).toHaveBeenCalledWith("Use the staging host", []);
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockCreateAgentSteer).not.toHaveBeenCalled();
    });

    it("leaves Ask mode's Send Now on its existing path", async () => {
      const toastError = jest.spyOn(toast, "error");
      mockChatMode = "ask";
      mockMessageQueue = [
        { id: "queued-1", text: "Change direction", files: [], timestamp: 1 },
      ];
      const { result } = renderSummarySteer(false);
      await act(async () => result.current.handleSendNow("queued-1"));
      expect(mockCreateAgentSteer).not.toHaveBeenCalled();
      expect(toastError).not.toHaveBeenCalledWith(
        "Could not steer the Agent run",
        expect.anything(),
      );
      toastError.mockRestore();
    });

    describe("missing-identity diagnostics", () => {
      const actualClient = jest.requireActual<
        typeof import("@/lib/analytics/client")
      >("@/lib/analytics/client");
      const GUARD = "Unauthorized: User not authenticated";
      const refused = () =>
        new ConvexError({ code: "UNAUTHORIZED", message: GUARD });
      const originalKey = process.env.NEXT_PUBLIC_POSTHOG_KEY;
      const originalBuild = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
      let warn: ReturnType<typeof jest.spyOn>;
      const spyToastError = () => jest.spyOn(toast, "error").mockReturnValue(0);
      let toastError: ReturnType<typeof spyToastError>;

      beforeEach(async () => {
        process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
        process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = "A".repeat(40);
        await actualClient.loadPostHogClient();
        actualClient.setAuthenticatedAnalyticsUserId("user-a");
        actualClient.confirmAuthenticatedAnalyticsUserId("user-a");
        mockGetPermittedAnalyticsScope =
          actualClient.getPermittedAnalyticsScope;
        // Deliver through the real capture, up to the SDK call.
        mockCaptureCancellationEvent.mockImplementation((input) =>
          actualClient.captureQueuedAuthenticatedEvent(
            input as Parameters<
              typeof actualClient.captureQueuedAuthenticatedEvent
            >[0],
          ),
        );
        warn = jest.spyOn(console, "warn").mockImplementation(() => {});
        toastError = spyToastError();
      });
      afterEach(() => {
        warn.mockRestore();
        toastError.mockRestore();
        mockCaptureCancellationEvent.mockReset();
        mockGetPermittedAnalyticsScope = () => mockStableAnalyticsScope;
        actualClient.setAuthenticatedAnalyticsUserId(null);
        for (const [name, value] of [
          ["NEXT_PUBLIC_POSTHOG_KEY", originalKey],
          ["NEXT_PUBLIC_HACKERAI_BUILD_COMMIT", originalBuild],
        ] as const) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      });

      const ORIGINS = [
        ["composer", "agent_steer_create_auth_diagnostic"],
        ["queue", "queued_message_steer_auth_diagnostic"],
      ] as const;
      type Origin = (typeof ORIGINS)[number][0];

      /** Steers once from `origin`, then rejects that write with `error`. */
      const steerRejected = async (
        origin: Origin,
        error: unknown,
        between: () => void = () => {},
      ) => {
        if (origin === "queue")
          mockMessageQueue = [
            { id: "queued-1", text: "Change direction", timestamp: 1 },
          ];
        let reject!: (error: unknown) => void;
        mockCreateAgentSteer.mockImplementationOnce(
          () => new Promise((_resolve, fail) => (reject = fail)),
        );
        const { result } = renderSummarySteer(false);
        let steering!: Promise<unknown>;
        act(() => {
          steering =
            origin === "queue"
              ? result.current.handleSendNow("queued-1")
              : result.current.handleSubmit({
                  preventDefault: jest.fn(),
                } as any);
        });
        await waitFor(() =>
          expect(mockCreateAgentSteer).toHaveBeenCalledTimes(1),
        );
        between();
        await act(async () => {
          reject(error);
          await steering;
        });
      };
      /** The write is never repeated and each origin keeps its fallback. */
      const expectFallback = (origin: Origin, error: unknown) => {
        expect(mockCreateAgentSteer).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          "Could not steer the Agent run; queueing instead",
          error,
        );
        if (origin === "queue") {
          expect(toastError).toHaveBeenCalledWith(
            "Could not steer the Agent run",
            { description: "Your message is still queued." },
          );
          expect(mockQueueMessage).not.toHaveBeenCalled();
        } else {
          expect(mockQueueMessage.mock.calls).toEqual([
            ["Use the staging host", []],
          ]);
          expect(toastError).not.toHaveBeenCalled();
        }
        expect(mockRemoveQueuedMessage).not.toHaveBeenCalled();
        expect(mockStop).not.toHaveBeenCalled();
        expect(mockSendMessage).not.toHaveBeenCalled();
      };

      it.each(ORIGINS)(
        "reports a refused %s steer once as %s and keeps its fallback",
        async (origin, event) => {
          const error = refused();
          await steerRejected(origin, error);
          expectFallback(origin, error);
          // Exact fields: no text, IDs, settings or error reaches the SDK.
          expect(
            mockPostHogCapture.mock.calls.map(([name, properties]) => [
              name,
              properties,
            ]),
          ).toEqual([
            [
              event,
              {
                [`${event}_version`]: 1,
                request_convex_auth_state: "authenticated",
                convex_auth_state: "authenticated",
                request_provider_state: "unavailable",
                provider_state: "unavailable",
                request_token_mode: "unavailable",
                request_token_outcome: "unavailable",
                request_token_result: "unavailable",
                request_token_age: "unavailable",
                request_token_context: "unavailable",
                token_attempt: "unavailable",
                hackerai_frontend_build_commit: "a".repeat(40),
              },
            ],
          ]);
        },
      );

      it.each(
        ORIGINS.flatMap(([origin]) =>
          (
            [
              [
                "another chat's ACCESS_DENIED",
                new ConvexError({
                  code: "ACCESS_DENIED",
                  message: "Unauthorized: Chat not found",
                }),
              ],
              [
                "a steer limit",
                new ConvexError({ code: "STEER_LIMIT", message: "Wait" }),
              ],
              ["a plain error with the guard text", new Error(GUARD)],
            ] as [string, Error][]
          ).map(([name, error]) => [origin, name, error] as const),
        ),
      )(
        "reports nothing when a %s steer fails with %s",
        async (origin, _name, error) => {
          await steerRejected(origin, error);
          expectFallback(origin, error);
          expect(mockCaptureCancellationEvent).not.toHaveBeenCalled();
        },
      );

      it.each(ORIGINS)(
        "reports nothing for a %s steer refused after its owner changed",
        async (origin) => {
          const error = refused();
          await steerRejected(origin, error, () => {
            actualClient.setAuthenticatedAnalyticsUserId("user-b");
            actualClient.setAuthenticatedAnalyticsUserId("user-a");
          });
          expectFallback(origin, error);
          expect(mockCaptureCancellationEvent).not.toHaveBeenCalled();
        },
      );

      describe("stream cancel", () => {
        const WITH = "stream_cancel_with_snapshot_auth_diagnostic";
        const WITHOUT = "stream_cancel_without_snapshot_auth_diagnostic";
        // Send now requires the cancel to succeed; Stop and Regenerate do not.
        // Regenerate skips the save although a partial reply exists.
        const CANCELS = [
          ["Stop", "a partial reply", WITH, messages],
          ["Send now", "a partial reply", WITH, messages],
          ["Stop", "no reply yet", WITHOUT, messages.slice(0, 1)],
          ["Send now", "no reply yet", WITHOUT, messages.slice(0, 1)],
          ["Regenerate", "a partial reply", WITHOUT, messages],
        ] as const;
        type Action = (typeof CANCELS)[number][0];

        /** Rejects the action's one cancel, then checks its usual outcome. */
        const cancelRejected = async (
          action: Action,
          currentMessages: readonly ChatMessage[],
          event: string,
          error: unknown,
          between: () => void = () => {},
        ) => {
          mockAgentSteeringEnabled = false;
          mockMessageQueue = [
            { id: "queued-1", text: "Change direction", timestamp: 1 },
          ];
          let reject!: (error: unknown) => void;
          mockCancelStream.mockImplementationOnce(
            () => new Promise((_resolve, fail) => (reject = fail)),
          );
          const regenerate = jest.fn();
          const errorSpy = jest
            .spyOn(console, "error")
            .mockImplementation(() => {});
          try {
            const { result } = renderHook(() =>
              useChatHandlers({
                chatId: "chat-1",
                messages: [...currentMessages],
                sendMessage: mockSendMessage,
                stop: mockStop,
                regenerate,
                setMessages: mockSetMessages,
                isExistingChat: true,
                status: "streaming",
                isSendingNowRef: { current: false },
                hasManuallyStoppedRef: { current: false },
              }),
            );
            let acting!: Promise<unknown>;
            act(() => {
              acting =
                action === "Stop"
                  ? result.current.handleStop()
                  : action === "Send now"
                    ? result.current.handleSendNow("queued-1")
                    : result.current.handleRegenerate();
            });
            await waitFor(() =>
              expect(mockCancelStream).toHaveBeenCalledTimes(1),
            );
            // The save, when there is one, is dispatched before the cancel.
            expect(mockSaveAssistantMessage).toHaveBeenCalledTimes(
              event === WITH ? 1 : 0,
            );
            if (event === WITH)
              expect(
                mockSaveAssistantMessage.mock.invocationCallOrder[0],
              ).toBeLessThan(mockCancelStream.mock.invocationCallOrder[0]);
            between();
            await act(async () => {
              reject(error);
              const outcome = await acting;
              if (action === "Stop") expect(outcome).toBe(true);
            });
            // The original rejection still reaches each caller's handling.
            expect(errorSpy).toHaveBeenCalledWith(
              action === "Send now"
                ? "Failed to send queued message:"
                : "Failed to cancel stream:",
              error,
            );
          } finally {
            errorSpy.mockRestore();
          }
          expect(mockCancelStream).toHaveBeenCalledTimes(1);
          expect(mockSaveAssistantMessage).toHaveBeenCalledTimes(
            event === WITH ? 1 : 0,
          );
          expect(mockSendMessage).not.toHaveBeenCalled();
          expect(mockRemoveQueuedMessage).not.toHaveBeenCalled();
          expect(regenerate).toHaveBeenCalledTimes(
            action === "Regenerate" ? 1 : 0,
          );
        };

        it.each(CANCELS)(
          "reports a refused %s cancel with %s once as %s",
          async (action, _state, event, currentMessages) => {
            await cancelRejected(action, currentMessages, event, refused());
            // Exact fields: no IDs, todos, message or error reaches the SDK.
            expect(
              mockPostHogCapture.mock.calls.map(([name, properties]) => [
                name,
                properties,
              ]),
            ).toEqual([
              [
                event,
                {
                  [`${event}_version`]: 1,
                  request_convex_auth_state: "authenticated",
                  convex_auth_state: "authenticated",
                  request_provider_state: "unavailable",
                  provider_state: "unavailable",
                  request_token_mode: "unavailable",
                  request_token_outcome: "unavailable",
                  request_token_result: "unavailable",
                  request_token_age: "unavailable",
                  request_token_context: "unavailable",
                  token_attempt: "unavailable",
                  hackerai_frontend_build_commit: "a".repeat(40),
                },
              ],
            ]);
          },
        );

        it.each([
          [
            "another owner's ACCESS_DENIED",
            new ConvexError({
              code: "ACCESS_DENIED",
              message: "Unauthorized: Chat does not belong to user",
            }),
          ],
          ["a plain error with the guard text", new Error(GUARD)],
        ] as [string, Error][])(
          "reports nothing when the cancel fails with %s",
          async (_name, error) => {
            await cancelRejected("Stop", messages, WITH, error);
            expect(mockCaptureCancellationEvent).not.toHaveBeenCalled();
          },
        );

        it("reports nothing for a cancel refused after its owner changed", async () => {
          await cancelRejected("Stop", messages, WITH, refused(), () => {
            actualClient.setAuthenticatedAnalyticsUserId("user-b");
            actualClient.setAuthenticatedAnalyticsUserId("user-a");
          });
          expect(mockCaptureCancellationEvent).not.toHaveBeenCalled();
        });
      });

      describe("stop marker", () => {
        const EVENT = "stream_stop_marker_auth_diagnostic";
        const auth = jest.requireActual<
          typeof import("@/lib/auth/convex-auth-diagnostics")
        >("@/lib/auth/convex-auth-diagnostics");

        /**
         * Acknowledges a Stop, then rejects its one marker write after sign-in
         * state and the latest token attempt changed. Stop still succeeds.
         */
        const markerRejected = async (
          error: unknown,
          between: () => void = () => {},
        ) => {
          mockChatMode = "ask";
          const tokens = auth.createConvexAuthTokenDecisionOwner();
          const beginToken = auth.beginConvexAuthTokenDecision;
          beginToken(tokens, "ordinary", true)("token", true);
          let unpublish = auth.publishConvexAuthProviderState("ready", tokens);
          let reject!: (error: unknown) => void;
          mockCancelStream.mockResolvedValueOnce(true);
          mockMarkUserStopped.mockImplementationOnce(
            () => new Promise((_resolve, fail) => (reject = fail)),
          );
          const errorSpy = jest
            .spyOn(console, "error")
            .mockImplementation(() => {});
          try {
            const { result, rerender } = renderHook(() =>
              useChatHandlers({
                chatId: "chat-1",
                messages,
                sendMessage: mockSendMessage,
                stop: mockStop,
                regenerate: jest.fn(),
                setMessages: mockSetMessages,
                isExistingChat: true,
                status: "streaming",
                isSendingNowRef: { current: false },
                hasManuallyStoppedRef: { current: false },
              }),
            );
            let stopping!: Promise<boolean>;
            act(() => {
              stopping = result.current.handleStop();
            });
            await waitFor(() =>
              expect(mockMarkUserStopped).toHaveBeenCalledTimes(1),
            );
            beginToken(tokens, "forced_refresh", true)("null", false);
            unpublish = auth.publishConvexAuthProviderState(
              "token_recovery",
              tokens,
            );
            mockIsAuthenticated = false;
            rerender();
            between();
            await act(async () => {
              reject(error);
              expect(await stopping).toBe(true);
            });
            // Signing back in does not replay the refused write.
            mockIsAuthenticated = true;
            await act(async () => rerender());
            expect(errorSpy.mock.calls).toEqual([
              ["Failed to record the stopped turn:", error],
            ]);
          } finally {
            errorSpy.mockRestore();
            unpublish();
            mockIsAuthenticated = true;
          }
          expect(mockCancelStream).toHaveBeenCalledTimes(1);
          expect(mockSaveAssistantMessage).toHaveBeenCalledTimes(1);
          expect(mockMarkUserStopped.mock.calls).toEqual([
            [{ chatId: "chat-1", messageId: "assistant-1", role: "assistant" }],
          ]);
          // No local "stopped" marker for a write that was refused.
          expect(
            mockSetMessages.mock.calls.filter(
              ([update]) => typeof update === "function",
            ),
          ).toEqual([]);
        };

        it("reports a marker refused after an acknowledged Stop once, across an auth change", async () => {
          await markerRejected(refused());
          // Exact fields: no chat, message, role or error reaches the SDK.
          expect(
            mockPostHogCapture.mock.calls.map(([name, properties]) => [
              name,
              properties,
            ]),
          ).toEqual([
            [
              EVENT,
              {
                [`${EVENT}_version`]: 1,
                request_convex_auth_state: "authenticated",
                convex_auth_state: "unauthenticated",
                request_provider_state: "ready",
                provider_state: "token_recovery",
                request_token_mode: "ordinary",
                request_token_outcome: "token",
                request_token_result: "token",
                request_token_age: "lt_1s",
                request_token_context: "same",
                token_attempt: "changed",
                hackerai_frontend_build_commit: "a".repeat(40),
              },
            ],
          ]);
        });

        it.each([
          [
            "another owner's ACCESS_DENIED",
            new ConvexError({
              code: "ACCESS_DENIED",
              message: "Unauthorized: Chat does not belong to user",
            }),
          ],
          ["a plain error with the guard text", new Error(GUARD)],
        ] as [string, Error][])(
          "reports nothing when the marker fails with %s",
          async (_name, error) => {
            await markerRejected(error);
            expect(mockCaptureCancellationEvent).not.toHaveBeenCalled();
          },
        );

        it("reports nothing for a marker refused after its owner changed", async () => {
          await markerRejected(refused(), () => {
            actualClient.setAuthenticatedAnalyticsUserId("user-b");
            actualClient.setAuthenticatedAnalyticsUserId("user-a");
          });
          expect(mockCaptureCancellationEvent).not.toHaveBeenCalled();
        });
      });
    });

    it("never steers when the rollout is off, even with Cmd/Ctrl+Enter", async () => {
      mockAgentSteeringEnabled = false;
      mockQueueBehavior = "queue";
      const { result } = renderSummarySteer(false);
      expect(await submit(result, { metaKey: true })).toBe(true);
      expect(mockCreateAgentSteer).not.toHaveBeenCalled();
      expect(mockQueueMessage).toHaveBeenCalledWith("Use the staging host", []);
    });
  });

  it("keeps the draft when queue admission fails after rendering available capacity", async () => {
    mockInput = "Keep my draft";
    mockMessageQueue = [];
    mockQueueMessage.mockReturnValueOnce(undefined);
    const { result, isSendingNowRef } = renderSummarySteer();
    await act(async () => {
      expect(
        await result.current.handleSubmit({ preventDefault: jest.fn() } as any),
      ).toBe(false);
    });
    expect(mockQueueMessage).toHaveBeenCalledWith("Keep my draft", []);
    expect(mockClearInput).not.toHaveBeenCalled();
    expect(mockClearUploadedFiles).not.toHaveBeenCalled();
    expect(isSendingNowRef.current).toBe(false);
    expect(result.current.hasPendingSummarySteer).toBe(false);
  });

  it.each([false, true])(
    "preserves deferred submission order unless Send now explicitly selects another message (override: %s)",
    async (override) => {
      mockMessageQueue = [];
      mockQueueMessage
        .mockImplementationOnce(() => {
          mockMessageQueue = [
            { id: "queued-1", text: "First", timestamp: 123 },
          ];
          return "queued-1";
        })
        .mockImplementationOnce(() => {
          mockMessageQueue = [
            ...mockMessageQueue,
            { id: "queued-2", text: "Second", timestamp: 124 },
          ];
          return "queued-2";
        });
      const { result, rerender } = renderSummarySteer();
      mockInput = "First";
      await act(async () => {
        await result.current.handleSubmit({ preventDefault: jest.fn() } as any);
      });
      mockInput = "Second";
      await act(async () => {
        await result.current.handleSubmit({ preventDefault: jest.fn() } as any);
      });
      rerender({
        isSummarizing: true,
        chatId: "chat-1",
        currentMessages: messages,
      });
      if (override) {
        await act(async () => result.current.handleSendNow("queued-2"));
      }
      expect(mockStop).not.toHaveBeenCalled();
      await act(async () => {
        rerender({
          isSummarizing: false,
          chatId: "chat-1",
          currentMessages: messages,
        });
      });
      expect(mockSendMessage).toHaveBeenCalledTimes(1);
      expect(mockSendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: override ? "Second" : "First" }),
        expect.any(Object),
      );
      expect(mockRemoveQueuedMessage).toHaveBeenCalledWith(
        override ? "queued-2" : "queued-1",
      );
    },
  );

  it("rejects an oversized deferred submission before clearing the draft or interrupting compaction", async () => {
    mockInput = "Too large";
    const validation = require("@/lib/utils/client-token-validation");
    const check = jest
      .spyOn(validation, "getInputTokenLimitStatus")
      .mockResolvedValueOnce({ exceedsLimit: true, tokenCount: 1_000_000 });
    try {
      const { result } = renderSummarySteer();
      await act(async () => {
        expect(
          await result.current.handleSubmit({
            preventDefault: jest.fn(),
          } as any),
        ).toBe(false);
      });
      expect(mockQueueMessage).not.toHaveBeenCalled();
      expect(mockClearInput).not.toHaveBeenCalled();
      expect(mockClearUploadedFiles).not.toHaveBeenCalled();
      expect(mockStop).not.toHaveBeenCalled();
    } finally {
      check.mockRestore();
    }
  });

  it("invalidates a submission stopped while token validation is pending", async () => {
    mockInput = "Stopped submission";
    let finishValidation!: (status: { exceedsLimit: false }) => void;
    const check = jest
      .spyOn(
        require("@/lib/utils/client-token-validation"),
        "getInputTokenLimitStatus",
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishValidation = resolve;
          }),
      );
    try {
      const { result, hasManuallyStoppedRef } = renderSummarySteer();
      let submitting!: Promise<boolean>;
      act(() => {
        submitting = result.current.handleSubmit({
          preventDefault: jest.fn(),
        } as any);
      });
      await act(async () => {
        await result.current.handleStop();
      });
      // A later action can clear the manual-stop boolean; it cannot revive
      // an older submission that was stopped during validation.
      hasManuallyStoppedRef.current = false;
      await act(async () => {
        finishValidation({ exceedsLimit: false });
        expect(await submitting).toBe(false);
      });
      expect(mockQueueMessage).not.toHaveBeenCalled();
      expect(mockClearInput).not.toHaveBeenCalled();
      expect(result.current.hasPendingSummarySteer).toBe(false);
    } finally {
      check.mockRestore();
    }
  });

  it.each([true, false])(
    "steers when summarization changes during validation (initially summarizing: %s)",
    async (initiallySummarizing) => {
      mockInput = "Submission during preparation";
      let finishValidation!: (status: { exceedsLimit: false }) => void;
      const check = jest
        .spyOn(
          require("@/lib/utils/client-token-validation"),
          "getInputTokenLimitStatus",
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishValidation = resolve;
            }),
        );
      mockQueueMessage.mockImplementationOnce(() => {
        mockMessageQueue = [
          { id: "queued-1", text: mockInput, timestamp: 123 },
        ];
        return "queued-1";
      });
      try {
        const { result, rerender } = renderSummarySteer(initiallySummarizing);
        let submitting!: Promise<boolean>;
        act(() => {
          submitting = result.current.handleSubmit({
            preventDefault: jest.fn(),
          } as any);
        });
        rerender({
          isSummarizing: !initiallySummarizing,
          chatId: "chat-1",
          currentMessages: messages,
        });
        await act(async () => {
          finishValidation({ exceedsLimit: false });
          expect(await submitting).toBe(true);
        });
        if (!initiallySummarizing) {
          expect(mockSendMessage).not.toHaveBeenCalled();
          await act(async () => {
            rerender({
              isSummarizing: false,
              chatId: "chat-1",
              currentMessages: messages,
            });
          });
        }
        expect(mockSendMessage).toHaveBeenCalledTimes(1);
        expect(mockSendMessage).toHaveBeenCalledWith(
          expect.objectContaining({ text: "Submission during preparation" }),
          expect.any(Object),
        );
      } finally {
        check.mockRestore();
      }
    },
  );

  it("honors Stop while a deferred Send now handoff is settling", async () => {
    let finishSave!: (value: null) => void;
    mockCancelStream.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSave = resolve;
        }),
    );
    const { result, rerender } = renderSummarySteer();
    rerender({
      isSummarizing: false,
      chatId: "chat-1",
      currentMessages: messages,
    });
    let steering!: Promise<void>;
    act(() => {
      steering = result.current.handleSendNow("queued-1");
    });
    await act(async () => {
      await result.current.handleStop();
    });
    await act(async () => {
      finishSave(null);
      await steering;
    });
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(mockRemoveQueuedMessage).not.toHaveBeenCalled();
  });

  it.each(["text", "attachments"])(
    "preserves newer %s while admitting the captured submission after validation",
    async (change) => {
      mockInput = "Original submission";
      let finishValidation!: (status: { exceedsLimit: false }) => void;
      const check = jest
        .spyOn(
          require("@/lib/utils/client-token-validation"),
          "getInputTokenLimitStatus",
        )
        .mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finishValidation = resolve;
            }),
        );
      try {
        const { result, rerender } = renderSummarySteer();
        let submitting!: Promise<boolean>;
        act(() => {
          submitting = result.current.handleSubmit({
            preventDefault: jest.fn(),
          } as any);
        });
        if (change === "text") mockInput = "New draft";
        else
          mockUploadedFiles = [
            {
              file: new File(["new"], "new.txt"),
              uploaded: true,
              fileId: "new-file",
            },
          ];
        rerender({
          isSummarizing: true,
          chatId: "chat-1",
          currentMessages: messages,
        });
        await act(async () => {
          finishValidation({ exceedsLimit: false });
          expect(await submitting).toBe(true);
        });
        expect(mockQueueMessage).toHaveBeenCalledWith(
          "Original submission",
          [],
        );
        expect(mockClearInput).not.toHaveBeenCalled();
        expect(mockClearUploadedFiles).not.toHaveBeenCalled();
      } finally {
        check.mockRestore();
      }
    },
  );

  it("preserves an oversized Ask attachment submitted during summarization", async () => {
    mockChatMode = "ask";
    mockUploadedFiles = [
      {
        file: new File(["fixture"], "fixture.txt"),
        fileId: "file-1",
        uploaded: true,
        tokens: 1_000_000,
      },
    ];
    const { result } = renderSummarySteer();
    await act(async () => {
      expect(
        await result.current.handleSubmit({ preventDefault: jest.fn() } as any),
      ).toBe(false);
    });
    expect(mockQueueMessage).not.toHaveBeenCalled();
    expect(mockClearUploadedFiles).not.toHaveBeenCalled();
    expect(mockStop).not.toHaveBeenCalled();
  });

  it("lets explicit Stop cancel summarization and discard the deferred steer", async () => {
    const { result, rerender } = renderSummarySteer();
    await act(async () => result.current.handleSendNow("queued-1"));
    await act(async () => {
      await result.current.handleStop();
    });
    expect(mockStop).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => {
      rerender({
        isSummarizing: false,
        chatId: "chat-1",
        currentMessages: messages,
      });
    });
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(mockRemoveQueuedMessage).not.toHaveBeenCalled();
  });

  it("does not send a removed deferred message", async () => {
    const { result, rerender, isSendingNowRef } = renderSummarySteer();
    await act(async () => result.current.handleSendNow("queued-1"));
    mockMessageQueue = [];
    await act(async () => {
      rerender({
        isSummarizing: false,
        chatId: "chat-1",
        currentMessages: messages,
      });
    });
    expect(isSendingNowRef.current).toBe(false);
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(mockStop).not.toHaveBeenCalled();
  });

  it("does not carry a deferred steer into another chat", async () => {
    const { result, rerender, isSendingNowRef } = renderSummarySteer();
    await act(async () => result.current.handleSendNow("queued-1"));
    await act(async () => {
      rerender({
        isSummarizing: false,
        chatId: "chat-2",
        currentMessages: messages,
      });
    });
    expect(isSendingNowRef.current).toBe(false);
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(mockStop).not.toHaveBeenCalled();
  });

  it.each(["agent", "ask"])(
    "keeps a rejected new %s task on the draft route",
    async (mode) => {
      window.history.replaceState({}, "", "/");
      mockInput = "Run a bounded request";
      mockChatMode = mode;
      let rejectAdmission!: (error: Error) => void;
      const admission = new Promise<void>((_resolve, reject) => {
        rejectAdmission = reject;
      });
      mockSendMessage.mockImplementationOnce(() => admission);
      const log = jest.spyOn(console, "error").mockImplementation(() => {});
      try {
        const { result } = renderHook(() =>
          useChatHandlers({
            chatId: "rejected-new-task",
            messages: [],
            sendMessage: mockSendMessage,
            stop: mockStop,
            regenerate: jest.fn(),
            setMessages: mockSetMessages,
            isExistingChat: false,
            status: "ready",
            isSendingNowRef: { current: false },
            hasManuallyStoppedRef: { current: false },
          }),
        );
        await act(async () => {
          await result.current.handleSubmit({
            preventDefault: jest.fn(),
          } as any);
        });
        expect(mockSendMessage).toHaveBeenCalledWith(
          expect.objectContaining({ text: mockInput }),
          expect.anything(),
        );
        expect(window.location.pathname).toBe("/");
        await act(async () => {
          rejectAdmission(new Error("Workspace recovery blocks admission"));
          await admission.catch(() => {});
        });
        // Reload must resolve the draft page, not an unsaved /c/<id> route.
        expect(window.location.pathname).toBe("/");
      } finally {
        log.mockRestore();
      }
    },
  );

  it("keeps a new local-upload turn mounted on the draft route until admission", async () => {
    window.history.replaceState({}, "", "/");
    mockInput = "Read these files";
    mockSandboxPreference = "desktop";
    mockUploadedFiles = ["txt", "pdf", "docx"].map((extension) => ({
      file: new File(["fixture"], `fixture.${extension}`),
      uploaded: true,
      storage: "local-desktop",
      localAttachmentId: extension,
      localPath: `/fixtures/file.${extension}`,
    }));
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "not-yet-persisted",
        messages: [],
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: false,
        status: "ready",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
      }),
    );
    await act(async () => {
      expect(
        await result.current.handleSubmit({ preventDefault: jest.fn() } as any),
      ).toBe(true);
    });
    expect(window.location.pathname).toBe("/");
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: mockInput,
        files: mockUploadedFiles.map((file) =>
          expect.objectContaining({ localPath: file.localPath }),
        ),
      }),
      expect.anything(),
    );
  });

  it("retries the latest queued message without native findLast or replacing an uncertain run", async () => {
    mockQueuedDeliveryStatus = "failed";
    const sendQueuedMessage = jest.fn(async () => {});
    const history = [
      { id: "older-user", role: "user", parts: [] },
      { id: "older-assistant", role: "assistant", parts: [] },
      { id: "queued-1", role: "user", parts: [] },
    ] as ChatMessage[];
    Object.defineProperty(history, "findLast", { value: undefined });
    Object.freeze(history);
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages: history,
        sendMessage: mockSendMessage,
        sendQueuedMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "error",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
        activeTriggerRunRef: { current: "uncertain-run" },
      }),
    );
    await act(() => result.current.handleRetry({ selectedModel: "auto" }));
    expect(sendQueuedMessage).toHaveBeenCalledWith(
      "queued-1",
      expect.objectContaining({ selectedModel: "auto" }),
    );
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(mockStop).not.toHaveBeenCalled();
    expect(mockDeleteLastAssistantMessage).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it.each([undefined, "failed"] as const)(
    "routes Ask Send Now by the selected item's delivery state: %s",
    async (deliveryStatus) => {
      mockChatMode = "ask";
      mockQueuedDeliveryStatus = deliveryStatus;
      const sendQueuedMessage = jest.fn(async () => {});
      const { result } = renderHook(() =>
        useChatHandlers({
          chatId: "chat-1",
          messages,
          sendMessage: mockSendMessage,
          sendQueuedMessage,
          stop: mockStop,
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: true,
          status: "ready",
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
        }),
      );
      await act(() => result.current.handleSendNow("queued-1"));
      if (deliveryStatus) {
        expect(sendQueuedMessage).toHaveBeenCalledWith(
          "queued-1",
          expect.any(Object),
        );
        expect(mockSendMessage).not.toHaveBeenCalled();
        expect(mockRemoveQueuedMessage).not.toHaveBeenCalled();
      } else {
        expect(sendQueuedMessage).not.toHaveBeenCalled();
        expect(mockSendMessage).toHaveBeenCalledWith(
          expect.objectContaining({ text: "Change direction" }),
          expect.objectContaining({
            body: expect.objectContaining({ mode: "ask" }),
          }),
        );
        expect(mockRemoveQueuedMessage).toHaveBeenCalledWith("queued-1");
      }
    },
  );

  it.each(["tool-run_terminal_cmd", "tool-file_write"])(
    "persists a stopped %s approval instead of resurrecting it on reload",
    async (type) => {
      const stoppedTool = {
        type,
        toolCallId: "pending-tool",
        state: "approval-requested",
        approval: { id: "approval-1" },
        input:
          type === "tool-file_write"
            ? { path: "/tmp/qa.txt", text: "qa" }
            : { command: "sleep 45" },
      };
      const { result } = renderHook(() =>
        useChatHandlers({
          chatId: "chat-1",
          messages: [
            { id: "run-pending", role: "assistant", parts: [stoppedTool] },
          ] as ChatMessage[],
          sendMessage: mockSendMessage,
          stop: mockStop,
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: true,
          status: "streaming",
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
          activeTriggerRunRef: { current: "run-pending" },
        }),
      );
      await act(async () => {
        await result.current.handleStop();
      });
      expect(mockSaveAssistantMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "run-pending",
          parts: [
            expect.objectContaining({
              toolCallId: "pending-tool",
              input: stoppedTool.input,
              state: "output-error",
              errorText: "Stopped by user before the tool completed.",
            }),
          ],
        }),
      );
    },
  );

  it("starts native cancellation without waiting for an offline server", async () => {
    let finishCancel!: (response: Response) => void;
    (globalThis.fetch as jest.Mock<typeof fetch>).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finishCancel = resolve;
        }),
    );
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "streaming",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
        activeTriggerRunRef: { current: "run-offline" },
      }),
    );
    let stopped!: Promise<boolean>;
    act(() => {
      stopped = result.current.handleStop();
    });
    expect(mockCancelDesktopRunLocally).toHaveBeenCalledWith(
      "chat-1",
      "run-offline",
    );
    await act(async () => {
      await waitFor(() => expect(finishCancel).toBeDefined());
      finishCancel({
        ok: true,
        json: async () => ({ canceled: true }),
      } as Response);
      await stopped;
    });
  });

  it("delivers Stop after leaving the chat without targeting a replacement run", async () => {
    jest.useFakeTimers();
    try {
      const fetchMock = jest.mocked(fetch);
      fetchMock.mockRejectedValueOnce(new TypeError("offline"));
      fetchMock.mockResolvedValueOnce({ ok: true, status: 200 } as Response);
      const activeTriggerRunRef = { current: "run-offline-navigation" };
      const { result, unmount } = renderHook(() =>
        useChatHandlers({
          chatId: "chat-navigation",
          messages,
          sendMessage: mockSendMessage,
          stop: mockStop,
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: true,
          status: "streaming",
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
          activeTriggerRunRef,
        }),
      );
      let stopped!: Promise<boolean>;
      act(() => {
        stopped = result.current.handleStop();
      });
      expect(mockCancelDesktopRunLocally).toHaveBeenCalledWith(
        "chat-navigation",
        "run-offline-navigation",
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      activeTriggerRunRef.current = "run-replacement";
      unmount();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000);
        expect(await stopped).toBe(true);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      for (const [, init] of fetchMock.mock.calls) {
        expect(JSON.parse(init!.body as string)).toEqual({
          chatId: "chat-navigation",
          expectedTriggerRunId: "run-offline-navigation",
        });
      }
    } finally {
      jest.useRealTimers();
    }
  });

  it("waits for a pending start and cancels its exact run after an early Stop", async () => {
    let finishStart!: (response: Response) => void;
    const controller = new AbortController();
    const activeTriggerRunRef = { current: "run-previous" };
    const fetchMock = globalThis.fetch as jest.Mock<typeof fetch>;
    fetchMock.mockImplementationOnce(
      (_url, init) =>
        new Promise<Response>((resolve, reject) => {
          finishStart = resolve;
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        }),
    );
    const onRunStarted = jest.fn();
    const stream = fetchAgentLongStream(
      {
        method: "POST",
        body: JSON.stringify({ chatId: "chat-1" }),
        signal: controller.signal,
      },
      onRunStarted,
    ).catch((error: Error) => error);
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: () => controller.abort(),
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "submitted",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
        activeTriggerRunRef,
      }),
    );
    let stopped!: Promise<boolean>;
    act(() => {
      stopped = result.current.handleStop();
    });
    // The old no-active-run response must not be mistaken for stopping a start
    // that has not returned its handle yet.
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mockCancelDesktopRunLocally).not.toHaveBeenCalled();
    expect(mockCaptureCancellationEvent).not.toHaveBeenCalled();
    activeTriggerRunRef.current = "run-replacement";
    await act(async () => {
      finishStart({
        ok: true,
        json: async () => ({
          runId: "run-starting",
          chatId: "chat-1",
          publicAccessToken: "synthetic",
        }),
      } as Response);
      expect(await stopped).toBe(true);
    });
    expect(mockCaptureCancellationEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "agent_run_cancellation_requested",
        properties: expect.objectContaining({
          action: "stop",
          triggerRunId: "run-starting",
        }),
      }),
    );
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/agent/cancel",
      expect.objectContaining({
        body: JSON.stringify({
          chatId: "chat-1",
          expectedTriggerRunId: "run-starting",
        }),
      }),
    );
    expect(mockCancelDesktopRunLocally).toHaveBeenCalledWith(
      "chat-1",
      "run-starting",
    );
    expect(await stream).toMatchObject({ name: "AbortError" });
    expect(onRunStarted).not.toHaveBeenCalled();
  });

  it.each(["run-previous", null])(
    "handles failed starts without broad cancellation (captured run: %s)",
    async (capturedRun) => {
      let failStart!: (error: Error) => void;
      jest.mocked(fetch).mockImplementationOnce(
        () =>
          new Promise<Response>((_, reject) => {
            failStart = reject;
          }),
      );
      const controller = new AbortController();
      const stream = fetchAgentLongStream({
        method: "POST",
        body: JSON.stringify({ chatId: "chat-1" }),
        signal: controller.signal,
      }).catch((error: Error) => error);
      const activeTriggerRunRef = { current: capturedRun };
      const { result } = renderHook(() =>
        useChatHandlers({
          chatId: "chat-1",
          messages,
          sendMessage: mockSendMessage,
          stop: () => controller.abort(),
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: true,
          status: "submitted",
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
          activeTriggerRunRef,
        }),
      );
      let stopped!: Promise<boolean>;
      act(() => {
        stopped = result.current.handleStop();
      });
      activeTriggerRunRef.current = "run-replacement";
      await act(async () => {
        failStart(new Error("Synthetic lost start response"));
        expect(await stopped).toBe(false);
      });
      if (capturedRun) {
        expect(fetch).toHaveBeenLastCalledWith(
          "/api/agent/cancel",
          expect.objectContaining({
            body: JSON.stringify({
              chatId: "chat-1",
              expectedTriggerRunId: capturedRun,
            }),
          }),
        );
      } else {
        expect(fetch).toHaveBeenCalledTimes(1);
      }
      expect(await stream).toMatchObject({
        message: "Synthetic lost start response",
      });
      expect(mockSendMessage).not.toHaveBeenCalled();
    },
  );

  it("does not broadly cancel a chat when Stop has no captured run or pending start", async () => {
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "submitted",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
        activeTriggerRunRef: { current: undefined },
      }),
    );
    await act(async () => {
      await result.current.handleStop();
    });
    expect(mockStop).toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(mockCaptureCancellationEvent).not.toHaveBeenCalled();
  });

  it("retains the starting run while Send now waits for todo persistence", async () => {
    let finishStart!: (response: Response) => void;
    let finishSave!: (value: null) => void;
    mockCancelStream.mockImplementationOnce(
      () =>
        new Promise<null>((resolve) => {
          finishSave = resolve;
        }),
    );
    const controller = new AbortController();
    jest.mocked(fetch).mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          finishStart = resolve;
        }),
    );
    const stream = fetchAgentLongStream({
      method: "POST",
      body: JSON.stringify({ chatId: "chat-1" }),
      signal: controller.signal,
    }).catch((error: Error) => error);
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: () => controller.abort(),
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "submitted",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
        activeTriggerRunRef: { current: "run-previous" },
      }),
    );
    let steering!: Promise<void>;
    act(() => {
      steering = result.current.handleSendNow("queued-1");
    });
    await act(async () => {
      finishStart({
        ok: true,
        json: async () => ({
          runId: "run-starting",
          publicAccessToken: "synthetic",
        }),
      } as Response);
      await stream;
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(mockSendMessage).not.toHaveBeenCalled();
    // Saving the old stream is still offline, but the new run is now known.
    expect(mockCancelDesktopRunLocally).toHaveBeenCalledWith(
      "chat-1",
      "run-starting",
    );
    await act(async () => {
      finishSave(null);
      await steering;
    });
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/agent/cancel",
      expect.objectContaining({
        body: JSON.stringify({
          chatId: "chat-1",
          expectedTriggerRunId: "run-starting",
        }),
      }),
    );
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
  });

  it.each(["handleRegenerate", "handleEditMessage"] as const)(
    "%s rechecks a disconnect while stopping before mutating the task",
    async (method) => {
      let finishStop!: (value: null) => void;
      mockCancelStream.mockImplementationOnce(
        () =>
          new Promise<null>((resolve) => {
            finishStop = resolve;
          }),
      );
      const regenerate = jest.fn();
      const { result, rerender } = renderHook(
        (sendDisabledReason: string | undefined) =>
          useChatHandlers({
            chatId: "chat-1",
            messages,
            sendMessage: mockSendMessage,
            stop: mockStop,
            regenerate,
            setMessages: mockSetMessages,
            isExistingChat: true,
            status: "streaming",
            isSendingNowRef: { current: false },
            hasManuallyStoppedRef: { current: false },
            activeTriggerRunRef: { current: "run-1" },
            sendDisabledReason,
          }),
        { initialProps: undefined as string | undefined },
      );
      let action!: Promise<void>;
      act(() => {
        action =
          method === "handleEditMessage"
            ? result.current.handleEditMessage("user-1", "updated task")
            : result.current[method]();
      });
      rerender("Reconnect your computer");
      if (method === "handleEditMessage") {
        await act(async () => {
          finishStop(null);
          await expect(action).rejects.toMatchObject({
            name: "SendDisabledEditError",
            message: "Reconnect your computer",
          });
        });
      } else {
        await act(async () => {
          finishStop(null);
          await action;
        });
      }
      expect(mockSetTodos).not.toHaveBeenCalled();
      expect(mockSetMessages).not.toHaveBeenCalled();
      expect(mockDeleteLastAssistantMessage).not.toHaveBeenCalled();
      expect(mockRegenerateWithNewContent).not.toHaveBeenCalled();
      expect(regenerate).not.toHaveBeenCalled();
    },
  );

  it("rejects handleEditMessage with SendDisabledEditError before stopping when sending is disabled", async () => {
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "ready",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
        sendDisabledReason: "Reconnect your computer",
      }),
    );

    await expect(
      result.current.handleEditMessage("user-1", "preserved draft edit"),
    ).rejects.toMatchObject({
      name: "SendDisabledEditError",
      message: "Reconnect your computer",
    });

    expect(mockCancelStream).not.toHaveBeenCalled();
    expect(mockRegenerateWithNewContent).not.toHaveBeenCalled();
    expect(mockSetMessages).not.toHaveBeenCalled();
  });

  it("preserves the draft and queue when a computer is disconnected", async () => {
    mockInput = "continue";
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "ready",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
        sendDisabledReason: "Reconnect your computer",
      }),
    );
    await act(async () => {
      expect(
        await result.current.handleSubmit({ preventDefault: jest.fn() } as any),
      ).toBe(false);
      await result.current.handleSendNow("queued-1");
    });
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(mockClearInput).not.toHaveBeenCalled();
    expect(mockClearUploadedFiles).not.toHaveBeenCalled();
    expect(mockRemoveQueuedMessage).not.toHaveBeenCalled();
    expect(mockCancelStream).not.toHaveBeenCalled();
  });

  it.each(["send_now", "stop_and_send"])(
    "tracks %s while preserving the todo handoff",
    async (action) => {
      if (action === "stop_and_send") {
        mockQueueBehavior = "stop-and-send";
        mockInput = "Change direction";
      }
      const { result } = renderHook(() =>
        useChatHandlers({
          chatId: "chat-1",
          messages,
          sendMessage: mockSendMessage,
          stop: mockStop,
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: true,
          status: "streaming",
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
          activeTriggerRunRef: { current: "run-1" },
        }),
      );

      await act(async () => {
        if (action === "send_now")
          await result.current.handleSendNow("queued-1");
        else
          await result.current.handleSubmit({
            preventDefault: jest.fn(),
          } as any);
      });

      expect(mockCancelStream).toHaveBeenCalledWith({
        chatId: "chat-1",
        skipSave: undefined,
        todos,
      });
      expect(globalThis.fetch).toHaveBeenCalledWith(
        "/api/agent/cancel",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            chatId: "chat-1",
            expectedTriggerRunId: "run-1",
          }),
        }),
      );
      expect(mockCancelStream.mock.invocationCallOrder[0]).toBeLessThan(
        (globalThis.fetch as jest.Mock).mock.invocationCallOrder[0],
      );
      expect(
        (globalThis.fetch as jest.Mock).mock.invocationCallOrder[0],
      ).toBeLessThan(mockSendMessage.mock.invocationCallOrder[0]);
      if (action === "send_now")
        expect(mockRemoveQueuedMessage).toHaveBeenCalledWith("queued-1");
      expect(mockCaptureCancellationEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "agent_run_cancellation_settled",
          properties: expect.objectContaining({
            action,
            reason: "steer",
            triggerRunId: "run-1",
            outcome: "accepted",
          }),
        }),
      );
      expect(mockSendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: "Change direction" }),
        expect.objectContaining({
          body: expect.not.objectContaining({ todos: expect.anything() }),
        }),
      );
    },
  );

  it("preserves persisted progress and todos when retrying an Agent task", async () => {
    const regenerate = jest.fn();
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate,
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "ready",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
      }),
    );

    await act(async () => {
      await result.current.handleRetry();
    });

    expect(mockDeleteLastAssistantMessage).not.toHaveBeenCalled();
    expect(mockSetMessages).not.toHaveBeenCalled();
    expect(mockSetTodos).not.toHaveBeenCalled();
    expect(regenerate).not.toHaveBeenCalled();
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { isAutoContinue: true } }),
      expect.objectContaining({
        body: expect.objectContaining({ isAutoContinue: true }),
      }),
    );
    expect(mockSendMessage.mock.calls[0][1].body).not.toHaveProperty("todos");
  });

  it("queues a manual message while an automatic continuation is submitted", async () => {
    mockInput = "Use the latest result";
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "submitted",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
        activeTriggerRunRef: { current: "run-1" },
      }),
    );

    await act(async () => {
      await result.current.handleSubmit({
        preventDefault: jest.fn(),
      } as unknown as React.FormEvent);
    });

    expect(mockQueueMessage).toHaveBeenCalledWith("Use the latest result", []);
    expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledWith(
      "chat_user_submission",
      {
        definition_version: 1,
        mode: "agent",
        subscription_tier: "pro",
        queued: true,
        follow_up_id: "queued-1",
      },
    );
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it("does not send or clear the composer when connectivity drops before submission", async () => {
    mockInput = "Keep this unsent draft";
    Object.defineProperty(navigator, "onLine", {
      configurable: true,
      value: false,
    });
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "ready",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
      }),
    );

    let accepted: boolean | undefined;
    await act(async () => {
      accepted = await result.current.handleSubmit({
        preventDefault: jest.fn(),
      } as unknown as React.FormEvent);
    });

    expect(accepted).toBe(false);
    expect(mockCaptureAuthenticatedEvent).not.toHaveBeenCalledWith(
      "chat_user_submission",
      expect.anything(),
    );
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(mockClearInput).not.toHaveBeenCalled();
    expect(mockClearUploadedFiles).not.toHaveBeenCalled();
  });

  it("sends a queued message after the stream has already stopped", async () => {
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "ready",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: true },
        activeTriggerRunRef: { current: undefined },
        resetAutoContinueCount: mockResetAutoContinueCount,
      }),
    );

    await act(async () => {
      await result.current.handleSendNow("queued-1");
    });

    expect(mockCancelStream).not.toHaveBeenCalled();
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(mockResetAutoContinueCount).toHaveBeenCalledTimes(1);
    expect(mockRemoveQueuedMessage).toHaveBeenCalledWith("queued-1");
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Change direction" }),
      expect.any(Object),
    );
  });

  it.each(["before stop", "during stop", "during goal lookup"] as const)(
    "keeps an edit unsent when session loading starts %s",
    async (when) => {
      const goal = when === "during goal lookup";
      if (goal) {
        jest.mocked(globalThis.fetch).mockResolvedValueOnce({
          ok: true,
          json: async () => ({ enabled: true, goal: { generation: 4 } }),
        } as Response);
      }
      let finishStop!: (value: null) => void;
      if (when === "during stop") {
        mockCancelStream.mockImplementationOnce(
          () =>
            new Promise<null>((resolve) => {
              finishStop = resolve;
            }),
        );
      }
      const regenerate = jest.fn();
      const { result, rerender } = renderHook(
        (isLoading: boolean) =>
          useChatHandlers({
            chatId: "chat-1",
            messages: goal
              ? messages.map((m) =>
                  m.id === "user-1"
                    ? { ...m, metadata: { goal: { sent: true } } }
                    : m,
                )
              : messages,
            goalGeneration: goal ? 4 : undefined,
            goalState: goal ? "paused" : undefined,
            sendMessage: mockSendMessage,
            stop: mockStop,
            regenerate,
            setMessages: mockSetMessages,
            isExistingChat: true,
            status: goal ? "ready" : "streaming",
            isSendingNowRef: { current: false },
            hasManuallyStoppedRef: { current: false },
            activeTriggerRunRef: { current: goal ? undefined : "run-1" },
            convexClientAuth: { isLoading, isAuthenticated: !isLoading },
          }),
        { initialProps: false },
      );
      const edit = result.current.handleEditMessage;
      if (when === "before stop") rerender(true);
      let pending!: Promise<void>;
      act(() => {
        pending = edit("user-1", "revised");
      });
      if (when !== "before stop") rerender(true);
      await act(async () => {
        if (when === "during stop") finishStop(null);
        await expect(pending).rejects.toMatchObject({
          name: "EditSessionLoadingError",
          message:
            "Your session is still loading. Please try again in a moment.",
        });
      });
      if (when === "before stop") {
        expect(mockCancelStream).not.toHaveBeenCalled();
        expect(mockStop).not.toHaveBeenCalled();
      }
      rerender(false);
      expect(mockRegenerateWithNewContent).not.toHaveBeenCalled();
      expect(mockSetMessages).not.toHaveBeenCalled();
      expect(mockSetTodos).not.toHaveBeenCalled();
      expect(regenerate).not.toHaveBeenCalled();
    },
  );

  it("persists and applies cleaned todos when editing a stopped response", async () => {
    const regenerate = jest.fn();
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate,
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "ready",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: true },
        activeTriggerRunRef: { current: undefined },
        resetAutoContinueCount: mockResetAutoContinueCount,
      }),
    );

    await act(async () => {
      await result.current.handleEditMessage("user-1", "Edited task");
    });

    expect(mockRegenerateWithNewContent).toHaveBeenCalledWith({
      messageId: "user-1",
      newContent: "Edited task",
      fileIds: undefined,
      todos: [],
    });
    expect(mockResetAutoContinueCount).toHaveBeenCalledTimes(1);
    expect(mockSetTodos).toHaveBeenCalledWith([]);
    expect(regenerate).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          regenerate: true,
        }),
      }),
    );
    expect(regenerate.mock.calls[0][0].body).not.toHaveProperty("todos");
  });

  it.each(["achieved", "paused", "settling", "cleared", "stale"])(
    "reruns an edited goal with its saved settings and fresh generation (%s)",
    async (state) => {
      const mockRegenerate = jest.fn();
      mockMessageQueue = [];
      const saved = {
        generation: state === "stale" ? 5 : 4,
        state,
        sandboxPreference: "e2b",
        permissionMode: "ask_approval",
        selectedModel: "auto",
      };
      jest.mocked(globalThis.fetch).mockResolvedValue({
        ok: true,
        json: async () => ({
          enabled: true,
          goal: state === "cleared" ? null : saved,
        }),
      } as Response);
      if (state === "settling") {
        jest.mocked(globalThis.fetch).mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            enabled: true,
            goal: { ...saved, activeRunId: "old-run" },
          }),
        } as Response);
      }
      mockRegenerateWithNewContent.mockResolvedValueOnce({ goalGeneration: 6 });
      const { result } = renderHook(() =>
        useChatHandlers({
          chatId: "chat-1",
          messages: messages.map((m) =>
            m.id === "user-1"
              ? { ...m, metadata: { goal: { sent: true } } }
              : m,
          ),
          sendMessage: mockSendMessage,
          regenerate: mockRegenerate,
          stop: mockStop,
          setMessages: mockSetMessages,
          isExistingChat: true,
          status: "ready",
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
          goalState: state,
          goalGeneration: 4,
        }),
      );
      if (state === "cleared" || state === "stale") {
        await act(async () => {
          await expect(
            result.current.handleEditMessage("user-1", "Updated goal"),
          ).rejects.toThrow();
        });
        expect(mockRegenerateWithNewContent).not.toHaveBeenCalled();
        expect(mockRegenerate).not.toHaveBeenCalled();
      } else {
        await act(async () => {
          await result.current.handleEditMessage("user-1", "Updated goal");
        });
        expect(mockRegenerateWithNewContent).toHaveBeenCalledWith(
          expect.objectContaining({
            newContent: "Updated goal",
            goalGeneration: 4,
          }),
        );
        expect(mockRegenerate).toHaveBeenCalledWith({
          body: expect.objectContaining({
            regenerate: true,
            goal: { action: "resume", expectedGeneration: 6 },
            agentPermissionMode: "ask_approval",
            selectedModel: "auto",
          }),
        });
      }
      mockRegenerateWithNewContent.mockReset();
    },
  );

  it("resets the continuation count before a manual continue", async () => {
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "ready",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: true },
        activeTriggerRunRef: { current: undefined },
        resetAutoContinueCount: mockResetAutoContinueCount,
      }),
    );

    await act(async () => {
      await result.current.handleContinue();
    });

    expect(mockResetAutoContinueCount).toHaveBeenCalledTimes(1);
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ metadata: { isAutoContinue: true } }),
      expect.objectContaining({
        body: expect.not.objectContaining({
          isAutomaticContinuation: true,
        }),
      }),
    );
  });

  it.each(["stop", "send_now", "stop_and_send"])(
    "cancels through %s without replacing stored todos with a malformed snapshot",
    async (action) => {
      mockCurrentTodos = [
        ...Array.from({ length: 20 }, (_, index) => ({
          id: `todo-${index}`,
          content: "Synthetic task",
          status: "pending",
        })),
        { id: "incomplete-todo", status: "in_progress" },
      ];
      mockCancelStream.mockImplementationOnce(async (...args: unknown[]) => {
        if (Object.hasOwn(args[0] as object, "todos")) {
          throw new Error("Synthetic invalid optional todo snapshot");
        }
        return null;
      });
      if (action === "stop_and_send") {
        mockQueueBehavior = "stop-and-send";
        mockInput = "Change direction";
      }
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const { result } = renderHook(() =>
        useChatHandlers({
          chatId: "chat-1",
          messages,
          sendMessage: mockSendMessage,
          stop: mockStop,
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: true,
          status: "streaming",
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
          activeTriggerRunRef: { current: "run-1" },
        }),
      );
      try {
        await act(async () => {
          if (action === "stop") await result.current.handleStop();
          else if (action === "send_now")
            await result.current.handleSendNow("queued-1");
          else
            await result.current.handleSubmit({
              preventDefault: jest.fn(),
            } as any);
        });
      } finally {
        errorSpy.mockRestore();
      }
      expect(mockCancelStream).toHaveBeenCalledWith({
        chatId: "chat-1",
        skipSave: undefined,
      });
      expect(globalThis.fetch).toHaveBeenCalledWith(
        "/api/agent/cancel",
        expect.objectContaining({ method: "POST" }),
      );
      if (action !== "stop") {
        expect(mockSendMessage).toHaveBeenCalledTimes(1);
        expect(mockCancelStream.mock.invocationCallOrder[0]).toBeLessThan(
          (globalThis.fetch as jest.Mock).mock.invocationCallOrder[0],
        );
      }
      if (action === "send_now")
        expect(mockRemoveQueuedMessage).toHaveBeenCalledWith("queued-1");
    },
  );

  it.each([
    ["after leaving for another task", "chat-2", false, 1],
    ["after leaving, also when the run could not stop", "chat-2", true, 1],
    ["never in the same task", "chat-1", false, 0],
    ["only as a stop error in the same task", "chat-1", true, 0],
  ])(
    "says a stop-and-send was not sent %s",
    async (_name, nextChatId, stopFails, notices) => {
      const infoToast = jest.spyOn(toast, "info").mockReturnValue(0);
      const errorToast = jest.spyOn(toast, "error").mockReturnValue(0);
      const consoleError = jest.spyOn(console, "error").mockImplementation();
      const sends = notices || stopFails ? 0 : 1;
      mockQueueBehavior = "stop-and-send";
      mockInput = "Change direction";
      let finishStop!: () => void;
      mockCancelStream.mockImplementationOnce(
        () =>
          new Promise<null>((resolve, reject) => {
            finishStop = () =>
              stopFails ? reject(new Error("offline")) : resolve(null);
          }),
      );
      const { result, rerender } = renderHook(
        ({ chatId }) =>
          useChatHandlers({
            chatId,
            messages,
            sendMessage: mockSendMessage,
            stop: mockStop,
            regenerate: jest.fn(),
            setMessages: mockSetMessages,
            isExistingChat: true,
            status: "streaming",
            isSendingNowRef: { current: false },
            hasManuallyStoppedRef: { current: false },
            activeTriggerRunRef: { current: "run-1" },
          }),
        { initialProps: { chatId: "chat-1" } },
      );
      let submission!: Promise<boolean>;
      act(() => {
        submission = result.current.handleSubmit({
          preventDefault: jest.fn(),
        } as any);
      });
      await waitFor(() => expect(mockCancelStream).toHaveBeenCalled());
      rerender({ chatId: nextChatId });
      await act(async () => {
        finishStop();
        expect(await submission).toBe(sends === 1);
      });

      expect(mockSendMessage).toHaveBeenCalledTimes(sends);
      expect(infoToast).toHaveBeenCalledTimes(notices);
      if (notices)
        expect(infoToast).toHaveBeenCalledWith("Your message was not sent", {
          description:
            "You left the task before it could be sent. Your draft is saved there.",
        });
      expect(errorToast).toHaveBeenCalledTimes(stopFails && !notices ? 1 : 0);
      infoToast.mockRestore();
      errorToast.mockRestore();
      consoleError.mockRestore();
    },
  );

  it("keeps the queued message when the todo snapshot cannot be persisted", async () => {
    mockCancelStream.mockRejectedValueOnce(new Error("write failed"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "streaming",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
        activeTriggerRunRef: { current: "run-1" },
      }),
    );

    try {
      await act(async () => {
        await result.current.handleSendNow("queued-1");
      });
    } finally {
      errorSpy.mockRestore();
    }

    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(mockRemoveQueuedMessage).not.toHaveBeenCalled();
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it("keeps the queued message and reconnects when cancellation is stale", async () => {
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: jest.fn(async () => {
        return {
          ok: false,
          status: 409,
          json: jest.fn(async () => ({
            canceled: false,
            reason: "stale_run",
            activeTriggerRunId: "run-2",
          })),
        } as unknown as Response;
      }),
    });
    const activeTriggerRunRef = { current: "run-1" };
    const hasManuallyStoppedRef = { current: false };
    const resumeActiveRun = jest.fn(async () => undefined);
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "streaming",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef,
        activeTriggerRunRef,
        resumeActiveRun,
      }),
    );

    await act(async () => {
      await result.current.handleSendNow("queued-1");
    });

    expect(mockCaptureCancellationEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "agent_run_cancellation_settled",
        properties: expect.objectContaining({
          action: "send_now",
          triggerRunId: "run-1",
          outcome: "stale_run",
        }),
      }),
    );
    expect(activeTriggerRunRef.current).toBe("run-2");
    expect(hasManuallyStoppedRef.current).toBe(false);
    expect(resumeActiveRun).toHaveBeenCalledTimes(1);
    expect(mockRemoveQueuedMessage).not.toHaveBeenCalled();
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it("does not clean local state or regenerate when the server rejects a stale edit", async () => {
    mockRegenerateWithNewContent.mockRejectedValueOnce({
      data: {
        code: "MESSAGE_NOT_EDITABLE",
        message: "Only the latest user message can be edited",
      },
    });
    const regenerate = jest.fn();
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate,
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "ready",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
        activeTriggerRunRef: { current: undefined },
      }),
    );

    await act(async () => {
      await result.current.handleEditMessage("user-1", "Edited task");
    });

    expect(mockRegenerateWithNewContent).toHaveBeenCalledTimes(1);
    expect(mockSetTodos).not.toHaveBeenCalled();
    expect(mockSetMessages).not.toHaveBeenCalled();
    expect(regenerate).not.toHaveBeenCalled();
  });

  it("does not clean local state or regenerate when the persisted edit fails", async () => {
    mockRegenerateWithNewContent.mockRejectedValueOnce(
      new Error("write failed"),
    );
    const regenerate = jest.fn();
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate,
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "ready",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
        activeTriggerRunRef: { current: undefined },
      }),
    );

    await act(async () => {
      await expect(
        result.current.handleEditMessage("user-1", "Edited task"),
      ).rejects.toThrow("write failed");
    });

    expect(mockSetTodos).not.toHaveBeenCalled();
    expect(mockSetMessages).not.toHaveBeenCalled();
    expect(regenerate).not.toHaveBeenCalled();
  });

  it("pauses an unclaimed goal before queueing a valid user message", async () => {
    mockInput = "Please check this first";
    mockMessageQueue = [];
    jest.mocked(global.fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ goal: { generation: 4 }, state: "paused" }),
    } as Response);
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "streaming",
        goalState: "queued",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
      }),
    );
    await act(async () => {
      expect(
        await result.current.handleSubmit({
          preventDefault: jest.fn(),
        } as unknown as React.FormEvent),
      ).toBe(true);
    });
    expect(global.fetch).toHaveBeenCalledWith(
      "/api/agent-goal",
      expect.objectContaining({
        body: JSON.stringify({
          chatId: "chat-1",
          action: "pause",
          generation: 4,
        }),
      }),
    );
    expect(mockQueueMessage).toHaveBeenCalledWith(mockInput, []);
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it.each(["ready", "streaming"] as const)(
    "does not pause a goal when an oversized message is rejected while %s",
    async (status) => {
      mockInput = "Oversized message";
      mockMessageQueue = [];
      const validation = await import("@/lib/utils/client-token-validation");
      jest
        .mocked(validation.getInputTokenLimitStatus)
        .mockResolvedValueOnce({ exceedsLimit: true, tokenCount: 999999 });
      const { result } = renderHook(() =>
        useChatHandlers({
          chatId: "chat-1",
          messages,
          sendMessage: mockSendMessage,
          stop: mockStop,
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: true,
          status,
          goalState: "running",
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
        }),
      );
      await act(async () => {
        expect(
          await result.current.handleSubmit({
            preventDefault: jest.fn(),
          } as unknown as React.FormEvent),
        ).toBe(false);
      });
      expect(global.fetch).not.toHaveBeenCalledWith(
        "/api/agent-goal",
        expect.anything(),
      );
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockClearInput).not.toHaveBeenCalled();
    },
  );

  const renderGoalReply = (goalState: string) =>
    renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "ready",
        goalState,
        goalGeneration: 4,
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
      }),
    );
  const savedBlockedGoal = {
    objective: "Create the requested file",
    criteria: ["File contains the chosen text"],
    generation: 4,
    state: "needs_input",
    sandboxPreference: "e2b",
    permissionMode: "ask_approval",
    selectedModel: "auto",
  };
  it.each(["/goal resume", "Use blue"])(
    "retains text and attachments when goal admission rejects %s",
    async (text) => {
      mockInput = text;
      mockAgentPermissionMode = "ask_approval";
      mockMessageQueue = [];
      mockUploadedFiles = [
        {
          file: new File(["blue"], "note.txt", { type: "text/plain" }),
          fileId: "file-1",
          uploaded: true,
          url: "https://example.com/note.txt",
        },
      ];
      jest.mocked(global.fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ enabled: true, goal: savedBlockedGoal }),
      } as Response);
      mockSendMessage.mockRejectedValueOnce(
        new Error("Goal changed after it was read"),
      );
      const { result } = renderGoalReply("needs_input");
      await act(async () => {
        expect(
          await result.current.handleSubmit({
            preventDefault: jest.fn(),
          } as any),
        ).toBe(false);
      });
      expect(mockClearInput).not.toHaveBeenCalled();
      expect(mockClearUploadedFiles).not.toHaveBeenCalled();
      expect(mockSendMessage).toHaveBeenCalledTimes(1);
    },
  );
  it("clears an admitted goal draft when routing refreshes an empty attachment list", async () => {
    mockInput = "/goal Write the chosen word";
    mockMessageQueue = [];
    mockSendMessage.mockImplementationOnce(async () => {
      mockUploadedFiles = [];
    });
    const { result } = renderGoalReply("needs_input");
    await act(async () => {
      expect(
        await result.current.handleSubmit({ preventDefault: jest.fn() } as any),
      ).toBe(true);
    });
    expect(mockClearInput).toHaveBeenCalled();
    expect(mockClearUploadedFiles).toHaveBeenCalled();
  });
  it("fences explicit resume against edits after the saved goal is read", async () => {
    mockInput = "/goal resume";
    mockMessageQueue = [];
    jest.mocked(global.fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ enabled: true, goal: savedBlockedGoal }),
    } as Response);
    const { result } = renderGoalReply("needs_input");
    await act(async () => {
      await result.current.handleSubmit({ preventDefault: jest.fn() } as any);
    });
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        body: expect.objectContaining({
          goal: expect.objectContaining({
            action: "resume",
            expectedGeneration: 4,
          }),
        }),
      }),
    );
  });
  it("lets a Goal answer resume ahead of held queued work", async () => {
    mockInput = "Ordinary draft";
    mockAgentPermissionMode = "ask_approval";
    mockMessageQueue = [
      { id: "held-followup", text: "Later task", timestamp: Date.now() },
    ];
    jest.mocked(global.fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ enabled: true, goal: savedBlockedGoal }),
    } as Response);
    const { result } = renderGoalReply("needs_input");
    await act(async () => {
      expect(
        await result.current.handleSubmit(
          { preventDefault: jest.fn() } as any,
          "Beta",
          true,
        ),
      ).toBe(true);
    });
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Beta" }),
      expect.objectContaining({
        body: expect.objectContaining({
          goal: {
            action: "resume",
            expectedGeneration: 4,
            resumeOnReply: true,
          },
        }),
      }),
    );
    expect(mockMessageQueue).toHaveLength(1);
    expect(mockClearInput).not.toHaveBeenCalled();
  });

  it("explicitly resumes a blocked Goal without sending or deleting held work", async () => {
    mockInput = "/goal resume";
    mockMessageQueue = [
      { id: "held", text: "Later task", timestamp: Date.now() },
    ];
    jest.mocked(global.fetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        enabled: true,
        goal: { ...savedBlockedGoal, state: "blocked" },
      }),
    } as Response);
    const { result } = renderGoalReply("blocked");
    await act(async () => {
      expect(
        await result.current.handleSubmit({ preventDefault: jest.fn() } as any),
      ).toBe(true);
    });
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        body: expect.objectContaining({
          goal: { action: "resume", expectedGeneration: 4 },
        }),
      }),
    );
    expect(mockMessageQueue).toHaveLength(1);
    expect(mockRemoveQueuedMessage).not.toHaveBeenCalled();
  });

  it("treats a structured Goal answer as literal text even when it resembles a command", async () => {
    mockInput = "Unsent ordinary draft";
    mockAgentPermissionMode = "ask_approval";
    mockMessageQueue = [];
    jest.mocked(global.fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ enabled: true, goal: savedBlockedGoal }),
    } as Response);
    const { result } = renderGoalReply("needs_input");
    await act(async () => {
      expect(
        await result.current.handleSubmit(
          { preventDefault: jest.fn() } as any,
          "/goal clear",
          true,
        ),
      ).toBe(true);
    });
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: "/goal clear" }),
      expect.objectContaining({
        body: expect.objectContaining({
          goal: {
            action: "resume",
            expectedGeneration: 4,
            resumeOnReply: true,
          },
        }),
      }),
    );
    expect(mockClearInput).not.toHaveBeenCalled();
    expect(mockClearUploadedFiles).not.toHaveBeenCalled();
  });

  it.each(["needs_input", "blocked"])(
    "resumes a %s goal with the user's actual reply and original permissions",
    async (state) => {
      mockInput = "Use blue";
      mockAgentPermissionMode = "ask_approval";
      mockMessageQueue = [];
      jest.mocked(global.fetch).mockResolvedValue({
        ok: true,
        json: async () => ({
          enabled: true,
          goal: { ...savedBlockedGoal, state },
        }),
      } as Response);
      const { result } = renderGoalReply(state);
      await act(async () => {
        expect(
          await result.current.handleSubmit({
            preventDefault: jest.fn(),
          } as any),
        ).toBe(true);
      });
      expect(mockSendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: "Use blue" }),
        expect.objectContaining({
          body: expect.objectContaining({
            goal: {
              action: "resume",
              expectedGeneration: 4,
              resumeOnReply: true,
            },
            agentPermissionMode: "ask_approval",
            selectedModel: "auto",
            sandboxPreference: "e2b",
          }),
        }),
      );
      expect(mockClearInput).toHaveBeenCalled();
    },
  );
  it.each(["paused", "achieved", "canceled", "usage_exhausted", "failed"])(
    "keeps an ordinary reply separate from a %s goal",
    async (state) => {
      mockInput = "A separate question";
      mockMessageQueue = [];
      const { result } = renderGoalReply(state);
      await act(async () => {
        await result.current.handleSubmit({ preventDefault: jest.fn() } as any);
      });
      expect(mockSendMessage).toHaveBeenCalledWith(
        expect.objectContaining({ text: mockInput }),
        expect.objectContaining({
          body: expect.not.objectContaining({ goal: expect.anything() }),
        }),
      );
    },
  );
  it.each([
    { ...savedBlockedGoal, generation: 5 },
    { ...savedBlockedGoal, state: "paused" },
    { ...savedBlockedGoal, activeRunId: "another-run" },
    null,
  ])(
    "preserves a reply when the blocked goal changed before submission",
    async (goal) => {
      mockInput = "Use blue";
      mockAgentPermissionMode = "ask_approval";
      mockMessageQueue = [];
      jest.mocked(global.fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ enabled: true, goal }),
      } as Response);
      const { result } = renderGoalReply("needs_input");
      await act(async () => {
        expect(
          await result.current.handleSubmit({
            preventDefault: jest.fn(),
          } as any),
        ).toBe(false);
      });
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockClearInput).not.toHaveBeenCalled();
    },
  );
  describe("a prepared retest reminder", () => {
    const RETEST = "Retest this saved finding against the authorized target.";
    const sendReminder = async (result: {
      current: ReturnType<typeof useChatHandlers>;
    }) => {
      let sent: boolean | undefined;
      await act(async () => {
        sent = await result.current.handleSendRetestReminder(RETEST);
      });
      return sent;
    };
    // The task's admission-aware sender; the plain sender must stay unused.
    const mockAdmittedSend = jest.fn(
      async (..._args: unknown[]): Promise<void> => undefined,
    );
    const RETEST_WORDING = {
      busy: "Another request is starting in this task. Try again in a moment.",
      failed: "Nothing was sent. Try again.",
    };
    const renderReminder = (
      goalState: string,
      withAdmissionSender = true,
      agentComputerSendDisabledReason?: string,
      trackMode = false,
    ) =>
      renderHook(() => {
        const [mode, setMode] = useState(mockChatMode);
        if (trackMode) {
          mockChatMode = mode;
          mockSetChatMode.mockImplementation(setMode);
        }
        return useChatHandlers({
          chatId: "chat-1",
          messages,
          sendMessage: mockSendMessage,
          ...(withAdmissionSender && { sendAdmittedMessage: mockAdmittedSend }),
          agentComputerSendDisabledReason,
          stop: mockStop,
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: true,
          status: "ready",
          goalState,
          goalGeneration: 4,
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
        });
      });
    const sentEvents = () =>
      mockCaptureCancellationEvent.mock.calls.filter(
        ([call]: any) => call?.event === "finding_retest_reminder_sent",
      );
    /** The real card wired to the hook; resolves its Send button. */
    const renderCard = (result: {
      current: ReturnType<typeof useChatHandlers>;
    }) => {
      const { RetestReminderCard, RetestReminderSendContext } =
        require("@/app/components/RetestReminderCard") as typeof import("@/app/components/RetestReminderCard");
      // The card reads the experiment arm before it offers Send.
      jest.mocked(global.fetch).mockResolvedValue({
        ok: true,
        json: async () => ({
          enabled: true,
          chat_title: "Shop scan",
          retests: [],
          reminder_arm: "test",
        }),
      } as Response);
      render(
        <RetestReminderSendContext.Provider
          value={(request) => result.current.handleSendRetestReminder(request)}
        >
          <RetestReminderCard
            request={RETEST}
            findingId="finding-1"
            isLatest
            ready
          />
        </RetestReminderSendContext.Provider>,
      );
      return screen.findByRole("button", { name: "Send retest request" });
    };
    beforeEach(() => {
      mockAdmittedSend.mockReset();
      mockAdmittedSend.mockResolvedValue(undefined);
      mockMessageQueue = [];
      // A goal read would succeed: the reminder must not make one.
      jest.mocked(global.fetch).mockResolvedValue({
        ok: true,
        json: async () => ({ enabled: true, goal: savedBlockedGoal }),
      } as Response);
    });

    it.each(["needs_input", "blocked"])(
      "is sent as its own Agent turn and leaves a %s goal untouched",
      async (goalState) => {
        const { result } = renderReminder(goalState);

        expect(await sendReminder(result)).toBe(true);

        expect(mockAdmittedSend).toHaveBeenCalledTimes(1);
        expect(mockAdmittedSend).toHaveBeenCalledWith(
          expect.objectContaining({ text: RETEST }),
          expect.objectContaining({
            body: expect.not.objectContaining({ goal: expect.anything() }),
          }),
          "goal",
          RETEST_WORDING,
        );
        expect(mockAdmittedSend).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            body: expect.objectContaining({
              mode: "agent",
              retestReminder: true,
            }),
          }),
          "goal",
          RETEST_WORDING,
        );
        // The goal was neither read to resume nor paused, stopped or cleared.
        expect(global.fetch).not.toHaveBeenCalled();
        // Only the admission-aware sender is used, with retest wording.
        expect(mockSendMessage).not.toHaveBeenCalled();
        expect(mockAdmittedSend.mock.calls[0][3]).toEqual(RETEST_WORDING);
      },
    );

    it("is not read as a goal command", async () => {
      const { result } = renderReminder("needs_input");
      await act(async () => {
        await result.current.handleSendRetestReminder("/goal resume");
      });

      expect(global.fetch).not.toHaveBeenCalled();
      expect(mockAdmittedSend).toHaveBeenCalledWith(
        expect.objectContaining({ text: "/goal resume" }),
        expect.objectContaining({
          body: expect.not.objectContaining({ goal: expect.anything() }),
        }),
        "goal",
        RETEST_WORDING,
      );
    });

    it("leaves the reminder retryable while a queued send is being admitted", async () => {
      mockChatMode = "ask";
      mockMessageQueue = [
        {
          id: "queued-message",
          text: "Queued fixture",
          files: [],
          timestamp: 1,
          dispatching: true,
        },
      ];
      const { result } = renderReminder("needs_input");

      expect(await sendReminder(result)).toBe(false);
      expect(mockSetChatMode).not.toHaveBeenCalled();
      expect(mockAdmittedSend).not.toHaveBeenCalled();
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockClearInput).not.toHaveBeenCalled();
      expect(mockCaptureAuthenticatedEvent).not.toHaveBeenCalled();
    });

    it("switches the task to Agent mode and sends in Agent mode from Ask", async () => {
      mockChatMode = "ask";
      const { result } = renderReminder("needs_input");

      expect(await sendReminder(result)).toBe(true);

      expect(mockSetChatMode).toHaveBeenCalledWith("agent");
      expect(mockAdmittedSend).toHaveBeenCalledWith(
        expect.objectContaining({ text: RETEST }),
        expect.objectContaining({
          body: expect.objectContaining({
            mode: "agent",
            retestReminder: true,
          }),
        }),
        "goal",
        RETEST_WORDING,
      );
    });

    it.each(["refused", "uncertain", "mode changed"] as const)(
      "restores Ask only when it still owns the switch and admission was refused (%s)",
      async (outcome) => {
        mockChatMode = "ask";
        const { result } = renderReminder("needs_input", true, undefined, true);
        let reject!: (error: Error) => void;
        mockAdmittedSend.mockImplementationOnce(
          () => new Promise<void>((_, fail) => (reject = fail)),
        );
        let attempt!: Promise<unknown>;
        try {
          act(() => {
            attempt = result.current
              .handleSendRetestReminder(RETEST)
              .catch((error: unknown) => error);
          });
          await waitFor(() =>
            expect(mockAdmittedSend).toHaveBeenCalledTimes(1),
          );
          expect(mockChatMode).toBe("agent");
          if (outcome === "mode changed") {
            act(() => mockSetChatMode("ask"));
            act(() => mockSetChatMode("agent"));
          }
          const original = new Error("Reminder unavailable");
          await act(async () => {
            reject(
              outcome === "uncertain"
                ? new GoalSubmissionUnconfirmedError(undefined, "chat-1")
                : new RetestReminderRefusedError(original),
            );
            await attempt;
          });
          expect(mockChatMode).toBe(outcome === "refused" ? "ask" : "agent");
          if (outcome === "uncertain") {
            expect(await attempt).toMatchObject({
              message:
                "The request may have been sent. Check this task before sending again.",
            });
          } else {
            expect(await attempt).toBe(original);
          }
        } finally {
          mockSetChatMode.mockReset();
        }
      },
    );

    it.each([
      ["text", () => (mockInput = "My unsent draft")],
      [
        "an attachment",
        () =>
          (mockUploadedFiles = [
            {
              file: new File(["x"], "note.txt", { type: "text/plain" }),
              fileId: "file-1",
              uploaded: true,
              url: "https://example.com/note.txt",
            },
          ]),
      ],
    ])(
      "keeps an unsent draft with %s and sends nothing",
      async (_kind, draft) => {
        const info = jest.spyOn(toast, "info").mockImplementation(() => "");
        draft();
        const { result } = renderReminder("needs_input");

        expect(await sendReminder(result)).toBe(false);

        expect(mockAdmittedSend).not.toHaveBeenCalled();
        expect(mockClearInput).not.toHaveBeenCalled();
        expect(mockClearUploadedFiles).not.toHaveBeenCalled();
        expect(mockSetChatMode).not.toHaveBeenCalled();
        expect(info).toHaveBeenCalledWith(
          "Send or clear your draft first",
          expect.anything(),
        );
        info.mockRestore();
      },
    );

    it("waits for admission, and a refused send is not counted or cleared as sent", async () => {
      let admit!: () => void;
      mockAdmittedSend.mockImplementationOnce(
        () =>
          new Promise<undefined>((resolve) => {
            admit = () => resolve(undefined);
          }),
      );
      const { result } = renderReminder("needs_input");
      let settled: boolean | undefined;
      let pending!: Promise<void>;
      act(() => {
        pending = result.current
          .handleSendRetestReminder(RETEST)
          .then((sent) => {
            settled = sent;
          });
      });
      await waitFor(() => expect(mockAdmittedSend).toHaveBeenCalledTimes(1));
      // Not sent until the request is admitted.
      expect(settled).toBeUndefined();
      expect(mockCaptureAuthenticatedEvent).not.toHaveBeenCalled();
      await act(async () => {
        admit();
        await pending;
      });
      expect(settled).toBe(true);
      expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledWith(
        "chat_user_submission",
        expect.objectContaining({ mode: "agent", queued: false }),
      );

      // A refusal rejects with its reason instead of resolving true.
      mockCaptureAuthenticatedEvent.mockClear();
      mockClearInput.mockClear();
      mockAdmittedSend.mockRejectedValueOnce(new Error("Usage limit reached"));
      await act(async () => {
        await expect(
          result.current.handleSendRetestReminder(RETEST),
        ).rejects.toThrow("Usage limit reached");
      });
      expect(mockCaptureAuthenticatedEvent).not.toHaveBeenCalled();
      expect(mockClearInput).not.toHaveBeenCalled();

      // A server reason is passed on word for word, even one about goals:
      // nothing is rewritten by matching the message text.
      const reason = "Your plan has no goal runs left today.";
      mockAdmittedSend.mockRejectedValueOnce(new Error(reason));
      await act(async () => {
        await expect(
          result.current.handleSendRetestReminder(RETEST),
        ).rejects.toThrow(new Error(reason));
      });

      // An outcome the sender could not confirm is mapped by its type.
      mockAdmittedSend.mockRejectedValueOnce(
        new GoalSubmissionUnconfirmedError(undefined, "chat-1"),
      );
      await act(async () => {
        await expect(
          result.current.handleSendRetestReminder(RETEST),
        ).rejects.toThrow(
          new Error(
            "The request may have been sent. Check this task before sending again.",
          ),
        );
      });
    });

    it("shows a refused send on the card, records no send and lets the user retry", async () => {
      const error = jest.spyOn(toast, "error").mockImplementation(() => "");
      mockAdmittedSend.mockRejectedValueOnce(new Error("Usage limit reached"));
      const { result } = renderReminder("needs_input");
      const button = await renderCard(result);

      fireEvent.click(button);
      await waitFor(() =>
        expect(error).toHaveBeenCalledWith(
          "Could not send the retest request",
          { description: "Usage limit reached" },
        ),
      );
      await waitFor(() => expect(button).toBeEnabled());
      expect(sentEvents()).toHaveLength(0);

      // The same card can send once the request is accepted.
      fireEvent.click(button);
      await waitFor(() => expect(sentEvents()).toHaveLength(1));
      expect(mockAdmittedSend).toHaveBeenCalledTimes(2);
      error.mockRestore();
    });

    it("refuses without the admission-aware sender and leaves the card retryable", async () => {
      const error = jest.spyOn(toast, "error").mockImplementation(() => "");
      mockChatMode = "ask";
      const { result } = renderReminder("needs_input", false);
      const button = await renderCard(result);

      fireEvent.click(button);
      await waitFor(() =>
        expect(error).toHaveBeenCalledWith(
          "Could not send the retest request",
          {
            description:
              "This task cannot confirm a send right now. Nothing was sent.",
          },
        ),
      );
      // It fails closed: no fire-and-forget send, no mode switch, no event.
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockSetChatMode).not.toHaveBeenCalled();
      expect(sentEvents()).toHaveLength(0);
      await waitFor(() => expect(button).toBeEnabled());
      error.mockRestore();
    });

    it("keeps an Ask task in Ask and sends nothing when its computer cannot run Agent", async () => {
      const info = jest.spyOn(toast, "info").mockImplementation(() => "");
      mockChatMode = "ask";
      // Ask leaves the computer out of sendDisabledReason; Agent needs it.
      const reason = "Reconnect your computer or choose another environment";
      const { result } = renderReminder("needs_input", true, reason);

      expect(await sendReminder(result)).toBe(false);

      expect(info).toHaveBeenCalledWith(reason);
      expect(mockSetChatMode).not.toHaveBeenCalled();
      expect(mockAdmittedSend).not.toHaveBeenCalled();
      expect(mockSendMessage).not.toHaveBeenCalled();
      info.mockRestore();
    });

    it("does not switch an offline task to Agent mode or send", async () => {
      const info = jest.spyOn(toast, "info").mockImplementation(() => "");
      mockChatMode = "ask";
      Object.defineProperty(navigator, "onLine", {
        configurable: true,
        value: false,
      });
      const { result } = renderReminder("needs_input");

      expect(await sendReminder(result)).toBe(false);

      expect(mockSetChatMode).not.toHaveBeenCalled();
      expect(mockAdmittedSend).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledWith("You're offline", expect.anything());
      info.mockRestore();
    });

    it("does not answer a paused Agent with the retest request", async () => {
      const info = jest.spyOn(toast, "info").mockImplementation(() => "");
      const { result } = renderHook(() =>
        useChatHandlers({
          chatId: "chat-1",
          messages,
          sendMessage: mockSendMessage,
          stop: mockStop,
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: true,
          status: "ready",
          pendingUserWait: {
            runId: "run-1",
            toolCallId: "tool-1",
            status: "waiting",
            published: true,
          },
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
        }),
      );

      expect(await sendReminder(result)).toBe(false);

      expect(global.fetch).not.toHaveBeenCalled();
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledWith(
        "Answer the Agent first",
        expect.anything(),
      );
      info.mockRestore();
    });
  });

  it("does not resume a blocked Agent goal from Ask", async () => {
    mockChatMode = "ask";
    mockInput = "A separate question";
    mockMessageQueue = [];
    const { result } = renderGoalReply("needs_input");
    await act(async () => {
      await result.current.handleSubmit({ preventDefault: jest.fn() } as any);
    });
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: mockInput }),
      expect.objectContaining({
        body: expect.not.objectContaining({ goal: expect.anything() }),
      }),
    );
  });

  it("allows ordinary chat when goal access is disabled", async () => {
    mockInput = "A separate question";
    mockMessageQueue = [];
    jest.mocked(global.fetch).mockResolvedValue({
      ok: true,
      json: async () => ({ enabled: false, goal: savedBlockedGoal }),
    } as Response);
    const { result } = renderGoalReply("needs_input");
    await act(async () => {
      expect(
        await result.current.handleSubmit({ preventDefault: jest.fn() } as any),
      ).toBe(true);
    });
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: mockInput }),
      expect.objectContaining({
        body: expect.not.objectContaining({ goal: expect.anything() }),
      }),
    );
  });
  it.each([
    { permissionMode: "full_access", sandboxPreference: "e2b" },
    { permissionMode: "ask_approval", sandboxPreference: "desktop" },
  ])(
    "does not silently change permissions or machine when resuming from a reply",
    async (settings) => {
      mockInput = "Use blue";
      mockMessageQueue = [];
      mockAgentPermissionMode = "ask_approval";
      jest.mocked(global.fetch).mockResolvedValue({
        ok: true,
        json: async () => ({
          enabled: true,
          goal: { ...savedBlockedGoal, ...settings },
        }),
      } as Response);
      const { result } = renderGoalReply("needs_input");
      await act(async () => {
        expect(
          await result.current.handleSubmit({
            preventDefault: jest.fn(),
          } as any),
        ).toBe(false);
      });
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockClearInput).not.toHaveBeenCalled();
    },
  );

  it("keeps the draft when the saved objective exceeds the input budget", async () => {
    mockInput = "/goal resume";
    mockMessageQueue = [];
    const validation = await import("@/lib/utils/client-token-validation");
    jest
      .mocked(validation.getInputTokenLimitStatus)
      .mockImplementationOnce(async (text) =>
        text.includes("Updated file goal")
          ? { exceedsLimit: true, tokenCount: 999999 }
          : { exceedsLimit: false },
      );
    jest.mocked(global.fetch).mockResolvedValue({
      ok: true,
      json: async () => ({
        goal: {
          objective: "Updated file goal",
          criteria: ["Verify the new file"],
          sandboxPreference: "e2b",
          permissionMode: "full_access",
          selectedModel: "hackerai-fast",
        },
      }),
    } as Response);
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "ready",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
      }),
    );
    try {
      await act(async () => {
        expect(
          await result.current.handleSubmit({
            preventDefault: jest.fn(),
          } as unknown as React.FormEvent),
        ).toBe(false);
      });
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockClearInput).not.toHaveBeenCalled();
    } finally {
      jest.mocked(validation.getInputTokenLimitStatus).mockClear();
    }
  });

  it.each(["/goal", "/goal status", "/goal pause", "/goal clear"])(
    "handles %s in an unsaved chat without a backend request or model run",
    async (command) => {
      mockInput = command;
      const { result } = renderHook(() =>
        useChatHandlers({
          chatId: "new-chat",
          messages: [],
          sendMessage: mockSendMessage,
          stop: mockStop,
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: false,
          status: "ready",
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
        }),
      );
      let accepted: boolean | undefined;
      await act(async () => {
        accepted = await result.current.handleSubmit({
          preventDefault: jest.fn(),
        } as unknown as React.FormEvent);
      });
      expect(accepted).toBe(true);
      expect(mockClearInput).toHaveBeenCalledTimes(1);
      expect(global.fetch).not.toHaveBeenCalled();
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockQueueMessage).not.toHaveBeenCalled();
    },
  );

  it("compacts an aggregate stopped snapshot without changing the live response", async () => {
    const { getDocumentSize } = await import("convex/values");
    const toolParts = Array.from({ length: 260 }, (_, index) => ({
      type: "tool-run_terminal_cmd",
      toolCallId: `synthetic-call-${index}`,
      state: "output-available",
      input: { command: `printf synthetic-${index}` },
      output: { output: "synthetic-output-" + "x".repeat(6000), exitCode: 0 },
    }));
    const history = [
      messages[0],
      {
        id: "long-stopped-assistant",
        role: "assistant",
        parts: [...toolParts, { type: "text", text: "Keep the final answer." }],
        metadata: { mode: "ask", generationStartedAt: Date.now() - 1000 },
      },
    ] as ChatMessage[];
    const originalParts = JSON.stringify(history[1].parts);
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages: history,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "streaming",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
      }),
    );
    await act(async () => {
      await import("@/lib/chat/compaction/storage-compaction");
    });
    await act(async () => {
      expect(
        await result.current.handleStop({ requireSavedResponse: true }),
      ).toBe(true);
    });
    expect(mockSaveAssistantMessage).toHaveBeenCalledTimes(1);
    const saved = mockSaveAssistantMessage.mock.calls[0].at(0) as unknown as {
      id: string;
      parts: ChatMessage["parts"];
      mode: string;
      generationStartedAt: number;
      generationTimeMs: number;
    };
    expect(new TextEncoder().encode(originalParts).byteLength).toBeGreaterThan(
      1024 * 1024,
    );
    expect(
      getDocumentSize({
        ...saved,
        chat_id: "chat-1",
        user_id: "test-user",
        update_time: Date.now(),
      }),
    ).toBeLessThan(960 * 1024);
    expect(saved.parts).toContainEqual({
      type: "text",
      text: "Keep the final answer.",
    });
    expect(saved).toMatchObject({
      id: history[1].id,
      mode: "ask",
      generationStartedAt: history[1].metadata?.generationStartedAt,
      generationTimeMs: expect.any(Number),
    });
    expect(
      saved.parts
        .filter((part) => part.type === "tool-run_terminal_cmd")
        .map((part: any) => part.toolCallId),
    ).toEqual(toolParts.map((part) => part.toolCallId));
    expect(JSON.stringify(history[1].parts)).toBe(originalParts);
    expect(mockSetMessages).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ id: history[1].id, parts: history[1].parts }),
      ]),
    );
    expect(mockCancelStream).toHaveBeenCalledTimes(1);
    expect(mockSaveAssistantMessage.mock.invocationCallOrder[0]).toBeLessThan(
      mockCancelStream.mock.invocationCallOrder[0],
    );
    const outcomes = mockCaptureCancellationEvent.mock.calls
      .map(
        ([input]) =>
          input as { event: string; properties: Record<string, unknown> },
      )
      .filter((input) => input.event === "chat_stop_snapshot_save_outcome");
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0].properties).toMatchObject({
      diagnostic_version: 1,
      preparation_outcome: "compacted",
      save_outcome: "acknowledged",
      part_count: 261,
      before_size_bytes: expect.any(Number),
      after_size_bytes: expect.any(Number),
    });
    expect(JSON.stringify(outcomes)).not.toMatch(
      /synthetic|private|final answer|chat-1|long-stopped/,
    );
  });

  it("bounds numeric-heavy Stop snapshots using Convex size rather than JSON", async () => {
    const { getConvexSize } = await import("convex/values");
    const parts = Array.from({ length: 14 }, () => ({
      type: "data-value",
      data: Array(7900).fill(0),
    })) as ChatMessage["parts"];
    expect(JSON.stringify(parts).length).toBeLessThan(850 * 1024);
    expect(getConvexSize(parts as any)).toBeGreaterThan(960 * 1024);
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages: [
          messages[0],
          { id: "numeric-stop", role: "assistant", parts },
        ],
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "streaming",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
      }),
    );
    await act(async () => {
      await import("@/lib/chat/compaction/storage-compaction");
    });
    await act(async () => {
      expect(
        await result.current.handleStop({ requireSavedResponse: true }),
      ).toBe(true);
    });
    const saved = mockSaveAssistantMessage.mock.calls[0].at(0) as unknown as {
      parts: ChatMessage["parts"];
    };
    expect(getConvexSize(saved.parts as any)).toBeLessThanOrEqual(850 * 1024);
    expect(saved.parts).toHaveLength(parts.length);
    expect(saved.parts.at(-1)).toEqual(parts.at(-1));
    expect(parts[0]).toEqual({ type: "data-value", data: Array(7900).fill(0) });
  });

  it("preserves a Convex-sized snapshot even when JSON escaping inflates its estimate", async () => {
    const parts = [
      { type: "text", text: '"'.repeat(500_000) },
    ] as ChatMessage["parts"];
    expect(JSON.stringify(parts).length).toBeGreaterThan(850 * 1024);
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages: [
          messages[0],
          { id: "quoted-stop", role: "assistant", parts },
        ],
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "streaming",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
      }),
    );
    await act(async () => {
      await result.current.handleStop();
    });
    expect(mockSaveAssistantMessage).toHaveBeenCalledWith(
      expect.objectContaining({ parts }),
    );
    expect(mockSaveAssistantMessage.mock.invocationCallOrder[0]).toBeLessThan(
      mockCancelStream.mock.invocationCallOrder[0],
    );
  });

  it.each(["rejected", "analytics_unavailable"] as const)(
    "keeps oversized Stop outcomes independent of %s",
    async (scenario) => {
      const originalBuild = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
      process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT =
        scenario === "rejected" ? "F".repeat(40) : "private-invalid-build";
      if (scenario === "rejected")
        mockSaveAssistantMessage.mockRejectedValueOnce(
          new Error("private synthetic rejection"),
        );
      else
        mockCaptureCancellationEvent.mockImplementation(
          (...args: unknown[]) => {
            if (
              (args[0] as { event?: string })?.event ===
              "chat_stop_snapshot_save_outcome"
            )
              throw new Error("analytics unavailable");
          },
        );
      try {
        const parts = Array.from({ length: 14 }, () => ({
          type: "data-value",
          data: Array(7900).fill(0),
        })) as ChatMessage["parts"];
        const { result } = renderHook(() =>
          useChatHandlers({
            chatId: "chat-1",
            messages: [
              messages[0],
              { id: "private-snapshot", role: "assistant", parts },
            ],
            sendMessage: mockSendMessage,
            stop: mockStop,
            regenerate: jest.fn(),
            setMessages: mockSetMessages,
            isExistingChat: true,
            status: "streaming",
            isSendingNowRef: { current: false },
            hasManuallyStoppedRef: { current: false },
          }),
        );
        await act(async () => {
          await import("@/lib/chat/compaction/storage-compaction");
        });
        await act(async () => {
          expect(
            await result.current.handleStop({ requireSavedResponse: true }),
          ).toBe(scenario !== "rejected");
        });
        expect(mockSaveAssistantMessage).toHaveBeenCalledTimes(1);
        expect(mockCancelStream).toHaveBeenCalledTimes(1);
        const outcomes = mockCaptureCancellationEvent.mock.calls
          .map(
            ([input]) =>
              input as { event: string; properties: Record<string, unknown> },
          )
          .filter((input) => input.event === "chat_stop_snapshot_save_outcome");
        expect(outcomes).toHaveLength(1);
        if (scenario === "analytics_unavailable") {
          const index = mockCaptureCancellationEvent.mock.calls.findIndex(
            ([input]) =>
              (input as { event?: string })?.event ===
              "chat_stop_snapshot_save_outcome",
          );
          expect(mockCaptureCancellationEvent.mock.results[index].type).toBe(
            "throw",
          );
        }
        expect(outcomes[0].properties).toMatchObject({
          save_outcome: scenario === "rejected" ? "rejected" : "acknowledged",
          frontend_build_commit:
            scenario === "rejected" ? "f".repeat(40) : "unknown",
        });
        expect(Object.keys(outcomes[0].properties as object).sort()).toEqual(
          [
            "diagnostic_version",
            "preparation_outcome",
            "before_size_bytes",
            "after_size_bytes",
            "part_count",
            "pruned_count",
            "save_outcome",
            "frontend_build_commit",
            ...(scenario === "rejected" ? ["save_error_code"] : []),
          ].sort(),
        );
        expect(JSON.stringify(outcomes)).not.toMatch(
          /private|chat-1|synthetic/,
        );
      } finally {
        mockCaptureCancellationEvent.mockReset();
        if (originalBuild === undefined)
          delete process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
        else process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = originalBuild;
      }
    },
  );

  it.each([false, true])(
    "never waits for a compactor chunk before Ask cancellation (preloaded=%s)",
    async (preloaded) => {
      mockChatMode = "ask";
      const parts = Array.from({ length: 14 }, () => ({
        type: "data-value",
        data: Array(7900).fill(0),
      })) as ChatMessage["parts"];
      const { result } = renderHook(() =>
        useChatHandlers({
          chatId: "chat-1",
          messages: [
            messages[0],
            { id: "ask-large-stop", role: "assistant", parts },
          ],
          sendMessage: mockSendMessage,
          stop: mockStop,
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: true,
          status: "streaming",
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
        }),
      );
      if (preloaded)
        await act(async () => {
          await import("@/lib/chat/compaction/storage-compaction");
        });
      let stopped!: Promise<boolean>;
      act(() => {
        stopped = result.current.handleStop({ requireSavedResponse: true });
        expect(mockSaveAssistantMessage).toHaveBeenCalledTimes(1);
        expect(mockCancelStream).toHaveBeenCalledTimes(1);
        expect(
          mockSaveAssistantMessage.mock.invocationCallOrder[0],
        ).toBeLessThan(mockCancelStream.mock.invocationCallOrder[0]);
      });
      await act(async () => {
        expect(await stopped).toBe(true);
      });
      const outcomes = mockCaptureCancellationEvent.mock.calls
        .map(
          ([input]) =>
            input as { event: string; properties: Record<string, unknown> },
        )
        .filter((input) => input.event === "chat_stop_snapshot_save_outcome");
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0].properties.preparation_outcome).toBe(
        preloaded ? "compacted" : "unavailable",
      );
    },
  );

  it("preserves small Convex-native values and cancellation", async () => {
    const parts = [
      { type: "text", text: "small response" },
      { type: "data-value", data: { counter: 1n } },
    ] as ChatMessage["parts"];
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages: [
          messages[0],
          { id: "native-values", role: "assistant", parts },
        ],
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "streaming",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
      }),
    );
    await act(async () => {
      expect(
        await result.current.handleStop({ requireSavedResponse: true }),
      ).toBe(true);
    });
    expect(mockSaveAssistantMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: "native-values", parts }),
    );
    expect(
      mockCaptureCancellationEvent.mock.calls
        .map(([input]) => input as { event: string })
        .filter((input) => input.event === "chat_stop_snapshot_save_outcome"),
    ).toHaveLength(0);
    expect(mockCancelStream).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "messages:saveAssistantMessage",
      "0123456789abcdef",
      "MESSAGE_TOO_LARGE",
      "0123456789abcdef",
    ],
    ["messages:other", "0123456789abcdef", "MESSAGE_TOO_LARGE", undefined],
    [
      "messages:saveAssistantMessage",
      "0123456789ABCDEf",
      "MESSAGE_TOO_LARGE",
      undefined,
    ],
    [
      "messages:saveAssistantMessage",
      "0123456789abcdef0",
      "MESSAGE_TOO_LARGE",
      undefined,
    ],
    [
      "messages:saveAssistantMessage",
      "0123456789abcdef",
      "PRIVATE_CODE_CANARY",
      "0123456789abcdef",
    ],
  ])(
    "correlates rejected Stop snapshots without copying private errors (%s/%s/%s)",
    async (fn, marker, code, expectedId) => {
      const error = new ConvexError({
        code,
        content: "PRIVATE_CONTENT_CANARY",
      });
      error.message = `[CONVEX M(${fn})] [Request ID: ${marker}] PRIVATE_MESSAGE_CANARY`;
      mockSaveAssistantMessage.mockRejectedValueOnce(error);
      const { result } = renderHook(() =>
        useChatHandlers({
          chatId: "chat-1",
          messages,
          sendMessage: mockSendMessage,
          stop: mockStop,
          regenerate: jest.fn(),
          setMessages: mockSetMessages,
          isExistingChat: true,
          status: "streaming",
          isSendingNowRef: { current: false },
          hasManuallyStoppedRef: { current: false },
        }),
      );
      await act(async () => {
        expect(
          await result.current.handleStop({ requireSavedResponse: true }),
        ).toBe(false);
      });
      const outcomes = mockCaptureCancellationEvent.mock.calls
        .map(
          ([input]) =>
            input as { event: string; properties: Record<string, unknown> },
        )
        .filter((input) => input.event === "chat_stop_snapshot_save_outcome");
      expect(outcomes).toHaveLength(1);
      expect(outcomes[0].properties).toMatchObject({
        diagnostic_version: 1,
        preparation_outcome: "not_needed",
        save_outcome: "rejected",
        save_error_code:
          code === "MESSAGE_TOO_LARGE" ? "message_too_large" : "other",
        frontend_build_commit: expect.any(String),
      });
      expect(outcomes[0].properties.convex_request_id).toBe(expectedId);
      expect(Object.keys(outcomes[0].properties).sort()).toEqual(
        [
          "diagnostic_version",
          "preparation_outcome",
          "save_outcome",
          "save_error_code",
          "frontend_build_commit",
          ...(expectedId
            ? [
                "convex_request_id",
                // No auth source in this harness: closed "unavailable".
                "save_auth_v1_request_convex_auth_state",
                "save_auth_v1_convex_auth_state",
                "save_auth_v1_request_provider_state",
                "save_auth_v1_provider_state",
              ]
            : []),
        ].sort(),
      );
      expect(JSON.stringify(outcomes)).not.toMatch(/CANARY|chat-1/);
      expect(mockSaveAssistantMessage).toHaveBeenCalledTimes(1);
      expect(mockCancelStream).toHaveBeenCalledTimes(1);
      expect(mockSaveAssistantMessage.mock.invocationCallOrder[0]).toBeLessThan(
        mockCancelStream.mock.invocationCallOrder[0],
      );
    },
  );

  describe("Stop save auth diagnostics", () => {
    const actualClient = jest.requireActual<
      typeof import("@/lib/analytics/client")
    >("@/lib/analytics/client");
    const convexAuthDiagnostics =
      require("@/lib/auth/convex-auth-diagnostics") as typeof import("@/lib/auth/convex-auth-diagnostics");
    const { sanitizeAgentCancellationEvent } = jest.requireActual<
      typeof import("@/lib/analytics/agent-cancellation-privacy")
    >("@/lib/analytics/agent-cancellation-privacy");
    // The SDK's exact redacted rejection of this mutation.
    const SDK_REJECTION =
      "[CONVEX M(messages:saveAssistantMessage)] [Request ID: 0123456789abcdef] Server Error\n  Called by client";
    const BASELINE = {
      diagnostic_version: 1,
      preparation_outcome: "not_needed",
      save_outcome: "rejected",
      save_error_code: "other",
      convex_request_id: "0123456789abcdef",
      frontend_build_commit: expect.any(String),
    };
    const AUTHENTICATED = { isLoading: false, isAuthenticated: true };
    const UNAUTHENTICATED = { isLoading: false, isAuthenticated: false };
    let unpublishProvider: (() => void) | undefined;
    const publishProvider = (
      state: Parameters<
        typeof convexAuthDiagnostics.publishConvexAuthProviderState
      >[0],
    ) => {
      unpublishProvider?.();
      unpublishProvider =
        convexAuthDiagnostics.publishConvexAuthProviderState(state);
    };

    beforeEach(() => {
      mockGetPermittedAnalyticsScope = actualClient.getPermittedAnalyticsScope;
      actualClient.setAuthenticatedAnalyticsUserId("user-a");
      publishProvider("ready");
    });
    afterEach(() => {
      unpublishProvider?.();
      unpublishProvider = undefined;
      actualClient.setAuthenticatedAnalyticsUserId(null);
      mockGetPermittedAnalyticsScope = () => mockStableAnalyticsScope;
      mockProviderStateFailure = undefined;
    });

    const renderStop = (convexClientAuth?: unknown) =>
      renderHook(
        ({ auth }: { auth?: unknown }) =>
          useChatHandlers({
            chatId: "chat-1",
            messages,
            sendMessage: mockSendMessage,
            stop: mockStop,
            regenerate: jest.fn(),
            setMessages: mockSetMessages,
            isExistingChat: true,
            status: "streaming",
            isSendingNowRef: { current: false },
            hasManuallyStoppedRef: { current: false },
            convexClientAuth: auth as never,
          }),
        { initialProps: { auth: convexClientAuth } },
      );
    const deferSave = () => {
      let reject!: (error: unknown) => void;
      mockSaveAssistantMessage.mockImplementationOnce(
        () =>
          new Promise<null>((_resolve, rejectSave) => {
            reject = rejectSave;
          }),
      );
      return (error: unknown) => reject(error);
    };
    const stopOutcomes = () =>
      mockCaptureCancellationEvent.mock.calls
        .map(
          ([input]) =>
            input as { event: string; properties: Record<string, unknown> },
        )
        .filter((input) => input.event === "chat_stop_snapshot_save_outcome");
    const authKeys = (properties: Record<string, unknown>) =>
      Object.keys(properties).filter((key) => key.startsWith("save_auth_"));
    const expectSaveThenCancel = () => {
      expect(mockSaveAssistantMessage).toHaveBeenCalledTimes(1);
      expect(mockCancelStream).toHaveBeenCalledTimes(1);
      expect(mockSaveAssistantMessage.mock.invocationCallOrder[0]).toBeLessThan(
        mockCancelStream.mock.invocationCallOrder[0],
      );
    };

    it("records dispatch and rejection auth for an exact SDK rejection across an auth flip", async () => {
      const rejectSave = deferSave();
      const { result, rerender } = renderStop(AUTHENTICATED);
      let stopped!: Promise<boolean>;
      act(() => {
        stopped = result.current.handleStop({ requireSavedResponse: true });
      });
      expectSaveThenCancel();
      // Auth flips after dispatch and before the rejection is observed.
      rerender({ auth: UNAUTHENTICATED });
      publishProvider("token_recovery");
      await act(async () => {
        rejectSave(new Error(SDK_REJECTION));
        expect(await stopped).toBe(false);
      });
      const outcomes = stopOutcomes();
      expect(outcomes).toHaveLength(1);
      const expected = {
        ...BASELINE,
        save_auth_v1_request_convex_auth_state: "authenticated",
        save_auth_v1_convex_auth_state: "unauthenticated",
        save_auth_v1_request_provider_state: "ready",
        save_auth_v1_provider_state: "token_recovery",
      };
      expect(outcomes[0].properties).toEqual(expected);
      // The same group survives the before_send filter unchanged.
      expect(
        sanitizeAgentCancellationEvent(
          {
            event: outcomes[0].event,
            properties: { ...outcomes[0].properties, distinct_id: "user-a" },
          },
          () => "user-a",
        ).properties,
      ).toEqual({ ...expected, distinct_id: "user-a" });
      expect(JSON.stringify(outcomes)).not.toMatch(
        /Server Error|Called by|chat-1|user-a/,
      );
      expectSaveThenCancel();
    });

    it.each([
      ["no auth change", "authenticated", "ready"],
      ["loading at dispatch", "loading", "authkit_loading"],
    ] as const)(
      "records unchanged auth as a control (%s)",
      async (_name, clientState, providerState) => {
        publishProvider(providerState);
        const rejectSave = deferSave();
        const { result } = renderStop(
          clientState === "loading"
            ? { isLoading: true, isAuthenticated: false }
            : AUTHENTICATED,
        );
        let stopped!: Promise<boolean>;
        act(() => {
          stopped = result.current.handleStop({ requireSavedResponse: true });
        });
        // Re-setting the same owner keeps its analytics scope.
        actualClient.setAuthenticatedAnalyticsUserId("user-a");
        await act(async () => {
          rejectSave(new Error(SDK_REJECTION));
          expect(await stopped).toBe(false);
        });
        expect(stopOutcomes()[0].properties).toEqual({
          ...BASELINE,
          save_auth_v1_request_convex_auth_state: clientState,
          save_auth_v1_convex_auth_state: clientState,
          save_auth_v1_request_provider_state: providerState,
          save_auth_v1_provider_state: providerState,
        });
      },
    );

    it.each<
      [
        string,
        {
          beforeStop?: () => void;
          afterDispatch: (unmount: () => void) => void;
        },
      ]
    >([
      [
        "no analytics owner at dispatch",
        {
          beforeStop: () => actualClient.setAuthenticatedAnalyticsUserId(null),
          afterDispatch: () =>
            actualClient.setAuthenticatedAnalyticsUserId("user-a"),
        },
      ],
      [
        "no analytics owner at dispatch or rejection",
        {
          beforeStop: () => actualClient.setAuthenticatedAnalyticsUserId(null),
          afterDispatch: () => {},
        },
      ],
      [
        "an owner change",
        {
          afterDispatch: () =>
            actualClient.setAuthenticatedAnalyticsUserId("user-b"),
        },
      ],
      [
        "a switch back to the same owner",
        {
          afterDispatch: () => {
            actualClient.setAuthenticatedAnalyticsUserId("user-b");
            actualClient.setAuthenticatedAnalyticsUserId("user-a");
          },
        },
      ],
      [
        "consent withdrawal and regrant",
        {
          afterDispatch: () => {
            actualClient.setAuthenticatedAnalyticsUserId(null);
            actualClient.setAuthenticatedAnalyticsUserId("user-a");
          },
        },
      ],
      ["unmount", { afterDispatch: (unmount) => unmount() }],
      [
        "a scope reader that throws at dispatch",
        {
          beforeStop: () => {
            mockGetPermittedAnalyticsScope = () => {
              throw new Error("private scope failure");
            };
          },
          afterDispatch: () => {
            mockGetPermittedAnalyticsScope =
              actualClient.getPermittedAnalyticsScope;
          },
        },
      ],
      [
        "a scope reader that throws at rejection",
        {
          afterDispatch: () => {
            mockGetPermittedAnalyticsScope = () => {
              throw new Error("private scope failure");
            };
          },
        },
      ],
    ])(
      "keeps the baseline rejection unaltered after %s",
      async (_name, { beforeStop, afterDispatch }) => {
        const rejectSave = deferSave();
        const { result, unmount } = renderStop(AUTHENTICATED);
        beforeStop?.();
        let stopped!: Promise<boolean>;
        act(() => {
          stopped = result.current.handleStop({ requireSavedResponse: true });
        });
        expectSaveThenCancel();
        afterDispatch(unmount);
        await act(async () => {
          rejectSave(new Error(SDK_REJECTION));
          expect(await stopped).toBe(false);
        });
        const outcomes = stopOutcomes();
        expect(outcomes).toHaveLength(1);
        expect(outcomes[0].properties).toEqual(BASELINE);
        expectSaveThenCancel();
      },
    );

    it("keeps closed unavailable values when auth readers throw", async () => {
      mockProviderStateFailure = new Error("private provider failure");
      const rejectSave = deferSave();
      const { result } = renderStop({
        get isLoading(): boolean {
          throw new Error("private auth failure");
        },
        isAuthenticated: true,
      });
      let stopped!: Promise<boolean>;
      act(() => {
        stopped = result.current.handleStop({ requireSavedResponse: true });
      });
      await act(async () => {
        rejectSave(new Error(SDK_REJECTION));
        expect(await stopped).toBe(false);
      });
      const outcomes = stopOutcomes();
      expect(outcomes[0].properties).toEqual({
        ...BASELINE,
        save_auth_v1_request_convex_auth_state: "unavailable",
        save_auth_v1_convex_auth_state: "unavailable",
        save_auth_v1_request_provider_state: "unavailable",
        save_auth_v1_provider_state: "unavailable",
      });
      expect(JSON.stringify(outcomes)).not.toContain("private");
      expectSaveThenCancel();
    });

    it.each([
      ["a rejection without a request ID", new Error("private failure")],
      [
        "another function's rejection",
        new Error(SDK_REJECTION.replace("saveAssistantMessage", "other")),
      ],
      ["a non-Error rejection", SDK_REJECTION],
    ])("adds no auth fields for %s", async (_name, error) => {
      const rejectSave = deferSave();
      const { result } = renderStop(AUTHENTICATED);
      let stopped!: Promise<boolean>;
      act(() => {
        stopped = result.current.handleStop({ requireSavedResponse: true });
      });
      await act(async () => {
        rejectSave(error);
        expect(await stopped).toBe(false);
      });
      const outcomes = stopOutcomes();
      expect(outcomes).toHaveLength(1);
      expect(authKeys(outcomes[0].properties)).toEqual([]);
      expect(outcomes[0].properties.convex_request_id).toBeUndefined();
    });

    it("adds no auth fields to an acknowledged save", async () => {
      const { result } = renderStop(AUTHENTICATED);
      await act(async () => {
        expect(
          await result.current.handleStop({ requireSavedResponse: true }),
        ).toBe(true);
      });
      expect(stopOutcomes()).toHaveLength(0);
      expect(mockSaveAssistantMessage).toHaveBeenCalledTimes(1);
    });
  });

  describe("edit save rejection diagnostics", () => {
    const actualClient = jest.requireActual<
      typeof import("@/lib/analytics/client")
    >("@/lib/analytics/client");
    const convexAuthDiagnostics =
      require("@/lib/auth/convex-auth-diagnostics") as typeof import("@/lib/auth/convex-auth-diagnostics");
    const { sanitizeChatEditSaveRejectedEvent } = jest.requireActual<
      typeof import("@/lib/analytics/chat-persistence-check")
    >("@/lib/analytics/chat-persistence-check");
    // The SDK's exact redacted rejection of this mutation.
    const SDK_REJECTION =
      "[CONVEX M(messages:regenerateWithNewContent)] [Request ID: 0123456789abcdef] Server Error\n  Called by client";
    const AUTHENTICATED = { isLoading: false, isAuthenticated: true };
    const UNAUTHENTICATED = { isLoading: false, isAuthenticated: false };
    let unpublishProvider: (() => void) | undefined;
    const publishProvider = (
      state: Parameters<
        typeof convexAuthDiagnostics.publishConvexAuthProviderState
      >[0],
    ) => {
      unpublishProvider?.();
      unpublishProvider =
        convexAuthDiagnostics.publishConvexAuthProviderState(state);
    };

    beforeEach(() => {
      mockGetPermittedAnalyticsScope = actualClient.getPermittedAnalyticsScope;
      actualClient.setAuthenticatedAnalyticsUserId("user-a");
      publishProvider("ready");
    });
    afterEach(() => {
      unpublishProvider?.();
      unpublishProvider = undefined;
      actualClient.setAuthenticatedAnalyticsUserId(null);
      mockGetPermittedAnalyticsScope = () => mockStableAnalyticsScope;
    });

    const renderEdit = (regenerate = jest.fn()) =>
      renderHook(
        ({ auth }: { auth?: unknown }) =>
          useChatHandlers({
            chatId: "chat-1",
            messages,
            sendMessage: mockSendMessage,
            stop: mockStop,
            regenerate,
            setMessages: mockSetMessages,
            isExistingChat: true,
            status: "ready",
            isSendingNowRef: { current: false },
            hasManuallyStoppedRef: { current: false },
            activeTriggerRunRef: { current: undefined },
            convexClientAuth: auth as never,
          }),
        { initialProps: { auth: AUTHENTICATED as unknown } },
      );
    const deferEdit = () => {
      let reject!: (error: unknown) => void;
      mockRegenerateWithNewContent.mockImplementationOnce(
        () =>
          new Promise<null>((_resolve, rejectEdit) => {
            reject = rejectEdit;
          }),
      );
      return (error: unknown) => reject(error);
    };
    /** Starts the edit, then settles its save after `between` runs. */
    const rejectEdit = async (
      hook: ReturnType<typeof renderEdit>,
      error: unknown,
      between: () => void = () => {},
    ) => {
      const reject = deferEdit();
      const dispatched = mockRegenerateWithNewContent.mock.calls.length + 1;
      let edit!: Promise<void>;
      act(() => {
        edit = hook.result.current.handleEditMessage(
          "user-1",
          "PRIVATE_EDIT_CANARY",
        );
      });
      await waitFor(() =>
        expect(mockRegenerateWithNewContent).toHaveBeenCalledTimes(dispatched),
      );
      between();
      let settled: unknown;
      await act(async () => {
        reject(error);
        settled = await edit.then(
          () => "resolved",
          (thrown) => thrown,
        );
      });
      return settled;
    };
    const editEvents = () =>
      mockCaptureCancellationEvent.mock.calls
        .map(
          ([input]) =>
            input as {
              event: string;
              dedupeKey: string;
              properties: Record<string, unknown>;
            },
        )
        .filter((input) => input.event === "chat_edit_save_rejected");
    // A rejected save leaves local history and the run untouched.
    const expectNoLocalEdit = (regenerate: jest.Mock) => {
      expect(mockRegenerateWithNewContent).toHaveBeenCalledTimes(1);
      expect(mockSetMessages).not.toHaveBeenCalled();
      expect(mockSetTodos).not.toHaveBeenCalled();
      expect(regenerate).not.toHaveBeenCalled();
      expect(mockSendMessage).not.toHaveBeenCalled();
    };

    it("records dispatch and rejection auth once for the exact SDK rejection across an auth flip", async () => {
      const regenerate = jest.fn();
      const hook = renderEdit(regenerate);
      const error = new Error(SDK_REJECTION);
      const settled = await rejectEdit(hook, error, () => {
        hook.rerender({ auth: UNAUTHENTICATED });
        publishProvider("token_recovery");
      });
      // The caller still receives the SDK's own rejection object.
      expect(settled).toBe(error);
      expectNoLocalEdit(regenerate);
      const events = editEvents();
      expect(events).toHaveLength(1);
      const expected = {
        chat_edit_save_rejected_version: 1,
        convex_request_id: "0123456789abcdef",
        request_convex_auth_state: "authenticated",
        convex_auth_state: "unauthenticated",
        request_provider_state: "ready",
        provider_state: "token_recovery",
      };
      expect(events[0].properties).toEqual(expected);
      // The same schema survives the before_send rebuild unchanged.
      expect(
        sanitizeChatEditSaveRejectedEvent(
          {
            event: events[0].event,
            properties: { ...events[0].properties, distinct_id: "user-a" },
          },
          () => ({ owner: "user-a", token: undefined }),
        )?.properties,
      ).toEqual({ ...expected, distinct_id: "user-a" });
      expect(
        JSON.stringify(mockCaptureCancellationEvent.mock.calls),
      ).not.toMatch(/Server Error|Called by|CANARY|chat-1|user-1|user-a|todo/);
    });

    it("records each repeated rejection with unchanged auth as its own event", async () => {
      const hook = renderEdit();
      const error = new Error(
        "[CONVEX M(messages:regenerateWithNewContent)] [Request ID: 0123456789abcdef] Server Error",
      );
      expect(await rejectEdit(hook, error)).toBe(error);
      expect(await rejectEdit(hook, error)).toBe(error);
      const events = editEvents();
      const unchanged = {
        chat_edit_save_rejected_version: 1,
        convex_request_id: "0123456789abcdef",
        request_convex_auth_state: "authenticated",
        convex_auth_state: "authenticated",
        request_provider_state: "ready",
        provider_state: "ready",
      };
      expect(events.map(({ properties }) => properties)).toEqual([
        unchanged,
        unchanged,
      ]);
      // Queue deduplication must not merge two separate rejections.
      expect(events[0].dedupeKey).not.toBe(events[1].dedupeKey);
    });

    it.each<
      [
        string,
        {
          beforeEdit?: () => void;
          afterDispatch: (unmount: () => void) => void;
        },
      ]
    >([
      [
        "no analytics owner at dispatch",
        {
          beforeEdit: () => actualClient.setAuthenticatedAnalyticsUserId(null),
          afterDispatch: () =>
            actualClient.setAuthenticatedAnalyticsUserId("user-a"),
        },
      ],
      [
        "an owner change",
        {
          afterDispatch: () =>
            actualClient.setAuthenticatedAnalyticsUserId("user-b"),
        },
      ],
      [
        "a switch back to the same owner",
        {
          afterDispatch: () => {
            actualClient.setAuthenticatedAnalyticsUserId("user-b");
            actualClient.setAuthenticatedAnalyticsUserId("user-a");
          },
        },
      ],
      [
        "consent withdrawal and regrant",
        {
          afterDispatch: () => {
            actualClient.setAuthenticatedAnalyticsUserId(null);
            actualClient.setAuthenticatedAnalyticsUserId("user-a");
          },
        },
      ],
      ["unmount", { afterDispatch: (unmount) => unmount() }],
      [
        "a scope reader that throws at rejection",
        {
          afterDispatch: () => {
            mockGetPermittedAnalyticsScope = () => {
              throw new Error("private scope failure");
            };
          },
        },
      ],
    ])(
      "records nothing and keeps the rejection after %s",
      async (_name, { beforeEdit, afterDispatch }) => {
        const regenerate = jest.fn();
        const hook = renderEdit(regenerate);
        beforeEdit?.();
        const error = new Error(SDK_REJECTION);
        expect(
          await rejectEdit(hook, error, () => afterDispatch(hook.unmount)),
        ).toBe(error);
        expect(editEvents()).toEqual([]);
        expectNoLocalEdit(regenerate);
      },
    );

    it.each([
      [
        "another function's rejection",
        new Error(
          SDK_REJECTION.replace(
            "regenerateWithNewContent",
            "saveAssistantMessage",
          ),
        ),
      ],
      [
        "an uppercase request ID",
        new Error(
          SDK_REJECTION.replace("0123456789abcdef", "0123456789ABCDEF"),
        ),
      ],
      [
        "a private message after the prefix",
        new Error(
          SDK_REJECTION.replace("Server Error\n", "Server Error CANARY"),
        ),
      ],
      ["a non-Error rejection", SDK_REJECTION],
    ])("records nothing for %s", async (_name, error) => {
      const regenerate = jest.fn();
      const hook = renderEdit(regenerate);
      expect(await rejectEdit(hook, error)).toBe(error);
      expect(editEvents()).toEqual([]);
      expectNoLocalEdit(regenerate);
    });

    it("keeps the not-editable toast without recording a structured rejection", async () => {
      const error = new ConvexError({ code: "MESSAGE_NOT_EDITABLE" });
      error.message = SDK_REJECTION;
      const toastError = jest.spyOn(toast, "error");
      const regenerate = jest.fn();
      const hook = renderEdit(regenerate);
      expect(await rejectEdit(hook, error)).toBe("resolved");
      expect(toastError).toHaveBeenCalledWith(
        "Only the latest user message can be edited.",
      );
      toastError.mockRestore();
      expect(editEvents()).toEqual([]);
      expectNoLocalEdit(regenerate);
    });

    it("keeps the SDK rejection when analytics capture throws", async () => {
      mockCaptureCancellationEvent.mockImplementationOnce(() => {
        throw new Error("analytics unavailable");
      });
      const regenerate = jest.fn();
      const hook = renderEdit(regenerate);
      const error = new Error(SDK_REJECTION);
      expect(await rejectEdit(hook, error)).toBe(error);
      expect(mockCaptureCancellationEvent).toHaveBeenCalledTimes(1);
      expectNoLocalEdit(regenerate);
    });

    it("records nothing for a saved edit", async () => {
      const regenerate = jest.fn();
      const { result } = renderEdit(regenerate);
      await act(async () => {
        await result.current.handleEditMessage("user-1", "Edited task");
      });
      expect(mockRegenerateWithNewContent).toHaveBeenCalledTimes(1);
      expect(regenerate).toHaveBeenCalledTimes(1);
      expect(editEvents()).toEqual([]);
    });
  });

  it("reports failure to goal controls when the partial response could not be saved", async () => {
    mockSaveAssistantMessage.mockRejectedValueOnce(
      new Error("Synthetic save failure"),
    );
    const { result } = renderHook(() =>
      useChatHandlers({
        chatId: "chat-1",
        messages,
        sendMessage: mockSendMessage,
        stop: mockStop,
        regenerate: jest.fn(),
        setMessages: mockSetMessages,
        isExistingChat: true,
        status: "streaming",
        isSendingNowRef: { current: false },
        hasManuallyStoppedRef: { current: false },
        activeTriggerRunRef: { current: undefined },
      }),
    );
    let stopped: boolean | undefined;
    await act(async () => {
      stopped = await result.current.handleStop({ requireSavedResponse: true });
    });
    expect(mockSaveAssistantMessage).toHaveBeenCalled();
    expect(stopped).toBe(false);
  });
});

describe("Agent recovery ordering", () => {
  const recoveryProps = () => ({
    chatId: "chat-1",
    messages,
    sendMessage: mockSendMessage,
    stop: mockStop,
    regenerate: jest.fn(),
    setMessages: mockSetMessages,
    isExistingChat: true,
    status: "error" as const,
    isSendingNowRef: { current: false },
    hasManuallyStoppedRef: { current: false },
    resumeActiveRun: jest.fn(async () => {}),
  });
  beforeEach(() => {
    jest.clearAllMocks();
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: jest.fn(async () => ({ status: 204 }) as Response),
    });
  });

  it("reconnects a live worker without canceling or starting another run", async () => {
    jest.mocked(fetch).mockResolvedValueOnce({ status: 200 } as Response);
    const props = recoveryProps();
    const { result } = renderHook(() => useChatHandlers(props));
    await act(async () => {
      await result.current.handleRetry();
    });
    expect(props.resumeActiveRun).toHaveBeenCalledTimes(1);
    expect(mockCancelStream).not.toHaveBeenCalled();
    expect(mockSendMessage).not.toHaveBeenCalled();
    expect(mockDeleteLastAssistantMessage).not.toHaveBeenCalled();
  });

  it("waits for saved progress, preserves model and billing choices, and coalesces clicks", async () => {
    let finishSave!: () => void;
    const save = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    const props = { ...recoveryProps(), prepareAgentRecovery: () => save };
    const { result } = renderHook(() => useChatHandlers(props));
    let retry!: Promise<void>;
    act(() => {
      retry = result.current.handleRetry({ selectedModel: "auto" });
    });
    await act(async () => {
      await result.current.handleRetry();
    });
    expect(mockSendMessage).not.toHaveBeenCalled();
    await act(async () => {
      finishSave();
      await retry;
    });
    expect(mockSendMessage).toHaveBeenCalledTimes(1);
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        body: expect.objectContaining({
          selectedModel: "auto",
          sandboxPreference: "e2b",
        }),
      }),
    );
    expect(mockSendMessage.mock.calls[0][1].body).not.toHaveProperty("todos");
    expect(props.regenerate).not.toHaveBeenCalled();
  });

  it.each(["preflight", "save"])(
    "preserves history when %s fails",
    async (failure) => {
      if (failure === "preflight")
        jest.mocked(fetch).mockResolvedValueOnce({ status: 503 } as Response);
      const props = {
        ...recoveryProps(),
        prepareAgentRecovery: async () => {
          if (failure === "save") throw new Error("offline");
        },
      };
      const { result } = renderHook(() => useChatHandlers(props));
      await act(async () => {
        await result.current.handleRetry();
      });
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(mockDeleteLastAssistantMessage).not.toHaveBeenCalled();
      expect(mockSetTodos).not.toHaveBeenCalled();
      expect(mockSetMessages).not.toHaveBeenCalled();
    },
  );

  it("continues from persisted history with an uncertainty warning after a terminal save rejection", async () => {
    const props = {
      ...recoveryProps(),
      prepareAgentRecovery: async () => true,
    };
    const { result } = renderHook(() => useChatHandlers(props));
    await act(async () => {
      await result.current.handleContinue();
    });
    expect(mockSendMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining(
          "Some recent streamed output could not be saved",
        ),
      }),
      expect.anything(),
    );
    expect(mockDeleteLastAssistantMessage).not.toHaveBeenCalled();
  });

  it("does not send into another chat after navigation during recovery", async () => {
    let finishSave!: () => void;
    const save = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    const props = recoveryProps();
    const { result, rerender } = renderHook(
      ({ chatId }) =>
        useChatHandlers({ ...props, chatId, prepareAgentRecovery: () => save }),
      { initialProps: { chatId: "chat-1" } },
    );
    let retry!: Promise<void>;
    act(() => {
      retry = result.current.handleRetry();
    });
    await act(async () => {
      await Promise.resolve();
    });
    rerender({ chatId: "chat-2" });
    await act(async () => {
      finishSave();
      await retry;
    });
    expect(mockSendMessage).not.toHaveBeenCalled();
  });
});
