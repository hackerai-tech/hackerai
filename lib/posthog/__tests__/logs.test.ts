/** @jest-environment node */

import { gunzipSync } from "node:zlib";
import {
  emitPostHogLog,
  flushPostHogLogs,
  prepareOtlpRequestBody,
} from "../logs";

function decodeOtlpRequestBody(init: RequestInit | undefined): string {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  const body = init?.body;
  if (headers["Content-Encoding"] === "gzip") {
    expect(body).toBeInstanceOf(Uint8Array);
    return gunzipSync(body as Uint8Array).toString("utf8");
  }
  return String(body);
}

describe("bounded diagnostic export", () => {
  const originalFetch = global.fetch;
  const originalToken = process.env.POSTHOG_PROJECT_TOKEN;
  let fetchMock: jest.Mock;
  beforeEach(() => {
    process.env.POSTHOG_PROJECT_TOKEN = "test-token";
    fetchMock = jest.fn().mockResolvedValue({ ok: true });
    global.fetch = fetchMock;
  });
  afterEach(async () => {
    await flushPostHogLogs();
    global.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.POSTHOG_PROJECT_TOKEN;
    else process.env.POSTHOG_PROJECT_TOKEN = originalToken;
  });
  const exportAttributes = async (attributes: Record<string, unknown>) => {
    expect(
      emitPostHogLog({
        level: "info",
        event: "upload_finished",
        body: "Complete",
        attributes,
      }),
    ).toBe(true);
    await flushPostHogLogs();
    return JSON.parse(decodeOtlpRequestBody(fetchMock.mock.calls[0][1]))
      .resourceLogs[0].scopeLogs[0].logRecords[0].attributes as Array<{
      key: string;
      value: Record<string, unknown>;
    }>;
  };

  it("preserves primitive values and correlation identifiers under attribute pressure", async () => {
    const attributes: Record<string, unknown> = {
      attempts: 2,
      recovered: true,
    };
    for (let i = 0; i < 500; i++) attributes[`field${i}`] = "value";
    attributes.sessionId = "session-123";
    attributes.posthogDistinctId = "user-123";
    const result = await exportAttributes(attributes);
    expect(result).toHaveLength(80);
    expect(result).toEqual(
      expect.arrayContaining([
        { key: "sessionId", value: { stringValue: "session-123" } },
        { key: "posthogDistinctId", value: { stringValue: "user-123" } },
        { key: "attempts", value: { doubleValue: 2 } },
        { key: "recovered", value: { boolValue: true } },
      ]),
    );
  });

  it("does not access excess attributes, getters, or custom serialization", async () => {
    const getter = jest.fn(() => {
      throw new Error("must not run");
    });
    const toJSON = jest.fn(() => {
      throw new Error("must not run");
    });
    const value = { toJSON, safe: "ok" };
    Object.defineProperty(value, "expensive", {
      enumerable: true,
      get: getter,
    });
    const attributes: Record<string, unknown> = { value };
    Object.defineProperty(attributes, "unsafe", {
      enumerable: true,
      get: getter,
    });
    for (let i = 0; i < 100; i++) attributes[`field${i}`] = "ok";
    attributes.excess = { toJSON };
    const result = await exportAttributes(attributes);
    expect(getter).not.toHaveBeenCalled();
    expect(toJSON).not.toHaveBeenCalled();
    expect(result.some(({ key }) => key === "excess")).toBe(false);
    expect(
      result.find(({ key }) => key === "value")?.value.stringValue,
    ).toContain('"safe":"ok"');
  });

  it("bounds wide, deep, cyclic and long values before encoding", async () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const throwing = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("no access");
        },
      },
    );
    const result = await exportAttributes({
      long: ["x".repeat(2_000_000)],
      wide: Array.from({ length: 100_000 }, () => ({ value: "x" })),
      deep: { a: { b: { c: { d: { e: "hidden" } } } } },
      circular,
      throwing,
      big: 1n,
      ["a".repeat(1_000_000)]: "bounded key",
    });
    for (const { key, value } of result) {
      expect(key.length).toBeLessThanOrEqual(128);
      if (typeof value.stringValue === "string")
        expect(value.stringValue.length).toBeLessThanOrEqual(2003);
    }
    expect(
      result.find(({ key }) => key === "deep")?.value.stringValue,
    ).toContain("depth limit");
    expect(
      result.find(({ key }) => key === "circular")?.value.stringValue,
    ).toContain("circular");
    expect(
      result.find(({ key }) => key === "throwing")?.value.stringValue,
    ).toContain("unavailable");
  });

  it("gzips outbound OTLP batches over 512 B with >=70% reduction and exact JSON round-trip", async () => {
    for (let i = 0; i < 25; i++) {
      expect(
        emitPostHogLog({
          level: i % 5 === 0 ? "warn" : "info",
          event: "agent_step_completed",
          body: `Completed step ${i} for chat execution`,
          attributes: {
            chatId: `chat_${i}`,
            mode: "agent",
            sandboxType: "cloud",
            region: "us-east-1",
            durationMs: 120 + i,
            tokenCount: 1500 + i * 10,
            posthogDistinctId: "user_bench",
          },
        }),
      ).toBe(true);
    }

    await flushPostHogLogs();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers["Content-Type"]).toBe("application/json");
    expect(headers["Content-Encoding"]).toBe("gzip");
    expect(init.body).toBeInstanceOf(Uint8Array);

    const compressedBytes = (init.body as Uint8Array).byteLength;
    const rawJson = gunzipSync(init.body as Uint8Array).toString("utf8");
    const rawBytes = Buffer.byteLength(rawJson, "utf8");
    const reductionPct = ((rawBytes - compressedBytes) / rawBytes) * 100;

    expect(compressedBytes).toBeLessThan(rawBytes);
    expect(reductionPct).toBeGreaterThanOrEqual(70);

    const parsed = JSON.parse(rawJson);
    const records = parsed.resourceLogs[0].scopeLogs[0].logRecords;
    expect(records).toHaveLength(25);
    expect(records[0].body.stringValue).toBe(
      "Completed step 0 for chat execution",
    );
    expect(records[24].body.stringValue).toBe(
      "Completed step 24 for chat execution",
    );
  });

  it("leaves payloads at or below 512 B uncompressed and gzips payloads above 512 B", async () => {
    const atBoundary = "a".repeat(512);
    const smallResult = await prepareOtlpRequestBody(atBoundary);
    expect(smallResult).toEqual({ body: atBoundary, gzipped: false });

    const aboveBoundary = JSON.stringify({
      resourceLogs: [
        {
          logRecords: Array.from({ length: 20 }, (_, i) => ({
            i,
            msg: "repeated log entry",
          })),
        },
      ],
    });
    expect(Buffer.byteLength(aboveBoundary, "utf8")).toBeGreaterThan(512);
    const largeResult = await prepareOtlpRequestBody(aboveBoundary);
    expect(largeResult.gzipped).toBe(true);
    expect(largeResult.body).toBeInstanceOf(Uint8Array);
    expect((largeResult.body as Uint8Array).byteLength).toBeLessThan(
      Buffer.byteLength(aboveBoundary, "utf8"),
    );
    expect(gunzipSync(largeResult.body as Uint8Array).toString("utf8")).toBe(
      aboveBoundary,
    );
  });

  it("falls back to uncompressed JSON when CompressionStream is unavailable", async () => {
    const original = Reflect.get(globalThis, "CompressionStream");
    Reflect.set(globalThis, "CompressionStream", undefined);
    try {
      const payload = JSON.stringify({ msg: "fallback ".repeat(100) });
      const result = await prepareOtlpRequestBody(payload);
      expect(result).toEqual({ body: payload, gzipped: false });
    } finally {
      Reflect.set(globalThis, "CompressionStream", original);
    }
  });
});
