import { EventEmitter } from "events";
import type { Centrifuge, Subscription } from "centrifuge";
import { LocalCommandRelayUnsubscribedError } from "@/lib/ai/tools/utils/local-sandbox-errors";
import { isCentrifugoPublishTimeout } from "@/packages/local/src/centrifugo-transport";
import { dispatchIsolatedOperation } from "../dispatch-operation";

describe("dispatchIsolatedOperation", () => {
  const savedEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    delete process.env.CENTRIFUGO_SERVER_API_ENABLED;
    delete process.env.CENTRIFUGO_API_URL;
    delete process.env.CENTRIFUGO_API_KEY;
    global.fetch = jest.fn();
  });

  afterEach(() => {
    process.env = { ...savedEnv };
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("preserves publication and listener cleanup when a dispatch observer throws (WS fallback)", async () => {
    const reply = new EventEmitter();
    const control = {
      on: jest.fn(),
      subscribe: jest.fn(),
      ready: jest.fn().mockResolvedValue(undefined),
      presence: jest.fn().mockResolvedValue({
        clients: { client: { connInfo: { connectionId: "connection-id" } } },
      }),
      publish: jest.fn().mockImplementation(async () => {
        reply.emit("publication", {
          data: { type: "operation_ready", commandId: "command-id" },
        });
      }),
      unsubscribe: jest.fn(),
      removeAllListeners: jest.fn(),
    };
    const client = {
      newSubscription: jest.fn().mockReturnValue(control),
      removeSubscription: jest.fn(),
    };
    const observed: string[] = [];
    await dispatchIsolatedOperation(
      client as unknown as Centrifuge,
      "user-id",
      "connection-id",
      { commandId: "command-id" },
      () => true,
      reply as unknown as Subscription,
      undefined,
      (phase) => {
        observed.push(phase);
        throw new Error("diagnostic sink unavailable");
      },
    );
    expect(observed).toEqual([
      "control_ready",
      "presence",
      "publish",
      "operation_ready",
      "ready_received",
    ]);
    expect(control.publish).toHaveBeenCalledTimes(1);
    expect(control.unsubscribe).toHaveBeenCalledTimes(1);
    expect(client.removeSubscription).toHaveBeenCalledWith(control);
    expect(reply.listenerCount("publication")).toBe(0);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("stays on WS fallback when CENTRIFUGO_API_URL and CENTRIFUGO_API_KEY are set without explicit opt-in", async () => {
    process.env.CENTRIFUGO_API_URL = "https://relay.example.com";
    process.env.CENTRIFUGO_API_KEY = "legacy-key";

    const reply = new EventEmitter();
    const control = {
      on: jest.fn(),
      subscribe: jest.fn(),
      ready: jest.fn().mockResolvedValue(undefined),
      presence: jest.fn().mockResolvedValue({
        clients: { client: { connInfo: { connectionId: "connection-id" } } },
      }),
      publish: jest.fn().mockImplementation(async () => {
        reply.emit("publication", {
          data: { type: "operation_ready", commandId: "command-id" },
        });
      }),
      unsubscribe: jest.fn(),
      removeAllListeners: jest.fn(),
    };
    const client = {
      newSubscription: jest.fn().mockReturnValue(control),
      removeSubscription: jest.fn(),
    };

    await dispatchIsolatedOperation(
      client as unknown as Centrifuge,
      "user-id",
      "connection-id",
      { commandId: "command-id" },
      () => true,
      reply as unknown as Subscription,
    );

    expect(global.fetch).not.toHaveBeenCalled();
    expect(client.newSubscription).toHaveBeenCalledTimes(1);
    expect(control.publish).toHaveBeenCalledTimes(1);
  });

  it("dispatches via HTTP Server API without subscribing a temporary control WS channel", async () => {
    process.env.CENTRIFUGO_SERVER_API_ENABLED = "true";
    process.env.CENTRIFUGO_API_URL = "http://127.0.0.1:9000";
    process.env.CENTRIFUGO_API_KEY = "test-api-key";

    const reply = new EventEmitter();
    const client = {
      newSubscription: jest.fn(),
      removeSubscription: jest.fn(),
    };

    (global.fetch as jest.Mock).mockImplementation(async (url: string) => {
      if (url.endsWith("/api/presence")) {
        return {
          ok: true,
          json: async () => ({
            result: {
              presence: {
                "host-client": {
                  user: "user-id",
                  client: "host-client",
                  conn_info: { connectionId: "connection-id" },
                },
              },
            },
          }),
        };
      }
      if (url.endsWith("/api/publish")) {
        queueMicrotask(() => {
          reply.emit("publication", {
            data: { type: "operation_ready", commandId: "command-id" },
          });
        });
        return {
          ok: true,
          json: async () => ({ result: {} }),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const observed: string[] = [];
    const onBeforePublish = jest.fn();
    await dispatchIsolatedOperation(
      client as unknown as Centrifuge,
      "user-id",
      "connection-id",
      { type: "command", commandId: "command-id" },
      () => true,
      reply as unknown as Subscription,
      onBeforePublish,
      (phase) => observed.push(phase),
    );

    expect(observed).toEqual([
      "control_ready",
      "presence",
      "publish",
      "operation_ready",
      "ready_received",
    ]);
    expect(onBeforePublish).toHaveBeenCalledTimes(1);
    // Zero temporary control WS subscriptions => zero publisher self-echo.
    expect(client.newSubscription).not.toHaveBeenCalled();
    expect(client.removeSubscription).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledTimes(2);
    const [publishUrl, publishInit] = (global.fetch as jest.Mock).mock.calls[1];
    expect(publishUrl).toBe("http://127.0.0.1:9000/api/publish");
    expect(JSON.parse(publishInit.body)).toEqual({
      channel: "sandbox:connection:connection-id#user-id",
      data: {
        type: "command",
        commandId: "command-id",
        operationChannel: true,
      },
    });
    expect(reply.listenerCount("publication")).toBe(0);
  });

  it("rejects without publishing when HTTP Server API presence shows the host absent", async () => {
    process.env.CENTRIFUGO_SERVER_API_ENABLED = "true";
    process.env.CENTRIFUGO_API_URL = "http://127.0.0.1:9000";
    process.env.CENTRIFUGO_API_KEY = "test-api-key";

    const reply = new EventEmitter();
    const client = {
      newSubscription: jest.fn(),
      removeSubscription: jest.fn(),
    };
    const onBeforePublish = jest.fn();

    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({ result: { presence: {} } }),
    });

    await expect(
      dispatchIsolatedOperation(
        client as unknown as Centrifuge,
        "user-id",
        "connection-id",
        { type: "command", commandId: "command-id" },
        () => true,
        reply as unknown as Subscription,
        onBeforePublish,
      ),
    ).rejects.toBeInstanceOf(LocalCommandRelayUnsubscribedError);

    expect(onBeforePublish).not.toHaveBeenCalled();
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(client.newSubscription).not.toHaveBeenCalled();
    expect(reply.listenerCount("publication")).toBe(0);
  });

  it("preserves publish-timeout uncertainty semantics when HTTP /api/publish times out", async () => {
    process.env.CENTRIFUGO_SERVER_API_ENABLED = "true";
    process.env.CENTRIFUGO_API_URL = "http://127.0.0.1:9000";
    process.env.CENTRIFUGO_API_KEY = "test-api-key";

    const reply = new EventEmitter();
    const client = {
      newSubscription: jest.fn(),
      removeSubscription: jest.fn(),
    };
    const onBeforePublish = jest.fn();

    (global.fetch as jest.Mock)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          result: {
            presence: {
              "host-client": { conn_info: { connectionId: "connection-id" } },
            },
          },
        }),
      })
      .mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"));

    let caught: unknown;
    try {
      await dispatchIsolatedOperation(
        client as unknown as Centrifuge,
        "user-id",
        "connection-id",
        { type: "command", commandId: "command-id" },
        () => true,
        reply as unknown as Subscription,
        onBeforePublish,
      );
    } catch (err) {
      caught = err;
    }

    expect(onBeforePublish).toHaveBeenCalledTimes(1);
    expect(isCentrifugoPublishTimeout(caught)).toBe(true);
    expect(reply.listenerCount("publication")).toBe(0);
  });
});
