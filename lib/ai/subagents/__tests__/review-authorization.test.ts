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

const scope = "Test app.example.test only.";
const earlier = "Staging is in scope.";
const joined = (...texts: string[]) => texts.join(USER_INSTRUCTION_SEPARATOR);
/** A child created after the user had told the run `followUps`. */
const child = (...followUps: string[]) => ({
  user_id: "user-1",
  chat_id: "chat-1",
  parent_trigger_run_id: "run-parent",
  auto_review_authorization_context: extractAgentAutoReviewAuthorizationContext(
    [],
    { followUps: [scope, ...followUps] },
  ),
  auto_review_history_chars: scope.length,
});
const told = (
  words: Array<string | { text: string; withdrawn: true }>,
  complete = true,
) =>
  mockQuery.mockResolvedValue({
    words: words.map((word) =>
      typeof word === "string" ? { text: word } : word,
    ),
    complete,
  });
const read = readSubagentAuthorizationContext;

beforeEach(() => mockQuery.mockReset());

it("adds what the user told the run since the child was created", async () => {
  // The last one repeats the first message, but is the user's latest word.
  told([earlier, "No, leave /billing alone.", scope]);
  await expect(read(child(earlier))).resolves.toMatchObject({
    text: joined(scope, earlier, "No, leave /billing alone.", scope),
    complete: true,
  });
  expect(mockQuery.mock.calls[0][1]).toMatchObject({
    userId: "user-1",
    chatId: "chat-1",
    runId: "run-parent",
  });
});

it("keeps the saved words unchanged when the user said nothing new", async () => {
  for (const followUps of [[], [earlier], [earlier, earlier]]) {
    told(followUps);
    const row = child(...followUps);
    await expect(read(row)).resolves.toEqual(
      row.auto_review_authorization_context,
    );
  }
});

it("keeps the run's order for a word the child was created without", async () => {
  // For example a note the user left in another helper's browser.
  told(["Skip /admin.", earlier]);
  await expect(read(child(earlier))).resolves.toMatchObject({
    text: joined(scope, "Skip /admin.", earlier),
    complete: true,
  });
});

it("drops a message the user took back, but not the same words from before the run", async () => {
  told([
    { text: earlier, withdrawn: true },
    { text: scope, withdrawn: true },
  ]);
  await expect(read(child(earlier))).resolves.toMatchObject({
    text: scope,
    complete: true,
  });
});

it.each([
  [
    "a word it was created with is no longer listed",
    // The user edited the message, or an older backend took the reply.
    () => told(["Staging is out of scope."]),
    child(earlier),
  ],
  [
    "one of two equal words is not listed",
    () => told([earlier]),
    child(earlier, earlier),
  ],
  ["the backend cannot return all of them", () => told([], false), child()],
  [
    "the backend does not have this read yet",
    () =>
      mockQuery.mockRejectedValue(
        new Error(
          "Could not find public function for 'agentSteers:listRunUserWordsForBackend'.",
        ),
      ),
    child(),
  ],
  [
    "an older backend created the child",
    () => told([scope]),
    { ...child(), auto_review_history_chars: undefined },
  ],
  [
    "it was created without the user's words",
    () => told(["Go ahead."]),
    { ...child(), auto_review_authorization_context: undefined },
  ],
])(
  "is incomplete, so the user is asked, when %s",
  async (_case, arrange, row) => {
    arrange();
    await expect(read(row)).resolves.toMatchObject({ complete: false });
  },
);
