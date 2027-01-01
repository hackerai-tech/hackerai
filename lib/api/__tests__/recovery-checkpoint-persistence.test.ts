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
let mockSavedByStop: string[] = [];
jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("@/lib/db/actions", () => ({
  saveChatSummary: (...args: unknown[]) => mockSaveChatSummary(...args),
  isRecentMessageSaved: async ({ messageIds }: { messageIds: string[] }) =>
    messageIds.some((id) => mockSavedByStop.includes(id)),
}));

import {
  carryCheckpointToNextResponse,
  persistLatestInRunCompactionAfterSave,
  type InRunCompactionCheckpoint,
} from "@/lib/chat/summarization/in-run-persistence";

/**
 * Each caller's reset with, as written, the loop that saves the kept response
 * or the branches that choose what the next response continues from.
 */
function recoveryCode(file: string, part: "save" | "branches"): string[] {
  const source = ts.createSourceFile(
    file,
    fs.readFileSync(path.resolve(__dirname, file), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const found: string[] = [];
  const findCode = (node: ts.Node): ts.Node | undefined =>
    (
      part === "save"
        ? ts.isForOfStatement(node) &&
          node.getText(source).includes("extraFileIds: preservedFileIds")
        : ts.isIfStatement(node) &&
          node.getText(source).includes("imageRecovery.messages")
    )
      ? node
      : ts.forEachChild(node, findCode);
  const visit = (node: ts.Node) => {
    if (ts.isBlock(node)) {
      const reset = node.statements.findIndex(
        (statement) =>
          statement.getText(source) === "resetAgentStreamStateForRetry(state);",
      );
      const code =
        reset < 0
          ? undefined
          : node.statements.slice(reset).map(findCode).find(Boolean);
      if (code)
        found.push(
          [
            ...node.statements
              .slice(0, reset + 1)
              .filter((statement) =>
                /latestInRunCompaction|^resetAgent/.test(
                  statement.getText(source),
                ),
              ),
            code,
            // What the recovery does when it kept no response to save.
            ...node.statements
              .slice(reset + 1)
              .filter(
                (statement) =>
                  ts.isIfStatement(statement) &&
                  statement.pos >= code.end &&
                  statement
                    .getText(source)
                    .includes("carryCheckpointToNextResponse"),
              ),
          ]
            .map((statement) => statement.getText(source))
            .join("\n"),
        );
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found.map(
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

beforeEach(() => {
  mockSaveChatSummary.mockReset();
  mockSavedByStop = [];
});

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
      recoveryCode(file, "save")[index],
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

it("hands the checkpoint on when a second Agent recovery has no response to keep", async () => {
  const state: Record<string, unknown> = {
    latestInRunCompaction: carryCheckpointToNextResponse(
      {
        checkpointText: "CHECKPOINT",
        summaryText: "CHECKPOINT",
        summarizationMarkerId: marker.id,
        atStep: 1,
      },
      { messageId: kept.id, userId: "user" },
    ),
  };
  const saveMessage = jest.fn();
  const dependencies = {
    state,
    resetAgentStreamStateForRetry: (target: typeof state) => {
      target.latestInRunCompaction = undefined;
    },
    nextContinuation: { messages: [] },
    saveMessage,
    carryCheckpointToNextResponse,
    retryMessageId: "failed-retry",
    userId: "user",
  };
  const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
  await new AsyncFunction(
    ...Object.keys(dependencies),
    recoveryCode("../../../trigger/agent-long.ts", "save")[1],
  )(...Object.values(dependencies));
  expect(saveMessage).not.toHaveBeenCalled();

  const checkpoint = state.latestInRunCompaction as InRunCompactionCheckpoint;
  expect(checkpoint?.checkpointText).toBe("CHECKPOINT");
  const saveNext = () =>
    persistLatestInRunCompactionAfterSave({
      chatId: "chat",
      savedMessageId: "next-response",
      rawParts: kept.parts,
      savedParts: kept.parts,
      checkpoint,
      maxTokens: 200_000,
    });
  // Stop may have saved either response that was interrupted.
  for (const id of [kept.id, "failed-retry"]) {
    mockSavedByStop = [id];
    await saveNext();
  }
  expect(mockSaveChatSummary).not.toHaveBeenCalled();
  mockSavedByStop = [];
  await saveNext();
  expect(mockSaveChatSummary).toHaveBeenCalledTimes(1);
});

it("covers every recovery that saves a kept response", () => {
  expect(callers.map(([, file]) => recoveryCode(file, "save").length)).toEqual(
    callers.map(([, , count]) => count),
  );
});

it.each([
  ["Ask", "../chat-handler.ts", "an empty answer", true],
  ["Ask", "../chat-handler.ts", "rejected images", true],
  ["Ask", "../chat-handler.ts", "a full replay", false],
  ["Agent", "../../../trigger/agent-long.ts", "rejected images", true],
  ["Agent", "../../../trigger/agent-long.ts", "a full replay", false],
])(
  "%s (%s) after %s: the next response gets the checkpoint of unsaved work it continues: %s",
  async (_caller, file, cause, continues) => {
    const state: Record<string, unknown> = {
      finalMessages: [],
      latestInRunCompaction: {
        checkpointText: "CHECKPOINT",
        summaryText: "CHECKPOINT",
        summarizationMarkerId: marker.id,
        atStep: 1,
        uncoveredStepCount: 1,
        uncoveredToolCallIds: ["before"],
      },
    };
    const dependencies = {
      state,
      resetAgentStreamStateForRetry: (target: typeof state) => {
        target.latestInRunCompaction = undefined;
      },
      carryCheckpointToNextResponse,
      assistantMessageId: kept.id,
      userId: "user",
      emptyResponseContinuation:
        cause === "an empty answer"
          ? {
              messages: [kept],
              preservedCompletedToolCount: 2,
              preservedUnknownToolCount: 0,
            }
          : undefined,
      shouldRetryWithoutImageToolResults: cause === "rejected images",
      imageRecovery: { messages: [kept], omittedCount: 1 },
      finishContinuation: undefined,
      loopContinuation: undefined,
      providerDisconnectContinuation: undefined,
      refusalContinuation: undefined,
      shouldRetryWithVisionSummary: false,
      shouldRecoverAbliterationStreamError: false,
      loopTriggeredRetry: false,
      shouldRetryNonDurableOutputLimit: false,
      getProviderRetryUsageOptions: () => ({}),
      usageTracker: { prepareModelRetry: jest.fn() },
      stripAgentLongHeartbeatParts: (message: UIMessage) => message,
      omitTrailingStepStartAssistantMessage: (messages: UIMessage[]) =>
        messages,
      generateId: () => "continuation",
      PROVIDER_DISCONNECT_CONTINUATION_PROMPT: "Continue",
    };
    const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
    await new AsyncFunction(
      ...Object.keys(dependencies),
      recoveryCode(file, "branches")[0],
    )(...Object.values(dependencies));
    expect(state.finalMessages).toHaveLength(
      !continues ? 0 : cause === "an empty answer" ? 2 : 1,
    );

    const checkpoint = state.latestInRunCompaction as
      InRunCompactionCheckpoint | undefined;
    expect(checkpoint?.checkpointText).toBe(
      continues ? "CHECKPOINT" : undefined,
    );
    if (!checkpoint) return;
    // The next response shows the earlier badge too. None of its steps are in
    // the checkpoint, so the next turn must read all of them.
    const next = withMarker({ ...kept, id: "next-response" });
    const saveNext = () =>
      persistLatestInRunCompactionAfterSave({
        chatId: "chat",
        savedMessageId: next.id,
        rawParts: next.parts as UIMessage["parts"],
        savedParts: next.parts as UIMessage["parts"],
        checkpoint,
        maxTokens: 200_000,
      });
    // Stop saved the interrupted response: its later steps would be skipped.
    mockSavedByStop = [kept.id];
    await saveNext();
    expect(mockSaveChatSummary).not.toHaveBeenCalled();

    mockSavedByStop = [];
    await saveNext();
    expect(mockSaveChatSummary).toHaveBeenCalledWith(
      expect.objectContaining({
        summaryUpToMessageId: "next-response",
        metadata: expect.objectContaining({
          retainedTail: expect.objectContaining({ start_part_index: 0 }),
        }),
      }),
    );
  },
);
