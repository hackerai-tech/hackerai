/** @jest-environment node */
import {
  createUIMessageStream,
  readUIMessageStream,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import { finishAgentBudgetTurn } from "../agent-budget-handoff";
import { createProviderErrorDeferral } from "../provider-error-stream";

jest.mock("server-only", () => ({}));

type Input = Parameters<typeof finishAgentBudgetTurn>[0];
const input = (overrides: Partial<Input["state"]> = {}) => {
  const write = jest.fn();
  const messages: UIMessage[] = [
    { id: "current", role: "assistant", parts: [] },
  ];
  const args: Input = {
    state: {
      budgetFinishReason: "usage",
      budgetStepFinish: "stop",
      stoppedDueToBudgetExhaustion: false,
      stoppedDueToStepLimit: false,
      stoppedDueToElapsedTimeout: false,
      stoppedDueToAgentRunSpendCap: false,
      streamFinishReason: "stop",
      lastStepHasText: false,
      ...overrides,
    },
    writer: { write, merge: jest.fn(), onError: jest.fn() },
    messageId: "current",
    messages,
    providerFailed: false,
    canceled: false,
    savedFiles: 0,
    unfinishedTodos: 0,
  };
  return { args, write };
};

it("preserves the actual answer without attributing an estimated limit to billing or natural completion", () => {
  const { args, write } = input({ lastStepHasText: true });
  args.messages[0].parts.push({ type: "text", text: "Here is the result." });
  expect(finishAgentBudgetTurn(args)).toBe("model");
  expect(args.state.streamFinishReason).toBe("budget-wrapup");
  expect(args.messages[0].parts).toHaveLength(1);
  expect(write).not.toHaveBeenCalled();
});

it("leaves an answer delivered before the actual step limit as a normal completion", () => {
  const { args } = input({ budgetFinishReason: "step", lastStepHasText: true });
  args.messages[0].parts.push({ type: "text", text: "All done." });
  expect(finishAgentBudgetTurn(args)).toBe("model");
  expect(args.state.streamFinishReason).toBe("stop");
});

it.each([
  "trigger_platform",
  "active_runtime_budget",
  "local_connection_lost",
  "browser_handoff_abandoned",
  "post_wait_authorization_denied",
  "unattributed",
] as const)(
  "never overrides %s with a concurrent billing fallback",
  (stopSource) => {
    const { args, write } = input({
      stoppedDueToBudgetExhaustion: true,
      streamFinishReason: undefined,
    });
    expect(finishAgentBudgetTurn({ ...args, stopSource })).toBeUndefined();
    expect(args.state.streamFinishReason).toBeUndefined();
    expect(write).not.toHaveBeenCalled();
  },
);

it("keeps an explicit cancellation quiet even if a budget signal arrived first", () => {
  const { args, write } = input({ stoppedDueToBudgetExhaustion: true });
  expect(
    finishAgentBudgetTurn({
      ...args,
      stopSource: "budget_monitor",
      canceled: true,
    }),
  ).toBeUndefined();
  expect(write).not.toHaveBeenCalled();
});

it("preserves completed results and reports only the current run's known counts before the live budget abort", async () => {
  const { args } = input({
    budgetFinishReason: undefined,
    stoppedDueToBudgetExhaustion: true,
    lastStepHasText: true,
  });
  const previous: UIMessage = {
    id: "earlier",
    role: "assistant",
    parts: [{ type: "text", text: "Earlier response." }],
  };
  args.messages.unshift(previous);
  args.messages[1].parts.push(
    { type: "text", text: "Working on this." },
    {
      type: "tool-save",
      toolCallId: "current-call",
      state: "output-available",
      input: {},
      output: { ok: true },
    },
  );
  const chunks: UIMessageChunk[] = [];
  const stream = createUIMessageStream({
    execute: async ({ writer }) => {
      writer.write({ type: "start", messageId: "current" });
      const deferral = createProviderErrorDeferral({ deferAbort: () => true });
      const terminal = deferral.filter<UIMessageChunk>();
      const source = terminal.writable.getWriter();
      writer.merge(terminal.readable);
      await source.write({ type: "abort" });
      // A wrong filter would let the client close before the onFinish callback.
      const result = finishAgentBudgetTurn({
        ...args,
        writer,
        savedFiles: 1,
        unfinishedTodos: 2,
        stopSource: "budget_monitor",
      });
      expect(result).toBe("fallback");
      deferral.release();
      await source.close();
    },
  }).pipeThrough(
    new TransformStream<UIMessageChunk, UIMessageChunk>({
      transform(chunk, controller) {
        chunks.push(chunk);
        controller.enqueue(chunk);
      },
    }),
  );
  let final: UIMessage | undefined;
  for await (const message of readUIMessageStream({
    stream,
    terminateOnError: true,
  }))
    final = message;
  expect(chunks.at(-1)?.type).toBe("abort");
  expect(args.state.streamFinishReason).toBe("budget-exhausted");
  const notice = args.messages[1].parts.at(-1);
  expect(notice).toEqual(
    expect.objectContaining({
      type: "text",
      text: expect.stringMatching(/usage limit.*One file.*2 checklist items/),
    }),
  );
  expect(final?.parts.at(-1)).toEqual(
    expect.objectContaining({ text: (notice as { text: string }).text }),
  );
  expect(args.messages[1].parts[1]).toMatchObject({
    state: "output-available",
    output: { ok: true },
  });
  expect(previous.parts).toHaveLength(1);
});

it.each(["length", "tool-calls", undefined])(
  "does not count a partial answer (%s) as completed when settlement overwrites its finish reason",
  (budgetStepFinish) => {
    const { args } = input({
      stoppedDueToBudgetExhaustion: true,
      streamFinishReason: "budget-exhausted",
      lastStepHasText: true,
      budgetStepFinish,
    });
    args.messages[0].parts.push({ type: "text", text: "Partial report" });
    expect(finishAgentBudgetTurn(args)).toBe("fallback");
    expect(args.messages[0].parts.at(-1)).toMatchObject({
      text: expect.stringContaining("usage limit"),
    });
  },
);

it("keeps an error and any partial text, and adds the handoff without claiming a saved file", () => {
  const { args, write } = input({
    streamFinishReason: "error",
    lastStepHasText: true,
  });
  args.messages[0].parts.push({
    type: "text",
    text: "Draft",
    state: "streaming",
  });
  expect(finishAgentBudgetTurn({ ...args, providerFailed: true })).toBe(
    "fallback",
  );
  expect(args.state.streamFinishReason).toBe("error");
  expect(args.messages[0].parts[0]).toMatchObject({ text: "Draft" });
  expect(write.mock.calls[1][0].delta).not.toMatch(/file|checklist/);
});

it("creates a missing turn for a failed final step without modifying earlier answers", () => {
  const { args } = input({
    budgetFinishReason: "step",
    stoppedDueToStepLimit: true,
  });
  args.messages[0].id = "old";
  expect(finishAgentBudgetTurn(args)).toBe("fallback");
  expect(args.messages[0].parts).toEqual([]);
  expect(args.messages[1]).toMatchObject({
    id: "current",
    parts: [{ text: expect.stringContaining("step limit") }],
  });
  expect(args.state.streamFinishReason).toBe("step-limit");
});
