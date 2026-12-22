import { describe, expect, it } from "@jest/globals";

import type { SubagentStatus } from "../contracts";
import {
  checkWorkDependencyGate,
  resolveWorkItemDependencyIds,
  scheduleWorkLedger,
  toParentWorkLedgerOutput,
  type WorkScheduleInput,
} from "../work-ledger-scheduler";

const A = "sa_aaaaaaaa0000000001";
const B = "sa_bbbbbbbb0000000002";
const C = "sa_cccccccc0000000003";
const D = "sa_dddddddd0000000004";

const byId = (rows: WorkScheduleInput[]) =>
  Object.fromEntries(
    scheduleWorkLedger(rows).map((entry) => [entry.id, entry]),
  );

describe("scheduleWorkLedger", () => {
  it("derives states for legacy rows that have no dependency IDs or run status", () => {
    const schedule = byId([
      { id: A, status: "pending", created_at: 1 },
      { id: B, status: "in_progress", created_at: 2 },
      { id: C, status: "completed", created_at: 3 },
      { id: D, status: "blocked", created_at: 4 },
    ]);

    expect(schedule[A]).toEqual({
      id: A,
      state: "ready",
      dependency_ids: [],
      waiting_on: [],
      blocked_reasons: [],
    });
    expect(schedule[B].state).toBe("in_progress");
    expect(schedule[C].state).toBe("completed");
    expect(schedule[D]).toMatchObject({
      state: "blocked",
      blocked_reasons: [{ code: "self_reported" }],
    });
  });

  it("marks a dependent ready only after its dependency's run completes", () => {
    const dependent: WorkScheduleInput = {
      id: B,
      status: "pending",
      dependency_ids: [A],
      run_status: "running",
      created_at: 2,
    };

    const active = byId([
      { id: A, status: "in_progress", run_status: "running", created_at: 1 },
      dependent,
    ]);
    expect(active[A].state).toBe("in_progress");
    expect(active[B]).toMatchObject({
      state: "waiting",
      waiting_on: [A],
      blocked_reasons: [],
    });

    // A self-reported completed ledger is not enough while the run is still
    // finalizing; its result has not reached the parent yet.
    const finalizing = byId([
      { id: A, status: "completed", run_status: "finalizing", created_at: 1 },
      dependent,
    ]);
    expect(finalizing[A].state).toBe("in_progress");
    expect(finalizing[B].state).toBe("waiting");

    const done = byId([
      { id: A, status: "in_progress", run_status: "completed", created_at: 1 },
      dependent,
    ]);
    expect(done[A].state).toBe("completed");
    expect(done[B]).toMatchObject({ state: "ready", waiting_on: [] });
  });

  it("keeps an in-progress dependent in progress while reporting what it waits on", () => {
    const schedule = byId([
      { id: A, status: "pending", run_status: "queued", created_at: 1 },
      {
        id: B,
        status: "in_progress",
        dependency_ids: [A],
        run_status: "running",
        created_at: 2,
      },
    ]);
    expect(schedule[B]).toMatchObject({
      state: "in_progress",
      waiting_on: [A],
    });
  });

  it("blocks instead of readying a row whose dependency is missing", () => {
    const schedule = byId([
      { id: A, status: "completed", run_status: "completed", created_at: 1 },
      {
        id: B,
        status: "pending",
        dependency_ids: [A, "sa_unknown1", "sa_unknown1"],
        created_at: 2,
      },
    ]);
    expect(schedule[B]).toEqual({
      id: B,
      state: "blocked",
      dependency_ids: [A, "sa_unknown1"],
      waiting_on: [],
      blocked_reasons: [
        { code: "missing_dependency", dependency_ids: ["sa_unknown1"] },
      ],
    });
  });

  it("blocks cycle members and rows that depend on a cycle", () => {
    const schedule = byId([
      { id: A, status: "pending", dependency_ids: [B], created_at: 1 },
      { id: B, status: "pending", dependency_ids: [A], created_at: 2 },
      { id: C, status: "pending", dependency_ids: [A], created_at: 3 },
      { id: D, status: "pending", dependency_ids: [D], created_at: 4 },
    ]);

    for (const id of [A, B]) {
      expect(schedule[id]).toMatchObject({
        state: "blocked",
        blocked_reasons: [{ code: "dependency_cycle", dependency_ids: [A, B] }],
      });
    }
    expect(schedule[C]).toMatchObject({
      state: "blocked",
      waiting_on: [A],
      blocked_reasons: [{ code: "dependency_blocked", dependency_ids: [A] }],
    });
    expect(schedule[D]).toMatchObject({
      state: "blocked",
      blocked_reasons: [{ code: "dependency_cycle", dependency_ids: [D] }],
    });
  });

  it("propagates a dependency whose run ended without completing", () => {
    const schedule = byId([
      { id: A, status: "in_progress", run_status: "timed_out", created_at: 1 },
      { id: B, status: "pending", dependency_ids: [A], created_at: 2 },
      { id: C, status: "pending", dependency_ids: [B], created_at: 3 },
    ]);
    expect(schedule[A]).toMatchObject({
      state: "blocked",
      blocked_reasons: [{ code: "run_ended", run_status: "timed_out" }],
    });
    expect(schedule[B].blocked_reasons).toEqual([
      { code: "dependency_blocked", dependency_ids: [A] },
    ]);
    expect(schedule[C].blocked_reasons).toEqual([
      { code: "dependency_blocked", dependency_ids: [B] },
    ]);
  });

  it("returns identical output in creation order regardless of input order", () => {
    const rows: WorkScheduleInput[] = [
      { id: D, status: "pending", dependency_ids: [C], created_at: 5 },
      { id: C, status: "pending", dependency_ids: [B], created_at: 5 },
      { id: B, status: "pending", dependency_ids: [C], created_at: 2 },
      { id: A, status: "completed", created_at: 1 },
    ];
    const expected = scheduleWorkLedger(rows);

    expect(expected.map((entry) => entry.id)).toEqual([A, B, C, D]);
    expect(scheduleWorkLedger([...rows].reverse())).toEqual(expected);
    expect(scheduleWorkLedger([rows[2], rows[0], rows[3], rows[1]])).toEqual(
      expected,
    );
    expect(expected[1].blocked_reasons).toEqual([
      { code: "dependency_cycle", dependency_ids: [B, C] },
    ]);
  });
});

describe("resolveWorkItemDependencyIds", () => {
  it("resolves exact IDs and unambiguous handles, keeping unknown references", () => {
    const colliding = "sa_aaaaaaaa9999999999";
    expect(
      resolveWorkItemDependencyIds(
        ["sa_bbbbbbbb", B, "sa_aaaaaaaa", " sa_missing ", ""],
        [A, B, colliding],
      ),
    ).toEqual([B, "sa_aaaaaaaa", "sa_missing"]);
  });
});

describe("checkWorkDependencyGate", () => {
  it("allows creation only after every dependency is terminal-successful", () => {
    const rows: WorkScheduleInput[] = [
      { id: A, status: "in_progress", run_status: "running", created_at: 1 },
      { id: B, status: "completed", run_status: "completed", created_at: 2 },
    ];
    expect(checkWorkDependencyGate(rows, [A])).toMatchObject({
      ready: false,
      waiting: [A],
      missing: [],
      blocked: [],
    });
    expect(checkWorkDependencyGate(rows, [B])).toMatchObject({
      ready: true,
      dependency_ids: [B],
    });
    expect(checkWorkDependencyGate(rows, ["sa_missing"])).toMatchObject({
      ready: false,
      missing: ["sa_missing"],
    });
  });

  it("keeps failed and cyclic dependencies from unblocking a child", () => {
    const rows: WorkScheduleInput[] = [
      {
        id: A,
        status: "in_progress",
        run_status: "timed_out",
        dependency_ids: [B],
        created_at: 1,
      },
      {
        id: B,
        status: "pending",
        dependency_ids: [A],
        created_at: 2,
      },
    ];
    expect(checkWorkDependencyGate(rows, [A])).toMatchObject({
      ready: false,
      blocked: [A],
    });
    expect(checkWorkDependencyGate(rows, [B])).toMatchObject({
      ready: false,
      blocked: [B],
    });
  });
});

describe("toParentWorkLedgerOutput", () => {
  const baseItem = {
    owner: "Worker",
    dependencies: ["needs the login flow mapped"],
    refs: ["/tmp/ref.txt"],
    claims: [],
    assessed_scope: [],
    unassessed_scope: [],
    artifacts: [],
    updated_at: 10,
  };

  it("exposes handles, schedule state and existing fields without private checkpoints", () => {
    const output = toParentWorkLedgerOutput(
      [
        {
          ...baseItem,
          subagent_id: B,
          status: "pending",
          dependency_ids: [A, "sa_gone"],
          created_at: 2,
          objective_checkpoint: "private child checkpoint",
        } as Parameters<typeof toParentWorkLedgerOutput>[0][number],
        // Legacy row: no dependency_ids or created_at.
        { ...baseItem, subagent_id: A, status: "in_progress" },
      ],
      new Map<string, SubagentStatus>([
        [A, "running"],
        [B, "running"],
      ]),
    );

    expect(output).toEqual([
      {
        agent_id: "sa_aaaaaaaa",
        owner: "Worker",
        status: "in_progress",
        dependencies: ["needs the login flow mapped"],
        dependency_ids: [],
        refs: ["/tmp/ref.txt"],
        claims: [],
        assessed_scope: [],
        unassessed_scope: [],
        artifacts: [],
        updated_at: 10,
        schedule: { state: "in_progress", waiting_on: [], blocked_reasons: [] },
      },
      {
        agent_id: "sa_bbbbbbbb",
        owner: "Worker",
        status: "pending",
        dependencies: ["needs the login flow mapped"],
        dependency_ids: ["sa_aaaaaaaa", "sa_gone"],
        refs: ["/tmp/ref.txt"],
        claims: [],
        assessed_scope: [],
        unassessed_scope: [],
        artifacts: [],
        updated_at: 10,
        schedule: {
          state: "blocked",
          waiting_on: ["sa_aaaaaaaa"],
          blocked_reasons: [
            { code: "missing_dependency", dependency_ids: ["sa_gone"] },
          ],
        },
      },
    ]);
    expect(JSON.stringify(output)).not.toContain("private child checkpoint");
    expect(JSON.stringify(output)).not.toContain(A);
  });
});
