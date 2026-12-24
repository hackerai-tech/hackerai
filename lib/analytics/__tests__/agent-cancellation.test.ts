import { cancelAgentRunWithRetry } from "@/app/services/agent-run-cancellation";
import {
  projectCancellationResponseReceipt,
  recordCancellationResponse,
} from "@/lib/agent-cancellation-response";
import { runSignOutHandlers } from "@/lib/utils/sign-out-intent";
import {
  prepareAgentCancellationTelemetry,
  type AgentCancellationAction,
} from "../agent-cancellation";
import { sanitizeAgentCancellationEvent } from "../agent-cancellation-privacy";
import {
  captureQueuedAuthenticatedEvent,
  getIdentifiedAnalyticsUserId,
} from "../client";
jest.mock("../client", () => ({
  captureQueuedAuthenticatedEvent: jest.fn(),
  getIdentifiedAnalyticsUserId: jest.fn(),
}));
const capture = jest.mocked(captureQueuedAuthenticatedEvent);
const identity = jest.mocked(getIdentifiedAnalyticsUserId);

// What PostHog's before_send sees: SDK-enriched private context, then the
// same privacy filter app/providers.tsx applies before delivery.
function deliver({
  event,
  properties,
}: {
  event: string;
  properties?: Record<string, unknown>;
}) {
  return sanitizeAgentCancellationEvent(
    {
      event,
      properties: {
        ...properties,
        token: "phc_test",
        distinct_id: "original-user",
        $lib: "web",
        $current_url: "https://hackerai.co/c/CANARY?prompt=CANARY",
        $raw_user_agent: "CANARY",
        prompt: "CANARY",
        cancellation_response_url: "https://CANARY.example/api/agent/cancel",
      },
      $set: { email: "CANARY@example.com" },
      $set_once: { $initial_referrer: "CANARY" },
    },
    identity,
  );
}
beforeEach(() => {
  jest.resetAllMocks();
  identity.mockReturnValue("original-user");
});
it.each<[AgentCancellationAction, string]>([
  ["stop", "stop"],
  ["stop_and_send", "steer"],
  ["send_now", "steer"],
  ["regenerate", "replace"],
  ["retry", "replace"],
  ["edit", "replace"],
])("correlates %s with its exact run and %s reason", (action, reason) => {
  const begin = prepareAgentCancellationTelemetry("chat", action);
  const finish = begin("captured-run");
  finish("accepted");
  finish("error");
  expect(capture).toHaveBeenCalledTimes(2);
  const [start, end] = capture.mock.calls.map(([x]) => x);
  expect(start.event).toBe("agent_run_cancellation_requested");
  expect(start.properties).toMatchObject({
    triggerRunId: "captured-run",
    chatId: "chat",
    action,
    reason,
  });
  expect(end).toMatchObject({
    event: "agent_run_cancellation_settled",
    dedupeKey: start.dedupeKey,
    properties: {
      ...start.properties,
      outcome: "accepted",
      durationMs: expect.any(Number),
    },
  });
});
it.each(["before_start", "before_result"])(
  "never attributes a cancellation across login change %s",
  (phase) => {
    const begin = prepareAgentCancellationTelemetry("chat", "stop");
    if (phase === "before_start") identity.mockReturnValue("replacement-user");
    const finish = begin("run");
    identity.mockReturnValue("replacement-user");
    finish("accepted");
    expect(capture).toHaveBeenCalledTimes(phase === "before_start" ? 0 : 1);
  },
);
it("does not invent identity or include error details", () => {
  identity.mockReturnValue(null);
  prepareAgentCancellationTelemetry("chat", "stop")("run")("error");
  expect(capture).not.toHaveBeenCalled();
  identity.mockReturnValue("original-user");
  const finish = prepareAgentCancellationTelemetry("chat", "stop")("run");
  finish("error");
  expect(capture.mock.calls[1][0].properties).toMatchObject({
    outcome: "error",
  });
  expect(capture.mock.calls[1][0].properties).not.toHaveProperty("error");
});
it("settles a terminal rejection with only its recorded response receipt", () => {
  const rejection = new Error("Agent cancellation failed with status 403");
  recordCancellationResponse(rejection, {
    status: 403,
    type: "cors",
    redirected: true,
    url: "https://hackerai.co/api/agent/cancel?token=CANARY",
    headers: {
      get: (name: string) =>
        name === "x-vercel-id"
          ? "sfo1::abcd1-1763049600000-deadbeef"
          : "session=CANARY",
    },
  } as unknown as Response);
  const finish = prepareAgentCancellationTelemetry("chat", "stop")("run");
  finish("error", rejection);
  finish("error", rejection);
  expect(capture).toHaveBeenCalledTimes(2);
  const [start, end] = capture.mock.calls.map(([x]) => x);
  expect(end.dedupeKey).toBe(start.dedupeKey);
  const delivered = deliver(end);
  expect(delivered).toEqual({
    event: "agent_run_cancellation_settled",
    properties: {
      ...deliver(start).properties,
      schemaVersion: 1,
      outcome: "error",
      durationMs: expect.any(Number),
      cancellation_response_diagnostic_version: 1,
      cancellation_response_http_status: 403,
      cancellation_response_type: "cors",
      cancellation_response_redirected: "true",
      cancellation_response_url_origin: "hackerai_production",
      cancellation_response_endpoint: "agent_cancel",
      cancellation_response_platform_request_id_state: "valid",
      cancellation_response_platform_request_id:
        "sfo1::abcd1-1763049600000-deadbeef",
    },
  });
  expect(JSON.stringify(delivered)).not.toContain("CANARY");
});
const REQUEST_ID = "iad1::iad1::abcd1-1763049600000-0123456789abcdef";
const RECEIPT = {
  cancellation_response_diagnostic_version: 1,
  cancellation_response_http_status: 403,
  cancellation_response_type: "basic",
  cancellation_response_redirected: "false",
  cancellation_response_url_origin: "hackerai_production",
  cancellation_response_endpoint: "agent_cancel",
  cancellation_response_platform_request_id_state: "valid",
  cancellation_response_platform_request_id: REQUEST_ID,
};
const SETTLED_ERROR = {
  schemaVersion: 1,
  cancellationId: "cancellation",
  chatId: "chat",
  triggerRunId: "run",
  action: "stop",
  reason: "stop",
  outcome: "error",
  durationMs: 5,
};
const OMIT = Symbol("omit");
function settledWith(overrides: Record<string, unknown>) {
  const properties: Record<string, unknown> = {
    ...SETTLED_ERROR,
    ...RECEIPT,
  };
  for (const [key, value] of Object.entries(overrides)) {
    const name = key in SETTLED_ERROR ? key : `cancellation_response_${key}`;
    if (value === OMIT) delete properties[name];
    else properties[name] = value;
  }
  return properties;
}
function receiptKeys(properties: Record<string, unknown> | undefined) {
  return Object.keys(properties ?? {}).filter((key) =>
    key.startsWith("cancellation_response_"),
  );
}
it.each<[string, Record<string, unknown>]>([
  ["all fields", {}],
  ["no status", { http_status: OMIT }],
  ["opaque status 0", { http_status: 0 }],
  [
    "absent request ID",
    { platform_request_id_state: "absent", platform_request_id: OMIT },
  ],
])("delivers a valid settled error receipt with %s", (_, overrides) => {
  const properties = settledWith(overrides);
  const delivered = deliver({
    event: "agent_run_cancellation_settled",
    properties,
  });
  expect(delivered.properties).toEqual({
    ...properties,
    token: "phc_test",
    distinct_id: "original-user",
    $lib: "web",
  });
  expect(delivered).not.toHaveProperty("$set");
  expect(delivered).not.toHaveProperty("$set_once");
});
it.each<[string, string, Record<string, unknown>]>([
  ["requested event", "agent_run_cancellation_requested", { outcome: OMIT }],
  [
    "accepted outcome",
    "agent_run_cancellation_settled",
    { outcome: "accepted" },
  ],
  ["stale outcome", "agent_run_cancellation_settled", { outcome: "stale_run" }],
  [
    "no version",
    "agent_run_cancellation_settled",
    { diagnostic_version: OMIT },
  ],
  ["version 2", "agent_run_cancellation_settled", { diagnostic_version: 2 }],
  [
    "string version",
    "agent_run_cancellation_settled",
    { diagnostic_version: "1" },
  ],
  ["unknown type", "agent_run_cancellation_settled", { type: "CANARY" }],
  ["boolean redirect", "agent_run_cancellation_settled", { redirected: false }],
  [
    "raw origin",
    "agent_run_cancellation_settled",
    { url_origin: "https://CANARY.example" },
  ],
  ["missing endpoint", "agent_run_cancellation_settled", { endpoint: OMIT }],
  [
    "raw endpoint",
    "agent_run_cancellation_settled",
    { endpoint: "/api/CANARY" },
  ],
  [
    "missing ID state",
    "agent_run_cancellation_settled",
    { platform_request_id_state: OMIT },
  ],
  ["status 700", "agent_run_cancellation_settled", { http_status: 700 }],
  ["string status", "agent_run_cancellation_settled", { http_status: "403" }],
  [
    "fractional status",
    "agent_run_cancellation_settled",
    { http_status: 403.5 },
  ],
  [
    "undefined status",
    "agent_run_cancellation_settled",
    { http_status: undefined },
  ],
  [
    "oversized ID",
    "agent_run_cancellation_settled",
    { platform_request_id: `${REQUEST_ID}${"a".repeat(128)}` },
  ],
  [
    "newline ID",
    "agent_run_cancellation_settled",
    { platform_request_id: `${REQUEST_ID}\nCANARY` },
  ],
  [
    "trailing newline ID",
    "agent_run_cancellation_settled",
    { platform_request_id: `${REQUEST_ID}\n` },
  ],
  [
    "separator ID",
    "agent_run_cancellation_settled",
    { platform_request_id: `${REQUEST_ID} ` },
  ],
  [
    "valid state without ID",
    "agent_run_cancellation_settled",
    { platform_request_id: OMIT },
  ],
  [
    "ID with invalid state",
    "agent_run_cancellation_settled",
    { platform_request_id_state: "invalid" },
  ],
])("drops every receipt field for %s", (_, event, overrides) => {
  const delivered = deliver({ event, properties: settledWith(overrides) });
  expect(receiptKeys(delivered.properties)).toEqual([]);
  expect(delivered.properties).toMatchObject({
    chatId: "chat",
    triggerRunId: "run",
    token: "phc_test",
  });
  expect(JSON.stringify(delivered)).not.toContain("CANARY");
});
it("projects only own data receipt fields without invoking accessors", () => {
  const read = jest.fn(() => "basic");
  const accessor = settledWith({});
  Object.defineProperty(accessor, "cancellation_response_type", {
    get: read,
    enumerable: false,
  });
  expect(projectCancellationResponseReceipt(accessor)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
  const delivered = sanitizeAgentCancellationEvent({
    event: "agent_run_cancellation_settled",
    properties: accessor,
  });
  expect(read).not.toHaveBeenCalled();
  expect(receiptKeys(delivered.properties)).toEqual([]);
  expect(
    projectCancellationResponseReceipt(Object.create(settledWith({}))),
  ).toBeUndefined();
  expect(
    projectCancellationResponseReceipt({
      ...RECEIPT,
      cancellation_response_url: "https://CANARY.example",
      cancellation_response_body: "CANARY",
    }),
  ).toEqual(RECEIPT);
});
it("keeps the existing cancellation and Stop snapshot allowlists", () => {
  const requested = deliver({
    event: "agent_run_cancellation_requested",
    properties: {
      ...SETTLED_ERROR,
      hackerai_frontend_build_commit: "a".repeat(40),
    },
  });
  expect(requested).toEqual({
    event: "agent_run_cancellation_requested",
    properties: {
      ...SETTLED_ERROR,
      hackerai_frontend_build_commit: "a".repeat(40),
      token: "phc_test",
      distinct_id: "original-user",
      $lib: "web",
    },
  });
  const snapshot = deliver({
    event: "chat_stop_snapshot_save_outcome",
    properties: {
      diagnostic_version: 1,
      save_outcome: "saved",
      ...RECEIPT,
      outcome: "error",
    },
  });
  expect(snapshot.properties).toEqual({
    diagnostic_version: 1,
    save_outcome: "saved",
    token: "phc_test",
    distinct_id: "original-user",
    $lib: "web",
  });
  const unrelated = {
    event: "other_event",
    properties: { ...RECEIPT },
    $set: {},
  };
  expect(sanitizeAgentCancellationEvent(unrelated)).toBe(unrelated);
  expect(unrelated).toEqual({
    event: "other_event",
    properties: RECEIPT,
    $set: {},
  });
});
const STOP_SAVE_BASE = {
  diagnostic_version: 1,
  preparation_outcome: "not_needed",
  save_outcome: "rejected",
  save_error_code: "other",
  convex_request_id: "0123456789abcdef",
  frontend_build_commit: "a".repeat(40),
};
const STOP_SAVE_AUTH = {
  save_auth_v1_request_convex_auth_state: "authenticated",
  save_auth_v1_convex_auth_state: "unauthenticated",
  save_auth_v1_request_provider_state: "ready",
  save_auth_v1_provider_state: "token_recovery",
};
const STOP_SAVE_TRANSPORT = {
  token: "phc_test",
  distinct_id: "original-user",
  $lib: "web",
};
it("keeps a complete Stop save auth group on a correlated rejection", () => {
  const snapshot = deliver({
    event: "chat_stop_snapshot_save_outcome",
    properties: { ...STOP_SAVE_BASE, ...STOP_SAVE_AUTH },
  });
  expect(snapshot.properties).toEqual({
    ...STOP_SAVE_BASE,
    ...STOP_SAVE_AUTH,
    ...STOP_SAVE_TRANSPORT,
  });
  expect(JSON.stringify(snapshot)).not.toContain("CANARY");
});
it.each<[string, Record<string, unknown>]>([
  ["acknowledged", { ...STOP_SAVE_AUTH, save_outcome: "acknowledged" }],
  ["no request ID", { ...STOP_SAVE_AUTH, convex_request_id: undefined }],
  [
    "uppercase request ID",
    { ...STOP_SAVE_AUTH, convex_request_id: "0123456789ABCDEF" },
  ],
  [
    "long request ID",
    { ...STOP_SAVE_AUTH, convex_request_id: "0123456789abcdef0" },
  ],
  [
    "incomplete group",
    { ...STOP_SAVE_AUTH, save_auth_v1_provider_state: undefined },
  ],
  [
    "unlisted client state",
    { ...STOP_SAVE_AUTH, save_auth_v1_convex_auth_state: "ready" },
  ],
  [
    "unlisted provider state",
    { ...STOP_SAVE_AUTH, save_auth_v1_request_provider_state: "CANARY" },
  ],
  [
    "non-string state",
    { ...STOP_SAVE_AUTH, save_auth_v1_request_convex_auth_state: true },
  ],
])("drops the whole Stop save auth group for %s", (_name, overrides) => {
  const properties: Record<string, unknown> = {
    ...STOP_SAVE_BASE,
    ...overrides,
  };
  for (const key of Object.keys(properties))
    if (properties[key] === undefined) delete properties[key];
  const snapshot = deliver({
    event: "chat_stop_snapshot_save_outcome",
    properties,
  });
  expect(
    Object.keys(snapshot.properties!).filter((key) =>
      key.startsWith("save_auth_"),
    ),
  ).toEqual([]);
  const baseline = Object.fromEntries(
    Object.entries(properties).filter(([key]) => !key.startsWith("save_auth_")),
  );
  expect(snapshot.properties).toEqual({ ...baseline, ...STOP_SAVE_TRANSPORT });
  expect(JSON.stringify(snapshot)).not.toContain("CANARY");
});
it.each([
  "convex_request_id",
  "save_outcome",
  "save_auth_v1_convex_auth_state",
])("accepts no Stop save auth group when %s is a getter", (key) => {
  const properties: Record<string, unknown> = {
    ...STOP_SAVE_BASE,
    ...STOP_SAVE_AUTH,
  };
  const getter = jest.fn(() => {
    throw new Error("getter ran");
  });
  Object.assign(properties, STOP_SAVE_TRANSPORT);
  Object.defineProperty(properties, key, { enumerable: true, get: getter });
  const snapshot = sanitizeAgentCancellationEvent(
    {
      event: "chat_stop_snapshot_save_outcome",
      properties,
    },
    identity,
  );
  expect(getter).not.toHaveBeenCalled();
  const expected: Record<string, unknown> = {
    ...STOP_SAVE_BASE,
    ...STOP_SAVE_TRANSPORT,
  };
  delete expected[key];
  expect(snapshot.properties).toEqual(expected);
});
it("drops inherited diagnostics and survives persistent descriptor traps", () => {
  const baseline = { ...STOP_SAVE_BASE, ...STOP_SAVE_TRANSPORT };
  const inherited = Object.assign(Object.create(STOP_SAVE_AUTH), baseline);
  const hostile = new Proxy(
    { ...baseline, ...STOP_SAVE_AUTH },
    {
      getOwnPropertyDescriptor(target, key) {
        if (key === "save_auth_v1_request_convex_auth_state")
          throw new Error("trap");
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    },
  );
  for (const properties of [inherited, hostile]) {
    const sanitized = sanitizeAgentCancellationEvent(
      {
        event: "chat_stop_snapshot_save_outcome",
        properties,
      },
      identity,
    );
    expect(sanitized.properties).toEqual(baseline);
  }
});
it("never adds Stop save auth fields to cancellation events", () => {
  const requested = deliver({
    event: "agent_run_cancellation_requested",
    properties: { ...SETTLED_ERROR, ...STOP_SAVE_BASE, ...STOP_SAVE_AUTH },
  });
  expect(
    Object.keys(requested.properties!).filter((k) => k.startsWith("save_")),
  ).toEqual([]);
});
it.each([
  ["accepted", "recorded rejection"],
  ["error", "unrelated error"],
  ["error", "hostile error"],
] as const)("adds no receipt for %s with %s", (outcome, kind) => {
  const recorded = new Error("terminal");
  recordCancellationResponse(recorded, { status: 403 } as Response);
  const error =
    kind === "recorded rejection"
      ? recorded
      : kind === "unrelated error"
        ? new Error("Agent cancellation failed with status 403")
        : new Proxy(
            {},
            {
              get: () => {
                throw new Error("error properties must not be read");
              },
              getPrototypeOf: () => {
                throw new Error("error properties must not be read");
              },
            },
          );
  prepareAgentCancellationTelemetry("chat", "stop")("run")(outcome, error);
  const { properties } = capture.mock.calls[1][0];
  expect(properties).toMatchObject({ outcome });
  expect(
    Object.keys(properties).filter((key) =>
      key.startsWith("cancellation_response_"),
    ),
  ).toEqual([]);
});
const DELIVERY = {
  cancellation_delivery_diagnostic_version: 1,
  cancellation_delivery_end: "sign_out",
  cancellation_delivery_phase: "waiting_backoff",
  cancellation_delivery_last_outcome: "timeout",
  cancellation_delivery_request_count: 2,
  cancellation_delivery_coalesced: true,
};
function deliveryFields(properties: Record<string, unknown> | undefined) {
  return Object.fromEntries(
    Object.entries(properties ?? {}).filter(([key]) =>
      key.startsWith("cancellation_delivery_"),
    ),
  );
}
it.each<[string, Record<string, unknown>]>([
  ["no version", { diagnostic_version: OMIT }],
  ["version 2", { diagnostic_version: 2 }],
  ["unknown end", { end: "CANARY" }],
  ["missing phase", { phase: OMIT }],
  ["raw phase", { phase: "https://CANARY.example" }],
  ["raw error outcome", { last_outcome: "TypeError: CANARY" }],
  ["negative count", { request_count: -1 }],
  ["fractional count", { request_count: 1.5 }],
  ["unbounded count", { request_count: 101 }],
  ["string count", { request_count: "2" }],
  ["string coalesced", { coalesced: "CANARY" }],
  ["accepted outcome", { outcome: "accepted" }],
  ["stale outcome", { outcome: "stale_run" }],
])("drops every delivery field for %s", (_, overrides) => {
  const properties: Record<string, unknown> = { ...SETTLED_ERROR, ...DELIVERY };
  for (const [key, value] of Object.entries(overrides)) {
    const name = key in SETTLED_ERROR ? key : `cancellation_delivery_${key}`;
    if (value === OMIT) delete properties[name];
    else properties[name] = value;
  }
  const delivered = deliver({
    event: "agent_run_cancellation_settled",
    properties,
  });
  expect(deliveryFields(delivered.properties)).toEqual({});
  expect(delivered.properties).toMatchObject({ triggerRunId: "run" });
  expect(JSON.stringify(delivered)).not.toContain("CANARY");
});
it("validates the delivery and response groups independently", () => {
  const settled = (properties: Record<string, unknown>) =>
    deliver({
      event: "agent_run_cancellation_settled",
      properties: { ...SETTLED_ERROR, ...properties },
    }).properties;
  const transport = settled({});
  expect(
    settled({
      ...DELIVERY,
      ...RECEIPT,
      cancellation_response_type: "CANARY",
      cancellation_delivery_error: "CANARY",
    }),
  ).toEqual({ ...transport, ...DELIVERY });
  expect(
    settled({ ...RECEIPT, ...DELIVERY, cancellation_delivery_phase: "CANARY" }),
  ).toEqual({ ...transport, ...RECEIPT });
  expect(
    deliveryFields(
      deliver({
        event: "agent_run_cancellation_requested",
        properties: { ...SETTLED_ERROR, ...DELIVERY },
      }).properties,
    ),
  ).toEqual({});
});
it.each([
  ["cancellation_delivery_phase", SETTLED_ERROR],
  ["$current_url", { ...SETTLED_ERROR, ...DELIVERY }],
  // Without a readable outcome, neither it nor the group bound to it is sent.
  ["outcome", { ...SETTLED_ERROR, outcome: undefined }],
])("never invokes an enumerable %s getter", (key, expected) => {
  const read = jest.fn(() => "error");
  const properties: Record<string, unknown> = { ...SETTLED_ERROR, ...DELIVERY };
  Object.defineProperty(properties, key, { get: read, enumerable: true });
  const delivered = sanitizeAgentCancellationEvent({
    event: "agent_run_cancellation_settled",
    properties,
  });
  expect(read).not.toHaveBeenCalled();
  expect(delivered.properties).toEqual(expected);
});

describe("delivery failures through the cancellation service", () => {
  const originalFetch = globalThis.fetch;
  const fetchMock = jest.fn();
  const hang = () => new Promise<Response>(() => {});
  const fail = async () => {
    throw new TypeError("CANARY network failure");
  };
  const respond = (status: number) => async () =>
    ({ ok: status < 400, status }) as Response;
  let online: jest.SpyInstance;
  beforeEach(() => {
    jest.useFakeTimers();
    globalThis.fetch = fetchMock;
    online = jest.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    online.mockRestore();
    jest.useRealTimers();
  });

  // Mirrors useChatHandlers: each caller settles its own event.
  function cancel(runId: string, action: AgentCancellationAction = "stop") {
    const settle = prepareAgentCancellationTelemetry("chat", action)(runId);
    return cancelAgentRunWithRetry("chat", runId).then(
      ({ outcome }) => settle(outcome === "canceled" ? "accepted" : outcome),
      (error: unknown) => settle("error", error),
    );
  }
  function settledEvents() {
    return capture.mock.calls
      .map(([event]) => deliver(event))
      .filter(({ event }) => event === "agent_run_cancellation_settled")
      .map(({ properties }) => properties!);
  }

  it.each<[string, () => Promise<Response>, number, string, string, number]>([
    ["first hung request", hang, 5_000, "in_flight", "none", 1],
    ["backoff after a timeout", hang, 10_500, "waiting_backoff", "timeout", 1],
    ["second hung request", hang, 11_500, "in_flight", "timeout", 2],
    ["network failure", fail, 500, "waiting_backoff", "network_error", 1],
    ["HTTP 408", respond(408), 500, "waiting_backoff", "http_408", 1],
    ["HTTP 429", respond(429), 500, "waiting_backoff", "http_429", 1],
    ["HTTP 503", respond(503), 500, "waiting_backoff", "http_5xx", 1],
  ])(
    "reports sign-out during %s",
    async (name, request, elapsed, phase, lastOutcome, count) => {
      fetchMock.mockImplementation(request);
      const done = cancel(`signout ${name}`);
      await jest.advanceTimersByTimeAsync(elapsed);
      expect(settledEvents()).toEqual([]);
      await runSignOutHandlers();
      await done;
      const events = settledEvents();
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ outcome: "error" });
      expect(deliveryFields(events[0])).toEqual({
        cancellation_delivery_diagnostic_version: 1,
        cancellation_delivery_end: "sign_out",
        cancellation_delivery_phase: phase,
        cancellation_delivery_last_outcome: lastOutcome,
        cancellation_delivery_request_count: count,
        cancellation_delivery_coalesced: false,
      });
      expect(receiptKeys(events[0])).toEqual([]);
      expect(JSON.stringify(events)).not.toContain("CANARY");
      expect(fetchMock).toHaveBeenCalledTimes(count);
      expect(jest.getTimerCount()).toBe(0);
    },
  );

  it.each([
    ["before any request", false, "none", 0],
    ["after a network failure", true, "network_error", 1],
  ])(
    "reports sign-out while offline %s",
    async (name, startsOnline, lastOutcome, count) => {
      online.mockReturnValue(startsOnline);
      fetchMock.mockImplementation(() => {
        online.mockReturnValue(false);
        return fail();
      });
      const done = cancel(`offline ${name}`);
      await jest.advanceTimersByTimeAsync(300_000);
      await runSignOutHandlers();
      await done;
      expect(deliveryFields(settledEvents()[0])).toMatchObject({
        cancellation_delivery_end: "sign_out",
        cancellation_delivery_phase: "waiting_offline",
        cancellation_delivery_last_outcome: lastOutcome,
        cancellation_delivery_request_count: count,
      });
    },
  );

  it.each<[string, boolean, () => Promise<Response>, string, string, number]>([
    ["backing off", true, fail, "waiting_backoff", "network_error", 100],
    ["a request is in flight", true, hang, "in_flight", "timeout", 61],
    ["offline", false, hang, "waiting_offline", "none", 0],
  ])(
    "reports the retry window expiring while %s",
    async (name, isOnline, request, phase, lastOutcome, count) => {
      online.mockReturnValue(isOnline);
      fetchMock.mockImplementation(request);
      const done = cancel(`expiry ${name}`);
      await jest.advanceTimersByTimeAsync(15 * 60_000 + 10_000);
      await done;
      expect(deliveryFields(settledEvents()[0])).toEqual({
        cancellation_delivery_diagnostic_version: 1,
        cancellation_delivery_end: "retry_window_expired",
        cancellation_delivery_phase: phase,
        cancellation_delivery_last_outcome: lastOutcome,
        cancellation_delivery_request_count: count,
        cancellation_delivery_coalesced: false,
      });
      // The reported count saturates; the retries themselves do not.
      if (count === 100)
        expect(fetchMock.mock.calls.length).toBeGreaterThan(100);
      else expect(fetchMock).toHaveBeenCalledTimes(count);
    },
  );

  it("marks Stop and a later Retry that shared one delivery", async () => {
    fetchMock.mockImplementation(hang);
    const stop = cancel("shared-run", "stop");
    await jest.advanceTimersByTimeAsync(10_500);
    const retry = cancel("shared-run", "retry");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await runSignOutHandlers();
    await Promise.all([stop, retry]);
    const events = settledEvents();
    expect(events.map(({ action }) => action)).toEqual(["stop", "retry"]);
    expect(new Set(events.map((e) => e.cancellationId)).size).toBe(2);
    for (const event of events)
      expect(deliveryFields(event)).toEqual({
        ...DELIVERY,
        cancellation_delivery_request_count: 1,
      });
  });

  it("adds no delivery fields once the server answers definitively", async () => {
    fetchMock
      .mockImplementationOnce(respond(503))
      .mockImplementationOnce(respond(200))
      .mockImplementationOnce(respond(503))
      .mockImplementationOnce(respond(403));
    const accepted = cancel("accepted-run");
    await jest.advanceTimersByTimeAsync(1_000);
    await accepted;
    const rejected = cancel("rejected-run");
    await jest.advanceTimersByTimeAsync(1_000);
    await rejected;
    const events = settledEvents();
    expect(events.map(({ outcome }) => outcome)).toEqual(["accepted", "error"]);
    expect(events.map(deliveryFields)).toEqual([{}, {}]);
    expect(events[1]).toMatchObject({ cancellation_response_http_status: 403 });
  });

  it("does not report a delivery failure to a replacement login", async () => {
    fetchMock.mockImplementation(hang);
    const done = cancel("replaced-login-run");
    identity.mockReturnValue("replacement-user");
    await runSignOutHandlers();
    await done;
    expect(settledEvents()).toEqual([]);
  });
});
it("cannot break cancellation when analytics throws", () => {
  capture.mockImplementation(() => {
    throw new Error("unavailable");
  });
  expect(() =>
    prepareAgentCancellationTelemetry("chat", "stop")("run")("accepted"),
  ).not.toThrow();
  identity.mockImplementation(() => {
    throw new Error("unavailable");
  });
  expect(() =>
    prepareAgentCancellationTelemetry("chat", "stop")("run")("error"),
  ).not.toThrow();
});
