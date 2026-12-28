import { webcrypto } from "node:crypto";

jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("convex/browser", () =>
  jest.requireActual("../../node_modules/convex/dist/cjs/browser/index.js"),
);
const { Response: FetchResponse } = jest.requireActual(
  "next/dist/compiled/@edge-runtime/primitives/fetch",
);
Object.defineProperty(globalThis, "Response", {
  value: FetchResponse,
  configurable: true,
});
Object.defineProperty(globalThis, "crypto", {
  value: webcrypto,
  configurable: true,
});
const originalFetch = globalThis.fetch;
const originalKey = process.env.CONVEX_SERVICE_ROLE_KEY;
const clearResponse = () =>
  new Response(
    JSON.stringify({ status: "success", value: null, logLines: [] }),
  );

beforeEach(() => {
  jest.resetModules();
  process.env.CONVEX_SERVICE_ROLE_KEY = "synthetic-suspension-transport-key";
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalKey === undefined) delete process.env.CONVEX_SERVICE_ROLE_KEY;
  else process.env.CONVEX_SERVICE_ROLE_KEY = originalKey;
  jest.restoreAllMocks();
});

it.each([false, true])(
  "aborts a stalled signed suspension read and preserves unrelated reads (retry=%s)",
  async (stallRetry) => {
    let started!: () => void;
    const pending = new Promise<void>((resolve) => {
      started = resolve;
    });
    let release!: () => void;
    let transportSignal: AbortSignal | null | undefined;
    const transport = jest
      .fn<typeof fetch>()
      .mockResolvedValue(clearResponse());
    if (stallRetry)
      transport.mockRejectedValueOnce(new TypeError("fetch failed"));
    transport.mockImplementationOnce(async (_input, init) => {
      const wire = JSON.parse(String(init?.body));
      expect(wire.path).toBe("userSuspensions:getActiveByUser");
      expect(wire.args[0].userId).toBe("synthetic-user");
      expect(wire.args[0].serviceKey).toMatch(/^hmac1\./);
      transportSignal = init?.signal;
      return new Promise<Response>((resolve, reject) => {
        const abort = () => reject(transportSignal?.reason);
        transportSignal?.addEventListener("abort", abort, { once: true });
        release = () => {
          transportSignal?.removeEventListener("abort", abort);
          resolve(clearResponse());
        };
        started();
      });
    });
    globalThis.fetch = transport;
    const { getConvexClient } = await import("../db/convex-client");
    const sharedClient = getConvexClient();
    const { assertUserCanMakeCostIncurringRequest } =
      await import("../suspensions");
    const controller = new AbortController();
    const result = assertUserCanMakeCostIncurringRequest("synthetic-user", {
      signal: controller.signal,
      retryNetworkFailure: true,
    });
    // Attach the rejection handler before aborting the live transport.
    const outcome = result.then(
      () => "incorrectly allowed",
      (error: Error) => error,
    );
    await pending;
    try {
      // Even an abort reason shaped like a retryable transport failure must
      // fail closed, without replenishing the existing one-retry budget.
      controller.abort(new TypeError("fetch failed"));
      expect(transportSignal?.aborted).toBe(true);
      expect(await outcome).toBeInstanceOf(Error);
      expect(transport).toHaveBeenCalledTimes(stallRetry ? 2 : 1);
      expect(console.info).not.toHaveBeenCalled();

      expect(getConvexClient()).toBe(sharedClient);
      await expect(
        assertUserCanMakeCostIncurringRequest("unrelated-user"),
      ).resolves.toBeUndefined();
      expect(transport.mock.calls.at(-1)?.[1]?.signal?.aborted).not.toBe(true);
    } finally {
      release();
      await outcome;
    }
  },
);

it("does not dispatch an already aborted guard read", async () => {
  const transport = jest.fn<typeof fetch>().mockResolvedValue(clearResponse());
  globalThis.fetch = transport;
  const { assertUserCanMakeCostIncurringRequest } =
    await import("../suspensions");
  const controller = new AbortController();
  controller.abort(new Error("request deadline"));
  await expect(
    assertUserCanMakeCostIncurringRequest("synthetic-user", {
      signal: controller.signal,
      retryNetworkFailure: true,
    }),
  ).rejects.toThrow("request deadline");
  expect(transport).not.toHaveBeenCalled();
});

it("still blocks a live scoped read that returns an active suspension", async () => {
  globalThis.fetch = jest.fn<typeof fetch>().mockResolvedValue(
    new Response(
      JSON.stringify({
        status: "success",
        value: {
          status: "active",
          category: "dispute_billing_hold",
          source: "stripe",
          source_id: "synthetic-private-source",
        },
        logLines: [],
      }),
    ),
  );
  const { assertUserCanMakeCostIncurringRequest } =
    await import("../suspensions");
  await expect(
    assertUserCanMakeCostIncurringRequest("synthetic-user", {
      signal: new AbortController().signal,
      retryNetworkFailure: true,
    }),
  ).rejects.toMatchObject({ statusCode: 403 });
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
});

// Real time: the retry gets the same deadline, so it must outlast a busy runner.
const READ_DEADLINE_MS = 500;

describe("partial-save history read deadline", () => {
  const historyRead = (init?: RequestInit) => {
    const wire = JSON.parse(String(init?.body));
    expect(wire.path).toBe("userSuspensions:getActiveChatAccessBlockByUser");
    expect(wire.args[0].serviceKey).toMatch(/^hmac1\./);
  };

  it("aborts a silent first read at its deadline and accepts one clear retry", async () => {
    const signals: (AbortSignal | null | undefined)[] = [];
    const transport = jest
      .fn<typeof fetch>()
      .mockImplementationOnce(async (_input, init) => {
        historyRead(init);
        signals.push(init?.signal);
        // Request sent, no headers: settles only when its signal aborts.
        return new Promise<Response>((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          ),
        );
      })
      .mockImplementation(async (_input, init) => {
        historyRead(init);
        signals.push(init?.signal);
        return clearResponse();
      });
    globalThis.fetch = transport;
    const { getConvexClient } = await import("../db/convex-client");
    const sharedClient = getConvexClient();
    const { assertUserCanAccessChatHistory } = await import("../suspensions");

    await expect(
      assertUserCanAccessChatHistory("synthetic-user", {
        retryNetworkFailure: true,
        signal: new AbortController().signal,
        attemptTimeoutMs: READ_DEADLINE_MS,
      }),
    ).resolves.toBeUndefined();
    expect(transport).toHaveBeenCalledTimes(2);
    expect(signals[0]?.aborted).toBe(true);
    expect(signals[1]?.aborted).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('"reason":"deadline_exceeded"'),
    );

    // A caller that does not opt in keeps the shared, unbounded client.
    expect(getConvexClient()).toBe(sharedClient);
    await expect(
      assertUserCanAccessChatHistory("unrelated-user", {
        retryNetworkFailure: true,
        signal: new AbortController().signal,
      }),
    ).resolves.toBeUndefined();
    expect(signals[2]).toBeUndefined();
  });

  it("fails closed as unavailable after two silent reads, even if the transport ignores abort", async () => {
    const releases: (() => void)[] = [];
    const transport = jest.fn<typeof fetch>(async (_input, init) => {
      historyRead(init);
      return new Promise<Response>((resolve) =>
        releases.push(() => resolve(clearResponse())),
      );
    });
    globalThis.fetch = transport;
    const { assertUserCanAccessChatHistory } = await import("../suspensions");
    try {
      await expect(
        assertUserCanAccessChatHistory("synthetic-user", {
          retryNetworkFailure: true,
          attemptTimeoutMs: READ_DEADLINE_MS,
        }),
      ).rejects.toMatchObject({
        type: "offline",
        surface: "database",
        statusCode: 503,
      });
      expect(transport).toHaveBeenCalledTimes(2);
      expect(console.warn).toHaveBeenCalledWith(
        expect.stringContaining('"retry_failure":"deadline_exceeded"'),
      );
      expect(console.info).not.toHaveBeenCalledWith(
        expect.stringContaining("read_succeeded"),
      );
    } finally {
      for (const release of releases) release();
    }
  });

  it("does not retry caller cancellation of a silent read", async () => {
    let started!: () => void;
    const pending = new Promise<void>((resolve) => {
      started = resolve;
    });
    const transport = jest.fn<typeof fetch>(
      async (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          );
          started();
        }),
    );
    globalThis.fetch = transport;
    const { assertUserCanAccessChatHistory } = await import("../suspensions");
    const controller = new AbortController();
    const result = assertUserCanAccessChatHistory("synthetic-user", {
      retryNetworkFailure: true,
      signal: controller.signal,
      attemptTimeoutMs: 60_000,
    });
    const outcome = result.then(
      () => "incorrectly allowed",
      (error: unknown) => error,
    );
    await pending;
    // Shaped like a retryable transport failure, but owned by the caller.
    controller.abort(new TypeError("fetch failed"));
    expect(await outcome).toBe(controller.signal.reason);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(console.warn).not.toHaveBeenCalledWith(
      expect.stringContaining("history_access_gate_read_retry"),
    );
  });
});

describe("read-only history preflight plain HTTP 503", () => {
  type Reply = (init?: RequestInit) => Response | Promise<Response>;
  const unavailable =
    (headers?: Record<string, string>): Reply =>
    () =>
      new Response("Service Unavailable", { status: 503, headers });
  const status =
    (code: number, body = "synthetic upstream failure"): Reply =>
    () =>
      new Response(body, { status: code });
  const clear: Reply = () => clearResponse();
  const block: Reply = () =>
    new Response(
      JSON.stringify({
        status: "success",
        value: {
          category: "dispute_billing_hold",
          source: "stripe",
          source_id: "synthetic-private-source",
        },
        logLines: [],
      }),
    );
  const fetchFailed: Reply = () => {
    throw new TypeError("fetch failed");
  };
  // Request sent, no headers: settles only when its signal aborts.
  const silent: Reply = (init) =>
    new Promise<Response>((_resolve, reject) =>
      init?.signal?.addEventListener("abort", () =>
        reject(init.signal?.reason),
      ),
    );
  const historyTransport = (...replies: Reply[]) =>
    jest.fn<typeof fetch>(async (_input, init) => {
      const wire = JSON.parse(String(init?.body));
      expect(wire.path).toBe("userSuspensions:getActiveChatAccessBlockByUser");
      expect(wire.args[0].serviceKey).toMatch(/^hmac1\./);
      const reply = replies.shift();
      if (!reply) throw new Error("unexpected extra history read");
      return reply(init);
    });
  // Workspace Files GET and partial-save POST preflight options.
  const workspaceProbe = () => ({
    retryNetworkFailure: true,
    retryServiceUnavailable: true,
    signal: new AbortController().signal,
  });
  const partialSave = (attemptTimeoutMs = 4_000) => ({
    ...workspaceProbe(),
    attemptTimeoutMs,
  });
  const logged = (spy: unknown, text: string) =>
    (spy as jest.Mock).mock.calls.some(([line]) => String(line).includes(text));

  it.each([
    ["workspace probe", workspaceProbe(), unavailable()],
    ["partial-save", partialSave(), unavailable()],
    [
      "workspace probe with a JSON null body",
      workspaceProbe(),
      status(503, "null"),
    ],
  ])(
    "%s retries one plain 503 and allows only the clear retry",
    async (_name, options, firstReply) => {
      const transport = historyTransport(firstReply, clear);
      globalThis.fetch = transport;
      const { assertUserCanAccessChatHistory } = await import("../suspensions");

      await expect(
        assertUserCanAccessChatHistory("synthetic-user", options),
      ).resolves.toBeUndefined();
      expect(transport).toHaveBeenCalledTimes(2);
      expect(logged(console.warn, '"reason":"service_unavailable"')).toBe(true);
      // The per-call service receipt for the 503 is unchanged.
      expect(logged(console.warn, '"status_code":503')).toBe(true);
      expect(logged(console.info, '"outcome":"read_succeeded"')).toBe(true);
    },
  );

  it.each([
    [
      "503 then 503",
      workspaceProbe(),
      [unavailable(), unavailable()],
      "service_unavailable",
    ],
    [
      "503 then an active block",
      workspaceProbe(),
      [unavailable(), block],
      "service_unavailable",
    ],
    [
      "503 then fetch failed",
      workspaceProbe(),
      [unavailable(), fetchFailed],
      "service_unavailable",
    ],
    [
      "fetch failed then 503",
      workspaceProbe(),
      [fetchFailed, unavailable()],
      "network_fetch_failed",
    ],
    [
      "503 then timed out",
      partialSave(300),
      [unavailable(), silent],
      "service_unavailable",
    ],
    [
      "timed out then 503",
      partialSave(300),
      [silent, unavailable()],
      "deadline_exceeded",
    ],
  ])(
    "%s shares the single retry and fails closed",
    async (_name, options, replies, retryReason) => {
      const transport = historyTransport(...replies);
      globalThis.fetch = transport;
      const { assertUserCanAccessChatHistory } = await import("../suspensions");

      const denied = replies[1] === block;
      await expect(
        assertUserCanAccessChatHistory("synthetic-user", options),
      ).rejects.toMatchObject(denied ? { statusCode: 403 } : {});
      expect(transport).toHaveBeenCalledTimes(2);
      expect(logged(console.warn, `"reason":"${retryReason}"`)).toBe(true);
      if (replies[1] === silent) {
        expect(
          logged(console.warn, '"retry_failure":"deadline_exceeded"'),
        ).toBe(true);
      }
      expect(logged(console.warn, '"outcome":"exhausted"')).toBe(!denied);
      expect(logged(console.info, '"access":"blocked"')).toBe(denied);
    },
  );

  it.each([
    [
      "503 with Retry-After",
      workspaceProbe(),
      unavailable({ "Retry-After": "1" }),
    ],
    [
      "560 function failure",
      partialSave(),
      status(
        560,
        JSON.stringify({
          status: "error",
          errorMessage: "synthetic function failure",
          logLines: [],
        }),
      ),
    ],
    ["500", workspaceProbe(), status(500)],
    ["502", partialSave(), status(502)],
    ["429", workspaceProbe(), status(429)],
    ["403", workspaceProbe(), status(403)],
    [
      "application decline",
      partialSave(),
      status(
        200,
        JSON.stringify({
          status: "error",
          errorMessage: "synthetic permission decline",
          logLines: [],
        }),
      ),
    ],
    // Crash recovery and other callers keep the transport-only retry.
    ["503 without the opt-in", { retryNetworkFailure: true }, unavailable()],
  ])("does not retry %s", async (_name, options, reply) => {
    const transport = historyTransport(reply);
    globalThis.fetch = transport;
    const { assertUserCanAccessChatHistory } = await import("../suspensions");

    await expect(
      assertUserCanAccessChatHistory("synthetic-user", options),
    ).rejects.toBeInstanceOf(Error);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(logged(console.warn, "history_access_gate_read_retry")).toBe(false);
  });

  it("does not retry a paced 503 whose body read fails", async () => {
    const reply: Reply = () => {
      const response = new Response("Service Unavailable", {
        status: 503,
        headers: { "Retry-After": "1" },
      });
      jest
        .spyOn(response, "text")
        .mockRejectedValue(new TypeError("fetch failed"));
      return response;
    };
    const transport = historyTransport(reply, clear);
    globalThis.fetch = transport;
    const { assertUserCanAccessChatHistory } = await import("../suspensions");

    await expect(
      assertUserCanAccessChatHistory("synthetic-user", workspaceProbe()),
    ).rejects.toThrow("fetch failed");
    expect(transport).toHaveBeenCalledTimes(1);
    expect(logged(console.warn, "history_access_gate_read_retry")).toBe(false);
  });

  it("cancels the retry after a marked 503 while backing off", async () => {
    const controller = new AbortController();
    const transport = historyTransport(unavailable(), clear);
    globalThis.fetch = transport;
    jest.mocked(console.warn).mockImplementation((line) => {
      if (String(line).includes('"reason":"service_unavailable"')) {
        queueMicrotask(() => controller.abort());
      }
    });
    const { assertUserCanAccessChatHistory } = await import("../suspensions");

    await expect(
      assertUserCanAccessChatHistory("synthetic-user", {
        ...workspaceProbe(),
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(transport).toHaveBeenCalledTimes(1);
    expect(logged(console.warn, '"outcome":"canceled"')).toBe(true);
  });

  it("leaves the cost gate's single read unchanged on a 503", async () => {
    const transport = jest
      .fn<typeof fetch>()
      .mockResolvedValue(new Response("Service Unavailable", { status: 503 }));
    globalThis.fetch = transport;
    const { assertUserCanMakeCostIncurringRequest } =
      await import("../suspensions");

    await expect(
      assertUserCanMakeCostIncurringRequest("synthetic-user", {
        retryNetworkFailure: true,
        signal: new AbortController().signal,
      }),
    ).rejects.toBeInstanceOf(Error);
    expect(transport).toHaveBeenCalledTimes(1);
  });
});
