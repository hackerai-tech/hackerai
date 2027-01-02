/**
 * @jest-environment node
 */

jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: jest.fn(),
}));

jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(),
  phLogger: { event: jest.fn(), flush: jest.fn(async () => {}) },
}));

jest.mock("@/lib/suspensions", () => ({
  assertUserCanAccessChatHistory: jest.fn(async () => {}),
  assertUserCanMakeCostIncurringRequest: jest.fn(async () => {}),
}));

jest.mock("@/lib/evidence-holds", () => ({
  getEvidenceHoldRefusal: jest.fn(async () => null),
  claimEvidenceDeletion: jest.fn(async () => ({
    release: jest.fn(async () => {}),
  })),
  evidenceHoldResponse: jest.fn(
    () =>
      new Response(JSON.stringify({ code: "EVIDENCE_HOLD" }), { status: 403 }),
  ),
}));

jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: jest.fn(),
}));

jest.mock("@/lib/ai/tools/utils/cloud-workspace-guard", () => {
  const actual = jest.requireActual(
    "@/lib/ai/tools/utils/cloud-workspace-guard",
  );
  return {
    ...actual,
    readCloudWorkspaceState: jest.fn(async () => ({
      version: 1,
      phase: "e2b",
      token: "tok",
      sourceId: "sbx-111111",
      destinationId: "sbx-111111",
      region: "us-east-1",
    })),
  };
});

jest.mock("@/lib/cloud-backups/restore", () => {
  const actual = jest.requireActual("@/lib/cloud-backups/restore");
  return {
    ...actual,
    restoreWorkspaceBackupAsNewCopy: jest.fn(),
    switchToRestoredWorkspace: jest.fn(),
  };
});

jest.mock("@/lib/cloud-backups/restored-copies", () => ({
  ...jest.requireActual("@/lib/cloud-backups/restored-copies"),
  deleteRestoredCopy: jest.fn(async () => {}),
}));

jest.mock("@/lib/cloud-backups/cleanup", () => {
  const actual = jest.requireActual("@/lib/cloud-backups/cleanup");
  return {
    ...actual,
    deleteSingleUserBackup: jest.fn(async () => ({ deleted: true })),
    deleteAllCloudWorkspaceBackupsForUser: jest.fn(async () => ({
      deleted: 2,
      failed: 0,
    })),
  };
});

import { NextRequest } from "next/server";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";
import { getEvidenceHoldRefusal } from "@/lib/evidence-holds";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { GET, PUT, DELETE } from "../route";
import { POST as RESTORE_POST } from "../restore/route";
import { POST as SWITCH_POST } from "../switch/route";
import {
  BackupInUseByRestoredWorkspaceError,
  deleteAllCloudWorkspaceBackupsForUser,
  deleteSingleUserBackup,
} from "@/lib/cloud-backups/cleanup";
import {
  BackupRestoreError,
  restoreWorkspaceBackupAsNewCopy,
  switchToRestoredWorkspace,
} from "@/lib/cloud-backups/restore";
import {
  RestoredCopyDeleteError,
  deleteRestoredCopy,
} from "@/lib/cloud-backups/restored-copies";
import {
  buildBackupSnapshotName,
  saveUserBackupRecords,
} from "@/lib/cloud-backups/store";
import { CLOUD_BACKUP_RETENTION_MS } from "@/lib/cloud-backups/types";

function fakeRedis() {
  const kv = new Map<string, string>();
  return {
    kv,
    get: jest.fn(async (k: string) => kv.get(k) ?? null),
    set: jest.fn(async (k: string, v: string) => {
      kv.set(k, v);
      return "OK";
    }),
    del: jest.fn(async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) if (kv.delete(k)) n++;
      return n;
    }),
  };
}

describe("/api/sandbox/backups routes", () => {
  const userId = "user-api-1";
  let redis: ReturnType<typeof fakeRedis>;

  beforeEach(() => {
    jest.clearAllMocks();
    redis = fakeRedis();
    (createRedisClient as jest.Mock).mockReturnValue(redis);
    (getUserIDAndPro as jest.Mock).mockResolvedValue({
      userId,
      subscription: "pro",
    });
    (getPostHogBooleanFlagDecisionForUser as jest.Mock).mockResolvedValue(true);
    (getEvidenceHoldRefusal as jest.Mock).mockResolvedValue(null);
  });

  test("GET rejects free users and hides feature when flag is off with no backups", async () => {
    (getUserIDAndPro as jest.Mock).mockResolvedValueOnce({
      userId,
      subscription: "free",
    });
    const freeRes = await GET(
      new NextRequest("https://app.hackerai.co/api/sandbox/backups"),
    );
    expect(freeRes.status).toBe(403);

    (getPostHogBooleanFlagDecisionForUser as jest.Mock).mockResolvedValueOnce(
      false,
    );
    const offRes = await GET(
      new NextRequest("https://app.hackerai.co/api/sandbox/backups"),
    );
    expect(offRes.status).toBe(200);
    expect(await offRes.json()).toEqual({ enabled: false });
    expect(offRes.headers.get("cache-control")).toBe("private, no-store");
  });

  test("GET preserves read/restore access to existing backups even when flag is later turned off", async () => {
    const snapName = buildBackupSnapshotName(
      userId,
      "sbx-111111",
      "2026-12-30",
    );
    const now = Date.now();
    await saveUserBackupRecords(userId, [
      {
        backupId: "wsb_11111111111111111111111111111111",
        kind: "automatic_filesystem",
        snapshotId: `team/${snapName}:default`,
        snapshotName: snapName,
        sourceSandboxId: "sbx-111111",
        region: "us-east-1",
        cluster: "us",
        template: "terminal-agent-sandbox",
        sandboxVersion: "v13",
        utcDay: "2026-12-30",
        createdAtMs: now - 1000,
        verifiedAtMs: now - 1000,
        expiresAtMs: now + CLOUD_BACKUP_RETENTION_MS,
        durationMs: 2500,
        status: "verified",
      },
    ]);
    (getPostHogBooleanFlagDecisionForUser as jest.Mock).mockResolvedValue(
      false,
    );

    const res = await GET(
      new NextRequest("https://app.hackerai.co/api/sandbox/backups"),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.enabled).toBe(true);
    expect(body.writesPaused).toBe(true);
    expect(body.backups).toHaveLength(1);
    // Raw snapshotId must never be exposed to client.
    expect(JSON.stringify(body)).not.toContain(`team/${snapName}:default`);
  });

  test("PUT requires explicit disclosure acceptance before enabling backups", async () => {
    const missingDisclosure = await PUT(
      new NextRequest("https://app.hackerai.co/api/sandbox/backups", {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          origin: "https://app.hackerai.co",
        },
        body: JSON.stringify({ enabled: true }),
      }),
    );
    expect(missingDisclosure.status).toBe(400);

    const accepted = await PUT(
      new NextRequest("https://app.hackerai.co/api/sandbox/backups", {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          origin: "https://app.hackerai.co",
        },
        body: JSON.stringify({ enabled: true, disclosureAccepted: true }),
      }),
    );
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).config.enabled).toBe(true);
  });

  test("DELETE respects evidence holds", async () => {
    (getEvidenceHoldRefusal as jest.Mock).mockResolvedValueOnce(
      new Response(JSON.stringify({ code: "EVIDENCE_HOLD" }), { status: 403 }),
    );
    const res = await DELETE(
      new NextRequest(
        "https://app.hackerai.co/api/sandbox/backups?backupId=wsb_11111111111111111111111111111111",
        {
          method: "DELETE",
          headers: { origin: "https://app.hackerai.co" },
        },
      ),
    );
    expect(res.status).toBe(403);
  });

  test("POST /restore requires explicit confirmation and POST /switch switches cleanly", async () => {
    const unconfirmed = await RESTORE_POST(
      new NextRequest("https://app.hackerai.co/api/sandbox/backups/restore", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://app.hackerai.co",
        },
        body: JSON.stringify({
          backupId: "wsb_11111111111111111111111111111111",
          confirmed: false,
        }),
      }),
    );
    expect(unconfirmed.status).toBe(400);

    const token = "66666666-6666-4666-8666-666666666666";
    (restoreWorkspaceBackupAsNewCopy as jest.Mock).mockResolvedValueOnce({
      token,
      backupId: "wsb_11111111111111111111111111111111",
      sourceSandboxId: "sbx-111111",
      region: "us-east-1",
      cluster: "us",
      status: "verified",
      startedAtMs: 1000,
      updatedAtMs: 2000,
      restoredSandboxId: "sbx-222222",
      restoredAtMs: 2000,
      sourceUnavailableAtRequest: false,
    });

    const okRestore = await RESTORE_POST(
      new NextRequest("https://app.hackerai.co/api/sandbox/backups/restore", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://app.hackerai.co",
        },
        body: JSON.stringify({
          backupId: "wsb_11111111111111111111111111111111",
          confirmed: true,
          token,
        }),
      }),
    );
    expect(okRestore.status).toBe(200);
    const restoreBody = await okRestore.json();
    expect(restoreBody.restore.restoredWorkspaceId).toBe("sbx-222222");

    (switchToRestoredWorkspace as jest.Mock).mockResolvedValueOnce({
      workspaceId: "sbx-222222",
      region: "us-east-1",
      restore: {
        token,
        backupId: "wsb_11111111111111111111111111111111",
        sourceSandboxId: "sbx-111111",
        region: "us-east-1",
        cluster: "us",
        status: "verified",
        startedAtMs: 1000,
        updatedAtMs: 3000,
        restoredSandboxId: "sbx-222222",
        restoredAtMs: 2000,
        switchedAtMs: 3000,
        sourceUnavailableAtRequest: false,
      },
    });
    const okSwitch = await SWITCH_POST(
      new NextRequest("https://app.hackerai.co/api/sandbox/backups/switch", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://app.hackerai.co",
        },
        body: JSON.stringify({ token }),
      }),
    );
    expect(okSwitch.status).toBe(200);
    expect((await okSwitch.json()).workspaceId).toBe("sbx-222222");
  });

  test("returns 400 on malformed JSON and allows turning backups off when flag is disabled", async () => {
    const malformed = await PUT(
      new NextRequest("https://app.hackerai.co/api/sandbox/backups", {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          origin: "https://app.hackerai.co",
        },
        body: "{not-valid-json",
      }),
    );
    expect(malformed.status).toBe(400);

    (getPostHogBooleanFlagDecisionForUser as jest.Mock).mockResolvedValue(
      false,
    );
    const disableRes = await PUT(
      new NextRequest("https://app.hackerai.co/api/sandbox/backups", {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          origin: "https://app.hackerai.co",
        },
        body: JSON.stringify({ enabled: false }),
      }),
    );
    expect(disableRes.status).toBe(200);
    expect((await disableRes.json()).config.enabled).toBe(false);
  });

  test("a restore refused at the copy limit offers copies that DELETE accepts, without touching backups", async () => {
    const copy = {
      id: "sbx-copy-abc123",
      shortId: "abc123",
      region: "us-east-1" as const,
    };
    (restoreWorkspaceBackupAsNewCopy as jest.Mock).mockRejectedValueOnce(
      new BackupRestoreError("copy_limit", 409, "Delete a copy.", [copy]),
    );
    const refused = await RESTORE_POST(
      new NextRequest("https://app.hackerai.co/api/sandbox/backups/restore", {
        method: "POST",
        headers: { origin: "https://app.hackerai.co" },
        body: JSON.stringify({
          backupId: "wsb_11111111111111111111111111111111",
          confirmed: true,
        }),
      }),
    );
    expect(refused.status).toBe(409);
    const { copies } = await refused.json();
    expect(copies).toEqual([copy]);

    const deleteCopy = () =>
      DELETE(
        new NextRequest(
          `https://app.hackerai.co/api/sandbox/backups?copyId=${copies[0].id}`,
          { method: "DELETE", headers: { origin: "https://app.hackerai.co" } },
        ),
      );
    expect((await deleteCopy()).status).toBe(200);
    expect(deleteRestoredCopy).toHaveBeenCalledWith(userId, copy.id);

    (deleteRestoredCopy as jest.Mock).mockRejectedValueOnce(
      new RestoredCopyDeleteError("copy_in_use", 409, "Switch first."),
    );
    const inUse = await deleteCopy();
    expect(inUse.status).toBe(409);
    expect((await inUse.json()).error).toBe("Switch first.");

    expect(deleteSingleUserBackup).not.toHaveBeenCalled();
    expect(deleteAllCloudWorkspaceBackupsForUser).not.toHaveBeenCalled();
  });

  test("DELETE returns 409 naming holding restored copy on single and bulk backup-in-use refusals", async () => {
    (deleteSingleUserBackup as jest.Mock).mockRejectedValueOnce(
      new BackupInUseByRestoredWorkspaceError(
        "wsb_11111111111111111111111111111111",
        [
          {
            sandboxId: "sbx-copy-abc123",
            shortId: "abc123",
            region: "eu-central-1",
          },
        ],
      ),
    );

    const singleRes = await DELETE(
      new NextRequest(
        "https://app.hackerai.co/api/sandbox/backups?backupId=wsb_11111111111111111111111111111111",
        {
          method: "DELETE",
          headers: { origin: "https://app.hackerai.co" },
        },
      ),
    );
    expect(singleRes.status).toBe(409);
    const singleBody = await singleRes.json();
    expect(singleBody.code).toBe("backup_in_use");
    expect(singleBody.error).toContain("abc123 (Europe)");
    expect(singleBody.copies).toEqual([
      { id: "sbx-copy-abc123", shortId: "abc123", region: "eu-central-1" },
    ]);

    (deleteAllCloudWorkspaceBackupsForUser as jest.Mock).mockResolvedValueOnce({
      deleted: 1,
      failed: 0,
      heldByRestoredCopies: [
        {
          backupId: "wsb_11111111111111111111111111111111",
          holdingWorkspaces: [
            {
              sandboxId: "sbx-copy-abc123",
              shortId: "abc123",
              region: "eu-central-1",
            },
          ],
        },
      ],
    });

    const bulkRes = await DELETE(
      new NextRequest("https://app.hackerai.co/api/sandbox/backups?all=1", {
        method: "DELETE",
        headers: { origin: "https://app.hackerai.co" },
      }),
    );
    expect(bulkRes.status).toBe(409);
    const bulkBody = await bulkRes.json();
    expect(bulkBody.code).toBe("backup_in_use");
    expect(bulkBody.deleted).toBe(1);
    expect(bulkBody.error).toContain("abc123 (Europe)");
  });

  test("GET keeps expired backups visible when still held by a restored workspace copy", async () => {
    const snapName = buildBackupSnapshotName(
      userId,
      "sbx-111111",
      "2026-11-01",
    );
    const now = Date.now();
    await saveUserBackupRecords(userId, [
      {
        backupId: "wsb_11111111111111111111111111111111",
        kind: "automatic_filesystem",
        snapshotId: `team/${snapName}:default`,
        snapshotName: snapName,
        sourceSandboxId: "sbx-111111",
        region: "eu-central-1",
        cluster: "eu",
        template: "terminal-agent-sandbox",
        sandboxVersion: "v13",
        utcDay: "2026-11-01",
        createdAtMs: now - 40 * 86_400_000,
        verifiedAtMs: now - 40 * 86_400_000,
        expiresAtMs: now - 10 * 86_400_000,
        durationMs: 2500,
        status: "verified",
        pruneWhenUnused: true,
        holdingRestoredSandboxIds: ["sbx-copy-abc123"],
      },
    ]);

    const res = await GET(
      new NextRequest("https://app.hackerai.co/api/sandbox/backups"),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.backups).toHaveLength(1);
    expect(body.backups[0].expired).toBe(true);
    expect(body.backups[0].retainedByRestoredCopy).toBe(true);
    expect(body.backups[0].holdingWorkspaceShortIds).toEqual(["abc123"]);
  });
});
