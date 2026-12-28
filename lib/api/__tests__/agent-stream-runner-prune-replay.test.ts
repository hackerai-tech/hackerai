/** @jest-environment node */
/**
 * Consecutive Agent runs through the real runner, AI SDK and pruner. Only the
 * provider, storage and analytics are fakes, so each request compared here is
 * the prompt a provider would receive.
 */
import {
  jsonSchema,
  readUIMessageStream,
  type LanguageModel,
  type ToolSet,
  type UIMessage,
} from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { fixIncompleteMessageParts } from "@/lib/chat/chat-processor";
import { PRUNE_BATCH_SAVINGS } from "@/lib/chat/compaction/prune-tool-outputs";
import type { PruneReplay } from "@/lib/chat/compaction/prune-replay";
import { getCompactionSections } from "@/lib/chat/summarization/structured-summary";
import { safeCountTokens } from "@/lib/token-utils";
import { UsageTracker } from "@/lib/usage-tracker";

jest.mock("server-only", () => ({}));
jest.mock("@/lib/db/actions", () => ({
  saveChatSummary: jest.fn(async () => undefined),
  attachChatSummaryTranscript: jest.fn(async () => true),
}));
jest.mock("@/lib/ai/tools/utils/pty-session-manager", () => ({
  ptySessionManager: { closeAll: jest.fn(async () => undefined) },
}));
const mockEvent = jest.fn();
jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(async () => false),
  getPostHogFeatureFlagVariantForUser: jest.fn(async () => null),
  phLogger: {
    event: (...args: unknown[]) => mockEvent(...args),
    warn: jest.fn(),
    info: jest.fn(),
    error: jest.fn(),
  },
}));
const mockSummaries = jest.fn();
jest.mock("@/lib/ai/providers", () => ({
  ...jest.requireActual("@/lib/ai/providers"),
  myProvider: { languageModel: () => mockSummaryModel() },
}));
/** Unset, the route's own context budget applies. */
let mockContextBudget: number | undefined;
jest.mock("@/lib/ai/agent-context-budget", () => {
  const actual = jest.requireActual("@/lib/ai/agent-context-budget");
  return {
    ...actual,
    getAgentContextBudget: (args: unknown) =>
      mockContextBudget ?? actual.getAgentContextBudget(args),
  };
});
/** Forces one summary once the runner has pruned this many requests. */
let mockPressureAfter = Infinity;
jest.mock("@/lib/chat/summarization/provider-pressure", () => {
  const actual = jest.requireActual(
    "@/lib/chat/summarization/provider-pressure",
  );
  return {
    ...actual,
    getProviderPromptPressure: (...args: unknown[]) =>
      mockCheckpointSizes.length >= mockPressureAfter &&
      !mockSummaries.mock.calls.length
        ? {
            reason: "serialized_message_bytes",
            reasons: ["serialized_message_bytes"],
            toolResultCount: 0,
            messageCount: 0,
            summarizationMaxTokensOverride: 128_000,
          }
        : actual.getProviderPromptPressure(...args),
  };
});
/** Checkpoint size each time the runner prunes a request. */
const mockCheckpointSizes: number[] = [];
jest.mock("@/lib/chat/compaction/prune-tool-outputs", () => {
  const actual = jest.requireActual("@/lib/chat/compaction/prune-tool-outputs");
  return {
    ...actual,
    pruneModelMessages: (...args: unknown[]) => {
      mockCheckpointSizes.push(
        (args[3] as { prunedToolCallIds: Set<string> }).prunedToolCallIds.size,
      );
      return actual.pruneModelMessages(...args);
    },
  };
});

import {
  createAgentStream,
  initAgentStreamState,
  type AgentStreamContext,
  type AgentStreamState,
} from "@/lib/api/agent-stream-runner";
import { SummarizationTracker } from "@/lib/api/chat-stream-helpers";

const mockSummaryModel = () =>
  new MockLanguageModelV3({
    doGenerate: async (request) => {
      mockSummaries();
      const sections = getCompactionSections("agent");
      return {
        content: [
          {
            type: "text",
            // Startup summaries are Markdown; in-run ones follow a schema.
            text: JSON.stringify(request).includes("context_checkpoint")
              ? JSON.stringify(
                  Object.fromEntries(sections.map((name) => [name, "Done"])),
                )
              : sections.map((name) => `## ${name}\nDone`).join("\n\n"),
          },
        ],
        finishReason: { unified: "stop", raw: undefined },
        usage: {
          inputTokens: {
            total: 100,
            noCache: 100,
            cacheRead: undefined,
            cacheWrite: undefined,
          },
          outputTokens: { total: 10, text: 10, reasoning: undefined },
        },
        warnings: [],
      };
    },
  });

beforeEach(() => {
  mockContextBudget = undefined;
  mockPressureAfter = Infinity;
  mockEvent.mockClear();
  mockSummaries.mockClear();
  mockCheckpointSizes.length = 0;
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => jest.restoreAllMocks());

type Prompt = Array<{ role: string; content: unknown }>;
type Step = { output: number; file?: number; image?: true };
type Ending = "tool" | "request" | "answer" | "disconnect";

const WORDS =
  "GET open 443 tcp nginx found admin login 200 filtered http scan".split(" ");
const terminalOutput = (tokens: number, seed: number) =>
  `scan ${seed}\n${Array.from(
    { length: Math.ceil(tokens / 1.4) },
    (_, i) => WORDS[(i * 7 + seed * 13 + ((i * seed) % 5)) % WORDS.length],
  ).join(" ")}`;

const steps = (count: number, output: number): Step[] =>
  Array.from({ length: count }, () => ({ output }));
const user = (id: string | number, text = `Question ${id}`): UIMessage => ({
  id: `user-${id}`,
  role: "user",
  parts: [{ type: "text", text }],
});
const reload = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** One Agent run. Without an ending it finishes with a text answer. */
async function run(
  history: UIMessage[],
  script: Step[],
  {
    replay,
    ending,
    state = initAgentStreamState(history, {
      usedTokens: 0,
      maxTokens: 480_000,
    }),
  }: {
    replay?: PruneReplay["assignment"];
    ending?: Ending;
    state?: AgentStreamState;
  } = {},
) {
  if (replay !== undefined) state.pruneReplay ??= { assignment: replay };
  const prompts: Prompt[] = [];
  const abortController = new AbortController();
  const stop = () => abortController.abort();
  let call = history.length * 1_000;
  let step = 0;
  const model = new MockLanguageModelV3({
    modelId: "deepseek/deepseek-v4.1-flash-1214",
    doStream: async ({ prompt }) => {
      prompts.push(reload(prompt) as Prompt);
      const next = script[step++];
      const finish = (reason: "stop" | "tool-calls") => ({
        type: "finish",
        finishReason: { unified: reason, raw: reason },
        usage: {
          inputTokens: {
            total: 1_000 * step,
            noCache: 100,
            cacheRead: 1_000 * step - 100,
            cacheWrite: 0,
          },
          outputTokens: { total: 10, text: 10, reasoning: 0 },
        },
      });
      const parts = next
        ? [
            {
              type: "tool-call",
              toolCallId: `call-${++call}`,
              toolName: next.file
                ? "file"
                : next.image
                  ? "view_page"
                  : "run_terminal_cmd",
              input: JSON.stringify(
                next.file
                  ? {
                      action: "write",
                      path: `/tmp/${call}`,
                      content: terminalOutput(next.file, call),
                    }
                  : { command: `scan ${call}`, size: next.output, call },
              ),
            },
            finish("tool-calls"),
          ]
        : ending === "request" || ending === "disconnect"
          ? []
          : [
              { type: "text-start", id: "text" },
              { type: "text-delta", id: "text", delta: "Finished." },
              ...(ending === "answer"
                ? []
                : [{ type: "text-end", id: "text" }, finish("stop")]),
            ];
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const part of parts) controller.enqueue(part as never);
            if (next || !ending) return controller.close();
            if (ending !== "disconnect") stop();
            controller.error(
              ending === "disconnect"
                ? new Error("terminated")
                : new DOMException("Stopped", "AbortError"),
            );
          },
        }),
      };
    },
  });
  const inputSchema = jsonSchema({ type: "object", properties: {} });
  const tools = {
    run_terminal_cmd: {
      inputSchema,
      execute: async ({ size, call }: { size: number; call: number }) => {
        if (ending === "tool" && step === script.length) {
          stop();
          throw new DOMException("Stopped", "AbortError");
        }
        return { output: terminalOutput(size, call), exitCode: 0 };
      },
      toModelOutput: ({ output }: { output: { output: string } }) => ({
        type: "text",
        value: `Exit code 0\n${output.output}`,
      }),
    },
    file: { inputSchema, execute: async () => "File written" },
    view_page: {
      inputSchema,
      execute: async ({ call }: { call: number }) => ({ call }),
      toModelOutput: ({ output }: { output: { call: number } }) => ({
        type: "content",
        value: [
          { type: "text", text: `Page ${output.call}` },
          { type: "image-data", data: "AAAA", mediaType: "image/png" },
        ],
      }),
    },
  } as unknown as ToolSet;
  const result = await createAgentStream(
    "model-deepseek-v4.1-flash-1214-pro",
    {
      trackedProvider: { languageModel: () => model as LanguageModel },
      currentSystemPrompt: "You are a security agent.",
      tools,
      mode: "agent",
      endpoint: "/api/agent-long",
      userId: "user",
      subscription: "pro",
      selectedModelOverride: "auto",
      chatId: "chat",
      fileTokens: {},
      noteInjectionOpts: {
        userId: "user",
        subscription: "pro",
        shouldIncludeNotes: false,
      },
      systemPromptTokens: 10,
      ctxSystemTokens: 10,
      ctxMaxTokens: 480_000,
      streamStartTime: Date.now(),
      contextUsageOn: true,
      isReasoningModel: true,
      platformAuthorized: false,
      maxDurationMs: 600_000,
      writer: { write: jest.fn() },
      abortController,
      summarizationTracker: new SummarizationTracker(),
      usageTracker: new UsageTracker(),
      budgetMonitor: null,
      sandboxManager: {
        getSandboxType: () => undefined,
        supportsInteractivePty: async () => true,
      },
      getTodoManager: () => ({ getAllTodos: () => [] }),
      ensureSandbox: async () => {
        throw new Error("No sandbox in this test");
      },
      usageRefundTracker: { refund: jest.fn(async () => undefined) },
      getHardTimeoutReason: () => null,
    } as unknown as AgentStreamContext,
    state,
  );
  let assistant: UIMessage | undefined;
  for await (const message of readUIMessageStream({
    stream: result.toUIMessageStream({
      generateMessageId: () => `assistant-${call}`,
    }),
  }))
    assistant = message;
  // What the worker saves, including after Stop, and the next run loads.
  const saved = assistant?.parts.length
    ? [
        {
          ...assistant,
          parts: fixIncompleteMessageParts(assistant.parts, {
            userInitiatedAbort: true,
          }),
        } as UIMessage,
      ]
    : [];
  return { prompts, state, saved: reload([...history, ...saved]) };
}

/** Runs a whole chat; `chat[n]` lists the steps of its nth run. */
async function converse(chat: Step[][], replay: PruneReplay["assignment"]) {
  const runs: Awaited<ReturnType<typeof run>>[] = [];
  for (const [index, script] of chat.entries())
    runs.push(
      await run([...(runs.at(-1)?.saved ?? []), user(index)], script, {
        replay,
      }),
    );
  return runs;
}

const tokens = (prompt: Prompt) => safeCountTokens(JSON.stringify(prompt));
/** How much of `next` the provider still has cached from `previous`. */
const compare = (previous: Prompt, next: Prompt) => {
  let messages = 0;
  while (
    messages < previous.length &&
    JSON.stringify(previous[messages]) === JSON.stringify(next[messages])
  )
    messages++;
  return {
    cached: tokens(next.slice(0, messages)),
    reread: tokens(next.slice(messages)),
    whole: messages === previous.length,
  };
};
const shortened = (prompt: Prompt) =>
  JSON.stringify(prompt).split("[Terminal: ran ").length - 1;

const SCAN = [steps(20, 5_000), steps(4, 5_000), steps(3, 4_000), []];
/** A chat whose next run today moves the cut-off, and its next question. */
const scanned = async () => [
  ...(await converse(SCAN.slice(0, 2), true)).at(-1)!.saved,
  user("next"),
];

it.each([
  ["long scan, short follow-ups", SCAN, [false, true, true]],
  [
    "many small commands",
    [steps(60, 2_000), steps(5, 2_000), steps(5, 2_000), []],
    [true, true, true],
  ],
  [
    "large file writes",
    [
      Array.from({ length: 20 }, () => ({ output: 1, file: 6_000 })),
      steps(2, 6_000),
      [],
    ],
    [true, true],
  ],
  [
    "nothing old enough to shorten",
    [steps(2, 5_000), steps(1, 5_000), []],
    [false, false],
  ],
])(
  "keeps the previous run's whole prompt cached: %s",
  async (_, chat, movedToday) => {
    const today = await converse(chat, false);
    const seeded = await converse(chat, true);
    movedToday.forEach((moved, index) => {
      const starts = (runs: typeof today) =>
        compare(runs[index].prompts.at(-1)!, runs[index + 1].prompts[0]);
      // Without the replay, the same follow-up re-reads tens of thousands.
      if (moved) expect(starts(today).reread).toBeGreaterThan(20_000);
      else expect(starts(today).whole).toBe(true);
      // With it, only the last answer and the new question are new.
      expect(starts(seeded)).toMatchObject({ whole: true });
      expect(starts(seeded).reread).toBeLessThan(200);
      expect(seeded[index + 1].state.pruneReplay?.result).toBe(
        moved ? "applied" : "unchanged",
      );
    });
  },
);

it.each<[string, Ending]>([
  ["while a tool ran", "tool"],
  ["before the model answered", "request"],
  ["in the middle of an answer", "answer"],
])("keeps the cut-off of a run stopped %s", async (_, ending) => {
  const history = await scanned();
  const stopped = await run(history, steps(3, 4_000), { replay: true, ending });
  const next = await run([...stopped.saved, user("after")], [], {
    replay: true,
  });
  expect(next.state.pruneReplay?.result).toBe("applied");
  expect(compare(stopped.prompts.at(-1)!, next.prompts[0]).whole).toBe(true);
});

it("keeps the cut-off when the last answer is regenerated", async () => {
  const history = await scanned();
  const answered = await run(history, steps(3, 4_000), { replay: true });
  const again = await run(history, [], { replay: true });
  expect(again.prompts[0]).toEqual(answered.prompts[0]);
});

it("returns to the first attempt's cut-off after a provider retry", async () => {
  const history = await scanned();
  const first = await run(history, steps(3, 4_000), {
    replay: true,
    ending: "disconnect",
  });
  // The worker keeps the finished steps and asks a replacement to continue.
  const partial = first.saved.at(-1)!;
  first.state.finalMessages = [
    ...first.state.finalMessages,
    partial,
    user("continue", "Continue"),
  ];
  const second = await run(first.state.finalMessages, steps(1, 4_000), {
    state: first.state,
  });
  expect(second.state.pruneReplay?.result).toBe("applied");

  const next = await run(
    [...first.saved, second.saved.at(-1)!, user("after")],
    [],
    { replay: true },
  );
  expect(compare(first.prompts.at(-1)!, next.prompts[0]).whole).toBe(true);
});

it("keeps the cut-off when a reconnected run resumes the chat", async () => {
  const history = await scanned();
  const lost = await run(history, steps(3, 4_000), {
    replay: true,
    ending: "tool",
  });
  // A resumed run reloads the same rows and adds its reminder at the end.
  const resumed = await run([...lost.saved, user("resume", "Resume")], [], {
    replay: true,
  });
  expect(compare(lost.prompts.at(-1)!, resumed.prompts[0]).whole).toBe(true);
});

it.each([false, null])(
  "sends exactly today's requests when the flag is %s",
  async (replay) => {
    const history = await scanned();
    const requests = async (value?: boolean | null) => {
      const result = await run(history, steps(3, 4_000), { replay: value });
      // The runner prefixes each run's new tool calls with a random namespace.
      return JSON.stringify(result.prompts).replace(
        /"[^"]*(call-\d+)"/g,
        '"$1"',
      );
    };
    // Ask never sets the state, which leaves the code before this change.
    const today = await requests();
    expect(await requests(replay)).toBe(today);
    expect(await requests(true)).not.toBe(today);
  },
);

it("never adds a startup summary, wherever the threshold falls", async () => {
  const history = await scanned();
  const start = async (replay: boolean, threshold?: number) => {
    // The threshold keeps a tenth of a small budget in reserve.
    mockContextBudget =
      threshold && threshold + Math.floor((threshold - 1) / 9);
    mockEvent.mockClear();
    mockSummaries.mockClear();
    const { prompts, state } = await run(history, [], { replay });
    const gate = mockEvent.mock.calls.find(
      ([name]) => name === "agent_startup_summary_gate",
    )![1];
    if (threshold) expect(gate.threshold_tokens).toBe(threshold);
    return {
      size: gate.projected_input_tokens as number,
      summarized: mockSummaries.mock.calls.length > 0,
      result: state.pruneReplay?.result,
      prompt: prompts[0],
    };
  };
  const today = (await start(false)).size;
  const kept = (await start(true)).size;
  expect(kept - today).toBeGreaterThan(10_000);

  const results = new Set<string | undefined>();
  const near = (size: number) => [-1, 0, 1].map((offset) => size + offset);
  for (const threshold of [
    ...near(today),
    ...near(kept),
    // The fallback begins one batch below; its estimate omits a few tokens.
    kept + PRUNE_BATCH_SAVINGS - 100,
    kept + PRUNE_BATCH_SAVINGS + 100,
  ]) {
    const off = await start(false, threshold);
    const on = await start(true, threshold);
    expect([threshold, on.summarized]).toEqual([threshold, off.summarized]);
    expect(off.summarized).toBe(threshold < today);
    results.add(on.result);
    if (on.result === "near_threshold") expect(on.prompt).toEqual(off.prompt);
    else expect(on.size + PRUNE_BATCH_SAVINGS).toBeLessThan(threshold + 100);
  }
  expect([...results]).toEqual(["near_threshold", "applied"]);
});

it.each([
  ["at startup", 0, [false, false, false, false, false]],
  ["during the run", 2, [false, true, false, false]],
])(
  "starts the cut-off over after a summary %s",
  async (_, pressureAfter, carried) => {
    const history = await scanned();
    mockCheckpointSizes.length = 0;
    mockPressureAfter = pressureAfter;
    const { state } = await run(history, steps(4, 1_000), { replay: true });
    expect(mockSummaries).toHaveBeenCalledTimes(1);
    expect(state.pruneReplay?.result).toBe("applied");
    // Replayed once into an empty checkpoint, and gone after the summary.
    expect(mockCheckpointSizes.map((size) => size > 0)).toEqual(carried);
  },
);

it("leaves old images and the reported shortened count as they are today", async () => {
  const history = [
    ...(
      await converse(
        [
          [
            ...steps(18, 5_000),
            ...steps(5, 1).map((s) => ({ ...s, image: true as const })),
          ],
          steps(4, 5_000),
        ],
        true,
      )
    ).at(-1)!.saved,
    user("next"),
  ];
  const start = async (replay: boolean) => {
    mockEvent.mockClear();
    const { prompts } = await run(history, [], { replay });
    const reported = mockEvent.mock.calls.find(
      ([name]) => name === "agent_startup_summary_gate",
    )![1].pruned_tool_output_count;
    return { prompt: prompts[0], reported };
  };
  const today = await start(false);
  const seeded = await start(true);
  const images = ({ prompt }: typeof today) =>
    JSON.stringify(prompt).split("Older image tool result omitted").length - 1;
  expect(images(today)).toBe(2);
  expect(images(seeded)).toBe(2);
  // The count is still the number of outputs this request shortened.
  expect(shortened(seeded.prompt)).toBeGreaterThan(0);
  expect(shortened(seeded.prompt)).toBeLessThan(shortened(today.prompt));
  expect(seeded.reported).toBe(shortened(seeded.prompt));
  expect(today.reported).toBe(shortened(today.prompt));
});

it("reports the first step's cache use in both arms", async () => {
  const history = await scanned();
  for (const replay of [true, false]) {
    const { state } = await run(history, steps(2, 1_000), { replay });
    expect(state.pruneReplay).toEqual({
      assignment: replay,
      ...(replay && { result: "applied" }),
      firstStepInputTokens: 1_000,
      firstStepCacheReadTokens: 900,
    });
  }
  expect((await run(history, [])).state.pruneReplay).toBeUndefined();
});
