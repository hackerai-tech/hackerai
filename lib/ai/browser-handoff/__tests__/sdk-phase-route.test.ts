/**
 * The preview GET and POST routes with the actual browser-handoff server
 * helpers: only the SDK, auth, Convex and analytics boundaries are replaced.
 * Proves closed diagnostic groups reach the existing unavailable events
 * unchanged and that the sandbox identity guards still refuse connection.
 */
import type { NextRequest } from "next/server";
import { phLogger } from "@/lib/posthog/server";
import { getConvexClient } from "@/lib/db/convex-client";
import {
  CommandExitError,
  FileNotFoundError,
  NotFoundError,
  Sandbox,
  TimeoutError,
} from "@e2b/code-interpreter";
import {
  BrowserPreviewUnavailable,
  browserSandboxIdentityFailureContext,
  browserSandboxLookupFailureContext,
  BROWSER_DAEMON_SCRIPT_HASH,
  captureBrowserFrame,
  clearStagedBrowserScriptsForTesting,
} from "@/lib/ai/browser-handoff/server";
import { browserBridgeCommand } from "@/lib/ai/browser-handoff/bridge-program";
import { BROWSER_DAEMON_SESSION_CLOSED } from "@/lib/ai/browser-handoff/daemon-program";
import sharp from "sharp";

jest.mock("server-only", () => ({}));
jest.mock("next/server", () => ({
  after: jest.fn(),
  NextResponse: {
    json: (body: unknown, init: { status: number }) => ({
      status: init.status,
      json: async () => body,
    }),
  },
}));
jest.mock("@/convex/_generated/api", () => ({
  api: { browserHandoffs: new Proxy({}, { get: (_target, name) => name }) },
}));
jest.mock("@/lib/auth/get-user-id", () => ({ getUserID: async () => "owner" }));
jest.mock("@/lib/db/convex-client", () => ({ getConvexClient: jest.fn() }));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: jest.fn(), info: jest.fn(), flush: jest.fn() },
}));
jest.mock("@e2b/code-interpreter", () => {
  // The pinned SDK assigns each name as an own data property.
  class NotFoundError extends Error {
    constructor(message: string) {
      super(message);
      this.name = "NotFoundError";
    }
  }
  return {
    Sandbox: { getInfo: jest.fn(), connect: jest.fn() },
    CommandExitError: class extends Error {},
    TimeoutError: class extends Error {},
    NotFoundError,
    FileNotFoundError: class extends NotFoundError {
      constructor(message: string) {
        super(message);
        this.name = "FileNotFoundError";
      }
    },
  };
});
jest.mock("@/lib/ai/tools/utils/e2b-cluster", () => ({
  getE2BClusterRouting: () => ({
    createCluster: {
      cluster: "us",
      template: "template",
      connectionOptions: {},
    },
  }),
}));
jest.mock("@/lib/ai/tools/utils/sandbox-command-options", () => ({
  buildSandboxCommandOptions: () => ({ user: "root" }),
}));

type Route = typeof import("@/app/api/agent/browser/[sessionId]/route");
let get: Route["GET"];
let post: Route["POST"];
beforeAll(async () => {
  const original = process.env.CONVEX_SERVICE_ROLE_KEY;
  process.env.CONVEX_SERVICE_ROLE_KEY = "test-only-service-key";
  try {
    ({ GET: get, POST: post } =
      await import("@/app/api/agent/browser/[sessionId]/route"));
  } finally {
    if (original === undefined) delete process.env.CONVEX_SERVICE_ROLE_KEY;
    else process.env.CONVEX_SERVICE_ROLE_KEY = original;
  }
});

const SESSION_ID = "a".repeat(32);
const ORIGIN = "https://preview.example";
const sessionRow = (overrides: Record<string, unknown> = {}) => ({
  sessionId: SESSION_ID,
  runId: `run_${"a".repeat(26)}`,
  userId: "owner",
  sandboxId: "PRIVATE_SANDBOX_ID",
  triggerRegion: null,
  directory: "/dev/shm/hackerai-browser-0123456789abcdef01234567",
  expiresAt: Number.MAX_SAFE_INTEGER,
  // Accepted by GET and by every POST action that connects.
  state: "recovery",
  runActive: true,
  controlledSessionName: "default",
  ...overrides,
});

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, "warn").mockImplementation(() => undefined);
  jest.mocked(getConvexClient).mockImplementation(
    () =>
      ({
        query: async () => sessionRow(),
        // Every claim, grant check, abort and finish succeeds.
        mutation: async () => true,
      }) as never,
  );
});
afterEach(() => jest.restoreAllMocks());

const routeContext = () => ({
  params: Promise.resolve({ sessionId: SESSION_ID }),
});
const getRequest = (signal?: AbortSignal) =>
  ({
    headers: new Headers(),
    nextUrl: new URL(`${ORIGIN}/api/agent/browser/${SESSION_ID}`),
    ...(signal && { signal }),
  }) as NextRequest;
const postRequest = (body: unknown) =>
  ({
    url: `${ORIGIN}/api/agent/browser/${SESSION_ID}`,
    headers: new Headers({
      origin: ORIGIN,
      "content-type": "application/json",
    }),
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(JSON.stringify(body)));
        controller.close();
      },
    }),
  }) as unknown as NextRequest;

const loggedEvent = () => {
  expect(phLogger.info).toHaveBeenCalledTimes(1);
  const [event, fields] = jest.mocked(phLogger.info).mock.calls[0];
  return { event, fields: fields as Record<string, unknown> };
};
const identityFields = (fields: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(fields).filter(([key]) =>
      key.startsWith("sandbox_identity_"),
    ),
  );

const VALID = { userID: "owner", e2bCluster: "us", template: "template" };

/** SDK info whose own property reads are recorded, excluding await's thenable probe. */
const recordedInfo = (
  state: string,
  metadata: Record<string, unknown> | undefined,
  reads: string[],
) =>
  new Proxy(
    {
      state,
      metadata:
        metadata &&
        new Proxy(metadata, {
          get(target, key, receiver) {
            reads.push(`metadata.${String(key)}`);
            return Reflect.get(target, key, receiver);
          },
        }),
    },
    {
      get(target, key, receiver) {
        if (key !== "then") reads.push(String(key));
        return Reflect.get(target, key, receiver);
      },
    },
  );

const USER = ["state", "metadata", "metadata.userID"];
const CLUSTER = ["metadata", "metadata.e2bCluster"];
const PRESENT_CLUSTER = [...CLUSTER, "metadata", "metadata.e2bCluster"];
const TEMPLATE = ["metadata", "metadata.template"];

describe("sandbox identity guard diagnostic", () => {
  it.each([
    // Each guard alone refuses the connection.
    ["PRIVATE_STATE", VALID, "not_running", ["state"]],
    ["running", { ...VALID, userID: "PRIVATE_USER" }, "user_mismatch", USER],
    [
      "running",
      { ...VALID, e2bCluster: "PRIVATE_CLUSTER" },
      "cluster_mismatch",
      [...USER, ...PRESENT_CLUSTER],
    ],
    [
      "running",
      { ...VALID, template: "PRIVATE_TEMPLATE" },
      "template_mismatch",
      [...USER, ...PRESENT_CLUSTER, ...TEMPLATE],
    ],
    // A legacy sandbox without cluster metadata still needs the template.
    [
      "running",
      { userID: "owner", template: "PRIVATE_TEMPLATE" },
      "template_mismatch",
      [...USER, ...CLUSTER, ...TEMPLATE],
    ],
    // Missing metadata never matches the owner.
    ["running", undefined, "user_mismatch", ["state", "metadata"]],
    // With every later guard failing too, the first in order is reported.
    [
      "PRIVATE_STATE",
      {
        userID: "PRIVATE_USER",
        e2bCluster: "PRIVATE_CLUSTER",
        template: "PRIVATE_TEMPLATE",
      },
      "not_running",
      ["state"],
    ],
    [
      "running",
      {
        userID: "PRIVATE_USER",
        e2bCluster: "PRIVATE_CLUSTER",
        template: "PRIVATE_TEMPLATE",
      },
      "user_mismatch",
      USER,
    ],
    [
      "running",
      { ...VALID, e2bCluster: "PRIVATE_CLUSTER", template: "PRIVATE_TEMPLATE" },
      "cluster_mismatch",
      [...USER, ...PRESENT_CLUSTER],
    ],
  ] as const)(
    "GET refuses state=%s metadata=%j as %s before connecting",
    async (state, metadata, reason, expectedReads) => {
      const reads: string[] = [];
      jest
        .mocked(Sandbox.getInfo)
        .mockResolvedValue(
          recordedInfo(state, metadata && { ...metadata }, reads) as never,
        );

      const response = await get(getRequest(), routeContext());

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ state: "disconnected" });
      expect(Sandbox.getInfo).toHaveBeenCalledTimes(1);
      expect(Sandbox.getInfo).toHaveBeenCalledWith("PRIVATE_SANDBOX_ID", {
        requestTimeoutMs: 8_000,
      });
      expect(Sandbox.connect).not.toHaveBeenCalled();
      expect(reads).toEqual(expectedReads);
      const { event, fields } = loggedEvent();
      expect(event).toBe("agent_browser_preview_get_unavailable");
      expect(fields).toMatchObject({
        failure_stage: "connect_sandbox",
        preview_state: "disconnected",
        failure_kind: "preview_unavailable",
      });
      expect(identityFields(fields)).toEqual({
        sandbox_identity_guard_version: 1,
        sandbox_identity_guard_reason: reason,
      });
      expect(JSON.stringify(fields)).not.toContain("PRIVATE");
    },
  );

  const grant = "g".repeat(32);
  it.each([
    ["take", { browserSessionName: "default" }, "disconnected"],
    [
      "resume",
      { browserSessionName: "default", requestId: "a".repeat(36) },
      "disconnected",
    ],
    ["release", { grant }, "recovery"],
    ["heartbeat", { grant }, "recovery"],
    [
      "input",
      { grant, input: { kind: "click", x: 10, y: 10 } },
      "disconnected",
    ],
    ["viewport", { grant, width: 800, height: 600 }, "disconnected"],
  ] as const)(
    "POST %s reports the refusing guard at its existing connect event",
    async (action, body, previewState) => {
      jest.mocked(Sandbox.getInfo).mockResolvedValue({
        state: "running",
        metadata: { ...VALID, template: "PRIVATE_TEMPLATE" },
      } as never);

      const response = await post(
        postRequest({ action, ...body }),
        routeContext(),
      );

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ state: previewState });
      expect(Sandbox.connect).not.toHaveBeenCalled();
      const { event, fields } = loggedEvent();
      expect(event).toBe("agent_browser_preview_post_unavailable");
      expect(fields).toMatchObject({
        action,
        failure_stage: "connect_sandbox",
        preview_state: previewState,
      });
      expect(identityFields(fields)).toEqual({
        sandbox_identity_guard_version: 1,
        sandbox_identity_guard_reason: "template_mismatch",
      });
      expect(JSON.stringify(fields)).not.toContain("PRIVATE");
    },
  );

  it.each([
    ["absent", { userID: "owner", template: "template" }],
    ["null", { ...VALID, e2bCluster: null }],
    ["matching", VALID],
  ])(
    "connects once with unchanged arguments when cluster metadata is %s",
    async (_case, metadata) => {
      jest
        .mocked(Sandbox.getInfo)
        .mockResolvedValue({ state: "running", metadata } as never);
      const run = jest.fn(async () => ({
        exitCode: 0,
        stdout: "",
        stderr: "",
      }));
      jest
        .mocked(Sandbox.connect)
        .mockResolvedValue({ commands: { run } } as never);

      const response = await post(
        postRequest({ action: "heartbeat", grant }),
        routeContext(),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ state: "human" });
      expect(Sandbox.getInfo).toHaveBeenCalledTimes(1);
      expect(Sandbox.connect).toHaveBeenCalledTimes(1);
      expect(Sandbox.connect).toHaveBeenCalledWith("PRIVATE_SANDBOX_ID", {
        timeoutMs: 60_000,
        requestTimeoutMs: 8_000,
      });
      expect(run).toHaveBeenCalledTimes(1);
      expect(console.warn).not.toHaveBeenCalled();
      expect(phLogger.info).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "an info lookup failure",
      () =>
        jest
          .mocked(Sandbox.getInfo)
          .mockRejectedValue(new TimeoutError("PRIVATE lookup")),
      0,
    ],
    [
      "a connect failure",
      () =>
        jest
          .mocked(Sandbox.connect)
          .mockRejectedValue(new TimeoutError("PRIVATE connect")),
      1,
    ],
    [
      "a forged preview error",
      () =>
        jest.mocked(Sandbox.connect).mockRejectedValue(
          Object.assign(new BrowserPreviewUnavailable("disconnected"), {
            sandbox_identity_guard_version: 1,
            sandbox_identity_guard_reason: "user_mismatch",
          }),
        ),
      1,
    ],
  ])(
    "omits the group for %s at the same stage",
    async (_case, arrange, connects) => {
      jest.mocked(Sandbox.getInfo).mockResolvedValue({
        state: "running",
        metadata: VALID,
      } as never);
      arrange();

      const response = await get(getRequest(), routeContext());

      expect(response.status).toBe(503);
      expect(Sandbox.connect).toHaveBeenCalledTimes(connects);
      const { fields } = loggedEvent();
      expect(fields).toMatchObject({ failure_stage: "connect_sandbox" });
      expect(identityFields(fields)).toEqual({});
      expect(JSON.stringify(fields)).not.toContain("PRIVATE");
    },
  );

  it("attests only its own guard rejection and never throws", () => {
    const hostile = new Proxy(
      {},
      {
        get: () => {
          throw new Error("PRIVATE trap");
        },
        getPrototypeOf: () => {
          throw new Error("PRIVATE trap");
        },
      },
    );
    for (const value of [
      undefined,
      null,
      "not_running",
      { sandbox_identity_guard_reason: "user_mismatch" },
      new BrowserPreviewUnavailable("disconnected"),
      hostile,
    ])
      expect(browserSandboxIdentityFailureContext(value)).toBeUndefined();
  });
});

describe("sandbox lookup error diagnostic", () => {
  const LOOKUP_WARNING = "[browser-preview] sandbox lookup unavailable";
  const lookupFields = (fields: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(fields).filter(([key]) =>
        key.startsWith("sandbox_lookup_"),
      ),
    );
  const fetchFailed = (code: unknown) =>
    new TypeError("fetch failed", {
      cause: Object.assign(new Error("PRIVATE cause"), { code }),
    });

  it.each<[string, () => unknown, Record<string, unknown>]>([
    [
      "a busy E2B API",
      () =>
        Object.assign(new Error("PRIVATE busy"), {
          name: "ServiceBusyError",
          statusCode: 503,
        }),
      {
        sandbox_lookup_error_kind: "service_busy",
        sandbox_lookup_http_status: 503,
      },
    ],
    [
      "an SDK timeout",
      () =>
        Object.assign(new TimeoutError("PRIVATE lookup"), {
          name: "TimeoutError",
        }),
      {
        sandbox_lookup_error_kind: "timeout",
        sandbox_lookup_http_status: "none",
      },
    ],
    [
      "a missing sandbox",
      () =>
        Object.assign(new Error("PRIVATE_SANDBOX_ID"), {
          name: "SandboxNotFoundError",
          statusCode: 404,
        }),
      {
        sandbox_lookup_error_kind: "sandbox_not_found",
        sandbox_lookup_http_status: 404,
      },
    ],
    [
      "a fetch transport failure",
      () => fetchFailed("ECONNRESET"),
      {
        sandbox_lookup_error_kind: "other_error",
        sandbox_lookup_http_status: "none",
        sandbox_lookup_type_error_signal: "fetch_failed",
        sandbox_lookup_transport_code: "ECONNRESET",
      },
    ],
    [
      "an unlisted transport code",
      () => fetchFailed("PRIVATE_CODE"),
      {
        sandbox_lookup_error_kind: "other_error",
        sandbox_lookup_http_status: "none",
        sandbox_lookup_type_error_signal: "fetch_failed",
        sandbox_lookup_transport_code: "other",
      },
    ],
    [
      "an unknown name and out-of-range status",
      () =>
        Object.assign(new Error("PRIVATE"), {
          name: "PRIVATE_NAME",
          statusCode: 600,
        }),
      {
        sandbox_lookup_error_kind: "other_error",
        sandbox_lookup_http_status: "other",
      },
    ],
    [
      "a thrown value",
      () => "PRIVATE thrown",
      {
        sandbox_lookup_error_kind: "thrown_value",
        sandbox_lookup_http_status: "none",
      },
    ],
  ])(
    "GET labels %s at its existing connect event without connecting",
    async (_case, thrown, expected) => {
      jest.mocked(Sandbox.getInfo).mockRejectedValue(thrown());

      const response = await get(getRequest(), routeContext());

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ state: "disconnected" });
      expect(Sandbox.getInfo).toHaveBeenCalledTimes(1);
      expect(Sandbox.getInfo).toHaveBeenCalledWith("PRIVATE_SANDBOX_ID", {
        requestTimeoutMs: 8_000,
      });
      expect(Sandbox.connect).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledTimes(1);
      expect(console.warn).toHaveBeenCalledWith(LOOKUP_WARNING);
      const { event, fields } = loggedEvent();
      expect(event).toBe("agent_browser_preview_get_unavailable");
      expect(lookupFields(fields)).toEqual({
        sandbox_lookup_error_diagnostic_version: 1,
        ...expected,
      });
      expect(identityFields(fields)).toEqual({});
      expect(JSON.stringify(fields)).not.toContain("PRIVATE");
    },
  );

  it("appends the whole group after every existing GET field", async () => {
    jest.mocked(Sandbox.getInfo).mockRejectedValue(fetchFailed("ETIMEDOUT"));

    await get(getRequest(), routeContext());

    const { fields } = loggedEvent();
    // The complete event: existing fields unchanged, then only the new group.
    expect(Object.entries(fields)).toEqual([
      ["diagnostic_version", 1],
      ["failure_stage", "connect_sandbox"],
      ["preview_state", "disconnected"],
      ["failure_kind", "preview_unavailable"],
      ["fresh_requested", false],
      ["web_build_commit", "unknown"],
      ["browser_session_id", SESSION_ID],
      ["handoff_state", "recovery"],
      ["run_active", true],
      ["trigger_run_id", `run_${"a".repeat(26)}`],
      ["sandbox_lookup_error_diagnostic_version", 1],
      ["sandbox_lookup_error_kind", "other_error"],
      ["sandbox_lookup_http_status", "none"],
      ["sandbox_lookup_type_error_signal", "fetch_failed"],
      ["sandbox_lookup_transport_code", "ETIMEDOUT"],
    ]);
  });

  it.each([
    [
      "an identity mismatch",
      () =>
        jest.mocked(Sandbox.getInfo).mockResolvedValue({
          state: "running",
          metadata: { ...VALID, userID: "PRIVATE_USER" },
        } as never),
      0,
      {
        sandbox_identity_guard_version: 1,
        sandbox_identity_guard_reason: "user_mismatch",
      },
    ],
    [
      "a connect failure",
      () => {
        jest
          .mocked(Sandbox.getInfo)
          .mockResolvedValue({ state: "running", metadata: VALID } as never);
        jest
          .mocked(Sandbox.connect)
          .mockRejectedValue(fetchFailed("ECONNRESET"));
      },
      1,
      {},
    ],
    [
      "a forged preview error",
      () => {
        jest
          .mocked(Sandbox.getInfo)
          .mockResolvedValue({ state: "running", metadata: VALID } as never);
        jest.mocked(Sandbox.connect).mockRejectedValue(
          Object.assign(new BrowserPreviewUnavailable("disconnected"), {
            sandbox_lookup_error_diagnostic_version: 1,
            sandbox_lookup_error_kind: "PRIVATE",
          }),
        );
      },
      1,
      {},
    ],
  ] as const)(
    "omits the group for %s at the same stage",
    async (_case, arrange, connects, identity) => {
      arrange();

      const response = await get(getRequest(), routeContext());

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ state: "disconnected" });
      expect(Sandbox.connect).toHaveBeenCalledTimes(connects);
      expect(console.warn).not.toHaveBeenCalledWith(LOOKUP_WARNING);
      const { fields } = loggedEvent();
      expect(fields).toMatchObject({ failure_stage: "connect_sandbox" });
      expect(lookupFields(fields)).toEqual({});
      expect(identityFields(fields)).toEqual(identity);
      expect(JSON.stringify(fields)).not.toContain("PRIVATE");
    },
  );

  it("connects once and logs nothing when the lookup succeeds", async () => {
    jest
      .mocked(Sandbox.getInfo)
      .mockResolvedValue({ state: "running", metadata: VALID } as never);
    jest.mocked(Sandbox.connect).mockResolvedValue({
      files: { read: jest.fn(async () => "PRIVATE_SELECTION/") },
    } as never);

    const response = await get(getRequest(), routeContext());

    // The invalid selection fails later as closed; the connect itself succeeded.
    expect(response.status).toBe(410);
    expect(Sandbox.connect).toHaveBeenCalledTimes(1);
    expect(Sandbox.connect).toHaveBeenCalledWith("PRIVATE_SANDBOX_ID", {
      timeoutMs: 60_000,
      requestTimeoutMs: 8_000,
    });
    expect(console.warn).not.toHaveBeenCalled();
    expect(phLogger.info).not.toHaveBeenCalled();
  });

  /** A rejection that records every reflective read of it. */
  const observedRejection = (reads: string[]) =>
    new Proxy(Object.assign(new Error("PRIVATE"), { statusCode: 503 }), {
      get(target, key, receiver) {
        reads.push(`get:${String(key)}`);
        return Reflect.get(target, key, receiver);
      },
      getOwnPropertyDescriptor(target, key) {
        reads.push(`own:${String(key)}`);
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
      getPrototypeOf(target) {
        reads.push("prototype");
        return Reflect.getPrototypeOf(target);
      },
    });

  it("GET reads only through the existing bounded classifier", async () => {
    const reads: string[] = [];
    jest.mocked(Sandbox.getInfo).mockRejectedValue(observedRejection(reads));

    await get(getRequest(), routeContext());

    expect(reads).not.toEqual([]);
    expect(reads.filter((read) => read.startsWith("get:"))).toEqual([]);
    expect(lookupFields(loggedEvent().fields)).toEqual({
      sandbox_lookup_error_diagnostic_version: 1,
      sandbox_lookup_error_kind: "other_error",
      sandbox_lookup_http_status: 503,
    });
  });

  const grant = "g".repeat(32);
  it.each([
    ["take", { browserSessionName: "default" }, "disconnected"],
    [
      "resume",
      { browserSessionName: "default", requestId: "a".repeat(36) },
      "disconnected",
    ],
    ["release", { grant }, "recovery"],
    ["heartbeat", { grant }, "recovery"],
    [
      "input",
      { grant, input: { kind: "click", x: 10, y: 10 } },
      "disconnected",
    ],
    ["viewport", { grant, width: 800, height: 600 }, "disconnected"],
  ] as const)(
    "POST %s keeps its connect event and never inspects the lookup error",
    async (action, body, previewState) => {
      const reads: string[] = [];
      jest.mocked(Sandbox.getInfo).mockRejectedValue(observedRejection(reads));

      const response = await post(
        postRequest({ action, ...body }),
        routeContext(),
      );

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ state: previewState });
      expect(Sandbox.connect).not.toHaveBeenCalled();
      expect(console.warn).toHaveBeenCalledWith(LOOKUP_WARNING);
      expect(reads).toEqual([]);
      const { event, fields } = loggedEvent();
      expect(event).toBe("agent_browser_preview_post_unavailable");
      expect(fields).toMatchObject({
        action,
        failure_stage: "connect_sandbox",
        preview_state: previewState,
      });
      expect(lookupFields(fields)).toEqual({});
      expect(JSON.stringify(fields)).not.toContain("PRIVATE");
    },
  );

  it("attests only an opted-in lookup rejection and never throws", () => {
    const hostile = new Proxy(
      {},
      {
        get: () => {
          throw new Error("PRIVATE trap");
        },
        getPrototypeOf: () => {
          throw new Error("PRIVATE trap");
        },
      },
    );
    for (const value of [
      undefined,
      null,
      "service_busy",
      { sandbox_lookup_error_kind: "service_busy" },
      new BrowserPreviewUnavailable("disconnected"),
      hostile,
    ])
      expect(browserSandboxLookupFailureContext(value)).toBeUndefined();
  });
});

const handle = (error: unknown) => ({
  pid: 1,
  wait: jest.fn(async () => {
    throw error;
  }),
  kill: jest.fn(),
  disconnect: jest.fn(),
});

it.each(["start", "wait"] as const)(
  "forwards the %s phase into the existing GET-unavailable event",
  async (phase) => {
    jest
      .spyOn(performance, "now")
      .mockReturnValueOnce(1_000)
      .mockReturnValueOnce(2_500);
    const error = new TimeoutError(
      "PRIVATE deadline https://private.invalid/?token=PRIVATE",
    );
    const waiting = handle(error);
    const run = jest.fn(async () => {
      if (phase === "start") throw error;
      return waiting;
    });
    jest.mocked(Sandbox.getInfo).mockResolvedValue({
      state: "running",
      metadata: VALID,
    } as never);
    jest.mocked(Sandbox.connect).mockResolvedValue({
      files: { read: async () => "default\n" },
      commands: { run },
    } as never);

    const response = await get(getRequest(), routeContext());

    expect(response.status).toBe(503);
    expect(run).toHaveBeenCalledTimes(1);
    expect(waiting.wait).toHaveBeenCalledTimes(phase === "wait" ? 1 : 0);
    const { event, fields } = loggedEvent();
    expect(event).toBe("agent_browser_preview_get_unavailable");
    expect(fields).toMatchObject({
      failure_stage: "capture_frame",
      capture_stage: "stream_status",
      capture_error_kind: "timeout",
      capture_command_exit_code: "none",
      capture_sdk_command_diagnostic_version: 1,
      capture_sdk_command_phase: phase,
    });
    if (phase === "wait")
      expect(fields).toHaveProperty("capture_sdk_start_ack_latency", "lt3s");
    else expect(fields).not.toHaveProperty("capture_sdk_start_ack_latency");
    expect(identityFields(fields)).toEqual({});
    expect(JSON.stringify(fields)).not.toContain("PRIVATE");
  },
);

/**
 * A fresh capture whose status, bridge and screenshot succeed. The private
 * frame's stat, its bytes read and the cleanup are supplied by each test.
 */
const connectFreshRead = ({
  stat = async () => ({ size: 6 }),
  bytes,
  activeName = () => "default\n",
  remove = jest.fn(async () => undefined),
}: {
  stat?: () => Promise<unknown>;
  bytes: () => unknown;
  activeName?: () => string;
  remove?: jest.Mock;
}) => {
  const frame = JSON.stringify({
    data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"),
    width: 800,
    height: 600,
    capturedAt: 0,
  });
  const port = { exitCode: 0, stdout: JSON.stringify({ data: { port: 1 } }) };
  // Stream status (and a nonfresh GET's frame bridge) start in the
  // background; bridge and screenshot succeed.
  const run = jest.fn(
    async (command: string, options?: { background?: boolean }) =>
      options?.background
        ? {
            pid: 1,
            wait: async () =>
              command.includes('"action":')
                ? port
                : { exitCode: 0, stdout: frame },
          }
        : { exitCode: 0, stdout: frame },
  );
  const read = jest.fn(async (_path: string, options?: { format?: string }) =>
    options?.format === "bytes" ? bytes() : activeName(),
  );
  jest.mocked(Sandbox.getInfo).mockResolvedValue({
    state: "running",
    metadata: VALID,
  } as never);
  jest.mocked(Sandbox.connect).mockResolvedValue({
    files: { read, getInfo: jest.fn(stat), remove },
    commands: { run },
  } as never);
  return {
    remove,
    bytesReads: () =>
      read.mock.calls.filter(([, options]) => options?.format === "bytes")
        .length,
    screenshots: () =>
      run.mock.calls.filter(([command]) =>
        command.includes('"action":"screenshot"'),
      ).length,
  };
};
const freshRequest = (signal?: AbortSignal) => {
  const request = getRequest(signal);
  request.nextUrl.searchParams.set("fresh", "1");
  return request;
};
const freshReadFields = (fields: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(fields).filter(([key]) =>
      key.startsWith("capture_fresh_read_"),
    ),
  );

it.each([
  [
    "sdk_read",
    new TypeError("fetch failed", { cause: { code: "ECONNRESET" } }),
    {
      capture_fresh_read_error_kind: "other_error",
      capture_fresh_read_http_status: "none",
      capture_fresh_read_type_error_signal: "fetch_failed",
      capture_fresh_read_transport_code: "ECONNRESET",
    },
  ],
  ["bytes_convert", new Error("PRIVATE conversion"), {}],
] as const)(
  "forwards the fresh-read %s phase into the existing GET-unavailable event",
  async (phase, error, sdk) => {
    const { remove } = connectFreshRead({
      bytes: () => {
        if (phase === "sdk_read") throw error;
        // An incompatible SDK result whose conversion rejects.
        return {
          PRIVATE_BYTES: "PRIVATE_CONTENT",
          valueOf: () => {
            throw error;
          },
        };
      },
    });

    const response = await get(freshRequest(), routeContext());

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ state: "disconnected" });
    expect(remove).toHaveBeenCalledTimes(1);
    const { event, fields } = loggedEvent();
    expect(event).toBe("agent_browser_preview_get_unavailable");
    expect(fields).toMatchObject({
      failure_stage: "capture_frame",
      fresh_requested: true,
      capture_stage: "fresh_read",
      capture_error_kind: "other_error",
      capture_command_exit_code: "none",
    });
    expect(freshReadFields(fields)).toEqual({
      capture_fresh_read_diagnostic_version: 1,
      capture_fresh_read_phase: phase,
      ...sdk,
    });
    expect(JSON.stringify(fields)).not.toMatch(/PRIVATE|\/dev\/shm/);
  },
);

describe("fresh screenshot stat outcome", () => {
  const freshStatFields = (fields: Record<string, unknown>) =>
    Object.entries(fields).filter(([key]) =>
      key.startsWith("capture_fresh_stat_"),
    );
  const sdkUnavailable = () =>
    Object.assign(new Error("PRIVATE /dev/shm/preview.jpg 1234 bytes"), {
      name: "SandboxError",
      statusCode: 502,
    });
  const statFailure = () => {
    throw new Error("unexpected bytes read");
  };

  it.each([
    [
      "an SDK stat rejection",
      async () => {
        throw sdkUnavailable();
      },
      undefined,
      "other_error",
      [
        ["capture_fresh_stat_v1", "sdk_rejected"],
        ["capture_fresh_stat_error_kind", "sandbox_error"],
        ["capture_fresh_stat_http_status", 502],
      ],
    ],
    [
      "an out-of-range stat size",
      async () => ({ size: 675_001 }),
      undefined,
      "preview_unavailable",
      [["capture_fresh_stat_v1", "size_rejected"]],
    ],
    [
      "a synchronous cleanup exception replacing an SDK stat rejection",
      async () => {
        throw sdkUnavailable();
      },
      jest.fn(() => {
        throw new Error("PRIVATE cleanup");
      }),
      "other_error",
      [["capture_fresh_stat_v1", "cleanup_replaced"]],
    ],
  ] as const)(
    "appends the closed group last to the GET-unavailable event for %s",
    async (_case, stat, remove, kind, group) => {
      const sandbox = connectFreshRead({
        stat,
        bytes: statFailure,
        ...(remove && { remove }),
      });

      const response = await get(freshRequest(), routeContext());

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ state: "disconnected" });
      expect(sandbox.bytesReads()).toBe(0);
      expect(sandbox.remove).toHaveBeenCalledTimes(1);
      const { event, fields } = loggedEvent();
      expect(event).toBe("agent_browser_preview_get_unavailable");
      expect(fields).toMatchObject({
        failure_stage: "capture_frame",
        fresh_requested: true,
        capture_stage: "fresh_stat",
        capture_error_kind: kind,
        capture_command_exit_code: "none",
      });
      expect(freshStatFields(fields)).toEqual(group);
      expect(Object.entries(fields).slice(-group.length)).toEqual(group);
      expect(Object.keys(fields).length).toBeLessThanOrEqual(72);
      expect(JSON.stringify(fields)).not.toMatch(/PRIVATE|\/dev\/shm|1234|675/);
    },
  );

  it("does not attribute a later fresh_read failure", async () => {
    connectFreshRead({
      bytes: () => {
        throw sdkUnavailable();
      },
    });
    const response = await get(freshRequest(), routeContext());
    expect(response.status).toBe(503);
    const { fields } = loggedEvent();
    expect(fields).toMatchObject({
      capture_stage: "fresh_read",
      capture_fresh_read_error_kind: "sandbox_error",
    });
    expect(freshStatFields(fields)).toEqual([]);
  });

  it("serves a successful fresh frame without any event", async () => {
    connectFreshRead({
      bytes: () => Buffer.from([0xff, 0xd8, 1, 2, 0xff, 0xd9]),
    });
    const response = await get(freshRequest(), routeContext());
    expect(response.status).toBe(200);
    expect(phLogger.info).not.toHaveBeenCalled();
  });

  it("leaves a POST resume stat rejection's existing event unchanged", async () => {
    const getInfo = jest.fn(async () => {
      throw sdkUnavailable();
    });
    const remove = jest.fn(async () => undefined);
    const port = { exitCode: 0, stdout: JSON.stringify({ data: { port: 1 } }) };
    const input = {
      pid: 2,
      sendStdin: jest.fn(async () => undefined),
      closeStdin: jest.fn(async () => undefined),
      wait: jest.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
    };
    jest.mocked(Sandbox.getInfo).mockResolvedValue({
      state: "running",
      metadata: VALID,
    } as never);
    jest.mocked(Sandbox.connect).mockResolvedValue({
      files: { read: async () => "default\n", getInfo, remove },
      commands: {
        run: async (command: string, options?: Record<string, unknown>) => {
          if (command.includes("stream_status"))
            return options?.background
              ? { pid: 1, wait: async () => port }
              : port;
          if (options?.background) return input;
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"),
              width: 800,
              height: 600,
              capturedAt: 0,
            }),
            stderr: "",
          };
        },
      },
    } as never);

    const response = await post(
      postRequest({
        action: "resume",
        browserSessionName: "default",
        requestId: "a".repeat(36),
      }),
      routeContext(),
    );

    expect(response.status).toBe(503);
    expect(getInfo).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledTimes(1);
    const { event, fields } = loggedEvent();
    expect(event).toBe("agent_browser_preview_post_unavailable");
    expect(fields).toMatchObject({
      failure_stage: "capture_frame",
      post_capture_context_status: "recorded",
      capture_stage: "fresh_stat",
      capture_error_kind: "other_error",
    });
    expect(freshStatFields(fields)).toEqual([]);
    expect(JSON.stringify(fields)).not.toMatch(/PRIVATE|\/dev\/shm/);
  });
});

/** A real encoder's JPEG, sized differently from the bridge's 800x600. */
const generatedJpeg = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: "#336699" } })
    .jpeg({ quality: 65 })
    .toBuffer();

describe("passive fresh Agent GET screenshot", () => {
  const bridgeFrame = JSON.stringify({
    data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"),
    width: 800,
    height: 600,
    capturedAt: 0,
  });
  // The production failure: the bridge reaches its deadline before a valid frame.
  const stalledBridge = async () => ({ exitCode: 3, stdout: "", stderr: "" });
  const workingBridge = async () => ({ exitCode: 0, stdout: bridgeFrame });

  async function passiveGet({
    initial = { state: "agent", runActive: true },
    fresh = true,
    bytes = () => generatedJpeg(37, 23),
    names = ["default\n", "default\n"],
    bridge = stalledBridge,
    status = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ data: { port: 1 } }),
    }),
  }: {
    initial?: Record<string, unknown>;
    fresh?: boolean;
    bytes?: () => unknown;
    names?: string[];
    bridge?: () => Promise<unknown>;
    status?: () => Promise<unknown>;
  } = {}) {
    jest.mocked(getConvexClient).mockImplementation(
      () =>
        ({
          query: async () =>
            sessionRow({ controlledSessionName: "default", ...initial }),
        }) as never,
    );
    const run = jest.fn(
      async (command: string, options?: { background?: boolean }) => {
        if (options?.background)
          return {
            pid: 1,
            wait: command.includes('"action":') ? status : bridge,
          };
        if (command.includes('"action":"screenshot"'))
          return { exitCode: 0, stdout: "" };
        return bridge();
      },
    );
    let nameReads = 0;
    const read = jest.fn(
      async (_path: string, options?: { format?: string }) =>
        options?.format === "bytes" ? bytes() : names[nameReads++],
    );
    const remove = jest.fn(async () => undefined);
    jest.mocked(Sandbox.getInfo).mockResolvedValue({
      state: "running",
      metadata: VALID,
    } as never);
    jest.mocked(Sandbox.connect).mockResolvedValue({
      files: { read, getInfo: async () => ({ size: 6 }), remove },
      commands: { run },
    } as never);
    const response = await get(
      fresh ? freshRequest() : getRequest(),
      routeContext(),
    );
    const commands = run.mock.calls.map(([command]) => command);
    return {
      response,
      remove,
      nameReads: () => nameReads,
      screenshots: commands.filter((command) =>
        command.includes('"action":"screenshot"'),
      ).length,
      bridges: commands.filter((command) => !command.includes('"action":'))
        .length,
    };
  }

  it("serves the fresh screenshot at its own size when the frame bridge stalls", async () => {
    const screenshot = await generatedJpeg(37, 23);
    const before = Date.now();
    const { response, remove, nameReads, screenshots, bridges } =
      await passiveGet({ bytes: () => screenshot });

    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toEqual({
      state: "agent",
      frame: {
        image: `data:image/jpeg;base64,${screenshot.toString("base64")}`,
        width: 37,
        height: 23,
        capturedAt: expect.any(Number),
        browserSessionName: "default",
      },
      frameHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      now: expect.any(Number),
    });
    expect(body.frame.capturedAt).toBeGreaterThanOrEqual(before);
    expect(body.frame.capturedAt).toBeLessThanOrEqual(body.now);
    // Initial and final selection reads, one screenshot, no bridge, one cleanup.
    expect(nameReads()).toBe(2);
    expect(screenshots).toBe(1);
    expect(bridges).toBe(0);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(phLogger.info).not.toHaveBeenCalled();
  });

  it("fails closed on a malformed screenshot with the existing event", async () => {
    const { response, remove, bridges } = await passiveGet({
      bytes: () => Buffer.from([0xff, 0xd8, 0xff, 0xd9]),
    });

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ state: "disconnected" });
    expect(bridges).toBe(0);
    expect(remove).toHaveBeenCalledTimes(1);
    const { event, fields } = loggedEvent();
    expect(event).toBe("agent_browser_preview_get_unavailable");
    expect(fields).toMatchObject({
      failure_stage: "capture_frame",
      fresh_requested: true,
      capture_stage: "fresh_validation",
      capture_error_kind: "preview_unavailable",
    });
    expect(JSON.stringify(fields)).not.toMatch(/\/dev\/shm/);
  });

  it("returns stale when the selection changed during the screenshot", async () => {
    const { response, remove, nameReads, screenshots } = await passiveGet({
      names: ["default\n", "other\n"],
    });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ state: "stale" });
    expect(nameReads()).toBe(2);
    expect(screenshots).toBe(1);
    expect(remove).toHaveBeenCalledTimes(1);
  });

  it("takes no screenshot when the status lookup fails", async () => {
    const { response, screenshots, bridges } = await passiveGet({
      status: async () => {
        throw new TimeoutError("PRIVATE deadline");
      },
    });

    expect(response.status).toBe(503);
    expect(screenshots).toBe(0);
    expect(bridges).toBe(0);
    expect(loggedEvent().fields).toMatchObject({
      failure_stage: "capture_frame",
      capture_stage: "stream_status",
    });
  });

  it.each<[string, Parameters<typeof passiveGet>[0], number]>([
    ["a nonfresh Agent GET", { fresh: false }, 0],
    ["an inactive run", { initial: { state: "agent", runActive: false } }, 1],
    ["a human-controlled session", { initial: { state: "human" } }, 1],
    ["a recovery session", { initial: { state: "recovery" } }, 1],
  ])(
    "keeps the bridge frame and its size for %s",
    async (_case, input, screenshotCount) => {
      const strict = await passiveGet({ ...input, bridge: workingBridge });
      expect(strict.response.status).toBe(200);
      expect(await strict.response.json()).toMatchObject({
        frame: { width: 800, height: 600 },
      });
      expect(strict.bridges).toBe(1);
      expect(strict.screenshots).toBe(screenshotCount);

      // The same stalled bridge still fails this request as before.
      jest.mocked(phLogger.info).mockClear();
      const stalled = await passiveGet(input);
      expect(stalled.response.status).not.toBe(200);
      expect(stalled.bridges).toBe(1);
      expect(stalled.screenshots).toBe(0);
    },
  );
});

describe("Browser Preview FileNotFound close confirmation", () => {
  const fileNotFound = () => new FileNotFoundError("PRIVATE preview.jpg");
  const closedRow = (overrides = {}) =>
    sessionRow({ state: "closed", runActive: false, ...overrides });

  async function freshGet({
    initial = { state: "agent", runActive: true },
    reread = async (_signal?: AbortSignal) => closedRow() as unknown,
    bytes = () => {
      throw fileNotFound();
    },
    stat,
    activeName,
    fresh = true,
    controller = new AbortController(),
  }: {
    initial?: Record<string, unknown>;
    reread?: (signal?: AbortSignal) => Promise<unknown>;
    bytes?: () => unknown;
    stat?: () => Promise<unknown>;
    activeName?: () => string;
    fresh?: boolean;
    controller?: AbortController;
  } = {}) {
    const confirm = jest.fn(
      (
        reference: unknown,
        args: Record<string, unknown>,
        signal?: AbortSignal,
      ) => reread(signal),
    );
    jest.mocked(getConvexClient).mockImplementation(
      (signal?: AbortSignal) =>
        ({
          query: async (reference: unknown, args: Record<string, unknown>) =>
            args.allowEnded
              ? confirm(reference, args, signal)
              : sessionRow(initial),
        }) as never,
    );
    const sandbox = connectFreshRead({ bytes, stat, activeName });
    const request = fresh
      ? freshRequest(controller.signal)
      : getRequest(controller.signal);
    const response = await get(request, routeContext());
    return { ...sandbox, response, confirm };
  }

  it("returns the existing 410 only when the same authorized browser is closed", async () => {
    const { response, confirm, screenshots, bytesReads, remove } =
      await freshGet();

    expect(response.status).toBe(410);
    expect(await response.json()).toEqual({ state: "closed" });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith(
      "getForBackend",
      {
        serviceKey: "test-only-service-key",
        userId: "owner",
        sessionId: SESSION_ID,
        allowEnded: true,
      },
      expect.any(AbortSignal),
    );
    expect(screenshots()).toBe(1);
    expect(bytesReads()).toBe(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(phLogger.info).not.toHaveBeenCalled();
  });

  const missingActiveName = () => {
    throw new FileNotFoundError("PRIVATE active-session");
  };

  it.each([true, false])(
    "returns 410 when the initial selection disappears during confirmed closure (fresh=%s)",
    async (fresh) => {
      const { response, confirm, screenshots, bytesReads } = await freshGet({
        fresh,
        activeName: missingActiveName,
      });

      expect(response.status).toBe(410);
      expect(await response.json()).toEqual({ state: "closed" });
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(confirm).toHaveBeenCalledWith(
        "getForBackend",
        {
          serviceKey: "test-only-service-key",
          userId: "owner",
          sessionId: SESSION_ID,
          allowEnded: true,
        },
        expect.any(AbortSignal),
      );
      expect(screenshots()).toBe(0);
      expect(bytesReads()).toBe(0);
      expect(phLogger.info).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "keeps loading when the selection is gone before closure is visible (fresh=%s)",
    async (fresh) => {
      const { response, confirm, screenshots } = await freshGet({
        fresh,
        activeName: missingActiveName,
        reread: async () => sessionRow({ state: "agent", runActive: true }),
      });

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ state: "loading" });
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(screenshots()).toBe(0);
      expect(loggedEvent().fields).toMatchObject({
        failure_stage: "read_active_session",
        active_session_read_diagnostic_version: 1,
        active_session_read_error_kind: "file_not_found",
      });
    },
  );

  /**
   * The initial selection read succeeds and a genuine fresh frame is captured;
   * only the post-capture verification read loses the file to owner cleanup.
   */
  const missingAfterCapture = () => {
    let reads = 0;
    return {
      activeNameReads: () => reads,
      activeName: () => {
        reads += 1;
        if (reads === 1) return "default\n";
        throw new FileNotFoundError("PRIVATE active-session");
      },
    };
  };
  // A passive Agent GET returns the screenshot itself, so it must be a real JPEG.
  const capturedJpeg = () => generatedJpeg(37, 23);

  it("returns 410 when the post-capture verification read loses its file to confirmed closure", async () => {
    const { activeName, activeNameReads } = missingAfterCapture();
    const { response, confirm, screenshots, bytesReads, remove } =
      await freshGet({ activeName, bytes: capturedJpeg });

    expect(response.status).toBe(410);
    expect(await response.json()).toEqual({ state: "closed" });
    expect(activeNameReads()).toBe(2);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm).toHaveBeenCalledWith(
      "getForBackend",
      {
        serviceKey: "test-only-service-key",
        userId: "owner",
        sessionId: SESSION_ID,
        allowEnded: true,
      },
      expect.any(AbortSignal),
    );
    expect(screenshots()).toBe(1);
    expect(bytesReads()).toBe(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(phLogger.info).not.toHaveBeenCalled();
  });

  it("keeps loading at verification when the owner is still active after one guarded proof", async () => {
    const { activeName, activeNameReads } = missingAfterCapture();
    const { response, confirm, screenshots, bytesReads } = await freshGet({
      activeName,
      bytes: capturedJpeg,
      reread: async () => sessionRow({ state: "agent", runActive: true }),
    });

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ state: "loading" });
    expect(activeNameReads()).toBe(2);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(screenshots()).toBe(1);
    expect(bytesReads()).toBe(1);
    const { event, fields } = loggedEvent();
    expect(event).toBe("agent_browser_preview_get_unavailable");
    expect(fields).toMatchObject({
      failure_stage: "verify_active_session",
      fresh_requested: true,
      handoff_state: "agent",
      run_active: true,
      active_session_read_diagnostic_version: 1,
      active_session_read_error_kind: "file_not_found",
    });
    expect(JSON.stringify(fields)).not.toMatch(/PRIVATE|\/dev\/shm/);
  });

  it("does not recheck closure during nonfresh post-capture verification", async () => {
    const { activeName, activeNameReads } = missingAfterCapture();
    const { response, confirm } = await freshGet({ fresh: false, activeName });

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ state: "loading" });
    expect(activeNameReads()).toBe(2);
    expect(confirm).not.toHaveBeenCalled();
    expect(loggedEvent().fields).toMatchObject({
      failure_stage: "verify_active_session",
      fresh_requested: false,
      active_session_read_error_kind: "file_not_found",
    });
  });

  it.each<[string, Parameters<typeof freshGet>[0]]>([
    [
      "a human-controlled session",
      {
        initial: { state: "human", runActive: true },
        activeName: missingActiveName,
      },
    ],
    [
      "a generic not-found",
      {
        activeName: () => {
          throw new NotFoundError("PRIVATE generic");
        },
      },
    ],
  ])(
    "does not confirm a close after an active-session error in %s",
    async (_case, options) => {
      const { response, confirm } = await freshGet(options);
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ state: "loading" });
      expect(confirm).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["a missing or superseded row", async () => null],
    ["an active row", async () => sessionRow({ state: "agent" })],
    [
      "an inactive row still open",
      async () => sessionRow({ state: "agent", runActive: false }),
    ],
    ["another session", async () => closedRow({ sessionId: "b".repeat(32) })],
    ["another run", async () => closedRow({ runId: `run_${"b".repeat(26)}` })],
    ["another owner", async () => closedRow({ userId: "different-owner" })],
    [
      "an unavailable lookup",
      async () => {
        throw new Error("PRIVATE database failure");
      },
    ],
  ] as const)(
    "retains the 503 and its diagnostic after %s",
    async (_case, reread) => {
      const { response, confirm } = await freshGet({ reread });

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ state: "disconnected" });
      expect(confirm).toHaveBeenCalledTimes(1);
      const { event, fields } = loggedEvent();
      expect(event).toBe("agent_browser_preview_get_unavailable");
      expect(fields).toMatchObject({
        capture_fresh_read_phase: "sdk_read",
        capture_fresh_read_error_kind: "file_not_found",
      });
      expect(JSON.stringify(fields)).not.toMatch(/PRIVATE|\/dev\/shm/);
    },
  );

  it.each<[string, Parameters<typeof freshGet>[0]]>([
    [
      "a human-controlled session",
      { initial: { state: "human", runActive: true } },
    ],
    ["an inactive run", { initial: { state: "agent", runActive: false } }],
    [
      "a generic not-found",
      {
        bytes: () => {
          throw new NotFoundError("PRIVATE generic error");
        },
      },
    ],
    [
      "a missing file at stat",
      {
        stat: async () => {
          throw fileNotFound();
        },
      },
    ],
    [
      "an SDK timeout",
      {
        bytes: () => {
          throw new TimeoutError("PRIVATE deadline");
        },
      },
    ],
  ])(
    "leaves %s on the original path without a reread",
    async (_case, input) => {
      const { response, confirm } = await freshGet(input);

      expect(response.status).toBe(503);
      expect(confirm).not.toHaveBeenCalled();
      expect(loggedEvent().event).toBe("agent_browser_preview_get_unavailable");
    },
  );

  it("keeps the original 503 when the request aborts during confirmation", async () => {
    const controller = new AbortController();
    const { response, confirm } = await freshGet({
      controller,
      reread: async (signal) => {
        controller.abort();
        signal?.throwIfAborted();
        return closedRow();
      },
    });

    expect(response.status).toBe(503);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0][2]?.aborted).toBe(true);
  });

  it("does not reread a closed row after the request has already aborted", async () => {
    const controller = new AbortController();
    const { response, confirm } = await freshGet({
      controller,
      bytes: () => {
        controller.abort();
        throw fileNotFound();
      },
    });

    expect(response.status).toBe(503);
    expect(confirm).not.toHaveBeenCalled();
  });
});

describe("passive fresh selected-CLOSE proof mismatch confirmation", () => {
  // The mocked SDK class; the real one takes a CommandResult.
  const Exit = CommandExitError as unknown as new (message: string) => Error;
  const closedRow = (overrides = {}) =>
    sessionRow({ state: "closed", runActive: false, ...overrides });
  /**
   * The status helper's exit2 missing-socket packet: its local close proof was
   * refused as mismatched beside the guest's record of a just-completed,
   * successful CLOSE of the selected session. The latest OPEN was another
   * session's, which the route neither requires nor reads.
   */
  const packet = (override: Record<string, unknown> = {}) =>
    JSON.stringify({
      diagnostic_reason: "socket_stat",
      diagnostic_error: "missing",
      cp1: 2,
      open_receipt_version: 1,
      open_receipt_status: "recorded",
      open_phase: "completed",
      open_exit: 0,
      open_session_matches: false,
      open_age: "lt60s",
      close_receipt: closeReceipt(),
      ...override,
    });
  const closeReceipt = (
    phase = "completed",
    exit: number | string = 0,
    scope = "selected_session",
    age = "lt10s",
  ) => [1, "recorded", phase, exit, scope, age, "unavailable"];

  async function statusExitGet({
    initial = { state: "agent", runActive: true },
    exitCode = 2,
    stdout = packet(),
    reread = async (_signal?: AbortSignal) => closedRow() as unknown,
    fresh = true,
    controller = new AbortController(),
    beforeExit = () => undefined,
  }: {
    initial?: Record<string, unknown>;
    exitCode?: number;
    stdout?: string;
    reread?: (signal?: AbortSignal) => Promise<unknown>;
    fresh?: boolean;
    controller?: AbortController;
    beforeExit?: () => void;
  } = {}) {
    const confirm = jest.fn(
      (
        _reference: unknown,
        _args: Record<string, unknown>,
        signal?: AbortSignal,
      ) => reread(signal),
    );
    jest.mocked(getConvexClient).mockImplementation(
      (signal?: AbortSignal) =>
        ({
          query: async (reference: unknown, args: Record<string, unknown>) =>
            args.allowEnded
              ? confirm(reference, args, signal)
              : sessionRow(initial),
        }) as never,
    );
    const exit = Object.assign(new Exit("PRIVATE exit"), {
      result: { exitCode, stdout, stderr: "PRIVATE" },
    });
    const run = jest.fn(
      async (_command: string, options?: { background?: boolean }) =>
        options?.background
          ? {
              pid: 1,
              wait: async () => {
                beforeExit();
                throw exit;
              },
              kill: jest.fn(),
              disconnect: jest.fn(),
            }
          : { exitCode: 0, stdout: "" },
    );
    jest.mocked(Sandbox.getInfo).mockResolvedValue({
      state: "running",
      metadata: VALID,
    } as never);
    jest.mocked(Sandbox.connect).mockResolvedValue({
      files: { read: async () => "default\n" },
      commands: { run },
    } as never);
    const request = fresh
      ? freshRequest(controller.signal)
      : getRequest(controller.signal);
    const response = await get(request, routeContext());
    return { response, confirm, run };
  }
  const expectExistingUnavailable = async (
    response: Awaited<ReturnType<typeof statusExitGet>>["response"],
  ) => {
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ state: "disconnected" });
    const { event, fields } = loggedEvent();
    expect(event).toBe("agent_browser_preview_get_unavailable");
    expect(fields).toMatchObject({
      failure_stage: "capture_frame",
      capture_stage: "stream_status",
      capture_error_kind: "command_exit",
      capture_command_exit_code: 2,
    });
    expect(JSON.stringify(fields)).not.toMatch(/PRIVATE|\/dev\/shm/);
    return fields;
  };

  it.each([
    ["beside another session's OPEN", packet()],
    [
      "without an OPEN receipt",
      packet({
        open_receipt_version: undefined,
        open_receipt_status: undefined,
      }),
    ],
  ])(
    "returns 410 only after the same authorized browser reads closed %s",
    async (_case, stdout) => {
      const { response, confirm, run } = await statusExitGet({ stdout });

      expect(response.status).toBe(410);
      expect(await response.json()).toEqual({ state: "closed" });
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(confirm).toHaveBeenCalledWith(
        "getForBackend",
        {
          serviceKey: "test-only-service-key",
          userId: "owner",
          sessionId: SESSION_ID,
          allowEnded: true,
        },
        expect.any(AbortSignal),
      );
      // The single status lookup; no screenshot, bridge or provider retry.
      expect(run).toHaveBeenCalledTimes(1);
      expect(phLogger.info).not.toHaveBeenCalled();
    },
  );

  it.each<[string, () => Promise<unknown>, string]>([
    [
      "the same owner's run still active",
      async () => sessionRow({ state: "agent", runActive: true }),
      "still_active",
    ],
    [
      "the same owner's run still active in recovery",
      async () => sessionRow({ state: "recovery", runActive: true }),
      "still_active",
    ],
    ["a missing or superseded row", async () => null, "unconfirmed"],
    [
      "a closed row whose run is still active",
      async () => closedRow({ runActive: true }),
      "unconfirmed",
    ],
    [
      "an inactive row still open",
      async () => sessionRow({ state: "agent", runActive: false }),
      "unconfirmed",
    ],
    [
      "another run",
      async () => closedRow({ runId: `run_${"b".repeat(26)}` }),
      "unconfirmed",
    ],
    [
      "another owner",
      async () => closedRow({ userId: "different-owner" }),
      "unconfirmed",
    ],
    [
      "another owner's active run",
      async () => sessionRow({ state: "agent", userId: "different-owner" }),
      "unconfirmed",
    ],
    [
      "an active run without a state",
      async () => sessionRow({ state: undefined }),
      "unconfirmed",
    ],
    [
      "an unavailable lookup",
      async () => {
        throw new Error("PRIVATE database failure");
      },
      "failed",
    ],
  ])(
    "retains the 503 and its diagnostic after %s",
    async (_case, reread, outcome) => {
      const { response, confirm } = await statusExitGet({ reread });

      expect(confirm).toHaveBeenCalledTimes(1);
      const fields = await expectExistingUnavailable(response);
      expect(fields).toMatchObject({
        handoff_state: "agent",
        run_active: true,
        capture_close_receipt_status: "recorded",
        capture_close_proof_failure_v1: "proof_mismatch",
      });
      // Last, after every older diagnostic, with only its closed value.
      expect(Object.entries(fields).at(-1)).toEqual([
        "capture_selected_close_reread_v1",
        outcome,
      ]);
    },
  );

  it.each([
    [
      "a closed row",
      async (controller: AbortController) => {
        controller.abort();
        // Even a successful lookup can settle after the request ends.
        return closedRow();
      },
    ],
    [
      "a still-active row",
      async (controller: AbortController) => {
        controller.abort();
        return sessionRow({ state: "agent", runActive: true });
      },
    ],
    [
      "a rejected lookup",
      async (controller: AbortController) => {
        controller.abort();
        throw new Error("PRIVATE aborted lookup");
      },
    ],
  ])(
    "keeps the original 503 when the request aborts during confirmation with %s",
    async (_case, settle) => {
      const controller = new AbortController();
      const { response, confirm } = await statusExitGet({
        controller,
        reread: () => settle(controller),
      });

      const fields = await expectExistingUnavailable(response);
      expect(confirm).toHaveBeenCalledTimes(1);
      expect(confirm.mock.calls[0][2]?.aborted).toBe(true);
      expect(fields).toHaveProperty(
        "capture_selected_close_reread_v1",
        "aborted",
      );
    },
  );

  it("does not reread after the request has already aborted", async () => {
    const controller = new AbortController();
    const { response, confirm } = await statusExitGet({
      controller,
      beforeExit: () => controller.abort(),
    });

    const fields = await expectExistingUnavailable(response);
    expect(confirm).not.toHaveBeenCalled();
    expect(fields).toHaveProperty(
      "capture_selected_close_reread_v1",
      "skipped",
    );
  });

  it("reads only the existing result checks and reports nothing when they throw", async () => {
    const reads: string[] = [];
    const row = sessionRow({ state: "agent", runActive: true });
    const { response, confirm } = await statusExitGet({
      reread: async () =>
        new Proxy(row, {
          get(target, key, receiver) {
            if (key === "then") return undefined;
            reads.push(String(key));
            if (key === "userId") throw new Error("PRIVATE getter");
            return Reflect.get(target, key, receiver);
          },
        }),
    });

    expect(confirm).toHaveBeenCalledTimes(1);
    const fields = await expectExistingUnavailable(response);
    expect(fields).toHaveProperty(
      "capture_close_proof_failure_v1",
      "proof_mismatch",
    );
    expect(fields).not.toHaveProperty("capture_selected_close_reread_v1");
    expect(
      reads.every((key) =>
        ["state", "runActive", "sessionId", "runId", "userId"].includes(key),
      ),
    ).toBe(true);
  });

  it.each<[string, Parameters<typeof statusExitGet>[0]]>([
    ["proof absent", { stdout: packet({ cp1: 0 }) }],
    ["a superseded selection", { stdout: packet({ cp1: 5 }) }],
    ["an older helper", { stdout: packet({ cp1: undefined }) }],
    [
      "another session's CLOSE",
      {
        stdout: packet({
          close_receipt: closeReceipt(undefined, undefined, "other_session"),
        }),
      },
    ],
    [
      "a CLOSE of all sessions",
      {
        stdout: packet({
          close_receipt: closeReceipt(undefined, undefined, "all_sessions"),
        }),
      },
    ],
    [
      "an older CLOSE",
      {
        stdout: packet({
          close_receipt: closeReceipt(undefined, undefined, undefined, "lt60s"),
        }),
      },
    ],
    [
      "a CLOSE still started",
      { stdout: packet({ close_receipt: closeReceipt("started", "none") }) },
    ],
    [
      "a failed CLOSE",
      { stdout: packet({ close_receipt: closeReceipt(undefined, 1) }) },
    ],
    [
      "no recorded CLOSE",
      { stdout: packet({ close_receipt: [1, "not_observed"] }) },
    ],
    ["a nonfresh request", { fresh: false }],
  ])("leaves %s on the original 503 without a reread", async (_case, input) => {
    const { response, confirm } = await statusExitGet(input);

    expect(confirm).not.toHaveBeenCalled();
    expect(await expectExistingUnavailable(response)).not.toHaveProperty(
      "capture_selected_close_reread_v1",
    );
  });

  it.each<[string, Parameters<typeof statusExitGet>[0]]>([
    ["a recovery session", { initial: { state: "recovery", runActive: true } }],
    ["an inactive run", { initial: { state: "agent", runActive: false } }],
  ])(
    "reports a skipped reread for %s on the original 503",
    async (_case, input) => {
      const { response, confirm } = await statusExitGet(input);

      expect(confirm).not.toHaveBeenCalled();
      const fields = await expectExistingUnavailable(response);
      expect(Object.entries(fields).at(-1)).toEqual([
        "capture_selected_close_reread_v1",
        "skipped",
      ]);
    },
  );

  it.each<[string, Parameters<typeof statusExitGet>[0]]>([
    ["a deadline exit", { exitCode: 3 }],
    [
      "an unreadable socket",
      { stdout: packet({ diagnostic_error: "permission" }) },
    ],
  ])("leaves %s on the original 503 without a reread", async (_case, input) => {
    const { response, confirm } = await statusExitGet(input);

    expect(confirm).not.toHaveBeenCalled();
    expect(response.status).toBe(503);
    expect(loggedEvent().fields).not.toHaveProperty(
      "capture_close_proof_failure_v1",
    );
  });
});

describe("GET status wait progress", () => {
  const frames = (letters: string) =>
    [...letters].map((letter) => `hp1:${letter}\n`).join("");
  /** The request JSON quoted as the helper's last command argument. */
  const requestOf = (command: string) =>
    JSON.parse(/'(\{[^']*\})'$/.exec(command)![1]) as Record<string, unknown>;
  const progressFields = (fields: Record<string, unknown>) =>
    Object.fromEntries(
      Object.entries(fields).filter(([key]) => key.startsWith("capture_sdk_")),
    );

  /** A pinned-SDK-shaped handle whose own buffered output reads are recorded. */
  const progressHandle = (
    wait: () => Promise<unknown>,
    stderr: () => unknown,
    stdout: () => unknown = () => "",
  ) => {
    const reads = jest.fn(stderr);
    const stdoutReads = jest.fn(stdout);
    return {
      reads,
      stdoutReads,
      handle: {
        pid: 1,
        wait: jest.fn(wait),
        get stderr() {
          return reads();
        },
        get stdout() {
          return stdoutReads();
        },
        kill: jest.fn(),
        disconnect: jest.fn(),
      },
    };
  };
  /** Clock reads: before the start request, at acknowledgement, at rejection. */
  const clock = (...values: Array<number | (() => number)>) => {
    const now = jest.spyOn(performance, "now");
    for (const value of values)
      if (typeof value === "number") now.mockReturnValueOnce(value);
      else now.mockImplementationOnce(value);
  };
  const connect = (
    run: (command: string, options?: Record<string, unknown>) => unknown,
    write?: (path: string) => Promise<unknown>,
  ) => {
    jest.mocked(Sandbox.getInfo).mockResolvedValue({
      state: "running",
      metadata: VALID,
    } as never);
    jest.mocked(Sandbox.connect).mockResolvedValue({
      files: { read: async () => "default\n", ...(write && { write }) },
      commands: { run },
    } as never);
  };
  const timeout = () =>
    new TimeoutError("PRIVATE deadline https://private.invalid/?token=PRIVATE");
  // Literal copies of the texts the pinned E2B SDK appends after its private
  // transport message as `${message}: ${text}` when it builds a TimeoutError.
  const SDK_TEXTS = {
    rpc_deadline:
      "This error is likely due to exceeding 'timeoutMs' — the total time a long running request (like command execution or directory watch) can be active. It can be modified by passing 'timeoutMs' when making the request. Use '0' to disable the timeout.",
    rpc_canceled:
      "This error is likely due to exceeding 'requestTimeoutMs'. You can pass the request timeout value as an option when making the request.",
    sandbox_unavailable:
      "The sandbox was killed or reached its timeout. You can modify the sandbox timeout by passing 'timeoutMs' when starting the sandbox or calling '.setTimeout' on the sandbox with the desired timeout.",
    sandbox_gone:
      "The sandbox was killed or reached its end of life while the request was in flight.",
  } as const;
  const PRIVATE_PREFIX =
    "PRIVATE [deadline_exceeded] https://private.invalid/?token=PRIVATE";
  const sdkTimeout = (
    origin: keyof typeof SDK_TEXTS,
    prefix: string = PRIVATE_PREFIX,
  ) => new TimeoutError(`${prefix}: ${SDK_TEXTS[origin]}`);
  // Neither the private prefix nor any SDK text may reach the event.
  const LEAKED = /PRIVATE|hp1|likely due|end of life|timeoutMs/;
  /** Run GET with a status wait that rejects after the given delivered output. */
  async function rejectedGet(
    error: unknown,
    stderr: () => unknown,
    stdout?: () => unknown,
  ) {
    const { handle, reads, stdoutReads } = progressHandle(
      async () => {
        throw error;
      },
      stderr,
      stdout,
    );
    const run = jest.fn(
      async (_command: string, _options?: Record<string, unknown>) => handle,
    );
    connect(run);
    const response = await get(getRequest(), routeContext());
    return { response, run, reads, stdoutReads, wait: handle.wait };
  }

  it.each<[string, string]>([
    // Not proof the helper never ran: frames can be dropped or undelivered.
    ["", "none_delivered"],
    [frames("e"), "entered"],
    // Socket path initialized, before the local write-attempt boundary.
    [frames("ec"), "connecting"],
    [frames("ecw"), "write_attempted"],
    // A helper-selected disposition, not actual exit delivery.
    [frames("ecwd"), "write_deadline"],
  ])(
    "projects delivered progress %j as %s beside the unchanged SDK wait group",
    async (stderr, label) => {
      clock(1_000, 1_200, 8_100);

      const { response, run, reads } = await rejectedGet(
        timeout(),
        () => stderr,
      );

      // The existing response for an SDK status rejection.
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ state: "disconnected" });
      expect(run).toHaveBeenCalledTimes(1);
      expect(reads).toHaveBeenCalledTimes(1);
      const { event, fields } = loggedEvent();
      expect(event).toBe("agent_browser_preview_get_unavailable");
      expect(fields).toMatchObject({
        failure_stage: "capture_frame",
        capture_stage: "stream_status",
        capture_error_kind: "timeout",
        capture_command_exit_code: "none",
      });
      expect(progressFields(fields)).toEqual({
        capture_sdk_command_diagnostic_version: 1,
        capture_sdk_command_phase: "wait",
        capture_sdk_start_ack_latency: "lt1s",
        capture_sdk_wait_progress_v1: `${label}:gte7s`,
        // A TimeoutError without any pinned SDK text.
        capture_sdk_wait_timeout_origin_v1: "unclassified",
      });
      expect(JSON.stringify(fields)).not.toMatch(/PRIVATE|hp1|\/dev\/shm/);
    },
  );

  it("copies texts the installed SDK still produces", () => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const sdk = readFileSync(require.resolve("e2b"), "utf8");
    for (const text of Object.values(SDK_TEXTS))
      expect(sdk).toContain(JSON.stringify(text).slice(1, -1));
  });

  describe("SDK timeout origin", () => {
    const originOf = (fields: Record<string, unknown>) =>
      fields.capture_sdk_wait_timeout_origin_v1;

    it.each<[string, () => unknown, string]>([
      ["DeadlineExceeded", () => sdkTimeout("rpc_deadline"), "rpc_deadline"],
      ["Canceled", () => sdkTimeout("rpc_canceled"), "rpc_canceled"],
      [
        "Unavailable",
        () => sdkTimeout("sandbox_unavailable"),
        "sandbox_unavailable",
      ],
      [
        "a confirmed-gone health check",
        () => sdkTimeout("sandbox_gone"),
        "sandbox_gone",
      ],
      // The SDK's message may be empty; only the separator and text remain.
      [
        "an empty SDK message",
        () => sdkTimeout("rpc_canceled", ""),
        "rpc_canceled",
      ],
      // Only the final text counts, never one quoted inside the prefix.
      [
        "a prefix quoting another SDK text",
        () =>
          sdkTimeout(
            "rpc_deadline",
            `PRIVATE: ${SDK_TEXTS.sandbox_gone} ${SDK_TEXTS.rpc_canceled}`,
          ),
        "rpc_deadline",
      ],
    ])(
      "hints %s beside the unchanged wait group and response",
      async (_case, error, origin) => {
        clock(1_000, 1_200, 8_100);

        const { response, run, wait } = await rejectedGet(error(), () =>
          frames("ecw"),
        );

        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ state: "disconnected" });
        expect(run).toHaveBeenCalledTimes(1);
        expect(wait).toHaveBeenCalledTimes(1);
        const { event, fields } = loggedEvent();
        expect(event).toBe("agent_browser_preview_get_unavailable");
        expect(fields).toMatchObject({
          failure_stage: "capture_frame",
          capture_stage: "stream_status",
          capture_error_kind: "timeout",
          capture_command_exit_code: "none",
        });
        expect(progressFields(fields)).toEqual({
          capture_sdk_command_diagnostic_version: 1,
          capture_sdk_command_phase: "wait",
          capture_sdk_start_ack_latency: "lt1s",
          capture_sdk_wait_progress_v1: "write_attempted:gte7s",
          capture_sdk_wait_timeout_origin_v1: origin,
        });
        expect(JSON.stringify(fields)).not.toMatch(LEAKED);
      },
    );

    const withMessage = (descriptor: PropertyDescriptor) =>
      Object.defineProperty(
        new TimeoutError("PRIVATE original"),
        "message",
        descriptor,
      );
    it.each<[string, () => unknown]>([
      ["a compact legacy timeout", () => new TimeoutError("PRIVATE timeout")],
      [
        "no own message",
        () => new (TimeoutError as unknown as new () => Error)(),
      ],
      [
        "the SDK text without its separator",
        () => new TimeoutError(`PRIVATE ${SDK_TEXTS.rpc_deadline}`),
      ],
      [
        "a truncated SDK text",
        () =>
          new TimeoutError(`PRIVATE: ${SDK_TEXTS.sandbox_gone.slice(0, -1)}`),
      ],
      [
        "trailing whitespace",
        () => new TimeoutError(`PRIVATE: ${SDK_TEXTS.rpc_canceled}\n`),
      ],
      [
        "appended private text",
        () =>
          new TimeoutError(
            `PRIVATE: ${SDK_TEXTS.sandbox_unavailable} PRIVATE retry`,
          ),
      ],
      [
        "an ASCII hyphen for the SDK's em dash",
        () =>
          new TimeoutError(
            `PRIVATE: ${SDK_TEXTS.rpc_deadline.replace("—", "-")}`,
          ),
      ],
      [
        "a differently cased SDK text",
        () =>
          new TimeoutError(`PRIVATE: ${SDK_TEXTS.sandbox_gone.toUpperCase()}`),
      ],
      ["a non-string message", () => withMessage({ value: 42 })],
      // Never invoked: its exact SDK text would otherwise classify.
      [
        "an accessor message",
        () =>
          withMessage({
            get: () => `PRIVATE: ${SDK_TEXTS.rpc_deadline}`,
            configurable: true,
          }),
      ],
    ])(
      "records a TimeoutError with %s only as unclassified",
      async (_case, error) => {
        clock(1_000, 1_200, 3_900);

        const { response, run } = await rejectedGet(error(), () => "");

        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ state: "disconnected" });
        expect(run).toHaveBeenCalledTimes(1);
        const { fields } = loggedEvent();
        expect(fields).toMatchObject({
          capture_error_kind: "timeout",
          capture_sdk_command_phase: "wait",
          capture_sdk_wait_progress_v1: "none_delivered:lt3s",
        });
        expect(originOf(fields)).toBe("unclassified");
        expect(JSON.stringify(fields)).not.toMatch(LEAKED);
      },
    );

    it.each<[string, () => unknown, string]>([
      [
        "another SDK error",
        () => new Error(`${PRIVATE_PREFIX}: ${SDK_TEXTS.rpc_deadline}`),
        "other_error",
      ],
      [
        "a thrown string",
        () => `${PRIVATE_PREFIX}: ${SDK_TEXTS.sandbox_gone}`,
        "thrown_value",
      ],
    ])(
      "omits the hint for %s carrying an exact SDK text",
      async (_case, error, kind) => {
        clock(1_000, 1_200, 1_900);

        const { response } = await rejectedGet(error(), () => frames("ec"));

        expect(response.status).toBe(503);
        const { fields } = loggedEvent();
        expect(fields).toMatchObject({
          capture_error_kind: kind,
          capture_sdk_command_phase: "wait",
          capture_sdk_wait_progress_v1: "connecting:lt1s",
        });
        expect(fields).not.toHaveProperty("capture_sdk_wait_timeout_origin_v1");
        expect(JSON.stringify(fields)).not.toMatch(LEAKED);
      },
    );

    /** Run GET with a status start request that rejects before any handle. */
    async function startRejectedGet(error: unknown, fresh = false) {
      const run = jest.fn(async () => {
        throw error;
      });
      connect(run);
      const response = await get(
        fresh ? freshRequest() : getRequest(),
        routeContext(),
      );
      return { response, run };
    }

    it.each(
      [false, true].flatMap((fresh) =>
        [...Object.keys(SDK_TEXTS), "unclassified"].map(
          (origin) => [fresh, origin] as const,
        ),
      ),
    )(
      "appends the start origin last for a start timeout (fresh: %s, %s)",
      async (fresh, origin) => {
        const { response, run } = await startRejectedGet(
          origin === "unclassified"
            ? timeout()
            : sdkTimeout(origin as keyof typeof SDK_TEXTS),
          fresh,
        );

        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ state: "disconnected" });
        expect(run).toHaveBeenCalledTimes(1);
        const { event, fields } = loggedEvent();
        expect(event).toBe("agent_browser_preview_get_unavailable");
        expect(fields).toMatchObject({
          failure_stage: "capture_frame",
          fresh_requested: fresh,
          capture_stage: "stream_status",
          capture_error_kind: "timeout",
          capture_command_exit_code: "none",
        });
        // No wait label: no handle, acknowledgement or helper output exists.
        expect(progressFields(fields)).toEqual({
          capture_sdk_command_diagnostic_version: 1,
          capture_sdk_command_phase: "start",
          capture_sdk_start_timeout_origin_v1: origin,
        });
        expect(Object.keys(fields).at(-1)).toBe(
          "capture_sdk_start_timeout_origin_v1",
        );
        expect(JSON.stringify(fields)).not.toMatch(LEAKED);
      },
    );

    it.each<[string, () => unknown, string]>([
      [
        "another SDK error",
        () => new Error(`${PRIVATE_PREFIX}: ${SDK_TEXTS.rpc_deadline}`),
        "other_error",
      ],
      [
        "a thrown string",
        () => `${PRIVATE_PREFIX}: ${SDK_TEXTS.rpc_canceled}`,
        "thrown_value",
      ],
    ])(
      "omits the start origin for %s carrying an exact SDK text",
      async (_case, error, kind) => {
        const { response } = await startRejectedGet(error());

        expect(response.status).toBe(503);
        const { fields } = loggedEvent();
        expect(fields).toHaveProperty("capture_error_kind", kind);
        expect(progressFields(fields)).toEqual({
          capture_sdk_command_diagnostic_version: 1,
          capture_sdk_command_phase: "start",
        });
        expect(JSON.stringify(fields)).not.toMatch(LEAKED);
      },
    );
  });

  describe("retained stdout at the SDK deadline without progress", () => {
    const FIELD = "capture_sdk_wait_stdout_v1";
    const PRIVATE_STDOUT = '{"data":{"port":45678,"url":"PRIVATE"}}';
    const throwing = () => {
      throw new Error("PRIVATE getter");
    };

    it.each<[string, () => unknown, string | undefined]>([
      ["no stdout", () => "", "empty"],
      ["some stdout", () => PRIVATE_STDOUT, "nonempty"],
      ["only whitespace", () => "\n", "nonempty"],
      // The SDK's value for a handle that retains no output.
      ["an unretained buffer", () => undefined, undefined],
      ["a non-string buffer", () => Buffer.from("PRIVATE"), undefined],
      ["a boxed string", () => new String("PRIVATE"), undefined],
      ["a throwing getter", throwing, undefined],
    ])(
      "records %s without changing the failure",
      async (_case, stdout, expected) => {
        clock(1_000, 1_200, 8_100);

        const { response, run, wait, stdoutReads } = await rejectedGet(
          sdkTimeout("rpc_deadline"),
          () => "",
          stdout,
        );

        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ state: "disconnected" });
        expect(run).toHaveBeenCalledTimes(1);
        expect(wait).toHaveBeenCalledTimes(1);
        expect(stdoutReads).toHaveBeenCalledTimes(1);
        // No stdout callback is added to the command.
        expect(run.mock.calls[0][1]).not.toHaveProperty("onStdout");
        const { event, fields } = loggedEvent();
        expect(event).toBe("agent_browser_preview_get_unavailable");
        expect(fields).toMatchObject({
          capture_stage: "stream_status",
          capture_error_kind: "timeout",
          capture_command_exit_code: "none",
        });
        expect(progressFields(fields)).toEqual({
          capture_sdk_command_diagnostic_version: 1,
          capture_sdk_command_phase: "wait",
          capture_sdk_start_ack_latency: "lt1s",
          capture_sdk_wait_progress_v1: "none_delivered:gte7s",
          capture_sdk_wait_timeout_origin_v1: "rpc_deadline",
          ...(expected && { [FIELD]: expected }),
        });
        // The new field does not take the script selection's final slot.
        expect(Object.keys(fields).at(-1)).toBe("capture_status_script_v1");
        expect(JSON.stringify(fields)).not.toMatch(LEAKED);
        expect(JSON.stringify(fields)).not.toContain("45678");
      },
    );

    it.each<[string, () => unknown, () => unknown]>([
      [
        "delivered progress",
        () => sdkTimeout("rpc_deadline"),
        () => frames("ecw"),
      ],
      [
        "unrecognized stderr",
        () => sdkTimeout("rpc_deadline"),
        () => "PRIVATE",
      ],
      ["unreadable stderr", () => sdkTimeout("rpc_deadline"), throwing],
      ["a canceled request", () => sdkTimeout("rpc_canceled"), () => ""],
      ["an unclassified TimeoutError", () => timeout(), () => ""],
      [
        "another error carrying the deadline text",
        () => new Error(`${PRIVATE_PREFIX}: ${SDK_TEXTS.rpc_deadline}`),
        () => "",
      ],
    ])("never reads stdout for %s", async (_case, error, stderr) => {
      const { response, stdoutReads } = await rejectedGet(
        error(),
        stderr,
        () => PRIVATE_STDOUT,
      );

      expect(response.status).toBe(503);
      expect(stdoutReads).not.toHaveBeenCalled();
      const { fields } = loggedEvent();
      expect(fields).toHaveProperty("capture_sdk_command_phase", "wait");
      expect(fields).not.toHaveProperty(FIELD);
      expect(JSON.stringify(fields)).not.toMatch(LEAKED);
    });
  });

  it.each<[string, () => unknown]>([
    ["a partial trailing frame", () => frames("e") + "hp1:c"],
    ["out-of-order frames", () => frames("ce")],
    // Well-formed frames, but a sequence the helper cannot write.
    ["a success that never wrote its request", () => frames("ecs")],
    ["a contaminated prefix", () => "PRIVATE login\n" + frames("ecw")],
    ["a contaminated suffix", () => frames("ecw") + "PRIVATE warning\n"],
    ["oversized output", () => "PRIVATE ".repeat(100_000)],
  ])("records %s only as unrecognized", async (_case, stderr) => {
    clock(1_000, 1_200, 1_900);

    await rejectedGet(timeout(), stderr);

    const { fields } = loggedEvent();
    expect(fields).toHaveProperty(
      "capture_sdk_wait_progress_v1",
      "unrecognized:lt1s",
    );
    expect(JSON.stringify(fields)).not.toMatch(/PRIVATE|hp1|\/dev\/shm/);
  });

  it.each<[string, () => unknown]>([
    [
      "a throwing getter",
      () => {
        throw new Error("PRIVATE getter");
      },
    ],
    ["a non-string buffer", () => Buffer.from(frames("ecw"))],
  ])(
    "records %s as unreadable and keeps the original rejection",
    async (_case, stderr) => {
      clock(1_000, 1_200, 3_900);

      const { response } = await rejectedGet(timeout(), stderr);

      expect(response.status).toBe(503);
      const { fields } = loggedEvent();
      expect(fields).toMatchObject({
        capture_error_kind: "timeout",
        capture_sdk_command_phase: "wait",
        capture_sdk_wait_progress_v1: "unreadable:lt3s",
      });
      expect(JSON.stringify(fields)).not.toContain("PRIVATE");
    },
  );

  it.each<[string, Array<number | (() => number)>, string]>([
    ["under six seconds", [1_000, 1_100, 6_999], "lt6s"],
    ["adjacent to the SDK deadline", [1_000, 1_100, 7_999], "lt7s"],
    ["at the SDK deadline", [1_000, 1_100, 8_000], "gte7s"],
    [
      "with a rejection clock before the start",
      [1_000, 1_100, 999],
      "unmeasured",
    ],
    [
      "with a throwing rejection clock",
      [
        1_000,
        1_100,
        () => {
          throw new Error("PRIVATE clock");
        },
      ],
      "unmeasured",
    ],
  ])(
    "buckets total elapsed %s independently of acknowledgement",
    async (_case, values, bucket) => {
      clock(...values);

      await rejectedGet(timeout(), () => frames("ecw"));

      const { fields } = loggedEvent();
      expect(fields).toMatchObject({
        capture_sdk_start_ack_latency: "lt1s",
        capture_sdk_wait_progress_v1: `write_attempted:${bucket}`,
      });
    },
  );

  it("records progress for an SDK-only rejection without an exit", async () => {
    clock(1_000, 1_200, 7_500);

    await rejectedGet(
      new Error("PRIVATE Process exited without a result"),
      () => frames("ecws"),
    );

    const { fields } = loggedEvent();
    expect(fields).toMatchObject({
      capture_error_kind: "other_error",
      capture_sdk_command_phase: "wait",
      capture_sdk_wait_progress_v1: "write_success:lt7s",
    });
    expect(JSON.stringify(fields)).not.toContain("PRIVATE");
  });

  it("never reads the handle's output for a delivered exit", async () => {
    // The mocked SDK class; the real one takes a CommandResult.
    const Exit = CommandExitError as unknown as new (message: string) => Error;
    const { reads, stdoutReads } = await rejectedGet(
      new Exit("PRIVATE exit"),
      () => frames("ecwo"),
    );

    expect(reads).not.toHaveBeenCalled();
    expect(stdoutReads).not.toHaveBeenCalled();
    const { fields } = loggedEvent();
    expect(fields).toMatchObject({ capture_error_kind: "command_exit" });
    expect(progressFields(fields)).toEqual({});
  });

  it.each([
    [3, frames("ecwd"), "write_deadline"],
    [3, "", "none_delivered"],
    [3, "PRIVATE command stderr", undefined],
    [4, frames("ecwd"), undefined],
  ])(
    "records only closed helper progress from an eligible delivered exit (%s)",
    async (exitCode, stderr, expected) => {
      // Supply the settled result, not the live handle's transient stderr.
      const Exit = CommandExitError as unknown as new (
        message: string,
      ) => Error;
      const exit = Object.assign(new Exit("PRIVATE exit"), {
        result: { exitCode, stdout: "", stderr },
      });
      const { reads } = await rejectedGet(exit, () => frames("e"));

      expect(reads).not.toHaveBeenCalled();
      const { fields } = loggedEvent();
      expect(fields).toMatchObject({
        capture_stage: "stream_status",
        capture_error_kind: "command_exit",
        capture_command_exit_code: exitCode,
      });
      expect(fields.capture_sdk_delivered_exit_progress_v1).toBe(expected);
      expect(progressFields(fields)).toEqual(
        expected === undefined
          ? {}
          : { capture_sdk_delivered_exit_progress_v1: expected },
      );
      expect(JSON.stringify(fields)).not.toContain("PRIVATE");
    },
  );

  it("opts in only the GET status request, with the same start options and its own stderr observer", async () => {
    const { run } = await rejectedGet(timeout(), () => "");

    const [command, options] = run.mock.calls[0];
    expect(requestOf(command)).toEqual({
      action: "stream_status",
      owned_port: true,
      recognize_closed: true,
      observe_progress: true,
    });
    expect(options).toEqual({
      user: "root",
      timeoutMs: 7_000,
      background: true,
      onStderr: expect.any(Function),
    });
    // The SDK awaits each callback; a synchronous undefined adds no new await.
    expect((options!.onStderr as (data: unknown) => unknown)("x")).toBe(
      undefined,
    );
  });

  it("neither reads stderr nor logs when the status and frame succeed", async () => {
    const frame = JSON.stringify({
      data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"),
      width: 800,
      height: 600,
      capturedAt: 1,
    });
    const { handle, reads } = progressHandle(
      async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ data: { port: 1 } }),
        stderr: frames("ecws"),
      }),
      () => frames("ecws"),
    );
    const bridge = {
      pid: 2,
      wait: async () => ({ exitCode: 0, stdout: frame }),
    };
    connect(async (command: string, options?: Record<string, unknown>) =>
      options?.background
        ? command.includes('"action":')
          ? handle
          : bridge
        : { exitCode: 0, stdout: frame },
    );

    const response = await get(getRequest(), routeContext());

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      state: "recovery",
      frame: { width: 800, height: 600 },
    });
    expect(reads).not.toHaveBeenCalled();
    expect(phLogger.info).not.toHaveBeenCalled();
  });

  it("leaves the POST resume status request and its wait failure unopted", async () => {
    const commands: string[] = [];
    const { handle, reads, stdoutReads } = progressHandle(
      async () => {
        // An exact SDK text that the opted-in GET would classify.
        throw sdkTimeout("rpc_deadline");
      },
      // No progress: the opted-in GET would also read stdout.
      () => "",
    );
    const input = {
      pid: 2,
      sendStdin: jest.fn(async () => undefined),
      closeStdin: jest.fn(async () => undefined),
      wait: jest.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
    };
    const statusOptions: Array<Record<string, unknown> | undefined> = [];
    connect(async (command: string, options?: Record<string, unknown>) => {
      commands.push(command);
      if (command.includes("stream_status")) statusOptions.push(options);
      if (options?.background) return options.stdin ? input : handle;
      return {
        exitCode: 0,
        stdout: command.includes("stream_status")
          ? JSON.stringify({ data: { port: 1 } })
          : "",
        stderr: "",
      };
    });

    const response = await post(
      postRequest({
        action: "resume",
        browserSessionName: "default",
        requestId: "a".repeat(36),
      }),
      routeContext(),
    );

    expect(response.status).toBe(503);
    expect(handle.wait).toHaveBeenCalledTimes(1);
    expect(reads).not.toHaveBeenCalled();
    expect(stdoutReads).not.toHaveBeenCalled();
    const statusRequests = commands
      .filter((command) => command.includes("stream_status"))
      .map(requestOf);
    expect(statusRequests).toEqual([
      { action: "stream_status" },
      { action: "stream_status" },
    ]);
    // No stderr observer on any unopted status run.
    expect(statusOptions).toHaveLength(2);
    for (const options of statusOptions)
      expect(options).not.toHaveProperty("onStderr");
    const { event, fields } = loggedEvent();
    expect(event).toBe("agent_browser_preview_post_unavailable");
    expect(fields).toMatchObject({
      failure_stage: "capture_frame",
      capture_stage: "stream_status",
      capture_sdk_command_phase: "wait",
    });
    expect(fields).not.toHaveProperty("capture_sdk_wait_progress_v1");
    expect(fields).not.toHaveProperty("capture_sdk_wait_timeout_origin_v1");
    expect(fields).not.toHaveProperty("capture_sdk_delivered_exit_progress_v1");
    expect(fields).not.toHaveProperty("capture_sdk_write_progress_delivery_v1");
    expect(fields).not.toHaveProperty("capture_sdk_wait_stdout_v1");
    expect(JSON.stringify(fields)).not.toMatch(LEAKED);
  });

  it("leaves the POST resume status start timeout without an origin", async () => {
    const input = {
      pid: 2,
      sendStdin: jest.fn(async () => undefined),
      closeStdin: jest.fn(async () => undefined),
      wait: jest.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
    };
    connect(async (command: string, options?: Record<string, unknown>) => {
      if (options?.background) {
        if (options.stdin) return input;
        throw sdkTimeout("rpc_deadline");
      }
      return {
        exitCode: 0,
        stdout: command.includes("stream_status")
          ? JSON.stringify({ data: { port: 1 } })
          : "",
        stderr: "",
      };
    });

    const response = await post(
      postRequest({
        action: "resume",
        browserSessionName: "default",
        requestId: "a".repeat(36),
      }),
      routeContext(),
    );

    expect(response.status).toBe(503);
    const { event, fields } = loggedEvent();
    expect(event).toBe("agent_browser_preview_post_unavailable");
    expect(fields).toMatchObject({
      failure_stage: "capture_frame",
      capture_stage: "stream_status",
      capture_error_kind: "timeout",
    });
    expect(progressFields(fields)).toEqual({
      capture_sdk_command_diagnostic_version: 1,
      capture_sdk_command_phase: "start",
    });
    expect(JSON.stringify(fields)).not.toMatch(LEAKED);
  });

  describe("write-progress first delivery", () => {
    const WRITE_PREFIX = frames("ecw");
    type Chunk = { at: number; data: unknown; clock?: () => number };
    /**
     * A synthetic pinned-SDK transport on a deterministic monotonic clock. Like
     * e2b 2.52.1's CommandHandle, each decoded stderr chunk is appended to the
     * handle's buffer and then passed to this run's own onStderr, possibly
     * before the start call resolves to its caller. `early` chunks arrive
     * before acknowledgement, `late` ones during wait, then wait rejects.
     */
    async function deliveringGet({
      early = [],
      late = [],
      error = () => sdkTimeout("rpc_deadline"),
      finalStderr,
      request = getRequest,
      startAt = 1_000,
      ackAt = 1_200,
      rejectAt = 8_100,
      start,
      write,
      stagedMiss = false,
    }: {
      early?: Chunk[];
      late?: Chunk[];
      error?: () => unknown;
      finalStderr?: () => unknown;
      request?: () => NextRequest;
      startAt?: number;
      ackAt?: number;
      rejectAt?: number;
      start?: () => unknown;
      // Staging writes; omitted, the sandbox has none and runs inline.
      write?: (path: string) => Promise<unknown>;
      // The first attempt's wait settles with the staged-script-missing exit.
      stagedMiss?: boolean;
    }) {
      let now = startAt;
      const clockReads = jest
        .spyOn(performance, "now")
        .mockImplementation(() => now);
      let buffered = "";
      const callbackResults: unknown[] = [];
      let deliver = (_chunk: Chunk) => {};
      let misses = stagedMiss ? 1 : 0;
      const handle = {
        pid: 1,
        wait: jest.fn(async () => {
          if (misses-- > 0) {
            // The retry starts on the same clock.
            now = startAt;
            return { exitCode: 86, stdout: "", stderr: "" };
          }
          for (const chunk of late) deliver(chunk);
          now = rejectAt;
          throw error();
        }),
        get stderr() {
          return finalStderr ? finalStderr() : buffered;
        },
        kill: jest.fn(),
        disconnect: jest.fn(),
      };
      const run = jest.fn(
        async (_command: string, options?: Record<string, unknown>) => {
          const onStderr = options?.onStderr as
            ((data: unknown) => unknown) | undefined;
          deliver = (chunk) => {
            now = chunk.at;
            if (chunk.clock) clockReads.mockImplementationOnce(chunk.clock);
            if (typeof chunk.data === "string") buffered += chunk.data;
            if (onStderr) callbackResults.push(onStderr(chunk.data));
          };
          for (const chunk of early) deliver(chunk);
          if (start) start();
          now = ackAt;
          return handle;
        },
      );
      connect(run, write);
      const response = await get(request(), routeContext());
      return { response, run, wait: handle.wait, clockReads, callbackResults };
    }

    it.each<[string, number, string]>([
      ["well before the helper's own 6s deadline", 1_400, "lt1s"],
      ["under three seconds", 3_999, "lt3s"],
      ["just before the helper's own 6s deadline", 6_999, "lt6s"],
      ["at the helper's own 6s deadline", 7_000, "lt7s"],
      ["just inside the SDK's 7s cutoff", 7_999, "lt7s"],
      ["at the SDK's 7s cutoff", 8_000, "gte7s"],
    ])(
      "buckets the first full write prefix delivered %s, last after the unchanged marker",
      async (_case, at, bucket) => {
        // Frame boundaries split across chunks; only the final byte completes it.
        const { response, run, wait, callbackResults } = await deliveringGet({
          late: [
            { at: 1_300, data: "hp1:e\nhp" },
            { at: 1_350, data: "1:c\nhp1:w" },
            { at, data: "\n" },
          ],
        });

        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ state: "disconnected" });
        expect(run).toHaveBeenCalledTimes(1);
        expect(wait).toHaveBeenCalledTimes(1);
        expect(callbackResults).toEqual([undefined, undefined, undefined]);
        const { event, fields } = loggedEvent();
        expect(event).toBe("agent_browser_preview_get_unavailable");
        expect(progressFields(fields)).toEqual({
          capture_sdk_command_diagnostic_version: 1,
          capture_sdk_command_phase: "wait",
          capture_sdk_start_ack_latency: "lt1s",
          // The existing marker, still sampled at rejection.
          capture_sdk_wait_progress_v1: "write_attempted:gte7s",
          capture_sdk_wait_timeout_origin_v1: "rpc_deadline",
          capture_sdk_write_progress_delivery_v1: bucket,
        });
        // Appended after every existing field, so it displaces none; only
        // the script selection follows it.
        expect(Object.entries(fields).slice(-2)).toEqual([
          ["capture_sdk_write_progress_delivery_v1", bucket],
          ["capture_status_script_v1", "inline"],
        ]);
        expect(JSON.stringify(fields)).not.toMatch(LEAKED);
      },
    );

    it("times a prefix delivered before the start acknowledgement", async () => {
      const { clockReads } = await deliveringGet({
        early: [
          { at: 1_100, data: "hp1:e\n" },
          { at: 1_150, data: "hp1:c\nhp1:w\n" },
        ],
        ackAt: 1_900,
      });

      const { fields } = loggedEvent();
      expect(fields).toMatchObject({
        capture_sdk_start_ack_latency: "lt1s",
        capture_sdk_wait_progress_v1: "write_attempted:gte7s",
        capture_sdk_write_progress_delivery_v1: "lt1s",
      });
      // Start, the one completing callback, acknowledgement and rejection.
      expect(clockReads).toHaveBeenCalledTimes(4);
    });

    it("keeps the first delivery when a disposition frame follows", async () => {
      await deliveringGet({
        late: [
          { at: 2_500, data: WRITE_PREFIX },
          { at: 7_900, data: "hp1:d\n" },
        ],
      });

      const { fields } = loggedEvent();
      expect(fields).toMatchObject({
        capture_sdk_wait_progress_v1: "write_deadline:gte7s",
        capture_sdk_write_progress_delivery_v1: "lt3s",
      });
    });

    it("observes the fresh own-port status lookup the same way", async () => {
      const { run } = await deliveringGet({
        request: () => freshRequest(),
        late: [{ at: 7_050, data: WRITE_PREFIX }],
      });

      expect(requestOf(run.mock.calls[0][0])).toEqual({
        action: "stream_status",
        recognize_closed: true,
        observe_progress: true,
      });
      const { fields } = loggedEvent();
      expect(fields).toMatchObject({
        fresh_requested: true,
        capture_sdk_wait_progress_v1: "write_attempted:gte7s",
        capture_sdk_wait_timeout_origin_v1: "rpc_deadline",
        capture_sdk_write_progress_delivery_v1: "lt7s",
      });
    });

    it.each<[string, () => unknown]>([
      ["a canceled request", () => sdkTimeout("rpc_canceled")],
      ["an unavailable sandbox", () => sdkTimeout("sandbox_unavailable")],
      ["a gone sandbox", () => sdkTimeout("sandbox_gone")],
      ["an unclassified TimeoutError", () => timeout()],
      [
        "another error carrying the deadline text",
        () => new Error(`${PRIVATE_PREFIX}: ${SDK_TEXTS.rpc_deadline}`),
      ],
    ])(
      "omits the delivery for %s and keeps the existing group",
      async (_case, error) => {
        await deliveringGet({
          error,
          late: [{ at: 2_000, data: WRITE_PREFIX }],
        });

        const { fields } = loggedEvent();
        expect(fields).toMatchObject({
          capture_sdk_command_phase: "wait",
          capture_sdk_wait_progress_v1: "write_attempted:gte7s",
        });
        expect(fields).not.toHaveProperty(
          "capture_sdk_write_progress_delivery_v1",
        );
        expect(fields).not.toHaveProperty("capture_status_script_v1");
        expect(JSON.stringify(fields)).not.toMatch(LEAKED);
      },
    );

    it.each<[string, Partial<Parameters<typeof deliveringGet>[0]>, string]>([
      [
        "an incomplete prefix",
        { late: [{ at: 2_000, data: "hp1:e\nhp1:c\n" }] },
        "connecting:gte7s",
      ],
      ["no delivered frames", { late: [] }, "none_delivered:gte7s"],
      [
        "a foreign chunk the buffer also holds",
        {
          late: [
            { at: 1_500, data: "PRIVATE\n" },
            { at: 2_000, data: WRITE_PREFIX },
          ],
        },
        "unrecognized:gte7s",
      ],
      [
        "an invalid frame after the prefix",
        {
          late: [
            { at: 2_000, data: WRITE_PREFIX },
            { at: 2_100, data: "hp1:x\n" },
          ],
        },
        "unrecognized:gte7s",
      ],
      [
        "a foreign callback chunk the final buffer lacks",
        {
          late: [
            { at: 1_500, data: "PRIVATE" },
            { at: 2_000, data: WRITE_PREFIX },
          ],
          finalStderr: () => WRITE_PREFIX,
        },
        "write_attempted:gte7s",
      ],
      [
        "a non-string callback chunk",
        {
          late: [
            { at: 1_500, data: new TextEncoder().encode("hp1:e\n") },
            { at: 2_000, data: "hp1:c\nhp1:w\n" },
          ],
          finalStderr: () => WRITE_PREFIX,
        },
        "write_attempted:gte7s",
      ],
      [
        "an oversized callback chunk",
        {
          late: [{ at: 2_000, data: WRITE_PREFIX + "x".repeat(100_000) }],
          finalStderr: () => WRITE_PREFIX,
        },
        "write_attempted:gte7s",
      ],
      [
        "a final buffer without the write frame",
        {
          late: [{ at: 2_000, data: WRITE_PREFIX }],
          finalStderr: () => frames("ec"),
        },
        "connecting:gte7s",
      ],
      [
        "an unreadable final buffer",
        {
          late: [{ at: 2_000, data: WRITE_PREFIX }],
          finalStderr: () => {
            throw new Error("PRIVATE getter");
          },
        },
        "unreadable:gte7s",
      ],
    ])(
      "omits the delivery for %s and keeps the existing marker",
      async (_case, input, marker) => {
        const { response } = await deliveringGet(input);

        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ state: "disconnected" });
        const { fields } = loggedEvent();
        expect(fields).toMatchObject({
          capture_sdk_wait_progress_v1: marker,
          capture_sdk_wait_timeout_origin_v1: "rpc_deadline",
        });
        expect(fields).not.toHaveProperty(
          "capture_sdk_write_progress_delivery_v1",
        );
        expect(JSON.stringify(fields)).not.toMatch(LEAKED);
      },
    );

    it.each<[string, () => number]>([
      [
        "throws",
        () => {
          throw new Error("PRIVATE clock");
        },
      ],
      ["runs backwards", () => 999],
      ["is not finite", () => Number.NaN],
    ])(
      "omits the delivery when the completing callback's clock %s",
      async (_case, clockAt) => {
        const { response, callbackResults } = await deliveringGet({
          late: [
            { at: 1_500, data: "hp1:e\nhp1:c\nhp1:w" },
            // Only the completing callback reads the clock during delivery.
            { at: 2_000, data: "\n", clock: clockAt },
            // A later frame with a working clock must not re-time the prefix.
            { at: 3_000, data: "hp1:d\n" },
          ],
        });

        expect(response.status).toBe(503);
        expect(callbackResults).toEqual([undefined, undefined, undefined]);
        const { fields } = loggedEvent();
        expect(fields).toMatchObject({
          capture_sdk_start_ack_latency: "lt1s",
          capture_sdk_wait_progress_v1: "write_deadline:gte7s",
          capture_sdk_wait_timeout_origin_v1: "rpc_deadline",
        });
        expect(fields).not.toHaveProperty(
          "capture_sdk_write_progress_delivery_v1",
        );
        expect(JSON.stringify(fields)).not.toMatch(LEAKED);
      },
    );

    it("keeps hostile callback input from changing the rejection", async () => {
      const hostile = {
        get length() {
          throw new Error("PRIVATE length");
        },
        toString() {
          throw new Error("PRIVATE string");
        },
      };
      const { response, callbackResults } = await deliveringGet({
        late: [
          { at: 1_500, data: hostile },
          { at: 1_600, data: null },
          { at: 2_000, data: WRITE_PREFIX },
        ],
      });

      expect(response.status).toBe(503);
      expect(callbackResults).toEqual([undefined, undefined, undefined]);
      const { fields } = loggedEvent();
      expect(fields).toMatchObject({
        capture_error_kind: "timeout",
        capture_sdk_wait_progress_v1: "write_attempted:gte7s",
        capture_sdk_wait_timeout_origin_v1: "rpc_deadline",
      });
      expect(fields).not.toHaveProperty(
        "capture_sdk_write_progress_delivery_v1",
      );
      expect(JSON.stringify(fields)).not.toMatch(LEAKED);
    });

    it("omits the delivery when the start request rejects after delivering it", async () => {
      await deliveringGet({
        early: [{ at: 1_100, data: WRITE_PREFIX }],
        start: () => {
          throw sdkTimeout("rpc_deadline");
        },
      });

      const { fields } = loggedEvent();
      expect(progressFields(fields)).toEqual({
        capture_sdk_command_diagnostic_version: 1,
        capture_sdk_command_phase: "start",
        capture_sdk_start_timeout_origin_v1: "rpc_deadline",
      });
      expect(fields).not.toHaveProperty("capture_status_script_v1");
    });

    it("omits the delivery for a delivered helper exit", async () => {
      const Exit = CommandExitError as unknown as new (
        message: string,
      ) => Error;
      await deliveringGet({
        late: [{ at: 2_000, data: frames("ecwd") }],
        error: () =>
          Object.assign(new Exit("PRIVATE exit"), {
            result: { exitCode: 3, stdout: "", stderr: frames("ecwd") },
          }),
      });

      const { fields } = loggedEvent();
      expect(progressFields(fields)).toEqual({
        capture_sdk_delivered_exit_progress_v1: "write_deadline",
      });
      expect(fields).not.toHaveProperty("capture_status_script_v1");
    });

    describe("status script selection", () => {
      const SHM = `/dev/shm/hackerai-bh-daemon-${BROWSER_DAEMON_SCRIPT_HASH}.js`;
      const TMP = `/tmp/hackerai-bh-daemon-${BROWSER_DAEMON_SCRIPT_HASH}.js`;
      // The staging cache is per process; each case stages from scratch.
      beforeEach(() => clearStagedBrowserScriptsForTesting());
      afterAll(() => clearStagedBrowserScriptsForTesting());
      /** Staging writes that succeed only for the given paths, in order of calls. */
      const writes = (...accepted: Array<string | null>) => {
        const results = [...accepted];
        return jest.fn(async (path: string) => {
          if (results.shift() !== path) throw new Error(`PRIVATE ${path}`);
        });
      };

      it.each<[string, Parameters<typeof deliveringGet>[0], string, string]>([
        ["the /dev/shm helper", { write: writes(SHM) }, "staged_shm", SHM],
        ["the /tmp fallback", { write: writes(null, TMP) }, "staged_tmp", TMP],
        ["no staging writer", {}, "inline", "node -e"],
        ["failed staging", { write: writes(null, null) }, "inline", "node -e"],
        [
          "a staged miss whose rewrite falls back to /tmp",
          { write: writes(SHM, null, TMP), stagedMiss: true },
          "staged_tmp",
          TMP,
        ],
        [
          "a staged miss whose rewrite fails",
          { write: writes(SHM, null, null), stagedMiss: true },
          "inline",
          "node -e",
        ],
      ])(
        "appends the final attempt's selection for %s last",
        async (_case, input, selection, command) => {
          const { response, run, wait } = await deliveringGet({
            ...input,
            late: [{ at: 2_000, data: WRITE_PREFIX }],
          });

          expect(response.status).toBe(503);
          expect(await response.json()).toEqual({ state: "disconnected" });
          const attempts = input.stagedMiss ? 2 : 1;
          expect(run).toHaveBeenCalledTimes(attempts);
          expect(wait).toHaveBeenCalledTimes(attempts);
          // The selection the reported command was built from.
          expect(run.mock.calls.at(-1)![0]).toContain(command);
          const { fields } = loggedEvent();
          expect(progressFields(fields)).toEqual({
            capture_sdk_command_diagnostic_version: 1,
            capture_sdk_command_phase: "wait",
            capture_sdk_start_ack_latency: "lt1s",
            capture_sdk_wait_progress_v1: "write_attempted:gte7s",
            capture_sdk_wait_timeout_origin_v1: "rpc_deadline",
            capture_sdk_write_progress_delivery_v1: "lt3s",
          });
          expect(Object.entries(fields).at(-1)).toEqual([
            "capture_status_script_v1",
            selection,
          ]);
          expect(Object.keys(fields).length).toBeLessThanOrEqual(72);
          expect(JSON.stringify(fields)).not.toMatch(
            /PRIVATE|hp1|likely due|timeoutMs|\/dev\/shm|\/tmp|hackerai-bh/,
          );
        },
      );

      it.each<[string, () => unknown]>([
        ["a canceled request", () => sdkTimeout("rpc_canceled")],
        ["an unclassified TimeoutError", () => timeout()],
      ])("omits the selection for %s", async (_case, error) => {
        await deliveringGet({
          error,
          write: writes(SHM),
          late: [{ at: 2_000, data: WRITE_PREFIX }],
        });

        const { fields } = loggedEvent();
        expect(fields).toHaveProperty("capture_sdk_wait_progress_v1");
        expect(fields).not.toHaveProperty("capture_status_script_v1");
      });
    });
  });

  describe("sampled fresh status success control", () => {
    // A valid platform request ID whose final digit selects the sample.
    const SAMPLED_ID = "iad1::qa123-1794060000000-abcdef123450";
    const EVENT = "agent_browser_status_success_sampled";
    const PORT = JSON.stringify({ data: { port: 1 } });
    type Chunk = { at: number; data: unknown; clock?: () => number };
    const sampledRequest = () => {
      const request = freshRequest();
      request.headers.set("x-vercel-id", SAMPLED_ID);
      return request;
    };
    const OWNED_EVENT = "agent_browser_owned_status_success_sampled";
    const successEvents = () =>
      jest
        .mocked(phLogger.info)
        .mock.calls.filter(([event]) => event === EVENT)
        .map(([, fields]) => fields as Record<string, unknown>);
    const ownedSuccessEvents = () =>
      jest
        .mocked(phLogger.info)
        .mock.calls.filter(([event]) => event === OWNED_EVENT)
        .map(([, fields]) => fields as Record<string, unknown>);

    /**
     * A fresh GET on a deterministic monotonic clock whose status run delivers
     * pinned-SDK-shaped stderr chunks to its own onStderr (early: before the
     * start call resolves; late: during wait) and then settles with the given
     * result, whose stderr defaults to the buffered chunks. The frame bridge,
     * screenshot, stat, read and cleanup succeed.
     */
    function prepareStatus({
      early = [],
      late = [],
      result = {},
      returnedStderr,
      request = sampledRequest,
      startAt = 1_000,
      ackAt = 1_200,
      settleAt = 2_600,
      write,
      stagedMiss = false,
      settle,
    }: {
      early?: Chunk[];
      late?: Chunk[];
      result?: { exitCode?: number; stdout?: string };
      returnedStderr?: () => unknown;
      request?: () => NextRequest;
      startAt?: number;
      ackAt?: number;
      settleAt?: number;
      write?: (path: string) => Promise<unknown>;
      stagedMiss?: boolean;
      settle?: () => never;
    } = {}) {
      let now = startAt;
      const clockReads = jest
        .spyOn(performance, "now")
        .mockImplementation(() => now);
      let buffered = "";
      const stderrReads = jest.fn(() =>
        returnedStderr ? returnedStderr() : buffered,
      );
      const statusRuns: Array<[string, Record<string, unknown> | undefined]> =
        [];
      let misses = stagedMiss ? 1 : 0;
      const frame = JSON.stringify({
        data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"),
        width: 800,
        height: 600,
        capturedAt: 0,
      });
      const run = jest.fn(
        async (command: string, options?: Record<string, unknown>) => {
          if (!command.includes('"action":"stream_status"')) {
            const done = { exitCode: 0, stdout: frame, stderr: "" };
            // A non-fresh GET's frame bridge starts in the background.
            return options?.background
              ? { pid: 2, wait: async () => done }
              : done;
          }
          statusRuns.push([command, options]);
          const onStderr = options?.onStderr as
            ((data: unknown) => unknown) | undefined;
          const deliver = (chunk: Chunk) => {
            now = chunk.at;
            if (chunk.clock) clockReads.mockImplementationOnce(chunk.clock);
            if (typeof chunk.data === "string") buffered += chunk.data;
            onStderr?.(chunk.data);
          };
          for (const chunk of early) deliver(chunk);
          now = ackAt;
          const wait = async () => {
            if (misses-- > 0) {
              now = startAt;
              return { exitCode: 86, stdout: "", stderr: "" };
            }
            for (const chunk of late) deliver(chunk);
            now = settleAt;
            if (settle) settle();
            return {
              exitCode: 0,
              stdout: PORT,
              ...result,
              get stderr() {
                return stderrReads();
              },
            };
          };
          // An unobserved status run is the SDK's foreground run.
          if (!options?.background) return wait();
          return {
            pid: 1,
            wait,
            get stderr() {
              return stderrReads();
            },
            kill: jest.fn(),
            disconnect: jest.fn(),
          };
        },
      );
      jest.mocked(Sandbox.getInfo).mockResolvedValue({
        state: "running",
        metadata: VALID,
      } as never);
      const sandbox = {
        files: {
          read: async (_path: string, options?: { format?: string }) =>
            options?.format === "bytes"
              ? new Uint8Array([0xff, 0xd8, 0xff, 0xd9, 0, 0])
              : "default\n",
          getInfo: async () => ({ size: 6 }),
          remove: async () => undefined,
          ...(write && { write }),
        },
        commands: { run },
      } as unknown as Sandbox;
      jest.mocked(Sandbox.connect).mockResolvedValue(sandbox);
      return { sandbox, request, statusRuns, clockReads, stderrReads };
    }

    async function statusGet(
      input: NonNullable<Parameters<typeof prepareStatus>[0]>,
    ) {
      const { request, ...fixture } = prepareStatus(input);
      const response = await get(request(), routeContext());
      return { response, ...fixture };
    }

    it("reports one closed control for a sampled first-attempt success without changing the status run or frame", async () => {
      const sampled = await statusGet({
        // The entry frame splits and completes before the start resolves.
        early: [
          { at: 1_050, data: "hp1:" },
          { at: 1_100, data: "e\nhp1:c\nhp" },
        ],
        late: [
          { at: 4_500, data: "1:w\n" },
          { at: 4_600, data: "hp1:s\n" },
        ],
        settleAt: 7_500,
      });

      expect(sampled.response.status).toBe(200);
      const body = await sampled.response.json();
      expect(body).toMatchObject({ state: "recovery", frame: { width: 800 } });
      expect(successEvents()).toEqual([
        {
          diagnostic_version: 1,
          script: "inline",
          progress: "write_success",
          ack: "lt1s",
          elapsed: "lt7s",
          entry_delivery: "lt1s",
          write_delivery: "lt6s",
        },
      ]);
      expect(phLogger.info).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(successEvents())).not.toMatch(
        /PRIVATE|hp1|qa123|port|\/dev\/shm/,
      );
      // The returned stderr is read once, only for the marker.
      expect(sampled.stderrReads).toHaveBeenCalledTimes(1);
      // Start, entry completion, acknowledgement, prefix completion, settlement.
      expect(sampled.clockReads).toHaveBeenCalledTimes(5);

      // An unsampled fresh GET sends the same single status run and frame.
      jest.mocked(phLogger.info).mockClear();
      sampled.clockReads.mockClear();
      const unsampled = await statusGet({
        request: () => freshRequest(),
        early: [{ at: 1_100, data: "hp1:e\nhp1:c\n" }],
        late: [{ at: 4_500, data: "hp1:w\nhp1:s\n" }],
      });
      expect(unsampled.response.status).toBe(200);
      // The same frame and state; only the wall-clock stamps differ.
      const stable = ({
        now: _now,
        frame,
        ...rest
      }: Record<string, unknown>) => ({
        ...rest,
        frame: { ...(frame as object), capturedAt: undefined },
      });
      expect(stable(await unsampled.response.json())).toEqual(stable(body));
      expect(unsampled.statusRuns).toHaveLength(1);
      expect(sampled.statusRuns).toHaveLength(1);
      const [[sampledCommand, sampledOptions]] = sampled.statusRuns;
      const [[unsampledCommand, unsampledOptions]] = unsampled.statusRuns;
      expect(sampledCommand).toBe(unsampledCommand);
      expect(requestOf(sampledCommand)).toEqual({
        action: "stream_status",
        recognize_closed: true,
        observe_progress: true,
      });
      expect(Object.keys(sampledOptions!)).toEqual(
        Object.keys(unsampledOptions!),
      );
      expect(phLogger.info).not.toHaveBeenCalled();
      // Unsampled: only the existing start, prefix and acknowledgement reads.
      expect(unsampled.clockReads).toHaveBeenCalledTimes(3);
      expect(unsampled.stderrReads).not.toHaveBeenCalled();
    });

    it.each<[string, Parameters<typeof statusGet>[0], Record<string, unknown>]>(
      [
        ["no delivered frames", { late: [] }, { progress: "none_delivered" }],
        [
          "an entry-only success",
          { late: [{ at: 1_400, data: frames("es") }] },
          { progress: "entered_success", entry_delivery: "lt1s" },
        ],
        [
          "a foreign chunk the returned stderr also holds",
          {
            late: [
              { at: 1_300, data: "PRIVATE\n" },
              { at: 1_400, data: frames("ecws") },
            ],
          },
          { progress: "unrecognized" },
        ],
        [
          "returned stderr lacking the disposition the callback received",
          {
            late: [{ at: 1_400, data: frames("ecws") }],
            returnedStderr: () => frames("ecw"),
          },
          { progress: "write_attempted" },
        ],
        [
          "a disposition frame the callback received only in part",
          {
            late: [{ at: 1_400, data: frames("ecw") + "hp1:s" }],
            returnedStderr: () => frames("ecws"),
          },
          { progress: "write_success" },
        ],
        [
          "a non-string callback chunk",
          {
            late: [
              { at: 1_300, data: new TextEncoder().encode("hp1:e\n") },
              { at: 1_400, data: frames("cws") },
            ],
            returnedStderr: () => frames("ecws"),
          },
          { progress: "write_success" },
        ],
        [
          "an unreadable returned stderr",
          {
            late: [{ at: 1_400, data: frames("ecws") }],
            returnedStderr: () => {
              throw new Error("PRIVATE getter");
            },
          },
          { progress: "unreadable" },
        ],
      ],
    )(
      "counts %s and times only frames matching the returned marker",
      async (_case, input, expected) => {
        const { response } = await statusGet(input);

        expect(response.status).toBe(200);
        expect(successEvents()).toEqual([
          {
            diagnostic_version: 1,
            script: "inline",
            ack: "lt1s",
            elapsed: "lt3s",
            ...expected,
          },
        ]);
        expect(JSON.stringify(successEvents())).not.toMatch(/PRIVATE|hp1/);
      },
    );

    it("omits only the entry time when its clock read fails", async () => {
      await statusGet({
        late: [
          {
            at: 1_300,
            data: "hp1:e\n",
            clock: () => {
              throw new Error("PRIVATE clock");
            },
          },
          { at: 4_100, data: frames("cws") },
        ],
      });

      expect(successEvents()).toEqual([
        {
          diagnostic_version: 1,
          script: "inline",
          progress: "write_success",
          ack: "lt1s",
          elapsed: "lt3s",
          write_delivery: "lt6s",
        },
      ]);
    });

    it("reports the staged script the first attempt ran", async () => {
      clearStagedBrowserScriptsForTesting();
      try {
        const shm = `/dev/shm/hackerai-bh-daemon-${BROWSER_DAEMON_SCRIPT_HASH}.js`;
        const { statusRuns } = await statusGet({
          write: async (path) => {
            if (path !== shm) throw new Error("PRIVATE");
          },
          late: [{ at: 1_400, data: frames("ecws") }],
        });

        expect(statusRuns[0][0]).toContain(shm);
        expect(successEvents()).toEqual([
          expect.objectContaining({ script: "staged_shm" }),
        ]);
        expect(JSON.stringify(successEvents())).not.toMatch(/\/dev\/shm/);
      } finally {
        clearStagedBrowserScriptsForTesting();
      }
    });

    it.each<[string, Parameters<typeof statusGet>[0]]>([
      [
        "an unsampled request ID",
        {
          request: () => {
            const request = freshRequest();
            request.headers.set("x-vercel-id", SAMPLED_ID.replace(/0$/, "1"));
            return request;
          },
        },
      ],
      [
        "an unsampled non-fresh GET",
        {
          request: () => {
            const request = getRequest();
            request.headers.set("x-vercel-id", SAMPLED_ID.replace(/0$/, "1"));
            return request;
          },
        },
      ],
    ])("reports nothing for %s", async (_case, input) => {
      const { response, stderrReads } = await statusGet({
        ...input,
        late: [{ at: 1_400, data: frames("ecws") }],
      });

      expect(response.status).toBe(200);
      expect(successEvents()).toEqual([]);
      expect(ownedSuccessEvents()).toEqual([]);
      expect(stderrReads).not.toHaveBeenCalled();
    });

    it.each<[string, Parameters<typeof statusGet>[0], number]>([
      ["a staged-miss retry", { stagedMiss: true }, 200],
      ["a nonzero exit", { result: { exitCode: 1 } }, 410],
      [
        "the verified closed literal",
        { result: { stdout: BROWSER_DAEMON_SESSION_CLOSED } },
        410,
      ],
      ["unparsable stdout", { result: { stdout: "PRIVATE" } }, 503],
      [
        "a disconnected reply",
        {
          result: {
            stdout: JSON.stringify({ data: { connected: false, port: 1 } }),
          },
        },
        410,
      ],
      [
        "an invalid port",
        { result: { stdout: JSON.stringify({ data: { port: 0 } }) } },
        503,
      ],
    ])("reports nothing after %s", async (_case, input, status) => {
      const { response } = await statusGet({
        ...input,
        write: input.stagedMiss ? async () => undefined : undefined,
        late: [{ at: 1_400, data: frames("ecws") }],
      });

      expect(response.status).toBe(status);
      expect(successEvents()).toEqual([]);
    });

    it("returns the fresh frame when the control callback throws", async () => {
      // Drive the server helper directly: the route's own callback never throws.
      const onStatusSuccess = jest.fn(() => {
        throw new Error("PRIVATE telemetry");
      });
      const onFailure = jest.fn();

      const { sandbox } = prepareStatus({
        late: [{ at: 1400, data: frames("ecws") }],
      });
      const value = await captureBrowserFrame(
        sandbox,
        sessionRow(),
        "default",
        true,
        undefined,
        onFailure,
        { observeStatusProgress: true, onStatusSuccess },
      );
      expect(value).toMatchObject({ width: 800, height: 600 });
      expect(onStatusSuccess).toHaveBeenCalledTimes(1);
      expect(onStatusSuccess).toHaveBeenCalledWith({
        script: "inline",
        progress: "write_success",
        ack: "lt1s",
        elapsed: "lt3s",
        entry_delivery: "lt1s",
        write_delivery: "lt1s",
      });
      expect(onFailure).not.toHaveBeenCalled();
    });

    it.each<[string, boolean, boolean, Record<string, boolean>]>([
      ["a non-fresh owned-port lookup", false, true, {}],
      ["a lookup without onFailure", true, false, {}],
      ["an unobserved lookup", true, true, { observeStatusProgress: false }],
    ])(
      "never calls the server control for %s",
      async (_case, fresh, withFailure, overrides) => {
        const onStatusSuccess = jest.fn();

        const { sandbox, stderrReads } = prepareStatus({
          late: [{ at: 1400, data: frames("ecws") }],
        });
        const value = await captureBrowserFrame(
          sandbox,
          sessionRow(),
          "default",
          fresh,
          undefined,
          withFailure ? jest.fn() : undefined,
          {
            observeStatusProgress: true,
            onStatusSuccess,
            ...overrides,
          },
        );
        expect(value).toMatchObject({ width: 800, height: 600 });
        expect(onStatusSuccess).not.toHaveBeenCalled();
        expect(stderrReads).not.toHaveBeenCalled();
      },
    );

    it("keeps the unchanged failure group for a sampled wait rejection", async () => {
      const prefix = [
        { at: 1_100, data: "hp1:e\n" },
        { at: 2_000, data: frames("cw") },
      ];
      const failed = async (request: () => NextRequest) => {
        jest.mocked(phLogger.info).mockClear();
        const { response } = await statusGet({
          request,
          late: prefix,
          settleAt: 8_100,
          settle: () => {
            throw sdkTimeout("rpc_deadline");
          },
        });
        expect(response.status).toBe(503);
        expect(successEvents()).toEqual([]);
        return loggedEvent();
      };

      const unsampled = await failed(() => freshRequest());
      const sampled = await failed(sampledRequest);

      expect(sampled.event).toBe("agent_browser_preview_get_unavailable");
      expect(progressFields(sampled.fields)).toEqual(
        progressFields(unsampled.fields),
      );
      expect(sampled.fields).toMatchObject({
        capture_sdk_wait_progress_v1: "write_attempted:gte7s",
        capture_sdk_wait_timeout_origin_v1: "rpc_deadline",
        capture_sdk_write_progress_delivery_v1: "lt3s",
      });
    });

    describe("sampled non-fresh owned status", () => {
      const nonFreshRequest = (id: string) => () => {
        const request = getRequest();
        request.headers.set("x-vercel-id", id);
        return request;
      };
      const sampledNonFresh = nonFreshRequest(SAMPLED_ID);
      const unsampledNonFresh = nonFreshRequest(SAMPLED_ID.replace(/0$/, "1"));
      const runCalls = (sandbox: Sandbox) =>
        jest
          .mocked(sandbox.commands.run)
          .mock.calls.map(([command, options]) => [
            command,
            Object.keys(options ?? {}),
          ]);

      it("reports one owned control with the fresh fields without changing the status run or frame", async () => {
        const chunks = {
          // The entry frame splits and completes before the start resolves.
          early: [
            { at: 1_050, data: "hp1:" },
            { at: 1_100, data: "e\nhp1:c\nhp" },
          ],
          late: [
            { at: 4_500, data: "1:w\n" },
            { at: 4_600, data: "hp1:s\n" },
          ],
          settleAt: 7_500,
        };
        const sampled = await statusGet({
          request: sampledNonFresh,
          ...chunks,
        });

        expect(sampled.response.status).toBe(200);
        const body = await sampled.response.json();
        expect(body).toMatchObject({
          state: "recovery",
          frame: { width: 800 },
        });
        expect(ownedSuccessEvents()).toEqual([
          {
            diagnostic_version: 1,
            script: "inline",
            progress: "write_success",
            ack: "lt1s",
            elapsed: "lt7s",
            entry_delivery: "lt1s",
            write_delivery: "lt6s",
          },
        ]);
        // The fresh control stays fresh only.
        expect(successEvents()).toEqual([]);
        expect(phLogger.info).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(ownedSuccessEvents())).not.toMatch(
          /PRIVATE|hp1|qa123|port|\/dev\/shm/,
        );
        // The returned stderr is read once, only for the marker.
        expect(sampled.stderrReads).toHaveBeenCalledTimes(1);
        // Start, entry completion, acknowledgement, prefix completion, settlement.
        expect(sampled.clockReads).toHaveBeenCalledTimes(5);
        const sampledCalls = runCalls(sampled.sandbox);

        // An unsampled non-fresh GET sends the same status run, bridge and frame.
        jest.mocked(phLogger.info).mockClear();
        sampled.clockReads.mockClear();
        const unsampled = await statusGet({
          request: unsampledNonFresh,
          ...chunks,
        });
        expect(unsampled.response.status).toBe(200);
        const stable = ({
          now: _now,
          frame,
          ...rest
        }: Record<string, unknown>) => ({
          ...rest,
          frame: { ...(frame as object), capturedAt: undefined },
        });
        expect(stable(await unsampled.response.json())).toEqual(stable(body));
        expect(sampled.statusRuns).toHaveLength(1);
        expect(unsampled.statusRuns).toHaveLength(1);
        const [[sampledCommand]] = sampled.statusRuns;
        expect(sampledCommand).toBe(unsampled.statusRuns[0][0]);
        expect(requestOf(sampledCommand)).toEqual({
          action: "stream_status",
          owned_port: true,
          recognize_closed: true,
          observe_progress: true,
        });
        // No extra SDK call: identical commands and option keys, in order.
        expect(runCalls(unsampled.sandbox)).toEqual(sampledCalls);
        expect(sampledCalls).toHaveLength(2);
        expect(phLogger.info).not.toHaveBeenCalled();
        // Unsampled: only the existing start, prefix and acknowledgement reads.
        expect(unsampled.clockReads).toHaveBeenCalledTimes(3);
        expect(unsampled.stderrReads).not.toHaveBeenCalled();
      });

      it.each<
        [string, Parameters<typeof statusGet>[0], Record<string, unknown>]
      >([
        [
          "the owned-port shortcut's entry and success",
          { late: [{ at: 1_400, data: frames("es") }] },
          {
            progress: "entered_success",
            elapsed: "lt3s",
            entry_delivery: "lt1s",
          },
        ],
        [
          "a slow entry-only frame",
          {
            late: [{ at: 4_200, data: frames("e") }],
            settleAt: 4_400,
          },
          { progress: "entered", elapsed: "lt6s", entry_delivery: "lt6s" },
        ],
        [
          "a daemon fallback's write prefix and success",
          {
            late: [
              { at: 1_300, data: frames("e") },
              { at: 3_500, data: frames("cws") },
            ],
            settleAt: 3_700,
          },
          {
            progress: "write_success",
            elapsed: "lt3s",
            entry_delivery: "lt1s",
            write_delivery: "lt3s",
          },
        ],
      ])(
        "counts %s with the fresh field set",
        async (_case, input, expected) => {
          const { response } = await statusGet({
            request: sampledNonFresh,
            ...input,
          });

          expect(response.status).toBe(200);
          expect(ownedSuccessEvents()).toEqual([
            {
              diagnostic_version: 1,
              script: "inline",
              ack: "lt1s",
              ...expected,
            },
          ]);
          expect(successEvents()).toEqual([]);
          expect(JSON.stringify(ownedSuccessEvents())).not.toMatch(
            /PRIVATE|hp1|qa123|port|\/dev\/shm/,
          );
        },
      );

      it.each<[string, Parameters<typeof statusGet>[0], number, number]>([
        [
          "an invalid port",
          { result: { stdout: JSON.stringify({ data: { port: 0 } }) } },
          503,
          1,
        ],
        [
          "a staged-miss retry",
          { stagedMiss: true, write: async () => undefined },
          200,
          2,
        ],
      ])(
        "reports nothing after %s",
        async (_case, input, status, statusRunCount) => {
          const { response, statusRuns, stderrReads } = await statusGet({
            request: sampledNonFresh,
            ...input,
            late: [{ at: 1_400, data: frames("ecws") }],
          });

          expect(response.status).toBe(status);
          expect(statusRuns).toHaveLength(statusRunCount);
          expect(ownedSuccessEvents()).toEqual([]);
          expect(successEvents()).toEqual([]);
          expect(stderrReads).not.toHaveBeenCalled();
        },
      );

      it.each<[string, boolean, boolean, boolean, "owned" | "fresh" | null]>([
        ["a non-fresh owned-port lookup", false, true, true, "owned"],
        ["a fresh lookup", true, true, true, "fresh"],
        ["a non-fresh lookup without onFailure", false, false, true, null],
        ["an unobserved non-fresh lookup", false, true, false, null],
      ])(
        "routes the server control by lookup for %s",
        async (_case, fresh, withFailure, observe, called) => {
          const onStatusSuccess = jest.fn();
          const onOwnedStatusSuccess = jest.fn();

          const { sandbox } = prepareStatus({
            late: [{ at: 1_400, data: frames("ecws") }],
          });
          const value = await captureBrowserFrame(
            sandbox,
            sessionRow(),
            "default",
            fresh,
            undefined,
            withFailure ? jest.fn() : undefined,
            {
              observeStatusProgress: observe,
              onStatusSuccess,
              onOwnedStatusSuccess,
            },
          );
          expect(value).toMatchObject({ width: 800, height: 600 });
          const control = {
            script: "inline",
            progress: "write_success",
            ack: "lt1s",
            elapsed: "lt3s",
            entry_delivery: "lt1s",
            write_delivery: "lt1s",
          };
          expect(onOwnedStatusSuccess.mock.calls).toEqual(
            called === "owned" ? [[control]] : [],
          );
          expect(onStatusSuccess.mock.calls).toEqual(
            called === "fresh" ? [[control]] : [],
          );
        },
      );
    });
  });

  describe("frame-bridge SDK timeout phase", () => {
    const BridgeExit = CommandExitError as unknown as new (
      message: string,
    ) => Error;
    const isBridge = (command: string) =>
      command === browserBridgeCommand(1, "frame");
    const BRIDGE_KEYS = /^capture_frame_bridge_(sdk_phase|timeout_origin)_v1$/;
    const bridgePair = (fields: Record<string, unknown>) =>
      Object.entries(fields).filter(([key]) => BRIDGE_KEYS.test(key));

    /** A nonfresh GET whose status answers and whose bridge start or wait rejects. */
    async function bridgeGet(phase: "start" | "wait", error: unknown) {
      const bridge = {
        pid: 2,
        wait: jest.fn(async () => {
          throw error;
        }),
      };
      const status = {
        pid: 1,
        wait: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({ data: { port: 1 } }),
          stderr: "",
        }),
      };
      const run = jest.fn(
        async (command: string, _options?: Record<string, unknown>) => {
          if (!isBridge(command)) return status;
          if (phase === "start") throw error;
          return bridge;
        },
      );
      connect(run);
      const response = await get(getRequest(), routeContext());
      return {
        response,
        bridgeCalls: run.mock.calls.filter(([command]) => isBridge(command)),
        wait: bridge.wait,
      };
    }

    it.each(
      (["start", "wait"] as const).flatMap((phase) =>
        [...Object.keys(SDK_TEXTS), "unclassified"].map(
          (origin) => [phase, origin] as const,
        ),
      ),
    )(
      "appends the %s phase and %s origin last to the GET-unavailable event",
      async (phase, origin) => {
        const error =
          origin === "unclassified"
            ? timeout()
            : sdkTimeout(origin as keyof typeof SDK_TEXTS);
        const { response, bridgeCalls, wait } = await bridgeGet(phase, error);

        expect(response.status).toBe(503);
        expect(bridgeCalls).toEqual([
          [
            expect.any(String),
            { user: "root", timeoutMs: 8_000, background: true },
          ],
        ]);
        expect(wait).toHaveBeenCalledTimes(phase === "wait" ? 1 : 0);
        const { event, fields } = loggedEvent();
        expect(event).toBe("agent_browser_preview_get_unavailable");
        expect(fields).toMatchObject({
          failure_stage: "capture_frame",
          capture_stage: "frame_bridge",
          capture_error_kind: "timeout",
        });
        expect(Object.entries(fields).slice(-2)).toEqual([
          ["capture_frame_bridge_sdk_phase_v1", phase],
          ["capture_frame_bridge_timeout_origin_v1", origin],
        ]);
        expect(progressFields(fields)).toEqual({});
        expect(JSON.stringify(fields)).not.toMatch(LEAKED);
      },
    );

    it.each<[string, () => unknown, string]>([
      ["another error", () => new Error("PRIVATE bridge"), "other_error"],
      ["a bridge exit", () => new BridgeExit("PRIVATE exit"), "command_exit"],
    ])("records no pair for %s at either phase", async (_case, make, kind) => {
      for (const phase of ["start", "wait"] as const) {
        jest.mocked(phLogger.info).mockClear();
        const { response } = await bridgeGet(phase, make());
        expect(response.status).toBe(503);
        const { fields } = loggedEvent();
        expect(fields).toMatchObject({
          capture_stage: "frame_bridge",
          capture_error_kind: kind,
        });
        expect(bridgePair(fields)).toEqual([]);
        expect(JSON.stringify(fields)).not.toMatch(LEAKED);
      }
    });

    it("keeps the fresh GET bridge run in the foreground without the pair", async () => {
      const bridgeOptions: Array<Record<string, unknown> | undefined> = [];
      connect(async (command: string, options?: Record<string, unknown>) => {
        if (!isBridge(command))
          return {
            pid: 1,
            wait: async () => ({
              exitCode: 0,
              stdout: JSON.stringify({ data: { port: 1 } }),
              stderr: "",
            }),
          };
        bridgeOptions.push(options);
        throw sdkTimeout("rpc_deadline");
      });

      const response = await get(freshRequest(), routeContext());

      expect(response.status).toBe(503);
      expect(bridgeOptions).toEqual([{ user: "root", timeoutMs: 8_000 }]);
      const { fields } = loggedEvent();
      expect(fields).toMatchObject({
        fresh_requested: true,
        capture_stage: "frame_bridge",
        capture_error_kind: "timeout",
      });
      expect(bridgePair(fields)).toEqual([]);
    });

    it("skips the frame bridge on POST resume and leaves POST viewport bridge timeouts unopted", async () => {
      const bridgeOptions: Array<Record<string, unknown> | undefined> = [];
      const input = {
        pid: 2,
        sendStdin: jest.fn(async () => undefined),
        closeStdin: jest.fn(async () => undefined),
        wait: jest.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
      };
      const status = {
        pid: 1,
        wait: async () => ({
          exitCode: 0,
          stdout: JSON.stringify({ data: { port: 1 } }),
          stderr: "",
        }),
      };
      connect(async (command: string, options?: Record<string, unknown>) => {
        if (isBridge(command)) {
          bridgeOptions.push(options);
          throw sdkTimeout("rpc_deadline");
        }
        if (options?.background) return options.stdin ? input : status;
        return {
          exitCode: 0,
          stdout: command.includes("stream_status")
            ? JSON.stringify({ data: { port: 1 } })
            : "",
          stderr: "",
        };
      });

      // POST resume passes freshScreenshotOnly: true, so it never calls frame_bridge.
      const resumeResponse = await post(
        postRequest({
          action: "resume",
          browserSessionName: "default",
          requestId: "a".repeat(36),
        }),
        routeContext(),
      );
      expect(resumeResponse.status).toBe(503);
      expect(bridgeOptions).toHaveLength(0);

      // POST viewport still uses frame_bridge unopted without emitting the GET-only pair.
      jest.mocked(phLogger.info).mockClear();
      const viewportResponse = await post(
        postRequest({
          action: "viewport",
          grant: "g".repeat(32),
          width: 800,
          height: 600,
        }),
        routeContext(),
      );
      expect(viewportResponse.status).toBe(503);
      expect(bridgeOptions.length).toBeGreaterThan(0);
      for (const options of bridgeOptions)
        expect(options).toEqual({ user: "root", timeoutMs: 8_000 });
      const { event, fields } = loggedEvent();
      expect(event).toBe("agent_browser_preview_post_unavailable");
      expect(fields).toMatchObject({
        action: "viewport",
        failure_stage: "resize_viewport",
        viewport_failure_phase: "capture_frame",
        viewport_error_kind: "timeout",
      });
      expect(bridgePair(fields)).toEqual([]);
      expect(JSON.stringify(fields)).not.toMatch(LEAKED);
    });
  });
});

describe("failed-OPEN listener queue at a delivered status deadline", () => {
  const frames = (letters: string) =>
    [...letters].map((letter) => `hp1:${letter}\n`).join("");
  // The helper's production-shaped exit3 packet for the regime (daemon-program.test.ts):
  // a sticky OPEN completed with exit 1 beside a live STARTED other wrapper.
  const legacyPacket =
    '{"deadline":[1,"awaiting_response"],"wrapper_receipt_version":1,"wrapper_action":"other","wrapper_phase":"started","wrapper_exit":"none","wrapper_session_matches":true,"wrapper_age":"lt10s","open_receipt_version":1,"open_receipt_status":"recorded","w1":3,"k1":6,"l1":[1,1,1],"h1":1,"open_phase":"completed","open_exit":1,"open_session_matches":true,"open_age":"lt60s","close_receipt":[1,"recorded","completed",0,"other_session","older","unavailable"],"open_idle":[1,"15m"],"cv":[1,1,39003]}';
  const packet = legacyPacket.slice(0, -1) + ',"fq1":3}';
  const Exit = CommandExitError as unknown as new (message: string) => Error;
  const deadline = (stdout = packet) =>
    Object.assign(new Exit("PRIVATE exit"), {
      result: { exitCode: 3, stdout, stderr: frames("ecwd") },
    });
  /** One passive GET whose status wait rejects with this error; nothing else runs. */
  async function deadlineGet({
    query = "fresh=1&deferOpen=1&deferWait=1",
    error = deadline(),
  }: { query?: string; error?: unknown } = {}) {
    jest.mocked(getConvexClient).mockImplementation(
      () =>
        ({
          query: async () => sessionRow({ state: "agent" }),
          mutation: async () => true,
        }) as never,
    );
    const handle = {
      pid: 1,
      wait: jest.fn(async () => {
        throw error;
      }),
      get stderr() {
        return frames("ecwd");
      },
      kill: jest.fn(),
      disconnect: jest.fn(),
    };
    const run = jest.fn(
      async (_command: string, options?: Record<string, unknown>) =>
        options?.background ? handle : { exitCode: 0, stdout: "" },
    );
    jest.mocked(Sandbox.getInfo).mockResolvedValue({
      state: "running",
      metadata: VALID,
    } as never);
    jest.mocked(Sandbox.connect).mockResolvedValue({
      files: { read: async () => "default\n" },
      commands: { run },
    } as never);
    const request = getRequest();
    for (const [name, value] of new URLSearchParams(query))
      request.nextUrl.searchParams.append(name, value);
    const response = await get(request, routeContext());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ state: "disconnected" });
    return { run, fields: loggedEvent().fields };
  }

  it.each([
    ["both deferrals", "fresh=1&deferOpen=1&deferWait=1", "both"],
    ["only the OPEN deferral", "fresh=1&deferOpen=1", "open"],
  ])(
    "logs the closed queue state last for %s, after every unchanged field",
    async (_case, query, negotiated) => {
      const { run, fields } = await deadlineGet({ query });
      const { fields: legacy } = await (async () => {
        jest.mocked(phLogger.info).mockClear();
        return deadlineGet({ query, error: deadline(legacyPacket) });
      })();

      // Only the one opted-in status run; no bridge, screenshot or retry.
      expect(run).toHaveBeenCalledTimes(1);
      expect(Object.entries(fields).at(-1)).toEqual([
        "capture_failed_open_listener_queue_v1",
        "mixed",
      ]);
      const { capture_failed_open_listener_queue_v1: _queue, ...rest } = fields;
      expect(rest).toEqual(legacy);
      expect(rest).toMatchObject({
        failure_stage: "capture_frame",
        capture_stage: "stream_status",
        capture_error_kind: "command_exit",
        capture_command_exit_code: 3,
        capture_deadline_phase: "awaiting_response",
        capture_open_exit_code: 1,
        capture_wrapper_action: "other",
        capture_negotiated_deferrals_v1: negotiated,
        capture_sdk_delivered_exit_progress_v1: "write_deadline",
      });
      expect(JSON.stringify(fields)).not.toMatch(/PRIVATE|hp1|fq1|\/dev\/shm/);
    },
  );

  it.each([
    ["a WAIT-only negotiation", { query: "fresh=1&deferWait=1" }],
    ["no negotiation", { query: "fresh=1" }],
    ["a nonfresh GET", { query: "deferOpen=1&deferWait=1" }],
    [
      "an SDK wait deadline",
      { error: new TimeoutError("PRIVATE deadline_exceeded") },
    ],
  ])("omits the queue state for %s", async (_case, options) => {
    const { fields } = await deadlineGet(options);
    expect(fields).not.toHaveProperty("capture_failed_open_listener_queue_v1");
    expect(JSON.stringify(fields)).not.toMatch(/PRIVATE|hp1|fq1/);
  });

  it("leaves a POST status failure carrying the code unchanged", async () => {
    const waitForStatus = connectPostStatus(deadline());
    const response = await post(
      postRequest({
        action: "resume",
        browserSessionName: "default",
        requestId: "a".repeat(36),
      }),
      routeContext(),
    );

    expect(response.status).toBe(503);
    expect(waitForStatus).toHaveBeenCalledTimes(1);
    const { event, fields } = loggedEvent();
    expect(event).toBe("agent_browser_preview_post_unavailable");
    expect(fields).toMatchObject({
      failure_stage: "capture_frame",
      capture_stage: "stream_status",
      capture_command_exit_code: 3,
      capture_open_exit_code: 1,
    });
    expect(fields).not.toHaveProperty("capture_failed_open_listener_queue_v1");
  });

  /** POST resume's input port lookup answers; its unopted capture status rejects. */
  function connectPostStatus(error: unknown) {
    let statusRuns = 0;
    const waitForStatus = jest.fn(async () => {
      throw error;
    });
    const input = {
      pid: 2,
      sendStdin: jest.fn(async () => undefined),
      closeStdin: jest.fn(async () => undefined),
      wait: jest.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
    };
    jest.mocked(Sandbox.getInfo).mockResolvedValue({
      state: "running",
      metadata: VALID,
    } as never);
    jest.mocked(Sandbox.connect).mockResolvedValue({
      files: { read: async () => "default\n" },
      commands: {
        run: async (command: string, options?: Record<string, unknown>) => {
          if (command.includes("stream_status")) {
            if (statusRuns++ > 0 && options?.background)
              return { pid: 1, wait: waitForStatus };
            return {
              exitCode: 0,
              stdout: JSON.stringify({ data: { port: 1 } }),
            };
          }
          if (options?.background) return input;
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      },
    } as never);
    return waitForStatus;
  }
});
