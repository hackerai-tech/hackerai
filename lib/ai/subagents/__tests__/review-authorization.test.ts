/** @jest-environment node */
import {
  extractAgentAutoReviewAuthorizationContext,
  USER_INSTRUCTION_SEPARATOR,
} from "@/lib/chat/agent-auto-review";
import { readSubagentAuthorizationContext } from "../review-authorization";

const mockQuery = jest.fn();
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({
    query: (...args: unknown[]) => mockQuery(...args),
  }),
}));

const CREATED_AT = 100_000;
const scope = "Test app.example.test only.";
const earlier = "Staging is in scope.";
const row = {
  user_id: "user-1",
  chat_id: "chat-1",
  parent_trigger_run_id: "run-parent",
  created_at: CREATED_AT,
  auto_review_authorization_context: extractAgentAutoReviewAuthorizationContext(
    [],
    { followUps: [scope, earlier] },
  ),
};
const words = (...texts: string[]) => texts.join(USER_INSTRUCTION_SEPARATOR);
const sent = (
  ...steers: Array<{ id: string; text: string; createdAt: number }>
) => mockQuery.mockResolvedValue({ steers, needsClaim: false });

beforeEach(() => mockQuery.mockReset());

it("adds follow-ups sent to the parent since the child was created", async () => {
  sent(
    { id: "s1", text: earlier, createdAt: CREATED_AT - 60_000 },
    { id: "s2", text: "Skip /admin.", createdAt: CREATED_AT - 20 },
    // Repeats the first message, but is the user's latest word.
    { id: "s3", text: scope, createdAt: CREATED_AT - 10 },
    { id: "s4", text: "Skip /billing.", createdAt: CREATED_AT + 500 },
  );
  await expect(readSubagentAuthorizationContext(row)).resolves.toMatchObject({
    text: words(scope, earlier, "Skip /admin.", scope, "Skip /billing."),
    complete: true,
  });
  expect(mockQuery.mock.calls[0][1]).toMatchObject({
    userId: "user-1",
    chatId: "chat-1",
    runId: "run-parent",
  });
});

it("keeps the saved words unchanged when nothing new was sent", async () => {
  sent({ id: "s1", text: earlier, createdAt: CREATED_AT - 60_000 });
  await expect(readSubagentAuthorizationContext(row)).resolves.toEqual(
    row.auto_review_authorization_context,
  );
});

it("keeps the saved words when the newest one was sent just before the save", async () => {
  sent({ id: "s1", text: earlier, createdAt: CREATED_AT - 100 });
  await expect(readSubagentAuthorizationContext(row)).resolves.toEqual(
    row.auto_review_authorization_context,
  );
});

it("is incomplete when a follow-up could be older or newer than the last saved words", async () => {
  // Either the saved first message, or a repeat of it sent during the save.
  sent({ id: "s1", text: scope, createdAt: CREATED_AT - 100 });
  await expect(readSubagentAuthorizationContext(row)).resolves.toMatchObject({
    text: words(scope, earlier),
    complete: false,
  });
});

it("is incomplete, so the user is asked, when follow-ups cannot be read", async () => {
  mockQuery.mockRejectedValue(new Error("fetch failed"));
  await expect(readSubagentAuthorizationContext(row)).resolves.toMatchObject({
    text: words(scope, earlier),
    complete: false,
  });
});

it("stays incomplete when the child was saved without the user's words", async () => {
  sent({ id: "s1", text: "Go ahead.", createdAt: CREATED_AT + 1 });
  await expect(
    readSubagentAuthorizationContext({
      ...row,
      auto_review_authorization_context: undefined,
    }),
  ).resolves.toMatchObject({ complete: false });
});
