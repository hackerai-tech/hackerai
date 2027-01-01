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
      if (getFunctionName(ref) === "chats:saveLatestSummary")
        mockChat.summary = {
          summary_text: args.summaryText,
          summary_up_to_message_id: args.summaryUpToMessageId,
          retained_tail: args.metadata.retainedTail,
        };
      return null;
    }
  },
}));

import {
  currentUserRequest,
  findingCheckUserScope,
} from "@/lib/ai/tools/finding-check";
import { extractAgentAutoReviewAuthorizationContext } from "@/lib/chat/agent-auto-review";
import { persistLatestInRunCompactionAfterSave } from "@/lib/chat/summarization/in-run-persistence";
import { getAuthorizationHistory, getMessagesByChatId } from "../actions";

const SCOPE = "Test app.example.test only. Never touch /billing.";
const text = (value: string) => ({ type: "text" as const, text: value });
const user = (id: string, value: string): UIMessage => ({
  id,
  role: "user",
  parts: [text(value)],
});
/** A long answer whose run saved a checkpoint halfway through. */
const answer = {
  id: "answer-1",
  role: "assistant",
  parts: [
    { type: "step-start" },
    text("AGENT early work"),
    {
      type: "data-agent-steer",
      id: "steer-1",
      data: { id: "steer-1", text: "Skip /exports too" },
    },
    {
      type: "tool-wait_for_user",
      toolCallId: "wait-1",
      state: "output-available",
      input: {},
      output: { reply: "Use the staging account" },
    },
    { type: "data-summarization", id: "summarization-status-1", data: {} },
    { type: "step-start" },
    text("AGENT final answer"),
  ],
} as unknown as UIMessage;

const saveCheckpoint = () =>
  persistLatestInRunCompactionAfterSave({
    chatId: "chat-1",
    savedMessageId: answer.id,
    rawParts: answer.parts,
    savedParts: answer.parts,
    checkpoint: {
      checkpointText: "AGENT checkpoint",
      summaryText: "AGENT checkpoint",
      summarizationMarkerId: "summarization-status-1",
      atStep: 1,
    },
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

it("keeps the user's own messages for Approve for me and finding checks after a checkpoint is saved", async () => {
  const turn = await loadNextTurn();
  // The model resumes from the checkpoint, without the first request.
  expect(JSON.stringify(turn.modelHistory)).toContain("AGENT checkpoint");
  expect(JSON.stringify(turn.modelHistory)).not.toContain(SCOPE);

  expect(turn.autoReview.complete).toBe(true);
  expect(turn.autoReview.text).toContain(SCOPE);
  expect(turn.autoReview.text).toContain("Now test /profile");
  expect(turn.autoReview.text).not.toContain("AGENT");

  for (const words of [
    SCOPE,
    "Skip /exports too",
    "Use the staging account",
    "Now test /profile",
  ])
    expect(turn.checkScope).toContain(words);
  expect(turn.checkScope).not.toContain("AGENT");
  expect(turn.currentRequest).toBe("Now test /profile");
});

it.each<[string, () => void]>([
  [
    "the chat is longer than the history bound",
    () => {
      mockChat.messages.unshift(
        ...Array.from({ length: 400 }, (_, n) => user(`old-${n}`, `old ${n}`)),
      );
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
