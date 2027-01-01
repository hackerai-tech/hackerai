/** @jest-environment node */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";

import type { WaitRevalidationCheck } from "../wait-for-user";

const createToken = jest.fn<any>();
const forToken = jest.fn<any>();
const setActiveWait = jest.fn<any>();
const captureEvent = jest.fn<any>();

jest.mock("@trigger.dev/sdk", () => ({
  wait: { createToken, forToken },
}));
jest.mock("@/lib/db/agent-user-wait", () => ({
  setActiveAgentUserWait: setActiveWait,
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: captureEvent },
}));

const context = {
  chatId: "chat-1",
  userID: "user-1",
  triggerRunId: "run-1",
};

const execute = async (
  overrides: Record<string, unknown> = {},
  toolOptions: {
    signal?: AbortSignal;
    abortRun?: (outcome: "timed_out" | "failed") => void;
    beforeSuspend?: () => Promise<void>;
    onWaitSuspend?: () => Promise<void>;
    onWaitResume?: () => void;
    pauseActiveTime?: () => void;
    resumeActiveTime?: () => void;
    revalidateAfterSuspend?: (
      toolCallId: string,
      markCheck: (check: WaitRevalidationCheck) => void,
    ) => Promise<void>;
    onReply?: (text: string) => void;
  } = {},
  toolCallId = "tool-1",
) => {
  const { createWaitForUserTool } = await import("../wait-for-user");
  const waitTool = createWaitForUserTool({ ...context, ...overrides } as any, {
    pauseActiveTime: jest.fn(),
    resumeActiveTime: jest.fn(),
    ...toolOptions,
  });
  return waitTool.execute?.({}, { toolCallId } as any);
};

const FAILURE_EVENT = "agent_wait_for_user_failed";
const failureEvents = () =>
  captureEvent.mock.calls
    .filter(([name]) => name === FAILURE_EVENT)
    .map(([, fields]) => fields);

/** The whole allowed payload: one closed stage and existing opaque IDs. */
const failureReceipt = (failureStage: string) => ({
  userId: context.userID,
  chat_id: context.chatId,
  trigger_run_id: context.triggerRunId,
  version: 1,
  failure_stage: failureStage,
});

describe("wait_for_user", () => {
  beforeEach(() => {
    jest.resetAllMocks();
    createToken.mockResolvedValue({ id: "waitpoint-1" });
    setActiveWait.mockResolvedValue("acquired");
    forToken.mockResolvedValue({
      ok: true,
      output: {
        chatId: "chat-1",
        userId: "user-1",
        runId: "run-1",
        toolCallId: "tool-1",
        replyId: "reply-1",
        text: "Option A",
      },
    });
  });

  it("parks the current run, returns the matching reply, and clears the wait", async () => {
    const abortRun = jest.fn();
    const onReply = jest.fn();
    await expect(execute({}, { abortRun, onReply })).resolves.toMatchObject({
      success: true,
      wait_outcome: "message_arrived",
      reply: "Option A",
    });
    expect(onReply).toHaveBeenCalledWith("Option A", expect.any(Number));
    expect(createToken).toHaveBeenCalledWith({
      idempotencyKey: "agent-user-wait:run-1:tool-1",
      timeout: "3h",
    });
    expect(setActiveWait).toHaveBeenNthCalledWith(1, {
      chatId: "chat-1",
      userId: "user-1",
      runId: "run-1",
      toolCallId: "tool-1",
      tokenId: "waitpoint-1",
    });
    expect(setActiveWait).toHaveBeenNthCalledWith(2, {
      chatId: "chat-1",
      userId: "user-1",
      runId: "run-1",
      toolCallId: "tool-1",
    });
    expect(captureEvent).toHaveBeenCalledWith(
      "agent_wait_for_user_started",
      expect.not.objectContaining({ reply: expect.anything() }),
    );
    expect(failureEvents()).toEqual([]);
    expect(abortRun).not.toHaveBeenCalled();
  });

  it("passes submittedAt (or pre-revalidation receive time) to onReply", async () => {
    const onReply = jest.fn();
    let knownDuringChecks = false;
    forToken.mockResolvedValueOnce({
      ok: true,
      output: {
        chatId: "chat-1",
        userId: "user-1",
        runId: "run-1",
        toolCallId: "tool-1",
        replyId: "reply-1",
        text: "Option A",
        submittedAt: 1_000,
      },
    });
    await execute(
      {},
      {
        onReply,
        revalidateAfterSuspend: async () => {
          knownDuringChecks = onReply.mock.calls.length === 1;
        },
      },
    );
    expect(onReply.mock.calls).toEqual([["Option A", 1_000]]);
    expect(knownDuringChecks).toBe(true);

    onReply.mockClear();
    let duringRevalidation = 0;
    await execute(
      {},
      {
        onReply,
        revalidateAfterSuspend: async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          duringRevalidation = Date.now();
        },
      },
    );
    expect(onReply).toHaveBeenCalledWith("Option A", expect.any(Number));
    expect(onReply.mock.calls[0][1]).toBeLessThanOrEqual(duringRevalidation);
  });

  it("refuses a reply for a different run", async () => {
    const abortRun = jest.fn();
    forToken.mockResolvedValue({
      ok: true,
      output: {
        chatId: "chat-1",
        userId: "user-1",
        runId: "another-run",
        toolCallId: "tool-1",
        text: "Option A",
      },
    });
    await expect(execute({}, { abortRun })).resolves.toMatchObject({
      success: false,
    });
    expect(setActiveWait).toHaveBeenCalledTimes(2);
    expect(abortRun).toHaveBeenCalledTimes(1);
    expect(failureEvents()).toEqual([failureReceipt("invalid_reply")]);
  });

  it("attributes an unreadable reply to the reply, not the wait", async () => {
    const abortRun = jest.fn();
    forToken.mockResolvedValue({ ok: true, output: undefined });
    await expect(execute({}, { abortRun })).rejects.toThrow(TypeError);
    expect(abortRun).toHaveBeenCalledWith("failed");
    expect(failureEvents()).toEqual([failureReceipt("invalid_reply")]);
  });

  it("attributes a failure to resume the run separately from the wait", async () => {
    const abortRun = jest.fn();
    const error = new Error("could not resume the lease");
    await expect(
      execute(
        {},
        {
          abortRun,
          onWaitSuspend: async () => {},
          onWaitResume: () => {
            throw error;
          },
        },
      ),
    ).rejects.toBe(error);
    expect(abortRun).toHaveBeenCalledWith("failed");
    expect(failureEvents()).toEqual([failureReceipt("resume")]);
  });

  it("does not park when a newer run owns the chat", async () => {
    setActiveWait.mockResolvedValue("stale");
    await expect(execute()).resolves.toMatchObject({ success: false });
    expect(forToken).not.toHaveBeenCalled();
  });

  it("reports timeout and releases the reply slot", async () => {
    const abortRun = jest.fn();
    forToken.mockResolvedValue({ ok: false, error: new Error("timed out") });
    await expect(execute({}, { abortRun })).resolves.toMatchObject({
      success: false,
      wait_outcome: "timed_out",
    });
    expect(setActiveWait).toHaveBeenCalledTimes(2);
    expect(abortRun).toHaveBeenCalledTimes(1);
    expect(abortRun).toHaveBeenCalledWith("timed_out");
    expect(failureEvents()).toEqual([]);
  });

  it("aborts if preparation fails before the wait starts", async () => {
    const abortRun = jest.fn();
    const error = new Error("could not release the free-run lock");
    await expect(
      execute(
        {},
        {
          abortRun,
          beforeSuspend: async () => {
            throw error;
          },
        },
      ),
    ).rejects.toBe(error);
    expect(abortRun).toHaveBeenCalledTimes(1);
    expect(forToken).not.toHaveBeenCalled();
    expect(setActiveWait).toHaveBeenCalledTimes(2);
    expect(failureEvents()).toEqual([failureReceipt("setup")]);
  });

  it("aborts if Trigger rejects while suspended", async () => {
    const abortRun = jest.fn();
    const error = new Error("waitpoint unavailable");
    forToken.mockRejectedValue(error);
    await expect(execute({}, { abortRun })).rejects.toBe(error);
    expect(abortRun).toHaveBeenCalledTimes(1);
    expect(setActiveWait).toHaveBeenCalledTimes(2);
    expect(failureEvents()).toEqual([failureReceipt("original_wait")]);
  });

  it("aborts if authorization changed before resuming", async () => {
    const abortRun = jest.fn();
    const error = new Error("entitlement changed");
    await expect(
      execute(
        {},
        {
          abortRun,
          revalidateAfterSuspend: async () => {
            throw error;
          },
        },
      ),
    ).rejects.toBe(error);
    expect(abortRun).toHaveBeenCalledTimes(1);
    expect(setActiveWait).toHaveBeenCalledTimes(2);
    expect(failureEvents()).toEqual([failureReceipt("revalidation")]);
  });

  it("names only the last check that started when revalidation fails", async () => {
    const abortRun = jest.fn();
    const error = new Error("PRIVATE capacity detail");
    await expect(
      execute(
        {},
        {
          abortRun,
          revalidateAfterSuspend: async (_toolCallId, markCheck) => {
            markCheck("model_authorization");
            markCheck("capacity");
            throw error;
          },
        },
      ),
    ).rejects.toBe(error);
    expect(abortRun.mock.calls).toEqual([["failed"]]);
    expect(failureEvents()).toEqual([
      { ...failureReceipt("revalidation"), revalidation_check: "capacity" },
    ]);
  });

  it("does not blame a passed check when recording the resume throws", async () => {
    const error = new Error("analytics unavailable");
    captureEvent.mockImplementation((name: unknown) => {
      if (name === "agent_wait_for_user_resumed") throw error;
    });
    await expect(
      execute(
        {},
        {
          revalidateAfterSuspend: async (_toolCallId, markCheck) =>
            markCheck("free_run_lock"),
        },
      ),
    ).rejects.toBe(error);
    expect(failureEvents()).toEqual([failureReceipt("revalidation")]);
  });

  it("keeps the checks of overlapping waits on one tool apart", async () => {
    const { createWaitForUserTool } = await import("../wait-for-user");
    createToken.mockImplementation(async ({ idempotencyKey }: any) => ({
      id: idempotencyKey.split(":").at(-1),
    }));
    forToken.mockImplementation(async ({ id }: any) => ({
      ok: true,
      output: { ...contextToIdentity(id), replyId: "reply", text: "Yes" },
    }));
    const firstMarked = Promise.withResolvers<void>();
    const secondFailed = Promise.withResolvers<void>();
    const waitTool = createWaitForUserTool(context as any, {
      revalidateAfterSuspend: async (toolCallId, markCheck) => {
        if (toolCallId === "tool-1") {
          markCheck("chat_read");
          firstMarked.resolve();
          await secondFailed.promise;
        } else {
          await firstMarked.promise;
          markCheck("capacity");
        }
        throw new Error(toolCallId);
      },
    });
    const run = (toolCallId: string) =>
      waitTool.execute?.({}, { toolCallId } as any) as Promise<unknown>;
    const first = expect(run("tool-1")).rejects.toThrow("tool-1");
    await expect(run("tool-2")).rejects.toThrow("tool-2");
    secondFailed.resolve();
    await first;
    expect(failureEvents()).toEqual([
      { ...failureReceipt("revalidation"), revalidation_check: "capacity" },
      { ...failureReceipt("revalidation"), revalidation_check: "chat_read" },
    ]);
  });

  it("recovers a failed release so the same run can ask another question", async () => {
    let activeTool: string | undefined;
    let releaseFailed = false;
    setActiveWait.mockImplementation(async (input: any) => {
      if (input.tokenId) {
        if (activeTool) return "busy";
        activeTool = input.toolCallId;
        return "acquired";
      }
      expect(input).toMatchObject(contextToIdentity(input.toolCallId));
      if (!releaseFailed) {
        releaseFailed = true;
        throw new Error("temporary database failure");
      }
      if (activeTool !== input.toolCallId) return "stale";
      activeTool = undefined;
      return "released";
    });
    const abortRun = jest.fn();
    await expect(execute({}, { abortRun })).resolves.toMatchObject({
      success: true,
      reply: "Option A",
    });
    forToken.mockResolvedValue({
      ok: true,
      output: {
        ...contextToIdentity("tool-2"),
        replyId: "reply-2",
        text: "Confirmed",
      },
    });
    await expect(execute({}, { abortRun }, "tool-2")).resolves.toMatchObject({
      success: true,
      reply: "Confirmed",
    });
    expect(activeTool).toBeUndefined();
    expect(abortRun).not.toHaveBeenCalled();
    expect(failureEvents()).toEqual([]);
  });

  // A release that fails after another outcome is secondary: only the first
  // failure is attributed, and a timeout is not a failure.
  it.each<[string, string[]]>([
    ["a reply", ["release"]],
    ["a failed wait", ["original_wait"]],
    ["a timeout", []],
    ["a mismatched reply", ["invalid_reply"]],
  ])(
    "aborts on persistent release failure after %s without masking an existing error",
    async (outcome, stages) => {
      const alreadyFailed = outcome === "a failed wait";
      jest.useFakeTimers();
      try {
        const abortRun = jest.fn();
        const originalError = new Error("waitpoint unavailable");
        if (alreadyFailed) forToken.mockRejectedValue(originalError);
        if (outcome === "a timeout")
          forToken.mockResolvedValue({ ok: false, error: originalError });
        if (outcome === "a mismatched reply")
          forToken.mockResolvedValue({
            ok: true,
            output: { ...contextToIdentity("another-tool"), text: "Option A" },
          });
        setActiveWait
          .mockResolvedValueOnce("acquired")
          .mockRejectedValue(new Error("database unavailable"));
        const result = execute(
          {},
          {
            abortRun,
            revalidateAfterSuspend: async (_toolCallId, markCheck) =>
              markCheck("free_run_lock"),
          },
        );
        const expectation = alreadyFailed
          ? expect(result).rejects.toBe(originalError)
          : expect(result).rejects.toThrow(
              "Could not release the Agent reply wait",
            );
        await jest.runAllTimersAsync();
        await expectation;
        expect(abortRun).toHaveBeenCalled();
        const releases = setActiveWait.mock.calls.slice(1);
        expect(releases).toHaveLength(3);
        for (const [identity] of releases)
          expect(identity).toEqual(contextToIdentity("tool-1"));
        expect(failureEvents()).toEqual(stages.map(failureReceipt));
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it.each(["a failed wait", "a mismatched reply", "a failed release"])(
    "keeps the outcome, abort and slot release when recording %s throws",
    async (failure) => {
      jest.useFakeTimers();
      try {
        captureEvent.mockImplementation((name: unknown) => {
          if (name === FAILURE_EVENT) throw new Error("analytics unavailable");
        });
        const abortRun = jest.fn();
        const error = new Error("waitpoint unavailable");
        if (failure === "a failed wait") forToken.mockRejectedValue(error);
        if (failure === "a mismatched reply")
          forToken.mockResolvedValue({
            ok: true,
            output: { ...contextToIdentity("another-tool"), text: "Option A" },
          });
        if (failure === "a failed release")
          setActiveWait
            .mockResolvedValueOnce("acquired")
            .mockRejectedValue(new Error("database unavailable"));
        const result = execute({}, { abortRun });
        const expectation =
          failure === "a failed wait"
            ? expect(result).rejects.toBe(error)
            : failure === "a mismatched reply"
              ? expect(result).resolves.toEqual({
                  success: false,
                  error: "The reply did not match this Agent wait.",
                })
              : expect(result).rejects.toThrow(
                  "Could not release the Agent reply wait",
                );
        await jest.runAllTimersAsync();
        await expectation;
        expect(failureEvents()).toHaveLength(1);
        expect(abortRun.mock.calls).toEqual([["failed"]]);
        expect(setActiveWait).toHaveBeenLastCalledWith(
          contextToIdentity("tool-1"),
        );
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it("suspends the E2B lease right before waiting and resumes it on wake, even if suspend rejects", async () => {
    const order: string[] = [];
    const onWaitSuspend = jest.fn(async () => {
      order.push("suspend");
      throw new Error("e2b setTimeout failed");
    });
    const onWaitResume = jest.fn(() => {
      order.push("resume");
    });
    forToken.mockImplementation(async () => {
      order.push("wait");
      return {
        ok: true,
        output: {
          chatId: "chat-1",
          userId: "user-1",
          runId: "run-1",
          toolCallId: "tool-1",
          replyId: "reply-1",
          text: "Continue",
        },
      };
    });

    await expect(
      execute({}, { onWaitSuspend, onWaitResume }),
    ).resolves.toMatchObject({
      success: true,
      wait_outcome: "message_arrived",
      reply: "Continue",
    });

    expect(order).toEqual(["suspend", "wait", "resume"]);
    expect(onWaitSuspend).toHaveBeenCalledTimes(1);
    expect(onWaitResume).toHaveBeenCalledTimes(1);
  });

  it("does not start the wait before the suspend hook has finished", async () => {
    let finishHook!: () => void;
    const onWaitSuspend = jest.fn(
      () => new Promise<void>((resolve) => (finishHook = resolve)),
    );
    const running = execute({}, { onWaitSuspend });
    while (!onWaitSuspend.mock.calls.length)
      await new Promise((resolve) => setImmediate(resolve));

    await new Promise((resolve) => setImmediate(resolve));
    expect(forToken).not.toHaveBeenCalled();

    finishHook();
    await running;
    expect(forToken).toHaveBeenCalledTimes(1);
  });

  it("does not suspend the E2B lease when beforeSuspend fails", async () => {
    const onWaitSuspend = jest.fn(async () => {});
    const onWaitResume = jest.fn();
    const beforeSuspend = jest.fn(async () => {
      throw new Error("lock release failed");
    });

    await expect(
      execute({}, { beforeSuspend, onWaitSuspend, onWaitResume }),
    ).rejects.toThrow("lock release failed");

    expect(onWaitSuspend).not.toHaveBeenCalled();
    expect(onWaitResume).not.toHaveBeenCalled();
    expect(forToken).not.toHaveBeenCalled();
  });
});

// The product stop must wake only this invocation's token, wait for the
// original SDK waiter to settle, then surface the first stop reason.
describe("wait_for_user product stop", () => {
  const TOKEN_ID = "waitpoint_stop1";
  const CALLBACK_URL = `https://api.trigger.dev/api/v1/waitpoints/tokens/${TOKEN_ID}/callback/${"a1".repeat(32)}`;
  const reply = {
    ...contextToIdentity("tool-1"),
    replyId: "reply-1",
    text: "Option A",
  };
  type Completion = { ok: true; output: unknown } | { ok: false; error: Error };

  let stop: AbortController;
  let reason: Error;
  let fetchMock: jest.Mock<any>;
  let engine: ReturnType<typeof createEngine>;
  const originalFetch = globalThis.fetch;

  /**
   * One waitpoint token with the platform's contract: the first completion is
   * kept and later ones are no-ops; the waiting run learns the winner only
   * when notified, which may be later than any HTTP response.
   */
  function createEngine() {
    let winner: Completion | undefined;
    let notify!: (result: unknown) => void;
    let outputReads = 0;
    const wait = new Promise((resolve) => {
      notify = resolve;
    });
    return {
      wait,
      complete(result: Completion) {
        winner ??= result;
      },
      get winner() {
        return winner;
      },
      get outputReads() {
        return outputReads;
      },
      /** Deliver the winner like the SDK does, counting any output reads. */
      notify() {
        const settled = winner!;
        notify({
          ok: settled.ok,
          get output() {
            outputReads++;
            return settled.ok ? settled.output : undefined;
          },
          get error() {
            outputReads++;
            return settled.ok ? undefined : settled.error;
          },
        });
      },
    };
  }

  /** Let the tool reach its next await without relying on wall-clock time. */
  async function until(condition: () => boolean) {
    for (let turn = 0; turn < 100 && !condition(); turn++)
      await new Promise(setImmediate);
    expect(condition()).toBe(true);
  }

  async function turns(count = 10) {
    for (let turn = 0; turn < count; turn++) await new Promise(setImmediate);
  }

  function track<T>(promise: Promise<T>) {
    const state = { settled: false };
    promise.then(
      () => (state.settled = true),
      () => (state.settled = true),
    );
    return state;
  }

  const callbackBody = (init: any) =>
    JSON.parse(new TextDecoder().decode(init.body));

  const STOP_EVENT = "agent_wait_for_user_stop_completion";
  const stopEvents = () =>
    captureEvent.mock.calls
      .filter(([name]) => name === STOP_EVENT)
      .map(([, fields]) => fields as Record<string, unknown>);

  /** The whole allowed payload: closed receipt fields and existing opaque IDs. */
  const stopReceipt = (fields: {
    completion_outcome: string;
    http_status: number | null;
    abort_source: string | null;
    original_wait_settled_at_receipt: boolean;
    elapsed_ms?: unknown;
  }) => ({
    userId: context.userID,
    chat_id: context.chatId,
    trigger_run_id: context.triggerRunId,
    version: 1,
    elapsed_ms: expect.any(Number),
    ...fields,
  });

  function expectBoundedElapsed(fields: Record<string, unknown>) {
    const elapsed = fields.elapsed_ms as number;
    expect(Number.isInteger(elapsed)).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(0);
    expect(elapsed).toBeLessThanOrEqual(60_000);
  }

  beforeEach(() => {
    jest.resetAllMocks();
    stop = new AbortController();
    reason = new Error("local_connection_lost");
    engine = createEngine();
    createToken.mockResolvedValue({
      id: TOKEN_ID,
      isCached: false,
      url: CALLBACK_URL,
    });
    setActiveWait.mockResolvedValue("acquired");
    forToken.mockImplementation(() => engine.wait);
    // The callback endpoint commits a marker only if nothing completed first.
    fetchMock = jest.fn(async (_url: unknown, init: any) => {
      engine.complete({ ok: true, output: callbackBody(init) });
      return new Response(null, { status: 200 });
    });
    globalThis.fetch = fetchMock as any;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it("does not create a token when the run already stopped", async () => {
    stop.abort(reason);
    await expect(execute({}, { signal: stop.signal })).rejects.toBe(reason);
    expect(createToken).not.toHaveBeenCalled();
    expect(setActiveWait).not.toHaveBeenCalled();
    expect(forToken).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(["creating the token", "acquiring the slot", "preparing"])(
    "never parks when stopped while %s and releases an acquired slot",
    async (phase) => {
      const stopNow = () => stop.abort(reason);
      if (phase === "creating the token")
        createToken.mockImplementationOnce(async () => {
          stopNow();
          return { id: TOKEN_ID, isCached: false, url: CALLBACK_URL };
        });
      if (phase === "acquiring the slot")
        setActiveWait.mockImplementationOnce(async () => {
          stopNow();
          return "acquired";
        });
      const pauseActiveTime = jest.fn();
      await expect(
        execute(
          {},
          {
            signal: stop.signal,
            pauseActiveTime,
            ...(phase === "preparing"
              ? { beforeSuspend: async () => stopNow() }
              : {}),
          },
        ),
      ).rejects.toBe(reason);
      expect(forToken).not.toHaveBeenCalled();
      expect(pauseActiveTime).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(setActiveWait.mock.calls).toEqual(
        phase === "creating the token"
          ? []
          : [
              [{ ...contextToIdentity("tool-1"), tokenId: TOKEN_ID }],
              [contextToIdentity("tool-1")],
            ],
      );
    },
  );

  it("completes only this token on stop and throws the first reason after the original wait settles", async () => {
    const resumeActiveTime = jest.fn();
    const revalidateAfterSuspend = jest.fn<any>();
    const result = execute(
      {},
      { signal: stop.signal, resumeActiveTime, revalidateAfterSuspend },
    );
    const state = track(result);
    await until(() => forToken.mock.calls.length === 1);

    stop.abort(reason);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, any];
    expect(url).toBe(CALLBACK_URL);
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    expect(init.signal).not.toBe(stop.signal);
    expect(init.signal.aborted).toBe(false);
    expect(callbackBody(init)).toEqual({ type: "agent_wait_stopped" });

    // An accepted completion is not the run's wake-up: keep awaiting.
    await turns();
    expect(engine.winner).toEqual({
      ok: true,
      output: { type: "agent_wait_stopped" },
    });
    expect(state.settled).toBe(false);
    expect(resumeActiveTime).not.toHaveBeenCalled();
    // The HTTP receipt is recorded while the original waiter is still pending.
    expect(stopEvents()).toEqual([
      stopReceipt({
        completion_outcome: "accepted",
        http_status: 200,
        abort_source: null,
        original_wait_settled_at_receipt: false,
      }),
    ]);
    expectBoundedElapsed(stopEvents()[0]);

    engine.notify();
    await expect(result).rejects.toBe(reason);
    expect(stopEvents()).toHaveLength(1);
    expect(engine.outputReads).toBe(0);
    expect(revalidateAfterSuspend).not.toHaveBeenCalled();
    expect(captureEvent).not.toHaveBeenCalledWith(
      "agent_wait_for_user_resumed",
      expect.anything(),
    );
    expect(resumeActiveTime).toHaveBeenCalledTimes(1);
    expect(setActiveWait).toHaveBeenLastCalledWith(contextToIdentity("tool-1"));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a delivered reply", { ok: true, output: reply }, false],
    ["the wait timeout", { ok: false, error: new Error("timed out") }, false],
    ["a cached completed token", { ok: true, output: reply }, true],
  ] as const)(
    "keeps %s that completed first and still stops",
    async (_name, first, isCached) => {
      createToken.mockResolvedValue({
        id: TOKEN_ID,
        isCached,
        url: CALLBACK_URL,
      });
      const abortRun = jest.fn();
      const revalidateAfterSuspend = jest.fn<any>();
      const result = execute(
        {},
        { signal: stop.signal, abortRun, revalidateAfterSuspend },
      );
      await until(() => forToken.mock.calls.length === 1);
      engine.complete(first as Completion);

      stop.abort(reason);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      engine.notify();

      await expect(result).rejects.toBe(reason);
      expect(engine.winner).toBe(first);
      expect(engine.outputReads).toBe(0);
      expect(revalidateAfterSuspend).not.toHaveBeenCalled();
      expect(abortRun).not.toHaveBeenCalledWith("timed_out");
    },
  );

  it("completes the token when the stop fires while the wait registers", async () => {
    forToken.mockImplementation(() => {
      stop.abort(reason);
      return engine.wait;
    });
    const result = execute({}, { signal: stop.signal });
    await until(() => fetchMock.mock.calls.length === 1);
    engine.notify();
    await expect(result).rejects.toBe(reason);
    expect(engine.winner).toEqual({
      ok: true,
      output: { type: "agent_wait_stopped" },
    });
  });

  it("sends one completion however often the stop is signalled", async () => {
    const result = execute({}, { signal: stop.signal });
    await until(() => forToken.mock.calls.length === 1);
    stop.abort(reason);
    stop.abort(new Error("later"));
    stop.signal.dispatchEvent(new Event("abort"));
    await turns();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    engine.notify();
    await expect(result).rejects.toBe(reason);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stopEvents()).toHaveLength(1);
  });

  it("keeps awaiting the original wait when the callback is not this token's", async () => {
    createToken.mockResolvedValue({
      id: TOKEN_ID,
      isCached: false,
      url: CALLBACK_URL.replace(TOKEN_ID, "waitpoint_other"),
    });
    const result = execute({}, { signal: stop.signal });
    const state = track(result);
    await until(() => forToken.mock.calls.length === 1);
    stop.abort(reason);
    await turns();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.settled).toBe(false);
    expect(stopEvents()).toEqual([
      stopReceipt({
        completion_outcome: "invalid_callback",
        http_status: null,
        elapsed_ms: 0,
        abort_source: null,
        original_wait_settled_at_receipt: false,
      }),
    ]);

    // A real reply still settles the original waiter; the stop still wins.
    engine.complete({ ok: true, output: reply });
    engine.notify();
    await expect(result).rejects.toBe(reason);
    expect(engine.outputReads).toBe(0);
    expect(stopEvents()).toHaveLength(1);
  });

  it("reports a failed request without its URL or error", async () => {
    fetchMock.mockRejectedValue(
      new TypeError(`fetch failed: ${CALLBACK_URL} (connect ECONNRESET)`),
    );
    const result = execute({}, { signal: stop.signal });
    await until(() => forToken.mock.calls.length === 1);
    stop.abort(reason);
    await until(() => stopEvents().length === 1);
    expect(stopEvents()).toEqual([
      stopReceipt({
        completion_outcome: "unknown",
        http_status: null,
        abort_source: null,
        original_wait_settled_at_receipt: false,
      }),
    ]);
    const captured = JSON.stringify(captureEvent.mock.calls);
    for (const secret of [CALLBACK_URL, "a1".repeat(32), TOKEN_ID, "ECONN"])
      expect(captured).not.toContain(secret);

    engine.complete({ ok: true, output: reply });
    engine.notify();
    await expect(result).rejects.toBe(reason);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an accepted request", CALLBACK_URL, false],
    ["an invalid callback stopped while the wait registers", "not a url", true],
  ])(
    "keeps the stop and original wait when recording %s throws",
    async (_case, url, stopWhileRegistering) => {
      createToken.mockResolvedValue({ id: TOKEN_ID, isCached: false, url });
      captureEvent.mockImplementation((name: unknown) => {
        if (name === STOP_EVENT) throw new Error("analytics unavailable");
      });
      if (stopWhileRegistering)
        forToken.mockImplementation(() => {
          stop.abort(reason);
          return engine.wait;
        });
      const resumeActiveTime = jest.fn();
      const result = execute({}, { signal: stop.signal, resumeActiveTime });
      const state = track(result);
      await until(() => forToken.mock.calls.length === 1);
      if (!stopWhileRegistering) stop.abort(reason);
      await until(() => stopEvents().length === 1);
      await turns();
      // Still awaiting the original waiter, with the request unchanged.
      expect(state.settled).toBe(false);
      expect(fetchMock).toHaveBeenCalledTimes(Number(!stopWhileRegistering));

      // Without a sent completion, a real reply settles the original waiter.
      engine.complete({ ok: true, output: reply });
      engine.notify();
      await expect(result).rejects.toBe(reason);
      expect(resumeActiveTime).toHaveBeenCalledTimes(1);
      expect(setActiveWait).toHaveBeenLastCalledWith(
        contextToIdentity("tool-1"),
      );
      expect(stopEvents()).toHaveLength(1);
    },
  );

  it("throws the first stop when the original wait rejects after it", async () => {
    let rejectWait!: (error: Error) => void;
    forToken.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectWait = reject;
        }),
    );
    const result = execute({}, { signal: stop.signal });
    await until(() => forToken.mock.calls.length === 1);
    stop.abort(reason);
    rejectWait(new Error("waitpoint unavailable"));
    await expect(result).rejects.toBe(reason);
    expect(failureEvents()).toEqual([]);
  });

  it("aborts its own in-flight completion once the original wait settles", async () => {
    let requestSignal: AbortSignal | undefined;
    fetchMock.mockImplementation(
      (_url: unknown, init: any) =>
        new Promise((_resolve, reject) => {
          requestSignal = init.signal;
          init.signal.addEventListener("abort", () =>
            reject(new Error(`request to ${CALLBACK_URL} aborted`)),
          );
        }),
    );
    const result = execute({}, { signal: stop.signal });
    await until(() => forToken.mock.calls.length === 1);
    engine.complete({ ok: true, output: reply });
    stop.abort(reason);
    expect(requestSignal?.aborted).toBe(false);

    engine.notify();
    await expect(result).rejects.toBe(reason);
    expect(requestSignal?.aborted).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(stopEvents()).toEqual([
      stopReceipt({
        completion_outcome: "unknown",
        http_status: null,
        abort_source: "original_wait_settled",
        original_wait_settled_at_receipt: true,
      }),
    ]);
  });

  it.each([
    ["a reply", { ok: true, output: reply }, "message_arrived"],
    ["a timeout", { ok: false, error: new Error("timed out") }, "timed_out"],
  ] as const)(
    "returns %s normally and ignores a later stop",
    async (_name, first, outcome) => {
      const result = execute({}, { signal: stop.signal });
      await until(() => forToken.mock.calls.length === 1);
      engine.complete(first as Completion);
      engine.notify();
      await expect(result).resolves.toMatchObject({ wait_outcome: outcome });

      stop.abort(reason);
      await turns();
      expect(fetchMock).not.toHaveBeenCalled();
      // Only a stopped wait records a completion receipt.
      expect(stopEvents()).toEqual([]);
    },
  );

  it("preserves the first stop when releasing the slot keeps failing", async () => {
    setActiveWait
      .mockResolvedValueOnce("acquired")
      .mockRejectedValue(new Error("database unavailable"));
    const result = execute({}, { signal: stop.signal });
    await until(() => forToken.mock.calls.length === 1);
    jest.useFakeTimers();
    try {
      stop.abort(reason);
      engine.notify();
      const expectation = expect(result).rejects.toBe(reason);
      await jest.runAllTimersAsync();
      await expectation;
      expect(setActiveWait).toHaveBeenCalledTimes(4);
    } finally {
      jest.useRealTimers();
    }
  });

  it("throws the first stop when it fires while revalidating a reply", async () => {
    const resumeActiveTime = jest.fn();
    const result = execute(
      {},
      {
        signal: stop.signal,
        resumeActiveTime,
        revalidateAfterSuspend: async () => {
          stop.abort(reason);
        },
      },
    );
    await until(() => forToken.mock.calls.length === 1);
    engine.complete({ ok: true, output: reply });
    engine.notify();
    await expect(result).rejects.toBe(reason);
    expect(captureEvent).not.toHaveBeenCalledWith(
      "agent_wait_for_user_resumed",
      expect.anything(),
    );
    // The original wait already settled and detached its stop listener.
    expect(fetchMock).not.toHaveBeenCalled();
    expect(resumeActiveTime).toHaveBeenCalledTimes(1);
    expect(setActiveWait).toHaveBeenLastCalledWith(contextToIdentity("tool-1"));
  });

  it("never parks when pausing the runtime budget stops the run", async () => {
    const resumeActiveTime = jest.fn();
    await expect(
      execute(
        {},
        {
          signal: stop.signal,
          pauseActiveTime: () => stop.abort(reason),
          resumeActiveTime,
        },
      ),
    ).rejects.toBe(reason);
    expect(forToken).not.toHaveBeenCalled();
    expect(resumeActiveTime).toHaveBeenCalledTimes(1);
    expect(setActiveWait).toHaveBeenLastCalledWith(contextToIdentity("tool-1"));
  });

  // A failure that lands after the stop must not replace its reason.
  it.each([
    "creating the token",
    "acquiring the slot",
    "preparing",
    "revalidating",
  ])("keeps the first stop when %s fails after it", async (phase) => {
    const late = new Error(`late ${phase} failure`);
    const failAfterStop = async (): Promise<never> => {
      stop.abort(reason);
      throw late;
    };
    if (phase === "creating the token")
      createToken.mockImplementationOnce(failAfterStop);
    if (phase === "acquiring the slot")
      setActiveWait.mockImplementationOnce(failAfterStop);
    const result = execute(
      {},
      {
        signal: stop.signal,
        ...(phase === "preparing" ? { beforeSuspend: failAfterStop } : {}),
        ...(phase === "revalidating"
          ? {
              revalidateAfterSuspend: async (_toolCallId, markCheck) => {
                markCheck("capacity");
                await failAfterStop();
              },
            }
          : {}),
      },
    );
    if (phase === "revalidating") {
      await until(() => forToken.mock.calls.length === 1);
      engine.complete({ ok: true, output: reply });
      engine.notify();
    }
    await expect(result).rejects.toBe(reason);
    expect(setActiveWait.mock.calls.length).toBe(
      phase === "creating the token" || phase === "acquiring the slot"
        ? Number(phase === "acquiring the slot")
        : 2,
    );
    expect(failureEvents()).toEqual([]);
  });

  it.each(["busy", "stale"])(
    "throws the first stop instead of reporting a %s slot acquired after it",
    async (outcome) => {
      setActiveWait.mockImplementationOnce(async () => {
        stop.abort(reason);
        return outcome;
      });
      await expect(execute({}, { signal: stop.signal })).rejects.toBe(reason);
      expect(setActiveWait).toHaveBeenCalledTimes(1);
      expect(forToken).not.toHaveBeenCalled();
    },
  );

  it.each(["creating the token", "the wait"])(
    "still reports an unstopped failure while %s unchanged",
    async (phase) => {
      const error = new Error(`${phase} unavailable`);
      if (phase === "creating the token") createToken.mockRejectedValue(error);
      else forToken.mockRejectedValue(error);
      // As in agent-long, the tool's own failure aborts the same stop signal;
      // that must not turn the original error into an abort.
      const abortRun = jest.fn(() => stop.abort());
      await expect(execute({}, { signal: stop.signal, abortRun })).rejects.toBe(
        error,
      );
      // Only an acquired wait's failure aborts the run and is attributed.
      expect(failureEvents()).toEqual(
        phase === "the wait" ? [failureReceipt("original_wait")] : [],
      );
    },
  );

  it("throws a stop that arrives while releasing the slot after a reply", async () => {
    setActiveWait
      .mockResolvedValueOnce("acquired")
      .mockImplementationOnce(async () => {
        stop.abort(reason);
        return "released";
      });
    const result = execute({}, { signal: stop.signal });
    await until(() => forToken.mock.calls.length === 1);
    engine.complete({ ok: true, output: reply });
    engine.notify();
    await expect(result).rejects.toBe(reason);
    expect(setActiveWait).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws a stop that arrives while every release retry fails after a reply", async () => {
    const abortRun = jest.fn();
    const unavailable = new Error("database unavailable");
    setActiveWait
      .mockResolvedValueOnce("acquired")
      .mockImplementationOnce(async () => {
        stop.abort(reason);
        throw unavailable;
      })
      .mockRejectedValue(unavailable);
    const result = execute({}, { signal: stop.signal, abortRun });
    await until(() => forToken.mock.calls.length === 1);
    jest.useFakeTimers();
    try {
      engine.complete({ ok: true, output: reply });
      engine.notify();
      const expectation = expect(result).rejects.toBe(reason);
      await jest.runAllTimersAsync();
      await expectation;
      // The existing three fenced release attempts still run.
      expect(setActiveWait.mock.calls.slice(1)).toEqual(
        Array(3).fill([contextToIdentity("tool-1")]),
      );
      expect(abortRun).not.toHaveBeenCalled();
      expect(failureEvents()).toEqual([]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("still returns a timeout whose own abort lands before the release", async () => {
    // As in agent-long, reporting the timeout aborts the same stop signal.
    const abortRun = jest.fn((_outcome: string) =>
      stop.abort("wait_for_user_timeout"),
    );
    const result = execute({}, { signal: stop.signal, abortRun });
    await until(() => forToken.mock.calls.length === 1);
    engine.complete({ ok: false, error: new Error("timed out") });
    engine.notify();
    await expect(result).resolves.toMatchObject({ wait_outcome: "timed_out" });
    expect(abortRun).toHaveBeenCalledWith("timed_out");
  });
});

function contextToIdentity(toolCallId: string) {
  return {
    chatId: context.chatId,
    userId: context.userID,
    runId: context.triggerRunId,
    toolCallId,
  };
}
