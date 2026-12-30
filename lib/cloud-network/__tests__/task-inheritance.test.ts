/**
 * @jest-environment node
 */

jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: jest.fn(),
}));

jest.mock("@/lib/db/actions", () => ({
  getChatById: jest.fn(),
}));

jest.mock("../service", () => ({
  readNetworkSettings: jest.fn(async () => null),
}));

jest.mock("../managed-egress", () => ({
  resolveManagedEgress: jest.fn(() => null),
  managedEgressForCluster: jest.fn(() => null),
}));

import { createRedisClient } from "@/lib/rate-limit/redis";
import { getChatById } from "@/lib/db/actions";
import { readNetworkSettings } from "../service";
import {
  resolveOrInheritChatTaskNetworkState,
  resolveServerRunTaskNetworkPayload,
} from "../task-inheritance";
import {
  readChatTaskNetworkStateStrict,
  saveChatTaskNetworkState,
} from "../task-store";

function createFakeRedis() {
  const kv = new Map<string, string>();
  return {
    kv,
    get: jest.fn(async (key: string) => kv.get(key) ?? null),
    set: jest.fn(
      async (key: string, value: string, opts?: { nx?: boolean }) => {
        if (opts?.nx && kv.has(key)) return null;
        kv.set(key, typeof value === "string" ? value : JSON.stringify(value));
        return "OK";
      },
    ),
    del: jest.fn(async (...keys: string[]) => {
      let n = 0;
      for (const k of keys) if (kv.delete(k)) n += 1;
      return n;
    }),
  };
}

describe("Per-task network inheritance across branches and server runs (HAC-361)", () => {
  const originalDisabled = process.env.CLOUD_TASK_NETWORK_DISABLED;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.CLOUD_TASK_NETWORK_DISABLED;
  });

  afterAll(() => {
    if (originalDisabled === undefined) {
      delete process.env.CLOUD_TASK_NETWORK_DISABLED;
    } else {
      process.env.CLOUD_TASK_NETWORK_DISABLED = originalDisabled;
    }
  });

  test("inherits and materializes locked isolated network policy for branched chats without sharing activeSandboxId", async () => {
    const redis = createFakeRedis();
    (createRedisClient as jest.Mock).mockReturnValue(redis);

    await saveChatTaskNetworkState({
      userId: "user-branch-1",
      chatId: "chat-root",
      taskKey: "tn_rootrootrootrootrootroot",
      policy: { mode: "offline", allow: [] },
      workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
      approvedDestinations: [],
      deniedDestinations: [],
      explicitSelection: true,
      locked: true,
      verified: true,
      activeSandboxId: "sbx-root-1",
      activeSandboxCluster: "eu",
      activeSandboxRegion: "eu-central-1",
      updatedAtMs: 1_000,
    });

    const chats: Record<
      string,
      { user_id: string; branched_from_chat_id?: string }
    > = {
      "chat-branch-1": {
        user_id: "user-branch-1",
        branched_from_chat_id: "chat-root",
      },
      "chat-branch-2": {
        user_id: "user-branch-1",
        branched_from_chat_id: "chat-branch-1",
      },
      "chat-other-user": {
        user_id: "user-other",
        branched_from_chat_id: "chat-root",
      },
    };
    (getChatById as jest.Mock).mockImplementation(
      async ({ id }: { id: string }) => chats[id] ?? null,
    );

    // Multi-hop branch inherits the root isolated policy and gets a distinct taskKey without parent sandbox ID.
    const inherited = await resolveOrInheritChatTaskNetworkState({
      chatId: "chat-branch-2",
      userId: "user-branch-1",
    });
    expect(inherited).not.toBeNull();
    expect(inherited?.policy).toEqual({ mode: "offline", allow: [] });
    expect(inherited?.locked).toBe(true);
    expect(inherited?.taskKey).not.toBe("tn_rootrootrootrootrootroot");
    expect(inherited?.activeSandboxId).toBeUndefined();

    // Materialized directly onto child chat so later deletion of root does not drop the policy.
    const persistedChild =
      await readChatTaskNetworkStateStrict("chat-branch-2");
    expect(persistedChild?.policy).toEqual({ mode: "offline", allow: [] });
    expect(persistedChild?.locked).toBe(true);

    // Different user never inherits another user's policy.
    const foreign = await resolveOrInheritChatTaskNetworkState({
      chatId: "chat-other-user",
      userId: "user-other",
    });
    expect(foreign).toBeNull();
  });

  test("branching an ask_before_connecting chat keeps Ask mode without copying parent runtime approvals or denials", async () => {
    const redis = createFakeRedis();
    (createRedisClient as jest.Mock).mockReturnValue(redis);

    await saveChatTaskNetworkState({
      userId: "user-ask-1",
      chatId: "chat-ask-parent",
      taskKey: "tn_askparentaskparent111111",
      policy: { mode: "ask_before_connecting", allow: [] },
      workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
      approvedDestinations: ["example.com"],
      deniedDestinations: ["blocked.example.net"],
      explicitSelection: true,
      locked: true,
      verified: true,
      activeSandboxId: "sbx-ask-parent",
      activeSandboxCluster: "us",
      activeSandboxRegion: "us-east-1",
      updatedAtMs: 1_000,
    });

    (getChatById as jest.Mock).mockResolvedValueOnce({
      user_id: "user-ask-1",
      branched_from_chat_id: "chat-ask-parent",
    });

    const inherited = await resolveOrInheritChatTaskNetworkState({
      chatId: "chat-ask-branch",
      userId: "user-ask-1",
    });
    expect(inherited).not.toBeNull();
    expect(inherited?.policy).toEqual({
      mode: "ask_before_connecting",
      allow: [],
    });
    expect(inherited?.approvedDestinations).toEqual([]);
    expect(inherited?.deniedDestinations).toEqual([]);
    expect(inherited?.activeSandboxId).toBeUndefined();
  });

  test("resolves and revalidates isolated task network payload for scheduled and queued server runs", async () => {
    const redis = createFakeRedis();
    (createRedisClient as jest.Mock).mockReturnValue(redis);
    (readNetworkSettings as jest.Mock).mockResolvedValue({
      policy: { mode: "restricted", allow: ["api.example.com"] },
    });

    await saveChatTaskNetworkState({
      userId: "user-sched-1",
      chatId: "chat-sched-1",
      taskKey: "tn_schedschedschedsched1111",
      policy: { mode: "restricted", allow: ["api.example.com"] },
      workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
      approvedDestinations: ["api.example.com", "stale.other.org"],
      deniedDestinations: ["blocked.example.org"],
      explicitSelection: true,
      locked: true,
      verified: true,
      activeSandboxId: "sbx-sched-1",
      activeSandboxCluster: "us",
      activeSandboxRegion: "us-east-1",
      updatedAtMs: 2_000,
    });

    const payload = await resolveServerRunTaskNetworkPayload({
      chatId: "chat-sched-1",
      userId: "user-sched-1",
    });
    expect(payload).toMatchObject({
      taskKey: "tn_schedschedschedsched1111",
      policy: { mode: "restricted", allow: ["api.example.com"] },
      approvedDestinations: ["api.example.com"],
      deniedDestinations: ["blocked.example.org"],
      activeSandboxId: "sbx-sched-1",
      activeSandboxCluster: "us",
      activeSandboxRegion: "us-east-1",
    });

    // Kill switch fails closed instead of downgrading to shared workspace.
    process.env.CLOUD_TASK_NETWORK_DISABLED = "true";
    await expect(
      resolveServerRunTaskNetworkPayload({
        chatId: "chat-sched-1",
        userId: "user-sched-1",
      }),
    ).rejects.toThrow(/disabled/i);
  });

  test("propagates ancestry lookup failures, fails closed on maxDepth, and never overwrites concurrent child writes", async () => {
    const redis = createFakeRedis();
    (createRedisClient as jest.Mock).mockReturnValue(redis);

    // 1. Lookup failure propagates (fail closed).
    (getChatById as jest.Mock).mockRejectedValueOnce(
      new Error("convex unavailable"),
    );
    await expect(
      resolveOrInheritChatTaskNetworkState({
        chatId: "chat-lookup-err",
        userId: "user-1",
      }),
    ).rejects.toThrow("convex unavailable");

    // 2. Exceeding maxDepth fails closed instead of returning null.
    (getChatById as jest.Mock).mockImplementation(
      async ({ id }: { id: string }) => ({
        user_id: "user-1",
        branched_from_chat_id: `${id}-parent`,
      }),
    );
    await expect(
      resolveOrInheritChatTaskNetworkState({
        chatId: "chat-deep",
        userId: "user-1",
        maxDepth: 2,
      }),
    ).rejects.toThrow(/depth limit exceeded/i);

    // 3. Concurrent write wins via NX so inheritance never erases a live activeSandboxId.
    await saveChatTaskNetworkState({
      userId: "user-1",
      chatId: "chat-parent-race",
      taskKey: "tn_parentraceparentrace1111",
      policy: { mode: "offline", allow: [] },
      workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
      approvedDestinations: [],
      deniedDestinations: [],
      explicitSelection: true,
      locked: true,
      verified: true,
      updatedAtMs: 1_000,
    });
    (getChatById as jest.Mock).mockImplementationOnce(async () => {
      // Simulate another turn persisting a live sandbox binding before inheritance writes.
      await saveChatTaskNetworkState({
        userId: "user-1",
        chatId: "chat-child-race",
        taskKey: "tn_childracechildrace22222",
        policy: { mode: "offline", allow: [] },
        workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
        approvedDestinations: ["api.allowed.test"],
        deniedDestinations: [],
        explicitSelection: true,
        locked: true,
        verified: true,
        activeSandboxId: "sbx-live-race-1",
        activeSandboxCluster: "eu",
        activeSandboxRegion: "eu-central-1",
        updatedAtMs: 2_000,
      });
      return {
        user_id: "user-1",
        branched_from_chat_id: "chat-parent-race",
      };
    });

    const raced = await resolveOrInheritChatTaskNetworkState({
      chatId: "chat-child-race",
      userId: "user-1",
    });
    expect(raced?.activeSandboxId).toBe("sbx-live-race-1");
    expect(raced?.approvedDestinations).toEqual(["api.allowed.test"]);
  });
});
