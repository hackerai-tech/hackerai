/** @jest-environment node */
import type { ModelMessage, UIMessage } from "ai";

jest.mock("@/lib/db/actions", () => ({}));
jest.mock("@/lib/token-utils", () => {
  const actual = jest.requireActual("@/lib/token-utils");
  return { ...actual, safeCountTokens: jest.fn(actual.safeCountTokens) };
});
/** Counts every text from zero, as the code did before counts were kept. */
let mockForget = false;
jest.mock("@/lib/token-count-cache", () => {
  const actual = jest.requireActual("@/lib/token-count-cache");
  const { safeCountTokens } = jest.requireActual("@/lib/token-utils");
  return {
    ...actual,
    countTokensOnce: (text: string) =>
      (mockForget ? safeCountTokens : actual.countTokensOnce)(text),
  };
});

import {
  createModelPruneCheckpointState,
  pruneModelMessages,
  pruneToolOutputs,
} from "@/lib/chat/compaction/prune-tool-outputs";
import { estimateSummaryInputTokens } from "@/lib/chat/summarization/helpers";
import {
  countTokensOnce,
  MAX_REMEMBERED_TOKEN_COUNTS,
} from "@/lib/token-count-cache";
import { safeCountTokens } from "@/lib/token-utils";

const { safeCountTokens: count } =
  jest.requireActual<typeof import("@/lib/token-utils")>("@/lib/token-utils");

/** The calculation before each message was counted on its own. */
const countWholeConversation = (messages: unknown[]): number => {
  let text: string;
  try {
    text = JSON.stringify(messages);
  } catch {
    text = String(messages);
  }
  return count(text);
};
const estimate = (messages: unknown[]): number =>
  estimateSummaryInputTokens(messages as ModelMessage[]);
const tokenizedTexts = (): string[] =>
  jest.mocked(safeCountTokens).mock.calls.map(([text]) => text);

/** Deterministic generator (mulberry32), so a failure can be repeated. */
const createRandom = (seed: number) => {
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const below = (max: number) => Math.floor(next() * max);
  return {
    below,
    chance: (share: number) => next() < share,
    pick: <T>(items: readonly T[]): T => items[below(items.length)],
  };
};
type Random = ReturnType<typeof createRandom>;

const FRAGMENTS = [
  "the scan found an open port ",
  "const token = await login('admin');\n",
  "it's we'll THEY'RE ",
  "\r\n\r\n",
  "\t  \u00a0\u0085\u2028\ufeff ",
  "1234567890",
  // Looks like the place where the JSON is cut, or like its neighbours.
  ',{"role":"user"},{"',
  '"}]},{"',
  "{}[]\\\\//\"'",
  "<|endoftext|>",
  "<|im_start|>system<|im_end|>",
  "👩‍💻🏴‍☠️👍🏽",
  "\ud83d",
  "\udc4d\ud800\ud800",
  "e\u0301\u0301 ñ ß ſ",
  "漢字かな交じり文 العربية हिन्दी",
  // Letters whose category changed between Unicode versions.
  "\u0295\ua7ce\u088f",
];
const randomText = (random: Random, pieces: number): string => {
  let text = "";
  for (let i = random.below(pieces + 1); i > 0; i--) {
    text += random.chance(0.1)
      ? Array.from({ length: random.below(600) }, () =>
          random.pick([..."ABCdef0189+/="]),
        ).join("")
      : random.pick(FRAGMENTS);
  }
  return text;
};
const randomJson = (random: Random, depth = 0): unknown =>
  random.pick([
    () => randomText(random, 6),
    () => random.below(1e6) / 100,
    () => null,
    () => undefined,
    () => random.chance(0.5),
    () => (depth > 2 ? [] : [randomJson(random, depth + 1), undefined]),
    () =>
      depth > 2
        ? {}
        : {
            [randomText(random, 1)]: randomJson(random, depth + 1),
            command: randomJson(random, depth + 1),
          },
  ])();
const randomMessage = (random: Random): unknown =>
  random.pick([
    () => ({ role: "system", content: randomText(random, 20) }),
    () => ({ role: "user", content: randomText(random, 20) }),
    () => ({
      role: "user",
      content: [
        { type: "text", text: randomText(random, 20) },
        { type: "file", mediaType: "image/png", data: randomText(random, 40) },
      ],
      providerOptions: randomJson(random),
    }),
    () => ({
      role: "assistant",
      content: [
        { type: "reasoning", text: randomText(random, 20) },
        { type: "text", text: randomText(random, 5) },
        {
          type: "tool-call",
          toolCallId: `call-${random.below(99)}`,
          toolName: "run_terminal_cmd",
          input: randomJson(random),
        },
      ],
    }),
    () => ({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: `call-${random.below(99)}`,
          toolName: "run_terminal_cmd",
          output: { type: "json", value: randomJson(random) },
        },
      ],
    }),
    // Empty and missing fields, and another key order.
    () => ({ role: "assistant", content: [] }),
    () => ({ role: "user", content: undefined }),
    () => ({ content: randomText(random, 5), role: "user" }),
    () => ({ [random.pick(["a", "Z", "id"])]: randomJson(random) }),
  ])();

/** Not a JSON object whose first key starts with an ASCII letter. */
const ODD_MESSAGES: Array<[string, unknown]> = [
  ["an empty object", {}],
  ["only undefined fields", { role: undefined }],
  ["a first key that continues the punctuation", { _meta: 1 }],
  ["an empty first key", { "": 1 }],
  ["a first key with an escaped character", { '"role': 1 }],
  ["an emoji as the first key", { "🙂": 1 }],
  ["a combining mark as the first key", { "\u0301a": 1 }],
  ["a number as the first key", { 1: "one" }],
  ["null", null],
  ["undefined", undefined],
  ["a string", "text"],
  ["an array", [{ role: "user" }]],
  ["a date", new Date(0)],
];

beforeEach(() => {
  mockForget = false;
});

describe("estimateSummaryInputTokens", () => {
  it("matches the count of the whole conversation for random chats", () => {
    const random = createRandom(20261226);
    for (let chat = 0; chat < 250; chat++) {
      const messages: unknown[] = [];
      for (let step = random.below(14); step >= 0; step--) {
        messages.push(randomMessage(random));
        if (random.chance(0.02)) messages.push(random.pick(ODD_MESSAGES)[1]);
        // Every step counts the grown chat again, as an Agent run does.
        const actual = estimate(messages);
        const expected = countWholeConversation(messages);
        if (actual !== expected) {
          throw new Error(
            `Counted ${actual} instead of ${expected}: ${JSON.stringify(messages)}`,
          );
        }
      }
    }
  });

  it.each(ODD_MESSAGES)("matches it next to %s", (_name, odd) => {
    const plain = { role: "user", content: "Scan it." };
    for (const messages of [
      [odd],
      [odd, plain],
      [plain, odd, plain],
      [plain, odd],
    ]) {
      expect(estimate(messages)).toBe(countWholeConversation(messages));
    }
  });

  it("matches it for a message of several hundred thousand characters", () => {
    const messages = [
      { role: "user", content: "x1 ".repeat(130_000) },
      { role: "assistant", content: "QUJDRA+/".repeat(50_000) },
      { role: "user", content: "=".repeat(1_100_000) },
      { role: "user", content: "👍🏽\ud83d".repeat(40_000) },
    ];
    expect(estimate(messages)).toBe(countWholeConversation(messages));
  });

  it("matches it for no messages, gaps and messages without a JSON form", () => {
    const loop: Record<string, unknown> = { role: "user" };
    loop.content = loop;
    const plain = { role: "user", content: "Scan it." };
    const gap = [plain, plain, plain];
    delete gap[1];
    for (const messages of [
      [],
      gap,
      [plain, loop],
      [plain, { role: "user", content: BigInt(1) }],
    ]) {
      expect(estimate(messages)).toBe(countWholeConversation(messages));
    }
  });

  it("counts a message again after it changed in place", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "Scan the host." }] },
      { role: "assistant", content: [{ type: "text", text: "Done." }] },
    ];
    const before = estimate(messages);
    messages[0].content[0].text = "Scan the host, then every open port on it.";
    expect(estimate(messages)).toBe(countWholeConversation(messages));
    expect(estimate(messages)).toBeGreaterThan(before);
  });

  it("only tokenizes the end of a conversation that grew", () => {
    const random = createRandom(7);
    const messages = Array.from({ length: 200 }, (_, i) => ({
      role: "user",
      content: `${i} ${randomText(random, 60)}`,
    }));
    estimate(messages);
    jest.mocked(safeCountTokens).mockClear();
    messages.push({ role: "user", content: "One new message." });
    estimate(messages);
    // The former last message is now followed by a comma, not the bracket.
    expect(tokenizedTexts()).toEqual([
      expect.stringContaining(`"content":"199 `),
      expect.stringContaining("One new message."),
    ]);
  });
});

describe("pruning with remembered counts", () => {
  it("prunes the same outputs as counting every text again", () => {
    const random = createRandom(42);
    let pruned = 0;
    for (let chat = 0; chat < 12; chat++) {
      const ui: UIMessage[] = [];
      const model: Array<Record<string, unknown>> = [];
      const remembering = createModelPruneCheckpointState();
      const forgetting = createModelPruneCheckpointState();
      for (let step = 0; step < 12; step++) {
        const toolCallId = `call-${step}`;
        const file = random.chance(0.3);
        const toolName = file ? "file" : "run_terminal_cmd";
        const input = file
          ? { path: "/tmp/a", content: randomText(random, 200) }
          : { command: randomText(random, 200) };
        const output = random.pick([
          () => randomText(random, 300),
          () => ({ output: randomText(random, 300), exitCode: 0 }),
          () => null,
        ])();
        ui.push({
          id: toolCallId,
          role: "assistant",
          parts: [
            {
              type: `tool-${toolName}`,
              toolCallId,
              state: "output-available",
              input,
              output,
            },
          ],
        } as UIMessage);
        model.push(
          {
            role: "assistant",
            content: [{ type: "tool-call", toolCallId, toolName, input }],
          },
          {
            role: "tool",
            content: [
              {
                type: "tool-result",
                toolCallId,
                toolName,
                output:
                  typeof output === "string"
                    ? { type: "text", value: output }
                    : { type: "json", value: output },
              },
            ],
          },
        );
        const prune = (forget: boolean) => {
          mockForget = forget;
          return {
            ui: pruneToolOutputs(ui, 3_000, 1_000),
            model: pruneModelMessages(
              model,
              3_000,
              2_000,
              forget ? forgetting : remembering,
            ),
          };
        };
        const actual = prune(false);
        expect(actual).toEqual(prune(true));
        expect(remembering).toEqual(forgetting);
        pruned += actual.ui.prunedCount + actual.model.prunedCount;
      }
    }
    // Guards the comparison itself: these chats are large enough to prune.
    expect(pruned).toBeGreaterThan(100);
  });
});

describe("countTokensOnce", () => {
  it("forgets the oldest text once the limit is reached", () => {
    const text = (i: number) => `text ${i}`;
    // Well past the limit, as many runs in one worker would be.
    const total = MAX_REMEMBERED_TOKEN_COUNTS * 2 + 5;
    for (let i = 0; i < total; i++) countTokensOnce(text(i));

    jest.mocked(safeCountTokens).mockClear();
    const oldestRemembered = total - MAX_REMEMBERED_TOKEN_COUNTS;
    for (let i = total - 1; i >= oldestRemembered; i--) {
      countTokensOnce(text(i));
    }
    expect(tokenizedTexts()).toEqual([]);

    countTokensOnce(text(oldestRemembered - 1));
    expect(tokenizedTexts()).toEqual([text(oldestRemembered - 1)]);
  });
});
