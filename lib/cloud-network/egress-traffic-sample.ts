import type { E2BCluster } from "@/lib/ai/tools/utils/e2b-cluster";
import { phLogger } from "@/lib/posthog/server";
import {
  isPoolCluster,
  managedEgressForCluster,
  resolveManagedEgress,
} from "./managed-egress";

/**
 * Cumulative byte counters of the workspace's network interface. With the
 * pool proxy, E2B tunnels all of the workspace's TCP through it, so the
 * counters bound the proxied volume from above: they also include E2B's own
 * command and file transfer traffic and the UDP E2B sends directly.
 */
const COUNTERS_COMMAND =
  "cat /sys/class/net/eth0/statistics/rx_bytes /sys/class/net/eth0/statistics/tx_bytes";
const COUNTER = /^\d{1,19}$/;
const SAMPLE_TIMEOUT_MS = 5_000;

type CommandSandbox = {
  sandboxId: string;
  commands: {
    run(
      command: string,
      options: { timeoutMs: number; requestTimeoutMs: number },
    ): Promise<{ stdout: string }>;
  };
};

/** Two non-negative integer lines, rx then tx; anything else is no sample. */
export function parseCounters(stdout: string) {
  const lines = stdout.trim().split("\n");
  if (lines.length !== 2 || !lines.every((line) => COUNTER.test(line)))
    return null;
  const [rx, tx] = lines.map(Number);
  return Number.isSafeInteger(rx) && Number.isSafeInteger(tx)
    ? { rx, tx }
    : null;
}

/**
 * Records one traffic sample for an account routed through a pool proxy, so
 * the pilot can size traffic per static IP. Daily volume per workspace is the
 * difference between its samples; counters restart with a new workspace.
 * Accounts on any other egress are never sampled. Fire-and-forget: it never
 * throws, is never awaited and cannot delay or fail acquisition.
 */
export function sampleManagedEgressTraffic(
  sandbox: CommandSandbox,
  userId: string,
  cluster: E2BCluster,
): void {
  let address: string;
  try {
    if (!isPoolCluster(cluster)) return;
    const egress = managedEgressForCluster(
      resolveManagedEgress(userId),
      cluster,
    );
    if (!egress) return;
    address = egress.proxy.address;
  } catch {
    return;
  }
  sandbox.commands
    .run(COUNTERS_COMMAND, {
      timeoutMs: SAMPLE_TIMEOUT_MS,
      requestTimeoutMs: SAMPLE_TIMEOUT_MS,
    })
    .then(({ stdout }) => {
      const counters = parseCounters(stdout);
      if (!counters) return;
      phLogger.event("managed_egress_traffic_sample", {
        userId,
        cluster,
        proxy_address: address,
        sandbox_id: sandbox.sandboxId,
        rx_bytes: counters.rx,
        tx_bytes: counters.tx,
        managed_egress_traffic_sample_event_version: 1,
      });
    })
    .catch(() => {
      /* Best-effort sizing data only. */
    });
}
