import "@testing-library/jest-dom";
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import { useEffect, useRef, useState } from "react";
import { ConvexError } from "convex/values";
import { readFileSync } from "node:fs";
import {
  GoalSubmissionUnconfirmedError,
  isGoalWorkspaceSelectionRefusal,
} from "@/lib/chat/goal-submission";
import { toast } from "sonner";
import type { FileMessagePart } from "@/types/file";

jest.mock("uuid", () => ({
  v4: jest.fn(() => "queued-message-id"),
  // Queued analytics derive their event UUID from v5.
  v5: jest.requireActual<typeof import("uuid")>("uuid").v5,
}));
const mockPostHogCapture = jest.fn();
jest.mock("posthog-js", () => ({
  __esModule: true,
  default: {
    __loaded: true,
    capture: (...args: unknown[]) => mockPostHogCapture(...args),
  },
}));

// ===== IMPORTANT: Mock all dependencies BEFORE importing Chat =====
// These mocks are hoisted by Jest

// Mock @ai-sdk/react
const mockSendMessage = jest
  .fn<() => Promise<void>>()
  .mockResolvedValue(undefined);
const mockSetMessages = jest.fn();
const mockStop = jest.fn();
const mockClearError = jest.fn();
const mockHandleSubmit = jest.fn();
const mockRegenerate = jest.fn();
const mockResumeStream = jest.fn();
const mockFetchAgentLongStream =
  jest.fn<
    typeof import("@/lib/chat/agent-long-transport").fetchAgentLongStream
  >();
const mockResumeAgentLongStream =
  jest.fn<
    typeof import("@/lib/chat/agent-long-transport").resumeAgentLongStream
  >();
jest.mock("@/lib/chat/agent-long-transport", () => ({
  ...jest.requireActual<typeof import("@/lib/chat/agent-long-transport")>(
    "@/lib/chat/agent-long-transport",
  ),
  fetchAgentLongStream: (
    ...args: Parameters<typeof mockFetchAgentLongStream>
  ) => mockFetchAgentLongStream(...args),
  resumeAgentLongStream: (
    ...args: Parameters<typeof mockResumeAgentLongStream>
  ) => mockResumeAgentLongStream(...args),
}));
let mockRouteParams: Record<string, string> = {};
const mockBranchChat = jest.fn<() => Promise<string | null>>();
const mockRouterPush = jest.fn();
let mockComputerOverlayMedia = false;
const mockOverlayListeners = new Set<() => void>();
const originalMatchMedia = window.matchMedia;

let mockUseRealChatHandlers = false;
let mockSubmittedFollowUp: { chatId: string; id: string } | undefined;
let mockSavedGoal: Record<string, unknown> | null | undefined;
let mockBrowserHandoffSession: { state: string } | null = null;
let mockLocalConnections:
  | Array<{ connectionId: string; isDesktop: boolean; lastSeen?: number }>
  | undefined;
let mockChatHandlerArgs: Parameters<
  typeof import("@/app/hooks/useChatHandlers").useChatHandlers
>[0];
let mockRestoredChat:
  | {
      id: string;
      sandbox_type?: string;
      default_model_slug: string;
      finish_reason?: string;
      active_stream_id?: string;
      active_trigger_run_id?: string;
      active_agent_approval_session_id?: string;
      active_agent_user_wait?: {
        runId: string;
        toolCallId: string;
        status: "waiting";
        questions?: import("@/lib/chat/user-input-questions").UserInputQuestion[];
      };
    }
  | undefined;
// Set to return an exact chat subscription result, including null or undefined.
let mockChatQueryResult: { value: unknown } | undefined;
let mockPendingSteers: unknown[] | undefined;
let mockDesktopState: Partial<
  ReturnType<typeof import("@/app/contexts/GlobalState").useGlobalState>
> = {};
jest.mock("@/app/contexts/GlobalState", () => {
  const original = jest.requireActual<
    typeof import("@/app/contexts/GlobalState")
  >("@/app/contexts/GlobalState");
  return {
    ...original,
    useGlobalState: () => ({
      ...original.useGlobalState(),
      ...mockDesktopState,
    }),
    useGlobalStateCore: () => ({
      ...original.useGlobalStateCore(),
      ...mockDesktopState,
    }),
    useSidebarVisibility: () => {
      const visibility = original.useSidebarVisibility();
      return {
        sidebarOpen:
          "sidebarOpen" in mockDesktopState
            ? Boolean(mockDesktopState.sidebarOpen)
            : visibility.sidebarOpen,
        sidebarExplicitCloseCount:
          "sidebarExplicitCloseCount" in mockDesktopState
            ? (mockDesktopState.sidebarExplicitCloseCount ?? 0)
            : visibility.sidebarExplicitCloseCount,
        isGoalSidebar:
          "sidebarContent" in mockDesktopState
            ? Boolean(
                mockDesktopState.sidebarContent &&
                "kind" in mockDesktopState.sidebarContent &&
                mockDesktopState.sidebarContent.kind === "goal",
              )
            : visibility.isGoalSidebar,
      };
    },
    useGlobalStateActions: () => ({
      ...original.useGlobalStateActions(),
      ...mockDesktopState,
    }),
  };
});
jest.mock("convex/react", () => {
  const original =
    jest.requireActual<typeof import("convex/react")>("convex/react");
  return {
    ...original,
    useMutation: (mutation: any) => {
      const { getFunctionName } = require("convex/server");
      return getFunctionName(mutation) === "messages:branchChat"
        ? mockBranchChat
        : original.useMutation(mutation);
    },
    useQuery: (query: any, ...args: any[]) => {
      const { getFunctionName } = require("convex/server");
      if (getFunctionName(query) === "agentGoals:get") return mockSavedGoal;
      if (getFunctionName(query) === "agentSteers:listPending")
        return args[0] === "skip" ? undefined : mockPendingSteers;
      if (getFunctionName(query) === "browserHandoffs:getForUser")
        return mockBrowserHandoffSession;
      if (
        [
          "localSandbox:listConnectionDetails",
          "localSandbox:getConnectionHeartbeats",
        ].includes(getFunctionName(query))
      )
        return mockLocalConnections;
      if (
        mockChatQueryResult &&
        getFunctionName(query) === "chats:getChatByIdFromClient"
      )
        return args[0] === "skip" ? undefined : mockChatQueryResult.value;
      return getFunctionName(query) === "chats:getChatByIdFromClient" &&
        mockRestoredChat
        ? mockRestoredChat
        : original.useQuery(query, ...args);
    },
  };
});

jest.mock("@ai-sdk/react", () => ({
  useChat: jest.fn(() => ({
    messages: [],
    sendMessage: mockSendMessage,
    setMessages: mockSetMessages,
    status: "ready",
    stop: mockStop,
    error: null,
    regenerate: mockRegenerate,
    resumeStream: mockResumeStream,
  })),
}));

jest.mock("next/navigation", () => ({
  useParams: jest.fn(() => mockRouteParams),
  // Next.js integrates native history updates into usePathname, while a
  // restored or replaced home-page tree keeps its original params.
  usePathname: jest.fn(() =>
    mockRouteParams.id ? `/c/${mockRouteParams.id}` : window.location.pathname,
  ),
  useRouter: jest.fn(() => ({
    push: mockRouterPush,
    replace: jest.fn(),
    back: jest.fn(),
    forward: jest.fn(),
    refresh: jest.fn(),
    prefetch: jest.fn(),
  })),
}));

jest.mock("@/hooks/use-mobile", () => ({
  useIsMobile: jest.fn(() => false),
}));

jest.mock("@/lib/utils/client-storage", () => ({
  ...jest.requireActual<typeof import("@/lib/utils/client-storage")>(
    "@/lib/utils/client-storage",
  ),
  NULL_THREAD_DRAFT_ID: "null-thread",
  getDraftContentById: jest.fn(() => null),
  getDraftAttachmentsById: jest.fn(() => []),
  hasDraftAttachmentsById: jest.fn(() => false),
  upsertDraft: jest.fn(),
  upsertDraftAttachments: jest.fn(),
  removeDraftAttachments: jest.fn(),
  removeDraft: jest.fn(),
}));

jest.mock("../../hooks/useFileUpload", () => ({
  useFileUpload: () => ({
    fileInputRef: { current: null },
    handleFileUploadEvent: jest.fn(),
    handleRemoveFile: jest.fn(),
    handleAttachClick: jest.fn(),
    handlePasteEvent: jest.fn(),
    handlePastedTextAttachment: jest.fn(),
    isDragOver: false,
    showDragOverlay: false,
    handleDragEnter: jest.fn(),
    handleDragLeave: jest.fn(),
    handleDragOver: jest.fn(),
    handleDrop: jest.fn(),
  }),
}));

jest.mock("../../hooks/useDocumentDragAndDrop", () => ({
  useDocumentDragAndDrop: () => {},
}));

jest.mock("../../hooks/useChats", () => ({
  useChats: () => ({
    results: [],
    status: "Exhausted",
    loadMore: jest.fn(),
  }),
}));

let mockEditableFollowUps = false;
jest.mock("../../hooks/useEditableFollowUps", () => ({
  useEditableFollowUps: () => mockEditableFollowUps,
}));

jest.mock("../../hooks/useChatHandlers", () => ({
  useChatHandlers: (args: typeof mockChatHandlerArgs) => {
    mockChatHandlerArgs = args;
    if (mockUseRealChatHandlers) {
      return jest
        .requireActual<typeof import("@/app/hooks/useChatHandlers")>(
          "@/app/hooks/useChatHandlers",
        )
        .useChatHandlers(args);
    }
    return {
      handleSubmit: mockHandleSubmit,
      submittedFollowUp: mockSubmittedFollowUp,
      handleStop: jest.fn(),
      handleRegenerate: jest.fn(),
      handleRetry: jest.fn(),
      handleEditMessage: jest.fn(),
    };
  },
}));

let mockIsAtBottom = true;
const mockScrollToBottom = jest.fn();
jest.mock("../../hooks/useMessageScroll", () => ({
  useMessageScroll: () => ({
    scrollRef: { current: null },
    contentRef: { current: null },
    scrollToBottom: mockScrollToBottom,
    isAtBottom: mockIsAtBottom,
  }),
}));

jest.mock("../../hooks/useAutoResume", () => ({
  useAutoResume: jest.fn(),
}));

jest.mock("../SidebarHeader", () => ({
  __esModule: true,
  default: () => <div data-testid="sidebar-header">Sidebar Header</div>,
}));

jest.mock("../SidebarUserNav", () => ({
  __esModule: true,
  default: () => <div data-testid="sidebar-user-nav">User Nav</div>,
}));

jest.mock("../SidebarHistory", () => ({
  __esModule: true,
  default: () => <div data-testid="sidebar-history">Sidebar History</div>,
}));

jest.mock("../MemoizedMarkdown", () => ({
  MemoizedMarkdown: ({ children }: any) => (
    <div data-testid="memoized-markdown">{children}</div>
  ),
}));

jest.mock("../Messages", () => ({
  Messages: ({ messages, onBranchMessage, onRetry }: any) => (
    <div data-testid="messages-component">
      {messages.length} messages
      <button type="button" onClick={() => onBranchMessage("assistant-1")}>
        Branch message
      </button>
      <button type="button" onClick={() => void onRetry()}>
        Retry
      </button>
    </div>
  ),
}));

let mockChatInputProps: Parameters<typeof import("../ChatInput").ChatInput>[0];
jest.mock("../ChatInput", () => ({
  ChatInput: (props: typeof mockChatInputProps) => {
    mockChatInputProps = props;
    const { onSubmit, goalPanel } = props;
    return (
      <div data-testid="chat-input">
        ChatInput{goalPanel?.("attached")}
        <textarea aria-label="Test draft" />
        <button onClick={() => onSubmit({ preventDefault: jest.fn() })}>
          Submit test message
        </button>
      </div>
    );
  },
}));

let mockContinueGoal: NonNullable<
  Parameters<
    typeof import("../ComputerSidebar").ComputerSidebar
  >[0]["continueGoal"]
>;
let mockBrowserContinue: (message: {
  id: string;
  text: string;
}) => Promise<void>;
let mockSelectedComputerTab = false;
jest.mock("../ComputerSidebar", () => ({
  ComputerSidebar: ({
    onBrowserContinue,
    continueGoal,
    initialWorkspaceState,
  }: {
    onBrowserContinue: typeof mockBrowserContinue;
    continueGoal: typeof mockContinueGoal;
    initialWorkspaceState?: { activeTab?: string; workspacePath?: string };
  }) => {
    mockBrowserContinue = onBrowserContinue;
    mockContinueGoal = continueGoal;
    const [draft, setDraft] = useState("");
    const { sidebarOpen, sidebarContent, closeSidebar } =
      require("@/app/contexts/GlobalState").useGlobalState();
    if (!sidebarOpen) return null;
    return (
      <div
        data-testid="computer-sidebar"
        data-initial-tab={initialWorkspaceState?.activeTab ?? ""}
        data-initial-path={initialWorkspaceState?.workspacePath ?? ""}
      >
        Sidebar
        <div hidden>
          <button role="tab" aria-selected="true">
            Hidden computer action
          </button>
        </div>
        <button tabIndex={-1}>Inactive computer tab</button>
        {mockSelectedComputerTab && (
          <button role="tab" aria-selected="true">
            Selected file
          </button>
        )}
        <button type="button">First computer action</button>
        {sidebarContent?.kind === "goal" && (
          <button
            type="button"
            aria-label="Close goal editor"
            onClick={() => {
              setDraft("");
              closeSidebar();
            }}
          >
            Close editor
          </button>
        )}
        <textarea
          aria-label="Computer draft"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button type="button">Last computer action</button>
        <div hidden>
          <button>Hidden preview action</button>
        </div>
        <input aria-label="Hidden computer field" hidden />
        <details>
          <summary>More computer actions</summary>
          <input aria-label="Collapsed computer field" />
        </details>
      </div>
    );
  },
}));

jest.mock("../ChatHeader", () => ({
  __esModule: true,
  default: ({ chatTitle }: { chatTitle?: string | null }) => (
    <div data-testid="chat-header" data-title={chatTitle ?? ""}>
      Chat Header
    </div>
  ),
}));

jest.mock("../Sidebar", () => ({
  __esModule: true,
  default: () => <div data-testid="main-sidebar">Main Sidebar</div>,
}));

jest.mock("../Footer", () => ({
  __esModule: true,
  default: () => <div data-testid="footer">Footer</div>,
}));

jest.mock("../DragDropOverlay", () => ({
  DragDropOverlay: ({ isVisible }: any) =>
    isVisible ? <div data-testid="drag-overlay">Drag Overlay</div> : null,
}));

jest.mock("../ConvexErrorBoundary", () => ({
  ConvexErrorBoundary: ({ children, diagnosticScope }: any) => (
    <div data-testid={`error-boundary-${diagnosticScope ?? "unscoped"}`}>
      {children}
    </div>
  ),
}));

jest.mock("@/components/ui/sidebar", () => ({
  SidebarProvider: ({ children }: any) => <div>{children}</div>,
}));

// ===== NOW import components =====
const {
  Chat,
  getExistingChatLoadState,
  getStoredAgentApprovalRequest,
  shouldAppendToSharedDataStream,
  useStreamedChatTitle,
  useServerMessages,
} = jest.requireActual<typeof import("../chat")>("../chat");
const { useDataStreamParts } = jest.requireActual<
  typeof import("../DataStreamProvider")
>("../DataStreamProvider");
const { ChatLayout } =
  jest.requireActual<typeof import("../ChatLayout")>("../ChatLayout");
const { TestWrapper } =
  jest.requireActual<typeof import("../testUtils")>("../testUtils");
const { useGlobalState } = jest.requireActual<
  typeof import("@/app/contexts/GlobalState")
>("@/app/contexts/GlobalState");
const { AgentApprovalPrompt } = jest.requireActual<
  typeof import("../ChatInput/AgentApprovalPrompt")
>("../ChatInput/AgentApprovalPrompt");

const { useComposerActions, useComposerInput } = jest.requireActual<
  typeof import("@/app/contexts/ComposerState")
>("@/app/contexts/ComposerState");
const mockUseAuth = require("@workos-inc/authkit-nextjs/components").useAuth;
const defaultAuth = mockUseAuth();
const originalFetch = global.fetch;
const ForkDraftSetter = () => {
  const { setInput } = useComposerActions();
  useEffect(() => setInput("continue"), [setInput]);
  return null;
};
const RecoveryDraftProbe = () => (
  <output data-testid="recovery-draft">{useComposerInput()}</output>
);
const RecoveryComputerPicker = () => {
  const { setSandboxPreference } = useGlobalState();
  return (
    <>
      <button onClick={() => setSandboxPreference("desktop")}>
        Use Local QA
      </button>
      <button onClick={() => setSandboxPreference("e2b")}>Use Cloud QA</button>
    </>
  );
};
const RecoveryQueueProbe = () => {
  const { queueMessage, messageQueue } = useGlobalState();
  return (
    <>
      <button onClick={() => queueMessage("queued after recovery")}>
        Queue recovery draft
      </button>
      <output data-testid="recovery-queue">{messageQueue.length}</output>
    </>
  );
};

const SelectedComputerProbe = () => {
  const { sandboxPreference, initializeNewChat } = useGlobalState();
  return (
    <>
      <output data-testid="selected-computer">{sandboxPreference}</output>
      <button onClick={initializeNewChat}>Start fresh chat</button>
    </>
  );
};

const ComputerSelectionHistory = ({ selections }: { selections: string[] }) => {
  const { sandboxPreference } = useGlobalState();
  useEffect(() => {
    selections.push(sandboxPreference);
  }, [sandboxPreference, selections]);
  return <SelectedComputerProbe />;
};

const DisconnectedQueueHarness = () => {
  const { setChatMode, setSandboxPreference, queueMessage, messageQueue } =
    useGlobalState();
  useEffect(() => {
    setChatMode("agent");
    setSandboxPreference("desktop");
  }, [setChatMode, setSandboxPreference]);
  return (
    <>
      <button onClick={() => queueMessage("continue")}>Queue continue</button>
      <output data-testid="pending-queue">{messageQueue.length}</output>
    </>
  );
};

// Queues an Ask follow-up; the test controls mode/status via mockDesktopState.
const AskQueueHarness = () => {
  const { setSandboxPreference, queueMessage, messageQueue } = useGlobalState();
  useEffect(() => {
    setSandboxPreference("desktop");
  }, [setSandboxPreference]);
  return (
    <>
      <button onClick={() => queueMessage("continue")}>Queue continue</button>
      <output data-testid="pending-queue">{messageQueue.length}</output>
    </>
  );
};

const QueueEditingHarness = ({
  mode = "agent",
  files,
}: {
  mode?: "agent" | "ask";
  files?: FileMessagePart[];
}) => {
  const {
    messageQueue,
    queueMessage,
    setChatMode,
    updateQueuedMessage,
    setEditingQueuedMessageId,
  } = useGlobalState();
  const hasSetActualEditingId = useRef(false);

  useEffect(() => {
    setChatMode(mode);
    queueMessage("original queued message", files);
    setEditingQueuedMessageId("queued-message-id");
  }, [queueMessage, setEditingQueuedMessageId, setChatMode, mode, files]);

  useEffect(() => {
    if (messageQueue[0] && !hasSetActualEditingId.current) {
      hasSetActualEditingId.current = true;
      setEditingQueuedMessageId(messageQueue[0].id);
    }
  }, [messageQueue, setEditingQueuedMessageId]);

  const saveEdit = () => {
    const queuedMessage = messageQueue[0];
    if (!queuedMessage) return;

    updateQueuedMessage(queuedMessage.id, "updated queued message");
    setEditingQueuedMessageId(null);
  };

  return (
    <>
      <div data-testid="queue-state">Queued: {messageQueue.length}</div>
      <button type="button" onClick={saveEdit}>
        Save queued edit
      </button>
    </>
  );
};

const ChatTitleHandoffHarness = ({
  persistedTitle,
  titleManuallyEdited,
}: {
  persistedTitle: string;
  titleManuallyEdited?: boolean;
}) => {
  const [chatTitle, setStreamedTitle] = useStreamedChatTitle(
    persistedTitle,
    titleManuallyEdited,
  );

  return (
    <>
      <div data-testid="chat-title">{chatTitle}</div>
      <button type="button" onClick={() => setStreamedTitle("Generated title")}>
        Stream generated title
      </button>
    </>
  );
};

const OpenComputerSidebarHarness = () => {
  const { openSidebar, sidebarOpen } = useGlobalState();

  return (
    <>
      <span data-testid="computer-open-state">
        {sidebarOpen ? "open" : "closed"}
      </span>
      <button
        type="button"
        onClick={() =>
          openSidebar({
            command: "echo ready",
            output: "ready",
            isExecuting: false,
            toolCallId: "responsive-layout-test",
          })
        }
      >
        Open Computer
      </button>
    </>
  );
};

describe("Chat Component Integration", () => {
  let mockUseChat: jest.Mock;

  afterAll(() => {
    window.matchMedia = originalMatchMedia;
    global.fetch = originalFetch;
  });

  beforeEach(() => {
    mockSelectedComputerTab = false;
    window.history.replaceState({}, "", "/");
    jest.clearAllMocks();
    require("@/hooks/use-mobile").useIsMobile.mockReturnValue(false);
    mockBranchChat.mockReset();
    mockUseAuth.mockReturnValue(defaultAuth);
    global.fetch = originalFetch;
    const convexReact = require("convex/react");
    convexReact.resetMockConvexAuth?.();
    convexReact.resetMockConvexQueries?.();
    mockRouteParams = {};
    mockRestoredChat = undefined;
    mockChatQueryResult = undefined;
    mockDesktopState = {};
    mockIsAtBottom = true;
    mockLocalConnections = undefined;
    mockUseRealChatHandlers = false;
    mockSubmittedFollowUp = undefined;
    mockEditableFollowUps = false;
    mockSavedGoal = null;
    mockBrowserHandoffSession = null;
    window.localStorage.clear();
    mockComputerOverlayMedia = false;
    mockOverlayListeners.clear();
    window.matchMedia = jest.fn(
      (query: string) =>
        ({
          get matches() {
            return query === "(max-width: 949px)" && mockComputerOverlayMedia;
          },
          media: query,
          onchange: null,
          addEventListener: jest.fn((_event: string, listener: () => void) => {
            if (query === "(max-width: 949px)")
              mockOverlayListeners.add(listener);
          }),
          removeEventListener: jest.fn(),
          addListener: jest.fn(),
          removeListener: jest.fn(),
          dispatchEvent: jest.fn(),
        }) as MediaQueryList,
    );
    const { useChat } = require("@ai-sdk/react");
    mockUseChat = useChat as jest.Mock;

    mockUseChat.mockReturnValue({
      messages: [],
      sendMessage: mockSendMessage,
      setMessages: mockSetMessages,
      clearError: mockClearError,
      status: "ready",
      stop: mockStop,
      error: null,
      regenerate: mockRegenerate,
      resumeStream: mockResumeStream,
    });
  });

  describe("Basic Rendering", () => {
    it("holds Cloud sends during recovery and keeps the draft for an explicit send after verification", async () => {
      jest.useFakeTimers();
      try {
        mockUseRealChatHandlers = true;
        mockDesktopState = {
          chatMode: "agent",
          sandboxPreference: "e2b",
          subscription: "pro",
        };
        global.fetch = jest.fn<typeof fetch>().mockResolvedValue({
          ok: true,
          json: async () => ({ status: "recovering", step: "backup_created" }),
        } as Response);
        render(
          <TestWrapper>
            <Chat autoResume={false} />
            <ForkDraftSetter />
            <RecoveryDraftProbe />
          </TestWrapper>,
        );
        await screen.findByText(/Saving the recovered environment/);
        fireEvent.click(
          screen.getByRole("button", { name: "Submit test message" }),
        );
        await act(async () => {});
        expect(mockSendMessage).not.toHaveBeenCalled();
        expect(screen.getByTestId("recovery-draft")).toHaveTextContent(
          "continue",
        );
        jest.mocked(global.fetch).mockResolvedValue({
          ok: true,
          json: async () => ({ status: "recovered" }),
        } as Response);
        await act(async () => jest.advanceTimersByTimeAsync(5000));
        expect(screen.getByText(/Workspace ready/)).toBeVisible();
        expect(mockSendMessage).not.toHaveBeenCalled();
        expect(screen.getByTestId("recovery-draft")).toHaveTextContent(
          "continue",
        );
        fireEvent.click(
          screen.getByRole("button", { name: "Submit test message" }),
        );
        await waitFor(() => expect(mockSendMessage).toHaveBeenCalledTimes(1));
        expect(screen.getByTestId("recovery-draft")).toBeEmptyDOMElement();
      } finally {
        jest.useRealTimers();
      }
    });

    it("does not automatically release queued work when workspace recovery finishes", async () => {
      jest.useFakeTimers();
      try {
        mockUseRealChatHandlers = true;
        mockDesktopState = {
          chatMode: "agent",
          sandboxPreference: "e2b",
          subscription: "pro",
        };
        global.fetch = jest.fn<typeof fetch>().mockResolvedValue({
          ok: true,
          json: async () => ({ status: "recovering", step: "backup_created" }),
        } as Response);
        render(
          <TestWrapper>
            <Chat autoResume={false} />
            <RecoveryQueueProbe />
          </TestWrapper>,
        );
        await screen.findByText(/Saving the recovered environment/);
        fireEvent.click(
          screen.getByRole("button", { name: "Queue recovery draft" }),
        );
        jest.mocked(global.fetch).mockResolvedValue({
          ok: true,
          json: async () => ({ status: "recovered" }),
        } as Response);
        await act(async () => jest.advanceTimersByTimeAsync(5000));
        expect(screen.getByText(/Workspace ready/)).toBeVisible();
        expect(mockSendMessage).not.toHaveBeenCalled();
        expect(screen.getByTestId("recovery-queue")).toHaveTextContent("1");
      } finally {
        jest.useRealTimers();
      }
    });

    it("preserves a Local fork's pending send while its saved computer loads during Cloud recovery", async () => {
      mockDesktopState = {
        chatMode: "agent",
        subscription: "pro",
      };
      global.fetch = jest.fn<typeof fetch>().mockResolvedValue({
        ok: true,
        json: async () => ({ status: "recovering", step: "backup_created" }),
      } as Response);
      const view = () => (
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view());
      await screen.findByText(/Saving the recovered environment/);
      mockRouteParams = { id: "local-fork" };
      sessionStorage.setItem("autoSendChatId", "local-fork");
      await act(async () => rerender(view()));
      expect(sessionStorage.getItem("autoSendChatId")).toBe("local-fork");
      mockRestoredChat = {
        id: "local-fork",
        sandbox_type: "desktop",
        default_model_slug: "agent",
      };
      await act(async () => rerender(view()));
      expect(sessionStorage.getItem("autoSendChatId")).toBe("local-fork");
      sessionStorage.removeItem("autoSendChatId");
    });

    it("requires a new explicit send when recovery finishes before a Cloud fork's computer loads", async () => {
      jest.useFakeTimers();
      try {
        mockUseRealChatHandlers = true;
        mockDesktopState = { chatMode: "agent", subscription: "pro" };
        mockRouteParams = { id: "cloud-fork" };
        sessionStorage.setItem("autoSendChatId", "cloud-fork");
        global.fetch = jest.fn<typeof fetch>().mockResolvedValue({
          ok: true,
          json: async () => ({ status: "recovering", step: "backup_created" }),
        } as Response);
        const view = () => (
          <TestWrapper>
            <ForkDraftSetter />
            <Chat autoResume={false} />
            <RecoveryDraftProbe />
          </TestWrapper>
        );
        const { rerender } = render(view());
        await screen.findByText(/Saving the recovered environment/);
        jest.mocked(global.fetch).mockResolvedValue({
          ok: true,
          json: async () => ({ status: "recovered" }),
        } as Response);
        await act(async () => jest.advanceTimersByTimeAsync(5000));
        mockRestoredChat = {
          id: "cloud-fork",
          sandbox_type: "e2b",
          default_model_slug: "agent",
        };
        mockUseChat.mockReturnValue({
          messages: [
            {
              id: "original",
              role: "user",
              parts: [{ type: "text", text: "original" }],
            },
          ],
          sendMessage: mockSendMessage,
          setMessages: mockSetMessages,
          status: "ready",
          stop: mockStop,
          error: null,
          regenerate: mockRegenerate,
          resumeStream: mockResumeStream,
        });
        await act(async () => rerender(view()));
        expect(mockSendMessage).not.toHaveBeenCalled();
        expect(sessionStorage.getItem("autoSendChatId")).toBeNull();
        expect(screen.getByTestId("recovery-draft")).toHaveTextContent(
          "continue",
        );
      } finally {
        sessionStorage.removeItem("autoSendChatId");
        jest.useRealTimers();
      }
    });

    it("waits for fresh recovery status when switching back from Local to Cloud", async () => {
      mockUseRealChatHandlers = true;
      mockDesktopState = { chatMode: "agent", subscription: "pro" };
      global.fetch = jest.fn<typeof fetch>().mockResolvedValue({
        ok: true,
        json: async () => ({ status: "hidden" }),
      } as Response);
      render(
        <TestWrapper>
          <Chat autoResume={false} />
          <ForkDraftSetter />
          <RecoveryDraftProbe />
          <RecoveryComputerPicker />
        </TestWrapper>,
      );
      await act(async () => {});
      fireEvent.click(screen.getByRole("button", { name: "Use Local QA" }));
      let resolveStatus!: (value: Response) => void;
      jest.mocked(global.fetch).mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveStatus = resolve;
          }),
      );
      fireEvent.click(screen.getByRole("button", { name: "Use Cloud QA" }));
      fireEvent.click(
        screen.getByRole("button", { name: "Submit test message" }),
      );
      await act(async () => {});
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(screen.getByTestId("recovery-draft")).toHaveTextContent(
        "continue",
      );
      await act(async () =>
        resolveStatus({
          ok: true,
          json: async () => ({ status: "hidden" }),
        } as Response),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Submit test message" }),
      );
      await waitFor(() => expect(mockSendMessage).toHaveBeenCalledTimes(1));
      expect(screen.getByTestId("recovery-draft")).toBeEmptyDOMElement();
    });

    it("preserves live draft and focus across folding and the first message", () => {
      const view = () => (
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view());
      const input = screen.getByRole("textbox", { name: "Test draft" });
      fireEvent.change(input, { target: { value: "Unsaved fold draft" } });
      input.focus();
      const { useIsMobile } = require("@/hooks/use-mobile");
      for (const mobile of [true, false, true]) {
        useIsMobile.mockReturnValue(mobile);
        rerender(view());
        expect(screen.getByRole("textbox", { name: "Test draft" })).toHaveValue(
          "Unsaved fold draft",
        );
        expect(input).toHaveFocus();
      }
      mockUseChat.mockReturnValue({
        ...mockUseChat(),
        messages: [
          {
            id: "first-message",
            role: "user",
            parts: [{ type: "text", text: "Hello" }],
          },
        ],
      });
      rerender(view());
      expect(screen.getByRole("textbox", { name: "Test draft" })).toHaveValue(
        "Unsaved fold draft",
      );
      expect(input).toHaveFocus();
    });

    it.each([
      [
        new ConvexError({ code: "BRANCH_HISTORY_TOO_LARGE" }),
        "This task is too large to branch at this message. Try branching from an earlier message. Your original task is unchanged.",
      ],
      [
        new ConvexError({ code: "UNAUTHORIZED", message: "private details" }),
        "Failed to branch task. Please try again.",
      ],
    ])(
      "shows safe branch guidance without navigating on failure (%#)",
      async (error, expected) => {
        const toastError = jest.spyOn(toast, "error");
        mockBranchChat.mockRejectedValueOnce(error);
        mockUseChat.mockReturnValue({
          messages: [
            {
              id: "assistant-1",
              role: "assistant",
              parts: [{ type: "text", text: "Answer" }],
            },
          ],
          sendMessage: mockSendMessage,
          setMessages: mockSetMessages,
          status: "ready",
          stop: mockStop,
        });
        render(
          <TestWrapper>
            <Chat autoResume={false} />
          </TestWrapper>,
        );

        fireEvent.click(screen.getByRole("button", { name: "Branch message" }));
        await waitFor(() => expect(toastError).toHaveBeenCalledWith(expected));
        expect(mockBranchChat).toHaveBeenCalledTimes(1);
        expect(mockBranchChat).toHaveBeenCalledWith({
          messageId: "assistant-1",
        });
        expect(mockRouterPush).not.toHaveBeenCalled();
        expect(screen.getByTestId("messages-component")).toHaveTextContent(
          "1 messages",
        );
        toastError.mockRestore();
      },
    );

    it("still navigates to a successfully created branch", async () => {
      mockBranchChat.mockResolvedValueOnce("new-branch");
      mockUseChat.mockReturnValue({
        messages: [
          {
            id: "assistant-1",
            role: "assistant",
            parts: [{ type: "text", text: "Answer" }],
          },
        ],
        sendMessage: mockSendMessage,
        setMessages: mockSetMessages,
        status: "ready",
        stop: mockStop,
      });
      render(
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Branch message" }));
      await waitFor(() =>
        expect(mockRouterPush).toHaveBeenCalledWith("/c/new-branch"),
      );
      expect(mockBranchChat).toHaveBeenCalledTimes(1);
    });

    it("releases a persisted streamed title so later manual renames stay visible", () => {
      const { rerender } = render(
        <ChatTitleHandoffHarness persistedTitle="Original prompt" />,
      );

      fireEvent.click(
        screen.getByRole("button", { name: "Stream generated title" }),
      );
      expect(screen.getByTestId("chat-title")).toHaveTextContent(
        "Generated title",
      );

      rerender(<ChatTitleHandoffHarness persistedTitle="Generated title" />);
      expect(screen.getByTestId("chat-title")).toHaveTextContent(
        "Generated title",
      );

      rerender(<ChatTitleHandoffHarness persistedTitle="Renamed title" />);
      expect(screen.getByTestId("chat-title")).toHaveTextContent(
        "Renamed title",
      );
    });

    it("shows a manual rename over a pending or late streamed title", () => {
      const { rerender } = render(
        <ChatTitleHandoffHarness persistedTitle="New Chat" />,
      );

      fireEvent.click(
        screen.getByRole("button", { name: "Stream generated title" }),
      );
      expect(screen.getByTestId("chat-title")).toHaveTextContent(
        "Generated title",
      );

      // The rename keeps the placeholder text, so the persisted string alone
      // does not change; only the manual marker does.
      rerender(
        <ChatTitleHandoffHarness
          persistedTitle="New Chat"
          titleManuallyEdited
        />,
      );
      expect(screen.getByTestId("chat-title")).toHaveTextContent("New Chat");

      fireEvent.click(
        screen.getByRole("button", { name: "Stream generated title" }),
      );
      expect(screen.getByTestId("chat-title")).toHaveTextContent("New Chat");
    });

    it("should render new chat with welcome message", () => {
      render(
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>,
      );

      expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument();
    });

    it.each(["desktop", "tauri", "missing-remote"])(
      "restores %s from a reopened task without waiting for connections or selecting Cloud",
      async (sandboxType) => {
        mockRouteParams = { id: "reopened-task" };
        mockRestoredChat = {
          id: "reopened-task",
          sandbox_type: sandboxType,
          default_model_slug: "agent",
        };
        render(
          <TestWrapper>
            <Chat autoResume={false} />
            <SelectedComputerProbe />
          </TestWrapper>,
        );
        await waitFor(() =>
          expect(screen.getByTestId("selected-computer")).toHaveTextContent(
            sandboxType === "tauri" ? "desktop" : sandboxType,
          ),
        );
      },
    );

    it.each([undefined, "", "e2b", "desktop", "tauri", "missing-remote"])(
      "restores a free Desktop task (%s) without a transient Cloud selection",
      async (sandboxType) => {
        window.localStorage.setItem("sandbox-preference", "desktop");
        mockDesktopState = {
          freeDesktopAgentOnlyActive: true,
          desktopBridgeActive: true,
          localConnections: [],
        };
        mockRouteParams = { id: "first-desktop-task" };
        mockRestoredChat = {
          id: "first-desktop-task",
          sandbox_type: "desktop",
          default_model_slug: "agent",
        };
        const selections: string[] = [];
        const ui = () => (
          <TestWrapper>
            <Chat autoResume={false} />
            <ComputerSelectionHistory selections={selections} />
          </TestWrapper>
        );
        const { rerender } = render(ui());
        await waitFor(() =>
          expect(screen.getByTestId("selected-computer")).toHaveTextContent(
            "desktop",
          ),
        );

        mockRouteParams = { id: "second-task" };
        mockRestoredChat = {
          id: "second-task",
          sandbox_type: sandboxType,
          default_model_slug: "agent",
        };
        rerender(ui());
        await waitFor(() =>
          expect(screen.getByTestId("selected-computer")).toHaveTextContent(
            sandboxType === "missing-remote" ? "missing-remote" : "desktop",
          ),
        );
        expect(selections).not.toContain("e2b");
        expect(localStorage.getItem("sandbox-preference")).toBe("desktop");
      },
    );

    it.each([undefined, "e2b", "desktop", "missing-remote"])(
      "restores free Desktop sandbox %s across pending connection discovery",
      async (sandboxType) => {
        window.localStorage.setItem("sandbox-preference", "desktop");
        mockDesktopState = {
          freeDesktopAgentOnlyActive: true,
          desktopBridgeActive: false,
          localConnections: undefined,
        };
        mockRouteParams = { id: "discovery-task" };
        mockRestoredChat = {
          id: "discovery-task",
          sandbox_type: sandboxType,
          default_model_slug: "agent",
        };
        const selections: string[] = [];
        const ui = () => (
          <TestWrapper>
            <Chat autoResume={false} />
            <ComputerSelectionHistory selections={selections} />
          </TestWrapper>
        );
        const { rerender } = render(ui());
        expect(screen.getByTestId("selected-computer")).toHaveTextContent(
          sandboxType === "missing-remote" ? "missing-remote" : "desktop",
        );

        mockDesktopState = {
          ...mockDesktopState,
          localConnections: [
            { connectionId: "available-remote", isDesktop: false },
          ],
        };
        rerender(ui());
        const expectedPreference =
          !sandboxType || sandboxType === "e2b" ? "desktop" : sandboxType;
        await waitFor(() =>
          expect(screen.getByTestId("selected-computer")).toHaveTextContent(
            expectedPreference,
          ),
        );
        expect(selections).not.toContain("e2b");
        expect(localStorage.getItem("sandbox-preference")).toBe("desktop");
      },
    );

    it.each(["button", "route"])(
      "keeps the new-chat default after visiting Desktop and Cloud tasks (%s)",
      async (navigation) => {
        window.localStorage.setItem(
          "sandbox-preference",
          "my-default-computer",
        );
        mockLocalConnections = [];
        mockRouteParams = { id: "desktop-task" };
        mockRestoredChat = {
          id: "desktop-task",
          sandbox_type: "desktop",
          default_model_slug: "agent",
        };
        const ui = () => (
          <TestWrapper>
            <Chat autoResume={false} />
            <SelectedComputerProbe />
          </TestWrapper>
        );
        const { rerender } = render(ui());
        await waitFor(() =>
          expect(screen.getByTestId("selected-computer")).toHaveTextContent(
            "desktop",
          ),
        );
        expect(localStorage.getItem("sandbox-preference")).toBe(
          "my-default-computer",
        );
        mockRouteParams = { id: "cloud-task" };
        mockRestoredChat = {
          id: "cloud-task",
          sandbox_type: "e2b",
          default_model_slug: "agent",
        };
        rerender(ui());
        await waitFor(() =>
          expect(screen.getByTestId("selected-computer")).toHaveTextContent(
            "e2b",
          ),
        );
        expect(localStorage.getItem("sandbox-preference")).toBe(
          "my-default-computer",
        );
        if (navigation === "button")
          fireEvent.click(
            screen.getByRole("button", { name: "Start fresh chat" }),
          );
        else {
          mockRouteParams = {};
          mockRestoredChat = undefined;
          rerender(ui());
        }
        await waitFor(() =>
          expect(screen.getByTestId("selected-computer")).toHaveTextContent(
            "my-default-computer",
          ),
        );
        expect(mockSendMessage).not.toHaveBeenCalled();
      },
    );

    it("keeps the useChat message snapshot stable across unrelated renders", () => {
      const { result, rerender } = renderHook(() =>
        useServerMessages(undefined),
      );
      const firstMessages = result.current;
      expect(Array.isArray(firstMessages)).toBe(true);

      rerender();

      expect(result.current).toBe(firstMessages);
    });

    it("keeps an existing chat loading while Convex auth is still loading", () => {
      expect(
        getExistingChatLoadState({
          isExistingChat: true,
          hasMessages: false,
          isConvexAuthLoading: true,
          isConvexAuthenticated: false,
          shouldFetchMessages: false,
          chatData: null,
          paginationStatus: "Exhausted",
          hasPaginatedMessageResults: false,
          awaitingServerChat: false,
        }),
      ).toEqual({
        isInitialExistingChatLoad: true,
        isChatNotFound: false,
      });
    });

    it("keeps an existing chat loading while the first message page is loading", () => {
      expect(
        getExistingChatLoadState({
          isExistingChat: true,
          hasMessages: false,
          isConvexAuthLoading: false,
          isConvexAuthenticated: true,
          shouldFetchMessages: true,
          chatData: null,
          paginationStatus: "LoadingFirstPage",
          hasPaginatedMessageResults: false,
          awaitingServerChat: false,
        }),
      ).toEqual({
        isInitialExistingChatLoad: true,
        isChatNotFound: false,
      });
    });

    it("does not show not found when messages resolved before chat metadata recovers", () => {
      expect(
        getExistingChatLoadState({
          isExistingChat: true,
          hasMessages: false,
          isConvexAuthLoading: false,
          isConvexAuthenticated: true,
          shouldFetchMessages: true,
          chatData: null,
          paginationStatus: "Exhausted",
          hasPaginatedMessageResults: true,
          awaitingServerChat: false,
        }),
      ).toEqual({
        isInitialExistingChatLoad: false,
        isChatNotFound: false,
      });
    });

    it("shows chat not found after auth and messages resolve empty", () => {
      expect(
        getExistingChatLoadState({
          isExistingChat: true,
          hasMessages: false,
          isConvexAuthLoading: false,
          isConvexAuthenticated: true,
          shouldFetchMessages: true,
          chatData: null,
          paginationStatus: "Exhausted",
          hasPaginatedMessageResults: false,
          awaitingServerChat: false,
        }),
      ).toEqual({
        isInitialExistingChatLoad: false,
        isChatNotFound: true,
      });
    });

    it("derives a stored approval prompt from operation and target only", () => {
      expect(
        getStoredAgentApprovalRequest({
          active_agent_approval_pending: true,
          active_agent_approval_request: {
            approvalId: "approval-1",
            toolCallId: "tool-1",
            operation: "terminal_execute",
            target: "ping -c 4 hackerone.com",
            justification: "Check whether the target host is reachable.",
            prefixRule: ["ping", "-c", "4"],
            createdAt: 123,
            autoReview: {
              verdict: "ask_user",
              riskCategory: "scope_expansion",
              rationale: "The referenced script contents are not visible.",
              rolloutPhase: "enforce",
            },
          },
        }),
      ).toEqual({
        approvalId: "approval-1",
        toolCallId: "tool-1",
        operation: "terminal_execute",
        title: "Allow HackerAI to run this terminal command?",
        target: "ping -c 4 hackerone.com",
        justification: "Check whether the target host is reachable.",
        prefixRule: ["ping", "-c", "4"],
        detail: "Approve to continue, or deny to stop this command.",
        kind: "terminal",
        createdAt: 123,
        autoReview: {
          verdict: "ask_user",
          riskCategory: "scope_expansion",
          rationale: "The referenced script contents are not visible.",
          rolloutPhase: "enforce",
        },
      });
    });

    it("drops a malformed stored Auto review summary", () => {
      expect(
        getStoredAgentApprovalRequest({
          active_agent_approval_pending: true,
          active_agent_approval_request: {
            approvalId: "approval-1",
            toolCallId: "tool-1",
            operation: "terminal_execute",
            autoReview: {
              verdict: "approve_everything",
              riskCategory: "routine",
              rationale: "Invalid verdict.",
              rolloutPhase: "enforce",
            },
          },
        })?.autoReview,
      ).toBeUndefined();
    });

    it("keeps the run's recorded permission mode and drops an unknown one", () => {
      const storedRunMode = (runPermissionMode: unknown) =>
        getStoredAgentApprovalRequest({
          active_agent_approval_pending: true,
          active_agent_approval_request: {
            approvalId: "approval-1",
            toolCallId: "tool-1",
            operation: "terminal_execute",
            runPermissionMode,
          },
        })?.runPermissionMode;

      // The approval card compares this with the selector's next-message mode.
      expect(storedRunMode("ask_approval")).toBe("ask_approval");
      expect(storedRunMode("bypass_everything")).toBeUndefined();
    });

    it("keeps the explicit host safety-check marker", () => {
      const stored = getStoredAgentApprovalRequest({
        active_agent_approval_pending: true,
        active_agent_approval_request: {
          approvalId: "approval-1",
          toolCallId: "tool-1",
          operation: "terminal_execute",
          runPermissionMode: "full_access",
          isHostSafetyCheck: true,
        },
      });

      expect(stored?.isHostSafetyCheck).toBe(true);
    });
  });

  it.each([true, false])(
    "reconciles a completed answer past an omitted Resume prompt only when hidden=%s",
    async (hidden) => {
      const convexReact = require("convex/react");
      mockRouteParams = { id: "resume-sync" };
      mockDesktopState = { chatMode: "agent", sandboxPreference: "desktop" };
      mockRestoredChat = {
        id: "resume-sync",
        default_model_slug: "agent",
        sandbox_type: "desktop",
      };
      const user = {
        id: "original",
        role: "user",
        parts: [{ type: "text", text: "Create my file" }],
      };
      const stopped = {
        id: "stopped",
        role: "assistant",
        parts: [{ type: "text", text: "Saved checkpoint" }],
      };
      const completed = {
        id: "completed",
        role: "assistant",
        parts: [{ type: "text", text: "DONE with the saved file" }],
      };
      mockUseChat.mockReturnValue({
        ...mockUseChat(),
        status: "ready",
        messages: [
          user,
          stopped,
          {
            id: "resume-prompt",
            role: "user",
            parts: [{ type: "text", text: "Continue" }],
            metadata: hidden ? { isAutoContinue: true } : undefined,
          },
        ],
      });
      convexReact.setMockPaginatedQueryResult({
        results: [completed, stopped, user].map((m, i) => ({
          ...m,
          chat_id: "resume-sync",
          created_at: 3000 - i * 1000,
        })),
        status: "Exhausted",
        loadMore: jest.fn(),
        isLoading: false,
      });
      render(
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      await act(async () => {});
      const completedApplied = mockSetMessages.mock.calls.some(
        ([value]) =>
          Array.isArray(value) &&
          value.some((m: { id: string }) => m.id === "completed"),
      );
      expect(completedApplied).toBe(hidden);
    },
  );

  it("preserves streamed question restrictions without resurrecting cleared waits", async () => {
    mockRouteParams = { id: "wait-chat" };
    mockLocalConnections = [];
    mockRestoredChat = {
      id: "wait-chat",
      sandbox_type: "desktop",
      default_model_slug: "agent",
      active_trigger_run_id: "run-wait",
    };
    const questions = [
      {
        id: "choice",
        header: "Choice",
        question: "Alpha?",
        options: [{ value: "alpha", label: "Alpha" }],
        allowCustomAnswer: false,
      },
    ];
    const part = {
      type: "tool-wait_for_user",
      toolCallId: "wait-1",
      state: "input-available",
      input: { questions } as Record<string, unknown>,
    };
    const stream = {
      ...mockUseChat(),
      status: "streaming",
      messages: [{ id: "response", role: "assistant", parts: [part] }],
    };
    mockUseChat.mockReturnValue(stream);
    const view = () => (
      <TestWrapper>
        <Chat autoResume={false} />
      </TestWrapper>
    );
    const { rerender } = render(view());
    expect(mockChatInputProps.pendingUserWait?.toolCallId).toBe("wait-1");
    expect(mockChatInputProps.pendingUserWait?.questions).toEqual(questions);
    expect(mockChatInputProps.pendingUserWait?.published).toBeUndefined();
    expect(mockChatHandlerArgs.sendDisabledReason).toBeTruthy();
    mockRestoredChat.active_agent_user_wait = {
      runId: "run-wait",
      toolCallId: "wait-1",
      status: "waiting",
      questions,
    };
    await act(async () => rerender(view()));
    expect(mockChatInputProps.pendingUserWait?.published).toBe(true);
    expect(mockChatInputProps.pendingUserWait?.questions).toEqual(questions);
    expect(mockChatHandlerArgs.sendDisabledReason).toBeTruthy();
    delete mockRestoredChat.active_agent_user_wait;
    await act(async () => rerender(view()));
    expect(mockChatInputProps.pendingUserWait).toBeUndefined();

    // A genuinely new tool call can still appear before its subscription.
    part.toolCallId = "wait-2";
    part.input = {};
    await act(async () => rerender(view()));
    expect(mockChatInputProps.pendingUserWait?.toolCallId).toBe("wait-2");
    expect(mockChatInputProps.pendingUserWait?.questions).toBeUndefined();
    part.input = { questions: [{ ...questions[0], options: [] }] };
    await act(async () => rerender(view()));
    expect(mockChatInputProps.pendingUserWait?.questions).toBeUndefined();
    mockChatHandlerArgs.hasManuallyStoppedRef.current = true;
    await act(async () => rerender(view()));
    expect(mockChatInputProps.pendingUserWait).toBeUndefined();
    mockChatHandlerArgs.hasManuallyStoppedRef.current = false;
    mockUseChat.mockReturnValue({ ...stream, status: "ready" });
    await act(async () => rerender(view()));
    expect(mockChatInputProps.pendingUserWait).toBeUndefined();
  });

  it("waits for the saved chat mode before restoring predictions", async () => {
    mockRouteParams = { id: "restore-prediction-mode" };
    mockUseChat.mockReturnValue({
      ...mockUseChat(),
      messages: [
        {
          id: "answer",
          role: "assistant",
          parts: [{ type: "text", text: "Saved answer" }],
        },
      ],
    });
    const view = () => (
      <TestWrapper>
        <Chat autoResume={false} />
      </TestWrapper>
    );
    const { rerender } = render(view());
    expect(mockChatInputProps.predictionModeReady).toBe(false);
    mockRestoredChat = {
      id: "restore-prediction-mode",
      default_model_slug: "agent",
    };
    await act(async () => rerender(view()));
    expect(mockChatInputProps.predictionModeReady).toBe(true);
  });

  describe("Prediction completion ownership", () => {
    const userB = {
      id: "user-b",
      role: "user",
      parts: [{ type: "text", text: "Current task" }],
    };
    const answerB = {
      id: "answer-b",
      role: "assistant",
      parts: [{ type: "text", text: "Current answer" }],
    };
    const userA = { ...userB, id: "user-a" };
    const answerA = { ...answerB, id: "answer-a" };
    const mount = () => {
      mockRouteParams = { id: "chat-b" };
      mockUseChat.mockReturnValue({
        ...mockUseChat(),
        messages: [userB, answerB],
      });
      render(
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      const finish = () =>
        (
          mockUseChat.mock.calls.at(-1)![0] as {
            onFinish: (result: Record<string, unknown>) => void;
          }
        ).onFinish;
      act(() =>
        finish()({
          isAbort: false,
          isError: false,
          message: answerB,
          messages: [userB, answerB],
        }),
      );
      expect(mockChatInputProps.completedPredictionTurn).toEqual({
        chatId: "chat-b",
        messageId: "answer-b",
      });
      return finish;
    };
    it.each([
      { isAbort: true, isError: false },
      { isAbort: false, isError: true },
      { isAbort: false, isError: false },
    ])(
      "ignores a previous task's late finish in the latest callback: %j",
      (outcome) => {
        const finish = mount();
        act(() =>
          finish()({
            ...outcome,
            message: answerA,
            messages: [userA, answerA],
          }),
        );
        expect(mockChatInputProps.completedPredictionTurn).toEqual({
          chatId: "chat-b",
          messageId: "answer-b",
        });
        expect(mockChatInputProps.interruptedPredictionTurn).toBeNull();
      },
    );
    it.each([
      { isAbort: true, isError: false },
      { isAbort: false, isError: true },
    ])(
      "clears current-task lineage before the assistant exists when visible messages lag: %j",
      (outcome) => {
        const finish = mount();
        act(() =>
          finish()({
            ...outcome,
            message: { ...answerB, id: "not-appended" },
            messages: [userB, answerB, { ...userB, id: "new-user-b" }],
          }),
        );
        expect(mockChatInputProps.completedPredictionTurn).toBeNull();
        expect(mockChatInputProps.interruptedPredictionTurn).toEqual({
          chatId: "chat-b",
        });
      },
    );
  });

  describe("Scroll to bottom", () => {
    it("scrolls from the composer overlay and hides at the bottom or with expanded todos", () => {
      mockIsAtBottom = false;
      mockUseChat.mockReturnValue({
        messages: [
          {
            id: "assistant-1",
            role: "assistant",
            parts: [{ type: "text", text: "Answer" }],
          },
        ],
        sendMessage: mockSendMessage,
        setMessages: mockSetMessages,
        status: "ready",
        stop: mockStop,
        error: null,
        regenerate: mockRegenerate,
        resumeStream: mockResumeStream,
      });
      const view = () => (
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view());
      const button = screen.getByRole("button", { name: "Scroll to bottom" });
      expect(
        button.closest("[data-chat-composer-overlay]"),
      ).toBeInTheDocument();
      fireEvent.click(button);
      expect(mockScrollToBottom).toHaveBeenCalledWith({ force: true });

      mockIsAtBottom = true;
      rerender(view());
      expect(
        screen.queryByRole("button", { name: "Scroll to bottom" }),
      ).toBeNull();

      mockIsAtBottom = false;
      mockDesktopState = { isTodoPanelExpanded: true };
      rerender(view());
      expect(
        screen.queryByRole("button", { name: "Scroll to bottom" }),
      ).toBeNull();
    });

    it("moves beside the mobile goal pill when it fits, never duplicating the button", async () => {
      const { useIsMobile } = require("@/hooks/use-mobile");
      const observers: ResizeObserverCallback[] = [];
      const originalResizeObserver = Object.getOwnPropertyDescriptor(
        globalThis,
        "ResizeObserver",
      );
      Object.defineProperty(globalThis, "ResizeObserver", {
        configurable: true,
        writable: true,
        value: class {
          constructor(callback: ResizeObserverCallback) {
            observers.push(callback);
          }
          observe() {}
          unobserve() {}
          disconnect() {}
        },
      });
      let pillRight = 200;
      const rectSpy = jest
        .spyOn(HTMLElement.prototype, "getBoundingClientRect")
        .mockImplementation(function (this: HTMLElement) {
          const right = this.matches('section[aria-label="Agent goal"]')
            ? 288
            : pillRight;
          return { right, height: 0 } as DOMRect;
        });
      try {
        useIsMobile.mockReturnValue(true);
        mockIsAtBottom = false;
        mockRouteParams = { id: "goal-chat" };
        mockRestoredChat = { id: "goal-chat", default_model_slug: "agent" };
        mockSavedGoal = {
          _id: "goal",
          state: "paused",
          objective: "Create marker",
          criteria: ["Marker exists"],
          evidence: [],
          reason: "Paused",
          updatedAt: 2000,
        };
        mockUseChat.mockReturnValue({
          ...mockUseChat(),
          messages: [
            {
              id: "assistant-1",
              role: "assistant",
              parts: [{ type: "text", text: "Answer" }],
            },
          ],
        });
        const view = () => (
          <TestWrapper>
            <Chat autoResume={false} />
          </TestWrapper>
        );
        const { rerender } = render(view());
        await act(async () => {});
        const goalRegion = screen.getByRole("region", { name: "Agent goal" });
        let buttons = screen.getAllByRole("button", {
          name: "Scroll to bottom",
        });
        expect(buttons).toHaveLength(1);
        expect(goalRegion).toContainElement(buttons[0]);
        fireEvent.click(buttons[0]);
        expect(mockScrollToBottom).toHaveBeenCalledWith({ force: true });

        // Not enough room beside the pill: restore the floating placement.
        pillRight = 260;
        act(() =>
          observers.forEach((callback) => callback([], {} as ResizeObserver)),
        );
        buttons = screen.getAllByRole("button", { name: "Scroll to bottom" });
        expect(buttons).toHaveLength(1);
        expect(goalRegion).not.toContainElement(buttons[0]);

        // Expanded todos still suppress it in either placement.
        pillRight = 200;
        act(() =>
          observers.forEach((callback) => callback([], {} as ResizeObserver)),
        );
        mockDesktopState = { isTodoPanelExpanded: true };
        rerender(view());
        expect(
          screen.queryByRole("button", { name: "Scroll to bottom" }),
        ).toBeNull();
      } finally {
        rectSpy.mockRestore();
        useIsMobile.mockReturnValue(false);
        if (originalResizeObserver)
          Object.defineProperty(
            globalThis,
            "ResizeObserver",
            originalResizeObserver,
          );
        else Reflect.deleteProperty(globalThis, "ResizeObserver");
      }
    });
  });

  describe("Message Display", () => {
    it.each([false, true])(
      "keeps a rejected panel resume reply on mobile=%s",
      async (mobile) => {
        const toastError = jest.spyOn(toast, "error");
        require("@/hooks/use-mobile").useIsMobile.mockReturnValue(mobile);
        mockDesktopState = {
          chatMode: "agent",
          subscription: "pro",
          sandboxPreference: "e2b",
        };
        mockRouteParams = { id: "goal-chat" };
        mockRestoredChat = { id: "goal-chat", default_model_slug: "agent" };
        mockSavedGoal = {
          _id: "goal",
          state: "blocked",
          generation: 4,
          objective: "Use my chosen color",
          criteria: [],
          evidence: [],
          runs: 1,
          sandboxPreference: "e2b",
          permissionMode: "full_access",
          selectedModel: "auto",
        };
        global.fetch = jest.fn<typeof fetch>().mockResolvedValue({
          ok: true,
          json: async () => ({ enabled: true }),
        } as Response);
        require("convex/react").useConvex().query.mockResolvedValueOnce(false);
        mockSendMessage.mockImplementationOnce(async () => {
          const options = mockUseChat.mock.calls.at(-1)![0] as {
            onError: (error: Error) => void;
          };
          const { ChatSDKError } = require("@/lib/errors");
          options.onError(
            new ChatSDKError(
              "bad_request:chat",
              "The goal changed. Reload before resuming.",
            ),
          );
        });
        render(
          <TestWrapper>
            <RecoveryQueueProbe />
            <Chat autoResume={false} />
          </TestWrapper>,
        );
        fireEvent.click(
          screen.getByRole("button", { name: "Queue recovery draft" }),
        );
        expect(screen.getByTestId("recovery-queue")).toHaveTextContent("1");
        const openDetails = () => {
          if (mobile) {
            fireEvent.click(
              screen.getByRole("button", { name: "Show goal controls" }),
            );
            fireEvent.click(screen.getByRole("button", { name: /Details/ }));
          } else
            fireEvent.click(
              screen.getByRole("button", { name: "Show goal details" }),
            );
        };
        openDetails();
        fireEvent.change(screen.getByRole("textbox", { name: "Goal reply" }), {
          target: { value: "Use blue" },
        });
        await waitFor(() =>
          expect(
            screen.getByRole("button", { name: "Resume goal" }),
          ).toBeEnabled(),
        );
        fireEvent.click(screen.getByRole("button", { name: "Resume goal" }));
        await waitFor(() =>
          expect(toastError).toHaveBeenCalledWith(
            "The goal changed. Reload before resuming.",
          ),
        );
        if (mobile)
          fireEvent.click(
            screen.getByRole("button", { name: "Show goal controls" }),
          );
        expect(screen.getByRole("textbox", { name: "Goal reply" })).toHaveValue(
          "Use blue",
        );
        expect(screen.getByRole("alert")).toHaveTextContent("The goal changed");
        expect(screen.getByTestId("recovery-queue")).toHaveTextContent("1");
        expect(mockSendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            id: expect.any(String),
            role: "user",
            parts: [
              {
                type: "text",
                text: "Resume goal: Use my chosen color\n\nUse blue",
              },
            ],
          }),
          expect.objectContaining({
            body: expect.objectContaining({
              goal: { action: "resume", expectedGeneration: 4 },
            }),
          }),
        );
        expect(mockClearError).toHaveBeenCalled();
        toastError.mockRestore();
      },
    );

    it("reports rejected editor continuation through goal admission", async () => {
      global.fetch = jest.fn<typeof fetch>().mockResolvedValue({
        ok: true,
        json: async () => ({ enabled: true }),
      } as Response);
      mockDesktopState = {
        chatMode: "agent",
        subscription: "pro",
        sandboxPreference: "e2b",
      };
      require("convex/react").useConvex().query.mockResolvedValueOnce(false);
      render(
        <TestWrapper>
          <OpenComputerSidebarHarness />
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Open Computer" }));
      await screen.findByTestId("computer-sidebar");
      await act(async () => {
        await expect(
          mockContinueGoal({
            objective: "Use blue",
            generation: 4,
            sandboxPreference: "e2b",
            permissionMode: "full_access",
            selectedModel: "auto",
          }),
        ).rejects.toThrow("Goal could not start");
      });
      expect(mockClearError).toHaveBeenCalled();
    });

    it("dismisses completed goals from saved user messages, not optimistic sends or assistant updates", async () => {
      const convexReact = require("convex/react");
      mockRouteParams = { id: "goal-chat" };
      mockRestoredChat = { id: "goal-chat", default_model_slug: "agent" };
      mockSavedGoal = {
        _id: "goal",
        state: "achieved",
        objective: "Create marker",
        criteria: ["Marker exists"],
        evidence: [],
        runs: 1,
        maxRuns: 3,
        achievedAt: 2000,
        updatedAt: 2000,
      };
      const original = {
        id: "original",
        chat_id: "goal-chat",
        role: "user",
        parts: [{ type: "text", text: "Create marker" }],
        created_at: 1000,
      };
      const followup = { ...original, id: "followup", created_at: 3000 };
      const saved = (results: unknown[]) =>
        convexReact.setMockPaginatedQueryResult({
          results,
          status: "Exhausted",
          loadMore: jest.fn(),
          isLoading: false,
        });
      saved([original]);
      mockUseChat.mockReturnValue({
        ...mockUseChat(),
        messages: [{ ...followup, metadata: { createdAt: 3000 } }],
        error: new Error("Send failed"),
      });
      const view = () => (
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender, unmount } = render(view());
      expect(
        screen.getByRole("button", { name: "Show goal details" }),
      ).toBeVisible();
      saved([{ ...followup, role: "assistant" }, original]);
      rerender(view());
      expect(
        screen.getByRole("button", { name: "Show goal details" }),
      ).toBeVisible();
      saved([followup, original]);
      rerender(view());
      expect(
        screen.queryByRole("region", { name: "Agent goal" }),
      ).not.toBeInTheDocument();
      unmount();
      render(view());
      expect(
        screen.queryByRole("region", { name: "Agent goal" }),
      ).not.toBeInTheDocument();
      await act(async () => {});
    });
    it("waits for restored preferences before auto-sending a fork loaded after its draft", async () => {
      mockRouteParams = { id: "late-fork" };
      mockLocalConnections = [];
      sessionStorage.setItem("autoSendChatId", "late-fork");
      const view = () => (
        <TestWrapper>
          <ForkDraftSetter />
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view());
      mockRestoredChat = {
        id: "late-fork",
        sandbox_type: "desktop",
        default_model_slug: "agent",
      };
      mockUseChat.mockReturnValue({
        messages: [
          {
            id: "original",
            role: "user",
            parts: [{ type: "text", text: "original task" }],
          },
        ],
        sendMessage: mockSendMessage,
        setMessages: mockSetMessages,
        status: "ready",
        stop: mockStop,
        error: null,
        regenerate: mockRegenerate,
        resumeStream: mockResumeStream,
      });
      rerender(view());
      expect(mockHandleSubmit).not.toHaveBeenCalled();
      expect(sessionStorage.getItem("autoSendChatId")).toBe("late-fork");
      sessionStorage.removeItem("autoSendChatId");
    });

    it("preserves a fork's pending send until its selected computer reconnects", async () => {
      mockUseRealChatHandlers = true;
      mockRouteParams = { id: "fork-task" };
      mockRestoredChat = {
        id: "fork-task",
        sandbox_type: "desktop",
        default_model_slug: "agent",
      };
      mockLocalConnections = [];
      sessionStorage.setItem("autoSendChatId", "fork-task");
      mockUseChat.mockReturnValue({
        messages: [
          {
            id: "original",
            role: "user",
            parts: [{ type: "text", text: "original task" }],
          },
        ],
        sendMessage: mockSendMessage,
        setMessages: mockSetMessages,
        status: "ready",
        stop: mockStop,
        error: null,
        regenerate: mockRegenerate,
        resumeStream: mockResumeStream,
      });
      const view = () => (
        <TestWrapper>
          <ForkDraftSetter />
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view());
      expect(mockHandleSubmit).not.toHaveBeenCalled();
      expect(sessionStorage.getItem("autoSendChatId")).toBe("fork-task");
      mockLocalConnections = [
        { connectionId: "desktop-row", isDesktop: true, lastSeen: Date.now() },
      ];
      rerender(view());
      await waitFor(() =>
        expect(mockSendMessage).toHaveBeenCalledWith(
          expect.objectContaining({ text: "continue" }),
          expect.objectContaining({
            body: expect.objectContaining({ sandboxPreference: "desktop" }),
          }),
        ),
      );
      expect(sessionStorage.getItem("autoSendChatId")).toBeNull();
    });

    it("never auto-sends a fork once the activation gate held it, even after a computer connects", async () => {
      mockUseRealChatHandlers = true;
      mockRouteParams = { id: "gated-fork" };
      mockRestoredChat = {
        id: "gated-fork",
        sandbox_type: "desktop",
        default_model_slug: "agent",
      };
      mockLocalConnections = [];
      mockDesktopState = { freeAgentGateActive: true };
      sessionStorage.setItem("autoSendChatId", "gated-fork");
      mockUseChat.mockReturnValue({
        messages: [
          {
            id: "original",
            role: "user",
            parts: [{ type: "text", text: "original task" }],
          },
        ],
        sendMessage: mockSendMessage,
        setMessages: mockSetMessages,
        status: "ready",
        stop: mockStop,
        error: null,
        regenerate: mockRegenerate,
        resumeStream: mockResumeStream,
      });
      const view = () => (
        <TestWrapper>
          <ForkDraftSetter />
          <Chat autoResume={false} />
          <RecoveryDraftProbe />
        </TestWrapper>
      );
      try {
        const { rerender } = render(view());
        expect(sessionStorage.getItem("autoSendChatId")).toBeNull();

        // Connecting, and even the gate lifting, must not release the intent.
        mockLocalConnections = [
          {
            connectionId: "desktop-row",
            isDesktop: true,
            lastSeen: Date.now(),
          },
        ];
        await act(async () => rerender(view()));
        mockDesktopState = {};
        await act(async () => rerender(view()));

        expect(mockSendMessage).not.toHaveBeenCalled();
        expect(screen.getByTestId("recovery-draft")).toHaveTextContent(
          "continue",
        );
      } finally {
        sessionStorage.removeItem("autoSendChatId");
      }
    });

    it("holds queued sends and rejects direct dispatch until the selected computer reconnects", async () => {
      mockLocalConnections = [];
      const view = () => (
        <TestWrapper>
          <DisconnectedQueueHarness />
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view());
      fireEvent.click(screen.getByRole("button", { name: "Queue continue" }));
      expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");
      expect(mockSendMessage).not.toHaveBeenCalled();
      await expect(
        mockChatHandlerArgs.sendMessage({ text: "bypass" }),
      ).rejects.toThrow("Reconnect your computer");
      expect(mockSendMessage).not.toHaveBeenCalled();
      mockLocalConnections = [
        { connectionId: "desktop-row", isDesktop: true, lastSeen: Date.now() },
      ];
      rerender(view());
      await waitFor(() =>
        expect(mockSendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            parts: [{ type: "text", text: "continue" }],
          }),
          expect.objectContaining({
            body: expect.objectContaining({ sandboxPreference: "desktop" }),
          }),
        ),
      );
      expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");
    });

    it("keeps a queued message waiting after the activation gate until Send now, even once a computer connects", async () => {
      mockUseRealChatHandlers = true;
      mockLocalConnections = [];
      const view = () => (
        <TestWrapper>
          <DisconnectedQueueHarness />
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view());
      fireEvent.click(screen.getByRole("button", { name: "Queue continue" }));
      expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");

      // The third Ask reply activates the gate while the computer is offline.
      mockDesktopState = { freeAgentGateActive: true };
      await act(async () => rerender(view()));
      mockLocalConnections = [
        { connectionId: "desktop-row", isDesktop: true, lastSeen: Date.now() },
      ];
      await act(async () => rerender(view()));

      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");

      // Only an explicit Send now releases it, after setup.
      await act(async () => {
        await mockChatInputProps.onSendNow("queued-message-id");
      });
      await waitFor(() =>
        expect(mockSendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            parts: [{ type: "text", text: "continue" }],
          }),
          expect.objectContaining({
            body: expect.objectContaining({ sandboxPreference: "desktop" }),
          }),
        ),
      );
    });

    it("fences the queue once a durable run that was active at gate entry finishes", async () => {
      mockUseRealChatHandlers = true;
      mockRouteParams = { id: "gated-run-chat" };
      mockLocalConnections = [];
      mockRestoredChat = {
        id: "gated-run-chat",
        sandbox_type: "desktop",
        default_model_slug: "agent",
        active_trigger_run_id: "run-before-gate",
      };
      const view = () => (
        <TestWrapper>
          <DisconnectedQueueHarness />
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view());
      fireEvent.click(screen.getByRole("button", { name: "Queue continue" }));

      // The gate activates mid-run; the run keeps going.
      mockDesktopState = { freeAgentGateActive: true };
      await act(async () => rerender(view()));
      expect(mockStop).not.toHaveBeenCalled();
      delete mockRestoredChat.active_trigger_run_id;
      await act(async () => rerender(view()));
      mockLocalConnections = [
        { connectionId: "desktop-row", isDesktop: true, lastSeen: Date.now() },
      ];
      await act(async () => rerender(view()));

      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");

      await act(async () => {
        await mockChatInputProps.onSendNow("queued-message-id");
      });
      await waitFor(() =>
        expect(mockSendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            parts: [{ type: "text", text: "continue" }],
          }),
          expect.objectContaining({
            body: expect.objectContaining({
              mode: "agent",
              sandboxPreference: "desktop",
            }),
          }),
        ),
      );
    });

    it("lets an explicit send during that run cancel the pending fence", async () => {
      mockUseRealChatHandlers = true;
      mockRouteParams = { id: "gated-steer-chat" };
      mockLocalConnections = [
        { connectionId: "desktop-row", isDesktop: true, lastSeen: Date.now() },
      ];
      mockRestoredChat = {
        id: "gated-steer-chat",
        sandbox_type: "desktop",
        default_model_slug: "agent",
        active_trigger_run_id: "run-before-gate",
      };
      mockUseChat.mockReturnValue({ ...mockUseChat(), status: "streaming" });
      const view = () => (
        <TestWrapper>
          <DisconnectedQueueHarness />
          <ForkDraftSetter />
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view());
      mockDesktopState = { freeAgentGateActive: true };
      await act(async () => rerender(view()));

      // The user explicitly submits during the authorized run; it is queued.
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Submit test message" }),
        );
      });
      expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");
      expect(mockSendMessage).not.toHaveBeenCalled();

      // The run finishing must not re-pause that fresh, explicit request.
      delete mockRestoredChat.active_trigger_run_id;
      mockUseChat.mockReturnValue({ ...mockUseChat(), status: "ready" });
      await act(async () => rerender(view()));
      await waitFor(() =>
        expect(mockSendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            parts: [{ type: "text", text: "continue" }],
          }),
          expect.objectContaining({
            body: expect.objectContaining({ sandboxPreference: "desktop" }),
          }),
        ),
      );
    });

    it("shows Goal input while browser takeover holds the run, then returns to pursuing", async () => {
      global.fetch = jest.fn<typeof fetch>().mockResolvedValue({
        ok: true,
        json: async () => ({ enabled: true }),
      } as Response);
      mockRouteParams = { id: "goal-browser-chat" };
      mockRestoredChat = {
        id: "goal-browser-chat",
        sandbox_type: "e2b",
        default_model_slug: "agent",
        active_trigger_run_id: "run-browser",
      };
      mockDesktopState = {
        chatMode: "agent",
        subscription: "pro",
        sandboxPreference: "e2b",
      };
      mockSavedGoal = {
        _id: "goal-browser",
        state: "running",
        generation: 1,
        objective: "Read the manual browser change",
        criteria: [],
        evidence: [],
        runs: 1,
        maxRuns: 5,
        activeRunId: "run-browser",
      };
      const view = () => (
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>
      );
      mockBrowserHandoffSession = { state: "waiting", runId: "run-browser" };
      const { rerender } = render(view());
      for (const state of [
        "waiting",
        "claiming",
        "human",
        "recovery",
        "resuming",
      ]) {
        mockBrowserHandoffSession = { state, runId: "run-browser" };
        await act(async () => rerender(view()));
        expect(
          screen.getByRole("region", { name: "Agent goal" }),
        ).toHaveTextContent("Input");
        expect(
          screen.getByRole("region", { name: "Agent goal" }),
        ).not.toHaveTextContent("Pursuing goal");
      }
      // A different ordinary run must not turn a retained Goal into Input.
      mockBrowserHandoffSession = { state: "waiting", runId: "unrelated-run" };
      await act(async () => rerender(view()));
      expect(
        screen.getByRole("region", { name: "Agent goal" }),
      ).toHaveTextContent("Pursuing goal");
      // Stop pauses before worker cleanup clears the retained run identity.
      mockBrowserHandoffSession = { state: "waiting", runId: "run-browser" };
      mockSavedGoal = {
        ...mockSavedGoal,
        state: "paused",
        activeRunId: "run-browser",
      };
      await act(async () => rerender(view()));
      expect(
        screen.getByRole("region", { name: "Agent goal" }),
      ).toHaveTextContent("Paused");
      expect(
        screen.getByRole("region", { name: "Agent goal" }),
      ).not.toHaveTextContent("Input");
      mockSavedGoal = {
        ...mockSavedGoal,
        state: "running",
        activeRunId: "run-browser",
      };
      mockBrowserHandoffSession = { state: "agent", runId: "run-browser" };
      await act(async () => rerender(view()));
      expect(
        screen.getByRole("region", { name: "Agent goal" }),
      ).toHaveTextContent("Pursuing goal");
    });

    it("holds queued work while a Goal needs input or is blocked and releases it after completion", async () => {
      mockRouteParams = { id: "goal-queue-chat" };
      mockLocalConnections = [
        { connectionId: "desktop-row", isDesktop: true, lastSeen: Date.now() },
      ];
      mockRestoredChat = {
        id: "goal-queue-chat",
        sandbox_type: "desktop",
        default_model_slug: "agent",
      };
      mockSavedGoal = {
        state: "needs_input",
        generation: 4,
        objective: "Choose a label",
        criteria: ["Label received"],
      };
      const view = () => (
        <TestWrapper>
          <DisconnectedQueueHarness />
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view());
      fireEvent.click(screen.getByRole("button", { name: "Queue continue" }));
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");
      // A reply in another tab publishes Goal admission before the run id.
      for (const state of ["blocked", "queued", "running"]) {
        mockSavedGoal = { ...mockSavedGoal, state };
        await act(async () => rerender(view()));
        expect(mockSendMessage).not.toHaveBeenCalled();
        expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");
      }
      mockSavedGoal = { ...mockSavedGoal, state: "achieved" };
      await act(async () => rerender(view()));
      await waitFor(() => expect(mockSendMessage).toHaveBeenCalledTimes(1));
    });

    it("dispatches a new chat's queue after saving without a router navigation", async () => {
      global.fetch = jest.fn<typeof fetch>().mockResolvedValue({
        ok: true,
        json: async () => ({ enabled: true }),
      } as Response);
      window.history.replaceState({}, "", "/");
      mockDesktopState = {
        chatMode: "agent",
        subscription: "pro",
        sandboxPreference: "e2b",
      };
      mockUseChat.mockReturnValue({ ...mockUseChat(), status: "streaming" });
      const view = () => (
        <TestWrapper>
          <RecoveryQueueProbe />
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view());
      fireEvent.click(
        screen.getByRole("button", { name: "Queue recovery draft" }),
      );
      expect(mockSendMessage).not.toHaveBeenCalled();
      const id = mockChatHandlerArgs.chatId;
      mockRestoredChat = {
        id,
        default_model_slug: "agent",
        sandbox_type: "e2b",
      };
      const options = mockUseChat.mock.calls.at(-1)![0];
      mockUseChat.mockReturnValue({ ...mockUseChat(), status: "ready" });
      await act(async () => {
        options.onFinish({
          isAbort: false,
          isError: false,
          message: {
            id: "answer",
            role: "assistant",
            parts: [{ type: "text", text: "Done" }],
          },
          messages: [],
        });
        rerender(view());
      });
      expect(window.location.pathname).toBe(`/c/${id}`);
      expect(mockRouteParams.id).toBeUndefined();
      expect(mockChatHandlerArgs.isExistingChat).toBe(true);
      await waitFor(() => expect(mockSendMessage).toHaveBeenCalledTimes(1));
    });

    it("restores held queued messages only in their original chat after navigation", async () => {
      mockRouteParams = { id: "held-chat" };
      mockLocalConnections = [];
      mockRestoredChat = {
        id: "held-chat",
        sandbox_type: "desktop",
        default_model_slug: "agent",
      };
      mockSavedGoal = {
        state: "blocked",
        generation: 4,
        objective: "Wait",
        criteria: ["Gate open"],
      };
      const view = () => (
        <TestWrapper>
          <DisconnectedQueueHarness />
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view());
      fireEvent.click(screen.getByRole("button", { name: "Queue continue" }));
      expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");
      mockRouteParams = { id: "other-chat" };
      mockRestoredChat = { ...mockRestoredChat, id: "other-chat" };
      await act(async () => rerender(view()));
      expect(screen.getByTestId("pending-queue")).toHaveTextContent("0");
      mockRouteParams = { id: "held-chat" };
      mockRestoredChat = { ...mockRestoredChat, id: "held-chat" };
      mockLocalConnections = [
        { connectionId: "desktop-row", isDesktop: true, lastSeen: Date.now() },
      ];
      mockSavedGoal = undefined;
      await act(async () => rerender(view()));
      expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");
      expect(mockSendMessage).not.toHaveBeenCalled();
      mockSavedGoal = {
        state: "blocked",
        generation: 4,
        objective: "Wait",
        criteria: ["Gate open"],
      };
      await act(async () => rerender(view()));
      expect(mockSendMessage).not.toHaveBeenCalled();
    });

    it("holds queued work after a wait clears until the resumed run finishes", async () => {
      mockRouteParams = { id: "wait-queue-chat" };
      mockLocalConnections = [
        { connectionId: "desktop-row", isDesktop: true, lastSeen: Date.now() },
      ];
      mockRestoredChat = {
        id: "wait-queue-chat",
        sandbox_type: "desktop",
        default_model_slug: "agent",
        active_trigger_run_id: "resumed-run",
        active_agent_user_wait: {
          runId: "resumed-run",
          toolCallId: "wait-1",
          status: "waiting",
        },
      };
      const view = () => (
        <TestWrapper>
          <DisconnectedQueueHarness />
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view());
      fireEvent.click(screen.getByRole("button", { name: "Queue continue" }));
      expect(mockSendMessage).not.toHaveBeenCalled();
      delete mockRestoredChat.active_agent_user_wait;
      await act(async () => rerender(view()));
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");
      delete mockRestoredChat.active_trigger_run_id;
      await act(async () => rerender(view()));
      await waitFor(() => expect(mockSendMessage).toHaveBeenCalledTimes(1));
    });

    it("rejects goal sends when the SDK settles without admitting the request", async () => {
      mockDesktopState = { chatMode: "agent" };
      const client = require("convex/react").useConvex();
      client.query.mockResolvedValueOnce(false);
      render(
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      await expect(
        mockChatHandlerArgs.sendAdmittedMessage!(
          { text: "Use blue" },
          { body: { goal: { action: "resume", expectedGeneration: 4 } } },
        ),
      ).rejects.toThrow("could not start");
      expect(mockClearError).toHaveBeenCalled();
      const update = mockSetMessages.mock.calls.at(-1)![0] as (
        messages: { id: string }[],
      ) => { id: string }[];
      const payload = (
        mockSendMessage.mock.calls.at(-1) as unknown as [{ id: string }]
      )[0];
      expect(update([{ id: payload.id }, { id: "saved-message" }])).toEqual([
        { id: "saved-message" },
      ]);
    });

    it.each([true, undefined])(
      "preserves the optimistic message when persistence is %s",
      async (persisted) => {
        mockDesktopState = { chatMode: "agent" };
        require("convex/react")
          .useConvex()
          .query.mockResolvedValueOnce(persisted);
        render(
          <TestWrapper>
            <Chat autoResume={false} />
          </TestWrapper>,
        );
        mockSetMessages.mockClear();
        await expect(
          mockChatHandlerArgs.sendAdmittedMessage!(
            { text: "Use blue" },
            { body: { goal: { action: "resume" } } },
          ),
        ).rejects.toBeInstanceOf(GoalSubmissionUnconfirmedError);
        expect(mockSetMessages).not.toHaveBeenCalled();
      },
    );

    it("attributes each persistence check's server failure to its caller", async () => {
      const analytics = require("@/lib/analytics/client");
      const previousKey = process.env.NEXT_PUBLIC_POSTHOG_KEY;
      try {
        process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
        await analytics.loadPostHogClient();
        analytics.setAuthenticatedAnalyticsUserId("user_a");
        analytics.confirmAuthenticatedAnalyticsUserId("user_a");
        mockDesktopState = { chatMode: "agent" };
        const failure = new Error(
          "[CONVEX Q(messages:isUserMessagePersisted)] [Request ID: 0123456789abcdef] Server Error\n  Called by client",
        );
        const query = require("convex/react").useConvex().query;
        query.mockRejectedValueOnce(failure);
        render(
          <TestWrapper>
            <Chat autoResume={false} />
          </TestWrapper>,
        );
        // A failed lookup still leaves the outcome unknown.
        await expect(
          mockChatHandlerArgs.sendAdmittedMessage!({ text: "Use blue" }),
        ).rejects.toBeInstanceOf(GoalSubmissionUnconfirmedError);
        // The retry check throws a cached failure synchronously, unchanged.
        query.mockImplementationOnce(() => {
          throw failure;
        });
        expect(() =>
          mockChatHandlerArgs.isUserMessagePersisted!("msg_saved"),
        ).toThrow(failure);
        await act(async () => {});

        expect(query.mock.calls.map(([, args]) => args)).toEqual([
          { chatId: expect.any(String), messageId: expect.any(String) },
          { chatId: expect.any(String), messageId: "msg_saved" },
        ]);
        expect(
          mockPostHogCapture.mock.calls
            .filter(([event]) => event === "chat_persistence_check_rejected")
            .map(([, properties]) => properties),
        ).toEqual([
          expect.objectContaining({
            caller: "failed_admission",
            convex_request_id: "0123456789abcdef",
          }),
          expect.objectContaining({
            caller: "retry",
            convex_request_id: "0123456789abcdef",
          }),
        ]);
      } finally {
        act(() => analytics.setAuthenticatedAnalyticsUserId(null));
        if (previousKey === undefined)
          delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
        else process.env.NEXT_PUBLIC_POSTHOG_KEY = previousKey;
      }
    });

    it("holds Retry's saved-request check until session loading finishes", async () => {
      const AUTH_LOADING_MESSAGE =
        "Your session is still loading. Please try again in a moment.";
      const convexReact = require("convex/react");
      const { getFunctionName } = require("convex/server");
      const toastError = jest.spyOn(toast, "error");
      const query = convexReact.useConvex().query;
      try {
        mockUseRealChatHandlers = true;
        mockRouteParams = { id: "retry-chat" };
        mockRestoredChat = { id: "retry-chat", default_model_slug: "ask" };
        mockUseChat.mockReturnValue({
          ...mockUseChat(),
          messages: [
            {
              id: "user-1",
              role: "user",
              parts: [{ type: "text", text: "Scan the target" }],
            },
          ],
          error: new Error("Send failed"),
        });
        query.mockImplementation(async (fn: unknown) =>
          getFunctionName(fn) === "messages:isUserMessagePersisted"
            ? true
            : undefined,
        );
        const persistenceChecks = () =>
          query.mock.calls.filter(
            ([fn]: [unknown]) =>
              getFunctionName(fn) === "messages:isUserMessagePersisted",
          );
        convexReact.setMockConvexAuth({
          isLoading: true,
          isAuthenticated: false,
        });
        const view = () => (
          <TestWrapper>
            <Chat autoResume={false} />
          </TestWrapper>
        );
        const { rerender } = render(view());
        mockSetMessages.mockClear();

        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Retry" }));
        });
        expect(toastError).toHaveBeenCalledWith(AUTH_LOADING_MESSAGE);
        expect(persistenceChecks()).toEqual([]);
        expect(mockSetMessages).not.toHaveBeenCalled();
        expect(mockRegenerate).not.toHaveBeenCalled();

        convexReact.setMockConvexAuth({
          isLoading: false,
          isAuthenticated: true,
        });
        await act(async () => rerender(view()));
        expect(persistenceChecks()).toEqual([]);

        await act(async () => {
          fireEvent.click(screen.getByRole("button", { name: "Retry" }));
        });
        await waitFor(() => expect(mockRegenerate).toHaveBeenCalledTimes(1));
        expect(
          persistenceChecks().map(([, args]: [unknown, unknown]) => args),
        ).toEqual([{ chatId: "retry-chat", messageId: "user-1" }]);
        expect(mockRegenerate).toHaveBeenCalledWith({
          body: expect.objectContaining({ regenerate: true }),
        });
      } finally {
        // clearAllMocks keeps implementations; later tests expect the default.
        query.mockReset();
        toastError.mockRestore();
      }
    });

    it("preserves server guidance when goal admission is rejected", async () => {
      mockDesktopState = { chatMode: "agent" };
      require("convex/react")
        .useConvex()
        .query.mockResolvedValueOnce(undefined);
      render(
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      mockSendMessage.mockImplementationOnce(async () => {
        const options = mockUseChat.mock.calls.at(-1)![0] as {
          onError: (error: Error) => void;
        };
        const { ChatSDKError } = require("@/lib/errors");
        options.onError(
          new ChatSDKError(
            "bad_request:chat",
            "The goal changed. Reload before resuming.",
          ),
        );
      });
      await act(async () => {
        await expect(
          mockChatHandlerArgs.sendAdmittedMessage!({ text: "Use blue" }),
        ).rejects.toThrow("The goal changed. Reload before resuming.");
      });
    });

    it("keeps the workspace selection refusal structured for the composer", async () => {
      mockDesktopState = { chatMode: "agent" };
      require("convex/react").useConvex().query.mockResolvedValueOnce(false);
      render(
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      mockSendMessage.mockImplementationOnce(async () => {
        const options = mockUseChat.mock.calls.at(-1)![0] as {
          onError: (error: Error) => void;
        };
        const {
          CloudWorkspaceSelectionRequiredError,
        } = require("@/lib/ai/tools/utils/cloud-workspace-selection-error");
        options.onError(new CloudWorkspaceSelectionRequiredError());
      });
      const toastError = jest.spyOn(toast, "error");
      let rejection: unknown;
      try {
        await act(async () => {
          rejection = await mockChatHandlerArgs.sendAdmittedMessage!({
            text: "Map the lab",
          }).catch((error: unknown) => error);
        });
        // The composer needs the refusal metadata to offer the selector.
        expect(isGoalWorkspaceSelectionRefusal(rejection)).toBe(true);
        expect(rejection).not.toBeInstanceOf(GoalSubmissionUnconfirmedError);
        expect(toastError).not.toHaveBeenCalled();
        // A confirmed refusal removes the unsaved optimistic bubble.
        const update = mockSetMessages.mock.calls.at(-1)![0] as (
          messages: { id: string }[],
        ) => { id: string }[];
        const payload = (
          mockSendMessage.mock.calls.at(-1) as unknown as [{ id: string }]
        )[0];
        expect(update([{ id: payload.id }])).toEqual([]);
      } finally {
        toastError.mockRestore();
      }
    });

    it("releases a rejected goal submission when its persistence lookup cannot reconnect", async () => {
      jest.useFakeTimers();
      try {
        mockDesktopState = { chatMode: "agent" };
        const query = require("convex/react").useConvex().query;
        query.mockResolvedValue(undefined);
        query.mockImplementationOnce(() => new Promise(() => {}));
        render(
          <TestWrapper>
            <Chat autoResume={false} />
          </TestWrapper>,
        );
        mockSetMessages.mockClear();
        let settled = false;
        const rejection = mockChatHandlerArgs.sendAdmittedMessage!({
          text: "Use blue",
        }).catch((error: Error) => {
          settled = true;
          return error;
        });
        await act(async () => {
          await jest.advanceTimersByTimeAsync(5_000);
        });
        expect(settled).toBe(true);
        expect(await rejection).toEqual(
          expect.objectContaining({
            name: "GoalSubmissionUnconfirmedError",
          }),
        );
        expect(mockSetMessages).not.toHaveBeenCalled();
        expect(mockClearError).toHaveBeenCalled();
        await expect(
          mockChatHandlerArgs.sendAdmittedMessage!({ text: "Try again" }),
        ).rejects.toBeInstanceOf(GoalSubmissionUnconfirmedError);
        expect(mockSendMessage).toHaveBeenCalledTimes(2);
      } finally {
        jest.useRealTimers();
      }
    });

    it("keeps a stopped submission distinct from rejected admission", async () => {
      mockDesktopState = { chatMode: "agent" };
      render(
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      mockSendMessage.mockImplementationOnce(async () => {
        const options = mockUseChat.mock.calls.at(-1)![0] as {
          onFinish: (value: { isAbort: boolean; isError: boolean }) => void;
        };
        options.onFinish({ isAbort: true, isError: false });
      });
      const query = require("convex/react").useConvex().query;
      query.mockClear();
      await act(async () => {
        await expect(
          mockChatHandlerArgs.sendAdmittedMessage!(
            { text: "Use blue" },
            { body: { goal: { action: "resume" } } },
          ),
        ).rejects.toMatchObject({ name: "AbortError" });
      });
      expect(query).not.toHaveBeenCalled();
      expect(mockClearError).not.toHaveBeenCalled();
    });

    it("keeps a goal accepted when stream setup throws immediately after matching admission", async () => {
      mockDesktopState = { chatMode: "agent" };
      require("convex/react").useConvex().query.mockResolvedValue(false);
      render(
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      mockSendMessage.mockImplementationOnce(() => {
        const payload = mockSendMessage.mock.calls.at(-1)![0];
        const options = mockUseChat.mock.calls.at(-1)![0] as {
          transport: {
            fetch: (url: string, init: RequestInit) => Promise<Response>;
          };
        };
        mockFetchAgentLongStream.mockImplementationOnce(
          async (_init, onRunStarted) => {
            onRunStarted?.({
              chatId: "queued-message-id",
              runId: "admitted-goal-run",
            });
            throw new Error("Synthetic stream attachment failure");
          },
        );
        void options.transport
          .fetch("/api/chat", {
            method: "POST",
            body: JSON.stringify({
              chatId: "queued-message-id",
              messages: [payload],
            }),
          })
          .catch(() => {});
        return Promise.reject(new Error("Synthetic stream attachment failure"));
      });
      await act(async () => {
        await expect(
          mockChatHandlerArgs.sendAdmittedMessage!({ text: "Use blue" }),
        ).resolves.toBeUndefined();
      });
      expect(mockSendMessage).toHaveBeenCalledTimes(1);
      expect(require("convex/react").useConvex().query).not.toHaveBeenCalled();
    });

    it.each(["network", "http500", "stream"])(
      "keeps an issued start unconfirmed after %s failure before persistence is visible",
      async (failure) => {
        mockDesktopState = { chatMode: "agent" };
        require("convex/react").useConvex().query.mockResolvedValueOnce(false);
        render(
          <TestWrapper>
            <Chat autoResume={false} />
          </TestWrapper>,
        );
        const { ChatSDKError } = require("@/lib/errors");
        const error =
          failure === "network"
            ? new TypeError("Load failed")
            : new ChatSDKError(
                failure === "stream" ? "bad_request:stream" : "bad_request:api",
              );
        if (failure === "http500") error.statusCode = 500;
        mockFetchAgentLongStream.mockRejectedValueOnce(error);
        mockSendMessage.mockImplementationOnce(async () => {
          const payload = mockSendMessage.mock.calls.at(-1)![0];
          const options = mockUseChat.mock.calls.at(-1)![0] as {
            transport: {
              fetch: (url: string, init: RequestInit) => Promise<Response>;
            };
          };
          await options.transport.fetch("/api/chat", {
            method: "POST",
            body: JSON.stringify({
              chatId: "queued-message-id",
              messages: [payload],
            }),
          });
        });
        mockSetMessages.mockClear();
        await act(async () => {
          await expect(
            mockChatHandlerArgs.sendAdmittedMessage!({ text: "Use blue" }),
          ).rejects.toBeInstanceOf(GoalSubmissionUnconfirmedError);
        });
        expect(mockSetMessages).not.toHaveBeenCalled();
        expect(mockSendMessage).toHaveBeenCalledTimes(1);
      },
    );

    it.each([false, true])(
      "handles detached admission separately from explicit Stop (stopped=%s)",
      async (stopped) => {
        mockDesktopState = { chatMode: "agent" };
        render(
          <TestWrapper>
            <Chat autoResume={false} />
          </TestWrapper>,
        );
        mockSendMessage.mockImplementationOnce(async () => {
          const payload = mockSendMessage.mock.calls.at(-1)![0];
          const options = mockUseChat.mock.calls.at(-1)![0] as {
            transport: {
              fetch: (url: string, init: RequestInit) => Promise<Response>;
            };
            onFinish: (value: { isAbort: boolean; isError: boolean }) => void;
          };
          if (stopped) mockChatHandlerArgs.hasManuallyStoppedRef.current = true;
          mockFetchAgentLongStream.mockImplementationOnce(
            async (_init, _started, _closed, admitted) => {
              admitted?.({
                chatId: "queued-message-id",
                runId: "detached-goal-run",
              });
              throw new DOMException("Detached", "AbortError");
            },
          );
          try {
            await options.transport.fetch("/api/chat", {
              method: "POST",
              body: JSON.stringify({
                chatId: "queued-message-id",
                messages: [payload],
              }),
            });
          } catch {
            options.onFinish({ isAbort: true, isError: false });
          }
        });
        await act(async () => {
          const sending = mockChatHandlerArgs.sendAdmittedMessage!({
            text: "Use blue",
          });
          if (stopped)
            await expect(sending).rejects.toMatchObject({ name: "AbortError" });
          else await expect(sending).resolves.toBeUndefined();
        });
        expect(mockSendMessage).toHaveBeenCalledTimes(1);
      },
    );

    it("resolves goal sends at matching admission without waiting for the response stream", async () => {
      mockDesktopState = { chatMode: "agent" };
      let finish!: () => void;
      mockSendMessage.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      render(
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      let resolved = false;
      const sending = Promise.resolve(
        mockChatHandlerArgs.sendAdmittedMessage!(
          { text: "Use blue" },
          { body: { goal: { action: "resume", expectedGeneration: 4 } } },
        ),
      ).then(() => {
        resolved = true;
      });
      const payload = (
        mockSendMessage.mock.calls.at(-1) as unknown as [unknown]
      )[0];
      const options = mockUseChat.mock.calls.at(-1)![0] as {
        transport: {
          fetch: (url: string, init: RequestInit) => Promise<Response>;
        };
      };
      mockFetchAgentLongStream.mockImplementationOnce(
        async (_init, onRunStarted) => {
          onRunStarted?.({
            chatId: "queued-message-id",
            runId: "synthetic-goal-run",
          });
          return {} as Response;
        },
      );
      try {
        await act(async () => {
          await options.transport.fetch("/api/chat", {
            method: "POST",
            body: JSON.stringify({
              chatId: "queued-message-id",
              messages: [payload],
            }),
          });
        });
        expect(resolved).toBe(true);
      } finally {
        await act(async () => {
          finish();
          await sending;
        });
      }
    });

    describe("free Ask admission for the activation gate", () => {
      const askTransport = () =>
        mockUseChat.mock.calls.at(-1)![0] as {
          transport: {
            fetch: (url: string, init: RequestInit) => Promise<Response>;
          };
          onError: (error: Error) => void;
        };
      const postAsk = (payload: unknown) =>
        askTransport().transport.fetch("/api/chat", {
          method: "POST",
          body: JSON.stringify({
            chatId: "queued-message-id",
            messages: [payload],
          }),
        });
      const originalFetch = global.fetch;
      afterEach(() => {
        global.fetch = originalFetch;
      });

      it("resolves at HTTP OK without waiting for the reply stream", async () => {
        mockDesktopState = { chatMode: "ask", subscription: "free" };
        global.fetch = jest.fn(async () => ({
          ok: true,
          status: 200,
        })) as unknown as typeof fetch;
        let finish!: () => void;
        mockSendMessage.mockImplementationOnce(
          () =>
            new Promise<void>((resolve) => {
              finish = resolve;
            }),
        );
        render(
          <TestWrapper>
            <Chat autoResume={false} />
          </TestWrapper>,
        );
        let resolved = false;
        const sending = mockChatHandlerArgs.sendAdmittedMessage!(
          { text: "Explain SSRF" },
          undefined,
          "ask",
        ).then(() => {
          resolved = true;
        });
        const payload = (
          mockSendMessage.mock.calls.at(-1) as unknown as [unknown]
        )[0];
        try {
          await act(async () => {
            await postAsk(payload);
          });
          expect(resolved).toBe(true);
        } finally {
          await act(async () => {
            finish();
            await sending;
          });
        }
      });

      it.each([false, true])(
        "runs onAdmitted before the SDK reads the reply and never serializes it (callback throws: %s)",
        async (callbackThrows) => {
          const log = jest.spyOn(console, "error").mockImplementation(() => {});
          mockDesktopState = { chatMode: "ask", subscription: "free" };
          global.fetch = jest.fn(async () => ({
            ok: true,
            status: 200,
          })) as unknown as typeof fetch;
          const onAdmitted = jest.fn(() => {
            if (callbackThrows) throw new Error("cleanup failed");
          });
          let admittedBeforeRead: boolean | undefined;
          let finish!: () => void;
          mockSendMessage.mockImplementationOnce(async (...args: unknown[]) => {
            await postAsk(args[0]);
            admittedBeforeRead = onAdmitted.mock.calls.length === 1;
            await new Promise<void>((resolve) => {
              finish = resolve;
            });
          });
          render(
            <TestWrapper>
              <Chat autoResume={false} />
            </TestWrapper>,
          );
          const body = { mode: "ask" };
          let sending!: Promise<void>;
          try {
            await act(async () => {
              sending = mockChatHandlerArgs.sendAdmittedMessage!(
                { text: "Explain SSRF" },
                { body, onAdmitted },
                "ask",
              );
              await sending;
            });
            expect(admittedBeforeRead).toBe(true);
            expect(
              (mockSendMessage.mock.calls.at(-1) as unknown as unknown[])[1],
            ).toEqual({ body });
          } finally {
            await act(async () => {
              finish?.();
              await sending;
            });
            log.mockRestore();
          }
        },
      );

      // `false` is a known control/null snapshot that is stale: the flag can
      // turn on mid-session, so the client must not trust it to retire items.
      describe.each([true, false])(
        "queued free Ask while the activation status may lag (snapshot awaits admission: %s)",
        (awaitsAdmission) => {
          const askQueueView = () => (
            <TestWrapper>
              <AskQueueHarness />
              <Chat autoResume={false} />
            </TestWrapper>
          );
          const apiChatFetch = (response: Record<string, unknown>) =>
            jest.fn(async (url: unknown) =>
              String(url) === "/api/chat"
                ? response
                : { ok: true, status: 200, json: async () => ({}) },
            ) as unknown as typeof fetch;
          const gateRefusal = {
            ok: false,
            status: 403,
            clone: () => ({
              json: async () => ({
                code: "forbidden:chat",
                cause: "Continue with Agent to keep going.",
                metadata: { free_agent_activation_required: true },
              }),
            }),
          };
          const sendThroughTransport = () =>
            mockSendMessage.mockImplementationOnce(
              async (...args: unknown[]) => {
                try {
                  await postAsk(args[0]);
                } catch (error) {
                  askTransport().onError(error as Error);
                }
              },
            );

          it("keeps a gate-refused queued Ask, never auto-sends it after setup, and sends it on Send now", async () => {
            mockUseRealChatHandlers = true;
            mockLocalConnections = [];
            const refreshFreeAgentActivation = jest.fn();
            // The third reply finished, but status still reports two.
            mockDesktopState = {
              chatMode: "ask",
              subscription: "free",
              freeAskAwaitsAdmission: awaitsAdmission,
              refreshFreeAgentActivation,
            };
            require("convex/react")
              .useConvex()
              .query.mockResolvedValueOnce(false);
            global.fetch = apiChatFetch(gateRefusal);
            sendThroughTransport();
            const { rerender } = render(askQueueView());
            mockSetMessages.mockClear();

            fireEvent.click(
              screen.getByRole("button", { name: "Queue continue" }),
            );
            await waitFor(() => expect(mockClearError).toHaveBeenCalled());

            expect(mockSendMessage).toHaveBeenCalledTimes(1);
            expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");
            expect(refreshFreeAgentActivation).toHaveBeenCalled();
            // The confirmed-unsaved optimistic bubble is removed, not left failed.
            const payload = (
              mockSendMessage.mock.calls[0] as unknown as [{ id: string }]
            )[0];
            const update = mockSetMessages.mock.calls.at(-1)![0] as (
              messages: { id: string }[],
            ) => { id: string }[];
            expect(update([{ id: payload.id }, { id: "saved" }])).toEqual([
              { id: "saved" },
            ]);

            // Send now while still in Ask is refused the same way; it stays queued.
            require("convex/react")
              .useConvex()
              .query.mockResolvedValueOnce(false);
            sendThroughTransport();
            await act(async () => {
              await mockChatInputProps.onSendNow("queued-message-id");
            });
            expect(mockSendMessage).toHaveBeenCalledTimes(2);
            expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");
            // Send now has a short re-entry guard before it can be used again.
            await waitFor(() =>
              expect(mockChatHandlerArgs.isSendingNowRef.current).toBe(false),
            );

            // Status catches up and the user connects a computer.
            mockDesktopState = {
              chatMode: "agent",
              subscription: "free",
              freeAgentGateActive: true,
              freeAskAwaitsAdmission: true,
            };
            await act(async () => rerender(askQueueView()));
            mockLocalConnections = [
              {
                connectionId: "desktop-row",
                isDesktop: true,
                lastSeen: Date.now(),
              },
            ];
            await act(async () => rerender(askQueueView()));
            expect(mockSendMessage).toHaveBeenCalledTimes(2);
            expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");

            await act(async () => {
              await mockChatInputProps.onSendNow("queued-message-id");
            });
            await waitFor(() =>
              expect(mockSendMessage).toHaveBeenLastCalledWith(
                expect.objectContaining({
                  parts: [{ type: "text", text: "continue" }],
                }),
                expect.objectContaining({
                  body: expect.objectContaining({
                    mode: "agent",
                    sandboxPreference: "desktop",
                  }),
                }),
              ),
            );
          });

          it("retires an admitted queued Ask only at admission, not at stream end", async () => {
            mockDesktopState = {
              chatMode: "ask",
              subscription: "free",
              freeAskAwaitsAdmission: awaitsAdmission,
            };
            global.fetch = apiChatFetch({ ok: true, status: 200 });
            let queueBeforeAdmission: string | null = null;
            let finish: (() => void) | undefined;
            mockSendMessage.mockImplementationOnce(
              async (...args: unknown[]) => {
                queueBeforeAdmission =
                  screen.getByTestId("pending-queue").textContent;
                await postAsk(args[0]);
                await new Promise<void>((resolve) => {
                  finish = resolve;
                });
              },
            );
            render(askQueueView());

            fireEvent.click(
              screen.getByRole("button", { name: "Queue continue" }),
            );
            await waitFor(() =>
              expect(screen.getByTestId("pending-queue")).toHaveTextContent(
                "0",
              ),
            );

            expect(queueBeforeAdmission).toBe("1");
            // The reply stream is still open when the item is retired.
            expect(finish).toBeDefined();
            await act(async () => finish?.());
          });

          it("keeps a queued Ask and holds automatic delivery after an uncertain failure", async () => {
            mockDesktopState = {
              chatMode: "ask",
              subscription: "free",
              freeAskAwaitsAdmission: awaitsAdmission,
            };
            global.fetch = apiChatFetch({
              ok: false,
              status: 500,
              clone: () => ({
                json: async () => ({ code: "bad_request:api", cause: "Boom" }),
              }),
            });
            sendThroughTransport();
            const { rerender } = render(askQueueView());

            fireEvent.click(
              screen.getByRole("button", { name: "Queue continue" }),
            );
            await waitFor(() =>
              expect(mockSendMessage).toHaveBeenCalledTimes(1),
            );
            await act(async () => rerender(askQueueView()));
            await act(async () => rerender(askQueueView()));

            expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");
            expect(mockSendMessage).toHaveBeenCalledTimes(1);
          });
        },
      );

      it.each([
        ["free", true],
        ["pro", false],
      ])(
        "refreshes activation after a %s Ask reply even with a known no-gate snapshot",
        (subscription, refreshes) => {
          const refreshFreeAgentActivation = jest.fn();
          mockDesktopState = {
            chatMode: "ask",
            subscription: subscription as "free" | "pro",
            freeAskAwaitsAdmission: false,
            refreshFreeAgentActivation,
          };
          render(
            <TestWrapper>
              <Chat autoResume={false} />
            </TestWrapper>,
          );
          const options = mockUseChat.mock.calls.at(-1)![0];
          act(() =>
            options.onFinish({
              isAbort: false,
              isError: false,
              message: {
                id: "answer",
                role: "assistant",
                parts: [{ type: "text", text: "Done" }],
              },
              messages: [],
            }),
          );
          expect(refreshFreeAgentActivation).toHaveBeenCalledTimes(
            refreshes ? 1 : 0,
          );
        },
      );

      it("rejects a gate refusal, drops the unsaved bubble and refreshes status", async () => {
        const refreshFreeAgentActivation = jest.fn();
        mockDesktopState = {
          chatMode: "ask",
          subscription: "free",
          refreshFreeAgentActivation,
        };
        require("convex/react").useConvex().query.mockResolvedValueOnce(false);
        global.fetch = jest.fn(async () => ({
          ok: false,
          status: 403,
          clone: () => ({
            json: async () => ({
              code: "forbidden:chat",
              cause: "Continue with Agent to keep going.",
              metadata: { free_agent_activation_required: true },
            }),
          }),
        })) as unknown as typeof fetch;
        render(
          <TestWrapper>
            <Chat autoResume={false} />
          </TestWrapper>,
        );
        mockSendMessage.mockImplementationOnce(async () => {
          const payload = mockSendMessage.mock.calls.at(-1)![0];
          try {
            await postAsk(payload);
          } catch (error) {
            askTransport().onError(error as Error);
          }
        });
        mockSetMessages.mockClear();

        await act(async () => {
          await expect(
            mockChatHandlerArgs.sendAdmittedMessage!(
              { text: "Explain SSRF" },
              undefined,
              "ask",
            ),
          ).rejects.toThrow("Continue with Agent to keep going.");
        });

        expect(refreshFreeAgentActivation).toHaveBeenCalled();
        expect(mockClearError).toHaveBeenCalled();
        const update = mockSetMessages.mock.calls.at(-1)![0] as (
          messages: { id: string }[],
        ) => { id: string }[];
        const payload = (
          mockSendMessage.mock.calls.at(-1) as unknown as [{ id: string }]
        )[0];
        expect(update([{ id: payload.id }, { id: "saved-message" }])).toEqual([
          { id: "saved-message" },
        ]);
      });

      it.each([
        ["admits at HTTP OK", 200, false],
        ["admits even if its cleanup throws", 200, true],
        ["rejects a gate refusal", 403, false],
        ["reports a definite non-gate refusal", 429, false],
      ] as const)(
        "regeneration %s by matching its request ID",
        async (_, status, cleanupThrows) => {
          const log = jest.spyOn(console, "error").mockImplementation(() => {});
          const refreshFreeAgentActivation = jest.fn();
          const onAdmitted = jest.fn(() => {
            if (cleanupThrows) throw new Error("cleanup failed");
          });
          let cleanedBeforeResponseRead: boolean | undefined;
          let sdkOptions: unknown;
          mockDesktopState = {
            chatMode: "ask",
            subscription: "free",
            refreshFreeAgentActivation,
          };
          global.fetch = jest.fn(async () =>
            status === 200
              ? { ok: true, status }
              : {
                  ok: false,
                  status,
                  clone: () => ({
                    json: async () =>
                      status === 403
                        ? {
                            code: "forbidden:chat",
                            cause: "Continue with Agent to keep going.",
                            metadata: { free_agent_activation_required: true },
                          }
                        : { code: "rate_limit:chat", cause: "Limit reached" },
                  }),
                },
          ) as unknown as typeof fetch;
          let finish!: () => void;
          mockRegenerate.mockImplementationOnce(
            async (options: { body: Record<string, unknown> }) => {
              sdkOptions = options;
              try {
                await askTransport().transport.fetch("/api/chat", {
                  method: "POST",
                  body: JSON.stringify({
                    chatId: "queued-message-id",
                    messages: [],
                    ...options.body,
                  }),
                });
              } catch (error) {
                askTransport().onError(error as Error);
                return;
              }
              // The SDK reads the response only after fetch returns it.
              cleanedBeforeResponseRead = onAdmitted.mock.calls.length === 1;
              // An admitted reply keeps streaming after HTTP OK.
              await new Promise<void>((resolve) => {
                finish = resolve;
              });
            },
          );
          render(
            <TestWrapper>
              <Chat autoResume={false} />
            </TestWrapper>,
          );
          const body = {
            regenerate: true,
            agentRunRequestId: "regenerate-request-1",
            deferredRegenerateAssistantIds: ["assistant-1"],
          };
          const regenerating = mockChatHandlerArgs.regenerateAdmitted!({
            body,
            onAdmitted,
          });
          try {
            await act(async () => {
              if (status === 200)
                await expect(regenerating).resolves.toBe("admitted");
              else if (status === 403)
                await expect(regenerating).rejects.toThrow(
                  "Continue with Agent to keep going.",
                );
              else await expect(regenerating).resolves.toBe("refused");
            });
            // The callback never reaches the SDK or the serialized request.
            expect(sdkOptions).toEqual({ body });
            if (status === 200) {
              expect(cleanedBeforeResponseRead).toBe(true);
            } else {
              expect(onAdmitted).not.toHaveBeenCalled();
            }
            if (status === 403) {
              expect(refreshFreeAgentActivation).toHaveBeenCalled();
              expect(mockClearError).toHaveBeenCalled();
            }
          } finally {
            await act(async () => finish?.());
            log.mockRestore();
          }
        },
      );

      it("leaves other Ask failures on their existing in-thread handling", async () => {
        mockDesktopState = { chatMode: "ask", subscription: "free" };
        global.fetch = jest.fn(async () => ({
          ok: false,
          status: 500,
          clone: () => ({
            json: async () => ({ code: "bad_request:api", cause: "Boom" }),
          }),
        })) as unknown as typeof fetch;
        render(
          <TestWrapper>
            <Chat autoResume={false} />
          </TestWrapper>,
        );
        mockSendMessage.mockImplementationOnce(async () => {
          const payload = mockSendMessage.mock.calls.at(-1)![0];
          try {
            await postAsk(payload);
          } catch (error) {
            askTransport().onError(error as Error);
          }
        });
        mockSetMessages.mockClear();
        mockClearError.mockClear();

        await act(async () => {
          await expect(
            mockChatHandlerArgs.sendAdmittedMessage!(
              { text: "Explain SSRF" },
              undefined,
              "ask",
            ),
          ).resolves.toBeUndefined();
        });
        expect(mockSetMessages).not.toHaveBeenCalled();
        expect(mockClearError).not.toHaveBeenCalled();
      });
    });

    it("removes a queued item only when its actual Agent transport acknowledges the matching turn", async () => {
      mockLocalConnections = [
        { connectionId: "desktop-row", isDesktop: true, lastSeen: Date.now() },
      ];
      let finish!: () => void;
      mockSendMessage.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            finish = resolve;
          }),
      );
      render(
        <TestWrapper>
          <DisconnectedQueueHarness />
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Queue continue" }));
      await waitFor(() => expect(mockSendMessage).toHaveBeenCalled());
      expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");
      const payload = (
        mockSendMessage.mock.calls.at(-1) as unknown as [unknown]
      )[0];
      const options = mockUseChat.mock.calls.at(-1)![0] as {
        transport: {
          fetch: (url: string, init: RequestInit) => Promise<Response>;
        };
      };
      mockFetchAgentLongStream.mockImplementationOnce(
        async (_init, onRunStarted) => {
          onRunStarted?.({
            chatId: "queued-message-id",
            runId: "synthetic-run",
          });
          return {} as Response;
        },
      );
      await act(async () => {
        await options.transport.fetch("/api/chat", {
          method: "POST",
          body: JSON.stringify({
            chatId: "queued-message-id",
            messages: [payload],
          }),
        });
      });
      expect(screen.getByTestId("pending-queue")).toHaveTextContent("0");
      await act(async () => {
        finish();
      });
    });

    describe("approval buttons while the saved chat lags behind its run", () => {
      const chatId = "queued-message-id";
      const savedChat = (runId?: string) => ({
        value: {
          id: chatId,
          default_model_slug: "agent",
          ...(runId && { active_trigger_run_id: runId }),
        },
      });
      const view = () => (
        <TestWrapper>
          <Chat autoResume={false} />
          <AgentApprovalPrompt
            request={{
              approvalId: "approval-1",
              toolCallId: "tool-1",
              title: "Allow this command?",
              target: "id",
              kind: "terminal",
              operation: "terminal_execute",
            }}
            onStop={async () => true}
          />
        </TestWrapper>
      );
      // The run and its approval session reach the page in one update: the
      // session is among the first parts of the stream the start returns.
      const startRun = async (runId: string) => {
        const options = () =>
          mockUseChat.mock.calls.at(-1)![0] as {
            onData: (part: unknown) => void;
            transport: {
              fetch: (url: string, init: RequestInit) => Promise<Response>;
            };
          };
        let closeStream!: () => void;
        mockFetchAgentLongStream.mockImplementationOnce(
          async (_init, onRunStarted, onRunClosed) => {
            onRunStarted?.({ chatId, runId });
            closeStream = () => onRunClosed?.(runId);
            return {} as Response;
          },
        );
        await act(async () => {
          await options().transport.fetch("/api/chat", {
            method: "POST",
            body: JSON.stringify({ chatId, messages: [{ id: "message-1" }] }),
          });
          options().onData({
            type: "data-agent-approval-session",
            data: {
              chatId,
              sessionId: `session-${runId}`,
              publicAccessToken: "synthetic-token",
            },
          });
        });
        return () => act(async () => closeStream());
      };
      const allowButton = () =>
        screen.queryByRole("button", { name: "Allow once" });

      beforeEach(() => {
        mockDesktopState = { chatMode: "agent", subscription: "pro" };
      });

      it("keeps them in a new chat until its first run ends", async () => {
        // The composer already follows this chat, so its record is loaded as
        // soon as the chat is saved, before it names the run.
        mockChatQueryResult = savedChat();
        const { rerender } = render(view());
        const showSavedChat = async (runId?: string) => {
          mockChatQueryResult = savedChat(runId);
          await act(async () => rerender(view()));
        };

        const closeStream = await startRun("run-1");
        expect(allowButton()).toBeEnabled();
        await showSavedChat();
        expect(allowButton()).toBeEnabled();
        await showSavedChat("run-1");
        expect(allowButton()).toBeEnabled();

        await showSavedChat();
        await closeStream();
        expect(allowButton()).not.toBeInTheDocument();
      });

      it.each(["before", "after"])(
        "keeps a follow-up's when the previous run closes %s its start",
        async (closes) => {
          mockChatQueryResult = savedChat();
          const { rerender } = render(view());
          const closeFirst = await startRun("run-1");
          mockChatQueryResult = savedChat("run-1");
          await act(async () => rerender(view()));

          if (closes === "before") await closeFirst();
          await startRun("run-2");
          if (closes === "after") await closeFirst();
          mockChatQueryResult = savedChat();
          await act(async () => rerender(view()));
          expect(allowButton()).toBeEnabled();
        },
      );
    });

    it("preserves automatic and manual paid Ask queue dispatch", async () => {
      // Free Ask goes through admission instead; paid Ask is never gated.
      mockDesktopState = { subscription: "pro" };
      render(
        <TestWrapper>
          <QueueEditingHarness mode="ask" />
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Save queued edit" }));
      await waitFor(() =>
        expect(mockSendMessage).toHaveBeenCalledWith(
          expect.objectContaining({ text: "updated queued message" }),
          expect.objectContaining({
            body: expect.objectContaining({ mode: "ask" }),
          }),
        ),
      );
      expect(screen.getByTestId("queue-state")).toHaveTextContent("Queued: 0");
      expect(mockChatHandlerArgs.sendQueuedMessage).toBeUndefined();
    });

    describe("a message the server stored while the last response ran", () => {
      const chatId = "queued-chat";
      const view = () => (
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const showQueue = (
        messageQueue: NonNullable<typeof mockDesktopState.messageQueue>,
      ) => {
        mockDesktopState = { ...mockDesktopState, messageQueue };
      };
      const queued = {
        id: "queued-1",
        text: "next",
        timestamp: 1,
        onServer: true,
      };
      const showStatus = (status: "ready" | "streaming") => {
        const chat = mockUseChat();
        mockUseChat.mockReturnValue({ ...chat, status });
      };

      beforeEach(() => {
        jest.useFakeTimers();
        mockRouteParams = { id: chatId };
        mockSavedGoal = null;
        mockPendingSteers = [];
        mockDesktopState = {
          chatMode: "agent",
          subscription: "pro",
          sandboxPreference: "e2b",
          agentSteeringEnabled: true,
          queueChatId: chatId,
          messageQueue: [queued],
          setQueuedMessageDelivery: (_id, deliveryStatus) =>
            showQueue([{ ...queued, deliveryStatus }]),
          removeQueuedMessage: () => showQueue([]),
        };
      });
      afterEach(() => {
        jest.useRealTimers();
        mockPendingSteers = undefined;
      });

      const finishRun = async (approvalSessionId?: string) => {
        const chat = { id: chatId, default_model_slug: "agent" };
        mockChatQueryResult = {
          value: {
            ...chat,
            active_trigger_run_id: "run-1",
            ...(approvalSessionId
              ? { active_agent_approval_session_id: approvalSessionId }
              : {}),
          },
        };
        const { rerender } = render(view());
        await act(async () => jest.advanceTimersByTimeAsync(0));
        expect(mockSendMessage).not.toHaveBeenCalled();
        mockChatQueryResult = { value: { ...chat, finish_reason: "stop" } };
        await act(async () => rerender(view()));
        await act(async () => jest.advanceTimersByTimeAsync(100));
      };

      it("reveals a local follow-up once without pulling the reader back during streaming or editing", async () => {
        mockEditableFollowUps = true;
        const stream = (text: string) =>
          mockUseChat.mockReturnValue({
            ...mockUseChat(),
            status: "streaming",
            messages: [
              {
                id: "reply",
                role: "assistant",
                parts: [{ type: "text", text }],
              },
            ],
          });
        stream("Progress");
        const remote = { ...queued, id: "another-tab" };
        showQueue([remote]);
        const { rerender } = render(view());
        const update = async () => {
          rerender(view());
          await act(async () => jest.advanceTimersByTimeAsync(50));
        };
        mockScrollToBottom.mockClear();
        mockSubmittedFollowUp = { chatId, id: queued.id };
        await update();
        expect(mockScrollToBottom).not.toHaveBeenCalled();

        showQueue([remote, queued]);
        await update();
        expect(mockScrollToBottom).toHaveBeenCalledTimes(1);
        expect(mockScrollToBottom).toHaveBeenCalledWith({
          instant: true,
          force: true,
        });

        mockIsAtBottom = false;
        stream("More progress");
        await update();
        showQueue([remote, { ...queued, editId: "editing" }]);
        await update();
        showQueue([remote, { ...queued, text: "Updated" }]);
        await update();
        expect(mockScrollToBottom).toHaveBeenCalledTimes(1);
      });

      it("is sent at once after a run that needed this browser", async () => {
        await finishRun("session-1");
        expect(mockSendMessage).toHaveBeenCalledTimes(1);
      });

      it("is left to the server for 10 seconds after an unattended run", async () => {
        await finishRun();
        await act(async () => jest.advanceTimersByTimeAsync(9_800));
        expect(mockSendMessage).not.toHaveBeenCalled();
        await act(async () => jest.advanceTimersByTimeAsync(300));
        expect(mockSendMessage).toHaveBeenCalledTimes(1);
      });

      it("lets the Agent's own continuation go first", async () => {
        const chat = { id: chatId, default_model_slug: "agent" };
        mockChatQueryResult = {
          value: {
            ...chat,
            active_trigger_run_id: "run-1",
            active_agent_approval_session_id: "session-1",
          },
        };
        const { rerender } = render(view());
        await act(async () => {
          const options = mockUseChat.mock.calls.at(-1)![0] as {
            onData: (part: unknown) => void;
          };
          options.onData({ type: "data-auto-continue", data: {} });
        });
        mockChatQueryResult = { value: { ...chat, finish_reason: "stop" } };
        await act(async () => rerender(view()));
        await act(async () => jest.advanceTimersByTimeAsync(100));
        expect(mockSendMessage).not.toHaveBeenCalled();
        await act(async () => jest.advanceTimersByTimeAsync(500));
        expect(mockSendMessage.mock.calls).toEqual([
          [
            expect.objectContaining({ metadata: { isAutoContinue: true } }),
            expect.anything(),
          ],
        ]);
      });

      it("is sent at once after an Ask response", async () => {
        mockDesktopState = { ...mockDesktopState, chatMode: "ask" };
        mockChatQueryResult = {
          value: { id: chatId, default_model_slug: "ask" },
        };
        global.fetch = jest
          .fn<typeof fetch>()
          .mockResolvedValue({ ok: true, status: 200 } as Response);
        showStatus("streaming");
        const { rerender } = render(view());
        await act(async () => {
          const options = mockUseChat.mock.calls.at(-1)![0] as {
            transport: {
              fetch: (url: string, init: RequestInit) => Promise<Response>;
            };
          };
          await options.transport.fetch("/api/chat", {
            method: "POST",
            body: JSON.stringify({ chatId, messages: [{ id: "message-1" }] }),
          });
        });
        showStatus("ready");
        await act(async () => rerender(view()));
        await act(async () => jest.advanceTimersByTimeAsync(100));
        expect(mockSendMessage).toHaveBeenCalledTimes(1);
      });
    });

    it("keeps a queued attachment with a missing Desktop path out of automatic dispatch", async () => {
      mockDesktopState = { subscription: "pro" };
      const files: FileMessagePart[] = [
        {
          type: "file",
          mediaType: "text/plain",
          name: "example.txt",
          size: 7,
          storage: "local-desktop",
          localAttachmentId: "native-file",
        },
      ];
      render(
        <TestWrapper>
          <QueueEditingHarness mode="ask" files={files} />
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      await act(async () => {
        fireEvent.click(
          screen.getByRole("button", { name: "Save queued edit" }),
        );
      });
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(screen.getByTestId("queue-state")).toHaveTextContent("Queued: 1");
    });

    it("does not flush queued work when an interrupted local run reconnects", async () => {
      mockRouteParams = { id: "stopped-local" };
      mockRestoredChat = {
        id: "stopped-local",
        sandbox_type: "desktop",
        default_model_slug: "agent",
        finish_reason: "local-connection-lost",
      };
      mockLocalConnections = [];
      const view = () => (
        <TestWrapper>
          <DisconnectedQueueHarness />
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view());
      fireEvent.click(screen.getByRole("button", { name: "Queue continue" }));
      expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");
      mockLocalConnections = [{ connectionId: "desktop-row", isDesktop: true }];
      rerender(view());
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockSendMessage).not.toHaveBeenCalled();
      expect(screen.getByTestId("pending-queue")).toHaveTextContent("1");
    });

    it("holds queued work after an abandoned Cloud browser handoff and allows Goal Resume", async () => {
      global.fetch = jest.fn<typeof fetch>().mockResolvedValue({
        ok: true,
        json: async () => ({ enabled: true }),
      } as Response);
      mockRouteParams = { id: "abandoned-handoff" };
      mockDesktopState = {
        chatMode: "agent",
        subscription: "pro",
        sandboxPreference: "e2b",
      };
      mockRestoredChat = {
        id: "abandoned-handoff",
        sandbox_type: "e2b",
        default_model_slug: "agent",
        active_trigger_run_id: "handoff-run",
      };
      mockSavedGoal = {
        state: "running",
        activeRunId: "handoff-run",
        generation: 4,
        objective: "Complete the form",
        criteria: ["Form complete"],
        sandboxPreference: "e2b",
      };
      const view = () => (
        <TestWrapper>
          <RecoveryQueueProbe />
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view());
      fireEvent.click(
        screen.getByRole("button", { name: "Queue recovery draft" }),
      );
      expect(mockSendMessage).not.toHaveBeenCalled();

      mockSavedGoal = {
        ...mockSavedGoal,
        state: "paused",
        activeRunId: undefined,
      };
      mockRestoredChat = {
        ...mockRestoredChat,
        active_trigger_run_id: undefined,
        finish_reason: "browser-handoff-abandoned",
      };
      await act(async () => rerender(view()));
      const resume = await screen.findByRole("button", { name: "Resume goal" });
      await waitFor(() => expect(resume).toBeEnabled());
      expect(screen.getByTestId("recovery-queue")).toHaveTextContent("1");
      expect(mockSendMessage).not.toHaveBeenCalled();

      fireEvent.click(resume);
      await waitFor(() => expect(mockSendMessage).toHaveBeenCalledTimes(1));
      expect(mockSendMessage.mock.calls[0]?.[1]).toMatchObject({
        body: { goal: { action: "resume", expectedGeneration: 4 } },
      });
    });

    it("keeps an edited queued message pending, then resumes with updated text", async () => {
      render(
        <TestWrapper>
          <QueueEditingHarness />
          <Chat autoResume={false} />
        </TestWrapper>,
      );

      await waitFor(() =>
        expect(screen.getByTestId("queue-state")).toHaveTextContent(
          "Queued: 1",
        ),
      );

      expect(mockSendMessage).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Save queued edit" }));

      await waitFor(() => {
        expect(mockSendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            parts: [{ type: "text", text: "updated queued message" }],
          }),
          expect.anything(),
        );
        expect(screen.getByTestId("queue-state")).toHaveTextContent(
          "Queued: 1",
        );
      });
    });
  });

  describe("History route ownership", () => {
    const { useAutoResume: mockUseAutoResume } = jest.requireMock<{
      useAutoResume: jest.Mock;
    }>("../../hooks/useAutoResume");
    const lastAutoResume = () =>
      mockUseAutoResume.mock.calls.at(-1)![0] as {
        chatId: string;
        autoResume: boolean;
      };

    it("loads saved chats when Back/Forward restores the home route tree at their URLs", async () => {
      // Back/Forward restores the tree captured before replaceState saved the
      // chat: HomePageClient renders without a dynamic id in its params.
      window.history.replaceState({}, "", "/c/chat-a");
      mockRestoredChat = { id: "chat-a", default_model_slug: "ask" };
      mockUseChat.mockReturnValue({ ...mockUseChat(), status: "streaming" });
      const view = () => (
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view());
      expect(mockRouteParams.id).toBeUndefined();
      expect(mockChatHandlerArgs.chatId).toBe("chat-a");
      expect(mockChatHandlerArgs.isExistingChat).toBe(true);
      expect(mockUseChat.mock.calls.at(-1)![0]).toMatchObject({
        id: "chat-a",
      });
      expect(lastAutoResume()).toMatchObject({
        chatId: "chat-a",
        autoResume: true,
      });
      expect(mockStop).not.toHaveBeenCalled();

      // Another history entry for a distinct saved chat keeps the same tree.
      window.history.pushState({}, "", "/c/chat-b");
      mockRestoredChat = { id: "chat-b", default_model_slug: "ask" };
      await act(async () => rerender(view()));
      expect(mockStop).toHaveBeenCalledTimes(1);
      expect(mockChatHandlerArgs.chatId).toBe("chat-b");
      expect(mockChatHandlerArgs.isExistingChat).toBe(true);
      expect(lastAutoResume()).toMatchObject({
        chatId: "chat-b",
        autoResume: true,
      });

      window.history.pushState({}, "", "/");
      mockRestoredChat = undefined;
      mockUseChat.mockReturnValue({ ...mockUseChat(), status: "ready" });
      await act(async () => rerender(view()));
      expect(mockChatHandlerArgs.chatId).toBe("queued-message-id");
      expect(mockChatHandlerArgs.isExistingChat).toBe(false);
      expect(lastAutoResume()).toMatchObject({ autoResume: false });
    });

    it("keeps the mounted Ask stream, title, workspace and draft when its new chat gains the saved URL", async () => {
      mockDesktopState = { chatMode: "ask" };
      global.fetch = jest
        .fn<typeof fetch>()
        .mockResolvedValue({ ok: true } as Response);
      const view = () => (
        <TestWrapper>
          <RecoveryComputerPicker />
          <SelectedComputerProbe />
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view());
      fireEvent.click(screen.getByRole("button", { name: "Use Local QA" }));
      expect(screen.getByTestId("selected-computer")).toHaveTextContent(
        "desktop",
      );
      const draft = screen.getByRole("textbox", { name: "Test draft" });
      fireEvent.change(draft, { target: { value: "follow-up draft" } });
      const id = mockChatHandlerArgs.chatId;
      mockUseChat.mockReturnValue({ ...mockUseChat(), status: "streaming" });
      await act(async () => rerender(view()));
      const options = mockUseChat.mock.calls.at(-1)![0] as {
        onData: (part: unknown) => void;
        transport: {
          fetch: (url: string, init: RequestInit) => Promise<Response>;
        };
      };
      act(() =>
        options.onData({
          type: "data-title",
          data: { chatTitle: "Streamed title" },
        }),
      );
      expect(screen.getByTestId("chat-header")).toHaveAttribute(
        "data-title",
        "Streamed title",
      );

      await act(async () => {
        await options.transport.fetch("/api/chat", {
          method: "POST",
          body: JSON.stringify({ chatId: id, messages: [] }),
        });
      });
      await act(async () => rerender(view()));

      expect(window.location.pathname).toBe(`/c/${id}`);
      expect(mockChatHandlerArgs.chatId).toBe(id);
      expect(mockChatHandlerArgs.isExistingChat).toBe(true);
      expect(mockUseChat.mock.calls.at(-1)![0]).toMatchObject({ id });
      expect(mockStop).not.toHaveBeenCalled();
      expect(lastAutoResume()).toMatchObject({ chatId: id, autoResume: false });
      expect(screen.getByTestId("chat-header")).toHaveAttribute(
        "data-title",
        "Streamed title",
      );
      expect(screen.getByTestId("selected-computer")).toHaveTextContent(
        "desktop",
      );
      // The same composer element still owns the in-progress draft.
      expect(screen.getByRole("textbox", { name: "Test draft" })).toBe(draft);
      expect(draft).toHaveValue("follow-up draft");
    });

    it("keeps a fresh streaming chat when its home navigation commits", async () => {
      const uuid = jest.requireMock<{ v4: jest.Mock }>("uuid");
      let nextId = 0;
      uuid.v4.mockImplementation(() => `generated-${++nextId}`);
      try {
        mockDesktopState = { chatMode: "ask" };
        global.fetch = jest
          .fn<typeof fetch>()
          .mockResolvedValue({ ok: true } as Response);
        const view = () => (
          <TestWrapper>
            <SelectedComputerProbe />
            <Chat autoResume={false} />
          </TestWrapper>
        );
        const { rerender } = render(view());
        const savedId = mockChatHandlerArgs.chatId;
        const options = mockUseChat.mock.calls.at(-1)![0] as {
          transport: {
            fetch: (url: string, init: RequestInit) => Promise<Response>;
          };
        };
        await act(async () => {
          await options.transport.fetch("/api/chat", {
            method: "POST",
            body: JSON.stringify({ chatId: savedId, messages: [] }),
          });
        });
        expect(window.location.pathname).toBe(`/c/${savedId}`);

        // New chat resets local state before its router navigation commits.
        fireEvent.click(
          screen.getByRole("button", { name: "Start fresh chat" }),
        );
        await act(async () => rerender(view()));
        const freshId = mockChatHandlerArgs.chatId;
        expect(freshId).not.toBe(savedId);
        expect(mockChatHandlerArgs.isExistingChat).toBe(false);
        expect(window.location.pathname).toBe(`/c/${savedId}`);

        mockUseChat.mockReturnValue({ ...mockUseChat(), status: "streaming" });
        await act(async () => rerender(view()));
        window.history.pushState({}, "", "/");
        await act(async () => rerender(view()));
        expect(mockChatHandlerArgs.chatId).toBe(freshId);
        expect(mockChatHandlerArgs.isExistingChat).toBe(false);
        expect(mockStop).not.toHaveBeenCalled();
      } finally {
        uuid.v4.mockImplementation(() => "queued-message-id");
      }
    });
  });

  describe("Chat route transition rendering", () => {
    // Keep these source checks with the integration suite so related-test
    // selection includes them when chat.tsx changes.
    const chatSource = readFileSync(
      require.resolve("../chat"),
      "utf8",
    ).replaceAll("\r\n", "\n");

    it("updates route ownership and replaces stale messages in layout effects", () => {
      const layoutEffects = Array.from(
        chatSource.matchAll(
          /^  useLayoutEffect\(\(\) => \{\n([\s\S]*?)^  \},/gm,
        ),
        ([, body]) => body,
      );

      expect(layoutEffects).toContainEqual(
        expect.stringMatching(/\brouteChatId\b[\s\S]*\bsetChatId\(/),
      );
      expect(layoutEffects).toContainEqual(
        expect.stringMatching(
          /\bmessagesChatIdRef\b[\s\S]*\bsetMessages\(serverMessages\)/,
        ),
      );
    });

    it("shows an explicit loading state instead of hiding stale messages", () => {
      expect(chatSource).toContain('data-testid="chat-timeline-loading"');
      expect(chatSource).toContain("Loading task…");
      expect(chatSource).toMatch(/<Messages\s+key=\{chatId\}/);
      expect(chatSource).not.toMatch(
        /isInitialExistingChatLoad\s*\?\s*"opacity-0"/,
      );
    });
  });

  describe("Streaming State", () => {
    it("exposes a saved Ask task before a manual stop", async () => {
      window.history.replaceState({}, "", "/");
      mockDesktopState = { chatMode: "ask" };
      global.fetch = jest
        .fn<typeof fetch>()
        .mockResolvedValue({ ok: true } as Response);
      render(
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      const options = mockUseChat.mock.calls.at(-1)![0] as {
        transport: {
          fetch: (url: string, init: RequestInit) => Promise<Response>;
        };
        onFinish: (result: { isAbort: boolean; isError: boolean }) => void;
      };
      await act(async () => {
        await options.transport.fetch("/api/chat", {
          method: "POST",
          body: JSON.stringify({ chatId: "queued-message-id", messages: [] }),
        });
      });
      expect(window.location.pathname).toBe("/c/queued-message-id");
      act(() => options.onFinish({ isAbort: true, isError: false }));
      expect(window.location.pathname).toBe("/c/queued-message-id");
      expect(mockChatHandlerArgs.isExistingChat).toBe(true);
    });

    it("does not turn an attachment admission error into a saved-task route on finish", () => {
      window.history.replaceState({}, "", "/");
      render(
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      const options = mockUseChat.mock.calls.at(-1)![0] as {
        onError: (error: Error) => void;
        onFinish: (result: { isAbort: boolean; isError: boolean }) => void;
      };
      act(() => {
        options.onError(new Error("Failed to prepare local attachments"));
        options.onFinish({ isAbort: false, isError: true });
      });
      expect(window.location.pathname).toBe("/");
      expect(mockChatHandlerArgs.isExistingChat).toBe(false);
    });
    it.each(["completed", "failed"])(
      "waits for the summary %s event, then sends the new message while the old response is still streaming",
      async (summaryStatus) => {
        mockUseRealChatHandlers = true;
        mockDesktopState = { queueBehavior: "stop-and-send" };
        mockUseChat.mockReturnValue({
          messages: [
            {
              id: "user-1",
              role: "user",
              parts: [{ type: "text", text: "Original task" }],
            },
          ],
          sendMessage: mockSendMessage,
          setMessages: mockSetMessages,
          status: "streaming",
          stop: mockStop,
          error: null,
          regenerate: mockRegenerate,
          resumeStream: mockResumeStream,
        });
        render(
          <TestWrapper>
            <ForkDraftSetter />
            <Chat autoResume={false} />
          </TestWrapper>,
        );
        const onData = (part: unknown) => {
          const options = mockUseChat.mock.calls.at(-1)![0] as {
            onData: (part: unknown) => void;
          };
          act(() => options.onData(part));
        };
        onData({
          type: "data-summarization",
          data: { status: "started", message: "Preparing to continue…" },
        });
        fireEvent.click(
          screen.getByRole("button", { name: "Submit test message" }),
        );
        expect(mockStop).not.toHaveBeenCalled();
        expect(mockSendMessage).not.toHaveBeenCalled();
        onData({
          type: "data-summarization",
          data: { status: summaryStatus, message: "" },
        });
        await waitFor(() => expect(mockSendMessage).toHaveBeenCalledTimes(1));
        expect(mockStop).toHaveBeenCalledTimes(1);
        // A free Ask is sent through admission, as a full user message.
        expect(mockSendMessage).toHaveBeenCalledWith(
          expect.objectContaining({
            parts: [{ type: "text", text: "continue" }],
          }),
          expect.anything(),
        );
        onData({
          type: "data-summarization",
          data: { status: summaryStatus, message: "" },
        });
        expect(mockSendMessage).toHaveBeenCalledTimes(1);
      },
    );

    it("accepts an idempotent Goal admission for a closed run without restoring it", async () => {
      mockDesktopState = { chatMode: "agent" };
      require("convex/react").useConvex().query.mockResolvedValue(false);
      render(
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      const options = mockUseChat.mock.calls.at(-1)![0] as {
        transport: {
          fetch: (url: string, init: RequestInit) => Promise<Response>;
        };
      };
      mockResumeAgentLongStream.mockResolvedValueOnce({} as Response);
      await options.transport.fetch(
        "/api/agent/resume?chatId=queued-message-id",
        { method: "GET" },
      );
      act(() =>
        mockResumeAgentLongStream.mock.calls.at(-1)![2]!("already-finished"),
      );
      mockFetchAgentLongStream.mockImplementationOnce(
        async (_init, _started, _closed, admitted) => {
          admitted?.({
            chatId: "queued-message-id",
            runId: "already-finished",
          });
          return {} as Response;
        },
      );
      mockSendMessage.mockImplementationOnce(async () => {
        const payload = mockSendMessage.mock.calls.at(-1)![0];
        await options.transport.fetch("/api/chat", {
          method: "POST",
          body: JSON.stringify({
            chatId: "queued-message-id",
            messages: [payload],
          }),
        });
      });
      await act(async () => {
        await expect(
          mockChatHandlerArgs.sendAdmittedMessage!({ text: "Use blue" }),
        ).resolves.toBeUndefined();
      });
      expect(mockChatHandlerArgs.activeTriggerRunRef?.current).toBeUndefined();
    });

    it("does not restore a closed local run from buffered correlation data", async () => {
      render(
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      const options = mockUseChat.mock.calls.at(-1)![0] as {
        onData: (part: unknown) => void;
        transport: {
          fetch: (url: string, init: RequestInit) => Promise<Response>;
        };
      };
      mockResumeAgentLongStream.mockResolvedValueOnce({} as Response);
      await options.transport.fetch(
        "/api/agent/resume?chatId=queued-message-id",
        { method: "GET" },
      );
      const onRunClosed = mockResumeAgentLongStream.mock.calls.at(-1)![2]!;
      act(() => onRunClosed("run-finished"));
      act(() =>
        options.onData({
          type: "data-agent-run-correlation",
          data: { runId: "run-finished", token: "synthetic" },
        }),
      );
      expect(mockChatHandlerArgs.activeTriggerRunRef?.current).toBeUndefined();
    });

    it("keeps the local cancellation target when an older stream finishes before persisted state catches up", async () => {
      render(
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      expect(mockChatHandlerArgs.activeTriggerRunRef?.current).toBeUndefined();
      const options = mockUseChat.mock.calls.at(-1)![0] as {
        onData: (part: unknown) => void;
        onFinish: (result: { isAbort: boolean }) => void;
        transport: {
          fetch: (url: string, init: RequestInit) => Promise<Response>;
        };
      };
      mockResumeAgentLongStream.mockResolvedValueOnce({} as Response);
      await options.transport.fetch(
        "/api/agent/resume?chatId=queued-message-id",
        { method: "GET" },
      );
      const onRunClosed = mockResumeAgentLongStream.mock.calls.at(-1)![2]!;
      act(() =>
        options.onData({
          type: "data-agent-run-correlation",
          data: { runId: "run-local-before-query", token: "synthetic" },
        }),
      );
      expect(mockChatHandlerArgs.activeTriggerRunRef?.current).toBe(
        "run-local-before-query",
      );
      act(() => options.onFinish({ isAbort: true }));
      act(() => onRunClosed("run-previous"));
      expect(mockChatHandlerArgs.activeTriggerRunRef?.current).toBe(
        "run-local-before-query",
      );
      act(() => onRunClosed("run-local-before-query"));
      expect(mockChatHandlerArgs.activeTriggerRunRef?.current).toBeUndefined();
    });

    describe("terminal snapshot origin", () => {
      const runId = "run-origin";
      const partialSaveCalls = (fetchMock: jest.Mock<typeof fetch>) =>
        fetchMock.mock.calls.filter(
          ([url]) => url === "/api/agent/partial-save",
        );
      // Streams one visible Agent answer for `runId` and routes each endpoint
      // to its own reply; the status reply decides the reconciliation branch.
      const startStreamingRun = (
        statusReply: () => Partial<Response>,
        partialSaveReplies: Array<Partial<Response>> = [],
      ) => {
        jest.useFakeTimers();
        mockDesktopState = { chatMode: "agent" };
        mockUseChat.mockReturnValue({
          messages: [
            {
              id: runId,
              role: "assistant",
              parts: [{ type: "text", text: "Partial answer" }],
            },
          ],
          sendMessage: mockSendMessage,
          setMessages: mockSetMessages,
          clearError: mockClearError,
          status: "streaming",
          stop: mockStop,
          error: null,
          regenerate: mockRegenerate,
          resumeStream: mockResumeStream,
        });
        const fetchMock = jest.fn<typeof fetch>(async (url) => {
          if (url === "/api/agent/status") return statusReply() as Response;
          if (url === "/api/agent/partial-save")
            return (partialSaveReplies.shift() ?? {
              ok: true,
              status: 200,
            }) as Response;
          return { ok: true, status: 200, json: async () => ({}) } as Response;
        });
        global.fetch = fetchMock;
        return fetchMock;
      };
      const correlateRun = () => {
        const options = mockUseChat.mock.calls.at(-1)![0] as {
          onData: (part: unknown) => void;
        };
        act(() =>
          options.onData({
            type: "data-agent-run-correlation",
            data: { runId, token: "synthetic-token" },
          }),
        );
      };
      const expectOneLabelledSave = (
        fetchMock: jest.Mock<typeof fetch>,
        chatId: string,
        origin: string,
        detachedChatState?: string,
      ) => {
        const [[, init]] = partialSaveCalls(fetchMock);
        expect(init?.headers).toEqual({
          "Content-Type": "application/json",
          "X-Agent-Partial-Save-Origin": origin,
          ...(detachedChatState && {
            "X-Agent-Detached-Chat-State": detachedChatState,
          }),
        });
        // The label travels only in the header; the body keeps clientReason.
        expect(JSON.parse(String(init?.body))).toEqual({
          chatId,
          message: { id: runId, role: "assistant", parts: expect.any(Array) },
          clientReason: "resume_terminal_204",
          triggerRunId: runId,
          runCorrelationToken: "synthetic-token",
        });
        expect(String(init?.body)).not.toContain(origin);
        if (detachedChatState)
          expect(String(init?.body)).not.toContain(detachedChatState);
        return init;
      };

      afterEach(() => {
        jest.useRealTimers();
      });

      it.each([
        ["status_404", () => ({ ok: false, status: 404 })],
        [
          "status_terminal",
          () => ({
            ok: true,
            status: 200,
            json: async () => ({ terminal: true }),
          }),
        ],
      ] as const)(
        "labels the snapshot scheduled by a %s status check",
        async (origin, statusReply) => {
          const fetchMock = startStreamingRun(statusReply);
          render(
            <TestWrapper>
              <Chat autoResume={false} />
            </TestWrapper>,
          );
          correlateRun();

          await act(async () => {
            await jest.advanceTimersByTimeAsync(5_000);
          });
          expect(
            fetchMock.mock.calls.filter(([url]) => url === "/api/agent/status"),
          ).toHaveLength(1);
          // The gated writer still waits out its grace before posting.
          expect(partialSaveCalls(fetchMock)).toHaveLength(0);
          await act(async () => {
            await jest.advanceTimersByTimeAsync(500);
          });

          expect(partialSaveCalls(fetchMock)).toHaveLength(1);
          expectOneLabelledSave(fetchMock, "queued-message-id", origin);
        },
      );

      it("labels a detached persisted run and keeps the label on recovery retry", async () => {
        mockRouteParams = { id: "origin-chat" };
        mockRestoredChat = {
          id: "origin-chat",
          default_model_slug: "agent",
          active_trigger_run_id: runId,
        };
        // A non-terminal status proves the save came from the detached branch.
        const fetchMock = startStreamingRun(
          () => ({ ok: true, status: 200, json: async () => ({}) }),
          [{ ok: false, status: 503 }],
        );
        const view = () => (
          <TestWrapper>
            <Chat autoResume={false} />
          </TestWrapper>
        );
        const { rerender } = render(view());
        correlateRun();
        delete mockRestoredChat.active_trigger_run_id;
        await act(async () => rerender(view()));
        await act(async () => {
          await jest.advanceTimersByTimeAsync(500);
        });

        expect(
          fetchMock.mock.calls.filter(([url]) => url === "/api/agent/status"),
        ).toHaveLength(0);
        expect(partialSaveCalls(fetchMock)).toHaveLength(1);
        const firstInit = expectOneLabelledSave(
          fetchMock,
          "origin-chat",
          "persisted_run_detached",
          "run_cleared",
        );

        // The queue retains the failed write; recovery replays it unchanged.
        await act(async () => {
          await expect(
            mockChatHandlerArgs.prepareAgentRecovery!(),
          ).resolves.toBe(false);
        });
        const saves = partialSaveCalls(fetchMock);
        expect(saves).toHaveLength(2);
        expect(saves[1][1]).toEqual(firstInit);
      });

      it("does not stop the first send after a page load before it has a run", async () => {
        mockRouteParams = { id: "origin-chat" };
        mockRestoredChat = { id: "origin-chat", default_model_slug: "agent" };
        const fetchMock = startStreamingRun(() => ({ ok: true, status: 200 }));
        const streaming = mockUseChat();
        mockUseChat.mockReturnValue({ ...streaming, status: "ready" });
        const view = () => (
          <TestWrapper>
            <Chat autoResume={false} />
          </TestWrapper>
        );
        const { rerender } = render(view());
        await act(async () => {
          await jest.advanceTimersByTimeAsync(500);
        });

        // Sent, but the server has not answered with a run or a refusal yet.
        mockUseChat.mockReturnValue({ ...streaming, status: "submitted" });
        await act(async () => rerender(view()));
        await act(async () => {
          await jest.advanceTimersByTimeAsync(10_000);
        });

        expect(mockStop).not.toHaveBeenCalled();
        expect(partialSaveCalls(fetchMock)).toHaveLength(0);
      });

      describe("detached chat state", () => {
        const activeChat = () => ({
          id: "origin-chat",
          default_model_slug: "agent",
          active_trigger_run_id: runId,
        });
        // Starts on a loaded active run, then detaches it by replacing the
        // chat subscription result exactly.
        const detachWith = async (
          result: unknown,
          partialSaveReplies: Array<Partial<Response>> = [],
        ) => {
          mockRouteParams = { id: "origin-chat" };
          mockChatQueryResult = { value: activeChat() };
          const fetchMock = startStreamingRun(
            () => ({ ok: true, status: 200, json: async () => ({}) }),
            partialSaveReplies,
          );
          const view = () => (
            <TestWrapper>
              <Chat autoResume={false} />
            </TestWrapper>
          );
          const { rerender } = render(view());
          correlateRun();
          mockChatQueryResult = { value: result };
          await act(async () => rerender(view()));
          return { fetchMock, rerender: () => rerender(view()) };
        };
        const expectNoStatusPolls = (fetchMock: jest.Mock<typeof fetch>) =>
          expect(
            fetchMock.mock.calls.filter(([url]) => url === "/api/agent/status"),
          ).toHaveLength(0);

        it.each([
          ["a null chat result", null, "chat_null"],
          ["an unloaded chat result", undefined, "chat_unloaded"],
          [
            "another chat's record",
            { id: "another-chat", default_model_slug: "agent" },
            undefined,
          ],
        ] as const)(
          "labels a detached save after %s",
          async (_case, result, state) => {
            const { fetchMock } = await detachWith(result);
            await act(async () => {
              await jest.advanceTimersByTimeAsync(500);
            });

            expectNoStatusPolls(fetchMock);
            expect(partialSaveCalls(fetchMock)).toHaveLength(1);
            expectOneLabelledSave(
              fetchMock,
              "origin-chat",
              "persisted_run_detached",
              state,
            );
          },
        );

        it("keeps the scheduled state through grace and recovery retry", async () => {
          const { fetchMock, rerender } = await detachWith(null, [
            { ok: false, status: 503 },
          ]);
          // Later subscription results neither relabel nor add a request.
          mockChatQueryResult = { value: undefined };
          await act(async () => rerender());
          await act(async () => {
            await jest.advanceTimersByTimeAsync(500);
          });
          expect(partialSaveCalls(fetchMock)).toHaveLength(1);
          const firstInit = expectOneLabelledSave(
            fetchMock,
            "origin-chat",
            "persisted_run_detached",
            "chat_null",
          );

          mockChatQueryResult = {
            value: { id: "origin-chat", default_model_slug: "agent" },
          };
          await act(async () => rerender());
          await act(async () => {
            await expect(
              mockChatHandlerArgs.prepareAgentRecovery!(),
            ).resolves.toBe(false);
          });
          expectNoStatusPolls(fetchMock);
          const saves = partialSaveCalls(fetchMock);
          expect(saves).toHaveLength(2);
          expect(saves[1][1]).toEqual(firstInit);
        });
      });
    });
  });

  describe("Error Handling", () => {
    it("should render when error occurs", () => {
      const testError = new Error("Test error");
      mockUseChat.mockReturnValue({
        messages: [],
        sendMessage: mockSendMessage,
        setMessages: mockSetMessages,
        status: "ready",
        stop: mockStop,
        error: testError,
        regenerate: mockRegenerate,
        resumeStream: mockResumeStream,
      });

      render(
        <TestWrapper>
          <Chat autoResume={false} />
        </TestWrapper>,
      );

      expect(screen.getByRole("heading", { level: 1 })).toBeInTheDocument();
    });
  });

  describe("Sidebar Behavior", () => {
    it("focuses the selected file when Computer becomes a narrow overlay", async () => {
      mockSelectedComputerTab = true;
      const rects = jest
        .spyOn(HTMLElement.prototype, "getClientRects")
        .mockImplementation(function (this: HTMLElement) {
          return (this.closest("[hidden]")
            ? []
            : [{}]) as unknown as DOMRectList;
        });
      render(
        <TestWrapper>
          <OpenComputerSidebarHarness />
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Open Computer" }));
      await screen.findByTestId("computer-sidebar");
      act(() => {
        mockComputerOverlayMedia = true;
        mockOverlayListeners.forEach((listener) => listener());
      });
      await waitFor(() =>
        expect(
          screen.getByRole("tab", { name: "Selected file" }),
        ).toHaveFocus(),
      );
      rects.mockRestore();
    });

    it("preserves an open editor draft across split and overlay layouts", async () => {
      const view = (
        <TestWrapper>
          <OpenComputerSidebarHarness />
          <Chat autoResume={false} />
        </TestWrapper>
      );
      const { rerender } = render(view);
      fireEvent.click(screen.getByRole("button", { name: "Open Computer" }));
      fireEvent.change(
        await screen.findByRole("textbox", { name: "Computer draft" }),
        { target: { value: "Unsaved goal edits" } },
      );
      mockComputerOverlayMedia = true;
      rerender(
        <TestWrapper>
          <OpenComputerSidebarHarness />
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      expect(
        screen.getByRole("dialog", { name: "HackerAI’s Computer" }),
      ).toBeInTheDocument();
      expect(
        screen.getByRole("textbox", { name: "Computer draft" }),
      ).toHaveValue("Unsaved goal edits");
      mockComputerOverlayMedia = false;
      rerender(
        <TestWrapper>
          <OpenComputerSidebarHarness />
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      expect(
        screen.queryByRole("dialog", { name: "HackerAI’s Computer" }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("textbox", { name: "Computer draft" }),
      ).toHaveValue("Unsaved goal edits");
    });
    it("preserves the controller draft when the browser panel is closed and reopened", async () => {
      const CloseComputer = () => {
        const { closeSidebar } = useGlobalState();
        return <button onClick={closeSidebar}>Close computer panel</button>;
      };
      render(
        <TestWrapper>
          <OpenComputerSidebarHarness />
          <CloseComputer />
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Open Computer" }));
      fireEvent.change(
        await screen.findByRole("textbox", { name: "Computer draft" }),
        { target: { value: "Keep unsaved Goal edits" } },
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Close computer panel" }),
      );
      expect(screen.queryByTestId("computer-sidebar")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Open Computer" }));
      expect(
        await screen.findByRole("textbox", { name: "Computer draft" }),
      ).toHaveValue("Keep unsaved Goal edits");
    });
    it("uses the Goal editor close action for overlay Escape after retaining the controller", async () => {
      mockComputerOverlayMedia = true;
      const OpenGoal = () => {
        const { openSidebar } = useGlobalState();
        return (
          <button
            onClick={() => openSidebar({ kind: "goal", chatId: "chat-1" })}
          >
            Open test goal
          </button>
        );
      };
      render(
        <TestWrapper>
          <OpenGoal />
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Open test goal" }));
      fireEvent.change(
        await screen.findByRole("textbox", { name: "Computer draft" }),
        { target: { value: "Discard this edit" } },
      );
      fireEvent.keyDown(document, { key: "Escape" });
      expect(screen.queryByTestId("computer-sidebar")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Open test goal" }));
      expect(
        await screen.findByRole("textbox", { name: "Computer draft" }),
      ).toHaveValue("");
    });
    it("restores a chat's Computer sidebar location across switches until explicitly closed", async () => {
      const {
        writeChatComputerSidebarState,
        readChatComputerSidebarState,
        clearAllChatComputerSidebarStates,
      } =
        require("@/lib/utils/client-storage") as typeof import("@/lib/utils/client-storage");
      const userId = "user-1";
      global.fetch = jest.fn<typeof fetch>().mockResolvedValue({
        ok: true,
        json: async () => ({}),
      } as Response);
      mockUseAuth.mockReturnValue({
        ...defaultAuth,
        user: { id: userId },
        isAuthenticated: true,
      });
      clearAllChatComputerSidebarStates();
      writeChatComputerSidebarState(
        "chat-saved-a",
        {
          activeTab: "files",
          filesSource: "workspace",
          workspacePath: "recon/nmap",
        },
        userId,
      );

      const CloseComputer = () => {
        const { closeSidebar } = useGlobalState();
        return (
          <button type="button" onClick={() => closeSidebar()}>
            Close computer panel
          </button>
        );
      };

      const renderAt = (id: string) => {
        mockRouteParams = { id };
        mockRestoredChat = { id, default_model_slug: "agent" };
        window.history.replaceState({}, "", `/c/${id}`);
        return (
          <TestWrapper>
            <CloseComputer />
            <Chat autoResume={false} />
          </TestWrapper>
        );
      };

      try {
        const { rerender } = render(renderAt("chat-saved-a"));
        const sidebar = await screen.findByTestId("computer-sidebar");
        expect(sidebar).toHaveAttribute("data-initial-tab", "files");
        expect(sidebar).toHaveAttribute("data-initial-path", "recon/nmap");

        // Switching to a chat with no saved sidebar closes the live view without erasing chat-saved-a.
        rerender(renderAt("chat-closed-b"));
        expect(
          screen.queryByTestId("computer-sidebar"),
        ).not.toBeInTheDocument();
        expect(
          readChatComputerSidebarState("chat-saved-a", userId),
        ).toBeDefined();

        // Returning to chat-saved-a reopens at the exact saved location.
        rerender(renderAt("chat-saved-a"));
        const restored = await screen.findByTestId("computer-sidebar");
        expect(restored).toHaveAttribute("data-initial-tab", "files");
        expect(restored).toHaveAttribute("data-initial-path", "recon/nmap");

        // Explicitly closing removes chat-saved-a from storage so returning keeps it closed.
        fireEvent.click(
          screen.getByRole("button", { name: "Close computer panel" }),
        );
        expect(
          screen.queryByTestId("computer-sidebar"),
        ).not.toBeInTheDocument();
        expect(
          readChatComputerSidebarState("chat-saved-a", userId),
        ).toBeUndefined();

        rerender(renderAt("chat-closed-b"));
        rerender(renderAt("chat-saved-a"));
        expect(
          screen.queryByTestId("computer-sidebar"),
        ).not.toBeInTheDocument();
      } finally {
        clearAllChatComputerSidebarStates();
      }
    });
    it.each(["handled", "composing"])(
      "keeps the overlay open when Escape is %s",
      async (state) => {
        mockComputerOverlayMedia = true;
        render(
          <TestWrapper>
            <OpenComputerSidebarHarness />
            <Chat autoResume={false} />
          </TestWrapper>,
        );
        fireEvent.click(screen.getByRole("button", { name: "Open Computer" }));
        await screen.findByTestId("computer-sidebar");
        const event = new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
          isComposing: state === "composing",
        });
        if (state === "handled") event.preventDefault();
        fireEvent(document, event);
        expect(screen.getByTestId("computer-open-state")).toHaveTextContent(
          "open",
        );
      },
    );
    it("restarts takeover with a hidden signal without replaying the private popup note", async () => {
      render(
        <TestWrapper>
          <OpenComputerSidebarHarness />
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Open Computer" }));
      await screen.findByTestId("computer-sidebar");
      // An older backend may still return the note; never echo or overwrite it.
      await act(async () => {
        await expect(
          mockBrowserContinue({
            id: "private-note-id",
            text: "STOP! /LAB?X=YES café 日本語 😀",
          }),
        ).rejects.toThrow("Your note is saved");
      });
      expect(mockSendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "private-note-id-continue",
          role: "user",
          metadata: { isAutoContinue: true },
          parts: [{ type: "text", text: "Continue after browser takeover." }],
        }),
        {
          body: expect.objectContaining({
            mode: "agent",
            isAutoContinue: true,
          }),
        },
      );
      expect(JSON.stringify(mockSendMessage.mock.calls)).not.toContain("STOP!");
    });

    it("scopes failure context to the layout and chat content boundaries", () => {
      render(
        <TestWrapper>
          <ChatLayout>
            <Chat autoResume={false} />
          </ChatLayout>
        </TestWrapper>,
      );

      const layout = screen.getByTestId("error-boundary-chat_layout");
      const content = screen.getByTestId("error-boundary-chat_content");
      expect(screen.queryByTestId("error-boundary-unscoped")).toBeNull();
      expect(layout).toContainElement(screen.getByTestId("sidebar"));
      expect(layout).toContainElement(content);
      expect(content).toContainElement(screen.getByTestId("chat-input"));
      expect(content).not.toContainElement(screen.getByTestId("sidebar"));
    });

    it("uses a bounded split pane for Computer on wide workspaces", async () => {
      render(
        <TestWrapper>
          <OpenComputerSidebarHarness />
          <Chat autoResume={false} />
        </TestWrapper>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Open Computer" }));

      await waitFor(() => {
        expect(screen.getByTestId("computer-sidebar")).toBeInTheDocument();
      });
      expect(screen.getByTestId("computer-sidebar-container")).toHaveAttribute(
        "data-layout",
        "split",
      );
      expect(screen.getByTestId("computer-sidebar-container")).toHaveClass(
        "w-1/2",
      );
    });

    it("preserves the Computer controller across responsive layout changes", async () => {
      render(
        <TestWrapper>
          <OpenComputerSidebarHarness />
          <Chat autoResume={false} />
        </TestWrapper>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Open Computer" }));
      const controller = await screen.findByTestId("computer-sidebar");
      for (const overlay of [true, false]) {
        act(() => {
          mockComputerOverlayMedia = overlay;
          mockOverlayListeners.forEach((listener) => listener());
        });
        expect(
          screen.getByTestId("computer-sidebar-container"),
        ).toHaveAttribute("data-layout", overlay ? "overlay" : "split");
        expect(screen.getByTestId("computer-sidebar")).toBe(controller);
      }
    });

    it.each([true, false])(
      "restores a goal control before the editor loads (trigger focused: %s)",
      async (focusTrigger) => {
        mockComputerOverlayMedia = true;
        const GoalSidebarHarness = () => {
          const { openSidebar, sidebarOpen } = useGlobalState();
          return sidebarOpen ? null : (
            <button
              aria-label="Edit goal"
              onClick={() => openSidebar({ kind: "goal", chatId: "chat-1" })}
            >
              Edit
            </button>
          );
        };
        render(
          <TestWrapper>
            <GoalSidebarHarness />
            <Chat autoResume={false} />
          </TestWrapper>,
        );
        const trigger = screen.getByRole("button", { name: "Edit goal" });
        if (focusTrigger) trigger.focus();
        fireEvent.click(trigger);
        const dialog = await screen.findByRole("dialog", { name: "Edit goal" });
        // The sidebar shell can mount before the dynamically loaded goal textarea.
        expect(
          screen.queryByRole("textbox", { name: "Goal objective" }),
        ).not.toBeInTheDocument();
        dialog.focus();
        fireEvent.keyDown(dialog, { key: "Escape" });
        await waitFor(() =>
          expect(
            screen.getByRole("button", { name: "Edit goal" }),
          ).toHaveFocus(),
        );
      },
    );

    it("uses an accessible Computer overlay on narrow workspaces", async () => {
      mockComputerOverlayMedia = true;
      const rects = jest
        .spyOn(HTMLElement.prototype, "getClientRects")
        .mockImplementation(function (this: HTMLElement) {
          return (this.hidden ? [] : [{}]) as unknown as DOMRectList;
        });

      render(
        <TestWrapper>
          <OpenComputerSidebarHarness />
          <Chat autoResume={false} />
        </TestWrapper>,
      );

      const trigger = screen.getByRole("button", { name: "Open Computer" });
      trigger.focus();
      fireEvent.click(trigger);

      expect(screen.getByTestId("computer-open-state")).toHaveTextContent(
        "open",
      );
      expect(
        await screen.findByTestId("computer-sidebar-container"),
      ).toHaveAttribute("data-layout", "overlay");
      expect(
        screen.getByRole("dialog", { name: "HackerAI’s Computer" }),
      ).toBeInTheDocument();
      expect(screen.getByTestId("computer-sidebar")).toBeInTheDocument();

      const firstAction = screen.getByRole("button", {
        name: "First computer action",
      });
      const lastAction = screen.getByText("More computer actions");
      await waitFor(() => expect(firstAction).toHaveFocus());

      // Portal dialogs (browser takeover / exit prompt) own their keyboard focus.
      const portal = document.createElement("div");
      portal.setAttribute("role", "dialog");
      const portalInput = document.createElement("input");
      portal.append(portalInput);
      document.body.append(portal);
      try {
        portalInput.focus();
        fireEvent.keyDown(portalInput, { key: "Escape" });
        expect(screen.getByTestId("computer-open-state")).toHaveTextContent(
          "open",
        );
        expect(portalInput).toHaveFocus();
      } finally {
        portal.remove();
      }

      lastAction.focus();
      fireEvent.keyDown(document, { key: "Tab" });
      expect(firstAction).toHaveFocus();
      fireEvent.keyDown(document, { key: "Tab", shiftKey: true });
      expect(lastAction).toHaveFocus();

      fireEvent.keyDown(document, { key: "Escape" });
      await waitFor(() => {
        expect(
          screen.queryByRole("dialog", { name: "HackerAI’s Computer" }),
        ).not.toBeInTheDocument();
      });
      expect(trigger).toHaveFocus();
      rects.mockRestore();
    });

    it("excludes high-volume data-terminal/subagent/file-metadata chunks from DataStreamProvider while forwarding appendMessage and auto-continue", async () => {
      expect(shouldAppendToSharedDataStream("data-appendMessage")).toBe(true);
      expect(shouldAppendToSharedDataStream("data-auto-continue")).toBe(true);
      expect(shouldAppendToSharedDataStream("data-terminal")).toBe(false);
      expect(shouldAppendToSharedDataStream("data-subagent-lifecycle")).toBe(
        false,
      );
      expect(shouldAppendToSharedDataStream("data-file-metadata")).toBe(false);

      const DataStreamProbe = () => {
        const { dataStream } = useDataStreamParts();
        return (
          <output data-testid="shared-stream-types">
            {dataStream.map((part: { type: string }) => part.type).join(",")}
          </output>
        );
      };

      render(
        <TestWrapper>
          <DataStreamProbe />
          <Chat autoResume={false} />
        </TestWrapper>,
      );

      const options = mockUseChat.mock.calls.at(-1)![0] as {
        onData: (part: unknown) => void;
      };

      act(() => {
        options.onData({
          type: "data-terminal",
          data: { toolCallId: "term-1", terminal: "line 1\n" },
        });
        options.onData({
          type: "data-subagent-lifecycle",
          data: { subagentId: "sa-1", status: "running" },
        });
        options.onData({
          type: "data-file-metadata",
          data: { messageId: "m-1", fileDetails: [] },
        });
        options.onData({
          type: "data-appendMessage",
          data: "persisted",
        });
        options.onData({
          type: "data-auto-continue",
          data: { status: "continuing" },
        });
      });

      await waitFor(() =>
        expect(screen.getByTestId("shared-stream-types")).toHaveTextContent(
          "data-appendMessage,data-auto-continue",
        ),
      );
    });

    // Mobile task navigation is covered by ChatLayout accessibility tests.
  });
});
