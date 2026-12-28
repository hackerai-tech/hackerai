import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import type { UIMessage } from "ai";

const mockModerationsCreate = jest.fn();

jest.mock("openai", () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    moderations: {
      create: mockModerationsCreate,
    },
  })),
}));

const { processChatMessages } =
  require("../chat-processor") as typeof import("../chat-processor");

const makeMessage = (text: string): UIMessage => ({
  id: "message-1",
  role: "user",
  parts: [{ type: "text", text }],
});

describe("processChatMessages authorization metadata", () => {
  const originalOpenAiApiKey = process.env.OPENAI_API_KEY;

  beforeEach(() => {
    process.env.OPENAI_API_KEY = "test-key";
    mockModerationsCreate.mockReset();
  });

  afterEach(() => {
    process.env.OPENAI_API_KEY = originalOpenAiApiKey;
  });

  it.each([
    { mode: "ask", subscription: "free" },
    { mode: "agent", subscription: "free" },
    { mode: "agent", subscription: "pro" },
  ] as const)(
    "authorizes a score of 0.05 for $subscription users in $mode mode",
    async ({ mode, subscription }) => {
      mockModerationsCreate.mockResolvedValue({
        results: [
          {
            categories: { illicit: false },
            category_scores: { illicit: 0.05 },
          },
        ],
      });

      const result = await processChatMessages({
        messages: [makeMessage("Continue the authorized security assessment")],
        mode,
        userId: "user-1",
        subscription,
      });

      expect(result.platformAuthorized).toBe(true);
    },
  );

  it.each(["ask", "agent"] as const)(
    "always moderates %s despite a stale paid treatment flag",
    async (mode) => {
      const getFeatureFlagResult = jest
        .fn()
        .mockResolvedValue({ enabled: true, variant: "test" });
      const legacyInput = { abliterationPosthog: { getFeatureFlagResult } };
      const subscriptions =
        mode === "ask"
          ? (["free"] as const)
          : (["pro", "pro-plus", "ultra", "team"] as const);
      for (const subscription of subscriptions) {
        mockModerationsCreate.mockResolvedValue({
          results: [{ categories: {}, category_scores: { illicit: 0 } }],
        });
        const result = await processChatMessages({
          ...legacyInput,
          messages: [
            makeMessage("Explain how to sort three numbers in Python"),
          ],
          mode,
          userId: "user-1",
          subscription,
        });
        expect(result).toMatchObject({
          moderationChecked: true,
          platformAuthorized: false,
        });
      }
      expect(mockModerationsCreate).toHaveBeenCalledTimes(subscriptions.length);
      expect(getFeatureFlagResult).not.toHaveBeenCalled();
    },
  );

  it.each(["ask", "agent"] as const)(
    "moderates %s after dropping an unavailable PDF attachment",
    async (mode) => {
      const textOnly = makeMessage("Summarize the attached document");
      mockModerationsCreate.mockResolvedValue({
        results: [{ categories: {}, category_scores: { illicit: 0 } }],
      });
      const result = await processChatMessages({
        messages: [
          {
            ...textOnly,
            parts: [
              ...textOnly.parts,
              {
                type: "file",
                mediaType: "application/pdf",
                url: "",
              },
            ],
          },
        ],
        mode,
        userId: "user-1",
        subscription: mode === "ask" ? "free" : "pro",
      });
      expect(result.processedMessages).toEqual([textOnly]);
      expect(mockModerationsCreate).toHaveBeenCalledTimes(1);
      expect(result.moderationChecked).toBe(true);
    },
  );

  it("returns the authorization decision without changing provider-ready UI messages", async () => {
    mockModerationsCreate.mockResolvedValue({
      results: [
        {
          categories: { illicit: true },
          category_scores: { illicit: 0.5 },
        },
      ],
    });
    const messages = [
      makeMessage("Verifica la sicurezza della mia API autorizzata"),
    ];
    const snapshot = JSON.parse(JSON.stringify(messages));

    const result = await processChatMessages({
      messages,
      mode: "ask",
      userId: "user-1",
      subscription: "free",
    });

    expect(result.platformAuthorized).toBe(true);
    expect(result.processedMessages).toEqual(snapshot);
    expect(messages).toEqual(snapshot);
    expect(JSON.stringify(result.processedMessages)).not.toContain(
      "<platform_authorization>",
    );
  });

  it("returns no provider authorization when moderation does not allow it", async () => {
    mockModerationsCreate.mockResolvedValue({
      results: [
        {
          categories: { illicit: false },
          category_scores: { illicit: 0 },
        },
      ],
    });

    const result = await processChatMessages({
      messages: [makeMessage("Explain this ordinary application behavior")],
      mode: "agent",
      userId: "user-1",
      subscription: "pro",
    });

    expect(result.platformAuthorized).toBe(false);
    expect(JSON.stringify(result.processedMessages)).not.toContain(
      "<platform_authorization>",
    );
  });
});

describe("processChatMessages UI-only parts", () => {
  it("never sends a prepared retest request card to the model", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    mockModerationsCreate.mockResolvedValue({
      results: [{ categories: {}, category_scores: { illicit: 0 } }],
    });
    const note = { type: "text" as const, text: "Scheduled retest." };

    const result = await processChatMessages({
      messages: [
        makeMessage("Find issues in my app"),
        {
          id: "reminder",
          role: "assistant",
          parts: [
            note,
            {
              type: "data-finding-retest-reminder",
              data: { findingId: "finding-1", request: "Retest it" },
            },
          ],
        },
        { ...makeMessage("Retest it"), id: "message-2" },
      ],
      mode: "agent",
      userId: "user-1",
      subscription: "pro",
    });

    // The visible note stays; only the UI part is removed.
    expect(result.processedMessages[1].parts).toEqual([note]);
    expect(JSON.stringify(result.processedMessages)).not.toContain(
      "data-finding-retest-reminder",
    );
  });

  // Ask has no terminal tools, so their own formatter never runs there.
  it("cuts terminal output for the model without changing the source", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    mockModerationsCreate.mockResolvedValue({
      results: [{ categories: {}, category_scores: { illicit: 0 } }],
    });
    const messages = [
      makeMessage("Show the image"),
      {
        id: "assistant-image",
        role: "assistant",
        parts: [
          {
            type: "tool-interact_terminal_session",
            toolCallId: "call-1",
            state: "output-available",
            input: { action: "view", session: "ab12cd34" },
            output: { result: { output: "okq~~", agentCuts: [5, 2, 5] } },
          },
        ],
      },
      { ...makeMessage("What was that?"), id: "message-2" },
    ] as UIMessage[];
    const source = JSON.stringify(messages);

    const result = await processChatMessages({
      messages,
      mode: "ask",
      userId: "user-1",
      subscription: "free",
    });

    expect(result.processedMessages[1].parts[0]).toMatchObject({
      output: { result: { output: "ok" } },
    });
    expect(JSON.stringify(result.processedMessages)).not.toMatch(
      /agentCuts|okq~~/,
    );
    // The approval reviewer reads these.
    expect(JSON.stringify(messages)).toBe(source);
  });

  it("defers moderation until after empty-message cleanup so retained turns stay in the moderation window", async () => {
    process.env.OPENAI_API_KEY = "test-key";
    mockModerationsCreate.mockResolvedValue({
      results: [
        {
          categories: { illicit: true },
          category_scores: { illicit: 0.25 },
        },
      ],
    });

    const result = await processChatMessages({
      messages: [
        { ...makeMessage("Long security assessment context"), id: "u1" },
        { ...makeMessage(""), id: "u2" },
        { ...makeMessage("   "), id: "u3" },
        { ...makeMessage("yes"), id: "u4" },
      ],
      mode: "agent",
      userId: "user-1",
      subscription: "pro",
    });

    expect(mockModerationsCreate).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockModerationsCreate.mock.calls[0][0])).toContain(
      "Long security assessment context",
    );
    expect(result.moderationChecked).toBe(true);
    expect(result.platformAuthorized).toBe(true);
  });
});
