describe("FastTimersJSDOMEnvironment", () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it("advances hundreds of async fake-timer ticks rapidly while flushing microtasks in order", async () => {
    const realHrtime = process.hrtime.bigint.bind(process.hrtime);
    jest.useFakeTimers();

    const order: string[] = [];
    let ticks = 0;
    const interval = setInterval(() => {
      ticks += 1;
      const current = ticks;
      if (current <= 3) {
        order.push(`tick:${current}`);
        void Promise.resolve().then(() => order.push(`micro:${current}`));
      }
    }, 1_000);

    const startedAt = Date.now();
    const wallStart = realHrtime();
    try {
      await jest.advanceTimersByTimeAsync(360_000);
    } finally {
      clearInterval(interval);
    }
    const wallMs = Number(realHrtime() - wallStart) / 1e6;

    expect(Date.now() - startedAt).toBe(360_000);
    expect(ticks).toBe(360);
    expect(order).toEqual([
      "tick:1",
      "micro:1",
      "tick:2",
      "micro:2",
      "tick:3",
      "micro:3",
    ]);
    // Without setImmediate, 360 ticks via real setTimeout(0) take >5 s on Windows.
    expect(wallMs).toBeLessThan(2_000);
  });

  it("supports doNotFake for setImmediate and cleanly restores real timers", async () => {
    jest.useFakeTimers({ doNotFake: ["setImmediate"] });

    let ran = false;
    await new Promise<void>((resolve) => {
      setImmediate(() => {
        ran = true;
        resolve();
      });
    });
    expect(ran).toBe(true);

    jest.useRealTimers();
    expect(typeof setImmediate).toBe("function");
    expect(typeof clearImmediate).toBe("function");
  });
});
