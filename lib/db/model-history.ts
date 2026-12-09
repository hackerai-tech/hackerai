import "server-only";
import { types } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import { makeFunctionReference } from "convex/server";
import { getConvexClient } from "./convex-client";
import {
  MODEL_HISTORY_MAX_BYTES,
  type ModelHistorySnapshot,
} from "@/lib/chat/model-history";

type Owner = { serviceKey: string; chatId: string; userId: string };
type StoredModelHistoryPayload = string | ArrayBuffer | null;

// Convex JSON-encodes `v.bytes()` over HTTP as `{"$bytes":"<base64>"}`.
const CONVEX_BYTES_JSON_WRAPPER_BYTES = '{"$bytes":""}'.length;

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
 * Gzip-compresses serialized model history into a standalone `ArrayBuffer` for
 * Convex `v.bytes()` storage whenever the wire-encoded compressed form is
 * smaller than the plain UTF-8 string. Tiny payloads stay plain UTF-8 strings.
 */
export function encodeModelHistoryPayload(
  rawJson: string,
): string | ArrayBuffer {
  const rawBuffer = Buffer.from(rawJson, "utf8");
  const compressed = gzipSync(rawBuffer);
  const wireCompressedBytes =
    Math.ceil(compressed.byteLength / 3) * 4 + CONVEX_BYTES_JSON_WRAPPER_BYTES;
  if (
    compressed.byteLength < rawBuffer.byteLength &&
    wireCompressedBytes < rawBuffer.byteLength
  ) {
    // Copy into a fresh, exact-length current-realm ArrayBuffer so Node's
    // pooled Buffer backing slab is never exposed and `instanceof ArrayBuffer`
    // holds in Convex's value serializer.
    const exact = new Uint8Array(compressed.byteLength);
    exact.set(compressed);
    return exact.buffer;
  }
  return rawJson;
}

/**
 * Transparently decodes either a gzipped `ArrayBuffer` (`v.bytes()`) or a
 * legacy uncompressed UTF-8 JSON string. Fails closed (returns `null`) on
 * corrupt data or decompressed payloads exceeding `MODEL_HISTORY_MAX_BYTES`.
 */
export function decodeModelHistoryPayload(
  payload: StoredModelHistoryPayload | ArrayBufferView,
): string | null {
  if (payload === null) return null;
  if (typeof payload === "string") return payload;
  if (payload instanceof ArrayBuffer || types.isArrayBuffer(payload)) {
    try {
      return gunzipSync(new Uint8Array(payload), {
        maxOutputLength: MODEL_HISTORY_MAX_BYTES,
      }).toString("utf8");
    } catch {
      return null;
    }
  }
  if (ArrayBuffer.isView(payload)) {
    try {
      return gunzipSync(
        new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength),
        { maxOutputLength: MODEL_HISTORY_MAX_BYTES },
      ).toString("utf8");
    } catch {
      return null;
    }
  }
  return null;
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
    payload: string | ArrayBuffer;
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
  if (Buffer.byteLength(rawJson, "utf8") > MODEL_HISTORY_MAX_BYTES)
    return "too_large" as const;
  const payload = encodeModelHistoryPayload(rawJson);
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
