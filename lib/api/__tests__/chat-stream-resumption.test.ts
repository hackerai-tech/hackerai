/** @jest-environment node */
import { EventEmitter } from "node:events";
import { generateId } from "ai";
import { createClient } from "redis";
import { startStream } from "@/lib/db/actions";
import { phLogger } from "@/lib/posthog/server";
import {
  getPooledResumableStreamContext,
  resetPooledResumableStreamClientsForTests,
  setupChatStreamResumption,
} from "../chat-stream-resumption";

jest.mock("ai", () => ({ generateId: jest.fn() }));
jest.mock("redis", () => ({ createClient: jest.fn() }));
jest.mock("@/lib/db/actions", () => ({ startStream: jest.fn() }));
jest.mock("@/lib/posthog/server", () => ({ phLogger: { warn: jest.fn() } }));

const ownedStream = () =>
  new ReadableStream<string>({
    start(controller) {
      controller.enqueue("owned fixture");
      controller.close();
    },
  });

beforeEach(() => {
  jest.mocked(generateId).mockReset().mockReturnValue("opaque-stream");
  jest.mocked(startStream).mockReset().mockResolvedValue(undefined);
  jest.mocked(phLogger.warn).mockClear();
});

it.each(["register", "create_stream"] as const)(
  "retains the generated ID and %s failure without retrying or failing the response",
  async (stage) => {
    const stream = ownedStream();
    const failure = new Error("original setup failure");
    const create = jest.fn(
      async (_id: string, make: () => ReadableStream<string>) => make(),
    );
    if (stage === "register")
      jest.mocked(startStream).mockRejectedValueOnce(failure);
    else create.mockRejectedValueOnce(failure);
    await expect(
      setupChatStreamResumption({
        chatId: "opaque-chat",
        stream,
        getStreamContext: () => ({ createNewResumableStream: create }),
      }),
    ).resolves.toBeUndefined();
    expect(startStream).toHaveBeenCalledTimes(1);
    expect(startStream).toHaveBeenCalledWith({
      chatId: "opaque-chat",
      streamId: "opaque-stream",
    });
    if (stage === "register") expect(create).not.toHaveBeenCalled();
    else {
      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0]).toBe("opaque-stream");
      expect(create.mock.calls[0][1]()).toBe(stream);
    }
    expect(phLogger.warn).toHaveBeenCalledWith(
      "Stream resumption setup failed",
      {
        chatId: "opaque-chat",
        error: failure.message,
        stream_resumption_diagnostic_version: 1,
        stream_resumption_phase: stage,
        stream_id: "opaque-stream",
      },
    );
  },
);

it.each(["context", "generate_id"] as const)(
  "reports %s failure without inventing a registered stream ID",
  async (stage) => {
    const failure = new Error("original setup failure");
    const create = jest.fn();
    if (stage === "generate_id")
      jest.mocked(generateId).mockImplementationOnce(() => {
        throw failure;
      });
    await expect(
      setupChatStreamResumption({
        chatId: "opaque-chat",
        stream: ownedStream(),
        getStreamContext: () => {
          if (stage === "context") throw failure;
          return { createNewResumableStream: create };
        },
      }),
    ).resolves.toBeUndefined();
    expect(startStream).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(phLogger.warn).toHaveBeenCalledWith(
      "Stream resumption setup failed",
      expect.objectContaining({
        stream_resumption_diagnostic_version: 1,
        stream_resumption_phase: stage,
        stream_id: null,
      }),
    );
  },
);

it("keeps unavailable optional contexts silent and leaves the response stream readable", async () => {
  const stream = ownedStream();
  await setupChatStreamResumption({
    chatId: "opaque-chat",
    stream,
    getStreamContext: () => null,
  });
  expect(generateId).not.toHaveBeenCalled();
  expect(startStream).not.toHaveBeenCalled();
  expect(phLogger.warn).not.toHaveBeenCalled();
  expect(await stream.getReader().read()).toMatchObject({
    value: "owned fixture",
    done: false,
  });
});

it("registers the same generated ID before creating the resumable store once", async () => {
  const order: string[] = [];
  const stream = ownedStream();
  jest.mocked(startStream).mockImplementationOnce(async () => {
    order.push("register");
  });
  const create = jest.fn(
    async (id: string, make: () => ReadableStream<string>) => {
      order.push("create");
      expect(id).toBe("opaque-stream");
      expect(make()).toBe(stream);
      return stream;
    },
  );
  await setupChatStreamResumption({
    chatId: "opaque-chat",
    stream,
    getStreamContext: () => ({ createNewResumableStream: create }),
  });
  expect(order).toEqual(["register", "create"]);
  expect(startStream).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledTimes(1);
  expect(phLogger.warn).not.toHaveBeenCalled();
});

it("keeps concurrent request IDs and failure phases separate when registrations reject out of order", async () => {
  jest
    .mocked(generateId)
    .mockReturnValueOnce("opaque-first")
    .mockReturnValueOnce("opaque-second");
  const reject = new Map<string, (error: Error) => void>();
  jest.mocked(startStream).mockImplementation(
    ({ streamId }) =>
      new Promise<void>((_resolve, fail) => {
        reject.set(streamId, fail);
      }),
  );
  const create = jest.fn();
  const runs = ["first", "second"].map((chatId) =>
    setupChatStreamResumption({
      chatId,
      stream: ownedStream(),
      getStreamContext: () => ({ createNewResumableStream: create }),
    }),
  );
  reject.get("opaque-second")!(new Error("owned second failure"));
  reject.get("opaque-first")!(new Error("owned first failure"));
  await Promise.all(runs);
  expect(startStream).toHaveBeenCalledTimes(2);
  expect(create).not.toHaveBeenCalled();
  for (const name of ["first", "second"])
    expect(phLogger.warn).toHaveBeenCalledWith(
      "Stream resumption setup failed",
      expect.objectContaining({
        chatId: name,
        stream_id: `opaque-${name}`,
        stream_resumption_phase: "register",
      }),
    );
});

describe("getPooledResumableStreamContext", () => {
  type FakeRedisClient = EventEmitter & {
    isOpen: boolean;
    connect: jest.Mock;
    get: jest.Mock;
    set: jest.Mock;
    publish: jest.Mock;
    incr: jest.Mock;
    subscribe: jest.Mock;
    unsubscribe: jest.Mock;
    destroy: jest.Mock;
  };

  const originalRedisUrl = process.env.REDIS_URL;
  const originalKvUrl = process.env.KV_URL;
  let createdClients: FakeRedisClient[];
  let warnSpy: jest.SpyInstance;

  const makeFakeRedisClient = (): FakeRedisClient => {
    const emitter = new EventEmitter();
    const client = Object.assign(emitter, {
      isOpen: false,
      connect: jest.fn(async () => {
        client.isOpen = true;
      }),
      get: jest.fn(async () => "1"),
      set: jest.fn(async () => "OK"),
      publish: jest.fn(async () => 1),
      incr: jest.fn(async () => 1),
      subscribe: jest.fn(async () => {}),
      unsubscribe: jest.fn(async () => {}),
      destroy: jest.fn(() => {
        client.isOpen = false;
      }),
    });
    createdClients.push(client);
    return client;
  };

  beforeEach(() => {
    createdClients = [];
    resetPooledResumableStreamClientsForTests();
    jest
      .mocked(createClient)
      .mockReset()
      .mockImplementation(makeFakeRedisClient as never);
    warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    delete process.env.REDIS_URL;
    delete process.env.KV_URL;
  });

  afterEach(() => {
    resetPooledResumableStreamClientsForTests();
    warnSpy.mockRestore();
    if (originalRedisUrl === undefined) delete process.env.REDIS_URL;
    else process.env.REDIS_URL = originalRedisUrl;
    if (originalKvUrl === undefined) delete process.env.KV_URL;
    else process.env.KV_URL = originalKvUrl;
  });

  it("returns null without allocating Redis clients when REDIS_URL and KV_URL are unset", () => {
    expect(getPooledResumableStreamContext({ waitUntil: null })).toBeNull();
    expect(createClient).not.toHaveBeenCalled();
  });

  it("reuses one pooled publisher and subscriber client across repeated requests", async () => {
    process.env.REDIS_URL = "rediss://user:secret@example-redis.internal:6379";

    const ctx1 = getPooledResumableStreamContext({ waitUntil: null });
    const ctx2 = getPooledResumableStreamContext({ waitUntil: null });
    const ctx3 = getPooledResumableStreamContext({ waitUntil: null });

    expect(ctx1).not.toBeNull();
    expect(ctx2).not.toBeNull();
    expect(ctx3).not.toBeNull();

    // First command lazily creates and connects publisher once; subsequent calls reuse it.
    await expect(ctx1!.hasExistingStream("s1")).resolves.toBe(true);
    await expect(ctx2!.hasExistingStream("s2")).resolves.toBe(true);
    await expect(ctx3!.hasExistingStream("s3")).resolves.toBe(true);

    expect(createClient).toHaveBeenCalledTimes(1);
    expect(createdClients[0].connect).toHaveBeenCalledTimes(1);

    // Creating streams across requests shares one subscriber + one publisher total.
    const makeStream = () =>
      new ReadableStream<string>({
        start(c) {
          c.enqueue('data: {"type":"start"}\n\n');
          c.close();
        },
      });
    await ctx1!.createNewResumableStream("stream-a", makeStream);
    await ctx2!.createNewResumableStream("stream-b", makeStream);

    expect(createClient).toHaveBeenCalledTimes(2);
    expect(createdClients[0].connect).toHaveBeenCalledTimes(1);
    expect(createdClients[1].connect).toHaveBeenCalledTimes(1);
  });

  it("handles socket errors safely without leaking credentials and recreates closed clients after end", async () => {
    process.env.REDIS_URL =
      "rediss://user:top-secret-password@private.redis:6379";

    const ctx = getPooledResumableStreamContext({ waitUntil: null })!;
    await ctx.hasExistingStream("s1");
    const publisher = createdClients[0];

    // Repeated socket errors emit at most one sanitized warning until ready fires.
    publisher.emit(
      "error",
      Object.assign(new Error("private host top-secret-password"), {
        code: "ECONNRESET",
      }),
    );
    publisher.emit("error", new Error("second error suppressed"));
    expect(warnSpy).toHaveBeenCalledTimes(1);
    const serialized = String(warnSpy.mock.calls[0][0]);
    expect(JSON.parse(serialized)).toEqual({
      event: "resumable_stream_redis_error",
      client: "publisher",
      reason: "ECONNRESET",
    });
    expect(serialized).not.toContain("top-secret-password");
    expect(serialized).not.toContain("private");

    // Once ready fires, a subsequent error is reported again.
    publisher.emit("ready");
    publisher.emit(
      "error",
      Object.assign(new Error("boom"), { code: "OTHER" }),
    );
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(warnSpy.mock.calls[1][0]))).toEqual({
      event: "resumable_stream_redis_error",
      client: "publisher",
      reason: "unknown",
    });

    // If the client permanently closes (`end`), the next request reconnects with a fresh client.
    publisher.isOpen = false;
    publisher.emit("end");
    await ctx.hasExistingStream("s2");
    expect(createClient).toHaveBeenCalledTimes(2);
    expect(createdClients[1].connect).toHaveBeenCalledTimes(1);
  });

  it("recovers after an initial connect failure on the next request", async () => {
    process.env.REDIS_URL = "redis://localhost:6379";

    let attempt = 0;
    jest.mocked(createClient).mockImplementation((() => {
      const client = makeFakeRedisClient();
      if (attempt++ === 0) {
        client.connect.mockRejectedValueOnce(new Error("ECONNREFUSED"));
      }
      return client;
    }) as never);

    const ctx = getPooledResumableStreamContext({ waitUntil: null })!;
    await expect(ctx.hasExistingStream("s1")).rejects.toThrow("ECONNREFUSED");
    await expect(ctx.hasExistingStream("s1")).resolves.toBe(true);
    expect(createClient).toHaveBeenCalledTimes(2);
  });
});
