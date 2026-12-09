import { logger, schedules } from "@trigger.dev/sdk";
import type { E2BCluster } from "@/lib/ai/tools/utils/e2b-cluster";
import { resolveAttribution } from "@/lib/cloud-network/egress-attribution";
import {
  egressBurstThreshold,
  readTelemetryMinutes,
  type TelemetryMinute,
} from "@/lib/cloud-network/egress-telemetry";
import { proxiedEgressClusters } from "@/lib/cloud-network/managed-egress";
import { createRedisClient } from "@/lib/rate-limit/redis";

// Operator monitor only: per-owner volumes of accepted attributed SOCKS
// connections, aggregated across that owner's workspaces in one region and
// minute. It never blocks, suspends or rate-limits anyone.
//
// High volume is logged as a warning in Trigger and the run succeeds. Failures
// in configuration, telemetry or warning state fail the run.

/** Collectors seal a minute after it ends; evaluate settled minutes only. */
const SETTLE_MINUTES = 2;
/** Run every 3 minutes instead of every minute. */
const SCHEDULE_INTERVAL_MINUTES = 3;
/**
 * Re-read two runs' worth of minutes, so every minute is evaluated by exactly
 * two scheduled runs. A briefly late upload is still seen, and a failed
 * attribution read or warning mark on a minute's first run is retried by the
 * next. Reads 2 keys per minute instead of the previous 5.
 */
const EVALUATED_MINUTES = 2 * SCHEDULE_INTERVAL_MINUTES;
const WARNING_TTL_S = 60 * 60;
/** New warnings per run; later runs handle any still within the window. */
const MAX_WARNINGS = 20;
const WARNING_TITLE = "High connection volume";

type Failure =
  | { kind: "configuration" }
  | { kind: "state"; region?: E2BCluster }
  | { kind: "heartbeat"; region: E2BCluster }
  | { kind: "missing_minute"; region: E2BCluster }
  | { kind: "loss"; region: E2BCluster }
  | { kind: "warning_capacity" };

function describe(failure: Failure) {
  switch (failure.kind) {
    case "configuration":
      return "alert configuration is missing or invalid";
    case "state":
      return failure.region
        ? `${failure.region} telemetry could not be read`
        : "alert state could not be recorded";
    case "heartbeat":
      return `${failure.region} collector heartbeat missing`;
    case "missing_minute":
      return `${failure.region} collector missed a telemetry minute`;
    case "loss":
      return `${failure.region} collector reported lost telemetry`;
    case "warning_capacity":
      return "volume warnings expired before logging";
  }
}

/** Fixed text only; excludes IDs and owner references. */
export class EgressBurstAlertError extends Error {
  constructor(readonly failures: Failure[]) {
    const parts = [...new Set(failures.map(describe))].sort();
    super(`Egress attribution alert: ${parts.join("; ")}`);
    this.name = "EgressBurstAlertError";
  }
}

/** Unset, empty or "false" is off. Enabled requires a positive threshold. */
function resolveConfig() {
  const enabled = process.env.E2B_EGRESS_BURST_ALERTS_ENABLED;
  if (!enabled || enabled === "false") return null;
  const threshold = egressBurstThreshold();
  const redis = createRedisClient();
  let regions;
  try {
    regions = proxiedEgressClusters();
  } catch {
    regions = null;
  }
  if (enabled !== "true" || threshold === null || !redis || !regions)
    throw new EgressBurstAlertError([{ kind: "configuration" }]);
  return { threshold, redis, regions };
}

type Candidate = {
  region: E2BCluster;
  minute: number;
  /** An owner reference, or "overflow" for unnamed identities. */
  owner: string;
  connections: number;
  workspaces: string[];
};

function ownerBursts(
  region: E2BCluster,
  minute: number,
  record: TelemetryMinute,
  threshold: number,
) {
  const owners = new Map<string, Candidate>();
  for (const [owner, workspace, connections] of record.counts) {
    const entry = owners.get(owner) ?? {
      region,
      minute,
      owner,
      connections: 0,
      workspaces: [],
    };
    entry.connections += connections;
    entry.workspaces.push(workspace);
    owners.set(owner, entry);
  }
  return [...owners.values()].filter((entry) => entry.connections >= threshold);
}

const warningKey = ({ region, minute, owner }: Candidate) =>
  `egress-burst:warning:v1:${region}:${minute}:${owner}`;

export type EgressBurstAlertResult = { status: "disabled" | "ok" };

export async function runEgressBurstAlerts(
  scheduledAt: Date,
): Promise<EgressBurstAlertResult> {
  const config = resolveConfig();
  if (!config) return { status: "disabled" };
  const { threshold, redis, regions } = config;
  const latest =
    Math.floor(new Date(scheduledAt).getTime() / 60_000) - SETTLE_MINUTES;
  if (!Number.isSafeInteger(latest))
    throw new EgressBurstAlertError([{ kind: "configuration" }]);
  const minutes = Array.from(
    { length: EVALUATED_MINUTES },
    (_, index) => latest - index,
  );
  const oldest = latest - EVALUATED_MINUTES + 1;
  // Every minute leaving the 5-minute scan before the next scheduled run.
  const expiringCutoff = oldest + SCHEDULE_INTERVAL_MINUTES - 1;

  const failures: Failure[] = [];
  const candidates: Candidate[] = [];
  // Direct-egress regions have no proxy or collector to watch.
  for (const region of regions) {
    let records;
    try {
      records = await readTelemetryMinutes(redis, region, minutes);
    } catch {
      failures.push({ kind: "state", region });
      continue;
    }
    // Every collector uploads each minute, even with no connections.
    if (records.every((record) => record === null)) {
      failures.push({ kind: "heartbeat", region });
      // The exact settled window, to compare with the collector's journal
      // and the route's receipts; the error text stays fixed for grouping.
      try {
        logger.warn("Egress collector heartbeat missing", {
          region,
          firstMinute: oldest,
          lastMinute: latest,
          windowStart: new Date(oldest * 60_000).toISOString(),
          windowEnd: new Date((latest + 1) * 60_000).toISOString(),
          scheduledAt: new Date(scheduledAt).toISOString(),
        });
      } catch {
        // The recorded heartbeat failure still reports the gap.
      }
    } else {
      // Minutes leaving the warning scan before the next run have reached the
      // end of their late-upload window; report any that are still missing.
      const missingExpiring = minutes.filter(
        (minute, index) => minute <= expiringCutoff && records[index] === null,
      );
      if (missingExpiring.length > 0) {
        failures.push({ kind: "missing_minute", region });
        for (const minute of missingExpiring) {
          try {
            logger.warn("Egress telemetry minute missing", {
              region,
              minute,
            });
          } catch {
            // The recorded coverage failure still reports the gap.
          }
        }
      }
    }
    records.forEach((record, index) => {
      if (!record) return;
      const minute = minutes[index];
      const complete =
        record.complete && !record.droppedEvents && !record.droppedBatches;
      // A broken journal stream cannot quantify its missing events. Treat
      // incomplete minutes as loss too, including the initial partial minute.
      if (!complete) failures.push({ kind: "loss", region });
      if (!complete)
        logger.warn("Egress telemetry incomplete", {
          region,
          minute,
          complete: record.complete,
          droppedEvents: record.droppedEvents,
          droppedBatches: record.droppedBatches,
        });
      // Identities past the collector's cardinality bound are counted, not
      // named; a large overflow could hide a burst.
      if (record.overflowConnections >= threshold)
        candidates.push({
          region,
          minute,
          owner: "overflow",
          connections: record.overflowConnections,
          workspaces: [],
        });
      candidates.push(...ownerBursts(region, minute, record, threshold));
    });
  }

  candidates.sort((a, b) => b.connections - a.connections);
  await warnForNewCandidates(
    redis,
    candidates,
    threshold,
    expiringCutoff,
    failures,
  );

  if (failures.length) throw new EgressBurstAlertError(failures);
  return { status: "ok" };
}

/**
 * Marks each candidate after its warning is logged. A failed warning or mark
 * leaves it eligible for another attempt while its minute is still in the window.
 */
async function warnForNewCandidates(
  redis: NonNullable<ReturnType<typeof createRedisClient>>,
  candidates: Candidate[],
  threshold: number,
  expiringCutoff: number,
  failures: Failure[],
) {
  if (!candidates.length) return;
  let marks: unknown[];
  try {
    marks = await redis.mget<unknown[]>(...candidates.map(warningKey));
  } catch {
    failures.push({ kind: "state" });
    return;
  }
  const pending = candidates.filter((_, index) => marks[index] === null);
  // Expiring minutes have no later chance to warn. Preserve volume ordering
  // within each group while giving those warnings the first slots.
  const expiring = pending.filter(({ minute }) => minute <= expiringCutoff);
  const later = pending.filter(({ minute }) => minute > expiringCutoff);
  for (const candidate of [...expiring, ...later].slice(0, MAX_WARNINGS)) {
    const { region, minute, owner, connections } = candidate;
    try {
      if (owner === "overflow")
        logger.warn(WARNING_TITLE, {
          region,
          minute,
          unattributed: true,
          connections,
          threshold,
        });
      else {
        const resolved = await resolveAttribution(
          redis,
          region,
          owner,
          candidate.workspaces,
        );
        logger.warn(WARNING_TITLE, {
          region,
          minute,
          ownerRef: owner,
          userId: resolved.userId ?? null,
          sandboxIds: resolved.sandboxIds,
          unverifiedWorkspaces: resolved.unverifiedWorkspaces,
          workspaces: candidate.workspaces.length,
          connections,
          threshold,
        });
      }
      await redis.set(warningKey(candidate), "1", { ex: WARNING_TTL_S });
    } catch {
      failures.push({ kind: "state" });
    }
  }
  const overflow = expiring.slice(MAX_WARNINGS);
  const expired = overflow.length;
  if (expired) {
    failures.push({ kind: "warning_capacity" });
    const expiredByMinute = new Map<number, number>();
    for (const candidate of overflow) {
      expiredByMinute.set(
        candidate.minute,
        (expiredByMinute.get(candidate.minute) ?? 0) + 1,
      );
    }
    for (const [minute, count] of expiredByMinute) {
      try {
        logger.warn(`${WARNING_TITLE} warnings expired before logging`, {
          minute,
          expired: count,
        });
      } catch {
        // The recorded coverage failure still reports the gap.
      }
    }
  }
  if (pending.length - expired > MAX_WARNINGS)
    logger.warn(`${WARNING_TITLE} warnings deferred to the next run`, {
      pending: pending.length - expired,
      warned: MAX_WARNINGS,
    });
}

export const egressBurstAlertsTask = schedules.task({
  id: "egress-burst-alerts",
  // Production only, every 3 minutes.
  cron: { pattern: "*/3 * * * *", environments: ["PRODUCTION"] },
  machine: { preset: "small-1x" },
  maxDuration: 60,
  // No retry: the next run re-evaluates overlapping minutes.
  retry: { maxAttempts: 1 },
  queue: { name: "egress-burst-alerts", concurrencyLimit: 1 },
  run: (payload) => runEgressBurstAlerts(payload.timestamp),
});
