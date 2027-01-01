/** @jest-environment node */
/**
 * A recovery saves the response it continues from, then starts a new one. The
 * checkpoint that response reached must be saved with it, not with the new one.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { UIMessage } from "ai";

const mockSaveChatSummary = jest.fn();
jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("@/lib/db/actions", () => ({
  saveChatSummary: (...args: unknown[]) => mockSaveChatSummary(...args),
}));

import { persistLatestInRunCompactionAfterSave } from "@/lib/chat/summarization/in-run-persistence";

/** Each caller's reset and the loop that saves the kept response, as written. */
function recoverySaves(file: string): string[] {
  const source = ts.createSourceFile(
    file,
    fs.readFileSync(path.resolve(__dirname, file), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const saves: string[] = [];
  const findLoop = (node: ts.Node): ts.Node | undefined =>
    ts.isForOfStatement(node) &&
    node.getText(source).includes("extraFileIds: preservedFileIds")
      ? node
      : ts.forEachChild(node, findLoop);
  const visit = (node: ts.Node) => {
    if (ts.isBlock(node)) {
      const reset = node.statements.findIndex(
        (statement) =>
          statement.getText(source) === "resetAgentStreamStateForRetry(state);",
      );
      const loop =
        reset < 0
          ? undefined
          : node.statements.slice(reset).map(findLoop).find(Boolean);
      if (loop)
        saves.push(
          [
            ...node.statements
              .slice(0, reset + 1)
              .filter((statement) =>
                /latestInRunCompaction|^resetAgent/.test(
                  statement.getText(source),
                ),
              ),
            loop,
          ]
            .map((statement) => statement.getText(source))
            .join("\n"),
        );
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return saves.map(
    (code) =>
      ts.transpileModule(code, {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      }).outputText,
  );
}

const marker = { type: "data-summarization", id: "summarization-status-1" };
const tool = (id: string) => ({
  type: "tool-run_terminal_cmd",
  toolCallId: id,
  state: "output-available",
  input: {},
  output: id,
});
const kept = {
  id: "kept-response",
  role: "assistant",
  parts: [
    { type: "step-start" },
    tool("before"),
    { type: "step-start" },
    tool("after"),
  ],
} as unknown as UIMessage;
const withMarker = (message: UIMessage) => ({
  ...message,
  parts: [...message.parts.slice(0, 2), marker, ...message.parts.slice(2)],
});

const callers = [
  ["Ask", "../chat-handler.ts", 1],
  ["Agent", "../../../trigger/agent-long.ts", 2],
] as const;
const cases = callers.flatMap(([caller, file, count]) =>
  Array.from({ length: count }, (_, index) => ({ caller, file, index })),
);

beforeEach(() => mockSaveChatSummary.mockReset());

it.each(cases)(
  "$caller saves the checkpoint with the response recovery $index keeps, and not with the next one",
  async ({ file, index }) => {
    const state: Record<string, unknown> = {
      latestInRunCompaction: {
        checkpointText: "CHECKPOINT",
        summaryText: "CHECKPOINT",
        summarizationMarkerId: marker.id,
        atStep: 1,
      },
    };
    const order: string[] = [];
    mockSaveChatSummary.mockImplementation(async () => {
      order.push("checkpoint");
    });
    const continuation = { messages: [kept] };
    const dependencies = {
      state,
      resetAgentStreamStateForRetry: (target: typeof state) => {
        target.latestInRunCompaction = undefined;
      },
      persistLatestInRunCompactionAfterSave,
      loopContinuation: continuation,
      nextContinuation: continuation,
      finishContinuation: undefined,
      providerDisconnectContinuation: undefined,
      refusalContinuation: undefined,
      loopRecoverySourceMessageId: undefined,
      saveMessage: async ({
        message,
        onPersistedParts,
      }: {
        message: UIMessage;
        onPersistedParts?: (parts: UIMessage["parts"]) => void;
      }) => {
        order.push("message");
        onPersistedParts?.(message.parts);
      },
      observeFinish: (_label: string, action: () => unknown) => action(),
      summarizationTracker: {
        processMessageForSave: withMarker,
        withSteerParts: (message: UIMessage) => message,
      },
      trackedProvider: { languageModel: () => ({ modelId: "model" }) },
      preservedFileIds: [],
      chatId: "chat",
      userId: "user",
      ctx: { run: { id: "run" } },
      configuredModelId: "model",
      retryModel: "model",
      mode: "agent",
      subscription: "pro",
      streamStartTime: 0,
      fallbackStartTime: 1,
      finalRetryStartTime: 2,
      ctxMaxTokens: 200_000,
      registerBackgroundRunWork: jest.fn(),
      registerBackgroundStreamWork: jest.fn(),
    };
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    await new AsyncFunction(
      ...Object.keys(dependencies),
      recoverySaves(file)[index],
    )(...Object.values(dependencies));

    // The checkpoint write needs the saved message it points to.
    expect(order).toEqual(["message", "checkpoint"]);
    expect(mockSaveChatSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: "chat",
        summaryText: "CHECKPOINT",
        summaryUpToMessageId: kept.id,
        metadata: expect.objectContaining({
          // The next turn resumes at the step after the checkpoint.
          retainedTail: expect.objectContaining({
            start_message_id: kept.id,
            start_part_index: 2,
          }),
        }),
      }),
    );
    expect(state.latestInRunCompaction).toBeUndefined();
  },
);

it("covers every recovery that saves a kept response", () => {
  expect(callers.map(([, file]) => recoverySaves(file).length)).toEqual(
    callers.map(([, , count]) => count),
  );
});
