import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { act, renderHook } from "@testing-library/react";
import { ConvexError } from "convex/values";
import type { ChatMessage } from "@/types";

const mockCapture = jest.fn();
const mockPostHog = {
  __loaded: true,
  capture: mockCapture,
  get_distinct_id: jest.fn(() => "user_a"),
};
jest.mock("posthog-js", () => ({ __esModule: true, default: mockPostHog }));
const mockToastError = jest.fn();
const mockToastSuccess = jest.fn();
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

const convexReact =
  require("convex/react") as typeof import("../../../__mocks__/convex-react");
const { resetMockConvexAuth, setMockConvexAuth } = convexReact;
const mockMutation = convexReact.useMutation() as unknown as jest.Mock<
  (args: unknown) => Promise<unknown>
>;
const {
  confirmAuthenticatedAnalyticsUserId,
  loadPostHogClient,
  setAuthenticatedAnalyticsUserId,
} =
  require("@/lib/analytics/client") as typeof import("@/lib/analytics/client");
const {
  beginConvexAuthTokenDecision,
  createConvexAuthTokenDecisionOwner,
  publishConvexAuthProviderState,
} =
  require("@/lib/auth/convex-auth-diagnostics") as typeof import("@/lib/auth/convex-auth-diagnostics");
const {
  FEEDBACK_CREATE_AUTH_DIAGNOSTIC,
  sanitizeFeedbackCreateAuthDiagnosticEvent,
} =
  require("@/lib/analytics/feedback-create-auth-diagnostics") as typeof import("@/lib/analytics/feedback-create-auth-diagnostics");
const { useFeedback } =
  require("../useFeedback") as typeof import("../useFeedback");

const EVENT = "feedback_create_auth_diagnostic";
const GUARD = "Unauthorized: User not authenticated";
const MESSAGE_ID = "msg_private_123";
const DETAILS = "Private details about the answer";

/** The rejection the Convex browser client builds for the backend guard. */
function unauthorized(
  data: unknown = { code: "UNAUTHORIZED", message: GUARD },
) {
  const error = new ConvexError(
    "[CONVEX M(feedback:createFeedback)] [Request ID: 0123456789abcdef] Server Error\n  Called by client",
  );
  // The SDK's forwardData assigns the server's errorData after construction.
  (error as { data: unknown }).data = data;
  return error;
}

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<unknown>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function diagnostics() {
  return mockCapture.mock.calls
    .filter(([event]) => event === EVENT)
    .map(([, properties]) => properties as Record<string, unknown>);
}

function setOwner(owner: string | null) {
  act(() => {
    setAuthenticatedAnalyticsUserId(owner);
    if (owner) confirmAuthenticatedAnalyticsUserId(owner);
  });
}

const flush = () => act(async () => {});

function renderFeedback(messages: ChatMessage[] = []) {
  const setMessages = jest.fn();
  return renderHook(() => useFeedback({ messages, setMessages }));
}

const REPORTED = {
  feedback_create_auth_diagnostic_version: 1,
  request_convex_auth_state: "authenticated",
  convex_auth_state: "authenticated",
  request_provider_state: "ready",
  provider_state: "ready",
  request_token_mode: "unavailable",
  request_token_outcome: "unavailable",
  request_token_result: "unavailable",
  request_token_age: "unavailable",
  request_token_context: "unavailable",
  token_attempt: "unavailable",
};

describe("useFeedback auth diagnostic", () => {
  let tokenDecisions: ReturnType<typeof createConvexAuthTokenDecisionOwner>;
  let unpublish: () => void;
  let consoleError: ReturnType<typeof jest.spyOn>;

  beforeAll(async () => {
    process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
    await loadPostHogClient();
  });

  beforeEach(() => {
    mockCapture.mockReset();
    mockMutation.mockReset();
    mockToastError.mockReset();
    mockToastSuccess.mockReset();
    resetMockConvexAuth();
    setOwner("user_a");
    tokenDecisions = createConvexAuthTokenDecisionOwner();
    unpublish = publishConvexAuthProviderState("ready", tokenDecisions);
    consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleError.mockRestore();
    unpublish();
    setAuthenticatedAnalyticsUserId(null);
  });

  it.each<[string, string, unknown[]]>([
    [
      "positive feedback",
      "Failed to save feedback:",
      [{ feedback_type: "positive", message_id: MESSAGE_ID }],
    ],
    [
      "initial negative feedback",
      "Failed to save initial negative feedback:",
      [{ feedback_type: "negative", message_id: MESSAGE_ID }],
    ],
    [
      "negative feedback details",
      "Failed to update feedback details:",
      [
        { feedback_type: "negative", message_id: MESSAGE_ID },
        {
          feedback_type: "negative",
          feedback_details: DETAILS,
          message_id: MESSAGE_ID,
        },
      ],
    ],
  ])(
    "reports the exact guard rejection of %s once and keeps its handling",
    async (path, log, calls) => {
      const error = unauthorized();
      const { result } = renderFeedback();
      if (path === "negative feedback details") {
        mockMutation.mockResolvedValueOnce("feedback_1");
        await act(() => result.current.handleFeedback(MESSAGE_ID, "negative"));
        mockMutation.mockRejectedValueOnce(error);
        await act(() => result.current.handleFeedbackSubmit(DETAILS));
      } else {
        mockMutation.mockRejectedValueOnce(error);
        await act(() =>
          result.current.handleFeedback(
            MESSAGE_ID,
            path === "positive feedback" ? "positive" : "negative",
          ),
        );
      }
      await flush();

      // Same args, one dispatch per action, no retry.
      expect(mockMutation.mock.calls.map(([args]) => args)).toEqual(calls);
      // The existing log and toast are unchanged.
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith(log, error);
      expect(mockToastError).toHaveBeenCalledTimes(1);
      expect(mockToastError).toHaveBeenCalledWith(GUARD);
      expect(diagnostics()).toEqual([REPORTED]);
      expect(JSON.stringify(diagnostics())).not.toMatch(
        /msg_|Private|positive|negative|details|Request ID|0123456789abcdef|Unauthorized/,
      );
    },
  );

  it("records the client auth state committed at dispatch and at rejection", async () => {
    const settleOrdinary = beginConvexAuthTokenDecision(
      tokenDecisions,
      "ordinary",
      true,
    );
    settleOrdinary("token", true);
    const request = deferred();
    mockMutation.mockReturnValue(request.promise);
    const setMessages = jest.fn();
    const { result, rerender } = renderHook(() =>
      useFeedback({ messages: [], setMessages }),
    );

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.handleFeedback(MESSAGE_ID, "positive");
    });

    // Auth starts token recovery while the ready dispatch is in flight.
    setMockConvexAuth({ isLoading: true, isAuthenticated: false });
    rerender();
    unpublish();
    unpublish = publishConvexAuthProviderState(
      "token_recovery",
      tokenDecisions,
    );
    beginConvexAuthTokenDecision(tokenDecisions, "recovery", true);
    request.reject(unauthorized());
    await act(() => pending);
    await flush();

    expect(mockMutation).toHaveBeenCalledTimes(1);
    expect(diagnostics()).toEqual([
      expect.objectContaining({
        request_convex_auth_state: "authenticated",
        convex_auth_state: "loading",
        request_provider_state: "ready",
        provider_state: "token_recovery",
        request_token_mode: "ordinary",
        request_token_outcome: "token",
        request_token_result: "token",
        request_token_context: "same",
        token_attempt: "changed",
      }),
    ]);
    // The backend's rejection is still surfaced, not replaced by the guard.
    expect(consoleError).toHaveBeenCalledWith(
      "Failed to save feedback:",
      expect.any(ConvexError),
    );
    expect(mockToastError).toHaveBeenCalledWith(GUARD);
  });

  it("does not dispatch or report a create while Convex auth is loading", async () => {
    setMockConvexAuth({ isLoading: true, isAuthenticated: false });
    unpublish();
    unpublish = publishConvexAuthProviderState(
      "token_recovery",
      tokenDecisions,
    );
    beginConvexAuthTokenDecision(tokenDecisions, "recovery", true);
    mockMutation.mockRejectedValue(unauthorized());
    const { result } = renderFeedback();

    await act(() => result.current.handleFeedback(MESSAGE_ID, "positive"));
    await act(() => result.current.handleFeedback(MESSAGE_ID, "negative"));
    await flush();

    expect(mockMutation).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(mockToastError).toHaveBeenCalledWith(
      "Your session is still loading. Please try again in a moment.",
    );
    expect(diagnostics()).toEqual([]);
  });

  it("distinguishes a signed-out Convex client at dispatch", async () => {
    setMockConvexAuth({ isLoading: false, isAuthenticated: false });
    mockMutation.mockRejectedValue(unauthorized());
    const { result } = renderFeedback();

    await act(() => result.current.handleFeedback(MESSAGE_ID, "positive"));
    await flush();

    // A settled signed-out client is still decided by the backend.
    expect(mockMutation).toHaveBeenCalledTimes(1);
    expect(mockToastError).toHaveBeenCalledWith(GUARD);
    expect(diagnostics()).toEqual([
      expect.objectContaining({
        request_convex_auth_state: "unauthenticated",
        convex_auth_state: "unauthenticated",
      }),
    ]);
  });

  it.each<[string, () => unknown]>([
    [
      "the message ACCESS_DENIED guard",
      () =>
        unauthorized({
          code: "ACCESS_DENIED",
          message:
            "Unauthorized: User not allowed to give feedback for this message",
        }),
    ],
    [
      "createProject's guard message",
      () =>
        unauthorized({ code: "UNAUTHORIZED", message: "Not authenticated" }),
    ],
    [
      "extra error data",
      () => unauthorized({ code: "UNAUTHORIZED", message: GUARD, detail: "x" }),
    ],
    ["a plain Error with the guard text", () => new Error(GUARD)],
    ["string error data", () => new ConvexError(GUARD)],
  ])("does not report %s", async (_, make) => {
    mockMutation.mockRejectedValue(make());
    const { result } = renderFeedback();

    await act(() => result.current.handleFeedback(MESSAGE_ID, "positive"));
    await flush();
    expect(mockMutation).toHaveBeenCalledTimes(1);
    expect(mockToastError).toHaveBeenCalledTimes(1);
    expect(diagnostics()).toEqual([]);
  });

  it("does not report saved or missing-message feedback", async () => {
    const { result } = renderFeedback();
    mockMutation.mockResolvedValueOnce("feedback_1");
    await act(() => result.current.handleFeedback(MESSAGE_ID, "positive"));
    mockMutation.mockResolvedValueOnce(null);
    await act(() => result.current.handleFeedback("msg_other", "negative"));
    await flush();

    expect(mockToastSuccess).toHaveBeenCalledWith(
      "Thank you for your feedback!",
    );
    expect(mockToastError).toHaveBeenCalledWith(
      "That message is no longer available.",
    );
    expect(diagnostics()).toEqual([]);
  });

  it.each<[string, string[]]>([
    ["another account", ["user_b"]],
    ["an A→B→A switch", ["user_b", "user_a"]],
    ["withdrawn consent", []],
  ])("drops a rejection after %s since dispatch", async (_, switches) => {
    const request = deferred();
    mockMutation.mockReturnValue(request.promise);
    const { result } = renderFeedback();

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.handleFeedback(MESSAGE_ID, "positive");
    });
    if (switches.length === 0) setOwner(null);
    for (const owner of switches) setOwner(owner);
    request.reject(unauthorized());
    await act(() => pending);
    await flush();

    expect(mockToastError).toHaveBeenCalledWith(GUARD);
    expect(diagnostics()).toEqual([]);
  });

  it("does not report a dispatch without an analytics owner", async () => {
    setOwner(null);
    mockMutation.mockRejectedValue(unauthorized());
    const { result } = renderFeedback();

    await act(() => result.current.handleFeedback(MESSAGE_ID, "positive"));
    setOwner("user_a");
    await flush();
    expect(diagnostics()).toEqual([]);
  });

  it("drops a rejection that settles after unmount", async () => {
    const request = deferred();
    mockMutation.mockReturnValue(request.promise);
    const { result, unmount } = renderFeedback();

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.handleFeedback(MESSAGE_ID, "positive");
    });
    unmount();
    request.reject(unauthorized());
    await pending;
    await flush();
    expect(diagnostics()).toEqual([]);
  });

  it("attributes the report to the loaded frontend build", async () => {
    process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = "A".repeat(40);
    try {
      mockMutation.mockRejectedValue(unauthorized());
      const { result } = renderFeedback();

      await act(() => result.current.handleFeedback(MESSAGE_ID, "positive"));
      await flush();
      expect(diagnostics()).toEqual([
        expect.objectContaining({
          hackerai_frontend_build_commit: "a".repeat(40),
        }),
      ]);
    } finally {
      delete process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
    }
  });

  it("keeps the existing handling when analytics throws", async () => {
    mockCapture.mockImplementation(() => {
      throw new Error("SDK unavailable");
    });
    const error = unauthorized();
    mockMutation.mockRejectedValue(error);
    const { result } = renderFeedback();

    await act(() => result.current.handleFeedback(MESSAGE_ID, "positive"));
    await flush();
    expect(mockCapture).toHaveBeenCalled();
    expect(consoleError).toHaveBeenCalledWith(
      "Failed to save feedback:",
      error,
    );
    expect(mockToastError).toHaveBeenCalledWith(GUARD);
  });

  it("handles a synchronous throw exactly as before", async () => {
    const error = new Error("sync");
    mockMutation.mockImplementation(() => {
      throw error;
    });
    const { result } = renderFeedback();

    await act(() => result.current.handleFeedback(MESSAGE_ID, "positive"));
    expect(consoleError).toHaveBeenCalledWith(
      "Failed to save feedback:",
      error,
    );
    expect(mockToastError).toHaveBeenCalledWith("sync");
    expect(diagnostics()).toEqual([]);
  });
});

describe("feedback create auth diagnostic privacy", () => {
  it("rebuilds only the committed owner's closed fields in before_send", () => {
    const retained = {
      token: "phc_test",
      distinct_id: "user_a",
      $lib: "web",
      ...REPORTED,
      hackerai_frontend_build_commit: "a".repeat(40),
    };
    const enriched = (properties: Record<string, unknown>) => ({
      event: EVENT,
      properties: {
        ...properties,
        $current_url: "https://hackerai.co/c/private",
        $pathname: "/c/private",
        message_id: "private",
        feedback_type: "negative",
        feedback_details: "private",
        $set: { email: "private" },
      },
    });
    const expected = () => ({ owner: "user_a", token: "phc_test" });

    const sanitized = sanitizeFeedbackCreateAuthDiagnosticEvent(
      enriched(retained),
      expected,
    );
    expect(sanitized).toEqual({ event: EVENT, properties: retained });
    expect(JSON.stringify(sanitized)).not.toMatch(/private|negative/);
    expect(
      sanitizeFeedbackCreateAuthDiagnosticEvent(
        enriched({ ...retained, distinct_id: "user_b" }),
        expected,
      ),
    ).toBeNull();
    expect(
      sanitizeFeedbackCreateAuthDiagnosticEvent(
        enriched({
          ...retained,
          feedback_create_auth_diagnostic_version: undefined,
          project_create_auth_diagnostic_version: 1,
        }),
        expected,
      ),
    ).toBeNull();
    expect(
      sanitizeFeedbackCreateAuthDiagnosticEvent(enriched(retained), () => ({
        owner: null,
        token: "phc_test",
      })),
    ).toBeNull();
  });

  it("matches only createFeedback's exact guard data", () => {
    expect(FEEDBACK_CREATE_AUTH_DIAGNOSTIC.isRejection(unauthorized())).toBe(
      true,
    );
    expect(
      FEEDBACK_CREATE_AUTH_DIAGNOSTIC.isRejection(
        Object.defineProperty(new ConvexError("x"), "data", {
          get: () => ({ code: "UNAUTHORIZED", message: GUARD }),
        }),
      ),
    ).toBe(false);
  });
});
