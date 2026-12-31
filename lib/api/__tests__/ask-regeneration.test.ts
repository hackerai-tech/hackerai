import type { UIMessage } from "ai";
import {
  isFinalAssistantSaveReceipt,
  persistAskResponse,
} from "../ask-regeneration";

const assistant = (id: string, text = "Here is the answer."): UIMessage[] => [
  {
    id,
    role: "assistant",
    parts: [{ type: "text", text }],
  },
];

/**
 * Mirrors the handler's save loops: saves each message in order (a rejected
 * acknowledgement propagates) and returns whether the final assistant
 * received a durable receipt.
 */
const saveLoop =
  (
    responseId: string,
    saves: Array<[{ id: string; role: string }, unknown]>,
  ): (() => Promise<boolean>) =>
  async () => {
    let finalAssistantSaved = false;
    for (const [message, acknowledgement] of saves) {
      const ack = await acknowledgement;
      if (isFinalAssistantSaveReceipt(message, responseId, ack)) {
        finalAssistantSaved = true;
      }
    }
    return finalAssistantSaved;
  };

const record = (
  responseId: string,
  overrides: Partial<Parameters<typeof persistAskResponse>[0]> = {},
) =>
  persistAskResponse({
    mode: "ask",
    succeeded: true,
    messages: assistant(responseId),
    responseId,
    persist: saveLoop(responseId, [
      [{ id: "user-1", role: "user" }, null],
      [{ id: responseId, role: "assistant" }, null],
    ]),
    ...overrides,
  });

describe("post-save hook (deferred regeneration cleanup)", () => {
  const hook = jest.fn(async () => {});
  beforeEach(() => {
    hook.mockClear();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("runs once after the durable save", async () => {
    let acknowledge!: (ack: unknown) => void;
    const pendingAck = new Promise<unknown>((resolve) => {
      acknowledge = resolve;
    });
    const pending = record("r1", {
      onPersistedSuccess: hook,
      persist: saveLoop("r1", [
        [{ id: "user-1", role: "user" }, null],
        [{ id: "r1", role: "assistant" }, pendingAck],
      ]),
    });
    await Promise.resolve();
    expect(hook).not.toHaveBeenCalled();

    acknowledge(null);
    await expect(pending).resolves.toBe(true);
    expect(hook).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Partial<Parameters<typeof record>[1]>]>([
    [
      "a fenced (stale_run) save of the reply",
      {
        persist: saveLoop("r1", [
          [{ id: "r1", role: "assistant" }, "stale_run"],
        ]),
      },
    ],
    [
      "a save of only the user message",
      { persist: saveLoop("r1", [[{ id: "user-1", role: "user" }, null]]) },
    ],
    [
      "an unexpected acknowledgement",
      {
        persist: saveLoop("r1", [
          [{ id: "r1", role: "assistant" }, { ok: true }],
        ]),
      },
    ],
    [
      "only an earlier assistant saved",
      {
        persist: saveLoop("r1", [[{ id: "earlier", role: "assistant" }, null]]),
      },
    ],
    ["no final save", { persist: saveLoop("r1", []) }],
    ["a cancelled or failed provider outcome", { succeeded: false }],
    ["an empty reply", { messages: assistant("r1", "  ") }],
    [
      "a reasoning-only reply",
      {
        messages: [
          {
            id: "r1",
            role: "assistant",
            parts: [{ type: "reasoning", text: "thinking" }],
          },
        ] as UIMessage[],
      },
    ],
  ])("never runs for %s", async (_, overrides) => {
    await record("r1", { onPersistedSuccess: hook, ...overrides });
    expect(hook).not.toHaveBeenCalled();
  });

  it("never runs when the save throws, and the save error propagates", async () => {
    const saveError = new Error("convex save failed");
    await expect(
      record("r1", {
        onPersistedSuccess: hook,
        persist: () => Promise.reject(saveError),
      }),
    ).rejects.toBe(saveError);
    expect(hook).not.toHaveBeenCalled();
  });

  it("a failing hook keeps the saved receipt and logs only the error type", async () => {
    const consoleWarn = jest
      .spyOn(console, "warn")
      .mockImplementation(() => {});
    const failing = jest.fn(async () => {
      throw new Error("REGENERATE_CHAIN_MISMATCH chat-private user-private");
    });

    await expect(record("r1", { onPersistedSuccess: failing })).resolves.toBe(
      true,
    );

    expect(failing).toHaveBeenCalledTimes(1);
    const logged = consoleWarn.mock.calls.map(([line]) => String(line));
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0])).toEqual({
      level: "warn",
      event: "free_ask_persisted_success_hook_failed",
      service: "ask-regeneration",
      error_name: "Error",
    });
  });
});
