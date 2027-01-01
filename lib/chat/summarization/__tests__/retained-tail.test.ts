import type { UIMessage } from "ai";
import {
  projectRetainedTailFromMessages,
  projectMessagesToTokenBudget,
  selectRetainedTailForSummarization,
} from "../retained-tail";
import { removeDuplicateToolParts } from "@/lib/chat/chat-processor";
import { countMessagesTokens, safeCountTokens } from "@/lib/token-utils";
import {
  createAgentSteerPart,
  splitAgentSteerMessages,
} from "@/lib/chat/agent-steer";

const textMessage = (
  id: string,
  role: "user" | "assistant",
  text: string,
): UIMessage => ({
  id,
  role,
  parts: [{ type: "text", text }],
});

describe("retained tail selection", () => {
  it.each(["text", "ui-only"] as const)(
    "preserves sequential tool steps when projecting a %s-heavy startup history",
    async (prefix) => {
      const source: UIMessage[] = [
        {
          id: "large-turn",
          role: "assistant",
          parts: [
            prefix === "text"
              ? { type: "text", text: "older evidence ".repeat(50_000) }
              : {
                  type: "data-status",
                  data: { detail: "older evidence ".repeat(50_000) },
                },
            ...(Array.from({ length: 180 }, (_, index) => [
              { type: "step-start" },
              {
                type: "tool-run_terminal_cmd",
                toolCallId: `call-${index}`,
                state: "output-available",
                input: { command: "fixture" },
                output: { stdout: "ok" },
              },
            ]).flat() as UIMessage["parts"]),
          ],
        },
      ];
      const original = JSON.stringify(source);
      const projected = projectMessagesToTokenBudget(source, {
        budgetTokens: 20_000,
        preserveStepStarts: true,
      });
      const { convertToModelMessages } = jest.requireActual(
        "ai",
      ) as typeof import("ai");
      const model = await convertToModelMessages(projected);
      const { getProviderToolCallDiagnostics } =
        await import("@/lib/chat/provider-tool-call-batches");
      expect(getProviderToolCallDiagnostics(model)).toMatchObject({
        max_tool_calls_per_assistant: 1,
        unmatched_tool_call_count: 0,
        unmatched_tool_result_count: 0,
        duplicate_tool_call_count: 0,
      });
      expect(
        model
          .flatMap((m) => (Array.isArray(m.content) ? m.content : []))
          .filter((p) => p.type === "tool-call"),
      ).toHaveLength(180);
      expect(JSON.stringify(source)).toBe(original);
      expect(countMessagesTokens(projected)).toBeLessThanOrEqual(20_000);
    },
  );

  it("keeps recent whole messages under the token budget", () => {
    const messages = [
      textMessage("msg-1", "user", "old ".repeat(300)),
      textMessage("msg-2", "assistant", "middle"),
      textMessage("msg-3", "user", "latest"),
    ];

    const result = selectRetainedTailForSummarization(messages, {
      budgetTokens: safeCountTokens("middle") + safeCountTokens("latest"),
    });

    expect(result.headMessages.map((message) => message.id)).toEqual(["msg-1"]);
    expect(result.tailMessages.map((message) => message.id)).toEqual([
      "msg-2",
      "msg-3",
    ]);
    expect(result.retainedTail).toMatchObject({
      start_message_id: "msg-2",
      start_part_index: 0,
      strategy: "token_budgeted_tail_v1",
    });
  });

  it("splits a single large assistant message by part index", () => {
    const messages: UIMessage[] = [
      {
        id: "assistant-1",
        role: "assistant",
        parts: [
          {
            type: "tool-run_terminal_cmd",
            state: "output-available",
            output: "old ".repeat(800),
          } as any,
          {
            type: "tool-run_terminal_cmd",
            state: "output-available",
            output: "middle",
          } as any,
          { type: "text", text: "latest result" },
        ],
      },
    ];

    const result = selectRetainedTailForSummarization(messages, {
      budgetTokens: 20,
    });

    expect(result.cutoffMessageId).toBe("assistant-1");
    expect(result.retainedTail).toMatchObject({
      start_message_id: "assistant-1",
      start_part_index: 1,
    });
    expect(result.headMessages).toHaveLength(1);
    expect(result.headMessages[0].parts).toHaveLength(1);
    expect(result.tailMessages).toHaveLength(1);
    expect(result.tailMessages[0].parts).toHaveLength(2);
  });

  it("omits an oversized latest tool part from the retained tail", () => {
    const hugeOutput = "secret-output ".repeat(10_000);
    const messages: UIMessage[] = [
      {
        id: "assistant-1",
        role: "assistant",
        parts: [
          {
            type: "tool-run_terminal_cmd",
            input: { command: "cat large.log" },
            state: "output-available",
            output: hugeOutput,
          } as any,
        ],
      },
    ];

    const result = selectRetainedTailForSummarization(messages, {
      budgetTokens: 128,
    });

    expect(result.cutoffMessageId).toBe("assistant-1");
    expect(result.headMessages).toEqual(messages);
    expect(result.retainedTail).toBeUndefined();
    expect(result.tailMessages).toEqual([]);
  });

  it("keeps later text without converting oversized tool output to text", () => {
    const hugeOutput = "secret-output ".repeat(10_000);
    const messages: UIMessage[] = [
      {
        id: "assistant-1",
        role: "assistant",
        parts: [
          {
            type: "tool-run_terminal_cmd",
            input: { command: "cat large.log" },
            state: "output-available",
            output: hugeOutput,
          } as any,
          { type: "text", text: "latest result" },
        ],
      },
    ];

    const result = selectRetainedTailForSummarization(messages, {
      budgetTokens: safeCountTokens("latest result"),
    });

    expect(result.retainedTail).toMatchObject({
      start_message_id: "assistant-1",
      start_part_index: 1,
      projected_part_count: 0,
    });
    expect(result.headMessages[0].parts).toEqual(messages[0].parts.slice(0, 1));
    expect(result.tailMessages[0].parts).toEqual([
      { type: "text", text: "latest result" },
    ]);
    expect(JSON.stringify(result.tailMessages)).not.toContain("secret-output");
    expect(JSON.stringify(result.tailMessages)).not.toContain("retained tail");
  });

  it("uses neutral wording when shortening oversized text", () => {
    const messages = [
      textMessage("assistant-1", "assistant", "important detail ".repeat(500)),
    ];

    const result = selectRetainedTailForSummarization(messages, {
      budgetTokens: 64,
    });
    const retainedText = (result.tailMessages[0].parts[0] as { text: string })
      .text;

    expect(result.retainedTail?.projected_part_count).toBe(1);
    expect(retainedText).toContain("Earlier text shortened");
    expect(retainedText).not.toContain("retained tail");
  });

  it("omits reasoning and status-only parts from the retained tail", () => {
    const messages: UIMessage[] = [
      {
        id: "assistant-1",
        role: "assistant",
        parts: [
          { type: "step-start" } as any,
          { type: "reasoning", text: "private reasoning" } as any,
          { type: "data-summarization", data: { status: "completed" } } as any,
          { type: "text", text: "visible result" },
        ],
      },
    ];

    const result = selectRetainedTailForSummarization(messages, {
      budgetTokens: 50,
    });

    expect(result.tailMessages[0].parts).toEqual([
      { type: "text", text: "visible result" },
    ]);
  });

  it("does not retain older parts past the contiguous suffix budget", () => {
    const messages: UIMessage[] = [
      {
        id: "assistant-1",
        role: "assistant",
        parts: [
          { type: "text", text: "older candidate" },
          {
            type: "custom-large-part",
            payload: "huge ".repeat(10_000),
          } as any,
          { type: "text", text: "latest" },
        ],
      },
    ];

    const result = selectRetainedTailForSummarization(messages, {
      budgetTokens: safeCountTokens("latest"),
    });

    expect(result.retainedTail).toMatchObject({
      start_message_id: "assistant-1",
      start_part_index: 2,
    });
    expect(result.headMessages[0].parts).toEqual(messages[0].parts.slice(0, 2));
    expect(result.tailMessages[0].parts).toEqual([
      { type: "text", text: "latest" },
    ]);
  });

  it("reconstructs a persisted tail from start message and part index", () => {
    const messages: UIMessage[] = [
      textMessage("msg-1", "user", "summary-covered"),
      {
        id: "assistant-1",
        role: "assistant",
        parts: [
          { type: "text", text: "old part" },
          { type: "text", text: "retained part" },
        ],
      },
      textMessage("msg-3", "user", "new followup"),
    ];

    const projected = projectRetainedTailFromMessages(
      messages,
      {
        start_message_id: "assistant-1",
        start_part_index: 1,
        budget_tokens: 100,
        retained_tokens: 0,
        retained_message_count: 0,
        retained_part_count: 0,
        projected_part_count: 0,
        strategy: "token_budgeted_tail_v1",
      },
      { budgetTokens: 100 },
    );

    expect(projected.map((message) => message.id)).toEqual([
      "assistant-1",
      "msg-3",
    ]);
    expect(projected[0].parts).toEqual([
      { type: "text", text: "retained part" },
    ]);
  });

  it("budgets oversized messages in a single backward pass without serializing dropped older parts", () => {
    let droppedReads = 0;
    let keptReads = 0;

    const droppedParts = Array.from({ length: 120 }, (_, i) => {
      const part: Record<string, unknown> = {
        type: "tool-run_terminal_cmd",
        toolCallId: `old-${i}`,
        state: "output-available",
      };
      Object.defineProperty(part, "output", {
        enumerable: true,
        get() {
          droppedReads++;
          return { result: `old output ${i} `.repeat(40) };
        },
      });
      return part;
    });

    const keptPart: Record<string, unknown> = {
      type: "tool-run_terminal_cmd",
      toolCallId: "newest",
      state: "output-available",
    };
    Object.defineProperty(keptPart, "output", {
      enumerable: true,
      get() {
        keptReads++;
        return { result: "recent finding" };
      },
    });

    const latestPart: Record<string, unknown> = {
      type: "tool-run_terminal_cmd",
      toolCallId: "latest",
      state: "output-available",
    };
    Object.defineProperty(latestPart, "output", {
      enumerable: true,
      get() {
        keptReads++;
        return { result: "latest output" };
      },
    });

    const messages: UIMessage[] = [
      {
        id: "assistant-big",
        role: "assistant",
        parts: [...droppedParts, keptPart, latestPart] as any,
      },
    ];

    const budgetForLastTwo =
      safeCountTokens(JSON.stringify(keptPart)) +
      safeCountTokens(JSON.stringify(latestPart));
    keptReads = 0;

    const result = selectRetainedTailForSummarization(messages, {
      budgetTokens: budgetForLastTwo,
    });

    // Only the 2 retained parts are inspected once each; dropped older parts are never serialized.
    expect(droppedReads).toBe(0);
    expect(keptReads).toBe(2);
    expect(result.retainedTail).toMatchObject({
      start_message_id: "assistant-big",
      start_part_index: 120,
      retained_part_count: 2,
    });
    expect(result.tailMessages[0].parts).toHaveLength(2);
    expect(
      result.tailMessages[0].parts.map(
        (part) => (part as { toolCallId?: string }).toolCallId,
      ),
    ).toEqual(["newest", "latest"]);
  });

  it("retains known zero-token parts when the whole message fits at budget zero, without inspecting dropped older parts", () => {
    const fileId = "file-zero" as any;
    const filePart = {
      type: "file" as const,
      fileId,
      mediaType: "text/plain",
      url: "https://example.com/empty.txt",
    };
    const latestText = {
      type: "text" as const,
      text: "exact budget tail message content",
    };
    const exactBudget = safeCountTokens(latestText.text);
    const fileTokens = { [fileId]: 0 } as any;

    const wholeMessages: UIMessage[] = [
      {
        id: "msg-whole",
        role: "user",
        parts: [filePart as any, latestText],
      },
    ];

    const wholeSelection = selectRetainedTailForSummarization(wholeMessages, {
      budgetTokens: exactBudget,
      fileTokens,
    });
    expect(wholeSelection.headMessages).toEqual([]);
    expect(wholeSelection.retainedTail).toMatchObject({
      start_message_id: "msg-whole",
      start_part_index: 0,
      retained_part_count: 2,
    });
    expect(wholeSelection.tailMessages[0].parts).toEqual([
      filePart,
      latestText,
    ]);

    const projected = projectMessagesToTokenBudget(wholeMessages, {
      budgetTokens: exactBudget,
      fileTokens,
    });
    expect(projected).toHaveLength(1);
    expect(projected[0].parts).toEqual([filePart, latestText]);

    // When an older non-zero part precedes the zero-token part, the message is
    // partial: older dropped parts are still not serialized, while known
    // zero-token parts newer than the cut stay in the tail.
    let droppedReads = 0;
    const droppedOld: Record<string, unknown> = {
      type: "tool-run_terminal_cmd",
      toolCallId: "dropped-old",
      state: "output-available",
    };
    Object.defineProperty(droppedOld, "output", {
      enumerable: true,
      get() {
        droppedReads++;
        return { result: "should never be serialized" };
      },
    });

    const partialMessages: UIMessage[] = [
      {
        id: "msg-partial",
        role: "assistant",
        parts: [droppedOld as any, filePart as any, latestText],
      },
    ];

    const partialSelection = selectRetainedTailForSummarization(
      partialMessages,
      {
        budgetTokens: exactBudget,
        fileTokens,
      },
    );
    expect(droppedReads).toBe(0);
    expect(partialSelection.retainedTail).toMatchObject({
      start_message_id: "msg-partial",
      start_part_index: 1,
      retained_part_count: 2,
    });
    expect(partialSelection.tailMessages[0].parts).toEqual([
      filePart,
      latestText,
    ]);
    expect(partialSelection.headMessages).toHaveLength(1);
    expect(partialSelection.headMessages[0].parts).toHaveLength(1);
  });

  it("continues scanning older parts when a projected overflow part leaves remaining budget", () => {
    const scopePart = { type: "text" as const, text: "scope" };
    const overflowPart = { type: "text" as const, text: "a\n".repeat(1000) };
    const messages: UIMessage[] = [
      {
        id: "msg-projected",
        role: "assistant",
        parts: [scopePart, overflowPart],
      },
    ];

    const selection = selectRetainedTailForSummarization(messages, {
      budgetTokens: 16,
    });
    expect(selection.headMessages).toEqual([]);
    expect(selection.retainedTail).toMatchObject({
      start_message_id: "msg-projected",
      start_part_index: 0,
      retained_part_count: 2,
      projected_part_count: 1,
    });
    expect(selection.tailMessages[0].parts[0]).toEqual(scopePart);
    const projectedPart = selection.tailMessages[0].parts[1] as {
      type: string;
      text: string;
    };
    expect(projectedPart.type).toBe("text");
    expect(projectedPart.text).toContain("[Earlier text shortened]");
    const retainedTotalTokens =
      safeCountTokens(scopePart.text) + safeCountTokens(projectedPart.text);
    expect(retainedTotalTokens).toBeLessThanOrEqual(16);
    expect(selection.retainedTail?.retained_tokens).toBe(retainedTotalTokens);
  });

  it("preserves data-agent-steer parts while omitting status data parts and malformed steers", () => {
    const validSteer = createAgentSteerPart({
      id: "steer-1",
      text: "Only test staging.example.test and skip production.",
    });
    const messages: UIMessage[] = [
      {
        id: "assistant-steer",
        role: "assistant",
        parts: [
          { type: "data-status", data: { detail: "ephemeral" } } as any,
          { type: "data-context-usage", data: { ratio: 0.9 } } as any,
          {
            type: "data-agent-steer",
            id: "broken",
            data: { id: "broken" },
          } as any,
          validSteer as any,
          { type: "text", text: "Acknowledged, staying on staging." },
        ],
      },
    ];

    const selection = selectRetainedTailForSummarization(messages, {
      budgetTokens: 200,
    });
    expect(selection.tailMessages[0].parts).toEqual([
      validSteer,
      { type: "text", text: "Acknowledged, staying on staging." },
    ]);

    const reloaded = projectRetainedTailFromMessages(
      messages,
      selection.retainedTail!,
      { budgetTokens: 200 },
    );
    expect(reloaded[0].parts).toEqual([
      validSteer,
      { type: "text", text: "Acknowledged, staying on staging." },
    ]);

    const split = splitAgentSteerMessages(reloaded);
    expect(split).toHaveLength(2);
    expect(split[0]).toMatchObject({
      role: "user",
      parts: [
        {
          type: "text",
          text: "Only test staging.example.test and skip production.",
        },
      ],
    });
  });

  it("preserves internal step-start boundaries during summary tail selection and reload without leaking edge markers", async () => {
    const stepTool = (id: string, output = "ok") =>
      ({
        type: "tool-run_terminal_cmd",
        toolCallId: id,
        state: "output-available",
        input: { command: `cmd-${id}` },
        output: { stdout: output },
      }) as any;

    const messages: UIMessage[] = [
      {
        id: "assistant-steps",
        role: "assistant",
        parts: [
          { type: "step-start" } as any,
          stepTool("old", "huge ".repeat(1_000)),
          { type: "step-start" } as any,
          stepTool("step-1"),
          { type: "step-start" } as any,
          { type: "reasoning", text: "private" } as any,
          { type: "step-start" } as any,
          stepTool("step-2"),
          { type: "step-start" } as any,
        ],
      },
    ];

    const selection = selectRetainedTailForSummarization(messages, {
      budgetTokens: 500,
    });
    expect(selection.retainedTail).toMatchObject({
      start_message_id: "assistant-steps",
      start_part_index: 3,
      retained_part_count: 2,
    });
    expect(selection.tailMessages[0].parts).toEqual([
      stepTool("step-1"),
      { type: "step-start" },
      stepTool("step-2"),
    ]);

    const reloaded = projectRetainedTailFromMessages(
      messages,
      selection.retainedTail!,
      { budgetTokens: 500 },
    );
    expect(reloaded[0].parts).toEqual([
      stepTool("step-1"),
      { type: "step-start" },
      stepTool("step-2"),
    ]);

    const { convertToModelMessages } = jest.requireActual(
      "ai",
    ) as typeof import("ai");
    const { getProviderToolCallDiagnostics } =
      await import("@/lib/chat/provider-tool-call-batches");
    const model = await convertToModelMessages(reloaded);
    expect(getProviderToolCallDiagnostics(model)).toMatchObject({
      max_tool_calls_per_assistant: 1,
      unmatched_tool_call_count: 0,
      unmatched_tool_result_count: 0,
    });
  });

  it("keeps original part coordinates aligned when removeDuplicateToolParts drops duplicate dynamic-tool parts", () => {
    const rawParts: UIMessage["parts"] = [];
    for (let i = 0; i < 45; i++) {
      rawParts.push({
        type: "tool-run_terminal_cmd",
        toolCallId: `call-${i}`,
        state: "output-available",
        input: { command: `cmd-${i}` },
        output: `out-${i} ` + "detail ".repeat(20),
      } as any);
    }
    // Insert duplicate dynamic-tool parts before the final raw part (index 49).
    for (let j = 0; j < 4; j++) {
      rawParts.push({
        type: "dynamic-tool",
        toolName: "run_terminal_cmd",
        toolCallId: `call-${40 + j}`,
        state: "output-available",
        input: { command: `cmd-${40 + j}` },
        output: `dup-${j}`,
      } as any);
    }
    rawParts.push({ type: "text", text: "final conclusion" });
    expect(rawParts).toHaveLength(50);

    const rawMessage: UIMessage = {
      id: "msg-dup",
      role: "assistant",
      parts: rawParts,
    };
    const reloaded = projectRetainedTailFromMessages(
      [rawMessage],
      {
        start_message_id: "msg-dup",
        start_part_index: 4,
        budget_tokens: 100_000,
        retained_tokens: 1_000,
        retained_message_count: 1,
        retained_part_count: 46,
        projected_part_count: 0,
        strategy: "token_budgeted_tail_v1",
      },
      { budgetTokens: 100_000, preserveStepStarts: true },
    );
    const deduped = removeDuplicateToolParts(reloaded);
    expect(deduped[0].parts).toHaveLength(42);

    const nextSelection = selectRetainedTailForSummarization(deduped, {
      budgetTokens: 20,
      preserveStepStarts: true,
    });
    expect(nextSelection.retainedTail).toMatchObject({
      start_message_id: "msg-dup",
      start_part_index: 49,
    });
  });
});
