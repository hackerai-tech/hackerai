import { EventEmitter } from "node:events";
import type { NextRequest } from "next/server";
jest.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => body,
    }),
  },
}));
jest.mock("@/lib/auth/get-user-id", () => ({
  getUserID: jest.fn().mockResolvedValue("user"),
}));
jest.mock("@/lib/centrifugo/jwt", () => ({
  generateCentrifugoToken: jest.fn().mockResolvedValue("test-token"),
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { warn: jest.fn(), error: jest.fn() },
}));
import { recordRelayReceivedBytes } from "@/lib/centrifugo/traffic";
jest.mock("@/lib/centrifugo/traffic", () => ({
  ...jest.requireActual("@/lib/centrifugo/traffic"),
  recordRelayReceivedBytes: jest.fn(),
}));
const mockQuery = jest.fn();
const mockMutation = jest.fn();
jest.mock("convex/browser", () => ({
  ConvexHttpClient: jest.fn(() => ({
    query: mockQuery,
    mutation: mockMutation,
  })),
}));
const mockSubs: MockSubscription[] = [];
class MockSubscription extends EventEmitter {
  subscribe = jest.fn();
  unsubscribe = jest.fn();
  presence = jest.fn();
}
const mockDisconnect = jest.fn();
jest.mock("centrifuge", () => ({
  Centrifuge: jest.fn(() => ({
    newSubscription: () => {
      const sub = new MockSubscription();
      mockSubs.push(sub);
      return sub;
    },
    connect: jest.fn(),
    disconnect: mockDisconnect,
  })),
}));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({ query: mockQuery, mutation: mockMutation }),
}));
jest.mock("@e2b/code-interpreter", () => ({ Sandbox: class {} }));
import { Centrifuge } from "centrifuge";
import { generateCentrifugoToken } from "@/lib/centrifugo/jwt";
import { HybridSandboxManager } from "@/lib/ai/tools/utils/hybrid-sandbox-manager";
import { LOCAL_SANDBOX_RETIRE_AFTER_MS } from "@/lib/centrifugo/presence";
import { phLogger } from "@/lib/posthog/server";
import { GET } from "../route";

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
describe.each(["presence-route", "sandbox-manager"] as const)(
  "%s traffic lifecycle",
  (source) => {
    const begin = async () => {
      const response =
        source === "presence-route"
          ? GET({} as NextRequest)
          : new HybridSandboxManager("user", jest.fn(), "one", "test-key")
              .listConnections()
              .then((connections) => ({
                status: 200,
                json: async () => ({
                  onlineCount: connections.filter(
                    (c) => c.connectionId === "one",
                  ).length,
                }),
              }));
      await flush();
      return { response };
    };
    let log: jest.SpyInstance;
    const savedEnv = { ...process.env };
    beforeEach(() => {
      jest.clearAllMocks();
      jest.useFakeTimers();
      mockSubs.length = 0;
      delete process.env.CENTRIFUGO_SERVER_API_ENABLED;
      delete process.env.CENTRIFUGO_API_URL;
      delete process.env.CENTRIFUGO_API_KEY;
      process.env.CENTRIFUGO_WS_URL =
        "wss://relay.example.com/connection/websocket";
      process.env.NEXT_PUBLIC_CONVEX_URL = "https://test.convex.cloud";
      process.env.CONVEX_SERVICE_ROLE_KEY = "test-key";
      mockQuery.mockResolvedValue(
        ["one", "two"].map((connectionId) => ({
          connectionId,
          lastSeen: Date.now(),
        })),
      );
      log = jest.spyOn(console, "log").mockImplementation(() => {});
      jest.spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(() => {
      process.env = { ...savedEnv };
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it("counts fanout after one presence reply while another is still pending", async () => {
      const { response } = await begin();
      mockSubs[0].presence.mockResolvedValue({
        clients: { local: { connInfo: { connectionId: "one" } } },
      });
      mockSubs[0].emit("subscribed", {});
      await flush();
      mockSubs[0].emit("publication", { data: { data: "incidental" } });
      expect(recordRelayReceivedBytes).not.toHaveBeenCalled();
      mockSubs[1].presence.mockResolvedValue({ clients: {} });
      mockSubs[1].emit("subscribed", {});
      expect((await (await response).json()).onlineCount).toBe(1);
      expect(recordRelayReceivedBytes).toHaveBeenCalledWith(
        "presence",
        source,
        138,
        138,
      );
      expect(log).not.toHaveBeenCalled();
      expect(mockMutation).not.toHaveBeenCalled();
      for (const sub of mockSubs) {
        expect(sub.unsubscribe).toHaveBeenCalledTimes(1);
        expect(sub.eventNames()).toEqual([]);
      }
      expect(mockDisconnect).toHaveBeenCalledTimes(1);
      expect(jest.getTimerCount()).toBe(0);
    });

    it("retires an absent connection only after a waiting run's recovery could end", async () => {
      // A run may still be waiting for "one" to return; nobody can for "two".
      mockQuery.mockResolvedValue([
        {
          connectionId: "one",
          lastSeen: Date.now() - LOCAL_SANDBOX_RETIRE_AFTER_MS + 1_000,
        },
        {
          connectionId: "two",
          lastSeen: Date.now() - LOCAL_SANDBOX_RETIRE_AFTER_MS - 1_000,
        },
      ]);
      const { response } = await begin();
      for (const sub of mockSubs) {
        sub.presence.mockResolvedValue({ clients: {} });
        sub.emit("subscribed", {});
      }
      expect((await response).status).toBe(200);
      await flush();
      expect(mockMutation).toHaveBeenCalledTimes(1);
      expect(mockMutation).toHaveBeenCalledWith(expect.anything(), {
        serviceKey: "test-key",
        connectionId: "two",
      });
    });

    it.each(["timeout", "subscription-error", "presence-error"])(
      "cleans up counters and all pending timers on %s without sweeping connections",
      async (failure) => {
        const { response } = await begin();
        mockSubs[0].emit("publication", { data: { content: "private" } });
        if (failure === "timeout")
          await jest.advanceTimersByTimeAsync(
            source === "presence-route" ? 5000 : 2000,
          );
        else if (failure === "subscription-error")
          mockSubs[0].emit("error", { error: { message: "unavailable" } });
        else {
          mockSubs[0].presence.mockRejectedValue(new Error("unavailable"));
          mockSubs[0].emit("subscribed", {});
        }
        expect((await response).status).toBe(200);
        expect(recordRelayReceivedBytes).toHaveBeenCalledTimes(2);
        expect(recordRelayReceivedBytes).toHaveBeenCalledWith(
          "presence",
          source,
          135,
          135,
        );
        expect(log).not.toHaveBeenCalled();
        expect(mockMutation).not.toHaveBeenCalled();
        expect(jest.getTimerCount()).toBe(0);
        expect(mockDisconnect).toHaveBeenCalledTimes(1);
        for (const sub of mockSubs) expect(sub.eventNames()).toEqual([]);
      },
    );
  },
);

describe("presence short-circuit and HTTP Server API batch probe", () => {
  const savedEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    mockSubs.length = 0;
    delete process.env.CENTRIFUGO_SERVER_API_ENABLED;
    delete process.env.CENTRIFUGO_API_URL;
    delete process.env.CENTRIFUGO_API_KEY;
    process.env.CENTRIFUGO_WS_URL =
      "wss://relay.example.com/connection/websocket";
    process.env.NEXT_PUBLIC_CONVEX_URL = "https://test.convex.cloud";
    process.env.CONVEX_SERVICE_ROLE_KEY = "test-key";
    global.fetch = jest.fn();
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("short-circuits GET /api/sandbox/presence when user has no connections without JWT or Centrifugo I/O", async () => {
    process.env.CENTRIFUGO_SERVER_API_ENABLED = "true";
    process.env.CENTRIFUGO_API_URL = "http://127.0.0.1:9000";
    process.env.CENTRIFUGO_API_KEY = "test-api-key";
    mockQuery.mockResolvedValue([]);

    const response = await GET({} as NextRequest);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      connections: [],
      onlineCount: 0,
    });
    expect(generateCentrifugoToken).not.toHaveBeenCalled();
    expect(Centrifuge).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(mockMutation).not.toHaveBeenCalled();
  });

  it("stays on WS fallback when CENTRIFUGO_API_URL/KEY are set without CENTRIFUGO_SERVER_API_ENABLED=true", async () => {
    process.env.CENTRIFUGO_API_URL = "https://relay.example.com";
    process.env.CENTRIFUGO_API_KEY = "legacy-api-key";
    mockQuery.mockResolvedValue([
      { connectionId: "one", lastSeen: Date.now() },
    ]);

    const responsePromise = GET({} as NextRequest);
    await flush();
    expect(global.fetch).not.toHaveBeenCalled();
    expect(Centrifuge).toHaveBeenCalledTimes(1);
    mockSubs[0].presence.mockResolvedValue({
      clients: { local: { connInfo: { connectionId: "one" } } },
    });
    mockSubs[0].emit("subscribed", {});

    const response = await responsePromise;
    expect(response.status).toBe(200);
    expect((await response.json()).onlineCount).toBe(1);
  });

  it("uses one POST /api/batch call in GET /api/sandbox/presence and sweeps only stale offline connections", async () => {
    process.env.CENTRIFUGO_SERVER_API_ENABLED = "true";
    process.env.CENTRIFUGO_API_URL = "http://127.0.0.1:9000";
    process.env.CENTRIFUGO_API_KEY = "test-api-key";
    const now = Date.now();
    mockQuery.mockResolvedValue([
      { connectionId: "online-1", lastSeen: now },
      {
        connectionId: "recent-offline",
        lastSeen: now - LOCAL_SANDBOX_RETIRE_AFTER_MS + 10_000,
      },
      {
        connectionId: "stale-offline",
        lastSeen: now - LOCAL_SANDBOX_RETIRE_AFTER_MS - 10_000,
      },
    ]);
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({
        replies: [
          {
            presence: {
              presence: {
                "client-1": { conn_info: { connectionId: "online-1" } },
              },
            },
          },
          { presence: { presence: {} } },
          { presence: { presence: {} } },
        ],
      }),
    });

    const response = await GET({} as NextRequest);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.onlineCount).toBe(1);
    expect(
      body.connections.map((c: { connectionId: string; online: boolean }) => [
        c.connectionId,
        c.online,
      ]),
    ).toEqual([
      ["online-1", true],
      ["recent-offline", false],
      ["stale-offline", false],
    ]);

    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect((global.fetch as jest.Mock).mock.calls[0][0]).toBe(
      "http://127.0.0.1:9000/api/batch",
    );
    expect(Centrifuge).not.toHaveBeenCalled();
    expect(generateCentrifugoToken).not.toHaveBeenCalled();
    expect(mockMutation).toHaveBeenCalledTimes(1);
    expect(mockMutation).toHaveBeenCalledWith(expect.anything(), {
      serviceKey: "test-key",
      connectionId: "stale-offline",
    });
  });

  it("skips stale sweep when HTTP batch presence is unavailable", async () => {
    process.env.CENTRIFUGO_SERVER_API_ENABLED = "true";
    process.env.CENTRIFUGO_API_URL = "http://127.0.0.1:9000";
    process.env.CENTRIFUGO_API_KEY = "test-api-key";
    mockQuery.mockResolvedValue([
      {
        connectionId: "stale-offline",
        lastSeen: Date.now() - LOCAL_SANDBOX_RETIRE_AFTER_MS - 10_000,
      },
    ]);
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: false,
      status: 503,
      body: { cancel: jest.fn().mockResolvedValue(undefined) },
    });

    const response = await GET({} as NextRequest);
    expect(response.status).toBe(200);
    expect((await response.json()).onlineCount).toBe(0);
    expect(Centrifuge).not.toHaveBeenCalled();
    expect(mockMutation).not.toHaveBeenCalled();
  });

  it("uses HTTP Server API batch presence in HybridSandboxManager without opening a WebSocket", async () => {
    process.env.CENTRIFUGO_SERVER_API_ENABLED = "true";
    process.env.CENTRIFUGO_API_URL = "http://127.0.0.1:9000";
    process.env.CENTRIFUGO_API_KEY = "test-api-key";
    mockQuery.mockResolvedValue([
      { connectionId: "one", lastSeen: Date.now() },
      {
        connectionId: "two",
        lastSeen: Date.now() - LOCAL_SANDBOX_RETIRE_AFTER_MS - 1_000,
      },
    ]);
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({
        replies: [
          {
            presence: {
              presence: {
                "client-1": { conn_info: { connectionId: "one" } },
              },
            },
          },
          { presence: { presence: {} } },
        ],
      }),
    });

    const connections = await new HybridSandboxManager(
      "user",
      jest.fn(),
      "one",
      "test-key",
    ).listConnections();

    expect(connections.map((c) => c.connectionId)).toEqual(["one"]);
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(Centrifuge).not.toHaveBeenCalled();
    expect(generateCentrifugoToken).not.toHaveBeenCalled();
    expect(mockMutation).toHaveBeenCalledWith(expect.anything(), {
      serviceKey: "test-key",
      connectionId: "two",
    });
  });

  it("preserves partial online results and tolerates teardown errors in GET /api/sandbox/presence", async () => {
    mockQuery.mockResolvedValue([
      { connectionId: "one", lastSeen: Date.now() },
      {
        connectionId: "two",
        lastSeen: Date.now() - LOCAL_SANDBOX_RETIRE_AFTER_MS - 10_000,
      },
    ]);
    mockDisconnect.mockImplementationOnce(() => {
      throw new Error("disconnect failed");
    });

    const responsePromise = GET({} as NextRequest);
    await flush();
    mockSubs[0].presence.mockResolvedValue({
      clients: { local: { connInfo: { connectionId: "one" } } },
    });
    mockSubs[0].emit("subscribed", {});
    await flush();
    mockSubs[1].emit("error", { error: { message: "unavailable" } });

    const response = await responsePromise;
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      connections: [
        expect.objectContaining({ connectionId: "one", online: true }),
        expect.objectContaining({ connectionId: "two", online: false }),
      ],
      onlineCount: 1,
    });
    expect(phLogger.warn).toHaveBeenCalledWith(
      "sandbox_presence_probe_unavailable",
      expect.objectContaining({
        event: "sandbox.presence_probe_unavailable",
        connection_count: 2,
        online_connection_count: 1,
      }),
    );
    expect(mockMutation).not.toHaveBeenCalled();
    expect(mockDisconnect).toHaveBeenCalledTimes(1);
    for (const sub of mockSubs) {
      expect(sub.unsubscribe).toHaveBeenCalledTimes(1);
      expect(sub.eventNames()).toEqual([]);
    }
  });
});
