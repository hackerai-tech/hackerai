/** @jest-environment node */
import {
  createModelPruneCheckpointState,
  pruneModelMessages,
} from "../prune-tool-outputs";
import { replayPruneCutoff } from "../prune-replay";

let mockCountedChars = 0;
jest.mock("@/lib/token-utils", () => {
  const actual = jest.requireActual("@/lib/token-utils");
  return {
    ...actual,
    safeCountTokens: (text: string) => {
      mockCountedChars += text.length;
      return actual.safeCountTokens(text);
    },
  };
});

type Message = Record<string, unknown>;
type Call = {
  tool?: string;
  input?: Record<string, unknown>;
  output: string;
};

const WINDOW = 400;
const BATCH = 300;
let ids = 0;

/** One Agent step: a model response and the results of its tool calls. */
const step = (calls: Call[]): Message[] => {
  const parts = calls.map((call) => ({
    id: `call-${++ids}`,
    toolName: call.tool ?? "run_terminal_cmd",
    ...call,
  }));
  return [
    {
      role: "assistant",
      content: parts.map(({ id, toolName, input }) => ({
        type: "tool-call",
        toolCallId: id,
        toolName,
        input: input ?? { command: `scan ${id}` },
      })),
    },
    {
      role: "tool",
      content: parts.map(({ id, toolName, output }) => ({
        type: "tool-result",
        toolCallId: id,
        toolName,
        output: { type: "text", value: output },
      })),
    },
  ];
};
const answer: Message = { role: "assistant", content: "Done." };
const question: Message = { role: "user", content: "Next question" };
const text = (tokens: number) => "scan ".repeat(tokens);

/** The run as it happened: one checkpoint, pruned before every request. */
const live = (steps: Message[][], ending: Message[] = [answer]) => {
  const checkpoint = createModelPruneCheckpointState();
  let messages: Message[] = [question];
  pruneModelMessages(messages, WINDOW, BATCH, checkpoint);
  steps.forEach((next, index) => {
    messages = [...messages, ...next];
    // A run stopped on a tool result never sent it.
    if (index < steps.length - 1 || ending.length > 0)
      pruneModelMessages(messages, WINDOW, BATCH, checkpoint);
  });
  return { saved: [...messages, ...ending], ended: checkpoint };
};

/** The cut-off of a follow-up's first request over the saved messages. */
const replayed = (saved: Message[]) => {
  const checkpoint = createModelPruneCheckpointState();
  pruneModelMessages(saved, WINDOW, BATCH, checkpoint, { replay: true });
  return [...checkpoint.prunedToolCallIds].sort();
};

const random = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
  return seed / 2_147_483_648;
};

it("ends at the live run's cut-off for every mix of tool results", () => {
  const next = random(7);
  const kinds: Array<() => Call> = [
    () => ({ output: text(Math.floor(next() * 250)) }),
    () => ({ output: "ok" }),
    // Larger than the whole window.
    () => ({ output: text(900) }),
    // Never shortened, whatever its age.
    () => ({ tool: "create_note", output: text(200) }),
    // An oversized input counts towards the batch with its short output.
    () => ({
      tool: "file",
      input: { action: "write", path: "/tmp/a", content: text(300) },
      output: "File written",
    }),
    // Already shortened when the chat was saved.
    () => ({ output: "[Terminal: ran 'scan' (exit code: 0)]" }),
    () => ({ output: `<|im_start|> ${text(50)}` }),
  ];
  let moved = 0;
  for (let chat = 0; chat < 150; chat++) {
    const steps = Array.from({ length: Math.ceil(next() * 14) }, () =>
      step(
        Array.from({ length: next() < 0.2 ? 3 : 1 }, () =>
          kinds[Math.floor(next() * kinds.length)](),
        ),
      ),
    );
    const { saved, ended } = live(steps);
    expect(replayed([...saved, question])).toEqual(
      [...ended.prunedToolCallIds].sort(),
    );
    if (ended.prunedToolCallIds.size > 0) moved++;
  }
  // The comparison means nothing if no chat ever filled a batch.
  expect(moved).toBeGreaterThan(75);
});

it("does not count a result the stopped run never sent as one more request", () => {
  const outputs = [350, 350, 350].map((size, index) => ({
    msgIdx: 2 + index * 2,
    tokens: size,
    savings: size,
  }));
  // The third result fills the batch, but no response follows it.
  expect(replayPruneCutoff(outputs, [1, 3, 5], WINDOW, BATCH)).toBe(0);
  expect(replayPruneCutoff(outputs, [1, 3, 5, 7], WINDOW, BATCH)).toBe(1);
});

it("does not count an output shortened in storage at its former size", () => {
  const chat = (first: string) =>
    live(
      [first, text(100), text(100), text(100), text(350)].map((output) =>
        step([{ output }]),
      ),
    ).saved;
  // The first result decides whether the outputs past the window fill a batch.
  expect(replayed(chat(text(350)))).toHaveLength(3);
  expect(replayed(chat("[Terminal: ran 'scan' (exit code: 0)]"))).toHaveLength(
    0,
  );
});

it("counts each output once, however many requests it replays", () => {
  const work = (steps: number, replay: boolean) => {
    const saved = Array.from({ length: steps }, () =>
      step([{ output: text(100) }]),
    ).flat();
    mockCountedChars = 0;
    pruneModelMessages(
      [...saved, answer],
      WINDOW,
      BATCH,
      createModelPruneCheckpointState(),
      { replay },
    );
    return mockCountedChars;
  };
  // Only the short placeholders are counted on top of the ordinary prune.
  expect(work(400, true)).toBeLessThan(work(400, false) * 1.3);
  expect(work(400, true)).toBeLessThan(work(200, true) * 2.1);

  const reads = (steps: number) => {
    let count = 0;
    const outputs = Array.from({ length: steps }, (_, index) => ({
      msgIdx: index * 2 + 1,
      savings: 90,
      get tokens() {
        count++;
        return 100;
      },
    }));
    const responses = outputs.map((output) => output.msgIdx + 1);
    expect(
      replayPruneCutoff(outputs, responses, WINDOW, BATCH),
    ).toBeGreaterThan(steps - 10);
    return count;
  };
  expect(reads(2_000)).toBeLessThan(reads(1_000) * 2.1);
});
