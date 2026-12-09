import type { ChatMessage } from "@/types";
import {
  AGENT_LONG_PARTIAL_SAVE_GRACE_MS,
  createGatedAgentPartialSaveWrite,
  getLatestAgentLongAssistantMessageForPartialSave as snapshot,
  hasPersistedAssistantMessageForRun,
} from "../agent-partial-save-snapshot";
import { createAgentPartialSaveQueue } from "../agent-partial-save-queue";

const assistant = (id: string): ChatMessage => ({
  id,
  role: "assistant",
  parts: [{ type: "text", text: "Partial progress" }],
});

it("does not enqueue an old response under a newly correlated run", async () => {
  const queue = createAgentPartialSaveQueue();
  const write = jest.fn(async () => ({ ok: true, status: 200 }));
  const old = assistant("run_previous");
  const stale = snapshot([old], "run_current");
  if (stale) await queue.save("chat", stale.id, write);
  expect(stale).toBeUndefined();
  expect(await queue.flush("chat")).toBe(false);
  expect(write).not.toHaveBeenCalled();

  // When this run's response arrives, it is still eligible for persistence.
  const current = snapshot([old, assistant("run_current")], "run_current");
  expect(current?.id).toBe("run_current");
  await queue.save("chat", current!.id, write);
  await queue.flush("chat");
  expect(write).toHaveBeenCalledTimes(1);
});

it("does not search backwards into an earlier turn or another run", () => {
  const current = assistant("run_current");
  expect(
    snapshot([current, assistant("run_other")], "run_current"),
  ).toBeUndefined();
  expect(
    snapshot(
      [current, { id: "user-next", role: "user", parts: [] }],
      "run_current",
    ),
  ).toBeUndefined();
  expect(snapshot([], "run_current")).toBeUndefined();
});

it("preserves current-run progress and timing while excluding heartbeat-only saves", () => {
  const message = {
    ...assistant("run_current"),
    metadata: { generationStartedAt: 100, generationTimeMs: 200 },
    parts: [
      { type: "data-agent-heartbeat", data: { timestamp: 300 } },
      { type: "text", text: "Partial progress" },
    ],
  } as ChatMessage;
  expect(snapshot([message], "run_current")).toEqual({
    id: "run_current",
    role: "assistant",
    parts: [{ type: "text", text: "Partial progress" }],
    generationStartedAt: 100,
    generationTimeMs: 200,
  });
  expect(message.parts).toHaveLength(2);
  expect(
    snapshot([{ ...message, parts: [message.parts[0]] }], "run_current"),
  ).toBeUndefined();
});

it("strips data-terminal parts and providerMetadata (incl. openrouter.reasoning_details) without mutating input", () => {
  const terminalChunk = "line output from nmap scan ".repeat(200);
  const encryptedReasoning = "R".repeat(8_000);
  const message = {
    id: "run_current",
    role: "assistant",
    parts: [
      {
        type: "reasoning",
        text: "Planning port scan",
        providerMetadata: {
          openrouter: {
            reasoning_details: [
              { type: "reasoning.encrypted", data: encryptedReasoning },
            ],
          },
          anthropic: { signature: "S".repeat(1_000) },
        },
      },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "call-completed",
        state: "output-available",
        input: { command: "nmap -sV target" },
        output: { result: { exitCode: 0, stdout: "80/tcp open http\n" } },
        callProviderMetadata: {
          openrouter: {
            reasoning_details: [{ type: "text", text: encryptedReasoning }],
          },
        },
        resultProviderMetadata: {
          google: { thoughtSignature: "T".repeat(1_000) },
        },
      },
      // Streaming data-terminal chunks already captured in the completed tool output
      ...Array.from({ length: 5 }, (_, i) => ({
        type: "data-terminal",
        data: {
          toolCallId: "call-completed",
          terminal: `${i}:${terminalChunk}`,
        },
      })),
      // An interrupted terminal tool should still preserve its streamed output
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "call-in-progress",
        state: "input-available",
        input: { command: "ffuf -u https://target/FUZZ" },
      },
      {
        type: "data-terminal",
        data: { toolCallId: "call-in-progress", terminal: "partial stdout\n" },
      },
      { type: "data-agent-heartbeat", data: { timestamp: 999 } },
      {
        type: "text",
        text: "Found HTTP on port 80.",
        providerMetadata: {
          openrouter: { reasoning_details: [{ data: encryptedReasoning }] },
        },
      },
    ],
  } as unknown as ChatMessage;

  const originalPartCount = message.parts.length;
  const rawBytes = Buffer.byteLength(JSON.stringify(message), "utf8");
  const result = snapshot([message], "run_current");
  expect(result).toBeDefined();
  expect(message.parts).toHaveLength(originalPartCount);

  const cleanedBytes = Buffer.byteLength(JSON.stringify(result), "utf8");
  // Stripping duplicated data-terminal chunks and providerMetadata shrinks the
  // crash snapshot by well over 4x on a realistic tool+reasoning payload.
  expect(cleanedBytes * 4).toBeLessThan(rawBytes);

  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain("data-terminal");
  expect(serialized).not.toContain("data-agent-heartbeat");
  expect(serialized).not.toContain("providerMetadata");
  expect(serialized).not.toContain("callProviderMetadata");
  expect(serialized).not.toContain("resultProviderMetadata");
  expect(serialized).not.toContain("reasoning_details");

  // Interrupted terminal tool keeps its accumulated streaming stdout.
  const interruptedTool = result!.parts.find(
    (part: any) => part.toolCallId === "call-in-progress",
  ) as any;
  expect(interruptedTool).toMatchObject({
    state: "output-error",
    output: { result: { stdout: "partial stdout\n", stderr: "" } },
  });
});

it("preserves streamed data-terminal stdout on completed tools with empty output without altering non-empty outputs", () => {
  const message = {
    id: "run_current",
    role: "assistant",
    parts: [
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "call-empty-error",
        state: "output-available",
        input: { command: "nmap -sV target" },
        output: {
          result: {
            exitCode: 1,
            output: "",
            error: "Command wait timed out",
            executionOutcome: "unknown",
          },
        },
      },
      {
        type: "data-terminal",
        data: { toolCallId: "call-empty-error", terminal: "80/tcp open\n" },
      },
      {
        type: "data-terminal",
        data: { toolCallId: "call-empty-error", terminal: "443/tcp open\n" },
      },
      {
        type: "tool-shell",
        toolCallId: "call-shell-empty",
        state: "output-error",
        input: { action: "exec", command: "id" },
        output: { output: "", exitCode: 1 },
        errorText: "wait failed",
      },
      {
        type: "data-terminal",
        data: { toolCallId: "call-shell-empty", terminal: "uid=0(root)\n" },
      },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "call-authoritative",
        state: "output-available",
        input: { command: "echo ok" },
        output: { result: { exitCode: 0, output: "authoritative output\n" } },
      },
      {
        type: "data-terminal",
        data: { toolCallId: "call-authoritative", terminal: "stale chunk\n" },
      },
    ],
  } as unknown as ChatMessage;

  const result = snapshot([message], "run_current");
  expect(result).toBeDefined();
  expect(JSON.stringify(result)).not.toContain("data-terminal");

  const emptyErrorTool = result!.parts.find(
    (part: any) => part.toolCallId === "call-empty-error",
  ) as any;
  expect(emptyErrorTool.output).toEqual({
    result: {
      exitCode: 1,
      output: "80/tcp open\n443/tcp open\n",
      error: "Command wait timed out",
      executionOutcome: "unknown",
    },
  });

  const emptyShellTool = result!.parts.find(
    (part: any) => part.toolCallId === "call-shell-empty",
  ) as any;
  expect(emptyShellTool.output).toEqual({
    output: "uid=0(root)\n",
    exitCode: 1,
  });

  const authoritativeTool = result!.parts.find(
    (part: any) => part.toolCallId === "call-authoritative",
  ) as any;
  expect(authoritativeTool.output).toEqual({
    result: { exitCode: 0, output: "authoritative output\n" },
  });
});

describe("persisted-message partial-save gating", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("detects when paginated Convex messages already hold the assistant message for the run", () => {
    expect(hasPersistedAssistantMessageForRun(undefined, "run_1")).toBe(false);
    expect(
      hasPersistedAssistantMessageForRun(
        [{ id: "run_1", role: "user" }],
        "run_1",
      ),
    ).toBe(false);
    expect(
      hasPersistedAssistantMessageForRun(
        [
          { id: "user_1", role: "user" },
          { id: "run_1", role: "assistant" },
        ],
        "run_1",
      ),
    ).toBe(true);
  });

  it("skips redundant partial-save when the assistant message lands during the grace window", async () => {
    let persistedMessages: Array<{ id: string; role: string }> = [
      { id: "user_1", role: "user" },
    ];
    const networkWrite = jest.fn(async () => ({ ok: true, status: 200 }));
    const queue = createAgentPartialSaveQueue();

    const pendingSave = queue.save(
      "chat_1",
      "chat_1:run_1",
      createGatedAgentPartialSaveWrite({
        isPersisted: () =>
          hasPersistedAssistantMessageForRun(persistedMessages, "run_1"),
        write: networkWrite,
      }),
    );

    // Convex delivers the final assistant message 150ms after active_trigger_run_id clears.
    await jest.advanceTimersByTimeAsync(150);
    persistedMessages = [
      ...persistedMessages,
      { id: "run_1", role: "assistant" },
    ];
    await jest.advanceTimersByTimeAsync(AGENT_LONG_PARTIAL_SAVE_GRACE_MS);
    await pendingSave;

    expect(networkWrite).not.toHaveBeenCalled();
    expect(await queue.flush("chat_1")).toBe(false);
  });

  it("still uploads and retries crash partial-saves when Convex never persists the message", async () => {
    const persistedMessages: Array<{ id: string; role: string }> = [
      { id: "user_1", role: "user" },
    ];
    const networkWrite = jest
      .fn<() => Promise<{ ok: boolean; status: number }>>()
      .mockResolvedValueOnce({ ok: false, status: 500 })
      .mockResolvedValueOnce({ ok: true, status: 200 });
    const queue = createAgentPartialSaveQueue();

    const firstAttempt = queue.save(
      "chat_1",
      "chat_1:run_crash",
      createGatedAgentPartialSaveWrite({
        isPersisted: () =>
          hasPersistedAssistantMessageForRun(persistedMessages, "run_crash"),
        write: networkWrite,
      }),
    );
    const caughtFirstAttempt = firstAttempt.catch((error) => error);

    await jest.advanceTimersByTimeAsync(AGENT_LONG_PARTIAL_SAVE_GRACE_MS);
    await expect(caughtFirstAttempt).resolves.toBeInstanceOf(Error);
    expect(networkWrite).toHaveBeenCalledTimes(1);

    // Explicit recovery flush retries immediately without waiting another grace period.
    await expect(queue.flush("chat_1")).resolves.toBe(false);
    expect(networkWrite).toHaveBeenCalledTimes(2);
  });
});
