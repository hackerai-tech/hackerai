import "server-only";
import { gunzipSync, gzipSync } from "node:zlib";
import { makeFunctionReference } from "convex/server";
import { getConvexClient } from "./convex-client";
import {
  MODEL_HISTORY_MAX_BYTES,
  MODEL_HISTORY_MAX_DECOMPRESSED_BYTES,
  type ModelHistorySnapshot,
} from "@/lib/chat/model-history";

type Owner = { serviceKey: string; chatId: string; userId: string };
type StoredModelHistoryPayload = string | null;

/**
 * Versioned string prefix for gzip+base64 model history stored inside the
 * existing `v.string()` Convex column. Keeps `convex/schema.ts` unchanged for
 * instant rollback, stays smaller on the Convex HTTP JSON wire than `v.bytes()`
 * (`{"$bytes":"..."}`), and degrades to a clean cache miss on older workers.
 */
export const MODEL_HISTORY_GZIP_PREFIX = "gz1:";

export const MODEL_HISTORY_DEADLINE_MS = 1500;
export class ModelHistoryTimeoutError extends Error {
  constructor() {
    super("Model history storage deadline exceeded");
  }
}

async function withHistoryDeadline<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new ModelHistoryTimeoutError()),
          MODEL_HISTORY_DEADLINE_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Gzip-compresses serialized model history into a `"gz1:<base64>"` string for
 * Convex storage whenever the encoded string is smaller than the plain UTF-8
 * JSON payload. Tiny payloads stay plain UTF-8 JSON strings.
 */
export function encodeModelHistoryPayload(rawJson: string): string {
  const rawBuffer = Buffer.from(rawJson, "utf8");
  const compressed = gzipSync(rawBuffer);
  const encoded = `${MODEL_HISTORY_GZIP_PREFIX}${compressed.toString("base64")}`;
  if (encoded.length < rawBuffer.byteLength) {
    return encoded;
  }
  return rawJson;
}

/**
 * Transparently decodes either a `"gz1:<base64>"` gzip string or a legacy
 * uncompressed UTF-8 JSON string. Fails closed (returns `null`) on corrupt data
 * or decompressed payloads exceeding `MODEL_HISTORY_MAX_DECOMPRESSED_BYTES`.
 */
export function decodeModelHistoryPayload(
  payload: StoredModelHistoryPayload,
): string | null {
  if (payload === null) return null;
  if (typeof payload !== "string") return null;
  if (!payload.startsWith(MODEL_HISTORY_GZIP_PREFIX)) {
    return Buffer.byteLength(payload, "utf8") >
      MODEL_HISTORY_MAX_DECOMPRESSED_BYTES
      ? null
      : payload;
  }
  try {
    const compressed = Buffer.from(
      payload.slice(MODEL_HISTORY_GZIP_PREFIX.length),
      "base64",
    );
    return gunzipSync(compressed, {
      maxOutputLength: MODEL_HISTORY_MAX_DECOMPRESSED_BYTES,
    }).toString("utf8");
  } catch {
    return null;
  }
}

const loadReference = makeFunctionReference<
  "mutation",
  Owner,
  { revision: number; payload: StoredModelHistoryPayload } | null
>("modelHistory:load");
const saveReference = makeFunctionReference<
  "mutation",
  Owner & {
    revision: number;
    startedAt: number;
    payload: string;
  },
  boolean
>("modelHistory:save");

export async function loadModelHistory(chatId: string, userId: string) {
  const stored = await withHistoryDeadline(
    getConvexClient().mutation(loadReference, {
      chatId,
      userId,
      serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
    }),
  );
  if (!stored) return null;
  return {
    revision: stored.revision,
    payload: decodeModelHistoryPayload(stored.payload),
  };
}

export async function saveModelHistory(
  chatId: string,
  userId: string,
  revision: number,
  startedAt: number,
  snapshot: ModelHistorySnapshot,
) {
  const rawJson = JSON.stringify(snapshot);
  if (Buffer.byteLength(rawJson, "utf8") > MODEL_HISTORY_MAX_DECOMPRESSED_BYTES)
    return "too_large" as const;
  const payload = encodeModelHistoryPayload(rawJson);
  if (Buffer.byteLength(payload, "utf8") > MODEL_HISTORY_MAX_BYTES)
    return "too_large" as const;
  const saved = await withHistoryDeadline(
    getConvexClient().mutation(saveReference, {
      chatId,
      userId,
      revision,
      startedAt,
      payload,
      serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
    }),
  );
  return saved ? ("saved" as const) : ("rejected" as const);
}
