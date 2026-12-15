jest.mock("server-only", () => ({}));
const mockMutation = jest.fn();
jest.mock("../convex-client", () => ({
  getConvexClient: () => ({ mutation: mockMutation }),
}));
import { randomBytes } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
  decodeModelHistoryPayload,
  encodeModelHistoryPayload,
  loadModelHistory,
  saveModelHistory,
  MODEL_HISTORY_DEADLINE_MS,
  MODEL_HISTORY_GZIP_PREFIX,
} from "../model-history";
import {
  MODEL_HISTORY_MAX_BYTES,
  MODEL_HISTORY_MAX_DECOMPRESSED_BYTES,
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

it("checks the 700KB storage cap after gzip, allowing compressible >700KB snapshots while rejecting incompressible or >4MB ones", async () => {
  // 1. Compressible snapshot >700KB raw JSON that gzips well below 700KB wire limit.
  const largeCompressible: ModelHistorySnapshot = {
    version: 1,
    identity: "sha256:large-compressible",
    source: ["d1"],
    system: "system",
    messages: [
      {
        role: "assistant",
        content: [
          {
            type: "text",
            text: 'HTTP/1.1 200 OK\nContent-Type: application/json\n{"endpoint":"/api/v1/items","status":"ok"}\n'.repeat(
              12_000,
            ),
          },
        ],
      },
    ],
  };
  const largeRawBytes = Buffer.byteLength(
    JSON.stringify(largeCompressible),
    "utf8",
  );
  expect(largeRawBytes).toBeGreaterThan(MODEL_HISTORY_MAX_BYTES);
  expect(largeRawBytes).toBeLessThan(MODEL_HISTORY_MAX_DECOMPRESSED_BYTES);

  let storedPayload: string | null = null;
  mockMutation.mockImplementationOnce(async (_ref, args) => {
    storedPayload = args.payload;
    return true;
  });

  await expect(
    saveModelHistory("chat", "user", 1, 1, largeCompressible),
  ).resolves.toBe("saved");
  expect(storedPayload).toBeTruthy();
  expect(Buffer.byteLength(storedPayload!, "utf8")).toBeLessThan(
    MODEL_HISTORY_MAX_BYTES,
  );
  mockMutation.mockResolvedValueOnce({ revision: 2, payload: storedPayload });
  const loaded = await loadModelHistory("chat", "user");
  expect(parseModelHistory(loaded?.payload ?? null)).toEqual(largeCompressible);

  // 2. High-entropy snapshot whose post-gzip wire payload still exceeds 700KB.
  mockMutation.mockReset();
  const incompressible = randomBytes(600_000).toString("base64");
  await expect(
    saveModelHistory("chat", "user", 1, 1, {
      version: 1,
      identity: "test",
      source: [],
      messages: [],
      system: incompressible,
    }),
  ).resolves.toBe("too_large");
  expect(mockMutation).not.toHaveBeenCalled();

  // 3. Compressible snapshot exceeding the 4MB decompressed cap is rejected locally.
  await expect(
    saveModelHistory("chat", "user", 1, 1, {
      version: 1,
      identity: "test",
      source: [],
      messages: [],
      system: "x".repeat(MODEL_HISTORY_MAX_DECOMPRESSED_BYTES),
    }),
  ).resolves.toBe("too_large");
  expect(mockMutation).not.toHaveBeenCalled();
});

it("gzip-compresses large snapshots into gz1:base64 strings (~75-85%+ wire cut) with zero schema change and round-trips losslessly", async () => {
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

  let storedPayload: string | null = null;
  mockMutation.mockImplementationOnce(async (_ref, args) => {
    storedPayload = args.payload;
    return true;
  });

  await expect(
    saveModelHistory("chat", "user", 2, 100, snapshot),
  ).resolves.toBe("saved");

  expect(typeof storedPayload).toBe("string");
  expect(storedPayload!.startsWith(MODEL_HISTORY_GZIP_PREFIX)).toBe(true);
  const rawBytes = Buffer.byteLength(JSON.stringify(snapshot), "utf8");
  const wireBytes = Buffer.byteLength(storedPayload!, "utf8");
  // Compressed storage and JSON-wire bytes both cut by >80%.
  expect(1 - wireBytes / rawBytes).toBeGreaterThan(0.8);
  // Older workers calling parseModelHistory directly degrade cleanly to undefined (cache miss).
  expect(parseModelHistory(storedPayload)).toBeUndefined();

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
  const encoded = encodeModelHistoryPayload(tiny);
  expect(encoded).toBe(tiny);
  expect(decodeModelHistoryPayload(encoded)).toBe(tiny);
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

it("fails closed on corrupt gz1 strings or gzip payloads expanding past MODEL_HISTORY_MAX_DECOMPRESSED_BYTES", () => {
  expect(
    decodeModelHistoryPayload(`${MODEL_HISTORY_GZIP_PREFIX}H4sI/wDe/w==`),
  ).toBeNull();

  // Highly compressible payload exceeding MODEL_HISTORY_MAX_DECOMPRESSED_BYTES uncompressed
  const bombBuf = gzipSync(
    Buffer.alloc(MODEL_HISTORY_MAX_DECOMPRESSED_BYTES + 10_000, 0x41),
  );
  const bombEncoded = `${MODEL_HISTORY_GZIP_PREFIX}${bombBuf.toString("base64")}`;
  expect(bombEncoded.length).toBeLessThan(20_000);
  expect(decodeModelHistoryPayload(bombEncoded)).toBeNull();
});
