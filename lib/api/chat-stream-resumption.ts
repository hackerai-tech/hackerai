import { generateId } from "ai";
import { createClient } from "redis";
import {
  createResumableStreamContext,
  type CreateResumableStreamContextOptions,
  type Publisher,
  type ResumableStreamContext,
  type Subscriber,
} from "resumable-stream";
import { startStream } from "@/lib/db/actions";
import { phLogger } from "@/lib/posthog/server";

type RedisClientRole = "publisher" | "subscriber";

const createRawRedisClient = (url: string) => createClient({ url });
type RawRedisClient = ReturnType<typeof createRawRedisClient>;

type PooledRedisClientSlot = {
  url: string;
  client: RawRedisClient | null;
  connectPromise: Promise<unknown> | null;
  reportedError: boolean;
};

type PooledRedisClientPair = {
  url: string;
  publisherSlot: PooledRedisClientSlot;
  subscriberSlot: PooledRedisClientSlot;
  publisher: Publisher;
  subscriber: Subscriber;
};

const ALLOWLISTED_REDIS_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ECONNREFUSED",
  "EPIPE",
]);

let pooledPair: PooledRedisClientPair | null = null;

const getConfiguredRedisUrl = (): string | null => {
  const redisUrl = process.env.REDIS_URL || process.env.KV_URL;
  return redisUrl && redisUrl.length > 0 ? redisUrl : null;
};

const getOrCreateRawClient = (
  role: RedisClientRole,
  slot: PooledRedisClientSlot,
): RawRedisClient => {
  if (slot.client) {
    return slot.client;
  }

  const client = createRawRedisClient(slot.url);
  slot.reportedError = false;

  client.on("error", (error: unknown) => {
    if (slot.reportedError) return;
    slot.reportedError = true;

    const code =
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : undefined;
    const reason =
      code && ALLOWLISTED_REDIS_ERROR_CODES.has(code) ? code : "unknown";

    console.warn(
      JSON.stringify({
        event: "resumable_stream_redis_error",
        client: role,
        reason,
      }),
    );
  });

  client.on("ready", () => {
    slot.reportedError = false;
  });

  client.on("end", () => {
    if (slot.client === client) {
      slot.client = null;
      slot.connectPromise = null;
    }
  });

  slot.client = client;
  return client;
};

const ensureSlotConnected = async (
  role: RedisClientRole,
  slot: PooledRedisClientSlot,
): Promise<RawRedisClient> => {
  const client = getOrCreateRawClient(role, slot);

  if (slot.connectPromise) {
    await slot.connectPromise;
    return client;
  }

  if (client.isOpen) {
    return client;
  }

  const connectPromise = Promise.resolve().then(() => client.connect());
  slot.connectPromise = connectPromise;

  try {
    await connectPromise;
    return client;
  } catch (error) {
    if (slot.client === client && !client.isOpen) {
      slot.client = null;
    }
    throw error;
  } finally {
    if (slot.connectPromise === connectPromise) {
      slot.connectPromise = null;
    }
  }
};

const destroySlotClient = (slot: PooledRedisClientSlot) => {
  const client = slot.client;
  slot.client = null;
  slot.connectPromise = null;
  slot.reportedError = false;
  if (!client) return;
  try {
    if (typeof client.destroy === "function") {
      client.destroy();
    } else if (
      typeof (client as { disconnect?: () => Promise<void> }).disconnect ===
      "function"
    ) {
      void (client as { disconnect: () => Promise<void> })
        .disconnect()
        .catch(() => {});
    }
  } catch {
    // Best-effort cleanup during reset or URL change.
  }
};

const createPooledPair = (url: string): PooledRedisClientPair => {
  const publisherSlot: PooledRedisClientSlot = {
    url,
    client: null,
    connectPromise: null,
    reportedError: false,
  };
  const subscriberSlot: PooledRedisClientSlot = {
    url,
    client: null,
    connectPromise: null,
    reportedError: false,
  };

  const publisher: Publisher = {
    connect: () => ensureSlotConnected("publisher", publisherSlot),
    publish: async (channel, message) => {
      const client = await ensureSlotConnected("publisher", publisherSlot);
      return client.publish(channel, message);
    },
    set: async (key, value, options) => {
      const client = await ensureSlotConnected("publisher", publisherSlot);
      return options ? client.set(key, value, options) : client.set(key, value);
    },
    get: async (key) => {
      const client = await ensureSlotConnected("publisher", publisherSlot);
      return client.get(key);
    },
    incr: async (key) => {
      const client = await ensureSlotConnected("publisher", publisherSlot);
      return client.incr(key);
    },
  };

  const subscriber: Subscriber = {
    connect: () => ensureSlotConnected("subscriber", subscriberSlot),
    subscribe: async (channel, callback) => {
      const client = await ensureSlotConnected("subscriber", subscriberSlot);
      await client.subscribe(channel, (message) => {
        callback(message);
      });
    },
    unsubscribe: async (channel) => {
      if (!subscriberSlot.client || !subscriberSlot.client.isOpen) {
        return;
      }
      await subscriberSlot.client.unsubscribe(channel);
    },
  };

  return {
    url,
    publisherSlot,
    subscriberSlot,
    publisher,
    subscriber,
  };
};

const getPooledRedisClients = (url: string): PooledRedisClientPair => {
  if (pooledPair && pooledPair.url === url) {
    return pooledPair;
  }
  if (pooledPair) {
    destroySlotClient(pooledPair.publisherSlot);
    destroySlotClient(pooledPair.subscriberSlot);
  }
  pooledPair = createPooledPair(url);
  return pooledPair;
};

/**
 * Returns a `resumable-stream` context backed by module-scoped pooled Redis
 * publisher and subscriber clients instead of opening 2 fresh TLS connections
 * on every `/api/chat` or `/api/chat/[id]/stream` request.
 */
export function getPooledResumableStreamContext(
  options: Pick<CreateResumableStreamContextOptions, "waitUntil" | "keyPrefix">,
): ResumableStreamContext | null {
  const redisUrl = getConfiguredRedisUrl();
  if (!redisUrl) {
    return null;
  }

  const { publisher, subscriber } = getPooledRedisClients(redisUrl);
  return createResumableStreamContext({
    ...options,
    publisher,
    subscriber,
  });
}

/** Test-only cleanup hook to destroy cached Redis clients between test cases. */
export function resetPooledResumableStreamClientsForTests(): void {
  if (!pooledPair) return;
  destroySlotClient(pooledPair.publisherSlot);
  destroySlotClient(pooledPair.subscriberSlot);
  pooledPair = null;
}

type ChatStreamResumptionOptions = {
  chatId: string;
  stream: ReadableStream<string>;
  getStreamContext: () => Pick<
    ResumableStreamContext,
    "createNewResumableStream"
  > | null;
};

/** Best-effort resumability must not retry a registration with unknown commit state. */
export async function setupChatStreamResumption({
  chatId,
  stream: sseStream,
  getStreamContext,
}: ChatStreamResumptionOptions): Promise<void> {
  let phase: "context" | "generate_id" | "register" | "create_stream" =
    "context";
  let streamId: string | undefined;
  try {
    const streamContext = getStreamContext();
    if (streamContext) {
      phase = "generate_id";
      streamId = generateId();
      phase = "register";
      await startStream({ chatId, streamId });
      phase = "create_stream";
      await streamContext.createNewResumableStream(streamId, () => sseStream);
    }
  } catch (error) {
    // Non-fatal: stream still works without resumability
    phLogger.warn("Stream resumption setup failed", {
      chatId,
      stream_resumption_diagnostic_version: 1,
      stream_resumption_phase: phase,
      stream_id: streamId ?? null,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}
