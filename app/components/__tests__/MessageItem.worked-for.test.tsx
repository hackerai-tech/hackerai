import { fireEvent, render, screen, within } from "@testing-library/react";
import { MessageItem } from "../MessageItem";
import {
  deriveChatTimelineRows,
  type MessageTimelineRow,
} from "../message-timeline-rows";
import type { ChatMessage, ChatMode, ChatStatus } from "@/types";

jest.mock("../MessagePartHandler", () => ({
  MessagePartHandler: ({
    message,
    part,
    partIndex,
    keepLatestReasoningOpenDuringStreaming,
    deferReasoningCollapseUntilParent,
    sharedFileDetails,
  }: {
    message: ChatMessage;
    part: any;
    partIndex: number;
    keepLatestReasoningOpenDuringStreaming?: boolean;
    deferReasoningCollapseUntilParent?: boolean;
    sharedFileDetails?: ChatMessage["fileDetails"];
  }) => {
    // The same resolution the real text part runs for its sandbox links.
    const { resolveSandboxAttachments } = jest.requireActual<
      typeof import("@/lib/chat/sandbox-attachment-links")
    >("@/lib/chat/sandbox-attachment-links");
    const resolvedLinks = [
      ...resolveSandboxAttachments(message.parts, sharedFileDetails),
    ]
      .map(([path, file]) => `${path}=${file.fileId}`)
      .join(",");
    return (
      <div
        data-testid={`part-${part.type}`}
        data-part-index={partIndex}
        data-keep-latest-reasoning-open={String(
          !!keepLatestReasoningOpenDuringStreaming,
        )}
        data-defer-reasoning-collapse={String(
          !!deferReasoningCollapseUntilParent,
        )}
        data-resolved-links={resolvedLinks}
      >
        {part.text ?? part.input ?? part.type}
      </div>
    );
  },
}));

jest.mock("../MessageActions", () => ({
  MessageActions: ({
    canRegenerate,
    existingFeedback,
    messageCreatedAt,
  }: {
    canRegenerate: boolean;
    existingFeedback?: "positive" | "negative" | null;
    messageCreatedAt?: number;
  }) => (
    <div
      data-testid="message-actions"
      data-can-regenerate={String(canRegenerate)}
      data-existing-feedback={existingFeedback ?? "none"}
      data-message-time={String(messageCreatedAt)}
    />
  ),
}));

jest.mock("../FilePartRenderer", () => ({
  FilePartRenderer: () => <div data-testid="file-part" />,
}));

jest.mock("../MessageEditor", () => ({
  MessageEditor: () => <div data-testid="message-editor" />,
}));

jest.mock("../FeedbackInput", () => ({
  FeedbackInput: () => <div data-testid="feedback-input" />,
}));

jest.mock("../BranchIndicator", () => ({
  BranchIndicator: () => <div data-testid="branch-indicator" />,
}));

jest.mock("../FinishReasonNotice", () => ({
  FinishReasonNotice: ({
    onContinue,
    lastSavedStep,
  }: {
    onContinue?: () => void;
    lastSavedStep?: string;
  }) => (
    <div
      data-testid="finish-reason-notice"
      data-last-saved-step={lastSavedStep}
    >
      {onContinue && <button onClick={() => onContinue()}>Resume</button>}
    </div>
  ),
}));

const assistantMessage = {
  id: "assistant-1",
  role: "assistant",
  parts: [
    {
      type: "tool-shell",
      input: "ran command",
      state: "output-available",
    },
    {
      type: "text",
      text: "final answer",
    },
  ],
  metadata: {
    mode: "agent",
    generationTimeMs: 1_500,
  },
} as unknown as ChatMessage;

const createUserMessage = (text: string) =>
  ({
    id: "user-1",
    role: "user",
    parts: [
      {
        type: "text",
        text,
      },
    ],
  }) as unknown as ChatMessage;

const renderMessageItem = ({
  mode,
  message = assistantMessage,
  fileCards,
  status = "ready",
  workPresentation = "inline",
}: {
  mode: ChatMode;
  message?: ChatMessage;
  fileCards?: ChatMessage["fileDetails"];
  status?: ChatStatus;
  workPresentation?: "inline" | "timeline-shell";
}) =>
  render(
    <MessageItem
      message={message}
      fileCards={fileCards}
      index={0}
      messagesLength={1}
      lastAssistantMessageIndex={0}
      status={status}
      canEdit={message.role === "user"}
      isHovered={false}
      isEditing={false}
      feedbackInputMessageId={null}
      mode={mode}
      workPresentation={workPresentation}
      branchBoundaryIndex={undefined}
      onMouseEnter={jest.fn()}
      onMouseLeave={jest.fn()}
      onStartEdit={jest.fn()}
      onSaveEdit={jest.fn()}
      onCancelEdit={jest.fn()}
      onRegenerate={jest.fn()}
      onFeedback={jest.fn()}
      onFeedbackSubmit={jest.fn()}
      onFeedbackCancel={jest.fn()}
      onShowAllFiles={jest.fn()}
      getCachedUrl={jest.fn()}
    />,
  );

describe("MessageItem WorkedFor rendering", () => {
  it("lets sticky code headers in an answer reach the chat scroller", () => {
    renderMessageItem({ mode: "ask" });
    // A hidden overflow on any wrapper would become the header's scroller.
    expect(
      screen.getByText("final answer").closest(".overflow-hidden"),
    ).toBeNull();
  });

  it("does not call an invisible step marker visible Agent progress", () => {
    const { unmount } = renderMessageItem({
      mode: "agent",
      message: {
        ...assistantMessage,
        parts: [{ type: "step-start" }],
      } as ChatMessage,
    });
    expect(screen.getByTestId("finish-reason-notice")).toHaveAttribute(
      "data-last-saved-step",
      "conversation",
    );

    unmount();
    renderMessageItem({ mode: "agent" });
    expect(screen.getByTestId("finish-reason-notice")).toHaveAttribute(
      "data-last-saved-step",
      "agent-progress",
    );
  });

  it.each([false, true])(
    "counts a file as visible progress only when it renders (whitespace text: %s)",
    (withWhitespace) => {
      const file = {
        type: "file",
        mediaType: "text/plain",
        url: "/file",
      } as const;
      renderMessageItem({
        mode: "agent",
        message: {
          ...assistantMessage,
          parts: withWhitespace ? [file, { type: "text", text: " " }] : [file],
        },
      });

      if (withWhitespace) {
        expect(screen.queryByTestId("part-file")).not.toBeInTheDocument();
      } else {
        expect(screen.getByTestId("part-file")).toBeInTheDocument();
      }
      expect(screen.getByTestId("finish-reason-notice")).toHaveAttribute(
        "data-last-saved-step",
        withWhitespace ? "conversation" : "agent-progress",
      );
    },
  );

  it.each([
    [
      "assistant",
      { generationStartedAt: 5_000, generationTimeMs: 2_500 },
      "7500",
    ],
    ["assistant", { generationStartedAt: 5_000, generationTimeMs: -1 }, "1000"],
    ["assistant", { generationStartedAt: 5_000 }, "1000"],
    ["user", { generationStartedAt: 5_000, generationTimeMs: 2_500 }, "1000"],
  ] as const)("times a %s message from %j as %s", (role, timing, expected) => {
    renderMessageItem({
      mode: "ask",
      message: {
        ...(role === "user" ? createUserMessage("question") : assistantMessage),
        createdAt: 1_000,
        metadata: timing,
      } as unknown as ChatMessage,
    });
    expect(screen.getByTestId("message-actions")).toHaveAttribute(
      "data-message-time",
      expected,
    );
  });

  it("shows a saved goal's completion time on its answer", () => {
    renderMessageItem({
      mode: "agent",
      message: {
        ...assistantMessage,
        metadata: { goal: { achievedElapsedMs: 52000 } },
      },
    });
    expect(screen.getByLabelText("Goal message status")).toHaveTextContent(
      "Goal achieved in 52s",
    );
  });

  it("uses the current Resume callback through the real memoized message component", () => {
    const previous = jest.fn();
    const current = jest.fn();
    const props = {
      message: assistantMessage,
      index: 1,
      messagesLength: 2,
      lastAssistantMessageIndex: 1,
      lastUserMessageIndex: 0,
      finishReason: "local-connection-lost",
      status: "ready" as const,
      canEdit: false,
      isEditing: false,
      feedbackInputMessageId: null,
      branchBoundaryIndex: undefined,
      onStartEdit: jest.fn(),
      onSaveEdit: jest.fn(async () => {}),
      onCancelEdit: jest.fn(),
      onRegenerate: jest.fn(),
      onFeedback: jest.fn(),
      onFeedbackSubmit: jest.fn(async () => {}),
      onFeedbackCancel: jest.fn(),
      onShowAllFiles: jest.fn(),
      getCachedUrl: jest.fn(),
    };
    const { rerender } = render(
      <MessageItem {...props} onContinue={previous} />,
    );
    rerender(<MessageItem {...props} onContinue={current} />);
    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(current).toHaveBeenCalledTimes(1);
    expect(previous).not.toHaveBeenCalled();
  });

  it("hides a stopped run's recovery notice after a newer user message", () => {
    const props = {
      message: assistantMessage,
      index: 1,
      messagesLength: 3,
      lastAssistantMessageIndex: 1,
      lastUserMessageIndex: 0,
      finishReason: "budget-exhausted",
      status: "ready" as const,
      canEdit: false,
      isEditing: false,
      feedbackInputMessageId: null,
      branchBoundaryIndex: undefined,
      onStartEdit: jest.fn(),
      onSaveEdit: jest.fn(async () => {}),
      onCancelEdit: jest.fn(),
      onRegenerate: jest.fn(),
      onFeedback: jest.fn(),
      onFeedbackSubmit: jest.fn(async () => {}),
      onFeedbackCancel: jest.fn(),
      onShowAllFiles: jest.fn(),
      getCachedUrl: jest.fn(),
    };
    const { rerender } = render(<MessageItem {...props} />);
    expect(screen.getByTestId("finish-reason-notice")).toBeInTheDocument();

    rerender(<MessageItem {...props} lastUserMessageIndex={2} />);
    expect(
      screen.queryByTestId("finish-reason-notice"),
    ).not.toBeInTheDocument();
  });

  it("re-renders message actions when positive feedback is saved", () => {
    const props = {
      index: 0,
      messagesLength: 1,
      lastAssistantMessageIndex: 0,
      status: "ready" as const,
      canEdit: false,
      isHovered: false,
      isEditing: false,
      feedbackInputMessageId: null,
      mode: "agent" as const,
      branchBoundaryIndex: undefined,
      onMouseEnter: jest.fn(),
      onMouseLeave: jest.fn(),
      onStartEdit: jest.fn(),
      onSaveEdit: jest.fn(async () => {}),
      onCancelEdit: jest.fn(),
      onRegenerate: jest.fn(),
      onFeedback: jest.fn(),
      onFeedbackSubmit: jest.fn(async () => {}),
      onFeedbackCancel: jest.fn(),
      onShowAllFiles: jest.fn(),
      getCachedUrl: jest.fn(),
    };
    const { rerender } = render(
      <MessageItem {...props} message={assistantMessage} />,
    );

    expect(screen.getByTestId("message-actions")).toHaveAttribute(
      "data-existing-feedback",
      "none",
    );

    rerender(
      <MessageItem
        {...props}
        message={
          {
            ...assistantMessage,
            metadata: {
              ...assistantMessage.metadata,
              feedbackType: "positive",
            },
          } as ChatMessage
        }
      />,
    );

    expect(screen.getByTestId("message-actions")).toHaveAttribute(
      "data-existing-feedback",
      "positive",
    );
  });

  it("disables regeneration for an Agent response after switching to Ask", () => {
    renderMessageItem({ mode: "ask" });

    expect(screen.getByTestId("message-actions")).toHaveAttribute(
      "data-can-regenerate",
      "false",
    );
  });

  it("allows regeneration for an Ask response after switching to Agent", () => {
    renderMessageItem({
      mode: "agent",
      message: {
        ...assistantMessage,
        metadata: {
          mode: "ask",
          generationTimeMs: 1_500,
        },
      } as ChatMessage,
    });

    expect(screen.getByTestId("message-actions")).toHaveAttribute(
      "data-can-regenerate",
      "true",
    );
  });

  it("renders work inline for messages generated in ask mode", () => {
    renderMessageItem({
      mode: "agent",
      message: {
        ...assistantMessage,
        metadata: {
          mode: "ask",
          generationTimeMs: 1_500,
        },
      } as ChatMessage,
    });

    expect(screen.queryByText(/worked for/i)).not.toBeInTheDocument();
    expect(screen.getByText("ran command")).toBeInTheDocument();
    expect(screen.getByText("final answer")).toBeInTheDocument();
  });

  const steeredRun = {
    ...assistantMessage,
    parts: [
      { type: "step-start" },
      {
        type: "tool-shell",
        toolCallId: "call-1",
        state: "output-available",
        input: "first",
      },
      {
        type: "data-agent-steer",
        id: "steer-1",
        data: { id: "steer-1", text: "Use staging" },
      },
      { type: "step-start" },
      {
        type: "tool-shell",
        toolCallId: "call-2",
        state: "output-available",
        input: "second",
      },
      { type: "text", text: "final answer" },
    ],
  } as ChatMessage;
  const renderedIndexes = () =>
    screen
      .getAllByTestId(/^part-/)
      .map((element) => element.getAttribute("data-part-index"));

  it("shows a steer where the Agent read it while the run works", () => {
    renderMessageItem({
      mode: "agent",
      message: steeredRun,
      status: "streaming",
    });
    const rendered = renderedIndexes();
    expect(rendered.indexOf("2")).toBeGreaterThan(rendered.indexOf("1"));
    expect(rendered.indexOf("2")).toBeLessThan(rendered.indexOf("4"));
  });

  it("keeps a steer visible after the run collapses its work, shown once", () => {
    renderMessageItem({ mode: "agent", message: steeredRun });
    // Visible without opening Worked for, before the answer.
    let rendered = renderedIndexes();
    expect(rendered).toContain("2");
    expect(rendered.indexOf("2")).toBeLessThan(rendered.indexOf("5"));
    fireEvent.click(screen.getByRole("button", { name: /worked for/i }));
    rendered = renderedIndexes();
    expect(rendered.filter((index) => index === "2")).toHaveLength(1);
    expect(rendered).toContain("4");
  });

  it("shows Worked for for messages generated in agent mode", () => {
    renderMessageItem({ mode: "ask" });

    expect(
      screen.getByRole("button", { name: /worked for 2s/i }),
    ).toBeInTheDocument();
    expect(screen.queryByText("ran command")).not.toBeInTheDocument();
    expect(screen.getByText("final answer")).toBeInTheDocument();
  });

  it("defers the latest reasoning collapse to the active Agent work panel", () => {
    renderMessageItem({
      mode: "agent",
      status: "streaming",
      message: {
        ...assistantMessage,
        parts: [
          { type: "step-start" },
          { type: "reasoning", state: "done", text: "Planning the tool" },
          {
            type: "tool-shell",
            state: "output-available",
            input: "ran command",
          },
          { type: "text", state: "done", text: "final answer" },
        ],
        metadata: {
          mode: "agent",
          generationStartedAt: Date.now(),
        },
      } as unknown as ChatMessage,
    });

    expect(screen.getByTestId("part-reasoning")).toHaveAttribute(
      "data-defer-reasoning-collapse",
      "true",
    );
    expect(screen.getByTestId("part-reasoning")).toHaveAttribute(
      "data-keep-latest-reasoning-open",
      "true",
    );
  });

  it("renders stopped agent work inline when there is no final text", () => {
    renderMessageItem({
      mode: "agent",
      message: {
        ...assistantMessage,
        parts: [
          {
            type: "tool-shell",
            input: "ran command",
            state: "output-available",
          },
        ],
        metadata: {
          mode: "agent",
          generationStartedAt: 1_000,
          generationTimeMs: 2_500,
        },
      } as unknown as ChatMessage,
      status: "ready",
    });

    expect(screen.queryByRole("button", { name: /worked for/i })).toBeNull();
    expect(screen.getByText("ran command")).toBeInTheDocument();
  });

  it("keeps regenerated final text visible when stream metadata trails it", () => {
    renderMessageItem({
      mode: "agent",
      message: {
        ...assistantMessage,
        parts: [
          {
            type: "tool-shell",
            input: "ran command",
            state: "output-available",
          },
          {
            type: "text",
            text: "regenerated final answer",
          },
          {
            type: "data-context-usage",
            data: {},
          },
        ],
        metadata: {
          mode: "agent",
          generationTimeMs: 1_500,
        },
      } as unknown as ChatMessage,
      status: "ready",
    });

    expect(
      screen.getByRole("button", { name: /worked for 2s/i }),
    ).toBeInTheDocument();
    expect(screen.queryByText("ran command")).not.toBeInTheDocument();
    expect(screen.getByText("regenerated final answer")).toBeInTheDocument();
  });

  it("leaves Agent work to the virtual timeline when rendering its answer shell", () => {
    const toolParts = Array.from({ length: 100 }, (_, index) => ({
      type: "tool-shell",
      input: `command ${index + 1}`,
      state: "output-available",
    }));

    renderMessageItem({
      mode: "agent",
      status: "streaming",
      message: {
        ...assistantMessage,
        parts: [...toolParts, { type: "text", text: "final answer" }],
        metadata: {
          mode: "agent",
          generationStartedAt: Date.now(),
        },
      } as unknown as ChatMessage,
      workPresentation: "timeline-shell",
    });

    expect(screen.queryByTestId("part-tool-shell")).not.toBeInTheDocument();
    expect(screen.getByText("final answer")).toBeInTheDocument();
  });

  it("does not duplicate Agent work for a file-bearing answer shell without final text", () => {
    renderMessageItem({
      mode: "agent",
      message: {
        ...assistantMessage,
        parts: [
          {
            type: "tool-shell",
            input: "ran command",
            state: "output-available",
          },
          {
            type: "file",
            mediaType: "text/plain",
            name: "result.txt",
            url: "https://example.com/result.txt",
          },
        ],
        metadata: {
          mode: "agent",
          generationTimeMs: 1_500,
        },
      } as unknown as ChatMessage,
      workPresentation: "timeline-shell",
    });

    expect(screen.queryByTestId("part-tool-shell")).not.toBeInTheDocument();
  });

  it("does not count terminal stream chunks as separate visible activity", () => {
    const terminalChunks = Array.from({ length: 100 }, (_, index) => ({
      type: "data-terminal",
      data: { toolCallId: "tool-1", terminal: `chunk ${index}` },
    }));

    renderMessageItem({
      mode: "agent",
      status: "streaming",
      message: {
        ...assistantMessage,
        parts: [
          {
            type: "tool-shell",
            input: "ran command",
            state: "input-available",
          },
          ...terminalChunks,
        ],
        metadata: {
          mode: "agent",
          generationStartedAt: Date.now(),
        },
      } as unknown as ChatMessage,
    });

    expect(screen.getAllByTestId("part-tool-shell")).toHaveLength(1);
  });

  it("does not show an expand icon when there are no expandable work parts", () => {
    renderMessageItem({
      mode: "agent",
      message: {
        ...assistantMessage,
        parts: [
          {
            type: "step-start",
          },
          {
            type: "text",
            text: "final answer",
          },
        ],
        metadata: {
          mode: "agent",
          generationTimeMs: 2_500,
        },
      } as unknown as ChatMessage,
    });

    const trigger = screen.getByRole("button", { name: /worked for 3s/i });

    expect(trigger).toBeDisabled();
    expect(trigger.querySelector("svg")).not.toBeInTheDocument();
    expect(screen.getByText("final answer")).toBeInTheDocument();

    fireEvent.click(trigger);

    expect(screen.queryByTestId("part-step-start")).not.toBeInTheDocument();
  });

  it("does not show an expand icon for reasoning-only work", () => {
    renderMessageItem({
      mode: "agent",
      message: {
        ...assistantMessage,
        parts: [
          {
            type: "step-start",
          },
          {
            type: "reasoning",
            text: "thinking",
          },
          {
            type: "text",
            text: "final answer",
          },
        ],
        metadata: {
          mode: "agent",
          generationTimeMs: 2_500,
        },
      } as unknown as ChatMessage,
    });

    const trigger = screen.getByRole("button", { name: /worked for 3s/i });

    expect(trigger).toBeDisabled();
    expect(trigger.querySelector("svg")).not.toBeInTheDocument();
    expect(screen.getByText("final answer")).toBeInTheDocument();
  });

  it("keeps saved message mode stable when the current picker mode changes", () => {
    const { rerender } = renderMessageItem({ mode: "ask" });

    expect(
      screen.getByRole("button", { name: /worked for 2s/i }),
    ).toBeInTheDocument();

    rerender(
      <MessageItem
        message={assistantMessage}
        index={0}
        messagesLength={1}
        lastAssistantMessageIndex={0}
        status="ready"
        canEdit={false}
        isHovered={false}
        isEditing={false}
        feedbackInputMessageId={null}
        mode="agent"
        branchBoundaryIndex={undefined}
        onMouseEnter={jest.fn()}
        onMouseLeave={jest.fn()}
        onStartEdit={jest.fn()}
        onSaveEdit={jest.fn()}
        onCancelEdit={jest.fn()}
        onRegenerate={jest.fn()}
        onFeedback={jest.fn()}
        onFeedbackSubmit={jest.fn()}
        onFeedbackCancel={jest.fn()}
        onShowAllFiles={jest.fn()}
        getCachedUrl={jest.fn()}
      />,
    );

    expect(
      screen.getByRole("button", { name: /worked for 2s/i }),
    ).toBeInTheDocument();
    expect(screen.queryByText("ran command")).not.toBeInTheDocument();
    expect(screen.getByText("final answer")).toBeInTheDocument();
  });

  it("renders legacy messages without saved mode inline", () => {
    renderMessageItem({
      mode: "agent",
      message: {
        ...assistantMessage,
        metadata: {
          generationTimeMs: 1_500,
        },
      } as ChatMessage,
    });

    expect(screen.queryByText(/worked for/i)).not.toBeInTheDocument();
    expect(screen.getByText("ran command")).toBeInTheDocument();
  });
});

describe("MessageItem saved hunt results", () => {
  const savedCompletion = {
    type: "tool-complete_finding_hunt",
    toolCallId: "complete-1",
    state: "output-available",
    input: "saved hunt card",
    output: { success: true, hunt_id: "h1", counts: { reproduced: 1 } },
  };
  const huntMessage = (
    parts: unknown[],
    metadata: Record<string, unknown> = {
      mode: "agent",
      generationTimeMs: 1_500,
    },
  ) => ({ ...assistantMessage, parts, metadata }) as unknown as ChatMessage;
  const cards = () =>
    screen.queryAllByTestId("part-tool-complete_finding_hunt");
  const workAndAnswer = [
    { type: "step-start" },
    { type: "tool-shell", input: "ran command", state: "output-available" },
    savedCompletion,
    { type: "text", text: "final answer" },
  ];

  it("shows the saved card once outside collapsed Worked for, keeping the answer", () => {
    renderMessageItem({ mode: "agent", message: huntMessage(workAndAnswer) });

    const trigger = screen.getByRole("button", { name: /worked for 2s/i });
    expect(screen.queryByText("ran command")).not.toBeInTheDocument();
    expect(cards()).toHaveLength(1);
    // The card keeps its own position in the message.
    expect(cards()[0]).toHaveAttribute("data-part-index", "2");
    expect(screen.getByText("final answer")).toBeInTheDocument();

    fireEvent.click(trigger);
    expect(screen.getByText("ran command")).toBeInTheDocument();
    expect(cards()).toHaveLength(1);
  });

  it("shows it once while the run is still streaming", () => {
    renderMessageItem({
      mode: "agent",
      status: "streaming",
      message: huntMessage(workAndAnswer, {
        mode: "agent",
        generationStartedAt: Date.now(),
      }),
    });
    expect(screen.getByText("ran command")).toBeInTheDocument();
    expect(cards()).toHaveLength(1);
  });

  it("shows it once when the run ended without final text", () => {
    renderMessageItem({
      mode: "agent",
      message: huntMessage(workAndAnswer.slice(0, 3)),
    });
    expect(screen.getByText("ran command")).toBeInTheDocument();
    expect(cards()).toHaveLength(1);
  });

  it.each([
    ["with", workAndAnswer],
    ["without", workAndAnswer.slice(0, 3)],
  ])(
    "shows it once in the timeline answer shell %s final text",
    (_label, parts) => {
      renderMessageItem({
        mode: "agent",
        message: huntMessage(parts),
        workPresentation: "timeline-shell",
      });
      // Work belongs to the virtual timeline rows; the card stays here.
      expect(screen.queryByTestId("part-tool-shell")).not.toBeInTheDocument();
      expect(cards()).toHaveLength(1);
      expect(cards()[0]).toHaveAttribute("data-part-index", "2");
    },
  );

  it("keeps a refused completion in the collapsed work, never as a saved card", () => {
    renderMessageItem({
      mode: "agent",
      message: huntMessage([
        { type: "tool-shell", input: "ran command", state: "output-available" },
        { ...savedCompletion, output: { success: false, error: "conflict" } },
        { type: "text", text: "final answer" },
      ]),
    });
    expect(cards()).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: /worked for 2s/i }));
    expect(cards()).toHaveLength(1);
  });

  it("leaves non-Agent rendering in place", () => {
    renderMessageItem({
      mode: "agent",
      message: huntMessage(workAndAnswer, { mode: "ask" }),
    });
    expect(cards()).toHaveLength(1);
    expect(screen.getByText("ran command")).toBeInTheDocument();
  });

  describe("read report card", () => {
    const readReport = {
      type: "tool-get_report",
      toolCallId: "read-1",
      state: "output-available",
      input: "saved report card",
      output: {
        success: true,
        report: {
          finding_id: "finding-1",
          title: "Help panel exposure",
          target: "demo.example.test",
          severity: "medium",
          cvss_score: 5.3,
        },
      },
    };
    const reportCards = () => screen.queryAllByTestId("part-tool-get_report");
    const readAndAnswer = [
      { type: "step-start" },
      { type: "tool-shell", input: "ran command", state: "output-available" },
      readReport,
      { type: "text", text: "Use Download PDF on the card." },
    ];

    it.each(["inline", "timeline-shell"] as const)(
      "shows a successful read once outside collapsed work (%s)",
      (workPresentation) => {
        renderMessageItem({
          mode: "agent",
          message: huntMessage(readAndAnswer),
          workPresentation,
        });
        expect(screen.queryByText("ran command")).not.toBeInTheDocument();
        expect(reportCards()).toHaveLength(1);
        expect(reportCards()[0]).toHaveAttribute("data-part-index", "2");
        expect(
          screen.getByText("Use Download PDF on the card."),
        ).toBeInTheDocument();
      },
    );

    it("keeps a failed read in the collapsed work", () => {
      renderMessageItem({
        mode: "agent",
        message: huntMessage([
          readAndAnswer[1],
          {
            ...readReport,
            output: { success: false, error: "not_found", message: "x" },
          },
          readAndAnswer[3],
        ]),
      });
      expect(reportCards()).toHaveLength(0);
      fireEvent.click(screen.getByRole("button", { name: /worked for 2s/i }));
      expect(reportCards()).toHaveLength(1);
    });
  });
});

describe("MessageItem generated files across a resumed Agent turn", () => {
  const path = "/home/user/report.txt";
  const report = {
    fileId: "file-report",
    name: "report.txt",
    mediaType: "text/plain",
  };
  const agentReply = (id: string, fileDetails?: (typeof report)[]) =>
    ({
      id,
      role: "assistant",
      parts: [
        {
          type: "tool-get_terminal_files",
          toolCallId: `deliver-${id}`,
          state: "output-available",
          input: "deliver",
          output: {
            deliveryReceipts: [
              {
                fileId: report.fileId,
                sourcePath: path,
                storageStatus: "stored",
              },
            ],
          },
        },
        { type: "text", text: `Saved [report.txt](sandbox:${path}).` },
      ],
      metadata: { mode: "agent", generationTimeMs: 1_500 },
      ...(fileDetails && { fileDetails }),
    }) as unknown as ChatMessage;

  // Renders each assistant answer card as Messages does, from derived rows.
  const renderTurn = (resumed: ChatMessage) => {
    const messages = [
      createUserMessage("Write a report"),
      agentReply("checkpoint", [report]),
      resumed,
    ];
    const rows = deriveChatTimelineRows({
      messages,
      status: "ready",
      lastAssistantMessageIndex: 2,
      expandedAgentMessageIds: new Set(),
    }).filter(
      (row): row is MessageTimelineRow =>
        row.kind === "message" && row.message.role === "assistant",
    );
    for (const row of rows) {
      renderMessageItem({
        mode: "agent",
        message: row.message,
        fileCards: row.fileCards,
        workPresentation: row.workPresentation,
      });
    }
    const [checkpointCard, resumedCard] =
      screen.getAllByTestId("assistant-message");
    return {
      checkpointLinks: within(checkpointCard)
        .getByTestId("part-text")
        .getAttribute("data-resolved-links"),
      resumedLinks: within(resumedCard)
        .getByTestId("part-text")
        .getAttribute("data-resolved-links"),
      fileCards: screen.queryAllByTestId("file-part").length,
    };
  };

  it("resolves the resumed answer's own link while showing the file card once", () => {
    expect(renderTurn(agentReply("resumed", [report]))).toEqual({
      checkpointLinks: `${path}=${report.fileId}`,
      resumedLinks: `${path}=${report.fileId}`,
      fileCards: 1,
    });
  });

  it("never authorizes the resumed link from the earlier checkpoint's metadata", () => {
    expect(renderTurn(agentReply("resumed"))).toEqual({
      checkpointLinks: `${path}=${report.fileId}`,
      resumedLinks: "",
      fileCards: 1,
    });
  });
});

describe("MessageItem user message collapse", () => {
  it("collapses long user messages behind a full-message button", () => {
    const longMessage = Array.from({ length: 24 }, (_, index) =>
      index === 19
        ? `line 20 ${"x".repeat(1_300)} exact-line-20-tail`
        : `line ${index + 1}`,
    ).join("\n");

    renderMessageItem({
      mode: "ask",
      message: createUserMessage(longMessage),
    });

    expect(
      screen.getByRole("button", { name: /show fulll message/i }),
    ).toBeInTheDocument();
    const ellipsis = screen.getByText("...");
    expect(ellipsis).toBeInTheDocument();
    expect(ellipsis.tagName).toBe("DIV");
    expect(ellipsis).toHaveTextContent(/^\.{3}$/);
    expect(screen.getByText(/line 20/)).toBeInTheDocument();
    expect(screen.getByText(/exact-line-20-tail/)).toBeInTheDocument();
    expect(screen.queryByText(/line 24/)).not.toBeInTheDocument();
  });

  it("collapses very long single-line user messages by character count", () => {
    const longMessage = `start-${"x".repeat(1_194)}hidden-tail`;

    renderMessageItem({
      mode: "ask",
      message: createUserMessage(longMessage),
    });

    expect(
      screen.getByRole("button", { name: /show fulll message/i }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/hidden-tail/)).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: /show fulll message/i }),
    );

    expect(screen.getByText(/hidden-tail/)).toBeInTheDocument();
  });

  it("does not end a character-limited preview with half of an emoji", () => {
    const keptText = "a".repeat(1_199);

    renderMessageItem({
      mode: "ask",
      message: createUserMessage(`${keptText}😀${"b".repeat(50)}`),
    });

    expect(screen.getByText(keptText).textContent).toBe(keptText);
  });

  it("shows the full user message and allows collapsing it again", () => {
    const longMessage = Array.from(
      { length: 24 },
      (_, index) => `line ${index + 1}`,
    ).join("\n");

    renderMessageItem({
      mode: "ask",
      message: createUserMessage(longMessage),
    });

    fireEvent.click(
      screen.getByRole("button", { name: /show fulll message/i }),
    );

    expect(
      screen.queryByRole("button", { name: /show fulll message/i }),
    ).not.toBeInTheDocument();
    expect(screen.getByText(/line 24/)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /show less/i }),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /show less/i }));

    expect(screen.queryByText(/line 24/)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /show fulll message/i }),
    ).toBeInTheDocument();
  });

  it("leaves short user messages expanded", () => {
    renderMessageItem({
      mode: "ask",
      message: createUserMessage("short message"),
    });

    expect(screen.getByText("short message")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /show fulll message/i }),
    ).not.toBeInTheDocument();
  });
});

describe("MessageItem stopped-run divider", () => {
  const stoppedReply = {
    ...assistantMessage,
    metadata: { ...assistantMessage.metadata, userStopped: true },
  } as ChatMessage;
  const baseProps = {
    message: stoppedReply,
    index: 1,
    messagesLength: 2,
    lastAssistantMessageIndex: 1,
    lastUserMessageIndex: 0,
    status: "ready" as ChatStatus,
    canEdit: false,
    isEditing: false,
    feedbackInputMessageId: null,
    branchBoundaryIndex: undefined,
    onStartEdit: jest.fn(),
    onSaveEdit: jest.fn(async () => {}),
    onCancelEdit: jest.fn(),
    onRegenerate: jest.fn(),
    onFeedback: jest.fn(),
    onFeedbackSubmit: jest.fn(async () => {}),
    onFeedbackCancel: jest.fn(),
    onShowAllFiles: jest.fn(),
    getCachedUrl: jest.fn(),
  };

  it("appears below the actions when the saved marker arrives with unchanged parts", () => {
    const { rerender } = render(
      <MessageItem {...baseProps} message={assistantMessage} />,
    );
    expect(screen.queryByTestId("user-stop-divider")).not.toBeInTheDocument();

    // Same id and parts, as when the Convex marker reconciles after Stop.
    rerender(<MessageItem {...baseProps} message={stoppedReply} />);
    const divider = screen.getByTestId("user-stop-divider");
    expect(divider).toHaveTextContent("Run interrupted · Stopped by user");
    expect(
      screen.getByTestId("message-actions").compareDocumentPosition(divider) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("stays attached to a stopped request after a follow-up", () => {
    render(
      <MessageItem
        {...baseProps}
        message={{
          ...createUserMessage("Scan the host"),
          metadata: { userStopped: true },
        }}
        index={0}
        messagesLength={3}
        lastAssistantMessageIndex={2}
        lastUserMessageIndex={1}
        canEdit
      />,
    );
    expect(screen.getByTestId("user-stop-divider")).toBeInTheDocument();
  });

  it("is hidden while that message is still streaming", () => {
    render(<MessageItem {...baseProps} status="streaming" />);
    expect(screen.queryByTestId("user-stop-divider")).not.toBeInTheDocument();
  });

  it("replaces a generic finish notice but keeps a recovery notice", () => {
    const { rerender } = render(
      <MessageItem {...baseProps} finishReason="tool-calls" />,
    );
    expect(screen.getByTestId("user-stop-divider")).toBeInTheDocument();
    expect(
      screen.queryByTestId("finish-reason-notice"),
    ).not.toBeInTheDocument();

    rerender(
      <MessageItem {...baseProps} finishReason="local-connection-lost" />,
    );
    expect(screen.getByTestId("finish-reason-notice")).toBeInTheDocument();
  });
});
