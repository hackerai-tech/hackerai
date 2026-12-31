import { EventEmitter } from "events";
import {
  OperationChannelRouter,
  sandboxOperationChannel,
} from "../operation-channels";
import {
  CentrifugoMessageReassembler,
  RELAY_QUEUE_MAX_MESSAGES,
  RelayOutputOverflowError,
} from "../centrifugo-transport";

class Subscription extends EventEmitter {
  presence = jest.fn().mockResolvedValue({ clients: {} });
  subscribe = jest.fn();
  unsubscribe = jest.fn();
  ready = jest.fn().mockResolvedValue(undefined);
  publish = jest.fn().mockResolvedValue(undefined);
}

const request = (id: string, type = "command") => ({
  type,
  [type.startsWith("file_")
    ? "requestId"
    : type === "pty_create"
      ? "sessionId"
      : "commandId"]: id,
  operationChannel: true,
  targetConnectionId: "conn-1",
});

describe("operation channels", () => {
  let subs: Subscription[];
  let client: { newSubscription: jest.Mock; removeSubscription: jest.Mock };
  let router: OperationChannelRouter<Subscription>;
  beforeEach(() => {
    jest.useFakeTimers();
    subs = [];
    client = {
      newSubscription: jest.fn(() => {
        const s = new Subscription();
        subs.push(s);
        return s;
      }),
      removeSubscription: jest.fn(),
    };
    router = new OperationChannelRouter<Subscription>(
      client,
      "user-1",
      "conn-1",
    );
  });
  afterEach(() => {
    router.stop();
    jest.useRealTimers();
  });

  it("retries only a lost readiness acknowledgement and starts the file operation once", async () => {
    const sub = new Subscription();
    sub.publish.mockRejectedValueOnce({ code: 1, message: "timeout" });
    client.newSubscription.mockReturnValueOnce(sub);
    const handle = jest.fn();
    const start = request("ready", "file_append");
    await router.dispatch(start, handle);
    await router.dispatch(start, handle);
    expect(sub.publish).toHaveBeenCalledTimes(2);
    expect(sub.publish.mock.calls[0]).toEqual(sub.publish.mock.calls[1]);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("recovers a lost file reply without replaying the mutation and waits for receiver acknowledgement", async () => {
    const append = jest.fn();
    const start = {
      ...request("append", "file_append"),
      fileResponseAck: true,
    };
    await router.dispatch(start, append);
    subs[0].presence.mockResolvedValue({
      clients: { receiver: { user: "user-1" } },
    });
    subs[0].publish.mockRejectedValueOnce({ code: 1 });
    const reply = { type: "file_ok", requestId: "append" };
    await router.publish(reply);
    expect(subs[0].unsubscribe).not.toHaveBeenCalled();
    await router.dispatch(start, append);
    expect(append).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1000);
    expect(subs[0].publish).toHaveBeenLastCalledWith(reply);
    // Broker acceptance alone is insufficient: the receiver may be absent.
    expect(subs[0].unsubscribe).not.toHaveBeenCalled();
    subs[0].emit("publication", {
      data: {
        type: "file_response_ack",
        requestId: "append",
        targetConnectionId: "wrong",
      },
    });
    expect(subs[0].unsubscribe).not.toHaveBeenCalled();
    subs[0].emit("publication", {
      data: {
        type: "file_response_ack",
        requestId: "append",
        targetConnectionId: "conn-1",
      },
    });
    expect(subs[0].unsubscribe).toHaveBeenCalledTimes(1);
    const count = subs[0].publish.mock.calls.length;
    await jest.advanceTimersByTimeAsync(5000);
    expect(subs[0].publish).toHaveBeenCalledTimes(count);
    await router.dispatch(start, append);
    expect(append).toHaveBeenCalledTimes(1);
  });

  it("reports an oversized retained reply without retrying or replaying the file operation", async () => {
    const handle = jest.fn();
    const start = {
      ...request("oversized", "file_read"),
      fileResponseAck: true,
    };
    await router.dispatch(start, handle);
    subs[0].publish.mockClear();
    subs[0].presence.mockResolvedValue({
      clients: { receiver: { user: "user-1" } },
    });
    await expect(
      router.publish({
        type: "file_read_result",
        requestId: "oversized",
        content: "x".repeat(3 * 1024 * 1024),
      }),
    ).rejects.toBeInstanceOf(RelayOutputOverflowError);
    await jest.advanceTimersByTimeAsync(10000);
    expect(subs[0].publish).toHaveBeenCalledTimes(1);
    expect(subs[0].publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: "file_error", requestId: "oversized" }),
    );
    expect(subs[0].unsubscribe).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
    await router.dispatch(start, handle);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("keeps the first immutable file outcome and drops retained replies on stop", async () => {
    await router.dispatch(
      { ...request("file", "file_write"), fileResponseAck: true },
      jest.fn(),
    );
    subs[0].presence.mockResolvedValue({
      clients: { receiver: { user: "user-1" } },
    });
    const reply = { type: "file_ok", requestId: "file" };
    await router.publish(reply);
    reply.type = "file_error";
    await router.publish({
      type: "file_error",
      requestId: "file",
      message: "later delivery failure",
    });
    await jest.advanceTimersByTimeAsync(1000);
    expect(subs[0].publish).toHaveBeenLastCalledWith({
      type: "file_ok",
      requestId: "file",
    });
    router.stop();
    const count = subs[0].publish.mock.calls.length;
    await jest.advanceTimersByTimeAsync(200000);
    expect(subs[0].publish).toHaveBeenCalledTimes(count);
  });

  it("does not retransmit file contents to an absent receiver and expires retained state", async () => {
    const handle = jest.fn();
    const start = { ...request("expire", "file_read"), fileResponseAck: true };
    await router.dispatch(start, handle);
    await router.publish({
      type: "file_read_result",
      requestId: "expire",
      content: "bounded fixture",
    });
    const count = subs[0].publish.mock.calls.length;
    await jest.advanceTimersByTimeAsync(200000);
    expect(subs[0].publish).toHaveBeenCalledTimes(count);
    expect(subs[0].unsubscribe).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
    await router.dispatch(start, handle);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("backs off presence polling progressively (5s, 5s, 10s, 10s, 20s, 30s) while waiting for an absent file receiver", async () => {
    const start = { ...request("absent", "file_read"), fileResponseAck: true };
    await router.dispatch(start, jest.fn());
    const t0 = Date.now();
    const presenceTimes: number[] = [];
    let receiverPresent = false;
    subs[0].presence.mockImplementation(async () => {
      presenceTimes.push(Date.now() - t0);
      return receiverPresent
        ? { clients: { receiver: { user: "user-1" } } }
        : { clients: {} };
    });
    const reply = {
      type: "file_read_result",
      requestId: "absent",
      content: "payload",
    };
    await router.publish(reply);
    const initialPublishes = subs[0].publish.mock.calls.length;

    // Polls at 1s (+5s), 6s (+5s), 11s (+10s), 21s (+10s), 31s (+20s),
    // 51s (+30s cap), 81s (+30s cap), 111s.
    await jest.advanceTimersByTimeAsync(111_000);
    expect(presenceTimes).toEqual([
      1_000, 6_000, 11_000, 21_000, 31_000, 51_000, 81_000, 111_000,
    ]);
    expect(subs[0].publish).toHaveBeenCalledTimes(initialPublishes);

    // Receiver returns on the next poll and immediately receives the retained reply.
    receiverPresent = true;
    await jest.advanceTimersByTimeAsync(30_000);
    expect(subs[0].publish).toHaveBeenCalledTimes(initialPublishes + 1);
    expect(subs[0].publish).toHaveBeenLastCalledWith(reply);
    subs[0].emit("publication", {
      data: {
        type: "file_response_ack",
        requestId: "absent",
        targetConnectionId: "conn-1",
      },
    });
    expect(subs[0].unsubscribe).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("delivers a retained file_stat reply before the 35s receiver deadline when the receiver reconnects between 17s and 30s", async () => {
    const start = {
      ...request("stat-reconnect", "file_stat"),
      fileResponseAck: true,
    };
    await router.dispatch(start, jest.fn());
    const t0 = Date.now();
    let receiverPresent = false;
    let deliveredAt: number | null = null;
    subs[0].presence.mockImplementation(async () =>
      receiverPresent
        ? { clients: { receiver: { user: "user-1" } } }
        : { clients: {} },
    );
    const reply = {
      type: "file_stat_result",
      requestId: "stat-reconnect",
      exists: true,
    };
    await router.publish(reply);
    const initialPublishes = subs[0].publish.mock.calls.length;
    subs[0].publish.mockImplementation(async () => {
      deliveredAt = Date.now() - t0;
    });

    // Receiver is disconnected past the 21s poll and reconnects at 22s.
    await jest.advanceTimersByTimeAsync(22_000);
    expect(subs[0].publish).toHaveBeenCalledTimes(initialPublishes);
    receiverPresent = true;

    // Must deliver before the default 35s (30s + 5s) file_stat receiver deadline.
    await jest.advanceTimersByTimeAsync(12_999);
    expect(subs[0].publish).toHaveBeenCalledTimes(initialPublishes + 1);
    expect(subs[0].publish).toHaveBeenLastCalledWith(reply);
    expect(deliveredAt).toBe(31_000);

    subs[0].emit("publication", {
      data: {
        type: "file_response_ack",
        requestId: "stat-reconnect",
        targetConnectionId: "conn-1",
      },
    });
    expect(subs[0].unsubscribe).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("retains an opted-in terminal reply until acknowledgement and never restarts on resume", async () => {
    const handle = jest.fn();
    await router.dispatch(request("ack"), handle);
    expect(router.retainCommandOutput("ack")).toBe(true);
    await router.publish({
      type: "exit",
      commandId: "ack",
      sequence: 0,
      exitCode: 0,
    });
    expect(subs[0].unsubscribe).not.toHaveBeenCalled();
    const resume = {
      type: "command_output_resume",
      commandId: "ack",
      sequence: -1,
      targetConnectionId: "conn-1",
    };
    subs[0].emit("publication", { data: { ...resume, commandId: "other" } });
    subs[0].emit("publication", {
      data: { ...resume, targetConnectionId: "other" },
    });
    expect(handle).toHaveBeenCalledTimes(1);
    subs[0].emit("publication", { data: resume });
    expect(handle).toHaveBeenLastCalledWith(resume);
    await router.dispatch(request("ack"), handle);
    expect(handle).toHaveBeenCalledTimes(2);
    router.closeCommand("ack");
    expect(subs[0].unsubscribe).toHaveBeenCalledTimes(1);
    await router.dispatch(request("ack"), handle);
    expect(handle).toHaveBeenCalledTimes(2);
  });

  it("lets sequenced command output overlap but keeps unsequenced output one at a time", async () => {
    const sent = async (id: string, fields: Record<string, unknown>) => {
      const publish = subs[subs.length - 1].publish;
      publish.mockClear();
      publish.mockReturnValue(new Promise(() => {}));
      for (const sequence of [0, 1])
        void router.publish({
          type: "stdout",
          commandId: id,
          data: `${sequence}`,
          ...fields,
          sequence,
        });
      await jest.advanceTimersByTimeAsync(0);
      return publish.mock.calls.map(([frame]) => frame.data);
    };
    await router.dispatch(request("sequenced"), jest.fn());
    router.retainCommandOutput("sequenced");
    expect(await sent("sequenced", { outputProtocol: "ack-v1" })).toEqual([
      "0",
      "1",
    ]);
    await router.dispatch(request("legacy"), jest.fn());
    expect(await sent("legacy", {})).toEqual(["0"]);
  });

  it.each([true, false])(
    "fails only the overflowing operation, stops its producer and suppresses success (isolated=%s)",
    async (isolated) => {
      const stopOutput = jest.fn();
      router = new OperationChannelRouter(
        client,
        "user-1",
        "conn-1",
        stopOutput,
      );
      const handle = jest.fn();
      await router.dispatch(
        { ...request("noisy"), operationChannel: isolated },
        handle,
      );
      await router.dispatch(
        { ...request("quiet"), operationChannel: isolated },
        handle,
      );
      const legacyPublish = jest.fn().mockResolvedValue(undefined);
      const publish = isolated ? subs[0].publish : legacyPublish;
      let release!: () => void;
      publish.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      );
      const first = router.publish(
        { type: "stdout", commandId: "noisy", data: "first" },
        legacyPublish,
      );
      await Promise.resolve();
      await Promise.resolve();
      const cancel = {
        type: "command_cancel",
        commandId: "noisy",
        targetConnectionId: "conn-1",
      };
      if (isolated) subs[0].emit("publication", { data: cancel });
      else await router.dispatch(cancel, handle);
      expect(handle).toHaveBeenCalledWith(cancel);
      const rest = Array.from({ length: RELAY_QUEUE_MAX_MESSAGES }, () =>
        router.publish(
          { type: "stdout", commandId: "noisy", data: "queued" },
          legacyPublish,
        ),
      );
      const results = await Promise.allSettled([first, ...rest]);
      expect(results.every((result) => result.status === "rejected")).toBe(
        true,
      );
      expect(stopOutput).toHaveBeenCalledTimes(1);
      expect(stopOutput).toHaveBeenCalledWith({ kind: "command", id: "noisy" });
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "error",
          commandId: "noisy",
          message: expect.stringContaining("incomplete"),
        }),
      );
      release();
      await router.publish(
        { type: "exit", commandId: "noisy", exitCode: 0 },
        legacyPublish,
      );
      await router.publish(
        { type: "exit", commandId: "quiet", exitCode: 0 },
        legacyPublish,
      );
      expect(publish).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: "exit", commandId: "noisy" }),
      );
      expect(isolated ? subs[1].publish : legacyPublish).toHaveBeenCalledWith({
        type: "exit",
        commandId: "quiet",
        exitCode: 0,
      });
      await router.dispatch(
        { ...request("noisy"), operationChannel: isolated },
        handle,
      );
      expect(handle).toHaveBeenCalledTimes(3);
    },
  );

  it("isolates simultaneous command, file and PTY output including fragments", async () => {
    const handle = jest.fn();
    await Promise.all([
      router.dispatch(request("cmd"), handle),
      router.dispatch(request("file", "file_read"), handle),
      router.dispatch(request("pty", "pty_create"), handle),
    ]);
    expect(
      client.newSubscription.mock.calls.map(([channel]) => channel),
    ).toEqual([
      "sandbox:operation:conn-1:command:cmd#user-1",
      "sandbox:operation:conn-1:file:file#user-1",
      "sandbox:operation:conn-1:pty:pty#user-1",
    ]);
    for (const sub of subs) sub.publish.mockClear();
    const data = "large-output-".repeat(10000);
    await router.publish({
      type: "stdout",
      commandId: "cmd",
      data,
      sequence: 0,
    });
    expect(subs[0].publish.mock.calls.length).toBeGreaterThan(1);
    expect(subs[1].publish).not.toHaveBeenCalled();
    expect(subs[2].publish).not.toHaveBeenCalled();
    const reassembler = new CentrifugoMessageReassembler();
    const decoded = subs[0].publish.mock.calls
      .map(([fragment]) => reassembler.accept(fragment))
      .filter(Boolean);
    expect(decoded).toEqual([
      { type: "stdout", commandId: "cmd", data, sequence: 0 },
    ]);
    await router.publish({
      type: "file_read_result",
      requestId: "file",
      content: "file",
    });
    expect(subs[1].unsubscribe).toHaveBeenCalledTimes(1);
    expect(subs[0].unsubscribe).not.toHaveBeenCalled();
    await expect(
      router.publish({
        type: "file_error",
        requestId: "file",
        message: "late",
      }),
    ).resolves.toBeUndefined();
    expect(subs[1].publish).toHaveBeenCalledTimes(1);
  });

  it("waits for readiness, acknowledges before execution, and never replays a start", async () => {
    let ready!: () => void;
    const sub = new Subscription();
    sub.ready.mockReturnValue(
      new Promise<void>((resolve) => {
        ready = resolve;
      }),
    );
    client.newSubscription.mockReturnValue(sub);
    const handle = jest.fn(() =>
      expect(sub.publish).toHaveBeenCalledWith({
        type: "operation_ready",
        commandId: "cmd",
      }),
    );
    const pending = router.dispatch(request("cmd"), handle);
    await router.dispatch(request("cmd"), handle);
    expect(handle).not.toHaveBeenCalled();
    ready();
    await pending;
    sub.emit("subscribed");
    await router.dispatch(request("cmd"), handle);
    expect(handle).toHaveBeenCalledTimes(1);
    await router.publish({ type: "exit", commandId: "cmd", exitCode: 0 });
    await router.dispatch(request("cmd"), handle);
    expect(handle).toHaveBeenCalledTimes(1);
  });

  it("buffers cancellation until the initial handler starts when the ready ACK is still in flight", async () => {
    let published!: () => void;
    const sub = new Subscription();
    sub.publish.mockReturnValueOnce(
      new Promise<void>((resolve) => {
        published = resolve;
      }),
    );
    client.newSubscription.mockReturnValue(sub);
    const handle = jest.fn();
    const pending = router.dispatch(request("cmd"), handle);
    await Promise.resolve();
    await Promise.resolve();
    sub.emit("publication", {
      data: {
        type: "command_cancel",
        commandId: "cmd",
        targetConnectionId: "conn-1",
      },
    });
    expect(handle).not.toHaveBeenCalled();
    published();
    await pending;
    expect(handle.mock.calls.map(([message]) => message.type)).toEqual([
      "command",
      "command_cancel",
    ]);
  });

  it("routes only same-operation controls and rejects cross-connection/destination injection", async () => {
    const handle = jest.fn();
    await router.dispatch(request("pty", "pty_create"), handle);
    handle.mockClear();
    subs[0].emit("publication", {
      data: {
        type: "pty_input",
        sessionId: "other",
        targetConnectionId: "conn-1",
      },
    });
    subs[0].emit("publication", {
      data: {
        type: "pty_input",
        sessionId: "pty",
        targetConnectionId: "other",
      },
    });
    subs[0].emit("publication", {
      data: { ...request("evil"), type: "command" },
    });
    expect(handle).not.toHaveBeenCalled();
    const input = {
      type: "pty_input",
      sessionId: "pty",
      targetConnectionId: "conn-1",
      data: "hello",
    };
    subs[0].emit("publication", { data: input });
    expect(handle).toHaveBeenCalledWith(input);
    await router.dispatch(
      { ...request("other"), targetConnectionId: "other" },
      handle,
    );
    expect(client.newSubscription).toHaveBeenCalledTimes(1);
    await expect(router.dispatch(request("x#victim"), handle)).rejects.toThrow(
      "Invalid relay operation identity",
    );
    expect(() =>
      sandboxOperationChannel("user#victim", "conn-1", "file", "id"),
    ).toThrow();
  });

  it("preserves legacy requests and responses", async () => {
    const handle = jest.fn();
    const legacy = { ...request("old"), operationChannel: undefined };
    await router.dispatch(legacy, handle);
    expect(handle).toHaveBeenCalledWith(legacy);
    expect(client.newSubscription).not.toHaveBeenCalled();
    const legacyPublish = jest.fn().mockResolvedValue(undefined);
    await router.publish(
      { type: "stdout", commandId: "old", data: "old" },
      legacyPublish,
    );
    expect(legacyPublish).toHaveBeenCalledWith({
      type: "stdout",
      commandId: "old",
      data: "old",
    });
  });

  it("discards a cancel acknowledgement queued behind exit without broadcasting it", async () => {
    await router.dispatch(request("cmd"), jest.fn());
    subs[0].publish.mockClear();
    const legacyPublish = jest.fn();
    const output = { type: "stdout", commandId: "cmd", data: "final output" };
    const exit = { type: "exit", commandId: "cmd", exitCode: 1 };
    const results = await Promise.allSettled([
      router.publish(output, legacyPublish),
      router.publish(exit, legacyPublish),
      router.publish(
        { type: "command_cancel_result", commandId: "cmd", canceled: true },
        legacyPublish,
      ),
    ]);
    expect(results.map((result) => result.status)).toEqual([
      "fulfilled",
      "fulfilled",
      "fulfilled",
    ]);
    expect(subs[0].publish.mock.calls.map(([message]) => message)).toEqual([
      output,
      exit,
    ]);
    expect(subs[0].unsubscribe).toHaveBeenCalledTimes(1);
    expect(legacyPublish).not.toHaveBeenCalled();
  });

  it("still reports real publish failures and allows a later response", async () => {
    await router.dispatch(request("cmd"), jest.fn());
    subs[0].publish.mockRejectedValueOnce(new Error("connection lost"));
    await expect(
      router.publish({ type: "exit", commandId: "cmd", exitCode: 1 }),
    ).rejects.toThrow("connection lost");
    expect(subs[0].unsubscribe).not.toHaveBeenCalled();
    await router.publish({ type: "exit", commandId: "cmd", exitCode: 1 });
    expect(subs[0].unsubscribe).toHaveBeenCalledTimes(1);
  });

  it.each([
    { type: "exit", commandId: "cmd", exitCode: 1 },
    { type: "command_cancel_result", commandId: "cmd", canceled: true },
  ])(
    "retries a timed-out $type once on the same operation",
    async (message) => {
      await router.dispatch(request("cmd"), jest.fn());
      subs[0].publish.mockClear();
      subs[0].publish.mockRejectedValueOnce({ code: 1, message: "timeout" });
      const legacyPublish = jest.fn();
      await expect(
        router.publish(message, legacyPublish),
      ).resolves.toBeUndefined();
      expect(subs[0].publish.mock.calls).toEqual([[message], [message]]);
      expect(legacyPublish).not.toHaveBeenCalled();
    },
  );

  it("does not replay output on timeout and bounds terminal response retries", async () => {
    await router.dispatch(request("cmd"), jest.fn());
    subs[0].publish.mockClear();
    subs[0].publish.mockRejectedValue({ code: 1, message: "timeout" });
    const output = { type: "stdout", commandId: "cmd", data: "once" };
    const exit = { type: "exit", commandId: "cmd", exitCode: 0 };
    await expect(router.publish(output)).rejects.toThrow("timeout");
    await expect(router.publish(exit)).rejects.toThrow("timeout");
    expect(subs[0].publish.mock.calls).toEqual([[output], [exit], [exit]]);
  });

  it("discards queued output after shutdown", async () => {
    await router.dispatch(request("cmd"), jest.fn());
    subs[0].publish.mockClear();
    const pending = router.publish({
      type: "stdout",
      commandId: "cmd",
      data: "late",
    });
    router.stop();
    await expect(pending).resolves.toBeUndefined();
    expect(subs[0].publish).not.toHaveBeenCalled();
  });

  it("requires the same user's receiver on the exact command route", async () => {
    await router.dispatch(request("cmd"), jest.fn());
    subs[0].presence.mockResolvedValue({
      clients: {
        desktop: { user: "user-1", connInfo: { connectionId: "conn-1" } },
        stranger: { user: "other-user" },
      },
    });
    await expect(router.hasCommandReceiver("cmd")).resolves.toBe(false);
    await expect(router.hasCommandReceiver("other-command")).resolves.toBe(
      false,
    );
    subs[0].presence.mockResolvedValue({
      clients: { worker: { user: "user-1" } },
    });
    await expect(router.hasCommandReceiver("cmd")).resolves.toBe(true);
    let finish!: (value: unknown) => void;
    subs[0].presence.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = router.hasCommandReceiver("cmd");
    router.stop();
    finish({ clients: { worker: { user: "user-1" } } });
    await expect(pending).resolves.toBe(false);
  });

  it("does not publish unknown or previous-connection output through the legacy callback", async () => {
    const legacyPublish = jest.fn().mockResolvedValue(undefined);
    await router.publish(
      { type: "stdout", commandId: "from-old-connection", data: "late" },
      legacyPublish,
    );
    await router.dispatch(request("cmd"), jest.fn());
    await router.publish(
      { type: "exit", commandId: "cmd", exitCode: 0 },
      legacyPublish,
    );
    await router.publish(
      { type: "stdout", commandId: "cmd", data: "late" },
      legacyPublish,
    );
    expect(legacyPublish).not.toHaveBeenCalled();
  });

  it("cleans up failed readiness and abandoned routes without executing or broadcasting", async () => {
    const sub = new Subscription();
    sub.ready.mockRejectedValue(new Error("denied"));
    client.newSubscription.mockReturnValueOnce(sub);
    const handle = jest.fn();
    await expect(router.dispatch(request("bad"), handle)).rejects.toThrow(
      "denied",
    );
    expect(handle).not.toHaveBeenCalled();
    expect(client.removeSubscription).toHaveBeenCalledWith(sub);
    await router.dispatch(request("file", "file_read"), handle);
    await jest.advanceTimersByTimeAsync(180000);
    expect(subs[0].unsubscribe).toHaveBeenCalled();
    await expect(
      router.publish({ type: "file_ok", requestId: "file" }),
    ).resolves.toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it("keeps a long-lived PTY subscribed for the server's one-hour session lifetime", async () => {
    await router.dispatch(request("long", "pty_create"), jest.fn());
    await jest.advanceTimersByTimeAsync(60 * 60000);
    expect(subs[0].unsubscribe).not.toHaveBeenCalled();
    await router.publish({
      type: "pty_data",
      sessionId: "long",
      data: "still active",
    });
    expect(subs[0].publish).toHaveBeenLastCalledWith({
      type: "pty_data",
      sessionId: "long",
      data: "still active",
    });
    await router.publish({ type: "pty_exit", sessionId: "long", exitCode: 0 });
    expect(subs[0].unsubscribe).toHaveBeenCalledTimes(1);
  });

  describe("readiness failure observation", () => {
    let observe: jest.Mock;
    let observed: OperationChannelRouter<Subscription>;
    beforeEach(() => {
      observe = jest.fn();
      observed = new OperationChannelRouter<Subscription>(
        client,
        "user-1",
        "conn-1",
        undefined,
        observe,
      );
    });
    afterEach(() => observed.stop());

    const failingSubscription = (
      setup: (sub: Subscription) => void,
    ): Subscription => {
      const sub = new Subscription();
      setup(sub);
      client.newSubscription.mockReturnValueOnce(sub);
      return sub;
    };

    it("attributes a rejected subscription to its phase without changing the failure", async () => {
      const error = new Error("subscribe denied");
      const sub = failingSubscription((s) => s.ready.mockRejectedValue(error));
      const handle = jest.fn();
      const failure = observed.dispatch(request("cmd-a"), handle);
      await expect(failure).rejects.toBe(error);
      expect(observe.mock.calls).toEqual([
        [
          {
            kind: "command",
            id: "cmd-a",
            phase: "subscription_ready",
            rejectionCode: "unavailable",
          },
        ],
      ]);
      expect(sub.publish).not.toHaveBeenCalled();
      expect(handle).not.toHaveBeenCalled();
      expect(client.removeSubscription).toHaveBeenCalledWith(sub);
      // The tombstone still suppresses a redelivered start.
      await observed.dispatch(request("cmd-a"), handle);
      expect(client.newSubscription).toHaveBeenCalledTimes(1);
      expect(handle).not.toHaveBeenCalled();
      expect(observe).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it("attributes a queue-wrapped readiness publication rejection to its relay code without adding a retry", async () => {
      // The relay client rejects with a plain object; the queue rethrows a new Error.
      const rejection = { code: 2, message: "PRIVATE transport" };
      const sub = failingSubscription((s) =>
        s.publish.mockRejectedValue(rejection),
      );
      const handle = jest.fn();
      await expect(
        observed.dispatch(request("file-a", "file_write"), handle),
      ).rejects.toEqual(new Error(JSON.stringify(rejection)));
      expect(observe.mock.calls).toEqual([
        [
          {
            kind: "file",
            id: "file-a",
            phase: "readiness_publish",
            rejectionCode: "transport_closed",
          },
        ],
      ]);
      expect(sub.publish.mock.calls).toEqual([
        [{ type: "operation_ready", requestId: "file-a" }],
      ]);
      expect(handle).not.toHaveBeenCalled();
      expect(client.removeSubscription).toHaveBeenCalledWith(sub);
    });

    it.each([
      [7, "subscription_unsubscribed"],
      [2, "transport_closed"],
    ] as const)(
      "observes the last attempt's category (%i) once after the existing timeout retry fails",
      async (code, rejectionCode) => {
        const retry = { code, message: "PRIVATE retry" };
        const sub = failingSubscription((s) =>
          s.publish
            .mockRejectedValueOnce({ code: 1, message: "timeout" })
            .mockRejectedValueOnce(retry),
        );
        const handle = jest.fn();
        await expect(
          observed.dispatch(request("pty-a", "pty_create"), handle),
        ).rejects.toEqual(new Error(JSON.stringify(retry)));
        expect(sub.publish.mock.calls).toEqual([
          [{ type: "operation_ready", sessionId: "pty-a" }],
          [{ type: "operation_ready", sessionId: "pty-a" }],
        ]);
        expect(observe.mock.calls).toEqual([
          [
            {
              kind: "pty",
              id: "pty-a",
              phase: "readiness_publish",
              rejectionCode,
            },
          ],
        ]);
        expect(handle).not.toHaveBeenCalled();
        expect(client.removeSubscription).toHaveBeenCalledWith(sub);
        expect(jest.getTimerCount()).toBe(0);
      },
    );

    it("does not observe a readiness publication recovered by the timeout retry", async () => {
      const sub = failingSubscription((s) =>
        s.publish.mockRejectedValueOnce({ code: 1, message: "timeout" }),
      );
      const handle = jest.fn();
      await observed.dispatch(request("cmd-retry"), handle);
      expect(sub.publish).toHaveBeenCalledTimes(2);
      expect(handle).toHaveBeenCalledTimes(1);
      expect(observe).not.toHaveBeenCalled();
    });

    it.each([
      ["an own unmapped code", { code: 65535 }, "other_code"],
      ["an own mapped code", { code: 7 }, "subscription_unsubscribed"],
      ["an out-of-range code", { code: 65536 }, "unavailable"],
      ["a non-integer code", { code: 1.5 }, "unavailable"],
      ["a numeric string code", { code: "1" }, "unavailable"],
      ["an inherited code", Object.create({ code: 1 }), "unavailable"],
    ])(
      "classifies %s without changing the rejection",
      async (_name, error, rejectionCode) => {
        const sub = failingSubscription((s) =>
          s.ready.mockRejectedValue(error),
        );
        await expect(observed.dispatch(request("cmd"), jest.fn())).rejects.toBe(
          error,
        );
        expect(observe.mock.calls).toEqual([
          [
            {
              kind: "command",
              id: "cmd",
              phase: "subscription_ready",
              rejectionCode,
            },
          ],
        ]);
        expect(client.removeSubscription).toHaveBeenCalledWith(sub);
      },
    );

    it("never runs rejection accessors or lets a hostile rejection replace itself", async () => {
      const getter = jest.fn(() => 1);
      const accessors = Object.defineProperties(
        {},
        {
          code: { get: getter },
          message: { get: getter },
          reason: { get: getter },
          stack: { get: getter },
        },
      );
      const hostile = new Proxy(
        { code: 1 },
        {
          get() {
            throw new Error("PRIVATE get");
          },
          getOwnPropertyDescriptor() {
            throw new Error("PRIVATE trap");
          },
        },
      );
      const handle = jest.fn();
      for (const [id, error] of [
        ["cmd-accessor", accessors],
        ["cmd-proxy", hostile],
      ] as const) {
        const sub = failingSubscription((s) =>
          s.ready.mockRejectedValue(error),
        );
        await expect(observed.dispatch(request(id), handle)).rejects.toBe(
          error,
        );
        expect(client.removeSubscription).toHaveBeenCalledWith(sub);
      }
      expect(getter).not.toHaveBeenCalled();
      expect(observe.mock.calls.map(([failure]) => failure)).toEqual([
        expect.objectContaining({
          id: "cmd-accessor",
          rejectionCode: "unavailable",
        }),
        expect.objectContaining({
          id: "cmd-proxy",
          rejectionCode: "unavailable",
        }),
      ]);
      expect(handle).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

    it("keeps the original error, cleanup and tombstone when the observer throws", async () => {
      observe.mockImplementation(() => {
        throw new Error("diagnostic failure");
      });
      const error = new Error("subscribe denied");
      const sub = failingSubscription((s) => s.ready.mockRejectedValue(error));
      const handle = jest.fn();
      await expect(observed.dispatch(request("cmd-b"), handle)).rejects.toBe(
        error,
      );
      expect(observe).toHaveBeenCalledTimes(1);
      expect(sub.unsubscribe).toHaveBeenCalledTimes(1);
      expect(client.removeSubscription).toHaveBeenCalledWith(sub);
      await observed.dispatch(request("cmd-b"), handle);
      expect(client.newSubscription).toHaveBeenCalledTimes(1);
      expect(handle).not.toHaveBeenCalled();
      expect(jest.getTimerCount()).toBe(0);
    });

    it("does not observe success, handler failures or teardown during readiness", async () => {
      const handle = jest.fn();
      await observed.dispatch(request("ok"), handle);
      expect(handle).toHaveBeenCalledTimes(1);

      // Execution errors after readiness are not readiness failures.
      const executionError = new Error("handler failed");
      await expect(
        observed.dispatch(request("throws"), () => {
          throw executionError;
        }),
      ).rejects.toBe(executionError);

      let reject!: (error: Error) => void;
      failingSubscription((s) =>
        s.ready.mockReturnValue(
          new Promise<void>((_resolve, fail) => {
            reject = fail;
          }),
        ),
      );
      const pending = observed.dispatch(request("stopping"), handle);
      observed.stop();
      reject(new Error("unsubscribed"));
      await expect(pending).rejects.toThrow("unsubscribed");
      expect(observe).not.toHaveBeenCalled();
    });
  });

  it("stop during readiness prevents execution and releases every subscription", async () => {
    let ready!: () => void;
    const sub = new Subscription();
    sub.ready.mockReturnValue(
      new Promise<void>((resolve) => {
        ready = resolve;
      }),
    );
    client.newSubscription.mockReturnValue(sub);
    const handle = jest.fn();
    const pending = router.dispatch(request("cmd"), handle);
    router.stop();
    ready();
    await pending;
    expect(handle).not.toHaveBeenCalled();
    expect(client.removeSubscription).toHaveBeenCalledWith(sub);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("snapshots retained plain file responses without a redundant JSON.parse", async () => {
    await router.dispatch(
      { ...request("snap", "file_read"), fileResponseAck: true },
      jest.fn(),
    );
    subs[0].presence.mockResolvedValue({
      clients: { receiver: { user: "user-1" } },
    });

    const parseSpy = jest.spyOn(JSON, "parse");
    try {
      const nestedMeta = { entries: ["a", undefined, Number.NaN] };
      const reply: Record<string, unknown> = {
        type: "file_read_result",
        requestId: "snap",
        content: "hello café 😀",
        omitted: undefined,
        meta: nestedMeta,
      };
      await router.publish(reply);

      // OperationChannelRouter.publish avoids its own JSON.parse pass
      // (CentrifugoPublishQueue performs its own framing call downstream).
      expect(parseSpy).toHaveBeenCalledTimes(1);

      // Mutating caller objects after publish must not affect retained replay payload.
      reply.content = "mutated";
      nestedMeta.entries[0] = "changed";

      const initialPublishes = subs[0].publish.mock.calls.length;
      await jest.advanceTimersByTimeAsync(1000);
      expect(subs[0].publish.mock.calls.length).toBeGreaterThan(
        initialPublishes,
      );
      expect(subs[0].publish).toHaveBeenLastCalledWith({
        type: "file_read_result",
        requestId: "snap",
        content: "hello café 😀",
        meta: { entries: ["a", null, null] },
      });
    } finally {
      parseSpy.mockRestore();
    }
  });

  it("preserves nested toJSON(key) semantics including undefined omissions in retained snapshots", async () => {
    await router.dispatch(
      { ...request("snap-tojson", "file_read"), fileResponseAck: true },
      jest.fn(),
    );
    subs[0].presence.mockResolvedValue({
      clients: { receiver: { user: "user-1" } },
    });

    await router.publish({
      type: "file_read_result",
      requestId: "snap-tojson",
      meta: {
        toJSON(key: string) {
          return key;
        },
      },
      dropped: {
        toJSON() {
          return undefined;
        },
      },
      items: [
        {
          toJSON(key: string) {
            return `idx-${key}`;
          },
        },
        {
          toJSON() {
            return undefined;
          },
        },
      ],
    });

    const initialPublishes = subs[0].publish.mock.calls.length;
    await jest.advanceTimersByTimeAsync(1000);
    expect(subs[0].publish.mock.calls.length).toBeGreaterThan(initialPublishes);
    expect(subs[0].publish).toHaveBeenLastCalledWith({
      type: "file_read_result",
      requestId: "snap-tojson",
      meta: "meta",
      items: ["idx-0", null],
    });
  });
});
