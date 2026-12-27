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

  it("keeps setImmediate undefined on the JSDOM global before, during, and after fake timers", () => {
    expect(typeof setImmediate).toBe("undefined");
    expect(typeof clearImmediate).toBe("undefined");

    jest.useFakeTimers();
    expect(typeof setImmediate).toBe("undefined");
    expect(typeof clearImmediate).toBe("undefined");

    jest.useRealTimers();
    expect(typeof setImmediate).toBe("undefined");
    expect(typeof clearImmediate).toBe("undefined");
  });

  it("preserves project-level fakeTimers.doNotFake during automatic activation", () => {
    const { execFileSync } =
      require("node:child_process") as typeof import("node:child_process");
    const path = require("node:path") as typeof import("node:path");
    const envPath = path.resolve(
      __dirname,
      "../jest-environment-jsdom-fast-timers.cjs",
    );
    const script = `
      const FastTimersJSDOMEnvironment = require(${JSON.stringify(envPath)});
      (async () => {
        const env = new FastTimersJSDOMEnvironment(
          {
            globalConfig: {},
            projectConfig: {
              testEnvironmentOptions: {},
              fakeTimers: { enableGlobally: true, doNotFake: ["Date"] },
            },
          },
          { console, docblockPragmas: {}, testPath: __filename },
        );
        try {
          const realDate = env.global.Date;
          const realSetTimeout = env.global.setTimeout;
          env.fakeTimersModern.useFakeTimers();
          if (env.global.setTimeout === realSetTimeout) {
            throw new Error("Expected fake timers to replace setTimeout");
          }
          if (env.global.Date !== realDate) {
            throw new Error("Expected Date to stay unfaked");
          }
          if (typeof env.global.setImmediate !== "undefined") {
            throw new Error("Expected setImmediate to stay undefined");
          }
          env.fakeTimersModern.useRealTimers();
          if (env.global.setTimeout !== realSetTimeout) {
            throw new Error("Expected real timers to restore setTimeout");
          }
        } finally {
          await env.teardown();
        }
      })().catch((err) => {
        console.error(err);
        process.exit(1);
      });
    `;
    execFileSync(process.execPath, ["-e", script], { stdio: "pipe" });
  });
});
