import path from "node:path";
import { execFileSync } from "node:child_process";
import type { BaseConvexClient } from "convex/browser";

const convexRoot = path.dirname(require.resolve("convex/package.json"));

class TestSocket {
  static instances: TestSocket[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  send = jest.fn<void, [string]>();
  close = jest.fn(() => this.onclose?.({ code: 1000, reason: "" }));

  constructor() {
    TestSocket.instances.push(this);
  }

  open() {
    this.onopen?.();
  }

  receive(data: unknown) {
    this.onmessage?.({ data });
  }
}

const malformed = '{"synthetic_canary":"unterminated';
const chunk = (text: string, partNumber = 0, totalParts = 1) =>
  JSON.stringify({
    type: "TransitionChunk",
    transitionId: "synthetic-transition",
    chunk: text,
    partNumber,
    totalParts,
  });
const timestamp = (value: number) => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes.toString("base64");
};
const version = (querySet: number, ts: number, identity = 0) => ({
  querySet,
  ts: timestamp(ts),
  identity,
});
type Version = ReturnType<typeof version>;
const versioned = (
  startVersion: Version,
  endVersion: Version,
  queryId?: number,
  value = 0,
) => ({
  type: "Transition",
  startVersion,
  endVersion,
  modifications:
    queryId === undefined
      ? []
      : [{ type: "QueryUpdated", queryId, value, logLines: [], journal: null }],
});
const transition = (start = 0, end = 1, queryId?: number, value = 0) =>
  versioned(
    version(start === 0 ? 0 : 1, start),
    version(1, end),
    queryId,
    value,
  );
// Sends one message directly, or as two chunks the manager has to assemble.
const deliver = (socket: TestSocket, stage: string, message: object) => {
  const text = JSON.stringify(message);
  if (stage === "message") return socket.receive(text);
  const cut = Math.floor(text.length / 2);
  socket.receive(chunk(text.slice(0, cut), 0, 2));
  socket.receive(chunk(text.slice(cut), 1, 2));
};
// Unsigned synthetic JWT: the client only decodes iat/exp.
const jwt = [
  { alg: "none", typ: "JWT" },
  { iat: 1, exp: 4_000_000_000 },
]
  .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
  .concat("synthetic")
  .join(".");
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};
const gapWarning = (stage: string) =>
  `Query set version gap (${stage}); reconnecting`;
const logger = () => ({
  log: jest.fn(),
  logVerbose: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
});

interface Manager {
  socketState(): string;
  terminate(): Promise<void>;
}

describe("Convex CommonJS WebSocket recovery", () => {
  const format = "cjs";
  // Exercise the installed package exports, not a reimplementation of its parser.
  const { WebSocketManager } = require(
    path.join(convexRoot, `dist/${format}/browser/sync/web_socket_manager.js`),
  ) as { WebSocketManager: new (...args: unknown[]) => Manager };
  const { BaseConvexClient: Client } = require(
    path.join(convexRoot, `dist/${format}/browser/sync/client.js`),
  ) as { BaseConvexClient: typeof BaseConvexClient };
  const { isForwardQuerySetGap } = require(
    path.join(convexRoot, `dist/${format}/browser/sync/remote_query_set.js`),
  ) as { isForwardQuerySetGap: (applied: object, start: object) => boolean };
  let managers: Manager[];
  let clients: BaseConvexClient[];

  beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(Math, "random").mockReturnValue(0.5);
    TestSocket.instances = [];
    managers = [];
    clients = [];
  });

  afterEach(async () => {
    for (const manager of managers) await manager.terminate();
    for (const client of clients) await client.close();
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  const setup = () => {
    const log = logger();
    const callbacks = {
      onOpen: jest.fn(),
      onResume: jest.fn(),
      onMessage: jest.fn(
        (): { hasSyncedPastLastReconnect: boolean; reconnect?: string } => ({
          hasSyncedPastLastReconnect: false,
        }),
      ),
    };
    const manager = new WebSocketManager(
      "wss://synthetic.invalid",
      callbacks,
      TestSocket as unknown as typeof WebSocket,
      log,
      () => {},
      false,
    );
    managers.push(manager);
    const socket = TestSocket.instances[0];
    socket.open();
    return { manager, socket, log, callbacks };
  };

  it.each(["message", "assembled_transition"])(
    "reconnects after malformed %s without leaking its contents",
    (stage) => {
      const { manager, socket, log, callbacks } = setup();
      expect(() =>
        socket.receive(stage === "message" ? malformed : chunk(malformed)),
      ).not.toThrow();
      expect(manager.socketState()).toBe("disconnected");
      expect(socket.close).toHaveBeenCalledTimes(1);
      expect(callbacks.onMessage).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(log.warn.mock.calls)).not.toContain(
        "synthetic_canary",
      );

      // Already queued old frames and close events must not create more retries.
      socket.receive(JSON.stringify(transition()));
      socket.onclose?.({ code: 1000, reason: "" });
      expect(callbacks.onMessage).not.toHaveBeenCalled();
      jest.advanceTimersByTime(99);
      expect(TestSocket.instances).toHaveLength(1);
      jest.advanceTimersByTime(1);
      expect(TestSocket.instances).toHaveLength(2);
      TestSocket.instances[1].open();
      expect(callbacks.onOpen).toHaveBeenLastCalledWith(
        expect.objectContaining({ lastCloseReason: "MalformedServerJson" }),
      );
    },
  );

  it("passes valid Ping and assembled transitions without reconnecting", () => {
    const { socket, callbacks, log } = setup();
    socket.receive(JSON.stringify({ type: "Ping" }));
    const text = JSON.stringify(transition());
    const cut = Math.floor(text.length / 2);
    socket.receive(chunk(text.slice(0, cut), 0, 2));
    expect(callbacks.onMessage).not.toHaveBeenCalled();
    socket.receive(chunk(text.slice(cut), 1, 2));
    expect(callbacks.onMessage).toHaveBeenCalledTimes(1);
    expect(callbacks.onMessage).toHaveBeenCalledWith(
      expect.objectContaining({ type: "Transition" }),
    );
    expect(socket.close).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("clears an unfinished chunk before reconnecting", () => {
    const { socket, callbacks } = setup();
    socket.receive(chunk('{"old":', 0, 2));
    socket.receive(malformed);
    jest.advanceTimersByTime(100);
    const replacement = TestSocket.instances[1];
    replacement.open();
    replacement.receive(chunk(JSON.stringify(transition())));
    expect(callbacks.onMessage).toHaveBeenCalledTimes(1);
  });

  it.each(["message", "assembled_transition"])(
    "does not swallow a downstream observer SyntaxError for valid %s",
    (stage) => {
      const { manager, socket, callbacks, log } = setup();
      callbacks.onMessage.mockImplementation(() => {
        throw new SyntaxError("synthetic observer failure");
      });
      const text = JSON.stringify(transition());
      expect(() =>
        socket.receive(stage === "message" ? text : chunk(text)),
      ).toThrow("synthetic observer failure");
      expect(manager.socketState()).toBe("ready");
      expect(socket.close).not.toHaveBeenCalled();
      expect(log.warn).not.toHaveBeenCalled();
    },
  );

  it("keeps protocol and chunk validation errors visible", () => {
    const { socket, log } = setup();
    expect(() => socket.receive('{"type":"Transition"}')).toThrow(TypeError);
    expect(() => socket.receive(chunk("{}", 1, 2))).toThrow("out of order");
    expect(socket.close).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("does not convert a non-SyntaxError parser failure into a retry", () => {
    const { socket, log } = setup();
    const parse = jest.spyOn(JSON, "parse").mockImplementation(() => {
      throw new RangeError("synthetic resource failure");
    });
    expect(() => socket.receive("{}")).toThrow("synthetic resource failure");
    parse.mockRestore();
    expect(socket.close).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("preserves increasing backoff and cancels it on termination", async () => {
    const { socket, manager } = setup();
    socket.receive(malformed);
    jest.advanceTimersByTime(100);
    const second = TestSocket.instances[1];
    second.open();
    second.receive(malformed);
    jest.advanceTimersByTime(199);
    expect(TestSocket.instances).toHaveLength(2);
    jest.advanceTimersByTime(1);
    const third = TestSocket.instances[2];
    third.open();
    third.receive(malformed);
    jest.advanceTimersByTime(399);
    expect(TestSocket.instances).toHaveLength(3);
    await manager.terminate();
    jest.advanceTimersByTime(60_000);
    expect(TestSocket.instances).toHaveLength(3);
  });

  it.each(["message", "assembled_transition"])(
    "restores subscriptions and pending mutation IDs after malformed %s without replaying Actions",
    async (stage) => {
      const client = new Client("https://synthetic.convex.cloud", () => {}, {
        webSocketConstructor: TestSocket as unknown as typeof WebSocket,
        unsavedChangesWarning: false,
        logger: logger(),
      });
      clients.push(client);
      client.subscribe("probe:read", {});
      const mutation = client.mutation("probe:write", {});
      const action = client
        .action("probe:action", {})
        .catch((error: Error) => error.message);
      const first = TestSocket.instances[0];
      first.open();
      const sent = first.send.mock.calls.map(([text]) => JSON.parse(text));
      const original = sent.find((message) => message.type === "Mutation");
      const query = sent.find((message) => message.type === "ModifyQuerySet");
      first.receive(
        JSON.stringify(transition(0, 1, query.modifications[0].queryId)),
      );
      first.receive(stage === "message" ? malformed : chunk(malformed));
      jest.advanceTimersByTime(100);
      const second = TestSocket.instances[1];
      second.open();
      const resent = second.send.mock.calls.map(([text]) => JSON.parse(text));
      expect(
        resent.find((message) => message.type === "Connect").sessionId,
      ).toBe(sent.find((message) => message.type === "Connect").sessionId);
      expect(resent.filter((message) => message.type === "Mutation")).toEqual([
        original,
      ]);
      expect(resent.filter((message) => message.type === "Action")).toEqual([]);
      const restoredQuery = resent.find(
        (message) => message.type === "ModifyQuerySet",
      );
      expect(restoredQuery.modifications[0].udfPath).toBe("probe:read");
      const id = restoredQuery.modifications[0].queryId;
      second.receive(JSON.stringify(transition(0, 1, id, 1)));
      second.receive(
        JSON.stringify({
          type: "MutationResponse",
          requestId: original.requestId,
          success: true,
          result: 1,
          ts: timestamp(2),
          logLines: [],
        }),
      );
      second.receive(JSON.stringify(transition(1, 2, id, 1)));
      await expect(mutation).resolves.toBe(1);
      await expect(action).resolves.toContain(
        "Connection lost while action was in flight",
      );
      expect(client.localQueryResult("probe:read", {})).toBe(1);
    },
  );

  it("reconnects on a gap disposition without resetting backoff", () => {
    const { socket, manager, callbacks, log } = setup();
    // Even a response that would normally reset backoff must not do so here.
    callbacks.onMessage.mockReturnValue({
      hasSyncedPastLastReconnect: true,
      reconnect: "QuerySetVersionGap",
    });
    const frame = transition();
    deliver(socket, "message", frame);
    expect(manager.socketState()).toBe("disconnected");
    expect(socket.close).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(100);
    TestSocket.instances[1].open();
    deliver(TestSocket.instances[1], "assembled_transition", frame);
    jest.advanceTimersByTime(199);
    expect(TestSocket.instances).toHaveLength(2);
    jest.advanceTimersByTime(1);
    TestSocket.instances[2].open();
    deliver(TestSocket.instances[2], "message", frame);
    jest.advanceTimersByTime(399);
    expect(TestSocket.instances).toHaveLength(3);
    jest.advanceTimersByTime(1);
    expect(TestSocket.instances).toHaveLength(4);
    TestSocket.instances[3].open();
    expect(callbacks.onOpen).toHaveBeenLastCalledWith(
      expect.objectContaining({ lastCloseReason: "QuerySetVersionGap" }),
    );
    expect(log.warn.mock.calls).toEqual([
      [gapWarning("message")],
      [gapWarning("assembled_transition")],
      [gapWarning("message")],
    ]);
  });

  it("ignores any other reconnect disposition", () => {
    const { socket, manager, callbacks, log } = setup();
    callbacks.onMessage.mockReturnValue({
      hasSyncedPastLastReconnect: false,
      reconnect: "Other",
    });
    deliver(socket, "message", transition());
    expect(manager.socketState()).toBe("ready");
    expect(socket.close).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("gates only forward query set gaps with valid versions", () => {
    const applied = { querySet: 3, identity: 2 };
    const gap = (querySet: unknown, identity: unknown) =>
      isForwardQuerySetGap(applied, { querySet, identity });
    expect(gap(4, 2)).toBe(true);
    expect(gap(9, 3)).toBe(true);
    for (const [querySet, identity] of [
      [3, 2],
      [2, 2],
      [4, 1],
      [-1, 2],
      [4.5, 2],
      [2 ** 53, 2],
      [Infinity, 2],
      [NaN, 2],
      ["4", 2],
      [4, -1],
      [4, 2.5],
      [4, null],
    ])
      expect(gap(querySet, identity)).toBe(false);
    expect(
      isForwardQuerySetGap(
        { querySet: -1, identity: 0 },
        { querySet: 0, identity: 0 },
      ),
    ).toBe(false);
  });

  describe("forward query set gaps", () => {
    const makeClient = (onTransition: () => void = () => {}) => {
      const log = logger();
      const client = new Client(
        "https://synthetic.convex.cloud",
        onTransition,
        {
          webSocketConstructor: TestSocket as unknown as typeof WebSocket,
          unsavedChangesWarning: false,
          logger: log,
        },
      );
      clients.push(client);
      return { client, log };
    };
    const sentBy = (socket: TestSocket) =>
      socket.send.mock.calls.map(([text]) => JSON.parse(text));
    const ofType = <T extends { type: string }>(messages: T[], type: string) =>
      messages.filter((message) => message.type === type);
    // Opens a connection with one query applied at {querySet 1, ts 5, identity 0}.
    const connect = (onTransition?: () => void) => {
      const { client, log } = makeClient(onTransition);
      client.subscribe("probe:read", {});
      const first = TestSocket.instances[0];
      first.open();
      const queryId = ofType(sentBy(first), "ModifyQuerySet")[0]
        .modifications[0].queryId;
      deliver(
        first,
        "message",
        versioned(version(0, 0), version(1, 5), queryId),
      );
      expect(client.localQueryResult("probe:read", {})).toBe(0);
      return { client, log, first, queryId };
    };

    it.each(["message", "assembled_transition"])(
      "reconnects on a %s before it changes timestamps, auth, or results, then restores the session",
      async (stage) => {
        const { client, log } = makeClient();
        const fetchToken = jest.fn(async () => jwt);
        const onAuthChange = jest.fn();
        client.subscribe("probe:read", {});
        const mutation = client.mutation("probe:write", {});
        const action = client
          .action("probe:action", {})
          .catch((error: Error) => error.message);
        const first = TestSocket.instances[0];
        first.open();
        client.setAuth(fetchToken, onAuthChange);
        await flush();
        const sent = sentBy(first);
        expect(ofType(sent, "Authenticate")).toHaveLength(1);
        const queryId = ofType(sent, "ModifyQuerySet")[0].modifications[0]
          .queryId;
        deliver(
          first,
          "message",
          versioned(version(0, 0), version(1, 5), queryId),
        );

        // Two query set versions ahead, with an older start timestamp and an
        // identity advance that would otherwise confirm the pending token.
        const gap = versioned(version(2, 3), version(3, 9, 1), queryId, 99);
        expect(() => deliver(first, stage, gap)).not.toThrow();
        expect(onAuthChange).not.toHaveBeenCalled();
        expect(fetchToken).toHaveBeenCalledTimes(1);
        expect(client.getMaxObservedTimestamp()?.toString()).toBe("5");
        expect(client.localQueryResult("probe:read", {})).toBe(0);
        expect(first.close).toHaveBeenCalledTimes(1);
        expect(log.warn.mock.calls).toEqual([[gapWarning(stage)]]);
        expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(/\d/);

        // A frame already queued on the closed socket is ignored.
        first.receive(
          JSON.stringify(versioned(version(1, 5), version(2, 7), queryId, 7)),
        );
        expect(client.localQueryResult("probe:read", {})).toBe(0);

        jest.advanceTimersByTime(99);
        expect(TestSocket.instances).toHaveLength(1);
        jest.advanceTimersByTime(1);
        const second = TestSocket.instances[1];
        second.open();
        const resent = sentBy(second);
        expect(ofType(resent, "Connect")).toEqual([
          expect.objectContaining({
            sessionId: ofType(sent, "Connect")[0].sessionId,
            lastCloseReason: "QuerySetVersionGap",
            maxObservedTimestamp: timestamp(5),
          }),
        ]);
        expect(ofType(resent, "Authenticate")).toEqual([
          expect.objectContaining({ baseVersion: 0, value: jwt }),
        ]);
        const [original] = ofType(sent, "Mutation");
        expect(ofType(resent, "Mutation")).toEqual([original]);
        expect(ofType(resent, "Action")).toEqual([]);
        expect(ofType(resent, "ModifyQuerySet")[0].modifications).toEqual([
          expect.objectContaining({ queryId, udfPath: "probe:read" }),
        ]);

        // Legitimate frames on the new connection apply and confirm auth.
        deliver(
          second,
          stage,
          versioned(version(0, 0), version(1, 6, 1), queryId, 1),
        );
        expect(onAuthChange.mock.calls).toEqual([[true]]);
        expect(client.localQueryResult("probe:read", {})).toBe(1);
        second.receive(
          JSON.stringify({
            type: "MutationResponse",
            requestId: original.requestId,
            success: true,
            result: 1,
            ts: timestamp(7),
            logLines: [],
          }),
        );
        deliver(
          second,
          "message",
          versioned(version(1, 6, 1), version(1, 7, 1)),
        );
        await expect(mutation).resolves.toBe(1);
        await expect(action).resolves.toContain(
          "Connection lost while action was in flight",
        );
        expect(second.close).not.toHaveBeenCalled();
        expect(log.warn).toHaveBeenCalledTimes(1);
      },
    );

    it.each(["before the gap", "during backoff", "with a superseding fetch"])(
      "keeps queued work behind the token fetch %s",
      async (timing) => {
        const { client, first, queryId } = connect();
        const initialToken = Promise.withResolvers<string>();
        const onAuthChange = jest.fn();
        const setAuth = (token: Promise<string>) =>
          client.setAuth(() => token, onAuthChange);

        if (timing !== "during backoff") setAuth(initialToken.promise);
        deliver(
          first,
          "message",
          versioned(version(2, 5), version(3, 6), queryId),
        );
        if (timing === "during backoff") setAuth(initialToken.promise);

        client.subscribe("probe:queued", {});
        void client.mutation("probe:write", {}).catch(() => {});
        expect(ofType(sentBy(first), "Mutation")).toEqual([]);

        jest.advanceTimersByTime(100);
        const second = TestSocket.instances[1];
        second.open();
        expect(second.send).not.toHaveBeenCalled();

        if (timing === "with a superseding fetch") {
          const replacementToken = Promise.withResolvers<string>();
          setAuth(replacementToken.promise);
          initialToken.resolve(jwt);
          await flush();
          expect(second.send).not.toHaveBeenCalled();
          replacementToken.resolve(jwt);
        } else {
          initialToken.resolve(jwt);
        }
        await flush();

        const sent = sentBy(second);
        expect(sent.map((message) => message.type)).toEqual([
          "Connect",
          "Authenticate",
          "ModifyQuerySet",
          "Mutation",
        ]);
        expect(sent[0]).toMatchObject({
          connectionCount: 1,
          lastCloseReason: "QuerySetVersionGap",
        });
        expect(sent[1]).toMatchObject({ value: jwt, baseVersion: 0 });
        expect(sent[2].modifications).toEqual([
          expect.objectContaining({ queryId, udfPath: "probe:read" }),
          expect.objectContaining({ udfPath: "probe:queued" }),
        ]);
        expect(sent[3]).toMatchObject({ udfPath: "probe:write" });
        deliver(
          second,
          "message",
          versioned(version(0, 0), version(1, 7, 1), queryId, 7),
        );
        expect(onAuthChange.mock.calls).toEqual([[true]]);
        expect(client.localQueryResult("probe:read", {})).toBe(7);
      },
    );

    it.each([
      ["an older timestamp", 3, 0],
      ["the same timestamp", 5, 0],
      ["a newer timestamp", 8, 0],
      ["a newer identity", 5, 1],
    ])("treats a forward start with %s as a gap", (_label, ts, identity) => {
      const { client, log, first, queryId } = connect();
      const gap = versioned(
        version(2, ts, identity),
        version(3, 9, 1),
        queryId,
      );
      expect(() => deliver(first, "message", gap)).not.toThrow();
      expect(client.getMaxObservedTimestamp()?.toString()).toBe("5");
      expect(first.close).toHaveBeenCalledTimes(1);
      expect(log.warn.mock.calls).toEqual([[gapWarning("message")]]);
    });

    it.each([
      ["backward query set", version(0, 5)],
      ["equal query set with another timestamp", version(1, 4)],
      ["equal query set with a newer identity", version(1, 5, 1)],
      ["unsafe query set", { ...version(1, 5), querySet: 2 ** 53 }],
      ["fractional query set", { ...version(1, 5), querySet: 1.5 }],
    ])("keeps the invariant error for a %s", (_label, start) => {
      const { log, first, queryId } = connect();
      expect(() =>
        deliver(first, "message", versioned(start, version(3, 9), queryId)),
      ).toThrow("Invalid start version");
      expect(first.close).not.toHaveBeenCalled();
      expect(log.warn).not.toHaveBeenCalled();
    });

    it("keeps transition observer errors and FatalError visible", () => {
      let fail = false;
      const { log, first, queryId } = connect(() => {
        if (fail) throw new Error("synthetic observer failure");
      });
      fail = true;
      expect(() =>
        deliver(
          first,
          "message",
          versioned(version(1, 5), version(2, 6), queryId, 1),
        ),
      ).toThrow("synthetic observer failure");
      expect(first.close).not.toHaveBeenCalled();
      expect(() =>
        first.receive(
          JSON.stringify({ type: "FatalError", error: "synthetic fatal" }),
        ),
      ).toThrow("synthetic fatal");
      expect(log.warn).not.toHaveBeenCalled();
      expect(TestSocket.instances).toHaveLength(1);
      jest.advanceTimersByTime(60_000);
      expect(TestSocket.instances).toHaveLength(1);
    });
  });
});

describe("Convex native ESM WebSocket recovery", () => {
  // A separate Node process imports the installed ESM without Jest's CJS loader
  // or module mocks. Both frame types share the same native recovery probe.
  const probe = `
    import assert from "node:assert/strict";
    import { pathToFileURL } from "node:url";
    const { WebSocketManager } = await import(pathToFileURL(process.argv[1]).href);
    const [stage, frame] = process.argv.slice(2);
    Math.random = () => 0.5;
    const sockets = [], warnings = [], opens = [];
    let reconnected;
    const replacement = new Promise(resolve => { reconnected = resolve; });
    class Socket {
      constructor() {
        sockets.push(this);
        if (sockets.length === 2) reconnected();
      }
      send() {}
      close() { this.onclose?.({ code: 1000, reason: "" }); }
    }
    const manager = new WebSocketManager(
      "wss://synthetic.invalid",
      {
        onOpen: value => opens.push(value),
        onResume() {},
        onMessage() { throw new Error("Unexpected application callback"); }
      },
      Socket,
      { log() {}, logVerbose() {}, warn: value => warnings.push(value), error() {} },
      () => {}, false
    );
    try {
      sockets[0].onopen();
      sockets[0].onmessage({ data: frame });
      assert.equal(manager.socketState(), "disconnected");
      assert.deepEqual(warnings, [
        "Malformed server JSON (" + stage + "); reconnecting"
      ]);
      await replacement;
      sockets[1].onopen();
      sockets[1].onmessage({ data: JSON.stringify({ type: "Ping" }) });
      assert.equal(manager.socketState(), "ready");
      assert.equal(opens.at(-1).lastCloseReason, "MalformedServerJson");
      assert.equal(sockets.length, 2);
      console.log(JSON.stringify({ recovered: true, connections: sockets.length }));
    } finally {
      await manager.terminate();
    }
  `;

  it.each(["message", "assembled_transition"])(
    "reconnects the actual ESM manager after malformed %s",
    (stage) => {
      const output = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          probe,
          path.join(convexRoot, "dist/esm/browser/sync/web_socket_manager.js"),
          stage,
          stage === "message" ? malformed : chunk(malformed),
        ],
        { encoding: "utf8", env: { NODE_ENV: "test" }, timeout: 5_000 },
      );
      expect(JSON.parse(output)).toEqual({ recovered: true, connections: 2 });
    },
  );

  const gapProbe = `
    import assert from "node:assert/strict";
    import { pathToFileURL } from "node:url";
    const [clientPath, querySetPath, stage] = process.argv.slice(1);
    const { BaseConvexClient } = await import(pathToFileURL(clientPath).href);
    const { isForwardQuerySetGap } = await import(pathToFileURL(querySetPath).href);
    assert.equal(isForwardQuerySetGap({ querySet: 1, identity: 0 }, { querySet: 2, identity: 0 }), true);
    assert.equal(isForwardQuerySetGap({ querySet: 1, identity: 0 }, { querySet: 0, identity: 0 }), false);
    Math.random = () => 0.5;
    const ts = value => {
      const bytes = Buffer.alloc(8);
      bytes.writeBigUInt64LE(BigInt(value));
      return bytes.toString("base64");
    };
    const version = (querySet, t, identity = 0) => ({ querySet, ts: ts(t), identity });
    const sockets = [], warnings = [];
    let reconnected;
    const replacement = new Promise(resolve => { reconnected = resolve; });
    class Socket {
      constructor() {
        this.sent = [];
        sockets.push(this);
        if (sockets.length === 2) reconnected();
      }
      send(text) { this.sent.push(JSON.parse(text)); }
      close() { this.onclose?.({ code: 1000, reason: "" }); }
    }
    const deliver = (socket, message) => {
      const text = JSON.stringify(message);
      if (stage === "message") return socket.onmessage({ data: text });
      const cut = Math.floor(text.length / 2);
      [text.slice(0, cut), text.slice(cut)].forEach((chunk, partNumber) =>
        socket.onmessage({ data: JSON.stringify({
          type: "TransitionChunk", transitionId: "synthetic", chunk, partNumber, totalParts: 2,
        }) }));
    };
    const ofType = (messages, type) => messages.filter(message => message.type === type);
    const client = new BaseConvexClient("https://synthetic.convex.cloud", () => {}, {
      webSocketConstructor: Socket,
      unsavedChangesWarning: false,
      logger: { log() {}, logVerbose() {}, warn: value => warnings.push(value), error() {} },
    });
    try {
      client.subscribe("probe:read", {});
      client.mutation("probe:write", {}).catch(() => {});
      const action = client.action("probe:action", {}).catch(error => error.message);
      sockets[0].onopen();
      const sent = sockets[0].sent;
      const queryId = ofType(sent, "ModifyQuerySet")[0].modifications[0].queryId;
      deliver(sockets[0], { type: "Transition", startVersion: version(0, 0), endVersion: version(1, 5),
        modifications: [{ type: "QueryUpdated", queryId, value: 0, logLines: [], journal: null }] });
      deliver(sockets[0], { type: "Transition", startVersion: version(2, 3), endVersion: version(3, 9, 1), modifications: [] });
      assert.equal(client.getMaxObservedTimestamp().toString(), "5");
      assert.deepEqual(warnings, ["Query set version gap (" + stage + "); reconnecting"]);
      await replacement;
      sockets[1].onopen();
      const resent = sockets[1].sent;
      assert.equal(ofType(resent, "Connect")[0].sessionId, ofType(sent, "Connect")[0].sessionId);
      assert.equal(ofType(resent, "Connect")[0].lastCloseReason, "QuerySetVersionGap");
      assert.deepEqual(ofType(resent, "Mutation"), ofType(sent, "Mutation"));
      assert.deepEqual(ofType(resent, "Action"), []);
      assert.equal(ofType(resent, "ModifyQuerySet")[0].modifications[0].queryId, queryId);
      assert.match(await action, /Connection lost while action was in flight/);
      console.log(JSON.stringify({ recovered: true, connections: sockets.length }));
    } finally {
      await client.close();
    }
  `;

  it.each(["message", "assembled_transition"])(
    "reconnects the actual ESM client after a forward query set gap in a %s",
    (stage) => {
      const output = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          gapProbe,
          path.join(convexRoot, "dist/esm/browser/sync/client.js"),
          path.join(convexRoot, "dist/esm/browser/sync/remote_query_set.js"),
          stage,
        ],
        { encoding: "utf8", env: { NODE_ENV: "test" }, timeout: 5_000 },
      );
      expect(JSON.parse(output)).toEqual({ recovered: true, connections: 2 });
    },
  );
});
