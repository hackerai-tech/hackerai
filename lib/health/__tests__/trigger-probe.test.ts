import { runProbe } from "../trigger-probe";

jest.mock("node:timers/promises", () => ({
  setTimeout: (
    ms: number,
    _value: unknown,
    { signal }: { signal: AbortSignal },
  ) =>
    new Promise((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(new Error("aborted"));
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", abort);
        resolve(undefined);
      }, ms);
      signal.addEventListener("abort", abort, { once: true });
    }),
}));
const mockFetch = jest.fn();
const originalFetch = global.fetch;
const config = {
  token: "test-key",
  baseURL: "https://trigger.test",
  branch: "preview-health",
};
let nonce: string;
let status: string;
let output: unknown;
beforeEach(() => {
  jest.useFakeTimers({ now: new Date("2026-09-14T12:00:00Z") });
  jest.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  });
  mockFetch.mockReset();
  global.fetch = mockFetch;
  status = "COMPLETED";
  output = undefined;
  mockFetch.mockImplementation(async (url, options) => {
    if (url.pathname.endsWith("/trigger")) {
      nonce = JSON.parse(options.body).payload.nonce;
      return { ok: true, json: async () => ({ id: "run_probe123" }) };
    }
    return {
      ok: true,
      json: async () => ({
        id: "run_probe123",
        taskIdentifier: "agent-health-probe",
        status,
        output: output ?? { nonce },
      }),
    };
  });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  global.fetch = originalFetch;
});

it("requires task completion and matching output from the selected environment", async () => {
  expect(await runProbe(config)).toEqual({
    status: "healthy",
    checkedAt: "2026-09-14T12:00:00.000Z",
  });
  expect(mockFetch).toHaveBeenCalledTimes(2);
  expect(mockFetch.mock.calls[0][0].toString()).toBe(
    "https://trigger.test/api/v1/tasks/agent-health-probe/trigger",
  );
  expect(mockFetch.mock.calls[1][0].toString()).toBe(
    "https://trigger.test/api/v3/runs/run_probe123",
  );
  for (const [, options] of mockFetch.mock.calls) {
    expect(options.headers).toMatchObject({
      authorization: "Bearer test-key",
      "x-trigger-branch": "preview-health",
    });
    expect(options).toMatchObject({ redirect: "error", cache: "no-store" });
  }
  expect(JSON.parse(mockFetch.mock.calls[0][1].body).options.ttl).toBe("1m");
});
it("does not accept a mismatched completion output", async () => {
  output = { nonce: "wrong" };
  expect(await runProbe(config)).toMatchObject({
    status: "unknown",
    error: "trigger_probe_invalid_output",
  });
});
it.each([
  "FAILED",
  "CRASHED",
  "SYSTEM_FAILURE",
  "EXPIRED",
  "TIMED_OUT",
  "CANCELED",
])("detects terminal run failure %s", async (s) => {
  status = s;
  expect(await runProbe(config)).toMatchObject({
    status: "failing",
    error: "trigger_probe_failed",
  });
});
it("waits for a queued run to complete", async () => {
  status = "QUEUED";
  const pending = runProbe(config);
  await jest.advanceTimersByTimeAsync(2_000);
  status = "COMPLETED";
  await jest.advanceTimersByTimeAsync(2_000);
  expect((await pending).status).toBe("healthy");
});
it("bounds a stuck queue without treating submission as success", async () => {
  status = "QUEUED";
  const pending = runProbe(config);
  await jest.advanceTimersByTimeAsync(40_000);
  expect(await pending).toMatchObject({
    status: "unknown",
    error: "trigger_probe_timeout",
  });
});
it("bounds an unresponsive API and sanitizes errors", async () => {
  mockFetch.mockImplementation(
    (_url, options) =>
      new Promise((_resolve, reject) => {
        options.signal.addEventListener(
          "abort",
          () => reject(new Error("must-not-leak")),
          { once: true },
        );
      }),
  );
  const pending = runProbe(config);
  await jest.advanceTimersByTimeAsync(40_000);
  const result = await pending;
  expect(result).toMatchObject({
    status: "unknown",
    error: "trigger_probe_timeout",
  });
  expect(JSON.stringify(result)).not.toContain("must-not-leak");
});
it.each([401, 403, 429, 503])(
  "sanitizes upstream HTTP %s errors",
  async (code) => {
    mockFetch.mockResolvedValue({
      ok: false,
      status: code,
      json: async () => ({ error: "must-not-leak" }),
    });
    expect(await runProbe(config)).toMatchObject({
      status: "unknown",
      error: "trigger_probe_unavailable",
    });
  },
);
it.each([{ id: "../../wrong" }, {}])(
  "rejects an invalid submission response (%#)",
  async (body) => {
    mockFetch.mockResolvedValue({ ok: true, json: async () => body });
    expect(await runProbe(config)).toMatchObject({
      status: "unknown",
      error: "trigger_probe_invalid",
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  },
);
it.each([
  {
    id: "run_other",
    taskIdentifier: "agent-health-probe",
    status: "COMPLETED",
  },
  { id: "run_probe123", taskIdentifier: "other-task", status: "COMPLETED" },
  {
    id: "run_probe123",
    taskIdentifier: "agent-health-probe",
    status: "UNKNOWN_FUTURE_STATUS",
  },
])("rejects mismatched or unknown run responses (%#)", async (body) => {
  mockFetch.mockResolvedValueOnce({
    ok: true,
    json: async () => ({ id: "run_probe123" }),
  });
  mockFetch.mockResolvedValueOnce({ ok: true, json: async () => body });
  expect(await runProbe(config)).toMatchObject({
    status: "unknown",
    error: "trigger_probe_invalid",
  });
});

describe("unavailable request observer", () => {
  const unavailable = {
    status: "unknown",
    checkedAt: "2026-09-14T12:00:00.000Z",
    error: "trigger_probe_unavailable",
  };
  const submitted = () =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: async () => ({ id: "run_probe123" }),
    });
  const errorBody = jest.fn(async () => ({ error: "must-not-leak" }));
  beforeEach(() => errorBody.mockClear());
  const http = (code: number) => () =>
    Promise.resolve({ ok: false, status: code, json: errorBody });
  // The third entry is the status-poll 4xx reason; dispatch failures never carry it.
  const failures: [string, () => Promise<unknown>, string | null][] = [
    ["fetch", () => Promise.reject(new Error("must-not-leak")), null],
    ["http_4xx", http(400), "other"],
    ["http_4xx", http(401), "access_denied"],
    ["http_4xx", http(403), "access_denied"],
    ["http_4xx", http(499), "other"],
    ["http_429", http(429), null],
    ["http_5xx", http(500), null],
    ["http_5xx", http(599), null],
    ["http_other", http(304), null],
    [
      "body",
      () =>
        Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.reject(new Error("must-not-leak")),
        }),
      null,
    ],
  ];
  const failAt = (stage: string, failure: () => Promise<unknown>) => {
    if (stage === "status") mockFetch.mockImplementationOnce(submitted);
    mockFetch.mockImplementationOnce(failure);
  };

  describe.each(["dispatch", "status"])("%s request", (stage) => {
    // A first status 404 is the one failure that gets a repeat read, below.
    it.each(
      stage === "dispatch"
        ? [...failures, ["http_4xx", http(404), null] as const]
        : failures,
    )("reports %s once without retrying (%#)", async (kind, f, reason) => {
      failAt(stage, f);
      const onUnavailable = jest.fn();
      expect(await runProbe(config, onUnavailable)).toStrictEqual(unavailable);
      expect(onUnavailable.mock.calls).toStrictEqual([
        [
          {
            probe_request_stage_v1: stage,
            probe_failure_kind_v1: kind,
            ...(stage === "status" && reason
              ? { probe_status_poll_v1: "first", probe_status_4xx_v1: reason }
              : {}),
          },
        ],
      ]);
      expect(mockFetch).toHaveBeenCalledTimes(stage === "dispatch" ? 1 : 2);
      expect(errorBody).not.toHaveBeenCalled();
    });

    it("contains a throwing observer", async () => {
      failAt(stage, http(503));
      const onUnavailable = jest.fn(() => {
        throw new Error("observer-must-not-leak");
      });
      const result = await runProbe(config, onUnavailable);
      expect(result).toStrictEqual(unavailable);
      expect(onUnavailable).toHaveBeenCalledTimes(1);
      expect(mockFetch).toHaveBeenCalledTimes(stage === "dispatch" ? 1 : 2);
    });
  });

  it.each([
    [503, { probe_failure_kind_v1: "http_5xx" }],
    [
      404,
      {
        probe_failure_kind_v1: "http_4xx",
        probe_status_poll_v1: "later",
        probe_status_4xx_v1: "not_found",
      },
    ],
  ])("reports a later status poll HTTP %s once", async (code, failure) => {
    status = "QUEUED";
    const onUnavailable = jest.fn();
    const pending = runProbe(config, onUnavailable);
    await jest.advanceTimersByTimeAsync(1_000);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(onUnavailable).not.toHaveBeenCalled();
    mockFetch.mockImplementationOnce(http(code));
    await jest.advanceTimersByTimeAsync(1_000);
    expect(await pending).toStrictEqual(unavailable);
    expect(onUnavailable.mock.calls).toStrictEqual([
      [{ probe_request_stage_v1: "status", ...failure }],
    ]);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(errorBody).not.toHaveBeenCalled();
  });

  describe("first status read 404", () => {
    const run = (overrides: object) => () =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({
          id: "run_probe123",
          taskIdentifier: "agent-health-probe",
          status: "COMPLETED",
          output: { nonce },
          ...overrides,
        }),
      });
    const missing = {
      probe_request_stage_v1: "status",
      probe_failure_kind_v1: "http_4xx",
      probe_status_poll_v1: "later",
      probe_status_4xx_v1: "not_found",
    };

    it.each([
      ["matching completion", {}, "healthy", undefined],
      [
        "mismatched nonce",
        { output: { nonce: "wrong" } },
        "unknown",
        "trigger_probe_invalid_output",
      ],
      ["other run", { id: "run_other" }, "unknown", "trigger_probe_invalid"],
    ])(
      "rereads the same run once and validates a %s",
      async (_name, overrides, expected, error) => {
        // The default dispatch response records the nonce the run must return.
        const dispatch = mockFetch.getMockImplementation()!;
        mockFetch
          .mockImplementationOnce(dispatch)
          .mockImplementationOnce(http(404))
          .mockImplementationOnce(run(overrides));
        const onUnavailable = jest.fn();
        const pending = runProbe(config, onUnavailable);
        await jest.advanceTimersByTimeAsync(1_999);
        expect(mockFetch).toHaveBeenCalledTimes(2);
        await jest.advanceTimersByTimeAsync(1);
        const result = await pending;
        expect([result.status, result.error]).toEqual([expected, error]);
        expect(
          mockFetch.mock.calls.map(([url, { method }]) => [
            method,
            url.pathname,
          ]),
        ).toEqual([
          ["POST", "/api/v1/tasks/agent-health-probe/trigger"],
          ["GET", "/api/v3/runs/run_probe123"],
          ["GET", "/api/v3/runs/run_probe123"],
        ]);
        expect(onUnavailable).not.toHaveBeenCalled();
        expect(errorBody).not.toHaveBeenCalled();
      },
    );

    it.each([
      ["persistent 404", [http(404)], missing],
      [
        "404 after the run was found",
        [run({ status: "QUEUED" }), http(404)],
        missing,
      ],
      [
        "different failure",
        [http(503)],
        { probe_request_stage_v1: "status", probe_failure_kind_v1: "http_5xx" },
      ],
    ])(
      "reports a %s once without another retry",
      async (_name, reads, failure) => {
        for (const read of [submitted, http(404), ...reads])
          mockFetch.mockImplementationOnce(read);
        const onUnavailable = jest.fn();
        const pending = runProbe(config, onUnavailable);
        await jest.advanceTimersByTimeAsync(10_000);
        expect(await pending).toStrictEqual(unavailable);
        expect(onUnavailable.mock.calls).toStrictEqual([[failure]]);
        expect(mockFetch).toHaveBeenCalledTimes(2 + reads.length);
        expect(errorBody).not.toHaveBeenCalled();
      },
    );
  });

  it.each([
    ["success", () => {}, "healthy"],
    ["terminal failure", () => (status = "FAILED"), "failing"],
    ["mismatched output", () => (output = { nonce: "wrong" }), "unknown"],
    [
      "invalid submission",
      () =>
        mockFetch.mockResolvedValueOnce({ ok: true, json: async () => ({}) }),
      "unknown",
    ],
    [
      "invalid run",
      () => {
        mockFetch.mockImplementationOnce(submitted);
        mockFetch.mockResolvedValueOnce({
          ok: true,
          json: async () => ({ id: "run_probe123", status: "COMPLETED" }),
        });
      },
      "unknown",
    ],
  ])("does not report %s", async (_name, arrange, expected) => {
    arrange();
    const onUnavailable = jest.fn();
    expect((await runProbe(config, onUnavailable)).status).toBe(expected);
    expect(onUnavailable).not.toHaveBeenCalled();
  });

  const hang = (_url: URL, options: { signal: AbortSignal }) =>
    new Promise((_resolve, reject) =>
      options.signal.addEventListener(
        "abort",
        () => reject(new Error("aborted")),
        { once: true },
      ),
    );
  it.each([
    ["queued run", () => (status = "QUEUED")],
    ["dispatch fetch", () => mockFetch.mockImplementationOnce(hang)],
    [
      "dispatch body",
      () =>
        mockFetch.mockImplementationOnce((url, options) =>
          Promise.resolve({ ok: true, json: () => hang(url, options) }),
        ),
    ],
    [
      "status fetch",
      () => {
        mockFetch.mockImplementationOnce(submitted);
        mockFetch.mockImplementationOnce(hang);
      },
    ],
    [
      "wait after a first status 404",
      () => {
        mockFetch.mockImplementationOnce(submitted);
        mockFetch.mockImplementationOnce(
          () =>
            new Promise((resolve) =>
              setTimeout(() => resolve(http(404)()), 39_000),
            ),
        );
      },
    ],
    [
      "reread after a first status 404",
      () => {
        mockFetch.mockImplementationOnce(submitted);
        mockFetch.mockImplementationOnce(http(404));
        mockFetch.mockImplementationOnce(hang);
      },
    ],
  ])("does not report a timed-out %s", async (_name, arrange) => {
    arrange();
    const onUnavailable = jest.fn();
    const pending = runProbe(config, onUnavailable);
    await jest.advanceTimersByTimeAsync(40_000);
    expect(await pending).toMatchObject({ error: "trigger_probe_timeout" });
    expect(onUnavailable).not.toHaveBeenCalled();
  });
});
