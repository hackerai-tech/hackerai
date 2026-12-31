import { after, type NextRequest } from "next/server";
import { phLogger } from "@/lib/posthog/server";
import {
  BrowserPreviewRefreshDeferred,
  BrowserPreviewUnavailable,
  type BrowserCaptureFailureContext,
  getActiveBrowserSessionName,
} from "@/lib/ai/browser-handoff/server";

const mockStartRelay = jest.fn(async () => {
  if (mockFailure === "relay-start") throw new Error("Relay startup failed");
  return "https://relay.example";
});
const mockStopRelay = jest.fn(async () => {
  if (mockFailure === "relay-stop") throw new Error("Relay still draining");
});
const mockRenewRelay = jest.fn(async (..._args: unknown[]) => undefined);
const mockCapture = jest.fn(async (..._args: unknown[]) => {
  if (mockFailure === "capture" || mockFailure === "unpause")
    throw new Error(
      "PRIVATE capture failed: https://private.invalid/?token=PRIVATE_TOKEN",
    );
  return { image: "fresh" };
});
const mockResize = jest.fn(async (..._args: unknown[]) => ({
  image: "resized",
}));
const mockSendInput = jest.fn(async (..._args: unknown[]) => {
  if (mockFailure === "pointer-release")
    throw new Error("Pointer release failed");
});
const mockStreamPort = jest.fn(async (..._args: unknown[]) => 1234);
const mockRenewContext = jest.fn(
  (_error: unknown): Record<string, unknown> => ({
    relay_renew_diagnostic_version: 2,
    relay_renew_error_kind: "command_exit",
    relay_renew_command_exit_code: 42,
    relay_renew_failure_reason: "lock_busy",
  }),
);
const mockStopContext = jest.fn((_error: unknown): Record<string, unknown> => ({
  relay_stop_diagnostic_version: 1,
  relay_stop_error_kind: "command_exit",
  relay_stop_http_status: "none",
  relay_stop_command_exit_code: 1,
}));
const mockSessionId = "a".repeat(32);
let mockState = "recovery";
let mockRunActive = true;
let mockPaused = true;
let mockFailure = "capture";
let mockLoginSavePending = false;
let mockSavedLoginsEnabled = true;
let mockIsolationEnabled = false;
let mockIsolatedBrowser = false;
let mockPrivateSandbox = false;
let mockAcceptsLoginSaves = true;
const mockGetActiveBrowserUrl = jest.fn(
  async (..._args: unknown[]): Promise<string | null> => null,
);
const mockRequestProtectedSignIn = jest.fn(
  async (_args: unknown): Promise<string> => "requested",
);
const mockRequestLoginSave = jest.fn(
  async (_args: unknown): Promise<string> => "requested",
);
const mockMutation = jest.fn(
  async (name: string, args: { paused?: boolean }) => {
    if (name === "saveExitNoteForBackend") {
      if (mockFailure === "save") throw new Error("Save failed");
      return {
        id: "saved-note",
        text: "Saved context",
        runActive: mockRunActive,
      };
    }
    if (name === "requestLoginSaveForBackend")
      return mockRequestLoginSave(args);
    if (name === "requestProtectedSignInForBackend")
      return mockRequestProtectedSignIn(args);
    if (name === "beginTakeoverForBackend") return true;
    if (name === "finishTakeoverForBackend") return mockFailure !== "claim";
    if (name === "abortTakeoverForBackend")
      mockState = args.paused ? "recovery" : "agent";
    return true;
  },
);
const mockPause = jest.fn(
  async (_sandbox: unknown, _session: unknown, paused: boolean) => {
    if (!paused && mockFailure === "unpause") throw new Error("Disconnected");
    mockPaused = paused;
  },
);
jest.mock("next/server", () => {
  class MockNextResponse {
    status: number;
    headers: Headers;
    private readonly bodyText: string;

    constructor(
      body: BodyInit | null,
      init?: { status?: number; headers?: Record<string, string> },
    ) {
      this.status = init?.status ?? 200;
      this.headers = new Headers(init?.headers);
      this.bodyText = typeof body === "string" ? body : "";
    }

    async text() {
      return this.bodyText;
    }

    async json() {
      return JSON.parse(this.bodyText);
    }

    static json(
      body: unknown,
      init: { status: number; headers?: Record<string, string> },
    ) {
      return {
        status: init.status,
        headers: new Headers(init.headers),
        json: async () => body,
      };
    }
  }
  return {
    after: jest.fn(),
    NextResponse: MockNextResponse,
  };
});
jest.mock("@/convex/_generated/api", () => ({
  api: { browserHandoffs: new Proxy({}, { get: (_target, name) => name }) },
}));
jest.mock("@/lib/auth/get-user-id", () => ({
  getUserID: async () => {
    if (mockFailure === "auth") throw new Error("Not signed in");
    return "owner";
  },
}));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({
    query: async () => {
      if (mockFailure === "lookup")
        throw new Error("Backend lookup unavailable");
      if (mockFailure === "missing") return null;
      return {
        sessionId: mockSessionId,
        runId: `run_${"a".repeat(26)}`,
        chatId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        directory: "/PRIVATE_BROWSER_DIRECTORY",
        grant: "PRIVATE_GRANT",
        state: mockState,
        runActive: mockRunActive,
        controlledSessionName: "default",
        ...(mockAcceptsLoginSaves && { acceptsLoginSaves: true }),
        ...(mockIsolatedBrowser && { isolatedBrowser: true }),
        ...(mockLoginSavePending && { loginSavePending: true }),
      };
    },
    mutation: mockMutation,
  }),
}));
jest.mock("@/lib/saved-logins/shared/policy", () => ({
  isSavedTestLoginsEnabled: async () => mockSavedLoginsEnabled,
}));
jest.mock("@/lib/security/saved-login-runtime-isolation", () => ({
  hasSavedLoginRuntimeIsolation: () => mockIsolationEnabled,
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: jest.fn(), info: jest.fn(), flush: jest.fn() },
}));
jest.mock("@/lib/ai/browser-handoff/server", () => ({
  browserPauseFailureContext: () => ({
    pause_diagnostic_version: 1,
    pause_error_kind: "gate_busy",
    pause_command_exit_code: 1,
    pause_http_status: "none",
  }),
  browserRelayStopFailureContext: (error: unknown) => mockStopContext(error),
  browserRelayRenewFailureContext: (error: unknown) => mockRenewContext(error),
  browserSandboxIdentityFailureContext: () => undefined,
  browserSandboxLookupFailureContext: () => undefined,
  browserSessionReadFailureContext: () =>
    mockFailure === "read-active"
      ? {
          active_session_read_diagnostic_version: 1,
          active_session_read_error_kind: "file_not_found",
          active_session_read_http_status: 404,
        }
      : undefined,
  BrowserPreviewUnavailable: class extends Error {
    constructor(public state: string) {
      super(state);
    }
  },
  BrowserPreviewRefreshDeferred: class extends Error {
    constructor(public readonly reason: "wait" | "open" = "wait") {
      super("Browser preview refresh deferred");
    }
  },
  resizeBrowserViewport: (...args: unknown[]) => mockResize(...args),
  sendBrowserInput: (...args: unknown[]) => mockSendInput(...args),
  startBrowserRelay: () => mockStartRelay(),
  renewBrowserRelay: (...args: unknown[]) => mockRenewRelay(...args),
  stopBrowserRelays: () => mockStopRelay(),
  connectBrowserSandbox: async () => {
    if (mockFailure === "connect") throw new Error("PRIVATE sandbox");
    return mockPrivateSandbox ? { trafficAccessToken: "PRIVATE" } : {};
  },
  isBrowserControlBlocked: (sandbox: { trafficAccessToken?: string }) =>
    Boolean(sandbox.trafficAccessToken),
  getActiveBrowserSessionName: jest.fn(async () => {
    if (mockFailure === "read-active")
      throw new BrowserPreviewUnavailable("loading");
    return mockFailure === "identity" ? "another-browser" : "default";
  }),
  getActiveBrowserUrl: (...args: unknown[]) => mockGetActiveBrowserUrl(...args),
  setAgentBrowserPaused: (...args: Parameters<typeof mockPause>) =>
    mockPause(...args),
  captureBrowserFrame: (...args: unknown[]) => mockCapture(...args),
  getPrivateStreamPort: (...args: unknown[]) => mockStreamPort(...args),
}));

let post: typeof import("../route").POST;
let get: typeof import("../route").GET;
beforeAll(async () => {
  const original = process.env.CONVEX_SERVICE_ROLE_KEY;
  process.env.CONVEX_SERVICE_ROLE_KEY = "test-only-service-key";
  try {
    ({ POST: post, GET: get } = await import("../route"));
  } finally {
    if (original === undefined) delete process.env.CONVEX_SERVICE_ROLE_KEY;
    else process.env.CONVEX_SERVICE_ROLE_KEY = original;
  }
});
beforeEach(() => {
  jest.clearAllMocks();
  mockState = "recovery";
  mockRunActive = true;
  mockPaused = true;
  mockFailure = "capture";
  mockLoginSavePending = false;
  mockSavedLoginsEnabled = true;
  mockIsolationEnabled = false;
  mockIsolatedBrowser = false;
  mockAcceptsLoginSaves = true;
  mockGetActiveBrowserUrl.mockResolvedValue(null);
  mockRequestProtectedSignIn.mockResolvedValue("requested");
  mockRequestLoginSave.mockResolvedValue("requested");
});

const jsonBody = (value: unknown) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(JSON.stringify(value)));
      controller.close();
    },
  });

const previewRequestId = "iad1::qa123-1794060000000-abcdef123456";

const preview = (
  fresh: boolean,
  requestId = previewRequestId,
  diagnosticQuery = "",
  extraHeaders: Record<string, string> = {},
) =>
  get(
    {
      headers: new Headers({
        "x-vercel-id": requestId,
        ...extraHeaders,
      }),
      nextUrl: new URL(
        `https://preview.example/api/agent/browser/test?${fresh ? "fresh=1&" : ""}${diagnosticQuery}`,
      ),
    } as NextRequest,
    { params: Promise.resolve({ sessionId: mockSessionId }) },
  );

describe("status success sample", () => {
  const sampleId = "iad1::qa123-1794060000000-abcdef123450";
  const control = {
    script: "staged_shm",
    progress: "write_success",
    ack: "lt1s",
    elapsed: "lt3s",
    entry_delivery: "lt1s",
    write_delivery: "lt3s",
  };
  function deliver(fields: Record<string, unknown>) {
    mockCapture.mockImplementationOnce(async (...args) => {
      const options = args[6] as {
        onStatusSuccess?: (fields: unknown) => void;
        onOwnedStatusSuccess?: (fields: unknown) => void;
      };
      options.onStatusSuccess?.(fields);
      options.onOwnedStatusSuccess?.(fields);
      return { image: "fresh" };
    });
  }
  it("logs only fixed fields for a sampled fresh status without disclosing the selector", async () => {
    const prior = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
    process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = "A".repeat(40);
    try {
      deliver({ ...control, extra: "PRIVATE" });
      const result = await preview(true, sampleId);
      expect(result.status).toBe(200);
      expect(await result.json()).toMatchObject({ frame: { image: "fresh" } });
      expect(phLogger.info).toHaveBeenCalledTimes(1);
      expect(phLogger.info).toHaveBeenCalledWith(
        "agent_browser_status_success_sampled",
        { diagnostic_version: 1, web_build_commit: "a".repeat(40), ...control },
      );
      expect(after).toHaveBeenCalledTimes(1);
    } finally {
      if (prior === undefined)
        delete process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
      else process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = prior;
    }
  });
  it("isolates a sampled owned-port control and omits request and extra fields", async () => {
    deliver({ ...control, extra: "PRIVATE" });
    expect((await preview(false, sampleId)).status).toBe(200);
    expect(mockCapture.mock.calls[0][6]).not.toHaveProperty("onStatusSuccess");
    expect(phLogger.info).toHaveBeenCalledTimes(1);
    expect(phLogger.info).toHaveBeenCalledWith(
      "agent_browser_owned_status_success_sampled",
      expect.objectContaining(control),
    );
    expect(JSON.stringify(jest.mocked(phLogger.info).mock.calls)).not.toMatch(
      /PRIVATE|qa123/,
    );
    expect(after).toHaveBeenCalledTimes(1);
  });
  it.each(Object.keys(control))(
    "drops invalid owned status %s without affecting the frame",
    async (key) => {
      deliver({ ...control, [key]: "PRIVATE" });
      expect((await preview(false, sampleId)).status).toBe(200);
      expect(phLogger.info).not.toHaveBeenCalled();
    },
  );
  it.each([
    [false, previewRequestId],
    [false, "malformed0"],
    [false, ""],
    [true, previewRequestId],
    [true, "malformed0"],
    [true, ""],
  ] as const)(
    "does not request a control outside the sample (fresh %s, id %s)",
    async (fresh, id) => {
      deliver(control);
      expect((await preview(fresh, id)).status).toBe(200);
      expect(mockCapture.mock.calls[0][6]).not.toHaveProperty(
        "onStatusSuccess",
      );
      expect(mockCapture.mock.calls[0][6]).not.toHaveProperty(
        "onOwnedStatusSuccess",
      );
      expect(phLogger.info).not.toHaveBeenCalled();
    },
  );
  it.each(Object.keys(control))(
    "drops an invalid %s without affecting the frame",
    async (key) => {
      deliver({ ...control, [key]: "PRIVATE" });
      expect((await preview(true, sampleId)).status).toBe(200);
      expect(phLogger.info).not.toHaveBeenCalled();
    },
  );
  it.each([true, false])(
    "keeps the frame when telemetry throws (fresh %s)",
    async (fresh) => {
      deliver(control);
      jest.mocked(phLogger.info).mockImplementationOnce(() => {
        throw new Error("offline");
      });
      expect((await preview(fresh, sampleId)).status).toBe(200);
      expect(phLogger.info).toHaveBeenCalledTimes(1);
    },
  );
});

it.each([false, true])(
  "honors an authenticated fresh screenshot request (fresh: %s)",
  async (fresh) => {
    mockFailure = "";
    mockState = "human";
    const result = await preview(fresh);
    expect(result.status).toBe(200);
    expect(await result.json()).toMatchObject({ frame: { image: "fresh" } });
    expect(mockCapture).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      "default",
      fresh,
      undefined,
      expect.any(Function),
      {
        recognizeClosed: true,
        observeStatusProgress: true,
        observeFreshStat: true,
        observeFrameBridgeSdkPhase: true,
      },
    );
  },
);

const mockSetupOnlyCapture = (
  overrides: Partial<BrowserCaptureFailureContext> = {},
  error = new Error("Status command exited"),
  onCapture?: () => void,
) => {
  mockFailure = "";
  mockCapture.mockImplementationOnce(async (...args: unknown[]) => {
    const observe = args[5] as (value: BrowserCaptureFailureContext) => void;
    observe({
      capture_stage: "stream_status",
      capture_error_kind: "command_exit",
      capture_command_exit_code: 2,
      capture_precondition_reason: "socket_stat",
      capture_precondition_error: "missing",
      capture_wrapper_receipt_version: 1,
      capture_wrapper_action: "version",
      capture_wrapper_phase: "completed",
      capture_wrapper_exit_code: 0,
      capture_wrapper_session_matches: true,
      capture_wrapper_history_version: 1,
      capture_wrapper_history_scope: "handoff_root",
      capture_wrapper_other_cli_completed: false,
      capture_wrapper_option_prefix_completed: false,
      capture_open_receipt_version: 1,
      capture_open_receipt_status: "not_observed",
      capture_close_receipt_version: 1,
      capture_close_receipt_status: "not_observed",
      ...overrides,
    });
    onCapture?.();
    throw error;
  });
};

it("waits for an active Agent browser after setup and still serves a later frame", async () => {
  mockState = "agent";
  mockSetupOnlyCapture();

  const waiting = await preview(false);
  expect(waiting.status).toBe(202);
  expect(await waiting.json()).toEqual({ state: "loading" });
  expect(getActiveBrowserSessionName).toHaveBeenCalledTimes(2);
  expect(phLogger.info).toHaveBeenCalledWith(
    "agent_browser_preview_open_pending",
    expect.objectContaining({
      diagnostic_version: 1,
      reason: "setup_only",
      request_id: previewRequestId,
      setup_condition: "version_only",
    }),
  );
  expect(phLogger.event).not.toHaveBeenCalled();

  const opened = await preview(false);
  expect(opened.status).toBe(200);
  expect(await opened.json()).toMatchObject({ frame: { image: "fresh" } });
});

it.each<Partial<BrowserCaptureFailureContext>>([
  { capture_command_exit_code: 3 },
  { capture_precondition_error: "permission" },
  { capture_wrapper_phase: "started" },
  { capture_wrapper_session_matches: false },
  { capture_wrapper_history_version: undefined },
  { capture_wrapper_other_cli_completed: true },
  { capture_wrapper_option_prefix_completed: true },
  { capture_open_receipt_status: "unavailable" },
  { capture_open_receipt_status: "recorded" },
  { capture_close_receipt_status: "recorded" },
])("retains unavailable when capture evidence is %o", async (overrides) => {
  mockState = "agent";
  mockSetupOnlyCapture(overrides);

  expect((await preview(false)).status).toBe(503);
  expect(phLogger.info).toHaveBeenCalledWith(
    "agent_browser_preview_get_unavailable",
    expect.anything(),
  );
});

it.each([
  { state: "agent", runActive: true, fresh: true },
  { state: "agent", runActive: false, fresh: false },
  { state: "human", runActive: true, fresh: false },
  { state: "recovery", runActive: true, fresh: false },
])("retains unavailable for other capture scope %o", async (scope) => {
  mockState = scope.state;
  mockRunActive = scope.runActive;
  mockSetupOnlyCapture();

  expect((await preview(scope.fresh)).status).toBe(503);
  expect(phLogger.info).not.toHaveBeenCalledWith(
    "agent_browser_preview_open_pending",
    expect.anything(),
  );
});

it("retains closure or a changed selection during a setup-only check", async () => {
  mockState = "agent";
  mockSetupOnlyCapture({}, new BrowserPreviewUnavailable("closed"));
  expect((await preview(false)).status).toBe(410);

  mockSetupOnlyCapture();
  jest
    .mocked(getActiveBrowserSessionName)
    .mockResolvedValueOnce("default")
    .mockResolvedValueOnce("another-browser");
  expect((await preview(false)).status).toBe(409);
  expect(phLogger.info).not.toHaveBeenCalled();
});

// The first plain OPEN, still running and verified by the helper's reread, before its
// socket exists: no close receipt or proof, and only a version check returned before it.
const preSocketOpen: Partial<BrowserCaptureFailureContext> = {
  capture_wrapper_action: "open",
  capture_wrapper_phase: "started",
  capture_wrapper_exit_code: "none",
  capture_wrapper_age: "lt10s",
  capture_wrapper_process_version: 1,
  capture_wrapper_process_visibility: "same_incarnation_visible",
  capture_open_receipt_status: "recorded",
  capture_open_phase: "started",
  capture_open_exit_code: "none",
  capture_open_session_matches: true,
  capture_open_age: "lt10s",
  capture_close_proof_failure_v1: "proof_absent",
  capture_open_pre_socket_v1: "still_started",
};

it("waits for an active Agent browser while its first OPEN is still starting", async () => {
  mockState = "agent";
  mockSetupOnlyCapture(preSocketOpen);

  const waiting = await preview(false);
  expect(waiting.status).toBe(202);
  expect(await waiting.json()).toEqual({ state: "loading" });
  // One final selected-session check after the capture; no retry.
  expect(getActiveBrowserSessionName).toHaveBeenCalledTimes(2);
  expect(mockCapture).toHaveBeenCalledTimes(1);
  expect(phLogger.info).toHaveBeenCalledTimes(1);
  expect(phLogger.info).toHaveBeenCalledWith(
    "agent_browser_preview_open_pending",
    expect.objectContaining({
      diagnostic_version: 1,
      reason: "setup_only",
      request_id: previewRequestId,
      setup_condition: "open_pre_socket",
    }),
  );

  const opened = await preview(false);
  expect(opened.status).toBe(200);
  expect(await opened.json()).toMatchObject({ frame: { image: "fresh" } });
});

it.each<[string, Partial<BrowserCaptureFailureContext>]>([
  ["no helper proof", { capture_open_pre_socket_v1: undefined }],
  ["a stale wrapper", { capture_wrapper_age: "lt60s" }],
  ["a stale OPEN record", { capture_open_age: "lt60s" }],
  ["an unknown wrapper age", { capture_wrapper_age: "unknown" }],
  ["a stopped wrapper", { capture_wrapper_process_visibility: "not_found" }],
  [
    "another wrapper incarnation",
    { capture_wrapper_process_visibility: "incarnation_changed" },
  ],
  [
    "a zombie wrapper",
    { capture_wrapper_process_visibility: "same_incarnation_zombie" },
  ],
  ["unmeasured visibility", { capture_wrapper_process_visibility: undefined }],
  ["a foreign wrapper", { capture_wrapper_session_matches: false }],
  ["a foreign OPEN record", { capture_open_session_matches: false }],
  ["another latest command", { capture_wrapper_action: "other" }],
  ["a running close", { capture_wrapper_action: "close" }],
  [
    "a completed OPEN",
    {
      capture_wrapper_phase: "completed",
      capture_wrapper_exit_code: 0,
      capture_open_phase: "completed",
      capture_open_exit_code: 0,
    },
  ],
  ["an unrecorded OPEN", { capture_open_receipt_status: "not_observed" }],
  ["a recorded close", { capture_close_receipt_status: "recorded" }],
  [
    "an unavailable close receipt",
    { capture_close_receipt_status: "unavailable" },
  ],
  [
    "a close proof for a later selection",
    { capture_close_proof_failure_v1: "selection_superseded" },
  ],
  ["an unmeasured close proof", { capture_close_proof_failure_v1: undefined }],
  [
    "an earlier returned command",
    { capture_wrapper_other_cli_completed: true },
  ],
  [
    "an earlier option-prefixed command",
    { capture_wrapper_option_prefix_completed: true },
  ],
  ["unmeasured history", { capture_wrapper_history_version: undefined }],
  ["a deadline exit", { capture_command_exit_code: 3 }],
  ["an unreadable socket", { capture_precondition_error: "permission" }],
])(
  "retains unavailable beside a starting OPEN with %s",
  async (_case, overrides) => {
    mockState = "agent";
    mockSetupOnlyCapture({ ...preSocketOpen, ...overrides });

    expect((await preview(false)).status).toBe(503);
    const [, fields] = jest
      .mocked(phLogger.info)
      .mock.calls.find(
        ([name]) => name === "agent_browser_preview_get_unavailable",
      )!;
    // The route-only proof never reaches the unavailable event.
    expect(fields).not.toHaveProperty("capture_open_pre_socket_v1");
    expect(phLogger.info).not.toHaveBeenCalledWith(
      "agent_browser_preview_open_pending",
      expect.anything(),
    );
  },
);

it.each([
  { state: "agent", runActive: true, fresh: true },
  { state: "agent", runActive: false, fresh: false },
  { state: "human", runActive: true, fresh: false },
  { state: "recovery", runActive: true, fresh: false },
])(
  "retains unavailable beside a starting OPEN for capture scope %o",
  async (scope) => {
    mockState = scope.state;
    mockRunActive = scope.runActive;
    mockSetupOnlyCapture(preSocketOpen);

    expect((await preview(scope.fresh)).status).toBe(503);
    expect(phLogger.info).not.toHaveBeenCalledWith(
      "agent_browser_preview_open_pending",
      expect.anything(),
    );
  },
);

it("retains closure or a changed selection beside a starting OPEN", async () => {
  mockState = "agent";
  mockSetupOnlyCapture(preSocketOpen, new BrowserPreviewUnavailable("closed"));
  expect((await preview(false)).status).toBe(410);

  mockSetupOnlyCapture(preSocketOpen, undefined, () => {
    mockFailure = "identity";
  });
  expect((await preview(false)).status).toBe(409);
  expect(phLogger.info).not.toHaveBeenCalled();
});

it("defers only a negotiated refresh on the active Agent browser", async () => {
  mockFailure = "";
  mockState = "agent";
  mockCapture.mockRejectedValueOnce(new BrowserPreviewRefreshDeferred());

  const response = await preview(true, undefined, "deferWait=1");

  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({
    state: "agent",
    refreshDeferred: true,
  });
  expect(mockCapture.mock.calls[0].at(-1)).toEqual({
    deferDuringWait: true,
    recognizeClosed: true,
    observeStatusProgress: true,
    observeFreshStat: true,
    observeFrameBridgeSdkPhase: true,
    freshScreenshotOnly: true,
  });
  expect(getActiveBrowserSessionName).toHaveBeenCalledTimes(2);
  expect(phLogger.info).toHaveBeenCalledTimes(1);
  expect(phLogger.info).toHaveBeenCalledWith(
    "agent_browser_preview_refresh_deferral",
    expect.objectContaining({
      diagnostic_version: 1,
      reason: "wait",
      request_id: previewRequestId,
    }),
  );
  // The setup discriminator belongs only to the open-pending event.
  expect(jest.mocked(phLogger.info).mock.calls[0][1]).not.toHaveProperty(
    "setup_condition",
  );
  expect(mockMutation).not.toHaveBeenCalled();
});

it("identifies a negotiated OPEN deferral without changing WAIT responses", async () => {
  mockFailure = "";
  mockState = "agent";
  mockCapture.mockRejectedValueOnce(new BrowserPreviewRefreshDeferred("open"));

  const response = await preview(true, undefined, "deferWait=1&deferOpen=1");

  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({
    state: "agent",
    refreshDeferred: true,
    refreshDeferredReason: "open",
  });
  expect(mockCapture.mock.calls[0].at(-1)).toEqual({
    deferDuringWait: true,
    deferDuringOpen: true,
    recognizeClosed: true,
    observeStatusProgress: true,
    observeFreshStat: true,
    observeFrameBridgeSdkPhase: true,
    freshScreenshotOnly: true,
  });
  expect(phLogger.info).toHaveBeenCalledTimes(1);
  expect(phLogger.info).toHaveBeenCalledWith(
    "agent_browser_preview_refresh_deferral",
    expect.objectContaining({
      diagnostic_version: 1,
      reason: "open",
      request_id: previewRequestId,
    }),
  );
  expect(jest.mocked(phLogger.info).mock.calls[0][1]).not.toHaveProperty(
    "setup_condition",
  );
});

it("keeps OPEN deferred when the diagnostic logger throws", async () => {
  mockState = "agent";
  mockCapture.mockRejectedValueOnce(new BrowserPreviewRefreshDeferred("open"));
  jest.mocked(phLogger.info).mockImplementationOnce(() => {
    throw new Error("Diagnostic logger unavailable");
  });

  const response = await preview(true, undefined, "deferOpen=1");
  expect(response.status).toBe(202);
  expect(await response.json()).toEqual({
    state: "agent",
    refreshDeferred: true,
    refreshDeferredReason: "open",
  });
});

it("keeps WAIT deferred without logging an unjoinable request ID", async () => {
  mockState = "agent";
  mockCapture.mockRejectedValueOnce(new BrowserPreviewRefreshDeferred());
  const response = await preview(true, "PRIVATE_REQUEST", "deferWait=1");
  expect(response.status).toBe(202);
  expect(phLogger.info).not.toHaveBeenCalled();
});

it.each([
  ["wait", "deferWait=1"],
  ["open", "deferOpen=1"],
] as const)(
  "does not acknowledge a %s deferral after the browser changes",
  async (reason, query) => {
    mockFailure = "";
    mockState = "agent";
    mockCapture.mockRejectedValueOnce(
      new BrowserPreviewRefreshDeferred(reason),
    );
    jest
      .mocked(getActiveBrowserSessionName)
      .mockResolvedValueOnce("default")
      .mockResolvedValueOnce("another-browser");

    const response = await preview(true, undefined, query);
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ state: "stale" });
    expect(phLogger.info).not.toHaveBeenCalled();
  },
);

it.each([
  ["wait", "deferOpen=1", "open"],
  ["open", "deferWait=1", "wait"],
  ["open", "deferOpen=1&deferOpen=1", "neither"],
] as const)(
  "keeps %s unavailable without its own valid negotiation (%s)",
  async (reason, query, gate) => {
    mockFailure = "";
    mockState = "agent";
    mockCapture.mockRejectedValueOnce(
      new BrowserPreviewRefreshDeferred(reason),
    );

    const response = await preview(true, undefined, query);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ state: "disconnected" });
    expect(phLogger.info).toHaveBeenCalledTimes(1);
    expect(phLogger.info).toHaveBeenCalledWith(
      "agent_browser_preview_get_unavailable",
      expect.objectContaining({ capture_negotiated_deferrals_v1: gate }),
    );
  },
);

it("records only the closed negotiation result on an opted-in capture failure", async () => {
  mockState = "agent";
  const response = await preview(
    true,
    undefined,
    "deferOpen=1&deferWait=1&target=PRIVATE_QUERY",
  );
  expect(response.status).toBe(503);
  const fields = jest.mocked(phLogger.info).mock.calls[0][1];
  expect(fields).toMatchObject({
    failure_stage: "capture_frame",
    capture_negotiated_deferrals_v1: "both",
  });
  expect(JSON.stringify(fields)).not.toContain("PRIVATE");
});

it.each([
  ["capture_active_other_command_v1", "eval", false],
  ["capture_active_other_command_v1", "eval", true],
  ["capture_close_proof_failure_v1", "proof_absent", false],
  ["capture_close_proof_failure_v1", "proof_absent", true],
] as const)(
  "gives %s=%s only spare Browser Preview log budget (full: %s)",
  async (diagnostic, value, full) => {
    mockState = "agent";
    const captureFields = full
      ? Object.fromEntries(
          Array.from({ length: 60 }, (_, i) => ["field_" + i, i]),
        )
      : {};
    mockCapture.mockImplementationOnce(async (...args) => {
      const report = args.at(-2) as (context: Record<string, unknown>) => void;
      report({ ...captureFields, [diagnostic]: value });
      throw new Error("PRIVATE capture failure");
    });

    const response = await preview(true, undefined, "deferOpen=1");

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ state: "disconnected" });
    const fields = jest.mocked(phLogger.info).mock.calls[0][1];
    expect(fields).toMatchObject({
      ...captureFields,
      capture_negotiated_deferrals_v1: "open",
      request_id: previewRequestId,
    });
    if (full) {
      expect(Object.keys(fields ?? {})).toHaveLength(72);
      expect(fields).not.toHaveProperty(diagnostic);
    } else {
      expect(fields).toHaveProperty(diagnostic, value);
    }
    expect(JSON.stringify(fields)).not.toContain("PRIVATE");
  },
);

// 58 filler fields leave room for both close fields; 59 only for the proof code.
it.each([
  [0, "proof_absent", true, true],
  [58, "proof_absent", true, true],
  [59, "proof_absent", true, false],
  [60, "proof_absent", false, false],
  [0, "selection_superseded", true, false],
  [0, undefined, false, false],
] as const)(
  "logs the close proof decision last, in spare budget only (%s filler, proof %s)",
  async (filler, closeProofFailure, keepsProof, keepsDecision) => {
    mockState = "agent";
    const captureFields = Object.fromEntries(
      Array.from({ length: filler }, (_, i) => ["field_" + i, i]),
    );
    mockCapture.mockImplementationOnce(async (...args) => {
      const report = args.at(-2) as (context: Record<string, unknown>) => void;
      report({
        ...captureFields,
        capture_close_proof_failure_v1: closeProofFailure,
        capture_close_proof_publication_v1: "socket_missing",
      });
      throw new Error("PRIVATE capture failure");
    });

    const response = await preview(true, undefined, "deferOpen=1");

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ state: "disconnected" });
    expect(phLogger.info).toHaveBeenCalledTimes(1);
    const fields = jest.mocked(phLogger.info).mock.calls[0][1] ?? {};
    expect(fields).toMatchObject({
      ...captureFields,
      capture_negotiated_deferrals_v1: "open",
      request_id: previewRequestId,
    });
    expect(Object.keys(fields).length).toBeLessThanOrEqual(72);
    expect("capture_close_proof_failure_v1" in fields).toBe(keepsProof);
    if (keepsDecision)
      expect(Object.entries(fields).at(-1)).toEqual([
        "capture_close_proof_publication_v1",
        "socket_missing",
      ]);
    else
      expect(fields).not.toHaveProperty("capture_close_proof_publication_v1");
    expect(JSON.stringify(fields)).not.toContain("PRIVATE");
  },
);

/** The helper's typed failed-OPEN status deadline, with its delivered progress. */
const failedOpenContext: Partial<BrowserCaptureFailureContext> = {
  capture_stage: "stream_status",
  capture_error_kind: "command_exit",
  capture_command_exit_code: 3,
  capture_deadline_diagnostic_version: 1,
  capture_deadline_phase: "awaiting_response",
  capture_wrapper_receipt_version: 1,
  capture_wrapper_action: "other",
  capture_wrapper_phase: "started",
  capture_wrapper_exit_code: "none",
  capture_wrapper_session_matches: true,
  capture_wrapper_age: "lt10s",
  capture_wrapper_process_version: 1,
  capture_wrapper_process_visibility: "same_incarnation_visible",
  capture_open_receipt_version: 1,
  capture_open_receipt_status: "recorded",
  capture_open_phase: "completed",
  capture_open_exit_code: 1,
  capture_open_session_matches: true,
  capture_open_age: "lt60s",
  capture_sdk_delivered_exit_progress_v1: "write_deadline",
  capture_failed_open_listener_queue_v1: "pending_only",
};
/** One fresh opted-in GET whose capture reports this context, then fails. */
const failedOpenGet = async (
  context: Record<string, unknown>,
  query = "deferOpen=1&deferWait=1",
  fresh = true,
) => {
  mockState = "agent";
  mockCapture.mockImplementationOnce(async (...args) => {
    const report = args.at(-2) as (context: Record<string, unknown>) => void;
    report(context);
    throw new Error("PRIVATE capture failure");
  });
  const response = await preview(fresh, undefined, query);
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ state: "disconnected" });
  expect(phLogger.info).toHaveBeenCalledTimes(1);
  const [event, fields] = jest.mocked(phLogger.info).mock.calls[0];
  expect(event).toBe("agent_browser_preview_get_unavailable");
  expect(JSON.stringify(fields)).not.toContain("PRIVATE");
  return fields ?? {};
};

it.each(["lt6m", "gte6m"])(
  "logs wrapper age %s only in a spare slot after close proof on a missing socket",
  async (age) => {
    const context = {
      capture_stage: "stream_status",
      capture_error_kind: "command_exit",
      capture_command_exit_code: 2,
      capture_precondition_reason: "socket_stat",
      capture_precondition_error: "missing",
      capture_wrapper_age: "older",
      capture_close_proof_failure_v1: "proof_absent",
      capture_wrapper_older_age_v1: age,
    };
    const fields = await failedOpenGet(context);
    expect(Object.entries(fields).at(-1)).toEqual([
      "capture_wrapper_older_age_v1",
      age,
    ]);
    jest.mocked(phLogger.info).mockClear();
    const full = await failedOpenGet({
      ...Object.fromEntries(
        Array.from({ length: 73 - Object.keys(fields).length }, (_, i) => [
          "extra_" + i,
          i,
        ]),
      ),
      ...context,
    });
    expect(Object.keys(full)).toHaveLength(72);
    expect(full.capture_close_proof_failure_v1).toBe("proof_absent");
    expect(full).not.toHaveProperty("capture_wrapper_older_age_v1");
  },
);

it("logs the failed-OPEN queue state in the final spare slot only, displacing nothing", async () => {
  const filler = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => ["field_" + i, i]),
    );
  const base = await failedOpenGet(failedOpenContext);
  expect(Object.entries(base).at(-1)).toEqual([
    "capture_failed_open_listener_queue_v1",
    "pending_only",
  ]);
  expect(base).toMatchObject({
    capture_negotiated_deferrals_v1: "both",
    capture_sdk_delivered_exit_progress_v1: "write_deadline",
  });
  // Every other field, without the code, as the route logged it before.
  const others = Object.keys(base).length - 1;
  for (const [count, keeps] of [
    [71 - others, true],
    [72 - others, false],
  ] as const) {
    jest.mocked(phLogger.info).mockClear();
    const fields = await failedOpenGet({
      ...filler(count),
      ...failedOpenContext,
    });
    expect(Object.keys(fields).length).toBeLessThanOrEqual(72);
    expect(fields).toMatchObject({
      ...filler(count),
      capture_negotiated_deferrals_v1: "both",
      capture_sdk_delivered_exit_progress_v1: "write_deadline",
      request_id: previewRequestId,
    });
    if (keeps) {
      expect(Object.keys(fields)).toHaveLength(72);
      expect(Object.entries(fields).at(-1)).toEqual([
        "capture_failed_open_listener_queue_v1",
        "pending_only",
      ]);
    } else {
      expect(Object.keys(fields)).toHaveLength(72);
      expect(fields).not.toHaveProperty(
        "capture_failed_open_listener_queue_v1",
      );
    }
  }
});

/** An SDK rpc_deadline status wait rejection beside its sampled marker. */
const statusScriptContext: Partial<BrowserCaptureFailureContext> = {
  capture_stage: "stream_status",
  capture_error_kind: "timeout",
  capture_command_exit_code: "none",
  capture_sdk_command_diagnostic_version: 1,
  capture_sdk_command_phase: "wait",
  capture_sdk_wait_progress_v1: "write_attempted:gte7s",
  capture_sdk_wait_timeout_origin_v1: "rpc_deadline",
  capture_status_script_v1: "staged_tmp",
};

it.each<[string, Record<string, unknown>]>([
  ["a different error", { capture_error_kind: "other_error" }],
  ["an unknown selection", { capture_status_script_v1: "PRIVATE_PATH" }],
  ["no logged marker", { capture_sdk_wait_progress_v1: undefined }],
  ["a start rejection", { capture_sdk_command_phase: "start" }],
  ["another origin", { capture_sdk_wait_timeout_origin_v1: "rpc_canceled" }],
  ["another stage", { capture_stage: "frame_bridge" }],
])("omits the status script selection for %s", async (_case, overrides) => {
  const fields = await failedOpenGet(
    { ...statusScriptContext, ...overrides },
    "",
    false,
  );
  expect(fields).toHaveProperty("failure_stage", "capture_frame");
  expect(fields).not.toHaveProperty("capture_status_script_v1");
});

it("reserves the status script slot before reporting retained stdout", async () => {
  const context = {
    ...statusScriptContext,
    capture_sdk_wait_progress_v1: "none_delivered:gte7s",
    capture_sdk_wait_stdout_v1: "empty",
  } as const;
  const base = await failedOpenGet(context, "", false);
  expect(base).toMatchObject(context);
  const remaining = 72 - Object.keys(base).length;
  for (const extra of [0, 1, 2]) {
    jest.mocked(phLogger.info).mockClear();
    const filler = Object.fromEntries(
      Array.from({ length: remaining + extra }, (_, i) => ["field_" + i, i]),
    );
    const fields = await failedOpenGet({ ...filler, ...context }, "", false);
    expect(Object.keys(fields)).toHaveLength(72);
    expect(fields).toMatchObject({ ...filler, request_id: previewRequestId });
    expect("capture_status_script_v1" in fields).toBe(extra < 2);
    expect("capture_sdk_wait_stdout_v1" in fields).toBe(extra === 0);
  }
});

it.each<[string, Record<string, unknown>]>([
  ["an unknown value", { capture_sdk_wait_stdout_v1: "PRIVATE" }],
  [
    "a progress marker",
    { capture_sdk_wait_progress_v1: "write_attempted:gte7s" },
  ],
  ["another origin", { capture_sdk_wait_timeout_origin_v1: "rpc_canceled" }],
  ["a start rejection", { capture_sdk_command_phase: "start" }],
])("omits the stdout hint for %s", async (_case, overrides) => {
  const fields = await failedOpenGet(
    {
      ...statusScriptContext,
      capture_sdk_wait_progress_v1: "none_delivered:gte7s",
      capture_sdk_wait_stdout_v1: "nonempty",
      ...overrides,
    },
    "",
    false,
  );
  expect(fields).not.toHaveProperty("capture_sdk_wait_stdout_v1");
});

it("logs the status script selection in the final spare slot only", async () => {
  const filler = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => ["field_" + i, i]),
    );
  const base = await failedOpenGet(statusScriptContext, "", false);
  expect(Object.entries(base).at(-1)).toEqual([
    "capture_status_script_v1",
    "staged_tmp",
  ]);
  const others = Object.keys(base).length - 1;
  for (const [count, keeps] of [
    [71 - others, true],
    [72 - others, false],
  ] as const) {
    jest.mocked(phLogger.info).mockClear();
    const fields = await failedOpenGet(
      { ...filler(count), ...statusScriptContext },
      "",
      false,
    );
    expect(Object.keys(fields)).toHaveLength(72);
    expect(fields).toMatchObject({
      ...filler(count),
      capture_sdk_wait_progress_v1: "write_attempted:gte7s",
      request_id: previewRequestId,
    });
    expect("capture_status_script_v1" in fields).toBe(keeps);
  }
});

it("keeps existing fields ahead of the start origin and rejects private values", async () => {
  const context = {
    capture_stage: "stream_status",
    capture_error_kind: "timeout",
    capture_command_exit_code: "none",
    capture_sdk_command_diagnostic_version: 1,
    capture_sdk_command_phase: "start",
    capture_sdk_start_timeout_origin_v1: "PRIVATE_ERROR",
  };
  const key = "capture_sdk_start_timeout_origin_v1";
  const base = await failedOpenGet(context, "", false);
  expect(base).not.toHaveProperty(key);
  for (const spare of [0, 1]) {
    jest.mocked(phLogger.info).mockClear();
    const count = 72 - Object.keys(base).length - spare;
    const filler = Object.fromEntries(
      Array.from({ length: count }, (_, i) => ["field_" + i, i]),
    );
    const fields = await failedOpenGet(
      { ...filler, ...context, [key]: "rpc_canceled" },
      "",
      false,
    );
    expect(Object.keys(fields)).toHaveLength(72);
    expect(fields).toMatchObject({ ...filler, ...base });
    expect(key in fields).toBe(spare === 1);
  }
});

/** The helper's typed completed-OPEN status deadline, with its delivered progress. */
const completedOpenContext: Partial<BrowserCaptureFailureContext> = {
  capture_stage: "stream_status",
  capture_error_kind: "command_exit",
  capture_command_exit_code: 3,
  capture_deadline_diagnostic_version: 1,
  capture_deadline_phase: "awaiting_response",
  capture_wrapper_receipt_version: 1,
  capture_wrapper_action: "other",
  capture_wrapper_phase: "completed",
  capture_wrapper_exit_code: 1,
  capture_wrapper_session_matches: true,
  capture_wrapper_age: "older",
  capture_open_receipt_version: 1,
  capture_open_receipt_status: "recorded",
  capture_open_phase: "completed",
  capture_open_exit_code: 0,
  capture_open_session_matches: true,
  capture_open_age: "older",
  capture_daemon_socket_queue_version: 1,
  capture_daemon_socket_pending_count: 2,
  capture_daemon_socket_held_count: 1,
  capture_sdk_delivered_exit_progress_v1: "write_deadline",
  capture_completed_open_preconnect_held_v1: "absent",
};

it.each([
  ["no negotiation", ""],
  ["an OPEN negotiation", "deferOpen=1&deferWait=1"],
])(
  "logs the completed-OPEN pre-connect state in the final spare slot only after %s, displacing nothing",
  async (_case, query) => {
    const filler = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, i) => ["field_" + i, i]),
      );
    const base = await failedOpenGet(completedOpenContext, query);
    expect(Object.entries(base).at(-1)).toEqual([
      "capture_completed_open_preconnect_held_v1",
      "absent",
    ]);
    expect(base).toMatchObject({
      fresh_requested: true,
      capture_sdk_delivered_exit_progress_v1: "write_deadline",
      capture_daemon_socket_held_count: 1,
    });
    // Every other field, without the code, as the route logged it before.
    const others = Object.keys(base).length - 1;
    for (const [count, keeps] of [
      [71 - others, true],
      [72 - others, false],
    ] as const) {
      jest.mocked(phLogger.info).mockClear();
      const fields = await failedOpenGet(
        { ...filler(count), ...completedOpenContext },
        query,
      );
      expect(Object.keys(fields)).toHaveLength(72);
      expect(fields).toMatchObject({
        ...filler(count),
        capture_sdk_delivered_exit_progress_v1: "write_deadline",
        request_id: previewRequestId,
      });
      if (keeps)
        expect(Object.entries(fields).at(-1)).toEqual([
          "capture_completed_open_preconnect_held_v1",
          "absent",
        ]);
      else
        expect(fields).not.toHaveProperty(
          "capture_completed_open_preconnect_held_v1",
        );
    }
  },
);

it.each<[string, Record<string, unknown>, boolean]>([
  ["a nonfresh GET", {}, false],
  [
    "an unsupported value",
    { capture_completed_open_preconnect_held_v1: "PRIVATE" },
    true,
  ],
  ["a failed OPEN", { capture_open_exit_code: 1 }, true],
  ["a lt5m OPEN", { capture_open_age: "lt5m" }, true],
  ["a latest wrapper that exited 0", { capture_wrapper_exit_code: 0 }, true],
  ["a lt5m latest wrapper", { capture_wrapper_age: "lt5m" }, true],
  [
    "a still-started latest wrapper",
    { capture_wrapper_phase: "started", capture_wrapper_exit_code: "none" },
    true,
  ],
  ["two held connections", { capture_daemon_socket_held_count: 2 }, true],
  ["none pending", { capture_daemon_socket_pending_count: 0 }, true],
  ["a connecting deadline", { capture_deadline_phase: "connecting" }, true],
  ["another exit", { capture_command_exit_code: 6 }, true],
  ["the fresh screenshot", { capture_stage: "fresh_screenshot" }, true],
])(
  "omits the completed-OPEN pre-connect state for %s, keeping the event otherwise unchanged",
  async (_case, override, fresh) => {
    const fields = await failedOpenGet(
      { ...completedOpenContext, ...override },
      "",
      fresh,
    );
    expect(fields).not.toHaveProperty(
      "capture_completed_open_preconnect_held_v1",
    );
    expect(fields).toMatchObject({
      failure_stage: "capture_frame",
      capture_sdk_delivered_exit_progress_v1: "write_deadline",
    });
  },
);

/** The helper's typed live-other status deadline, with its delivered progress. */
const liveOtherContext: Partial<BrowserCaptureFailureContext> = {
  ...completedOpenContext,
  capture_wrapper_phase: "started",
  capture_wrapper_exit_code: "none",
  capture_wrapper_age: "lt60s",
  capture_wrapper_process_version: 1,
  capture_wrapper_process_visibility: "same_incarnation_visible",
  capture_wrapper_command_version: 1,
  capture_wrapper_command_class: "other",
  capture_completed_open_preconnect_held_v1: undefined,
  capture_live_other_preconnect_held_v1: "present",
};

it.each([
  ["no negotiation", ""],
  ["an OPEN negotiation", "deferOpen=1&deferWait=1"],
])(
  "logs the live-other pre-connect state in the final spare slot only after %s, displacing nothing",
  async (_case, query) => {
    const filler = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, i) => ["field_" + i, i]),
      );
    const base = await failedOpenGet(liveOtherContext, query);
    expect(Object.entries(base).at(-1)).toEqual([
      "capture_live_other_preconnect_held_v1",
      "present",
    ]);
    expect(base).toMatchObject({
      fresh_requested: true,
      capture_sdk_delivered_exit_progress_v1: "write_deadline",
      capture_wrapper_command_class: "other",
      capture_daemon_socket_held_count: 1,
    });
    expect(base).not.toHaveProperty(
      "capture_completed_open_preconnect_held_v1",
    );
    // Every other field, without the code, as the route logged it before.
    const others = Object.keys(base).length - 1;
    for (const [count, keeps] of [
      [71 - others, true],
      [72 - others, false],
    ] as const) {
      jest.mocked(phLogger.info).mockClear();
      const fields = await failedOpenGet(
        { ...filler(count), ...liveOtherContext },
        query,
      );
      expect(Object.keys(fields)).toHaveLength(72);
      expect(fields).toMatchObject({
        ...filler(count),
        capture_sdk_delivered_exit_progress_v1: "write_deadline",
        request_id: previewRequestId,
      });
      if (keeps)
        expect(Object.entries(fields).at(-1)).toEqual([
          "capture_live_other_preconnect_held_v1",
          "present",
        ]);
      else
        expect(fields).not.toHaveProperty(
          "capture_live_other_preconnect_held_v1",
        );
    }
  },
);

it.each<[string, Record<string, unknown>, boolean]>([
  ["a nonfresh GET", {}, false],
  [
    "an unsupported value",
    { capture_live_other_preconnect_held_v1: "PRIVATE" },
    true,
  ],
  ["a failed OPEN", { capture_open_exit_code: 1 }, true],
  ["a still-started OPEN", { capture_open_phase: "started" }, true],
  ["another session's OPEN", { capture_open_session_matches: false }, true],
  [
    "a completed latest wrapper",
    { capture_wrapper_phase: "completed", capture_wrapper_exit_code: 1 },
    true,
  ],
  ["a lt5m latest wrapper", { capture_wrapper_age: "lt5m" }, true],
  ["a latest OPEN wrapper", { capture_wrapper_action: "open" }, true],
  [
    "another session's wrapper",
    { capture_wrapper_session_matches: false },
    true,
  ],
  [
    "a wrapper no longer visible",
    { capture_wrapper_process_visibility: "not_found" },
    true,
  ],
  ["a declared WAIT", { capture_wrapper_command_class: "wait" }, true],
  ["no declared class", { capture_wrapper_command_class: undefined }, true],
  ["two held connections", { capture_daemon_socket_held_count: 2 }, true],
  ["none pending", { capture_daemon_socket_pending_count: 0 }, true],
  ["no queue counts", { capture_daemon_socket_queue_version: undefined }, true],
  ["a connecting deadline", { capture_deadline_phase: "connecting" }, true],
  ["another exit", { capture_command_exit_code: 6 }, true],
  ["the fresh screenshot", { capture_stage: "fresh_screenshot" }, true],
])(
  "omits the live-other pre-connect state for %s, keeping the event otherwise unchanged",
  async (_case, override, fresh) => {
    const fields = await failedOpenGet(
      { ...liveOtherContext, ...override },
      "",
      fresh,
    );
    expect(fields).not.toHaveProperty("capture_live_other_preconnect_held_v1");
    expect(fields).toMatchObject({
      failure_stage: "capture_frame",
      capture_sdk_delivered_exit_progress_v1: "write_deadline",
    });
  },
);

it("keeps the completed-OPEN pre-connect state exactly as before beside a stray live-other code", async () => {
  const before = await failedOpenGet(completedOpenContext, "");
  jest.mocked(phLogger.info).mockClear();
  const fields = await failedOpenGet(
    {
      ...completedOpenContext,
      capture_live_other_preconnect_held_v1: "present",
    },
    "",
  );
  expect(fields).toEqual(before);
});

/** The helper's typed multi-held live-other status deadline: none pending, three held. */
const multiHeldContext: Partial<BrowserCaptureFailureContext> = {
  ...liveOtherContext,
  capture_daemon_process_version: 1,
  capture_daemon_pid_status: "recorded",
  capture_daemon_process_visibility: "same_uid",
  capture_daemon_socket_pending_count: 0,
  capture_daemon_socket_held_count: 3,
  capture_live_other_preconnect_held_v1: undefined,
  capture_multiheld_preconnect_overlap_v1: "some",
};

it("keeps the mixed count only in space left after overlap and stdin evidence", async () => {
  const query = "deferOpen=1&deferWait=1";
  const context = {
    ...multiHeldContext,
    capture_active_other_command_v1: "eval_stdin",
    capture_multiheld_preconnect_kept_v1: 2,
  } as const;
  const fields = await failedOpenGet(context, query);
  expect(fields).toMatchObject({
    capture_multiheld_preconnect_kept_v1: 2,
    capture_multiheld_preconnect_overlap_v1: "some",
    capture_active_other_command_v1: "eval_stdin",
  });
  jest.mocked(phLogger.info).mockClear();
  const full = await failedOpenGet(
    {
      ...Object.fromEntries(
        Array.from({ length: 73 - Object.keys(fields).length }, (_, i) => [
          "extra_" + i,
          i,
        ]),
      ),
      ...context,
    },
    query,
  );
  expect(Object.keys(full)).toHaveLength(72);
  expect(full.capture_active_other_command_v1).toBe("eval_stdin");
  expect(full.capture_multiheld_preconnect_overlap_v1).toBe("some");
  expect(full).not.toHaveProperty("capture_multiheld_preconnect_kept_v1");
});

it.each<Record<string, unknown>>([
  { capture_multiheld_preconnect_kept_v1: 0 },
  { capture_multiheld_preconnect_kept_v1: 1.5 },
  { capture_multiheld_preconnect_kept_v1: "1" },
  { capture_multiheld_preconnect_kept_v1: 3 },
  { capture_daemon_socket_held_count: 2 },
  { capture_multiheld_preconnect_overlap_v1: "all" },
  { capture_daemon_socket_pending_count: 1 },
])("omits inconsistent kept evidence %j", async (override) => {
  const fields = await failedOpenGet(
    {
      ...multiHeldContext,
      capture_multiheld_preconnect_kept_v1: 1,
      ...override,
    } as Partial<BrowserCaptureFailureContext>,
    "",
  );
  expect(fields).not.toHaveProperty("capture_multiheld_preconnect_kept_v1");
});

it("keeps eval --stdin only in a spare slot after negotiated overlap and write progress", async () => {
  const query = "deferOpen=1&deferWait=1";
  const context = {
    ...multiHeldContext,
    capture_active_other_command_v1: "eval_stdin",
  } as const;
  const fields = await failedOpenGet(context, query);
  expect(fields).toMatchObject({
    capture_active_other_command_v1: "eval_stdin",
    capture_sdk_delivered_exit_progress_v1: "write_deadline",
    capture_multiheld_preconnect_overlap_v1: "some",
  });
  jest.mocked(phLogger.info).mockClear();
  const full = await failedOpenGet(
    {
      ...Object.fromEntries(
        Array.from({ length: 73 - Object.keys(fields).length }, (_, i) => [
          "field_" + i,
          i,
        ]),
      ),
      ...context,
    },
    query,
  );
  expect(Object.keys(full)).toHaveLength(72);
  expect(full).not.toHaveProperty("capture_active_other_command_v1");
  expect(full.capture_multiheld_preconnect_overlap_v1).toBe("some");
  jest.mocked(phLogger.info).mockClear();
  expect(await failedOpenGet(context, "")).not.toHaveProperty(
    "capture_active_other_command_v1",
  );
});

it.each([
  ["no negotiation", ""],
  ["an OPEN negotiation", "deferOpen=1&deferWait=1"],
])(
  "logs the multi-held overlap state in the final spare slot only after %s, displacing nothing",
  async (_case, query) => {
    const filler = (count: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, i) => ["field_" + i, i]),
      );
    const base = await failedOpenGet(multiHeldContext, query);
    expect(Object.entries(base).at(-1)).toEqual([
      "capture_multiheld_preconnect_overlap_v1",
      "some",
    ]);
    expect(base).toMatchObject({
      fresh_requested: true,
      capture_sdk_delivered_exit_progress_v1: "write_deadline",
      capture_daemon_socket_pending_count: 0,
      capture_daemon_socket_held_count: 3,
    });
    expect(base).not.toHaveProperty("capture_live_other_preconnect_held_v1");
    const others = Object.keys(base).length - 1;
    for (const [count, keeps] of [
      [71 - others, true],
      [72 - others, false],
    ] as const) {
      jest.mocked(phLogger.info).mockClear();
      const fields = await failedOpenGet(
        { ...filler(count), ...multiHeldContext },
        query,
      );
      expect(Object.keys(fields)).toHaveLength(72);
      expect(fields).toMatchObject({
        ...filler(count),
        request_id: previewRequestId,
      });
      if (keeps)
        expect(Object.entries(fields).at(-1)).toEqual([
          "capture_multiheld_preconnect_overlap_v1",
          "some",
        ]);
      else
        expect(fields).not.toHaveProperty(
          "capture_multiheld_preconnect_overlap_v1",
        );
    }
  },
);

it.each<[string, Record<string, unknown>, boolean]>([
  ["a nonfresh GET", {}, false],
  [
    "an unsupported value",
    { capture_multiheld_preconnect_overlap_v1: "PRIVATE" },
    true,
  ],
  ["one pending", { capture_daemon_socket_pending_count: 1 }, true],
  ["one held", { capture_daemon_socket_held_count: 1 }, true],
  ["five held", { capture_daemon_socket_held_count: 5 }, true],
  [
    "a daemon PID not visible",
    { capture_daemon_process_visibility: "not_found" },
    true,
  ],
  ["no daemon PID record", { capture_daemon_pid_status: "missing" }, true],
  ["a failed OPEN", { capture_open_exit_code: 1 }, true],
  ["a lt5m latest wrapper", { capture_wrapper_age: "lt5m" }, true],
  ["a declared WAIT", { capture_wrapper_command_class: "wait" }, true],
  ["another exit", { capture_command_exit_code: 6 }, true],
  ["the fresh screenshot", { capture_stage: "fresh_screenshot" }, true],
])(
  "omits the multi-held overlap state for %s, keeping the event otherwise unchanged",
  async (_case, override, fresh) => {
    const fields = await failedOpenGet(
      { ...multiHeldContext, ...override },
      "",
      fresh,
    );
    expect(fields).not.toHaveProperty(
      "capture_multiheld_preconnect_overlap_v1",
    );
    expect(fields).toMatchObject({
      failure_stage: "capture_frame",
      capture_sdk_delivered_exit_progress_v1: "write_deadline",
    });
  },
);

/**
 * The status exit2 missing-socket packet whose close proof mismatched beside a
 * just-completed selected CLOSE. These requests carry no signal, so the owner
 * reread's existing prerequisites fail and it is skipped.
 */
const selectedCloseContext: Partial<BrowserCaptureFailureContext> = {
  capture_stage: "stream_status",
  capture_error_kind: "command_exit",
  capture_command_exit_code: 2,
  capture_precondition_reason: "socket_stat",
  capture_precondition_error: "missing",
  capture_close_proof_failure_v1: "proof_mismatch",
  capture_close_receipt_version: 1,
  capture_close_receipt_status: "recorded",
  capture_close_scope: "selected_session",
  capture_close_phase: "completed",
  capture_close_exit_code: 0,
  capture_close_age: "lt10s",
};

it("logs the skipped selected-CLOSE reread last in spare budget only, displacing nothing", async () => {
  const filler = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => ["field_" + i, i]),
    );
  const base = await failedOpenGet(selectedCloseContext, "");
  expect(Object.entries(base).at(-1)).toEqual([
    "capture_selected_close_reread_v1",
    "skipped",
  ]);
  expect(base).toMatchObject({
    fresh_requested: true,
    capture_close_proof_failure_v1: "proof_mismatch",
  });
  // Every other field, without the outcome, as the route logged it before.
  const others = Object.keys(base).length - 1;
  for (const [count, keeps] of [
    [71 - others, true],
    [72 - others, false],
  ] as const) {
    jest.mocked(phLogger.info).mockClear();
    const fields = await failedOpenGet(
      { ...filler(count), ...selectedCloseContext },
      "",
    );
    expect(Object.keys(fields)).toHaveLength(72);
    expect(fields).toMatchObject({
      ...filler(count),
      capture_close_proof_failure_v1: "proof_mismatch",
      request_id: previewRequestId,
    });
    if (keeps)
      expect(Object.entries(fields).at(-1)).toEqual([
        "capture_selected_close_reread_v1",
        "skipped",
      ]);
    else expect(fields).not.toHaveProperty("capture_selected_close_reread_v1");
  }
});

it.each<[string, Record<string, unknown>, boolean]>([
  ["a nonfresh GET", {}, false],
  // The higher-priority optional field displaces the proof it would sit beside.
  ["an active eval", { capture_active_other_command_v1: "eval" }, true],
  ["an absent proof", { capture_close_proof_failure_v1: "proof_absent" }, true],
  ["an older CLOSE", { capture_close_age: "lt60s" }, true],
])(
  "omits the selected-CLOSE reread outcome for %s",
  async (_case, override, fresh) => {
    const fields = await failedOpenGet(
      { ...selectedCloseContext, ...override },
      "",
      fresh,
    );
    expect(fields).not.toHaveProperty("capture_selected_close_reread_v1");
    expect(fields).toMatchObject({
      failure_stage: "capture_frame",
      capture_stage: "stream_status",
    });
  },
);

/** A fresh GET capture's SDK stat rejection with its closed group. */
const freshStatContext: Partial<BrowserCaptureFailureContext> = {
  capture_stage: "fresh_stat",
  capture_error_kind: "other_error",
  capture_command_exit_code: "none",
  capture_fresh_stat_v1: "sdk_rejected",
  capture_fresh_stat_error_kind: "other_error",
  capture_fresh_stat_http_status: "none",
  capture_fresh_stat_type_error_signal: "fetch_failed",
  capture_fresh_stat_transport_code: "ECONNRESET",
};
const freshStatGroup = Object.entries(freshStatContext).slice(3);

it("logs the whole fresh_stat group last in spare budget only, displacing nothing", async () => {
  const filler = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => ["field_" + i, i]),
    );
  const base = await failedOpenGet(freshStatContext);
  expect(Object.entries(base).slice(-freshStatGroup.length)).toEqual(
    freshStatGroup,
  );
  // Every other field, without the group, as the route logged it before.
  const others = Object.keys(base).length - freshStatGroup.length;
  for (const [count, keeps] of [
    [72 - others - freshStatGroup.length, true],
    [73 - others - freshStatGroup.length, false],
  ] as const) {
    jest.mocked(phLogger.info).mockClear();
    const fields = await failedOpenGet({
      ...filler(count),
      ...freshStatContext,
    });
    expect(fields).toMatchObject({
      ...filler(count),
      capture_stage: "fresh_stat",
      capture_negotiated_deferrals_v1: "both",
      request_id: previewRequestId,
    });
    const group = Object.keys(fields).filter((key) =>
      key.startsWith("capture_fresh_stat_"),
    );
    if (keeps) {
      expect(Object.keys(fields)).toHaveLength(72);
      expect(Object.entries(fields).slice(-freshStatGroup.length)).toEqual(
        freshStatGroup,
      );
    } else {
      expect(Object.keys(fields).length).toBeLessThan(72);
      expect(group).toEqual([]);
    }
  }
});

it.each<[string, Record<string, unknown>]>([
  ["another capture stage", { capture_stage: "fresh_read" }],
  ["an unsupported outcome", { capture_fresh_stat_v1: "size_too_small" }],
  ["a missing outcome", { capture_fresh_stat_v1: undefined }],
])("omits the whole fresh_stat group for %s", async (_case, overrides) => {
  const fields = await failedOpenGet({ ...freshStatContext, ...overrides });
  expect(
    Object.keys(fields).filter((key) => key.startsWith("capture_fresh_stat_")),
  ).toEqual([]);
  expect(fields).toHaveProperty("capture_error_kind", "other_error");
});

/** A nonfresh GET capture's frame_bridge SDK timeout with its closed pair. */
const bridgeTimeoutContext: Partial<BrowserCaptureFailureContext> = {
  capture_stage: "frame_bridge",
  capture_error_kind: "timeout",
  capture_command_exit_code: "none",
  capture_frame_bridge_sdk_phase_v1: "wait",
  capture_frame_bridge_timeout_origin_v1: "rpc_deadline",
};
const bridgeTimeoutPair = Object.entries(bridgeTimeoutContext).slice(3);
const bridgeTimeoutKeys = (fields: Record<string, unknown>) =>
  Object.keys(fields).filter((key) => key.startsWith("capture_frame_bridge_"));

it("logs the whole frame_bridge SDK timeout pair last in spare budget only, displacing nothing", async () => {
  const filler = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => ["field_" + i, i]),
    );
  const base = await failedOpenGet(bridgeTimeoutContext, "", false);
  expect(Object.entries(base).slice(-2)).toEqual(bridgeTimeoutPair);
  // Every other field, without the pair, as the route logged it before.
  const others = Object.keys(base).length - 2;
  for (const [count, keeps] of [
    [70 - others, true],
    [71 - others, false],
  ] as const) {
    jest.mocked(phLogger.info).mockClear();
    const fields = await failedOpenGet(
      { ...filler(count), ...bridgeTimeoutContext },
      "",
      false,
    );
    expect(fields).toMatchObject({
      ...filler(count),
      capture_stage: "frame_bridge",
      capture_error_kind: "timeout",
      request_id: previewRequestId,
    });
    if (keeps) {
      expect(Object.keys(fields)).toHaveLength(72);
      expect(Object.entries(fields).slice(-2)).toEqual(bridgeTimeoutPair);
    } else {
      expect(Object.keys(fields)).toHaveLength(71);
      expect(bridgeTimeoutKeys(fields)).toEqual([]);
    }
  }
});

it.each<[string, Record<string, unknown>]>([
  ["another capture stage", { capture_stage: "stream_status" }],
  ["a command exit", { capture_error_kind: "command_exit" }],
  ["an unsupported phase", { capture_frame_bridge_sdk_phase_v1: "PRIVATE" }],
  [
    "an unsupported origin",
    { capture_frame_bridge_timeout_origin_v1: "PRIVATE" },
  ],
  ["a missing phase", { capture_frame_bridge_sdk_phase_v1: undefined }],
  ["a missing origin", { capture_frame_bridge_timeout_origin_v1: undefined }],
])(
  "omits the whole frame_bridge SDK timeout pair for %s",
  async (_case, overrides) => {
    const context = { ...bridgeTimeoutContext, ...overrides };
    const fields = await failedOpenGet(context, "", false);
    expect(bridgeTimeoutKeys(fields)).toEqual([]);
    expect(fields).toHaveProperty(
      "capture_error_kind",
      context.capture_error_kind,
    );
  },
);

it.each<[string, Record<string, unknown>, string, boolean]>([
  ["a WAIT-only negotiation", {}, "deferWait=1", true],
  ["no negotiation", {}, "", true],
  ["a nonfresh GET", {}, "deferOpen=1&deferWait=1", false],
  ["a successful OPEN", { capture_open_exit_code: 0 }, "deferOpen=1", true],
  ["an OPEN that exited 2", { capture_open_exit_code: 2 }, "deferOpen=1", true],
  ["a lt5m OPEN", { capture_open_age: "lt5m" }, "deferOpen=1", true],
  ["a lt5m wrapper", { capture_wrapper_age: "lt5m" }, "deferOpen=1", true],
  [
    "another session's OPEN",
    { capture_open_session_matches: false },
    "deferOpen=1",
    true,
  ],
  [
    "a latest OPEN wrapper",
    { capture_wrapper_action: "open" },
    "deferOpen=1",
    true,
  ],
  [
    "a changed wrapper incarnation",
    { capture_wrapper_process_visibility: "incarnation_changed" },
    "deferOpen=1",
    true,
  ],
  [
    "a connecting deadline",
    { capture_deadline_phase: "connecting" },
    "deferOpen=1",
    true,
  ],
  ["another exit", { capture_command_exit_code: 6 }, "deferOpen=1", true],
  [
    "the fresh screenshot",
    { capture_stage: "fresh_screenshot" },
    "deferOpen=1",
    true,
  ],
])(
  "omits the failed-OPEN queue state for %s, keeping the event otherwise unchanged",
  async (_case, override, query, fresh) => {
    const fields = await failedOpenGet(
      { ...failedOpenContext, ...override },
      query,
      fresh,
    );
    expect(fields).not.toHaveProperty("capture_failed_open_listener_queue_v1");
    expect(fields).toMatchObject({
      failure_stage: "capture_frame",
      capture_sdk_delivered_exit_progress_v1: "write_deadline",
      ...override,
    });
  },
);

// Only a fresh GET on the active Agent browser skips the frame bridge; it
// is display-only, and its deferrals still need their own valid negotiation.
it.each([
  ["agent", false, true, "deferWait=1", false],
  ["agent", true, false, "deferWait=1", false],
  ["agent", true, true, "", true],
  ["agent", true, true, "deferWait=1&deferWait=1", true],
  ["human", true, true, "deferWait=1", false],
  ["waiting", true, true, "deferWait=1", false],
  ["agent", false, true, "deferOpen=1", false],
  ["agent", true, false, "deferOpen=1", false],
  ["human", true, true, "deferOpen=1", false],
] as const)(
  "keeps undeferred capture for %s, active=%s, fresh=%s, query=%s (screenshot only: %s)",
  async (state, runActive, fresh, query, screenshotOnly) => {
    mockFailure = "";
    mockState = state;
    mockRunActive = runActive;
    const response = await preview(fresh, undefined, query);
    expect(response.status).toBe(200);
    expect(mockCapture.mock.calls[0].at(-1)).toEqual({
      recognizeClosed: true,
      observeStatusProgress: true,
      observeFreshStat: true,
      observeFrameBridgeSdkPhase: true,
      ...(screenshotOnly && { freshScreenshotOnly: true }),
    });
    expect(await response.json()).toMatchObject({ frame: { image: "fresh" } });
  },
);

it.each([
  ["auth", 401],
  ["identity", 409],
  ["missing", 404],
])(
  "does not capture a fresh screenshot after %s validation fails",
  async (failure, status) => {
    mockFailure = String(failure);
    mockState = "human";
    expect((await preview(true)).status).toBe(status);
    expect(mockCapture).not.toHaveBeenCalled();
    expect(phLogger.info).not.toHaveBeenCalled();
  },
);

it.each([
  ["lookup", "resolve_session", "disconnected"],
  ["connect", "connect_sandbox", "disconnected"],
  ["read-active", "read_active_session", "loading"],
  ["capture", "capture_frame", "disconnected"],
])(
  "records one bounded GET diagnostic for %s without changing the response",
  async (failure, stage, state) => {
    mockFailure = failure;
    const response = await preview(true);
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ state });
    expect(phLogger.info).toHaveBeenCalledTimes(1);
    expect(phLogger.info).toHaveBeenCalledWith(
      "agent_browser_preview_get_unavailable",
      expect.objectContaining({
        diagnostic_version: 1,
        failure_stage: stage,
        preview_state: state,
        browser_session_id: mockSessionId,
        fresh_requested: true,
        request_id: previewRequestId,
      }),
    );
    const fields = jest.mocked(phLogger.info).mock.calls[0][1];
    if (failure === "capture")
      expect(fields).toHaveProperty(
        "capture_negotiated_deferrals_v1",
        "neither",
      );
    else expect(fields).not.toHaveProperty("capture_negotiated_deferrals_v1");
    if (failure === "read-active")
      expect(fields).toMatchObject({
        active_session_read_diagnostic_version: 1,
        active_session_read_error_kind: "file_not_found",
        active_session_read_http_status: 404,
      });
    else
      expect(fields).not.toHaveProperty(
        "active_session_read_diagnostic_version",
      );
    if (failure === "lookup")
      expect(fields).not.toHaveProperty("trigger_run_id");
    else
      expect(fields).toMatchObject({
        trigger_run_id: `run_${"a".repeat(26)}`,
        run_active: true,
        handoff_state: "recovery",
      });
    expect(JSON.stringify(fields)).not.toContain("PRIVATE");
    expect(mockMutation).not.toHaveBeenCalled();
  },
);

it.each(["", "read-active"])(
  "attributes verification failure without replaying a successful capture (%s)",
  async (failure) => {
    mockFailure = failure;
    mockRunActive = false;
    jest
      .mocked(getActiveBrowserSessionName)
      .mockResolvedValueOnce("default")
      .mockRejectedValueOnce(
        failure === "read-active"
          ? new BrowserPreviewUnavailable("loading")
          : new Error("PRIVATE verification"),
      );
    const response = await preview(false);
    expect(response.status).toBe(503);
    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(phLogger.info).toHaveBeenCalledWith(
      "agent_browser_preview_get_unavailable",
      expect.objectContaining({
        failure_stage: "verify_active_session",
        preview_state: failure === "read-active" ? "loading" : "disconnected",
        run_active: false,
        ...(failure === "read-active" && {
          active_session_read_diagnostic_version: 1,
          active_session_read_error_kind: "file_not_found",
          active_session_read_http_status: 404,
        }),
      }),
    );
  },
);

describe("GET ETag 304, ifFrameHash, completion verification, and single-capture POST", () => {
  const bigImage = `data:image/jpeg;base64,${"A".repeat(120_000)}`;
  const fullFrame = {
    image: bigImage,
    width: 1280,
    height: 720,
    capturedAt: 1_700_000_000_000,
    browserSessionName: "default",
  };

  it("verifies active-session after capture and emits ETag + frameHash", async () => {
    mockFailure = "";
    mockState = "agent";
    mockCapture.mockResolvedValueOnce(fullFrame);

    const response = await preview(false);
    expect(response.status).toBe(200);
    expect(getActiveBrowserSessionName).toHaveBeenCalledTimes(2);
    expect(response.headers.get("etag")).toMatch(/^"[a-f0-9]{32}"$/);
    expect(response.headers.get("cache-control")).toBe("private, no-cache");
    const body = await response.json();
    expect(body).toMatchObject({
      state: "agent",
      frame: fullFrame,
      frameHash: expect.stringMatching(/^[a-f0-9]{64}$/),
      now: expect.any(Number),
    });
  });

  it("returns 409 stale instead of 200/304 if active-session switches during capture", async () => {
    mockFailure = "";
    mockState = "agent";
    mockCapture.mockResolvedValueOnce(fullFrame);
    const first = await preview(false);
    const etag = first.headers.get("etag")!;
    const firstBody = await first.json();

    mockCapture.mockResolvedValueOnce(fullFrame);
    jest
      .mocked(getActiveBrowserSessionName)
      .mockResolvedValueOnce("default")
      .mockResolvedValueOnce("another-browser");
    const stale = await preview(
      false,
      previewRequestId,
      `ifFrameHash=${firstBody.frameHash}`,
      { "if-none-match": etag },
    );
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ state: "stale" });
  });

  it("returns 304 Not Modified on matching If-None-Match (strong or weak) with 0 body bytes", async () => {
    mockFailure = "";
    mockState = "agent";
    mockCapture.mockResolvedValueOnce(fullFrame);

    const first = await preview(false);
    const etag = first.headers.get("etag")!;
    expect(etag).toBeTruthy();

    for (const headerValue of [etag, `W/${etag}`, `"other", ${etag}`]) {
      mockCapture.mockResolvedValueOnce(fullFrame);
      const cached = await preview(false, previewRequestId, "", {
        "if-none-match": headerValue,
      });
      expect(cached.status).toBe(304);
      expect(cached.headers.get("etag")).toBe(etag);
      expect(cached.headers.get("cache-control")).toBe("private, no-cache");
      expect(await cached.text()).toBe("");
    }
  });

  it("omits base64 image payload (>95% byte cut) when ?ifFrameHash matches, even if state changed", async () => {
    mockFailure = "";
    mockState = "agent";
    mockCapture.mockResolvedValueOnce(fullFrame);

    const first = await preview(false);
    const etag = first.headers.get("etag")!;
    const firstBody = await first.json();
    const fullBytes = Buffer.byteLength(JSON.stringify(firstBody));

    // State changes from agent -> waiting while pixels stay identical:
    // ETag no longer matches (no 304), but ifFrameHash matches -> frameUnchanged: true without image!
    mockState = "waiting";
    mockCapture.mockResolvedValueOnce(fullFrame);
    const second = await preview(
      false,
      previewRequestId,
      `ifFrameHash=${firstBody.frameHash}`,
      { "if-none-match": etag },
    );
    expect(second.status).toBe(200);
    expect(second.headers.get("etag")).not.toBe(etag);
    const secondBody = await second.json();
    expect(secondBody).toEqual({
      state: "waiting",
      frame: {
        width: 1280,
        height: 720,
        capturedAt: 1_700_000_000_000,
        browserSessionName: "default",
      },
      frameHash: firstBody.frameHash,
      frameUnchanged: true,
      now: expect.any(Number),
    });
    expect(secondBody.frame).not.toHaveProperty("image");

    const unchangedBytes = Buffer.byteLength(JSON.stringify(secondBody));
    expect(unchangedBytes).toBeLessThan(fullBytes * 0.05);

    // Mismatched or invalid ifFrameHash still returns the full frame
    mockCapture.mockResolvedValueOnce(fullFrame);
    const mismatch = await preview(
      false,
      previewRequestId,
      `ifFrameHash=${"0".repeat(64)}`,
    );
    expect(mismatch.status).toBe(200);
    expect(await mismatch.json()).toMatchObject({
      frame: fullFrame,
      frameHash: firstBody.frameHash,
    });
  });

  it("passes freshScreenshotOnly: true in POST take and resume for single frame capture", async () => {
    mockFailure = "";
    mockState = "waiting";
    mockCapture.mockResolvedValueOnce({ ...fullFrame, capturedAt: Date.now() });

    expect((await take()).status).toBe(200);
    expect(mockCapture).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      "default",
      true,
      1234,
      expect.any(Function),
      { freshScreenshotOnly: true },
    );

    mockState = "recovery";
    mockCapture.mockResolvedValueOnce({ ...fullFrame, capturedAt: Date.now() });
    expect((await exitTakeover()).status).toBe(200);
    expect(mockCapture).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.anything(),
      "default",
      true,
      undefined,
      expect.any(Function),
      { freshScreenshotOnly: true },
    );
  });
});

it("does not add a failure diagnostic to an already closed browser", async () => {
  mockCapture.mockRejectedValueOnce(new BrowserPreviewUnavailable("closed"));
  expect((await preview(false)).status).toBe(410);
  expect(phLogger.info).not.toHaveBeenCalled();
});

it.each([
  ["PRIVATE_BUILD", "unknown"],
  ["A".repeat(40), "a".repeat(40)],
])("bounds correlation fields for build %s", async (build, expectedBuild) => {
  const prior = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
  process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = build;
  try {
    expect(
      (await preview(true, "PRIVATE_HEADER?token=PRIVATE_TOKEN")).status,
    ).toBe(503);
    const fields = jest.mocked(phLogger.info).mock.calls[0][1];
    expect(fields).not.toHaveProperty("request_id");
    expect(fields).toMatchObject({ web_build_commit: expectedBuild });
    expect(JSON.stringify(fields)).not.toContain("PRIVATE");
  } finally {
    if (prior === undefined)
      delete process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
    else process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = prior;
  }
});

it("keeps a successful frame when optional diagnostics are unavailable", async () => {
  mockFailure = "";
  expect((await preview(false)).status).toBe(200);
  expect(phLogger.info).not.toHaveBeenCalled();
});

it("contains asynchronous diagnostic delivery failure after the response", async () => {
  const response = await preview(false);
  expect(response.status).toBe(503);
  const callback = jest.mocked(after).mock.calls[0][0];
  expect(typeof callback).toBe("function");
  jest
    .mocked(phLogger.flush)
    .mockRejectedValueOnce(new Error("PRIVATE transport"));
  if (typeof callback === "function")
    await expect(callback()).resolves.toBeUndefined();
});

it("preserves a capture failure response when logging throws", async () => {
  jest.mocked(phLogger.info).mockImplementationOnce(() => {
    throw new Error("PRIVATE logging failure");
  });
  const result = await preview(false);
  expect(result.status).toBe(503);
  expect(await result.json()).toEqual({ state: "disconnected" });
});

it("adds capture suboperation context to the single existing GET failure event", async () => {
  mockCapture.mockImplementationOnce(async (...args: unknown[]) => {
    const observe = args[5] as (context: unknown) => void;
    observe({
      capture_stage: "frame_bridge",
      capture_error_kind: "command_exit",
      capture_command_exit_code: 6,
      capture_open_receipt_version: 1,
      capture_open_receipt_status: "recorded",
      capture_open_phase: "completed",
      capture_open_exit_code: 0,
      capture_open_session_matches: true,
      capture_open_age: "older",
      capture_open_idle_env_version: 1,
      capture_open_idle_env: "15m",
    });
    throw new Error("PRIVATE frame stream");
  });
  const result = await preview(false);
  expect(result.status).toBe(503);
  expect(await result.json()).toEqual({ state: "disconnected" });
  expect(phLogger.info).toHaveBeenCalledTimes(1);
  expect(phLogger.info).toHaveBeenCalledWith(
    "agent_browser_preview_get_unavailable",
    expect.objectContaining({
      failure_stage: "capture_frame",
      capture_stage: "frame_bridge",
      capture_error_kind: "command_exit",
      capture_command_exit_code: 6,
      capture_open_receipt_version: 1,
      capture_open_receipt_status: "recorded",
      capture_open_phase: "completed",
      capture_open_exit_code: 0,
      capture_open_session_matches: true,
      capture_open_age: "older",
      capture_open_idle_env_version: 1,
      capture_open_idle_env: "15m",
    }),
  );
  expect(JSON.stringify(jest.mocked(phLogger.info).mock.calls)).not.toContain(
    "PRIVATE",
  );
});

const reportedPreviewQuery = (mask = "65", reader = "B".repeat(40)) =>
  new URLSearchParams({
    preview_diag_v: "1",
    preview_activation: mask,
    preview_reader: reader,
  }).toString();

it.each(["lookup", "connect", "read-active", "capture"])(
  "adds only the atomic untrusted client context to the existing %s diagnostic",
  async (failure) => {
    mockFailure = failure;
    const original = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
    process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = "a".repeat(40);
    try {
      const response = await preview(true, undefined, reportedPreviewQuery());
      expect(response.status).toBe(503);
      expect(phLogger.info).toHaveBeenCalledTimes(1);
      const fields = jest.mocked(phLogger.info).mock.calls[0][1];
      expect(fields).toMatchObject({
        preview_client_context: JSON.stringify([1, 65, "b".repeat(40)]),
        web_build_commit: "a".repeat(40),
        request_id: "iad1::qa123-1794060000000-abcdef123456",
        fresh_requested: true,
      });
      expect(mockMutation).not.toHaveBeenCalled();
      expect(JSON.stringify(fields)).not.toContain("PRIVATE");
    } finally {
      if (original === undefined)
        delete process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
      else process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = original;
    }
  },
);

it.each([
  "",
  "preview_diag_v=1",
  `${reportedPreviewQuery()}&preview_diag_v=1`,
  `${reportedPreviewQuery()}&preview_activation=65`,
  `${reportedPreviewQuery()}&preview_reader=${"b".repeat(40)}`,
  reportedPreviewQuery("065"),
  reportedPreviewQuery("24"),
  reportedPreviewQuery("256"),
  reportedPreviewQuery("65", "PRIVATE_TOKEN"),
  reportedPreviewQuery().replace("preview_diag_v=1", "preview_diag_v=2"),
])(
  "preserves the baseline503 and omits an invalid or legacy diagnostic group (%s)",
  async (query) => {
    const response = await preview(
      false,
      undefined,
      `${query}&unrelated=PRIVATE_COMMAND_URL_NOTE_COOKIE`,
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ state: "disconnected" });
    expect(phLogger.info).toHaveBeenCalledTimes(1);
    const fields = jest.mocked(phLogger.info).mock.calls[0][1];
    expect(fields).not.toHaveProperty("preview_client_context");
    expect(fields).toMatchObject({
      failure_stage: "capture_frame",
      browser_session_id: mockSessionId,
      trigger_run_id: `run_${"a".repeat(26)}`,
      fresh_requested: false,
    });
    expect(JSON.stringify(fields)).not.toContain("PRIVATE");
    expect(mockMutation).not.toHaveBeenCalled();
  },
);

it.each([
  ["", 200],
  ["auth", 401],
  ["missing", 404],
  ["identity", 409],
])(
  "keeps status%s/%s and zero unavailable events with spoofed reported metadata",
  async (failure, status) => {
    mockFailure = String(failure);
    mockState = "human";
    expect(
      (await preview(true, undefined, reportedPreviewQuery("0", "unknown")))
        .status,
    ).toBe(status);
    expect(phLogger.info).not.toHaveBeenCalled();
    expect(mockMutation).not.toHaveBeenCalled();
  },
);

it("keeps a closed410 outcome and no diagnostic even with a valid reported context", async () => {
  mockCapture.mockRejectedValueOnce(new BrowserPreviewUnavailable("closed"));
  expect((await preview(false, undefined, reportedPreviewQuery())).status).toBe(
    410,
  );
  expect(phLogger.info).not.toHaveBeenCalled();
});

it("omits the entire optional context at exhausted diagnostic headroom without displacing baseline fields", async () => {
  mockCapture.mockImplementationOnce(async (...args: unknown[]) => {
    const observe = args[5] as (context: unknown) => void;
    observe(
      Object.fromEntries(
        Array.from({ length: 71 }, (_, i) => [`capture_fixture_${i}`, i]),
      ),
    );
    throw new Error("PRIVATE capture fixture");
  });
  const response = await preview(false, undefined, reportedPreviewQuery());
  expect(response.status).toBe(503);
  expect(phLogger.info).toHaveBeenCalledTimes(1);
  const fields = jest.mocked(phLogger.info).mock.calls[0][1];
  expect(fields).not.toHaveProperty("preview_client_context");
  expect(fields).toMatchObject({
    request_id: "iad1::qa123-1794060000000-abcdef123456",
    trigger_run_id: `run_${"a".repeat(26)}`,
  });
  expect(fields).toHaveProperty("web_build_commit");
  expect(JSON.stringify(fields)).not.toContain("PRIVATE");
});

const take = () =>
  post(
    {
      url: "https://preview.example/api/agent/browser/test",
      headers: new Headers({
        origin: "https://preview.example",
        "content-type": "application/json",
      }),
      body: jsonBody({ action: "take", browserSessionName: "default" }),
    } as NextRequest,
    { params: Promise.resolve({ sessionId: mockSessionId }) },
  );

it("records the bounded pause result and aborts the same TAKE", async () => {
  mockState = "agent";
  mockPause.mockRejectedValueOnce(new Error("PRIVATE pause failure"));
  const result = await take();
  expect(result.status).toBe(503);
  expect(await result.json()).toEqual({ state: "disconnected" });
  expect(mockMutation.mock.calls.map(([name]) => name)).toEqual([
    "beginTakeoverForBackend",
    "abortTakeoverForBackend",
  ]);
  expect(mockPause).toHaveBeenCalledTimes(1);
  expect(mockStopRelay).not.toHaveBeenCalled();
  expect(phLogger.info).toHaveBeenCalledTimes(1);
  expect(phLogger.info).toHaveBeenCalledWith(
    "agent_browser_preview_post_unavailable",
    expect.objectContaining({
      action: "take",
      failure_stage: "pause_browser",
      pause_diagnostic_version: 1,
      pause_error_kind: "gate_busy",
      pause_command_exit_code: 1,
    }),
  );
  expect(JSON.stringify(jest.mocked(phLogger.info).mock.calls)).not.toContain(
    "PRIVATE",
  );
});

const heartbeat = () =>
  post(
    {
      url: "https://preview.example/api/agent/browser/test",
      headers: new Headers({
        origin: "https://preview.example",
        "content-type": "application/json",
      }),
      body: jsonBody({ action: "heartbeat", grant: "g".repeat(32) }),
    } as NextRequest,
    { params: Promise.resolve({ sessionId: mockSessionId }) },
  );

it("reports only the remaining confirmed relay lease after renewal", async () => {
  const result = await heartbeat();
  expect(result.status).toBe(200);
  const data = await result.json();
  expect(data.state).toBe("human");
  expect(data.leaseValidForMs).toBeGreaterThan(0);
  expect(data.leaseValidForMs).toBeLessThanOrEqual(25_000);
  expect(Number.isFinite(data.processingDurationMs)).toBe(true);
  expect(data.processingDurationMs).toBeGreaterThanOrEqual(0);
  expect(mockRenewRelay).toHaveBeenCalledTimes(1);
});

it("does not renew a rejected grant", async () => {
  mockMutation.mockResolvedValueOnce(false);
  const result = await heartbeat();
  expect(result.status).toBe(409);
  expect(mockRenewRelay).not.toHaveBeenCalled();
});

it.each([
  ["auth", 401],
  ["lookup", 503],
])("distinguishes %s failure from lease expiry", async (failure, status) => {
  mockFailure = String(failure);
  const result = await heartbeat();
  expect(result.status).toBe(status);
  expect(mockRenewRelay).not.toHaveBeenCalled();
  expect(mockMutation).not.toHaveBeenCalled();
});

it.each(["identity", "capture", "claim"])(
  "keeps recovery paused after a %s failure",
  async (failure) => {
    mockFailure = failure;
    const response = await take();
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(mockPaused).toBe(true);
    expect(mockState).toBe("recovery");
    expect(mockPause.mock.calls.some(([, , paused]) => !paused)).toBe(false);
  },
);

it("restores an originally running Agent after a failed initial takeover", async () => {
  mockState = "agent";
  mockPaused = false;
  await take();
  expect(mockPaused).toBe(false);
  expect(mockState).toBe("agent");
});

it("shows a limited task's browser but refuses control without pausing the Agent", async () => {
  mockState = "agent";
  mockPaused = false;
  mockFailure = "none";
  mockPrivateSandbox = true;
  try {
    const watched = await preview(false);
    expect(watched.status).toBe(200);
    const body = await watched.json();
    expect(body).toMatchObject({ controlBlocked: true });
    expect(JSON.stringify(body)).not.toContain("PRIVATE");

    expect((await take()).status).toBe(503);
    expect(mockPause).not.toHaveBeenCalled();
    expect(mockStartRelay).not.toHaveBeenCalled();
    expect(mockState).toBe("agent");
  } finally {
    mockPrivateSandbox = false;
  }
});

it("admits takeover from the dedicated waiting state", async () => {
  mockState = "waiting";
  mockPaused = false;
  mockFailure = "none";
  expect((await take()).status).toBe(200);
  expect(mockPaused).toBe(true);
  expect(mockMutation.mock.calls.map(([name]) => name)).toEqual([
    "beginTakeoverForBackend",
    "finishTakeoverForBackend",
  ]);
  expect(mockStopRelay.mock.invocationCallOrder[0]).toBeLessThan(
    mockStartRelay.mock.invocationCallOrder[0],
  );
  expect(mockSendInput.mock.calls[0][3]).toEqual([
    {
      type: "input_mouse",
      eventType: "mouseReleased",
      x: 0,
      y: 0,
      button: "left",
    },
  ]);
  expect(mockSendInput.mock.invocationCallOrder[0]).toBeLessThan(
    mockCapture.mock.invocationCallOrder[0],
  );
});

it("keeps recovery when rollback cannot reopen the gate", async () => {
  mockState = "agent";
  mockPaused = false;
  mockFailure = "unpause";
  await take();
  expect(mockPaused).toBe(true);
  expect(mockState).toBe("recovery");
});

it("sends a validated input burst through one lease and rejects invalid bursts before input", async () => {
  mockState = "human";
  mockFailure = "none";
  const send = (inputs: unknown[]) =>
    post(
      {
        url: "https://preview.example/api/agent/browser/test",
        headers: new Headers({
          origin: "https://preview.example",
          "content-type": "application/json",
        }),
        body: jsonBody({ action: "input", grant: "g".repeat(43), inputs }),
      } as NextRequest,
      { params: Promise.resolve({ sessionId: mockSessionId }) },
    );
  const result = await send([
    { kind: "text", text: "A.b@C-d!" },
    { kind: "key", key: "Enter", code: "Enter" },
  ]);
  expect(result.status).toBe(200);
  expect(mockSendInput).toHaveBeenCalledTimes(1);
  expect(mockMutation.mock.calls.map(([name]) => name)).toEqual([
    "beginInputForBackend",
    "finishInputForBackend",
  ]);
  const rejected = await send([
    { kind: "text", text: "valid" },
    { kind: "cdp", method: "Network.getAllCookies" },
  ]);
  expect(rejected.status).toBe(400);
  expect(mockSendInput).toHaveBeenCalledTimes(1);
});

const exitTakeover = (note: unknown = "") =>
  post(
    {
      url: "https://preview.example/api/agent/browser/test",
      headers: new Headers({
        origin: "https://preview.example",
        "content-type": "application/json",
      }),
      body: jsonBody({
        action: "resume",
        requestId: "11111111-1111-4111-8111-111111111111",
        browserSessionName: "default",
        note,
      }),
    } as NextRequest,
    { params: Promise.resolve({ sessionId: mockSessionId }) },
  );

const saveLogin = {
  name: "Staging admin",
  accountRole: "admin",
  origins: ["https://staging.example.test"],
  checkPath: "/account",
  identityMarker: "admin@example.test",
  scope: "personal",
};
const exitAndSave = (save: unknown = saveLogin) =>
  post(
    {
      url: "https://preview.example/api/agent/browser/test",
      headers: new Headers({
        origin: "https://preview.example",
        "content-type": "application/json",
      }),
      body: jsonBody({
        action: "resume",
        requestId: "11111111-1111-4111-8111-111111111111",
        browserSessionName: "default",
        grant: "g".repeat(32),
        note: "",
        saveLogin: save,
      }),
    } as NextRequest,
    { params: Promise.resolve({ sessionId: mockSessionId }) },
  );
const mutationNames = () => mockMutation.mock.calls.map(([name]) => name);

it("records the save request with the live grant before the Agent resumes", async () => {
  mockState = "human";
  mockFailure = "none";
  const result = await exitAndSave();
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ loginSave: "requested" });
  expect(mockRequestLoginSave).toHaveBeenCalledWith({
    serviceKey: "test-only-service-key",
    userId: "owner",
    sessionId: mockSessionId,
    grant: "g".repeat(32),
    ...saveLogin,
  });
  expect(mutationNames().indexOf("requestLoginSaveForBackend")).toBeLessThan(
    mutationNames().indexOf("beginResumeForBackend"),
  );
});

it("creates no save request when saved logins are off for the user", async () => {
  mockState = "human";
  mockFailure = "none";
  mockSavedLoginsEnabled = false;
  const result = await exitAndSave();
  expect(result.status).toBe(403);
  expect(await result.json()).toMatchObject({ saveLoginRejected: true });
  expect(mockRequestLoginSave).not.toHaveBeenCalled();
  expect(mutationNames()).not.toContain("beginResumeForBackend");
  expect(mockPause).not.toHaveBeenCalled();
});

it("rejects a malformed save before touching the handoff", async () => {
  mockState = "human";
  mockFailure = "none";
  for (const save of [
    "Staging admin",
    { ...saveLogin, origins: "https://staging.example.test" },
    { ...saveLogin, scope: "team" },
    { ...saveLogin, checkPath: 7 },
  ]) {
    expect((await exitAndSave(save)).status).toBe(400);
  }
  expect(mockMutation).not.toHaveBeenCalled();
});

it("returns the backend's validation message without resuming", async () => {
  mockState = "human";
  mockFailure = "none";
  const { ConvexError } = jest.requireActual("convex/values");
  mockRequestLoginSave.mockRejectedValueOnce(
    new ConvexError({
      code: "VALIDATION_ERROR",
      message: "This chat is not in a project",
    }),
  );
  const result = await exitAndSave({ ...saveLogin, scope: "project" });
  expect(result.status).toBe(400);
  expect(await result.json()).toEqual({
    error: "This chat is not in a project",
    saveLoginRejected: true,
  });
  expect(mutationNames()).not.toContain("beginResumeForBackend");
});

it("treats a lost grant as a stale exit and keeps control with the user", async () => {
  mockState = "human";
  mockFailure = "none";
  mockRequestLoginSave.mockResolvedValueOnce("unavailable");
  const result = await exitAndSave();
  expect(result.status).toBe(409);
  expect(await result.json()).toEqual({ state: "stale" });
  expect(mutationNames()).not.toContain("beginResumeForBackend");
});

it("refuses a save when the run started before saved logins were on", async () => {
  mockState = "human";
  mockFailure = "none";
  mockRequestLoginSave.mockResolvedValueOnce("not_taken");
  const result = await exitAndSave();
  expect(result.status).toBe(409);
  expect(await result.json()).toEqual({
    error: "This Agent run cannot save logins. Save it during a new run.",
    saveLoginRejected: true,
  });
  expect(mutationNames()).not.toContain("beginResumeForBackend");
  expect(mockPause).not.toHaveBeenCalled();
});

it("keeps an earlier attempt's save request when the exit is retried", async () => {
  mockState = "recovery";
  mockFailure = "none";
  mockLoginSavePending = true;
  const result = await exitAndSave();
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({ loginSave: "pending" });
  expect(mockRequestLoginSave).not.toHaveBeenCalled();
});

it("saves the note but reports the login as unsaved once the run has ended", async () => {
  mockRunActive = false;
  mockFailure = "none";
  const result = await exitAndSave();
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({
    restart: true,
    loginSave: "unavailable",
  });
  expect(mutationNames()).toEqual(["saveExitNoteForBackend"]);
});

it("releases a disconnected fallback pointer before the resume snapshot", async () => {
  mockFailure = "none";
  expect((await exitTakeover()).status).toBe(200);
  expect(mockSendInput.mock.calls[0][3]).toEqual([
    {
      type: "input_mouse",
      eventType: "mouseReleased",
      x: 0,
      y: 0,
      button: "left",
    },
  ]);
  expect(mockStopRelay.mock.invocationCallOrder[0]).toBeLessThan(
    mockSendInput.mock.invocationCallOrder[0],
  );
  expect(mockSendInput.mock.invocationCallOrder[0]).toBeLessThan(
    mockCapture.mock.invocationCallOrder[0],
  );
});

it("keeps the Agent paused if pointer release fails during resume", async () => {
  mockFailure = "pointer-release";
  expect((await exitTakeover()).status).toBe(503);
  expect(mockPaused).toBe(true);
  expect(mockCapture).not.toHaveBeenCalled();
  expect(mockPause).not.toHaveBeenCalled();
  expect(
    mockMutation.mock.calls.some(([name]) => name === "saveExitNoteForBackend"),
  ).toBe(false);
});

it("saves even a blank note before unpausing and preserves the gate on save failure", async () => {
  mockFailure = "none";
  const result = await exitTakeover();
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({
    restart: false,
    continuation: { id: "saved-note" },
  });
  const savedCall = mockMutation.mock.calls.findIndex(
    ([name]) => name === "saveExitNoteForBackend",
  );
  expect(mockMutation.mock.invocationCallOrder[savedCall]).toBeLessThan(
    mockPause.mock.invocationCallOrder[0],
  );
  jest.clearAllMocks();
  mockPaused = true;
  mockFailure = "save";
  expect((await exitTakeover("I signed in")).status).toBe(503);
  expect(mockPause).not.toHaveBeenCalled();
  expect(mockPaused).toBe(true);
});

it("returns a persisted continuation after the run ends without touching its old browser", async () => {
  mockRunActive = false;
  mockState = "closed";
  const result = await exitTakeover("Selected the XSS lab");
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({
    restart: true,
    continuation: { id: "saved-note" },
  });
  expect(mockPause).not.toHaveBeenCalled();
  expect(mockMutation.mock.calls.map(([name]) => name)).toEqual([
    "saveExitNoteForBackend",
  ]);
});

it.each([null, 42, { text: "hello" }, "A".repeat(4001)])(
  "rejects malformed or oversized notes before saving or releasing control (%#)",
  async (note) => {
    mockFailure = "none";
    expect((await exitTakeover(note)).status).toBe(400);
    expect(mockMutation).not.toHaveBeenCalled();
    expect(mockPause).not.toHaveBeenCalled();
  },
);

it("allows retry after an active run finished resuming without unpausing twice", async () => {
  mockFailure = "none";
  mockState = "agent";
  const result = await exitTakeover("A.b@C-d! 日本語 😀");
  expect(result.status).toBe(200);
  expect(await result.json()).toMatchObject({
    restart: false,
    continuation: { id: "saved-note" },
  });
  expect(mockMutation.mock.calls.map(([name]) => name)).toEqual([
    "saveExitNoteForBackend",
  ]);
  expect(mockPause).not.toHaveBeenCalled();
});

it("drains the relay before unpausing and stays paused if shutdown is unconfirmed", async () => {
  mockFailure = "none";
  expect((await exitTakeover()).status).toBe(200);
  expect(mockStopRelay.mock.invocationCallOrder[0]).toBeLessThan(
    mockPause.mock.invocationCallOrder[0],
  );
  jest.clearAllMocks();
  mockPaused = true;
  mockFailure = "relay-stop";
  expect((await exitTakeover()).status).toBe(503);
  expect(mockPause).not.toHaveBeenCalled();
  expect(mockPaused).toBe(true);
});

it.each(["agent", "recovery"])(
  "rolls back a failed relay start without committing takeover from %s",
  async (state) => {
    mockState = state;
    mockPaused = state === "recovery";
    mockFailure = "relay-start";
    expect((await take()).status).toBe(503);
    expect(mockMutation.mock.calls.map(([name]) => name)).not.toContain(
      "finishTakeoverForBackend",
    );
    expect(mockStopRelay).toHaveBeenCalled();
    expect(mockState).toBe(state);
    expect(mockPaused).toBe(state === "recovery");
  },
);

it("starts the relay while fresh capture is pending, but withholds control until both are ready", async () => {
  mockFailure = "none";
  let finish!: (frame: { image: string }) => void;
  mockCapture.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = take();
  // Flush asynchronous admission and sandbox setup, without waiting on capture.
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(mockStartRelay).toHaveBeenCalled();
  expect(
    mockMutation.mock.calls.some(
      ([name]) => name === "finishTakeoverForBackend",
    ),
  ).toBe(false);
  finish({ image: "fresh" });
  expect((await pending).status).toBe(200);
});

it("drains late relay startup before rollback after capture fails", async () => {
  mockState = "agent";
  mockPaused = false;
  let finish!: (url: string) => void;
  mockStartRelay.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  const pending = take();
  for (let i = 0; i < 20; i++) await Promise.resolve();
  expect(mockStartRelay).toHaveBeenCalled();
  // Old grants were drained before this startup; rollback of the new relay
  // must still wait for its outstanding startup to settle.
  expect(mockStopRelay).toHaveBeenCalledTimes(1);
  expect(mockStopRelay.mock.invocationCallOrder[0]).toBeLessThan(
    mockStartRelay.mock.invocationCallOrder[0],
  );
  expect(mockPaused).toBe(true);
  finish("https://relay.example");
  expect((await pending).status).toBe(503);
  expect(mockStopRelay).toHaveBeenCalledTimes(2);
  expect(mockPaused).toBe(false);
});

const resize = (width: unknown, height: unknown) =>
  post(
    {
      url: "https://preview.example/api/agent/browser/test",
      headers: new Headers({
        origin: "https://preview.example",
        "content-type": "application/json",
      }),
      body: jsonBody({
        action: "viewport",
        grant: "g".repeat(43),
        width,
        height,
      }),
    } as NextRequest,
    { params: Promise.resolve({ sessionId: mockSessionId }) },
  );

it("resizes the granted browser under the existing input lease", async () => {
  mockFailure = "";
  const result = await resize(390, 844);
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual({ frame: { image: "resized" } });
  expect(mockMutation).toHaveBeenCalledWith(
    "beginInputForBackend",
    expect.objectContaining({ grant: "g".repeat(43) }),
  );
  expect(mockResize).toHaveBeenCalledWith(
    {},
    expect.anything(),
    "default",
    390,
    844,
    expect.any(Function),
  );
  expect(phLogger.info).not.toHaveBeenCalled();
  expect(mockMutation).toHaveBeenCalledWith(
    "finishInputForBackend",
    expect.anything(),
  );
});
it.each(["resize_command", "capture_frame"] as const)(
  "reports a viewport 503 from %s and releases the input lease",
  async (phase) => {
    mockFailure = "";
    const diagnostic = {
      viewport_diagnostic_version: 1,
      viewport_failure_phase: phase,
      viewport_error_kind: "command_exit",
      viewport_command_exit_code: phase === "resize_command" ? 3 : 6,
      ...(phase === "resize_command" && {
        viewport_deadline_phase: "awaiting_response",
      }),
    };
    mockResize.mockImplementationOnce(async (...args) => {
      const observe = args[5];
      if (typeof observe === "function") observe(diagnostic);
      throw new Error("PRIVATE_VIEWPORT_ERROR");
    });

    const result = await resize(390, 844);
    expect(result.status).toBe(503);
    expect(await result.json()).toEqual({ state: "disconnected" });
    expect(phLogger.info).toHaveBeenCalledTimes(1);
    expect(phLogger.info).toHaveBeenCalledWith(
      "agent_browser_preview_post_unavailable",
      expect.objectContaining({
        action: "viewport",
        failure_stage: "resize_viewport",
        ...diagnostic,
      }),
    );
    if (phase === "capture_frame")
      expect(jest.mocked(phLogger.info).mock.calls[0][1]).not.toHaveProperty(
        "viewport_deadline_phase",
      );
    expect(JSON.stringify(jest.mocked(phLogger.info).mock.calls)).not.toContain(
      "PRIVATE_VIEWPORT_ERROR",
    );
    expect(mockResize).toHaveBeenCalledTimes(1);
    expect(mockMutation).toHaveBeenCalledWith(
      "finishInputForBackend",
      expect.anything(),
    );
  },
);
it.each([
  [239, 844],
  [390, 2561],
  ["390", 844],
  [390.5, 844],
])(
  "rejects invalid viewport %s x %s before touching the sandbox",
  async (width, height) => {
    expect((await resize(width, height)).status).toBe(400);
    expect(mockResize).not.toHaveBeenCalled();
  },
);
it("refuses resize when the grant is no longer current", async () => {
  mockMutation.mockResolvedValueOnce(false);
  expect((await resize(390, 844)).status).toBe(409);
  expect(mockResize).not.toHaveBeenCalled();
});
it("refuses resize after browser session selection changes", async () => {
  mockFailure = "identity";
  expect((await resize(390, 844)).status).toBe(409);
  expect(mockResize).not.toHaveBeenCalled();
  expect(mockMutation).toHaveBeenCalledWith(
    "finishInputForBackend",
    expect.anything(),
  );
});

it.each([undefined, "1"])(
  "rejects oversized streamed bodies despite Content-Length=%s",
  async (length) => {
    const cancel = jest.fn();
    const headers = new Headers({
      origin: "https://preview.example",
      "content-type": "application/json",
    });
    if (length) headers.set("content-length", length);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"note":"'));
        controller.enqueue(new TextEncoder().encode("é".repeat(5000)));
      },
      cancel,
    });
    const response = await post(
      {
        url: "https://preview.example/api/agent/browser/test",
        headers,
        body,
      } as NextRequest,
      { params: Promise.resolve({ sessionId: mockSessionId }) },
    );
    expect(response.status).toBe(413);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(mockMutation).not.toHaveBeenCalled();
  },
);

const diagnosticPost = (body: Record<string, unknown>, diagnosticQuery = "") =>
  post(
    {
      url: `https://preview.example/api/agent/browser/test?${diagnosticQuery}`,
      headers: new Headers({
        origin: "https://preview.example",
        "content-type": "application/json",
        "x-vercel-id": "iad1::qa123-1794060000000-abcdef123456",
      }),
      body: jsonBody(body),
    } as NextRequest,
    { params: Promise.resolve({ sessionId: mockSessionId }) },
  );

it("ignores client GET context on POST and preserves its existing failure diagnostic", async () => {
  const response = await diagnosticPost(
    { action: "take", browserSessionName: "default" },
    reportedPreviewQuery(),
  );
  expect(response.status).toBe(503);
  expect(phLogger.info).toHaveBeenCalledTimes(1);
  expect(phLogger.info).toHaveBeenCalledWith(
    "agent_browser_preview_post_unavailable",
    expect.objectContaining({ action: "take", failure_stage: "capture_frame" }),
  );
  expect(jest.mocked(phLogger.info).mock.calls[0][1]).not.toHaveProperty(
    "preview_client_context",
  );
  expect(mockMutation).toHaveBeenCalledWith(
    "abortTakeoverForBackend",
    expect.any(Object),
  );
});

it.each(["take", "resume"])(
  "preserves %s rollback and attaches the existing capture helper's finite failure context",
  async (action) => {
    const context = {
      capture_stage: "stream_status",
      capture_error_kind: "command_exit",
      capture_command_exit_code: 3,
      capture_deadline_diagnostic_version: 1,
      capture_deadline_phase: "awaiting_response",
    };
    mockCapture.mockImplementationOnce(async (...args) => {
      const observe = args[5];
      if (typeof observe === "function") observe(context);
      throw new Error("PRIVATE capture output and frame");
    });
    const response = await diagnosticPost({
      action,
      browserSessionName: "default",
      grant: "PRIVATE_GRANT".repeat(3),
      note: "PRIVATE_NOTE",
      requestId: "11111111-1111-4111-8111-111111111111",
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ state: "disconnected" });
    expect(mockMutation).toHaveBeenCalledWith(
      action === "take" ? "abortTakeoverForBackend" : "abortResumeForBackend",
      expect.any(Object),
    );
    expect(phLogger.info).toHaveBeenCalledTimes(1);
    expect(phLogger.info).toHaveBeenCalledWith(
      "agent_browser_preview_post_unavailable",
      expect.objectContaining({
        action,
        failure_stage: "capture_frame",
        post_capture_diagnostic_version: 1,
        post_capture_context_status: "recorded",
        ...context,
      }),
    );
    expect(JSON.stringify(jest.mocked(phLogger.info).mock.calls)).not.toMatch(
      /PRIVATE|default/,
    );
  },
);

it("distinguishes the resume frame-age guard from a capture helper failure", async () => {
  mockFailure = "";
  mockCapture.mockImplementationOnce(async () => ({
    image: "PRIVATE_FRAME",
    capturedAt: Date.now() - 16_000,
  }));
  const response = await diagnosticPost({
    action: "resume",
    browserSessionName: "default",
    requestId: "11111111-1111-4111-8111-111111111111",
  });
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ state: "disconnected" });
  expect(phLogger.info).toHaveBeenCalledWith(
    "agent_browser_preview_post_unavailable",
    expect.objectContaining({
      failure_stage: "capture_frame",
      post_capture_diagnostic_version: 1,
      post_capture_context_status: "frame_age_guard",
    }),
  );
  const fields = jest.mocked(phLogger.info).mock.calls[0][1];
  expect(fields).not.toHaveProperty("capture_stage");
  expect(JSON.stringify(fields)).not.toContain("PRIVATE");
});

it.each([
  ["take", "lookup", "resolve_session", "disconnected"],
  ["take", "connect", "connect_sandbox", "disconnected"],
  ["take", "read-active", "read_active_session", "loading"],
  ["take", "capture", "capture_frame", "disconnected"],
  ["take", "relay-start", "start_relay", "disconnected"],
  ["resume", "capture", "capture_frame", "disconnected"],
  ["viewport", "connect", "connect_sandbox", "disconnected"],
  ["release", "relay-stop", "drain_relays", "recovery"],
  ["heartbeat", "renew", "renew_relay", "recovery"],
])(
  "preserves %s/%s POST503 and records its bounded stage",
  async (action, failure, stage, state) => {
    mockFailure = failure;
    if (failure === "renew")
      mockRenewRelay.mockRejectedValueOnce(new Error("PRIVATE renewal"));
    const response = await diagnosticPost({
      action,
      browserSessionName: "default",
      grant: "PRIVATE_GRANT".repeat(3),
      note: "PRIVATE_NOTE",
      width: 390,
      height: 844,
      requestId: "11111111-1111-4111-8111-111111111111",
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ state });
    expect(phLogger.info).toHaveBeenCalledTimes(1);
    expect(phLogger.info).toHaveBeenCalledWith(
      "agent_browser_preview_post_unavailable",
      expect.objectContaining({
        diagnostic_version: 1,
        action,
        failure_stage: stage,
        preview_state: state,
        request_id: "iad1::qa123-1794060000000-abcdef123456",
        browser_session_id: mockSessionId,
      }),
    );
    const fields = jest.mocked(phLogger.info).mock.calls[0][1];
    expect(Object.keys(fields).sort()).toEqual(
      (failure === "lookup"
        ? [
            "diagnostic_version",
            "action",
            "failure_stage",
            "failure_kind",
            "preview_state",
            "web_build_commit",
            "request_id",
            "browser_session_id",
          ]
        : [
            "diagnostic_version",
            "action",
            "failure_stage",
            "failure_kind",
            "preview_state",
            "web_build_commit",
            "request_id",
            "browser_session_id",
            "handoff_state",
            "run_active",
            "trigger_run_id",
          ]
      )
        .concat(
          failure === "capture"
            ? ["post_capture_diagnostic_version", "post_capture_context_status"]
            : [],
          failure === "renew"
            ? [
                "relay_renew_diagnostic_version",
                "relay_renew_error_kind",
                "relay_renew_command_exit_code",
                "relay_renew_failure_reason",
              ]
            : [],
          failure === "relay-stop"
            ? [
                "relay_stop_diagnostic_version",
                "relay_stop_error_kind",
                "relay_stop_http_status",
                "relay_stop_command_exit_code",
              ]
            : [],
        )
        .sort(),
    );
    if (failure === "renew") {
      expect(fields).toMatchObject({
        relay_renew_diagnostic_version: 2,
        relay_renew_failure_reason: "lock_busy",
      });
    }
    expect(JSON.stringify(fields)).not.toMatch(/PRIVATE|default/);
  },
);

it.each(
  ["take", "resume", "release"].flatMap((action) =>
    [1, 2].map((version) => [action, version] as const),
  ),
)(
  "records bounded relay stop context on %s with receipt v%s without changing its recovery response",
  async (action, version) => {
    mockFailure = "";
    const original = new Error("PRIVATE relay await failure");
    mockStopRelay.mockRejectedValueOnce(original);
    const receipt = {
      relay_stop_diagnostic_version: 1,
      relay_stop_error_kind: "command_exit",
      relay_stop_http_status: "none",
      relay_stop_command_exit_code: 1,
      relay_stop_receipt_version: version,
      relay_stop_receipt_status: "recorded",
      relay_stop_first_failure: "filesystem",
      relay_stop_first_filesystem_stage: "write_revoked",
      relay_stop_first_filesystem_code: "permission",
      relay_stop_drain_deadline_count: version === 2 ? 1 : 0,
      relay_stop_filesystem_failure_count: 1,
      ...(version === 2 && {
        relay_stop_first_deadline_alive_branch: "pid_read_error",
        relay_stop_first_deadline_alive_code: "missing",
      }),
    };
    mockStopContext.mockReturnValueOnce(receipt);
    const response = await diagnosticPost({
      action,
      browserSessionName: "default",
      grant: "PRIVATE_GRANT".repeat(3),
      requestId: "11111111-1111-4111-8111-111111111111",
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      state: action === "release" ? "recovery" : "disconnected",
    });
    expect(mockStopContext).toHaveBeenCalledTimes(1);
    expect(mockStopContext).toHaveBeenCalledWith(original);
    // Take's existing rollback drains the attempted grant a second time.
    expect(mockStopRelay).toHaveBeenCalledTimes(action === "take" ? 2 : 1);
    expect(phLogger.info).toHaveBeenCalledTimes(1);
    expect(phLogger.info).toHaveBeenCalledWith(
      "agent_browser_preview_post_unavailable",
      expect.objectContaining({
        action,
        failure_stage: "drain_relays",
        ...receipt,
      }),
    );
    expect(
      JSON.stringify(jest.mocked(phLogger.info).mock.calls[0][1]),
    ).not.toContain("PRIVATE");
  },
);

it("preserves the original unavailable event when optional stop projection throws", async () => {
  mockFailure = "relay-stop";
  mockStopContext.mockImplementationOnce(() => {
    throw new Error("PRIVATE observer");
  });
  const response = await diagnosticPost({
    action: "release",
    grant: "PRIVATE_GRANT".repeat(3),
  });
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ state: "recovery" });
  expect(phLogger.info).toHaveBeenCalledWith(
    "agent_browser_preview_post_unavailable",
    expect.objectContaining({
      failure_stage: "drain_relays",
      action: "release",
    }),
  );
  const fields = jest.mocked(phLogger.info).mock.calls[0][1];
  expect(fields).not.toHaveProperty("relay_stop_diagnostic_version");
  expect(JSON.stringify(fields)).not.toContain("PRIVATE");
});

it("does not project stop context for a different await failure", async () => {
  mockFailure = "connect";
  const response = await diagnosticPost({
    action: "take",
    browserSessionName: "default",
  });
  expect(response.status).toBe(503);
  expect(mockStopContext).not.toHaveBeenCalled();
  expect(jest.mocked(phLogger.info).mock.calls[0][1]).not.toHaveProperty(
    "relay_stop_diagnostic_version",
  );
});

it.each(["auth", "identity", "missing"])(
  "does not report non503 POST %s as unavailable",
  async (failure) => {
    mockFailure = failure;
    const response = await take();
    expect([401, 404, 410]).toContain(response.status);
    expect(phLogger.info).not.toHaveBeenCalled();
  },
);

it("bounds an unknown action and preserves POST503 when its diagnostic sink throws", async () => {
  mockFailure = "lookup";
  const response = await diagnosticPost({
    action: "PRIVATE_ACTION",
    note: "PRIVATE_NOTE",
  });
  expect(response.status).toBe(503);
  expect(phLogger.info).toHaveBeenCalledWith(
    "agent_browser_preview_post_unavailable",
    expect.objectContaining({ action: "unknown" }),
  );
  expect(JSON.stringify(jest.mocked(phLogger.info).mock.calls)).not.toContain(
    "PRIVATE",
  );
  jest.mocked(phLogger.info).mockImplementationOnce(() => {
    throw new Error("PRIVATE sink");
  });
  const failedSink = await take();
  expect(failedSink.status).toBe(503);
  expect(await failedSink.json()).toEqual({ state: "disconnected" });
});

it.each(["take", "resume", "input"])(
  "forwards %s input failure context while preserving rollback and HTTP503",
  async (action) => {
    mockFailure = "";
    mockState = action === "input" ? "human" : "recovery";
    const context = {
      input_diagnostic_version: 1,
      input_stage: "wait_bridge",
      input_error_kind: "command_exit",
      input_http_status: "none",
      input_command_exit_code: 6,
    };
    mockSendInput.mockImplementationOnce(async (...args) => {
      const observe = args[5];
      if (typeof observe === "function") observe(context);
      throw new Error("PRIVATE_INPUT_PASSWORD");
    });
    const response = await diagnosticPost({
      action,
      browserSessionName: "default",
      grant: "g".repeat(43),
      inputs: [{ kind: "text", text: "PRIVATE_PASSWORD" }],
      note: "PRIVATE_NOTE",
      requestId: "11111111-1111-4111-8111-111111111111",
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ state: "disconnected" });
    expect(phLogger.info).toHaveBeenCalledTimes(1);
    expect(phLogger.info).toHaveBeenCalledWith(
      "agent_browser_preview_post_unavailable",
      expect.objectContaining({
        action,
        failure_stage: action === "input" ? "send_input" : "release_pointer",
        post_input_diagnostic_version: 1,
        post_input_context_status: "recorded",
        ...context,
      }),
    );
    expect(JSON.stringify(jest.mocked(phLogger.info).mock.calls)).not.toMatch(
      /PRIVATE|default/,
    );
    expect(mockMutation).toHaveBeenCalledWith(
      action === "take"
        ? "abortTakeoverForBackend"
        : action === "resume"
          ? "abortResumeForBackend"
          : "finishInputForBackend",
      expect.any(Object),
    );
    expect(mockSendInput).toHaveBeenCalledTimes(1);
  },
);

const noRelayExit = {
  relay_renew_diagnostic_version: 2,
  relay_renew_error_kind: "other_error",
  relay_renew_command_exit_code: "none",
};
const poisonedGetter = jest.fn(() => {
  throw new Error("PRIVATE getter");
});

it.each<{
  label: string;
  error: () => unknown;
  command: Record<string, unknown>;
  state: string;
  expected: Record<string, unknown>;
}>([
  {
    label: "fetch transport reset",
    error: () =>
      Object.freeze(
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("PRIVATE_CAUSE"), {
            code: "ECONNRESET",
          }),
        }),
      ),
    command: noRelayExit,
    state: "disconnected",
    expected: {
      post_stream_port_error_kind: "other_error",
      post_stream_port_http_status: "none",
      post_stream_port_command_exit_code: "none",
      post_stream_port_type_error_signal: "fetch_failed",
      post_stream_port_transport_code: "ECONNRESET",
    },
  },
  {
    label: "stream_status command exit",
    error: () => new Error("PRIVATE stdout /PRIVATE_BROWSER_DIRECTORY"),
    // A renewal-only reason for the same code must not relabel this read.
    command: {
      relay_renew_diagnostic_version: 2,
      relay_renew_error_kind: "command_exit",
      relay_renew_command_exit_code: 7,
      relay_renew_failure_reason: "lock_busy",
    },
    state: "disconnected",
    expected: {
      post_stream_port_error_kind: "command_exit",
      post_stream_port_http_status: "none",
      post_stream_port_command_exit_code: 7,
    },
  },
  {
    label: "SDK timeout",
    error: () => Object.assign(new Error("PRIVATE"), { name: "TimeoutError" }),
    command: { ...noRelayExit, relay_renew_error_kind: "timeout" },
    state: "disconnected",
    expected: {
      post_stream_port_error_kind: "timeout",
      post_stream_port_http_status: "none",
      post_stream_port_command_exit_code: "none",
    },
  },
  {
    label: "sandbox HTTP error",
    error: () =>
      Object.assign(new Error("PRIVATE"), {
        name: "SandboxError",
        statusCode: 502,
      }),
    command: noRelayExit,
    state: "disconnected",
    expected: {
      post_stream_port_error_kind: "sandbox_error",
      post_stream_port_http_status: 502,
      post_stream_port_command_exit_code: "none",
    },
  },
  {
    label: "unusable port guard",
    error: () => new BrowserPreviewUnavailable("loading"),
    command: noRelayExit,
    state: "loading",
    expected: {
      post_stream_port_error_kind: "preview_unavailable",
      post_stream_port_http_status: "none",
      post_stream_port_command_exit_code: "none",
    },
  },
  {
    label: "getter-rich TypeError",
    error: () =>
      Object.defineProperties(new TypeError(), {
        name: { get: poisonedGetter },
        message: { get: poisonedGetter },
        statusCode: { get: poisonedGetter },
        code: { get: poisonedGetter },
      }),
    command: noRelayExit,
    state: "disconnected",
    expected: {
      post_stream_port_error_kind: "other_error",
      post_stream_port_http_status: "none",
      post_stream_port_command_exit_code: "none",
      post_stream_port_type_error_signal: "unreadable",
      post_stream_port_transport_code: "unreadable",
    },
  },
  {
    label: "unreadable thrown proxy",
    error: () =>
      new Proxy(
        {},
        {
          getOwnPropertyDescriptor: () => {
            throw new Error("PRIVATE trap");
          },
        },
      ),
    command: { ...noRelayExit, relay_renew_error_kind: "thrown_value" },
    state: "disconnected",
    expected: {
      post_stream_port_error_kind: "unreadable_error",
      post_stream_port_http_status: "none",
      post_stream_port_command_exit_code: "none",
    },
  },
])(
  "adds bounded SDK context to the one TAKE read_stream_port 503 for $label",
  async ({ error, command, state, expected }) => {
    mockFailure = "";
    mockRenewContext.mockReturnValueOnce(command);
    mockStreamPort.mockRejectedValueOnce(error());
    const response = await take();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ state });
    expect(mockSendInput).not.toHaveBeenCalled();
    expect(mockCapture).not.toHaveBeenCalled();
    expect(mockStartRelay).not.toHaveBeenCalled();
    expect(mockMutation).toHaveBeenCalledWith(
      "abortTakeoverForBackend",
      expect.objectContaining({ paused: true }),
    );
    expect(mockPaused).toBe(true);
    expect(mockState).toBe("recovery");
    expect(phLogger.info).toHaveBeenCalledTimes(1);
    expect(phLogger.info).toHaveBeenCalledWith(
      "agent_browser_preview_post_unavailable",
      {
        diagnostic_version: 1,
        action: "take",
        failure_stage: "read_stream_port",
        failure_kind: expect.any(String),
        preview_state: state,
        web_build_commit: expect.any(String),
        browser_session_id: mockSessionId,
        handoff_state: "recovery",
        run_active: true,
        trigger_run_id: `run_${"a".repeat(26)}`,
        post_stream_port_diagnostic_version: 1,
        ...expected,
      },
    );
    expect(poisonedGetter).not.toHaveBeenCalled();
    expect(JSON.stringify(jest.mocked(phLogger.info).mock.calls)).not.toMatch(
      /PRIVATE|default|fetch failed/,
    );
  },
);

it("keeps a closed stream-status guard at 410 without a POST503 diagnostic", async () => {
  mockFailure = "";
  mockStreamPort.mockRejectedValueOnce(new BrowserPreviewUnavailable("closed"));
  const response = await take();
  expect(response.status).toBe(410);
  expect(await response.json()).toEqual({ state: "closed" });
  expect(mockMutation).toHaveBeenCalledWith(
    "abortTakeoverForBackend",
    expect.objectContaining({ paused: true }),
  );
  expect(phLogger.info).not.toHaveBeenCalled();
});

it("preserves the stream-port 503 and Agent rollback when its projection throws", async () => {
  mockFailure = "";
  mockState = "agent";
  mockPaused = false;
  mockRenewContext.mockImplementationOnce(() => {
    throw new Error("PRIVATE projection");
  });
  mockStreamPort.mockRejectedValueOnce(new Error("PRIVATE stream"));
  const response = await take();
  expect(response.status).toBe(503);
  expect(await response.json()).toEqual({ state: "disconnected" });
  expect(mockPaused).toBe(false);
  expect(mockState).toBe("agent");
  expect(phLogger.info).toHaveBeenCalledTimes(1);
  expect(phLogger.info).toHaveBeenCalledWith(
    "agent_browser_preview_post_unavailable",
    expect.objectContaining({
      action: "take",
      failure_stage: "read_stream_port",
    }),
  );
  expect(jest.mocked(phLogger.info).mock.calls[0][1]).not.toHaveProperty(
    "post_stream_port_diagnostic_version",
  );
  expect(JSON.stringify(jest.mocked(phLogger.info).mock.calls)).not.toContain(
    "PRIVATE",
  );
});

describe("seamless protected sign-in transition on resume with saveLogin", () => {
  const saveLogin = {
    name: "Staging admin",
    accountRole: "admin",
    origins: ["https://staging.example.test"],
    scope: "personal",
  };

  it("transitions an ordinary Agent-VM session into a protected sign-in at the same target instead of exporting from it", async () => {
    mockFailure = "";
    mockState = "human";
    mockIsolationEnabled = true;
    mockIsolatedBrowser = false;
    mockAcceptsLoginSaves = true;
    mockGetActiveBrowserUrl.mockResolvedValueOnce(
      "https://staging.example.test/dashboard",
    );
    mockCapture.mockResolvedValueOnce({
      image: "fresh",
      capturedAt: Date.now(),
    });

    const response = await post(
      {
        url: "https://preview.example/api/agent/browser/test",
        headers: new Headers({
          origin: "https://preview.example",
          "content-type": "application/json",
        }),
        body: jsonBody({
          action: "resume",
          grant: "g".repeat(32),
          browserSessionName: "default",
          requestId: "11111111-1111-4111-8111-111111111111",
          note: "",
          saveLogin,
        }),
      } as unknown as NextRequest,
      { params: Promise.resolve({ sessionId: mockSessionId }) },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      state: "agent",
      protectedSignInTransition: true,
    });
    expect(mockRequestProtectedSignIn).toHaveBeenCalledWith(
      expect.objectContaining({
        targetUrl: "https://staging.example.test/dashboard",
        origins: ["https://staging.example.test"],
      }),
    );
    expect(mockMutation).toHaveBeenCalledWith(
      "beginResumeForBackend",
      expect.objectContaining({ protectedSignInRequested: true }),
    );
    expect(mockRequestLoginSave).not.toHaveBeenCalled();
  });

  it("records a direct login save when the session already lives in the isolated browser sandbox", async () => {
    mockFailure = "";
    mockState = "human";
    mockIsolationEnabled = true;
    mockIsolatedBrowser = true;
    mockAcceptsLoginSaves = true;
    mockCapture.mockResolvedValueOnce({
      image: "fresh",
      capturedAt: Date.now(),
    });

    const response = await post(
      {
        url: "https://preview.example/api/agent/browser/test",
        headers: new Headers({
          origin: "https://preview.example",
          "content-type": "application/json",
        }),
        body: jsonBody({
          action: "resume",
          grant: "g".repeat(32),
          browserSessionName: "default",
          requestId: "22222222-2222-4222-8222-222222222222",
          note: "",
          saveLogin,
        }),
      } as unknown as NextRequest,
      { params: Promise.resolve({ sessionId: mockSessionId }) },
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body).toMatchObject({
      state: "agent",
      loginSave: "requested",
    });
    expect(body).not.toHaveProperty("protectedSignInTransition");
    expect(mockRequestLoginSave).toHaveBeenCalledTimes(1);
    expect(mockRequestProtectedSignIn).not.toHaveBeenCalled();
  });
});
