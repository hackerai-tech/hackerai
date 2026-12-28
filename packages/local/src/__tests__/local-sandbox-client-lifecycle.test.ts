/** @jest-environment node */

const mockStopAll = jest.fn();
const mockHasActiveSessions = jest.fn(() => false);
const mockPtyWrite = jest.fn(() => true);
const mockPtyStop = jest.fn(() => true);
const mockConfirmProcessTermination = jest.fn().mockResolvedValue(true);
const mockSpawn = jest.fn();
const mockCommandIdentity = jest.fn();

type MockCentrifugeOptions = {
  getToken?: () => Promise<string>;
};

class MockRelaySubscription extends EventEmitter {
  state = "unsubscribed";
  subscribe = jest.fn(() => {
    this.state = "subscribed";
    void Promise.resolve().then(() => this.emit("subscribed", {}));
  });
  unsubscribe = jest.fn(() => {
    this.state = "unsubscribed";
  });
  publish = jest.fn().mockResolvedValue(undefined);
  ready = jest.fn().mockResolvedValue(undefined);
  presence = jest.fn().mockResolvedValue({ clients: {} });
}

class MockRelayCentrifuge extends EventEmitter {
  subscriptions: MockRelaySubscription[] = [];
  connect = jest.fn(() => {
    void Promise.resolve().then(() =>
      this.emit("connected", { transport: "websocket" }),
    );
  });
  disconnect = jest.fn(() => {
    // Mirror the real Centrifuge SDK: disconnect() synchronously notifies listeners.
    this.emit("disconnected", { code: 0, reason: "disconnect called" });
  });
  removeSubscription = jest.fn();
  newSubscription = jest.fn(() => {
    const sub = new MockRelaySubscription();
    this.subscriptions.push(sub);
    return sub;
  });

  constructor(
    readonly endpoints: unknown,
    readonly options: MockCentrifugeOptions,
  ) {
    super();
  }
}

const mockRelayClients: MockRelayCentrifuge[] = [];

jest.mock("centrifuge", () => ({
  SubscriptionState: { Subscribed: "subscribed" },
  Centrifuge: jest.fn(
    (endpoints: unknown, options: MockCentrifugeOptions = {}) => {
      const instance = new MockRelayCentrifuge(endpoints, options);
      mockRelayClients.push(instance);
      return instance;
    },
  ),
}));

jest.mock("convex/browser", () => ({
  ConvexHttpClient: jest.fn().mockImplementation(() => ({
    mutation: jest.fn().mockResolvedValue(null),
  })),
}));

jest.mock("../command-identity", () => ({
  commandIdentityFromEnvironment: () => mockCommandIdentity(),
}));

jest.mock("child_process", () => ({
  ...jest.requireActual("child_process"),
  spawn: (...args: unknown[]) => mockSpawn(...args),
}));

jest.mock("../environment-identity", () => ({
  getEnvironmentId: jest.fn().mockResolvedValue("test-environment"),
}));

jest.mock("../process-runner", () => ({
  ProcessRunner: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    stopAll: mockStopAll,
    hasActiveSessions: mockHasActiveSessions,
    write: mockPtyWrite,
    stop: mockPtyStop,
  })),
  isPtyAvailable: () => true,
}));

jest.mock("../command-cancellation", () => ({
  confirmProcessTermination: (...args: unknown[]) =>
    mockConfirmProcessTermination(...args),
  isProcessTreeTerminationConfirmed: () => true,
}));

jest.mock("../private-artifact-hardening", () => ({
  preparePrivateArtifactStorage: jest.fn().mockResolvedValue({ ready: true }),
}));

import { preparePrivateArtifactStorage } from "../private-artifact-hardening";
import { LocalSandboxClient } from "../index";
import { ConvexHttpClient } from "convex/browser";
import { ConvexError } from "convex/values";
import { EventEmitter } from "events";

const config = {
  convexUrl: "http://127.0.0.1:3210",
  token: "test-token",
  name: "test",
};

describe("LocalSandboxClient cleanup", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRelayClients.length = 0;
    mockHasActiveSessions.mockReturnValue(false);
    mockPtyWrite.mockReturnValue(true);
    mockPtyStop.mockReturnValue(true);
    mockCommandIdentity.mockReset();
    mockConfirmProcessTermination.mockResolvedValue(true);
  });

  it("runs streamed and background Agent commands as the isolated user", async () => {
    mockCommandIdentity.mockReturnValue({
      uid: 65534,
      gid: 65534,
      home: "/home/hackerai-agent",
    });
    const streamed = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    mockSpawn.mockReturnValueOnce(streamed).mockReturnValueOnce({
      pid: 1234,
      unref: jest.fn(),
    });
    const client = new LocalSandboxClient(config);
    const privateClient = client as unknown as {
      streamCommand: (
        id: string,
        command: string,
        timeout: number,
        show: boolean,
        label: string,
      ) => Promise<void>;
      spawnBackground: (command: string) => Promise<number>;
      publishToChannel: jest.Mock;
    };
    privateClient.publishToChannel = jest.fn().mockResolvedValue(undefined);
    const running = privateClient.streamCommand(
      "isolated",
      "id",
      0,
      false,
      "id",
    );
    streamed.emit("close", 0, null);
    await running;
    await privateClient.spawnBackground("id");
    for (const call of mockSpawn.mock.calls.slice(0, 2)) {
      expect(call[2]).toMatchObject({
        uid: 65534,
        gid: 65534,
        env: { HOME: "/home/hackerai-agent" },
      });
    }
  });

  it("stops process resources exactly once across repeated cleanup", async () => {
    const client = new LocalSandboxClient(config);

    await Promise.all([client.cleanup(), client.cleanup()]);

    expect(mockStopAll).toHaveBeenCalledTimes(1);
  });

  it("waits for streamed-command termination confirmation", async () => {
    let confirmTermination!: (confirmed: boolean) => void;
    mockConfirmProcessTermination.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          confirmTermination = resolve;
        }),
    );
    const client = new LocalSandboxClient(config);
    const proc = {
      pid: 1234,
      exitCode: null,
      signalCode: null,
      kill: jest.fn(),
      once: jest.fn(),
      off: jest.fn(),
    };
    (
      client as unknown as {
        activeStreamCommands: Map<string, typeof proc>;
      }
    ).activeStreamCommands.set("command-1", proc);

    let settled = false;
    const cleanup = client.cleanup().then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);

    confirmTermination(true);
    await cleanup;
    expect(mockConfirmProcessTermination).toHaveBeenCalledTimes(1);
  });

  it("acknowledges cancellation when the streamed command already exited", async () => {
    const client = new LocalSandboxClient(config);
    const publishToChannel = jest.fn().mockResolvedValue(undefined);
    const privateClient = client as unknown as {
      handleCommandCancel: (message: {
        type: "command_cancel";
        commandId: string;
        targetConnectionId: string;
      }) => Promise<void>;
      publishToChannel: typeof publishToChannel;
    };
    privateClient.publishToChannel = publishToChannel;

    await privateClient.handleCommandCancel({
      type: "command_cancel",
      commandId: "command-already-gone",
      targetConnectionId: "connection-1",
    });

    expect(mockConfirmProcessTermination).not.toHaveBeenCalled();
    expect(publishToChannel).toHaveBeenCalledWith({
      type: "command_cancel_result",
      commandId: "command-already-gone",
      canceled: true,
    });
  });

  it("decodes base64 command stdin before starting the process", async () => {
    const client = new LocalSandboxClient(config);
    const streamCommand = jest.fn().mockResolvedValue(undefined);
    const privateClient = client as unknown as {
      handleCommand: (message: Record<string, unknown>) => Promise<void>;
      streamCommand: typeof streamCommand;
    };
    privateClient.streamCommand = streamCommand;

    await privateClient.handleCommand({
      type: "command",
      commandId: "command-with-stdin",
      command: "cat >/tmp/private-record",
      stdin: Buffer.from("private evidence").toString("base64"),
      stdinEncoding: "base64",
      targetConnectionId: "connection-1",
      displayName: "",
    });

    expect(streamCommand).toHaveBeenCalledWith(
      "command-with-stdin",
      "cat >/tmp/private-record",
      undefined,
      false,
      "cat >/tmp/private-record",
      Buffer.from("private evidence"),
      undefined,
      undefined,
      expect.any(Function),
    );
  });

  it.each([
    { displayName: undefined, shown: true, label: "echo test" },
    { displayName: "Custom label", shown: true, label: "Custom label" },
    { displayName: "", shown: false, label: "echo test" },
  ])(
    "preserves execution and display overrides: $displayName",
    async ({ displayName, shown, label }) => {
      const client = new LocalSandboxClient(config);
      const streamCommand = jest.fn().mockResolvedValue(undefined);
      const privateClient = client as unknown as {
        handleCommand: (message: Record<string, unknown>) => Promise<void>;
        streamCommand: typeof streamCommand;
      };
      privateClient.streamCommand = streamCommand;
      const command =
        'export PATH="$HOME/go/bin:$HOME/.local/bin:$HOME/.cargo/bin:/usr/local/bin:/opt/homebrew/bin:/usr/local/go/bin:$PATH" && echo test';
      await privateClient.handleCommand({
        type: "command",
        commandId: "display-test",
        command,
        displayName,
        targetConnectionId: "connection-1",
      });
      expect(streamCommand).toHaveBeenCalledWith(
        "display-test",
        command,
        undefined,
        shown,
        label,
        undefined,
        undefined,
        undefined,
        expect.any(Function),
      );
    },
  );

  it.each([
    ["SIGTERM", true],
    ["SIGINT", true],
    ["SIGKILL", true],
    ["SIGSEGV", false],
    ["SIGABRT", false],
  ])(
    "distinguishes stop from crash for %s without changing the exit response",
    async (signal, stopped) => {
      const proc = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      });
      mockSpawn.mockReturnValueOnce(proc);
      const client = new LocalSandboxClient(config);
      const publish = jest.fn().mockResolvedValue(undefined);
      const privateClient = client as unknown as {
        streamCommand: (
          id: string,
          command: string,
          timeout: number,
          show: boolean,
          label: string,
        ) => Promise<void>;
        publishToChannel: typeof publish;
      };
      privateClient.publishToChannel = publish;
      const log = jest.spyOn(console, "log").mockImplementation(() => {});
      try {
        const running = privateClient.streamCommand(
          "signal-test",
          "test-command",
          0,
          true,
          "Test command",
        );
        proc.emit("close", null, signal);
        await running;
        const output = log.mock.calls.flat().join("\n");
        expect(output).toContain(signal);
        expect(output).toContain(
          stopped ? "Stopped: Test command" : "✗ Test command",
        );
        if (!stopped) expect(output).not.toContain("Stopped:");
        expect(publish).toHaveBeenCalledWith({
          type: "exit",
          commandId: "signal-test",
          exitCode: 1,
        });
      } finally {
        log.mockRestore();
      }
    },
  );

  it.each(["stdout", "stderr"] as const)(
    "keeps a multibyte character intact when %s splits it across reads",
    async (stream) => {
      const proc = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      });
      mockSpawn.mockReturnValueOnce(proc);
      const client = new LocalSandboxClient(config);
      const publish = jest.fn().mockResolvedValue(undefined);
      const privateClient = client as unknown as {
        streamCommand: (
          id: string,
          command: string,
          timeout: number,
          show: boolean,
          label: string,
        ) => Promise<void>;
        publishToChannel: typeof publish;
      };
      privateClient.publishToChannel = publish;
      const running = privateClient.streamCommand(
        "utf8-split",
        "test-command",
        0,
        false,
        "Test command",
      );
      // "日" is E6 97 A5 in UTF-8; a pipe read can end inside the character.
      proc[stream].emit("data", Buffer.from([0xe6, 0x97]));
      proc[stream].emit("data", Buffer.from([0xa5]));
      proc.emit("close", 0, null);
      await running;
      const published = publish.mock.calls
        .map(([message]) => message)
        .filter((message) => message.type === stream)
        .map((message) => message.data)
        .join("");
      expect(published).toBe("日");
    },
  );

  it("reports an injected exit handler without exiting the process", async () => {
    const onExitRequested = jest.fn();
    const exitSpy = jest
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);
    const client = new LocalSandboxClient(config, { onExitRequested });

    (
      client as unknown as {
        requestExit: (code: number, error: Error) => void;
      }
    ).requestExit(1, new Error("relay failed"));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(onExitRequested).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ message: "relay failed" }),
    );
    expect(exitSpy).not.toHaveBeenCalled();
    exitSpy.mockRestore();
  });

  it("does not report readiness before relay subscription", async () => {
    let relayStarted!: () => void;
    const setupStarted = new Promise<void>((resolve) => {
      relayStarted = resolve;
    });
    let markRelayReady!: () => void;
    const relayReady = new Promise<void>((resolve) => {
      markRelayReady = resolve;
    });
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const client = new LocalSandboxClient(config);
    const mutation = jest.fn().mockResolvedValue({
      success: true,
      userId: "user-1",
      connectionId: "connection-1",
      centrifugoToken: "relay-token",
      centrifugoWsUrl: "wss://relay.example.test/connection/websocket",
    });
    const clients = client as unknown as {
      convexHttp: { mutation: jest.Mock };
      readinessHttp: { mutation: jest.Mock };
    };
    clients.convexHttp.mutation = mutation;
    clients.readinessHttp.mutation = mutation;
    (
      client as unknown as {
        setupCentrifugo: () => Promise<void>;
      }
    ).setupCentrifugo = jest.fn(async () => {
      relayStarted();
      await relayReady;
    });
    (
      client as unknown as {
        startIdleCheck: () => void;
      }
    ).startIdleCheck = jest.fn();

    jest
      .mocked(preparePrivateArtifactStorage)
      .mockResolvedValueOnce({ ready: true, namespace: "uid-1000" });
    const start = client.start();
    await setupStarted;
    expect(mutation).toHaveBeenCalledTimes(1);
    expect(mutation).toHaveBeenCalledWith(
      "localSandbox:connect",
      expect.objectContaining({
        environmentId: "test-environment",
        clientVersion: require("../../package.json").version,
        capabilities: expect.objectContaining({
          commandStdin: true,
          privateArtifactNamespace: "uid-1000",
        }),
      }),
    );
    expect(logSpy.mock.calls.flat().join("\n")).not.toContain(
      "Local sandbox is ready",
    );

    markRelayReady();
    try {
      await start;
      expect(mutation).toHaveBeenNthCalledWith(2, "localSandbox:ready", {
        token: config.token,
        connectionId: "connection-1",
      });
      expect(logSpy.mock.calls.flat().join("\n")).toContain(
        "Local sandbox is ready",
      );
    } finally {
      await client.cleanup();
      logSpy.mockRestore();
    }
  });

  // Node's fetch reports every transport failure as "fetch failed" and keeps
  // the TLS code in nested causes.
  it.each([
    ["SELF_SIGNED_CERT_IN_CHAIN", true],
    // Node reports this one when a trusted intermediate's own issuer is missing.
    ["UNABLE_TO_GET_ISSUER_CERT", true],
    ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", true],
    // An extra CA certificate cannot fix these.
    ["CERT_HAS_EXPIRED", false],
    ["ECONNREFUSED", false],
  ])("on %s, explains an untrusted certificate: %s", async (code, explains) => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const client = new LocalSandboxClient(config);
    const failure = new TypeError("fetch failed", {
      cause: new Error("request failed", {
        cause: Object.assign(new Error("tls"), { code }),
      }),
    });
    (
      client as unknown as { convexHttp: { mutation: jest.Mock } }
    ).convexHttp.mutation = jest.fn().mockRejectedValue(failure);
    try {
      await expect(client.start()).rejects.toBe(failure);
      const output = errorSpy.mock.calls.flat().join("\n");
      expect(output).toContain("fetch failed");
      expect(output.includes("NODE_EXTRA_CA_CERTS")).toBe(explains);
      expect(output.includes(code)).toBe(explains);
      expect(output).not.toContain(config.token);
      expect(output).not.toContain(config.convexUrl);
    } finally {
      await client.cleanup();
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  describe("relay heartbeat", () => {
    // Mirrors the server presence sweep: a registered connection missing from
    // the relay is retired once its last heartbeat is older than this.
    const PRESENCE_STALE_MS = 120_000;

    type FakeSubscription = EventEmitter & {
      state: string;
      unsubscribe: jest.Mock;
    };

    async function startConnectedClient(
      onReady: () => Promise<null> = () => Promise.resolve(null),
    ) {
      const client = new LocalSandboxClient(config);
      const subscription = Object.assign(new EventEmitter(), {
        state: "subscribed",
        unsubscribe: jest.fn(),
      }) as FakeSubscription;
      const readyAt: number[] = [];
      let registrations = 0;
      const mutation = jest.fn(async (name: string) => {
        if (name === "localSandbox:connect") {
          return {
            success: true,
            userId: "user-1",
            connectionId: `connection-${++registrations}`,
            centrifugoToken: "relay-token",
            centrifugoWsUrl: "wss://relay.example.test/connection/websocket",
          };
        }
        if (name === "localSandbox:ready") {
          readyAt.push(Date.now());
          return onReady();
        }
        return null;
      });
      const internals = client as unknown as {
        convexHttp: { mutation: typeof mutation };
        readinessHttp: { mutation: typeof mutation };
        setupCentrifugo: () => Promise<void>;
        subscription?: FakeSubscription;
      };
      internals.convexHttp.mutation = mutation;
      internals.readinessHttp.mutation = mutation;
      internals.setupCentrifugo = async () => {
        internals.subscription = subscription;
      };
      await client.start();
      return { client, subscription, readyAt, mutation };
    }

    // How ConvexHttpClient surfaces a server ConvexError: the wire message,
    // with the thrown value forwarded as `data`.
    function serverConvexError(data: string) {
      const error = new ConvexError<string>(
        `[Request ID: test] Server Error\nUncaught ConvexError: ${data}`,
      );
      error.data = data;
      return error;
    }

    const inactiveGuidance = () =>
      jest
        .mocked(console.error)
        .mock.calls.flat()
        .join("\n")
        .match(/Restart HackerAI Local to reconnect/g) ?? [];

    beforeEach(() => {
      jest.useFakeTimers();
      jest.spyOn(console, "log").mockImplementation(() => {});
      jest.spyOn(console, "info").mockImplementation(() => {});
      jest.spyOn(console, "warn").mockImplementation(() => {});
      jest.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    it("keeps a long-lived connection inside the sweep grace window across a brief relay drop, then stops on cleanup", async () => {
      const { client, subscription, readyAt } = await startConnectedClient();
      expect(readyAt).toHaveLength(1);

      // Healthy for five minutes, then the WebSocket drops.
      await jest.advanceTimersByTimeAsync(5 * 60_000);
      subscription.state = "subscribing";
      const droppedAt = Date.now();
      expect(droppedAt - readyAt.at(-1)!).toBeLessThan(PRESENCE_STALE_MS);

      // While disconnected, no heartbeat masks a relay that never returns.
      const sentBeforeDrop = readyAt.length;
      await jest.advanceTimersByTimeAsync(PRESENCE_STALE_MS);
      expect(readyAt).toHaveLength(sentBeforeDrop);

      // Resubscribing marks the connection fresh immediately.
      subscription.state = "subscribed";
      subscription.emit("subscribed", {});
      await jest.advanceTimersByTimeAsync(0);
      expect(readyAt).toHaveLength(sentBeforeDrop + 1);
      expect(readyAt.at(-1)).toBe(Date.now());

      await client.cleanup();
      expect(jest.getTimerCount()).toBe(0);
      const sentAtCleanup = readyAt.length;
      await jest.advanceTimersByTimeAsync(10 * 60_000);
      expect(readyAt).toHaveLength(sentAtCleanup);
    });

    it("never overlaps heartbeats and keeps beating after a transient failure", async () => {
      let readyCalls = 0;
      let releaseSlow!: () => void;
      const { client, subscription, readyAt } = await startConnectedClient(
        () => {
          readyCalls += 1;
          if (readyCalls === 2) {
            return new Promise<null>((resolve) => {
              releaseSlow = () => resolve(null);
            });
          }
          if (readyCalls === 3) {
            return Promise.reject(new Error("network unavailable"));
          }
          return Promise.resolve(null);
        },
      );

      await jest.advanceTimersByTimeAsync(30_000);
      expect(readyAt).toHaveLength(2);

      // A slow heartbeat blocks the next tick and a resubscribe request.
      subscription.emit("subscribed", {});
      await jest.advanceTimersByTimeAsync(90_000);
      expect(readyAt).toHaveLength(2);

      // Once it settles, the pending request runs exactly once (and fails).
      releaseSlow();
      await jest.advanceTimersByTimeAsync(0);
      expect(readyAt).toHaveLength(3);

      await jest.advanceTimersByTimeAsync(30_000);
      expect(readyAt).toHaveLength(4);

      await client.cleanup();
    });

    it("aborts a stalled readiness request and sends the queued reconnect heartbeat", async () => {
      // Node's native AbortSignal timer does not use Jest's fake clock.
      jest.spyOn(AbortSignal, "timeout").mockImplementation((delay) => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), delay);
        return controller.signal;
      });
      const network = jest.spyOn(globalThis, "fetch").mockImplementation(
        async (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () =>
              reject(init.signal?.reason),
            );
          }),
      );
      let calls = 0;
      const { client, subscription, readyAt } = await startConnectedClient(
        async () => {
          if (++calls !== 2) return null;
          const options = jest.mocked(ConvexHttpClient).mock.calls.at(-1)?.[1];
          const transport = options?.fetch ?? globalThis.fetch;
          await transport(`${config.convexUrl}/api/mutation`, {
            method: "POST",
          });
          return null;
        },
      );

      try {
        await jest.advanceTimersByTimeAsync(30_000);
        const signal = network.mock.calls[0]?.[1]?.signal;
        expect(readyAt).toHaveLength(2);
        subscription.emit("subscribed", {});
        await jest.advanceTimersByTimeAsync(9_999);
        expect(readyAt).toHaveLength(2);

        await jest.advanceTimersByTimeAsync(1);
        expect(signal?.aborted).toBe(true);
        expect(readyAt).toHaveLength(3);
      } finally {
        await client.cleanup();
      }
    });

    it("stops heartbeats for a registration the server reports inactive, even after a transient failure and with a resubscribe queued", async () => {
      let readyCalls = 0;
      let rejectInFlight!: (error: unknown) => void;
      const { client, subscription, readyAt, mutation } =
        await startConnectedClient(() => {
          readyCalls += 1;
          if (readyCalls === 2) {
            return Promise.reject(new Error("network unavailable"));
          }
          if (readyCalls === 3) {
            return new Promise<null>((_resolve, reject) => {
              rejectInFlight = reject;
            });
          }
          return Promise.resolve(null);
        });

      await jest.advanceTimersByTimeAsync(30_000);
      expect(readyAt).toHaveLength(2);

      // The inactive answer arrives while a resubscribe heartbeat is queued.
      await jest.advanceTimersByTimeAsync(30_000);
      expect(readyAt).toHaveLength(3);
      subscription.emit("subscribed", {});
      rejectInFlight(serverConvexError("Connection is no longer active"));
      await jest.advanceTimersByTimeAsync(0);
      expect(readyAt).toHaveLength(3);
      expect(inactiveGuidance()).toHaveLength(1);

      // Neither the timer nor later resubscribes retry the same registration.
      await jest.advanceTimersByTimeAsync(10 * 60_000);
      subscription.emit("subscribed", {});
      await jest.advanceTimersByTimeAsync(60_000);
      expect(readyAt).toHaveLength(3);
      expect(inactiveGuidance()).toHaveLength(1);

      // The client itself is left running for the user to restart.
      expect(subscription.unsubscribe).not.toHaveBeenCalled();
      expect(mutation).not.toHaveBeenCalledWith(
        "localSandbox:disconnect",
        expect.anything(),
      );

      await client.cleanup();
    });

    it.each([
      [
        "a plain Error with the same text",
        new Error("Connection is no longer active"),
      ],
      ["another ConvexError", serverConvexError("Rate limit exceeded")],
    ])("keeps beating and recovers after %s", async (_label, failure) => {
      let readyCalls = 0;
      const { client, readyAt } = await startConnectedClient(() =>
        ++readyCalls === 2 ? Promise.reject(failure) : Promise.resolve(null),
      );

      await jest.advanceTimersByTimeAsync(30_000);
      expect(readyAt).toHaveLength(2);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(readyAt).toHaveLength(4);
      expect(inactiveGuidance()).toHaveLength(0);
      expect(jest.mocked(console.log).mock.calls.flat().join("\n")).toContain(
        "Relay heartbeat restored",
      );

      await client.cleanup();
    });

    it("heartbeats normally for a new registration after the previous one was reported inactive", async () => {
      let readyCalls = 0;
      const { client, readyAt, mutation } = await startConnectedClient(() =>
        ++readyCalls === 2
          ? Promise.reject(serverConvexError("Connection is no longer active"))
          : Promise.resolve(null),
      );
      await jest.advanceTimersByTimeAsync(60_000);
      expect(readyAt).toHaveLength(2);

      const internals = client as unknown as {
        connect: () => Promise<void>;
        startIdleCheck: () => void;
      };
      internals.startIdleCheck = jest.fn();
      await internals.connect();
      expect(mutation).toHaveBeenLastCalledWith("localSandbox:ready", {
        token: config.token,
        connectionId: "connection-2",
      });
      expect(readyAt).toHaveLength(3);

      await jest.advanceTimersByTimeAsync(60_000);
      expect(readyAt).toHaveLength(5);

      await client.cleanup();
    });
  });

  describe("relay disconnect, token failure, idle protection, and PTY parity", () => {
    beforeEach(() => {
      jest.useFakeTimers();
      jest.spyOn(console, "log").mockImplementation(() => {});
      jest.spyOn(console, "info").mockImplementation(() => {});
      jest.spyOn(console, "warn").mockImplementation(() => {});
      jest.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
    });

    async function startRealCentrifugoClient(options?: {
      onExitRequested?: jest.Mock;
      onMutation?: (name: string, args: unknown) => Promise<unknown>;
    }) {
      const onExitRequested = options?.onExitRequested ?? jest.fn();
      const client = new LocalSandboxClient(config, { onExitRequested });
      const mutation = jest.fn(async (name: string, args: unknown) => {
        if (options?.onMutation) {
          const custom = await options.onMutation(name, args);
          if (custom !== undefined) return custom;
        }
        if (name === "localSandbox:connect") {
          return {
            success: true,
            userId: "user-1",
            connectionId: "connection-1",
            centrifugoToken: "relay-token",
            centrifugoWsUrl: "wss://relay.example.test/connection/websocket",
          };
        }
        return null;
      });
      const internals = client as unknown as {
        convexHttp: { mutation: typeof mutation };
        readinessHttp: { mutation: typeof mutation };
      };
      internals.convexHttp.mutation = mutation;
      internals.readinessHttp.mutation = mutation;
      await client.start();
      const centrifuge = mockRelayClients.at(-1)!;
      const subscription = centrifuge.subscriptions[0]!;
      return { client, centrifuge, subscription, onExitRequested, mutation };
    }

    it("retries code 3502 stale disconnects up to 3 times, resets on subscribed, and exits on the 4th", async () => {
      const { client, centrifuge, subscription, onExitRequested } =
        await startRealCentrifugoClient();
      centrifuge.connect.mockClear();

      // 3 consecutive stale disconnects trigger manual reconnects without exiting.
      centrifuge.emit("disconnected", { code: 3502, reason: "stale" });
      centrifuge.emit("disconnected", { code: 3502, reason: "stale" });
      centrifuge.emit("disconnected", { code: 3502, reason: "stale" });
      expect(centrifuge.connect).toHaveBeenCalledTimes(3);
      expect(onExitRequested).not.toHaveBeenCalled();

      // Resubscribing resets the stale reconnect counter.
      subscription.emit("subscribed", {});
      centrifuge.emit("disconnected", { code: 3502, reason: "stale" });
      centrifuge.emit("disconnected", { code: 3502, reason: "stale" });
      centrifuge.emit("disconnected", { code: 3502, reason: "stale" });
      expect(centrifuge.connect).toHaveBeenCalledTimes(6);
      expect(onExitRequested).not.toHaveBeenCalled();

      // A 4th consecutive 3502 without resubscribing exits cleanly instead of hanging.
      centrifuge.emit("disconnected", { code: 3502, reason: "stale" });
      await jest.advanceTimersByTimeAsync(0);
      expect(centrifuge.connect).toHaveBeenCalledTimes(6);
      expect(onExitRequested).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          message: expect.stringContaining("stale (code 3502)"),
        }),
      );
      await client.cleanup();
    });

    it("exits cleanly on non-reconnectable server disconnects instead of hanging", async () => {
      const { client, centrifuge, onExitRequested } =
        await startRealCentrifugoClient();

      centrifuge.emit("disconnected", {
        code: 3503,
        reason: "force disconnect",
      });
      await jest.advanceTimersByTimeAsync(0);

      expect(onExitRequested).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          message: "Disconnected from Centrifugo: force disconnect (code 3503)",
        }),
      );
      await client.cleanup();
    });

    it.each(["unauthorized", "terminated"] as const)(
      "disconnects Centrifuge synchronously before slow cleanup on fatal getToken (%s)",
      async (mode) => {
        let releaseTermination!: (confirmed: boolean) => void;
        mockConfirmProcessTermination.mockImplementationOnce(
          () =>
            new Promise<boolean>((resolve) => {
              releaseTermination = resolve;
            }),
        );
        const { client, centrifuge, onExitRequested } =
          await startRealCentrifugoClient({
            onMutation: async (name) => {
              if (name !== "localSandbox:refreshCentrifugoToken")
                return undefined;
              if (mode === "unauthorized") {
                throw Object.assign(new Error("Invalid token"), {
                  data: { code: "UNAUTHORIZED" },
                });
              }
              return {
                ok: false,
                terminated: true,
                reason: "connection_inactive",
                connectionId: "connection-1",
                clientVersion: "0.9.1",
                status: "disconnected",
                disconnectReason: "token_regenerated",
                msSinceDisconnected: 1000,
                msSinceLastHeartbeat: 2000,
                msSinceCreated: 5000,
              };
            },
          });

        // Hold an active command so performCleanup() pauses awaiting termination.
        (
          client as unknown as { activeStreamCommands: Map<string, unknown> }
        ).activeStreamCommands.set("running-cmd", { pid: 9999 });

        await expect(centrifuge.options.getToken!()).rejects.toBeDefined();

        // disconnect() MUST already have run synchronously before cleanup finishes,
        // so Centrifuge cannot loop on getToken() during shutdown.
        expect(centrifuge.disconnect).toHaveBeenCalledTimes(1);
        expect(onExitRequested).not.toHaveBeenCalled();

        // Advance microtasks so performCleanup reaches terminateActiveStreamCommands().
        await jest.advanceTimersByTimeAsync(0);
        expect(onExitRequested).not.toHaveBeenCalled();
        releaseTermination(true);
        await jest.advanceTimersByTimeAsync(0);

        // Synchronous disconnected event from disconnect() must not overwrite the fatal reason.
        expect(onExitRequested).toHaveBeenCalledTimes(1);
        expect(onExitRequested).toHaveBeenCalledWith(
          1,
          expect.objectContaining({
            message:
              mode === "unauthorized"
                ? "Centrifugo token was rejected"
                : "Centrifugo refresh aborted: connection_inactive",
          }),
        );
      },
    );

    it.each(["stream_command", "acknowledged_output", "pty_session"] as const)(
      "does not idle-timeout while %s is active and refreshes idle window afterward",
      async (activeKind) => {
        const { client, onExitRequested } = await startRealCentrifugoClient();
        const internals = client as unknown as {
          activeStreamCommands: Map<string, unknown>;
          acknowledgedOutputs: Map<string, { stop: jest.Mock }>;
        };
        const stopStream = jest.fn();

        if (activeKind === "stream_command") {
          internals.activeStreamCommands.set("cmd-1", { pid: 100 });
        } else if (activeKind === "acknowledged_output") {
          internals.acknowledgedOutputs.set("cmd-1", { stop: stopStream });
        } else {
          mockHasActiveSessions.mockReturnValue(true);
        }

        // More than 1 hour passes while work is active -> must NOT exit.
        await jest.advanceTimersByTimeAsync(90 * 60_000);
        expect(onExitRequested).not.toHaveBeenCalled();

        // Work completes; user gets a fresh 1-hour idle window before exit.
        internals.activeStreamCommands.clear();
        internals.acknowledgedOutputs.clear();
        mockHasActiveSessions.mockReturnValue(false);

        await jest.advanceTimersByTimeAsync(55 * 60_000);
        expect(onExitRequested).not.toHaveBeenCalled();

        await jest.advanceTimersByTimeAsync(5 * 60_000);
        await jest.advanceTimersByTimeAsync(0);
        expect(onExitRequested).toHaveBeenCalledWith(
          0,
          expect.objectContaining({ message: "Local sandbox idle timeout" }),
        );
        await client.cleanup();
      },
    );

    it("publishes pty_error when pty_input or pty_kill targets an unknown or failing session", async () => {
      const client = new LocalSandboxClient(config);
      const publishToChannel = jest.fn().mockResolvedValue(undefined);
      const internals = client as unknown as {
        handlePtyInput: (msg: {
          type: "pty_input";
          sessionId: string;
          data: string;
          targetConnectionId: string;
        }) => void;
        handlePtyKill: (msg: {
          type: "pty_kill";
          sessionId: string;
          targetConnectionId: string;
        }) => void;
        publishToChannel: typeof publishToChannel;
      };
      internals.publishToChannel = publishToChannel;

      mockPtyWrite.mockReturnValueOnce(false);
      internals.handlePtyInput({
        type: "pty_input",
        sessionId: "missing-1",
        data: "ls\n",
        targetConnectionId: "connection-1",
      });
      mockPtyWrite.mockImplementationOnce(() => {
        throw new Error("write EIO");
      });
      internals.handlePtyInput({
        type: "pty_input",
        sessionId: "broken-1",
        data: "ls\n",
        targetConnectionId: "connection-1",
      });
      mockPtyStop.mockReturnValueOnce(false);
      internals.handlePtyKill({
        type: "pty_kill",
        sessionId: "missing-2",
        targetConnectionId: "connection-1",
      });
      mockPtyStop.mockImplementationOnce(() => {
        throw new Error("kill EPERM");
      });
      internals.handlePtyKill({
        type: "pty_kill",
        sessionId: "broken-2",
        targetConnectionId: "connection-1",
      });

      expect(publishToChannel).toHaveBeenCalledWith({
        type: "pty_error",
        sessionId: "missing-1",
        message: "PTY session missing-1 not found",
      });
      expect(publishToChannel).toHaveBeenCalledWith({
        type: "pty_error",
        sessionId: "broken-1",
        message: "write EIO",
      });
      expect(publishToChannel).toHaveBeenCalledWith({
        type: "pty_error",
        sessionId: "missing-2",
        message: "PTY session missing-2 not found",
      });
      expect(publishToChannel).toHaveBeenCalledWith({
        type: "pty_error",
        sessionId: "broken-2",
        message: "kill EPERM",
      });
    });

    it("removes listeners and unregisters the subscription from Centrifuge during cleanup", async () => {
      const { client, centrifuge, subscription } =
        await startRealCentrifugoClient();
      const subRemoveSpy = jest.spyOn(subscription, "removeAllListeners");
      const clientRemoveSpy = jest.spyOn(centrifuge, "removeAllListeners");

      await client.cleanup();

      expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
      expect(subRemoveSpy).toHaveBeenCalledTimes(1);
      expect(centrifuge.removeSubscription).toHaveBeenCalledWith(subscription);
      expect(centrifuge.disconnect).toHaveBeenCalledTimes(1);
      expect(clientRemoveSpy).toHaveBeenCalledTimes(1);
      expect(subscription.listenerCount("publication")).toBe(0);
      expect(centrifuge.listenerCount("disconnected")).toBe(0);
      expect(centrifuge.listenerCount("connected")).toBe(0);
      expect(() => centrifuge.emit("error", new Error("late"))).not.toThrow();
    });
  });
});
