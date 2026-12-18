/** @jest-environment node */
import type { PostHog } from "posthog-node";
import {
  CanceledCallCostPending,
  collectCanceledCallCost,
  isCanceledCallCostRecovery,
  type CanceledCallCostRecovery,
} from "../agent-canceled-call-cost";

import { canceledCallCostEventUuid } from "../agent-cancellation-usage";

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

it.each([
  { generation_id: "gen-x?id=other" },
  { trigger_run_id: "run with spaces" },
  { user_id: "" },
])("rejects a malformed recovery request %j", (change) => {
  expect(isCanceledCallCostRecovery({ ...payload, ...change })).toBe(false);
});
