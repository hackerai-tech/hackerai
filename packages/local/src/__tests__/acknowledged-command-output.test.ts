import {
  AcknowledgedCommandOutput,
  OverlappingPublishes,
} from "../acknowledged-command-output";

describe("acknowledged command output", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("delivers a burst of small native chunks without exhausting frame slots", async () => {
    let sender!: AcknowledgedCommandOutput;
    const output: string[] = [];
    const settled = jest.fn();
    sender = new AcknowledgedCommandOutput(
      "small-burst",
      Date.now() + 30_000,
      async (frame) => {
        if (frame.type === "stdout") output.push(frame.data!);
        setTimeout(() => sender.acknowledge(frame.sequence), 25);
      },
      () => true,
      settled,
    );
    const chunks = Array.from({ length: 5000 }, (_, i) => `line ${i}\n`);
    for (const data of chunks) sender.append({ type: "stdout", data });
    sender.append({ type: "exit", exitCode: 0 });
    await jest.advanceTimersByTimeAsync(10_000);
    await expect(sender.delivered).resolves.toBeUndefined();
    expect(output.join("")).toBe(chunks.join(""));
    expect(settled).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: "acknowledged",
        observedFrames: 5001,
        pendingBytes: 0,
      }),
    );
  });

  it("drains a native output burst with bounded windows and cumulative acknowledgements", async () => {
    let sender!: AcknowledgedCommandOutput;
    const delivered: number[] = [];
    let output = "";
    sender = new AcknowledgedCommandOutput(
      "burst",
      Date.now() + 30_000,
      async (frame) => {
        delivered.push(frame.sequence);
        output += frame.data ?? "";
        setTimeout(() => sender.acknowledge(frame.sequence), 25);
      },
      () => true,
    );
    for (let i = 0; i < 512; i++)
      sender.append({ type: "stdout", data: "x".repeat(4096) });
    sender.append({ type: "exit", exitCode: 0 });
    await jest.advanceTimersByTimeAsync(10_000);
    await expect(sender.delivered).resolves.toBeUndefined();
    expect(delivered).toEqual(
      Array.from({ length: delivered.length }, (_, i) => i),
    );
    expect(output).toBe("x".repeat(512 * 4096));
    expect(jest.getTimerCount()).toBe(0);
  });

  it("releases retained output immediately when ownership terminates", async () => {
    const publish = jest.fn().mockResolvedValue(undefined);
    const sender = new AcknowledgedCommandOutput(
      "stop",
      Date.now() + 30_000,
      publish,
      () => true,
    );
    sender.append({ type: "stdout", data: "partial" });
    sender.stop();
    await expect(sender.delivered).rejects.toThrow("completion is unknown");
    await jest.advanceTimersByTimeAsync(30_000);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("preserves stream order and immutable replay payloads when combining unsent chunks", async () => {
    const frames: Array<{ sequence: number; type: string; data?: string }> = [];
    const sender = new AcknowledgedCommandOutput(
      "ordered-burst",
      Date.now() + 30_000,
      async (frame) => {
        frames.push({ ...frame });
      },
      () => true,
    );
    sender.append({ type: "stdout", data: "first" });
    sender.append({ type: "stdout", data: "second" });
    sender.append({ type: "stdout", data: "third" });
    sender.append({ type: "stderr", data: "error" });
    sender.append({ type: "stdout", data: "last" });
    sender.append({ type: "exit", exitCode: 0 });
    await jest.advanceTimersByTimeAsync(0);
    const original = frames.map((frame) => ({ ...frame }));
    expect(original.map(({ type, data }) => [type, data])).toEqual([
      ["stdout", "first"],
      ["stdout", "secondthird"],
      ["stderr", "error"],
      ["stdout", "last"],
      ["exit", undefined],
    ]);
    sender.resume(-1);
    await jest.advanceTimersByTimeAsync(0);
    expect(frames.slice(original.length)).toEqual(original);
    sender.acknowledge(original.at(-1)!.sequence);
    await expect(sender.delivered).resolves.toBeUndefined();
  });

  it("charges combined UTF-8 bytes against the unchanged memory bound", async () => {
    const settled = jest.fn();
    const sender = new AcknowledgedCommandOutput(
      "utf8",
      Date.now() + 30_000,
      () => new Promise(() => {}),
      () => true,
      settled,
    );
    const data = "é".repeat(2048);
    for (let i = 0; i < 2048; i++) sender.append({ type: "stdout", data });
    sender.append({ type: "stdout", data: "x" });
    await expect(sender.delivered).rejects.toThrow("buffer exceeded");
    expect(settled).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: "buffer_limit",
        pendingBytes: 8 * 1024 * 1024,
      }),
    );
  });

  it("retains a lost final result after native exit, then releases it only on receipt", async () => {
    const publish = jest.fn().mockResolvedValue(undefined);
    const sender = new AcknowledgedCommandOutput(
      "cmd",
      Date.now() + 5000,
      publish,
      () => true,
    );
    sender.append({ type: "exit", exitCode: 0 });
    await jest.advanceTimersByTimeAsync(1100);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[0][0]).toEqual(publish.mock.calls[1][0]);
    sender.acknowledge(99); // Cannot discard the final result with a fabricated cursor.
    await jest.advanceTimersByTimeAsync(2000);
    expect(publish).toHaveBeenCalledTimes(3);
    sender.acknowledge(0);
    await expect(sender.delivered).resolves.toBeUndefined();
    await jest.advanceTimersByTimeAsync(5000);
    expect(publish).toHaveBeenCalledTimes(3);
  });

  it("ignores stale resume controls that arrive after a newer acknowledgement", async () => {
    const sender = new AcknowledgedCommandOutput(
      "cmd",
      Date.now() + 5000,
      async () => {},
      () => true,
    );
    sender.append({ type: "stdout", data: "received" });
    await jest.advanceTimersByTimeAsync(0);
    sender.acknowledge(0);
    sender.resume(-1);
    sender.append({ type: "exit", exitCode: 0 });
    await jest.advanceTimersByTimeAsync(0);
    sender.acknowledge(1);
    await expect(sender.delivered).resolves.toBeUndefined();
  });

  it("bounds queued native callbacks even while a publication is hung", async () => {
    const sender = new AcknowledgedCommandOutput(
      "cmd",
      Date.now() + 5000,
      () => new Promise(() => {}),
      () => true,
    );
    for (let i = 0; i < 4097; i++)
      sender.append({ type: i % 2 ? "stdout" : "stderr", data: "x" });
    await expect(sender.delivered).rejects.toThrow("buffer exceeded");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("expires retained output without extending execution or leaking timers", async () => {
    const sender = new AcknowledgedCommandOutput(
      "cmd",
      Date.now() + 2000,
      async () => {
        throw new Error("offline");
      },
      () => true,
    );
    sender.append({ type: "stdout", data: "partial" });
    await jest.advanceTimersByTimeAsync(2000);
    await expect(sender.delivered).rejects.toThrow("deadline exceeded");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("wakes zero times while quiet and schedules only the deadline timer", async () => {
    const isActive = jest.fn(() => true);
    const publish = jest.fn().mockResolvedValue(undefined);
    const sender = new AcknowledgedCommandOutput(
      "quiet",
      Date.now() + 600_000,
      publish,
      isActive,
    );
    expect(jest.getTimerCount()).toBe(1);
    await jest.advanceTimersByTimeAsync(300_000);
    expect(isActive).not.toHaveBeenCalled();

    sender.append({ type: "stdout", data: "ping" });
    await jest.advanceTimersByTimeAsync(25);
    sender.acknowledge(0);
    await jest.advanceTimersByTimeAsync(0);
    const callsAfterAck = isActive.mock.calls.length;

    await jest.advanceTimersByTimeAsync(200_000);
    expect(isActive).toHaveBeenCalledTimes(callsAfterAck);
    expect(jest.getTimerCount()).toBe(1);

    sender.append({ type: "exit", exitCode: 0 });
    await jest.advanceTimersByTimeAsync(25);
    sender.acknowledge(1);
    await expect(sender.delivered).resolves.toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it("stamps sentAt after slow publish settles so ACKs arrive before replay", async () => {
    let finishPublish!: () => void;
    const publish = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          finishPublish = resolve;
        }),
    );
    const sender = new AcknowledgedCommandOutput(
      "slow-publish",
      Date.now() + 30_000,
      publish,
      () => true,
    );
    sender.append({ type: "stdout", data: "large fragmented chunk" });
    expect(publish).toHaveBeenCalledTimes(1);

    // Publish takes 1500ms (longer than the 1000ms initial replay interval).
    await jest.advanceTimersByTimeAsync(1500);
    finishPublish();
    await jest.advanceTimersByTimeAsync(0);

    // Receiver ACKs 25ms after publish settles — no duplicate replay fires.
    await jest.advanceTimersByTimeAsync(25);
    expect(publish).toHaveBeenCalledTimes(1);
    sender.acknowledge(0);
    await jest.advanceTimersByTimeAsync(1000);
    expect(publish).toHaveBeenCalledTimes(1);
    sender.stop();
    await expect(sender.delivered).rejects.toThrow("completion is unknown");
  });

  it("applies bounded exponential replay backoff and resets immediately on resume", async () => {
    const start = Date.now();
    const publishedAt: number[] = [];
    const publish = jest.fn(async () => {
      publishedAt.push(Date.now() - start);
    });
    const sender = new AcknowledgedCommandOutput(
      "backoff",
      start + 60_000,
      publish,
      () => true,
    );
    sender.append({ type: "stdout", data: "first" });
    await jest.advanceTimersByTimeAsync(35_000);
    // Initial at 0, then replays at +1s, +2s, +4s, +8s, +10s, +10s.
    expect(publishedAt).toEqual([
      0, 1_000, 3_000, 7_000, 15_000, 25_000, 35_000,
    ]);

    // Explicit resume mid-backoff replays immediately and resets backoff to 1s.
    await jest.advanceTimersByTimeAsync(1_000);
    sender.resume(-1);
    await jest.advanceTimersByTimeAsync(0);
    expect(publishedAt.at(-1)).toBe(36_000);

    // Appending after resume must never mutate the already-sent frame.
    sender.append({ type: "stdout", data: "second" });
    await jest.advanceTimersByTimeAsync(0);
    expect(publish.mock.calls.at(-1)?.[0]).toMatchObject({
      sequence: 1,
      data: "second",
    });

    await jest.advanceTimersByTimeAsync(999);
    const countBeforeResetRetry = publish.mock.calls.length;
    await jest.advanceTimersByTimeAsync(1);
    expect(publish.mock.calls.length).toBeGreaterThan(countBeforeResetRetry);

    sender.append({ type: "exit", exitCode: 0 });
    await jest.advanceTimersByTimeAsync(0);
    sender.acknowledge(2);
    await expect(sender.delivered).resolves.toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });

  it("still enforces the deadline when a retry publish hangs indefinitely", async () => {
    const publish = jest
      .fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementation(() => new Promise(() => {}));
    const sender = new AcknowledgedCommandOutput(
      "hung-retry",
      Date.now() + 3_000,
      publish,
      () => true,
    );
    sender.append({ type: "stdout", data: "partial" });
    await jest.advanceTimersByTimeAsync(1_000);
    expect(publish).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(2_000);
    await expect(sender.delivered).rejects.toThrow("deadline exceeded");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("publishes queued exit promptly when an ACK removes an in-flight replay that later rejects", async () => {
    let rejectReplay!: (error: Error) => void;
    let calls = 0;
    const publish = jest.fn((frame) => {
      calls += 1;
      if (calls === 2) {
        return new Promise<void>((_resolve, reject) => {
          rejectReplay = reject;
        });
      }
      return Promise.resolve(frame);
    });
    const sender = new AcknowledgedCommandOutput(
      "ack-during-failed-replay",
      Date.now() + 30_000,
      publish,
      () => true,
    );

    sender.append({ type: "stdout", data: "hello" });
    await jest.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenCalledTimes(1);

    // Replay of seq 0 begins at +1s and stays in flight.
    await jest.advanceTimersByTimeAsync(1_000);
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls[1][0]).toMatchObject({
      sequence: 0,
      type: "stdout",
    });

    // Exit (seq 1) is queued, then seq 0 is acknowledged while its replay is still in flight.
    sender.append({ type: "exit", exitCode: 0 });
    sender.acknowledge(0);

    // The in-flight replay of seq 0 now rejects; seq 1 must still publish promptly
    // rather than stalling until the 30s deadline.
    rejectReplay(new Error("publish rpc timeout"));
    await jest.advanceTimersByTimeAsync(0);

    expect(publish).toHaveBeenCalledTimes(3);
    expect(publish.mock.calls[2][0]).toMatchObject({
      sequence: 1,
      type: "exit",
      exitCode: 0,
    });

    sender.acknowledge(1);
    await expect(sender.delivered).resolves.toBeUndefined();
    expect(jest.getTimerCount()).toBe(0);
  });
});

it("discards retained output after confirmed cancellation without claiming full delivery", async () => {
  jest.useFakeTimers();
  const publish = jest.fn().mockResolvedValue(undefined);
  const sender = new AcknowledgedCommandOutput(
    "cancel",
    Date.now() + 30_000,
    publish,
    () => true,
  );
  sender.append({ type: "stdout", data: "partial" });
  sender.cancel();
  await expect(sender.delivered).rejects.toThrow("canceled");
  expect(sender.canceled).toBe(true);
  await jest.advanceTimersByTimeAsync(30_000);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(jest.getTimerCount()).toBe(0);
  jest.useRealTimers();
});

describe("resumability for a returning host's session proof", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  const open = (deadlineMs = 30_000) => {
    const sender = new AcknowledgedCommandOutput(
      "proof",
      Date.now() + deadlineMs,
      jest.fn().mockResolvedValue(undefined),
      () => true,
    );
    void sender.delivered.catch(() => {});
    return sender;
  };

  it("is resumable only while the window still holds its output", async () => {
    const running = open();
    running.append({ type: "stdout", data: "partial" });
    await jest.advanceTimersByTimeAsync(0);
    expect(running.resumable).toBe(true);
    running.append({ type: "exit", exitCode: 0 });
    await jest.advanceTimersByTimeAsync(0);
    expect(running.resumable).toBe(true);
    running.acknowledge(1);
    expect(running.resumable).toBe(false);
  });

  it.each([
    ["stopped", (sender: AcknowledgedCommandOutput) => sender.stop()],
    ["canceled", (sender: AcknowledgedCommandOutput) => sender.cancel()],
    [
      "overflowed",
      (sender: AcknowledgedCommandOutput) => {
        // Alternating streams never combine, so each chunk takes a frame.
        for (let i = 0; i <= 4096; i++)
          sender.append({ type: i % 2 ? "stderr" : "stdout", data: "x" });
      },
    ],
  ])("is not resumable once %s, though execution may continue", (_, close) => {
    const sender = open();
    sender.append({ type: "stdout", data: "partial" });
    close(sender);
    expect(sender.resumable).toBe(false);
  });

  it("reads expiry and lost ownership at once, before the pump's next tick", () => {
    let active = true;
    const sender = new AcknowledgedCommandOutput(
      "proof-now",
      Date.now() + 5_000,
      jest.fn().mockResolvedValue(undefined),
      () => active,
    );
    void sender.delivered.catch(() => {});
    expect(sender.resumable).toBe(true);
    // The wall clock passes the deadline; no timer has run yet.
    jest.setSystemTime(Date.now() + 5_000);
    expect(sender.resumable).toBe(false);
    jest.setSystemTime(Date.now() - 5_000);
    expect(sender.resumable).toBe(true);
    active = false;
    expect(sender.resumable).toBe(false);
    // Reading never closes the window itself.
    active = true;
    expect(sender.resumable).toBe(true);
    sender.stop();
  });

  it("is not resumable after its delivery deadline", async () => {
    const sender = open(1_000);
    sender.append({ type: "stdout", data: "partial" });
    await jest.advanceTimersByTimeAsync(1_500);
    expect(sender.resumable).toBe(false);
  });
});

describe("receipt settlement evidence", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it.each([0, 1250])(
    "separates a recent output burst from %ims of pending publication",
    async (pendingAge) => {
      const settled = jest.fn();
      const sender = new AcknowledgedCommandOutput(
        "late-output",
        Date.now() + 600_000,
        () => new Promise(() => {}),
        () => true,
        settled,
      );
      // A long silent command is not evidence of old pending output.
      await jest.advanceTimersByTimeAsync(300_000);
      sender.append({ type: "stdout", data: "x".repeat(8 * 1024 * 1024) });
      await jest.advanceTimersByTimeAsync(pendingAge);
      sender.append({ type: "stdout", data: "x" });
      await expect(sender.delivered).rejects.toThrow("buffer exceeded");
      expect(settled.mock.calls[0][0]).toMatchObject({
        reason: "buffer_limit",
        durationMs: 300_000 + pendingAge,
        pendingBytes: 8 * 1024 * 1024,
        oldestPendingAgeMs: pendingAge,
        lastAcknowledgementAgeMs: null,
        publishInFlightAgeMs: pendingAge,
      });
    },
  );

  it("keeps the original combined queue age and advances only on real ACK progress", async () => {
    const settled = jest.fn();
    const sender = new AcknowledgedCommandOutput(
      "combined-age",
      Date.now() + 5000,
      () => new Promise(() => {}),
      () => true,
      settled,
    );
    sender.append({ type: "stdout", data: "first" });
    await jest.advanceTimersByTimeAsync(100);
    sender.append({ type: "stdout", data: "second" });
    await jest.advanceTimersByTimeAsync(100);
    sender.append({ type: "stdout", data: "third" });
    await jest.advanceTimersByTimeAsync(100);
    sender.acknowledge(0);
    await jest.advanceTimersByTimeAsync(50);
    sender.acknowledge(0); // Duplicate.
    sender.acknowledge(-1); // Stale.
    sender.acknowledge(1); // Queued but not published.
    sender.acknowledge(NaN);
    sender.resume(0); // A duplicate resume is not new receipt.
    sender.stop();
    await expect(sender.delivered).rejects.toThrow("completion is unknown");
    expect(settled.mock.calls[0][0]).toMatchObject({
      observedFrames: 3,
      enqueuedFrames: 2,
      acknowledgedFrames: 1,
      pendingBytes: 11,
      oldestPendingAgeMs: 250,
      lastAcknowledgementAgeMs: 50,
      publishInFlightAgeMs: 350,
    });
  });

  it("distinguishes waiting for receipt from an awaited publication", async () => {
    const settled = jest.fn();
    const sender = new AcknowledgedCommandOutput(
      "receipt-age",
      Date.now() + 5000,
      async () => {},
      () => true,
      settled,
    );
    sender.append({ type: "stdout", data: "sent" });
    await jest.advanceTimersByTimeAsync(1500);
    sender.stop();
    expect(settled.mock.calls[0][0]).toMatchObject({
      oldestPendingAgeMs: 1500,
      lastAcknowledgementAgeMs: null,
      publishInFlightAgeMs: null,
    });
    expect(settled.mock.calls[0][0].replayAttempts).toBeGreaterThan(0);
  });

  it("reports only the current publish age after a failed attempt and freezes it on settlement", async () => {
    const settled = jest.fn();
    let finishPublish!: () => void;
    const publish = jest
      .fn()
      .mockRejectedValueOnce(new Error("private transport error"))
      .mockImplementation(
        () =>
          new Promise<void>((resolve) => {
            finishPublish = resolve;
          }),
      );
    const sender = new AcknowledgedCommandOutput(
      "retry-age",
      Date.now() + 5000,
      publish,
      () => true,
      settled,
    );
    sender.append({ type: "stdout", data: "PRIVATE OUTPUT" });
    await jest.advanceTimersByTimeAsync(1500);
    sender.stop();
    const snapshot = settled.mock.calls[0][0];
    expect(snapshot).toMatchObject({
      publishFailures: 1,
      publishAttempts: 2,
      replayAttempts: 1,
      oldestPendingAgeMs: 1500,
      lastAcknowledgementAgeMs: null,
      publishInFlightAgeMs: 500,
    });
    finishPublish();
    await jest.advanceTimersByTimeAsync(500);
    sender.acknowledge(0);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(snapshot.publishInFlightAgeMs).toBe(500);
    expect(JSON.stringify(snapshot)).not.toContain("PRIVATE");
  });

  it("uses null for absent evidence and zero for receipt just confirmed", async () => {
    const absent = jest.fn();
    const empty = new AcknowledgedCommandOutput(
      "empty",
      Date.now() + 5000,
      async () => {},
      () => true,
      absent,
    );
    empty.acknowledge(-1);
    empty.stop();
    expect(absent.mock.calls[0][0]).toMatchObject({
      oldestPendingAgeMs: null,
      lastAcknowledgementAgeMs: null,
      publishInFlightAgeMs: null,
    });
    const settled = jest.fn();
    const sender = new AcknowledgedCommandOutput(
      "received",
      Date.now() + 5000,
      async () => {},
      () => true,
      settled,
    );
    sender.append({ type: "exit", exitCode: 0 });
    await jest.advanceTimersByTimeAsync(100);
    sender.acknowledge(0);
    await expect(sender.delivered).resolves.toBeUndefined();
    expect(settled.mock.calls[0][0]).toMatchObject({
      oldestPendingAgeMs: null,
      lastAcknowledgementAgeMs: 0,
      publishInFlightAgeMs: null,
    });
  });

  it("never emits negative ages when the wall clock moves backward", () => {
    const settled = jest.fn();
    const now = Date.now();
    const sender = new AcknowledgedCommandOutput(
      "clock",
      now + 5000,
      () => new Promise(() => {}),
      () => true,
      settled,
    );
    sender.append({ type: "stdout", data: "received" });
    sender.append({ type: "stderr", data: "pending" });
    sender.acknowledge(0);
    jest.setSystemTime(now - 1000);
    sender.stop();
    expect(settled.mock.calls[0][0]).toMatchObject({
      oldestPendingAgeMs: 0,
      lastAcknowledgementAgeMs: 0,
      publishInFlightAgeMs: 0,
      durationMs: 0,
    });
  });

  it("reports recovered receipt once, independent of native execution completion", async () => {
    const settled = jest.fn();
    const publish = jest
      .fn()
      .mockRejectedValueOnce(new Error("private transport error"))
      .mockResolvedValue(undefined);
    const sender = new AcknowledgedCommandOutput(
      "receipt",
      Date.now() + 5000,
      publish,
      () => true,
      settled,
    );
    sender.append({ type: "stdout", data: "PRIVATE OUTPUT" });
    sender.append({ type: "error", message: "PRIVATE ERROR" });
    await jest.advanceTimersByTimeAsync(1000);
    sender.resume(-1);
    await jest.advanceTimersByTimeAsync(0);
    sender.acknowledge(1);
    await expect(sender.delivered).resolves.toBeUndefined();
    sender.acknowledge(1);
    sender.stop();
    sender.cancel();
    expect(settled).toHaveBeenCalledTimes(1);
    expect(settled.mock.calls[0][0]).toMatchObject({
      outcome: "acknowledged",
      reason: "terminal_ack",
      terminalType: "error",
      terminalAcknowledged: true,
      observedFrames: 2,
      enqueuedFrames: 2,
      acknowledgedFrames: 2,
      pendingFrames: 0,
      pendingBytes: 0,
      publishFailures: 1,
      resumeRequests: 1,
    });
    expect(settled.mock.calls[0][0].replayAttempts).toBeGreaterThan(0);
    expect(JSON.stringify(settled.mock.calls)).not.toContain("PRIVATE");
    expect(Object.isFrozen(settled.mock.calls[0][0])).toBe(true);
  });

  it.each([
    "deadline_exceeded",
    "ownership_lost",
    "canceled",
    "stopped",
  ] as const)(
    "preserves incomplete counters for %s even while publish is hung",
    async (reason) => {
      const settled = jest.fn();
      let active = true;
      const sender = new AcknowledgedCommandOutput(
        "hung",
        Date.now() + 1000,
        () => new Promise(() => {}),
        () => active,
        settled,
      );
      sender.append({ type: "stdout", data: "abc" });
      sender.append({ type: "exit", exitCode: 0 });
      if (reason === "ownership_lost") active = false;
      if (reason === "canceled") sender.cancel();
      if (reason === "stopped") sender.stop();
      await jest.advanceTimersByTimeAsync(1000);
      expect(settled).toHaveBeenCalledTimes(1);
      expect(settled.mock.calls[0][0]).toMatchObject({
        reason,
        outcome: reason === "canceled" ? "canceled" : "incomplete",
        pendingFrames: 2,
        pendingBytes: 3,
        peakPendingBytes: 3,
        acknowledgedFrames: 0,
        terminalAcknowledged: false,
        terminalType: "exit",
        // Left running, the sender follows the hung output with the exit.
        publishAttempts: reason === "deadline_exceeded" ? 2 : 1,
        replayAttempts: 0,
      });
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it.each(["frames", "bytes"])(
    "reports %s overflow without losing the rejected-frame evidence",
    async (limit) => {
      const settled = jest.fn();
      const sender = new AcknowledgedCommandOutput(
        "overflow",
        Date.now() + 5000,
        () => new Promise(() => {}),
        () => true,
        settled,
      );
      if (limit === "frames") {
        for (let i = 0; i < 4096; i++)
          sender.append({ type: i % 2 ? "stdout" : "stderr", data: "a" });
      } else {
        sender.append({ type: "stdout", data: "a".repeat(8 * 1024 * 1024) });
      }
      sender.append({ type: "error", message: "rejected" });
      expect(settled).toHaveBeenCalledTimes(1);
      const result = settled.mock.calls[0][0];
      expect(result).toMatchObject({
        reason: "buffer_limit",
        outcome: "incomplete",
        terminalType: "error",
        terminalAcknowledged: false,
      });
      expect(result.observedFrames).toBe(result.enqueuedFrames + 1);
      expect(result.pendingFrames).toBe(limit === "frames" ? 4096 : 1);
      expect(result.pendingBytes).toBe(
        limit === "frames" ? 4096 : 8 * 1024 * 1024,
      );
    },
  );

  it("does not let observer failure change receipt or rejection", async () => {
    const observer = () => {
      throw new Error("analytics failed");
    };
    const sender = new AcknowledgedCommandOutput(
      "ok",
      Date.now() + 5000,
      async () => {},
      () => true,
      observer,
    );
    sender.append({ type: "exit", exitCode: 0 });
    sender.acknowledge(0);
    await expect(sender.delivered).resolves.toBeUndefined();
    const failed = new AcknowledgedCommandOutput(
      "fail",
      Date.now() + 5000,
      async () => {},
      () => true,
      observer,
    );
    failed.stop();
    await expect(failed.delivered).rejects.toThrow("completion is unknown");
  });
});

describe("overlapping publishes", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  /** A receiver behind a relay: it takes frames only in order, like the Agent. */
  const connect = (
    /** How long the relay takes to answer, and to deliver, this publish. */
    latency: (publishIndex: number) => { reply: number; deliver?: number },
    overlapping?: OverlappingPublishes,
  ) => {
    const received = { output: "", exited: false, resumes: 0 };
    const relay = {
      published: 0,
      inFlight: 0,
      slowest: 0,
      /** Frames sent since the last resume before the one they follow arrived. */
      sentAhead: 0,
    };
    let last = -1;
    const sender: AcknowledgedCommandOutput = new AcknowledgedCommandOutput(
      "command",
      Date.now() + 120_000,
      async (frame) => {
        const { reply, deliver = reply } = latency(relay.published++);
        relay.inFlight++;
        if (frame.sequence > last + 1) relay.sentAhead++;
        relay.slowest = Math.max(relay.slowest, reply);
        setTimeout(() => {
          if (frame.sequence > last + 1) {
            received.resumes++;
            relay.sentAhead = 0;
            sender.resume(last);
            return;
          }
          if (frame.sequence === last + 1) {
            last = frame.sequence;
            received.output += frame.data ?? "";
            received.exited ||= frame.type === "exit";
          }
          sender.acknowledge(last);
        }, deliver);
        await new Promise((resolve) => setTimeout(resolve, reply));
        relay.inFlight--;
      },
      () => true,
      undefined,
      overlapping,
    );
    return { sender, received, relay };
  };

  const appendOutput = (sender: AcknowledgedCommandOutput, kib: number) => {
    const chunks = Array.from({ length: kib / 4 }, (_, i) =>
      `${i};`.padEnd(4096, "x"),
    );
    for (const data of chunks) sender.append({ type: "stdout", data });
    sender.append({ type: "exit", exitCode: 0 });
    return chunks.join("");
  };

  it("does not spend a relay round trip on every 16 KiB of a large output", async () => {
    const { sender, received } = connect(() => ({ reply: 100 }));
    const output = appendOutput(sender, 1024);
    // One at a time, these 65 frames need 6.5 s.
    await jest.advanceTimersByTimeAsync(1_000);
    await expect(sender.delivered).resolves.toBeUndefined();
    expect(received).toEqual({ output, exited: true, resumes: 0 });
  });

  it("sends a short command's exit without waiting for the relay to accept its output", async () => {
    const { sender, received } = connect(() => ({ reply: 100 }));
    sender.append({ type: "stdout", data: "done\n" });
    await jest.advanceTimersByTimeAsync(5);
    sender.append({ type: "exit", exitCode: 0 });
    await jest.advanceTimersByTimeAsync(100);
    expect(received).toMatchObject({ output: "done\n", exited: true });
  });

  it("keeps collecting small output while a publish is in flight", async () => {
    const { sender, relay } = connect(() => ({ reply: 100 }));
    for (let i = 0; i < 1000; i++) {
      sender.append({ type: "stdout", data: `line ${i}\n` });
      await jest.advanceTimersByTimeAsync(1);
    }
    // One message per round trip, not up to one per line.
    expect(relay.published).toBeLessThanOrEqual(11);
    sender.stop();
    await expect(sender.delivered).rejects.toThrow();
  });

  it("stays clear of the relay's 5 s publish timeout on a slow link", async () => {
    let linkFreeAt = 0;
    const { sender, received, relay } = connect(() => {
      // Each 16 KiB frame occupies this link for half a second.
      linkFreeAt = Math.max(linkFreeAt, Date.now()) + 500;
      return { reply: linkFreeAt - Date.now() };
    });
    const output = appendOutput(sender, 1024);
    await jest.advanceTimersByTimeAsync(60_000);
    await expect(sender.delivered).resolves.toBeUndefined();
    expect(received).toEqual({ output, exited: true, resumes: 0 });
    expect(relay.slowest).toBeLessThan(2_500);
  });

  it("shares the overlap between busy commands so their echo cannot flood the client", async () => {
    const overlapping = new OverlappingPublishes();
    const commands = Array.from({ length: 6 }, () =>
      connect(() => ({ reply: 100 }), overlapping),
    );
    const outputs = commands.map(({ sender }) => appendOutput(sender, 1024));
    let peak = 0;
    for (let i = 0; i < 400; i++) {
      await jest.advanceTimersByTimeAsync(10);
      const inFlight = commands.map(({ relay }) => relay.inFlight);
      peak = Math.max(
        peak,
        inFlight.reduce((sum, count) => sum + count, 0),
      );
    }
    // One for each command, as before, plus the 16 they share.
    expect(peak).toBeLessThanOrEqual(6 + 16);
    expect(peak).toBeGreaterThan(6);
    for (const [i, { sender, received }] of commands.entries()) {
      await expect(sender.delivered).resolves.toBeUndefined();
      expect(received).toMatchObject({ output: outputs[i], exited: true });
    }
  });

  it("replays at once when a resume arrives before the publishes it overtakes fail", async () => {
    const sent: number[] = [];
    const failures: Array<() => void> = [];
    const sender = new AcknowledgedCommandOutput(
      "command",
      Date.now() + 120_000,
      (frame) => {
        sent.push(frame.sequence);
        return new Promise((_, reject) =>
          failures.push(() => reject(new Error("disconnected"))),
        );
      },
      () => true,
    );
    sender.append({ type: "stdout", data: "output" });
    sender.append({ type: "exit", exitCode: 0 });
    await jest.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([0, 1]);
    sender.resume(-1);
    for (const fail of failures) fail();
    await jest.advanceTimersByTimeAsync(0);
    expect(sent).toEqual([0, 1, 0]);
    sender.stop();
    await expect(sender.delivered).rejects.toThrow();
  });

  it("continues after a failed and a hung publish that were both delivered", async () => {
    const sent: number[] = [];
    const sender: AcknowledgedCommandOutput = new AcknowledgedCommandOutput(
      "command",
      Date.now() + 120_000,
      async (frame) => {
        sent.push(frame.sequence);
        const publish = sent.length;
        const replyMs = publish === 1 ? 50 : publish === 2 ? 5_000 : 0;
        await new Promise((resolve) => setTimeout(resolve, replyMs));
        if (publish === 1) throw new Error("reply lost");
      },
      () => true,
    );
    // Two full frames go out; the exit waits behind them.
    for (let i = 0; i < 2; i++)
      sender.append({ type: "stdout", data: "x".repeat(16 * 1024) });
    sender.append({ type: "exit", exitCode: 0 });
    await jest.advanceTimersByTimeAsync(100);
    expect(sent).toEqual([0, 1]);
    sender.acknowledge(1);
    await jest.advanceTimersByTimeAsync(5_000);
    expect(sent).toEqual([0, 1, 2]);
    sender.acknowledge(2);
    await expect(sender.delivered).resolves.toBeUndefined();
  });

  it("stops sending ahead once the relay reorders frames, and loses nothing", async () => {
    const { sender, received, relay } = connect((index) => ({
      reply: 100,
      // The HTTP fallback can deliver a later publish first.
      deliver: index === 6 ? 90 : 50,
    }));
    const output = appendOutput(sender, 1024);
    await jest.advanceTimersByTimeAsync(30_000);
    await expect(sender.delivered).resolves.toBeUndefined();
    expect(received).toMatchObject({ output, exited: true });
    expect(received.resumes).toBeGreaterThan(0);
    expect(relay.sentAhead).toBe(0);
  });
});

describe("saturated window append fast path", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("avoids redundant timer churn while the 32-frame window is saturated in backoff, then resumes on ACK", async () => {
    const publish = jest.fn().mockResolvedValue(undefined);
    const sender = new AcknowledgedCommandOutput(
      "saturated-window",
      Date.now() + 60_000,
      publish,
      () => true,
    );

    // Fill the 32-frame window with alternating stdout/stderr so frames cannot combine.
    for (let i = 0; i < 32; i++) {
      sender.append({
        type: i % 2 === 0 ? "stdout" : "stderr",
        data: `frame-${i}`,
      });
    }
    await jest.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenCalledTimes(32);

    const setTimeoutSpy = jest.spyOn(global, "setTimeout");
    const clearTimeoutSpy = jest.spyOn(global, "clearTimeout");
    try {
      setTimeoutSpy.mockClear();
      clearTimeoutSpy.mockClear();

      // Append 200 more chunks (both combinable and alternating) while all 32
      // in-flight frames are in backoff: zero timer resets should occur.
      for (let i = 32; i < 232; i++) {
        sender.append({
          type: i % 3 === 0 ? "stderr" : "stdout",
          data: `queued-${i}`,
        });
      }

      expect(setTimeoutSpy).not.toHaveBeenCalled();
      expect(clearTimeoutSpy).not.toHaveBeenCalled();
      expect(publish).toHaveBeenCalledTimes(32);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
    }

    // Acknowledging frame 0 immediately unblocks the window and publishes frame 32.
    sender.acknowledge(0);
    await jest.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenCalledTimes(33);
    expect(publish.mock.calls[32][0]).toMatchObject({ sequence: 32 });

    sender.cancel();
    await expect(sender.delivered).rejects.toThrow("canceled");
    expect(jest.getTimerCount()).toBe(0);
  });

  it("still stops immediately on ownership loss during a saturated-window append", async () => {
    let active = true;
    const publish = jest.fn().mockResolvedValue(undefined);
    const sender = new AcknowledgedCommandOutput(
      "saturated-ownership-loss",
      Date.now() + 60_000,
      publish,
      () => active,
    );

    for (let i = 0; i < 32; i++) {
      sender.append({
        type: i % 2 === 0 ? "stdout" : "stderr",
        data: `frame-${i}`,
      });
    }
    await jest.advanceTimersByTimeAsync(0);
    expect(publish).toHaveBeenCalledTimes(32);

    active = false;
    sender.append({ type: "stdout", data: "after-loss" });
    await expect(sender.delivered).rejects.toThrow("deadline exceeded");
    expect(jest.getTimerCount()).toBe(0);
  });
});
