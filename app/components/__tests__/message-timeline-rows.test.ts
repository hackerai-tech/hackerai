import {
  createStableChatTimelineRowsState,
  deriveChatTimelineRows,
  findActiveTimelineAnchorMessageId,
  findLatestTimelineAnchorMessageId,
  findMessageTimelineAnchorIndex,
  stabilizeChatTimelineRows,
  type AgentActivityTimelineRow,
  type AgentToolGroupTimelineRow,
  type ChatTimelineRow,
  type MessageTimelineRow,
} from "../message-timeline-rows";
import { splitWorkedForParts } from "../worked-for-parts";
import type { ChatMessage } from "@/types";

const agentMessage = (
  parts: ChatMessage["parts"],
  metadata: Record<string, unknown> = {},
) =>
  ({
    id: "assistant-1",
    role: "assistant",
    parts,
    metadata: {
      mode: "agent",
      generationTimeMs: 10_000,
      ...metadata,
    },
  }) as unknown as ChatMessage;

describe("deriveChatTimelineRows", () => {
  it("attributes only the saved Agent reply directly after a scheduled request", () => {
    const user = {
      role: "user",
      id: "schedule-abc123-1234567890000",
      parts: [{ type: "text", text: "Scheduled task: report" }],
    } as ChatMessage;
    const answer = {
      ...agentMessage([{ type: "text", text: "Done" }]),
      id: "run_123456789012345678901234",
    };
    const scheduledRows = (messages: ChatMessage[]) =>
      deriveChatTimelineRows({
        messages,
        status: "ready",
        lastAssistantMessageIndex: messages.length - 1,
        expandedAgentMessageIds: new Set(),
      }).flatMap((row) =>
        row.kind === "message" && row.scheduledResultRunId
          ? [row.scheduledResultRunId]
          : [],
      );
    expect(
      scheduledRows([
        user,
        answer,
        { ...user, id: "ordinary" },
        { ...answer, id: "run_223456789012345678901234" },
      ]),
    ).toEqual([answer.id]);
    expect(
      scheduledRows([user, { ...answer, metadata: { mode: "agent" } }]),
    ).toEqual([]);
    expect(scheduledRows([user, { ...answer, id: "private-data" }])).toEqual(
      [],
    );
    expect(scheduledRows([user, { ...answer, parts: [] }])).toEqual([]);
    expect(
      scheduledRows([
        user,
        { ...answer, metadata: { ...answer.metadata, userStopped: true } },
      ]),
    ).toEqual([]);
  });

  it("tracks a tool-using result when the preceding request is restored", () => {
    const answer = {
      ...agentMessage([
        {
          type: "tool-shell",
          toolCallId: "tool-1",
          input: { command: "pwd" },
          state: "output-available",
        },
        { type: "text", text: "Done" },
      ] as ChatMessage["parts"]),
      id: "run_123456789012345678901234",
    };
    const derive = (id: string) =>
      deriveChatTimelineRows({
        messages: [
          {
            id,
            role: "user",
            parts: [{ type: "text", text: "Report" }],
          } as ChatMessage,
          answer,
        ],
        status: "ready",
        lastAssistantMessageIndex: 1,
        expandedAgentMessageIds: new Set(),
      });
    const initial = stabilizeChatTimelineRows(
      derive("ordinary"),
      createStableChatTimelineRowsState(),
    );
    const restored = stabilizeChatTimelineRows(
      derive("schedule-abc123-1234567890000"),
      initial,
    );
    expect(restored.result.at(-1)).toMatchObject({
      kind: "message",
      workPresentation: "timeline-shell",
      scheduledResultRunId: answer.id,
    });
  });

  it("keeps hidden auto-continue prompts from replacing the visible turn anchor", () => {
    const messages = [
      {
        id: "user-1",
        role: "user",
        parts: [{ type: "text", text: "Question" }],
      },
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "Partial answer" }],
      },
      {
        id: "auto-continue-1",
        role: "user",
        parts: [{ type: "text", text: "Continue" }],
        metadata: { isAutoContinue: true },
      },
    ] as ChatMessage[];

    expect(findLatestTimelineAnchorMessageId(messages)).toBe("user-1");
    expect(findLatestTimelineAnchorMessageId([])).toBeNull();
  });

  it("anchors only while the latest response is active", () => {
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

    expect(findActiveTimelineAnchorMessageId(messages, "submitted")).toBe(
      "user-1",
    );
    expect(findActiveTimelineAnchorMessageId(messages, "streaming")).toBe(
      "user-1",
    );
    expect(findActiveTimelineAnchorMessageId(messages, "ready")).toBeNull();
    expect(findActiveTimelineAnchorMessageId(messages, "error")).toBeNull();
  });

  it("finds the sent message row used to anchor a new turn", () => {
    const userMessage = {
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Question" }],
    } as ChatMessage;
    const assistantMessage = agentMessage([
      {
        type: "tool-shell",
        toolCallId: "tool-1",
        input: { command: "pwd" },
        state: "output-available",
      },
      { type: "text", text: "Answer" },
    ] as ChatMessage["parts"]);
    const rows = deriveChatTimelineRows({
      messages: [userMessage, assistantMessage],
      status: "streaming",
      lastAssistantMessageIndex: 1,
      expandedAgentMessageIds: new Set(),
    });

    expect(findMessageTimelineAnchorIndex(rows, userMessage.id)).toBe(0);
    expect(findMessageTimelineAnchorIndex(rows, "missing")).toBeUndefined();
    expect(findMessageTimelineAnchorIndex(rows, null)).toBeUndefined();
  });

  it("omits the pending empty Agent row until visible work arrives", () => {
    const userMessage = {
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "Question" }],
    } as ChatMessage;
    const emptyAssistantMessage = agentMessage([]);

    const pendingStatuses = ["submitted", "streaming"] as const;
    const pendingRowsByStatus = pendingStatuses.map((status) =>
      deriveChatTimelineRows({
        messages: [userMessage, emptyAssistantMessage],
        status,
        lastAssistantMessageIndex: 1,
        expandedAgentMessageIds: new Set(),
      }),
    );
    const activeRows = deriveChatTimelineRows({
      messages: [
        userMessage,
        {
          ...emptyAssistantMessage,
          parts: [{ type: "reasoning", text: "Starting" }],
        } as ChatMessage,
      ],
      status: "streaming",
      lastAssistantMessageIndex: 1,
      expandedAgentMessageIds: new Set(),
    });

    for (const pendingRows of pendingRowsByStatus) {
      expect(pendingRows.map((row) => row.id)).toEqual([
        `message:${userMessage.id}`,
      ]);
    }
    expect(activeRows.map((row) => row.kind)).toEqual([
      "message",
      "agent-work-header",
      "agent-activity",
      "message",
    ]);
  });

  it("creates independently virtualizable rows for every live step", () => {
    const tools = Array.from({ length: 100 }, (_, index) => [
      { type: "step-start" },
      {
        type: "tool-shell",
        toolCallId: `tool-${index}`,
        input: { command: `command ${index}` },
        state: "output-available",
      },
    ]).flat();
    const message = agentMessage(
      [
        ...tools,
        { type: "text", text: "final answer" },
      ] as ChatMessage["parts"],
      { generationStartedAt: Date.now() },
    );

    const rows = deriveChatTimelineRows({
      messages: [message],
      status: "streaming",
      lastAssistantMessageIndex: 0,
      expandedAgentMessageIds: new Set(),
    });

    expect(rows).toHaveLength(102);
    expect(rows[0]).toMatchObject({
      kind: "agent-work-header",
      expanded: true,
      isTiming: true,
    });
    expect(rows.filter((row) => row.kind === "agent-tool-group")).toHaveLength(
      100,
    );
    expect(rows.at(-1)).toMatchObject({
      kind: "message",
      workPresentation: "timeline-shell",
    });
  });

  it("keeps a large parallel live step in one stable row without dropping tools", () => {
    const tools = Array.from({ length: 100 }, (_, index) => ({
      type: "tool-shell",
      toolCallId: `tool-${index}`,
      input: { command: `command ${index}` },
      state: "output-available",
    }));
    const message = agentMessage(
      [
        { type: "step-start" },
        ...tools,
        { type: "text", text: "final answer" },
      ] as ChatMessage["parts"],
      { generationStartedAt: Date.now() },
    );

    const rows = deriveChatTimelineRows({
      messages: [message],
      status: "streaming",
      lastAssistantMessageIndex: 0,
      expandedAgentMessageIds: new Set(),
    });

    expect(rows).toHaveLength(3);
    expect(rows[1]).toMatchObject({
      kind: "agent-tool-group",
      id: `work:${message.id}:tool-group:0:tool:tool-0`,
      settled: false,
    });
    expect(
      rows[1]?.kind === "agent-tool-group" && rows[1].activities,
    ).toHaveLength(100);
    expect(rows.at(-1)).toMatchObject({
      kind: "message",
      workPresentation: "timeline-shell",
    });
  });

  it("keeps a live multi-tool step in one stable row as tools stream in", () => {
    const stepStart = { type: "step-start" };
    const read = (toolCallId: string, state: string) => ({
      type: "tool-read_file",
      toolCallId,
      input: { path: `${toolCallId}.ts` },
      state,
    });
    const derive = (parts: unknown[]) =>
      deriveChatTimelineRows({
        messages: [
          agentMessage(parts as ChatMessage["parts"], {
            generationStartedAt: Date.now(),
          }),
        ],
        status: "streaming",
        lastAssistantMessageIndex: 0,
        expandedAgentMessageIds: new Set(),
      });

    const firstToolRows = derive([
      stepStart,
      read("read-1", "input-streaming"),
    ]);
    const fourToolRows = derive([
      stepStart,
      read("read-1", "output-available"),
      read("read-2", "output-available"),
      read("read-3", "output-available"),
      read("read-4", "input-available"),
    ]);
    const settledRows = derive([
      stepStart,
      read("read-1", "output-available"),
      read("read-2", "output-available"),
      read("read-3", "output-available"),
      read("read-4", "output-available"),
      stepStart,
      { type: "reasoning", text: "Now I understand the code" },
    ]);
    const expectedId = "work:assistant-1:tool-group:0:tool:read-1";

    expect(firstToolRows.map((row) => row.kind)).toEqual([
      "agent-work-header",
      "agent-tool-group",
      "message",
    ]);
    expect(firstToolRows[1]).toMatchObject({
      id: expectedId,
      settled: false,
      activities: [expect.objectContaining({ id: "tool:read-1" })],
    });
    expect(fourToolRows[1]).toMatchObject({ id: expectedId, settled: false });
    expect(
      fourToolRows[1].kind === "agent-tool-group" && fourToolRows[1].activities,
    ).toHaveLength(4);
    expect(settledRows.map((row) => row.kind)).toEqual([
      "agent-work-header",
      "agent-tool-group",
      "agent-activity",
      "message",
    ]);
    expect(settledRows[1]).toMatchObject({
      id: expectedId,
      restored: false,
      settled: true,
      summary: "Read files",
    });
  });

  it("projects adjacent successful child starts as one lifecycle row", () => {
    const message = agentMessage([
      {
        type: "tool-create_agent",
        toolCallId: "create-1",
        state: "output-available",
        output: { success: true, agent_id: "sa_1", name: "Validator one" },
      },
      {
        type: "tool-create_agent",
        toolCallId: "create-2",
        state: "output-available",
        output: { success: true, agent_id: "sa_2", name: "Validator two" },
      },
      {
        type: "tool-create_agent",
        toolCallId: "create-3",
        state: "output-available",
        output: { success: true, agent_id: "sa_3", name: "Validator three" },
      },
      { type: "text", text: "final answer" },
    ] as ChatMessage["parts"]);

    const rows = deriveChatTimelineRows({
      messages: [message],
      status: "streaming",
      lastAssistantMessageIndex: 0,
      expandedAgentMessageIds: new Set(),
    });
    const activityRows = rows.filter(
      (row): row is AgentActivityTimelineRow => row.kind === "agent-activity",
    );

    expect(activityRows).toHaveLength(1);
    expect(activityRows[0].groupedParts).toHaveLength(3);
    expect(activityRows[0].groupedParts?.map(({ part }) => part)).toEqual(
      message.parts.slice(0, 3),
    );
  });

  it("keeps settled activity collapsed until the user expands it", () => {
    const message = agentMessage([
      {
        type: "tool-shell",
        toolCallId: "tool-1",
        input: { command: "pwd" },
        state: "output-available",
      },
      { type: "text", text: "final answer" },
    ] as ChatMessage["parts"]);

    const collapsedRows = deriveChatTimelineRows({
      messages: [message],
      status: "ready",
      lastAssistantMessageIndex: 0,
      expandedAgentMessageIds: new Set(),
    });
    const expandedRows = deriveChatTimelineRows({
      messages: [message],
      status: "ready",
      lastAssistantMessageIndex: 0,
      expandedAgentMessageIds: new Set([message.id]),
    });

    expect(collapsedRows.map((row) => row.kind)).toEqual([
      "agent-work-header",
      "message",
    ]);
    expect(expandedRows.map((row) => row.kind)).toEqual([
      "agent-work-header",
      "agent-tool-group",
      "message",
    ]);
  });

  it("keeps a read steer visible when settled work collapses", () => {
    const message = agentMessage([
      {
        type: "tool-shell",
        toolCallId: "tool-1",
        input: { command: "sleep 30" },
        state: "output-available",
      },
      { type: "data-agent-steer", data: { id: "steer-1", text: "Skip it" } },
      { type: "text", text: "final answer" },
    ] as ChatMessage["parts"]);

    const rows = deriveChatTimelineRows({
      messages: [message],
      status: "ready",
      lastAssistantMessageIndex: 0,
      expandedAgentMessageIds: new Set(),
    });

    expect(rows.map((row) => row.kind)).toEqual([
      "agent-work-header",
      "agent-activity",
      "message",
    ]);
    expect((rows[1] as AgentActivityTimelineRow).part).toMatchObject({
      type: "data-agent-steer",
      data: { text: "Skip it" },
    });
  });

  it("shows a steer-only finished run without an empty Worked for header", () => {
    const message = agentMessage([
      { type: "data-agent-steer", data: { id: "steer-1", text: "Skip it" } },
      { type: "text", text: "final answer" },
    ] as ChatMessage["parts"]);
    const rows = (status: "ready" | "streaming") =>
      deriveChatTimelineRows({
        messages: [message],
        status,
        lastAssistantMessageIndex: 0,
        expandedAgentMessageIds: new Set(),
      }).map((row) => row.kind);

    expect(rows("ready")).toEqual(["agent-activity", "message"]);
    // Also when the run finished without answer text, e.g. after a stop.
    expect(
      deriveChatTimelineRows({
        messages: [agentMessage([message.parts[0]])],
        status: "ready",
        lastAssistantMessageIndex: 0,
        expandedAgentMessageIds: new Set(),
      }).map((row) => row.kind),
    ).toEqual(["agent-activity", "message"]);
    // A live run keeps its Working for timer.
    expect(rows("streaming")).toEqual([
      "agent-work-header",
      "agent-activity",
      "message",
    ]);
  });

  it("settles a completed prior tool step into its summary group", () => {
    const message = agentMessage([
      { type: "step-start" },
      {
        type: "tool-read_file",
        toolCallId: "read-1",
        input: { path: "one.ts" },
        output: "contents",
        state: "output-available",
      },
      {
        type: "tool-shell",
        toolCallId: "shell-1",
        input: { command: "pwd" },
        output: "done",
        state: "output-available",
      },
      { type: "step-start" },
      { type: "reasoning", text: "Starting the next step" },
    ] as ChatMessage["parts"]);

    const rows = deriveChatTimelineRows({
      messages: [message],
      status: "streaming",
      lastAssistantMessageIndex: 0,
      expandedAgentMessageIds: new Set(),
    });
    const group = rows.find(
      (row): row is AgentToolGroupTimelineRow =>
        row.kind === "agent-tool-group",
    );

    expect(rows.map((row) => row.kind)).toEqual([
      "agent-work-header",
      "agent-tool-group",
      "agent-activity",
      "message",
    ]);
    expect(group).toMatchObject({
      restored: false,
      settled: true,
      summary: "Read a file, ran a command",
    });
    expect(group?.activities).toHaveLength(2);
  });

  it("flags tool groups of restored Agent messages", () => {
    const message = agentMessage([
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
      { type: "reasoning", text: "Next step" },
    ] as ChatMessage["parts"]);
    const deriveGroup = (restoredAgentMessageIds = new Set<string>()) =>
      deriveChatTimelineRows({
        messages: [message],
        status: "streaming",
        lastAssistantMessageIndex: 0,
        expandedAgentMessageIds: new Set(),
        restoredAgentMessageIds,
      }).find((row) => row.kind === "agent-tool-group");

    expect(deriveGroup()).toMatchObject({ restored: false, settled: true });
    expect(deriveGroup(new Set([message.id]))).toMatchObject({
      restored: true,
      settled: true,
    });
  });

  it("groups a settled run containing a failed tool", () => {
    const message = agentMessage([
      {
        type: "tool-read_file",
        toolCallId: "read-1",
        state: "output-available",
      },
      {
        type: "tool-shell",
        toolCallId: "shell-1",
        state: "output-error",
        errorText: "command failed",
      },
    ] as ChatMessage["parts"]);

    const rows = deriveChatTimelineRows({
      messages: [message],
      status: "ready",
      lastAssistantMessageIndex: 0,
      expandedAgentMessageIds: new Set(),
    });

    expect(rows.map((row) => row.kind)).toEqual([
      "agent-work-header",
      "agent-tool-group",
      "message",
    ]);
    expect(rows.find((row) => row.kind === "agent-tool-group")).toMatchObject({
      summary: "Read a file, ran a command",
      activities: expect.arrayContaining([
        expect.objectContaining({ id: "tool:shell-1" }),
      ]),
    });
  });

  it("keeps reasoning-only activity reachable from the settled header", () => {
    const message = agentMessage([
      { type: "reasoning", text: "analysis" },
      { type: "text", text: "final answer" },
    ] as ChatMessage["parts"]);

    const collapsedRows = deriveChatTimelineRows({
      messages: [message],
      status: "ready",
      lastAssistantMessageIndex: 0,
      expandedAgentMessageIds: new Set(),
    });
    const expandedRows = deriveChatTimelineRows({
      messages: [message],
      status: "ready",
      lastAssistantMessageIndex: 0,
      expandedAgentMessageIds: new Set([message.id]),
    });

    expect(collapsedRows[0]).toMatchObject({
      kind: "agent-work-header",
      canToggle: true,
      expanded: false,
    });
    expect(expandedRows.map((row) => row.kind)).toEqual([
      "agent-work-header",
      "agent-activity",
      "message",
    ]);
  });

  it("merges tool lifecycle snapshots and terminal chunks into their logical row", () => {
    const message = agentMessage([
      {
        type: "tool-shell",
        toolCallId: "tool-1",
        input: { command: "long command" },
        state: "input-available",
      },
      {
        type: "data-terminal",
        data: { toolCallId: "tool-1", terminal: "first " },
      },
      {
        type: "data-terminal",
        data: { toolCallId: "tool-1", terminal: "second" },
      },
      {
        type: "tool-shell",
        toolCallId: "tool-1",
        input: { command: "long command" },
        output: "done",
        state: "output-available",
      },
    ] as ChatMessage["parts"]);

    const rows = deriveChatTimelineRows({
      messages: [message],
      status: "ready",
      lastAssistantMessageIndex: 0,
      expandedAgentMessageIds: new Set(),
    });
    const toolRows = rows.filter(
      (row): row is AgentToolGroupTimelineRow =>
        row.kind === "agent-tool-group",
    );

    expect(toolRows).toHaveLength(1);
    expect(toolRows[0].activities).toHaveLength(1);
    expect(toolRows[0].activities[0].part).toMatchObject({
      toolCallId: "tool-1",
      output: "done",
      state: "output-available",
    });
    expect(toolRows[0].terminalChunksByToolCallId.get("tool-1")).toEqual([
      "first ",
      "second",
    ]);
  });

  it("projects a contiguous reasoning stream as one logical activity", () => {
    const message = agentMessage([
      { type: "reasoning", text: "first" },
      { type: "reasoning", text: "second" },
      {
        type: "tool-shell",
        toolCallId: "tool-1",
        input: { command: "pwd" },
        state: "output-available",
      },
    ] as ChatMessage["parts"]);

    const rows = deriveChatTimelineRows({
      messages: [message],
      status: "ready",
      lastAssistantMessageIndex: 0,
      expandedAgentMessageIds: new Set(),
    });

    expect(rows.filter((row) => row.kind === "agent-activity")).toHaveLength(1);
    expect(rows.filter((row) => row.kind === "agent-tool-group")).toHaveLength(
      1,
    );
  });

  it("reuses every row when derivation produces equivalent data", () => {
    const message = agentMessage([
      {
        type: "tool-shell",
        toolCallId: "tool-1",
        input: { command: "pwd" },
        state: "output-available",
      },
    ] as ChatMessage["parts"]);
    const options = {
      messages: [message],
      status: "ready" as const,
      lastAssistantMessageIndex: 0,
      expandedAgentMessageIds: new Set<string>(),
    };

    const first = stabilizeChatTimelineRows(
      deriveChatTimelineRows(options),
      createStableChatTimelineRowsState(),
    );
    const second = stabilizeChatTimelineRows(
      deriveChatTimelineRows(options),
      first,
    );

    expect(second).toBe(first);
    expect(second.result).toBe(first.result);
  });

  it("stabilizes an unchanged completed tool group", () => {
    const message = agentMessage([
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
    ] as ChatMessage["parts"]);
    const derive = (nextMessage: ChatMessage) =>
      deriveChatTimelineRows({
        messages: [nextMessage],
        status: "ready",
        lastAssistantMessageIndex: 0,
        expandedAgentMessageIds: new Set(),
      });

    const first = stabilizeChatTimelineRows(
      derive(message),
      createStableChatTimelineRowsState(),
    );
    const second = stabilizeChatTimelineRows(derive(message), first);
    const firstGroup = first.result.find(
      (row) => row.kind === "agent-tool-group",
    );
    const secondGroup = second.result.find(
      (row) => row.kind === "agent-tool-group",
    );

    expect(firstGroup).toBeDefined();
    expect(secondGroup).toBe(firstGroup);
  });

  it("replaces a stabilized tool group when an activity changes", () => {
    const message = agentMessage([
      {
        type: "tool-read_file",
        toolCallId: "read-1",
        output: "first",
        state: "output-available",
      },
      {
        type: "tool-shell",
        toolCallId: "shell-1",
        state: "output-available",
      },
    ] as ChatMessage["parts"]);
    const changedMessage = {
      ...message,
      parts: message.parts.map((part) =>
        (part as { toolCallId?: string }).toolCallId === "read-1"
          ? { ...part, output: "changed" }
          : part,
      ),
    } as ChatMessage;
    const derive = (nextMessage: ChatMessage) =>
      deriveChatTimelineRows({
        messages: [nextMessage],
        status: "ready",
        lastAssistantMessageIndex: 0,
        expandedAgentMessageIds: new Set(),
      });

    const first = stabilizeChatTimelineRows(
      derive(message),
      createStableChatTimelineRowsState(),
    );
    const second = stabilizeChatTimelineRows(derive(changedMessage), first);

    expect(
      second.result.find((row) => row.kind === "agent-tool-group"),
    ).not.toBe(first.result.find((row) => row.kind === "agent-tool-group"));
  });

  it("preserves settled work rows and header identity while later parts stream on the active message", () => {
    const settledReasoning = {
      type: "reasoning",
      text: "Checked endpoints",
      state: "done",
    };
    const settledRead = {
      type: "tool-read_file",
      toolCallId: "read-1",
      output: "contents",
      state: "output-available",
    };
    const settledShell = {
      type: "tool-run_terminal_cmd",
      toolCallId: "shell-1",
      input: { command: "id" },
      output: { result: { stdout: "uid=0\n", exitCode: 0 } },
      state: "output-available",
    };
    const liveShell = {
      type: "tool-run_terminal_cmd",
      toolCallId: "shell-live",
      input: { command: "nmap target" },
      state: "input-available",
    };
    const baseParts = [
      { type: "step-start" },
      settledReasoning,
      settledRead,
      settledShell,
      {
        type: "data-terminal",
        data: { toolCallId: "shell-1", terminal: "uid=0\n" },
      },
      { type: "step-start" },
      liveShell,
    ];
    const deriveStreaming = (parts: unknown[]) =>
      deriveChatTimelineRows({
        // Match @ai-sdk/react's snapshot cloning (`parts.map(part => ({ ...part }))`).
        messages: [
          agentMessage(
            parts.map((part) => ({
              ...(part as Record<string, unknown>),
            })) as ChatMessage["parts"],
          ),
        ],
        status: "streaming",
        lastAssistantMessageIndex: 0,
        expandedAgentMessageIds: new Set(),
      });

    const first = stabilizeChatTimelineRows(
      deriveStreaming(baseParts),
      createStableChatTimelineRowsState(),
    );
    const second = stabilizeChatTimelineRows(
      deriveStreaming([
        ...baseParts,
        {
          type: "data-terminal",
          data: { toolCallId: "shell-live", terminal: "open 443/tcp\n" },
        },
      ]),
      first,
    );

    const byId = (state: typeof first) =>
      new Map(state.result.map((row) => [row.id, row]));
    const firstById = byId(first);
    const secondById = byId(second);

    const headerId = "work-header:assistant-1";
    const firstHeader = firstById.get(headerId);
    const settledGroup = first.result.find(
      (row) => row.kind === "agent-tool-group",
    )!;
    const settledReasoningRow = first.result.find(
      (row) =>
        row.kind === "agent-activity" &&
        row.part.type === "reasoning" &&
        row.partIndex === 1,
    )!;
    const liveShellRow = first.result.find(
      (row) =>
        (row.kind === "agent-activity" &&
          (row.part as { toolCallId?: string }).toolCallId === "shell-live") ||
        (row.kind === "agent-tool-group" &&
          row.activities.some(
            (activity) =>
              (activity.part as { toolCallId?: string }).toolCallId ===
              "shell-live",
          )),
    )!;

    // Header, settled reasoning, and settled tool group keep object identity across cloned SDK snapshots.
    expect(firstHeader).toBeDefined();
    expect(settledGroup).toBeDefined();
    expect(settledReasoningRow).toBeDefined();
    expect(liveShellRow).toBeDefined();
    expect(secondById.get(headerId)).toBe(firstHeader);
    expect(secondById.get(settledGroup.id)).toBe(settledGroup);
    expect(secondById.get(settledReasoningRow.id)).toBe(settledReasoningRow);
    // Live tool receiving new terminal chunks invalidates as expected.
    expect(secondById.get(liveShellRow.id)).not.toBe(liveShellRow);

    // Adding a newer reasoning block invalidates the earlier reasoning row so it can collapse.
    const third = stabilizeChatTimelineRows(
      deriveStreaming([
        ...baseParts,
        {
          type: "data-terminal",
          data: { toolCallId: "shell-live", terminal: "open 443/tcp\n" },
        },
        { type: "reasoning", text: "New reasoning block", state: "streaming" },
      ]),
      second,
    );
    expect(byId(third).get(settledReasoningRow.id)).not.toBe(
      settledReasoningRow,
    );
    expect(byId(third).get(settledGroup.id)).toBe(settledGroup);
  });

  it("invalidates live first-chunk pushMessage rows mutated in place before replaceMessage snapshots", () => {
    const liveReasoningPart: Record<string, unknown> = {
      type: "reasoning",
      text: "Initial",
      state: "streaming",
    };
    const liveToolPart: Record<string, unknown> = {
      type: "tool-web_search",
      toolCallId: "search-1",
      state: "input-available",
      input: { query: "hackerai" },
    };
    const liveMessage = agentMessage([
      { type: "step-start" },
      liveReasoningPart,
      liveToolPart,
    ] as unknown as ChatMessage["parts"]);

    const findRowForToolCall = (rows: ChatTimelineRow[], toolCallId: string) =>
      rows.find(
        (row) =>
          (row.kind === "agent-activity" &&
            (row.part as { toolCallId?: string }).toolCallId === toolCallId) ||
          (row.kind === "agent-tool-group" &&
            row.activities.some(
              (activity) =>
                (activity.part as { toolCallId?: string }).toolCallId ===
                toolCallId,
            )),
      );

    const deriveFor = (message: ChatMessage) =>
      deriveChatTimelineRows({
        messages: [message],
        status: "streaming",
        lastAssistantMessageIndex: 0,
        expandedAgentMessageIds: new Set([message.id]),
      });

    const first = stabilizeChatTimelineRows(
      deriveFor(liveMessage),
      createStableChatTimelineRowsState(),
    );
    const firstReasoning = first.result.find(
      (row) => row.kind === "agent-activity" && row.part.type === "reasoning",
    )!;
    const firstTool = findRowForToolCall(first.result, "search-1")!;
    expect(firstReasoning).toBeDefined();
    expect(firstTool).toBeDefined();

    // Mutate the live objects in place just like processUIMessageStream does after pushMessage().
    liveReasoningPart.text = "Initial + streamed delta";
    liveToolPart.state = "output-available";
    liveToolPart.output = { results: ["ok"] };

    // 1) Unthrottled re-render with the same liveMessage object reference must invalidate.
    const sameRefUpdate = stabilizeChatTimelineRows(
      deriveFor(liveMessage),
      first,
    );
    expect(sameRefUpdate.byId.get(firstReasoning.id)).not.toBe(firstReasoning);
    expect(sameRefUpdate.byId.get(firstTool.id)).not.toBe(firstTool);

    // 2) Mutate again and shallow-clone like replaceMessage() snapshot — must also invalidate.
    liveReasoningPart.text = "Initial + streamed delta + done";
    liveReasoningPart.state = "done";
    const clonedSnapshot = {
      ...liveMessage,
      parts: liveMessage.parts.map((part) => ({
        ...(part as Record<string, unknown>),
      })),
    } as unknown as ChatMessage;
    const prevReasoning = sameRefUpdate.byId.get(firstReasoning.id)!;
    const prevTool = sameRefUpdate.byId.get(firstTool.id)!;

    const snapshotUpdate = stabilizeChatTimelineRows(
      deriveFor(clonedSnapshot),
      sameRefUpdate,
    );
    expect(snapshotUpdate.byId.get(firstReasoning.id)).not.toBe(prevReasoning);
    // Unchanged tool row in the cloned snapshot still reuses identity.
    expect(snapshotUpdate.byId.get(firstTool.id)).toBe(prevTool);
  });

  it("invalidates continue_agent and exact data-agent-auto-review rows on streaming updates", () => {
    const derive = (parts: unknown[]) =>
      deriveChatTimelineRows({
        messages: [
          agentMessage(
            parts.map((part) => ({
              ...(part as Record<string, unknown>),
            })) as ChatMessage["parts"],
          ),
        ],
        status: "streaming",
        lastAssistantMessageIndex: 0,
        expandedAgentMessageIds: new Set(["assistant-1"]),
      });

    const findRowForToolCall = (rows: ChatTimelineRow[], toolCallId: string) =>
      rows.find(
        (row) =>
          (row.kind === "agent-activity" &&
            (row.part as { toolCallId?: string }).toolCallId === toolCallId) ||
          (row.kind === "agent-tool-group" &&
            row.activities.some(
              (activity) =>
                (activity.part as { toolCallId?: string }).toolCallId ===
                toolCallId,
            )),
      );

    const baseParts = [
      { type: "step-start" },
      {
        type: "tool-continue_agent",
        toolCallId: "cont-1",
        state: "input-available",
        input: { subagent_id: "sub-1" },
      },
      { type: "reasoning", text: "Check shell next", state: "done" },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "shell-review-1",
        state: "output-available",
        input: { command: "id" },
        output: { result: { output: "uid=0" } },
      },
    ];

    const first = stabilizeChatTimelineRows(
      derive(baseParts),
      createStableChatTimelineRowsState(),
    );
    const continueRow = findRowForToolCall(first.result, "cont-1")!;
    const shellRow = findRowForToolCall(first.result, "shell-review-1")!;
    expect(continueRow).toBeDefined();
    expect(shellRow).toBeDefined();

    const second = stabilizeChatTimelineRows(
      derive([
        ...baseParts,
        {
          type: "data-subagent-lifecycle",
          data: { parent_tool_call_id: "cont-1", agent_name: "Recon" },
        },
        {
          type: "data-agent-auto-review",
          data: { toolCallId: "shell-review-1", decision: "approve" },
        },
      ]),
      first,
    );

    expect(second.byId.get(continueRow.id)).not.toBe(continueRow);
    expect(second.byId.get(shellRow.id)).not.toBe(shellRow);
  });

  describe("generated file cards across a recovered Agent response", () => {
    const fileA = {
      fileId: "file-a",
      name: "report.md",
      mediaType: "text/markdown",
    };
    const sameNameOtherId = {
      fileId: "file-b",
      name: "report.md",
      mediaType: "text/markdown",
    };
    const userTurn = (id: string, extra: Record<string, unknown> = {}) =>
      ({
        id,
        role: "user",
        parts: [{ type: "text", text: "Write a report" }],
        ...extra,
      }) as unknown as ChatMessage;
    const agentReply = (
      id: string,
      fileDetails: unknown[],
      parts: unknown[] = [{ type: "text", text: "Saved the report" }],
    ) =>
      ({
        ...agentMessage(parts as ChatMessage["parts"]),
        id,
        fileDetails,
      }) as unknown as ChatMessage;
    const messageRowFor = (rows: ChatTimelineRow[], id: string) =>
      rows.find(
        (row): row is MessageTimelineRow =>
          row.kind === "message" && row.message.id === id,
      );
    // Mirrors MessageItem: projected cards win over the stored metadata.
    const fileIdsFor = (rows: ChatTimelineRow[], id: string) => {
      const row = messageRowFor(rows, id);
      return (row?.fileCards ?? row?.message.fileDetails)?.map(
        (file) => file.fileId,
      );
    };

    it("shows a stored file once per turn while preserving stored data and activity metadata", () => {
      const userMessage = userTurn("user-1", {
        parts: [
          { type: "text", text: "Write a report" },
          {
            type: "file",
            fileId: "file-a",
            name: "report.md",
            mediaType: "text/markdown",
          },
        ],
      });
      const checkpoint = agentReply("checkpoint", [fileA]);
      const autoContinue = userTurn("auto-continue", {
        metadata: { isAutoContinue: true },
      });
      const recovered = agentReply(
        "recovered",
        [fileA, sameNameOtherId],
        [
          {
            type: "tool-shell",
            toolCallId: "tool-1",
            input: { command: "ls" },
            state: "output-available",
          },
          { type: "text", text: "Saved the report" },
        ],
      );
      const nextUser = userTurn("user-2");
      const nextTurnReply = agentReply("next-turn", [fileA]);
      const messages = [
        userMessage,
        checkpoint,
        autoContinue,
        recovered,
        nextUser,
        nextTurnReply,
      ];
      const storedSnapshot = JSON.parse(JSON.stringify(messages));

      const rows = deriveChatTimelineRows({
        messages,
        status: "ready",
        lastAssistantMessageIndex: 5,
        expandedAgentMessageIds: new Set(["recovered"]),
      });

      expect(fileIdsFor(rows, "checkpoint")).toEqual(["file-a"]);
      // A different stored file with the same name is still its own card.
      expect(fileIdsFor(rows, "recovered")).toEqual(["file-b"]);
      // An explicit user turn starts a new response.
      expect(fileIdsFor(rows, "next-turn")).toEqual(["file-a"]);

      // User turns and their attachments are untouched.
      expect(messageRowFor(rows, "user-1")?.message).toBe(userMessage);
      expect(messageRowFor(rows, "user-2")?.message).toBe(nextUser);

      // Tool activity keeps the original metadata for in-place file links.
      const toolGroup = rows.find(
        (row): row is AgentToolGroupTimelineRow =>
          row.kind === "agent-tool-group",
      );
      expect(toolGroup?.message).toBe(recovered);
      expect(toolGroup?.message.fileDetails).toEqual([fileA, sameNameOtherId]);

      // Projection never mutates stored messages.
      expect(messages).toEqual(storedSnapshot);
    });

    it("keeps the earlier card while the recovered reply streams and reuses projected rows", () => {
      const checkpoint = agentReply("checkpoint", [fileA]);
      const streaming = agentReply("streaming", [fileA]);
      const options = {
        messages: [userTurn("user-1"), checkpoint, streaming],
        status: "streaming" as const,
        lastAssistantMessageIndex: 2,
        expandedAgentMessageIds: new Set<string>(),
      };

      const firstRows = deriveChatTimelineRows(options);
      const streamingCard = messageRowFor(firstRows, "streaming");

      expect(fileIdsFor(firstRows, "checkpoint")).toEqual(["file-a"]);
      // Keep an empty array so MessageItem cannot fall back to another
      // source and reintroduce the duplicate card.
      expect(streamingCard?.fileCards).toEqual([]);
      // The stored message, whose metadata authorizes its own inline links.
      expect(streamingCard?.message).toBe(streaming);

      const first = stabilizeChatTimelineRows(
        firstRows,
        createStableChatTimelineRowsState(),
      );
      const second = stabilizeChatTimelineRows(
        deriveChatTimelineRows(options),
        first,
      );
      expect(second).toBe(first);
    });
  });

  describe("answer repeated by a Desktop recovery continuation", () => {
    const answer = "QA_RETURNED";
    const report = {
      fileId: "file-report",
      name: "report.txt",
      mediaType: "text/plain",
    };
    const user = (id: string): ChatMessage => ({
      id,
      role: "user",
      parts: [{ type: "text", text: "Check the fixture" }],
    });
    const stopped = (extra: Record<string, unknown> = {}): ChatMessage => ({
      ...agentMessage(
        [
          {
            type: "tool-run_terminal_cmd",
            toolCallId: "check",
            state: "output-available",
            input: { command: "printf QA_OK" },
            output: { result: { stdout: "QA_OK", exitCode: 0 } },
          },
          { type: "text", text: answer },
        ] as ChatMessage["parts"],
        { localContinuationRunId: "run-continuation", ...extra },
      ),
      id: "msg-stopped",
      fileDetails: [report],
    });
    const continuation = (
      text = answer,
      runId: string | undefined = "run-continuation",
    ): ChatMessage => ({
      ...agentMessage([{ type: "text", text }], { triggerRunId: runId }),
      id: "msg-continuation",
    });

    const derive = (
      messages: ChatMessage[],
      status: "ready" | "streaming" = "ready",
    ) =>
      deriveChatTimelineRows({
        messages,
        status,
        lastAssistantMessageIndex: messages.length - 1,
        expandedAgentMessageIds: new Set(messages.map((message) => message.id)),
      });
    // Mirrors MessageItem: message rows render only their trailing answer.
    const renderedAnswers = (rows: ChatTimelineRow[]) =>
      rows.flatMap((row) => {
        if (row.kind !== "message" || row.message.role !== "assistant") {
          return [];
        }
        const text = splitWorkedForParts(row.message.parts)
          .trailingTextParts.map((part) => (part as { text: string }).text)
          .join("");
        return text ? [`${row.message.id}: ${text}`] : [];
      });
    const cardFor = (rows: ChatTimelineRow[], id: string) =>
      rows.find(
        (row): row is MessageTimelineRow =>
          row.kind === "message" && row.message.id === id,
      );
    const workFor = (rows: ChatTimelineRow[], id: string) =>
      rows.filter((row) => row.kind !== "message" && row.message.id === id);

    it("shows the answer once while keeping the stopped run's work and file card", () => {
      const original = stopped();
      const messages = [
        user("user-1"),
        original,
        { ...continuation(), fileDetails: [report] },
      ];
      const stored = JSON.parse(JSON.stringify(messages));
      const hydrated = JSON.parse(JSON.stringify(messages)) as ChatMessage[];

      for (const rows of [
        derive(messages, "streaming"),
        derive(messages, "ready"),
        derive(hydrated, "ready"),
      ]) {
        expect(renderedAnswers(rows)).toEqual([`msg-continuation: ${answer}`]);

        // The stopped run keeps its header and tool work, backed by the
        // stored message so tool links and outputs still resolve.
        const stoppedWork = workFor(rows, "msg-stopped");
        expect(stoppedWork.map((row) => row.kind)).toEqual([
          "agent-work-header",
          "agent-tool-group",
        ]);
        expect(
          (stoppedWork[1] as AgentToolGroupTimelineRow).message.parts,
        ).toContainEqual({ type: "text", text: answer });

        // The generated file is shown once, on the stopped run's card.
        expect(cardFor(rows, "msg-stopped")?.fileCards).toBeUndefined();
        expect(
          cardFor(rows, "msg-stopped")?.message.fileDetails?.map(
            (file) => file.fileId,
          ),
        ).toEqual(["file-report"]);
        expect(cardFor(rows, "msg-continuation")?.fileCards).toEqual([]);
      }
      expect(messages).toEqual(stored);
    });

    it("keeps distinct answers, partial matches and replies across user boundaries", () => {
      for (const messages of [
        [stopped(), continuation("Different")],
        [stopped(), continuation("QA_")],
        [stopped(), user("new-turn"), continuation()],
        [stopped(), continuation(answer, "unrelated")],
        [
          stopped({ localContinuationRunId: "msg-continuation" }),
          continuation(),
        ],
        [stopped({ localContinuationRunId: undefined }), continuation()],
      ])
        expect(renderedAnswers(derive(messages, "streaming"))).toHaveLength(2);
    });

    it("keeps only the work header and tools when a matching successor uses its run ID", () => {
      const original = { ...stopped(), fileDetails: [] };
      const successor = {
        ...agentMessage([{ type: "text", text: answer }]),
        id: "run-continuation",
      };
      const rows = derive([original, successor]);
      expect(cardFor(rows, original.id)).toBeUndefined();
      expect(workFor(rows, original.id)).toHaveLength(2);
      expect(renderedAnswers(rows)).toEqual([`run-continuation: ${answer}`]);
      const plain = { ...original, parts: original.parts.slice(-1) };
      expect(derive([plain, successor])).toHaveLength(1);
      expect(
        cardFor(
          derive([{ ...plain, fileDetails: [report] }, successor]),
          original.id,
        )?.message.fileDetails,
      ).toEqual([report]);
    });

    it("keeps rows stable through streaming and metadata-only updates", () => {
      const question = user("u");
      const original = stopped();
      const step = (
        successor: ChatMessage,
        previous: ReturnType<typeof stabilizeChatTimelineRows>,
        stoppedMessage: ChatMessage = original,
      ) =>
        stabilizeChatTimelineRows(
          derive([question, stoppedMessage, successor], "streaming"),
          previous,
        );
      const stoppedCard = (state: ReturnType<typeof step>) =>
        state.byId.get("message:msg-stopped");

      const partial = step(
        continuation("QA"),
        createStableChatTimelineRowsState(),
      );
      const longer = step(continuation("QA_RE"), partial);
      expect(stoppedCard(longer)).toBe(stoppedCard(partial));

      const complete = continuation();
      const repeated = step(complete, longer);
      expect(renderedAnswers(repeated.result)).toEqual([
        `msg-continuation: ${answer}`,
      ]);
      expect(step(complete, repeated)).toBe(repeated);

      const rated = stopped({ feedbackType: "positive" });
      const ratedState = step(complete, repeated, rated);
      const ratedCard = stoppedCard(ratedState) as MessageTimelineRow;
      expect(ratedCard).not.toBe(stoppedCard(repeated));
      expect(ratedCard.message.metadata?.feedbackType).toBe("positive");
      expect(renderedAnswers(ratedState.result)).toEqual([
        `msg-continuation: ${answer}`,
      ]);
    });
  });

  it("keeps settled rows stable while the active message changes", () => {
    const userMessage = {
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "question" }],
    } as ChatMessage;
    const firstAssistant = agentMessage([
      { type: "text", text: "first chunk" },
    ] as ChatMessage["parts"]);
    const nextAssistant = {
      ...firstAssistant,
      parts: [{ type: "text", text: "first chunk plus more" }],
    } as ChatMessage;
    const derive = (assistant: ChatMessage) =>
      deriveChatTimelineRows({
        messages: [userMessage, assistant],
        status: "streaming",
        lastAssistantMessageIndex: 1,
        expandedAgentMessageIds: new Set(),
      });

    const first = stabilizeChatTimelineRows(
      derive(firstAssistant),
      createStableChatTimelineRowsState(),
    );
    const second = stabilizeChatTimelineRows(derive(nextAssistant), first);

    expect(second.result[0]).toBe(first.result[0]);
    expect(second.result.at(-1)).not.toBe(first.result.at(-1));
  });

  it("stabilizes settled non-sandbox intermediate text rows while active streaming continues", () => {
    const userMessage = {
      id: "user-1",
      role: "user",
      parts: [{ type: "text", text: "audit" }],
    } as ChatMessage;
    const firstParts = [
      { type: "text", text: "Scanning target endpoints..." },
      { type: "text", text: "Check sandbox:/tmp/out.txt for details" },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "cmd-1",
        state: "input-available",
        input: { command: "nmap target" },
      },
    ] as ChatMessage["parts"];
    const nextParts = [
      { type: "text", text: "Scanning target endpoints..." },
      { type: "text", text: "Check sandbox:/tmp/out.txt for details" },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "cmd-1",
        state: "output-available",
        input: { command: "nmap target" },
        output: { result: { output: "80/tcp open" } },
      },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "cmd-2",
        state: "input-available",
        input: { command: "curl target" },
      },
    ] as ChatMessage["parts"];

    const first = stabilizeChatTimelineRows(
      deriveChatTimelineRows({
        messages: [userMessage, { ...agentMessage(firstParts), id: "a-1" }],
        status: "streaming",
        lastAssistantMessageIndex: 1,
        expandedAgentMessageIds: new Set(),
      }),
      createStableChatTimelineRowsState(),
    );
    const second = stabilizeChatTimelineRows(
      deriveChatTimelineRows({
        messages: [userMessage, { ...agentMessage(nextParts), id: "a-1" }],
        status: "streaming",
        lastAssistantMessageIndex: 1,
        expandedAgentMessageIds: new Set(),
      }),
      first,
    );

    const firstPlainRow = first.result.find(
      (r) =>
        r.kind === "agent-activity" &&
        (r.part as { text?: string }).text === "Scanning target endpoints...",
    );
    const secondPlainRow = second.result.find(
      (r) =>
        r.kind === "agent-activity" &&
        (r.part as { text?: string }).text === "Scanning target endpoints...",
    );
    const firstSandboxRow = first.result.find(
      (r) =>
        r.kind === "agent-activity" &&
        (r.part as { text?: string }).text ===
          "Check sandbox:/tmp/out.txt for details",
    );
    const secondSandboxRow = second.result.find(
      (r) =>
        r.kind === "agent-activity" &&
        (r.part as { text?: string }).text ===
          "Check sandbox:/tmp/out.txt for details",
    );
    expect(firstPlainRow).toBeDefined();
    expect(secondPlainRow).toBe(firstPlainRow);
    // Sandbox-link text rows still refresh when new parts/receipts arrive.
    expect(firstSandboxRow).toBeDefined();
    expect(secondSandboxRow).not.toBe(firstSandboxRow);
  });

  it("caches settled historical Agent projections across streaming ticks and skips tool grouping when collapsed", () => {
    const historicalParts = [
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "hist-1",
        state: "output-available",
        input: { command: "ls" },
        output: { result: { output: "ok" } },
      },
      { type: "text", text: "Done." },
    ] as ChatMessage["parts"];
    const historical = { ...agentMessage(historicalParts), id: "hist-msg" };
    const live = (suffix: string) =>
      ({
        ...agentMessage([
          { type: "text", text: `live ${suffix}` },
        ] as ChatMessage["parts"]),
        id: "live-msg",
      }) as ChatMessage;

    const firstRows = deriveChatTimelineRows({
      messages: [historical, live("1")],
      status: "streaming",
      lastAssistantMessageIndex: 1,
      expandedAgentMessageIds: new Set(["hist-msg"]),
    });
    const secondRows = deriveChatTimelineRows({
      messages: [historical, live("2")],
      status: "streaming",
      lastAssistantMessageIndex: 1,
      expandedAgentMessageIds: new Set(["hist-msg"]),
    });

    const firstGroup = firstRows.find((r) => r.kind === "agent-tool-group");
    const secondGroup = secondRows.find((r) => r.kind === "agent-tool-group");
    expect(firstGroup).toBeDefined();
    expect(secondGroup).toBeDefined();
    // Cached projection shares the exact terminalChunksByToolCallId Map reference.
    expect(secondGroup?.terminalChunksByToolCallId).toBe(
      firstGroup?.terminalChunksByToolCallId,
    );
  });
});
