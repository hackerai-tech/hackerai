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
  user_words_recorded: true,
};
const joined = (...texts: string[]) => texts.join(USER_INSTRUCTION_SEPARATOR);
const word = (
  text: string,
  sinceCreated: number,
  more: { editedAt?: number; withdrawn?: boolean } = {},
) => ({ text, createdAt: CREATED_AT + sinceCreated, ...more });
const told = (words: Array<ReturnType<typeof word>>, complete = true) =>
  mockQuery.mockResolvedValue({ words, complete });

beforeEach(() => mockQuery.mockReset());

it("adds what the user told the run since the child was created", async () => {
  told([
    word(earlier, -60_000),
    // Sent during the save, so the child was created without it.
    word("Skip /admin.", -20),
    // Repeats the first message, but is the user's latest word.
    word(scope, 10),
    word("No, leave /billing alone.", 500),
  ]);
  await expect(readSubagentAuthorizationContext(row)).resolves.toMatchObject({
    text: joined(
      scope,
      earlier,
      "Skip /admin.",
      scope,
      "No, leave /billing alone.",
    ),
    complete: true,
  });
  expect(mockQuery.mock.calls[0][1]).toMatchObject({
    userId: "user-1",
    chatId: "chat-1",
    runId: "run-parent",
  });
});

it("keeps the saved words unchanged when the user said nothing new", async () => {
  for (const words of [[], [word(earlier, -60_000)], [word(earlier, -5)]]) {
    told(words);
    await expect(readSubagentAuthorizationContext(row)).resolves.toEqual(
      row.auto_review_authorization_context,
    );
  }
});

it("puts a word the save never had before the newer saved one", async () => {
  // For example a note the user left in another helper's browser.
  told([word("Skip /admin.", -60_000), word(earlier, -30_000)]);
  await expect(readSubagentAuthorizationContext(row)).resolves.toMatchObject({
    text: joined(scope, "Skip /admin.", earlier),
    complete: true,
  });
});

it("drops a saved message the user took back", async () => {
  told([word(earlier, -60_000, { withdrawn: true }), word("Skip /admin.", 10)]);
  await expect(readSubagentAuthorizationContext(row)).resolves.toMatchObject({
    text: joined(scope, "Skip /admin."),
    complete: true,
  });
});

it("is incomplete when the user edited a message the child may have been created with", async () => {
  told([
    word("Staging is out of scope.", -60_000, { editedAt: CREATED_AT + 10 }),
  ]);
  await expect(readSubagentAuthorizationContext(row)).resolves.toMatchObject({
    complete: false,
  });
});

it("is incomplete for a child from a backend that did not record the user's words", async () => {
  // It can have accepted a reply that this read does not return.
  told([]);
  await expect(
    readSubagentAuthorizationContext({
      ...row,
      user_words_recorded: undefined,
    }),
  ).resolves.toMatchObject({ complete: false });
});

it("is incomplete when a word could be older or newer than the last saved one", async () => {
  // Either the saved first message, or a repeat of it that the save missed.
  told([word(scope, -100)]);
  await expect(readSubagentAuthorizationContext(row)).resolves.toMatchObject({
    complete: false,
  });
});

it.each([
  [
    "the backend does not have this read yet",
    () =>
      mockQuery.mockRejectedValue(
        new Error(
          "Could not find public function for 'agentSteers:listRunUserWordsForBackend'.",
        ),
      ),
  ],
  ["some of them are missing", () => told([], false)],
])("is incomplete, so the user is asked, when %s", async (_case, arrange) => {
  arrange();
  await expect(readSubagentAuthorizationContext(row)).resolves.toMatchObject({
    text: joined(scope, earlier),
    complete: false,
  });
});

it("stays incomplete when the child was saved without the user's words", async () => {
  told([word("Go ahead.", 1)]);
  await expect(
    readSubagentAuthorizationContext({
      ...row,
      auto_review_authorization_context: undefined,
    }),
  ).resolves.toMatchObject({ complete: false });
});
