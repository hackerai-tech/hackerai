import type {
  AnySandbox,
  SandboxLifecycleState,
  SandboxReadinessFailureReason,
  SandboxReadinessStage,
  SandboxRecoveryOutcome,
  SandboxResourceMetrics,
  SandboxResourceMetricsObserver,
  SandboxResourceObservation,
  TerminalTimeoutOutcome,
  TerminalTimeoutRecoveryOutcome,
} from "@/types";
import { createRetryLogger } from "@/lib/posthog/worker";
import { isE2BSandbox } from "./sandbox-types";
import { retryWithBackoff } from "./retry-with-backoff";
import {
  AuthenticationError,
  CommandExitError,
  TemplateError,
  InvalidArgumentError,
  NotEnoughSpaceError,
  NotFoundError,
  RateLimitError,
  SandboxNotRunningError,
  TimeoutError,
} from "./e2b-errors";
import { classifySandboxReadinessFailureSignal } from "./sandbox-readiness-failure";
import {
  notifyCloudHealthTempStorageObserver,
  notifyCloudHealthWindowObserver,
} from "@/lib/analytics/sandbox-resource-pressure";
import type { CloudHealthSample } from "@/lib/sandbox/cloud-health";
import { observeConnectedSandboxHealthSnapshot } from "@/lib/sandbox/cloud-health-telemetry";

const sandboxHealthLogger = createRetryLogger("sandbox-health");

const CPU_WARNING_THRESHOLD = 95; // percentage
const MEM_WARNING_THRESHOLD = 90; // percentage
const FAILURE_METRICS_TIMEOUT_MS = 1000;
const HEALTH_PROBE_REQUEST_TIMEOUT_MS = 5_000;
export const SANDBOX_READINESS_CACHE_TTL_MS = 60_000;
export const SANDBOX_METRICS_SAMPLE_INTERVAL_MS = 60_000;
export const ACTIVE_COMMAND_HEALTH_SAMPLE_INTERVAL_MS = 20_000;

const lastReadyAt = new WeakMap<object, number>();
const lastMetricsSampledAt = new WeakMap<object, number>();
const metricsRefreshInFlight = new WeakMap<object, Promise<void>>();

/** Record that an E2B sandbox just proved responsive to command execution. */
export function markSandboxReady(
  sandbox: AnySandbox,
  onResourceMetrics?: SandboxResourceMetricsObserver,
): void {
  if (!isE2BSandbox(sandbox)) return;
  lastReadyAt.set(sandbox, Date.now());
  // Keep mount and sanitized process snapshots fresh during long-running Cloud
  // tasks without waking paused sandboxes or blocking command execution.
  void observeConnectedSandboxHealthSnapshot(sandbox, {
    ...(onResourceMetrics && {
      onObserved: ({ tempStorage, observedAtMs }) => {
        notifyCloudHealthTempStorageObserver(
          onResourceMetrics,
          tempStorage,
          observedAtMs,
        );
      },
    }),
  });
}

/**
 * Periodically sample mount telemetry, sanitized processes, and E2B metrics
 * while a foreground Cloud command is actively running on an already-connected
 * sandbox, then capture a post-command snapshot so finished processes clear
 * immediately and mid-command pressure is never missed by the panel or
 * experiment analytics.
 */
export async function withConnectedSandboxHealthMonitoring<T>(
  sandbox: AnySandbox,
  options: {
    onResourceMetrics?: SandboxResourceMetricsObserver;
    signal?: AbortSignal;
    intervalMs?: number;
  },
  operation: () => Promise<T>,
): Promise<T> {
  if (!isE2BSandbox(sandbox)) {
    return operation();
  }

  const intervalMs =
    options.intervalMs ?? ACTIVE_COMMAND_HEALTH_SAMPLE_INTERVAL_MS;
  const startedAtMs = Date.now();
  const onObserved = options.onResourceMetrics
    ? ({
        tempStorage,
        observedAtMs,
      }: {
        tempStorage: Parameters<typeof notifyCloudHealthTempStorageObserver>[1];
        observedAtMs: number;
      }) => {
        notifyCloudHealthTempStorageObserver(
          options.onResourceMetrics,
          tempStorage,
          observedAtMs,
        );
      }
    : undefined;

  const sampleOnce = () => {
    if (options.signal?.aborted) return;
    void observeConnectedSandboxHealthSnapshot(sandbox, {
      force: true,
      onObserved,
    });
    if (options.onResourceMetrics) {
      void checkSandboxMetricsWithTimeout(
        sandbox,
        FAILURE_METRICS_TIMEOUT_MS,
        options.signal,
      )
        .then((metrics) => {
          if (metrics) {
            lastMetricsSampledAt.set(sandbox, Date.now());
            reportMetricsSample(metrics, options.onResourceMetrics);
          }
        })
        .catch(() => {
          // Periodic metrics sampling must never disrupt command execution.
        });
    }
  };

  const timer = setInterval(sampleOnce, intervalMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }

  try {
    return await operation();
  } finally {
    clearInterval(timer);
    if (!options.signal?.aborted) {
      // Refresh immediately after command exit (queuing after any in-flight
      // periodic probe settles) so finished processes do not linger and final
      // temp-storage state is observed promptly.
      void observeConnectedSandboxHealthSnapshot(sandbox, {
        force: true,
        afterSettled: true,
        signal: options.signal,
        onObserved,
      });
      if (options.onResourceMetrics && Date.now() - startedAtMs >= 5_000) {
        void checkSandboxMetricsWithTimeout(
          sandbox,
          FAILURE_METRICS_TIMEOUT_MS,
          options.signal,
        )
          .then((metrics) => {
            if (metrics) {
              lastMetricsSampledAt.set(sandbox, Date.now());
              reportMetricsSample(metrics, options.onResourceMetrics);
            }
          })
          .catch(() => {
            // Post-command metrics sampling must never disrupt command exit.
          });
      }
    }
  }
}

/** Clear cached readiness and metrics timestamps after failure or client reset. */
export function invalidateSandboxReadiness(
  sandbox: AnySandbox | null | undefined,
): void {
  if (!sandbox || typeof sandbox !== "object") return;
  lastReadyAt.delete(sandbox);
  lastMetricsSampledAt.delete(sandbox);
}

/** True when this E2B SDK instance verified command readiness within the cache TTL. */
export function isSandboxRecentlyReady(sandbox: AnySandbox): boolean {
  if (!isE2BSandbox(sandbox)) return false;
  return (
    Date.now() - (lastReadyAt.get(sandbox) ?? -Infinity) <
    SANDBOX_READINESS_CACHE_TTL_MS
  );
}

function reportMetricsSample(
  metrics:
    | (SandboxResourceMetrics & {
        warning: string | null;
        windowSamples?: CloudHealthSample[];
        sandboxId?: string;
      })
    | null,
  onResourceMetrics?: SandboxResourceMetricsObserver,
): void {
  if (metrics) {
    notifyResourceObserver(onResourceMetrics, {
      kind: "health_sample",
      source: "pre_command_health_check",
      metrics: stripWarning(metrics)!,
    });
    if (metrics.windowSamples && metrics.windowSamples.length > 0) {
      notifyCloudHealthWindowObserver(
        onResourceMetrics,
        metrics.windowSamples,
        metrics.sandboxId,
      );
    }
  }
  if (metrics?.warning) {
    console.warn(
      `[Sandbox Health] Resource pressure detected: ${metrics.warning}`,
    );
  }
}

function sampleMetricsInBackground(
  sandbox: AnySandbox,
  onResourceMetrics?: SandboxResourceMetricsObserver,
): void {
  if (!onResourceMetrics || !isE2BSandbox(sandbox)) return;
  if (
    Date.now() - (lastMetricsSampledAt.get(sandbox) ?? -Infinity) <
    SANDBOX_METRICS_SAMPLE_INTERVAL_MS
  ) {
    return;
  }
  if (metricsRefreshInFlight.has(sandbox)) return;
  lastMetricsSampledAt.set(sandbox, Date.now());
  const sample = checkSandboxMetrics(sandbox)
    .then((metrics) => {
      reportMetricsSample(metrics, onResourceMetrics);
    })
    .catch(() => {
      // Background metrics sampling must never disrupt command execution.
    })
    .finally(() => {
      if (metricsRefreshInFlight.get(sandbox) === sample) {
        metricsRefreshInFlight.delete(sandbox);
      }
    });
  metricsRefreshInFlight.set(sandbox, sample);
}

/**
 * Check sandbox resource metrics and return a diagnostic summary.
 * Returns null if metrics are unavailable (non-E2B sandbox or API error).
 */
async function checkSandboxMetrics(
  sandbox: AnySandbox,
  options?: { requestTimeoutMs?: number; signal?: AbortSignal },
): Promise<
  | (SandboxResourceMetrics & {
      warning: string | null;
      windowSamples?: CloudHealthSample[];
      sandboxId?: string;
    })
  | null
> {
  if (!isE2BSandbox(sandbox)) return null;

  try {
    // Keep health diagnostics scoped to recent activity, not the sandbox's lifetime.
    const end = new Date(Date.now());
    const start = new Date(end.getTime() - 5 * 60_000);
    const metrics = await sandbox.getMetrics({
      start,
      end,
      ...(options?.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: options.requestTimeoutMs }
        : {}),
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    if (!metrics.length) return null;

    const latest = metrics[metrics.length - 1];
    const sampleTime =
      latest.timestamp instanceof Date
        ? Date.prototype.getTime.call(latest.timestamp)
        : NaN;
    const sampleAgeMs = Date.now() - sampleTime;
    const cpuPct = latest.cpuUsedPct;
    const memPct =
      latest.memTotal > 0 ? (latest.memUsed / latest.memTotal) * 100 : 0;
    const diskPct =
      latest.diskTotal > 0 ? (latest.diskUsed / latest.diskTotal) * 100 : 0;

    const warnings: string[] = [];
    if (cpuPct > CPU_WARNING_THRESHOLD) {
      warnings.push(`CPU at ${cpuPct.toFixed(0)}%`);
    }
    if (memPct > MEM_WARNING_THRESHOLD) {
      warnings.push(
        `Memory at ${memPct.toFixed(0)}% (${Math.round(latest.memUsed / 1024 / 1024)}/${Math.round(latest.memTotal / 1024 / 1024)} MB)`,
      );
    }

    const windowSamples: CloudHealthSample[] = metrics
      .map((sample) => {
        const ts =
          sample.timestamp instanceof Date
            ? Date.prototype.getTime.call(sample.timestamp)
            : NaN;
        return {
          timestampMs: ts,
          cpuUsedPct: sample.cpuUsedPct,
          cpuCount: Number.isFinite(sample.cpuCount) ? sample.cpuCount : null,
          memUsedBytes: sample.memUsed,
          memTotalBytes: sample.memTotal,
          diskUsedBytes: sample.diskUsed,
          diskTotalBytes: sample.diskTotal,
        };
      })
      .filter((sample) => Number.isFinite(sample.timestampMs));

    return {
      cpuPct,
      memPct,
      diskPct,
      ...(Number.isSafeInteger(sampleAgeMs) && { sampleAgeMs }),
      warning: warnings.length > 0 ? warnings.join(", ") : null,
      windowSamples,
      sandboxId: sandbox.sandboxId,
    };
  } catch {
    // Metrics API failure shouldn't block health checks
    return null;
  }
}

function notifyResourceObserver(
  observer: SandboxResourceMetricsObserver | undefined,
  observation: SandboxResourceObservation,
): void {
  if (!observer) return;

  try {
    observer(observation);
  } catch {
    // Analytics must never block sandbox health checks or command handling
  }
}

/** Preserve sampled resource context while excluding the human-readable warning from analytics. */
function stripWarning(
  metrics: (SandboxResourceMetrics & { warning: string | null }) | null,
): SandboxResourceMetrics | null {
  if (!metrics) return null;
  return {
    cpuPct: metrics.cpuPct,
    memPct: metrics.memPct,
    diskPct: metrics.diskPct,
    ...(metrics.sampleAgeMs !== undefined && {
      sampleAgeMs: metrics.sampleAgeMs,
    }),
  };
}

async function checkSandboxMetricsWithTimeout(
  sandbox: AnySandbox,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<
  | (SandboxResourceMetrics & {
      warning: string | null;
      windowSamples?: CloudHealthSample[];
      sandboxId?: string;
    })
  | null
> {
  if (!isE2BSandbox(sandbox) || signal?.aborted) return null;

  let timeout: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      checkSandboxMetrics(sandbox, { requestTimeoutMs: timeoutMs, signal }),
      new Promise<null>((resolve) => {
        timeout = setTimeout(() => resolve(null), timeoutMs);
        if (signal) {
          onAbort = () => resolve(null);
          signal.addEventListener("abort", onAbort, { once: true });
        }
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

export async function observeSandboxResourceFailure(
  sandbox: AnySandbox,
  observer: SandboxResourceMetricsObserver | undefined,
  source: "readiness_check_failure" | "terminal_command_timeout",
  failureType: "readiness_check_failed" | "terminal_command_timed_out",
  details: {
    failureReason?: SandboxReadinessFailureReason;
    readinessStage?: SandboxReadinessStage;
    lifecycleState?: SandboxLifecycleState;
    timeoutSeconds?: number;
    terminalTimeoutOutcome?: TerminalTimeoutOutcome;
    terminationAttempted?: boolean;
    terminationSucceeded?: boolean;
    sessionReturned?: boolean;
    isBackground?: boolean;
  } = {},
): Promise<void> {
  if (!observer || !isE2BSandbox(sandbox)) return;

  const metrics = await checkSandboxMetricsWithTimeout(
    sandbox,
    FAILURE_METRICS_TIMEOUT_MS,
  );
  notifyResourceObserver(observer, {
    kind: "failure",
    source,
    failureType,
    metrics: stripWarning(metrics),
    ...details,
  });
}

export function observeSandboxRecovery(
  observer: SandboxResourceMetricsObserver | undefined,
  details: {
    outcome: SandboxRecoveryOutcome;
    initialFailureReason: SandboxReadinessFailureReason;
    finalFailureReason?: SandboxReadinessFailureReason;
  },
): void {
  notifyResourceObserver(observer, {
    kind: "recovery",
    source: "readiness_reconnect",
    ...details,
  });
}

export function observeTerminalTimeoutRecovery(
  observer: SandboxResourceMetricsObserver | undefined,
  outcome: TerminalTimeoutRecoveryOutcome,
): void {
  notifyResourceObserver(observer, {
    kind: "timeout_recovery",
    source: "terminal_command_timeout",
    outcome,
  });
}

/**
 * Reduce E2B/OS errors to privacy-safe, low-cardinality readiness categories.
 * Never include raw messages because command/runtime errors may contain user data.
 */
export function classifySandboxReadinessFailureReason(
  error: unknown,
): SandboxReadinessFailureReason {
  if (!(error instanceof Error)) return "unknown";

  // Check wrapped message/name signals before SDK classes. E2B can wrap a
  // failed fork/exec in InvalidArgumentError even when caller input is valid.
  const signal = classifySandboxReadinessFailureSignal(error);
  if (signal) return signal;

  if (error instanceof AuthenticationError) return "authentication";
  if (error instanceof TemplateError) return "template";
  if (error instanceof RateLimitError) return "rate_limit";
  if (error instanceof NotEnoughSpaceError) return "disk_space";
  if (error instanceof NotFoundError) return "sandbox_not_found";
  if (error instanceof TimeoutError) return "operation_timeout";
  if (error instanceof CommandExitError) return "command_exit";
  if (error instanceof InvalidArgumentError) return "invalid_argument";

  return "unknown";
}

export function inferSandboxLifecycleState(
  failureReason: SandboxReadinessFailureReason,
): SandboxLifecycleState {
  if (failureReason === "sandbox_not_running") return "not_running";
  if (failureReason === "sandbox_not_found") return "missing";
  if (
    failureReason === "permission_denied" ||
    failureReason === "invalid_argument" ||
    failureReason === "command_exit"
  ) {
    return "running_not_ready";
  }
  return "unknown";
}

/**
 * Build a diagnostic message from metrics for error context.
 */
export async function getSandboxDiagnostics(
  sandbox: AnySandbox,
  signal?: AbortSignal,
): Promise<string> {
  const metrics = await checkSandboxMetricsWithTimeout(
    sandbox,
    FAILURE_METRICS_TIMEOUT_MS,
    signal,
  );
  if (!metrics) return "metrics unavailable";
  return `CPU: ${metrics.cpuPct.toFixed(0)}%, Memory: ${metrics.memPct.toFixed(0)}%, Disk: ${metrics.diskPct.toFixed(0)}%`;
}

/**
 * Wait for sandbox to become available and ready to execute commands.
 *
 * Performs status check, resource metrics check, AND actual command execution
 * test to ensure sandbox is truly ready, not just "running" but unresponsive.
 *
 * @param sandbox - Sandbox instance to check
 * @param maxRetries - Maximum number of health check attempts (default: 5)
 * @param signal - Optional abort signal to cancel health checks
 * @returns Promise that resolves when sandbox is ready
 * @throws Error if sandbox doesn't become ready after all retries
 */
export async function waitForSandboxReady(
  sandbox: AnySandbox,
  maxRetries: number = 5,
  signal?: AbortSignal,
  onResourceMetrics?: SandboxResourceMetricsObserver,
  readinessStage: SandboxReadinessStage = "initial",
): Promise<void> {
  if (readinessStage === "reconnect") {
    invalidateSandboxReadiness(sandbox);
  } else if (isSandboxRecentlyReady(sandbox)) {
    signal?.throwIfAborted();
    sampleMetricsInBackground(sandbox, onResourceMetrics);
    return;
  }

  try {
    await retryWithBackoff(
      async () => {
        const isCloud = isE2BSandbox(sandbox);
        // Launch metrics sampling concurrently with the authoritative
        // `echo ready` probe, skipping the extra non-authoritative isRunning()
        // control-plane round-trip.
        const initialMetricsPromise = isCloud
          ? checkSandboxMetricsWithTimeout(
              sandbox,
              FAILURE_METRICS_TIMEOUT_MS,
              signal,
            ).catch(() => null)
          : Promise.resolve(null);

        // Verify it can actually execute commands with a simple test
        try {
          await sandbox.commands.run("echo ready", {
            timeoutMs: HEALTH_PROBE_REQUEST_TIMEOUT_MS, // 5 second timeout for health check (envd can be slow under CPU pressure)
            // Hide from local CLI output (empty string = hide)
            displayName: "",
            ...(isCloud
              ? {
                  requestTimeoutMs: HEALTH_PROBE_REQUEST_TIMEOUT_MS,
                  ...(signal ? { signal } : {}),
                }
              : {}),
          } as {
            timeoutMs: number;
            displayName?: string;
            requestTimeoutMs?: number;
            signal?: AbortSignal;
          });

          if (isCloud) {
            let metrics = await initialMetricsPromise;
            // If the sandbox was paused when the concurrent metrics probe ran,
            // `echo ready` above auto-resumed it; sample once post-resume so
            // health_sample still captures active metrics.
            if (!metrics) {
              metrics = await checkSandboxMetricsWithTimeout(
                sandbox,
                FAILURE_METRICS_TIMEOUT_MS,
                signal,
              );
            }
            lastMetricsSampledAt.set(sandbox, Date.now());
            reportMetricsSample(metrics, onResourceMetrics);
          }
        } catch (error) {
          // Enrich error with metrics context for debugging, reusing the
          // concurrent metrics sample when available to avoid a duplicate RPC.
          let metricsContext = "";
          try {
            const initialMetrics = await initialMetricsPromise;
            const summary = initialMetrics
              ? `CPU: ${initialMetrics.cpuPct.toFixed(0)}%, Memory: ${initialMetrics.memPct.toFixed(0)}%, Disk: ${initialMetrics.diskPct.toFixed(0)}%`
              : isCloud
                ? "metrics unavailable"
                : await getSandboxDiagnostics(sandbox, signal);
            metricsContext = ` [${summary}]`;
          } catch {
            // Don't let metrics failure mask the real error
          }

          // Re-throw original error to preserve instanceof checks for
          // isPermanentError (AuthenticationError, TemplateError, etc.)
          if (error instanceof Error) {
            error.message = `Sandbox not ready to execute commands${metricsContext}: ${error.message}`;
            throw error;
          }
          throw new Error(
            `Sandbox not ready to execute commands${metricsContext}: ${error}`,
          );
        }
      },
      {
        maxRetries,
        baseDelayMs: 1000, // 1s, 2s, 4s, 8s, 16s (~31s total for 5 retries)
        jitterMs: 100,
        isPermanentError: (error: unknown) => {
          // Auth, template, invalid-argument, and confirmed gone/killed
          // sandboxes will never recover by retrying health checks on the same
          // sandbox instance (SandboxUnreachableError remains retryable while
          // envd finishes booting).
          if (error instanceof AuthenticationError) return true;
          if (error instanceof TemplateError) return true;
          if (error instanceof InvalidArgumentError) return true;
          if (error instanceof NotFoundError) return true;
          if (
            typeof SandboxNotRunningError === "function" &&
            error instanceof SandboxNotRunningError &&
            error.cause === undefined
          ) {
            return true;
          }
          return false; // All other errors: keep retrying - sandbox might be starting
        },
        logger: (message, error) => {
          // Only log final failure (when it gives up)
          if (message.includes("failed after")) {
            sandboxHealthLogger(message, error);
          }
        },
        signal,
      },
    );
    markSandboxReady(sandbox, onResourceMetrics);
  } catch (error) {
    invalidateSandboxReadiness(sandbox);
    const wasAborted =
      signal?.aborted ||
      (error instanceof DOMException && error.name === "AbortError");
    if (!wasAborted) {
      const failureReason = classifySandboxReadinessFailureReason(error);
      await observeSandboxResourceFailure(
        sandbox,
        onResourceMetrics,
        "readiness_check_failure",
        "readiness_check_failed",
        {
          failureReason,
          readinessStage,
          lifecycleState: inferSandboxLifecycleState(failureReason),
        },
      ).catch(() => {
        // Analytics must never mask the readiness failure
      });
    }
    throw error;
  }
}
