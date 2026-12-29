/** @jest-environment node */

import { EventEmitter } from "events";

const mockSpawn = jest.fn();

/** One relay channel as the client sees it. */
class MockSubscription extends EventEmitter {
  state = "unsubscribed";
  published: Record<string, unknown>[] = [];
  /** While set, the relay is unreachable: every publish is rejected. */
  down = false;
  unsubscribed = false;
  constructor(readonly channel: string) {
    super();
  }
  subscribe() {
    this.state = "subscribed";
    queueMicrotask(() => this.emit("subscribed", {}));
  }
  unsubscribe() {
    this.unsubscribed = true;
    this.state = "unsubscribed";
  }
  async ready() {}
  async presence() {
    return { clients: {} };
  }
  async publish(data: Record<string, unknown>) {
    if (this.down) throw new Error("relay unreachable");
    this.published.push(JSON.parse(JSON.stringify(data)));
  }
  /** A message from the run's worker. */
  receive(data: Record<string, unknown>) {
    this.emit("publication", { data });
  }
}

const mockSubscriptions = new Map<string, MockSubscription>();

jest.mock("centrifuge", () => ({
  SubscriptionState: { Subscribed: "subscribed" },
  Centrifuge: class extends (require("events").EventEmitter as {
    new (): EventEmitter;
  }) {
    newSubscription(channel: string) {
      const subscription = new MockSubscription(channel);
      mockSubscriptions.set(channel, subscription);
      return subscription;
    }
    removeSubscription() {}
    connect() {
      queueMicrotask(() => this.emit("connected", { transport: "websocket" }));
    }
    disconnect() {}
  },
}));

jest.mock("convex/browser", () => ({
  ConvexHttpClient: jest.fn().mockImplementation(() => ({
    mutation: jest.fn(async (name: string) =>
      name === "localSandbox:connect"
        ? {
            success: true,
            userId: "user-1",
            connectionId: "connection-1",
            centrifugoToken: "relay-token",
            centrifugoWsUrl: "wss://relay.example.test/connection/websocket",
          }
        : null,
    ),
  })),
}));

jest.mock("child_process", () => ({
  ...jest.requireActual("child_process"),
  spawn: (...args: unknown[]) => mockSpawn(...args),
}));

jest.mock("../command-identity", () => ({
  commandIdentityFromEnvironment: () => undefined,
}));

jest.mock("../environment-identity", () => ({
  getEnvironmentId: jest.fn().mockResolvedValue("test-environment"),
}));

jest.mock("../process-runner", () => ({
  ProcessRunner: jest.fn().mockImplementation(() => ({
    on: jest.fn(),
    stopAll: jest.fn(),
  })),
  isPtyAvailable: () => true,
}));

jest.mock("../command-cancellation", () => ({
  confirmProcessTermination: jest.fn().mockResolvedValue(true),
  isProcessTreeTerminationConfirmed: () => true,
}));

jest.mock("../private-artifact-hardening", () => ({
  preparePrivateArtifactStorage: jest.fn().mockResolvedValue({ ready: true }),
}));

import { LocalSandboxClient } from "../index";
import { parseDesktopSessionProof } from "@/lib/centrifugo/desktop-session";

const CONNECTION = "sandbox:connection:connection-1#user-1";
const operationChannel = (commandId: string) =>
  `sandbox:operation:connection-1:command:${commandId}#user-1`;
const NONCE = "0123456789abcdef0123456789abcdef";

const settle = async () => {
  for (let turn = 0; turn < 20; turn++)
    await new Promise((resolve) => setImmediate(resolve));
};

/** Retained frames are resent on the output window's own short timer. */
const until = async (done: () => boolean) => {
  for (let attempt = 0; attempt < 80 && !done(); attempt++)
    await new Promise((resolve) => setTimeout(resolve, 25));
};

function fakeProcess() {
  return Object.assign(new EventEmitter(), {
    pid: 4321,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
  });
}

describe("LocalSandboxClient session recovery", () => {
  let client: LocalSandboxClient;
  let connection: MockSubscription;
  let quiet: jest.SpyInstance[];

  beforeEach(async () => {
    mockSubscriptions.clear();
    mockSpawn.mockReset();
    quiet = (["log", "info", "warn"] as const).map((method) =>
      jest.spyOn(console, method).mockImplementation(() => {}),
    );
    client = new LocalSandboxClient({
      convexUrl: "http://127.0.0.1:3210",
      token: "test-token",
      name: "test",
    });
    await client.start();
    connection = mockSubscriptions.get(CONNECTION)!;
  });

  afterEach(async () => {
    await client.cleanup();
    for (const spy of quiet) spy.mockRestore();
  });

  const challenge = async (commandIds: string[] = []) => {
    connection.published.length = 0;
    connection.receive({
      type: "desktop_session_challenge",
      nonce: NONCE,
      targetConnectionId: "connection-1",
      commandIds,
    });
    await settle();
    return connection.published.find(
      (message) => message.type === "desktop_session_proof",
    );
  };

  const startCommand = async (
    commandId: string,
    extra: Record<string, unknown> = {},
  ) => {
    const proc = fakeProcess();
    mockSpawn.mockReturnValueOnce(proc);
    connection.receive({
      type: "command",
      commandId,
      command: "echo hi",
      timeout: 30_000,
      displayName: "",
      operationChannel: true,
      targetConnectionId: "connection-1",
      ...extra,
    });
    await settle();
    return {
      proc,
      operation: mockSubscriptions.get(operationChannel(commandId))!,
    };
  };

  const frames = (operation: MockSubscription) =>
    operation.published.filter((message) => message.type !== "operation_ready");

  it("proves the same process to the run's observer in the form it accepts", async () => {
    const first = await challenge();
    const second = await challenge();

    // The worker's own parser is the contract: a proof it rejects would
    // leave every run on this host stopping at the first relay drop.
    expect(parseDesktopSessionProof(first)).toEqual({
      type: "desktop_session_proof",
      nonce: NONCE,
      connectionId: "connection-1",
      launchId: expect.stringMatching(/^[0-9a-f]{32}$/),
      pageGeneration: 0,
      retainedCommandIds: [],
    });
    expect(second?.launchId).toBe(first?.launchId);
  });

  it("ignores a challenge addressed to another connection", async () => {
    connection.published.length = 0;
    connection.receive({
      type: "desktop_session_challenge",
      nonce: NONCE,
      targetConnectionId: "connection-2",
      commandIds: [],
    });
    await settle();

    expect(connection.published).toEqual([]);
  });

  it("replays output lost to a relay drop without running the command again", async () => {
    const { proc, operation } = await startCommand("command-1", {
      outputProtocol: "ack-v1",
    });
    proc.stdout.emit("data", Buffer.from("before\n"));
    await settle();
    expect(frames(operation)).toEqual([
      {
        type: "stdout",
        data: "before\n",
        commandId: "command-1",
        sequence: 0,
        outputProtocol: "ack-v1",
      },
    ]);
    operation.receive({
      type: "command_output_ack",
      commandId: "command-1",
      sequence: 0,
      targetConnectionId: "connection-1",
    });

    // The relay drops; the command keeps running and finishes meanwhile.
    operation.down = true;
    proc.stdout.emit("data", Buffer.from("during\n"));
    proc.emit("close", 0, null);
    await settle();
    expect(frames(operation)).toHaveLength(1);

    // Back online: the proof names the command as still replayable, and the
    // receiver asks for everything after the last frame it holds.
    operation.down = false;
    expect((await challenge(["command-1"]))?.retainedCommandIds).toEqual([
      "command-1",
    ]);
    operation.receive({
      type: "command_output_resume",
      commandId: "command-1",
      sequence: 0,
      targetConnectionId: "connection-1",
    });
    await until(() => frames(operation).length >= 3);

    // Frames keep their original sequence; the receiver orders them.
    expect(frames(operation).slice(1)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "stdout",
          data: "during\n",
          sequence: 1,
        }),
        expect.objectContaining({ type: "exit", exitCode: 0, sequence: 2 }),
      ]),
    );
    expect(mockSpawn).toHaveBeenCalledTimes(1);

    // Only the receiver's acknowledgement of the exit releases the output.
    expect(operation.unsubscribed).toBe(false);
    operation.receive({
      type: "command_output_ack",
      commandId: "command-1",
      sequence: 2,
      targetConnectionId: "connection-1",
    });
    await settle();
    expect(operation.unsubscribed).toBe(true);
    expect((await challenge(["command-1"]))?.retainedCommandIds).toEqual([]);
  });

  it("sends a 64 KiB read as frames that each fit one relay message", async () => {
    const { proc, operation } = await startCommand("command-3", {
      outputProtocol: "ack-v1",
    });
    const output = "a" + "😀".repeat(16 * 1024 - 1) + "end";
    proc.stdout.emit("data", Buffer.from(output));
    proc.emit("close", 0, null);
    await until(() => frames(operation).some(({ type }) => type === "exit"));

    // Pieces of one larger frame would share a single publish timeout.
    const sent = frames(operation).slice(0, -1);
    for (const { type, data } of sent) {
      expect(type).toBe("stdout");
      expect(Buffer.byteLength(String(data))).toBeLessThanOrEqual(16 * 1024);
    }
    expect(sent.map(({ data }) => data).join("")).toBe(output);
  });

  it("keeps the unsequenced stream for a receiver that did not ask to retain output", async () => {
    const { proc, operation } = await startCommand("command-2");
    proc.stdout.emit("data", Buffer.from("out\n"));
    proc.emit("close", 0, null);
    await settle();

    expect(frames(operation)).toEqual([
      { type: "stdout", data: "out\n", commandId: "command-2" },
      { type: "exit", exitCode: 0, commandId: "command-2" },
    ]);
    expect((await challenge(["command-2"]))?.retainedCommandIds).toEqual([]);
  });

  it("tells a waiting run that it is shutting down on purpose", async () => {
    connection.published.length = 0;

    await client.cleanup();

    expect(connection.published).toEqual([
      { type: "desktop_session_ended", connectionId: "connection-1" },
    ]);
  });

  it("advertises session recovery so the worker may wait for it", () => {
    const capabilities = (
      client as unknown as { getCapabilities: () => Record<string, unknown> }
    ).getCapabilities();

    expect(capabilities.sessionRecovery).toBe(true);
  });
});
