import "@testing-library/jest-dom";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { UIMessage } from "@ai-sdk/react";
import { useEffect } from "react";
import { AgentApprovalPrompt } from "../ChatInput/AgentApprovalPrompt";
import { MessagePartHandler } from "../MessagePartHandler";
import { AGENT_AUTO_REVIEW_DISPLAY_DELAY_MS } from "../tools/ToolApprovalControls";
import {
  AgentApprovalProvider,
  useAgentApproval,
} from "@/app/contexts/AgentApprovalContext";

jest.mock("@/app/hooks/useToolSidebar", () => ({
  useToolSidebar: () => ({
    handleOpenInSidebar: jest.fn(),
    handleKeyDown: jest.fn(),
  }),
}));

function ActiveRequest() {
  const { activeToolApprovalRequest } = useAgentApproval();
  return (
    <output data-testid="active-request">
      {activeToolApprovalRequest?.approvalId ?? "none"}
    </output>
  );
}

describe("tool approval message ownership", () => {
  it.each(["tool-run_terminal_cmd", "tool-file", "tool-file_write"])(
    "only registers %s approvals for the latest active message",
    (type) => {
      const part = {
        type,
        toolCallId: "tool-1",
        state: "approval-requested",
        approval: { id: "approval-1" },
        input:
          type !== "tool-run_terminal_cmd"
            ? { action: "write", path: "/tmp/qa.txt", text: "test" }
            : { command: "printf test" },
      };
      const message = {
        id: "assistant-1",
        role: "assistant",
        parts: [part],
      } as UIMessage;
      const view = (
        status: "streaming" | "ready" | "error",
        latest: boolean,
        loadHistory = false,
      ) => (
        <AgentApprovalProvider>
          <MessagePartHandler
            message={message}
            part={part}
            partIndex={0}
            status={status}
            isLastMessage={latest}
          />
          {loadHistory && (
            <MessagePartHandler
              message={message}
              part={{
                ...part,
                toolCallId: "tool-1",
                approval: { id: "old-approval" },
              }}
              partIndex={0}
              status={status}
              isLastMessage={false}
            />
          )}
          <ActiveRequest />
        </AgentApprovalProvider>
      );
      const { rerender } = render(view("streaming", true));
      expect(screen.getByTestId("active-request")).toHaveTextContent(
        "approval-1",
      );
      rerender(view("ready", true));
      expect(screen.getByTestId("active-request")).toHaveTextContent("none");
      rerender(view("streaming", false));
      expect(screen.getByTestId("active-request")).toHaveTextContent("none");
      rerender(view("streaming", true, true));
      expect(screen.getByTestId("active-request")).toHaveTextContent(
        "approval-1",
      );
      rerender(view("error", true, true));
      expect(screen.getByTestId("active-request")).toHaveTextContent(
        "approval-1",
      );
    },
  );
});

describe("auto-review status while a tool waits", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it.each([
    "tool-run_terminal_cmd",
    "tool-file",
    "tool-file_edit",
    "tool-file_write",
  ])("shows and clears Reviewing for %s", (type) => {
    // The tool part itself does not change during a review. Only a separate
    // lifecycle part is added to the message.
    const part = {
      type,
      toolCallId: "tool-1",
      state: "input-available",
      input:
        type === "tool-run_terminal_cmd"
          ? { command: "printf test" }
          : { action: "write", path: "/tmp/qa.txt", text: "test" },
    };
    const lifecycle = (status: "reviewing" | "approved") => ({
      type: "data-agent-auto-review-lifecycle",
      data: {
        approvalId: "approval-1",
        toolCallId: "tool-1",
        status,
        startedAt: 1_000,
      },
    });
    const view = (reviewParts: unknown[]) => (
      <AgentApprovalProvider>
        <MessagePartHandler
          message={
            {
              id: "assistant-1",
              role: "assistant",
              parts: [part, ...reviewParts],
            } as UIMessage
          }
          part={part}
          partIndex={0}
          status="streaming"
          isLastMessage
        />
      </AgentApprovalProvider>
    );
    const { rerender } = render(view([]));
    expect(screen.queryByText(/^Reviewing/)).not.toBeInTheDocument();

    rerender(view([lifecycle("reviewing")]));
    act(() => jest.advanceTimersByTime(AGENT_AUTO_REVIEW_DISPLAY_DELAY_MS));
    expect(screen.getByText(/^Reviewing/)).toBeInTheDocument();

    rerender(view([lifecycle("reviewing"), lifecycle("approved")]));
    act(() => jest.runOnlyPendingTimers());
    expect(screen.queryByText(/^Reviewing/)).not.toBeInTheDocument();
  });
});

describe("terminal session approval card", () => {
  function LivePrompt() {
    const { activeToolApprovalRequest, setAgentApprovalSession } =
      useAgentApproval();
    useEffect(() => {
      setAgentApprovalSession({
        sessionId: "approval-session",
        publicAccessToken: "test-token",
      });
    }, [setAgentApprovalSession]);
    return activeToolApprovalRequest ? (
      <AgentApprovalPrompt
        request={activeToolApprovalRequest}
        onStop={jest.fn()}
      />
    ) : null;
  }

  const renderPrompt = (input: Record<string, unknown>) => {
    const part = {
      type: "tool-interact_terminal_session",
      toolCallId: "tool-1",
      state: "approval-requested",
      approval: { id: "approval-1" },
      input: { session: "65ea776a", ...input },
    };
    render(
      <AgentApprovalProvider>
        <MessagePartHandler
          message={
            {
              id: "assistant-1",
              role: "assistant",
              parts: [part],
            } as unknown as UIMessage
          }
          part={part}
          partIndex={0}
          status="streaming"
          isLastMessage
        />
        <LivePrompt />
      </AgentApprovalProvider>,
    );
  };

  it.each([
    ["without a brief", {}],
    // The model writes the brief, so it cannot stand in for the action.
    ["with a brief", { brief: "List the project files" }],
  ])("shows the full input being sent %s", (_case, extra) => {
    const input = "cat ~/.ssh/qa_fake_key \\\n  >> ~/evidence/ssh_read.log\n";
    renderPrompt({ action: "send", input, ...extra });

    expect(screen.getByLabelText("Exact action").textContent).toBe(
      `send to 65ea776a: ${input}`,
    );
    expect(
      screen.getByText(
        "Allow HackerAI to interact with this terminal session?",
      ),
    ).toBeInTheDocument();
  });

  it("names the session being killed", () => {
    renderPrompt({ action: "kill", brief: "Clean up" });

    expect(screen.getByLabelText("Exact action")).toHaveTextContent(
      "kill 65ea776a",
    );
  });

  it("scopes reuse to the session instead of a command named send", async () => {
    renderPrompt({ action: "send", input: "ls\n" });

    await userEvent.click(
      screen.getByRole("button", { name: "More approval options" }),
    );

    expect(
      screen.getByRole("menuitem", {
        name: "Allow for this run: send actions in this terminal session",
      }),
    ).toBeInTheDocument();
  });
});
