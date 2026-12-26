/** @jest-environment node */
import { EventEmitter } from "node:events";
import { LocalConnectionLostError } from "@/lib/chat/local-connection-stop";
import {
  desktopOperationDigest,
  redeemDesktopOperation,
} from "@/lib/desktop/authorized-operation";
import { CentrifugoMessageReassembler } from "@/packages/local/src/centrifugo-transport";
import { createCentrifugoPtyHandle } from "../centrifugo-pty-adapter";
import { CentrifugoSandbox } from "../centrifugo-sandbox";
import { LocalCommandRelayUnsubscribedError } from "../local-sandbox-errors";

// The sandbox, dispatch, relay HTTP client and permission code are real. Only
// the network is simulated, each part with its own delay: the relay's
// WebSocket and HTTP API, Redis, and a host that redeems permissions once.
jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("@/lib/centrifugo/jwt", () => ({
  generateCentrifugoToken: jest.fn().mockResolvedValue("token"),
}));
jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: () => mockRedis,
}));
jest.mock("centrifuge", () => ({
  ...jest.requireActual("centrifuge"),
  Centrifuge: jest.fn(() => new MockClient()),
}));

const CONNECTION = "conn-1";
type Timing = { connectMs: number; onlineMs: number; writeMs: number };
const SLOW: Timing = { connectMs: 400, onlineMs: 140, writeMs: 100 };
const FAST: Timing = { connectMs: 110, onlineMs: 45, writeMs: 5 };

let timing: Timing;
/** What the relay reports about the host. */
let online: boolean;
/** A Desktop host refuses a command without a permission, as the app does. */
let isDesktopHost: boolean;
let redisDown: boolean;
let connectError: Record<string, unknown> | undefined;
let startedAt: number;
let events: [event: string, atMs: number][];
/** Commands the host accepted, with the environment they ran with. */
let executed: { command: unknown; env: unknown }[];
let grants: Map<string, { value: unknown; expiresAt: number }>;
let reassembler: CentrifugoMessageReassembler;
let clients: MockClient[];
let beforeSend: (() => void) | undefined;

const note = (event: string) => events.push([event, Date.now() - startedAt]);
const delay = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));
const times = (event: string) =>
  events.filter(([name]) => name === event).map(([, at]) => at);
const advance = (ms: number) => jest.advanceTimersByTimeAsync(ms);

const mockRedis = {
  async set(key: string, value: unknown, { ex }: { ex: number }) {
    note("permission");
    await delay(timing.writeMs);
    if (redisDown) throw new Error("redis unavailable");
    grants.set(key, { value, expiresAt: Date.now() + ex * 1000 });
  },
  async getdel(key: string) {
    const grant = grants.get(key);
    grants.delete(key);
    return grant && grant.expiresAt > Date.now() ? grant.value : null;
  },
};

const presenceNow = () =>
  online ? { host: { conn_info: { connectionId: CONNECTION } } } : {};

class MockSubscription extends EventEmitter {
  subscribe() {}
  unsubscribe() {}
  async ready() {}
  async presence() {
    note("online");
    const presence = presenceNow();
    await delay(timing.onlineMs);
    return { clients: presence };
  }
  async publish(message: Record<string, unknown>) {
    hostReceives(message);
  }
}

class MockClient extends EventEmitter {
  subscriptions: MockSubscription[] = [];
  constructor() {
    super();
    clients.push(this);
  }
  /** The operation's own channel, which carries the host's replies. */
  get reply() {
    return this.subscriptions[0];
  }
  newSubscription() {
    const subscription = new MockSubscription();
    this.subscriptions.push(subscription);
    return subscription;
  }
  removeSubscription() {}
  disconnect() {}
  connect() {
    setTimeout(() => {
      if (connectError) {
        this.emit("error", connectError);
        return;
      }
      this.emit("connected");
      this.reply.emit("subscribed", {});
    }, timing.connectMs);
  }
}

function hostReceives(fragment: Record<string, unknown>) {
  beforeSend?.();
  note("sent");
  const message = reassembler.accept(fragment) as
    Record<string, unknown> | undefined;
  if (!message) return;
  void (async () => {
    const { authorizationId, operationChannel: _, ...payload } = message;
    const { commandId, requestId, sessionId } = payload;
    const reply = (data: Record<string, unknown>) =>
      clients[0].reply.emit("publication", {
        data: { commandId, requestId, sessionId, ...data },
      });
    reply({ type: "operation_ready" });
    if (payload.type !== "command") return;
    if (isDesktopHost) {
      const grant = await redeemDesktopOperation(String(authorizationId));
      if (grant?.digest !== desktopOperationDigest(payload)) {
        reply({ type: "error", message: "permission refused" });
        return;
      }
    }
    executed.push({ command: payload.command, env: payload.env });
    reply({ type: "exit", exitCode: 0 });
  })();
}

const json = (body: unknown) =>
  ({ ok: true, json: async () => body }) as Response;

function relayHttpApi(url: string | URL | Request, init?: RequestInit) {
  if (String(url).endsWith("/api/publish")) {
    hostReceives(JSON.parse(String(init?.body)).data);
    return Promise.resolve(json({ result: {} }));
  }
  note("online");
  const presence = presenceNow();
  return new Promise<Response>((resolve, reject) => {
    const { signal } = init!;
    const end = () => {
      clearTimeout(answer);
      note("online_ended");
      reject(signal!.reason);
    };
    const answer = setTimeout(() => {
      signal!.removeEventListener("abort", end);
      resolve(json({ result: { presence } }));
    }, timing.onlineMs);
    signal!.addEventListener("abort", end);
  });
}

/** The run's live readiness, dropped and restored by the test. */
function hostGate(ready = true) {
  let epoch = 0;
  let lost: Error | undefined;
  let waiters: { resolve: () => void; reject: (error: unknown) => void }[] = [];
  const settle = (each: (waiter: (typeof waiters)[number]) => void) => {
    const settled = waiters;
    waiters = [];
    settled.forEach(each);
  };
  const gate = {
    isReady: () => ready,
    readinessEpoch: () => epoch,
    waitUntilReady: (signal?: AbortSignal) =>
      new Promise<void>((resolve, reject) => {
        if (lost) return reject(lost);
        waiters.push({ resolve, reject });
        signal?.addEventListener("abort", () => reject(signal.reason));
      }),
  };
  return {
    gate,
    drop() {
      ready = false;
      epoch++;
    },
    restore() {
      ready = true;
      settle(({ resolve }) => resolve());
    },
    lose(error: Error) {
      this.drop();
      lost = error;
      settle(({ reject }) => reject(error));
    },
  };
}

type RunOptions = Parameters<CentrifugoSandbox["commands"]["run"]>[1];

function desktop({ isDesktop = true, gate = undefined as unknown } = {}) {
  isDesktopHost = isDesktop;
  const sandbox = new CentrifugoSandbox(
    "user-1",
    {
      connectionId: CONNECTION,
      name: "Computer",
      isDesktop,
      capabilities: {
        commands: true,
        files: true,
        pty: true,
        operationChannels: true,
      },
    },
    { wsUrl: "ws://relay.invalid", tokenSecret: "unused" },
  );
  if (gate) sandbox.setDispatchGate(gate as never);
  return sandbox;
}

/** Starts a command at 0 ms; `outcome` stays empty until it settles. */
async function start(
  options: RunOptions = {},
  host: Parameters<typeof desktop>[0] = {},
  command = "whoami",
) {
  const outcome: { exitCode?: number; stderr?: string; error?: Error } = {};
  void desktop(host)
    .commands.run(command, options)
    .then(
      ({ exitCode, stderr }) => Object.assign(outcome, { exitCode, stderr }),
      (error) => Object.assign(outcome, { error }),
    );
  await advance(0);
  return outcome;
}

const savedEnv = process.env;
const savedFetch = global.fetch;
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

beforeEach(() => {
  process.env = {
    ...savedEnv,
    CENTRIFUGO_SERVER_API_ENABLED: "true",
    CENTRIFUGO_API_URL: "http://127.0.0.1:9000",
    CENTRIFUGO_API_KEY: "test-api-key",
  };
  global.fetch = relayHttpApi as typeof fetch;
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.useFakeTimers();
  timing = SLOW;
  online = true;
  redisDown = false;
  connectError = undefined;
  startedAt = Date.now();
  events = [];
  executed = [];
  grants = new Map();
  reassembler = new CentrifugoMessageReassembler();
  clients = [];
  beforeSend = undefined;
  unhandled.length = 0;
  process.on("unhandledRejection", onUnhandled);
});

afterEach(async () => {
  jest.useRealTimers();
  await new Promise((resolve) => setImmediate(resolve));
  process.off("unhandledRejection", onUnhandled);
  jest.restoreAllMocks();
  process.env = savedEnv;
  global.fetch = savedFetch;
  expect(unhandled).toEqual([]);
});

describe("a Desktop command's checks while its relay connection opens", () => {
  it.each([
    ["slow", SLOW, 400],
    ["fast", FAST, 110],
    ["a 3 s online check", { ...SLOW, onlineMs: 3_000 }, 3_000],
  ])("sends once the slowest finishes (%s)", async (_name, given, sentAt) => {
    timing = given;
    const outcome = await start();
    await advance(5_000);
    expect(times("sent")).toEqual([sentAt]);
    expect(outcome).toMatchObject({ exitCode: 0 });
    expect(executed).toHaveLength(1);
  });

  it("keeps the order open, online, permission, send without the relay HTTP API", async () => {
    delete process.env.CENTRIFUGO_SERVER_API_ENABLED;
    const outcome = await start();
    await advance(1_000);
    expect(events).toEqual([
      ["online", 400],
      ["permission", 540],
      ["sent", 640],
    ]);
    expect(outcome).toMatchObject({ exitCode: 0 });
  });

  it("starts nothing early for a Remote Control host, which needs no permission", async () => {
    const outcome = await start({}, { isDesktop: false });
    await advance(1_000);
    expect(events).toEqual([
      ["online", 400],
      ["sent", 540],
    ]);
    expect(outcome).toMatchObject({ exitCode: 0 });
  });

  it.each([
    [
      "file request",
      (sandbox: CentrifugoSandbox) => sandbox.files.write("/tmp/a", "text"),
    ],
    [
      "terminal",
      (sandbox: CentrifugoSandbox) =>
        createCentrifugoPtyHandle(sandbox, { cols: 80, rows: 24 } as never),
    ],
  ])("starts nothing early for a %s", async (_name, operate) => {
    void Promise.resolve(operate(desktop())).catch(() => {});
    await advance(1_000);
    expect(events.slice(0, 3)).toEqual([
      ["online", 400],
      ["permission", 540],
      ["sent", 640],
    ]);
  });

  it("authorizes exactly the command it sends when the caller changes its environment meanwhile", async () => {
    const envVars = { TARGET: "first" };
    const outcome = await start({ envVars });
    await advance(200);
    envVars.TARGET = "second";
    await advance(1_000);
    expect(outcome).toMatchObject({ exitCode: 0 });
    expect(executed).toEqual([{ command: "whoami", env: { TARGET: "first" } }]);
  });
});

describe("a host that is not ready", () => {
  it("starts no check until it is ready", async () => {
    const host = hostGate(false);
    const outcome = await start({}, { gate: host.gate });
    await advance(600);
    expect(events).toEqual([]);
    host.restore();
    await advance(1_000);
    expect(events).toEqual([
      ["online", 600],
      ["permission", 740],
      ["sent", 840],
    ]);
    expect(outcome).toMatchObject({ exitCode: 0 });
  });

  it.each([
    // [connection opens, readiness drops, readiness returns, checks repeat]
    ["stays away past the open", 400, 200, 1_000, 1_000],
    ["returns before the open", 400, 200, 300, 400],
    ["drops after the open, before both answers", 50, 100, 120, 140],
  ])(
    "discards both answers and repeats both checks in order when it %s",
    async (_name, connectMs, dropAt, returnAt, repeatAt) => {
      timing = { ...SLOW, connectMs };
      const host = hostGate();
      const outcome = await start({}, { gate: host.gate });
      setTimeout(() => host.drop(), dropAt);
      setTimeout(() => host.restore(), returnAt);
      await advance(200);
      const [firstPermission] = grants.keys();
      await advance(2_000);
      expect(events).toEqual([
        ["online", 0],
        ["permission", 0],
        ["online", repeatAt],
        ["permission", repeatAt + 140],
        ["sent", repeatAt + 240],
      ]);
      expect(outcome).toMatchObject({ exitCode: 0 });
      // The host redeemed the second permission; the first was never sent.
      expect([...grants.keys()]).toEqual([firstPermission]);
    },
  );

  it.each([
    ["before the open", 400],
    ["once open, while that answer is on its way", 50],
  ])(
    "does not report a returned computer as offline when it dropped %s",
    async (_name, connectMs) => {
      timing = { ...SLOW, connectMs };
      online = false;
      const host = hostGate();
      const outcome = await start({}, { gate: host.gate });
      await advance(100);
      host.drop();
      online = true;
      host.restore();
      await advance(1_000);
      expect(outcome).toMatchObject({ exitCode: 0 });
      expect(executed).toHaveLength(1);
    },
  );

  it("reports the run's own loss of the host before an early offline answer", async () => {
    online = false;
    const host = hostGate();
    const outcome = await start({}, { gate: host.gate });
    await advance(200);
    host.lose(new LocalConnectionLostError("selected_host_left"));
    await advance(1_000);
    expect(outcome.error?.message).toBe(
      new LocalConnectionLostError("selected_host_left").message,
    );
    expect(times("sent")).toEqual([]);
  });

  it("repeats the checks after an open so slow that the permission would have expired", async () => {
    timing = { ...SLOW, connectMs: 95_000 };
    const outcome = await start({ timeoutMs: 120_000 });
    await advance(96_000);
    expect(times("online")).toEqual([0, 95_000]);
    expect(times("sent")).toEqual([95_240]);
    expect(outcome).toMatchObject({ exitCode: 0 });
  });
});

describe("a check that fails while the connection opens", () => {
  it.each([
    ["the computer is offline", true, false],
    ["the permission cannot be saved", false, true],
    // Redis answers first here, and offline still wins.
    ["both fail", true, true],
  ])("reports it only once open when %s", async (_name, offline, noRedis) => {
    online = !offline;
    redisDown = noRedis;
    const outcome = await start();
    await advance(399);
    expect(outcome).toEqual({});
    await advance(1);
    if (offline)
      expect(outcome.error).toBeInstanceOf(LocalCommandRelayUnsubscribedError);
    else
      expect(outcome.error).toMatchObject({
        message: "Failed to publish command: redis unavailable",
        dispatched: false,
      });
    await advance(1_000);
    expect(times("sent")).toEqual([]);
  });

  it.each([
    ["the computer is offline", true, false],
    ["the permission cannot be saved", false, true],
  ])(
    "reports a failed connection, still retryable, even when %s",
    async (_name, offline, noRedis) => {
      online = !offline;
      redisDown = noRedis;
      connectError = {
        type: "transport",
        error: { code: 2, message: "transport closed" },
      };
      const outcome = await start();
      await advance(1_000);
      expect(outcome.error).toMatchObject({
        message: "Centrifugo client error: transport closed",
        retryable: true,
        dispatched: false,
      });
      expect(times("sent")).toEqual([]);
    },
  );
});

describe("Stop and reconnects", () => {
  it.each([
    ["while connecting, before either answer", 50, SLOW, true],
    ["while connecting, after both answers", 300, SLOW, false],
    [
      "once open, during the online check",
      200,
      { ...SLOW, connectMs: 50, onlineMs: 3_000 },
      true,
    ],
  ])(
    "ends the command at once and sends nothing: %s",
    async (_name, stopAt, given, checkRunning) => {
      timing = given;
      const stop = new AbortController();
      const outcome = await start({ signal: stop.signal });
      await advance(stopAt);
      stop.abort();
      await advance(0);
      expect(outcome).toMatchObject({ exitCode: 130 });
      expect(times("online_ended")).toEqual(checkRunning ? [stopAt] : []);
      // The connection may still open afterwards.
      clients[0].reply.emit("subscribed", {});
      await advance(5_000);
      expect(times("online")).toEqual([0]);
      expect(times("sent")).toEqual([]);
    },
  );

  it("sends nothing when stopped while only the permission is outstanding", async () => {
    timing = { connectMs: 50, onlineMs: 100, writeMs: 300 };
    const stop = new AbortController();
    const outcome = await start({ signal: stop.signal });
    await advance(200);
    stop.abort();
    await advance(1_000);
    expect(outcome).toMatchObject({ exitCode: 130 });
    expect(times("sent")).toEqual([]);
  });

  it("never repeats the checks or the command when the connection reopens", async () => {
    timing = { ...SLOW, connectMs: 50 };
    const outcome = await start();
    const reopen = () => {
      clients[0].reply.emit("subscribing", {});
      clients[0].reply.emit("subscribed", { recovered: true });
    };
    await advance(100);
    reopen();
    await advance(39);
    reopen();
    await advance(1_000);
    expect(events).toEqual([
      ["online", 0],
      ["permission", 0],
      ["sent", 140],
    ]);
    expect(outcome).toMatchObject({ exitCode: 0 });
  });
});

it("reads readiness again for every fragment, in the same tick that sends it", async () => {
  const host = hostGate();
  let justRead = false;
  const { isReady } = host.gate;
  host.gate.isReady = () => {
    justRead = true;
    // Not queueMicrotask, which the fake timers hold back.
    void Promise.resolve().then(() => (justRead = false));
    return isReady();
  };
  const readBeforeSend: boolean[] = [];
  beforeSend = () => {
    readBeforeSend.push(justRead);
    // The host drops as its second fragment leaves.
    if (readBeforeSend.length === 2) host.drop();
  };
  const outcome = await start(
    {},
    { gate: host.gate },
    `echo ${"x".repeat(80_000)}`,
  );
  await advance(5_000);
  expect(readBeforeSend).toEqual([true, true]);
  host.restore();
  await advance(1_000);
  expect(readBeforeSend.length).toBeGreaterThan(3);
  expect(readBeforeSend).not.toContain(false);
  expect(times("permission")).toEqual([0]);
  expect(outcome).toMatchObject({ exitCode: 0 });
});
