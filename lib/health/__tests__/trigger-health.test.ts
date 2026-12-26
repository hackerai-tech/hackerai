import {
  MAX_PROBE_AGE_MS,
  REPORT_REFRESH_MIN_AGE_MS,
  readTriggerHealth,
  refreshTriggerHealth,
} from "../trigger-health";
import { getTriggerHealthConfig, healthCacheKey } from "../config";
import { getReport } from "../trigger-report";
import { runProbe } from "../trigger-probe";

jest.mock("node:timers/promises", () => ({
  ...jest.requireActual("node:timers/promises"),
  setTimeout: jest.fn().mockResolvedValue(undefined),
}));
const mockGet = jest.fn();
const mockSet = jest.fn();
const mockEval = jest.fn();
jest.mock("@upstash/redis", () => ({
  Redis: jest
    .fn()
    .mockImplementation(() => ({ get: mockGet, set: mockSet, eval: mockEval })),
}));
jest.mock("../trigger-report", () => ({
  ...jest.requireActual("../trigger-report"),
  getReport: jest.fn(),
}));
jest.mock("../trigger-probe", () => ({ runProbe: jest.fn() }));
const reportFetch = jest.mocked(getReport);
const probeFetch = jest.mocked(runProbe);
const NOW = new Date("2026-09-14T12:00:00Z");
const env = process.env;
const snapshot = () => ({
  probe: { status: "healthy", checkedAt: NOW.toISOString() },
  report: { status: "healthy", generatedAt: NOW.toISOString() },
  reportAttemptAt: NOW.toISOString(),
});
beforeEach(() => {
  jest.useFakeTimers({ now: NOW });
  jest.clearAllMocks();
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  process.env = {
    ...env,
    TRIGGER_SECRET_KEY: "test-trigger-key",
    UPSTASH_REDIS_REST_URL: "https://redis.test",
    UPSTASH_REDIS_REST_TOKEN: "test-redis-key",
  };
  mockGet.mockResolvedValue(null);
  mockSet.mockResolvedValue("OK");
  mockEval.mockResolvedValue(1);
  reportFetch.mockResolvedValue({
    status: "healthy",
    generatedAt: NOW.toISOString(),
  });
  probeFetch.mockResolvedValue({
    status: "healthy",
    checkedAt: NOW.toISOString(),
  });
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  process.env = env;
});
const published = () => JSON.parse(mockEval.mock.calls[0][2][1]);

it("stores independent probe evidence even when report fetch times out", async () => {
  reportFetch.mockResolvedValue({
    status: "unknown",
    error: "trigger_report_timeout",
  });
  expect(await refreshTriggerHealth()).toEqual({ ok: true });
  expect(published()).toMatchObject({
    probe: { status: "healthy" },
    report: { status: "unknown" },
  });
});
it("coalesces collectors across instances and never triggers work from public reads", async () => {
  mockSet.mockResolvedValueOnce("OK").mockResolvedValueOnce(null);
  const results = await Promise.all([
    refreshTriggerHealth(),
    refreshTriggerHealth(),
  ]);
  expect(results).toContainEqual({ ok: true, skipped: true });
  expect(probeFetch).toHaveBeenCalledTimes(1);
  expect(reportFetch).toHaveBeenCalledTimes(1);
  mockGet.mockResolvedValue(snapshot());
  await Promise.all([readTriggerHealth(), readTriggerHealth()]);
  expect(probeFetch).toHaveBeenCalledTimes(1);
  expect(reportFetch).toHaveBeenCalledTimes(1);
});
it("preserves the original report timestamp for short reporting failures", async () => {
  const previous = snapshot();
  previous.report.generatedAt = new Date(NOW.getTime() - 180_000).toISOString();
  mockGet.mockResolvedValue(previous);
  reportFetch.mockResolvedValue({
    status: "unknown",
    error: "trigger_report_timeout",
  });
  await refreshTriggerHealth();
  expect(published()).toMatchObject({
    report: previous.report,
    reportRefreshError: "trigger_report_timeout",
  });
});
it("skips re-fetching the 1h report while a cached healthy report is still fresh", async () => {
  const previous = snapshot();
  const reportGeneratedAt = new Date(
    NOW.getTime() - REPORT_REFRESH_MIN_AGE_MS + 1,
  ).toISOString();
  const previousAttemptAt = new Date(NOW.getTime() - 100_000).toISOString();
  previous.report.generatedAt = reportGeneratedAt;
  previous.reportAttemptAt = previousAttemptAt;
  mockGet.mockResolvedValue(previous);

  expect(await refreshTriggerHealth()).toEqual({ ok: true });
  expect(probeFetch).toHaveBeenCalledTimes(1);
  expect(reportFetch).not.toHaveBeenCalled();
  expect(published()).toEqual({
    probe: { status: "healthy", checkedAt: NOW.toISOString() },
    report: previous.report,
    reportAttemptAt: previousAttemptAt,
  });
});
it.each([
  {
    name: "past the refresh threshold",
    mutate: (prev: ReturnType<typeof snapshot>) => {
      prev.report.generatedAt = new Date(
        NOW.getTime() - REPORT_REFRESH_MIN_AGE_MS,
      ).toISOString();
    },
  },
  {
    name: "degraded",
    mutate: (prev: ReturnType<typeof snapshot>) => {
      prev.report.status = "degraded";
    },
  },
  {
    name: "failing",
    mutate: (prev: ReturnType<typeof snapshot>) => {
      prev.report.status = "failing";
    },
  },
  {
    name: "unknown",
    mutate: (prev: ReturnType<typeof snapshot>) => {
      prev.report.status = "unknown";
    },
  },
  {
    name: "carrying a prior refresh error",
    mutate: (prev: ReturnType<typeof snapshot>) => {
      Object.assign(prev, { reportRefreshError: "trigger_report_timeout" });
    },
  },
])(
  "refreshes the 1h report when the cached report is $name",
  async ({ mutate }) => {
    const previous = snapshot();
    mutate(previous);
    mockGet.mockResolvedValue(previous);
    await refreshTriggerHealth();
    expect(reportFetch).toHaveBeenCalledTimes(1);
  },
);
it.each(["failing", "unknown"] as const)(
  "immediately replaces old healthy reports with explicit %s evidence",
  async (status) => {
    const previous = snapshot();
    previous.report.generatedAt = new Date(
      NOW.getTime() - 180_000,
    ).toISOString();
    mockGet.mockResolvedValue(previous);
    reportFetch.mockResolvedValue({ status, generatedAt: NOW.toISOString() });
    await refreshTriggerHealth();
    expect(published().report.status).toBe(status);
  },
);
it("does not retain a report after credentials are denied", async () => {
  const previous = snapshot();
  previous.report.generatedAt = new Date(NOW.getTime() - 180_000).toISOString();
  mockGet.mockResolvedValue(previous);
  reportFetch.mockResolvedValue({
    status: "unknown",
    error: "trigger_report_unavailable",
    sourceStatus: 403,
  });
  await refreshTriggerHealth();
  expect(published().report.status).toBe("unknown");
});
it("does not extend report evidence beyond five minutes", async () => {
  const previous = snapshot();
  previous.report.generatedAt = new Date(NOW.getTime() - 300_001).toISOString();
  mockGet.mockResolvedValue(previous);
  reportFetch.mockResolvedValue({
    status: "unknown",
    error: "trigger_report_timeout",
  });
  await refreshTriggerHealth();
  expect(published().report.status).toBe("unknown");
});
it("keeps a healthy probe fresh through cron jitter and a slow next probe (185s)", async () => {
  const previous = snapshot();
  previous.probe.checkedAt = new Date(NOW.getTime() - 185_000).toISOString();
  mockGet.mockResolvedValue(previous);
  expect((await readTriggerHealth()).probe).toEqual(previous.probe);
});
it.each([-(MAX_PROBE_AGE_MS + 1), 30_001])(
  "expires old or future probe timestamps on every read (%i)",
  async (offset) => {
    const previous = snapshot();
    previous.probe.checkedAt = new Date(NOW.getTime() + offset).toISOString();
    mockGet.mockResolvedValue(previous);
    expect((await readTriggerHealth()).probe).toMatchObject({
      status: "unknown",
      error: "health_data_stale",
      checkedAt: previous.probe.checkedAt,
    });
  },
);
it("expires reports independently of a fresh probe", async () => {
  const previous = snapshot();
  previous.report.generatedAt = new Date(NOW.getTime() - 300_001).toISOString();
  mockGet.mockResolvedValue(previous);
  expect(await readTriggerHealth()).toMatchObject({
    probe: { status: "healthy" },
    report: { status: "unknown", error: "trigger_report_stale" },
  });
});
it("never reports healthy when missing, invalid, or unavailable storage is read", async () => {
  for (const value of [null, {}, { probe: { status: "healthy" } }]) {
    mockGet.mockResolvedValue(value);
    expect((await readTriggerHealth()).probe.status).toBe("unknown");
  }
  mockGet.mockRejectedValue(new Error("must-not-leak"));
  expect(await readTriggerHealth()).toMatchObject({
    probe: { status: "unknown", error: "health_store_unavailable" },
  });
});
it.each([
  "TRIGGER_SECRET_KEY",
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
])("does not collect without %s", async (name) => {
  delete process.env[name];
  delete process.env.TRIGGER_ACCESS_TOKEN;
  expect(await refreshTriggerHealth()).toMatchObject({
    ok: false,
    error: "health_monitor_not_configured",
  });
  expect((await readTriggerHealth()).probe.status).toBe("unknown");
  expect(probeFetch).not.toHaveBeenCalled();
});
it("rejects a stale writer whose lease expired", async () => {
  mockEval.mockResolvedValue(0);
  expect(await refreshTriggerHealth()).toEqual({
    ok: false,
    error: "health_collection_lease_expired",
  });
});
it("recovers with new evidence after a failed probe", async () => {
  const previous = snapshot();
  previous.probe.status = "unknown";
  mockGet.mockResolvedValue(previous);
  await refreshTriggerHealth();
  mockGet.mockResolvedValue(published());
  expect((await readTriggerHealth()).probe.status).toBe("healthy");
});
it.each([
  "TRIGGER_SECRET_KEY",
  "TRIGGER_API_URL",
  "TRIGGER_PREVIEW_BRANCH",
  "VERCEL_ENV",
  "VERCEL_PROJECT_ID",
])("isolates storage when %s changes", (name) => {
  const before = healthCacheKey(getTriggerHealthConfig()!);
  process.env[name] = "another-target";
  expect(healthCacheKey(getTriggerHealthConfig()!)).not.toBe(before);
  expect(before).not.toContain("test-trigger-key");
});

it.each([
  { cached: true, status: 502 },
  { cached: false, status: 502 },
  { cached: true, status: 404 },
  { cached: false, status: 404 },
])(
  "logs HTTP $status probe details only on the collector (cached report $cached)",
  async ({ cached, status }) => {
    const { runProbe: realProbe } =
      jest.requireActual<typeof import("../trigger-probe")>("../trigger-probe");
    probeFetch.mockImplementationOnce(realProbe);
    if (cached) mockGet.mockResolvedValueOnce(snapshot());
    const originalFetch = global.fetch;
    const fetch = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({ id: "run_PRIVATE" }),
      })
      .mockResolvedValue({ ok: false, status, statusText: "PRIVATE" });
    global.fetch = fetch;
    try {
      expect(await refreshTriggerHealth()).toEqual({ ok: true });
      expect(fetch).toHaveBeenCalledTimes(status === 404 ? 3 : 2);
      expect(console.info).toHaveBeenCalledTimes(1);
      expect(JSON.parse(jest.mocked(console.info).mock.calls[0][0])).toEqual({
        event: "trigger_health_collected",
        probe_status: "unknown",
        probe_error: "trigger_probe_unavailable",
        probe_request_stage_v1: "status",
        probe_failure_kind_v1: status === 404 ? "http_4xx" : "http_5xx",
        ...(status === 404 && {
          probe_first_status_404_v1: true,
          probe_status_poll_v1: "later",
          probe_status_4xx_v1: "not_found",
        }),
        report_status: "healthy",
        report_reused: cached,
        published: true,
      });
      const expected = {
        ...snapshot(),
        probe: {
          status: "unknown",
          checkedAt: NOW.toISOString(),
          error: "trigger_probe_unavailable",
        },
      };
      expect(published()).toEqual(expected);
      mockGet.mockResolvedValueOnce(published());
      expect(await readTriggerHealth()).toEqual(expected);
    } finally {
      global.fetch = originalFetch;
    }
  },
);

it("keeps a recovered first status 404 in collector diagnostics only", async () => {
  const { runProbe: realProbe } =
    jest.requireActual<typeof import("../trigger-probe")>("../trigger-probe");
  probeFetch.mockImplementationOnce(realProbe);
  const originalFetch = global.fetch;
  const id = "run_PRIVATE";
  let nonce: string;
  global.fetch = jest
    .fn()
    .mockImplementationOnce(async (_url, options) => {
      nonce = JSON.parse(options.body).payload.nonce;
      return { ok: true, json: async () => ({ id }) };
    })
    .mockResolvedValueOnce({ ok: false, status: 404 })
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        id,
        taskIdentifier: "agent-health-probe",
        status: "COMPLETED",
        output: { nonce },
      }),
    });
  try {
    expect(await refreshTriggerHealth()).toEqual({ ok: true });
    expect(JSON.parse(jest.mocked(console.info).mock.calls[0][0])).toEqual({
      event: "trigger_health_collected",
      probe_status: "healthy",
      probe_first_status_404_v1: true,
      report_status: "healthy",
      report_reused: false,
      published: true,
    });
    expect(published()).toEqual(snapshot());
  } finally {
    global.fetch = originalFetch;
  }
});

describe("unhealthy report dimension diagnostics", () => {
  const minutesAgo = (minutes: number) =>
    new Date(NOW.getTime() - minutes * 60_000).toISOString();
  const collectedLog = () => {
    const rows = jest
      .mocked(console.info)
      .mock.calls.map(([row]) => JSON.parse(row))
      .filter((row) => row.event === "trigger_health_collected");
    expect(rows).toHaveLength(1);
    return rows[0];
  };
  const baseLog = {
    event: "trigger_health_collected",
    probe_status: "healthy",
    report_reused: false,
    published: true,
  };
  const priorDimensions = {
    flow: "healthy",
    execution: "unknown",
    liveness: "degraded",
  } as const;
  const timeout = {
    status: "unknown",
    error: "trigger_report_timeout",
  } as const;

  it.each([
    {
      status: "failing",
      severities: { flow: "warn", execution: "crit", liveness: "ok" },
      logged: { flow: "degraded", execution: "failing", liveness: "healthy" },
    },
    {
      status: "degraded",
      severities: { flow: "ok", execution: "ok", liveness: "warn" },
      logged: { flow: "healthy", execution: "healthy", liveness: "degraded" },
    },
  ])(
    "logs only closed statuses from a newly fetched $status report",
    async ({ status, severities, logged }) => {
      const { getReport: realReport } =
        jest.requireActual<typeof import("../trigger-report")>(
          "../trigger-report",
        );
      reportFetch.mockImplementationOnce(realReport);
      // Unhealthy prior evidence must not be mistaken for the new report's.
      mockGet.mockResolvedValue({
        ...snapshot(),
        report: {
          status: "failing",
          generatedAt: minutesAgo(2),
          dimensions: priorDimensions,
        },
      });
      const originalFetch = global.fetch;
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          title: "health",
          generatedAt: NOW.toISOString(),
          windowMinutes: 60,
          summary: { severity: "warn", headline: "PRIVATE" },
          findings: Object.entries(severities).map(([type, severity]) => ({
            type,
            severity,
            reason: "PRIVATE",
            attribution: { runId: "run_PRIVATE" },
          })),
          facts: { trustworthy: true, project: "PRIVATE" },
          links: ["https://PRIVATE.test"],
        }),
      });
      try {
        expect(await refreshTriggerHealth()).toEqual({ ok: true });
      } finally {
        global.fetch = originalFetch;
      }
      expect(collectedLog()).toEqual({
        ...baseLog,
        report_status: status,
        report_flow_status_v1: logged.flow,
        report_execution_status_v1: logged.execution,
        report_liveness_status_v1: logged.liveness,
      });
      expect(published()).toEqual({
        ...snapshot(),
        report: {
          status,
          generatedAt: NOW.toISOString(),
          dimensions: logged,
        },
      });
    },
  );

  it("marks retained prior dimensions with the refresh error", async () => {
    const report = {
      status: "degraded",
      generatedAt: minutesAgo(3),
      dimensions: priorDimensions,
    };
    mockGet.mockResolvedValue({ ...snapshot(), report });
    reportFetch.mockResolvedValue(timeout);
    expect(await refreshTriggerHealth()).toEqual({ ok: true });
    expect(collectedLog()).toEqual({
      ...baseLog,
      report_status: "degraded",
      report_flow_status_v1: "healthy",
      report_execution_status_v1: "unknown",
      report_liveness_status_v1: "degraded",
      report_error: "trigger_report_timeout",
    });
    expect(published()).toEqual({
      ...snapshot(),
      report,
      reportRefreshError: "trigger_report_timeout",
    });
  });

  it.each([
    {
      name: "a reused healthy report",
      prior: { status: "healthy", generatedAt: NOW.toISOString() },
      fetched: timeout,
      logged: { report_status: "healthy", report_reused: true },
    },
    {
      name: "an expired failing report",
      prior: { status: "failing", generatedAt: minutesAgo(6) },
      fetched: timeout,
      logged: {
        report_status: "unknown",
        report_error: "trigger_report_timeout",
      },
    },
    {
      name: "a new untrustworthy report",
      prior: { status: "failing", generatedAt: minutesAgo(2) },
      fetched: {
        status: "unknown",
        generatedAt: NOW.toISOString(),
        dimensions: priorDimensions,
      } as const,
      logged: { report_status: "unknown" },
    },
  ])("omits dimensions for $name", async ({ prior, fetched, logged }) => {
    mockGet.mockResolvedValue({
      ...snapshot(),
      report: { ...prior, dimensions: priorDimensions },
    });
    reportFetch.mockResolvedValue(fetched);
    await refreshTriggerHealth();
    expect(collectedLog()).toEqual({ ...baseLog, ...logged });
  });

  it.each([
    { name: "missing", dimensions: undefined, logged: {} },
    {
      name: "partly malformed",
      dimensions: {
        flow: "PRIVATE",
        execution: { status: "failing", reason: "PRIVATE" },
        liveness: "failing",
        PRIVATE: "failing",
      },
      logged: { report_liveness_status_v1: "failing" },
    },
  ])("does not guess $name dimensions", async ({ dimensions, logged }) => {
    reportFetch.mockResolvedValue({
      status: "failing",
      generatedAt: NOW.toISOString(),
      dimensions: dimensions as Awaited<
        ReturnType<typeof getReport>
      >["dimensions"],
    });
    expect(await refreshTriggerHealth()).toEqual({ ok: true });
    expect(collectedLog()).toEqual({
      ...baseLog,
      report_status: "failing",
      ...logged,
    });
  });
});
