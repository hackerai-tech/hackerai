import {
  extractAllSidebarContent,
  extractSidebarContentFromMessage,
  isSameSidebarContent,
  reconcileSidebarContentAfterRegeneration,
} from "../sidebar-utils";
import type { SidebarContent } from "@/types/chat";
import { OUTPUT_LIMIT_TOOL_ERROR_TEXT } from "@/lib/chat/tool-abort-utils";

describe("terminal sidebar output", () => {
  it("rebuilds a saved retired CAPTCHA command as ordinary terminal history", () => {
    const tool = {
      type: "tool-run_terminal_cmd",
      toolCallId: "captcha-1",
      input: { command: "hackerai-captcha solve --session owned" },
    };
    // Old chats persisted a start marker and runtime-only result metadata.
    const startMarker = {
      type: "data-terminal",
      data: {
        toolCallId: tool.toolCallId,
        terminal: "",
        captchaStartedAt: Date.parse("2026-11-08T12:00:00Z"),
      },
    };
    const [saved] = extractAllSidebarContent([
      {
        role: "assistant",
        parts: [
          {
            ...tool,
            state: "output-available",
            output: {
              result: {
                exitCode: 0,
                browserChallenge: { status: "token_delivered" },
                callTiming: { elapsedMs: 27000 },
              },
            },
          },
          startMarker,
        ],
      },
    ]);
    expect(saved).toMatchObject({
      command: "hackerai-captcha solve --session owned",
      isExecuting: false,
      executionPhase: "completed",
      exitCode: 0,
      toolCallId: "captcha-1",
    });
    expect(saved).not.toHaveProperty("captcha");
    const [interrupted] = extractAllSidebarContent(
      [
        {
          role: "assistant",
          parts: [{ ...tool, state: "input-available" }, startMarker],
        },
      ],
      false,
    );
    expect(interrupted).toMatchObject({
      command: "hackerai-captcha solve --session owned",
      executionPhase: "interrupted",
      isExecuting: false,
    });
    expect(interrupted).not.toHaveProperty("captcha");
  });

  describe("terminal calls saved without a result", () => {
    const pendingCalls: Array<[string, string, Record<string, unknown>]> = [
      ["legacy command", "tool-run_terminal_cmd", { command: "sleep 60" }],
      [
        "legacy interactive command",
        "tool-run_terminal_cmd",
        { command: "bash", interactive: true },
      ],
      [
        "terminal session wait",
        "tool-interact_terminal_session",
        { action: "wait", session: "qa" },
      ],
      ["shell exec", "tool-shell", { action: "exec", command: "sleep 60" }],
      [
        "shell send",
        "tool-shell",
        { action: "send", session: "qa", input: "y\n", brief: "Confirm" },
      ],
    ];
    const pendingMessage = (type: string, input: Record<string, unknown>) => ({
      role: "assistant",
      parts: [{ type, toolCallId: "pending", state: "input-available", input }],
    });

    it.each(pendingCalls)(
      "shows a %s interrupted once its run has ended",
      (_label, type, input) => {
        expect(
          extractAllSidebarContent([pendingMessage(type, input)], false),
        ).toEqual([
          expect.objectContaining({
            toolCallId: "pending",
            executionPhase: "interrupted",
            isExecuting: false,
          }),
        ]);
      },
    );

    it.each(pendingCalls)(
      "keeps a %s executing while its run is active or run state is unknown",
      (_label, type, input) => {
        const executing = expect.objectContaining({
          executionPhase: "executing",
          isExecuting: true,
        });
        const message = pendingMessage(type, input);
        expect(extractAllSidebarContent([message], true)).toEqual([executing]);
        expect(extractAllSidebarContent([message])).toEqual([executing]);
      },
    );

    it("keeps an earlier unfinished call interrupted while a newer response streams", () => {
      const [earlier, current] = extractAllSidebarContent(
        [
          pendingMessage("tool-run_terminal_cmd", { command: "sleep 60" }),
          { role: "user", parts: [{ type: "text", text: "try again" }] },
          {
            role: "assistant",
            parts: [
              {
                type: "tool-shell",
                toolCallId: "current",
                state: "input-available",
                input: { action: "exec", command: "id" },
              },
            ],
          },
        ],
        true,
      );

      expect(earlier).toMatchObject({
        toolCallId: "pending",
        executionPhase: "interrupted",
        isExecuting: false,
      });
      expect(current).toMatchObject({
        toolCallId: "current",
        executionPhase: "executing",
        isExecuting: true,
      });
    });
  });
  it.each([
    [
      "tool-run_terminal_cmd",
      { command: 'sh -c "exit 7"' },
      { result: { exitCode: 7 } },
    ],
    [
      "tool-interact_terminal_session",
      { action: "wait", session: "qa" },
      { result: { exited: { exitCode: 7 } } },
    ],
    ["tool-shell", { action: "exec", command: "false" }, { exitCode: 7 }],
  ])(
    "retains the exit code when rebuilding %s from history",
    (type, input, output) => {
      const [terminal] = extractSidebarContentFromMessage({
        role: "assistant",
        parts: [
          {
            type,
            input,
            output,
            toolCallId: "call-exit7",
            state: "output-available",
          },
        ],
      });

      expect(terminal).toMatchObject({ exitCode: 7, isExecuting: false });
    },
  );

  it("shows the generated command while automatic review is still pending", () => {
    const startedAt = Date.now();
    const [terminal] = extractSidebarContentFromMessage({
      role: "assistant",
      parts: [
        {
          type: "tool-shell",
          toolCallId: "call-reviewing",
          state: "input-available",
          input: {
            action: "exec",
            command: "wafw00f https://hackerone.com",
          },
        },
        {
          type: "data-agent-auto-review-lifecycle",
          data: {
            approvalId: "approval-1",
            toolCallId: "call-reviewing",
            status: "reviewing",
            startedAt,
          },
        },
      ],
    });

    expect(terminal).toMatchObject({
      command: "wafw00f https://hackerone.com",
      executionPhase: "reviewing",
      isExecuting: false,
    });
  });

  it("links a delegation block to its stable parent message", () => {
    const [subagents] = extractSidebarContentFromMessage({
      id: "parent-message",
      role: "assistant",
      parts: [
        {
          type: "tool-delegate_task",
          toolCallId: "delegate-1",
          state: "input-available",
          input: {},
        },
      ],
    });

    expect(subagents).toEqual({
      kind: "subagents",
      parentMessageId: "parent-message",
      toolCallId: "delegate-1",
    });
  });

  it("keeps a resumed child selected from continuation lifecycle data", () => {
    const [subagents] = extractSidebarContentFromMessage({
      id: "continuation-message",
      role: "assistant",
      parts: [
        {
          type: "tool-continue_agent",
          toolCallId: "continue-1",
          state: "output-available",
          input: {
            target_agent_id: "sa_requested",
            follow_up: "Check one more thing",
          },
          output: { success: true, agent_id: "sa_resumed" },
        },
        {
          type: "data-subagent-lifecycle",
          data: {
            subagent_id: "sa_resumed",
            parent_message_id: "original-parent-message",
            parent_tool_call_id: "continue-1",
            agent_name: "Resumed worker",
            event: "started",
            status: "queued",
          },
        },
      ],
    });

    expect(subagents).toEqual({
      kind: "subagents",
      parentMessageId: "original-parent-message",
      toolCallId: "continue-1",
      selectedSubagentId: "sa_resumed",
    });
  });

  it("keeps the resumed agent id from persisted continuation output", () => {
    const [subagents] = extractSidebarContentFromMessage({
      id: "persisted-continuation-message",
      role: "assistant",
      parts: [
        {
          type: "tool-continue_agent",
          toolCallId: "continue-persisted",
          state: "output-available",
          input: {
            target_agent_id: "sa_requested",
            follow_up: "Check one more thing",
          },
          output: { success: true, agent_id: "sa_resumed" },
        },
      ],
    });

    expect(subagents).toEqual({
      kind: "subagents",
      parentMessageId: "persisted-continuation-message",
      toolCallId: "continue-persisted",
      selectedSubagentId: "sa_resumed",
    });
  });

  it("links an update block back to the named child and its creation message", () => {
    const [subagents] = extractSidebarContentFromMessage({
      id: "update-message",
      role: "assistant",
      parts: [
        {
          type: "tool-send_message_to_agent",
          toolCallId: "send-1",
          state: "output-available",
          input: { target_agent_id: "sa_xss", message: "Use new evidence" },
          output: { success: true },
        },
        {
          type: "data-subagent-lifecycle",
          data: {
            subagent_id: "sa_xss",
            parent_message_id: "create-message",
            parent_tool_call_id: "send-1",
            agent_name: "Stored XSS validator",
            event: "updated",
            status: "running",
          },
        },
      ],
    });

    expect(subagents).toEqual({
      kind: "subagents",
      parentMessageId: "create-message",
      toolCallId: "send-1",
      selectedSubagentId: "sa_xss",
    });
  });

  it("keeps a persisted update linked to its child without lifecycle stream data", () => {
    const [subagents] = extractSidebarContentFromMessage({
      id: "later-parent-message",
      role: "assistant",
      parts: [
        {
          type: "tool-send_message_to_agent",
          toolCallId: "send-persisted",
          state: "output-available",
          input: { target_agent_id: "sa_xss", message: "Use new evidence" },
          output: {
            success: true,
            target_agent_id: "sa_xss",
            target_agent_name: "Stored XSS validator",
          },
        },
      ],
    });

    expect(subagents).toEqual({
      kind: "subagents",
      parentMessageId: "later-parent-message",
      toolCallId: "send-persisted",
      selectedSubagentId: "sa_xss",
    });
  });

  it("hides agent-only timeout guidance in fallback sidebar extraction", () => {
    const [terminal] = extractSidebarContentFromMessage({
      role: "assistant",
      parts: [
        {
          type: "tool-run_terminal_cmd",
          toolCallId: "call-timeout",
          state: "output-available",
          input: { command: "npm test", interactive: false },
          output: {
            result: {
              output:
                "Tests started.\n\nCommand output paused after 120 seconds. Command continues in terminal session f7f6fc79 (PID: 93771). Use interact_terminal_session with this exact session ID to wait, view, or kill it.",
            },
          },
        },
      ],
    });

    expect(terminal).toMatchObject({
      command: "npm test",
      output:
        "Tests started.\n\nCommand output paused after 120 seconds. Command continues in terminal session f7f6fc79 (PID: 93771).",
    });
  });

  it("hides agent-only guidance for unified shell output too", () => {
    const [terminal] = extractSidebarContentFromMessage({
      role: "assistant",
      parts: [
        {
          type: "tool-shell",
          toolCallId: "call-shell",
          state: "output-available",
          input: { action: "exec", command: "npm test" },
          output: {
            output:
              "Interactive terminal sessions are unavailable on this local connection. Use non-interactive terminal commands instead.",
          },
        },
      ],
    });

    expect(terminal).toMatchObject({
      command: "npm test",
      output:
        "Interactive terminal sessions are unavailable on this local connection.",
    });
  });

  it.each([
    "tool-shell",
    "tool-http_request",
    "tool-file",
    "tool-send_request",
    "tool-create_vulnerability_report",
    "tool-list_reports",
    "tool-get_report",
    "tool-update_vulnerability_report",
  ])(
    "replaces raw %s parameter validation errors with safe details",
    (type) => {
      const [error] = extractSidebarContentFromMessage({
        role: "assistant",
        parts: [
          {
            type,
            toolCallId: `call-${type}`,
            state: "output-error",
            input: { secret: "private payload" },
            errorText:
              'Invalid input for tool example: Type validation failed: Value: {"secret":"private payload"}',
          },
        ],
      });

      expect(error).toMatchObject({
        kind: "tool-error",
        errorKind: "validation",
        toolCallId: `call-${type}`,
        isExecuting: false,
      });
      expect(JSON.stringify(error)).not.toMatch(/private payload|Value:/);
    },
  );

  it.each([
    { state: "output-error", errorText: "private transport failure" },
    {
      state: "output-available",
      output: { success: false, error: "general", message: "private failure" },
    },
    {
      state: "output-available",
      output: { result: { success: false, error: "chat_not_found" } },
    },
    {
      state: "output-available",
      output: { success: true, finding_id: "incomplete" },
    },
  ])(
    "retains synthesized finding errors for sidebar navigation: %j",
    (part) => {
      const contents = extractSidebarContentFromMessage({
        role: "assistant",
        parts: [
          {
            type: "tool-create_vulnerability_report",
            toolCallId: "finding-failure",
            ...part,
          },
        ],
      });
      expect(contents).toHaveLength(1);
      expect(contents[0]).toMatchObject({
        kind: "tool-error",
        toolCallId: "finding-failure",
        isExecuting: false,
      });
      expect(JSON.stringify(contents)).not.toContain("private");
    },
  );

  it.each([
    ["create_vulnerability_report", "Vulnerability report save interrupted"],
    ["get_report", "Report reading interrupted"],
  ])("keeps an interrupted %s in sidebar navigation", (toolName, action) => {
    expect(
      extractSidebarContentFromMessage({
        role: "assistant",
        parts: [
          {
            type: `tool-${toolName}`,
            toolCallId: "interrupted",
            state: "output-error",
            errorText: OUTPUT_LIMIT_TOOL_ERROR_TEXT,
          },
        ],
      }),
    ).toEqual([expect.objectContaining({ kind: "tool-error", action })]);
  });

  it("does not offer sidebar details for duplicate finding rejections", () => {
    expect(
      extractSidebarContentFromMessage({
        role: "assistant",
        parts: [
          {
            type: "tool-create_vulnerability_report",
            toolCallId: "duplicate",
            state: "output-available",
            output: { success: false, error: "duplicate" },
          },
        ],
      }),
    ).toEqual([]);
  });

  it("keeps dynamic tool parameter failures visible without copying payloads", () => {
    const [error] = extractSidebarContentFromMessage({
      role: "assistant",
      parts: [
        {
          type: "dynamic-tool",
          toolName: "custom_scanner",
          toolCallId: "dynamic-call",
          state: "output-error",
          errorText: 'Invalid tool arguments: Value: {"token":"private"}',
        },
      ],
    });

    expect(error).toMatchObject({
      kind: "tool-error",
      toolName: "Custom scanner",
      toolCallId: "dynamic-call",
    });
    expect(JSON.stringify(error)).not.toContain("private");
  });
});

describe("web search sidebar output", () => {
  it("falls back to the legacy query when queries has an invalid shape", () => {
    const [webSearch] = extractSidebarContentFromMessage({
      role: "assistant",
      parts: [
        {
          type: "tool-web_search",
          toolCallId: "call-search",
          state: "input-available",
          input: {
            queries: { 0: "unexpected", length: 1 },
            query: "fallback sidebar query",
          },
        },
      ],
    });

    expect(webSearch).toMatchObject({
      query: "fallback sidebar query",
      isSearching: true,
      toolCallId: "call-search",
    });
  });

  it.each([
    ["Error performing web search: Unknown error occurred", "failed"],
    ["Error: Operation aborted", "stopped"],
    [[], undefined],
  ])("records how a completed search ended for %j", (output, failure) => {
    const [webSearch] = extractSidebarContentFromMessage({
      role: "assistant",
      parts: [
        {
          type: "tool-web_search",
          toolCallId: "call-search",
          state: "output-available",
          input: { queries: ["example query"] },
          output,
        },
      ],
    });

    expect(webSearch).toEqual({
      query: "example query",
      results: [],
      isSearching: false,
      failure,
      toolCallId: "call-search",
    });
  });
});

describe("report tool sidebar history", () => {
  const report = {
    finding_id: "finding-1",
    title: "Saved finding",
    target: "authorized lab",
    severity: "medium",
    cvss_score: 5.3,
    updated_at: 123,
  };
  it.each(["tool-get_report", "tool-update_vulnerability_report"])(
    "retains %s receipts without copying private proof",
    (type) => {
      const output =
        type === "tool-get_report"
          ? { success: true, report: { ...report, evidence: "private proof" } }
          : { success: true, ...report };
      const message = {
        role: "assistant",
        parts: [
          {
            type,
            toolCallId: "report-call",
            state: "output-available",
            output,
          },
        ],
      };
      const contents = extractSidebarContentFromMessage(message);
      expect(contents).toEqual([
        {
          findingId: "finding-1",
          title: "Saved finding",
          target: "authorized lab",
          severity: "medium",
          cvssScore: 5.3,
          isExecuting: false,
          toolCallId: "report-call",
        },
      ]);
      expect(JSON.stringify(contents)).not.toContain("private proof");
      expect(
        extractSidebarContentFromMessage(JSON.parse(JSON.stringify(message))),
      ).toEqual(contents);
    },
  );
  it.each([
    "tool-list_reports",
    "tool-get_report",
    "tool-update_vulnerability_report",
  ])("retains safe %s failures for sidebar navigation", (type) => {
    const contents = extractSidebarContentFromMessage({
      role: "assistant",
      parts: [
        {
          type,
          toolCallId: "report-failure",
          state: "output-available",
          output: {
            success: false,
            error: "conflict",
            message: "private proof",
          },
        },
      ],
    });
    expect(contents).toHaveLength(1);
    expect(contents[0]).toMatchObject({
      kind: "tool-error",
      toolCallId: "report-failure",
      isExecuting: false,
    });
    expect(JSON.stringify(contents)).not.toContain("private proof");
  });
  it("does not add successful metadata lists or pending calls to sidebar navigation", () => {
    expect(
      extractSidebarContentFromMessage({
        role: "assistant",
        parts: [
          {
            type: "tool-list_reports",
            state: "output-available",
            output: { success: true, reports: [report] },
          },
          {
            type: "tool-get_report",
            state: "input-available",
            input: { finding_id: "finding-1" },
          },
        ],
      }),
    ).toEqual([]);
  });
  it("does not claim a malformed success is a saved report", () => {
    const [content] = extractSidebarContentFromMessage({
      role: "assistant",
      parts: [
        {
          type: "tool-get_report",
          toolCallId: "malformed",
          state: "output-available",
          output: { success: true },
        },
      ],
    });
    expect(content).toMatchObject({
      kind: "tool-error",
      toolCallId: "malformed",
    });
  });
});

describe("subagent sidebar reconciliation after regeneration", () => {
  const parentMessage = {
    id: "parent-message",
    role: "assistant",
    parts: [
      {
        type: "tool-create_agent",
        toolCallId: "create-agent",
        state: "output-available",
        input: { task: "Check fixture" },
        output: { agent_id: "child-agent" },
      },
    ],
  };
  const childSelection: SidebarContent = {
    command: "pwd",
    output: "/tmp",
    isExecuting: false,
    toolCallId: "child-tool",
    origin: {
      kind: "subagent",
      subagentId: "child-agent",
      returnContent: {
        kind: "subagents",
        parentMessageId: "parent-message",
        toolCallId: "create-agent",
      },
    },
  };

  it("preserves a child output when its parent tool survives", () => {
    expect(
      reconcileSidebarContentAfterRegeneration([parentMessage], childSelection),
    ).toBe(childSelection);
  });

  it("clears a child output when its parent response is discarded", () => {
    expect(
      reconcileSidebarContentAfterRegeneration([], childSelection),
    ).toBeNull();
  });
});

describe("finding sidebar selection identity", () => {
  const receipt: SidebarContent = {
    findingId: "finding-1",
    title: "Saved finding",
    target: "authorized lab",
    severity: "medium",
    cvssScore: 5.3,
    isExecuting: false,
    toolCallId: "report-call",
  };

  it("matches a finding opened without a tool receipt", () => {
    expect(isSameSidebarContent(receipt, { ...receipt, toolCallId: "" })).toBe(
      true,
    );
  });

  it("does not match a discarded tool receipt for the same finding", () => {
    expect(
      isSameSidebarContent(receipt, {
        ...receipt,
        toolCallId: "discarded-call",
      }),
    ).toBe(false);
  });
});

describe.each(["tool-file", "tool-file_write"])(
  "file sidebar compatibility: %s",
  (type) => {
    it.each(["write", "append"])(
      "retains streaming and saved %s content",
      (action) => {
        const call = {
          type,
          toolCallId: "file-content",
          input: { action, path: "/project/notes.txt", text: "new content\n" },
        };
        const [streaming] = extractSidebarContentFromMessage({
          role: "assistant",
          parts: [{ ...call, state: "input-streaming" }],
        });
        expect(streaming).toMatchObject({
          path: "/project/notes.txt",
          content: "new content\n",
          action: action === "write" ? "creating" : "appending",
          toolCallId: "file-content",
          isExecuting: true,
        });
        const [saved] = extractSidebarContentFromMessage({
          role: "assistant",
          parts: [
            {
              ...call,
              state: "output-available",
              output:
                action === "append"
                  ? { originalContent: "existing\n" }
                  : { success: true },
            },
          ],
        });
        expect(saved).toMatchObject({
          path: "/project/notes.txt",
          content:
            action === "write" ? "new content\n" : "existing\nnew content\n",
          action: action === "write" ? "writing" : "appending",
          toolCallId: "file-content",
          isExecuting: false,
        });
      },
    );
  },
);

it("shows a dedicated edit in the sidebar without an action argument", () => {
  const call = {
    type: "tool-file_edit",
    toolCallId: "edit-content",
    input: {
      path: "/project/notes.txt",
      edits: [{ find: "old", replace: "new" }],
    },
  };
  const [pending] = extractSidebarContentFromMessage({
    role: "assistant",
    parts: [{ ...call, state: "input-available" }],
  });
  expect(pending).toMatchObject({
    path: "/project/notes.txt",
    action: "editing",
    isExecuting: true,
  });
  const [saved] = extractSidebarContentFromMessage({
    role: "assistant",
    parts: [
      {
        ...call,
        state: "output-available",
        output: { originalContent: "old", modifiedContent: "new" },
      },
    ],
  });
  expect(saved).toMatchObject({
    path: "/project/notes.txt",
    content: "new",
    action: "editing",
    isExecuting: false,
  });
});

it("renders full sessionSnapshot (not partial streamed rawBytes) when completed PTY result omits rawSnapshot", () => {
  const streamingMessage = {
    role: "assistant",
    parts: [
      {
        type: "data-terminal",
        data: { toolCallId: "wait-1", terminal: "NEW\n" },
      },
      {
        type: "tool-interact_terminal_session",
        toolCallId: "wait-1",
        state: "input-available",
        input: { action: "wait", session: "s1" },
      },
    ],
  };

  // While executing, live delta streams through rawBytes for xterm.
  const [executing] = extractSidebarContentFromMessage(streamingMessage);
  expect(executing).toMatchObject({
    output: "NEW\n",
    rawBytes: "NEW\n",
    isExecuting: true,
  });

  // Once completed without rawSnapshot (plain ANSI-free PTY), drop rawBytes so
  // TerminalCodeBlock renders the complete cleaned sessionSnapshot ("OLD\nNEW").
  const completedMessage = {
    role: "assistant",
    parts: [
      {
        type: "data-terminal",
        data: { toolCallId: "wait-1", terminal: "NEW\n" },
      },
      {
        type: "tool-interact_terminal_session",
        toolCallId: "wait-1",
        state: "output-available",
        input: { action: "wait", session: "s1" },
        output: {
          result: {
            output: "NEW\n",
            sessionSnapshot: "OLD\nNEW",
          },
        },
      },
    ],
  };

  const [completed] = extractSidebarContentFromMessage(completedMessage);
  expect(completed).toMatchObject({
    output: "OLD\nNEW",
    rawBytes: undefined,
    isExecuting: false,
  });
});

it("does not return stale sidebar content when the live trailing message mutates in place", () => {
  const earlierSettled = {
    role: "assistant",
    parts: [
      {
        type: "tool-shell",
        toolCallId: "settled-1",
        state: "output-available",
        input: { command: "echo hi" },
        output: { output: "hi\n" },
      },
    ],
  };
  const livePart: Record<string, unknown> = {
    type: "tool-shell",
    toolCallId: "live-1",
    state: "input-available",
    input: { command: "uname -a" },
  };
  const liveMessage = {
    role: "assistant",
    parts: [livePart],
  };

  const first = extractAllSidebarContent([earlierSettled, liveMessage]);
  expect(first).toHaveLength(2);
  expect(first[1]).toMatchObject({ toolCallId: "live-1", isExecuting: true });

  // Mutate the live trailing message's part in place (mirroring @ai-sdk/react pushMessage).
  livePart.state = "output-available";
  livePart.output = { output: "Linux\n" };

  const second = extractAllSidebarContent([earlierSettled, liveMessage]);
  expect(second[0]).toBe(first[0]);
  expect(second[1]).toMatchObject({
    toolCallId: "live-1",
    isExecuting: false,
    output: "Linux\n",
  });
});

it("avoids joining throwaway data-terminal chunks for completed commands with final output", () => {
  const terminalParts = Array.from({ length: 40 }, (_, i) => [
    {
      type: "data-terminal",
      data: {
        toolCallId: `cmd-${i}`,
        terminal: `chunk-a-${i}\n`,
      },
    },
    {
      type: "data-terminal",
      data: {
        toolCallId: `cmd-${i}`,
        terminal: `chunk-b-${i}\n`,
      },
    },
    {
      type: "tool-run_terminal_cmd",
      toolCallId: `cmd-${i}`,
      state: "output-available",
      input: { command: `echo ${i}` },
      output: {
        result: {
          output: `final-output-${i}\n`,
          exitCode: 0,
        },
      },
    },
  ]).flat();

  const liveStreamingTool = [
    {
      type: "data-terminal",
      data: { toolCallId: "cmd-live", terminal: "part-1-" },
    },
    {
      type: "data-terminal",
      data: { toolCallId: "cmd-live", terminal: "part-2" },
    },
    {
      type: "tool-run_terminal_cmd",
      toolCallId: "cmd-live",
      state: "input-available",
      input: { command: "tail -f app.log" },
    },
  ];

  const joinSpy = jest.spyOn(Array.prototype, "join");
  try {
    const items = extractSidebarContentFromMessage(
      {
        id: "msg-stream",
        role: "assistant",
        parts: [...terminalParts, ...liveStreamingTool],
      },
      true,
    );

    const terminalChunkJoins = joinSpy.mock.calls.filter(
      ([sep]) => sep === "",
    ).length;
    expect(items).toHaveLength(41);
    expect((items[0] as any).output).toBe("final-output-0\n");
    expect((items[40] as any).output).toBe("part-1-part-2");
    // Only the single live tool without final output should join its chunks,
    // never the 40 already-completed commands.
    expect(terminalChunkJoins).toBeLessThanOrEqual(2);
  } finally {
    joinSpy.mockRestore();
  }
});

it("indexes data-subagent-lifecycle parts once instead of scanning message.parts per subagent call", () => {
  const parts = Array.from({ length: 30 }, (_, i) => [
    {
      type: "tool-delegate_task",
      toolCallId: `sub-${i}`,
      state: "output-available",
      input: { prompt: `task ${i}` },
      output: { agent_id: `agent-${i}` },
    },
    {
      type: "data-subagent-lifecycle",
      data: {
        parent_tool_call_id: `sub-${i}`,
        parent_message_id: `parent-msg-${i}`,
        subagent_id: `agent-${i}`,
      },
    },
  ]).flat();

  const findSpy = jest.spyOn(Array.prototype, "find");
  try {
    const items = extractSidebarContentFromMessage({
      id: "msg-subagents",
      role: "assistant",
      parts,
    });

    expect(items).toHaveLength(30);
    expect(items[0]).toMatchObject({
      kind: "subagents",
      parentMessageId: "parent-msg-0",
      toolCallId: "sub-0",
    });
    expect(items[29]).toMatchObject({
      kind: "subagents",
      parentMessageId: "parent-msg-29",
      toolCallId: "sub-29",
    });
    expect(findSpy).not.toHaveBeenCalled();
  } finally {
    findSpy.mockRestore();
  }
});
