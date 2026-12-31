jest.mock("@e2b/code-interpreter", () => {
  class MockE2BError extends Error {}
  class MockTimeoutError extends MockE2BError {}
  return {
    AuthenticationError: class AuthenticationError extends MockE2BError {},
    CommandExitError: class CommandExitError extends MockE2BError {},
    InvalidArgumentError: class InvalidArgumentError extends MockE2BError {},
    NotEnoughSpaceError: class NotEnoughSpaceError extends MockE2BError {},
    NotFoundError: class NotFoundError extends MockE2BError {},
    RateLimitError: class RateLimitError extends MockE2BError {},
    SandboxError: class SandboxError extends MockE2BError {},
    SandboxNotRunningError: class SandboxNotRunningError extends MockTimeoutError {},
    SandboxUnreachableError: class SandboxUnreachableError extends MockTimeoutError {},
    TemplateError: class TemplateError extends MockE2BError {},
    TimeoutError: MockTimeoutError,
  };
});

jest.mock("@/lib/posthog/worker", () => ({
  createRetryLogger: () => jest.fn(),
}));

jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: jest.fn() },
}));

import type { AnySandbox } from "@/types";
import { phLogger } from "@/lib/posthog/server";
import {
  createE2BResourcePressureObserver,
  registerCloudHealthTempStorageObserver,
  registerCloudHealthWindowObserver,
} from "@/lib/analytics/sandbox-resource-pressure";
import {
  SANDBOX_METRICS_SAMPLE_INTERVAL_MS,
  SANDBOX_READINESS_CACHE_TTL_MS,
  classifySandboxReadinessFailureReason,
  invalidateSandboxReadiness,
  markSandboxReady,
  observeSandboxResourceFailure,
  waitForSandboxReady,
  withConnectedSandboxHealthMonitoring,
} from "../sandbox-health";

const makeE2BSandbox = () =>
  ({
    isRunning: jest.fn(async () => true),
    getMetrics: jest.fn(async () => [
      {
        cpuUsedPct: 100,
        memUsed: 768,
        memTotal: 1024,
        diskUsed: 250,
        diskTotal: 1000,
      },
    ]),
    commands: {
      run: jest.fn(async () => ({
        stdout: "ready\n",
        stderr: "",
        exitCode: 0,
      })),
    },
  }) as unknown as AnySandbox;

describe("sandbox health resource observations", () => {
  test.each(["health", "failure"] as const)(
    "preserves provider sample age through the %s path into existing telemetry",
    async (path) => {
      const sandbox = makeE2BSandbox();
      const now = Date.now();
      const clock = jest.spyOn(Date, "now").mockReturnValue(now);
      const metrics = await sandbox.getMetrics();
      (sandbox.getMetrics as jest.Mock).mockResolvedValue([
        { ...metrics[0], timestamp: new Date(now - 120_000) },
      ]);
      const observer = createE2BResourcePressureObserver({
        userId: "user-1",
        chatId: "chat-1",
        mode: "agent",
      });

      try {
        if (path === "health") {
          await waitForSandboxReady(sandbox, 1, undefined, observer);
        } else {
          await observeSandboxResourceFailure(
            sandbox,
            observer,
            "terminal_command_timeout",
            "terminal_command_timed_out",
          );
        }
        expect(phLogger.event).toHaveBeenLastCalledWith(
          path === "health"
            ? "e2b_sandbox_resource_pressure_observed"
            : "e2b_sandbox_resource_failure_observed",
          expect.objectContaining({
            metrics_sample_age_available: true,
            metrics_sample_age_ms: 120_000,
          }),
        );
        // One fixture read and one existing health/failure sample, no extra probe.
        expect(sandbox.getMetrics).toHaveBeenCalledTimes(2);
        expect(sandbox.getMetrics).toHaveBeenLastCalledWith({
          start: new Date(now - 5 * 60_000),
          end: new Date(now),
          requestTimeoutMs: 1000,
        });
      } finally {
        clock.mockRestore();
      }
    },
  );

  test.each([
    ["future", (now: number) => new Date(now + 5_000), -5_000],
    ["missing", () => undefined, undefined],
    ["invalid", () => new Date(NaN), undefined],
    ["wrong type", () => "2026-11-08T00:00:00Z", undefined],
  ])(
    "handles %s sample timestamps without reporting false freshness",
    async (_label, timestamp, age) => {
      const sandbox = makeE2BSandbox();
      const now = Date.now();
      const clock = jest.spyOn(Date, "now").mockReturnValue(now);
      const metrics = await sandbox.getMetrics();
      (sandbox.getMetrics as jest.Mock).mockResolvedValue([
        { ...metrics[0], timestamp: timestamp(now) },
      ]);
      const observer = createE2BResourcePressureObserver({
        userId: "user-1",
        chatId: "chat-1",
        mode: "agent",
      });
      try {
        await waitForSandboxReady(sandbox, 1, undefined, observer);
        const properties = (phLogger.event as jest.Mock).mock.calls.at(-1)[1];
        expect(properties.metrics_sample_age_available).toBe(age !== undefined);
        if (age === undefined) {
          expect(properties).not.toHaveProperty("metrics_sample_age_ms");
        } else {
          expect(properties.metrics_sample_age_ms).toBe(age);
        }
      } finally {
        clock.mockRestore();
      }
    },
  );

  test("reports metrics already fetched by the pre-command health check", async () => {
    const sandbox = makeE2BSandbox();
    const onResourceMetrics = jest.fn();

    await waitForSandboxReady(sandbox, 1, undefined, onResourceMetrics);

    expect(onResourceMetrics).toHaveBeenCalledWith({
      kind: "health_sample",
      source: "pre_command_health_check",
      metrics: {
        cpuPct: 100,
        memPct: 75,
        diskPct: 25,
      },
    });
  });

  test("lets the readiness command auto-resume a paused sandbox", async () => {
    const sandbox = makeE2BSandbox();
    (sandbox.isRunning as jest.Mock).mockResolvedValue(false);
    const onResourceMetrics = jest.fn();

    await expect(
      waitForSandboxReady(sandbox, 1, undefined, onResourceMetrics),
    ).resolves.toBeUndefined();

    expect(sandbox.commands.run).toHaveBeenCalledWith("echo ready", {
      timeoutMs: 5000,
      requestTimeoutMs: 5000,
      displayName: "",
    });
    expect(sandbox.getMetrics).toHaveBeenCalledTimes(1);
    expect(onResourceMetrics).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "health_sample" }),
    );
  });

  test("uses the command as authoritative when the status probe fails", async () => {
    const sandbox = makeE2BSandbox();
    (sandbox.isRunning as jest.Mock).mockRejectedValue(
      new Error("temporary status failure"),
    );

    await expect(waitForSandboxReady(sandbox, 1)).resolves.toBeUndefined();

    expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
  });

  test("reports final readiness failures with the latest resource metrics", async () => {
    const sandbox = makeE2BSandbox();
    (sandbox.commands.run as jest.Mock).mockRejectedValue(
      new Error("envd unresponsive"),
    );
    const onResourceMetrics = jest.fn();

    await expect(
      waitForSandboxReady(sandbox, 1, undefined, onResourceMetrics),
    ).rejects.toThrow("Sandbox not ready");

    expect(onResourceMetrics).toHaveBeenLastCalledWith({
      kind: "failure",
      source: "readiness_check_failure",
      failureType: "readiness_check_failed",
      failureReason: "unknown",
      readinessStage: "initial",
      lifecycleState: "unknown",
      metrics: {
        cpuPct: 100,
        memPct: 75,
        diskPct: 25,
      },
    });
  });

  test("does not let an analytics observer break sandbox execution", async () => {
    const sandbox = makeE2BSandbox();

    await expect(
      waitForSandboxReady(sandbox, 1, undefined, () => {
        throw new Error("analytics unavailable");
      }),
    ).resolves.toBeUndefined();
  });

  test.each([
    [
      Object.assign(new Error("fork/exec /bin/sh: permission denied"), {
        name: "InvalidArgumentError",
      }),
      "permission_denied",
    ],
    [
      Object.assign(new Error("Sandbox is probably not running anymore"), {
        name: "SandboxNotFoundError",
      }),
      "sandbox_not_found",
    ],
    [new Error("fetch failed: ECONNRESET"), "connection_error"],
    [new Error("operation timed out"), "operation_timeout"],
    [
      new Error(
        "Failed creating persistent sandbox: The operation was aborted due to timeout",
      ),
      "operation_timeout",
    ],
    [new Error("500: Failed to place sandbox"), "placement_failure"],
  ])(
    "classifies readiness failures without exposing raw errors",
    (error, expected) => {
      expect(classifySandboxReadinessFailureReason(error)).toBe(expected);
    },
  );

  test("labels failures from the reconnect health-check stage", async () => {
    const sandbox = makeE2BSandbox();
    (sandbox.commands.run as jest.Mock).mockRejectedValue(
      new Error("fetch failed: connection reset"),
    );
    const onResourceMetrics = jest.fn();

    await expect(
      waitForSandboxReady(
        sandbox,
        1,
        undefined,
        onResourceMetrics,
        "reconnect",
      ),
    ).rejects.toThrow();

    expect(onResourceMetrics).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: "failure",
        failureReason: "connection_error",
        readinessStage: "reconnect",
        lifecycleState: "unknown",
      }),
    );
  });

  test("caches initial readiness within TTL, refreshes metrics in background, and probes on reconnect or invalidation", async () => {
    let now = 1_700_000_000_000;
    const clock = jest.spyOn(Date, "now").mockImplementation(() => now);
    const sandbox = makeE2BSandbox();
    const onResourceMetrics = jest.fn();

    try {
      await waitForSandboxReady(sandbox, 1, undefined, onResourceMetrics);
      expect(sandbox.isRunning).not.toHaveBeenCalled();
      expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
      expect(sandbox.getMetrics).toHaveBeenCalledTimes(1);

      // Within TTL: skip echo ready + metrics.
      now += SANDBOX_READINESS_CACHE_TTL_MS / 2;
      await waitForSandboxReady(sandbox, 1, undefined, onResourceMetrics);
      expect(sandbox.isRunning).not.toHaveBeenCalled();
      expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
      expect(sandbox.getMetrics).toHaveBeenCalledTimes(1);

      // Sliding readiness via markSandboxReady past the metrics interval
      // triggers a background metrics refresh without re-running echo ready.
      markSandboxReady(sandbox);
      now += SANDBOX_METRICS_SAMPLE_INTERVAL_MS / 2 + 1;
      await waitForSandboxReady(sandbox, 1, undefined, onResourceMetrics);
      await Promise.resolve();
      expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
      expect(sandbox.getMetrics).toHaveBeenCalledTimes(2);
      expect(onResourceMetrics).toHaveBeenCalledTimes(2);

      // Explicit invalidation forces a fresh probe immediately.
      invalidateSandboxReadiness(sandbox);
      await waitForSandboxReady(sandbox, 1, undefined, onResourceMetrics);
      expect(sandbox.commands.run).toHaveBeenCalledTimes(2);

      // Reconnect stage always bypasses the cache.
      await waitForSandboxReady(
        sandbox,
        1,
        undefined,
        onResourceMetrics,
        "reconnect",
      );
      expect(sandbox.commands.run).toHaveBeenCalledTimes(3);

      // Expiry past TTL forces a fresh probe.
      now += SANDBOX_READINESS_CACHE_TTL_MS + 1;
      await waitForSandboxReady(sandbox, 1, undefined, onResourceMetrics);
      expect(sandbox.commands.run).toHaveBeenCalledTimes(4);
    } finally {
      clock.mockRestore();
    }
  });

  test("fails fast without retries on NotFoundError or dead SandboxNotRunningError and bounds hung metrics diagnostics", async () => {
    const { NotFoundError, SandboxNotRunningError } = jest.requireMock<
      typeof import("@e2b/code-interpreter")
    >("@e2b/code-interpreter");

    for (const deadError of [
      new NotFoundError("Sandbox not found"),
      new SandboxNotRunningError("The sandbox was killed"),
    ]) {
      const sandbox = makeE2BSandbox();
      const abortController = new AbortController();
      (sandbox.commands.run as jest.Mock).mockRejectedValue(deadError);
      // Simulate a hung metrics RPC that would previously stall for 60s on every failed probe.
      (sandbox.getMetrics as jest.Mock).mockReturnValue(
        new Promise(() => undefined),
      );

      jest.useFakeTimers();
      try {
        const pending = waitForSandboxReady(sandbox, 5, abortController.signal);
        const settled = expect(pending).rejects.toThrow("Sandbox not ready");
        await jest.advanceTimersByTimeAsync(2_500);
        await settled;
        // Permanent dead-sandbox errors stop after attempt 1 instead of burning 5 retries.
        expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
        expect(sandbox.isRunning).not.toHaveBeenCalled();
        expect(sandbox.commands.run).toHaveBeenCalledWith("echo ready", {
          timeoutMs: 5000,
          requestTimeoutMs: 5000,
          displayName: "",
          signal: abortController.signal,
        });
      } finally {
        jest.useRealTimers();
      }
    }
  });

  test("skips non-authoritative isRunning() and overlaps getMetrics() with echo ready concurrently", async () => {
    const sandbox = makeE2BSandbox();
    let inFlight = 0;
    let maxInFlight = 0;
    (sandbox.getMetrics as jest.Mock).mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight--;
      return [
        {
          cpuUsedPct: 12,
          memUsed: 256,
          memTotal: 1024,
          diskUsed: 100,
          diskTotal: 1000,
        },
      ];
    });
    (sandbox.commands.run as jest.Mock).mockImplementation(async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 15));
      inFlight--;
      return { stdout: "ready\n", stderr: "", exitCode: 0 };
    });

    const onResourceMetrics = jest.fn();
    await waitForSandboxReady(sandbox, 1, undefined, onResourceMetrics);

    expect(sandbox.isRunning).not.toHaveBeenCalled();
    expect(maxInFlight).toBe(2);
    expect(sandbox.getMetrics).toHaveBeenCalledTimes(1);
    expect(sandbox.commands.run).toHaveBeenCalledTimes(1);
    expect(onResourceMetrics).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "health_sample" }),
    );
  });

  test("monitors temp storage and metrics periodically during a long command and refreshes on exit", async () => {
    const sandbox = makeE2BSandbox();
    (sandbox as unknown as { sandboxId: string }).sandboxId = "sbx-long-cmd";
    let shmUsedKb = 1_761_608; // ~84% of 2 GiB
    (sandbox.getMetrics as jest.Mock).mockImplementation(async () => [
      {
        timestamp: new Date(Date.now() - 2_000),
        cpuUsedPct: 92,
        cpuCount: 4,
        memUsed: 768,
        memTotal: 1024,
        diskUsed: 250,
        diskTotal: 1000,
      },
    ]);
    (sandbox.commands.run as jest.Mock).mockImplementation(async () => ({
      stdout: [
        "MOUNT\t/tmp\ttmpfs\t2097152\t1024",
        `MOUNT\t/dev/shm\ttmpfs\t2097152\t${shmUsedKb}`,
        "PROC\t9100\t1\t50000\tR\t20480\t22.0\tdd",
      ].join("\n"),
      stderr: "",
      exitCode: 0,
    }));

    const observedTempSnapshots: Array<{ shmPct: number | null }> = [];
    const observedWindowBatches: number[] = [];
    const onResourceMetrics = jest.fn();
    registerCloudHealthTempStorageObserver(onResourceMetrics, (tempStorage) => {
      observedTempSnapshots.push({ shmPct: tempStorage.shm.usedPct });
    });
    registerCloudHealthWindowObserver(onResourceMetrics, (samples) => {
      observedWindowBatches.push(samples.length);
    });

    jest.useFakeTimers();
    try {
      let finishCommand!: () => void;
      const commandPromise = withConnectedSandboxHealthMonitoring(
        sandbox,
        {
          onResourceMetrics,
          intervalMs: 20_000,
        },
        () =>
          new Promise<string>((resolve) => {
            finishCommand = () => resolve("done");
          }),
      );

      // Advance 65s during the long command: should sample at 20s, 40s, 60s.
      await jest.advanceTimersByTimeAsync(65_000);
      expect(observedTempSnapshots.length).toBeGreaterThanOrEqual(3);
      expect(observedTempSnapshots[0].shmPct).toBeGreaterThanOrEqual(80);
      expect(observedWindowBatches.length).toBeGreaterThanOrEqual(3);
      const midCommandBatches = observedWindowBatches.length;

      // Clear /dev/shm and exit the command: post-command probe captures recovery
      // and post-command metrics deliver an additional window batch.
      shmUsedKb = 1024;
      finishCommand();
      const result = await commandPromise;
      expect(result).toBe("done");
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      expect(
        observedTempSnapshots[observedTempSnapshots.length - 1].shmPct,
      ).toBeLessThan(5);
      expect(observedWindowBatches.length).toBeGreaterThan(midCommandBatches);
    } finally {
      jest.useRealTimers();
    }
  });
});
