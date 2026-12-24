import "@testing-library/jest-dom";
import React from "react";
import { SubmitStopButton } from "../ChatInput/SubmitStopButton";
import { TooltipProvider } from "@/components/ui/tooltip";
import { evidenceWarningText } from "@/lib/ai/subagents/evidence-references";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";

const mockUseQuery = jest.fn<any>();
const mockSetMessageFeedback = jest.fn<any>();
const mockUseSubagentRealtime = jest.fn<any>();
jest.mock("convex/react", () => ({
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  usePaginatedQuery: (query: unknown, args: unknown) => {
    const value = mockUseQuery(query, args);
    if (args === "skip") {
      return {
        results: [],
        status: "LoadingFirstPage",
        loadMore: jest.fn(),
        isLoading: false,
      };
    }
    if (value === undefined) {
      return {
        results: [],
        status: "LoadingFirstPage",
        loadMore: jest.fn(),
        isLoading: true,
      };
    }
    if (Array.isArray(value)) {
      return {
        results: [...value].reverse(),
        status: "Exhausted",
        loadMore: jest.fn(),
        isLoading: false,
      };
    }
    return value;
  },
  // Resolve each keyed request through the same query fixture.
  useQueries: (requests: Record<string, { query: unknown; args: unknown }>) =>
    Object.fromEntries(
      Object.entries(requests).map(([key, { query, args }]) => [
        key,
        mockUseQuery(query, args),
      ]),
    ),
  useMutation: () => mockSetMessageFeedback,
}));

jest.mock("@/convex/_generated/api", () => ({
  api: {
    subagents: {
      listForParentMessage: "listForParentMessage",
      getOwned: "getOwned",
      getTabSummaryOwned: "getTabSummaryOwned",
      getMessagesOwned: "getMessagesOwned",
      getMessagesOwnedPaginated: "getMessagesOwnedPaginated",
      setMessageFeedback: "setMessageFeedback",
    },
  },
}));

jest.mock("sonner", () => ({
  toast: {
    success: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock("@/app/hooks/useSubagentRealtime", () => ({
  useSubagentRealtime: (...args: unknown[]) => mockUseSubagentRealtime(...args),
}));

const captureAuthenticatedEvent = jest.fn();
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: (...args: unknown[]) =>
    captureAuthenticatedEvent(...args),
}));

jest.mock("../MessagePartHandler", () => ({
  MessagePartHandler: ({
    keepLatestReasoningOpenDuringStreaming,
    part,
  }: {
    keepLatestReasoningOpenDuringStreaming?: boolean;
    part: { text?: string; type: string };
  }) => (
    <div
      data-testid={`part-${part.type}`}
      data-keep-latest-reasoning-open={
        keepLatestReasoningOpenDuringStreaming ? "true" : "false"
      }
    >
      {part.text}
    </div>
  ),
}));

const {
  SubagentListPanel,
  SubagentsSidebar,
  SubagentTabPanel,
  useSubagentTabSummaries,
} = require("../SubagentsSidebar") as typeof import("../SubagentsSidebar");

const activeChild = {
  subagent_id: "sa_active",
  parent_message_id: "parent-message",
  parent_trigger_run_id: "parent-run",
  parent_tool_call_id: "tool-1",
  trigger_run_id: "child-run",
  profile: "security_validation",
  status: "running",
  objective: "Inspect profile rendering for script injection.",
  title: "Active candidate",
  subtitle: "https://example.test/profile",
  candidate: {
    title: "Active candidate",
    affected_asset: "https://example.test/profile",
  },
  created_at: Date.now() - 5_000,
  started_at: Date.now() - 4_000,
};

const doneChild = {
  ...activeChild,
  subagent_id: "sa_done",
  trigger_run_id: "child-run-done",
  status: "completed",
  verdict: "rejected",
  summary: "The supplied proof did not reproduce.",
  objective: "Reproduce the supplied search-page behavior independently.",
  title: "Rejected candidate",
  subtitle: "https://example.test/search",
  candidate: {
    title: "Rejected candidate",
    affected_asset: "https://example.test/search",
  },
  completed_at: Date.now() - 1_000,
};

const canceledChild = {
  ...activeChild,
  subagent_id: "sa_canceled",
  trigger_run_id: "child-run-canceled",
  status: "canceled",
  summary: "Subagent was canceled.",
  cancel_reason: "parent_requested",
  objective: "Check whether the target reflects the supplied marker.",
  title: "Canceled candidate",
  completed_at: Date.now() - 1_000,
};

const skilledTaskChild = {
  ...activeChild,
  subagent_id: "sa_skilled_task",
  profile: "security_task",
  title: "Authorization specialist",
  objective: "Inspect object-level authorization boundaries.",
  skills: ["vulnerabilities/idor", "analysis/source_aware_discovery"],
};

const persistedAssistantCreatedAt = Date.now() - 60_000;

describe("SubagentsSidebar", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockSetMessageFeedback.mockResolvedValue("updated");
    mockUseSubagentRealtime.mockImplementation(
      ({ enabled }: { enabled: boolean }) => ({
        message: null,
        state: enabled ? "connecting" : "idle",
        retry: jest.fn(),
      }),
    );
    mockUseQuery.mockImplementation((query, args) => {
      if (query === "listForParentMessage") return [activeChild, doneChild];
      if (query === "getOwned") {
        return args === "skip"
          ? undefined
          : ([activeChild, doneChild].find(
              (child) => child.subagent_id === args?.subagentId,
            ) ?? null);
      }
      return [
        {
          message_id: "subagent-message-0",
          sequence: 0,
          role: "user",
          parts: [
            {
              type: "text",
              text: "Internal worker prompt that should not be displayed",
            },
          ],
          created_at: Date.now(),
          updated_at: Date.now(),
        },
        {
          message_id: "subagent-message-1",
          sequence: 1,
          role: "assistant",
          parts: [
            {
              type: "text",
              text: "The validation is complete. The finding is **rejected** with high confidence.",
            },
            { type: "text", text: "The candidate does not reproduce." },
          ],
          created_at: persistedAssistantCreatedAt,
          updated_at: Date.now(),
        },
      ];
    });
  });

  it.each([false, true])(
    "isolates a right-to-left task name (selected %s)",
    (selected) => {
      const child = { ...activeChild, name: "בדיקת קבצים 42!" };
      mockUseQuery.mockImplementation((query) => {
        if (query === "listForParentMessage") return [child, doneChild];
        if (query === "getOwned") return child;
        return [];
      });
      render(
        <SubagentsSidebar
          content={{
            kind: "subagents",
            parentMessageId: "parent-message",
            toolCallId: "tool-1",
            selectedSubagentId: selected ? child.subagent_id : undefined,
          }}
          closeSidebar={jest.fn()}
        />,
      );
      const label = selected
        ? screen.getByRole("heading", { name: child.name })
        : screen.getByText(child.name);
      expect(label).toHaveAttribute("dir", "auto");
    },
  );

  it("isolates a right-to-left task summary in the task list", () => {
    const child = { ...activeChild, summary: "הבדיקה הושלמה 42!" };
    mockUseQuery.mockImplementation((query) =>
      query === "listForParentMessage" ? [child, doneChild] : [],
    );
    render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
        }}
        closeSidebar={jest.fn()}
      />,
    );
    expect(screen.getByText(child.summary)).toHaveAttribute("dir", "auto");
  });

  it("updates only elapsed labels while the sidebar and its queries stay idle", () => {
    jest.useFakeTimers();
    jest.setSystemTime(activeChild.started_at + 4_000);
    const { unmount } = render(
      <React.StrictMode>
        <SubagentsSidebar
          content={{
            kind: "subagents",
            parentMessageId: "parent-message",
            toolCallId: "tool-1",
          }}
          closeSidebar={jest.fn()}
        />
      </React.StrictMode>,
    );
    const activeRow = screen.getByRole("button", {
      name: "Open Active candidate, Working",
    });
    const doneRow = screen.getByRole("button", {
      name: "Open Rejected candidate, Rejected",
    });
    const doneText = doneRow.textContent;
    expect(within(activeRow).getByText("4s")).toBeVisible();
    mockUseQuery.mockClear();

    act(() => jest.advanceTimersByTime(3_000));

    expect(within(activeRow).getByText("7s")).toBeVisible();
    expect(doneRow.textContent).toBe(doneText);
    expect(mockUseQuery).not.toHaveBeenCalled();
    unmount();
    expect(jest.getTimerCount()).toBe(0);
  });

  it("ticks the selected child's label without rerendering its transcript", () => {
    jest.useFakeTimers();
    jest.setSystemTime(activeChild.started_at + 4_000);
    const { unmount } = render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
          selectedSubagentId: activeChild.subagent_id,
        }}
        closeSidebar={jest.fn()}
      />,
    );
    expect(screen.getByText("4s", { exact: true })).toBeVisible();
    mockUseQuery.mockClear();
    mockUseSubagentRealtime.mockClear();
    act(() => jest.advanceTimersByTime(1_000));
    expect(screen.getByText("5s", { exact: true })).toBeVisible();
    expect(mockUseQuery).not.toHaveBeenCalled();
    expect(mockUseSubagentRealtime).not.toHaveBeenCalled();
    unmount();
    expect(jest.getTimerCount()).toBe(0);
  });

  it.each(["completed", "failed", "canceled", "timed_out"])(
    "stops ticking when %s and uses the persisted final duration",
    (status) => {
      jest.useFakeTimers();
      jest.setSystemTime(activeChild.started_at + 4_000);
      let child = {
        ...activeChild,
        completed_at: undefined as number | undefined,
      };
      mockUseQuery.mockImplementation((query) =>
        query === "listForParentMessage" ? [child] : undefined,
      );
      const props = {
        content: {
          kind: "subagents" as const,
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
        },
        closeSidebar: jest.fn(),
      };
      const { rerender, unmount } = render(<SubagentsSidebar {...props} />);
      act(() => jest.advanceTimersByTime(2_000));
      expect(screen.getByText("6s", { exact: true })).toBeVisible();
      child = {
        ...child,
        status,
        completed_at: child.started_at + 5_000,
      };
      rerender(<SubagentsSidebar {...props} />);
      expect(screen.getByText("5s", { exact: true })).toBeVisible();
      expect(jest.getTimerCount()).toBe(0);
      act(() => jest.advanceTimersByTime(10_000));
      expect(screen.getByText("5s", { exact: true })).toBeVisible();
      unmount();
    },
  );

  it("ticks a selected child while the parent list is still loading", () => {
    jest.useFakeTimers();
    jest.setSystemTime(activeChild.started_at + 4_000);
    mockUseQuery.mockImplementation((query, args) => {
      if (query === "listForParentMessage") return undefined;
      if (query === "getOwned")
        return args === "skip" ? undefined : activeChild;
      return [];
    });
    const { unmount } = render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
          selectedSubagentId: activeChild.subagent_id,
        }}
        closeSidebar={jest.fn()}
      />,
    );
    expect(screen.getByText("4s", { exact: true })).toBeVisible();
    act(() => jest.advanceTimersByTime(1_000));
    expect(screen.getByText("5s", { exact: true })).toBeVisible();
    unmount();
    expect(jest.getTimerCount()).toBe(0);
  });

  it("uses the new start time when queued work begins without disturbing another clock", () => {
    jest.useFakeTimers();
    const now = activeChild.started_at + 4_000;
    jest.setSystemTime(now);
    let queued = {
      ...activeChild,
      subagent_id: "sa_queued",
      title: "Queued task",
      status: "queued",
      created_at: now - 65_000,
      started_at: undefined as number | undefined,
    };
    mockUseQuery.mockImplementation((query) =>
      query === "listForParentMessage" ? [queued, activeChild] : undefined,
    );
    const props = {
      content: {
        kind: "subagents" as const,
        parentMessageId: "parent-message",
        toolCallId: "tool-1",
      },
      closeSidebar: jest.fn(),
    };
    const { rerender, unmount } = render(<SubagentsSidebar {...props} />);
    const queuedRow = screen.getByRole("button", {
      name: "Open Queued task, Queued",
    });
    expect(within(queuedRow).getByText("1m 5s")).toBeVisible();
    act(() => jest.advanceTimersByTime(2_000));
    expect(within(queuedRow).getByText("1m 7s")).toBeVisible();
    queued = { ...queued, status: "running", started_at: Date.now() };
    rerender(<SubagentsSidebar {...props} />);
    expect(within(queuedRow).getByText("0s")).toBeVisible();
    act(() => jest.advanceTimersByTime(1_000));
    expect(within(queuedRow).getByText("1s")).toBeVisible();
    const activeRow = screen.getByRole("button", {
      name: "Open Active candidate, Working",
    });
    expect(within(activeRow).getByText("7s")).toBeVisible();
    unmount();
    expect(jest.getTimerCount()).toBe(0);
  });

  it("shows persisted evidence warnings after reopening a completed worker", () => {
    const warning = evidenceWarningText({
      evidence_verification: {
        checked_refs: [],
        unavailable_refs: ["/tmp/control.http"],
        warning:
          "Some saved evidence could not be checked because the sandbox metadata service was unavailable. The result is preserved, but those references are not attached as verified evidence. Retry them in a follow-up using the saved unverified references; existence checks do not establish vulnerability validity.",
      },
    })!;
    mockUseQuery.mockImplementation((query, args) => {
      if (query === "listForParentMessage") return [doneChild];
      if (query === "getOwned") return args === "skip" ? undefined : doneChild;
      return [
        {
          message_id: "warning-message",
          sequence: 9999,
          role: "assistant",
          parts: [{ type: "text", text: warning }],
          created_at: Date.now(),
          updated_at: Date.now(),
        },
      ];
    });
    const props = {
      content: {
        kind: "subagents" as const,
        parentMessageId: "parent-message",
        toolCallId: "tool-1",
        selectedSubagentId: doneChild.subagent_id,
      },
      closeSidebar: jest.fn(),
    };
    const first = render(<SubagentsSidebar {...props} />);
    const notice = screen.getByRole("note", {
      name: "Evidence verification warning",
    });
    expect(notice).toBeVisible();
    expect(notice).toHaveTextContent("/tmp/control.http");
    expect(within(notice).queryByRole("button")).not.toBeInTheDocument();
    first.unmount();
    render(<SubagentsSidebar {...props} />);
    expect(
      screen.getByRole("note", { name: "Evidence verification warning" }),
    ).toHaveTextContent("/tmp/control.http");
    expect(
      screen.queryByRole("button", { name: "Good response" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Poor response" }),
    ).not.toBeInTheDocument();
  });

  it("keeps only the latest worker response actions visible across continuations and notices", () => {
    mockUseQuery.mockImplementation((query, args) => {
      if (query === "listForParentMessage") return [doneChild];
      if (query === "getOwned") return args === "skip" ? undefined : doneChild;
      return [
        [1, "First attempt"],
        [9999, "Evidence verification warning: First reference unavailable."],
        [10001, "Corrected attempt"],
        [
          19999,
          "Evidence verification warning: Corrected reference unavailable.",
        ],
      ].map(([sequence, text]) => ({
        message_id: `message-${sequence}`,
        sequence,
        role: "assistant",
        parts: [{ type: "text", text }],
        created_at: persistedAssistantCreatedAt,
      }));
    });
    render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
          selectedSubagentId: doneChild.subagent_id,
        }}
        closeSidebar={jest.fn()}
      />,
    );
    expect(screen.getAllByRole("note")).toHaveLength(2);
    const first = screen.getByText("First attempt").closest("section")!;
    const corrected = screen.getByText("Corrected attempt").closest("section")!;
    const actions = (section: HTMLElement) =>
      within(section)
        .getByRole("button", { name: "Copy message" })
        .closest(".group\\/message-actions");
    expect(actions(first)).toHaveClass("opacity-0");
    expect(actions(corrected)).toHaveClass("opacity-100");
    fireEvent.mouseEnter(first);
    expect(actions(first)).toHaveClass("opacity-100");
    fireEvent.mouseLeave(first);
    expect(actions(first)).toHaveClass("opacity-0");
  });

  it("ignores an Escape that dismisses an IME candidate", () => {
    const closeSidebar = jest.fn();
    render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
        }}
        closeSidebar={closeSidebar}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", {
        name: /Open Active candidate, Working/i,
      }),
    );

    fireEvent.keyDown(document.body, { key: "Escape", isComposing: true });
    fireEvent.keyDown(document.body, { key: "Escape", keyCode: 229 });
    expect(
      screen.getByRole("heading", { name: "Active candidate" }),
    ).toBeVisible();

    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.keyDown(document.body, { key: "Escape", isComposing: true });
    expect(screen.getByRole("heading", { name: "Subagents" })).toBeVisible();
    expect(closeSidebar).not.toHaveBeenCalled();
  });

  it("groups active and done children, then opens a live child detail", () => {
    const closeSidebar = jest.fn();
    render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
        }}
        closeSidebar={closeSidebar}
      />,
    );

    expect(screen.getByRole("heading", { name: "Active · 1" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Done · 1" })).toBeVisible();
    expect(screen.getByText("Active candidate")).toBeVisible();
    expect(screen.getByText("Rejected candidate")).toBeVisible();
    expect(screen.getByText("https://example.test/profile")).toBeVisible();
    expect(
      screen.getByText("The supplied proof did not reproduce."),
    ).toBeVisible();
    expect(screen.getByText("Working")).toBeVisible();
    expect(screen.getByText("Rejected")).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", {
        name: /Open Active candidate, Working/i,
      }),
    );

    expect(
      screen.getByRole("heading", { name: "Active candidate" }),
    ).toBeVisible();
    expect(
      screen.getByText("Inspect profile rendering for script injection."),
    ).toBeVisible();
    expect(screen.getByText("Task")).toBeVisible();
    expect(screen.getByText("Subagent")).toBeVisible();
    expect(
      screen.queryByText("Internal worker prompt that should not be displayed"),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(captureAuthenticatedEvent).toHaveBeenCalledWith(
      "subagent_opened",
      expect.objectContaining({ subagent_id: "sa_active" }),
    );
    expect(captureAuthenticatedEvent).toHaveBeenCalledWith(
      "subagent_transcript_resolved",
      expect.objectContaining({
        subagent_id: "sa_active",
        source: "persisted",
        has_activity: true,
        activity_message_count: 1,
      }),
    );

    const onStop = jest.fn();
    render(
      <TooltipProvider>
        <SubmitStopButton
          isGenerating
          hideStop={false}
          onStop={onStop}
          onSubmit={jest.fn()}
          status="streaming"
          isUploadingFiles={false}
          input=""
          uploadedFiles={[]}
          chatMode="agent"
        />
      </TooltipProvider>,
    );
    const navigation = document.createElement("div");
    navigation.dataset.shortcutsScope = "navigation";
    document.body.append(navigation);
    try {
      fireEvent.keyDown(document.body, { key: "Escape" });
      expect(
        screen.getByRole("heading", { name: "Active candidate" }),
      ).toBeVisible();
      expect(closeSidebar).not.toHaveBeenCalled();
      expect(onStop).not.toHaveBeenCalled();
    } finally {
      navigation.remove();
    }

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.getByRole("heading", { name: "Subagents" })).toBeVisible();
    expect(closeSidebar).not.toHaveBeenCalled();

    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(closeSidebar).toHaveBeenCalledTimes(1);
    expect(onStop).not.toHaveBeenCalled();
  });

  it("shows assigned specialist skills only in the opened child details", () => {
    mockUseQuery.mockImplementation((query, args) => {
      if (query === "listForParentMessage") return [skilledTaskChild];
      if (query === "getOwned") {
        return args === "skip" ? undefined : skilledTaskChild;
      }
      return [];
    });

    render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
        }}
        closeSidebar={jest.fn()}
      />,
    );

    expect(screen.queryByLabelText("Assigned skills")).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", {
        name: /Open Authorization specialist, Working/i,
      }),
    );

    const skills = screen.getByLabelText("Assigned skills");
    expect(skills).toHaveTextContent("Skills · 2");
    const idorSkill = screen.getByText("IDOR");
    expect(idorSkill).toBeVisible();
    expect(idorSkill).toHaveAttribute(
      "title",
      "IDOR · Included when this specialist started",
    );
    expect(skills).toHaveTextContent("Source aware discovery");
    expect(skills).toHaveTextContent("Included when this specialist started.");
    expect(screen.queryByText("vulnerabilities/idor")).not.toBeInTheDocument();
  });

  it("records a privacy-safe transcript failure when realtime disconnects", () => {
    mockUseSubagentRealtime.mockReturnValue({
      message: null,
      state: "error",
      retry: jest.fn(),
    });

    render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
          selectedSubagentId: "sa_active",
        }}
        closeSidebar={jest.fn()}
      />,
    );

    expect(captureAuthenticatedEvent).toHaveBeenCalledWith(
      "subagent_transcript_failed",
      expect.objectContaining({
        subagent_id: "sa_active",
        error_category: "realtime_disconnected",
        has_persisted_activity: true,
        activity_message_count: 1,
      }),
    );
  });

  it("keeps the Active and Done groups visible when there are no children", () => {
    mockUseQuery.mockReturnValue([]);

    render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
        }}
        closeSidebar={jest.fn()}
      />,
    );

    expect(screen.getByRole("heading", { name: "Active · 0" })).toBeVisible();
    expect(screen.getByText("No active subagents")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Done · 0" })).toBeVisible();
    expect(
      screen.getByText("Completed subagents will appear here"),
    ).toBeVisible();
  });

  it("shows a generic waiting state before the subagent emits activity", () => {
    mockUseQuery.mockImplementation((query, args) => {
      if (query === "listForParentMessage") return [activeChild];
      if (query === "getOwned") {
        return args === "skip" ? undefined : activeChild;
      }
      return [
        {
          message_id: "subagent-message-0",
          sequence: 0,
          role: "user",
          parts: [{ type: "text", text: "Internal worker prompt" }],
          created_at: Date.now(),
          updated_at: Date.now(),
        },
      ];
    });

    render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
          selectedSubagentId: "sa_active",
        }}
        closeSidebar={jest.fn()}
      />,
    );

    expect(screen.getByText("Connecting to activity…")).toBeVisible();
    expect(
      screen.getByText("Inspect profile rendering for script injection."),
    ).toBeVisible();
    expect(
      screen.queryByText("Internal worker prompt"),
    ).not.toBeInTheDocument();
  });

  it("shows a stable user-facing empty state for a canceled subagent", () => {
    jest.useFakeTimers();
    mockUseQuery.mockImplementation((query, args) => {
      if (query === "listForParentMessage") return [canceledChild];
      if (query === "getOwned") {
        return args === "skip" ? undefined : canceledChild;
      }
      return [
        {
          message_id: "subagent-message-prompt",
          sequence: 0,
          role: "user",
          parts: [{ type: "text", text: "Internal worker prompt" }],
          created_at: Date.now(),
          updated_at: Date.now(),
        },
        {
          message_id: "subagent-message-empty",
          sequence: 1,
          role: "assistant",
          parts: [],
          created_at: Date.now(),
          updated_at: Date.now(),
        },
      ];
    });

    render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
          selectedSubagentId: "sa_canceled",
        }}
        closeSidebar={jest.fn()}
      />,
    );

    expect(screen.getByText("Canceled by the parent agent.")).toBeVisible();
    expect(screen.queryByText("parent_requested")).not.toBeInTheDocument();
    const taskLabel = screen.getByText("Task", { exact: true });
    const activityLabel = screen.getByText("Activity", { exact: true });
    expect(
      screen.getByText("Canceled before any activity was recorded."),
    ).toBeVisible();
    expect(
      screen.queryByText("No transcript activity was persisted."),
    ).not.toBeInTheDocument();
    expect(
      taskLabel.compareDocumentPosition(activityLabel) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      screen.queryByText("Connecting to activity…"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("Subagent", { exact: true }),
    ).not.toBeInTheDocument();
    expect(mockUseSubagentRealtime).toHaveBeenCalledWith({
      subagentId: "sa_canceled",
      enabled: false,
    });
    act(() => jest.advanceTimersByTime(1_500));
    expect(captureAuthenticatedEvent).toHaveBeenCalledWith(
      "subagent_transcript_resolved",
      expect.objectContaining({
        subagent_id: "sa_canceled",
        source: "empty_terminal",
        has_activity: false,
        activity_message_count: 0,
      }),
    );
    jest.useRealTimers();
  });

  it("records a transcript load timeout without capturing content", () => {
    jest.useFakeTimers();
    mockUseQuery.mockImplementation((query, args) => {
      if (query === "listForParentMessage") return [activeChild];
      if (query === "getOwned") {
        return args === "skip" ? undefined : activeChild;
      }
      return undefined;
    });

    render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
          selectedSubagentId: "sa_active",
        }}
        closeSidebar={jest.fn()}
      />,
    );

    act(() => jest.advanceTimersByTime(10_000));
    expect(captureAuthenticatedEvent).toHaveBeenCalledWith(
      "subagent_transcript_failed",
      expect.objectContaining({
        subagent_id: "sa_active",
        error_category: "persisted_load_timeout",
        load_latency_ms: 10_000,
      }),
    );
    jest.useRealTimers();
  });

  it("uses the normal Agent activity UI for tool summaries and running reasoning", () => {
    mockUseQuery.mockImplementation((query, args) => {
      if (query === "listForParentMessage") return [activeChild];
      if (query === "getOwned") {
        return args === "skip" ? undefined : activeChild;
      }
      return [
        {
          message_id: "subagent-message-activity",
          sequence: 1,
          role: "assistant",
          parts: [
            { type: "step-start" },
            {
              type: "reasoning",
              state: "done",
              text: "Planning the checks",
            },
            {
              type: "tool-read_file",
              toolCallId: "read-1",
              state: "output-available",
              input: { path: "/workspace/app.ts" },
              output: "source",
            },
            {
              type: "tool-web_search",
              toolCallId: "search-1",
              state: "output-available",
              input: { query: "example" },
              output: { results: [] },
            },
            { type: "step-start" },
            {
              type: "reasoning",
              state: "streaming",
              text: "Reviewing the results",
            },
          ],
          created_at: Date.now(),
          updated_at: Date.now(),
        },
      ];
    });

    render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
          selectedSubagentId: "sa_active",
        }}
        closeSidebar={jest.fn()}
      />,
    );

    expect(
      screen.getByRole("button", {
        name: /read a file, searched the web\. show tool details/i,
      }),
    ).toBeVisible();
    expect(screen.getAllByTestId("part-reasoning")).toHaveLength(2);
    for (const reasoning of screen.getAllByTestId("part-reasoning")) {
      expect(reasoning).toHaveAttribute(
        "data-keep-latest-reasoning-open",
        "true",
      );
    }
  });

  it("resolves a later update back to the child creation group", () => {
    mockUseQuery.mockImplementation((query, args) => {
      if (query === "getOwned") return doneChild;
      if (query === "listForParentMessage") {
        return args?.parentMessageId === "parent-message" ? [doneChild] : [];
      }
      return [];
    });

    render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "later-parent-message",
          toolCallId: "tool-update",
          selectedSubagentId: "sa_done",
        }}
        closeSidebar={jest.fn()}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "Rejected candidate" }),
    ).toBeVisible();
    expect(mockUseQuery).toHaveBeenCalledWith("listForParentMessage", {
      parentMessageId: "parent-message",
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Back to subagent list" }),
    );
    expect(screen.getByRole("heading", { name: "Done · 1" })).toBeVisible();
  });

  it("resolves a model-facing short handle to the persisted child", () => {
    const childWithLongId = {
      ...doneChild,
      subagent_id: "sa_09041c08070448b5a5cee3c7c5454b66",
    };
    mockUseQuery.mockImplementation((query, args) => {
      if (query === "getOwned") return null;
      if (query === "listForParentMessage") {
        return args?.parentMessageId === "parent-message"
          ? [childWithLongId]
          : [];
      }
      return [];
    });

    render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-wait",
          selectedSubagentId: "sa_09041c08",
        }}
        closeSidebar={jest.fn()}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "Rejected candidate" }),
    ).toBeVisible();
  });

  it("resolves a Computer tab opened by short handle and records abandonment when it closes", () => {
    const fullId = "sa_09041c08070448b5a5cee3c7c5454b66";
    const child = { ...activeChild, subagent_id: fullId };
    mockUseQuery.mockImplementation((query) => {
      if (query === "getOwned") return null;
      if (query === "listForParentMessage") return [child];
      return [];
    });
    const onResolve = jest.fn();

    const { unmount } = render(
      <SubagentTabPanel
        subagentId="sa_09041c08"
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
        }}
        onResolve={onResolve}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "Active candidate" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
    expect(onResolve).toHaveBeenCalledWith({
      subagentId: fullId,
      parentMessageId: "parent-message",
    });
    unmount();
    expect(captureAuthenticatedEvent).toHaveBeenCalledWith(
      "subagent_abandoned",
      expect.objectContaining({ subagent_id: fullId }),
    );
  });

  it("keeps the phone close action while a child tab loads or is unavailable", () => {
    let owned: unknown = undefined;
    mockUseQuery.mockImplementation((query) => {
      if (query === "getOwned") return owned;
      if (query === "listForParentMessage") return [];
      return [];
    });
    const onClose = jest.fn();
    // A fresh element per render so React re-reads the changed query result.
    const panel = () => (
      <SubagentTabPanel
        subagentId="sa_missing"
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
        }}
        onClose={onClose}
      />
    );
    const { rerender } = render(panel());
    expect(screen.getByRole("status")).toHaveTextContent("Loading subagent");
    fireEvent.click(screen.getByRole("button", { name: "Close tab" }));

    owned = null;
    rerender(panel());
    expect(screen.getByRole("status")).toHaveTextContent("no longer available");
    fireEvent.click(screen.getByRole("button", { name: "Close tab" }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("records abandonment only for the working child tab shown when Computer closes", () => {
    const secondChild = { ...activeChild, subagent_id: "sa_active_2" };
    mockUseQuery.mockImplementation((query, args) => {
      if (query === "listForParentMessage") return [activeChild, secondChild];
      if (query === "getOwned")
        return (
          [activeChild, secondChild].find(
            (child) => child.subagent_id === args?.subagentId,
          ) ?? null
        );
      return [];
    });
    const content = {
      kind: "subagents" as const,
      parentMessageId: "parent-message",
      toolCallId: "tool-1",
    };
    const abandoned = () =>
      (captureAuthenticatedEvent as jest.Mock).mock.calls
        .filter(([event]) => event === "subagent_abandoned")
        .map(
          ([, properties]) =>
            (properties as { subagent_id: string }).subagent_id,
        );
    const Tabs = ({ open, active }: { open: boolean; active: string }) => (
      <>
        {["sa_active", "sa_active_2"].map((id) => (
          <SubagentTabPanel
            key={id}
            subagentId={id}
            content={content}
            computerOpen={open}
            shown={open && active === id}
          />
        ))}
      </>
    );
    const { rerender, unmount } = render(<Tabs open active="sa_active" />);

    // Switching tabs ends the first view without abandoning it.
    rerender(<Tabs open active="sa_active_2" />);
    expect(abandoned()).toEqual([]);

    rerender(<Tabs open={false} active="sa_active_2" />);
    expect(abandoned()).toEqual(["sa_active_2"]);

    // Reopening starts a new view of the shown tab only.
    rerender(<Tabs open active="sa_active_2" />);
    unmount();
    expect(abandoned()).toEqual(["sa_active_2", "sa_active_2"]);
  });

  it("does not abandon a child that loads after Computer closed during its view", () => {
    let owned: unknown = undefined;
    mockUseQuery.mockImplementation((query) => {
      if (query === "getOwned") return owned;
      return query === "listForParentMessage" ? undefined : [];
    });
    const content = {
      kind: "subagents" as const,
      parentMessageId: "parent-message",
      toolCallId: "tool-1",
    };
    const panel = (open: boolean) => (
      <SubagentTabPanel
        subagentId="sa_active"
        content={content}
        computerOpen={open}
        shown={open}
      />
    );
    const { rerender, unmount } = render(panel(true));
    rerender(panel(false));

    owned = activeChild;
    rerender(panel(false));
    unmount();
    expect(captureAuthenticatedEvent).not.toHaveBeenCalledWith(
      "subagent_abandoned",
      expect.anything(),
    );
  });

  it("labels Computer tabs from live child state and counts only working children", () => {
    mockUseQuery.mockImplementation((query, args) => {
      if (query === "listForParentMessage") return [activeChild, doneChild];
      if (query === "getTabSummaryOwned")
        return args?.subagentId === "sa_other_turn"
          ? {
              subagent_id: "sa_other_turn",
              title: "Older turn",
              status: "completed",
            }
          : null;
      return [];
    });
    const Probe = () => {
      const { activeCount, summaries } = useSubagentTabSummaries(
        "parent-message",
        ["sa_done", "sa_other_turn", "sa_missing"],
      );
      return (
        <pre data-testid="summaries">
          {JSON.stringify({
            activeCount,
            summaries: Object.fromEntries(summaries),
          })}
        </pre>
      );
    };
    render(<Probe />);

    expect(
      JSON.parse(screen.getByTestId("summaries").textContent ?? ""),
    ).toEqual({
      activeCount: 1,
      summaries: {
        sa_done: { title: "Rejected candidate", status: "completed" },
        sa_other_turn: { title: "Older turn", status: "completed" },
        sa_missing: { title: "Subagent" },
      },
    });
    // Children already present in listForParentMessage must not open duplicate summary subscriptions.
    expect(mockUseQuery).not.toHaveBeenCalledWith("getTabSummaryOwned", {
      subagentId: "sa_done",
    });
    expect(mockUseQuery).toHaveBeenCalledWith("getTabSummaryOwned", {
      subagentId: "sa_other_turn",
    });
  });

  it("skips transcript, detail, and realtime subscriptions when a tab panel is hidden", () => {
    mockUseQuery.mockImplementation((query, args) => {
      if (args === "skip") return undefined;
      if (query === "getOwned") return activeChild;
      if (query === "getMessagesOwnedPaginated") {
        return [
          {
            message_id: "subagent-message-1",
            sequence: 1,
            role: "assistant",
            parts: [{ type: "text", text: "Subagent working output." }],
            created_at: persistedAssistantCreatedAt,
            updated_at: persistedAssistantCreatedAt,
          },
        ];
      }
      return [];
    });
    const content = {
      kind: "subagents" as const,
      parentMessageId: "parent-message",
      toolCallId: "tool-1",
    };

    const { rerender } = render(
      <SubagentTabPanel
        subagentId="sa_active"
        content={content}
        computerOpen={true}
        shown={false}
      />,
    );

    expect(mockUseQuery).toHaveBeenCalledWith("getOwned", "skip");
    expect(mockUseQuery).toHaveBeenCalledWith("listForParentMessage", "skip");
    expect(mockUseQuery).not.toHaveBeenCalledWith(
      "getOwned",
      expect.objectContaining({ subagentId: "sa_active" }),
    );
    expect(mockUseQuery).not.toHaveBeenCalledWith(
      "getMessagesOwnedPaginated",
      expect.objectContaining({ subagentId: "sa_active" }),
    );
    expect(mockUseSubagentRealtime).not.toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true }),
    );

    mockUseQuery.mockClear();
    rerender(
      <SubagentTabPanel
        subagentId="sa_active"
        content={content}
        computerOpen={true}
        shown={true}
      />,
    );

    expect(mockUseQuery).toHaveBeenCalledWith("getOwned", {
      subagentId: "sa_active",
    });
    expect(mockUseQuery).toHaveBeenCalledWith("getMessagesOwnedPaginated", {
      subagentId: "sa_active",
    });
    // Full-id tab panels must not open a duplicate parent-turn list subscription.
    expect(mockUseQuery).toHaveBeenCalledWith("listForParentMessage", "skip");
    expect(mockUseQuery).not.toHaveBeenCalledWith(
      "listForParentMessage",
      expect.objectContaining({ parentMessageId: "parent-message" }),
    );
    expect(screen.getByText("Subagent working output.")).toBeVisible();
  });

  it("loads earlier subagent transcript messages when paginated results have more pages", () => {
    const loadMore = jest.fn();
    mockUseQuery.mockImplementation((query, args) => {
      if (args === "skip") return undefined;
      if (query === "getOwned") return doneChild;
      if (query === "getMessagesOwnedPaginated") {
        return {
          results: [
            {
              message_id: "subagent-message-2",
              sequence: 2,
              role: "assistant",
              parts: [{ type: "text", text: "Latest subagent message." }],
              created_at: persistedAssistantCreatedAt,
              updated_at: persistedAssistantCreatedAt,
            },
          ],
          status: "CanLoadMore",
          loadMore,
          isLoading: false,
        };
      }
      return [];
    });

    render(
      <SubagentTabPanel
        subagentId="sa_done"
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
        }}
        shown={true}
      />,
    );

    expect(screen.getByText("Latest subagent message.")).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Load earlier messages" }),
    );
    expect(loadMore).toHaveBeenCalledWith(20);
  });

  it("keeps mounted feedback drafts intact while hiding a viewed tab with zero active queries", async () => {
    const persistedMessage = {
      message_id: "subagent-message-1",
      sequence: 1,
      role: "assistant",
      parts: [{ type: "text", text: "Subagent final finding." }],
      created_at: persistedAssistantCreatedAt,
      updated_at: persistedAssistantCreatedAt,
    };
    mockUseQuery.mockImplementation((query, args) => {
      if (args === "skip") return undefined;
      if (query === "getOwned") return doneChild;
      if (query === "getMessagesOwnedPaginated") return [persistedMessage];
      return [];
    });
    const content = {
      kind: "subagents" as const,
      parentMessageId: "parent-message",
      toolCallId: "tool-1",
    };

    const { rerender } = render(
      <SubagentTabPanel
        subagentId="sa_done"
        content={content}
        computerOpen={true}
        shown={true}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Poor response" }));
    const draftInput = await screen.findByPlaceholderText("What went wrong?");
    fireEvent.change(draftInput, {
      target: { value: "Missed secondary endpoint." },
    });
    expect(draftInput).toHaveValue("Missed secondary endpoint.");

    // Switch away to another Computer tab: all queries and realtime must stop,
    // while the transcript and unsent feedback draft stay mounted.
    mockUseQuery.mockClear();
    mockUseSubagentRealtime.mockClear();
    rerender(
      <SubagentTabPanel
        subagentId="sa_done"
        content={content}
        computerOpen={true}
        shown={false}
      />,
    );

    expect(mockUseQuery).toHaveBeenCalledWith("getOwned", "skip");
    expect(mockUseQuery).toHaveBeenCalledWith("listForParentMessage", "skip");
    expect(mockUseQuery).toHaveBeenCalledWith(
      "getMessagesOwnedPaginated",
      "skip",
    );
    expect(mockUseQuery).not.toHaveBeenCalledWith(
      "getOwned",
      expect.objectContaining({ subagentId: "sa_done" }),
    );
    expect(mockUseQuery).not.toHaveBeenCalledWith(
      "getMessagesOwnedPaginated",
      expect.objectContaining({ subagentId: "sa_done" }),
    );
    expect(mockUseSubagentRealtime).not.toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true }),
    );
    expect(screen.getByPlaceholderText("What went wrong?")).toHaveValue(
      "Missed secondary endpoint.",
    );

    // Returning to the tab re-subscribes without losing the unsent draft.
    mockUseQuery.mockClear();
    rerender(
      <SubagentTabPanel
        subagentId="sa_done"
        content={content}
        computerOpen={true}
        shown={true}
      />,
    );
    expect(mockUseQuery).toHaveBeenCalledWith("getOwned", {
      subagentId: "sa_done",
    });
    expect(mockUseQuery).toHaveBeenCalledWith("getMessagesOwnedPaginated", {
      subagentId: "sa_done",
    });
    expect(screen.getByPlaceholderText("What went wrong?")).toHaveValue(
      "Missed secondary endpoint.",
    );
  });

  it("preserves earlier-page messages and feedback drafts when returning to a tab after page 1 reloads", async () => {
    const allMessages = Array.from({ length: 25 }, (_, index) => ({
      message_id: `subagent-message-${index + 1}`,
      sequence: index + 1,
      role: "assistant" as const,
      parts: [{ type: "text", text: `Subagent message #${index + 1}` }],
      created_at: persistedAssistantCreatedAt + index * 1_000,
      updated_at: persistedAssistantCreatedAt + index * 1_000,
    }));
    // Simulated paginated state: starts with 25 loaded messages (2 pages),
    // then resets to page 1 (newest 20 messages, CanLoadMore) after tab return.
    let paginatedResponse = {
      results: [...allMessages].reverse(),
      status: "Exhausted" as "Exhausted" | "CanLoadMore",
      loadMore: jest.fn(),
      isLoading: false,
    };
    mockUseQuery.mockImplementation((query, args) => {
      if (args === "skip") return undefined;
      if (query === "getOwned") return doneChild;
      if (query === "getMessagesOwnedPaginated") return paginatedResponse;
      return [];
    });
    const content = {
      kind: "subagents" as const,
      parentMessageId: "parent-message",
      toolCallId: "tool-1",
    };

    const { rerender } = render(
      <SubagentTabPanel
        subagentId="sa_done"
        content={content}
        computerOpen={true}
        shown={true}
      />,
    );

    const earlierMessage = screen.getByText("Subagent message #1");
    expect(earlierMessage).toBeVisible();
    const earlierSection = earlierMessage.closest("section");
    expect(earlierSection).not.toBeNull();

    // Open feedback draft on message #1 (earlier page, outside newest 20).
    fireEvent.click(
      within(earlierSection!).getByRole("button", { name: "Poor response" }),
    );
    const draftInput = await within(earlierSection!).findByPlaceholderText(
      "What went wrong?",
    );
    fireEvent.change(draftInput, {
      target: { value: "Earlier-page feedback draft." },
    });

    // Hide the tab: queries skip and usePaginatedQuery resets back to page 1 on return.
    rerender(
      <SubagentTabPanel
        subagentId="sa_done"
        content={content}
        computerOpen={true}
        shown={false}
      />,
    );
    paginatedResponse = {
      results: [...allMessages.slice(5)].reverse(),
      status: "CanLoadMore",
      loadMore: jest.fn(),
      isLoading: false,
    };

    // Return to the tab: page 1 (messages #6..#25) reloads while earlier messages
    // (#1..#5) and the unsent feedback draft remain mounted.
    rerender(
      <SubagentTabPanel
        subagentId="sa_done"
        content={content}
        computerOpen={true}
        shown={true}
      />,
    );

    expect(screen.getByText("Subagent message #1")).toBeVisible();
    expect(screen.getByText("Subagent message #25")).toBeVisible();
    expect(screen.getByPlaceholderText("What went wrong?")).toHaveValue(
      "Earlier-page feedback draft.",
    );
  });

  it("does not record abandonment when the resolved parent id changes", () => {
    let selectedChild = {
      ...activeChild,
      parent_message_id: "parent-message-a",
    };
    mockUseQuery.mockImplementation((query, _args) => {
      if (query === "getOwned") return selectedChild;
      if (query === "listForParentMessage") return [selectedChild];
      return [];
    });

    const { rerender, unmount } = render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message-a",
          toolCallId: "tool-1",
          selectedSubagentId: "sa_active",
        }}
        closeSidebar={jest.fn()}
      />,
    );

    selectedChild = {
      ...selectedChild,
      parent_message_id: "parent-message-b",
    };
    rerender(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message-a",
          toolCallId: "tool-1",
          selectedSubagentId: "sa_active",
        }}
        closeSidebar={jest.fn()}
      />,
    );

    expect(captureAuthenticatedEvent).not.toHaveBeenCalledWith(
      "subagent_abandoned",
      expect.anything(),
    );
    unmount();
    expect(captureAuthenticatedEvent).toHaveBeenCalledWith(
      "subagent_abandoned",
      expect.objectContaining({ subagent_id: "sa_active" }),
    );
  });

  it("shows the timestamp on hover, then copies and rates the subagent result", async () => {
    const writeText = jest.fn<any>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });

    const { container } = render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
          selectedSubagentId: "sa_done",
        }}
        closeSidebar={jest.fn()}
      />,
    );

    const timestamp = container.querySelector("time");
    expect(timestamp).toHaveClass("opacity-0");
    expect(timestamp).toHaveAttribute(
      "dateTime",
      new Date(persistedAssistantCreatedAt).toISOString(),
    );
    expect(
      screen.queryByText(
        "The validation is complete. The finding is rejected with high confidence.",
      ),
    ).not.toBeInTheDocument();
    const response = screen.getByText("The candidate does not reproduce.");
    expect(response).toBeVisible();
    expect(screen.getByRole("button", { name: "Copy message" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Good response" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Poor response" })).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Regenerate response" }),
    ).not.toBeInTheDocument();

    const responseSection = response.closest("section");
    expect(responseSection).not.toBeNull();
    fireEvent.mouseEnter(responseSection!);
    expect(timestamp).not.toHaveClass("opacity-0");
    fireEvent.mouseLeave(responseSection!);
    expect(timestamp).toHaveClass("opacity-0");

    fireEvent.click(screen.getByRole("button", { name: "Copy message" }));
    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "The candidate does not reproduce.",
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Good response" }));
    await waitFor(() =>
      expect(mockSetMessageFeedback).toHaveBeenCalledWith({
        messageId: "subagent-message-1",
        feedbackType: "positive",
      }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Poor response" }));
    expect(
      await screen.findByPlaceholderText("What went wrong?"),
    ).toBeVisible();
    await waitFor(() =>
      expect(mockSetMessageFeedback).toHaveBeenCalledWith({
        messageId: "subagent-message-1",
        feedbackType: "negative",
      }),
    );

    fireEvent.change(screen.getByPlaceholderText("What went wrong?"), {
      target: { value: "The validator missed the supplied evidence." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() =>
      expect(mockSetMessageFeedback).toHaveBeenCalledWith({
        messageId: "subagent-message-1",
        feedbackType: "negative",
        feedbackDetails: "The validator missed the supplied evidence.",
      }),
    );
  });

  it("allows a failed cancellation request to be retried", async () => {
    let resolveFetch!: (value: { ok: boolean }) => void;
    const fetchMock = jest.fn<any>().mockReturnValue(
      new Promise((resolve) => {
        resolveFetch = resolve;
      }) as Promise<Response>,
    );
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: fetchMock,
    });
    render(
      <SubagentsSidebar
        content={{
          kind: "subagents",
          parentMessageId: "parent-message",
          toolCallId: "tool-1",
          selectedSubagentId: "sa_active",
        }}
        closeSidebar={jest.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("button", { name: "Canceling…" })).toBeDisabled();
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/subagents/sa_active/cancel",
      expect.objectContaining({
        method: "POST",
        signal: expect.any(AbortSignal),
      }),
    );

    resolveFetch({ ok: false });
    expect(
      await screen.findByText("Could not cancel this subagent. Try again."),
    ).toBeVisible();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled(),
    );
    delete (globalThis as { fetch?: typeof fetch }).fetch;
  });

  it("skips Convex subscriptions and 1 Hz elapsed timers when subagent panels are hidden", () => {
    jest.useFakeTimers();
    const setIntervalSpy = jest.spyOn(globalThis, "setInterval");
    try {
      mockUseQuery.mockImplementation((query: string, args: unknown) => {
        if (args === "skip") return undefined;
        if (query === "getOwned") return activeChild;
        if (query === "listForParentMessage") return [activeChild];
        return undefined;
      });

      // 1. SubagentListPanel hidden skips listForParentMessage and renders nothing.
      const { container: listContainer } = render(
        <SubagentListPanel
          content={{
            kind: "subagents",
            parentMessageId: "parent-message",
            toolCallId: "tool-1",
          }}
          shown={false}
          onOpen={jest.fn()}
        />,
      );
      expect(listContainer).toBeEmptyDOMElement();
      expect(mockUseQuery).toHaveBeenCalledWith("listForParentMessage", "skip");

      // 2. useSubagentTabSummaries disabled skips listForParentMessage and fallback queries.
      mockUseQuery.mockClear();
      const SummaryProbe = () => {
        useSubagentTabSummaries("parent-message", ["sa_active"], false);
        return null;
      };
      render(<SummaryProbe />);
      expect(mockUseQuery).toHaveBeenCalledWith("listForParentMessage", "skip");
      expect(mockUseQuery).not.toHaveBeenCalledWith(
        "getTabSummaryOwned",
        expect.anything(),
      );

      // 3. SubagentTabPanel stops ticking when hidden after being viewed.
      const { rerender } = render(
        <SubagentTabPanel
          subagentId="sa_active"
          content={{
            kind: "subagents",
            parentMessageId: "parent-message",
            toolCallId: "tool-1",
          }}
          shown={true}
          computerOpen={true}
        />,
      );
      expect(setIntervalSpy).toHaveBeenCalled();

      setIntervalSpy.mockClear();
      rerender(
        <SubagentTabPanel
          subagentId="sa_active"
          content={{
            kind: "subagents",
            parentMessageId: "parent-message",
            toolCallId: "tool-1",
          }}
          shown={false}
          computerOpen={false}
        />,
      );
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      setIntervalSpy.mockRestore();
      jest.useRealTimers();
    }
  });
});
