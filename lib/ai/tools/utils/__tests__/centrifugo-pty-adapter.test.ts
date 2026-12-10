/** @jest-environment node */

import { EventEmitter } from "events";
import { CentrifugoSandbox } from "../centrifugo-sandbox";
import { createCentrifugoPtyHandle } from "../centrifugo-pty-adapter";
import { generateCentrifugoToken } from "@/lib/centrifugo/jwt";

jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("@/lib/centrifugo/jwt", () => ({
  generateCentrifugoToken: jest.fn(),
}));
jest.mock("@/lib/desktop/authorized-operation", () => ({
  authorizeDesktopOperation: jest.fn(),
}));

class MockSubscription extends EventEmitter {
  ready = jest.fn().mockResolvedValue(undefined);
  subscribe = jest.fn();
  unsubscribe = jest.fn();
  publish = jest.fn().mockResolvedValue(undefined);
  presence = jest.fn().mockResolvedValue({
    clients: {
      "sandbox-client": {
        connInfo: { connectionId: "conn-1" },
      },
    },
  });
}

class MockCentrifugeClient extends EventEmitter {
  connect = jest.fn();
  disconnect = jest.fn();
  removeSubscription = jest.fn();
  newSubscription = jest.fn(() => {
    const sub = new MockSubscription();
    mockSubscriptions.push(sub);
    return sub;
  });
}

let mockClients: MockCentrifugeClient[];
let mockSubscriptions: MockSubscription[];

jest.mock("centrifuge", () => ({
  ...jest.requireActual("centrifuge"),
  Centrifuge: jest.fn(() => {
    const client = new MockCentrifugeClient();
    mockClients.push(client);
    return client;
  }),
}));

describe("createCentrifugoPtyHandle lifecycle cleanup", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockClients = [];
    mockSubscriptions = [];
    jest.mocked(generateCentrifugoToken).mockResolvedValue("pty-token");
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  const createSandbox = () =>
    new CentrifugoSandbox(
      "user-1",
      { connectionId: "conn-1", name: "local", isDesktop: false },
      {
        wsUrl: "wss://relay.example.test/connection/websocket",
        tokenSecret: "s",
      },
    );

  it("tears down an active PTY Centrifuge client and clears listeners on sandbox.close()", async () => {
    const sandbox = createSandbox();
    const pending = createCentrifugoPtyHandle(sandbox, {
      command: "bash",
      cols: 80,
      rows: 24,
    });
    await jest.advanceTimersByTimeAsync(0);
    const client = mockClients[0];
    const sub = mockSubscriptions[0];
    sub.emit("subscribed");
    await jest.advanceTimersByTimeAsync(0);
    const sessionId = sub.publish.mock.calls[0][0].sessionId as string;
    sub.emit("publication", {
      data: { type: "pty_ready", sessionId, pid: 101 },
    });
    const handle = await pending;
    const onData = jest.fn();
    handle.onData(onData);

    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      await sandbox.close();
    } finally {
      errorSpy.mockRestore();
    }

    expect(client.disconnect).toHaveBeenCalled();
    expect(client.listenerCount("disconnected")).toBe(0);
    expect(sub.unsubscribe).toHaveBeenCalledTimes(1);
    expect(sub.listenerCount("publication")).toBe(0);
    expect(sandbox.listenerCount("close")).toBe(0);
    await expect(handle.exited).resolves.toEqual({
      exitCode: null,
      observationFailed: true,
    });
    // Late data after teardown must not reach cleared onData listeners.
    sub.emit("publication", {
      data: { type: "pty_data", sessionId, data: "late" },
    });
    expect(onData).not.toHaveBeenCalled();
    // Late transport error after removeAllListeners must not crash the process.
    expect(() =>
      client.emit("error", { type: "transport", error: { message: "late" } }),
    ).not.toThrow();
    expect(jest.getTimerCount()).toBe(0);
  });

  it("rejects a pending PTY creation and clears its timeout when sandbox.close() runs", async () => {
    const sandbox = createSandbox();
    const pending = createCentrifugoPtyHandle(sandbox, {
      command: "bash",
      cols: 80,
      rows: 24,
    });
    await jest.advanceTimersByTimeAsync(0);
    const client = mockClients[0];
    const sub = mockSubscriptions[0];

    await sandbox.close();

    await expect(pending).rejects.toThrow("sandbox closed");
    expect(client.disconnect).toHaveBeenCalled();
    expect(client.listenerCount("disconnected")).toBe(0);
    expect(sub.unsubscribe).toHaveBeenCalledTimes(1);
    expect(sandbox.listenerCount("close")).toBe(0);
    expect(jest.getTimerCount()).toBe(0);
  });

  it("unregisters the PTY client from sandbox and clears listeners on normal pty_exit", async () => {
    const sandbox = createSandbox();
    const pending = createCentrifugoPtyHandle(sandbox, {
      command: "bash",
      cols: 80,
      rows: 24,
    });
    await jest.advanceTimersByTimeAsync(0);
    const client = mockClients[0];
    const sub = mockSubscriptions[0];
    sub.emit("subscribed");
    await jest.advanceTimersByTimeAsync(0);
    const sessionId = sub.publish.mock.calls[0][0].sessionId as string;
    sub.emit("publication", {
      data: { type: "pty_ready", sessionId, pid: 102 },
    });
    const handle = await pending;
    const onData = jest.fn();
    handle.onData(onData);

    sub.emit("publication", {
      data: { type: "pty_exit", sessionId, exitCode: 0 },
    });
    await expect(handle.exited).resolves.toEqual({ exitCode: 0 });
    expect(client.disconnect).toHaveBeenCalledTimes(1);
    expect(client.listenerCount("disconnected")).toBe(0);
    expect(sandbox.listenerCount("close")).toBe(0);

    // Calling sandbox.close() afterward must not disconnect the already-released client again.
    client.disconnect.mockClear();
    await sandbox.close();
    expect(client.disconnect).not.toHaveBeenCalled();
    expect(jest.getTimerCount()).toBe(0);
  });
});
