import "@testing-library/jest-dom";
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const openSidebar = jest.fn();
const mockSidebarState = () => ({
  openSidebar,
  closeSidebar: jest.fn(),
  sidebarOpen: false,
  sidebarContent: null,
  updateSidebarContent: jest.fn(),
});
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: mockSidebarState,
  useSidebarContent: mockSidebarState,
}));

const { SubagentToolGroup, SubagentToolHandler } =
  require("../SubagentToolHandler") as typeof import("../SubagentToolHandler");
const { projectAgentWorkParts } =
  require("../../worked-for-parts") as typeof import("../../worked-for-parts");

describe("continuous subagent waiting status", () => {
  const wait = (id: string, state = "output-available") => ({
    type: "tool-wait_for_agents",
    toolCallId: id,
    state,
    input: {},
    ...(state === "output-available"
      ? { output: { success: true, wait_outcome: "timeout" } }
      : {}),
  });
  const renderWaits = (parts: any[], status: "streaming" | "ready") => {
    const message = { id: "parent-run", role: "assistant", parts } as any;
    const activity = projectAgentWorkParts(
      parts,
      parts.map((_, index) => index),
    ).activities[0];
    return (
      <SubagentToolGroup
        message={message}
        parts={activity.groupedParts!.map(({ part }) => part)}
        status={status}
      />
    );
  };

  it("renders one status and updates it when the next wait starts and times out", () => {
    const first = wait("one");
    const second = wait("two");
    const { rerender } = render(renderWaits([first, second], "streaming"));
    expect(screen.getAllByText("Subagents still working")).toHaveLength(1);

    rerender(
      renderWaits(
        [first, second, wait("three", "input-available")],
        "streaming",
      ),
    );
    expect(screen.getAllByText("Waiting for subagents")).toHaveLength(1);
    expect(
      screen.queryByText("Subagents still working"),
    ).not.toBeInTheDocument();

    rerender(renderWaits([first, second, wait("three")], "ready"));
    expect(screen.getAllByText("Subagents still working")).toHaveLength(1);
    expect(screen.queryByText("Waiting for subagents")).not.toBeInTheDocument();
  });

  it("retains intermediate reasoning behind an expandable status", () => {
    const parts = [
      wait("one"),
      { type: "reasoning", text: "The child is checking the response." },
      wait("two"),
    ];
    render(renderWaits(parts, "ready"));
    const summary = screen
      .getByText("Subagents still working")
      .closest("summary")!;
    const details = summary.closest("details")!;
    expect(details).not.toHaveAttribute("open");
    fireEvent.click(summary);
    expect(details).toHaveAttribute("open");
    fireEvent.click(screen.getByText("Reasoning"));
    expect(
      screen.getByText("The child is checking the response."),
    ).toBeVisible();
  });

  it("does not show completion when a grouped wait is interrupted", () => {
    render(renderWaits([wait("one"), wait("two", "input-available")], "ready"));
    expect(screen.getByText("Subagent wait interrupted")).toBeVisible();
    expect(screen.queryByText(/finished/)).not.toBeInTheDocument();
  });

  it("keeps a failed wait visibly distinct from completion", () => {
    render(
      <SubagentToolHandler
        message={{ id: "parent-run", role: "assistant", parts: [] } as any}
        part={{
          ...wait("failed", "output-error"),
          errorText: "Connection failed",
        }}
        status="ready"
      />,
    );
    expect(screen.getByText("Could not wait for subagents")).toBeVisible();
    expect(screen.queryByText(/finished/)).not.toBeInTheDocument();
  });
});

describe("SubagentToolHandler", () => {
  beforeEach(() => jest.clearAllMocks());

  it("opens the parent run's Subagents sidebar from the waiting tool block", () => {
    render(
      <SubagentToolHandler
        message={
          {
            id: "parent-run",
            role: "assistant",
            parts: [],
          } as any
        }
        status="streaming"
        part={{
          type: "tool-delegate_task",
          toolCallId: "tool-delegate-1",
          state: "input-available",
          input: {
            profile_input: { candidate: { title: "Stored XSS" } },
          },
        }}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Open Stored XSS in sidebar" }),
    );
    expect(openSidebar).toHaveBeenCalledWith({
      kind: "subagents",
      parentMessageId: "parent-run",
      toolCallId: "tool-delegate-1",
    });
  });

  it("does not open the sidebar when delegation failed before creating a child", () => {
    render(
      <SubagentToolHandler
        message={
          {
            id: "parent-run",
            role: "assistant",
            parts: [],
          } as any
        }
        status="ready"
        part={{
          type: "tool-delegate_task",
          toolCallId: "tool-delegate-1",
          state: "output-error",
          input: {
            profile_input: { candidate: { title: "Stored XSS" } },
          },
          errorText:
            "Could not find public function for 'subagents:reserveForBackend'",
        }}
      />,
    );

    fireEvent.click(screen.getByRole("group", { name: /Stored XSS failed/i }));
    expect(openSidebar).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "Open Stored XSS in sidebar" }),
    ).not.toBeInTheDocument();
  });

  it("names the exact agent when it starts", () => {
    render(
      <SubagentToolHandler
        message={{ id: "parent-run", role: "assistant", parts: [] } as any}
        status="ready"
        part={{
          type: "tool-create_agent",
          toolCallId: "tool-create-1",
          state: "output-available",
          input: { name: "Stored XSS validator", task: "Validate XSS" },
          output: {
            success: true,
            agent_id: "sa_xss",
            name: "Stored XSS validator",
            status: "queued",
          },
        }}
      />,
    );

    expect(
      screen.getByRole("group", {
        name: "Stored XSS validator started working",
      }),
    ).toBeInTheDocument();
  });

  it("keeps the same visual while an agent transitions from starting to started", () => {
    const startingPart = {
      type: "tool-create_agent",
      toolCallId: "tool-create-stable-visual",
      state: "input-available",
      input: { name: "Stored XSS validator", task: "Validate XSS" },
    };
    const message = {
      id: "parent-run",
      role: "assistant",
      parts: [],
    } as any;
    const { rerender } = render(
      <SubagentToolHandler
        message={message}
        status="streaming"
        part={startingPart}
      />,
    );
    const startingVisual = screen.getByTitle("Stored XSS validator").dataset
      .subagentVisual;
    expect(startingVisual).toBeDefined();

    rerender(
      <SubagentToolHandler
        message={message}
        status="ready"
        part={{
          ...startingPart,
          state: "output-available",
          output: {
            success: true,
            agent_id: "sa_xss",
            name: "Stored XSS validator",
            status: "queued",
          },
        }}
      />,
    );

    expect(
      screen.getByTitle("Stored XSS validator").dataset.subagentVisual,
    ).toBe(startingVisual);
  });

  it("keeps the same visual when a later tool call reports the agent finished", () => {
    const fullAgentId = "sa_1234567890abcdef1234567890abcdef";
    const agentHandle = "sa_12345678";
    const startPart = {
      type: "tool-delegate_task",
      toolCallId: "tool-delegate-1",
      state: "output-available",
      input: {
        name: "Independent login-bypass reproduction",
        task: "Reproduce the login bypass",
      },
      output: {
        success: true,
        agent_id: agentHandle,
        name: "Independent login-bypass reproduction",
        status: "queued",
      },
    };
    const waitPart = {
      type: "tool-wait_for_agents",
      toolCallId: "tool-wait-1",
      state: "output-available",
      input: { target_agent_ids: [agentHandle] },
      output: {
        success: true,
        wait_outcome: "agent_finished",
        agent_id: agentHandle,
        agent_name: "Independent login-bypass reproduction",
        result: { status: "completed" },
      },
    };
    const message = {
      id: "parent-run",
      role: "assistant",
      parts: [
        startPart,
        {
          type: "data-subagent-lifecycle",
          data: {
            subagent_id: fullAgentId,
            parent_message_id: "parent-run",
            parent_tool_call_id: "tool-delegate-1",
            agent_name: "Independent login-bypass reproduction",
            status: "running",
          },
        },
        waitPart,
        {
          type: "data-subagent-lifecycle",
          data: {
            subagent_id: fullAgentId,
            parent_message_id: "parent-run",
            parent_tool_call_id: "tool-wait-1",
            agent_name: "Independent login-bypass reproduction",
            status: "completed",
          },
        },
      ],
    } as any;

    render(
      <>
        <SubagentToolHandler
          message={message}
          status="ready"
          part={startPart}
        />
        <SubagentToolHandler message={message} status="ready" part={waitPart} />
      </>,
    );

    const chips = screen.getAllByTitle("Independent login-bypass reproduction");
    expect(chips).toHaveLength(2);
    expect(chips[1].dataset.subagentVisual).toBe(
      chips[0].dataset.subagentVisual,
    );
  });

  it("names and opens the exact agent when it is updated", () => {
    render(
      <SubagentToolHandler
        message={
          {
            id: "update-message",
            role: "assistant",
            parts: [
              {
                type: "data-subagent-lifecycle",
                data: {
                  subagent_id: "sa_xss",
                  parent_message_id: "create-message",
                  parent_tool_call_id: "tool-send-1",
                  agent_name: "Stored XSS validator",
                  status: "running",
                },
              },
            ],
          } as any
        }
        status="ready"
        part={{
          type: "tool-send_message_to_agent",
          toolCallId: "tool-send-1",
          state: "output-available",
          input: { target_agent_id: "sa_xss", message: "Use new evidence" },
          output: {
            success: true,
            target_agent_id: "sa_xss",
            target_agent_name: "Stored XSS validator",
          },
        }}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", {
        name: "Open Stored XSS validator in sidebar",
      }),
    );
    expect(
      screen.getByRole("group", { name: "Stored XSS validator updated" }),
    ).toBeInTheDocument();
    expect(openSidebar).toHaveBeenCalledWith({
      kind: "subagents",
      parentMessageId: "create-message",
      toolCallId: "tool-send-1",
      selectedSubagentId: "sa_xss",
    });
  });

  it("names the exact agent when waiting receives its completion", () => {
    render(
      <SubagentToolHandler
        message={
          {
            id: "wait-message",
            role: "assistant",
            parts: [
              {
                type: "data-subagent-lifecycle",
                data: {
                  subagent_id: "sa_xss",
                  parent_message_id: "create-message",
                  parent_tool_call_id: "tool-wait-1",
                  agent_name: "Stored XSS validator",
                  status: "completed",
                },
              },
            ],
          } as any
        }
        status="ready"
        part={{
          type: "tool-wait_for_agents",
          toolCallId: "tool-wait-1",
          state: "output-available",
          input: { reason: "Waiting for XSS validation" },
          output: {
            success: true,
            wait_outcome: "agent_finished",
            agent_id: "sa_xss",
            agent_name: "Stored XSS validator",
            result: { status: "completed", verdict: "confirmed" },
          },
        }}
      />,
    );

    expect(
      screen.getByRole("group", { name: "Stored XSS validator finished" }),
    ).toBeInTheDocument();
  });

  it("names the exact targeted subagent while waiting", () => {
    render(
      <SubagentToolHandler
        message={
          {
            id: "wait-message",
            role: "assistant",
            parts: [
              {
                type: "tool-create_agent",
                toolCallId: "tool-create-1",
                state: "output-available",
                output: {
                  success: true,
                  agent_id: "sa_idor",
                  name: "invoice-idor-handler-review",
                },
              },
            ],
          } as any
        }
        status="streaming"
        part={{
          type: "tool-wait_for_agents",
          toolCallId: "tool-wait-1",
          state: "input-available",
          input: { target_agent_ids: ["sa_idor"] },
        }}
      />,
    );

    expect(
      screen.getByText("Waiting for invoice-idor-handler-review"),
    ).toBeVisible();
  });

  it("uses singular wording for one unnamed target", () => {
    render(
      <SubagentToolHandler
        message={{ id: "wait-message", role: "assistant", parts: [] } as any}
        status="streaming"
        part={{
          type: "tool-wait_for_agents",
          toolCallId: "tool-wait-1",
          state: "input-available",
          input: { target_agent_ids: ["sa_unknown"] },
        }}
      />,
    );

    expect(screen.getByText("Waiting for subagent")).toBeVisible();
  });

  it("keeps plural wording for multiple or unspecified targets", () => {
    const { rerender } = render(
      <SubagentToolHandler
        message={{ id: "wait-message", role: "assistant", parts: [] } as any}
        status="streaming"
        part={{
          type: "tool-wait_for_agents",
          toolCallId: "tool-wait-1",
          state: "input-available",
          input: { target_agent_ids: ["sa_one", "sa_two"] },
        }}
      />,
    );

    expect(screen.getByText("Waiting for subagents")).toBeVisible();

    rerender(
      <SubagentToolHandler
        message={{ id: "wait-message", role: "assistant", parts: [] } as any}
        status="streaming"
        part={{
          type: "tool-wait_for_agents",
          toolCallId: "tool-wait-2",
          state: "input-available",
          input: {},
        }}
      />,
    );

    expect(screen.getByText("Waiting for subagents")).toBeVisible();
  });

  it("opens the run-level sidebar from list_agents", () => {
    render(
      <SubagentToolHandler
        message={{ id: "parent-run", role: "assistant", parts: [] } as any}
        status="ready"
        part={{
          type: "tool-list_agents",
          toolCallId: "tool-list-1",
          state: "output-available",
          input: {},
          output: {
            success: true,
            agents: [
              { agent_id: "sa_1", status: "completed" },
              { agent_id: "sa_2", status: "canceled" },
            ],
          },
        }}
      />,
    );

    expect(screen.getByText("2 total · 0 active")).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole("button", { name: "Open Subagents in sidebar" }),
    );
    expect(openSidebar).toHaveBeenCalledWith({
      kind: "subagents",
      parentMessageId: "parent-run",
      toolCallId: "tool-list-1",
    });
  });

  it("distinguishes active subagents from the durable total", () => {
    render(
      <SubagentToolHandler
        message={{ id: "parent-run", role: "assistant", parts: [] } as any}
        status="ready"
        part={{
          type: "tool-list_agents",
          toolCallId: "tool-list-active",
          state: "output-available",
          input: {},
          output: {
            success: true,
            agents: [
              { agent_id: "sa_done", status: "completed" },
              { agent_id: "sa_active", status: "running" },
            ],
          },
        }}
      />,
    );

    expect(screen.getByText("2 total · 1 active")).toBeInTheDocument();
  });

  it("names the exact child canceled by the parent", () => {
    render(
      <SubagentToolHandler
        message={{ id: "parent-run", role: "assistant", parts: [] } as any}
        status="ready"
        part={{
          type: "tool-cancel_agent",
          toolCallId: "tool-cancel-1",
          state: "output-available",
          input: { target_agent_id: "sa_mapper" },
          output: {
            success: true,
            target_agent_id: "sa_mapper",
            target_agent_name: "Authorization mapper",
            status: "canceled",
          },
        }}
      />,
    );

    expect(
      screen.getByRole("group", { name: "Authorization mapper canceled" }),
    ).toBeInTheDocument();
  });

  it("preserves the target handle when cancellation fails before name resolution", () => {
    render(
      <SubagentToolHandler
        message={{ id: "parent-run", role: "assistant", parts: [] } as any}
        status="ready"
        part={{
          type: "tool-cancel_agent",
          toolCallId: "tool-cancel-failed",
          state: "output-available",
          input: { target_agent_id: "sa_mapper" },
          output: {
            success: false,
            target_agent_id: "sa_mapper",
            error: "The target subagent was not found.",
          },
        }}
      />,
    );

    expect(
      screen.getByRole("group", { name: "sa_mapper cancel failed" }),
    ).toBeInTheDocument();
  });

  it("shows adjacent child starts as one row with distinct visual identities", () => {
    const parts = [
      {
        type: "tool-create_agent",
        toolCallId: "tool-create-vercel",
        state: "output-available",
        input: { name: "Collect vercel", task: "Collect Vercel evidence" },
        output: {
          success: true,
          agent_id: "sa_vercel",
          name: "Collect vercel",
          status: "queued",
        },
      },
      {
        type: "tool-create_agent",
        toolCallId: "tool-create-posthog",
        state: "output-available",
        input: { name: "Collect posthog", task: "Collect PostHog evidence" },
        output: {
          success: true,
          agent_id: "sa_posthog",
          name: "Collect posthog",
          status: "queued",
        },
      },
      {
        type: "tool-create_agent",
        toolCallId: "tool-create-trigger",
        state: "output-available",
        input: { name: "Collect trigger", task: "Collect Trigger evidence" },
        output: {
          success: true,
          agent_id: "sa_trigger",
          name: "Collect trigger",
          status: "queued",
        },
      },
    ];

    render(
      <SubagentToolGroup
        message={{ id: "parent-run", role: "assistant", parts } as any}
        parts={parts}
        status="ready"
      />,
    );

    expect(screen.getAllByText("started working")).toHaveLength(1);
    const buttons = [
      screen.getByRole("button", {
        name: "Open Collect vercel in sidebar",
      }),
      screen.getByRole("button", {
        name: "Open Collect posthog in sidebar",
      }),
      screen.getByRole("button", {
        name: "Open Collect trigger in sidebar",
      }),
    ];
    expect(
      new Set(buttons.map((button) => button.dataset.subagentVisual)).size,
    ).toBe(3);

    fireEvent.click(buttons[1]);
    expect(openSidebar).toHaveBeenCalledWith({
      kind: "subagents",
      parentMessageId: "parent-run",
      toolCallId: "tool-create-posthog",
      selectedSubagentId: "sa_posthog",
    });
  });

  it("renders more children than the unique visual palette without hanging", () => {
    const parts = Array.from({ length: 7 }, (_, index) => ({
      type: "tool-create_agent",
      toolCallId: `tool-create-${index}`,
      state: "output-available",
      input: { name: `Validator ${index + 1}`, task: "Validate candidate" },
      output: {
        success: true,
        agent_id: `sa_${index}`,
        name: `Validator ${index + 1}`,
        status: "queued",
      },
    }));

    render(
      <SubagentToolGroup
        message={{ id: "parent-run", role: "assistant", parts } as any}
        parts={parts}
        status="ready"
      />,
    );

    expect(
      screen.getAllByRole("button", { name: /Open Validator \d in sidebar/ }),
    ).toHaveLength(7);
    expect(screen.getAllByText("started working")).toHaveLength(1);
  });

  it("opens completed delegation without model-visible runtime identifiers", () => {
    render(
      <SubagentToolHandler
        message={
          {
            id: "parent-run",
            role: "assistant",
            parts: [],
          } as any
        }
        status="ready"
        part={{
          type: "tool-delegate_task",
          toolCallId: "tool-delegate-1",
          state: "output-available",
          input: {
            profile_input: { candidate: { title: "Stored XSS" } },
          },
          output: { status: "completed", verdict: "confirmed" },
        }}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Open Stored XSS in sidebar" }),
    );
    expect(openSidebar).toHaveBeenCalledWith({
      kind: "subagents",
      parentMessageId: "parent-run",
      toolCallId: "tool-delegate-1",
    });
  });

  it("does not open a failed delegation that never created a child", () => {
    render(
      <SubagentToolHandler
        message={
          {
            id: "parent-run",
            role: "assistant",
            parts: [],
          } as any
        }
        status="ready"
        part={{
          type: "tool-delegate_task",
          toolCallId: "tool-delegate-1",
          state: "output-available",
          input: {
            profile_input: { candidate: { title: "Stored XSS" } },
          },
          output: { status: "failed" },
        }}
      />,
    );

    expect(
      screen.queryByRole("button", { name: "Open Stored XSS in sidebar" }),
    ).not.toBeInTheDocument();
  });

  it("keeps a failed child inspectable through UI-only lifecycle linkage", () => {
    render(
      <SubagentToolHandler
        message={
          {
            id: "parent-run",
            role: "assistant",
            parts: [
              {
                type: "data-subagent-lifecycle",
                data: {
                  subagent_id: "sa_internal",
                  parent_tool_call_id: "tool-delegate-1",
                },
              },
            ],
          } as any
        }
        status="ready"
        part={{
          type: "tool-delegate_task",
          toolCallId: "tool-delegate-1",
          state: "output-available",
          input: {
            profile_input: { candidate: { title: "Stored XSS" } },
          },
          output: { status: "failed" },
        }}
      />,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Open Stored XSS in sidebar" }),
    );
    expect(openSidebar).toHaveBeenCalledWith({
      kind: "subagents",
      parentMessageId: "parent-run",
      toolCallId: "tool-delegate-1",
    });
  });
});
