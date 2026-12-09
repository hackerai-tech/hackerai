import { SandboxError, type Sandbox } from "@e2b/code-interpreter";
import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/db/convex-client";
import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import { createRedisClient } from "@/lib/rate-limit/redis";
import {
  billedResources,
  CLOUD_WORKSPACE_RESIZING_FLAG,
  CLOUD_WORKSPACE_SIZES,
  GROWN_MEMORY_MB,
  isCloudWorkspaceSize,
  rememberE2BSandboxBilledResources,
  resumeResources,
  type CloudWorkspaceSize,
  type WorkspaceResources,
} from "./e2b-workspace-size";

const RESOLVE_TIMEOUT_MS = 3_000;

async function readSelectedSize(
  userId: string,
): Promise<CloudWorkspaceSize | null> {
  const enabled = await getPostHogBooleanFlagDecisionForUser(
    CLOUD_WORKSPACE_RESIZING_FLAG,
    userId,
    undefined,
    { sendFeatureFlagEvents: false },
  );
  if (enabled !== true) return null;
  const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY;
  if (!serviceKey) return "standard";
  try {
    const { size } = await getConvexClient().query(
      api.userCustomization.getCloudWorkspaceSizeForBackend,
      { serviceKey, userId },
    );
    return isCloudWorkspaceSize(size) ? size : "standard";
  } catch {
    // Never run or charge a size the user may not have chosen.
    return "standard";
  }
}

/**
 * The user's selected size when resizing is enabled for them, else null.
 * Never rejects, and gives up after a few seconds so a slow flag service
 * cannot hold a workspace's resume.
 */
export function resolveCloudWorkspaceSize(
  userId: string,
): Promise<CloudWorkspaceSize | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    readSelectedSize(userId).catch(() => null),
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), RESOLVE_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Per-workspace sizing facts that must outlive a run. */
type SizeState = {
  /** E2B refused a size because the workspace's build cannot be resized. */
  fixedSize?: boolean;
  /** Resume with grown memory after Linux killed a process for lack of it. */
  growMemory?: boolean;
  /** Last /proc/vmstat oom_kill count seen; it restarts on a cold boot. */
  oomKills?: number;
  /** When peak memory was last reported, in epoch milliseconds. */
  reportedAt?: number;
};
export const cloudWorkspaceSizeStateKey = (sandboxId: string) =>
  `cloud_workspace_size:v1:${sandboxId}`;
// Paused workspaces can be kept for weeks; every write refreshes the expiry.
const SIZE_STATE_TTL_SECONDS = 90 * 24 * 60 * 60;

const isSet = (value: unknown) =>
  value === true || value === 1 || value === "1";
const count = (value: unknown) => {
  if (value === null || value === undefined || value === "") return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
};

async function readSizeState(sandboxId: string): Promise<SizeState> {
  const redis = createRedisClient();
  if (!redis) return {};
  try {
    const value = await redis.hgetall<Record<string, unknown>>(
      cloudWorkspaceSizeStateKey(sandboxId),
    );
    return {
      fixedSize: isSet(value?.fixed_size),
      growMemory: isSet(value?.grow_memory),
      oomKills: count(value?.oom_kills),
      reportedAt: count(value?.reported_at),
    };
  } catch {
    return {};
  }
}

async function updateSizeState(
  sandboxId: string,
  patch: SizeState,
): Promise<void> {
  const redis = createRedisClient();
  if (!redis) return;
  const fields: Record<string, number> = {};
  if (patch.fixedSize !== undefined) fields.fixed_size = +patch.fixedSize;
  if (patch.growMemory !== undefined) fields.grow_memory = +patch.growMemory;
  if (patch.oomKills !== undefined) fields.oom_kills = patch.oomKills;
  if (patch.reportedAt !== undefined) fields.reported_at = patch.reportedAt;
  if (!Object.keys(fields).length) return;
  const key = cloudWorkspaceSizeStateKey(sandboxId);
  await redis
    .pipeline()
    .hset(key, fields)
    .expire(key, SIZE_STATE_TTL_SECONDS)
    .exec();
}

/**
 * E2B refuses a size the template or team cannot take with HTTP 400 before it
 * creates or resumes anything, so the request can be repeated at the
 * workspace's own size.
 */
export function isWorkspaceSizeRefusal(error: unknown): boolean {
  return (
    error instanceof SandboxError &&
    error.statusCode === 400 &&
    /\b(?:memoryMB|cpuCount)\b/.test(error.message)
  );
}

/**
 * A refusal that will repeat for this workspace because its build has a fixed
 * size: "the template is not resizable" for CPU, "the template's memory cannot
 * grow" for memory.
 */
const isFixedSizeRefusal = (error: unknown) =>
  error instanceof Error &&
  /\btemplate is not resizable\b|\btemplate's memory cannot grow\b/i.test(
    error.message,
  );

export type WorkspaceSizing = {
  /** The selected size, or null when resizing is not enabled for the user. */
  size: CloudWorkspaceSize | null;
  /** The size the workspace had before this connection, when known. */
  current: WorkspaceResources | undefined;
  /** The size this connection asked E2B to resume the workspace with. */
  requested?: WorkspaceResources;
  /** The requested memory exceeds the selected size after an OOM kill. */
  memoryGrowth?: boolean;
  /**
   * Read the size the workspace resumed with: another request may have
   * resumed it first, at another size.
   */
  confirm?: boolean;
  /** Look for out-of-memory kills now that the workspace is connected. */
  observe: boolean;
};

const sizeOf = (size: CloudWorkspaceSize | null) =>
  CLOUD_WORKSPACE_SIZES[size ?? "standard"];

const knownResources = (
  value: Partial<WorkspaceResources> | null | undefined,
): WorkspaceResources | undefined => {
  const cpuCount = value?.cpuCount;
  const memoryMB = value?.memoryMB;
  return Number.isSafeInteger(cpuCount) &&
    Number.isSafeInteger(memoryMB) &&
    cpuCount! > 0 &&
    memoryMB! > 0
    ? { cpuCount: cpuCount!, memoryMB: memoryMB! }
    : undefined;
};

const sizeFields = (
  size: CloudWorkspaceSize,
  from: WorkspaceResources,
  to: WorkspaceResources,
  memoryGrowth: boolean,
) => ({
  size_setting: size,
  from_cpu_count: from.cpuCount,
  from_memory_mb: from.memoryMB,
  to_cpu_count: to.cpuCount,
  to_memory_mb: to.memoryMB,
  memory_growth: memoryGrowth,
});

/**
 * Connects to an existing workspace, resuming a paused one at the selected
 * size, and with grown memory after an out-of-memory kill. The size is only
 * awaited before resuming a paused workspace: a running one keeps its size.
 */
export async function connectAtWorkspaceSize<T>(options: {
  userId: string;
  sandboxId: string;
  paused: boolean;
  current: Partial<WorkspaceResources> | undefined;
  size: Promise<CloudWorkspaceSize | null>;
  connect: (onResume?: WorkspaceResources) => Promise<T>;
}): Promise<{ sandbox: T; sizing: WorkspaceSizing }> {
  const current = knownResources(options.current);
  if (!options.paused) {
    const sandbox = await options.connect();
    return {
      sandbox,
      sizing: { size: await options.size, current, observe: true },
    };
  }
  const size = await options.size;
  const sizing: WorkspaceSizing = {
    size,
    current,
    confirm: true,
    observe: true,
  };
  if (!size || !current) return { sandbox: await options.connect(), sizing };
  const state = await readSizeState(options.sandboxId);
  const requested = state.fixedSize
    ? undefined
    : resumeResources(current, size, state.growMemory === true);
  if (!requested) return { sandbox: await options.connect(), sizing };
  const memoryGrowth =
    requested.memoryMB > Math.max(current.memoryMB, sizeOf(size).memoryMB);
  try {
    const sandbox = await options.connect(requested);
    return { sandbox, sizing: { ...sizing, requested, memoryGrowth } };
  } catch (error) {
    if (!isWorkspaceSizeRefusal(error)) throw error;
    const fixedSize = isFixedSizeRefusal(error);
    if (fixedSize)
      await updateSizeState(options.sandboxId, { fixedSize }).catch(() => {});
    phLogger.event("cloud_workspace_resize_refused", {
      userId: options.userId,
      ...sizeFields(size, current, requested, memoryGrowth),
      refusal: fixedSize ? "fixed_size_template" : "other",
    });
  }
  return { sandbox: await options.connect(), sizing };
}

/**
 * Creates a workspace at the selected size. A template that cannot take the
 * size refuses before creating anything, so it is created at its own size.
 */
export async function createAtWorkspaceSize<T>(
  size: CloudWorkspaceSize | null,
  create: (resources?: WorkspaceResources) => Promise<T>,
): Promise<{ sandbox: T; sizing: WorkspaceSizing }> {
  const sizing = {
    size,
    current: CLOUD_WORKSPACE_SIZES.standard,
    observe: false,
  };
  if (size !== "performance") return { sandbox: await create(), sizing };
  const requested = sizeOf(size);
  try {
    return {
      sandbox: await create(requested),
      sizing: { ...sizing, current: requested },
    };
  } catch (error) {
    if (!isWorkspaceSizeRefusal(error)) throw error;
  }
  return { sandbox: await create(), sizing };
}

type SizedSandbox = Pick<Sandbox, "sandboxId" | "commands" | "getMetrics"> & {
  getInfo?: Sandbox["getInfo"];
};

// The size and resources of each tracked workspace client, for observing it
// again when its run ends.
const tracked = new WeakMap<
  object,
  { size: CloudWorkspaceSize; resources: WorkspaceResources }
>();

/**
 * Records the size a connected workspace's time is charged at, then, in the
 * background, confirms the size a paused workspace resumed with and looks for
 * out-of-memory kills. Charging starts at the size before any resize, since
 * E2B ignores a size while another request is already resuming the workspace.
 */
export function trackWorkspaceSize(
  userId: string,
  sandbox: SizedSandbox,
  sizing: WorkspaceSizing,
): void {
  const selected = sizing.size ?? "standard";
  const known = sizing.current ?? CLOUD_WORKSPACE_SIZES.standard;
  rememberE2BSandboxBilledResources(sandbox, billedResources(known, selected));
  const size = sizing.size;
  if (!size) return;
  if (sizing.current) tracked.set(sandbox, { size, resources: sizing.current });
  void (async () => {
    const actual =
      sizing.confirm && sizing.current
        ? await readResources(sandbox)
        : sizing.current;
    if (actual && sizing.confirm) {
      rememberE2BSandboxBilledResources(
        sandbox,
        billedResources(actual, selected),
      );
      tracked.set(sandbox, { size, resources: actual });
    }
    if (sizing.requested && sizing.current)
      phLogger.event("cloud_workspace_resized", {
        userId,
        ...sizeFields(
          size,
          sizing.current,
          sizing.requested,
          sizing.memoryGrowth === true,
        ),
        applied:
          actual?.cpuCount === sizing.requested.cpuCount &&
          actual.memoryMB === sizing.requested.memoryMB,
      });
    const resources = actual ?? sizing.current;
    if (sizing.observe && resources)
      await observeWorkspaceMemory(userId, sandbox, size, resources);
  })().catch(() => {});
}

const RUN_END_OBSERVE_WAIT_MS = 5_000;

/**
 * Looks for out-of-memory kills from the run that is ending, before the
 * workspace pauses, so its next resume can already grow. Waits at most a few
 * seconds and never throws.
 */
export async function observeWorkspaceMemoryAtRunEnd(
  userId: string,
  sandbox: object | null,
): Promise<void> {
  const entry = sandbox && tracked.get(sandbox);
  if (!entry) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    observeWorkspaceMemory(
      userId,
      sandbox as SizedSandbox,
      entry.size,
      entry.resources,
    ),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, RUN_END_OBSERVE_WAIT_MS);
    }),
  ]).finally(() => clearTimeout(timer));
}

const OBSERVE_TIMEOUT_MS = 10_000;

async function readResources(
  sandbox: SizedSandbox,
): Promise<WorkspaceResources | undefined> {
  try {
    return knownResources(
      await sandbox.getInfo?.({ requestTimeoutMs: OBSERVE_TIMEOUT_MS }),
    );
  } catch {
    return undefined;
  }
}

const OOM_KILLS_COMMAND = "awk '/^oom_kill /{print $2}' /proc/vmstat";
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Records out-of-memory kills so the next resume grows the workspace's memory,
 * and reports peak memory when a workspace had a kill, or daily while it runs
 * larger than standard. Never throws.
 */
export async function observeWorkspaceMemory(
  userId: string,
  sandbox: SizedSandbox,
  size: CloudWorkspaceSize,
  resources: WorkspaceResources,
  now = Date.now(),
): Promise<void> {
  try {
    const result = await sandbox.commands.run(OOM_KILLS_COMMAND, {
      timeoutMs: OBSERVE_TIMEOUT_MS,
      requestTimeoutMs: OBSERVE_TIMEOUT_MS,
    });
    const total = count(result.stdout.trim());
    if (total === undefined) return;
    const state = await readSizeState(sandbox.sandboxId);
    const seen = state.oomKills ?? 0;
    // The counter survives pause and resume but restarts on a cold boot.
    const newKills = total >= seen ? total - seen : total;
    const canGrow = resources.memoryMB < GROWN_MEMORY_MB;
    const growMemory = canGrow && (state.growMemory === true || newKills > 0);
    const larger = resources.memoryMB > CLOUD_WORKSPACE_SIZES.standard.memoryMB;
    const report =
      newKills > 0 || (larger && now - (state.reportedAt ?? 0) >= DAY_MS);
    if (
      report ||
      total !== state.oomKills ||
      growMemory !== (state.growMemory === true)
    )
      await updateSizeState(sandbox.sandboxId, {
        oomKills: total,
        growMemory,
        ...(report && { reportedAt: now }),
      });
    if (!report) return;
    const metrics = await sandbox
      .getMetrics({
        start: new Date(now - DAY_MS),
        requestTimeoutMs: OBSERVE_TIMEOUT_MS,
      })
      .catch(() => []);
    const used = metrics
      .map((sample) => sample.memUsed)
      .filter((bytes) => Number.isFinite(bytes));
    phLogger.event("cloud_workspace_memory_observed", {
      userId,
      size_setting: size,
      cpu_count: resources.cpuCount,
      memory_mb: resources.memoryMB,
      oom_kills_total: total,
      new_oom_kills: newKills,
      memory_growth_pending: growMemory,
      peak_memory_used_mb: used.length
        ? Math.round(Math.max(...used) / 2 ** 20)
        : null,
      metric_samples: used.length,
    });
  } catch {
    /* Observation must never affect the run. */
  }
}
