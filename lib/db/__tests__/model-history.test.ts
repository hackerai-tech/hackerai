jest.mock("server-only", () => ({}));
const mockMutation = jest.fn();
jest.mock("../convex-client", () => ({
  getConvexClient: () => ({ mutation: mockMutation }),
}));
import { gzipSync } from "node:zlib";
import {
  decodeModelHistoryPayload,
  encodeModelHistoryPayload,
  loadModelHistory,
  saveModelHistory,
  MODEL_HISTORY_DEADLINE_MS,
} from "../model-history";
import {
  MODEL_HISTORY_MAX_BYTES,
  parseModelHistory,
  type ModelHistorySnapshot,
} from "@/lib/chat/model-history";

beforeEach(() => {
  jest.useFakeTimers();
  mockMutation.mockReset();
});
afterEach(() => {
  jest.useRealTimers();
});

it.each(["load", "save"])(
  "bounds a hanging %s without leaving a timer behind",
  async (operation) => {
    let finish!: (value: unknown) => void;
    mockMutation.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const request =
      operation === "load"
        ? loadModelHistory("chat", "user")
        : saveModelHistory("chat", "user", 1, 1, {
            version: 1,
            identity: "test",
            source: [],
            messages: [],
            system: "system",
          });
    const assertion = expect(request).rejects.toThrow("deadline exceeded");
    await jest.advanceTimersByTimeAsync(MODEL_HISTORY_DEADLINE_MS);
    await assertion;
    expect(jest.getTimerCount()).toBe(0);
    finish(null); // A late remote result cannot revive the timed-out caller.
  },
);

it("clears the deadline on a successful lookup", async () => {
  mockMutation.mockResolvedValue({ revision: 1, payload: null });
  await expect(loadModelHistory("chat", "user")).resolves.toEqual({
    revision: 1,
    payload: null,
  });
  expect(jest.getTimerCount()).toBe(0);
});

it.each([
  [true, "saved"],
  [false, "rejected"],
])("reports save result %s", async (result, expected) => {
  mockMutation.mockResolvedValue(result);
  await expect(
    saveModelHistory("chat", "user", 1, 1, {
      version: 1,
      identity: "test",
      source: [],
      messages: [],
      system: "system",
    }),
  ).resolves.toBe(expected);
});

it("reports the local size limit without calling storage", async () => {
  await expect(
    saveModelHistory("chat", "user", 1, 1, {
      version: 1,
      identity: "test",
      source: [],
      messages: [],
      system: "x".repeat(MODEL_HISTORY_MAX_BYTES),
    }),
  ).resolves.toBe("too_large");
  expect(mockMutation).not.toHaveBeenCalled();
});

it("gzip-compresses large snapshots into standalone ArrayBuffers (~75-85%+ wire cut) and round-trips losslessly", async () => {
  const snapshot: ModelHistorySnapshot = {
    version: 1,
    identity: "sha256:identity-1",
    source: Array.from({ length: 40 }, (_, i) => `digest-${i}`.padEnd(64, "a")),
    system: "You are an authorized security assistant. ".repeat(200),
    messages: Array.from({ length: 40 }, (_, i) =>
      i % 2 === 0
        ? {
            role: "user" as const,
            content: `Inspect endpoint /api/v1/resource/${i} and verify authorization checks.`,
          }
        : {
            role: "assistant" as const,
            content: [
              {
                type: "text" as const,
                text: `Checked endpoint /api/v1/resource/${i}: HTTP 403 returned for unauthenticated callers. Header X-Request-Id verified. `.repeat(
                  25,
                ),
              },
            ],
          },
    ),
  };

  let storedPayload: string | ArrayBuffer | null = null;
  mockMutation.mockImplementationOnce(async (_ref, args) => {
    storedPayload = args.payload;
    return true;
  });

  await expect(
    saveModelHistory("chat", "user", 2, 100, snapshot),
  ).resolves.toBe("saved");

  expect(storedPayload).toBeInstanceOf(ArrayBuffer);
  const rawBytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
  const storedBytes = (storedPayload as unknown as ArrayBuffer).byteLength;
  const convexWireBytes =
    Math.ceil(storedBytes / 3) * 4 + '{"$bytes":""}'.length;
  // Compressed storage and JSON-wire bytes both cut by >80%.
  expect(1 - storedBytes / rawBytes).toBeGreaterThan(0.8);
  expect(1 - convexWireBytes / rawBytes).toBeGreaterThan(0.75);

  mockMutation.mockResolvedValueOnce({ revision: 3, payload: storedPayload });
  const loaded = await loadModelHistory("chat", "user");
  expect(loaded?.revision).toBe(3);
  expect(parseModelHistory(loaded?.payload ?? null)).toEqual(snapshot);
});

it("keeps tiny snapshots as plain UTF-8 strings when gzip+base64 does not save bytes", () => {
  const tiny = JSON.stringify({
    version: 1,
    identity: "a",
    source: [],
    messages: [],
    system: "s",
  });
  expect(typeof encodeModelHistoryPayload(tiny)).toBe("string");
  expect(decodeModelHistoryPayload(tiny)).toBe(tiny);
});

it("reads legacy uncompressed string rows transparently", async () => {
  const legacy: ModelHistorySnapshot = {
    version: 1,
    identity: "legacy-id",
    source: ["d1"],
    system: "sys",
    messages: [{ role: "user", content: "hello" }],
  };
  const legacyJson = JSON.stringify(legacy);
  mockMutation.mockResolvedValueOnce({ revision: 5, payload: legacyJson });

  const loaded = await loadModelHistory("chat", "user");
  expect(loaded).toEqual({ revision: 5, payload: legacyJson });
  expect(parseModelHistory(loaded?.payload ?? null)).toEqual(legacy);
});

it("fails closed on corrupt bytes or gzip payloads expanding past MODEL_HISTORY_MAX_BYTES", () => {
  const corrupt = new Uint8Array([0x1f, 0x8b, 0xff, 0x00, 0xde, 0xad]).buffer;
  expect(decodeModelHistoryPayload(corrupt)).toBeNull();

  // Highly compressible payload exceeding MODEL_HISTORY_MAX_BYTES uncompressed
  const bombBuf = gzipSync(
    Buffer.alloc(MODEL_HISTORY_MAX_BYTES + 10_000, 0x41),
  );
  const bombArrayBuffer = bombBuf.buffer.slice(
    bombBuf.byteOffset,
    bombBuf.byteOffset + bombBuf.byteLength,
  );
  expect(bombArrayBuffer.byteLength).toBeLessThan(10_000);
  expect(decodeModelHistoryPayload(bombArrayBuffer)).toBeNull();
});
