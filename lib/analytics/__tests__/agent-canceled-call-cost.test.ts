/** @jest-environment node */
import type { PostHog } from "posthog-node";
import {
  CanceledCallCostPending,
  collectCanceledCallCost,
  isCanceledCallCostRecovery,
  type CanceledCallCostRecovery,
} from "../agent-canceled-call-cost";

import {
  canceledCallCostEventUuid,
  canceledInferenceCallCostEventUuid,
  canceledInferenceCallTagCostEventUuid,
} from "../agent-cancellation-usage";

jest.mock("@/lib/db/actions", () => ({ logUsageRecord: jest.fn() }));

const payload: CanceledCallCostRecovery = {
  trigger_run_id: "run_canceledcall1",
  generation_id: "gen-123-abc",
  user_id: "user_owner",
  chat_id: "chat-1",
  subscription: "pro",
  endpoint: "/api/agent",
};
const capture = jest.fn();
const posthog = { capture } as unknown as PostHog;
const requestedAt = new Date("2026-12-18T23:59:59Z");
const collect = (attempt: number, finalAttempt = false) =>
  collectCanceledCallCost(payload, {
    posthog,
    attempt,
    finalAttempt,
    requestedAt,
  });

const previousKey = process.env.OPENROUTER_API_KEY;
beforeEach(() => {
  process.env.OPENROUTER_API_KEY = "test-only";
  capture.mockReset();
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(new Response(null, { status: 404 }));
});
afterEach(() => {
  if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = previousKey;
  jest.restoreAllMocks();
});

it("retries a generation OpenRouter has not published, recording nothing yet", async () => {
  await expect(collect(1)).rejects.toBeInstanceOf(CanceledCallCostPending);
  expect(capture).not.toHaveBeenCalled();
});

it("records the exact generation's provider cost once, as a supplement outside run totals", async () => {
  jest
    .mocked(fetch)
    .mockImplementation(async () =>
      Response.json({ data: { id: payload.generation_id, total_cost: 0.07 } }),
    );

  await expect(collect(2)).resolves.toBe("recovered");
  await expect(collect(3, true)).resolves.toBe("recovered");

  expect(capture).toHaveBeenCalledTimes(2);
  const [first, retransmitted] = capture.mock.calls.map(([event]) => event);
  // A retransmission keeps the identity, so it cannot add a second cost.
  expect(retransmitted.uuid).toBe(first.uuid);
  expect(retransmitted.timestamp).toEqual(requestedAt);
  expect(first).toMatchObject({
    distinctId: "user_owner",
    event: "hackerai-usage_canceled_call_cost",
    uuid: canceledCallCostEventUuid(
      payload.trigger_run_id,
      payload.generation_id,
    ),
    properties: {
      trigger_run_id: payload.trigger_run_id,
      recovery_outcome: "recovered",
      canceled_call_provider_cost_dollars: 0.07,
      usage_canceled_call_recovery_id: first.uuid,
    },
  });
  expect(JSON.stringify(first)).not.toContain(payload.generation_id);
  expect(new URL(String(jest.mocked(fetch).mock.calls[0][0])).search).toBe(
    `?id=${payload.generation_id}`,
  );
});

it.each([
  ["another generation's record", { id: "gen-other", total_cost: 42 }],
  ["an errored record", { id: "gen-123-abc", error: "x", total_cost: 42 }],
])("never takes a cost from %s", async (_label, data) => {
  jest.mocked(fetch).mockImplementation(async () => Response.json({ data }));
  await expect(collect(1)).rejects.toBeInstanceOf(CanceledCallCostPending);
  await expect(collect(3, true)).resolves.toBe("unavailable");
  expect(capture.mock.calls[0][0].properties).toMatchObject({
    recovery_outcome: "unavailable",
    canceled_call_provider_cost_dollars: null,
  });
});

it("records a permanent miss or timeout on the last attempt without inventing a charge", async () => {
  jest.mocked(fetch).mockRejectedValue(new Error("timeout"));
  await expect(collect(3, true)).resolves.toBe("unavailable");
  expect(capture.mock.calls[0][0].properties).toMatchObject({
    recovery_outcome: "unavailable",
    recovery_attempt: 3,
    canceled_call_provider_cost_dollars: null,
  });
});

it("stops on a published record without a cost instead of retrying", async () => {
  jest
    .mocked(fetch)
    .mockResolvedValue(
      Response.json({ data: { id: payload.generation_id, total_cost: 0 } }),
    );
  await expect(collect(1)).resolves.toBe("recorded_without_cost");
  expect(capture.mock.calls[0][0].properties).toMatchObject({
    canceled_call_provider_cost_dollars: null,
  });
});

describe("direct Inference request", () => {
  const { generation_id: _, ...shared } = payload;
  const inference: CanceledCallCostRecovery = {
    ...shared,
    inference_request_id: "0b6f8f4e-3c1a-4d2b-9e7f-5a6b7c8d9e0f",
    inference_sent_at: "2026-12-18T23:59:50.000Z",
  };
  const page = (items: unknown[]) =>
    Response.json({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [
          { type: "text", text: JSON.stringify({ items, hasMore: false }) },
        ],
      },
    });
  const record = {
    id: inference.inference_request_id,
    sentAt: Date.parse(inference.inference_sent_at) + 300,
    status: 499,
    isError: false,
    totalCost: 0.02,
  };
  const collectInference = (attempt: number, finalAttempt = false) =>
    collectCanceledCallCost(inference, {
      posthog,
      attempt,
      finalAttempt,
      requestedAt,
    });
  const previousInferenceKey = process.env.INFERENCE_API_KEY;
  beforeEach(() => {
    process.env.INFERENCE_API_KEY = "test-only";
  });
  afterEach(() => {
    if (previousInferenceKey === undefined)
      delete process.env.INFERENCE_API_KEY;
    else process.env.INFERENCE_API_KEY = previousInferenceKey;
  });

  it("retries an unpublished record, then records the exact request's cost under its own identity", async () => {
    jest.mocked(fetch).mockResolvedValueOnce(page([]));
    await expect(collectInference(1)).rejects.toBeInstanceOf(
      CanceledCallCostPending,
    );
    jest.mocked(fetch).mockResolvedValueOnce(page([record]));
    await expect(collectInference(2)).resolves.toBe("recovered");

    const [event] = capture.mock.calls.map(([captured]) => captured);
    const uuid = canceledInferenceCallCostEventUuid(
      inference.trigger_run_id,
      inference.inference_request_id,
    );
    expect(uuid).not.toBe(
      canceledCallCostEventUuid(
        inference.trigger_run_id,
        inference.inference_request_id,
      ),
    );
    expect(event).toMatchObject({
      uuid,
      properties: {
        recovery_source: "inference_request",
        recovery_outcome: "recovered",
        canceled_call_provider_cost_dollars: 0.02,
        usage_canceled_call_recovery_id: uuid,
      },
    });
    expect(String(jest.mocked(fetch).mock.calls[0][0])).toBe(
      "https://mcp.inference.net/mcp",
    );
  });

  it("records an ambiguous match as unavailable at once, without a cost", async () => {
    jest.mocked(fetch).mockResolvedValueOnce(page([record, record]));
    await expect(collectInference(1)).resolves.toBe("unavailable");
    expect(capture.mock.calls[0][0].properties).toMatchObject({
      canceled_call_provider_cost_dollars: null,
    });
  });

  it.each([
    { inference_request_id: "not-a-uuid" },
    { inference_sent_at: "yesterday" },
    // One provider target only: an ID is never read as another provider's.
    { generation_id: "gen-123-abc" },
  ])("rejects a malformed recovery request %j", (change) => {
    expect(isCanceledCallCostRecovery({ ...inference, ...change })).toBe(false);
  });

  it("accepts a well-formed request", () => {
    expect(isCanceledCallCostRecovery(inference)).toBe(true);
  });

  describe("canceled before response headers", () => {
    const { inference_request_id: __, ...rest } = inference;
    const tag = "0123456789abcdef0123456789abcdef";
    const tagged: CanceledCallCostRecovery = {
      ...rest,
      inference_call_tag: tag,
    };

    it("records the cost of the one record carrying the call's task ID under its own identity", async () => {
      jest.mocked(fetch).mockResolvedValueOnce(
        page([
          { ...record, id: "other", taskId: "default" },
          { ...record, taskId: tag },
        ]),
      );
      await expect(
        collectCanceledCallCost(tagged, {
          posthog,
          attempt: 1,
          finalAttempt: false,
          requestedAt,
        }),
      ).resolves.toBe("recovered");
      const uuid = canceledInferenceCallTagCostEventUuid(
        tagged.trigger_run_id,
        tag,
      );
      expect(capture.mock.calls[0][0]).toMatchObject({
        uuid,
        properties: {
          recovery_source: "inference_call_tag",
          canceled_call_provider_cost_dollars: 0.02,
          usage_canceled_call_recovery_id: uuid,
        },
      });
    });

    it("records a record shape without task IDs as unavailable on the last attempt", async () => {
      jest.mocked(fetch).mockResolvedValue(page([record]));
      const collectTagged = (attempt: number, finalAttempt: boolean) =>
        collectCanceledCallCost(tagged, {
          posthog,
          attempt,
          finalAttempt,
          requestedAt,
        });
      await expect(collectTagged(1, false)).rejects.toBeInstanceOf(
        CanceledCallCostPending,
      );
      await expect(collectTagged(3, true)).resolves.toBe("unavailable");
      expect(capture.mock.calls).toHaveLength(1);
      expect(capture.mock.calls[0][0].properties).toMatchObject({
        canceled_call_provider_cost_dollars: null,
      });
    });

    it.each([
      { inference_call_tag: "not-a-tag" },
      { inference_sent_at: undefined },
      // One target only: a tag never rides along with a provider ID.
      { inference_request_id: inference.inference_request_id },
      { generation_id: "gen-123-abc" },
    ])("rejects a malformed recovery request %j", (change) => {
      expect(isCanceledCallCostRecovery({ ...tagged, ...change })).toBe(false);
    });

    it("accepts a well-formed request", () => {
      expect(isCanceledCallCostRecovery(tagged)).toBe(true);
    });
  });
});

it.each([
  { generation_id: "gen-x?id=other" },
  { trigger_run_id: "run with spaces" },
  { user_id: "" },
  { inference_request_id: "0b6f8f4e-3c1a-4d2b-9e7f-5a6b7c8d9e0f" },
])("rejects a malformed recovery request %j", (change) => {
  expect(isCanceledCallCostRecovery({ ...payload, ...change })).toBe(false);
});
