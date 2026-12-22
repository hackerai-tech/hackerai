import { toSubagentHandle } from "./agent-handle";
import {
  MAX_SUBAGENT_DEPENDENCY_IDS,
  SUBAGENT_TERMINAL_STATUSES,
  type SubagentStatus,
  type SubagentWorkItemStatus,
} from "./contracts";

/**
 * Deterministic readiness metadata for a parent run's work ledger. It never
 * starts or cancels a child. delegate_task remains the creation boundary and
 * enforces dependency_ids before creating a dependent child.
 */
export type WorkScheduleState =
  "ready" | "waiting" | "blocked" | "in_progress" | "completed";

export type WorkScheduleBlockedReason =
  | { code: "run_ended"; run_status: SubagentStatus }
  | { code: "self_reported" }
  | { code: "missing_dependency"; dependency_ids: string[] }
  | { code: "dependency_cycle"; dependency_ids: string[] }
  | { code: "dependency_blocked"; dependency_ids: string[] };

export type WorkScheduleInput = {
  id: string;
  /** The child's self-reported ledger status. */
  status: SubagentWorkItemStatus;
  /** Legacy rows have no explicit dependency IDs. */
  dependency_ids?: readonly string[];
  /** The durable run status, when known, is authoritative for completion. */
  run_status?: SubagentStatus;
  created_at?: number;
};

export type WorkScheduleEntry = {
  id: string;
  state: WorkScheduleState;
  /** Deduplicated; resolved to row IDs where possible, otherwise as supplied. */
  dependency_ids: string[];
  /** Resolved dependencies that have not completed yet. */
  waiting_on: string[];
  blocked_reasons: WorkScheduleBlockedReason[];
};

export type WorkDependencyGate = {
  ready: boolean;
  dependency_ids: string[];
  missing: string[];
  waiting: string[];
  blocked: string[];
};

/**
 * Resolve a dependency reference to a known row ID by exact ID first, then by
 * an unambiguous short agent handle. Unresolved references are kept verbatim so
 * the scheduler reports them as missing rather than silently dropping them.
 */
export const resolveWorkItemDependencyIds = (
  references: readonly string[],
  knownIds: readonly string[],
): string[] => {
  if (references.length === 0) return [];
  const exact = new Set(knownIds);
  const byHandle = new Map<string, string[]>();
  for (const id of knownIds) {
    const handle = toSubagentHandle(id);
    byHandle.set(handle, [...(byHandle.get(handle) ?? []), id]);
  }
  const resolved = references.map((reference) => {
    const trimmed = reference.trim();
    if (exact.has(trimmed)) return trimmed;
    const matches = byHandle.get(trimmed) ?? [];
    return matches.length === 1 ? matches[0] : trimmed;
  });
  return [...new Set(resolved.filter((id) => id.length > 0))];
};

const compareRows = (a: WorkScheduleInput, b: WorkScheduleInput): number =>
  (a.created_at ?? 0) - (b.created_at ?? 0) ||
  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

const isRunEndedUnsuccessfully = (row: WorkScheduleInput): boolean =>
  row.run_status !== undefined &&
  row.run_status !== "completed" &&
  SUBAGENT_TERMINAL_STATUSES.has(row.run_status);

const isDone = (row: WorkScheduleInput): boolean =>
  row.run_status !== undefined
    ? row.run_status === "completed"
    : row.status === "completed";

export const scheduleWorkLedger = (
  rows: readonly WorkScheduleInput[],
): WorkScheduleEntry[] => {
  const ordered: WorkScheduleInput[] = [];
  const seen = new Set<string>();
  for (const row of [...rows].sort(compareRows)) {
    if (seen.has(row.id)) continue;
    seen.add(row.id);
    ordered.push(row);
  }
  const rank = new Map(ordered.map((row, index) => [row.id, index]));
  const byId = new Map(ordered.map((row) => [row.id, row]));
  const knownIds = ordered.map((row) => row.id);

  const dependencies = new Map(
    ordered.map((row) => [
      row.id,
      resolveWorkItemDependencyIds(row.dependency_ids ?? [], knownIds),
    ]),
  );
  const edges = (id: string): string[] =>
    (dependencies.get(id) ?? []).filter((dependency) => byId.has(dependency));

  const reachable = new Map<string, Set<string>>();
  for (const id of knownIds) {
    const visited = new Set<string>();
    const stack = [...edges(id)];
    while (stack.length > 0) {
      const next = stack.pop()!;
      if (visited.has(next)) continue;
      visited.add(next);
      stack.push(...edges(next));
    }
    reachable.set(id, visited);
  }
  const cycleMembers = (id: string): string[] =>
    reachable.get(id)!.has(id)
      ? knownIds.filter(
          (other) =>
            reachable.get(id)!.has(other) && reachable.get(other)!.has(id),
        )
      : [];

  const entries = new Map<string, WorkScheduleEntry>();
  const evaluate = (id: string): WorkScheduleEntry => {
    const cached = entries.get(id);
    if (cached) return cached;
    const row = byId.get(id)!;
    const dependencyIds = dependencies.get(id)!;
    const cycle = cycleMembers(id);
    const missing = dependencyIds.filter((dependency) => !byId.has(dependency));
    // Cycle members are evaluated without recursing into their own cycle, so
    // recursion only follows acyclic paths and always terminates.
    const external = edges(id).filter(
      (dependency) => !cycle.includes(dependency),
    );
    const externalEntries = external.map(evaluate);
    const waitingOn = edges(id).filter(
      (dependency) =>
        !(cycle.includes(dependency)
          ? isDone(byId.get(dependency)!)
          : entries.get(dependency)!.state === "completed"),
    );

    const reasons: WorkScheduleBlockedReason[] = [];
    if (isRunEndedUnsuccessfully(row)) {
      reasons.push({ code: "run_ended", run_status: row.run_status! });
    }
    if (row.status === "blocked") reasons.push({ code: "self_reported" });
    if (missing.length > 0) {
      reasons.push({ code: "missing_dependency", dependency_ids: missing });
    }
    if (cycle.length > 0) {
      reasons.push({ code: "dependency_cycle", dependency_ids: cycle });
    }
    const blockedDependencies = externalEntries
      .filter((entry) => entry.state === "blocked")
      .map((entry) => entry.id);
    if (blockedDependencies.length > 0) {
      reasons.push({
        code: "dependency_blocked",
        dependency_ids: blockedDependencies,
      });
    }

    const state: WorkScheduleState = isDone(row)
      ? "completed"
      : reasons.length > 0
        ? "blocked"
        : row.status === "in_progress" || row.status === "completed"
          ? "in_progress"
          : waitingOn.length > 0
            ? "waiting"
            : "ready";
    const entry: WorkScheduleEntry = {
      id,
      state,
      dependency_ids: dependencyIds,
      waiting_on: state === "completed" ? [] : waitingOn,
      blocked_reasons: state === "completed" ? [] : reasons,
    };
    entries.set(id, entry);
    return entry;
  };

  return ordered
    .map((row) => evaluate(row.id))
    .sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
};

/**
 * Check dependencies before creating a child. This keeps dependency metadata
 * from becoming a decorative field while leaving the existing ledger rows
 * readable by older callers.
 */
export const checkWorkDependencyGate = (
  rows: readonly WorkScheduleInput[],
  references: readonly string[],
): WorkDependencyGate => {
  const knownIds = rows.map((row) => row.id);
  const dependencyIds = resolveWorkItemDependencyIds(references, knownIds);
  const schedule = scheduleWorkLedger(rows);
  const byId = new Map(schedule.map((entry) => [entry.id, entry]));
  const missing = dependencyIds.filter((id) => !byId.has(id));
  const waiting = dependencyIds.filter((id) => {
    const state = byId.get(id)?.state;
    return state !== undefined && state !== "completed" && state !== "blocked";
  });
  const blocked = dependencyIds.filter(
    (id) => byId.get(id)?.state === "blocked",
  );
  return {
    ready: missing.length === 0 && waiting.length === 0 && blocked.length === 0,
    dependency_ids: dependencyIds,
    missing,
    waiting,
    blocked,
  };
};

type ParentWorkLedgerItem = {
  subagent_id: string;
  owner: string;
  status: SubagentWorkItemStatus;
  dependencies: string[];
  dependency_ids?: string[];
  refs: string[];
  claims: Array<{ claim: string; provenance: string }>;
  assessed_scope: string[];
  unassessed_scope: string[];
  artifacts: Array<{ path: string; description?: string }>;
  created_at?: number;
  updated_at: number;
};

/**
 * Shape the persisted ledger for list_agents. Only fields already exposed by
 * that tool are copied (never objective_checkpoint), and every known row ID is
 * replaced by the parent-scoped agent handle.
 */
export const toParentWorkLedgerOutput = (
  items: readonly ParentWorkLedgerItem[],
  runStatuses: ReadonlyMap<string, SubagentStatus>,
) => {
  const itemsById = new Map(items.map((item) => [item.subagent_id, item]));
  const schedule = scheduleWorkLedger(
    items.map((item) => ({
      id: item.subagent_id,
      status: item.status,
      dependency_ids: (item.dependency_ids ?? []).slice(
        0,
        MAX_SUBAGENT_DEPENDENCY_IDS,
      ),
      run_status: runStatuses.get(item.subagent_id),
      created_at: item.created_at,
    })),
  );
  const handle = (id: string): string =>
    itemsById.has(id) ? toSubagentHandle(id) : id;
  return schedule.map((entry) => {
    const item = itemsById.get(entry.id)!;
    return {
      agent_id: toSubagentHandle(item.subagent_id),
      owner: item.owner,
      status: item.status,
      dependencies: item.dependencies,
      dependency_ids: entry.dependency_ids.map(handle),
      refs: item.refs,
      claims: item.claims,
      assessed_scope: item.assessed_scope,
      unassessed_scope: item.unassessed_scope,
      artifacts: item.artifacts,
      updated_at: item.updated_at,
      schedule: {
        state: entry.state,
        waiting_on: entry.waiting_on.map(handle),
        blocked_reasons: entry.blocked_reasons.map((reason) =>
          "dependency_ids" in reason
            ? { ...reason, dependency_ids: reason.dependency_ids.map(handle) }
            : reason,
        ),
      },
    };
  });
};
