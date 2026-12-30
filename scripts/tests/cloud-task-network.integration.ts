// Explicit Redis integration suite, run by CI after redis-server installation.
// Verifies HAC-361 Lua scripts execute cleanly under real Redis cjson without
// turning empty JSON arrays into objects or expiring chat isolation policies.
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";

let mockSocket: string;
const encode = (v: unknown) => (typeof v === "string" ? v : JSON.stringify(v));
const mockCommand = (...args: unknown[]) =>
  JSON.parse(
    execFileSync(
      "redis-cli",
      ["-s", mockSocket, "--json", ...args.map(encode)],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    ),
  );
const mockDecode = (v: unknown) => {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};

jest.mock("../../lib/rate-limit/redis", () => ({
  createRedisClient: () => ({
    get: async (key: string) => mockDecode(mockCommand("GET", key)),
    set: async (
      key: string,
      value: unknown,
      opts?: { nx?: boolean; ex?: number },
    ) =>
      mockCommand(
        "SET",
        key,
        value,
        ...(opts?.nx ? ["NX"] : []),
        ...(opts?.ex ? ["EX", opts.ex] : []),
      ),
    eval: async (lua: string, keys: string[], args: unknown[]) =>
      mockCommand("EVAL", lua, keys.length, ...keys, ...args),
    del: async (...keys: string[]) => mockCommand("DEL", ...keys),
  }),
}));

import {
  cloudTaskNetworkChatKey,
  readChatTaskNetworkStateStrict,
  recordTaskNetworkDecisionInChatState,
  saveChatTaskNetworkState,
} from "../../lib/cloud-network/task-store";

describe("HAC-361 task-store real Redis Lua integration", () => {
  let directory: string;
  let server: ChildProcess;

  beforeAll(async () => {
    directory = mkdtempSync("/tmp/hai-task-network-");
    mockSocket = join(directory, "redis.sock");
    server = spawn(
      "redis-server",
      [
        "--port",
        "0",
        "--unixsocket",
        mockSocket,
        "--save",
        "",
        "--appendonly",
        "no",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.stdout!.on("data", (data) => {
        if (
          String(data).toLowerCase().includes("ready to accept connections")
        ) {
          resolve();
        }
      });
      server.once("exit", (code) =>
        reject(new Error(`Redis exited before readiness (${code})`)),
      );
    });
  });

  afterAll(async () => {
    const exited = once(server, "exit");
    server.kill("SIGTERM");
    await exited;
    rmSync(directory, { recursive: true, force: true });
  });

  beforeEach(() => {
    mockCommand("FLUSHALL");
  });

  test("persists chat policy without TTL and keeps empty lists as JSON arrays after Lua approval and denial", async () => {
    await saveChatTaskNetworkState({
      userId: "user-redis-1",
      chatId: "chat-redis-ask-1",
      taskKey: "tn_111111111111111111111111",
      policy: { mode: "ask_before_connecting", allow: [] },
      workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
      approvedDestinations: [],
      deniedDestinations: [],
      explicitSelection: true,
      locked: true,
      verified: true,
      updatedAtMs: 1_700_000_000_000,
    });

    // No expiry TTL on chat isolation state.
    expect(
      mockCommand("PTTL", cloudTaskNetworkChatKey("chat-redis-ask-1")),
    ).toBe(-1);

    // Approve first destination while deniedDestinations, policy.allow, and
    // workspacePolicySnapshot.allow are all empty arrays.
    const afterApprove = await recordTaskNetworkDecisionInChatState({
      chatId: "chat-redis-ask-1",
      userId: "user-redis-1",
      destination: "api.example.com",
      outcome: "approved",
      nowMs: 1_700_000_001_000,
    });
    expect(afterApprove).not.toBeNull();
    expect(afterApprove?.approvedDestinations).toEqual(["api.example.com"]);
    expect(afterApprove?.deniedDestinations).toEqual([]);

    // Raw Redis string must encode empty arrays as [] rather than {}.
    const rawAfterApprove = mockCommand(
      "GET",
      cloudTaskNetworkChatKey("chat-redis-ask-1"),
    ) as string;
    expect(rawAfterApprove).toContain('"deniedDestinations":[]');
    expect(rawAfterApprove).not.toContain('"deniedDestinations":{}');
    expect(
      mockCommand("PTTL", cloudTaskNetworkChatKey("chat-redis-ask-1")),
    ).toBe(-1);

    // Strict schema read must pass right after the Lua update.
    const strictRead1 =
      await readChatTaskNetworkStateStrict("chat-redis-ask-1");
    expect(strictRead1?.approvedDestinations).toEqual(["api.example.com"]);
    expect(strictRead1?.deniedDestinations).toEqual([]);
    expect(strictRead1?.policy.allow).toEqual([]);
    expect(strictRead1?.workspacePolicySnapshot.allow).toEqual([]);

    // Also test first denial when approvedDestinations starts empty.
    await saveChatTaskNetworkState({
      userId: "user-redis-1",
      chatId: "chat-redis-ask-2",
      taskKey: "tn_222222222222222222222222",
      policy: { mode: "ask_before_connecting", allow: [] },
      workspacePolicySnapshot: { mode: "unrestricted", allow: [] },
      approvedDestinations: [],
      deniedDestinations: [],
      explicitSelection: true,
      locked: true,
      verified: true,
      updatedAtMs: 1_700_000_000_000,
    });
    const afterDeny = await recordTaskNetworkDecisionInChatState({
      chatId: "chat-redis-ask-2",
      userId: "user-redis-1",
      destination: "blocked.example.com",
      outcome: "denied",
      nowMs: 1_700_000_002_000,
    });
    expect(afterDeny?.approvedDestinations).toEqual([]);
    expect(afterDeny?.deniedDestinations).toEqual(["blocked.example.com"]);

    const strictRead2 =
      await readChatTaskNetworkStateStrict("chat-redis-ask-2");
    expect(strictRead2?.approvedDestinations).toEqual([]);
    expect(strictRead2?.deniedDestinations).toEqual(["blocked.example.com"]);

    // Verify shared Redis cjson default (empty table -> {}) was restored.
    expect(mockCommand("EVAL", "return cjson.encode({})", 0)).toBe("{}");
  });
});
