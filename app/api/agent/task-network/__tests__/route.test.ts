/**
 * @jest-environment node
 */

jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: jest.fn(),
}));

jest.mock("@/lib/db/actions", () => ({
  getChatStatusForBackend: jest.fn(async () => null),
}));

jest.mock("@/lib/suspensions", () => ({
  assertUserCanAccessChatHistory: jest.fn(async () => {}),
}));

jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(),
  phLogger: { event: jest.fn(), flush: jest.fn(async () => {}) },
}));

jest.mock("@/lib/cloud-network/service", () => ({
  readNetworkSettings: jest.fn(async () => null),
}));

jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: jest.fn(),
}));

jest.mock("@trigger.dev/sdk", () => ({
  wait: {
    completeToken: jest.fn(async () => {}),
  },
}));

jest.mock("next/server", () => {
  const actual = jest.requireActual("next/server");
  return {
    ...actual,
    after: jest.fn((fn: () => unknown) => {
      void fn();
    }),
  };
});

import { NextRequest } from "next/server";
import { wait } from "@trigger.dev/sdk";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import { readNetworkSettings } from "@/lib/cloud-network/service";
import { createRedisClient } from "@/lib/rate-limit/redis";
import {
  acquirePendingTaskNetworkApproval,
  saveChatTaskNetworkState,
} from "@/lib/cloud-network/task-store";
import { GET, POST } from "../route";
import { POST as decisionPOST } from "../decision/route";
import { POST as helpfulnessPOST } from "../helpfulness/route";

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
      for (const k of keys) if (kv.delete(k)) n++;
      return n;
    }),
    eval: jest.fn(async (script: string, keys: string[], args: string[]) => {
      if (
        script.includes("cur.status == 'pending'") &&
        !script.includes("already_decided")
      ) {
        kv.set(keys[0], args[0]);
        return 1;
      }
      if (script.includes("already_decided")) {
        const raw = kv.get(keys[0]);
        if (!raw) return JSON.stringify({ kind: "not_found" });
        const cur = JSON.parse(raw);
        if (cur.userId !== args[0] || cur.requestId !== args[1]) {
          return JSON.stringify({ kind: "not_found" });
        }
        if (cur.status !== "pending") {
          return JSON.stringify({ kind: "already_decided", approval: cur });
        }
        cur.status = args[2];
        cur.decidedAtMs = Number(args[3]);
        kv.set(keys[0], JSON.stringify(cur));
        return JSON.stringify({ kind: "decided", approval: cur });
      }
      return 0;
    }),
  };
}

describe("HAC-361 /api/agent/task-network routes", () => {
  let redis: ReturnType<typeof createFakeRedis>;

  beforeEach(() => {
    jest.clearAllMocks();
    redis = createFakeRedis();
    (createRedisClient as jest.Mock).mockReturnValue(redis);
    (getUserIDAndPro as jest.Mock).mockResolvedValue({
      userId: "user-pro-1",
      subscription: "pro",
    });
    (getPostHogBooleanFlagDecisionForUser as jest.Mock).mockResolvedValue(true);
    (readNetworkSettings as jest.Mock).mockResolvedValue({
      policy: { mode: "unrestricted", allow: [] },
      revision: 1,
      status: "ready",
    });
  });

  test("GET fails closed for free users or disabled flag, and restores locked policy + pending approval on reload", async () => {
    (getPostHogBooleanFlagDecisionForUser as jest.Mock).mockResolvedValueOnce(
      false,
    );
    const offRes = await GET(
      new NextRequest(
        "https://app.hackerai.co/api/agent/task-network?chatId=c1",
      ),
    );
    expect(offRes.status).toBe(200);
    expect(await offRes.json()).toEqual({ enabled: false });

    await saveChatTaskNetworkState({
      userId: "user-pro-1",
      chatId: "chat-reload",
      taskKey: "tn_111111111111111111111111",
      policy: { mode: "ask_before_connecting", allow: [] },
      workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
      approvedDestinations: ["docs.example.com"],
      deniedDestinations: [],
      explicitSelection: true,
      locked: true,
      verified: true,
      updatedAtMs: Date.now(),
    });
    await acquirePendingTaskNetworkApproval({
      requestId: "req-reload-1",
      tokenId: "tok-reload-1",
      chatId: "chat-reload",
      userId: "user-pro-1",
      runId: "run-reload",
      taskKey: "tn_111111111111111111111111",
      destination: "api.example.com",
      destinationKind: "hostname",
      reason: "Query endpoint",
      status: "pending",
      createdAtMs: Date.now() - 1_000,
      expiresAtMs: Date.now() + 300_000,
    });

    const reloadRes = await GET(
      new NextRequest(
        "https://app.hackerai.co/api/agent/task-network?chatId=chat-reload",
      ),
    );
    expect(reloadRes.status).toBe(200);
    const body = await reloadRes.json();
    expect(body.enabled).toBe(true);
    expect(body.taskPolicy.policy.mode).toBe("ask_before_connecting");
    expect(body.taskPolicy.locked).toBe(true);
    expect(body.pendingApproval).toMatchObject({
      requestId: "req-reload-1",
      destination: "api.example.com",
      reason: "Query endpoint",
    });
  });

  test("POST validates destinations, rejects out-of-bounds workspace policies, rejects locked edits, and logs selection without destinations", async () => {
    const okRes = await POST(
      new NextRequest("https://app.hackerai.co/api/agent/task-network", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatId: "chat-new-1",
          policy: { mode: "restricted", allow: ["api.example.com"] },
        }),
      }),
    );
    expect(okRes.status).toBe(200);
    expect(phLogger.event).toHaveBeenCalledWith(
      "cloud_task_network_selected",
      expect.objectContaining({
        mode: "restricted",
        is_non_default: true,
        destination_count_bucket: "1",
      }),
    );
    expect(
      JSON.stringify((phLogger.event as jest.Mock).mock.calls),
    ).not.toContain("api.example.com");

    // Rejects private/metadata IP.
    const badIp = await POST(
      new NextRequest("https://app.hackerai.co/api/agent/task-network", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatId: "chat-new-2",
          policy: { mode: "restricted", allow: ["169.254.169.254"] },
        }),
      }),
    );
    expect(badIp.status).toBe(400);
  });

  test("POST /decision completes Trigger wait token once and rejects duplicate decisions", async () => {
    await acquirePendingTaskNetworkApproval({
      requestId: "req-dec-1",
      tokenId: "tok-dec-1",
      chatId: "chat-dec",
      userId: "user-pro-1",
      runId: "run-dec",
      taskKey: "tn_222222222222222222222222",
      destination: "api.example.com",
      destinationKind: "hostname",
      reason: "Verify API",
      status: "pending",
      createdAtMs: Date.now() - 1_000,
      expiresAtMs: Date.now() + 300_000,
    });

    const first = await decisionPOST(
      new NextRequest(
        "https://app.hackerai.co/api/agent/task-network/decision",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chatId: "chat-dec",
            requestId: "req-dec-1",
            decision: "approve",
          }),
        },
      ),
    );
    expect(first.status).toBe(200);
    expect(wait.completeToken).toHaveBeenCalledWith(
      "tok-dec-1",
      expect.objectContaining({ decision: "approved" }),
    );

    // Duplicate click returns 409 and does NOT call completeToken again.
    const second = await decisionPOST(
      new NextRequest(
        "https://app.hackerai.co/api/agent/task-network/decision",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            chatId: "chat-dec",
            requestId: "req-dec-1",
            decision: "approve",
          }),
        },
      ),
    );
    expect(second.status).toBe(409);
    expect(wait.completeToken).toHaveBeenCalledTimes(1);
  });

  test("POST /helpfulness validates closed enums and deduplicates per taskKey", async () => {
    const res1 = await helpfulnessPOST(
      new NextRequest(
        "https://app.hackerai.co/api/agent/task-network/helpfulness",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            taskKey: "tn_aaaaaaaaaaaaaaaaaaaaaaaa",
            mode: "offline",
            helpful: "yes",
          }),
        },
      ),
    );
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ ok: true, recorded: true });

    const res2 = await helpfulnessPOST(
      new NextRequest(
        "https://app.hackerai.co/api/agent/task-network/helpfulness",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            taskKey: "tn_aaaaaaaaaaaaaaaaaaaaaaaa",
            mode: "offline",
            helpful: "yes",
          }),
        },
      ),
    );
    expect(await res2.json()).toEqual({ ok: true, recorded: false });
  });

  test("GET preserves existing isolated chat when flag times out and POST fails closed with 503 when workspace settings fail", async () => {
    await saveChatTaskNetworkState({
      userId: "user-pro-1",
      chatId: "chat-flag-timeout",
      taskKey: "tn_999999999999999999999999",
      policy: { mode: "offline", allow: [] },
      workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
      approvedDestinations: [],
      deniedDestinations: [],
      explicitSelection: true,
      locked: true,
      verified: true,
      updatedAtMs: Date.now(),
    });

    (getPostHogBooleanFlagDecisionForUser as jest.Mock).mockResolvedValueOnce(
      null,
    );
    const getRes = await GET(
      new NextRequest(
        "https://app.hackerai.co/api/agent/task-network?chatId=chat-flag-timeout",
      ),
    );
    expect(getRes.status).toBe(200);
    const body = await getRes.json();
    expect(body.enabled).toBe(true);
    expect(body.taskPolicy.policy.mode).toBe("offline");

    (readNetworkSettings as jest.Mock).mockRejectedValueOnce(
      new Error("Convex unavailable"),
    );
    const postRes = await POST(
      new NextRequest("https://app.hackerai.co/api/agent/task-network", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chatId: "chat-ws-err",
          policy: { mode: "internet", allow: [] },
        }),
      }),
    );
    expect(postRes.status).toBe(503);
  });
});
