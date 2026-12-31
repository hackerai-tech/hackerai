import {
  CLOUD_HEALTH_RECOVERY_WINDOW_MS,
  CLOUD_HEALTH_STALE_SAMPLE_MS,
  CLOUD_HEALTH_TEMP_STORAGE_STALE_MS,
  CLOUD_HEALTH_THRESHOLDS,
  cloudHealthAgentPrompt,
  createUnavailableTempStorageSnapshot,
  evaluateCloudHealthMetricsAndWarnings,
  formatBytes,
  formatUptime,
  formatUsage,
  hasResourceRecovered,
  sanitizeProcessDisplayName,
  toUsageBucket,
  type CloudHealthSample,
  type TempStorageSnapshot,
} from "../cloud-health";
import {
  buildProcessInventoryView,
  cloudWorkspaceTempStorageStateKey,
  hydrateTempStorageSnapshot,
  parseSandboxHealthGuestProbe,
  readWorkspaceHealthCompanionState,
  recordBackgroundProcessesSnapshot,
} from "../cloud-health-telemetry";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { createCloudHealthExperimentTracker } from "@/lib/analytics/sandbox-resource-pressure";
import { phLogger } from "@/lib/posthog/server";

jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: jest.fn(), flush: jest.fn(async () => {}) },
}));

jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: jest.fn(),
}));

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

function makeSample(
  timestampMs: number,
  overrides: Partial<CloudHealthSample> = {},
): CloudHealthSample {
  return {
    timestampMs,
    cpuUsedPct: 18,
    cpuCount: 4,
    memUsedBytes: 1 * GIB,
    memTotalBytes: 4 * GIB,
    diskUsedBytes: 4 * GIB,
    diskTotalBytes: 20 * GIB,
    ...overrides,
  };
}

describe("Cloud sandbox health thresholds, warnings, recovery, and sanitization (HAC-362)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  const memorySamples = (nowMs: number, ...usedPcts: number[]) =>
    usedPcts.map((pct, index) =>
      makeSample(nowMs - (usedPcts.length - index) * 5_000, {
        memUsedBytes: (pct / 100) * 4 * GIB,
      }),
    );
  const evaluateSamples = (nowMs: number, samples: CloudHealthSample[]) =>
    evaluateCloudHealthMetricsAndWarnings({
      state: "running",
      samples,
      tempStorage: createUnavailableTempStorageSnapshot(),
      nowMs,
    });

  test("warns on sustained memory pressure, not on brief spikes", () => {
    const nowMs = Date.parse("2026-12-30T15:00:00.000Z");
    expect(
      evaluateSamples(nowMs, memorySamples(nowMs, 40, 50, 97)).warnings,
    ).toHaveLength(0);
    expect(
      evaluateSamples(nowMs, memorySamples(nowMs, 86, 89, 95)).warnings,
    ).toEqual([
      expect.objectContaining({ resource: "memory", severity: "warning" }),
    ]);
    expect(
      evaluateSamples(nowMs, memorySamples(nowMs, 93, 95, 96)).warnings,
    ).toEqual([
      expect.objectContaining({ resource: "memory", severity: "critical" }),
    ]);

    const recovered = evaluateSamples(nowMs, memorySamples(nowMs, 95, 60, 45));
    expect(recovered.warnings).toHaveLength(0);
    expect(
      hasResourceRecovered(
        "memory",
        recovered.metrics,
        createUnavailableTempStorageSnapshot(),
      ),
    ).toBe(true);
  });

  test("a busy CPU never warns or uses up the task's one pressure episode", () => {
    const nowMs = Date.parse("2026-12-30T15:00:00.000Z");
    const tracker = createCloudHealthExperimentTracker({
      userId: "user-scan",
      taskId: "run_scan",
      flagDecision: true,
      subscription: "pro",
    });
    const tempStorage = createUnavailableTempStorageSnapshot();
    const busy = [15_000, 10_000, 5_000].map((ageMs) =>
      makeSample(nowMs - ageMs, { cpuUsedPct: 100 }),
    );
    expect(evaluateSamples(nowMs, busy).warnings).toHaveLength(0);
    tracker.observeSamples(busy, { nowMs, tempStorage });

    const laterMs = nowMs + 60_000;
    tracker.observeSamples(memorySamples(laterMs, 95, 95, 95), {
      nowMs: laterMs,
      tempStorage,
    });
    expect(
      (phLogger.event as jest.Mock).mock.calls
        .filter(([name]) => name.endsWith("pressure_episode_started"))
        .map(([, properties]) => properties.primary_resource),
    ).toEqual(["memory"]);
  });

  test("describes a small mount by the space left when its percentage looks fine", () => {
    const nowMs = Date.parse("2026-12-30T15:00:00.000Z");
    const { warnings } = evaluateSamples(nowMs, [
      makeSample(nowMs - 5_000, {
        diskUsedBytes: 3.2 * GIB,
        diskTotalBytes: 4 * GIB,
      }),
    ]);
    expect(warnings).toEqual([
      expect.objectContaining({
        resource: "disk",
        title: "Disk has 819 MB left",
      }),
    ]);
  });

  test("warns specifically on high tmpfs /dev/shm or /tmp usage even when root disk has ample free space (HAC-292)", () => {
    const nowMs = Date.parse("2026-12-30T15:00:00.000Z");
    const tempStorage: TempStorageSnapshot = {
      status: "available",
      observedAtMs: nowMs - 5_000,
      ageMs: 5_000,
      tmp: {
        mount: "/tmp",
        fstype: "disk",
        sizeBytes: 20 * GIB,
        usedBytes: 4 * GIB,
        availableBytes: 16 * GIB,
        usedPct: 20,
      },
      shm: {
        mount: "/dev/shm",
        fstype: "tmpfs",
        sizeBytes: 256 * MIB,
        usedBytes: 230 * MIB,
        availableBytes: 26 * MIB,
        usedPct: 89.8,
      },
    };

    const result = evaluateCloudHealthMetricsAndWarnings({
      state: "running",
      samples: [
        makeSample(nowMs - 10_000, {
          diskUsedBytes: 2 * GIB,
          diskTotalBytes: 20 * GIB,
        }),
        makeSample(nowMs - 5_000, {
          diskUsedBytes: 2 * GIB,
          diskTotalBytes: 20 * GIB,
        }),
      ],
      tempStorage,
      nowMs,
    });

    expect(result.warnings.map((w) => w.resource)).toEqual(["temp_storage"]);
    expect(result.warnings[0].severity).toBe("critical");
    expect(result.warnings[0].affectedMount).toBe("/dev/shm");
    expect(cloudHealthAgentPrompt(result.warnings[0])).toContain("/dev/shm");

    // When /dev/shm is freed, recovery returns true.
    const clearedTemp: TempStorageSnapshot = {
      ...tempStorage,
      shm: {
        ...tempStorage.shm,
        usedBytes: 40 * MIB,
        availableBytes: 216 * MIB,
        usedPct: 15.6,
      },
    };
    expect(
      hasResourceRecovered(
        "temp_storage",
        result.metrics,
        clearedTemp,
        "/dev/shm",
      ),
    ).toBe(true);

    // Unknown /dev/shm mount while /tmp is disk-backed must NOT report recovery.
    const unknownShmTemp: TempStorageSnapshot = {
      ...tempStorage,
      shm: {
        mount: "/dev/shm",
        fstype: "unknown",
        sizeBytes: null,
        usedBytes: null,
        availableBytes: null,
        usedPct: null,
      },
    };
    expect(
      hasResourceRecovered(
        "temp_storage",
        result.metrics,
        unknownShmTemp,
        "/dev/shm",
      ),
    ).toBe(false);
    expect(
      hasResourceRecovered("temp_storage", result.metrics, unknownShmTemp),
    ).toBe(false);
  });

  test("enforces 90-second freshness limit on hydrated temp-storage readings", async () => {
    expect(CLOUD_HEALTH_TEMP_STORAGE_STALE_MS).toBe(90_000);
    const kv = new Map<string, string>();
    (createRedisClient as jest.Mock).mockReturnValue({
      get: jest.fn(async (key: string) => {
        const raw = kv.get(key);
        return raw ? JSON.parse(raw) : null;
      }),
      hgetall: jest.fn(async () => null),
    });

    const observedAtMs = Date.parse("2026-12-30T15:00:00.000Z");
    kv.set(
      cloudWorkspaceTempStorageStateKey("sbx-stale-mount"),
      JSON.stringify({
        observedAtMs,
        tmp: {
          fstype: "disk",
          sizeKb: 20 * 1024 * 1024,
          usedKb: 2 * 1024 * 1024,
        },
        shm: {
          fstype: "tmpfs",
          sizeKb: 256 * 1024,
          usedKb: 240 * 1024,
        },
      }),
    );

    const nowMs = observedAtMs + 120_000;
    const companion = await readWorkspaceHealthCompanionState(
      "sbx-stale-mount",
      nowMs,
    );
    expect(companion.tempStorage.status).toBe("stale");

    const evaluated = evaluateCloudHealthMetricsAndWarnings({
      state: "running",
      samples: [makeSample(nowMs - 5_000)],
      tempStorage: companion.tempStorage,
      nowMs,
    });
    expect(evaluated.warnings).toHaveLength(0);
  });

  test("marks old samples as stale and omits warnings for stale or paused workspaces", () => {
    const nowMs = Date.parse("2026-12-30T15:00:00.000Z");
    const staleTimestamp = nowMs - CLOUD_HEALTH_STALE_SAMPLE_MS - 10_000;

    const staleEval = evaluateCloudHealthMetricsAndWarnings({
      state: "running",
      samples: [
        makeSample(staleTimestamp - 10_000, { memUsedBytes: 3.96 * GIB }),
        makeSample(staleTimestamp - 5_000, { memUsedBytes: 3.96 * GIB }),
        makeSample(staleTimestamp, { memUsedBytes: 3.96 * GIB }),
      ],
      tempStorage: createUnavailableTempStorageSnapshot(),
      nowMs,
    });
    expect(staleEval.metrics.stale).toBe(true);
    expect(staleEval.warnings).toHaveLength(0);

    const pausedEval = evaluateCloudHealthMetricsAndWarnings({
      state: "paused",
      samples: [
        makeSample(nowMs - 10_000, { memUsedBytes: 3.96 * GIB }),
        makeSample(nowMs - 5_000, { memUsedBytes: 3.96 * GIB }),
      ],
      tempStorage: createUnavailableTempStorageSnapshot(),
      nowMs,
    });
    expect(pausedEval.warnings).toHaveLength(0);
  });

  test("sanitizes process names to strip paths, arguments, and secret-looking tokens", () => {
    expect(
      sanitizeProcessDisplayName("/usr/bin/python3 --token=sk-live-secret"),
    ).toBe("python3");
    expect(
      sanitizeProcessDisplayName("node /home/user/app.js API_KEY=xyz"),
    ).toBe("node");
    expect(
      sanitizeProcessDisplayName("PASSWORD='secret phrase' python3 task.py"),
    ).toBe("python3");
    expect(
      sanitizeProcessDisplayName(
        'API_KEY="quoted value with spaces" /usr/bin/node worker.js',
      ),
    ).toBe("node");
    expect(
      sanitizeProcessDisplayName("PASSWORD='unclosed secret python3 task.py"),
    ).toBe("process");
    expect(
      sanitizeProcessDisplayName(
        "env -S 'curl --user demo-secret example.invalid'",
      ),
    ).toBe("env");
    expect(sanitizeProcessDisplayName("timeout 30 python3 scan.py")).toBe(
      "python3",
    );
    expect(
      sanitizeProcessDisplayName("sudo -p demo-secret python3 app.py"),
    ).toBe("sudo");
    expect(sanitizeProcessDisplayName("   ")).toBe("process");

    const parsed = parseSandboxHealthGuestProbe(
      [
        "MOUNT\t/tmp\tdisk\t20971520\t4194304",
        "MOUNT\t/dev/shm\ttmpfs\t262144\t204800",
        "PROC\t1\tSs\t12000\t0.0\tsystemd",
        "PROC\t421\tR+\t131072\t64.5\t/usr/bin/nmap -sV --script=auth 10.0.0.1",
        "PROC\t422\tS\t65536\t2.1\tpython3",
      ].join("\n"),
      1_700_000_000_000,
    );

    expect(parsed.tempStorage.tmp.fstype).toBe("disk");
    expect(parsed.tempStorage.shm.fstype).toBe("tmpfs");
    expect(parsed.processes.scope).toBe("sandbox_processes");
    // System daemons are filtered; arguments/IPs are stripped.
    expect(parsed.processes.items.map((p) => p.displayName)).toEqual([
      "nmap",
      "python3",
    ]);
    expect(JSON.stringify(parsed.processes)).not.toContain("10.0.0.1");
    expect(JSON.stringify(parsed.processes)).not.toContain("--script");
  });

  test("formats sizes, usage, uptime, and usage buckets", () => {
    expect(formatBytes(410 * MIB)).toBe("410 MB");
    expect(formatBytes(1023.7 * MIB)).toBe("1 GB");
    expect(formatUsage(3.1 * GIB, 4 * GIB)).toEqual({
      used: "3.1",
      total: "4 GB",
    });
    expect(formatUsage(900 * MIB, 4 * GIB)).toEqual({
      used: "900 MB",
      total: "4 GB",
    });
    expect(formatUptime(30_000)).toBe("Just started");
    expect(formatUptime(125 * 60_000)).toBe("On for 2 hr 5 min");
    expect(formatUptime(120 * 60_000)).toBe("On for 2 hr");
    expect(toUsageBucket(null)).toBe("unknown");
    expect(toUsageBucket(87)).toBe("85_89");
    expect(toUsageBucket(96)).toBe("95_plus");
  });

  test("merges newly started background processes without discarding existing running tasks", async () => {
    const kv = new Map<string, string>();
    const fakeRedis = {
      get: jest.fn(async (key: string) => {
        const raw = kv.get(key);
        return raw ? JSON.parse(raw) : null;
      }),
      hgetall: jest.fn(async () => null),
      set: jest.fn(async (key: string, value: string) => {
        kv.set(key, typeof value === "string" ? value : JSON.stringify(value));
        return "OK";
      }),
    };
    (createRedisClient as jest.Mock).mockReturnValue(fakeRedis);

    const t0 = Date.parse("2026-12-30T15:00:00.000Z");
    await recordBackgroundProcessesSnapshot(
      "sbx-bg-merge",
      [
        { id: "bg-1", pid: 101, startedAt: t0, label: "python3 server.py" },
        { id: "bg-2", pid: 102, startedAt: t0, label: "node worker.js" },
      ],
      t0,
    );
    await recordBackgroundProcessesSnapshot(
      "sbx-bg-merge",
      [
        {
          id: "bg-3",
          pid: 103,
          startedAt: t0 + 5_000,
          label: "PASSWORD='top secret' nmap -sV 10.0.0.1",
        },
      ],
      t0 + 5_000,
      { merge: true },
    );

    const state = await readWorkspaceHealthCompanionState(
      "sbx-bg-merge",
      t0 + 10_000,
    );
    expect(state.processSnapshot?.totalCount).toBe(3);
    expect(state.processSnapshot?.items.map((p) => p.pid)).toEqual([
      101, 102, 103,
    ]);
    expect(state.processSnapshot?.items.map((p) => p.displayName)).toEqual([
      "python3",
      "node",
      "nmap",
    ]);

    // Retain per-entry observation age: after 92s (past 90s staleness), entries from t0 drop off and totalCount adjusts.
    const agedState = await readWorkspaceHealthCompanionState(
      "sbx-bg-merge",
      t0 + 92_000,
    );
    expect(agedState.processSnapshot?.items.map((p) => p.pid)).toEqual([103]);
    expect(agedState.processSnapshot?.totalCount).toBe(1);
  });

  test("tracks one qualifying pressure episode symmetrically across treatment and control arms with 30m outcome window", async () => {
    const startMs = Date.parse("2026-12-30T15:00:00.000Z");
    const tracker = createCloudHealthExperimentTracker({
      userId: "user-control-1",
      taskId: "run_abc123",
      flagDecision: false,
      subscription: "pro",
    });

    const highMem = CLOUD_HEALTH_THRESHOLDS.memory.warningPct + 5;
    const samples = [
      makeSample(startMs - 15_000, {
        memUsedBytes: Math.round((highMem / 100) * 4 * GIB),
      }),
      makeSample(startMs - 10_000, {
        memUsedBytes: Math.round((highMem / 100) * 4 * GIB),
      }),
      makeSample(startMs - 5_000, {
        memUsedBytes: Math.round((highMem / 100) * 4 * GIB),
      }),
    ];

    tracker.observeSamples(samples, {
      nowMs: startMs,
      tempStorage: createUnavailableTempStorageSnapshot(),
    });
    // Second episode on the same task must not emit a duplicate qualifying episode.
    tracker.observeSamples(samples, {
      nowMs: startMs + 20_000,
      tempStorage: createUnavailableTempStorageSnapshot(),
    });

    const episodeCalls = (phLogger.event as jest.Mock).mock.calls.filter(
      (c) => c[0] === "cloud_sandbox_health_pressure_episode_started",
    );
    expect(episodeCalls).toHaveLength(1);
    expect(episodeCalls[0][1]).toMatchObject({
      experiment_arm: "control",
      primary_resource: "memory",
    });
    // Never sends raw task IDs or process names.
    expect(JSON.stringify(episodeCalls[0][1])).not.toContain("run_abc123");

    // Recovery below threshold emits once.
    tracker.observeSamples(
      [makeSample(startMs + 60_000, { memUsedBytes: 1 * GIB })],
      {
        nowMs: startMs + 60_000,
        tempStorage: createUnavailableTempStorageSnapshot(),
      },
    );
    const recoveryCalls = (phLogger.event as jest.Mock).mock.calls.filter(
      (c) => c[0] === "cloud_sandbox_health_pressure_recovered",
    );
    expect(recoveryCalls).toHaveLength(1);

    // Completing within 30 minutes sets completed_within_30m_of_pressure = true.
    await tracker.complete("completed", startMs + 5 * 60_000);
    const outcomeCalls = (phLogger.event as jest.Mock).mock.calls.filter(
      (c) => c[0] === "cloud_sandbox_health_task_completed",
    );
    expect(outcomeCalls).toHaveLength(1);
    expect(outcomeCalls[0][1]).toMatchObject({
      experiment_arm: "control",
      had_pressure_episode: true,
      outcome: "completed",
      completed_within_30m_of_pressure: true,
    });

    // Separate task completing after the 30-minute window is counted outside window.
    const lateTracker = createCloudHealthExperimentTracker({
      userId: "user-treat-1",
      taskId: "run_late999",
      flagDecision: true,
      subscription: "pro",
    });
    lateTracker.observeSamples(samples, {
      nowMs: startMs,
      tempStorage: createUnavailableTempStorageSnapshot(),
    });
    await lateTracker.complete(
      "completed",
      startMs + CLOUD_HEALTH_RECOVERY_WINDOW_MS + 60_000,
    );
    const lateOutcome = (phLogger.event as jest.Mock).mock.calls
      .filter((c) => c[0] === "cloud_sandbox_health_task_completed")
      .pop();
    expect(lateOutcome?.[1]).toMatchObject({
      experiment_arm: "treatment",
      had_pressure_episode: true,
      completed_within_30m_of_pressure: false,
    });
  });

  test("preserves observation order across out-of-order companion reads and drains before complete()", async () => {
    const startMs = Date.parse("2026-12-30T15:00:00.000Z");
    const resolvers: Array<() => void> = [];
    (createRedisClient as jest.Mock).mockReturnValue({
      get: jest.fn(async () => null),
      hgetall: jest.fn(
        () =>
          new Promise<null>((resolve) => {
            resolvers.push(() => resolve(null));
          }),
      ),
    });

    const tracker = createCloudHealthExperimentTracker({
      userId: "user-order-1",
      taskId: "run_order_1",
      flagDecision: true,
      subscription: "pro",
    });

    const highMem = CLOUD_HEALTH_THRESHOLDS.memory.warningPct + 6;
    const healthySamples = [
      makeSample(startMs - 15_000, { memUsedBytes: 1 * GIB }),
      makeSample(startMs - 10_000, { memUsedBytes: 1 * GIB }),
      makeSample(startMs - 5_000, { memUsedBytes: 1 * GIB }),
    ];
    const pressuredSamples = [
      makeSample(startMs - 10_000, {
        memUsedBytes: Math.round((highMem / 100) * 4 * GIB),
      }),
      makeSample(startMs - 5_000, {
        memUsedBytes: Math.round((highMem / 100) * 4 * GIB),
      }),
      makeSample(startMs, {
        memUsedBytes: Math.round((highMem / 100) * 4 * GIB),
      }),
    ];

    // Submit older healthy window first, then newer pressured window.
    tracker.observeSamples(healthySamples, {
      nowMs: startMs - 5_000,
      sandboxId: "sbx-order-1",
    });
    tracker.observeSamples(pressuredSamples, {
      nowMs: startMs,
      sandboxId: "sbx-order-1",
    });

    // Start completion while both deferred companion reads are still pending.
    const completePromise = tracker.complete("completed", startMs + 5_000);

    // Resolve the NEWER pressured read BEFORE the OLDER healthy read.
    expect(resolvers).toHaveLength(2);
    resolvers[1]();
    await Promise.resolve();
    resolvers[0]();

    await completePromise;

    const episodeCalls = (phLogger.event as jest.Mock).mock.calls.filter(
      (c) => c[0] === "cloud_sandbox_health_pressure_episode_started",
    );
    const recoveryCalls = (phLogger.event as jest.Mock).mock.calls.filter(
      (c) => c[0] === "cloud_sandbox_health_pressure_recovered",
    );
    const outcomeCalls = (phLogger.event as jest.Mock).mock.calls.filter(
      (c) => c[0] === "cloud_sandbox_health_task_completed",
    );

    expect(episodeCalls).toHaveLength(1);
    // Older healthy window must NOT clear newer pressure as a false recovery.
    expect(recoveryCalls).toHaveLength(0);
    expect(outcomeCalls).toHaveLength(1);
    expect(outcomeCalls[0][1]).toMatchObject({
      had_pressure_episode: true,
      outcome: "completed",
    });
  });

  test("excludes unbracketed Linux kernel threads (ppid=2 or vsz=0) and marks 2-minute-old process snapshots stale", () => {
    const nowMs = Date.parse("2026-12-30T15:00:00.000Z");
    const stdout = [
      "MOUNT\t/tmp\ttmpfs\t2097152\t2048",
      "MOUNT\t/dev/shm\ttmpfs\t2097152\t1761608",
      // Kernel threads reported without brackets by `ps -o comm=` (ppid=2, vsz=0)
      "PROC\t2\t0\t0\tS\t0\t0.0\tkthreadd",
      "PROC\t14\t2\t0\tI\t0\t0.0\tkworker/u8:2",
      "PROC\t19\t2\t0\tI\t0\t0.0\trcu_preempt",
      "PROC\t45\t2\t0\tS\t0\t0.0\tcpuhp/0",
      "PROC\t88\t2\t0\tS\t0\t0.0\tjbd2/vda-8",
      // System daemons
      "PROC\t318\t1\t15200\tSs\t10240\t0.0\tsystemd-network",
      "PROC\t364\t1\t12400\tSs\t5800\t0.0\tchronyd",
      // Real user-space sandbox processes
      "PROC\t91262\t1\t180000\tR\t40960\t35.4\tpython3",
      "PROC\t93749\t91262\t12000\tS\t3500\t1.2\tnmap",
    ].join("\n");

    const parsed = parseSandboxHealthGuestProbe(stdout, nowMs);
    expect(parsed.processes.totalCount).toBe(2);
    expect(parsed.processes.items.map((p) => p.displayName)).toEqual([
      "python3",
      "nmap",
    ]);

    // 2 minutes later (120s > 90s), process snapshot is marked stale rather than fresh.
    const agedView = buildProcessInventoryView({
      sandboxState: "running",
      processSnapshot: parsed.processes,
      activeAgentRunCount: 0,
      activeSubagentCount: 0,
      nowMs: nowMs + 120_000,
    });
    expect(agedView.stale).toBe(true);
  });

  test("records temp_storage pressure in experiment analytics via observeTempStorage without waiting for E2B metrics", async () => {
    const startMs = Date.parse("2026-12-30T15:00:00.000Z");
    const tracker = createCloudHealthExperimentTracker({
      userId: "user-shm-1",
      taskId: "run_shm_50s",
      flagDecision: true,
      subscription: "ultra",
    });

    const tempStorage = hydrateTempStorageSnapshot(
      {
        observedAtMs: startMs,
        tmp: { fstype: "tmpfs", sizeKb: 2_000_000, usedKb: 10_000 },
        shm: { fstype: "tmpfs", sizeKb: 2_000_000, usedKb: 1_700_000 }, // 85%
      },
      startMs,
    );

    tracker.observeTempStorage(tempStorage, startMs);
    await tracker.complete("completed", startMs + 50_000);

    const episodeCalls = (phLogger.event as jest.Mock).mock.calls.filter(
      (c) => c[0] === "cloud_sandbox_health_pressure_episode_started",
    );
    expect(episodeCalls).toHaveLength(1);
    expect(episodeCalls[0][1]).toMatchObject({
      primary_resource: "temp_storage",
      severity: "warning",
    });

    const outcomeCalls = (phLogger.event as jest.Mock).mock.calls.filter(
      (c) => c[0] === "cloud_sandbox_health_task_completed",
    );
    expect(outcomeCalls).toHaveLength(1);
    expect(outcomeCalls[0][1]).toMatchObject({
      had_pressure_episode: true,
      primary_pressure_resource: "temp_storage",
      outcome: "completed",
    });

    // Neither may offer a bigger workspace: a new size adds only memory.
    const { warnings } = evaluateCloudHealthMetricsAndWarnings({
      state: "running",
      samples: [makeSample(startMs, { diskUsedBytes: 18 * GIB })],
      tempStorage,
      nowMs: startMs,
    });
    const diskWarn = warnings.find((w) => w.resource === "disk");
    const tempWarn = warnings.find((w) => w.resource === "temp_storage");
    expect(diskWarn?.action).toBe("ask_agent");
    expect(tempWarn?.action).toBe("ask_agent");

    // Command substitution syntax must never leak words into process displayName.
    expect(
      sanitizeProcessDisplayName(
        "PASSWORD=$(printf 'secretphrase') python3 task.py",
      ),
    ).toBe("process");

    // Grouped shells and command separators strip leading env assignments cleanly.
    expect(
      sanitizeProcessDisplayName("(VAR=example-value python3 worker.py)"),
    ).toBe("python3");
    expect(
      sanitizeProcessDisplayName("(VAR='quoted value' /usr/bin/node app.js) &"),
    ).toBe("node");
    expect(sanitizeProcessDisplayName("VAR=abc;login example-arg")).toBe(
      "login",
    );
    expect(sanitizeProcessDisplayName("{ VAR=1 && python3 script.py; }")).toBe(
      "python3",
    );
    expect(
      sanitizeProcessDisplayName("VAR=abc{example-val} python3 worker.py"),
    ).toBe("python3");
    expect(
      sanitizeProcessDisplayName("/tmp/release=canary/bin/python3 example-arg"),
    ).toBe("python3");
    expect(sanitizeProcessDisplayName("(VAR=only-assignment)")).toBe("process");

    // Older companion temp_storage snapshot must not falsely clear newer live pressure.
    const freshTracker = createCloudHealthExperimentTracker({
      userId: "user-shm-fresh-1",
      taskId: "run_shm_fresh",
      flagDecision: true,
      subscription: "pro",
    });
    const livePressure = hydrateTempStorageSnapshot(
      {
        observedAtMs: startMs + 20_000,
        tmp: { fstype: "tmpfs", sizeKb: 2_000_000, usedKb: 10_000 },
        shm: { fstype: "tmpfs", sizeKb: 2_000_000, usedKb: 1_900_000 }, // 95%
      },
      startMs + 20_000,
    );
    const olderHealthy = hydrateTempStorageSnapshot(
      {
        observedAtMs: startMs,
        tmp: { fstype: "tmpfs", sizeKb: 2_000_000, usedKb: 10_000 },
        shm: { fstype: "tmpfs", sizeKb: 2_000_000, usedKb: 20_000 }, // 1%
      },
      startMs + 20_000,
    );
    freshTracker.observeTempStorage(livePressure, startMs + 20_000);
    freshTracker.observeSamples([makeSample(startMs + 20_000)], {
      nowMs: startMs + 20_000,
      tempStorage: olderHealthy,
    });
    const falseRecoveries = (phLogger.event as jest.Mock).mock.calls.filter(
      (c) =>
        c[0] === "cloud_sandbox_health_pressure_recovered" &&
        c[1]?.userId === "user-shm-fresh-1",
    );
    expect(falseRecoveries).toHaveLength(0);
  });
});
