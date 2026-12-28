/** @jest-environment node */
import { describe, expect, it, jest } from "@jest/globals";
import { jsonSchema, stepCountIs, streamText, type LanguageModel } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { waitForPendingSubagentsOnFinish } from "../parent-finish-wait";

const finishUsage = {
  inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 5, text: 5, reasoning: 0 },
};

const makeModel = (parts: unknown[]) =>
  new MockLanguageModelV3({
    modelId: "mock-model",
    doStream: async () => ({
      stream: new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(part as never);
          controller.close();
        },
      }),
    }),
  });

const collectStreamParts = async (
  model: LanguageModel,
  params: Record<string, unknown> = {},
) => {
  const result = await (model as any).doStream({
    prompt: [{ role: "user", content: [{ type: "text", text: "Go" }] }],
    tools: [
      {
        type: "function",
        name: "wait_for_agents",
        inputSchema: { type: "object", properties: {} },
      },
    ],
    ...params,
  });
  const collected: Array<Record<string, unknown>> = [];
  const reader = result.stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    collected.push(value);
  }
  return collected;
};

describe("waitForPendingSubagentsOnFinish", () => {
  it("turns a normal text-only stop into a wait_for_agents tool call when shouldWait is true", async () => {
    const shouldWait = jest.fn(async () => true);
    const wrapped = waitForPendingSubagentsOnFinish(
      makeModel([
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "Summary so far." },
        { type: "text-end", id: "t1" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: finishUsage,
        },
      ]),
      { shouldWait },
    );

    const parts = await collectStreamParts(wrapped);
    expect(shouldWait).toHaveBeenCalledTimes(1);
    expect(parts.map((part) => part.type)).toEqual([
      "text-start",
      "text-delta",
      "text-end",
      "tool-call",
      "finish",
    ]);
    expect(parts[3]).toMatchObject({
      type: "tool-call",
      toolName: "wait_for_agents",
    });
    expect(JSON.parse(parts[3].input as string)).toEqual({
      reason: "Waiting for active background checks before finishing.",
    });
    expect(parts[4]).toMatchObject({
      type: "finish",
      finishReason: { unified: "tool-calls", raw: "stop" },
    });
  });

  it("leaves the stream untouched when shouldWait returns false", async () => {
    const shouldWait = jest.fn(async () => false);
    const wrapped = waitForPendingSubagentsOnFinish(
      makeModel([
        { type: "text-start", id: "t1" },
        { type: "text-delta", id: "t1", delta: "All done." },
        { type: "text-end", id: "t1" },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: finishUsage,
        },
      ]),
      { shouldWait },
    );

    const parts = await collectStreamParts(wrapped);
    expect(shouldWait).toHaveBeenCalledTimes(1);
    expect(parts.some((part) => part.type === "tool-call")).toBe(false);
    expect(parts.at(-1)).toMatchObject({
      type: "finish",
      finishReason: { unified: "stop", raw: "stop" },
    });
  });

  it("does not intercept steps that already emitted a tool call or error", async () => {
    const shouldWait = jest.fn(async () => true);
    const withTool = waitForPendingSubagentsOnFinish(
      makeModel([
        {
          type: "tool-call",
          toolCallId: "c1",
          toolName: "work",
          input: "{}",
        },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: finishUsage,
        },
      ]),
      { shouldWait },
    );
    const toolParts = await collectStreamParts(withTool);
    expect(shouldWait).not.toHaveBeenCalled();
    expect(toolParts.filter((part) => part.type === "tool-call")).toHaveLength(
      1,
    );

    const withError = waitForPendingSubagentsOnFinish(
      makeModel([
        { type: "error", error: new Error("provider failure") },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: finishUsage,
        },
      ]),
      { shouldWait },
    );
    const errorParts = await collectStreamParts(withError);
    expect(shouldWait).not.toHaveBeenCalled();
    expect(errorParts.some((part) => part.type === "tool-call")).toBe(false);
  });

  it.each(["content-filter", "length", "error"] as const)(
    "does not intercept non-stop finishReason %s",
    async (unified) => {
      const shouldWait = jest.fn(async () => true);
      const wrapped = waitForPendingSubagentsOnFinish(
        makeModel([
          {
            type: "finish",
            finishReason: { unified, raw: unified },
            usage: finishUsage,
          },
        ]),
        { shouldWait },
      );

      const parts = await collectStreamParts(wrapped);
      expect(shouldWait).not.toHaveBeenCalled();
      expect(parts).toHaveLength(1);
      expect(parts[0]).toMatchObject({
        type: "finish",
        finishReason: { unified, raw: unified },
      });
    },
  );

  it("does not intercept when wait_for_agents is unavailable or toolChoice disables it", async () => {
    const shouldWait = jest.fn(async () => true);
    const base = makeModel([
      {
        type: "finish",
        finishReason: { unified: "stop", raw: "stop" },
        usage: finishUsage,
      },
    ]);
    const wrapped = waitForPendingSubagentsOnFinish(base, { shouldWait });

    const noTools = await collectStreamParts(wrapped, { tools: [] });
    expect(noTools.some((part) => part.type === "tool-call")).toBe(false);

    const toolChoiceNone = await collectStreamParts(wrapped, {
      toolChoice: { type: "none" },
    });
    expect(toolChoiceNone.some((part) => part.type === "tool-call")).toBe(
      false,
    );

    const otherToolForced = await collectStreamParts(wrapped, {
      toolChoice: { type: "tool", toolName: "other_tool" },
    });
    expect(otherToolForced.some((part) => part.type === "tool-call")).toBe(
      false,
    );
    expect(shouldWait).not.toHaveBeenCalled();
  });

  it("does not intercept when aborted before or during shouldWait", async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const shouldWaitPre = jest.fn(async () => true);
    const wrappedPre = waitForPendingSubagentsOnFinish(
      makeModel([
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: finishUsage,
        },
      ]),
      { shouldWait: shouldWaitPre },
    );
    const preParts = await collectStreamParts(wrappedPre, {
      abortSignal: preAborted.signal,
    });
    expect(shouldWaitPre).not.toHaveBeenCalled();
    expect(preParts.some((part) => part.type === "tool-call")).toBe(false);

    const midAbort = new AbortController();
    const wrappedMid = waitForPendingSubagentsOnFinish(
      makeModel([
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: finishUsage,
        },
      ]),
      {
        shouldWait: async () => {
          midAbort.abort();
          return true;
        },
      },
    );
    const midParts = await collectStreamParts(wrappedMid, {
      abortSignal: midAbort.signal,
    });
    expect(midParts.some((part) => part.type === "tool-call")).toBe(false);
  });

  it("releases a hanging shouldWait lookup promptly on abort and ignores a late rejection", async () => {
    const controller = new AbortController();
    let rejectLookup!: (error: Error) => void;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const wrapped = waitForPendingSubagentsOnFinish(
        makeModel([
          {
            type: "finish",
            finishReason: { unified: "stop", raw: "stop" },
            usage: finishUsage,
          },
        ]),
        {
          shouldWait: () =>
            new Promise<boolean>((_resolve, reject) => {
              rejectLookup = reject;
              queueMicrotask(() => controller.abort());
            }),
        },
      );

      const parts = await collectStreamParts(wrapped, {
        abortSignal: controller.signal,
      });
      expect(parts.some((part) => part.type === "tool-call")).toBe(false);
      expect(parts.at(-1)).toMatchObject({
        type: "finish",
        finishReason: { unified: "stop", raw: "stop" },
      });

      rejectLookup(new Error("late convex error"));
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("removes its abort listener once shouldWait settles", async () => {
    const controller = new AbortController();
    const removeSpy = jest.spyOn(controller.signal, "removeEventListener");
    const wrapped = waitForPendingSubagentsOnFinish(
      makeModel([
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage: finishUsage,
        },
      ]),
      { shouldWait: async () => false },
    );

    await collectStreamParts(wrapped, { abortSignal: controller.signal });
    expect(removeSpy).toHaveBeenCalledWith("abort", expect.any(Function));
  });

  it("executes the real wait_for_agents tool inside streamText and continues to the next step", async () => {
    let pending = true;
    const waitExecute = jest.fn(async () => {
      pending = false;
      return { wait_outcome: "agent_finished", summary: "Confirmed" };
    });
    let callCount = 0;
    const base = new MockLanguageModelV3({
      modelId: "mock-model",
      doStream: async () => {
        callCount += 1;
        const delta =
          callCount === 1
            ? "Initial summary."
            : "Final summary with check verdict.";
        return {
          stream: new ReadableStream({
            start(controller) {
              controller.enqueue({ type: "text-start", id: `t${callCount}` });
              controller.enqueue({
                type: "text-delta",
                id: `t${callCount}`,
                delta,
              });
              controller.enqueue({ type: "text-end", id: `t${callCount}` });
              controller.enqueue({
                type: "finish",
                finishReason: { unified: "stop", raw: "stop" },
                usage: finishUsage,
              });
              controller.close();
            },
          }),
        };
      },
    });
    const wrapped = waitForPendingSubagentsOnFinish(base, {
      shouldWait: async () => pending,
    });

    const result = streamText({
      model: wrapped,
      prompt: "Run test",
      stopWhen: stepCountIs(5),
      tools: {
        wait_for_agents: {
          inputSchema: jsonSchema({
            type: "object",
            properties: { reason: { type: "string" } },
          }),
          execute: waitExecute,
        },
      },
    });
    await result.consumeStream();

    expect(waitExecute).toHaveBeenCalledTimes(1);
    expect(callCount).toBe(2);
  });
});
