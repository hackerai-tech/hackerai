/**
 * @jest-environment node
 *
 * Real streamText, tools, sandbox manager and acquisition budget. Only the
 * model, the E2B connect and remote reads are controlled.
 */
const mockConnect = jest.fn();
const mockSuspensionCheck = jest.fn();

jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: (...args: unknown[]) =>
    mockSuspensionCheck(...args),
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    event: jest.fn(),
    error: jest.fn(),
    warn: jest.fn(),
    info: jest.fn(),
  },
}));
jest.mock("@/lib/db/actions", () => ({}));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({ query: async () => [], mutation: async () => {} }),
}));
jest.mock("@/lib/cloud-recovery/store", () => ({
  readFailures: jest.fn(async () => null),
}));
jest.mock("@/lib/cloud-network/service", () => ({
  ensureCloudNetwork: jest.fn(async () => {}),
  parseCloudNetworkSuboperation: jest.fn(),
}));
jest.mock("../utils/cloud-workspace-routing", () => ({
  resolveCloudWorkspaceRegion: jest.fn(async () => "us-east-1"),
}));
jest.mock("../utils/cloud-workspace-guard", () => ({
  ...jest.requireActual("../utils/cloud-workspace-guard"),
  readCloudWorkspaceState: jest.fn(async () => ({
    version: 1,
    phase: "e2b",
    token: "owner",
    sourceId: "workspace-1",
    destinationId: "workspace-1",
    region: "us-east-1",
  })),
}));
jest.mock("../utils/sandbox", () => ({
  ...jest.requireActual("../utils/e2b-lease"),
  ensureSandboxConnection: (...args: unknown[]) => mockConnect(...args),
  E2BAcquisitionError: class E2BAcquisitionError extends Error {
    name = "E2BAcquisitionError";
    constructor(
      message: string,
      readonly diagnostics: Record<string, unknown> = {},
    ) {
      super(message);
    }
  },
}));
jest.mock("@e2b/code-interpreter", () => ({
  Sandbox: class {},
  CommandExitError: class extends Error {},
}));

import { streamText, type ToolSet } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { generateSummaryText } from "@/lib/chat/summarization/helpers";
import { phLogger } from "@/lib/posthog/server";
import { createTools } from "..";
import { E2BAcquisitionError } from "../utils/sandbox";
import {
  E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS,
  E2B_SANDBOX_LEASE_HEARTBEAT_INTERVAL_MS,
  markE2BSandboxLeaseFresh,
} from "../utils/e2b-lease";

type CreateToolsArgs = Parameters<typeof createTools>;
type Call = { toolName: string; input: unknown };

const writeCall: Call = {
  toolName: "file_write",
  input: {
    action: "write",
    path: "/home/user/notes.txt",
    text: "hello",
    brief: "Save notes",
  },
};
const terminalCall: Call = {
  toolName: "run_terminal_cmd",
  input: { command: "id", brief: "Check the user" },
};

const workspace = () => {
  const sandbox = {
    sandboxId: "workspace-1",
    files: { write: jest.fn(async () => {}) },
    commands: { run: jest.fn(async () => ({ exitCode: 0, stdout: "" })) },
    getMetrics: jest.fn(async () => []),
    setTimeout: jest.fn(async (_ms: number, _options?: unknown) => {}),
  };
  return sandbox;
};

const connectsAfter = (
  ms: number,
  sandbox: ReturnType<typeof workspace> = workspace(),
) => {
  mockConnect.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    markE2BSandboxLeaseFresh(sandbox as never);
    return { sandbox };
  });
  return sandbox;
};
const failsAfter = (ms: number, error: Error) =>
  mockConnect.mockImplementationOnce(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    throw error;
  });

/** A run as the durable Agent task creates it, in Full access by default. */
const startRun = (options?: {
  mode?: "agent" | "ask";
  preference?: string;
  requestToolApproval?: CreateToolsArgs[16];
  policy?: CreateToolsArgs[22];
}) => {
  const written: Array<{ type: string }> = [];
  const stop = new AbortController();
  const args = [] as unknown as CreateToolsArgs;
  args[0] = "user-1";
  args[1] = "chat-1";
  args[2] = {
    write: (part: { type: string }) => written.push(part),
  } as never;
  args[3] = options?.mode ?? "agent";
  args[4] = {} as never;
  args[8] = options?.preference ?? "e2b";
  args[9] = "service-key";
  args[12] = "pro";
  args[16] = options?.requestToolApproval;
  args[22] = {
    keepE2BLeaseAliveForRun: true,
    signal: stop.signal,
    ...options?.policy,
  };
  const run = createTools(...args);
  return {
    ...run,
    stop,
    connectionErrors: () =>
      written.filter((part) => part.type === "data-cloud-connection-error"),
    /** The Agent task's own cleanup order. */
    end: async () => {
      const ending = run
        .stopE2BSandboxRunLeaseHeartbeat()
        .then(() => run.releaseE2BSandboxIdleLease());
      await jest.advanceTimersByTimeAsync(5_000);
      await ending;
    },
  };
};

const ARGUMENT_MS = 1_000;
const DELTAS = 10;

type Finish = "tool-calls" | "length" | "provider-error";

/** Writes every call's arguments over one second, then ends its step. */
const modelWriting = (calls: Call[], finish: Finish = "tool-calls") =>
  new MockLanguageModelV3({
    doStream: async ({ abortSignal }) => ({
      stream: new ReadableStream({
        async start(controller) {
          let open = true;
          abortSignal?.addEventListener("abort", () => {
            open = false;
            controller.error(abortSignal.reason);
          });
          const inputs = calls.map((call) => JSON.stringify(call.input));
          calls.forEach(({ toolName }, index) =>
            controller.enqueue({
              type: "tool-input-start",
              id: `call-${index}`,
              toolName,
            }),
          );
          for (let delta = 0; delta < DELTAS; delta++) {
            await new Promise((resolve) =>
              setTimeout(resolve, ARGUMENT_MS / DELTAS),
            );
            if (!open) return;
            inputs.forEach((input, index) => {
              const size = Math.ceil(input.length / DELTAS);
              controller.enqueue({
                type: "tool-input-delta",
                id: `call-${index}`,
                delta: input.slice(delta * size, (delta + 1) * size),
              });
            });
          }
          if (finish === "provider-error") {
            controller.error(new Error("provider failed"));
            return;
          }
          if (finish === "tool-calls")
            calls.forEach(({ toolName }, index) => {
              controller.enqueue({
                type: "tool-input-end",
                id: `call-${index}`,
              });
              controller.enqueue({
                type: "tool-call",
                toolCallId: `call-${index}`,
                toolName,
                input: inputs[index],
              });
            });
          controller.enqueue({
            type: "finish",
            finishReason: { unified: finish, raw: finish },
            usage: {
              inputTokens: {
                total: 1,
                noCache: 1,
                cacheRead: 0,
                cacheWrite: 0,
              },
              outputTokens: { total: 1, text: 1, reasoning: 0 },
            },
          });
          controller.close();
        },
      }),
    }),
  });

const streamStep = (
  tools: ToolSet,
  calls: Call[],
  options?: { finish?: Finish; signal?: AbortSignal },
) => {
  const startedAt = Date.now();
  const at: Record<string, number> = {};
  const outputs: unknown[] = [];
  const result = streamText({
    model: modelWriting(calls, options?.finish),
    prompt: "Test",
    tools,
    abortSignal: options?.signal,
    onError: () => {},
  });
  const done = (async () => {
    try {
      for await (const part of result.fullStream) {
        at[part.type] ??= Date.now() - startedAt;
        if (part.type === "tool-result") outputs.push(part.output);
      }
    } catch {
      /* A stopped or failed step ends its stream. */
    }
  })();
  return { at, outputs, done };
};

const settle = async <T>(promise: Promise<T>, ms = 10_000): Promise<T> => {
  await jest.advanceTimersByTimeAsync(ms);
  return promise;
};

/** What the rollout data would say about each early connect. */
const reportedOutcomes = () =>
  jest
    .mocked(phLogger.event)
    .mock.calls.filter(([event]) => event === "cloud_sandbox_early_connection")
    .map(([, properties]) => properties?.outcome);

describe("connecting the cloud workspace while the first sandbox call is written", () => {
  beforeEach(() => {
    jest.mocked(phLogger.event).mockClear();
    jest.useFakeTimers({
      doNotFake: ["nextTick", "queueMicrotask", "setImmediate"],
    });
    mockConnect.mockReset();
    mockSuspensionCheck.mockReset().mockResolvedValue(undefined);
    for (const level of ["info", "warn", "error"] as const)
      jest.spyOn(console, level).mockImplementation(() => {});
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("overlaps a 1,500 ms connect with 1,000 ms of arguments without holding the stream", async () => {
    const sandbox = connectsAfter(1_500);
    let commandStartedAt = 0;
    sandbox.files.write.mockImplementation(async () => {
      commandStartedAt = Date.now();
    });
    const run = startRun();
    const startedAt = Date.now();
    const step = streamStep(run.tools, [writeCall]);
    await settle(step.done);

    expect(step.outputs).toEqual([
      expect.objectContaining({
        content: "File written: /home/user/notes.txt",
      }),
    ]);
    expect({
      inputStartToCommandStartMs: commandStartedAt - startedAt,
      connects: mockConnect.mock.calls.length,
      firstArgumentShownAtMs: step.at["tool-input-delta"],
    }).toEqual({
      inputStartToCommandStartMs: 1_500,
      connects: 1,
      firstArgumentShownAtMs: 100,
    });
  });

  it("connects once for parallel calls and adds no checks to later calls", async () => {
    const sandbox = connectsAfter(300);
    const run = startRun();
    await settle(streamStep(run.tools, [writeCall, writeCall]).done);
    expect(sandbox.files.write).toHaveBeenCalledTimes(2);
    expect(mockConnect).toHaveBeenCalledTimes(1);

    const checks = mockSuspensionCheck.mock.calls.length;
    const leaseCalls = sandbox.setTimeout.mock.calls.length;
    // Tools are rebuilt when the model changes; the run keeps one attempt.
    const later = streamStep(run.getToolsForModel("model-b"), [writeCall]);
    await jest.advanceTimersByTimeAsync(ARGUMENT_MS / 2);
    expect(mockSuspensionCheck).toHaveBeenCalledTimes(checks);
    expect(sandbox.setTimeout).toHaveBeenCalledTimes(leaseCalls);
    await settle(later.done);
    expect(mockConnect).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Parameters<typeof startRun>[0]]>([
    [
      "a run whose actions are reviewed",
      { requestToolApproval: (async () => ({ approved: true })) as never },
    ],
    [
      "a run that does not end its own lease",
      { policy: { keepE2BLeaseAliveForRun: false } },
    ],
    ["a run on the user's computer", { preference: "desktop" }],
  ])("does not connect early for %s", async (_name, options) => {
    connectsAfter(300);
    const run = startRun(options);
    void streamStep(run.tools, [writeCall]);
    await jest.advanceTimersByTimeAsync(ARGUMENT_MS - 1);
    expect(mockConnect).not.toHaveBeenCalled();
    expect(mockSuspensionCheck).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(10_000);
  });

  it("does not connect early for a summary, which only sends the tools along", async () => {
    connectsAfter(300);
    const run = startRun();
    const model = modelWriting([writeCall]);
    const text = "Summarize the notes.";
    await settle(
      generateSummaryText(
        [{ id: "message-1", role: "user", parts: [{ type: "text", text }] }],
        model,
        "agent",
        "System prompt",
        false,
        run.tools,
        undefined,
        undefined,
        undefined,
        undefined,
        { preservePrefix: true },
      ).catch(() => {}),
    );
    expect(model.doStreamCalls).toHaveLength(1);
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it("does not connect early after a stop or after an earlier attempt", async () => {
    const stopped = startRun();
    stopped.stop.abort(new Error("stopped"));
    void streamStep(stopped.tools, [writeCall]);
    await jest.advanceTimersByTimeAsync(ARGUMENT_MS - 1);
    expect(mockConnect).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(10_000);
    mockConnect.mockClear();

    // An attachment upload already tried to connect.
    failsAfter(0, new Error("busy"));
    const attempted = startRun();
    await settle(attempted.ensureSandbox().catch(() => {}));
    expect(mockConnect).toHaveBeenCalledTimes(1);
    void streamStep(attempted.tools, [writeCall]);
    await jest.advanceTimersByTimeAsync(ARGUMENT_MS - 1);
    expect(mockConnect).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(10_000);
  });

  it.each([
    ["before the calls run", 100],
    ["while the calls wait", 1_500],
  ])(
    "gives parallel calls the original error of a connect that failed %s",
    async (_name, connectMs) => {
      const error = new E2BAcquisitionError("Reopen this workspace first.", {
        // Permanent for the run: later calls get only a generic reason.
        cloud_resume_timeout_hold: true,
      } as never);
      failsAfter(connectMs, error);
      const run = startRun();
      const step = streamStep(run.tools, [writeCall, terminalCall]);
      await jest.advanceTimersByTimeAsync(ARGUMENT_MS - 1);
      expect(mockConnect).toHaveBeenCalledTimes(1);
      expect(run.connectionErrors()).toEqual([]);
      await settle(step.done);

      expect(step.outputs).toEqual([
        { error: error.message },
        { result: expect.objectContaining({ error: error.message }) },
      ]);
      expect(mockConnect).toHaveBeenCalledTimes(1);
      expect(run.connectionErrors()).toEqual([
        {
          type: "data-cloud-connection-error",
          data: { code: "unavailable", workspacePreserved: true },
        },
      ]);
      expect(reportedOutcomes()).toEqual(["failed"]);
      await expect(run.sandboxManager.getSandbox()).rejects.toMatchObject({
        name: "CloudAcquisitionBudgetExhaustedError",
      });
    },
  );

  it("hands over the identical error once and leaves the second attempt to the next call", async () => {
    const error = new Error("busy");
    failsAfter(100, error);
    const sandbox = connectsAfter(100);
    const run = startRun();
    await settle(streamStep(run.tools, [writeCall], { finish: "length" }).done);
    expect(run.connectionErrors()).toEqual([]);

    const first = expect(run.sandboxManager.getSandbox()).rejects.toBe(error);
    // A parallel call of the same step that had a little more to do first.
    for (let i = 0; i < 20; i++) await Promise.resolve();
    const sibling = expect(run.sandboxManager.getSandbox()).rejects.toBe(error);
    await settle(Promise.all([first, sibling]));
    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(run.connectionErrors()).toHaveLength(1);
    const second = await settle(run.sandboxManager.getSandbox());
    expect(second.sandbox).toBe(sandbox);
  });

  it("still blocks a user suspended after the early connect", async () => {
    const sandbox = connectsAfter(100);
    const run = startRun();
    const step = streamStep(run.tools, [writeCall]);
    await jest.advanceTimersByTimeAsync(ARGUMENT_MS - 1);
    expect(mockConnect).toHaveBeenCalledTimes(1);
    mockSuspensionCheck.mockRejectedValue(new Error("Account suspended"));
    await settle(step.done);

    expect(step.outputs).toEqual([{ error: "Account suspended" }]);
    expect(sandbox.files.write).not.toHaveBeenCalled();
    expect((await run.getSandboxSessionUsage()).e2bRuntimeMs).toBe(0);
  });

  it("charges a used workspace only from the call that uses it", async () => {
    const sandbox = connectsAfter(100);
    const run = startRun();
    let atCommandStart: number | undefined;
    sandbox.files.write.mockImplementation(async () => {
      atCommandStart = (await run.getSandboxSessionUsage()).e2bRuntimeMs;
    });
    const step = streamStep(run.tools, [writeCall]);
    await jest.advanceTimersByTimeAsync(ARGUMENT_MS - 1);
    // Connected for about 900 ms, and no call has asked for it yet.
    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect((await run.getSandboxSessionUsage()).e2bRuntimeMs).toBe(0);
    await jest.advanceTimersByTimeAsync(1_001);
    await step.done;
    expect(atCommandStart).toBe(0);
    expect(reportedOutcomes()).toEqual(["used"]);
    expect((await run.getSandboxSessionUsage()).e2bRuntimeMs).toBe(1_000);
  });

  describe.each([
    ["finished", 100],
    ["still in flight", 1_500],
  ])("a %s connect that no call used", (_name, connectMs) => {
    it.each(["stop", "length", "provider-error"] as const)(
      "is released, free and silent after %s",
      async (ending) => {
        const sandbox = connectsAfter(connectMs);
        const run = startRun();
        const step = streamStep(run.tools, [writeCall], {
          signal: run.stop.signal,
          ...(ending !== "stop" && { finish: ending }),
        });
        if (ending === "stop") {
          await jest.advanceTimersByTimeAsync(ARGUMENT_MS / 2);
          run.stop.abort(new Error("stopped"));
        } else await jest.advanceTimersByTimeAsync(ARGUMENT_MS);
        await step.done;
        expect(mockConnect).toHaveBeenCalledTimes(1);
        await run.end();

        expect(sandbox.files.write).not.toHaveBeenCalled();
        expect(run.connectionErrors()).toEqual([]);
        expect(await run.getSandboxSessionUsage()).toEqual({
          totalCostDollars: 0,
          e2bRuntimeMs: 0,
          e2bCostDollars: 0,
        });
        // One shortened lease, then no heartbeat that would extend it.
        await jest.advanceTimersByTimeAsync(
          3 * E2B_SANDBOX_LEASE_HEARTBEAT_INTERVAL_MS,
        );
        expect(sandbox.setTimeout.mock.calls.map(([ms]) => ms)).toEqual([
          E2B_SANDBOX_IDLE_RELEASE_TIMEOUT_MS,
        ]);
        expect(reportedOutcomes()).toEqual(["unused"]);
      },
    );

    it("is still reported when it failed, without showing an error", async () => {
      failsAfter(connectMs, new Error("busy"));
      const run = startRun();
      const step = streamStep(run.tools, [writeCall], { finish: "length" });
      await jest.advanceTimersByTimeAsync(ARGUMENT_MS);
      await step.done;
      await run.end();

      expect(reportedOutcomes()).toEqual(["failed"]);
      expect(run.connectionErrors()).toEqual([]);
      expect((await run.getSandboxSessionUsage()).e2bRuntimeMs).toBe(0);
    });
  });

  it("does not hold up run cleanup for a connect that never finishes", async () => {
    mockConnect.mockImplementationOnce(() => new Promise(() => {}));
    const run = startRun();
    await settle(
      streamStep(run.tools, [writeCall], { finish: "length" }).done,
      ARGUMENT_MS,
    );
    expect(mockConnect).toHaveBeenCalledTimes(1);
    let ended = false;
    void run.stopE2BSandboxRunLeaseHeartbeat().then(() => (ended = true));
    // A canceled run has five seconds for all of its remaining work.
    await jest.advanceTimersByTimeAsync(2_000);
    expect(ended).toBe(true);
  });

  it("stops a call that is waiting for the connect at once", async () => {
    connectsAfter(3_000);
    const run = startRun();
    void streamStep(run.tools, [writeCall]);
    await jest.advanceTimersByTimeAsync(ARGUMENT_MS / 2);
    const reason = new Error("stopped");
    const waiting = expect(run.sandboxManager.getSandbox()).rejects.toBe(
      reason,
    );
    await jest.advanceTimersByTimeAsync(10);
    run.stop.abort(reason);
    await waiting;
    expect((await run.getSandboxSessionUsage()).e2bRuntimeMs).toBe(0);
    await jest.advanceTimersByTimeAsync(10_000);
  });

  it("reconnects when the unused workspace paused before a later call", async () => {
    const paused = connectsAfter(100);
    const resumed = connectsAfter(100);
    const run = startRun();
    await settle(
      streamStep(run.tools, [writeCall], { finish: "provider-error" }).done,
    );
    paused.setTimeout.mockRejectedValue(new Error("not running"));
    await jest.advanceTimersByTimeAsync(8 * 60_000);

    const later = await settle(run.sandboxManager.getSandbox());
    expect(later.sandbox).toBe(resumed);
    expect(run.getSandbox()).toBe(resumed);
    await run.end();
    expect(reportedOutcomes()).toEqual(["replaced"]);
  });
});
