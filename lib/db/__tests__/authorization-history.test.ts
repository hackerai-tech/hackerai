/** @jest-environment node */
/**
 * What may authorize work in the turn after a checkpoint is saved: the real
 * save, reload and consumers, over an in-memory copy of the chat.
 */
import type { UIMessage } from "ai";
import { getFunctionName } from "convex/server";

process.env.NEXT_PUBLIC_CONVEX_URL = "https://example.convex.cloud";

type Summary = {
  summary_text: string;
  summary_up_to_message_id: string;
  retained_tail?: unknown;
};
const mockChat: {
  messages: UIMessage[];
  summary: Summary | null;
  historyReadAt?: number;
  failFullRead: boolean;
} = { messages: [], summary: null, failFullRead: false };

jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: jest.fn(), error: jest.fn(), warn: jest.fn() },
}));
jest.mock("convex/browser", () => ({
  ConvexHttpClient: class {
    async query(ref: never, args: any) {
      switch (getFunctionName(ref)) {
        case "chats:getChatById":
          return {
            id: "chat-1",
            user_id: "user-1",
            ...(mockChat.summary && { latest_summary_id: "summary-1" }),
          };
        case "chats:getLatestSummaryForBackend":
          return mockChat.summary;
        case "messages:getMessagesPageForBackend": {
          if (mockChat.failFullRead && !args.stopAtMessageId)
            throw new Error("read failed");
          const newestFirst = [...mockChat.messages].reverse();
          const stop = newestFirst.findIndex(
            (message) => message.id === args.stopAtMessageId,
          );
          const rows = stop < 0 ? newestFirst : newestFirst.slice(0, stop + 1);
          const start = Number(args.paginationOpts.cursor ?? 0);
          const end = start + args.paginationOpts.numItems;
          return {
            page: rows.slice(start, end),
            fileTokens: [],
            isDone: end >= rows.length,
            continueCursor: end >= rows.length ? null : String(end),
          };
        }
      }
    }
    async mutation(ref: never, args: any) {
      if (getFunctionName(ref) === "chats:saveLatestSummary") {
        mockChat.summary = {
          summary_text: args.summaryText,
          summary_up_to_message_id: args.summaryUpToMessageId,
          retained_tail: args.metadata.retainedTail,
        };
        mockChat.historyReadAt = args.metadata.historyReadAt;
      }
      return null;
    }
  },
}));

import {
  currentUserRequest,
  findingCheckUserScope,
} from "@/lib/ai/tools/finding-check";
import { extractAgentAutoReviewAuthorizationContext } from "@/lib/chat/agent-auto-review";
import {
  compactMessageForStorage,
  estimateSerializedSizeBytes,
} from "@/lib/chat/compaction/storage-compaction";
import {
  carryCheckpointToNextResponse,
  persistLatestInRunCompactionAfterSave,
} from "@/lib/chat/summarization/in-run-persistence";
import { getAuthorizationHistory, getMessagesByChatId } from "../actions";

const SCOPE = "Test app.example.test only. Never touch /billing.";
const text = (value: string) => ({ type: "text" as const, text: value });
const user = (id: string, value: string): UIMessage => ({
  id,
  role: "user",
  parts: [text(value)],
});
/** A long answer whose run saved a checkpoint halfway through. */
const answerWith = (steer: string, reply: string) =>
  ({
    id: "answer-1",
    role: "assistant",
    parts: [
      { type: "step-start" },
      text("AGENT early work"),
      {
        type: "data-agent-steer",
        id: "steer-1",
        data: { id: "steer-1", text: steer },
      },
      {
        type: "tool-wait_for_user",
        toolCallId: "wait-1",
        state: "output-available",
        input: {},
        output: { reply },
      },
      { type: "data-summarization", id: "summarization-status-1", data: {} },
      { type: "step-start" },
      text("AGENT final answer"),
    ],
  }) as unknown as UIMessage;
const answer = answerWith("Skip /exports too", "Use the staging account");

/** What storage keeps of an answer that is `overBytes` over its size limit. */
const storedOver = (message: UIMessage, overBytes: number) =>
  compactMessageForStorage(message, {
    softLimitBytes: estimateSerializedSizeBytes(message.parts) - overBytes,
  }).message;

const checkpoint = {
  checkpointText: "AGENT checkpoint",
  summaryText: "AGENT checkpoint",
  summarizationMarkerId: "summarization-status-1",
  atStep: 1,
  historyReadAt: 1_000,
};
const saveCheckpoint = (saved = answer, reached = checkpoint) =>
  persistLatestInRunCompactionAfterSave({
    chatId: "chat-1",
    savedMessageId: saved.id,
    rawParts: saved.parts,
    savedParts: saved.parts,
    checkpoint: reached,
    maxTokens: 200_000,
  });

/** What the next Agent turn loads, as the worker does. */
const loadNextTurn = async () => {
  const fetched = await getMessagesByChatId({
    chatId: "chat-1",
    userId: "user-1",
    subscription: "pro",
    newMessages: [],
    mode: "agent",
  });
  const authorization = await getAuthorizationHistory({
    chatId: "chat-1",
    userId: "user-1",
    hasSummary: Boolean(fetched.chat?.latest_summary_id),
    modelHistory: {
      messages: fetched.truncatedMessages,
      historyTruncated: fetched.historyTruncated,
    },
  });
  const options = { historyTruncated: authorization.historyTruncated };
  return {
    modelHistory: fetched.truncatedMessages,
    autoReview: extractAgentAutoReviewAuthorizationContext(
      authorization.messages,
      options,
    ),
    checkScope: findingCheckUserScope(authorization.messages, [], options),
    currentRequest: currentUserRequest(authorization.messages, []),
  };
};

beforeEach(async () => {
  jest.spyOn(console, "warn").mockImplementation(() => {});
  mockChat.failFullRead = false;
  mockChat.summary = null;
  mockChat.messages = [user("user-1", SCOPE), answer];
  await saveCheckpoint();
  mockChat.messages.push(user("user-2", "Now test /profile"));
});
afterEach(() => jest.restoreAllMocks());

it.each([true, false])(
  "gives Approve for me and finding checks everything the user wrote, in order (checkpoint saved: %s)",
  async (checkpointSaved) => {
    if (!checkpointSaved) mockChat.summary = null;
    const turn = await loadNextTurn();
    // The model resumes from the checkpoint, without the first request.
    expect(JSON.stringify(turn.modelHistory).includes(SCOPE)).toBe(
      !checkpointSaved,
    );

    const written = [
      SCOPE,
      "Skip /exports too",
      "Use the staging account",
      "Now test /profile",
    ];
    for (const scope of [turn.autoReview.text, turn.checkScope!]) {
      const positions = written.map((words) => scope.indexOf(words));
      expect(positions).not.toContain(-1);
      expect(positions).toEqual([...positions].sort((a, b) => a - b));
      expect(scope).not.toContain("AGENT");
    }
    expect(turn.autoReview.complete).toBe(true);
    expect(turn.currentRequest).toBe("Now test /profile");
  },
);

/** The answer with the reply first, then `between`, then the instruction. */
const replyFirst = (...between: unknown[]) =>
  ({
    ...answer,
    parts: [answer.parts[0], answer.parts[3], ...between, answer.parts[2]],
  }) as UIMessage;

it("keeps the order of a reply and an instruction the Agent read one step later", async () => {
  mockChat.messages[1] = replyFirst({ type: "step-start" }, text("AGENT"));
  const { autoReview, checkScope } = await loadNextTurn();
  expect(autoReview.complete).toBe(true);
  for (const scope of [autoReview.text, checkScope!]) {
    const reply = scope.indexOf("Use the staging account");
    expect(reply).toBeGreaterThan(-1);
    expect(scope.indexOf("Skip /exports too")).toBeGreaterThan(reply);
  }
});

it.each([true, false])(
  "a recovery after the checkpoint loses no later work (Stop saved the interrupted answer: %s)",
  async (stopSavedIt) => {
    const next = {
      id: "answer-2",
      role: "assistant",
      parts: [{ type: "step-start" }, text("AGENT recovered answer")],
    } as UIMessage;
    mockChat.summary = null;
    mockChat.historyReadAt = undefined;
    mockChat.messages = [
      user("user-1", SCOPE),
      ...(stopSavedIt ? [answer] : []),
      next,
    ];
    await saveCheckpoint(
      next,
      carryCheckpointToNextResponse(checkpoint, {
        messageId: answer.id,
        userId: "user-1",
      }),
    );
    mockChat.messages.push(user("user-2", "Now test /profile"));

    const history = JSON.stringify((await loadNextTurn()).modelHistory);
    expect(history).toContain("AGENT recovered answer");
    // The save can then tell which messages the run never read.
    if (!stopSavedIt) expect(mockChat.historyReadAt).toBe(1_000);
    // The checkpoint stands in for an answer that was never saved.
    expect(history).toContain(
      stopSavedIt ? "AGENT final answer" : "AGENT checkpoint",
    );
  },
);

it.each<[string, () => void]>([
  [
    "an instruction may have been sent before the reply it is saved after",
    () => {
      mockChat.messages[1] = replyFirst();
    },
  ],
  [
    "the chat is longer than the history bound",
    () => {
      mockChat.messages.unshift(
        ...Array.from({ length: 400 }, (_, n) => user(`old-${n}`, `old ${n}`)),
      );
    },
  ],
  [
    "storage shortened an instruction sent while the Agent worked",
    () => {
      mockChat.messages[1] = storedOver(
        answerWith(`${"a".repeat(2_000)} Skip /exports`, "Yes"),
        200,
      );
    },
  ],
  [
    "storage shortened a reply to the Agent",
    () => {
      mockChat.messages[1] = storedOver(
        answerWith("Yes", `${"a".repeat(2_000)} Skip /exports`),
        200,
      );
    },
  ],
  [
    "storage dropped the instructions with the oldest part of the answer",
    () => {
      mockChat.messages[1] = storedOver(answer, 420);
      // The loss stays known when the same answer is saved again.
      mockChat.messages[1] = storedOver(mockChat.messages[1], 60);
    },
  ],
  [
    "the saved messages cannot be read",
    () => {
      mockChat.failFullRead = true;
    },
  ],
])("does not claim the whole scope when %s", async (_case, arrange) => {
  arrange();
  const turn = await loadNextTurn();
  expect(turn.autoReview.complete).toBe(false);
  expect(turn.checkScope).toBeUndefined();
});
