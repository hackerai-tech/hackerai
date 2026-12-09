/**
 * Cloud workspace sizes. Templates are built at the standard size and can
 * grow to the ceiling. E2B applies a new size only when it creates or resumes
 * a workspace: CPU can go up or down, memory only up. Workspaces from older
 * fixed-size builds keep their size.
 */
export type CloudWorkspaceSize = "standard" | "performance";

/** Gates the size setting and memory growth after out-of-memory kills. */
export const CLOUD_WORKSPACE_RESIZING_FLAG = "cloud-workspace-resizing";
export type WorkspaceResources = { cpuCount: number; memoryMB: number };

export const CLOUD_WORKSPACE_SIZES = {
  standard: { cpuCount: 4, memoryMB: 4096 },
  // Failures are memory, not CPU, so Performance adds only memory.
  performance: { cpuCount: 4, memoryMB: 8192 },
} as const satisfies Record<CloudWorkspaceSize, WorkspaceResources>;

/**
 * The template ceiling: the largest size any workspace can reach. CPU keeps
 * headroom beyond the offered sizes, since only workspaces created from a
 * template can use its ceiling.
 */
export const CLOUD_WORKSPACE_MAX_RESOURCES = {
  cpuCount: 8,
  memoryMB: 8192,
} as const satisfies WorkspaceResources;

/** Template build sizes: workspaces start standard and can grow to the ceiling. */
export const CLOUD_WORKSPACE_TEMPLATE_RESOURCES = {
  ...CLOUD_WORKSPACE_SIZES.standard,
  maxCpuCount: CLOUD_WORKSPACE_MAX_RESOURCES.cpuCount,
  maxMemoryMB: CLOUD_WORKSPACE_MAX_RESOURCES.memoryMB,
} as const;

/** Memory a workspace resumes with after Linux killed a process for lack of it. */
export const GROWN_MEMORY_MB = CLOUD_WORKSPACE_MAX_RESOURCES.memoryMB;

export function isCloudWorkspaceSize(
  value: unknown,
): value is CloudWorkspaceSize {
  return value === "standard" || value === "performance";
}

/**
 * Resources to resume a paused workspace with, or undefined to keep its own.
 * CPU follows the selected size; memory never shrinks.
 */
export function resumeResources(
  current: WorkspaceResources,
  selected: CloudWorkspaceSize,
  growMemory: boolean,
): WorkspaceResources | undefined {
  const target = CLOUD_WORKSPACE_SIZES[selected];
  const next = {
    cpuCount: target.cpuCount,
    memoryMB: Math.max(
      current.memoryMB,
      target.memoryMB,
      growMemory ? GROWN_MEMORY_MB : 0,
    ),
  };
  return next.cpuCount === current.cpuCount &&
    next.memoryMB === current.memoryMB
    ? undefined
    : next;
}

/**
 * Sandbox time is charged for what runs, capped at the selected size, so
 * memory added after an out-of-memory kill and the larger size of a workspace
 * switched back to standard are not charged.
 */
export function billedResources(
  actual: WorkspaceResources,
  selected: CloudWorkspaceSize,
): WorkspaceResources {
  const cap = CLOUD_WORKSPACE_SIZES[selected];
  return {
    cpuCount: Math.min(actual.cpuCount, cap.cpuCount),
    memoryMB: Math.min(actual.memoryMB, cap.memoryMB),
  };
}

const billed = new WeakMap<object, WorkspaceResources>();

/** Record the size a connected sandbox's runtime is charged at. */
export function rememberE2BSandboxBilledResources(
  sandbox: object,
  resources: WorkspaceResources,
): void {
  billed.set(sandbox, resources);
}

/** The charged size, or standard when sizing was not resolved for it. */
export function getE2BSandboxBilledResources(
  sandbox: object | null,
): WorkspaceResources {
  return (sandbox && billed.get(sandbox)) ?? CLOUD_WORKSPACE_SIZES.standard;
}
