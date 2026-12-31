/**
 * @jest-environment node
 */

import fs from "node:fs";
import path from "node:path";

const mockSetConvexUrl = jest.fn();
const mockRunAutomaticWorkspaceBackup = jest.fn(async () => ({
  outcome: "verified",
  verifiedBackupCount: 1,
  rotatedCount: 0,
  durationMs: 1200,
}));
const mockSweepExpiredAndOrphanBackups = jest.fn(async () => ({
  scanned: 1,
  deleted: 1,
  skippedHeld: 0,
  skippedInUse: 0,
  failed: 0,
}));

jest.mock("@trigger.dev/sdk", () => ({
  task: (def: { run: (...args: unknown[]) => unknown }) => def,
  schedules: {
    task: (def: { run: (...args: unknown[]) => unknown }) => def,
  },
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

jest.mock("@/lib/db/convex-client", () => ({
  setConvexUrl: (...args: unknown[]) => mockSetConvexUrl(...args),
}));

jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    flush: jest.fn(async () => undefined),
  },
}));

jest.mock("@/lib/cloud-backups/backup-runner", () => ({
  runAutomaticWorkspaceBackup: (...args: unknown[]) =>
    mockRunAutomaticWorkspaceBackup(...args),
}));

jest.mock("@/lib/cloud-backups/cleanup", () => ({
  sweepExpiredAndOrphanBackups: (...args: unknown[]) =>
    mockSweepExpiredAndOrphanBackups(...args),
}));

import { cloudWorkspaceBackupTask } from "../cloud-workspace-backup";
import { cloudWorkspaceBackupCleanupTask } from "../cloud-workspace-backup-cleanup";

describe("cloud workspace backup Trigger tasks", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("cloudWorkspaceBackupTask applies payload.convexUrl before running backup", async () => {
    const taskDef = cloudWorkspaceBackupTask as unknown as {
      run: (payload: unknown, meta: unknown) => Promise<unknown>;
    };
    const convexUrl = "https://pr-3488-preview.convex.cloud";

    await taskDef.run(
      {
        userId: "user-1",
        sandboxId: "sbx-123",
        region: "eu-central-1",
        utcDay: "2026-12-30",
        convexUrl,
      },
      {
        ctx: {
          environment: { type: "PREVIEW" },
          run: { region: "eu-central-1" },
        },
      },
    );

    expect(mockSetConvexUrl).toHaveBeenCalledWith(convexUrl);
    expect(mockRunAutomaticWorkspaceBackup).toHaveBeenCalledTimes(1);
    expect(mockSetConvexUrl.mock.invocationCallOrder[0]).toBeLessThan(
      mockRunAutomaticWorkspaceBackup.mock.invocationCallOrder[0],
    );
  });

  test("cloudWorkspaceBackupCleanupTask enables record convexUrl override on PREVIEW only", async () => {
    const cleanupDef = cloudWorkspaceBackupCleanupTask as unknown as {
      run: (payload: unknown, meta: unknown) => Promise<unknown>;
    };

    await cleanupDef.run({}, { ctx: { environment: { type: "PREVIEW" } } });
    expect(mockSweepExpiredAndOrphanBackups).toHaveBeenLastCalledWith({
      allowRecordConvexUrl: true,
    });

    await cleanupDef.run({}, { ctx: { environment: { type: "PRODUCTION" } } });
    expect(mockSweepExpiredAndOrphanBackups).toHaveBeenLastCalledWith({
      allowRecordConvexUrl: false,
    });
  });

  test("agent-long requires real Cloud workspace usage and forwards convexUrl and runStartedAtMs", () => {
    const agentLongSrc = fs.readFileSync(
      path.join(process.cwd(), "trigger/agent-long.ts"),
      "utf8",
    );
    expect(agentLongSrc).toContain("usedCloudSandboxId !== null");
    expect(agentLongSrc).toContain("!(isCloudSandboxUnavailable?.() ?? false)");
    expect(agentLongSrc).toContain(
      "runStartedAtMs: ctx.run.createdAt.getTime()",
    );
    expect(agentLongSrc).toContain("convexUrl: payload.convexUrl");
  });
});
