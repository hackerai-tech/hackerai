import type { NextRequest } from "next/server";
import { tasks } from "@trigger.dev/sdk";
import "../../../trigger/init";
import { GET as presence } from "@/app/api/sandbox/presence/route";
import { transferableAbortController } from "node:util";
import { webcrypto } from "node:crypto";
import { makeFunctionReference } from "convex/server";
import {
  createServiceConvexClient,
  createServiceFetch,
} from "../service-client";
import {
  runWithServiceQueryRecovery,
  runWithStartupSuspensionReadRecovery,
  runWithSuspensionReadCaller,
} from "../service-query-recovery.node";
import { createAgentStopSignal } from "@/lib/chat/agent-stop-signal";
import { abortableDelay } from "@/lib/utils/abortable-delay";
import { ChatSDKError } from "@/lib/errors";
import fs from "node:fs";
import path from "node:path";
import { verifyServiceArgs } from "../service-proof";
import * as convexClient from "../convex-client";
import { BrowserSessions } from "@/lib/ai/tools/utils/browser-sessions";
import { phLogger } from "@/lib/posthog/server";
import type { ToolContext } from "@/types";

jest.mock("@trigger.dev/sdk", () => ({ tasks: { middleware: jest.fn() } }));
jest.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      status: init?.status ?? 200,
      json: async () => body,
    }),
  },
}));
jest.mock("@/lib/auth/get-user-id", () => ({
  getUserID: jest.fn().mockResolvedValue("owner"),
  getUserIDAndPro: jest.fn().mockResolvedValue({
    userId: "owner",
    organizationId: "fixture-org",
    subscription: "pro",
  }),
}));
jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("../convex-client", () => {
  const actual = jest.requireActual("../convex-client");
  return { ...actual, getConvexClient: jest.fn(actual.getConvexClient) };
});
jest.mock("@/lib/cloud-recovery/service", () => ({
  recoveryView: jest.fn().mockResolvedValue({ status: "none" }),
  confirmRecovery: jest.fn(),
  reopenRecovery: jest.fn(),
}));
jest.mock("@/lib/cloud-recovery/store", () => ({ failConsent: jest.fn() }));
jest.mock("@/lib/ai/browser-handoff/server", () => ({
  BrowserPreviewUnavailable: class extends Error {},
  connectBrowserSandbox: jest.fn().mockResolvedValue({}),
  isBrowserControlBlocked: () => false,
  getActiveBrowserSessionName: jest.fn().mockResolvedValue("default"),
  captureBrowserFrame: jest.fn().mockResolvedValue({ image: "fixture-frame" }),
}));
jest.mock("@/lib/centrifugo/jwt", () => ({
  generateCentrifugoToken: jest.fn().mockResolvedValue("synthetic"),
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { warn: jest.fn(), error: jest.fn(), event: jest.fn() },
}));
// Rollout-off paths, which never read history, are covered by the route/tool suites.
jest.mock("@/lib/findings/hunt-policy", () => ({
  isFindingHuntsEnabled: async () => true,
}));
jest.mock("@/lib/findings/retest-policy", () => ({
  isFindingRetestsEnabled: async () => true,
}));
// The retest reminder experiment reads flags, not history.
jest.mock("@/lib/schedules/access", () => ({
  ...jest.requireActual("@/lib/schedules/access"),
  getRetestReminderArm: async () => null,
}));
// Report creation's model-based dedupe is unused by history reads.
jest.mock("@/lib/findings/semantic-dedupe", () => ({
  createFindingWithDedupe: jest.fn(),
}));
jest.mock("@/lib/centrifugo/presence-traffic", () => ({
  trackPresenceTraffic: jest.fn(() => () => {}),
}));
jest.mock("centrifuge", () => ({
  Centrifuge: jest.fn(() => ({ connect: jest.fn(), disconnect: jest.fn() })),
}));
jest.mock("convex/browser", () =>
  jest.requireActual("../../../node_modules/convex/dist/cjs/browser/index.js"),
);
const { Response: FetchResponse } = jest.requireActual(
  "next/dist/compiled/@edge-runtime/primitives/fetch",
);
Object.defineProperty(globalThis, "Response", {
  value: FetchResponse,
  configurable: true,
});
const nativeAbort = transferableAbortController();
Object.defineProperty(globalThis, "AbortController", {
  value: nativeAbort.constructor,
  configurable: true,
});
Object.defineProperty(globalThis, "AbortSignal", {
  value: nativeAbort.signal.constructor,
  configurable: true,
});
Object.defineProperty(globalThis, "crypto", {
  value: webcrypto,
  configurable: true,
});
const deployment = "https://fixture.convex.cloud";
const secret = "synthetic-read-recovery-credential";
const reference = makeFunctionReference<"query">(
  "localSandbox:listConnectionsForBackend",
);
const originalFetch = globalThis.fetch;
const reset = () =>
  new TypeError("fetch failed", {
    cause: Object.assign(new Error("read reset"), { code: "ECONNRESET" }),
  });
const success = () =>
  new Response(
    JSON.stringify({
      status: "success",
      value: [{ connectionId: "owned", online: false }],
      logLines: [],
    }),
  );
jest.mock("@/lib/utils/abortable-delay", () => ({ abortableDelay: jest.fn() }));
const { abortableDelay: realDelay } = jest.requireActual<
  typeof import("@/lib/utils/abortable-delay")
>("@/lib/utils/abortable-delay");

// Fire the stop once the real backoff has installed its abort listener.
function cancelDuringBackoff(cancel: () => void) {
  jest.mocked(abortableDelay).mockImplementationOnce((ms, signal) => {
    const waiting = realDelay(ms, signal);
    cancel();
    return waiting;
  });
}

// Only expire the retry once its body reader is listening for cancellation.
function stalledBodyAtDeadline() {
  const deadline = new AbortController();
  const timeout = jest
    .spyOn(AbortSignal, "timeout")
    .mockReturnValueOnce(deadline.signal);
  const response = (signal: AbortSignal) => {
    const stalled = new Response("incomplete");
    jest.spyOn(stalled, "text").mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
          deadline.abort(new DOMException("Timeout", "TimeoutError"));
        }),
    );
    return stalled;
  };
  return {
    response,
    expectExpired() {
      expect(deadline.signal.aborted).toBe(true);
      expect(timeout).toHaveBeenNthCalledWith(1, 1_500);
    },
  };
}

const registeredMiddleware = (tasks.middleware as jest.Mock).mock.calls[0]?.[1];
let warn: jest.SpyInstance;
let info: jest.SpyInstance;
beforeEach(() => {
  // Keep real timers and separate millisecond timestamps for fresh proofs.
  // The backoff timing cases opt into the full interval.
  jest
    .mocked(abortableDelay)
    .mockReset()
    .mockImplementation((ms, signal) => realDelay(ms === 100 ? 5 : ms, signal));
  jest.spyOn(console, "error").mockImplementation(() => {});
  warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  info = jest.spyOn(console, "info").mockImplementation(() => {});
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  jest.restoreAllMocks();
});

it("counts an SDK-retried browser state query as one logical successful read", async () => {
  let stateAttempts = 0;
  globalThis.fetch = jest.fn(async (_url, init) => {
    const { path } = JSON.parse(String(init?.body));
    let value: unknown = null;
    if (path === "browserHandoffs:registerForBackend") value = true;
    if (path === "browserHandoffs:getForBackend") {
      if (++stateAttempts === 1) throw reset();
      value = { state: "agent", runActive: true };
    }
    return new Response(
      JSON.stringify({ status: "success", value, logLines: [] }),
    );
  });
  const client = createServiceConvexClient(deployment);
  jest
    .mocked(convexClient.getConvexClient)
    .mockReturnValueOnce(client)
    .mockReturnValueOnce(client)
    .mockReturnValueOnce(client);
  const sessions = new BrowserSessions({
    userId: "owner",
    chatId: "chat",
    runId: "run_fixture",
    agentId: "parent",
    serviceKey: secret,
  });
  await runWithServiceQueryRecovery(async () => {
    await sessions.prepare({
      sandboxId: "fixture",
      commands: { run: async () => ({ exitCode: 0, stdout: "/usr/bin" }) },
    } as any);
    await expect(sessions.waitForAgentControl()).resolves.toBe(false);
    await sessions.cleanup();
  });
  expect(stateAttempts).toBe(2);
  const summaries = info.mock.calls
    .map(([line]) => JSON.parse(String(line)))
    .filter((entry) => entry.event === "browser_handoff_read_summary");
  expect(summaries).toHaveLength(1);
  expect(summaries[0]).toMatchObject({
    state_read_calls: 1,
    state_read_succeeded: 1,
    state_read_rejected: 0,
    state_read_pending: 0,
  });
});

it("recovers an actual SDK read after a reset, retaining scoped proofs and its result", async () => {
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = jest.fn(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)).args[0]);
    if (bodies.length === 1) throw reset();
    return success();
  });
  const client = createServiceConvexClient(deployment);
  await expect(
    runWithServiceQueryRecovery(() =>
      client.query(reference, { serviceKey: secret, userId: "owner" }),
    ),
  ).resolves.toEqual([{ connectionId: "owned", online: false }]);
  expect(bodies).toHaveLength(2);
  for (const body of bodies) {
    expect(
      await verifyServiceArgs(
        {
          deployment,
          name: "localSandbox:listConnectionsForBackend",
          type: "query",
        },
        body,
        secret,
      ),
    ).toBe(true);
    expect(JSON.stringify(body)).not.toContain(secret);
  }
  expect(
    JSON.stringify([...warn.mock.calls, ...info.mock.calls]),
  ).not.toContain(secret);
});

it("excludes a recovered status query from first-send socket controls", async () => {
  const transport = jest
    .fn()
    .mockRejectedValueOnce(reset())
    .mockImplementation(success);
  const send = createServiceFetch(
    deployment,
    transport,
    "00000000-0000-4000-8000-000000000001",
    new AbortController().signal,
  );
  const response = await runWithServiceQueryRecovery(() =>
    send(deployment + "/api/query", {
      method: "POST",
      body: JSON.stringify({
        path: "chats:getChatStatusForBackend",
        format: "convex_encoded_json",
        args: [{ serviceKey: secret, id: "fixture" }],
      }),
    }),
  );
  expect(await response.json()).toEqual(await success().json());
  expect(transport).toHaveBeenCalledTimes(2);
  expect(info.mock.calls.map(([line]) => JSON.parse(line).event)).toStrictEqual(
    ["convex_service_query_recovery", "convex_service_query_recovery"],
  );
});

// Exact pre-response request timeout admitted only for the signed goal read.
const timedOut = () =>
  new TypeError("fetch failed", {
    cause: Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" }),
  });
const goalReference = makeFunctionReference<"query">(
  "agentGoals:getForBackend",
);

it.each([
  ["a reset", reset],
  ["a pre-response request timeout", timedOut],
])(
  "recovers a signed goal read after %s, preserving owner and chat arguments",
  async (_label, failure) => {
    const goal = { chatId: "owned-chat", status: "active", generation: 1 };
    const bodies: Record<string, unknown>[] = [];
    globalThis.fetch = jest.fn(async (_url, init) => {
      bodies.push(JSON.parse(String(init?.body)).args[0]);
      if (bodies.length === 1) throw failure();
      return new Response(
        JSON.stringify({ status: "success", value: goal, logLines: [] }),
      );
    });
    const client = createServiceConvexClient(deployment);
    await expect(
      runWithServiceQueryRecovery(() =>
        client.query(goalReference, {
          serviceKey: secret,
          userId: "owner",
          chatId: "owned-chat",
        }),
      ),
    ).resolves.toEqual(goal);
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body).toMatchObject({ userId: "owner", chatId: "owned-chat" });
      expect(
        await verifyServiceArgs(
          { deployment, name: "agentGoals:getForBackend", type: "query" },
          body,
          secret,
        ),
      ).toBe(true);
    }
    expect(
      jsonEvents()
        .filter((entry) => entry.event === "convex_service_query_recovery")
        .map((entry) => entry.outcome),
    ).toEqual(["scheduled", "response_received"]);
    expect(
      JSON.stringify([...warn.mock.calls, ...info.mock.calls]),
    ).not.toContain(secret);
  },
);

const terminatedBody = () => {
  const response = new Response('{"status":"success","value":');
  jest.spyOn(response, "text").mockRejectedValue(
    new TypeError("terminated", {
      cause: Object.assign(new Error("read reset"), { code: "ECONNRESET" }),
    }),
  );
  return response;
};

const jsonEvents = (): Record<string, unknown>[] =>
  [...warn.mock.calls, ...info.mock.calls].flatMap(([line]) => {
    try {
      const parsed = JSON.parse(String(line));
      return parsed && typeof parsed === "object" ? [parsed] : [];
    } catch {
      return [];
    }
  });

const loadChatReader = async () => {
  const priorKey = process.env.CONVEX_SERVICE_ROLE_KEY;
  try {
    process.env.CONVEX_SERVICE_ROLE_KEY = secret;
    return (await import("../actions")).getChatById;
  } finally {
    if (priorKey === undefined) delete process.env.CONVEX_SERVICE_ROLE_KEY;
    else process.env.CONVEX_SERVICE_ROLE_KEY = priorKey;
  }
};

it("recovers a terminated chat body through the real helper and native SDK", async () => {
  const getChatById = await loadChatReader();
  const id = "00000000-0000-4000-8000-000000000001";
  const bodies: Record<string, unknown>[] = [];
  const chat = { id, user_id: "owner", title: "owned", update_time: 1 };
  globalThis.fetch = jest.fn(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)).args[0]);
    if (bodies.length === 1) return terminatedBody();
    return new Response(
      JSON.stringify({ status: "success", value: chat, logLines: [] }),
    );
  });
  jest
    .mocked(convexClient.getConvexClient)
    .mockReturnValueOnce(createServiceConvexClient(deployment));
  await expect(
    runWithServiceQueryRecovery(() => getChatById({ id })),
  ).resolves.toEqual(chat);
  expect(bodies).toHaveLength(2);
  for (const body of bodies) {
    expect(body.id).toBe(id);
    expect(
      await verifyServiceArgs(
        { deployment, name: "chats:getChatById", type: "query" },
        body,
        secret,
      ),
    ).toBe(true);
  }
  expect(
    JSON.stringify([...warn.mock.calls, ...info.mock.calls]),
  ).not.toContain(secret);
});

it("caps terminated chat reads at two shared extra attempts across helper calls", async () => {
  const getChatById = await loadChatReader();
  globalThis.fetch = jest.fn(async () => terminatedBody());
  const client = createServiceConvexClient(deployment);
  for (let index = 0; index < 4; index++)
    jest.mocked(convexClient.getConvexClient).mockReturnValueOnce(client);
  const results = await runWithServiceQueryRecovery(() =>
    Promise.allSettled(
      Array.from({ length: 4 }, (_, index) =>
        runWithServiceQueryRecovery(() => getChatById({ id: String(index) })),
      ),
    ),
  );
  expect(results.every((result) => result.status === "rejected")).toBe(true);
  expect(globalThis.fetch).toHaveBeenCalledTimes(6);
  const events = jsonEvents();
  expect(
    events.filter(
      (entry) =>
        entry.event === "convex_service_query_recovery" &&
        entry.outcome === "scheduled",
    ),
  ).toHaveLength(2);
  expect(
    events.filter((entry) => entry.event === "chat_fetch_retry_scheduled"),
  ).toEqual([]);
});

it("keeps the helper's terminated-body retries for a chat read outside any scope", async () => {
  const getChatById = await loadChatReader();
  const id = "00000000-0000-4000-8000-000000000002";
  const chat = { id, user_id: "owner", title: "owned", update_time: 1 };
  let calls = 0;
  globalThis.fetch = jest.fn(async () =>
    ++calls <= 2
      ? terminatedBody()
      : new Response(
          JSON.stringify({ status: "success", value: chat, logLines: [] }),
        ),
  );
  await expect(getChatById({ id })).resolves.toEqual(chat);
  expect(globalThis.fetch).toHaveBeenCalledTimes(3);
  const events = jsonEvents();
  expect(
    events
      .filter((entry) => entry.event === "chat_fetch_retry_scheduled")
      .map((entry) => entry.retry_reason),
  ).toEqual(["network_response_terminated", "network_response_terminated"]);
  expect(
    events.filter((entry) => entry.event === "convex_service_query_recovery"),
  ).toEqual([]);
});

it("reserves only two retries across concurrent reads and nested scopes", async () => {
  globalThis.fetch = jest.fn(async () => {
    throw reset();
  });
  const client = createServiceConvexClient(deployment);
  const results = await runWithServiceQueryRecovery(() =>
    Promise.allSettled(
      Array.from({ length: 5 }, (_, index) =>
        runWithServiceQueryRecovery(() =>
          client.query(
            [
              reference,
              makeFunctionReference<"query">("agentGoals:getForBackend"),
              makeFunctionReference<"query">("chats:getChatById"),
            ][index % 3],
            { serviceKey: secret },
          ),
        ),
      ),
    ),
  );
  expect(results.every((r) => r.status === "rejected")).toBe(true);
  expect(globalThis.fetch).toHaveBeenCalledTimes(7);
});

it("limits each RPC to one retry even when the run has another credit", async () => {
  const failure = reset();
  globalThis.fetch = jest.fn(async () => {
    throw failure;
  });
  const client = createServiceConvexClient(deployment);
  await expect(
    runWithServiceQueryRecovery(() =>
      client.query(reference, { serviceKey: secret }),
    ),
  ).rejects.toBe(failure);
  expect(globalThis.fetch).toHaveBeenCalledTimes(2);
});

it.each(
  ["mutation", "action", "query_at_ts"].flatMap((endpoint) =>
    [
      "localSandbox:listConnectionsForBackend",
      "agentGoals:getForBackend",
      "chats:getChatById",
      "findingHunts:getHistoryForBackend",
      "findingAgentRetests:getHistoryForBackend",
    ].map((name) => [endpoint, name]),
  ),
)(
  "never replays %s, even with eligible function %s",
  async (endpoint, name) => {
    const failure = reset();
    const transport = jest.fn(async () => {
      throw failure;
    });
    const fetch = createServiceFetch(deployment, transport);
    await expect(
      runWithServiceQueryRecovery(() =>
        fetch(`${deployment}/api/${endpoint}`, {
          method: "POST",
          body: JSON.stringify({
            path: name,
            format: "convex_encoded_json",
            args: [{}],
          }),
        }),
      ),
    ).rejects.toBe(failure);
    expect(transport).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ["fixture:other", reset()],
  [
    "localSandbox:listConnectionsForBackend",
    Object.assign(new Error("fetch failed"), { code: "ECONNRESET" }),
  ],
  [
    "localSandbox:listConnectionsForBackend",
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
    }),
  ],
])(
  "preserves non-eligible failures without a retry (%s)",
  async (name, failure) => {
    globalThis.fetch = jest.fn(async () => {
      throw failure;
    });
    const client = createServiceConvexClient(deployment);
    await expect(
      runWithServiceQueryRecovery(() =>
        client.query(makeFunctionReference<"query">(name as string), {
          serviceKey: secret,
        }),
      ),
    ).rejects.toBe(failure);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  },
);

it("does not retry application/access rejections or HTTP failures", async () => {
  globalThis.fetch = jest.fn(
    async () =>
      new Response(
        JSON.stringify({
          status: "error",
          errorMessage: "Access denied",
          logLines: [],
        }),
      ),
  );
  const client = createServiceConvexClient(deployment);
  await expect(
    runWithServiceQueryRecovery(() =>
      client.query(reference, { serviceKey: secret }),
    ),
  ).rejects.toThrow("Access denied");
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  (globalThis.fetch as jest.Mock).mockImplementation(
    async () => new Response("Service unavailable", { status: 503 }),
  );
  await expect(
    runWithServiceQueryRecovery(() =>
      client.query(reference, { serviceKey: secret }),
    ),
  ).rejects.toThrow("Service unavailable");
  expect(globalThis.fetch).toHaveBeenCalledTimes(2);
});

it("does not retry outside an owning request/run scope", async () => {
  globalThis.fetch = jest.fn(async () => {
    throw reset();
  });
  const client = createServiceConvexClient(deployment);
  await expect(client.query(reference, { serviceKey: secret })).rejects.toThrow(
    "fetch failed",
  );
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
});

const historyQueries = [
  "findingHunts:getHistoryForBackend",
  "findingAgentRetests:getHistoryForBackend",
];
const historyArgs = {
  serviceKey: secret,
  userId: "owner",
  findingId: "finding-fixture",
};
const throwing = (error: Error) => async () => {
  throw error;
};
const backendError = (errorMessage: string) => async () =>
  new Response(JSON.stringify({ status: "error", errorMessage, logLines: [] }));

it.each(
  historyQueries.flatMap((name) =>
    (
      [
        ["HTTP 401", async () => new Response("Unauthorized", { status: 401 })],
        ["HTTP 403", async () => new Response("Forbidden", { status: 403 })],
        ["HTTP 429", async () => new Response("Too many", { status: 429 })],
        ["HTTP 500", async () => new Response("Server error", { status: 500 })],
        ["an access rejection", backendError("Access denied")],
        ["a suspension rejection", backendError("Account suspended")],
        ["a deletion rejection", backendError("User deleted")],
        [
          "ETIMEDOUT",
          throwing(
            new TypeError("fetch failed", {
              cause: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }),
            }),
          ),
        ],
        ["an unrelated TypeError", throwing(new TypeError("Invalid input"))],
      ] as const
    ).map(([label, respond]) => [name, label, respond] as const),
  ),
)("sends %s once after %s", async (name, _label, respond) => {
  globalThis.fetch = jest.fn(respond);
  const client = createServiceConvexClient(deployment);
  await expect(
    runWithServiceQueryRecovery(() =>
      client.query(makeFunctionReference<"query">(name), historyArgs),
    ),
  ).rejects.toThrow();
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
});

it.each(historyQueries)(
  "does not retry %s outside an owning request/run scope",
  async (name) => {
    globalThis.fetch = jest.fn(throwing(reset()));
    const client = createServiceConvexClient(deployment);
    await expect(
      client.query(makeFunctionReference<"query">(name), historyArgs),
    ).rejects.toThrow("fetch failed");
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  },
);

const withTimeoutCause = (code: string) =>
  Object.assign(new Error("timeout"), { code });
it.each([
  ["chats:getChatById", "request", timedOut()],
  ["userSuspensions:getActiveByUser", "request", timedOut()],
  ["agentGoals:getForBackend", "HTTP 200 body", timedOut()],
  [
    "agentGoals:getForBackend",
    "HTTP 200 body",
    new TypeError("terminated", { cause: withTimeoutCause("ETIMEDOUT") }),
  ],
  [
    "agentGoals:getForBackend",
    "request",
    new TypeError("terminated", { cause: withTimeoutCause("ETIMEDOUT") }),
  ],
  [
    "agentGoals:getForBackend",
    "request",
    new Error("fetch failed", { cause: withTimeoutCause("ETIMEDOUT") }),
  ],
  [
    "agentGoals:getForBackend",
    "request",
    Object.assign(new TypeError("fetch failed"), { code: "ETIMEDOUT" }),
  ],
  [
    "agentGoals:getForBackend",
    "request",
    new TypeError("fetch failed", {
      cause: withTimeoutCause("UND_ERR_CONNECT_TIMEOUT"),
    }),
  ],
  [
    "agentGoals:getForBackend",
    "request",
    new DOMException("The operation timed out.", "TimeoutError"),
  ],
] as const)(
  "sends %s once after an ineligible %s timeout (%p)",
  async (name, stage, failure) => {
    globalThis.fetch = jest.fn(async () => {
      if (stage === "request") throw failure;
      const partial = new Response('{"status":"success","value":');
      jest.spyOn(partial, "text").mockRejectedValue(failure);
      return partial;
    });
    const client = createServiceConvexClient(deployment);
    await expect(
      runWithServiceQueryRecovery(() =>
        client.query(makeFunctionReference<"query">(name), {
          serviceKey: secret,
          userId: "owner",
          chatId: "owned-chat",
        }),
      ),
    ).rejects.toBe(failure);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  },
);

it.each(["mutation", "action", "query_at_ts"])(
  "never replays a goal %s after a request timeout",
  async (endpoint) => {
    const failure = timedOut();
    const transport = jest.fn(throwing(failure));
    const fetch = createServiceFetch(deployment, transport);
    await expect(
      runWithServiceQueryRecovery(() =>
        fetch(`${deployment}/api/${endpoint}`, {
          method: "POST",
          body: JSON.stringify({
            path: "agentGoals:getForBackend",
            format: "convex_encoded_json",
            args: [{}],
          }),
        }),
      ),
    ).rejects.toBe(failure);
    expect(transport).toHaveBeenCalledTimes(1);
  },
);

it("shares two extra reads between goal timeouts and other resets across nested scopes", async () => {
  globalThis.fetch = jest.fn(async (_url, init) => {
    const { path } = JSON.parse(String(init?.body));
    throw path === "agentGoals:getForBackend" ? timedOut() : reset();
  });
  const client = createServiceConvexClient(deployment);
  // Three goal timeouts and one reset: without goal admission only the reset
  // could recover (5 sends); a per-goal allowance would exceed 6.
  const reads = [
    ...["chat-a", "chat-b", "chat-c"].map(
      (chatId) => [goalReference, chatId] as const,
    ),
    [reference, "none"] as const,
  ];
  const results = await runWithServiceQueryRecovery(() =>
    Promise.allSettled(
      reads.map(([query, chatId]) =>
        runWithServiceQueryRecovery(() =>
          client.query(query, { serviceKey: secret, userId: "owner", chatId }),
        ),
      ),
    ),
  );
  expect(globalThis.fetch).toHaveBeenCalledTimes(6);
  const sends: Record<string, number> = {};
  for (const [, init] of (globalThis.fetch as jest.Mock).mock.calls) {
    const { path, args } = JSON.parse(String(init.body));
    const key = `${path}:${args[0].chatId}`;
    sends[key] = (sends[key] ?? 0) + 1;
  }
  expect(Object.keys(sends)).toHaveLength(4);
  expect(Math.max(...Object.values(sends))).toBe(2);
  // Each read still rejects with its own transport failure, not a substitute.
  expect(
    results.map((result) =>
      result.status === "rejected"
        ? [result.reason?.message, result.reason?.cause?.code]
        : result.status,
    ),
  ).toEqual([
    ["fetch failed", "ETIMEDOUT"],
    ["fetch failed", "ETIMEDOUT"],
    ["fetch failed", "ETIMEDOUT"],
    ["fetch failed", "ECONNRESET"],
  ]);
  expect(
    jsonEvents().filter(
      (entry) =>
        entry.event === "convex_service_query_recovery" &&
        entry.outcome === "scheduled",
    ),
  ).toHaveLength(2);
});

it("honors cancellation during backoff before issuing another request", async () => {
  const abort = new AbortController();
  globalThis.fetch = jest.fn(async () => {
    cancelDuringBackoff(() => abort.abort());
    throw reset();
  });
  const client = createServiceConvexClient(deployment);
  await expect(
    runWithServiceQueryRecovery(
      () => client.query(reference, { serviceKey: secret }),
      abort.signal,
    ),
  ).rejects.toThrow();
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
});

it("does not recover a detached read after its scope has ended", async () => {
  let reject!: (error: unknown) => void;
  let entered!: () => void;
  const dispatched = new Promise<void>((resolve) => {
    entered = resolve;
  });
  globalThis.fetch = jest.fn(
    () =>
      new Promise<Response>((_resolve, fail) => {
        reject = fail;
        entered();
      }),
  );
  const client = createServiceConvexClient(deployment);
  let pending!: Promise<unknown>;
  await runWithServiceQueryRecovery(async () => {
    pending = client.query(reference, { serviceKey: secret });
    await dispatched;
  });
  reject(reset());
  await expect(pending).rejects.toThrow("fetch failed");
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
});

it("recovers a complete-body read reset without returning partial bytes", async () => {
  const partial = new Response('{"status":"success","value":');
  jest.spyOn(partial, "text").mockRejectedValue(
    new TypeError("terminated", {
      cause: Object.assign(new Error("socket closed"), {
        code: "UND_ERR_SOCKET",
      }),
    }),
  );
  globalThis.fetch = jest
    .fn()
    .mockResolvedValueOnce(partial)
    .mockResolvedValueOnce(success());
  const client = createServiceConvexClient(deployment);
  await expect(
    runWithServiceQueryRecovery(() =>
      client.query(reference, { serviceKey: secret }),
    ),
  ).resolves.toEqual([{ connectionId: "owned", online: false }]);
  expect(globalThis.fetch).toHaveBeenCalledTimes(2);
});

it("re-signs unsigned arguments when the first proof has expired", async () => {
  let now = 1_800_000_000_000;
  jest.spyOn(Date, "now").mockImplementation(() => now);
  const bodies: Record<string, unknown>[] = [];
  globalThis.fetch = jest.fn(async (_url, init) => {
    bodies.push(JSON.parse(String(init?.body)).args[0]);
    if (bodies.length === 1) {
      now += 61_000;
      throw reset();
    }
    return success();
  });
  const client = createServiceConvexClient(deployment);
  await runWithServiceQueryRecovery(() =>
    client.query(reference, { serviceKey: secret }),
  );
  const scope = {
    deployment,
    name: "localSandbox:listConnectionsForBackend",
    type: "query" as const,
  };
  expect(await verifyServiceArgs(scope, bodies[0], secret, now)).toBe(false);
  expect(await verifyServiceArgs(scope, bodies[1], secret, now)).toBe(true);
});

it("aborts a stalled retry body within its bounded deadline", async () => {
  const deadline = stalledBodyAtDeadline();
  globalThis.fetch = jest.fn(async (_url, init) => {
    if ((globalThis.fetch as jest.Mock).mock.calls.length === 1) throw reset();
    return deadline.response(init!.signal!);
  });
  const client = createServiceConvexClient(deployment);
  await expect(
    runWithServiceQueryRecovery(() =>
      client.query(reference, { serviceKey: secret }),
    ),
  ).rejects.toThrow();
  deadline.expectExpired();
  expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  expect(
    info.mock.calls.map(([line]) => JSON.parse(String(line))).at(-1),
  ).toMatchObject({ outcome: "canceled_or_deadline" });
});

it("honors a local reader's cancellation during recovery, not only the run signal", async () => {
  const local = new AbortController();
  globalThis.fetch = jest.fn(async () => {
    cancelDuringBackoff(() => local.abort());
    throw reset();
  });
  const client = createServiceConvexClient(deployment, {
    signal: local.signal,
  });
  await expect(
    runWithServiceQueryRecovery(() =>
      client.query(reference, { serviceKey: secret }),
    ),
  ).rejects.toThrow();
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
});

it("keeps separate concurrent HTTP/run budgets independent", async () => {
  globalThis.fetch = jest.fn(async () => {
    throw reset();
  });
  const client = createServiceConvexClient(deployment);
  await Promise.all(
    Array.from({ length: 2 }, () =>
      runWithServiceQueryRecovery(() =>
        Promise.allSettled(
          Array.from({ length: 3 }, () =>
            client.query(reference, { serviceKey: secret }),
          ),
        ),
      ),
    ),
  );
  expect(globalThis.fetch).toHaveBeenCalledTimes(10);
});

it("does not let diagnostic failure undo a recovered read", async () => {
  warn.mockImplementation(() => {
    throw new Error("logger offline");
  });
  info.mockImplementation(() => {
    throw new Error("logger offline");
  });
  globalThis.fetch = jest
    .fn()
    .mockRejectedValueOnce(reset())
    .mockResolvedValueOnce(success());
  const client = createServiceConvexClient(deployment);
  await expect(
    runWithServiceQueryRecovery(() =>
      client.query(reference, { serviceKey: secret }),
    ),
  ).resolves.toEqual([{ connectionId: "owned", online: false }]);
  expect(globalThis.fetch).toHaveBeenCalledTimes(2);
});

it.each(["agent-long", "hackerai-subagent"])(
  "wires the %s middleware to the same SDK recovery path",
  async (task) => {
    const middleware = registeredMiddleware;
    globalThis.fetch = jest
      .fn()
      .mockRejectedValueOnce(reset())
      .mockResolvedValueOnce(success());
    const client = createServiceConvexClient(deployment);
    let result;
    await middleware({
      task,
      signal: new AbortController().signal,
      next: async () => {
        result = await client.query(reference, { serviceKey: secret });
      },
    });
    expect(result).toEqual([{ connectionId: "owned", online: false }]);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  },
);

it("does not silently enable recovery in unrelated Trigger tasks", async () => {
  const middleware = registeredMiddleware;
  globalThis.fetch = jest.fn(async () => {
    throw reset();
  });
  const client = createServiceConvexClient(deployment);
  await expect(
    middleware({
      task: "pm-user-research",
      signal: new AbortController().signal,
      next: () => client.query(reference, { serviceKey: secret }),
    }),
  ).rejects.toThrow("fetch failed");
  expect(globalThis.fetch).toHaveBeenCalledTimes(1);
});

it("recovers the actual presence route's connection read and returns its result", async () => {
  const saved = {
    url: process.env.NEXT_PUBLIC_CONVEX_URL,
    key: process.env.CONVEX_SERVICE_ROLE_KEY,
    ws: process.env.CENTRIFUGO_WS_URL,
  };
  process.env.NEXT_PUBLIC_CONVEX_URL = deployment;
  process.env.CONVEX_SERVICE_ROLE_KEY = secret;
  process.env.CENTRIFUGO_WS_URL = "wss://fixture.invalid";
  globalThis.fetch = jest
    .fn()
    .mockRejectedValueOnce(reset())
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({ status: "success", value: [], logLines: [] }),
      ),
    );
  try {
    const result = await presence({
      signal: new AbortController().signal,
    } as NextRequest);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ connections: [], onlineCount: 0 });
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  } finally {
    for (const [name, value] of Object.entries({
      NEXT_PUBLIC_CONVEX_URL: saved.url,
      CONVEX_SERVICE_ROLE_KEY: saved.key,
      CENTRIFUGO_WS_URL: saved.ws,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

const rpcValue = (value: unknown) =>
  new Response(JSON.stringify({ status: "success", value, logLines: [] }));
const historyFinding = {
  finding_id: "finding-fixture",
  chat_id: "chat-fixture",
  chat_title: "Fixture chat",
  updated_at: 1,
};
const huntView = {
  hunt_id: "hunt-fixture",
  chat_id: "chat-fixture",
  assistant_message_id: "message-fixture",
  status: "finished",
  started_at: 1,
  summary: "Fixture summary",
  candidates: [{ surface: "GET /fixture", outcome: "inconclusive" }],
};
const retestView = {
  retest_id: "retest-fixture",
  chat_id: "chat-fixture",
  assistant_message_id: "message-fixture",
  status: "finished",
  outcome: "inconclusive",
  summary: "Fixture summary",
  limitations: ["Fixture limitation"],
  started_at: 1,
};

describe("read-only GET requests that own recovery", () => {
  let viewerGet: typeof import("@/app/api/agent/browser/[sessionId]/route").GET;
  let recoveryGet: typeof import("@/app/api/sandbox/recovery/route").GET;
  let huntsGet: typeof import("@/app/api/finding-hunts/route").GET;
  let retestsGet: typeof import("@/app/api/finding-retests/route").GET;
  let restoreClientUrl: string;
  const savedEnv = {
    url: process.env.NEXT_PUBLIC_CONVEX_URL,
    key: process.env.CONVEX_SERVICE_ROLE_KEY,
    vercel: process.env.VERCEL_ENV,
    environment: process.env.HACKERAI_ENVIRONMENT,
  };
  const sessionId = "a".repeat(32);
  type Reader = {
    name: string;
    functionName: string;
    path: string;
    args: Record<string, unknown>;
    omitted?: string[];
    value: unknown;
    expected: Record<string, unknown>;
    privateRevalidate?: true;
    failureStatus: number;
    deniedValue: unknown;
    deniedStatus: number;
    call: (request: NextRequest) => Promise<Response>;
  };
  const readers: Reader[] = [
    {
      name: "browser viewer",
      functionName: "browserHandoffs:getForBackend",
      path: `/api/agent/browser/${sessionId}`,
      args: { userId: "owner", sessionId },
      value: { sessionId, state: "agent" },
      expected: { state: "agent", frame: { image: "fixture-frame" } },
      failureStatus: 503,
      deniedValue: null,
      deniedStatus: 404,
      call: (request: NextRequest) =>
        viewerGet(request, { params: Promise.resolve({ sessionId }) }),
    },
    {
      name: "recovery status",
      functionName: "userSuspensions:getActiveByUser",
      path: "/api/sandbox/recovery",
      args: { userId: "owner" },
      value: null,
      expected: { status: "none" },
      failureStatus: 409,
      deniedValue: {
        category: "policy",
        source: "manual",
        source_id: "fixture",
      },
      deniedStatus: 403,
      call: (request: NextRequest) => recoveryGet(request),
    },
    // History routes keep the backend's default bound and no chat restriction.
    {
      name: "finding hunt history",
      functionName: "findingHunts:getHistoryForBackend",
      path: "/api/finding-hunts?findingId=finding-fixture",
      args: { userId: "owner", findingId: "finding-fixture" },
      omitted: ["chatId", "limit", "signal"],
      value: { available: true, finding: historyFinding, hunts: [huntView] },
      expected: {
        enabled: true,
        chat_title: "Fixture chat",
        hunts: [huntView],
      },
      privateRevalidate: true,
      failureStatus: 503,
      deniedValue: { available: false },
      deniedStatus: 404,
      call: (request: NextRequest) => huntsGet(request),
    },
    {
      name: "finding retest history",
      functionName: "findingAgentRetests:getHistoryForBackend",
      path: "/api/finding-retests?findingId=finding-fixture",
      args: { userId: "owner", findingId: "finding-fixture" },
      omitted: ["chatId", "limit", "signal"],
      value: {
        available: true,
        finding: historyFinding,
        retests: [retestView],
      },
      expected: {
        enabled: true,
        chat_title: "Fixture chat",
        retests: [retestView],
      },
      privateRevalidate: true,
      failureStatus: 503,
      deniedValue: { available: false },
      deniedStatus: 404,
      call: (request: NextRequest) => retestsGet(request),
    },
  ];
  beforeAll(async () => {
    const { getConvexUrl } = await import("../convex-client");
    restoreClientUrl = getConvexUrl();
    process.env.NEXT_PUBLIC_CONVEX_URL = deployment;
    process.env.CONVEX_SERVICE_ROLE_KEY = secret;
    process.env.VERCEL_ENV = "preview";
    process.env.HACKERAI_ENVIRONMENT = "preview";
    viewerGet = (await import("@/app/api/agent/browser/[sessionId]/route")).GET;
    recoveryGet = (await import("@/app/api/sandbox/recovery/route")).GET;
    huntsGet = (await import("@/app/api/finding-hunts/route")).GET;
    retestsGet = (await import("@/app/api/finding-retests/route")).GET;
  });
  afterAll(async () => {
    const { setConvexUrl } = await import("../convex-client");
    setConvexUrl(restoreClientUrl);
    for (const [name, value] of Object.entries({
      NEXT_PUBLIC_CONVEX_URL: savedEnv.url,
      CONVEX_SERVICE_ROLE_KEY: savedEnv.key,
      VERCEL_ENV: savedEnv.vercel,
      HACKERAI_ENVIRONMENT: savedEnv.environment,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  const response = (value: unknown) =>
    new Response(JSON.stringify({ status: "success", value, logLines: [] }));
  async function call(
    reader: (typeof readers)[number],
    signal = new AbortController().signal,
  ) {
    // Give each request a client bound to that test's transport, as a fresh worker would.
    const { setConvexUrl } = await import("../convex-client");
    setConvexUrl(deployment);
    return reader.call({
      signal,
      nextUrl: new URL(reader.path, "https://preview.example"),
    } as NextRequest);
  }
  it.each(readers)(
    "recovers the $name SDK read and preserves request context",
    async (reader) => {
      globalThis.fetch = jest
        .fn()
        .mockRejectedValueOnce(reset())
        .mockResolvedValueOnce(response(reader.value));
      const result = await call(reader);
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject(reader.expected);
      if (reader.privateRevalidate) {
        expect(result.headers.get("Cache-Control")).toBe("private, no-cache");
        expect(result.headers.get("Vary")).toBe("Cookie");
        expect(result.headers.get("ETag")).toMatch(/^W\/"/);
      }
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
      for (const [_url, init] of (globalThis.fetch as jest.Mock).mock.calls) {
        const body = JSON.parse(init.body);
        expect(body.path).toBe(reader.functionName);
        expect(body.args[0]).toMatchObject(reader.args);
        for (const name of reader.omitted ?? [])
          expect(body.args[0]).not.toHaveProperty(name);
        expect(
          await verifyServiceArgs(
            { deployment, name: reader.functionName, type: "query" },
            body.args[0],
            secret,
          ),
        ).toBe(true);
      }
    },
  );
  it.each(readers)(
    "keeps the $name denial after a recovered transport",
    async (reader) => {
      globalThis.fetch = jest
        .fn()
        .mockRejectedValueOnce(reset())
        .mockResolvedValueOnce(response(reader.deniedValue));
      expect((await call(reader)).status).toBe(reader.deniedStatus);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    },
  );
  it.each(readers)(
    "preserves the $name failure after one exhausted retry",
    async (reader) => {
      globalThis.fetch = jest.fn().mockRejectedValue(reset());
      expect((await call(reader)).status).toBe(reader.failureStatus);
      expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    },
  );
  it("does not let the recovery status read admit an unmeasured fetch failure", async () => {
    globalThis.fetch = jest
      .fn()
      .mockRejectedValue(new TypeError("fetch failed"));
    expect((await call(readers[1])).status).toBe(readers[1].failureStatus);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });
  it.each(readers)(
    "does not retry the $name after its request is canceled",
    async (reader) => {
      const stop = new AbortController();
      globalThis.fetch = jest.fn(async () => {
        stop.abort();
        throw reset();
      });
      expect((await call(reader, stop.signal)).status).toBe(
        reader.failureStatus,
      );
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    },
  );
});

describe("finding history tools inside one Agent run", () => {
  type Read = (signal: AbortSignal) => Promise<unknown>;
  let tools: Record<"hunt" | "retest", Read>;
  let restoreClientUrl: string;
  const savedEnv = {
    url: process.env.NEXT_PUBLIC_CONVEX_URL,
    key: process.env.CONVEX_SERVICE_ROLE_KEY,
  };
  const context = {
    userID: "owner",
    chatId: "chat-fixture",
    assistantMessageId: "message-fixture",
    triggerRunId: "run_fixture",
  } as ToolContext;
  const historyValue = (path: string) =>
    rpcValue(
      path === "findingHunts:getHistoryForBackend"
        ? { available: true, finding: historyFinding, hunts: [huntView] }
        : { available: true, finding: historyFinding, retests: [retestView] },
    );
  beforeAll(async () => {
    restoreClientUrl = convexClient.getConvexUrl();
    process.env.NEXT_PUBLIC_CONVEX_URL = deployment;
    process.env.CONVEX_SERVICE_ROLE_KEY = secret;
    const hunt = (
      await import("@/lib/ai/tools/finding-hunts")
    ).createGetFindingHunts(context);
    const retest = (
      await import("@/lib/ai/tools/finding-retests")
    ).createGetFindingRetests(context);
    const options = (abortSignal: AbortSignal) => ({
      toolCallId: "fixture-call",
      messages: [],
      abortSignal,
    });
    tools = {
      hunt: async (signal) =>
        hunt.execute!({ finding_id: "finding-fixture" }, options(signal)),
      retest: async (signal) =>
        retest.execute!({ finding_id: "finding-fixture" }, options(signal)),
    };
  });
  afterAll(() => {
    convexClient.setConvexUrl(restoreClientUrl);
    for (const [name, value] of Object.entries({
      NEXT_PUBLIC_CONVEX_URL: savedEnv.url,
      CONVEX_SERVICE_ROLE_KEY: savedEnv.key,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  beforeEach(() => jest.mocked(phLogger.error).mockClear());

  /** Rebuilds the shared client too, so any unscoped read would use this transport. */
  const transport = (
    respond: (
      path: string,
      attempt: number,
      init?: RequestInit,
    ) => Promise<Response>,
  ) => {
    const attempts: Record<string, number> = {};
    globalThis.fetch = jest.fn(async (_url, init) => {
      const { path } = JSON.parse(String(init?.body));
      attempts[path] = (attempts[path] ?? 0) + 1;
      return respond(path, attempts[path], init);
    });
    convexClient.setConvexUrl(deployment);
    return globalThis.fetch as jest.Mock;
  };
  const sendsByQuery = (fetch: jest.Mock) => {
    const sends: Record<string, number> = {};
    for (const [, init] of fetch.mock.calls) {
      const { path } = JSON.parse(String(init.body));
      sends[path] = (sends[path] ?? 0) + 1;
    }
    return sends;
  };
  const inRun = (next: () => Promise<void>, signal?: AbortSignal) =>
    registeredMiddleware({
      task: "agent-long",
      signal: signal ?? new AbortController().signal,
      next,
    });

  it("recovers both tools' reset reads with their source-chat arguments", async () => {
    const fetch = transport(async (path, attempt) => {
      if (attempt === 1) throw reset();
      return historyValue(path);
    });
    const signal = new AbortController().signal;
    let results: unknown[] = [];
    await inRun(async () => {
      results = await Promise.all([tools.hunt(signal), tools.retest(signal)]);
    });
    expect(results).toMatchObject([
      {
        success: true,
        hunts: [
          {
            status: "finished",
            summary: "Fixture summary",
            candidates: [{ surface: "GET /fixture", outcome: "inconclusive" }],
          },
        ],
      },
      {
        success: true,
        retests: [
          {
            status: "finished",
            outcome: "inconclusive",
            limitations: ["Fixture limitation"],
          },
        ],
      },
    ]);
    expect(sendsByQuery(fetch)).toEqual({
      "findingHunts:getHistoryForBackend": 2,
      "findingAgentRetests:getHistoryForBackend": 2,
    });
    for (const [, init] of fetch.mock.calls) {
      const body = JSON.parse(String(init.body));
      const { serviceKey: _proof, ...sent } = body.args[0];
      // The signal cancels the read; it is never sent.
      expect(sent).toEqual({
        userId: "owner",
        findingId: "finding-fixture",
        chatId: "chat-fixture",
        limit: 5,
      });
      expect(
        await verifyServiceArgs(
          { deployment, name: body.path, type: "query" },
          body.args[0],
          secret,
        ),
      ).toBe(true);
    }
    expect(phLogger.error).not.toHaveBeenCalled();
  });

  it("shares the run's two extra reads across hunt, retest and other eligible reads", async () => {
    const fetch = transport(throwing(reset()));
    const goals = createServiceConvexClient(deployment);
    const signal = new AbortController().signal;
    let results: PromiseSettledResult<unknown>[] = [];
    await inRun(async () => {
      results = await Promise.allSettled([
        tools.hunt(signal),
        tools.retest(signal),
        goals.query(
          makeFunctionReference<"query">("agentGoals:getForBackend"),
          { serviceKey: secret, userId: "owner", chatId: "chat-fixture" },
        ),
      ]);
    });
    // Three original sends plus at most two recoveries for the whole run, and
    // never more than one recovery for a single read.
    expect(fetch).toHaveBeenCalledTimes(5);
    const sends = sendsByQuery(fetch);
    expect(Object.keys(sends).sort()).toEqual([
      "agentGoals:getForBackend",
      "findingAgentRetests:getHistoryForBackend",
      "findingHunts:getHistoryForBackend",
    ]);
    expect(Math.max(...Object.values(sends))).toBe(2);
    expect(results).toMatchObject([
      { status: "fulfilled", value: { success: false, error: "general" } },
      { status: "fulfilled", value: { success: false, error: "general" } },
      { status: "rejected" },
    ]);
  });

  it.each([
    ["hunt", "retest"],
    ["retest", "hunt"],
  ] as const)(
    "does not retry a %s history read after only its tool call is canceled",
    async (canceled, later) => {
      const tool = new AbortController();
      const run = new AbortController();
      let sends = 0;
      const fetch = transport(async (_path, attempt) => {
        if (++sends === 1) {
          cancelDuringBackoff(() => tool.abort());
          throw reset();
        }
        if (attempt === 1) throw reset();
        return rpcValue({ available: false });
      });
      let canceledOutcome: unknown = "pending";
      let laterOutcome: unknown;
      await inRun(async () => {
        canceledOutcome = await tools[canceled](tool.signal).then(
          () => "resolved",
          () => "rejected",
        );
        expect(fetch).toHaveBeenCalledTimes(1);
        // The run's remaining credit still recovers another reader's reset.
        laterOutcome = await tools[later](new AbortController().signal);
      }, run.signal);
      // The cancellation is rethrown, not reported as a tool failure.
      expect(canceledOutcome).toBe("rejected");
      expect(phLogger.error).not.toHaveBeenCalled();
      expect(run.signal.aborted).toBe(false);
      expect(laterOutcome).toMatchObject({
        success: false,
        error: "not_found",
      });
      expect(fetch).toHaveBeenCalledTimes(3);
    },
  );

  it.each(["hunt", "retest"] as const)(
    "does not retry a %s history read after the run is canceled",
    async (name) => {
      const run = new AbortController();
      const fetch = transport(async () => {
        cancelDuringBackoff(() => run.abort());
        throw reset();
      });
      let result: unknown;
      await inRun(async () => {
        result = await tools[name](new AbortController().signal);
      }, run.signal);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ success: false, error: "general" });
    },
  );

  it.each(["hunt", "retest"] as const)(
    "ends a stalled %s history retry body at the recovery deadline",
    async (name) => {
      const deadline = stalledBodyAtDeadline();
      const fetch = transport(async (_path, attempt, init) => {
        if (attempt === 1) throw reset();
        return deadline.response(init!.signal!);
      });
      let result: unknown;
      await inRun(async () => {
        result = await tools[name](new AbortController().signal);
      });
      deadline.expectExpired();
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ success: false, error: "general" });
      expect(
        jsonEvents()
          .filter((entry) => entry.event === "convex_service_query_recovery")
          .map((entry) => entry.outcome),
      ).toEqual(["scheduled", "canceled_or_deadline"]);
    },
  );
});

describe("the Agent worker's first access check", () => {
  let assertAccess: typeof import("@/lib/suspensions").assertUserCanMakeCostIncurringRequest;
  let restoreClientUrl: string;
  const savedEnv = {
    url: process.env.NEXT_PUBLIC_CONVEX_URL,
    key: process.env.CONVEX_SERVICE_ROLE_KEY,
  };
  const SUSPENSION_READ = "userSuspensions:getActiveByUser";
  const suspended = {
    category: "policy",
    source: "manual",
    source_id: "fixture",
  };
  // Native undici failure whose cause carries no measured code.
  const unmeasured = () => new TypeError("fetch failed");
  const uncodedCause = () =>
    new TypeError("fetch failed", { cause: new Error("other side closed") });
  beforeAll(async () => {
    restoreClientUrl = convexClient.getConvexUrl();
    process.env.NEXT_PUBLIC_CONVEX_URL = deployment;
    process.env.CONVEX_SERVICE_ROLE_KEY = secret;
    assertAccess = (await import("@/lib/suspensions"))
      .assertUserCanMakeCostIncurringRequest;
  });
  afterAll(() => {
    convexClient.setConvexUrl(restoreClientUrl);
    for (const [name, value] of Object.entries({
      NEXT_PUBLIC_CONVEX_URL: savedEnv.url,
      CONVEX_SERVICE_ROLE_KEY: savedEnv.key,
    })) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  /** Rebuilds the shared client, as the worker's unscoped check uses it. */
  const transport = (
    respond: (
      path: string,
      attempt: number,
      init?: RequestInit,
    ) => Promise<Response>,
    url = deployment,
  ) => {
    const attempts: Record<string, number> = {};
    globalThis.fetch = jest.fn(async (_url, init) => {
      const { path } = JSON.parse(String(init?.body));
      attempts[path] = (attempts[path] ?? 0) + 1;
      return respond(path, attempts[path], init);
    });
    convexClient.setConvexUrl(url);
    return globalThis.fetch as jest.Mock;
  };
  const sends = (fetch: jest.Mock, name = SUSPENSION_READ) =>
    fetch.mock.calls.filter(
      ([, init]) => JSON.parse(String(init.body)).path === name,
    ).length;
  const recoveryOutcomes = () =>
    jsonEvents()
      .filter((entry) => entry.event === "convex_service_query_recovery")
      .map((entry) => entry.outcome);
  /** The worker's stop, forwarding the platform's abort as agent-long does. */
  const workerStop = (platform: AbortController) => {
    const stop = createAgentStopSignal({
      onAbort: () => {},
      getStreamState: () => undefined,
    });
    platform.signal.addEventListener(
      "abort",
      () => stop.abort("trigger_platform", platform.signal.reason),
      { once: true },
    );
    return stop;
  };
  /** Runs `next` through the real agent-long Trigger middleware. */
  const inRun = (
    next: (stop: ReturnType<typeof workerStop>) => Promise<void>,
    platform = new AbortController(),
  ) => {
    const stop = workerStop(platform);
    return registeredMiddleware({
      task: "agent-long",
      signal: platform.signal,
      next: () => next(stop),
    });
  };
  const firstCheck = (stop: AbortSignal) =>
    runWithStartupSuspensionReadRecovery(() => assertAccess("owner"), stop);
  const settle = (promise: Promise<unknown>) =>
    promise.then(
      () => ({ status: "fulfilled" as const }),
      (reason: unknown) => ({ status: "rejected" as const, reason }),
    );

  it("is the worker's one startup check, before goal claim or any setup", () => {
    const source = fs
      .readFileSync(
        path.resolve(__dirname, "../../../trigger/agent-long.ts"),
        "utf8",
      )
      .replaceAll("\r\n", "\n");
    expect(
      source.match(/runWithStartupSuspensionReadRecovery\(/g),
    ).toHaveLength(1);
    expect(source).toMatch(
      /if \(triggerSignal\.aborted\) forwardTriggerAbort\(\);[\s\S]*?\n    try \{\n(?:\s*\/\/[^\n]*\n)+\s*await runWithStartupSuspensionReadRecovery\(\n\s*\(\) => assertUserCanMakeCostIncurringRequest\(userId\),\n\s*userStopSignal\.signal,\n\s*\);\n\s*if \(payload\.goalGeneration !== undefined\) \{/,
    );
  });

  it.each([
    ["no cause", unmeasured],
    ["a cause without a code", uncodedCause],
  ])(
    "recovers one pre-response fetch failure with %s and allows startup",
    async (_label, failure) => {
      const fetch = transport(async (_path, attempt) => {
        if (attempt === 1) throw failure();
        return rpcValue(null);
      });
      let outcome: unknown;
      await inRun(async (stop) => {
        outcome = await settle(firstCheck(stop.controller.signal));
      });
      expect(outcome).toEqual({ status: "fulfilled" });
      expect(fetch).toHaveBeenCalledTimes(2);
      for (const [, init] of fetch.mock.calls) {
        const body = JSON.parse(String(init.body));
        expect(body.path).toBe(SUSPENSION_READ);
        expect(body.args[0]).toMatchObject({ userId: "owner" });
        expect(
          await verifyServiceArgs(
            { deployment, name: SUSPENSION_READ, type: "query" },
            body.args[0],
            secret,
          ),
        ).toBe(true);
      }
      expect(recoveryOutcomes()).toEqual(["scheduled", "response_received"]);
      expect(
        JSON.stringify([...warn.mock.calls, ...info.mock.calls]),
      ).not.toContain(secret);
    },
  );

  it("keeps a suspension returned by the recovered read blocked", async () => {
    const fetch = transport(async (_path, attempt) => {
      if (attempt === 1) throw unmeasured();
      return rpcValue(suspended);
    });
    let outcome: Awaited<ReturnType<typeof settle>> | undefined;
    await inRun(async (stop) => {
      outcome = await settle(firstCheck(stop.controller.signal));
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(outcome?.status).toBe("rejected");
    expect(
      outcome?.status === "rejected" && outcome.reason instanceof ChatSDKError,
    ).toBe(true);
    expect(outcome).toMatchObject({
      reason: {
        type: "forbidden",
        surface: "chat",
        metadata: { suspensionCategory: "policy", suspensionSource: "manual" },
      },
    });
  });

  it("fails closed with the transport error when the one recovery also fails", async () => {
    const fetch = transport(async () => {
      throw unmeasured();
    });
    let outcome: Awaited<ReturnType<typeof settle>> | undefined;
    await inRun(async (stop) => {
      outcome = await settle(firstCheck(stop.controller.signal));
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(outcome).toMatchObject({
      status: "rejected",
      reason: { name: "TypeError", message: "fetch failed" },
    });
    expect(recoveryOutcomes()).toEqual(["scheduled", "exhausted"]);
  });

  const bodyFailure = (failure: Error) => async () => {
    const partial = new Response('{"status":"success","value":');
    jest.spyOn(partial, "text").mockRejectedValue(failure);
    return partial;
  };
  it.each([
    ["HTTP 401", async () => new Response("Unauthorized", { status: 401 })],
    ["HTTP 503", async () => new Response("Unavailable", { status: 503 })],
    ["an application suspension error", backendError("Account suspended")],
    ["an application access error", backendError("Access denied")],
    [
      "an HTTP 200 body fetch failure without a code",
      bodyFailure(new TypeError("fetch failed")),
    ],
    [
      "an HTTP 200 body termination without a code",
      bodyFailure(new TypeError("terminated")),
    ],
    [
      "a measured ECONNREFUSED",
      throwing(
        new TypeError("fetch failed", {
          cause: withTimeoutCause("ECONNREFUSED"),
        }),
      ),
    ],
    ["a measured ETIMEDOUT", throwing(timedOut())],
    ["a non-TypeError fetch failure", throwing(new Error("fetch failed"))],
    ["another TypeError", throwing(new TypeError("Invalid input"))],
  ] as const)(
    "sends the first check once after %s",
    async (_label, respond) => {
      const fetch = transport(respond);
      let outcome: Awaited<ReturnType<typeof settle>> | undefined;
      await inRun(async (stop) => {
        outcome = await settle(firstCheck(stop.controller.signal));
      });
      expect(outcome?.status).toBe("rejected");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(recoveryOutcomes()).toEqual([]);
    },
  );

  it.each([
    ["an unsigned suspension read", SUSPENSION_READ, { userId: "owner" }],
    ["another signed read", "chats:getChatById", { serviceKey: secret }],
  ])(
    "does not admit an unmeasured failure for %s",
    async (_label, name, args) => {
      globalThis.fetch = jest.fn(throwing(unmeasured()));
      const client = createServiceConvexClient(deployment);
      await inRun(async (stop) => {
        await expect(
          runWithStartupSuspensionReadRecovery(
            () => client.query(makeFunctionReference<"query">(name), args),
            stop.controller.signal,
          ),
        ).rejects.toThrow("fetch failed");
      });
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    },
  );

  it("does not add a retry after a known reset's own recovery fails", async () => {
    const fetch = transport(async (_path, attempt) => {
      throw attempt === 1 ? reset() : unmeasured();
    });
    let outcome: Awaited<ReturnType<typeof settle>> | undefined;
    await inRun(async (stop) => {
      outcome = await settle(firstCheck(stop.controller.signal));
    });
    expect(outcome?.status).toBe("rejected");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(recoveryOutcomes()).toEqual(["scheduled", "exhausted"]);
  });

  it("spends the run's shared budget, leaving one recovery for later reads", async () => {
    const fetch = transport(async (path, attempt) => {
      if (path === SUSPENSION_READ)
        return attempt === 1 ? Promise.reject(unmeasured()) : rpcValue(null);
      throw reset();
    });
    const client = createServiceConvexClient(deployment);
    const later: PromiseSettledResult<unknown>[] = [];
    await inRun(async (stop) => {
      await firstCheck(stop.controller.signal);
      for (let index = 0; index < 2; index++)
        later.push(
          ...(await Promise.allSettled([
            client.query(reference, { serviceKey: secret }),
          ])),
        );
    });
    expect(later.map((result) => result.status)).toEqual([
      "rejected",
      "rejected",
    ]);
    // 2 startup sends, then 2 + 1 for the later reads: two extras in all.
    expect(sends(fetch)).toBe(2);
    expect(sends(fetch, "localSandbox:listConnectionsForBackend")).toBe(3);
    expect(
      jsonEvents()
        .filter(
          (entry) =>
            entry.event === "convex_service_query_recovery" &&
            entry.outcome === "scheduled",
        )
        .map((entry) => [entry.function_name, entry.remaining_scope_retries]),
    ).toEqual([
      [SUSPENSION_READ, 1],
      ["localSandbox:listConnectionsForBackend", 0],
    ]);
  });

  it("does not recover the first check after earlier reads spent the run's budget", async () => {
    const fetch = transport(async () => {
      throw unmeasured();
    });
    const client = createServiceConvexClient(deployment);
    (globalThis.fetch as jest.Mock).mockRejectedValueOnce(reset());
    (globalThis.fetch as jest.Mock).mockRejectedValueOnce(reset());
    (globalThis.fetch as jest.Mock).mockRejectedValueOnce(reset());
    (globalThis.fetch as jest.Mock).mockRejectedValueOnce(reset());
    let outcome: Awaited<ReturnType<typeof settle>> | undefined;
    await inRun(async (stop) => {
      await Promise.allSettled([
        client.query(reference, { serviceKey: secret }),
        client.query(reference, { serviceKey: secret }),
      ]);
      outcome = await settle(firstCheck(stop.controller.signal));
    });
    expect(fetch).toHaveBeenCalledTimes(5);
    expect(outcome).toMatchObject({
      status: "rejected",
      reason: { message: "fetch failed" },
    });
  });

  it("does not extend the opt-in to later checks in the same run", async () => {
    const fetch = transport(async (_path, attempt) => {
      if (attempt === 1) return rpcValue(null);
      throw unmeasured();
    });
    let outcome: Awaited<ReturnType<typeof settle>> | undefined;
    await inRun(async (stop) => {
      await firstCheck(stop.controller.signal);
      outcome = await settle(assertAccess("owner"));
    });
    expect(outcome?.status).toBe("rejected");
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(recoveryOutcomes()).toEqual([]);
  });

  it("does not admit a detached read that fails after the check returned", async () => {
    let fail!: (error: unknown) => void;
    let dispatched!: () => void;
    const sent = new Promise<void>((resolve) => {
      dispatched = resolve;
    });
    const fetch = transport(
      () =>
        new Promise<Response>((_resolve, reject) => {
          fail = reject;
          dispatched();
        }),
    );
    let detached!: Promise<unknown>;
    let outcome: Awaited<ReturnType<typeof settle>> | undefined;
    await inRun(async (stop) => {
      await runWithStartupSuspensionReadRecovery(async () => {
        detached = assertAccess("owner");
        await sent;
      }, stop.controller.signal);
      fail(unmeasured());
      outcome = await settle(detached);
    });
    expect(outcome?.status).toBe("rejected");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["without a run scope", (next: () => Promise<void>) => next()],
    [
      "in another Trigger task",
      (next: () => Promise<void>) =>
        registeredMiddleware({
          task: "pm-user-research",
          signal: new AbortController().signal,
          next,
        }),
    ],
  ])("adds no retry for the opted-in check %s", async (_label, scope) => {
    const fetch = transport(async () => {
      throw unmeasured();
    });
    let outcome: Awaited<ReturnType<typeof settle>> | undefined;
    await scope(async () => {
      outcome = await settle(firstCheck(new AbortController().signal));
    });
    expect(outcome?.status).toBe("rejected");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("does not extend the opt-in to the same check in a web request scope", async () => {
    const fetch = transport(async () => {
      throw unmeasured();
    });
    await expect(
      runWithServiceQueryRecovery(() => assertAccess("owner")),
    ).rejects.toThrow("fetch failed");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("ends a platform stop during backoff with the platform's own reason", async () => {
    const platform = new AbortController();
    const fetch = transport(async () => {
      cancelDuringBackoff(() => platform.abort("run cancelled"));
      throw unmeasured();
    });
    let outcome: Awaited<ReturnType<typeof settle>> | undefined;
    let stopReason: unknown;
    await inRun(async (stop) => {
      outcome = await settle(firstCheck(stop.controller.signal));
      stopReason = stop.controller.signal.reason;
    }, platform);
    expect(fetch).toHaveBeenCalledTimes(1);
    // agent-long classifies a cancel by identity with both reasons.
    expect(outcome?.status).toBe("rejected");
    const reason = outcome?.status === "rejected" ? outcome.reason : undefined;
    expect(reason).toBe("run cancelled");
    expect(reason).toBe(platform.signal.reason);
    expect(reason).toBe(stopReason);
    expect(recoveryOutcomes()).toEqual(["scheduled", "canceled_or_deadline"]);
  });

  it("aborts a retry in flight at the platform stop and keeps its reason", async () => {
    const platform = new AbortController();
    let retrySignal: AbortSignal | undefined;
    const fetch = transport(async (_path, attempt, init) => {
      if (attempt === 1) throw unmeasured();
      retrySignal = init!.signal!;
      setTimeout(() => platform.abort("run cancelled"), 10);
      return new Promise<Response>((_resolve, reject) =>
        retrySignal!.addEventListener(
          "abort",
          () => reject(retrySignal!.reason),
          {
            once: true,
          },
        ),
      );
    });
    let outcome: Awaited<ReturnType<typeof settle>> | undefined;
    await inRun(async (stop) => {
      outcome = await settle(firstCheck(stop.controller.signal));
    }, platform);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(retrySignal?.aborted).toBe(true);
    expect(outcome).toEqual({ status: "rejected", reason: "run cancelled" });
  });

  it("does not continue startup when the recovered read resolves alongside a platform stop", async () => {
    const platform = new AbortController();
    const fetch = transport(async (_path, attempt) => {
      if (attempt === 1) throw unmeasured();
      platform.abort("run cancelled");
      return rpcValue(null);
    });
    let outcome: Awaited<ReturnType<typeof settle>> | undefined;
    await inRun(async (stop) => {
      outcome = await settle(firstCheck(stop.controller.signal));
    }, platform);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(outcome).toEqual({
      status: "rejected",
      reason: platform.signal.reason,
    });
  });

  it("observes the worker's own stop, not only the platform signal", async () => {
    const platform = new AbortController();
    const stopReason = new Error("fixture stop");
    const fetch = transport(async () => {
      throw unmeasured();
    });
    let outcome: Awaited<ReturnType<typeof settle>> | undefined;
    await inRun(async (stop) => {
      (globalThis.fetch as jest.Mock).mockImplementationOnce(async () => {
        cancelDuringBackoff(() => stop.abort("wait_for_user", stopReason));
        throw unmeasured();
      });
      outcome = await settle(firstCheck(stop.controller.signal));
    }, platform);
    expect(platform.signal.aborted).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(outcome).toEqual({ status: "rejected", reason: stopReason });
  });

  it("starts no retry once the stop has fired, and keeps the plain failure", async () => {
    const platform = new AbortController();
    const fetch = transport(async () => {
      platform.abort("run cancelled");
      throw unmeasured();
    });
    let outcome: Awaited<ReturnType<typeof settle>> | undefined;
    await inRun(async (stop) => {
      outcome = await settle(firstCheck(stop.controller.signal));
    }, platform);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(outcome).toMatchObject({
      status: "rejected",
      reason: { name: "TypeError", message: "fetch failed" },
    });
    expect(recoveryOutcomes()).toEqual([]);
  });

  // The native timeout and Date.now() can round the same interval differently.
  // Drive only the retry deadline once the second request has started.
  const expectRetryDeadline = async (
    firstResponse: () => Response,
    url = deployment,
  ) => {
    const deadline = new AbortController();
    const timeout = jest
      .spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(deadline.signal);
    try {
      const fetch = transport(async (_path, attempt, init) => {
        if (attempt === 1) return firstResponse();
        const signal = init!.signal!;
        return new Promise<Response>((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
          deadline.abort(new DOMException("Timeout", "TimeoutError"));
        });
      }, url);
      await inRun(async (stop) => {
        const outcome = await settle(firstCheck(stop.controller.signal));
        expect(timeout).toHaveBeenCalledWith(1_500);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(stop.controller.signal.aborted).toBe(false);
        expect(outcome).toMatchObject({
          status: "rejected",
          reason: { message: expect.stringMatching(/timeout/i) },
        });
      });
      expect(recoveryOutcomes()).toEqual(["scheduled", "canceled_or_deadline"]);
    } finally {
      timeout.mockRestore();
    }
  };

  it("ends a stalled retry at the existing deadline as a plain failure", () =>
    expectRetryDeadline(() => {
      throw unmeasured();
    }));

  describe("on an HTTP 502 suspension read", () => {
    const badGateway = (
      contentType: string | undefined = "text/html; charset=UTF-8",
      headers: Record<string, string> = {},
      status = 502,
    ) => {
      const response = new Response("<html>PRIVATE_BODY</html>", {
        status,
        headers,
      });
      // Replace the constructor's default text/plain.
      response.headers.delete("content-type");
      if (contentType) response.headers.set("content-type", contentType);
      return response;
    };
    const receipts = () =>
      jsonEvents().filter(
        (entry) => entry.event === "convex_service_rpc_failed",
      );
    /** Only the new fields, so an unlabeled receipt is an empty object. */
    const diagnostic = (receipt: Record<string, unknown>) =>
      Object.fromEntries(
        Object.entries(receipt).filter(([key]) =>
          key.startsWith("suspension_502_"),
        ),
      );
    const expectPrivate = () =>
      expect(
        JSON.stringify([...warn.mock.calls, ...info.mock.calls]),
      ).not.toMatch(/PRIVATE|owner|synthetic-read-recovery|fixture\.convex/);

    it("labels each of the worker's five checks at its own call site", () => {
      const source = fs
        .readFileSync(
          path.resolve(__dirname, "../../../trigger/agent-long.ts"),
          "utf8",
        )
        .replaceAll("\r\n", "\n");
      // The startup helper, matched above, applies its own label.
      expect(
        source.match(/assertUserCanMakeCostIncurringRequest\(/g),
      ).toHaveLength(5);
      const sites = [
        ['writeAgentLongFastStart(writer, "setup");', "stream_setup"],
        ["const revalidateAfterApprovalSuspend = async (", "approval"],
        ["const revalidateAfterUserWait = async (", "user_wait"],
        ["const revalidateAfterAutoReview = async (", "auto_review"],
      ];
      for (const [anchor, label] of sites) {
        const start = source.indexOf(anchor);
        expect(start).toBeGreaterThan(-1);
        expect(
          /runWithSuspensionReadCaller\(\s*"(\w+)",\s*async \(\) => await assertUserCanMakeCostIncurringRequest\(userId\),\s*\);/.exec(
            source.slice(start),
          )?.[1],
        ).toBe(label);
      }
    });

    it("names the startup check without retrying or changing its failure", async () => {
      const fetch = transport(async () =>
        badGateway(undefined, {
          "retry-after": "PRIVATE_RETRY",
          "cf-mitigated": "PRIVATE_MITIGATION",
        }),
      );
      let outcome: unknown;
      await inRun(async (stop) => {
        outcome = await settle(firstCheck(stop.controller.signal));
      });
      expect(outcome).toMatchObject({
        status: "rejected",
        reason: { message: "<html>PRIVATE_BODY</html>" },
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(recoveryOutcomes()).toEqual([]);
      expect(receipts()).toEqual([
        expect.objectContaining({
          function_name: SUSPENSION_READ,
          reason: "http_5xx",
          status_code: 502,
        }),
      ]);
      expect(diagnostic(receipts()[0])).toEqual({
        suspension_502_caller_v1: "startup",
        suspension_502_response_type_v1: "html",
        suspension_502_retry_after_v1: true,
        suspension_502_cf_mitigated_v1: true,
      });
      expectPrivate();
    });

    it.each([
      ["TEXT/HTML", "html"],
      ["application/json; charset=utf-8", "json"],
      ["application/problem+json", "json"],
      ["text/html-PRIVATE", "other"],
      ["text/plain; note=application/json", "other"],
      ["", "unknown"],
    ])("reduces content type %p to %s", async (contentType, expected) => {
      transport(async () => badGateway(contentType));
      await expect(
        runWithSuspensionReadCaller("approval", () => assertAccess("owner")),
      ).rejects.toThrow("PRIVATE_BODY");
      expect(receipts().map(diagnostic)).toEqual([
        {
          suspension_502_caller_v1: "approval",
          suspension_502_response_type_v1: expected,
          suspension_502_retry_after_v1: false,
          suspension_502_cf_mitigated_v1: false,
        },
      ]);
      expectPrivate();
    });

    it("keeps overlapping checks on the shared client apart, and others unlabeled", async () => {
      // Each check's own content type ties its receipt back to its request.
      const types = {
        stream_setup: ["text/html", "html"],
        approval: ["application/json", "json"],
        user_wait: ["text/plain", "other"],
        auto_review: ["", "unknown"],
      } as const;
      const labels = Object.keys(types) as (keyof typeof types)[];
      const allSent = Promise.withResolvers<void>();
      let sent = 0;
      const fetch = transport(async (_path, _attempt, init) => {
        if (++sent === labels.length + 1) allSent.resolve();
        await allSent.promise;
        const { userId } = JSON.parse(String(init?.body)).args[0];
        return badGateway(types[userId as keyof typeof types]?.[0]);
      });
      let results: PromiseSettledResult<unknown>[] = [];
      await inRun(async () => {
        results = await Promise.allSettled([
          ...labels.map((label) =>
            runWithSuspensionReadCaller(label, () => assertAccess(label)),
          ),
          assertAccess("unlabeled"),
        ]);
        // A finished check leaves no label behind for the run's next read.
        results.push(...(await Promise.allSettled([assertAccess("later")])));
      });
      expect(results.map((result) => result.status)).toEqual(
        Array(labels.length + 2).fill("rejected"),
      );
      expect(fetch).toHaveBeenCalledTimes(labels.length + 2);
      expect(recoveryOutcomes()).toEqual([]);
      const fields = receipts().map(diagnostic);
      expect(fields).toHaveLength(labels.length + 2);
      expect(
        Object.fromEntries(
          fields
            .filter((entry) => Object.keys(entry).length > 0)
            .map((entry) => [
              entry.suspension_502_caller_v1,
              entry.suspension_502_response_type_v1,
            ]),
        ),
      ).toEqual(
        Object.fromEntries(labels.map((label) => [label, types[label][1]])),
      );
      expect(
        fields.filter((entry) => Object.keys(entry).length === 0),
      ).toHaveLength(2);
    });

    it("leaves a web request's 502 receipt unchanged", async () => {
      const fetch = transport(async () => badGateway());
      await expect(
        runWithServiceQueryRecovery(() => assertAccess("owner")),
      ).rejects.toThrow("PRIVATE_BODY");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(receipts().map(diagnostic)).toEqual([{}]);
    });

    it.each<
      [
        string,
        {
          status?: number;
          name?: string;
          endpoint?: string;
          method?: string;
          args?: Record<string, unknown>;
        },
      ]
    >([
      ["HTTP 500", { status: 500 }],
      ["HTTP 503", { status: 503 }],
      ["HTTP 504", { status: 504 }],
      ["HTTP 520", { status: 520 }],
      ["another suspension read", { name: `${SUSPENSION_READ}V2` }],
      ["the chat status read", { name: "chats:getChatStatusForBackend" }],
      ["a timestamped query", { endpoint: "query_at_ts" }],
      ["a mutation", { endpoint: "mutation" }],
      ["a non-POST query", { method: "PUT" }],
      ["an unsigned read", { args: {} }],
    ])("adds nothing for %s inside a labeled check", async (_label, change) => {
      const {
        status = 502,
        name = SUSPENSION_READ,
        endpoint = "query",
        method = "POST",
        args = { serviceKey: secret },
      } = change;
      const http = jest.fn(async () => badGateway(undefined, {}, status));
      const response = await runWithSuspensionReadCaller("user_wait", () =>
        createServiceFetch(deployment, http)(`${deployment}/api/${endpoint}`, {
          method,
          body: JSON.stringify({
            path: name,
            format: "convex_encoded_json",
            args: [args],
          }),
        }),
      );
      expect(response.status).toBe(status);
      expect(http).toHaveBeenCalledTimes(1);
      expect(receipts().map(diagnostic)).toEqual([{}]);
    });

    it("keeps the receipt and failure when headers are unreadable", async () => {
      const fetch = transport(async () => {
        const response = badGateway();
        for (const method of ["get", "has"] as const)
          jest.spyOn(response.headers, method).mockImplementation(() => {
            throw new Error("PRIVATE_HEADER");
          });
        return response;
      });
      await expect(
        runWithSuspensionReadCaller("auto_review", () => assertAccess("owner")),
      ).rejects.toThrow("PRIVATE_BODY");
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(receipts().map(diagnostic)).toEqual([
        {
          suspension_502_caller_v1: "auto_review",
          suspension_502_response_type_v1: "unknown",
        },
      ]);
      expectPrivate();
    });
  });

  describe("on Cloudflare error pages from Production", () => {
    const production = "https://convex.haiusercontent.com";
    const TITLE =
      "haiusercontent.com | 520: Web server is returning an unknown error";
    /** Synthetic page with the measured doctype and title. */
    const originPage = ({
      title = TITLE,
      status = 520,
      headers = {} as Record<string, string>,
      body = "",
    } = {}) => {
      const response = new Response(
        `<!DOCTYPE html>\n<html lang="en-US"><head><title>${title}</title></head>` +
          `<body><div id="cf-wrapper"><h1><span>Web server is returning an unknown error</span>` +
          `<span>Error code 520</span></h1><p>Visit cloudflare.com for more information.</p>` +
          `${body}</div></body></html>`,
        { status, headers },
      );
      // Edge headers were not retained; keep only those a case supplies.
      if (!("content-type" in headers)) response.headers.delete("content-type");
      return response;
    };
    const edge = (
      respond: (
        path: string,
        attempt: number,
        init?: RequestInit,
      ) => Promise<Response>,
    ) => transport(respond, production);
    const firstThenValue =
      (value: unknown, first: () => Response = () => originPage()) =>
      async (_path: string, attempt: number) =>
        attempt === 1 ? first() : rpcValue(value);
    const recoveries = () =>
      jsonEvents().filter(
        (entry) => entry.event === "convex_service_query_recovery",
      );
    const OBSERVED = "convex_service_query_520_observed";
    const DNS_ERROR = "convex_service_query_dns_error";
    const DNS_TITLE =
      "DNS resolution error | convex.haiusercontent.com | Cloudflare";
    type Observed = { retry_after: boolean; suspension_page_matches: boolean };
    /**
     * The read's one console.info line for an edge response the fetch did not
     * retry, with exactly these bounded fields, or no line at all.
     */
    const expectObserved = (fields?: Partial<Observed>, event = OBSERVED) => {
      const lines = (spy: jest.SpyInstance) =>
        spy.mock.calls.filter(([line]) => {
          try {
            return JSON.parse(String(line))?.event === event;
          } catch {
            return false;
          }
        });
      expect(lines(warn)).toEqual([]);
      expect(
        lines(info).map((args) => args.map((arg) => JSON.parse(String(arg)))),
      ).toStrictEqual(
        fields
          ? [
              [
                {
                  event,
                  diagnostic_version: 1,
                  function_name: SUSPENSION_READ,
                  ...fields,
                },
              ],
            ]
          : [],
      );
    };
    const matching = { retry_after: false, suspension_page_matches: true };
    const mismatched = { retry_after: false, suspension_page_matches: false };
    /** The read's existing 5xx receipt, unchanged by the observation. */
    const expect520Receipt = () =>
      expect(
        jsonEvents().filter(
          (entry) =>
            entry.event === "convex_service_rpc_failed" &&
            entry.function_name === SUSPENSION_READ,
        ),
      ).toEqual([
        expect.objectContaining({
          reason: "http_5xx",
          status_code: 520,
        }),
      ]);

    it("recovers the first check once with a fresh proof and allows startup", async () => {
      const fetch = edge(firstThenValue(null));
      let outcome: unknown;
      await inRun(async (stop) => {
        outcome = await settle(firstCheck(stop.controller.signal));
      });
      expect(outcome).toEqual({ status: "fulfilled" });
      const bodies = fetch.mock.calls.map(
        ([, init]) => JSON.parse(String(init.body)).args[0],
      );
      expect(bodies).toHaveLength(2);
      for (const body of bodies) {
        expect(body).toMatchObject({ userId: "owner" });
        expect(
          await verifyServiceArgs(
            { deployment: production, name: SUSPENSION_READ, type: "query" },
            body,
            secret,
          ),
        ).toBe(true);
      }
      expect(bodies[0].serviceKey).not.toEqual(bodies[1].serviceKey);
      expect(recoveries()).toEqual([
        expect.objectContaining({
          function_name: SUSPENSION_READ,
          outcome: "scheduled",
          reason: "cloudflare_http_520",
          remaining_scope_retries: 1,
        }),
        expect.objectContaining({
          outcome: "response_received",
          reason: "cloudflare_http_520",
        }),
      ]);
      expect(
        JSON.stringify([...warn.mock.calls, ...info.mock.calls]),
      ).not.toContain(secret);
      // A scheduled recovery is reported by its own events instead.
      expectObserved();
    });

    it("keeps a suspension returned by the recovered read blocked", async () => {
      const fetch = edge(firstThenValue(suspended));
      let outcome: Awaited<ReturnType<typeof settle>> | undefined;
      await inRun(async (stop) => {
        outcome = await settle(firstCheck(stop.controller.signal));
      });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(
        outcome?.status === "rejected" &&
          outcome.reason instanceof ChatSDKError,
      ).toBe(true);
      expect(outcome).toMatchObject({
        reason: {
          type: "forbidden",
          metadata: { suspensionCategory: "policy" },
        },
      });
    });

    it("fails closed without stacking when the retry also gets the page", async () => {
      const fetch = edge(async () => originPage());
      let outcome: Awaited<ReturnType<typeof settle>> | undefined;
      await inRun(async (stop) => {
        outcome = await settle(firstCheck(stop.controller.signal));
      });
      expect(outcome).toMatchObject({
        status: "rejected",
        reason: { message: expect.stringContaining("520") },
      });
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(recoveries().map((entry) => entry.outcome)).toEqual([
        "scheduled",
        "response_received",
      ]);
      // Neither the scheduled first 520 nor the retry's own 520.
      expectObserved();
    });

    it("does not retry a 520 that answered a transport recovery", async () => {
      const fetch = edge(async (_path, attempt) => {
        if (attempt === 1) throw unmeasured();
        return originPage();
      });
      let outcome: Awaited<ReturnType<typeof settle>> | undefined;
      await inRun(async (stop) => {
        outcome = await settle(firstCheck(stop.controller.signal));
      });
      expect(outcome?.status).toBe("rejected");
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(recoveries().map((entry) => entry.reason)).toEqual([
        undefined,
        undefined,
      ]);
      // Only a first response is observed, never a retry's.
      expectObserved();
    });

    it.each<[string, () => Response, Observed | undefined]>([
      [
        "HTML without the observed doctype",
        () =>
          new Response(`<html><head><title>${TITLE}</title></head></html>`, {
            status: 520,
            headers: { "content-type": "text/html" },
          }),
        mismatched,
      ],
      ["HTTP 502", () => originPage({ status: 502 }), undefined],
      ["HTTP 530", () => originPage({ status: 530 }), undefined],
      [
        "a Retry-After header",
        () => originPage({ headers: { "retry-after": "1" } }),
        { retry_after: true, suspension_page_matches: false },
      ],
      [
        "an empty Retry-After header",
        () => originPage({ headers: { "retry-after": "" } }),
        { retry_after: true, suspension_page_matches: false },
      ],
      [
        "another title",
        () =>
          originPage({
            title: "haiusercontent.com | 521: Web server is down",
          }),
        mismatched,
      ],
      [
        "extra title text",
        () => originPage({ title: `${TITLE} (cached)` }),
        mismatched,
      ],
      [
        "a second title",
        () => originPage({ body: `<title>${TITLE}</title>` }),
        mismatched,
      ],
      [
        "the title outside an HTML document",
        () => {
          const response = new Response(`error: <title>${TITLE}</title>`, {
            status: 520,
          });
          response.headers.delete("content-type");
          return response;
        },
        mismatched,
      ],
      [
        "a JSON content type",
        () => originPage({ headers: { "content-type": "application/json" } }),
        mismatched,
      ],
      [
        "another server",
        () => originPage({ headers: { server: "convex-backend" } }),
        mismatched,
      ],
      [
        "a Cloudflare error type header",
        () => originPage({ headers: { "cf-error-type": "1001" } }),
        mismatched,
      ],
      [
        "an oversized body",
        () => originPage({ body: `<!--${"x".repeat(70_000)}-->` }),
        mismatched,
      ],
    ])(
      "sends the first check once after %s",
      async (_label, page, observed) => {
        const fetch = edge(firstThenValue(null, page));
        let outcome: Awaited<ReturnType<typeof settle>> | undefined;
        await inRun(async (stop) => {
          outcome = await settle(firstCheck(stop.controller.signal));
        });
        expect(outcome?.status).toBe("rejected");
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(recoveries()).toEqual([]);
        // Only HTTP 520 is observed; a near miss reports the exact matcher.
        expectObserved(observed);
      },
    );

    it.each([
      ["Cloudflare's DNS 1001 page", {}, true],
      ["another title", { title: `${DNS_TITLE} (cached)` }, false],
      ["another heading", { body: "<h1>Error 10010</h1>" }, false],
    ])(
      "reports %s on HTTP 409 by name only, without a retry",
      async (_label, change, reported) => {
        const { title, body } = {
          title: DNS_TITLE,
          body: "<h1>Error 1001</h1>",
          ...change,
        };
        const page = () =>
          new Response(
            `<!doctype html><html><title>${title}</title><body>${body}</body></html>`,
            { status: 409, headers: { "content-type": "text/html" } },
          );
        const fetch = edge(firstThenValue(null, page));
        let outcome: Awaited<ReturnType<typeof settle>> | undefined;
        await inRun(async (stop) => {
          outcome = await settle(firstCheck(stop.controller.signal));
        });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(recoveries()).toEqual([]);
        // The SDK still receives the page itself as the failure.
        expect(outcome).toMatchObject({
          status: "rejected",
          reason: { message: await page().text() },
        });
        expectObserved();
        expectObserved(reported ? {} : undefined, DNS_ERROR);
      },
    );

    it("still accepts the page with Cloudflare's HTML headers", async () => {
      const fetch = edge(
        firstThenValue(null, () =>
          originPage({
            headers: {
              "content-type": "text/html; charset=UTF-8",
              server: "cloudflare",
              "cf-error-type": "520",
            },
          }),
        ),
      );
      let outcome: unknown;
      await inRun(async (stop) => {
        outcome = await settle(firstCheck(stop.controller.signal));
      });
      expect(outcome).toEqual({ status: "fulfilled" });
      expect(fetch).toHaveBeenCalledTimes(2);
      expectObserved();
    });

    it.each([
      [
        "a subagent run's check",
        (read: () => Promise<unknown>) =>
          registeredMiddleware({
            task: "hackerai-subagent",
            signal: new AbortController().signal,
            next: () =>
              runWithStartupSuspensionReadRecovery(
                read,
                new AbortController().signal,
              ),
          }),
      ],
      [
        "a web request's check",
        (read: () => Promise<unknown>) =>
          runWithServiceQueryRecovery(() =>
            runWithStartupSuspensionReadRecovery(
              read,
              new AbortController().signal,
            ),
          ),
      ],
      [
        "a later check in the agent-long run",
        (read: () => Promise<unknown>) =>
          inRun(async () => void (await read())),
      ],
      ["no scope", (read: () => Promise<unknown>) => read()],
    ])("does not retry in %s", async (_label, scope) => {
      const fetch = edge(firstThenValue(null));
      await expect(scope(() => assertAccess("owner"))).rejects.toThrow("520");
      expect(fetch).toHaveBeenCalledTimes(1);
      // The exact page outside the opted-in check is observed, not retried.
      expectObserved(matching);
      expect520Receipt();
      expect(recoveries()).toEqual([]);
    });

    it.each([
      ["live", false, matching],
      ["aborted by the response", true, undefined],
    ])(
      "observes an unretried page only while the reader's signal is %s",
      async (_label, abort, observed) => {
        const reader = new AbortController();
        const fetch = edge(async () => {
          if (abort) reader.abort(new Error("reader stopped"));
          return originPage();
        });
        await expect(
          assertAccess("owner", { signal: reader.signal }),
        ).rejects.toThrow("520");
        expect(fetch).toHaveBeenCalledTimes(1);
        expectObserved(observed);
        expect520Receipt();
      },
    );

    it("observes only bounded fields, never the page, ray, user or proof", async () => {
      const ray = "0123456789abcdef-DFW";
      const fetch = edge(async () =>
        originPage({
          headers: {
            "content-type": "text/html; charset=UTF-8",
            server: "cloudflare",
            "cf-error-type": "520",
            "cf-ray": ray,
          },
          body: "<p>fixture-origin-detail</p>",
        }),
      );
      await expect(assertAccess("owner")).rejects.toThrow("520");
      expect(fetch).toHaveBeenCalledTimes(1);
      expectObserved(matching);
      const line = JSON.stringify(
        info.mock.calls.filter(([entry]) => String(entry).includes(OBSERVED)),
      );
      for (const detail of [secret, ray, TITLE, "fixture-origin-detail"])
        expect(line).not.toContain(detail);
      expect(line).not.toContain('"owner"');
      expect(
        JSON.stringify([...warn.mock.calls, ...info.mock.calls]),
      ).not.toContain(secret);
    });

    it.each([
      [
        "another signed read",
        "chats:getChatById",
        { serviceKey: secret, id: "chat" },
      ],
      ["an unsigned suspension read", SUSPENSION_READ, { userId: "owner" }],
    ])("does not retry %s", async (_label, name, args) => {
      const fetch = edge(firstThenValue(null));
      await inRun(async (stop) => {
        await expect(
          runWithStartupSuspensionReadRecovery(
            () =>
              convexClient
                .getConvexClient()
                .query(makeFunctionReference<"query">(name), args),
            stop.controller.signal,
          ),
        ).rejects.toThrow("520");
      });
      expect(sends(fetch, name)).toBe(1);
      // Only the signed suspension read is observed.
      expectObserved();
    });

    it("does not retry a non-Production deployment", async () => {
      const fetch = transport(firstThenValue(null));
      await inRun(async (stop) => {
        await expect(firstCheck(stop.controller.signal)).rejects.toThrow("520");
      });
      expect(fetch).toHaveBeenCalledTimes(1);
      expectObserved();
    });

    it("does not recover after earlier reads spent the run's budget", async () => {
      const fetch = edge(async (path, attempt) =>
        path === SUSPENSION_READ
          ? attempt === 1
            ? originPage()
            : rpcValue(null)
          : Promise.reject(reset()),
      );
      let outcome: Awaited<ReturnType<typeof settle>> | undefined;
      await inRun(async (stop) => {
        await Promise.allSettled([
          convexClient
            .getConvexClient()
            .query(reference, { serviceKey: secret }),
          convexClient
            .getConvexClient()
            .query(reference, { serviceKey: secret }),
        ]);
        outcome = await settle(firstCheck(stop.controller.signal));
      });
      expect(sends(fetch, "localSandbox:listConnectionsForBackend")).toBe(4);
      expect(sends(fetch)).toBe(1);
      expect(outcome).toMatchObject({
        status: "rejected",
        reason: { message: expect.stringContaining("520") },
      });
      // Inside the allowed check, a refused reservation is still observed.
      expectObserved(matching);
      expect520Receipt();
    });

    it("ends a platform stop during backoff with the platform's own reason", async () => {
      const platform = new AbortController();
      const fetch = edge(async () => {
        cancelDuringBackoff(() => platform.abort("run cancelled"));
        return originPage();
      });
      let outcome: Awaited<ReturnType<typeof settle>> | undefined;
      await inRun(async (stop) => {
        outcome = await settle(firstCheck(stop.controller.signal));
      }, platform);
      expect(fetch).toHaveBeenCalledTimes(1);
      expect(outcome).toEqual({ status: "rejected", reason: "run cancelled" });
      expect(recoveries().map((entry) => entry.outcome)).toEqual([
        "scheduled",
        "canceled_or_deadline",
      ]);
      expectObserved();
    });

    it("does not continue startup when the retry resolves alongside a platform stop", async () => {
      const platform = new AbortController();
      const fetch = edge(async (_path, attempt) => {
        if (attempt === 1) return originPage();
        platform.abort("run cancelled");
        return rpcValue(null);
      });
      let outcome: Awaited<ReturnType<typeof settle>> | undefined;
      await inRun(async (stop) => {
        outcome = await settle(firstCheck(stop.controller.signal));
      }, platform);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(outcome).toEqual({ status: "rejected", reason: "run cancelled" });
    });

    it("ends a stalled retry at the existing deadline as a plain failure", () =>
      expectRetryDeadline(originPage, production));
  });
});

describe("Transient failures on Browser handoff reads in an Agent run", () => {
  const production = "https://convex.haiusercontent.com";
  const STATE = "browserHandoffs:getForBackend";
  const NOTES = "browserHandoffs:getExitNotesForBackend";
  let restoreClientUrl: string;
  beforeAll(() => {
    restoreClientUrl = convexClient.getConvexUrl();
  });
  afterAll(() => convexClient.setConvexUrl(restoreClientUrl));

  /** Synthetic page with the measured title, heading and script marker. */
  const edgePage = ({
    title = "DNS resolution error | convex.haiusercontent.com | Cloudflare",
    heading = '<span data-translate="error">Error</span>\n<span>1001</span>',
    script = "window._cf_translation = {};\nconst error = { errorCode: 1001, zone: 'fixture' };",
    status = 409,
    headers = {} as Record<string, string>,
  } = {}) => {
    const response = new Response(
      `<!DOCTYPE html><html lang="en-US"><head><title>${title}</title></head>` +
        `<body><div id="cf-wrapper"><h1 class="inline-block">${heading}</h1>` +
        `<p>Cloudflare could not resolve the requested host.</p>` +
        `<script>${script}</script></div></body></html>`,
      { status, headers },
    );
    // Edge headers were not retained; keep only those a case supplies, not
    // the constructor's default text/plain.
    if (!("content-type" in headers)) response.headers.delete("content-type");
    return response;
  };
  /** Production transport; the first send of `failing` reads answers `first`. */
  const transport = (
    first: () => Response,
    failing = [STATE, NOTES],
    respond: (path: string, attempt: number) => Response = (path) =>
      rpcValue(
        path === NOTES
          ? [{ id: "note", text: "Use the staging login" }]
          : path === STATE
            ? { state: "agent", runActive: true }
            : true,
      ),
  ) => {
    const attempts: Record<string, number> = {};
    globalThis.fetch = jest.fn(async (_url, init) => {
      const { path } = JSON.parse(String(init?.body));
      attempts[path] = (attempts[path] ?? 0) + 1;
      if (failing.includes(path) && attempts[path] === 1) return first();
      return respond(path, attempts[path]);
    });
    convexClient.setConvexUrl(production);
    return globalThis.fetch as jest.Mock;
  };
  const settle = (promise: Promise<unknown>) =>
    promise.then(
      () => ({ status: "fulfilled" as const }),
      (reason: unknown) => ({ status: "rejected" as const, reason }),
    );
  const sends = (fetch: jest.Mock, name: string) =>
    fetch.mock.calls.filter(
      ([, init]) => JSON.parse(String(init.body)).path === name,
    );
  const recoveries = () =>
    jsonEvents().filter(
      (entry) => entry.event === "convex_service_query_recovery",
    );
  const agentLong = (next: () => Promise<void>, signal?: AbortSignal) =>
    registeredMiddleware({
      task: "agent-long",
      signal: signal ?? new AbortController().signal,
      next,
    });
  /** A registered Browser owner, as the run's tools create it. */
  const owner = async () => {
    const sessions = new BrowserSessions({
      userId: "owner",
      chatId: "chat",
      runId: "run_fixture",
      agentId: "parent",
      serviceKey: secret,
    });
    await sessions.prepare({
      sandboxId: "fixture",
      commands: { run: async () => ({ exitCode: 0, stdout: "/usr/bin" }) },
    } as any);
    return sessions;
  };
  const guardedTool = (sessions: BrowserSessions) => {
    const execute = jest.fn(async () => "dispatched");
    const tools = sessions.guardTools({ browser: { execute } } as any);
    const run = () =>
      (tools.browser.execute as any)({}, { toolCallId: "call", messages: [] });
    return { execute, run };
  };
  const stateQuery = (signal?: AbortSignal) =>
    convexClient
      .getConvexClient(signal)
      .query(makeFunctionReference<"query">(STATE), {
        serviceKey: secret,
        userId: "owner",
        sessionId: "session",
      });

  it("keeps recovered Browser state out of first-attempt latency samples", async () => {
    let now = 1_800_000_000_000;
    jest.spyOn(Date, "now").mockImplementation(() => now);
    const fetch = transport(
      () => edgePage(),
      [STATE],
      () => {
        now += 3_000;
        return rpcValue({ state: "agent", runActive: true });
      },
    );
    const samples = () =>
      jsonEvents().filter(
        (entry) =>
          entry.event === "convex_browser_handoff_read_success_sampled",
      );
    await agentLong(async () => {
      const signal = new AbortController().signal;
      const state = { state: "agent", runActive: true };
      await expect(stateQuery(signal)).resolves.toEqual(state);
      expect(sends(fetch, STATE)).toHaveLength(2);
      expect(samples()).toEqual([]);
      await expect(stateQuery(signal)).resolves.toEqual(state);
      expect(sends(fetch, STATE)).toHaveLength(3);
      expect(samples()).toEqual([
        expect.objectContaining({
          read_kind: "state",
          sample_reason: "slow",
          headers_ms: 3_000,
        }),
      ]);
    });
  });

  it("recovers a Browser state read before dispatching the guarded tool once", async () => {
    const fetch = transport(() => edgePage());
    let result: unknown;
    let tool!: ReturnType<typeof guardedTool>;
    await agentLong(async () => {
      const sessions = await owner();
      tool = guardedTool(sessions);
      result = await tool.run();
      await sessions.cleanup();
    });
    expect(result).toBe("dispatched");
    expect(tool.execute).toHaveBeenCalledTimes(1);
    const bodies = sends(fetch, STATE).map(
      ([, init]) => JSON.parse(String(init.body)).args[0],
    );
    expect(bodies).toHaveLength(2);
    for (const body of bodies) {
      expect(body).toMatchObject({ userId: "owner" });
      expect(
        await verifyServiceArgs(
          { deployment: production, name: STATE, type: "query" },
          body,
          secret,
        ),
      ).toBe(true);
    }
    // The retry signs a new proof rather than replaying the first one.
    expect(bodies[0].serviceKey).not.toEqual(bodies[1].serviceKey);
    expect(recoveries()).toEqual([
      expect.objectContaining({
        function_name: STATE,
        outcome: "scheduled",
        reason: "cloudflare_1001_http_409",
        remaining_scope_retries: 1,
      }),
      expect.objectContaining({
        outcome: "response_received",
        reason: "cloudflare_1001_http_409",
      }),
    ]);
    // Browser reads keep their own receipts, without a DNS error line.
    expect(
      jsonEvents().filter(
        (entry) => entry.event === "convex_service_query_dns_error",
      ),
    ).toEqual([]);
    expect(
      JSON.stringify([...warn.mock.calls, ...info.mock.calls]),
    ).not.toContain(secret);
  });

  it("keeps a 503 Browser read closed without spending a retry or dispatching the tool", async () => {
    const fetch = transport(
      () =>
        new Response("PRIVATE upstream", {
          status: 503,
          headers: { "Retry-After": "120" },
        }),
    );
    await agentLong(async () => {
      const sessions = await owner();
      const tool = guardedTool(sessions);
      expect(await settle(tool.run())).toMatchObject({ status: "rejected" });
      expect(tool.execute).not.toHaveBeenCalled();
      await sessions.cleanup();
    });
    expect(sends(fetch, STATE)).toHaveLength(1);
    expect(recoveries()).toEqual([]);
    const receipts = jsonEvents().filter(
      (x) =>
        x.event === "convex_service_rpc_failed" && x.function_name === STATE,
    );
    expect(receipts).toEqual([
      expect.objectContaining({
        status_code: 503,
        query_503_retry_after_v1: true,
        query_503_cf_mitigated_v1: false,
      }),
    ]);
    expect(JSON.stringify(receipts)).not.toContain("PRIVATE");
  });

  it("recovers the exit-notes read and returns the saved notes", async () => {
    const fetch = transport(() => edgePage());
    let notes: unknown;
    await agentLong(async () => {
      const sessions = await owner();
      notes = await sessions.getExitNotes();
      await sessions.cleanup();
    });
    expect(notes).toEqual([{ id: "note", text: "Use the staging login" }]);
    expect(sends(fetch, NOTES)).toHaveLength(2);
  });

  it("fails closed when the one retry also gets the edge error", async () => {
    const fetch = transport(
      () => edgePage(),
      [],
      (path) =>
        path === STATE || path === NOTES ? edgePage() : rpcValue(true),
    );
    let tool!: ReturnType<typeof guardedTool>;
    const outcomes: unknown[] = [];
    await agentLong(async () => {
      const sessions = await owner();
      tool = guardedTool(sessions);
      outcomes.push(await settle(tool.run()));
      outcomes.push(await settle(sessions.getExitNotes()));
      await sessions.cleanup();
    });
    expect(outcomes).toEqual([
      expect.objectContaining({ status: "rejected" }),
      expect.objectContaining({ status: "rejected" }),
    ]);
    expect(tool.execute).not.toHaveBeenCalled();
    expect(sends(fetch, STATE)).toHaveLength(2);
    expect(sends(fetch, NOTES)).toHaveLength(2);
  });

  it.each([
    ["the heading alone", { script: "window._cf_translation = {};" }],
    ["the script property alone", { heading: "Something went wrong" }],
    [
      "Cloudflare's HTML headers",
      {
        headers: {
          "content-type": "text/html; charset=UTF-8",
          server: "cloudflare",
        },
      },
    ],
  ])("accepts the page with %s", async (_label, page) => {
    const fetch = transport(() => edgePage(page));
    await agentLong(async () => {
      await expect(stateQuery()).resolves.toEqual({
        state: "agent",
        runActive: true,
      });
    });
    expect(sends(fetch, STATE)).toHaveLength(2);
  });

  it.each([
    ["HTTP 530", () => edgePage({ status: 530 })],
    ["HTTP 401", () => edgePage({ status: 401 })],
    ["HTTP 403", () => edgePage({ status: 403 })],
    ["HTTP 429", () => edgePage({ status: 429 })],
    [
      "an application 409",
      () => new Response('{"code":"Conflict"}', { status: 409 }),
    ],
    [
      "the markers outside an HTML document",
      () => {
        const response = new Response(
          "not an HTML document: <title>DNS resolution error | convex.haiusercontent.com | Cloudflare</title><h1>Error 1001</h1>",
          { status: 409 },
        );
        response.headers.delete("content-type");
        return response;
      },
    ],
    [
      "another host's title",
      () =>
        edgePage({ title: "DNS resolution error | example.com | Cloudflare" }),
    ],
    [
      "extra title text",
      () =>
        edgePage({
          title:
            "DNS resolution error | convex.haiusercontent.com | Cloudflare (cached)",
        }),
    ],
    [
      "a second title",
      () =>
        edgePage({
          heading:
            "Error 1001</h1><title>DNS resolution error | convex.haiusercontent.com | Cloudflare</title><h1>",
        }),
    ],
    [
      "Error 1016 markers",
      () =>
        edgePage({
          heading: "<span>Error</span> <span>1016</span>",
          script: "const error = { errorCode: 1016 };",
        }),
    ],
    [
      "near-miss markers",
      () =>
        edgePage({
          heading: "Error 10010",
          script: "const error = { myerrorCode: 1001, errorCode: 10010 };",
        }),
    ],
    [
      "the marker outside a script",
      () =>
        edgePage({
          heading: "<span>Details: errorCode: 1001,</span>",
          script: "window._cf_translation = {};",
        }),
    ],
    [
      "a script expression in place of a literal error code",
      () =>
        edgePage({
          heading: "Something went wrong",
          script: "const error = { errorCode: 1001 - 2 };",
        }),
    ],
    [
      "a JSON content type",
      () => edgePage({ headers: { "content-type": "application/json" } }),
    ],
    [
      "another server",
      () => edgePage({ headers: { server: "convex-backend" } }),
    ],
    [
      "a contradictory Cloudflare error header",
      () => edgePage({ headers: { "cf-error-type": "1016" } }),
    ],
    [
      "an oversized body",
      () => edgePage({ script: `errorCode: 1001;/*${"x".repeat(70_000)}*/` }),
    ],
  ])("does not retry %s", async (_label, page) => {
    const fetch = transport(page);
    await agentLong(async () => {
      await expect(stateQuery()).rejects.toThrow();
    });
    expect(sends(fetch, STATE)).toHaveLength(1);
    expect(recoveries()).toEqual([]);
  });

  const outsideAgentLong: Array<
    [string, (read: () => Promise<unknown>) => Promise<unknown>]
  > = [
    [
      "a subagent run",
      (read) =>
        registeredMiddleware({
          task: "hackerai-subagent",
          signal: new AbortController().signal,
          next: read,
        }),
    ],
    ["a web request scope", (read) => runWithServiceQueryRecovery(read)],
    ["no scope", (read) => read()],
    [
      "the run's startup check",
      (read) =>
        agentLong(async () => {
          await runWithStartupSuspensionReadRecovery(
            read,
            new AbortController().signal,
          );
        }),
    ],
  ];
  it.each(outsideAgentLong)("does not retry in %s", async (_label, scope) => {
    const fetch = transport(() => edgePage());
    await expect(scope(() => stateQuery())).rejects.toThrow();
    expect(sends(fetch, STATE)).toHaveLength(1);
  });

  it.each([
    [
      "an unsigned read",
      () =>
        convexClient
          .getConvexClient()
          .query(makeFunctionReference<"query">(STATE), { sessionId: "s" }),
      STATE,
    ],
    [
      "another recoverable read",
      () =>
        convexClient
          .getConvexClient()
          .query(makeFunctionReference<"query">("chats:getChatById"), {
            serviceKey: secret,
            id: "chat",
          }),
      "chats:getChatById",
    ],
  ])("does not retry %s", async (_label, read, name) => {
    const fetch = transport(() => edgePage(), [name]);
    await agentLong(async () => {
      await expect(read()).rejects.toThrow();
    });
    expect(sends(fetch, name)).toHaveLength(1);
  });

  it("does not retry a non-Production deployment", async () => {
    const fetch = transport(() => edgePage());
    convexClient.setConvexUrl(deployment);
    await agentLong(async () => {
      await expect(stateQuery()).rejects.toThrow();
    });
    expect(sends(fetch, STATE)).toHaveLength(1);
  });

  it("does not retry a request using a method other than POST", async () => {
    const http = jest.fn(async () => edgePage());
    const fetch = createServiceFetch(production, http);
    await agentLong(async () => {
      const response = await fetch(`${production}/api/query`, {
        method: "PUT",
        body: JSON.stringify({
          path: STATE,
          format: "convex_encoded_json",
          args: [{ serviceKey: secret, userId: "owner", sessionId: "session" }],
        }),
      });
      expect(response.status).toBe(409);
    });
    expect(http).toHaveBeenCalledTimes(1);
  });

  it("shares the run's two extra reads with transport recoveries", async () => {
    const goal = makeFunctionReference<"query">("agentGoals:getForBackend");
    const fetch = transport(() => edgePage(), [STATE, NOTES]);
    (fetch as jest.Mock).mockImplementationOnce(async () => {
      throw reset();
    });
    await agentLong(async () => {
      // A reset spends one; the edge error on the state read spends the other.
      await convexClient.getConvexClient().query(goal, { serviceKey: secret });
      await expect(stateQuery()).resolves.toMatchObject({ state: "agent" });
      // The notes read's edge error now reaches the SDK unchanged.
      await expect(
        convexClient
          .getConvexClient()
          .query(makeFunctionReference<"query">(NOTES), {
            serviceKey: secret,
            userId: "owner",
            sessionId: "session",
          }),
      ).rejects.toThrow("DNS resolution error");
    });
    expect(sends(fetch, STATE)).toHaveLength(2);
    expect(sends(fetch, NOTES)).toHaveLength(1);
    expect(recoveries().map((entry) => entry.reason)).toEqual([
      undefined,
      undefined,
      "cloudflare_1001_http_409",
      "cloudflare_1001_http_409",
    ]);
  });

  it("starts no retry when the run stops during backoff", async () => {
    const platform = new AbortController();
    const fetch = transport(() => {
      cancelDuringBackoff(() => platform.abort(new Error("run cancelled")));
      return edgePage();
    });
    await agentLong(async () => {
      await expect(stateQuery()).rejects.toThrow("run cancelled");
    }, platform.signal);
    expect(sends(fetch, STATE)).toHaveLength(1);
    expect(recoveries().map((entry) => entry.outcome)).toEqual([
      "scheduled",
      "canceled_or_deadline",
    ]);
  });

  it("honors the reader's own cancellation during backoff", async () => {
    const reader = new AbortController();
    const fetch = transport(() => {
      cancelDuringBackoff(() => reader.abort(new Error("tool aborted")));
      return edgePage();
    });
    await agentLong(async () => {
      await expect(stateQuery(reader.signal)).rejects.toThrow("tool aborted");
    });
    expect(sends(fetch, STATE)).toHaveLength(1);
  });

  it("rejects a retry response that finishes after the run stops", async () => {
    const platform = new AbortController();
    const fetch = transport(
      () => edgePage(),
      [STATE],
      () => {
        platform.abort(new Error("run cancelled"));
        return rpcValue({ state: "agent", runActive: true });
      },
    );
    await agentLong(async () => {
      await expect(stateQuery()).rejects.toThrow("run cancelled");
    }, platform.signal);
    expect(sends(fetch, STATE)).toHaveLength(2);
    expect(recoveries().map((entry) => entry.outcome)).toEqual([
      "scheduled",
      "canceled_or_deadline",
    ]);
  });

  it("does not recover a detached read that fails after the run ended", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fetch = transport(() => edgePage());
    (fetch as jest.Mock).mockImplementationOnce(async () => {
      await gate;
      return edgePage();
    });
    let detached!: Promise<unknown>;
    await agentLong(async () => {
      detached = settle(stateQuery());
    });
    release();
    await expect(detached).resolves.toMatchObject({ status: "rejected" });
    expect(sends(fetch, STATE)).toHaveLength(1);
  });

  describe("on a Cloudflare 520 during a Browser handoff read", () => {
    const title =
      "haiusercontent.com | 520: Web server is returning an unknown error";
    const page = (headers: Record<string, string> = {}, heading = title) =>
      new Response(`<!DOCTYPE html><html><title>${heading}</title></html>`, {
        status: 520,
        headers: { "content-type": "text/html", ...headers },
      });

    it("rechecks state before dispatch, charging the shared budget", async () => {
      const fetch = transport(() => page(), [STATE]);
      await agentLong(async () => {
        const sessions = await owner();
        const tool = guardedTool(sessions);
        await expect(tool.run()).resolves.toBe("dispatched");
        expect(tool.execute).toHaveBeenCalledTimes(1);
        await sessions.cleanup();
      });
      expect(sends(fetch, STATE)).toHaveLength(2);
      expect(recoveries()).toEqual([
        expect.objectContaining({
          reason: "cloudflare_http_520",
          outcome: "scheduled",
          remaining_scope_retries: 1,
        }),
        expect.objectContaining({
          reason: "cloudflare_http_520",
          outcome: "response_received",
        }),
      ]);
    });

    it.each([
      ["a mismatched status header", () => page({ "cf-error-type": "524" })],
      [
        "a non-HTML response",
        () => page({ "content-type": "application/json" }),
      ],
      ["a second title", () => page({}, title + "</title><title>" + title)],
      ["a challenge", () => page({ "cf-mitigated": "challenge" })],
      ["retry guidance", () => page({ "retry-after": "2" })],
      [
        "another origin",
        () => page({}, "Other | 520: Web server is returning an unknown error"),
      ],
    ] as const)("does not retry %s", async (_label, failure) => {
      const fetch = transport(failure, [STATE, NOTES]);
      await agentLong(async () => {
        await expect(stateQuery()).rejects.toThrow();
        const sessions = await owner();
        await expect(sessions.getExitNotes()).rejects.toThrow();
        await sessions.cleanup();
      });
      expect(sends(fetch, STATE)).toHaveLength(1);
      expect(sends(fetch, NOTES)).toHaveLength(1);
      expect(recoveries()).toEqual([]);
    });

    it("returns saved instructions after one freshly signed exit-notes retry", async () => {
      const fetch = transport(() => page(), [NOTES]);
      await agentLong(async () => {
        const sessions = await owner();
        await expect(sessions.getExitNotes()).resolves.toEqual([
          { id: "note", text: "Use the staging login" },
        ]);
        await sessions.cleanup();
      });
      const proofs = sends(fetch, NOTES).map(
        ([, init]) => JSON.parse(String(init.body)).args[0],
      );
      expect(
        JSON.stringify([...warn.mock.calls, ...info.mock.calls]),
      ).not.toContain(secret);
      expect(proofs).toHaveLength(2);
      for (const proof of proofs) {
        expect(
          await verifyServiceArgs(
            { deployment: production, name: NOTES, type: "query" },
            proof,
            secret,
          ),
        ).toBe(true);
      }
      expect(proofs[0].serviceKey).not.toEqual(proofs[1].serviceKey);
      expect(recoveries()).toEqual([
        expect.objectContaining({
          function_name: NOTES,
          reason: "cloudflare_http_520",
          outcome: "scheduled",
          remaining_scope_retries: 1,
        }),
        expect.objectContaining({ outcome: "response_received" }),
      ]);
    });

    it("cancels the exit-notes retry during backoff", async () => {
      const platform = new AbortController();
      const fetch = transport(() => {
        cancelDuringBackoff(() => platform.abort(new Error("run cancelled")));
        return page();
      }, [NOTES]);
      await agentLong(async () => {
        const sessions = await owner();
        await expect(sessions.getExitNotes()).rejects.toThrow("run cancelled");
        await sessions.cleanup();
      }, platform.signal);
      expect(sends(fetch, NOTES)).toHaveLength(1);
      expect(recoveries().map((r) => r.outcome)).toEqual([
        "scheduled",
        "canceled_or_deadline",
      ]);
    });

    it.each(outsideAgentLong)(
      "does not retry exit notes in %s",
      async (_label, scope) => {
        const fetch = transport(() => page(), [NOTES]);
        const sessions = await owner();
        await expect(scope(() => sessions.getExitNotes())).rejects.toThrow();
        await sessions.cleanup();
        expect(sends(fetch, NOTES)).toHaveLength(1);
        expect(recoveries()).toEqual([]);
      },
    );

    it("fails closed on repeated 520s and shares the two retries across concurrent reads", async () => {
      const fetch = transport(
        () => page(),
        [],
        (path) => (path === NOTES ? page() : rpcValue(true)),
      );
      await agentLong(async () => {
        const sessions = await owner();
        const results = await Promise.allSettled([
          sessions.getExitNotes(),
          sessions.getExitNotes(),
          sessions.getExitNotes(),
        ]);
        expect(results.map((r) => r.status)).toEqual([
          "rejected",
          "rejected",
          "rejected",
        ]);
        await sessions.cleanup();
      });
      expect(sends(fetch, NOTES)).toHaveLength(5);
      expect(
        recoveries().filter((r) => r.outcome === "scheduled"),
      ).toHaveLength(2);
    });

    it("does not stack transport retries after the shared state and notes recoveries", async () => {
      const fetch = transport(
        () => page(),
        [STATE, NOTES],
        (path) => {
          if (path === NOTES) throw reset();
          if (path === STATE)
            throw new TypeError("fetch failed", {
              cause: withTimeoutCause("UND_ERR_CONNECT_TIMEOUT"),
            });
          return rpcValue(true);
        },
      );
      await agentLong(async () => {
        const sessions = await owner();
        const tool = guardedTool(sessions);
        await expect(tool.run()).rejects.toThrow();
        expect(tool.execute).not.toHaveBeenCalled();
        await expect(sessions.getExitNotes()).rejects.toThrow();
        await sessions.cleanup();
      });
      expect(sends(fetch, STATE)).toHaveLength(2);
      expect(sends(fetch, NOTES)).toHaveLength(2);
      expect(recoveries().map((x) => x.outcome)).toEqual([
        "scheduled",
        "exhausted",
        "scheduled",
        "exhausted",
      ]);
      expect(
        recoveries()
          .filter((r) => r.outcome === "scheduled")
          .map((r) => r.remaining_scope_retries),
      ).toEqual([1, 0]);
    });
  });

  describe("on Cloudflare's HTTP 524 for the Browser state read", () => {
    const RAY = "8f3a1b2c4d5e6f70-IAD";
    /**
     * The measured receipt: status 524 and a valid edge ray. The incident
     * retained no body or other headers, so the body is opaque here.
     */
    const timeout524 = ({
      status = 524,
      headers = { "cf-ray": RAY } as Record<string, string>,
      body = "opaque edge body",
    } = {}) => {
      const response = new Response(body, { status, headers });
      if (!("content-type" in headers)) response.headers.delete("content-type");
      return response;
    };
    const reasons = () => recoveries().map((entry) => entry.reason);
    const outcomes = () => recoveries().map((entry) => entry.outcome);

    it("recovers once with a fresh proof before dispatching the guarded tool once", async () => {
      const fetch = transport(() => timeout524(), [STATE]);
      let result: unknown;
      let tool!: ReturnType<typeof guardedTool>;
      await agentLong(async () => {
        const sessions = await owner();
        tool = guardedTool(sessions);
        result = await tool.run();
        await sessions.cleanup();
      });
      expect(result).toBe("dispatched");
      expect(tool.execute).toHaveBeenCalledTimes(1);
      const bodies = sends(fetch, STATE).map(
        ([, init]) => JSON.parse(String(init.body)).args[0],
      );
      expect(bodies).toHaveLength(2);
      for (const body of bodies) {
        expect(
          await verifyServiceArgs(
            { deployment: production, name: STATE, type: "query" },
            body,
            secret,
          ),
        ).toBe(true);
      }
      expect(bodies[0].serviceKey).not.toEqual(bodies[1].serviceKey);
      expect(recoveries()).toEqual([
        expect.objectContaining({
          function_name: STATE,
          outcome: "scheduled",
          reason: "cloudflare_http_524",
          remaining_scope_retries: 1,
        }),
        expect.objectContaining({
          outcome: "response_received",
          reason: "cloudflare_http_524",
        }),
      ]);
      const logs = JSON.stringify([...warn.mock.calls, ...info.mock.calls]);
      expect(logs).not.toContain(secret);
      expect(logs).not.toContain("opaque edge body");
    });

    it.each([
      ["no body", { body: "" }],
      [
        "Cloudflare's own headers and an HTML page",
        {
          headers: {
            "cf-ray": RAY,
            server: "cloudflare",
            "cf-error-type": "524",
            "content-type": "text/html; charset=UTF-8",
          },
          body: "<!DOCTYPE html><title>A timeout occurred</title>",
        },
      ],
    ])("accepts the receipt with %s", async (_label, page) => {
      const fetch = transport(() => timeout524(page), [STATE]);
      await agentLong(async () => {
        await expect(stateQuery()).resolves.toMatchObject({ state: "agent" });
      });
      expect(sends(fetch, STATE)).toHaveLength(2);
      expect(reasons()).toEqual(["cloudflare_http_524", "cloudflare_http_524"]);
    });

    const rayed = (ray: string) => () =>
      timeout524({ headers: { "cf-ray": ray } });
    it.each([
      ["HTTP 522", () => timeout524({ status: 522 })],
      ["HTTP 504", () => timeout524({ status: 504 })],
      ["HTTP 502", () => timeout524({ status: 502 })],
      [
        "an application error on HTTP 200",
        () =>
          new Response(
            JSON.stringify({ status: "error", errorMessage: "Not found" }),
            { status: 200, headers: { "cf-ray": RAY } },
          ),
      ],
      ["an auth error on HTTP 401", () => timeout524({ status: 401 })],
      ["no cf-ray", () => timeout524({ headers: {} })],
      ["a 15-digit ray", rayed("8f3a1b2c4d5e6f7-IAD")],
      ["a non-hex ray", rayed("8f3a1b2c4d5e6fzz-IAD")],
      ["an uppercase-hex ray", rayed("8F3A1B2C4D5E6F70-IAD")],
      ["a four-letter colo", rayed("8f3a1b2c4d5e6f70-IADX")],
      ["a digit in the colo", rayed("8f3a1b2c4d5e6f70-IA1")],
      ["a ray without a colo", rayed("8f3a1b2c4d5e6f70")],
      ["two joined rays", rayed(`${RAY}, 8f3a1b2c4d5e6f71-IAD`)],
      [
        "a Retry-After header",
        () => timeout524({ headers: { "cf-ray": RAY, "retry-after": "1" } }),
      ],
      [
        "another server",
        () => timeout524({ headers: { "cf-ray": RAY, server: "convex" } }),
      ],
      [
        "a contrary Cloudflare error type",
        () =>
          timeout524({ headers: { "cf-ray": RAY, "cf-error-type": "520" } }),
      ],
      [
        "a challenge",
        () =>
          timeout524({
            headers: { "cf-ray": RAY, "cf-mitigated": "challenge" },
          }),
      ],
    ])("does not retry %s", async (_label, page) => {
      const fetch = transport(page, [STATE]);
      await agentLong(async () => {
        await expect(stateQuery()).rejects.toThrow();
      });
      expect(sends(fetch, STATE)).toHaveLength(1);
      expect(recoveries()).toEqual([]);
    });

    it.each(outsideAgentLong)("does not retry in %s", async (_label, scope) => {
      const fetch = transport(() => timeout524(), [STATE]);
      await expect(scope(() => stateQuery())).rejects.toThrow();
      expect(sends(fetch, STATE)).toHaveLength(1);
    });

    it.each([
      [
        "the exit-notes read",
        () =>
          convexClient
            .getConvexClient()
            .query(makeFunctionReference<"query">(NOTES), {
              serviceKey: secret,
              userId: "owner",
              sessionId: "session",
            }),
        NOTES,
      ],
      [
        "an unsigned state read",
        () =>
          convexClient
            .getConvexClient()
            .query(makeFunctionReference<"query">(STATE), { sessionId: "s" }),
        STATE,
      ],
      [
        "another recoverable read",
        () =>
          convexClient
            .getConvexClient()
            .query(makeFunctionReference<"query">("chats:getChatById"), {
              serviceKey: secret,
              id: "chat",
            }),
        "chats:getChatById",
      ],
    ])("does not retry %s", async (_label, read, name) => {
      const fetch = transport(() => timeout524(), [name]);
      await agentLong(async () => {
        await expect(read()).rejects.toThrow();
      });
      expect(sends(fetch, name)).toHaveLength(1);
      expect(recoveries()).toEqual([]);
    });

    it("does not retry a non-Production deployment", async () => {
      const fetch = transport(() => timeout524(), [STATE]);
      convexClient.setConvexUrl(deployment);
      await agentLong(async () => {
        await expect(stateQuery()).rejects.toThrow();
      });
      expect(sends(fetch, STATE)).toHaveLength(1);
    });

    it("blocks the tool if ownership ended during the timed-out read", async () => {
      const fetch = transport(
        () => timeout524(),
        [STATE],
        (path) =>
          rpcValue(
            path === STATE ? { state: "agent", runActive: false } : true,
          ),
      );
      await agentLong(async () => {
        const sessions = await owner();
        const tool = guardedTool(sessions);
        await expect(tool.run()).rejects.toThrow(
          "Browser session ownership has ended.",
        );
        expect(tool.execute).not.toHaveBeenCalled();
        await sessions.cleanup();
      });
      expect(sends(fetch, STATE)).toHaveLength(2);
    });

    it("fails closed without stacking when the retry also gets a 524", async () => {
      const fetch = transport(
        () => timeout524(),
        [],
        (path) => (path === STATE ? timeout524() : rpcValue(true)),
      );
      let tool!: ReturnType<typeof guardedTool>;
      let outcome: unknown;
      await agentLong(async () => {
        const sessions = await owner();
        tool = guardedTool(sessions);
        outcome = await settle(tool.run());
        await sessions.cleanup();
      });
      expect(outcome).toMatchObject({ status: "rejected" });
      expect(tool.execute).not.toHaveBeenCalled();
      expect(sends(fetch, STATE)).toHaveLength(2);
      expect(outcomes()).toEqual(["scheduled", "response_received"]);
    });

    it("does not retry a 524 that answered a transport recovery", async () => {
      const fetch = transport(
        () => timeout524(),
        [],
        (path, attempt) => {
          if (path !== STATE) return rpcValue(true);
          if (attempt === 1) throw reset();
          return timeout524();
        },
      );
      await agentLong(async () => {
        await expect(stateQuery()).rejects.toThrow();
      });
      expect(sends(fetch, STATE)).toHaveLength(2);
      expect(reasons()).toEqual([undefined, undefined]);
    });

    it("does not recover after earlier reads spent the run's budget", async () => {
      const goal = makeFunctionReference<"query">("agentGoals:getForBackend");
      const fetch = transport(() => timeout524(), [STATE]);
      (fetch as jest.Mock)
        .mockImplementationOnce(async () => {
          throw reset();
        })
        .mockImplementationOnce(async () => rpcValue(null))
        .mockImplementationOnce(async () => {
          throw reset();
        });
      await agentLong(async () => {
        const client = convexClient.getConvexClient();
        await client.query(goal, { serviceKey: secret });
        await client.query(goal, { serviceKey: secret });
        await expect(stateQuery()).rejects.toThrow();
      });
      expect(sends(fetch, STATE)).toHaveLength(1);
      expect(reasons()).toEqual([undefined, undefined, undefined, undefined]);
    });

    it("starts no retry when the run stops during backoff", async () => {
      const platform = new AbortController();
      const fetch = transport(() => {
        cancelDuringBackoff(() => platform.abort(new Error("run cancelled")));
        return timeout524();
      }, [STATE]);
      await agentLong(async () => {
        await expect(stateQuery()).rejects.toThrow("run cancelled");
      }, platform.signal);
      expect(sends(fetch, STATE)).toHaveLength(1);
      expect(outcomes()).toEqual(["scheduled", "canceled_or_deadline"]);
    });

    it("ends a stalled retry at the existing deadline as a plain failure", async () => {
      const deadline = new AbortController();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const spy = jest
        .spyOn(AbortSignal, "timeout")
        .mockImplementation((ms) =>
          ms === 1_500 ? deadline.signal : timeout(ms),
        );
      const fetch = transport(
        () => timeout524(),
        [STATE],
        () => rpcValue(null),
      );
      (fetch as jest.Mock)
        .mockImplementationOnce(async () => timeout524())
        .mockImplementationOnce(
          (_url, init: RequestInit) =>
            new Promise<Response>((_resolve, reject) => {
              const signal = init.signal!;
              signal.addEventListener("abort", () => reject(signal.reason), {
                once: true,
              });
              deadline.abort(new DOMException("Timeout", "TimeoutError"));
            }),
        );
      await agentLong(async () => {
        await expect(stateQuery()).rejects.toThrow(/timeout/i);
      });
      expect(spy).toHaveBeenCalledWith(1_500);
      expect(sends(fetch, STATE)).toHaveLength(2);
      expect(outcomes()).toEqual(["scheduled", "canceled_or_deadline"]);
    });
  });

  describe("on a connect timeout before headers for the Browser state read", () => {
    /** Native undici connect timeout: no response, no status. */
    const connectTimeout = (code = "UND_ERR_CONNECT_TIMEOUT") =>
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("Connect Timeout Error"), { code }),
      });
    const timingOut =
      (failure: () => Error = connectTimeout) =>
      () => {
        throw failure();
      };
    const outcomes = () => recoveries().map((entry) => entry.outcome);

    it("recovers once with a fresh proof, then dispatches the guarded tool once", async () => {
      const fetch = transport(timingOut(), [STATE]);
      let result: unknown;
      let tool!: ReturnType<typeof guardedTool>;
      await agentLong(async () => {
        const sessions = await owner();
        tool = guardedTool(sessions);
        result = await tool.run();
        await sessions.cleanup();
      });
      expect(result).toBe("dispatched");
      expect(tool.execute).toHaveBeenCalledTimes(1);
      const stateSends = fetch.mock.calls.flatMap(([, init], index) =>
        JSON.parse(String(init.body)).path === STATE ? [index] : [],
      );
      expect(stateSends).toHaveLength(2);
      // The tool runs only after the recovered state read, not alongside it.
      expect(tool.execute.mock.invocationCallOrder[0]).toBeGreaterThan(
        fetch.mock.invocationCallOrder[stateSends[1]],
      );
      const bodies = stateSends.map(
        (index) => JSON.parse(String(fetch.mock.calls[index][1].body)).args[0],
      );
      for (const body of bodies) {
        expect(
          await verifyServiceArgs(
            { deployment: production, name: STATE, type: "query" },
            body,
            secret,
          ),
        ).toBe(true);
      }
      expect(bodies[0].serviceKey).not.toEqual(bodies[1].serviceKey);
      expect(outcomes()).toEqual(["scheduled", "response_received"]);
    });

    it("blocks the tool if ownership ended during the timed-out read", async () => {
      const fetch = transport(timingOut(), [STATE], (path) =>
        rpcValue(path === STATE ? { state: "agent", runActive: false } : true),
      );
      await agentLong(async () => {
        const sessions = await owner();
        const tool = guardedTool(sessions);
        await expect(tool.run()).rejects.toThrow(
          "Browser session ownership has ended.",
        );
        expect(tool.execute).not.toHaveBeenCalled();
        await sessions.cleanup();
      });
      expect(sends(fetch, STATE)).toHaveLength(2);
    });

    it("fails closed without stacking when the retry also times out", async () => {
      const fetch = transport(timingOut(), [], (path) => {
        if (path === STATE) throw connectTimeout();
        return rpcValue(true);
      });
      let tool!: ReturnType<typeof guardedTool>;
      let outcome: unknown;
      await agentLong(async () => {
        const sessions = await owner();
        tool = guardedTool(sessions);
        outcome = await settle(tool.run());
        await sessions.cleanup();
      });
      expect(outcome).toMatchObject({ status: "rejected" });
      expect(tool.execute).not.toHaveBeenCalled();
      expect(sends(fetch, STATE)).toHaveLength(2);
      expect(outcomes()).toEqual(["scheduled", "exhausted"]);
    });

    it("does not retry a timeout that answered a reset's recovery", async () => {
      const fetch = transport(timingOut(), [], (path, attempt) => {
        if (path !== STATE) return rpcValue(true);
        throw attempt === 1 ? reset() : connectTimeout();
      });
      await agentLong(async () => {
        await expect(stateQuery()).rejects.toThrow("fetch failed");
      });
      expect(sends(fetch, STATE)).toHaveLength(2);
    });

    it("shares the run's two extra reads with other recoveries", async () => {
      const goal = makeFunctionReference<"query">("agentGoals:getForBackend");
      const fetch = transport(timingOut(), [], (path, attempt) => {
        if (path === STATE && attempt !== 2) throw connectTimeout();
        if (path !== STATE && attempt === 1) throw reset();
        return rpcValue(path === STATE ? { state: "agent" } : null);
      });
      await agentLong(async () => {
        // A goal reset spends one; the state timeout spends the other.
        await convexClient
          .getConvexClient()
          .query(goal, { serviceKey: secret });
        await expect(stateQuery()).resolves.toMatchObject({ state: "agent" });
        // A later state timeout reaches the SDK unchanged.
        await expect(stateQuery()).rejects.toThrow("fetch failed");
      });
      expect(sends(fetch, STATE)).toHaveLength(3);
      expect(outcomes()).toEqual([
        "scheduled",
        "response_received",
        "scheduled",
        "response_received",
      ]);
    });

    it("does not recover after earlier reads spent the run's budget", async () => {
      const goal = makeFunctionReference<"query">("agentGoals:getForBackend");
      const fetch = transport(timingOut(), [], (path, attempt) => {
        if (path === STATE) throw connectTimeout();
        if (attempt % 2 === 1) throw reset();
        return rpcValue(null);
      });
      await agentLong(async () => {
        const client = convexClient.getConvexClient();
        await client.query(goal, { serviceKey: secret });
        await client.query(goal, { serviceKey: secret });
        await expect(stateQuery()).rejects.toThrow("fetch failed");
      });
      expect(sends(fetch, STATE)).toHaveLength(1);
    });

    it("starts no retry when the run stops during backoff", async () => {
      const platform = new AbortController();
      const fetch = transport(() => {
        cancelDuringBackoff(() => platform.abort(new Error("run cancelled")));
        throw connectTimeout();
      }, [STATE]);
      await agentLong(async () => {
        await expect(stateQuery()).rejects.toThrow("run cancelled");
      }, platform.signal);
      expect(sends(fetch, STATE)).toHaveLength(1);
      expect(outcomes()).toEqual(["scheduled", "canceled_or_deadline"]);
    });

    it.each(outsideAgentLong)("does not retry in %s", async (_label, scope) => {
      const fetch = transport(timingOut(), [STATE]);
      await expect(scope(() => stateQuery())).rejects.toThrow();
      expect(sends(fetch, STATE)).toHaveLength(1);
    });

    const notesQuery = () =>
      convexClient
        .getConvexClient()
        .query(makeFunctionReference<"query">(NOTES), {
          serviceKey: secret,
          userId: "owner",
          sessionId: "session",
        });
    it.each([
      ["the exit-notes read", NOTES, timingOut(), notesQuery],
      [
        "an unsigned state read",
        STATE,
        timingOut(),
        () =>
          convexClient
            .getConvexClient()
            .query(makeFunctionReference<"query">(STATE), { sessionId: "s" }),
      ],
      [
        "another recoverable read",
        "chats:getChatById",
        timingOut(),
        () =>
          convexClient
            .getConvexClient()
            .query(makeFunctionReference<"query">("chats:getChatById"), {
              serviceKey: secret,
              id: "chat",
            }),
      ],
      [
        "the same code after headers",
        STATE,
        () => {
          const partial = new Response('{"status":"success","value":');
          jest.spyOn(partial, "text").mockRejectedValue(connectTimeout());
          return partial;
        },
        stateQuery,
      ],
      [
        "an ordinary Error",
        STATE,
        timingOut(
          () =>
            new Error("fetch failed", {
              cause: Object.assign(new Error("timeout"), {
                code: "UND_ERR_CONNECT_TIMEOUT",
              }),
            }),
        ),
        stateQuery,
      ],
      [
        "the code on the error, not its cause",
        STATE,
        timingOut(() =>
          Object.assign(new TypeError("fetch failed"), {
            code: "UND_ERR_CONNECT_TIMEOUT",
          }),
        ),
        stateQuery,
      ],
      [
        "a terminated request",
        STATE,
        timingOut(
          () =>
            new TypeError("terminated", {
              cause: Object.assign(new Error("timeout"), {
                code: "UND_ERR_CONNECT_TIMEOUT",
              }),
            }),
        ),
        stateQuery,
      ],
      [
        "a headers timeout",
        STATE,
        timingOut(() => connectTimeout("UND_ERR_HEADERS_TIMEOUT")),
        stateQuery,
      ],
      [
        "the goal read's ETIMEDOUT",
        STATE,
        timingOut(() => connectTimeout("ETIMEDOUT")),
        stateQuery,
      ],
    ] as const)("does not retry %s", async (_label, name, first, read) => {
      const fetch = transport(first, [name]);
      await agentLong(async () => {
        await expect(read()).rejects.toThrow();
      });
      expect(sends(fetch, name)).toHaveLength(1);
      expect(recoveries()).toEqual([]);
    });

    it("does not retry a non-Production deployment", async () => {
      const fetch = transport(timingOut(), [STATE]);
      convexClient.setConvexUrl(deployment);
      await agentLong(async () => {
        await expect(stateQuery()).rejects.toThrow("fetch failed");
      });
      expect(sends(fetch, STATE)).toHaveLength(1);
    });

    it.each([
      ["PUT", "query"],
      ["POST", "mutation"],
    ])("does not retry a %s to /api/%s", async (method, endpoint) => {
      const http = jest.fn(timingOut());
      const fetch = createServiceFetch(production, http);
      await agentLong(async () => {
        await expect(
          fetch(`${production}/api/${endpoint}`, {
            method,
            body: JSON.stringify({
              path: STATE,
              format: "convex_encoded_json",
              args: [
                { serviceKey: secret, userId: "owner", sessionId: "session" },
              ],
            }),
          }),
        ).rejects.toThrow("fetch failed");
      });
      expect(http).toHaveBeenCalledTimes(1);
    });
  });

  describe("on Convex's InternalServerError during a Browser handoff read", () => {
    const REASON = "convex_internal_http_503";
    const BODY =
      '{"code":"InternalServerError","message":"Your request couldn\'t be completed. Try again later."}';
    /** The state read also recovers from the same body on HTTP 500; notes do not. */
    const stateReasons = [
      [503, REASON],
      [500, "convex_internal_http_500"],
    ] as const;
    /** The measured body, byte for byte, with only the headers a case supplies. */
    const internal503 = ({
      status = 503,
      headers = {} as Record<string, string>,
      body = BODY,
    } = {}) => {
      const response = new Response(body, { status, headers });
      if (!("content-type" in headers)) response.headers.delete("content-type");
      return response;
    };
    const notesQuery = (signal?: AbortSignal) =>
      convexClient
        .getConvexClient(signal)
        .query(makeFunctionReference<"query">(NOTES), {
          serviceKey: secret,
          userId: "owner",
          sessionId: "session",
        });
    const outcomes = () => recoveries().map((entry) => entry.outcome);
    /** Every send of `name` carries a valid proof, and the retry a new one. */
    const expectFreshProofs = async (fetch: jest.Mock, name: string) => {
      const proofs = sends(fetch, name).map(
        ([, init]) => JSON.parse(String(init.body)).args[0],
      );
      expect(proofs).toHaveLength(2);
      for (const proof of proofs) {
        expect(
          await verifyServiceArgs(
            { deployment: production, name, type: "query" },
            proof,
            secret,
          ),
        ).toBe(true);
      }
      expect(proofs[0].serviceKey).not.toEqual(proofs[1].serviceKey);
    };

    it.each(stateReasons)(
      "rechecks state once after HTTP %i and the backoff, then dispatches the guarded tool once",
      async (status, reason) => {
        jest.mocked(abortableDelay).mockImplementationOnce(realDelay);
        const sentAt: number[] = [];
        const fetch = transport(
          () => {
            sentAt.push(performance.now());
            return internal503({ status });
          },
          [STATE],
          (path) => {
            if (path !== STATE) return rpcValue(true);
            sentAt.push(performance.now());
            return rpcValue({ state: "agent", runActive: true });
          },
        );
        let tool!: ReturnType<typeof guardedTool>;
        await agentLong(async () => {
          const sessions = await owner();
          tool = guardedTool(sessions);
          await expect(tool.run()).resolves.toBe("dispatched");
          await sessions.cleanup();
        });
        expect(tool.execute).toHaveBeenCalledTimes(1);
        await expectFreshProofs(fetch, STATE);
        expect(sentAt[1] - sentAt[0]).toBeGreaterThanOrEqual(95);
        expect(recoveries()).toEqual([
          expect.objectContaining({
            function_name: STATE,
            outcome: "scheduled",
            reason,
            remaining_scope_retries: 1,
          }),
          expect.objectContaining({ outcome: "response_received", reason }),
        ]);
        const logs = JSON.stringify([...warn.mock.calls, ...info.mock.calls]);
        expect(logs).not.toContain(secret);
        expect(logs).not.toContain("InternalServerError");
      },
    );

    it("returns saved instructions after one freshly signed exit-notes retry", async () => {
      const fetch = transport(() => internal503(), [NOTES]);
      await agentLong(async () => {
        const sessions = await owner();
        await expect(sessions.getExitNotes()).resolves.toEqual([
          { id: "note", text: "Use the staging login" },
        ]);
        await sessions.cleanup();
      });
      await expectFreshProofs(fetch, NOTES);
      expect(recoveries()).toEqual([
        expect.objectContaining({
          function_name: NOTES,
          outcome: "scheduled",
          reason: REASON,
          remaining_scope_retries: 1,
        }),
        expect.objectContaining({ outcome: "response_received" }),
      ]);
    });

    it.each([503, 500])(
      "blocks the tool if ownership ended during the read that got HTTP %i",
      async (status) => {
        const fetch = transport(
          () => internal503({ status }),
          [STATE],
          (path) =>
            rpcValue(
              path === STATE ? { state: "agent", runActive: false } : true,
            ),
        );
        await agentLong(async () => {
          const sessions = await owner();
          const tool = guardedTool(sessions);
          await expect(tool.run()).rejects.toThrow(
            "Browser session ownership has ended.",
          );
          expect(tool.execute).not.toHaveBeenCalled();
          await sessions.cleanup();
        });
        expect(sends(fetch, STATE)).toHaveLength(2);
      },
    );

    const nearMisses: Array<
      [string, { body?: string; headers?: Record<string, string> }]
    > = [
      ["an extra key", { body: BODY.replace(/}$/, ',"retryable":true}') }],
      ["malformed JSON", { body: BODY.slice(0, -1) }],
      [
        "reordered keys",
        {
          body: JSON.stringify({
            message: JSON.parse(BODY).message,
            code: "InternalServerError",
          }),
        },
      ],
      ["insignificant whitespace", { body: BODY.replace('","', '", "') }],
      ["a trailing newline", { body: `${BODY}\n` }],
      [
        "another code",
        { body: BODY.replace("InternalServerError", "Overloaded") },
      ],
      ["a near-miss message", { body: BODY.replace("later.", "later") }],
      ["a typographic apostrophe", { body: BODY.replace("'", "’") }],
      ["a Retry-After header", { headers: { "retry-after": "120" } }],
      ["an empty Retry-After header", { headers: { "retry-after": "" } }],
      ["a challenge", { headers: { "cf-mitigated": "challenge" } }],
      ["an empty cf-mitigated header", { headers: { "cf-mitigated": "" } }],
    ];
    it.each([
      ...[503, 500].flatMap((status) =>
        nearMisses.map(
          ([label, change]) => [status, label, { status, ...change }] as const,
        ),
      ),
      ...[501, 502, 504].map(
        (status) => [status, "the exact body", { status }] as const,
      ),
    ])("does not retry HTTP %i with %s", async (_status, _label, failure) => {
      const fetch = transport(() => internal503(failure), [STATE, NOTES]);
      await agentLong(async () => {
        await expect(stateQuery()).rejects.toThrow();
        const sessions = await owner();
        await expect(sessions.getExitNotes()).rejects.toThrow();
        await sessions.cleanup();
      });
      expect(sends(fetch, STATE)).toHaveLength(1);
      expect(sends(fetch, NOTES)).toHaveLength(1);
      expect(recoveries()).toEqual([]);
    });

    it.each([503, 500])(
      "does not retry HTTP %i when the retry guidance cannot be read",
      async (status) => {
        const fetch = transport(() => {
          const response = internal503({ status });
          jest.spyOn(response.headers, "has").mockImplementation(() => {
            throw new Error("unreadable headers");
          });
          return response;
        }, [STATE]);
        await agentLong(async () => {
          await expect(stateQuery()).rejects.toThrow(BODY);
        });
        expect(sends(fetch, STATE)).toHaveLength(1);
        expect(recoveries()).toEqual([]);
      },
    );

    it.each([500, 503])(
      "fails closed without stacking when a state 500's retry gets HTTP %i",
      async (status) => {
        const fetch = transport(
          () => internal503({ status: 500 }),
          [STATE],
          (path) => (path === STATE ? internal503({ status }) : rpcValue(true)),
        );
        await agentLong(async () => {
          const sessions = await owner();
          const tool = guardedTool(sessions);
          await expect(tool.run()).rejects.toThrow();
          expect(tool.execute).not.toHaveBeenCalled();
          await sessions.cleanup();
        });
        expect(sends(fetch, STATE)).toHaveLength(2);
        expect(outcomes()).toEqual(["scheduled", "response_received"]);
      },
    );

    it("fails closed without stacking when each retry also gets the 503", async () => {
      const fetch = transport(
        () => internal503(),
        [],
        (path) =>
          path === STATE || path === NOTES ? internal503() : rpcValue(true),
      );
      await agentLong(async () => {
        const sessions = await owner();
        const tool = guardedTool(sessions);
        await expect(tool.run()).rejects.toThrow();
        expect(tool.execute).not.toHaveBeenCalled();
        await expect(sessions.getExitNotes()).rejects.toThrow();
        await sessions.cleanup();
      });
      expect(sends(fetch, STATE)).toHaveLength(2);
      expect(sends(fetch, NOTES)).toHaveLength(2);
      expect(outcomes()).toEqual([
        "scheduled",
        "response_received",
        "scheduled",
        "response_received",
      ]);
    });

    it("does not add a transport retry when the recovery's own send resets", async () => {
      const fetch = transport(
        () => internal503(),
        [STATE],
        (path) => {
          if (path === STATE) throw reset();
          return rpcValue(true);
        },
      );
      await agentLong(async () => {
        await expect(stateQuery()).rejects.toThrow();
      });
      expect(sends(fetch, STATE)).toHaveLength(2);
      expect(outcomes()).toEqual(["scheduled", "exhausted"]);
    });

    it.each([
      [503, NOTES, () => notesQuery()],
      [500, STATE, () => stateQuery()],
    ] as const)(
      "does not retry an HTTP %i that answered a transport recovery of %s",
      async (status, name, read) => {
        const fetch = transport(
          () => internal503({ status }),
          [],
          (path, attempt) => {
            if (path !== name) return rpcValue(true);
            if (attempt === 1) throw reset();
            return internal503({ status });
          },
        );
        await agentLong(async () => {
          await expect(read()).rejects.toThrow();
        });
        expect(sends(fetch, name)).toHaveLength(2);
        expect(recoveries().map((entry) => entry.reason)).toEqual([
          undefined,
          undefined,
        ]);
      },
    );

    it("shares the run's two extra reads across concurrent state and notes reads", async () => {
      const fetch = transport(
        () => internal503(),
        [],
        (path) =>
          path === STATE || path === NOTES ? internal503() : rpcValue(true),
      );
      await agentLong(async () => {
        const results = await Promise.allSettled([
          stateQuery(),
          notesQuery(),
          notesQuery(),
          stateQuery(),
        ]);
        expect(results.map((r) => r.status)).toEqual([
          "rejected",
          "rejected",
          "rejected",
          "rejected",
        ]);
      });
      expect(sends(fetch, STATE).length + sends(fetch, NOTES).length).toBe(6);
      expect(
        recoveries()
          .filter((r) => r.outcome === "scheduled")
          .map((r) => r.remaining_scope_retries)
          .sort(),
      ).toEqual([0, 1]);
    });

    it.each(stateReasons)(
      "leaves the notes 503 unchanged after a reset and a state %i spent both retries",
      async (status, reason) => {
        const goal = makeFunctionReference<"query">("agentGoals:getForBackend");
        const fetch = transport(
          () => internal503({ status }),
          [STATE],
          (path) =>
            path === NOTES
              ? internal503()
              : rpcValue({ state: "agent", runActive: true }),
        );
        fetch.mockImplementationOnce(async () => {
          throw reset();
        });
        await agentLong(async () => {
          await convexClient
            .getConvexClient()
            .query(goal, { serviceKey: secret });
          await expect(stateQuery()).resolves.toMatchObject({ state: "agent" });
          await expect(notesQuery()).rejects.toThrow();
        });
        expect(sends(fetch, STATE)).toHaveLength(2);
        expect(sends(fetch, NOTES)).toHaveLength(1);
        expect(recoveries().map((entry) => entry.reason)).toEqual([
          undefined,
          undefined,
          reason,
          reason,
        ]);
      },
    );

    it.each(stateReasons)(
      "does not recover a state %i after earlier reads spent the run's budget",
      async (status, reason) => {
        const goal = makeFunctionReference<"query">("agentGoals:getForBackend");
        const fetch = transport(() => internal503({ status }), [STATE]);
        fetch
          .mockImplementationOnce(async () => {
            throw reset();
          })
          .mockImplementationOnce(async () => rpcValue(null))
          .mockImplementationOnce(async () => {
            throw reset();
          });
        await agentLong(async () => {
          const client = convexClient.getConvexClient();
          await client.query(goal, { serviceKey: secret });
          await client.query(goal, { serviceKey: secret });
          await expect(stateQuery()).rejects.toThrow();
        });
        expect(sends(fetch, STATE)).toHaveLength(1);
        expect(recoveries().some((entry) => entry.reason === reason)).toBe(
          false,
        );
      },
    );

    it.each([
      ["state", STATE, () => stateQuery()],
      ["exit-notes", NOTES, () => notesQuery()],
    ])(
      "starts no %s retry when the run stops during backoff",
      async (_label, name, read) => {
        const platform = new AbortController();
        const fetch = transport(() => {
          cancelDuringBackoff(() => platform.abort(new Error("run cancelled")));
          return internal503();
        }, [name]);
        await agentLong(async () => {
          await expect(read()).rejects.toThrow("run cancelled");
        }, platform.signal);
        expect(sends(fetch, name)).toHaveLength(1);
        expect(outcomes()).toEqual(["scheduled", "canceled_or_deadline"]);
      },
    );

    it("honors the reader's own cancellation during backoff", async () => {
      const reader = new AbortController();
      const fetch = transport(() => {
        cancelDuringBackoff(() => reader.abort(new Error("tool aborted")));
        return internal503();
      }, [NOTES]);
      await agentLong(async () => {
        await expect(notesQuery(reader.signal)).rejects.toThrow("tool aborted");
      });
      expect(sends(fetch, NOTES)).toHaveLength(1);
    });

    it("rejects a retry response that finishes after the run stops", async () => {
      const platform = new AbortController();
      const fetch = transport(
        () => internal503(),
        [STATE],
        () => {
          platform.abort(new Error("run cancelled"));
          return rpcValue({ state: "agent", runActive: true });
        },
      );
      await agentLong(async () => {
        await expect(stateQuery()).rejects.toThrow("run cancelled");
      }, platform.signal);
      expect(sends(fetch, STATE)).toHaveLength(2);
      expect(outcomes()).toEqual(["scheduled", "canceled_or_deadline"]);
    });

    it.each(
      outsideAgentLong.flatMap(([label, scope]) => [
        [`state in ${label}`, STATE, scope, 503] as const,
        [`state on HTTP 500 in ${label}`, STATE, scope, 500] as const,
        [`exit notes in ${label}`, NOTES, scope, 503] as const,
      ]),
    )("does not retry %s", async (_label, name, scope, status) => {
      const fetch = transport(() => internal503({ status }), [name]);
      await expect(
        scope(() => (name === STATE ? stateQuery() : notesQuery())),
      ).rejects.toThrow();
      expect(sends(fetch, name)).toHaveLength(1);
      expect(recoveries()).toEqual([]);
    });

    const SUSPENSION = "userSuspensions:getActiveByUser";
    const suspensionQuery = () =>
      convexClient
        .getConvexClient()
        .query(makeFunctionReference<"query">(SUSPENSION), {
          serviceKey: secret,
          userId: "owner",
        });
    it.each([
      [
        "an unsigned state read",
        () =>
          convexClient
            .getConvexClient()
            .query(makeFunctionReference<"query">(STATE), { sessionId: "s" }),
        STATE,
      ],
      [
        "another recoverable read",
        () =>
          convexClient
            .getConvexClient()
            .query(makeFunctionReference<"query">("chats:getChatById"), {
              serviceKey: secret,
              id: "chat",
            }),
        "chats:getChatById",
      ],
      ["the suspension read in the run", suspensionQuery, SUSPENSION],
      [
        "the suspension read in the run's startup check",
        () =>
          runWithStartupSuspensionReadRecovery(
            suspensionQuery,
            new AbortController().signal,
          ),
        SUSPENSION,
      ],
    ])("does not retry %s on HTTP 503 or 500", async (_label, read, name) => {
      for (const status of [503, 500]) {
        const fetch = transport(() => internal503({ status }), [name]);
        await agentLong(async () => {
          await expect(read()).rejects.toThrow();
        });
        expect(sends(fetch, name)).toHaveLength(1);
      }
      expect(recoveries()).toEqual([]);
    });

    it("does not retry an exit-notes read on HTTP 500", async () => {
      const fetch = transport(() => internal503({ status: 500 }), [NOTES]);
      await agentLong(async () => {
        const sessions = await owner();
        await expect(sessions.getExitNotes()).rejects.toThrow();
        await sessions.cleanup();
      });
      expect(sends(fetch, NOTES)).toHaveLength(1);
      expect(recoveries()).toEqual([]);
    });

    it.each([503, 500])(
      "does not retry HTTP %i from a non-Production deployment",
      async (status) => {
        const fetch = transport(() => internal503({ status }), [STATE]);
        convexClient.setConvexUrl(deployment);
        await agentLong(async () => {
          await expect(stateQuery()).rejects.toThrow();
        });
        expect(sends(fetch, STATE)).toHaveLength(1);
      },
    );

    it.each([
      ["PUT", "query", NOTES, 503],
      ["PUT", "query", STATE, 500],
      ["POST", "mutation", STATE, 500],
      ["POST", "action", STATE, 500],
    ])(
      "does not retry a %s to /api/%s for %s on HTTP %i",
      async (method, endpoint, name, status) => {
        const http = jest.fn(async () => internal503({ status }));
        const fetch = createServiceFetch(production, http);
        await agentLong(async () => {
          const response = await fetch(`${production}/api/${endpoint}`, {
            method,
            body: JSON.stringify({
              path: name,
              format: "convex_encoded_json",
              args: [
                { serviceKey: secret, userId: "owner", sessionId: "session" },
              ],
            }),
          });
          expect(response.status).toBe(status);
        });
        expect(http).toHaveBeenCalledTimes(1);
      },
    );
  });
});
