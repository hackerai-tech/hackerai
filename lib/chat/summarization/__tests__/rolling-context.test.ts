import type { ModelMessage, UIMessage } from "ai";
import {
  buildCompactedRollingBase,
  buildRollingModelMessages,
  isRollingCompactionEffective,
  RollingCompactionAttempts,
  type RollingModelContextCheckpoint,
} from "../rolling-context";

jest.mock("@/lib/db/actions", () => ({}));

const user = (content: string): ModelMessage => ({ role: "user", content });
const assistant = (content: string): ModelMessage => ({
  role: "assistant",
  content,
});
const toolPair = (id: string, output: string): ModelMessage[] => [
  {
    role: "assistant",
    content: [
      { type: "tool-call", toolCallId: id, toolName: "lookup", input: {} },
    ],
  },
  {
    role: "tool",
    content: [
      {
        type: "tool-result",
        toolCallId: id,
        toolName: "lookup",
        output: { type: "text", value: output },
      },
    ],
  },
];
const summary = (text: string) => ({
  summaryMessage: {
    id: "summary",
    role: "user",
    parts: [
      {
        type: "text",
        text: `<context_summary>\n${text}\n</context_summary>`,
      },
    ],
  } as UIMessage,
  userMessageContextTokens: 0,
  runtimeContextTokens: 0,
});

describe("rolling agent model context", () => {
  it("keeps the first compacted base and appends only newer SDK messages", () => {
    const initial = user("original history");
    const firstStep = assistant("first tool step");
    const secondStep = assistant("second tool step");
    const summaryMessage = user("summary 1");
    const continuation = user("continue");
    const rawMessages = [initial, firstStep, secondStep];
    const checkpoint: RollingModelContextCheckpoint = {
      baseMessages: [summaryMessage, continuation],
      rawMessageCursor: 2,
    };

    expect(buildRollingModelMessages(rawMessages, checkpoint)).toEqual([
      summaryMessage,
      continuation,
      secondStep,
    ]);
  });

  it("supports two compactions without restoring the original history", () => {
    const original = user("original history");
    const step1 = assistant("step 1");
    const step2 = assistant("step 2");
    const step3 = assistant("step 3");
    const summary1 = user("summary 1");
    const summary2 = user("summary 2");

    const rawAfterStep2 = [original, step1, step2];
    const firstCheckpoint: RollingModelContextCheckpoint = {
      baseMessages: [summary1],
      rawMessageCursor: 2,
    };
    expect(buildRollingModelMessages(rawAfterStep2, firstCheckpoint)).toEqual([
      summary1,
      step2,
    ]);

    const secondCheckpoint: RollingModelContextCheckpoint = {
      baseMessages: [summary2],
      rawMessageCursor: rawAfterStep2.length,
    };
    expect(
      buildRollingModelMessages([...rawAfterStep2, step3], secondCheckpoint),
    ).toEqual([summary2, step3]);
  });

  it("rejects compactions that do not reduce serialized context by 10 percent", () => {
    const previous = [user("x".repeat(1_000))];

    expect(isRollingCompactionEffective(previous, [user("summary")])).toBe(
      true,
    );
    expect(
      isRollingCompactionEffective(previous, [user("y".repeat(950))]),
    ).toBe(false);
  });

  it("counts URL-referenced images and PDFs when judging compaction effectiveness", () => {
    const screenshotTurn: ModelMessage = {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "snap-1",
          toolName: "browser_screenshot",
          output: {
            type: "content",
            value: Array.from({ length: 6 }, (_, i) => ({
              type: "image-url" as const,
              url: `https://files.example.test/s${i}.png`,
            })),
          },
        },
      ],
    };
    const pdfUserTurn: ModelMessage = {
      role: "user",
      content: [
        { type: "text", text: "Review these reports" },
        {
          type: "file",
          data: new URL("https://files.example.test/report-1.pdf"),
          mediaType: "application/pdf",
        },
        {
          type: "file",
          data: new URL("https://files.example.test/report-2.pdf"),
          mediaType: "application/pdf",
        },
      ],
    };
    // JSON bytes of the summary exceed the short URL payloads, yet dropping
    // 6 images + 2 PDFs removes ~17,000 media-equivalent tokens.
    const summaryMessages = [
      user(
        "<context_summary>\n" +
          "Detailed findings extracted from screenshots and PDFs. ".repeat(40) +
          "\n</context_summary>",
      ),
    ];

    expect(
      isRollingCompactionEffective(
        [pdfUserTurn, screenshotTurn],
        summaryMessages,
      ),
    ).toBe(true);

    // Keeping all the same media parts while adding summary prose is still ineffective.
    expect(
      isRollingCompactionEffective(
        [pdfUserTurn, screenshotTurn],
        [...summaryMessages, pdfUserTurn, screenshotTurn],
      ),
    ).toBe(false);
  });

  it("does not miscount tool-call JSON arguments shaped like file objects as media attachments", () => {
    const toolCallWithFileArg: ModelMessage = {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "call-1",
          toolName: "inspect_schema",
          input: {
            type: "file",
            data: "small-field",
            mediaType: "application/pdf",
          },
        },
      ],
    };
    const bloatedSummary = [user("summary text ".repeat(300))];

    expect(
      isRollingCompactionEffective([toolCallWithFileArg], bloatedSummary),
    ).toBe(false);
  });
});

describe("RollingCompactionAttempts", () => {
  const threshold = 256_000;

  it("stops after two compactions whose next request stays over the threshold", () => {
    const attempts = new RollingCompactionAttempts();
    attempts.record(10);
    attempts.confirm(270_000, threshold);
    expect(attempts.canCompact()).toBe(true);
    attempts.record(12);
    attempts.confirm(260_000, threshold);

    expect(attempts.canCompact()).toBe(false);
    expect(attempts.attemptCount).toBe(2);
    expect(attempts.lastRawMessageCount).toBe(12);
  });

  it("resets the bound once the provider measures a recovered prompt", () => {
    const attempts = new RollingCompactionAttempts();
    attempts.record();
    attempts.confirm(270_000, threshold);
    attempts.record();
    attempts.confirm(120_000, threshold);

    expect(attempts.canCompact()).toBe(true);
    expect(attempts.unproductiveCount).toBe(0);
  });

  it("requires estimated headroom when the provider omits usage", () => {
    const attempts = new RollingCompactionAttempts();
    attempts.record();
    attempts.pendingInputEstimate = threshold * 0.85;
    attempts.confirm(undefined, threshold);
    expect(attempts.unproductiveCount).toBe(1);

    attempts.record();
    attempts.pendingInputEstimate = threshold * 0.5;
    attempts.confirm(undefined, threshold);
    expect(attempts.unproductiveCount).toBe(0);
  });
});

describe("buildCompactedRollingBase", () => {
  it("keeps pinned instructions verbatim and a complete recent tool pair after the summary", async () => {
    const objective = user("Objective: validate only staging.example.test");
    const update = user("Parent update: also check /admin");
    const [oldCall, oldResult] = toolPair("old", "old output ".repeat(10_000));
    const [recentCall, recentResult] = toolPair("recent", "recent output");
    const source = [
      objective,
      oldCall,
      oldResult,
      update,
      recentCall,
      recentResult,
    ];
    const continuation = user("continue");

    const result = await buildCompactedRollingBase({
      compaction: summary("Checked the login form."),
      sourceMessages: source,
      tools: {},
      pinnedMessages: [objective, update],
      trailingMessages: [continuation],
    });

    expect(result.effective).toBe(true);
    expect(result.summaryMessageCount).toBe(1);
    expect(result.baseMessages[0]).toMatchObject({ role: "user" });
    expect(JSON.stringify(result.baseMessages[0])).toContain(
      "Checked the login form.",
    );
    // Pinned objects are reused, not re-quoted or duplicated in the tail.
    expect(result.baseMessages.slice(1, 3)).toEqual([objective, update]);
    expect(result.baseMessages.filter((m) => m === objective)).toHaveLength(1);
    expect(result.retainedTail.slice(-2)).toEqual([recentCall, recentResult]);
    expect(result.retainedTail).not.toContainEqual(update);
    expect(result.baseMessages.filter((m) => m === update)).toHaveLength(1);
    expect(result.baseMessages.at(-1)).toBe(continuation);
    // Older outputs are at most a bounded preview, never the raw source.
    expect(JSON.stringify(result.baseMessages).length).toBeLessThan(
      JSON.stringify(source).length / 2,
    );
  });

  it("reports an ineffective compaction when pinned content dominates", async () => {
    const objective = user("scope ".repeat(5_000));
    const result = await buildCompactedRollingBase({
      compaction: summary("Short summary."),
      sourceMessages: [objective, assistant("brief reply")],
      tools: {},
      pinnedMessages: [objective],
      trailingMessages: [user("continue")],
    });

    expect(result.effective).toBe(false);
  });

  it("lazily walks getRecentCompleteModelTail without compacting discarded prefix messages or double-encoding oversized outputs", () => {
    const actualGptTokenizer =
      require("gpt-tokenizer") as typeof import("gpt-tokenizer");
    const encodeCalls: string[] = [];
    const countCalls: string[] = [];
    let isolatedGetTail!: typeof import("../helpers").getRecentCompleteModelTail;
    let isolatedCompact!: typeof import("../helpers").compactModelMessagesForSummarization;

    jest.isolateModules(() => {
      jest.doMock("gpt-tokenizer", () => ({
        ...actualGptTokenizer,
        encodeGenerator: (text: string, opts?: unknown) => {
          encodeCalls.push(text);
          return actualGptTokenizer.encodeGenerator(text, opts as never);
        },
        countTokens: (text: string, opts?: unknown) => {
          countCalls.push(text);
          return actualGptTokenizer.countTokens(text, opts as never);
        },
      }));
      const helpers = require("../helpers") as typeof import("../helpers");
      isolatedGetTail = helpers.getRecentCompleteModelTail;
      isolatedCompact = helpers.compactModelMessagesForSummarization;
    });

    try {
      const messages: ModelMessage[] = [];
      for (let i = 0; i < 40; i++) {
        messages.push(
          ...toolPair(`old-${i}`, `prefix-${i} ` + "old ".repeat(2_000)),
        );
      }
      const [recentCall, recentResult] = toolPair("recent", "short result");
      messages.push(recentCall, recentResult);

      const tail = isolatedGetTail(messages, 500);
      expect(tail).toEqual([recentCall, recentResult]);
      // Only the recent suffix and the boundary message that breaks the budget
      // should ever be encoded, never all 40 discarded old tool outputs.
      expect(encodeCalls.length).toBeLessThanOrEqual(2);

      // Single-pass BPE on oversized tool output compaction (1 encodeGenerator, 0 full-string countTokens).
      encodeCalls.length = 0;
      countCalls.length = 0;
      const oversizedOutput = "token ".repeat(6_000);
      const compacted = isolatedCompact(toolPair("big", oversizedOutput), 100);
      expect(compacted).toHaveLength(2);
      const bigEncodes = encodeCalls.filter(
        (t) => t === oversizedOutput,
      ).length;
      const bigCounts = countCalls.filter((t) => t === oversizedOutput).length;
      expect(bigEncodes).toBe(1);
      expect(bigCounts).toBe(0);
    } finally {
      jest.dontMock("gpt-tokenizer");
    }
  });

  it("uses cached per-message estimation instead of re-tokenizing the full tail array once byte length exceeds maxTokens", () => {
    const actualGptTokenizer =
      require("gpt-tokenizer") as typeof import("gpt-tokenizer");
    const countCalls: string[] = [];
    let isolatedGetTail!: typeof import("../helpers").getRecentCompleteModelTail;
    let isolatedEstimate!: typeof import("../helpers").estimateSummaryInputTokens;

    jest.isolateModules(() => {
      jest.doMock("gpt-tokenizer", () => ({
        ...actualGptTokenizer,
        countTokens: (text: string, opts?: unknown) => {
          countCalls.push(text);
          return actualGptTokenizer.countTokens(text, opts as never);
        },
      }));
      const helpers = require("../helpers") as typeof import("../helpers");
      isolatedGetTail = helpers.getRecentCompleteModelTail;
      isolatedEstimate = helpers.estimateSummaryInputTokens;
    });

    try {
      // 16 distinct messages: ~180 bytes each (~2,900 bytes total), ~35 tokens each (~560 tokens total).
      // With maxTokens = 700, byte length exceeds 700 after ~4 messages while all 16 still fit the token budget.
      const messages = Array.from({ length: 16 }, (_, idx) =>
        user(`entry-${idx} ` + "alpha beta gamma delta ".repeat(6)),
      );

      const tail = isolatedGetTail(messages, 700);
      expect(tail).toEqual(messages);
      expect(isolatedEstimate(tail)).toBeLessThanOrEqual(700);

      // With cached per-message estimation, no single countTokens call ever receives
      // the full multi-message JSON array; every call is bounded to a single message piece.
      const maxSingleMessageLen = Math.max(
        ...messages.map((m) => JSON.stringify(m).length + 8),
      );
      expect(countCalls.length).toBeGreaterThan(0);
      expect(Math.max(...countCalls.map((c) => c.length))).toBeLessThanOrEqual(
        maxSingleMessageLen,
      );
    } finally {
      jest.dontMock("gpt-tokenizer");
    }
  });
});
