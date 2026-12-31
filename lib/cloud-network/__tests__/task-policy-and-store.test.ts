/**
 * @jest-environment node
 */

jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: jest.fn(),
}));

import { createRedisClient } from "@/lib/rate-limit/redis";
import {
  assertDestinationWithinLimits,
  cidrOverlapsMandatoryDeny,
  computeAllowedTaskModes,
  computeOpaqueTaskKey,
  desiredTaskE2BNetwork,
  MANDATORY_DENY_OUT,
  normalizeTaskDestination,
  normalizeTaskNetworkPolicy,
  shouldDisableServerWebToolsForTaskPolicy,
  verifyTaskNetworkReadback,
} from "../task-policy";
import {
  acquirePendingTaskNetworkApproval,
  cancelPendingTaskNetworkApprovalForRun,
  decidePendingTaskNetworkApproval,
  deleteChatTaskNetworkState,
  readChatTaskNetworkStateStrict,
  readPendingTaskNetworkApproval,
  recordTaskNetworkDecisionInChatState,
  saveChatTaskNetworkState,
  updateChatTaskNetworkActiveSandbox,
} from "../task-store";

function createFakeRedis() {
  const kv = new Map<string, string>();
  return {
    kv,
    get: jest.fn(async (key: string) => kv.get(key) ?? null),
    set: jest.fn(
      async (
        key: string,
        value: string,
        opts?: { nx?: boolean; ex?: number },
      ) => {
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
      // updateChatTaskNetworkActiveSandbox
      if (script.includes("ARGV[5] == 'true'")) {
        const raw = kv.get(keys[0]);
        if (!raw) return null;
        const state = JSON.parse(raw);
        if (state.userId !== args[0]) return null;
        if (args[6] && state.activeSandboxId !== args[6]) return null;
        if (args[1]) {
          state.activeSandboxId = args[1];
          if (args[2]) state.activeSandboxCluster = args[2];
          else delete state.activeSandboxCluster;
          if (args[3]) state.activeSandboxRegion = args[3];
          else delete state.activeSandboxRegion;
        } else {
          delete state.activeSandboxId;
          delete state.activeSandboxCluster;
          delete state.activeSandboxRegion;
        }
        if (args[4] === "true") state.verified = true;
        else if (args[4] === "false") state.verified = false;
        state.updatedAtMs = Number(args[5]);
        const encoded = JSON.stringify(state);
        kv.set(keys[0], encoded);
        return encoded;
      }
      // cancelPendingTaskNetworkApprovalForRun
      if (script.includes("cur.status = 'canceled'")) {
        const raw = kv.get(keys[0]);
        if (!raw) return null;
        const cur = JSON.parse(raw);
        if (cur.userId !== args[0] || cur.status !== "pending") return null;
        if (args[1] && cur.runId !== args[1]) return null;
        cur.status = "canceled";
        cur.decidedAtMs = Number(args[2]);
        const encoded = JSON.stringify(cur);
        kv.set(keys[0], encoded);
        return encoded;
      }
      // recordTaskNetworkDecisionInChatState
      if (script.includes("approvedDestinations")) {
        const raw = kv.get(keys[0]);
        if (!raw) return null;
        const state = JSON.parse(raw);
        if (state.userId !== args[0]) return null;
        const field =
          args[2] === "approved"
            ? "approvedDestinations"
            : "deniedDestinations";
        const list: string[] = Array.isArray(state[field]) ? state[field] : [];
        if (!list.includes(args[1])) {
          list.push(args[1]);
          list.sort();
        }
        state[field] = list;
        state.updatedAtMs = Number(args[3]);
        const encoded = JSON.stringify(state);
        kv.set(keys[0], encoded);
        return encoded;
      }
      // acquirePendingTaskNetworkApproval
      if (
        script.includes("cur.status == 'pending'") &&
        !script.includes("already_decided")
      ) {
        const raw = kv.get(keys[0]);
        if (raw) {
          const cur = JSON.parse(raw);
          if (
            cur.status === "pending" &&
            Number(cur.expiresAtMs) > Number(args[1])
          ) {
            return 0;
          }
        }
        kv.set(keys[0], args[0]);
        return 1;
      }
      // decidePendingTaskNetworkApproval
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
        if (
          Number(cur.expiresAtMs) <= Number(args[3]) &&
          (args[2] === "approved" || args[2] === "denied")
        ) {
          cur.status = "timed_out";
          cur.decidedAtMs = Number(args[3]);
          kv.set(keys[0], JSON.stringify(cur));
          return JSON.stringify({ kind: "expired", approval: cur });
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

describe("HAC-361 task network policy, limits, E2B mapping, and Redis store", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test("rejects private, loopback, link-local, metadata IPs/CIDRs and internal hostnames while allowing public and RFC 5737 test nets", () => {
    for (const blocked of [
      "169.254.169.254",
      "169.254.0.0/16",
      "127.0.0.1",
      "10.0.0.5",
      "172.16.4.1",
      "192.168.1.1",
      "100.64.0.1",
      "0.0.0.0/1",
      "224.0.0.1",
      "localhost",
      "sub.localhost",
      "printer.local",
      "service.internal",
      "metadata.google.internal",
      "https://api.example.com/path",
      "api.example.com:8443",
      "::1",
    ]) {
      expect(() => normalizeTaskDestination(blocked)).toThrow();
    }

    expect(cidrOverlapsMandatoryDeny("169.254.169.254")).toBe(true);
    expect(cidrOverlapsMandatoryDeny("192.0.2.10")).toBe(false);
    expect(normalizeTaskDestination("API.Example.COM")).toBe("api.example.com");
    expect(normalizeTaskDestination("*.example.com")).toBe("*.example.com");
    expect(normalizeTaskDestination("192.0.2.0/24")).toBe("192.0.2.0/24");
  });

  test("enforces workspace and managed-egress limits across modes and destinations", () => {
    expect(
      computeAllowedTaskModes({ mode: "offline", allow: [] }).allowedModes,
    ).toEqual(["workspace_default", "offline"]);

    expect(
      computeAllowedTaskModes({
        mode: "restricted",
        allow: ["*.example.com"],
      }).allowedModes,
    ).toEqual([
      "workspace_default",
      "restricted",
      "offline",
      "ask_before_connecting",
    ]);

    expect(() =>
      normalizeTaskNetworkPolicy(
        { mode: "internet", allow: [] },
        { workspacePolicy: { mode: "restricted", allow: ["*.example.com"] } },
      ),
    ).toThrow(/exceeds/i);

    expect(
      normalizeTaskNetworkPolicy(
        { mode: "restricted", allow: ["api.example.com"] },
        { workspacePolicy: { mode: "restricted", allow: ["*.example.com"] } },
      ),
    ).toEqual({ mode: "restricted", allow: ["api.example.com"] });

    expect(() =>
      assertDestinationWithinLimits(
        "other.org",
        { mode: "restricted", allow: ["*.example.com"] },
        null,
      ),
    ).toThrow(/outside your workspace/i);
  });

  test("builds full atomic E2B network objects preserving mandatory deny and verifying readback strictly", () => {
    const offlineNet = desiredTaskE2BNetwork(
      { mode: "offline", allow: [] },
      null,
    );
    expect(offlineNet).toEqual({
      allowOut: [],
      denyOut: ["0.0.0.0/0"],
      exposeLocalhostPorts: false,
      allowPublicTraffic: false,
    });

    const internetNet = desiredTaskE2BNetwork(
      { mode: "internet", allow: [] },
      null,
    );
    expect(internetNet.allowOut).toEqual([]);
    expect(internetNet.denyOut).toEqual([...MANDATORY_DENY_OUT].sort());
    // E2B rejects 0.0.0.0/8 in denyOut, so it is omitted from provider denyOut
    // while still blocked during user allowlist validation.
    expect(internetNet.denyOut).not.toContain("0.0.0.0/8");
    expect(internetNet.denyOut).toHaveLength(8);
    expect(cidrOverlapsMandatoryDeny("0.0.0.0/8")).toBe(true);
    expect(() => normalizeTaskDestination("0.0.0.0/8")).toThrow();
    expect(internetNet.exposeLocalhostPorts).toBe(false);
    expect(internetNet).not.toHaveProperty("allowPublicTraffic");

    const askInitial = desiredTaskE2BNetwork(
      { mode: "ask_before_connecting", allow: [] },
      null,
      [],
    );
    expect(askInitial.allowOut).toEqual([]);
    expect(askInitial.denyOut).toEqual(["0.0.0.0/0"]);
    expect(askInitial.allowPublicTraffic).toBe(false);

    const askExpanded = desiredTaskE2BNetwork(
      { mode: "ask_before_connecting", allow: [] },
      null,
      ["api.example.com"],
    );
    expect(askExpanded.allowOut).toEqual(["api.example.com"]);
    expect(askExpanded.denyOut).toEqual(["0.0.0.0/0"]);
    expect(askExpanded.allowPublicTraffic).toBe(false);

    const approvedReadback = {
      allowOut: ["api.example.com"],
      denyOut: ["0.0.0.0/0"],
      allowPublicTraffic: false,
      rules: {},
    };
    expect(
      verifyTaskNetworkReadback(approvedReadback, askExpanded, null, "us"),
    ).toBe(true);
    // A sandbox the provider still exposes must not pass as limited.
    for (const allowPublicTraffic of [true, undefined]) {
      expect(
        verifyTaskNetworkReadback(
          { ...approvedReadback, allowPublicTraffic },
          askExpanded,
          null,
          "us",
        ),
      ).toBe(false);
    }
    expect(
      verifyTaskNetworkReadback(
        { ...approvedReadback, allowOut: ["evil.com"] },
        askExpanded,
        null,
        "us",
      ),
    ).toBe(false);
    expect(
      verifyTaskNetworkReadback(
        { ...approvedReadback, denyOut: [] },
        askExpanded,
        null,
        "us",
      ),
    ).toBe(false);

    expect(
      shouldDisableServerWebToolsForTaskPolicy({ mode: "offline", allow: [] }),
    ).toBe(true);
    expect(
      shouldDisableServerWebToolsForTaskPolicy({
        mode: "restricted",
        allow: ["example.com"],
      }),
    ).toBe(true);
    expect(
      shouldDisableServerWebToolsForTaskPolicy({
        mode: "ask_before_connecting",
        allow: [],
      }),
    ).toBe(true);
    expect(
      shouldDisableServerWebToolsForTaskPolicy({ mode: "internet", allow: [] }),
    ).toBe(false);
  });

  test("enforces single-decision CAS, expiry, and strict per-task grant isolation in Redis store", async () => {
    const redis = createFakeRedis();
    (createRedisClient as jest.Mock).mockReturnValue(redis);

    const taskKey1 = computeOpaqueTaskKey("chat-1");
    const taskKey2 = computeOpaqueTaskKey("chat-2");
    expect(taskKey1).not.toContain("chat-1");
    expect(taskKey1).not.toBe(taskKey2);

    await saveChatTaskNetworkState({
      userId: "user-1",
      chatId: "chat-1",
      taskKey: taskKey1,
      policy: { mode: "ask_before_connecting", allow: [] },
      workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
      approvedDestinations: [],
      deniedDestinations: [],
      explicitSelection: true,
      locked: true,
      verified: true,
      updatedAtMs: 1_000,
    });

    await recordTaskNetworkDecisionInChatState({
      chatId: "chat-1",
      userId: "user-1",
      destination: "api.example.com",
      outcome: "approved",
      nowMs: 2_000,
    });
    const chat1 = await readChatTaskNetworkStateStrict("chat-1");
    const chat2 = await readChatTaskNetworkStateStrict("chat-2");
    expect(chat1?.approvedDestinations).toEqual(["api.example.com"]);
    expect(chat2).toBeNull();

    // Pending approval slot CAS + expiry + duplicate decision protection.
    const acquired = await acquirePendingTaskNetworkApproval({
      requestId: "req-1",
      tokenId: "tok-1",
      chatId: "chat-1",
      userId: "user-1",
      runId: "run-1",
      taskKey: taskKey1,
      destination: "docs.example.com",
      destinationKind: "hostname",
      reason: "Read API documentation",
      status: "pending",
      createdAtMs: 10_000,
      expiresAtMs: 20_000,
    });
    expect(acquired).toBe("acquired");

    const busy = await acquirePendingTaskNetworkApproval({
      requestId: "req-2",
      tokenId: "tok-2",
      chatId: "chat-1",
      userId: "user-1",
      runId: "run-1",
      taskKey: taskKey1,
      destination: "cdn.example.com",
      destinationKind: "hostname",
      reason: "Download asset",
      status: "pending",
      createdAtMs: 11_000,
      expiresAtMs: 21_000,
    });
    expect(busy).toBe("busy");

    // Expired decision leaves destination blocked.
    const expired = await decidePendingTaskNetworkApproval({
      chatId: "chat-1",
      userId: "user-1",
      requestId: "req-1",
      decision: "approved",
      nowMs: 25_000,
    });
    expect(expired.kind).toBe("expired");

    // Duplicate click after expiry sees already_decided.
    const dup = await decidePendingTaskNetworkApproval({
      chatId: "chat-1",
      userId: "user-1",
      requestId: "req-1",
      decision: "approved",
      nowMs: 26_000,
    });
    expect(dup.kind).toBe("already_decided");

    // Persist and clear activeSandboxId atomically without losing approvals.
    const bound = await updateChatTaskNetworkActiveSandbox({
      chatId: "chat-1",
      userId: "user-1",
      sandboxId: "sbx-chat-1",
      cluster: "eu",
      region: "eu-central-1",
      verified: true,
      nowMs: 27_000,
    });
    expect(bound?.activeSandboxId).toBe("sbx-chat-1");
    expect(bound?.activeSandboxCluster).toBe("eu");
    expect(bound?.activeSandboxRegion).toBe("eu-central-1");
    expect(bound?.approvedDestinations).toEqual(["api.example.com"]);

    // Canceling a pending approval for a stopped run blocks late decisions.
    expect(
      await acquirePendingTaskNetworkApproval({
        requestId: "req-cancel",
        tokenId: "tok-cancel",
        chatId: "chat-1",
        userId: "user-1",
        runId: "run-stop",
        taskKey: taskKey1,
        destination: "late.example.com",
        destinationKind: "hostname",
        reason: "Wait for user",
        status: "pending",
        createdAtMs: 30_000,
        expiresAtMs: 40_000,
      }),
    ).toBe("acquired");
    const canceled = await cancelPendingTaskNetworkApprovalForRun({
      chatId: "chat-1",
      userId: "user-1",
      runId: "run-stop",
      nowMs: 31_000,
    });
    expect(canceled?.status).toBe("canceled");
    expect(canceled?.tokenId).toBe("tok-cancel");
    const lateApprove = await decidePendingTaskNetworkApproval({
      chatId: "chat-1",
      userId: "user-1",
      requestId: "req-cancel",
      decision: "approved",
      nowMs: 32_000,
    });
    expect(lateApprove.kind).toBe("already_decided");

    // Deleting chat state removes both chat policy and pending keys.
    await deleteChatTaskNetworkState("chat-1");
    expect(await readChatTaskNetworkStateStrict("chat-1")).toBeNull();
    expect(await readPendingTaskNetworkApproval("chat-1")).toBeNull();
  });
});
