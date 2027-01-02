import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createRef, useLayoutEffect } from "react";
import type { ReactNode } from "react";
import {
  DataStreamProvider,
  useDataStreamDispatch,
} from "../DataStreamProvider";
import { Messages } from "../Messages";
import { deriveChatTimelineRows } from "../message-timeline-rows";
import type { ChatMessage } from "@/types";
import {
  mockLegendListRender,
  mockLegendListScrollToIndex,
} from "../../../__mocks__/@legendapp/list-react";
import { ConvexError } from "convex/values";
import { useMutation as getMockMutation } from "../../../__mocks__/convex-react";
import { toast } from "sonner";

jest.mock("../MessageErrorState", () => ({
  MessageErrorState: ({
    onRetry,
  }: {
    onRetry: (
      options: import("../../hooks/useChatHandlers").RetryOptions,
    ) => void | Promise<void>;
  }) => (
    <button
      onClick={() => {
        // Observe the discarded callback promise without failing the Jest worker.
        void Promise.resolve(
          onRetry({
            selectedModel: "auto",
            limitRescue: { type: "paid_daily_free_allowance" },
          }),
        ).catch(() => undefined);
      }}
    >
      Use daily allowance
    </button>
  ),
}));

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({ subscription: "free" }),
}));

jest.mock("../MessageItem", () => ({
  MessageItem: ({
    canEdit,
    isEditing,
    lastUserMessageIndex,
    message,
    onStartEdit,
    onSaveEdit,
    onCancelEdit,
    onBranchMessage,
    status,
    finishReason,
    continueDisabledReason,
    onContinue,
    feedbackInputMessageId,
    onFeedback,
    onFeedbackSubmit,
    onFeedbackCancel,
  }: {
    canEdit: boolean;
    isEditing: boolean;
    lastUserMessageIndex?: number;
    message: ChatMessage;
    onStartEdit: (messageId: string) => void;
    onSaveEdit: (content: string, files: string[]) => Promise<void>;
    onCancelEdit: () => void;
    onBranchMessage: (messageId: string) => Promise<void>;
    status: string;
    finishReason?: string;
    continueDisabledReason?: string;
    onContinue?: () => void;
    feedbackInputMessageId: string | null;
    onFeedback: (messageId: string, type: "positive" | "negative") => void;
    onFeedbackSubmit: (details: string) => Promise<void>;
    onFeedbackCancel: () => void;
  }) => {
    const { FinishReasonNotice } = jest.requireActual("../FinishReasonNotice");
    const { MessageEditor } = jest.requireActual("../MessageEditor");
    const { FeedbackInput } = jest.requireActual("../FeedbackInput");
    return (
      <div
        data-testid={`message-${message.id}`}
        data-status={status}
        data-last-user-message-index={lastUserMessageIndex}
      >
        <button
          type="button"
          aria-label={`Branch ${message.id}`}
          onClick={() => onBranchMessage(message.id)}
        >
          Branch
        </button>
        {message.role === "assistant" && (
          <button
            type="button"
            aria-label={`Rate ${message.id} negative`}
            onClick={() => onFeedback(message.id, "negative")}
          >
            Bad response
          </button>
        )}
        {feedbackInputMessageId === message.id && (
          <FeedbackInput
            onSend={onFeedbackSubmit}
            onCancel={onFeedbackCancel}
          />
        )}
        {message.role === "assistant" &&
          finishReason === "local-connection-lost" && (
            <FinishReasonNotice
              finishReason={finishReason}
              continueDisabledReason={continueDisabledReason}
              onContinue={onContinue}
              mode="agent"
              status={status}
            />
          )}
        {isEditing ? (
          <div data-testid="message-editor">
            Editing {message.id}
            <MessageEditor
              initialContent="Revised goal"
              initialFiles={message.parts.filter(
                (part) => part.type === "file",
              )}
              onSave={onSaveEdit}
              onCancel={onCancelEdit}
            />
          </div>
        ) : canEdit ? (
          <button
            type="button"
            aria-label="Edit message"
            onClick={() => onStartEdit(message.id)}
          >
            Edit
          </button>
        ) : null}
      </div>
    );
  },
}));

jest.mock("../AgentActivityRow", () => ({
  AgentActivityRow: ({
    suppressReasoningAutoOpen,
  }: {
    suppressReasoningAutoOpen: boolean;
  }) => (
    <div
      data-testid="agent-activity-row"
      data-suppress-reasoning-auto-open={suppressReasoningAutoOpen}
    />
  ),
}));

jest.mock("../AgentWorkHeader", () => ({
  AgentWorkHeader: () => null,
}));

jest.mock("../../hooks/useFileUrlCache", () => ({
  useFileUrlCache: () => ({
    getCachedUrl: jest.fn(),
    setCachedUrl: jest.fn(),
  }),
}));

const messages = [
  {
    id: "user-1",
    role: "user",
    parts: [{ type: "text", text: "Question" }],
  },
  {
    id: "assistant-1",
    role: "assistant",
    parts: [{ type: "text", text: "Answer" }],
  },
] as ChatMessage[];

const navigatorMessages = [
  ...messages,
  {
    id: "user-2",
    role: "user",
    parts: [{ type: "text", text: "Follow-up question" }],
  },
  {
    id: "assistant-2",
    role: "assistant",
    parts: [{ type: "text", text: "Follow-up answer" }],
  },
] as ChatMessage[];

const messagesWithHistoricalToolGroup = [
  messages[0],
  {
    id: "assistant-agent-1",
    role: "assistant",
    metadata: { mode: "agent", generationStartedAt: Date.now() },
    parts: [
      { type: "step-start" },
      {
        type: "tool-read_file",
        toolCallId: "read-1",
        state: "output-available",
      },
      {
        type: "tool-shell",
        toolCallId: "shell-1",
        state: "output-available",
      },
      { type: "step-start" },
      { type: "reasoning", text: "Continuing" },
    ],
  },
] as ChatMessage[];

const messagesWithStaggeredHistoricalToolGroups = [
  messages[0],
  {
    ...messagesWithHistoricalToolGroup[1],
    parts: [
      ...messagesWithHistoricalToolGroup[1].parts.slice(0, -1),
      {
        type: "tool-shell",
        toolCallId: "shell-2",
        state: "output-available",
      },
      {
        type: "tool-shell",
        toolCallId: "shell-3",
        state: "output-available",
      },
      { type: "step-start" },
      { type: "reasoning", text: "Continuing" },
    ],
  },
] as ChatMessage[];

function AutoResumeState({
  active = true,
  children,
}: {
  active?: boolean;
  children: ReactNode;
}) {
  const { setIsAutoResuming } = useDataStreamDispatch();

  useLayoutEffect(() => {
    setIsAutoResuming(active);
  }, [active, setIsAutoResuming]);

  return children;
}

describe("Messages virtualized row invalidation", () => {
  it.each([
    [
      new ConvexError({ code: "BRANCH_HISTORY_TOO_LARGE" }),
      "Try branching from an earlier message.",
    ],
    [
      new Error("BRANCH_HISTORY_TOO_LARGE private details"),
      "Failed to branch task. Please try again.",
    ],
  ])(
    "handles errors from an alternate branch callback (%#)",
    async (error, expected) => {
      const toastError = jest.spyOn(toast, "error");
      const branch = jest.fn().mockRejectedValue(error);
      render(
        <DataStreamProvider>
          <Messages
            chatId="chat-1"
            messages={messages}
            setMessages={jest.fn()}
            onRegenerate={jest.fn()}
            onRetry={jest.fn()}
            onEditMessage={jest.fn()}
            onBranchMessage={branch}
            status="ready"
            error={null}
            scrollRef={createRef<HTMLElement>()}
            contentRef={createRef<HTMLElement>()}
            isMobile
          />
        </DataStreamProvider>,
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Branch assistant-1" }),
      );
      await waitFor(() =>
        expect(toastError).toHaveBeenCalledWith(
          expect.stringContaining(expected),
        ),
      );
      expect(branch).toHaveBeenCalledTimes(1);
      expect(branch).toHaveBeenCalledWith("assistant-1");
      expect(screen.getByTestId("message-assistant-1")).toBeInTheDocument();
      toastError.mockRestore();
    },
  );

  beforeEach(() => {
    mockLegendListScrollToIndex.mockReset();
    mockLegendListScrollToIndex.mockResolvedValue(undefined);
  });
  it("passes the latest user boundary to an older stopped assistant row", () => {
    const sharedProps = {
      chatId: "chat-1",
      setMessages: jest.fn(),
      onRegenerate: jest.fn(),
      onRetry: jest.fn(),
      onEditMessage: jest.fn(),
      status: "ready" as const,
      error: null,
      scrollRef: createRef<HTMLElement>(),
      contentRef: createRef<HTMLElement>(),
      finishReason: "budget-exhausted",
      isMobile: true,
    };
    const { rerender } = render(
      <DataStreamProvider>
        <Messages {...sharedProps} messages={messages} />
      </DataStreamProvider>,
    );
    expect(screen.getByTestId("message-assistant-1")).toHaveAttribute(
      "data-last-user-message-index",
      "0",
    );

    rerender(
      <DataStreamProvider>
        <Messages {...sharedProps} messages={navigatorMessages.slice(0, 3)} />
      </DataStreamProvider>,
    );
    expect(screen.getByTestId("message-assistant-1")).toHaveAttribute(
      "data-last-user-message-index",
      "2",
    );
  });

  it("gives each chat its own timeline keyExtractor so a closed chat's row sizes can be released", () => {
    // LegendList keeps its item-size cache in a WeakMap keyed by keyExtractor.
    // A function shared by every chat keeps closed chats' rows reachable.
    const props = {
      setMessages: jest.fn(),
      onRegenerate: jest.fn(),
      onRetry: jest.fn(),
      onEditMessage: jest.fn(),
      status: "ready" as const,
      error: null,
      scrollRef: createRef<HTMLElement>(),
      contentRef: createRef<HTMLElement>(),
      isMobile: true,
    };
    const lastKeyExtractor = () =>
      mockLegendListRender.mock.lastCall?.[0].keyExtractor;
    const { rerender, unmount } = render(
      <DataStreamProvider>
        <Messages {...props} chatId="chat-1" messages={messages} />
      </DataStreamProvider>,
    );
    const firstChatKeyExtractor = lastKeyExtractor();
    rerender(
      <DataStreamProvider>
        <Messages {...props} chatId="chat-1" messages={navigatorMessages} />
      </DataStreamProvider>,
    );
    expect(lastKeyExtractor()).toBe(firstChatKeyExtractor);
    unmount();

    render(
      <DataStreamProvider>
        <Messages {...props} chatId="chat-2" messages={messages} />
      </DataStreamProvider>,
    );
    const secondChatKeyExtractor = lastKeyExtractor();
    expect(secondChatKeyExtractor).not.toBe(firstChatKeyExtractor);
    expect(secondChatKeyExtractor({ id: "row-1" })).toBe("row-1");
  });

  it.each([false, true])(
    "does not edit sent goals but allows the latest normal message (mobile=%s)",
    (isMobile) => {
      const goalMessage: ChatMessage = {
        ...messages[0],
        metadata: { goal: { sent: true } },
      };
      const props = {
        chatId: "chat-1",
        setMessages: jest.fn(),
        onRegenerate: jest.fn(),
        onRetry: jest.fn(),
        onEditMessage: jest.fn(),
        status: "ready" as const,
        error: null,
        scrollRef: createRef<HTMLElement>(),
        contentRef: createRef<HTMLElement>(),
        isMobile,
      };
      const { rerender } = render(
        <DataStreamProvider>
          <Messages {...props} messages={[goalMessage, messages[1]]} />
        </DataStreamProvider>,
      );
      expect(
        screen.queryByRole("button", { name: "Edit message" }),
      ).not.toBeInTheDocument();
      const followup = { ...messages[0], id: "followup" };
      rerender(
        <DataStreamProvider>
          <Messages
            {...props}
            messages={[goalMessage, messages[1], followup]}
          />
        </DataStreamProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
      expect(screen.getByTestId("message-editor")).toHaveTextContent(
        "Editing followup",
      );
      // Late metadata must also revoke an already open inline editor.
      rerender(
        <DataStreamProvider>
          <Messages
            {...props}
            messages={[
              goalMessage,
              messages[1],
              { ...followup, metadata: { goal: { sent: true } } },
            ]}
          />
        </DataStreamProvider>,
      );
      expect(screen.queryByTestId("message-editor")).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Edit message" }),
      ).not.toBeInTheDocument();
    },
  );

  it("keeps the editor open after rejection and closes after a successful retry", async () => {
    const onEditMessage = jest
      .fn()
      .mockRejectedValueOnce(new Error("stale goal"))
      .mockResolvedValueOnce(undefined);
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    render(
      <DataStreamProvider>
        <Messages
          chatId="chat-1"
          messages={messages}
          setMessages={jest.fn()}
          onRegenerate={jest.fn()}
          onRetry={jest.fn()}
          onEditMessage={onEditMessage}
          status="ready"
          error={null}
          scrollRef={createRef<HTMLElement>()}
          contentRef={createRef<HTMLElement>()}
          isMobile
        />
      </DataStreamProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(screen.getByTestId("message-editor")).toBeInTheDocument();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(screen.queryByTestId("message-editor")).not.toBeInTheDocument();
    expect(onEditMessage).toHaveBeenNthCalledWith(
      2,
      "user-1",
      "Revised goal",
      [],
    );
    log.mockRestore();
  });

  it.each([
    [
      "EditSessionLoadingError",
      "Your session is still loading. Please try again in a moment.",
    ],
    ["SendDisabledEditError", "Wait for the attachment to finish removing."],
  ])(
    "keeps the editor open with the specific instruction for %s",
    async (name, message) => {
      const blocked = new Error(message);
      blocked.name = name;
      const onEditMessage = jest.fn().mockRejectedValue(blocked);
      const toastInfo = jest.spyOn(toast, "info");
      const toastError = jest.spyOn(toast, "error");
      render(
        <DataStreamProvider>
          <Messages
            chatId="chat-1"
            messages={messages}
            setMessages={jest.fn()}
            onRegenerate={jest.fn()}
            onRetry={jest.fn()}
            onEditMessage={onEditMessage}
            status="ready"
            error={null}
            scrollRef={createRef<HTMLElement>()}
            contentRef={createRef<HTMLElement>()}
            isMobile
          />
        </DataStreamProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
      });

      // The editor (and its buffer) stays mounted; no generic retry message.
      expect(screen.getByTestId("message-editor")).toHaveTextContent(
        "Editing user-1",
      );
      expect(toastInfo).toHaveBeenCalledWith(message);
      expect(toastError).not.toHaveBeenCalled();
      toastInfo.mockRestore();
      toastError.mockRestore();
    },
  );

  it("protects a reopened edit from a stalled save the user left", async () => {
    jest.useFakeTimers();
    const toastInfo = jest.spyOn(toast, "info");
    try {
      let finishStalledSave!: () => void;
      const onEditMessage = jest.fn(
        () =>
          new Promise<void>((resolve) => {
            finishStalledSave = resolve;
          }),
      );
      render(
        <DataStreamProvider>
          <Messages
            chatId="chat-1"
            messages={messages}
            setMessages={jest.fn()}
            onRegenerate={jest.fn()}
            onRetry={jest.fn()}
            onEditMessage={onEditMessage}
            status="ready"
            error={null}
            scrollRef={createRef<HTMLElement>()}
            contentRef={createRef<HTMLElement>()}
            isMobile
          />
        </DataStreamProvider>,
      );
      fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(10_000);
      });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
      fireEvent.change(screen.getByRole("textbox"), {
        target: { value: "A newer draft" },
      });

      // Sending it alongside the stalled save would run the edit twice.
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
      });
      expect(onEditMessage).toHaveBeenCalledTimes(1);
      expect(toastInfo).toHaveBeenCalledWith(
        expect.stringContaining("still saving"),
      );

      await act(async () => {
        finishStalledSave();
      });
      expect(screen.getByRole("textbox")).toHaveValue("A newer draft");

      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
      });
      expect(onEditMessage).toHaveBeenLastCalledWith(
        "user-1",
        "A newer draft",
        [],
      );
    } finally {
      toastInfo.mockRestore();
      jest.useRealTimers();
    }
  });

  it("keeps the draft without a second notice when the edit was not admitted", async () => {
    // The refusal is already shown in-thread (or by the handler's own toast).
    const refused = new Error("Your edit was not sent.");
    refused.name = "EditNotAdmittedError";
    const onEditMessage = jest.fn().mockRejectedValue(refused);
    const toastInfo = jest.spyOn(toast, "info");
    const toastError = jest.spyOn(toast, "error");
    render(
      <DataStreamProvider>
        <Messages
          chatId="chat-1"
          messages={
            [
              {
                ...messages[0],
                parts: [
                  ...messages[0].parts,
                  {
                    type: "file",
                    fileId: "file-1",
                    name: "notes.txt",
                    mediaType: "text/plain",
                    url: "https://example.org/notes.txt",
                  },
                ],
              },
              messages[1],
            ] as ChatMessage[]
          }
          setMessages={jest.fn()}
          onRegenerate={jest.fn()}
          onRetry={jest.fn()}
          onEditMessage={onEditMessage}
          status="ready"
          error={null}
          scrollRef={createRef<HTMLElement>()}
          contentRef={createRef<HTMLElement>()}
          isMobile
        />
      </DataStreamProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "My unsent question" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Remove notes.txt" }));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });

    expect(onEditMessage).toHaveBeenCalledWith(
      "user-1",
      "My unsent question",
      [],
    );
    expect(screen.getByRole("textbox")).toHaveValue("My unsent question");
    expect(
      screen.queryByRole("button", { name: "Remove notes.txt" }),
    ).not.toBeInTheDocument();
    expect(toastError).not.toHaveBeenCalled();
    expect(toastInfo).not.toHaveBeenCalled();
    toastInfo.mockRestore();
    toastError.mockRestore();
  });

  it("invalidates the virtualized row when editing starts", () => {
    render(
      <DataStreamProvider>
        <Messages
          chatId="chat-1"
          messages={messages}
          setMessages={jest.fn()}
          onRegenerate={jest.fn()}
          onRetry={jest.fn()}
          onEditMessage={jest.fn()}
          status="ready"
          error={null}
          scrollRef={createRef<HTMLElement>()}
          contentRef={createRef<HTMLElement>()}
          isMobile
        />
      </DataStreamProvider>,
    );

    expect(screen.queryByTestId("message-editor")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));

    expect(screen.getByTestId("message-editor")).toHaveTextContent(
      "Editing user-1",
    );
  });

  it("keeps the row of an unsent edit or feedback note mounted, and only that row", async () => {
    render(
      <DataStreamProvider>
        <Messages
          chatId="chat-1"
          messages={[
            messages[0],
            { ...messages[1], metadata: { feedbackType: "negative" } },
          ]}
          setMessages={jest.fn()}
          onRegenerate={jest.fn()}
          onRetry={jest.fn()}
          onEditMessage={jest.fn(async () => {})}
          status="ready"
          error={null}
          scrollRef={createRef<HTMLElement>()}
          contentRef={createRef<HTMLElement>()}
        />
      </DataStreamProvider>,
    );
    // The rows the list never unmounts, matched back to their messages.
    const rowKeys = Object.fromEntries(
      deriveChatTimelineRows({
        messages,
        status: "ready",
        lastAssistantMessageIndex: 1,
        expandedAgentMessageIds: new Set(),
      }).map((row) => [row.id, row.message.id]),
    );
    const pinnedMessages = () =>
      mockLegendListRender.mock.lastCall?.[0].alwaysRender?.keys.map(
        (key: string) => rowKeys[key],
      );
    expect(pinnedMessages()).toBeUndefined();

    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    expect(pinnedMessages()).toEqual(["user-1"]);

    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Rate assistant-1 negative" }),
      );
    });
    expect(pinnedMessages()).toEqual(["user-1", "assistant-1"]);

    fireEvent.click(
      within(screen.getByTestId("message-assistant-1")).getByRole("button", {
        name: "Cancel",
      }),
    );
    expect(pinnedMessages()).toEqual(["user-1"]);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(pinnedMessages()).toBeUndefined();
  });

  it("opens and closes the feedback editor for a persisted negative vote", async () => {
    // After a reload the vote is already saved, so only the editor state
    // changes; the row must still re-render for open, cancel and submit.
    const createFeedback = getMockMutation().mockClear();
    createFeedback.mockResolvedValueOnce("feedback-1");
    const toastSuccess = jest.spyOn(toast, "success");
    render(
      <DataStreamProvider>
        <Messages
          chatId="chat-1"
          messages={[
            messages[0],
            { ...messages[1], metadata: { feedbackType: "negative" } },
          ]}
          setMessages={jest.fn()}
          onRegenerate={jest.fn()}
          onRetry={jest.fn()}
          onEditMessage={jest.fn()}
          status="ready"
          error={null}
          scrollRef={createRef<HTMLElement>()}
          contentRef={createRef<HTMLElement>()}
          isMobile
        />
      </DataStreamProvider>,
    );
    const rateNegative = () =>
      fireEvent.click(
        screen.getByRole("button", { name: "Rate assistant-1 negative" }),
      );

    const editor = () => screen.queryByPlaceholderText("What went wrong?");
    await act(async () => rateNegative());
    expect(editor()).toBeInTheDocument();
    fireEvent.change(screen.getByPlaceholderText("What went wrong?"), {
      target: { value: "Discard me" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(editor()).not.toBeInTheDocument();

    await act(async () => rateNegative());
    expect(editor()).toHaveValue("");
    expect(createFeedback).not.toHaveBeenCalled();
    fireEvent.change(screen.getByPlaceholderText("What went wrong?"), {
      target: { value: "Wrong answer" },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Send" }));
    });
    expect(createFeedback).toHaveBeenCalledTimes(1);
    expect(createFeedback).toHaveBeenCalledWith({
      feedback_type: "negative",
      feedback_details: "Wrong answer",
      message_id: "assistant-1",
    });
    expect(toastSuccess).toHaveBeenCalledWith("Thank you for your feedback!");
    expect(editor()).not.toBeInTheDocument();
    toastSuccess.mockRestore();
  });

  it("updates the virtualized dataset identity when the task changes", () => {
    const props = {
      messages,
      setMessages: jest.fn(),
      onRegenerate: jest.fn(),
      onRetry: jest.fn(),
      onEditMessage: jest.fn(),
      status: "ready" as const,
      error: null,
      scrollRef: createRef<HTMLElement>(),
      contentRef: createRef<HTMLElement>(),
      isMobile: true,
    };
    const { rerender } = render(
      <DataStreamProvider>
        <Messages chatId="chat-1" {...props} />
      </DataStreamProvider>,
    );

    expect(screen.getByTestId("messages-container")).toHaveAttribute(
      "data-list-key",
      "chat-1",
    );

    rerender(
      <DataStreamProvider>
        <Messages chatId="chat-2" {...props} />
      </DataStreamProvider>,
    );

    expect(screen.getByTestId("messages-container")).toHaveAttribute(
      "data-list-key",
      "chat-2",
    );
  });

  it("reserves the measured composer overlay height at the end", () => {
    render(
      <DataStreamProvider>
        <Messages
          chatId="chat-1"
          messages={messages}
          setMessages={jest.fn()}
          onRegenerate={jest.fn()}
          onRetry={jest.fn()}
          onEditMessage={jest.fn()}
          status="ready"
          error={null}
          scrollRef={createRef<HTMLElement>()}
          contentRef={createRef<HTMLElement>()}
          isMobile
          contentInsetEndAdjustment={144}
        />
      </DataStreamProvider>,
    );

    expect(screen.getByTestId("messages-container")).toHaveAttribute(
      "data-content-inset-end",
      "144",
    );
  });

  it("invalidates the final assistant row when streaming stops", () => {
    const sharedProps = {
      chatId: "chat-1",
      messages,
      setMessages: jest.fn(),
      onRegenerate: jest.fn(),
      onRetry: jest.fn(),
      onEditMessage: jest.fn(),
      error: null,
      scrollRef: createRef<HTMLElement>(),
      contentRef: createRef<HTMLElement>(),
      isMobile: true,
    };
    const { rerender } = render(
      <DataStreamProvider>
        <Messages {...sharedProps} status="streaming" />
      </DataStreamProvider>,
    );

    expect(screen.getByTestId("message-assistant-1")).toHaveAttribute(
      "data-status",
      "streaming",
    );

    rerender(
      <DataStreamProvider>
        <Messages {...sharedProps} status="ready" />
      </DataStreamProvider>,
    );

    expect(screen.getByTestId("message-assistant-1")).toHaveAttribute(
      "data-status",
      "ready",
    );
  });

  it("keeps the timeline footer height stable when loading starts", () => {
    const sharedProps = {
      chatId: "chat-1",
      messages: messages.slice(0, 1),
      setMessages: jest.fn(),
      onRegenerate: jest.fn(),
      onRetry: jest.fn(),
      onEditMessage: jest.fn(),
      error: null,
      scrollRef: createRef<HTMLElement>(),
      contentRef: createRef<HTMLElement>(),
      isMobile: true,
    };
    const { rerender } = render(
      <DataStreamProvider>
        <Messages {...sharedProps} status="ready" />
      </DataStreamProvider>,
    );

    expect(screen.getByTestId("messages-timeline-footer")).toHaveClass(
      "min-h-20",
    );

    rerender(
      <DataStreamProvider>
        <Messages {...sharedProps} status="submitted" />
      </DataStreamProvider>,
    );

    expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();
    expect(screen.getByTestId("messages-timeline-footer")).toHaveClass(
      "min-h-20",
    );
    expect(screen.getByTestId("messages-timeline-footer")).not.toHaveClass(
      "pb-20",
    );
  });

  it("shows a non-interactive thinking state while a new Agent response waits for its first delta", () => {
    render(
      <DataStreamProvider>
        <Messages
          chatId="chat-agent-start"
          messages={messages.slice(0, 1)}
          setMessages={jest.fn()}
          onRegenerate={jest.fn()}
          onRetry={jest.fn()}
          onEditMessage={jest.fn()}
          status="submitted"
          error={null}
          scrollRef={createRef<HTMLElement>()}
          contentRef={createRef<HTMLElement>()}
          isMobile
          mode="agent"
        />
      </DataStreamProvider>,
    );

    expect(screen.getByTestId("pending-agent-reasoning")).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Thinking" })).toHaveTextContent(
      "Thinking...",
    );
    expect(
      screen.queryByRole("button", { name: "Thinking..." }),
    ).not.toBeInTheDocument();
    expect(screen.queryByTestId("reasoning-chevron")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("status", { name: "Loading" }),
    ).not.toBeInTheDocument();
  });

  it("keeps the loading indicator while an Agent stream reconnects", () => {
    render(
      <DataStreamProvider>
        <AutoResumeState>
          <Messages
            chatId="chat-agent-resume"
            messages={messages.slice(0, 1)}
            setMessages={jest.fn()}
            onRegenerate={jest.fn()}
            onRetry={jest.fn()}
            onEditMessage={jest.fn()}
            status="streaming"
            error={null}
            scrollRef={createRef<HTMLElement>()}
            contentRef={createRef<HTMLElement>()}
            isMobile
            mode="agent"
          />
        </AutoResumeState>
      </DataStreamProvider>,
    );

    expect(
      screen.queryByTestId("pending-agent-reasoning"),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();
  });

  it("starts tool groups already present on page load collapsed", () => {
    render(
      <DataStreamProvider>
        <Messages
          chatId="chat-with-history"
          messages={messagesWithHistoricalToolGroup}
          setMessages={jest.fn()}
          onRegenerate={jest.fn()}
          onRetry={jest.fn()}
          onEditMessage={jest.fn()}
          status="streaming"
          error={null}
          scrollRef={createRef<HTMLElement>()}
          contentRef={createRef<HTMLElement>()}
          isMobile
        />
      </DataStreamProvider>,
    );

    expect(
      screen.getByRole("button", {
        name: /read a file, ran a command\. show tool details/i,
      }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps a reconnect snapshot collapsed when it arrives after the user row", () => {
    const sharedProps = {
      chatId: "chat-with-reconnect",
      setMessages: jest.fn(),
      onRegenerate: jest.fn(),
      onRetry: jest.fn(),
      onEditMessage: jest.fn(),
      status: "streaming" as const,
      error: null,
      scrollRef: createRef<HTMLElement>(),
      contentRef: createRef<HTMLElement>(),
      isMobile: true,
    };
    const { rerender } = render(
      <DataStreamProvider>
        <Messages messages={[messages[0]]} {...sharedProps} />
      </DataStreamProvider>,
    );

    rerender(
      <DataStreamProvider>
        <Messages messages={messagesWithHistoricalToolGroup} {...sharedProps} />
      </DataStreamProvider>,
    );

    expect(
      screen.getByRole("button", {
        name: /read a file, ran a command\. show tool details/i,
      }),
    ).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps replayed tool groups collapsed while an Agent stream reconnects", () => {
    const liveAgentStart = {
      ...messagesWithHistoricalToolGroup[1],
      parts: [{ type: "reasoning", text: "Starting" }],
    } as ChatMessage;
    const sharedProps = {
      chatId: "chat-with-active-reconnect",
      setMessages: jest.fn(),
      onRegenerate: jest.fn(),
      onRetry: jest.fn(),
      onEditMessage: jest.fn(),
      status: "streaming" as const,
      error: null,
      scrollRef: createRef<HTMLElement>(),
      contentRef: createRef<HTMLElement>(),
      isMobile: true,
    };
    const { rerender } = render(
      <DataStreamProvider>
        <AutoResumeState>
          <Messages messages={[messages[0], liveAgentStart]} {...sharedProps} />
        </AutoResumeState>
      </DataStreamProvider>,
    );

    rerender(
      <DataStreamProvider>
        <AutoResumeState active={false}>
          <Messages messages={[messages[0], liveAgentStart]} {...sharedProps} />
        </AutoResumeState>
      </DataStreamProvider>,
    );

    expect(screen.getByTestId("agent-activity-row")).toHaveAttribute(
      "data-suppress-reasoning-auto-open",
      "true",
    );

    rerender(
      <DataStreamProvider>
        <AutoResumeState active={false}>
          <Messages
            messages={messagesWithHistoricalToolGroup}
            {...sharedProps}
          />
        </AutoResumeState>
      </DataStreamProvider>,
    );

    expect(
      screen.getByRole("button", {
        name: /read a file, ran a command\. show tool details/i,
      }),
    ).toHaveAttribute("aria-expanded", "false");

    rerender(
      <DataStreamProvider>
        <AutoResumeState active={false}>
          <Messages
            messages={messagesWithStaggeredHistoricalToolGroups}
            {...sharedProps}
          />
        </AutoResumeState>
      </DataStreamProvider>,
    );

    const replayedGroups = screen.getAllByTestId("agent-tool-group-row");
    expect(replayedGroups).toHaveLength(2);
    for (const group of replayedGroups) {
      expect(group).toHaveAttribute("data-state", "closed");
    }
  });

  it("keeps a live tool step in one row and folds it in place once it settles", () => {
    jest.useFakeTimers();
    const liveAgentStart = {
      ...messagesWithHistoricalToolGroup[1],
      parts: [{ type: "reasoning", text: "Starting" }],
    } as ChatMessage;
    const liveToolStep = {
      ...messagesWithHistoricalToolGroup[1],
      parts: [
        { type: "step-start" },
        {
          type: "tool-read_file",
          toolCallId: "read-1",
          state: "output-available",
        },
        {
          type: "tool-shell",
          toolCallId: "shell-1",
          state: "input-available",
        },
      ],
    } as ChatMessage;
    const sharedProps = {
      chatId: "chat-with-live-group",
      setMessages: jest.fn(),
      onRegenerate: jest.fn(),
      onRetry: jest.fn(),
      onEditMessage: jest.fn(),
      status: "streaming" as const,
      error: null,
      scrollRef: createRef<HTMLElement>(),
      contentRef: createRef<HTMLElement>(),
      isMobile: true,
    };
    const { rerender } = render(
      <DataStreamProvider>
        <Messages messages={[messages[0], liveAgentStart]} {...sharedProps} />
      </DataStreamProvider>,
    );

    expect(screen.getByTestId("agent-activity-row")).toHaveAttribute(
      "data-suppress-reasoning-auto-open",
      "false",
    );

    rerender(
      <DataStreamProvider>
        <Messages messages={[messages[0], liveToolStep]} {...sharedProps} />
      </DataStreamProvider>,
    );

    const liveRow = screen.getByTestId("agent-tool-group-row");
    expect(liveRow).toHaveAttribute("data-phase", "live");
    expect(
      screen.queryByRole("button", { name: /tool details/i }),
    ).not.toBeInTheDocument();
    expect(screen.getAllByTestId("agent-activity-row")).toHaveLength(2);

    rerender(
      <DataStreamProvider>
        <Messages messages={messagesWithHistoricalToolGroup} {...sharedProps} />
      </DataStreamProvider>,
    );

    expect(screen.getByTestId("agent-tool-group-row")).toBe(liveRow);
    expect(liveRow).toHaveAttribute("data-phase", "settled");
    expect(
      screen.getByRole("button", {
        name: /read a file, ran a command\. hide tool details/i,
      }),
    ).toHaveAttribute("aria-expanded", "true");

    act(() => {
      jest.advanceTimersByTime(500);
    });

    expect(
      screen.getByRole("button", {
        name: /read a file, ran a command\. show tool details/i,
      }),
    ).toHaveAttribute("aria-expanded", "false");
    jest.useRealTimers();
  });

  it("jumps to a navigator target without animation", async () => {
    render(
      <DataStreamProvider>
        <Messages
          chatId="chat-1"
          messages={navigatorMessages}
          setMessages={jest.fn()}
          onRegenerate={jest.fn()}
          onRetry={jest.fn()}
          onEditMessage={jest.fn()}
          status="ready"
          error={null}
          scrollRef={createRef<HTMLElement>()}
          contentRef={createRef<HTMLElement>()}
          isMobile={false}
        />
      </DataStreamProvider>,
    );

    const navigator = screen.getByRole("button", {
      name: "Jump to message: User message",
    });
    fireEvent.focus(navigator);
    fireEvent.keyDown(navigator, { key: "Enter" });

    await waitFor(() => {
      expect(mockLegendListScrollToIndex).toHaveBeenCalledTimes(1);
    });
    expect(mockLegendListScrollToIndex).toHaveBeenCalledWith({
      animated: false,
      index: 0,
      viewOffset: 24,
    });
  });
});

describe("Messages reserved space below the sent message", () => {
  // LegendList draws every row below the message while it has this space, so a
  // long answer must give it up. jsdom has no layout: the view jump and blank
  // rows that the replacement settings prevent only show in a real browser.
  const userMessage = (id: string): ChatMessage => ({ ...messages[0], id });
  // A running answer draws a header, one row per part below, and its card.
  const runningAnswer = (id: string, rows: number) =>
    ({
      id,
      role: "assistant",
      metadata: { mode: "agent" },
      parts: Array.from({ length: rows - 2 }, (_, index) =>
        index % 2 === 0
          ? { type: "reasoning", text: `Thought ${index}`, state: "done" }
          : {
              type: "tool-shell",
              toolCallId: `${id}-${index}`,
              state: "output-available",
            },
      ),
    }) as ChatMessage;
  const conversation = (anchorMessageId: string, chat: ChatMessage[]) => (
    <DataStreamProvider>
      <Messages
        chatId="long-run"
        messages={chat}
        anchorMessageId={anchorMessageId}
        setMessages={jest.fn()}
        onRegenerate={jest.fn()}
        onRetry={jest.fn()}
        onEditMessage={jest.fn()}
        status="streaming"
        error={null}
        scrollRef={createRef<HTMLElement>()}
        contentRef={createRef<HTMLElement>()}
        mode="agent"
        isMobile
      />
    </DataStreamProvider>
  );
  const list = () => mockLegendListRender.mock.lastCall?.[0];
  const reportSpace = (size: number) =>
    act(() => {
      const { anchorIndex, onSizeChanged, onReady } = list().anchoredEndSpace;
      onSizeChanged(size);
      onReady({ anchorIndex, anchorKey: undefined, size });
    });
  const rowsBelow = (messageId: string) => {
    const rows = [...document.querySelectorAll("[data-timeline-row-kind]")];
    return (
      rows.length -
      1 -
      rows.findIndex(
        (row) => row.getAttribute("data-timeline-message-id") === messageId,
      )
    );
  };

  it("drops the used-up space after 100 rows and keeps nearby rows drawn", () => {
    const first = userMessage("first");
    const { rerender } = render(
      conversation("first", [first, runningAnswer("answer", 100)]),
    );
    reportSpace(0);
    expect(rowsBelow("first")).toBe(100);
    expect(list().anchoredEndSpace).toBeDefined();
    expect(list().alwaysRender).toBeUndefined();

    rerender(conversation("first", [first, runningAnswer("answer", 101)]));
    expect(rowsBelow("first")).toBe(101);
    expect(list().anchoredEndSpace).toBeUndefined();
    expect(list().alwaysRender.bottom).toBeGreaterThan(0);
    expect(list().drawDistance).toBeGreaterThan(250);
    // An open edit adds its own row to the ones drawn near the bottom.
    const { bottom } = list().alwaysRender;
    fireEvent.click(screen.getByRole("button", { name: "Edit message" }));
    expect(list().alwaysRender).toEqual({ bottom, keys: ["message:first"] });
    // Following the bottom reads this marker.
    expect(screen.getByTestId("messages-container")).toHaveAttribute(
      "data-timeline-anchored-end-space",
      "false",
    );
  });

  it("keeps the space in a long answer until the list reports it is used up", () => {
    const chat = [userMessage("first"), runningAnswer("answer", 150)];
    const { rerender } = render(conversation("first", chat));
    expect(list().anchoredEndSpace).toBeDefined();
    reportSpace(40);
    expect(list().anchoredEndSpace).toBeDefined();
    reportSpace(0);
    expect(list().anchoredEndSpace).toBeUndefined();

    // Folding work can shorten the answer again before it grows once more.
    rerender(conversation("first", [chat[0], runningAnswer("answer", 20)]));
    reportSpace(40);
    rerender(conversation("first", chat));
    expect(list().anchoredEndSpace).toBeDefined();
  });

  it("reserves space again for the next message", () => {
    const chat = [userMessage("first"), runningAnswer("answer", 150)];
    const { rerender } = render(conversation("first", chat));
    reportSpace(0);
    expect(list().anchoredEndSpace).toBeUndefined();

    const next = [...chat, userMessage("second")];
    rerender(conversation("second", next));
    expect(list().anchoredEndSpace.anchorIndex).toBe(151);
    expect(rowsBelow("second")).toBe(0);
    expect(list().alwaysRender).toBeUndefined();

    // A long answer that arrives at once is not measured yet.
    rerender(
      conversation("second", [...next, runningAnswer("next-answer", 150)]),
    );
    expect(list().anchoredEndSpace.anchorIndex).toBe(151);
  });
});

test("offers Resume when the local connection is lost before an assistant message exists", () => {
  const onContinue = jest.fn();
  render(
    <DataStreamProvider>
      <Messages
        chatId="stopped-during-setup"
        messages={[messages[0]]}
        setMessages={jest.fn()}
        onRegenerate={jest.fn()}
        onRetry={jest.fn()}
        onContinue={onContinue}
        onEditMessage={jest.fn()}
        status="ready"
        error={null}
        scrollRef={createRef<HTMLElement>()}
        contentRef={createRef<HTMLElement>()}
        finishReason="local-connection-lost"
        mode="agent"
      />
    </DataStreamProvider>,
  );
  expect(onContinue).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Resume" }));
  expect(onContinue).toHaveBeenCalledTimes(1);
});

test.each(["local-connection-lost", undefined])(
  "preserves the explicit allowance choice when retrying (%s)",
  (finishReason) => {
    const onContinue = jest.fn();
    const onRetry = jest.fn();
    render(
      <DataStreamProvider>
        <Messages
          chatId="resume-with-allowance"
          messages={messages}
          setMessages={jest.fn()}
          onRegenerate={jest.fn()}
          onRetry={onRetry}
          onContinue={onContinue}
          onEditMessage={jest.fn()}
          status="ready"
          error={new Error("Monthly usage limit reached")}
          scrollRef={createRef<HTMLElement>()}
          contentRef={createRef<HTMLElement>()}
          finishReason={finishReason}
          mode="agent"
        />
      </DataStreamProvider>,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Use daily allowance" }),
    );
    const limitRescue = { type: "paid_daily_free_allowance" };
    if (finishReason === "local-connection-lost") {
      expect(onContinue).toHaveBeenCalledWith("auto", limitRescue);
      expect(onRetry).not.toHaveBeenCalled();
    } else {
      expect(onRetry).toHaveBeenCalledWith({
        selectedModel: "auto",
        limitRescue,
      });
      expect(onContinue).not.toHaveBeenCalled();
    }
  },
);

test("updates a settled virtualized row when stop metadata arrives and the computer reconnects", () => {
  const onContinue = jest.fn();
  const props = {
    chatId: "late-local-stop",
    messages,
    setMessages: jest.fn(),
    onRegenerate: jest.fn(),
    onRetry: jest.fn(),
    onEditMessage: jest.fn(),
    onContinue,
    status: "ready" as const,
    error: null,
    scrollRef: createRef<HTMLElement>(),
    contentRef: createRef<HTMLElement>(),
  };
  const { rerender } = render(
    <DataStreamProvider>
      <Messages {...props} />
    </DataStreamProvider>,
  );
  expect(
    screen.queryByRole("button", { name: "Resume" }),
  ).not.toBeInTheDocument();
  rerender(
    <DataStreamProvider>
      <Messages
        {...props}
        finishReason="local-connection-lost"
        continueDisabledReason="Reconnect your computer."
      />
    </DataStreamProvider>,
  );
  expect(screen.getByRole("button", { name: "Resume" })).toBeDisabled();
  expect(onContinue).not.toHaveBeenCalled();
  rerender(
    <DataStreamProvider>
      <Messages {...props} finishReason="local-connection-lost" />
    </DataStreamProvider>,
  );
  expect(screen.getByRole("button", { name: "Resume" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Resume" }));
  expect(onContinue).toHaveBeenCalledTimes(1);
});

test("uses the current Resume handler after the chat transport changes", () => {
  const previous = jest.fn();
  const current = jest.fn();
  const props = {
    chatId: "resume-current-transport",
    messages,
    setMessages: jest.fn(),
    onRegenerate: jest.fn(),
    onRetry: jest.fn(),
    onEditMessage: jest.fn(),
    status: "ready" as const,
    error: null,
    scrollRef: createRef<HTMLElement>(),
    contentRef: createRef<HTMLElement>(),
    finishReason: "local-connection-lost",
  };
  const { rerender } = render(
    <DataStreamProvider>
      <Messages {...props} onContinue={previous} />
    </DataStreamProvider>,
  );
  rerender(
    <DataStreamProvider>
      <Messages {...props} onContinue={current} />
    </DataStreamProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Resume" }));
  expect(current).toHaveBeenCalledTimes(1);
  expect(previous).not.toHaveBeenCalled();
});

test("reports a failed local-loss retry without submitting a new request", async () => {
  const onContinue = jest.fn().mockRejectedValue(new Error("Offline again"));
  const onRetry = jest.fn();
  const toastError = jest.spyOn(toast, "error");
  render(
    <DataStreamProvider>
      <Messages
        chatId="resume-failed-before-start"
        messages={messages}
        setMessages={jest.fn()}
        onRegenerate={jest.fn()}
        onRetry={onRetry}
        onContinue={onContinue}
        onEditMessage={jest.fn()}
        status="ready"
        error={new Error("Monthly usage limit reached")}
        scrollRef={createRef<HTMLElement>()}
        contentRef={createRef<HTMLElement>()}
        finishReason="local-connection-lost"
        mode="agent"
      />
    </DataStreamProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Use daily allowance" }));
  await waitFor(() =>
    expect(toastError).toHaveBeenCalledWith(
      "Could not resume. Your saved progress is still available.",
    ),
  );
  expect(onContinue).toHaveBeenCalledTimes(1);
  expect(onRetry).not.toHaveBeenCalled();
});

test("explains a blocked retry and forwards the allowance after reconnecting", async () => {
  const onContinue = jest.fn();
  const toastError = jest.spyOn(toast, "error");
  const props = {
    chatId: "retry-after-reconnect",
    messages,
    setMessages: jest.fn(),
    onRegenerate: jest.fn(),
    onRetry: jest.fn(),
    onContinue,
    onEditMessage: jest.fn(),
    status: "ready" as const,
    error: new Error("Monthly usage limit reached"),
    scrollRef: createRef<HTMLElement>(),
    contentRef: createRef<HTMLElement>(),
    finishReason: "local-connection-lost",
  };
  const reason = "Reconnect your computer to resume.";
  const { rerender } = render(
    <DataStreamProvider>
      <Messages {...props} continueDisabledReason={reason} />
    </DataStreamProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Use daily allowance" }));
  expect(onContinue).not.toHaveBeenCalled();
  expect(props.onRetry).not.toHaveBeenCalled();
  expect(toastError).toHaveBeenCalledWith(reason);
  rerender(
    <DataStreamProvider>
      <Messages {...props} />
    </DataStreamProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Use daily allowance" }));
  await waitFor(() => expect(onContinue).toHaveBeenCalledTimes(1));
  expect(onContinue).toHaveBeenCalledWith("auto", {
    type: "paid_daily_free_allowance",
  });
});

test("renders LegendList once per streaming chunk and ignores dataStream appends", () => {
  let dispatch!: ReturnType<typeof useDataStreamDispatch>;
  function DispatchCapture({
    onDispatch,
  }: {
    onDispatch: (value: ReturnType<typeof useDataStreamDispatch>) => void;
  }) {
    const value = useDataStreamDispatch();
    useLayoutEffect(() => {
      onDispatch(value);
    }, [onDispatch, value]);
    return null;
  }

  const sharedProps = {
    chatId: "streaming-stability",
    setMessages: jest.fn(),
    onRegenerate: jest.fn(),
    onRetry: jest.fn(),
    onEditMessage: jest.fn(),
    status: "streaming" as const,
    error: null,
    scrollRef: createRef<HTMLElement>(),
    contentRef: createRef<HTMLElement>(),
    isMobile: true,
  };

  const initialMessages: ChatMessage[] = [
    messages[0],
    {
      id: "assistant-1",
      role: "assistant",
      parts: [{ type: "text", text: "chunk 1" }],
    } as ChatMessage,
  ];

  const captureDispatch = (value: ReturnType<typeof useDataStreamDispatch>) => {
    dispatch = value;
  };

  const { rerender } = render(
    <DataStreamProvider>
      <DispatchCapture onDispatch={captureDispatch} />
      <Messages {...sharedProps} messages={initialMessages} />
    </DataStreamProvider>,
  );

  mockLegendListRender.mockClear();

  // Streaming chunk update should render Messages/LegendList exactly once (no
  // render-time setStableRows double-render).
  const nextMessages: ChatMessage[] = [
    initialMessages[0],
    {
      id: "assistant-1",
      role: "assistant",
      parts: [{ type: "text", text: "chunk 1 chunk 2" }],
    } as ChatMessage,
  ];
  rerender(
    <DataStreamProvider>
      <DispatchCapture onDispatch={captureDispatch} />
      <Messages {...sharedProps} messages={nextMessages} />
    </DataStreamProvider>,
  );

  expect(mockLegendListRender).toHaveBeenCalledTimes(1);

  // Appending to DataStreamProvider's dataStream must NOT re-render Messages.
  mockLegendListRender.mockClear();
  act(() => {
    dispatch.setDataStream((prev) => [
      ...prev,
      {
        type: "data-appendMessage",
        data: "msg",
        chatId: "streaming-stability",
      } as never,
    ]);
  });
  expect(mockLegendListRender).not.toHaveBeenCalled();

  // Updating lifecycle status (isAutoResuming) DOES re-render Messages and show loading dots.
  act(() => {
    dispatch.setIsAutoResuming(true);
  });
  expect(screen.getByRole("status", { name: "Loading" })).toBeInTheDocument();
});
