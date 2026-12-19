/** @jest-environment node */
import {
  fetchInferenceCallCost,
  type InferenceCallMatch,
} from "../inference-call-cost";

const ID = "0b6f8f4e-3c1a-4d2b-9e7f-5a6b7c8d9e0f";
const SENT_AT = Date.parse("2026-12-18T10:00:00.250Z");
const item = (fields: Record<string, unknown> = {}) => ({
  id: ID,
  sentAt: SENT_AT + 400,
  status: 499,
  isError: false,
  totalCost: 0.0123,
  ...fields,
});
const reply = (page: unknown) => ({
  jsonrpc: "2.0",
  id: 1,
  result: { content: [{ type: "text", text: JSON.stringify(page) }] },
});
const sse = (body: unknown) =>
  new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
const page = (items: unknown[], hasMore = false) =>
  sse(reply({ items, hasMore, totalCount: items.length }));

const lookup = (
  respond: () => Promise<Response> | Response,
  match: InferenceCallMatch = { requestId: ID },
) => {
  const fetch = jest.fn(async (..._: Parameters<typeof globalThis.fetch>) =>
    respond(),
  );
  return {
    fetch,
    result: fetchInferenceCallCost(match, SENT_AT, {
      apiKey: "test-only",
      fetch: fetch as typeof globalThis.fetch,
    }),
  };
};

afterEach(() => jest.useRealTimers());

it("reads the exact request's cost from a narrow window, without metadata filters or redirects", async () => {
  const { fetch, result } = lookup(() => page([item({ id: "other" }), item()]));
  await expect(result).resolves.toEqual({ status: "found", cost: 0.0123 });

  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe("https://mcp.inference.net/mcp");
  expect(init).toMatchObject({ method: "POST", redirect: "error" });
  expect(new Headers(init?.headers).get("authorization")).toBe(
    "Bearer test-only",
  );
  expect(new Headers(init?.headers).get("accept")).toBe(
    "application/json, text/event-stream",
  );
  expect(JSON.parse(String(init?.body))).toEqual({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "list_inferences",
      arguments: {
        start_date: "2026-12-18 09:59:55",
        end_date: "2026-12-18 10:00:21",
        stream: true,
        limit: 100,
      },
    },
  });
});

it("accepts a plain JSON reply and records a zero-cost record without a price", async () => {
  const { result } = lookup(() =>
    Response.json(reply({ items: [item({ totalCost: 0 })], hasMore: false })),
  );
  await expect(result).resolves.toEqual({ status: "found" });
});

it.each<[string, () => Response]>([
  ["a duplicate record", () => page([item(), item()])],
  ["an incomplete page with a possible duplicate", () => page([item()], true)],
  ["an errored record", () => page([item({ isError: true })])],
  ["a record sent outside the window", () => page([item({ sentAt: 0 })])],
  ["a non-numeric cost", () => page([item({ totalCost: "0.01" })])],
  ["a negative cost", () => page([item({ totalCost: -1 })])],
  [
    "a tool error",
    () =>
      sse({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [] } }),
  ],
  [
    "an oversized reply",
    () =>
      new Response(
        "x".repeat(600 * 1024), // Over the 512 KiB bound.
      ),
  ],
])("never takes a cost from %s", async (_label, respond) => {
  await expect(lookup(respond).result).resolves.toEqual({
    status: "unavailable",
  });
});

it("reports a record not yet published, or a failed request, as missing", async () => {
  await expect(
    lookup(() => page([item({ id: "other" })])).result,
  ).resolves.toEqual({ status: "missing" });
  await expect(
    lookup(() => new Response(null, { status: 502 })).result,
  ).resolves.toEqual({ status: "missing" });
});

it("bounds a hung lookup, including a body that stops arriving", async () => {
  jest.useFakeTimers();
  const hung = (async (_url: RequestInfo | URL, init?: RequestInit) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("event: message\n"));
          init?.signal?.addEventListener("abort", () =>
            controller.error(init.signal?.reason),
          );
        },
      }),
    )) as typeof globalThis.fetch;
  const result = fetchInferenceCallCost({ requestId: ID }, SENT_AT, {
    apiKey: "test-only",
    timeoutMs: 1_000,
    fetch: hung,
  });
  await jest.advanceTimersByTimeAsync(1_000);
  await expect(result).resolves.toEqual({ status: "missing" });
});

it("never sends a malformed request ID or a request without a key", async () => {
  const fetch = jest.fn();
  await expect(
    fetchInferenceCallCost({ requestId: "not-a-uuid" }, SENT_AT, {
      apiKey: "test-only",
      fetch,
    }),
  ).resolves.toEqual({ status: "unavailable" });
  await expect(
    fetchInferenceCallCost({ callTag: "not-a-tag" }, SENT_AT, {
      apiKey: "test-only",
      fetch,
    }),
  ).resolves.toEqual({ status: "unavailable" });
  await expect(
    fetchInferenceCallCost({ requestId: ID }, SENT_AT, { apiKey: "", fetch }),
  ).resolves.toEqual({ status: "unavailable" });
  expect(fetch).not.toHaveBeenCalled();
});

describe("a call canceled before response headers, by the task ID it was sent with", () => {
  const TAG = "0123456789abcdef0123456789abcdef";
  const byTag = { callTag: TAG };

  it("reads only the record carrying that task ID", async () => {
    const { result } = lookup(
      () =>
        page([
          item({ id: "other-1", taskId: "default", totalCost: 0.5 }),
          item({ id: "other-2", taskId: TAG }),
        ]),
      byTag,
    );
    await expect(result).resolves.toEqual({ status: "found", cost: 0.0123 });
  });

  it("never matches a tag against a request ID, or a record by the window alone", async () => {
    await expect(
      lookup(() => page([item({ id: TAG })]), byTag).result,
    ).resolves.toEqual({ status: "missing" });
    // A record shape without a task ID can never be attributed.
    await expect(lookup(() => page([item()]), byTag).result).resolves.toEqual({
      status: "missing",
    });
  });

  it.each<[string, () => Response]>([
    [
      "two records with the same task ID",
      () => page([item({ taskId: TAG }), item({ id: "other", taskId: TAG })]),
    ],
    ["an incomplete page", () => page([item({ taskId: TAG })], true)],
    ["a malformed cost", () => page([item({ taskId: TAG, totalCost: null })])],
  ])("never takes a cost from %s", async (_label, respond) => {
    await expect(lookup(respond, byTag).result).resolves.toEqual({
      status: "unavailable",
    });
  });
});
