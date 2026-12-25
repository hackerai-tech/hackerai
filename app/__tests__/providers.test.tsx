import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { render, waitFor } from "@testing-library/react";
import { useEffect, useLayoutEffect } from "react";
import {
  createPostHogIdentitySignature,
  POSTHOG_IDENTITY_SIGNATURE_STORAGE_KEY,
} from "@/lib/analytics/identity";
import type { ChatMessage } from "@/types";

jest.mock("next/navigation", () => ({
  usePathname: () => window.location.pathname,
}));

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: jest.fn(),
}));

jest.mock("../contexts/GlobalState", () => ({
  useGlobalState: jest.fn(() => ({
    subscription: "pro",
  })),
}));

jest.mock("sonner", () => ({ toast: { error: jest.fn() } }));

jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: jest.fn(() => true),
  confirmAuthenticatedAnalyticsUserId: jest.fn(),
  getPostHogClient: jest.fn(() => null),
  getIdentifiedAnalyticsUserId: jest.fn(() => null),
  getPermittedAnalyticsUserId: jest.fn(() => null),
  loadPostHogClient: jest.fn(),
  setAuthenticatedAnalyticsUserId: jest.fn(),
  subscribeAuthenticatedAnalytics: jest.fn(() => () => {}),
}));

const mockNativeInvoke = jest.fn<(command: string) => Promise<unknown>>();
jest.mock("@tauri-apps/api/core", () => ({
  invoke: (command: string) => mockNativeInvoke(command),
}));

process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
process.env.NEXT_PUBLIC_POSTHOG_HOST = "https://us.i.posthog.com";

const { useAuth } = jest.requireMock<
  typeof import("@workos-inc/authkit-nextjs/components")
>("@workos-inc/authkit-nextjs/components");
const { useGlobalState } = jest.requireMock<
  typeof import("../contexts/GlobalState")
>("../contexts/GlobalState");
const {
  confirmAuthenticatedAnalyticsUserId,
  getPostHogClient,
  getIdentifiedAnalyticsUserId,
  getPermittedAnalyticsUserId,
  loadPostHogClient,
  setAuthenticatedAnalyticsUserId,
} = jest.requireMock<typeof import("@/lib/analytics/client")>(
  "@/lib/analytics/client",
);
const { PostHogProvider } =
  require("../providers") as typeof import("../providers");
const { getUnhandledRejectionDiagnostics } =
  require("@/lib/posthog/unhandled-rejection-diagnostics") as typeof import("@/lib/posthog/unhandled-rejection-diagnostics");
const { deriveMessageNavigatorItems } =
  require("../components/message-navigator") as typeof import("../components/message-navigator");
const { deriveChatTimelineRows } =
  require("../components/message-timeline-rows") as typeof import("../components/message-timeline-rows");
const { ConvexErrorBoundary } =
  require("../components/ConvexErrorBoundary") as typeof import("../components/ConvexErrorBoundary");
const { getReactBoundaryDiagnostics } =
  require("@/lib/posthog/react-boundary-diagnostics") as typeof import("@/lib/posthog/react-boundary-diagnostics");

const NULL_REMOVE_CHILD =
  "Cannot read properties of null (reading 'removeChild')";
const reactBoundaryFields = (properties: Record<string, unknown> | undefined) =>
  Object.fromEntries(
    Object.entries(properties ?? {}).filter(([key]) =>
      key.startsWith("hackerai_react_boundary_"),
    ),
  );
/** The retained React DOM exception as the SDK captures it, plus a forged field. */
const nullRemoveChildException = () => ({
  event: "$exception",
  properties: {
    $current_url: "https://hackerai.co/c/chat?token=PRIVATE_URL_TOKEN",
    $exception_list: [
      {
        type: "TypeError",
        value: NULL_REMOVE_CHILD,
        mechanism: { handled: false, synthetic: false, type: "generic" },
      },
    ],
    hackerai_react_boundary_recent_catch_state: "PRIVATE_FORGED",
  },
});
/** Let the actual boundary catch the exact family, outside any React render. */
const catchNullRemoveChild = (scope: "chat_content" | "chat_layout") =>
  new ConvexErrorBoundary({
    children: null,
    diagnosticScope: scope,
  }).componentDidCatch(new TypeError(NULL_REMOVE_CHILD), {
    componentStack: "",
  });

const mockUseAuth = useAuth as jest.Mock;
const mockUseGlobalState = useGlobalState as jest.Mock;
const mockConfirmAuthenticatedAnalyticsUserId =
  confirmAuthenticatedAnalyticsUserId as jest.Mock;
const mockGetPostHogClient = getPostHogClient as jest.Mock;
const mockLoadPostHogClient = loadPostHogClient as jest.Mock;
const mockSetAuthenticatedAnalyticsUserId =
  setAuthenticatedAnalyticsUserId as jest.Mock;

describe("PostHogProvider", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
    process.env.NEXT_PUBLIC_POSTHOG_HOST = "https://us.i.posthog.com";
    window.localStorage.clear();
    mockGetPostHogClient.mockReturnValue(null);
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue(null);
    jest.mocked(getPermittedAnalyticsUserId).mockReturnValue(null);

    mockUseGlobalState.mockReturnValue({
      subscription: "pro",
    });

    mockUseAuth.mockReturnValue({
      user: {
        id: "user-123",
        email: "user@example.com",
        firstName: "Test",
        lastName: "User",
        locale: "en-US",
      },
    });
  });

  it("enables only unhandled browser exception autocapture", async () => {
    const posthog = {
      __loaded: false,
      init: jest.fn(),
      set_config: jest.fn(),
      opt_in_capturing: jest.fn(),
      has_opted_out_capturing: jest.fn(() => true),
      identify: jest.fn(),
      sessionRecordingStarted: jest.fn(() => false),
      startSessionRecording: jest.fn(),
      stopSessionRecording: jest.fn(),
      reset: jest.fn(),
      opt_out_capturing: jest.fn(),
    };
    mockLoadPostHogClient.mockResolvedValue(posthog);

    render(
      <PostHogProvider analyticsAllowed>
        <div>child</div>
      </PostHogProvider>,
    );

    await waitFor(() => expect(posthog.init).toHaveBeenCalledTimes(1));

    expect(posthog.init).toHaveBeenCalledWith(
      "phc_test",
      expect.objectContaining({
        capture_exceptions: {
          capture_unhandled_errors: true,
          capture_unhandled_rejections: true,
          capture_console_errors: false,
        },
        capture_pageview: false,
        autocapture: false,
        advanced_disable_feature_flags: true,
        disable_surveys: true,
        disable_conversations: true,
        disable_product_tours: true,
        capture_dead_clicks: false,
        capture_performance: false,
        enable_heatmaps: false,
        disable_external_dependency_loading: false,
      }),
    );
    expect(posthog.set_config).not.toHaveBeenCalled();
    expect(posthog.opt_in_capturing).toHaveBeenCalledWith({
      captureEventName: false,
    });
    expect(posthog.identify).toHaveBeenCalledWith("user-123", {
      email: "user@example.com",
      name: "Test User",
      subscription: "pro",
    });
    expect(mockSetAuthenticatedAnalyticsUserId).toHaveBeenCalledWith(
      "user-123",
    );
    expect(mockConfirmAuthenticatedAnalyticsUserId).toHaveBeenCalledWith(
      "user-123",
    );
    expect(posthog.identify.mock.invocationCallOrder[0]).toBeLessThan(
      mockConfirmAuthenticatedAnalyticsUserId.mock.invocationCallOrder[0]!,
    );

    const [, config] = posthog.init.mock.calls[0] as unknown as [
      string,
      {
        before_send: (event: {
          event: string;
          properties: Record<string, unknown>;
        }) => {
          event?: string;
          properties?: Record<string, unknown>;
        } | null;
      },
    ];
    const retainedException = config.before_send({
      event: "$exception",
      properties: {
        $current_url: "https://hackerai.co/auth-error?state=secret",
        $referrer: "https://idp.example/callback?code=secret",
        $exception_values: ["Unexpected application error"],
      },
    });

    expect(retainedException?.properties).toMatchObject({
      $current_url: "https://hackerai.co/auth-error",
      $referrer: "https://idp.example/callback",
    });
    for (const event of [
      "chat_visible_response_performance",
      "chat_browser_responsiveness",
    ]) {
      const sdkEvent = {
        event,
        properties: {
          token: "test-ingestion-token",
          distinct_id: "user-123",
          $browser: "Chrome",
          first_visible_text_ms: 250,
          event_timing_entry_count: 3,
          $current_url: "https://preview.test/c/chat?secret=private",
          $referrer: "https://target.test/private",
          $initial_current_url: "https://target.test/private",
          $pathname: "/private",
          registered_content: "private",
          $set: { url: "https://target.test/private" },
        },
        $set_once: { $initial_current_url: "https://target.test/private" },
        $set: { private_content: "private" },
      };
      const sanitized = config.before_send(sdkEvent);
      expect(sanitized?.properties).toEqual({
        token: "test-ingestion-token",
        distinct_id: "user-123",
        $browser: "Chrome",
        first_visible_text_ms: 250,
        event_timing_entry_count: 3,
      });
      expect(JSON.stringify(sanitized)).not.toContain("private");
    }
    for (const event of [
      "desktop_ack_command_started",
      "desktop_ack_command_settled",
      "agent_run_cancellation_requested",
      "agent_run_cancellation_settled",
    ]) {
      const allowed = {
        token: "test-ingestion-token",
        distinct_id: "user-123",
        $session_id: "session-123",
        $lib: "web",
        schemaVersion: 1,

        chatId: "chat-123",
        triggerRunId: "run-123",
        hackerai_frontend_build_commit: "a".repeat(40),
        ...(event.startsWith("agent_run_cancellation")
          ? {
              cancellationId: "cancellation-123",
              action: "stop",
              reason: "stop",
              ...(event.endsWith("settled") && {
                outcome: "accepted",
                durationMs: 2000,
              }),
            }
          : {
              outputProtocol: "ack-v1",
              connectionId: "connection-123",
              commandId: "command-123",
              ...(event.endsWith("settled") && {
                outcome: "acknowledged",
                reason: "terminal_ack",
                observedFrames: 3,
                enqueuedFrames: 3,
                acknowledgedFrames: 3,
                publishAttempts: 4,
                replayAttempts: 1,
                publishFailures: 0,
                resumeRequests: 1,
                pendingFrames: 0,
                pendingBytes: 0,
                peakPendingBytes: 128,
                terminalType: "exit",
                terminalAcknowledged: true,
                durationMs: 2000,
              }),
            }),
      };
      const sanitized = config.before_send({
        event,
        properties: {
          ...allowed,
          $current_url: "https://preview.test/c/chat?secret=private",
          $referrer: "https://target.test/private",
          $pathname: "/private",
          $initial_current_url: "https://target.test/private",
          utm_campaign: "private",
          registered_content: "private",
          command: "private",
          output: "private",
          error: "private",
          $set: { private_content: "private" },
        },
        ...{
          $set: { private_content: "private" },
          $set_once: { private_content: "private" },
        },
      });
      expect(sanitized?.properties).toEqual(allowed);
      expect(JSON.stringify(sanitized)).not.toContain("private");
    }
    const stopSnapshotProperties = {
      token: "test-ingestion-token",
      distinct_id: "user-123",
      $session_id: "session-123",
      diagnostic_version: 1,
      preparation_outcome: "compacted",
      save_outcome: "acknowledged",
      before_size_bytes: 1600000,
      after_size_bytes: 100000,
      part_count: 260,
      pruned_count: 250,
      frontend_build_commit: "a".repeat(40),
      save_error_code: "message_too_large",
      convex_request_id: "0123456789abcdef",
    };
    const stopSnapshot = config.before_send({
      event: "chat_stop_snapshot_save_outcome",
      properties: {
        ...stopSnapshotProperties,
        $current_url: "private",
        $referrer: "private",
        $pathname: "private",
        $title: "private",
        command: "private",
        output: "private",
        chatId: "private",
        $set: { content: "private" },
      },
      $set: { content: "private" },
      $set_once: { content: "private" },
    });
    expect(stopSnapshot?.properties).toEqual(stopSnapshotProperties);
    expect(JSON.stringify(stopSnapshot)).not.toContain("private");
    const auth = {
      save_auth_v1_request_convex_auth_state: "authenticated",
      save_auth_v1_convex_auth_state: "loading",
      save_auth_v1_request_provider_state: "ready",
      save_auth_v1_provider_state: "token_recovery",
    };
    jest.mocked(getPermittedAnalyticsUserId).mockReturnValue("user-123");
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-123");
    for (const distinct_id of ["user-123", "other"]) {
      const base = {
        ...stopSnapshotProperties,
        distinct_id,
        save_outcome: "rejected",
      };
      const event = config.before_send({
        event: "chat_stop_snapshot_save_outcome",
        properties: { ...base, ...auth, $current_url: "private" },
      });
      expect(event?.properties).toEqual(
        distinct_id === "user-123" ? { ...base, ...auth } : base,
      );
    }
    const diffProperties = {
      token: "test-ingestion-token",
      distinct_id: "user-123",
      $session_id: "session-123",
      diagnostic_version: 1,
      diff_view_instance_id: "opaque-instance",
      stage: "view_rendered",
      view_mode: "original",
      instance_observed_computed_before_view: false,
      hackerai_frontend_build_commit: "a".repeat(40),
    };
    const diff = config.before_send({
      event: "diff_view_diagnostic",
      properties: {
        ...diffProperties,
        $current_url: "private",
        $referrer: "private",
        $title: "private",
        $pathname: "private",
        path: "private",
        content: "private",
        language: "private",
        chatId: "private",
        $set: { content: "private" },
      },
      $set: { content: "private" },
      $set_once: { content: "private" },
    });
    expect(diff?.properties).toEqual(diffProperties);
    expect(JSON.stringify(diff)).not.toContain("private");
    const disposalProperties = {
      diagnostic_version: 1,
      diff_view_instance_id: "opaque-instance",
      stage: "first_modified_editor_disposed",
      instance_observed_computed_before_disposal: false,
      modified_editor_disposed_at: 1794094000000,
      hackerai_frontend_build_commit: "a".repeat(40),
    };
    const disposal = config.before_send({
      event: "diff_view_diagnostic",
      properties: {
        ...disposalProperties,
        $current_url: "private",
        content: "private",
        language: "private",
      },
    });
    expect(disposal?.properties).toEqual(disposalProperties);
    expect(JSON.stringify(disposal)).not.toContain("private");
    const summary = config.before_send({
      event: "desktop_ack_delivery_summary",
      properties: {
        schemaVersion: 2,
        startedCount: 10,
        settledCount: 9,
        pendingAtEnd: 1,
        windowSequence: 0,
        telemetry_sample_rate: 1,
        $current_url: "private",
        commandId: "private",
        chatId: "private",
        $set: { content: "private" },
      },
      $set_once: { content: "private" },
    });
    expect(summary?.properties).toEqual({
      schemaVersion: 2,
      startedCount: 10,
      settledCount: 9,
      pendingAtEnd: 1,
      windowSequence: 0,
      telemetry_sample_rate: 1,
    });
    expect(JSON.stringify(summary)).not.toContain("private");
    const ordinaryEvent = {
      event: "ordinary_event",
      properties: { retained: "value" },
    };
    expect(config.before_send(ordinaryEvent)).toEqual(ordinaryEvent);
    expect(posthog.startSessionRecording).toHaveBeenCalledTimes(1);
    expect(posthog.stopSessionRecording).not.toHaveBeenCalled();
  });

  it("exports only the strict server action context after SDK enrichment", async () => {
    const posthog = {
      __loaded: false,
      init: jest.fn(),
      set_config: jest.fn(),
      opt_in_capturing: jest.fn(),
      has_opted_out_capturing: jest.fn(() => false),
      identify: jest.fn(),
      sessionRecordingStarted: jest.fn(() => false),
      startSessionRecording: jest.fn(),
      stopSessionRecording: jest.fn(),
      reset: jest.fn(),
      opt_out_capturing: jest.fn(),
    };
    jest.mocked(getPermittedAnalyticsUserId).mockReturnValue("user-123");
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-123");
    mockLoadPostHogClient.mockResolvedValue(posthog);
    render(<PostHogProvider analyticsAllowed>child</PostHogProvider>);
    await waitFor(() => expect(posthog.init).toHaveBeenCalledTimes(1));
    const config = posthog.init.mock.calls[0][1] as {
      before_send: (event: unknown) => Record<string, unknown> | null;
    };

    const eventUuid = "0193a5b2-7c41-7a10-8f00-1234567890ab";
    const retained = {
      token: "phc_test",
      distinct_id: "user-123",
      $session_id: "0193a5b2-7c41-7a10-8f00-aaaaaaaaaaaa",
      $lib: "web",
      $lib_version: "1.447.5",
      $is_identified: true,
      server_action_client_diagnostic_version: 1,
      caller: "analytics_consent",
      matched_pattern: "next_unrecognized_action_message",
      reference_shape: "hex42",
      recovery_decision: "locally_handled_no_reload",
      build_state: "measured",
      hackerai_frontend_build_commit: "a".repeat(40),
      attempt_denominator_kind: "caller_settled_prefix",
      caller_settled_attempt_count: 2,
      caller_recognized_rejection_count: 1,
    };
    const accessor = jest.fn(() => "private");
    const enriched = (properties: Record<string, unknown>) => ({
      uuid: eventUuid,
      event: "server_action_client_context",
      properties: Object.defineProperties(
        {
          ...properties,
          $current_url: "https://hackerai.co/c/private?code=private",
          $referrer: "https://target.test/private",
          $pathname: "/c/private",
          $initial_current_url: "https://target.test/private",
          utm_campaign: "private",
          consent: "private",
          stripe_invoice_id: "private",
          renewal_amount: "private",
          $set: { email: "private" },
        },
        {
          // The existing private-page gate reads only URL/path fields first.
          registered_content: { get: accessor, enumerable: true },
          $window_id: { get: accessor, enumerable: true },
        },
      ),
      timestamp: new Date(1_794_094_000_000),
      $set: { email: "private" },
      $set_once: { $initial_referrer: "private" },
      private_top_level: "private",
    });

    const sanitized = config.before_send(enriched(retained));
    expect(sanitized).toEqual({
      uuid: eventUuid,
      event: "server_action_client_context",
      properties: retained,
      timestamp: new Date(1_794_094_000_000),
    });
    expect(JSON.stringify(sanitized)).not.toContain("private");
    expect(accessor).not.toHaveBeenCalled();
    expect(
      config.before_send(enriched({ ...retained, distinct_id: "user-other" })),
    ).toBeNull();
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue(null);
    expect(config.before_send(enriched(retained))).toBeNull();
    jest.mocked(getPermittedAnalyticsUserId).mockReturnValue("user-other");
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-other");
    expect(config.before_send(enriched(retained))).toBeNull();
    jest.mocked(getPermittedAnalyticsUserId).mockImplementation(() => {
      throw new Error("identity unavailable");
    });
    expect(config.before_send(enriched(retained))).toBeNull();
    jest.mocked(getPermittedAnalyticsUserId).mockReturnValue("user-123");
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-123");
    expect(
      config.before_send({
        event: "ordinary_event",
        properties: { retained: "value" },
      }),
    ).toEqual({ event: "ordinary_event", properties: { retained: "value" } });
    expect(
      config.before_send(
        enriched({ ...retained, server_action_client_diagnostic_version: "1" }),
      ),
    ).toBeNull();
    expect(
      config.before_send(
        enriched({ ...retained, recovery_decision: "reload_requested" }),
      ),
    ).toBeNull();

    // The private-page gate still runs before the event-specific projection.
    try {
      expect(
        config.before_send({
          ...enriched(retained),
          properties: {
            ...retained,
            $current_url: "https://hackerai.co/abuse/report",
          },
        }),
      ).toBeNull();
    } finally {
      // That gate blocks replay for the rest of the tab session.
      window.sessionStorage.clear();
    }
  });

  it("exports only the committed owner's strict file action diagnostic", async () => {
    const posthog = {
      __loaded: false,
      init: jest.fn(),
      set_config: jest.fn(),
      opt_in_capturing: jest.fn(),
      has_opted_out_capturing: jest.fn(() => false),
      identify: jest.fn(),
      sessionRecordingStarted: jest.fn(() => false),
      startSessionRecording: jest.fn(),
      stopSessionRecording: jest.fn(),
      reset: jest.fn(),
      opt_out_capturing: jest.fn(),
    };
    jest.mocked(getPermittedAnalyticsUserId).mockReturnValue("user-123");
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-123");
    mockLoadPostHogClient.mockResolvedValue(posthog);
    const view = render(
      <PostHogProvider analyticsAllowed>child</PostHogProvider>,
    );
    await waitFor(() => expect(posthog.init).toHaveBeenCalledTimes(1));
    const { before_send: beforeSend } = posthog.init.mock.calls[0][1] as {
      before_send: (event: unknown) => Record<string, unknown> | null;
    };

    const eventUuid = "0193a5b2-7c41-7a10-8f00-1234567890ab";
    const retained = {
      token: "phc_test",
      distinct_id: "user-123",
      $session_id: "0193a5b2-7c41-7a10-8f00-aaaaaaaaaaaa",
      $lib: "web",
      $is_identified: true,
      file_action_auth_diagnostic_version: 1,
      caller: "computer_sidebar",
      operation: "getFileUrlAction",
      failure_class: "redacted_server_error",
      convex_request_id: "0123456789abcdef",
      request_convex_auth_state: "loading",
      convex_auth_state: "loading",
      request_provider_state: "token_recovery",
      provider_state: "ready",
      request_token_mode: "ordinary",
      request_token_outcome: "cached_fallback",
      request_token_result: "null",
      request_token_age: "lt_10s",
      request_token_context: "same",
      token_mode: "recovery",
      token_outcome: "token",
      token_result: "no_result",
      token_age: "lt_1s",
      token_context: "same",
      token_attempt: "changed",
      input_relation: "same",
      observer_scope_id: "0193a5b2-7c41-7a10-8f00-bbbbbbbbbbbb",
      hackerai_frontend_build_commit: "a".repeat(40),
    };
    const accessor = jest.fn(() => "private");
    const enriched = (properties: Record<string, unknown>) => ({
      uuid: eventUuid,
      event: "file_action_auth_diagnostic",
      properties: Object.defineProperties(
        {
          ...properties,
          $current_url: "https://hackerai.co/c/private?code=private",
          $pathname: "/c/private",
          fileId: "private",
          url: "https://bucket.test/private?X-Amz-Signature=private",
          error_message: "private",
          $set: { email: "private" },
        },
        { registered_content: { get: accessor, enumerable: true } },
      ),
      timestamp: new Date(1_794_094_000_000),
      $set_once: { $initial_referrer: "private" },
    });

    const sanitized = beforeSend(enriched(retained));
    expect(sanitized).toEqual({
      uuid: eventUuid,
      event: "file_action_auth_diagnostic",
      properties: retained,
      timestamp: new Date(1_794_094_000_000),
    });
    expect(JSON.stringify(sanitized)).not.toContain("private");
    expect(accessor).not.toHaveBeenCalled();
    // Queued under another owner, or malformed.
    expect(
      beforeSend(enriched({ ...retained, distinct_id: "user-other" })),
    ).toBeNull();
    expect(
      beforeSend(
        enriched({ ...retained, operation: "generateS3UploadUrlAction" }),
      ),
    ).toBeNull();
    const unrelated = {
      event: "ordinary_event",
      properties: { retained: "value" },
    };
    expect(beforeSend(unrelated)).toEqual({
      event: "ordinary_event",
      properties: { retained: "value" },
    });

    // The private-page gate still runs before the event-specific projection.
    try {
      expect(
        beforeSend({
          ...enriched(retained),
          properties: {
            ...retained,
            $current_url: "https://hackerai.co/abuse/report",
          },
        }),
      ).toBeNull();
    } finally {
      window.sessionStorage.clear();
    }

    // A retained callback after the committed owner switches, before the
    // global analytics identity resets.
    mockUseAuth.mockReturnValue({ user: { id: "user-b" } });
    view.rerender(<PostHogProvider analyticsAllowed>child</PostHogProvider>);
    expect(beforeSend(enriched(retained))).toBeNull();
    expect(beforeSend(unrelated)).toEqual({
      event: "ordinary_event",
      properties: { retained: "value" },
    });
    view.unmount();
  });

  it("exports only the committed owner's strict project create auth diagnostic", async () => {
    const posthog = {
      __loaded: false,
      init: jest.fn(),
      set_config: jest.fn(),
      opt_in_capturing: jest.fn(),
      has_opted_out_capturing: jest.fn(() => false),
      identify: jest.fn(),
      sessionRecordingStarted: jest.fn(() => false),
      startSessionRecording: jest.fn(),
      stopSessionRecording: jest.fn(),
      reset: jest.fn(),
      opt_out_capturing: jest.fn(),
    };
    jest.mocked(getPermittedAnalyticsUserId).mockReturnValue("user-123");
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-123");
    mockLoadPostHogClient.mockResolvedValue(posthog);
    const view = render(
      <PostHogProvider analyticsAllowed>child</PostHogProvider>,
    );
    await waitFor(() => expect(posthog.init).toHaveBeenCalledTimes(1));
    const { before_send: beforeSend } = posthog.init.mock.calls[0][1] as {
      before_send: (event: unknown) => Record<string, unknown> | null;
    };

    const retained = {
      token: "phc_test",
      distinct_id: "user-123",
      project_create_auth_diagnostic_version: 1,
      request_convex_auth_state: "authenticated",
      convex_auth_state: "authenticated",
      request_provider_state: "ready",
      provider_state: "ready",
      request_token_mode: "ordinary",
      request_token_outcome: "token",
      request_token_result: "token",
      request_token_age: "lt_1m",
      request_token_context: "same",
      token_attempt: "same",
    };
    const enriched = (properties: Record<string, unknown>) => ({
      event: "project_create_auth_diagnostic",
      properties: {
        ...properties,
        $current_url: "https://hackerai.co/c/private",
        $pathname: "/c/private",
      },
    });

    const sanitized = beforeSend(enriched(retained));
    expect(sanitized).toEqual({
      event: "project_create_auth_diagnostic",
      properties: retained,
    });
    expect(JSON.stringify(sanitized)).not.toContain("private");
    expect(
      beforeSend(enriched({ ...retained, distinct_id: "user-other" })),
    ).toBeNull();
    view.unmount();
  });

  const mutationAuthFields = {
    request_token_mode: "ordinary",
    request_token_outcome: "token",
    request_token_result: "token",
    request_token_age: "lt_1m",
    request_token_context: "same",
    token_attempt: "same",
  };
  it.each<[string, Record<string, unknown>]>([
    [
      "feedback_create_auth_diagnostic",
      { feedback_create_auth_diagnostic_version: 1, ...mutationAuthFields },
    ],
    [
      "agent_steer_create_auth_diagnostic",
      { agent_steer_create_auth_diagnostic_version: 1, ...mutationAuthFields },
    ],
    [
      "queued_message_steer_auth_diagnostic",
      {
        queued_message_steer_auth_diagnostic_version: 1,
        ...mutationAuthFields,
      },
    ],
    [
      "queued_message_enqueue_auth_diagnostic",
      {
        queued_message_enqueue_auth_diagnostic_version: 1,
        ...mutationAuthFields,
      },
    ],
    [
      "stream_cancel_with_snapshot_auth_diagnostic",
      {
        stream_cancel_with_snapshot_auth_diagnostic_version: 1,
        ...mutationAuthFields,
        hackerai_frontend_build_commit: "a".repeat(40),
      },
    ],
    [
      "stream_cancel_without_snapshot_auth_diagnostic",
      {
        stream_cancel_without_snapshot_auth_diagnostic_version: 1,
        ...mutationAuthFields,
        hackerai_frontend_build_commit: "a".repeat(40),
      },
    ],
    [
      "stream_stop_marker_auth_diagnostic",
      {
        stream_stop_marker_auth_diagnostic_version: 1,
        ...mutationAuthFields,
        hackerai_frontend_build_commit: "a".repeat(40),
      },
    ],
    [
      "remote_control_get_token_auth_diagnostic",
      {
        remote_control_get_token_auth_diagnostic_version: 1,
        ...mutationAuthFields,
      },
    ],
    [
      "chat_edit_save_rejected",
      {
        chat_edit_save_rejected_version: 1,
        convex_request_id: "0123456789abcdef",
      },
    ],
    [
      "chat_persistence_check_rejected",
      {
        chat_persistence_check_rejected_version: 1,
        caller: "retry",
        convex_request_id: "0123456789abcdef",
      },
    ],
    [
      "chat_share_rejected",
      {
        chat_share_rejected_version: 1,
        caller: "manual_retry",
        convex_request_id: "0123456789abcdef",
        hackerai_frontend_build_commit: "a".repeat(40),
      },
    ],
    [
      "chat_share_fork_rejected",
      {
        chat_share_fork_rejected_version: 1,
        convex_request_id: "0123456789abcdef",
        hackerai_frontend_build_commit: "a".repeat(40),
      },
    ],
  ])("exports only the committed owner's strict %s", async (event, fields) => {
    const posthog = {
      __loaded: false,
      init: jest.fn(),
      set_config: jest.fn(),
      opt_in_capturing: jest.fn(),
      has_opted_out_capturing: jest.fn(() => false),
      identify: jest.fn(),
      sessionRecordingStarted: jest.fn(() => false),
      startSessionRecording: jest.fn(),
      stopSessionRecording: jest.fn(),
      reset: jest.fn(),
      opt_out_capturing: jest.fn(),
    };
    jest.mocked(getPermittedAnalyticsUserId).mockReturnValue("user-123");
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-123");
    mockLoadPostHogClient.mockResolvedValue(posthog);
    const view = render(
      <PostHogProvider analyticsAllowed>child</PostHogProvider>,
    );
    await waitFor(() => expect(posthog.init).toHaveBeenCalledTimes(1));
    const { before_send: beforeSend } = posthog.init.mock.calls[0][1] as {
      before_send: (event: unknown) => Record<string, unknown> | null;
    };

    const retained = {
      token: "phc_test",
      distinct_id: "user-123",
      request_convex_auth_state: "authenticated",
      convex_auth_state: "authenticated",
      request_provider_state: "ready",
      provider_state: "ready",
      ...fields,
    };
    const enriched = (properties: Record<string, unknown>) => ({
      event,
      properties: {
        ...properties,
        $current_url: "https://hackerai.co/c/private",
        $pathname: "/c/private",
        chat_id: "private-chat",
      },
    });

    const sanitized = beforeSend(enriched(retained));
    expect(sanitized).toEqual({ event, properties: retained });
    expect(JSON.stringify(sanitized)).not.toContain("private");
    expect(
      beforeSend(enriched({ ...retained, distinct_id: "user-other" })),
    ).toBeNull();
    // A malformed diagnostic is dropped whole, never passed through.
    expect(
      beforeSend(enriched({ ...retained, [`${event}_version`]: 2 })),
    ).toBeNull();
    view.unmount();
  });

  it("exports only the committed owner's strict Agent start 413 diagnostic after SDK enrichment", async () => {
    const posthog = {
      __loaded: false,
      init: jest.fn(),
      set_config: jest.fn(),
      opt_in_capturing: jest.fn(),
      has_opted_out_capturing: jest.fn(() => false),
      identify: jest.fn(),
      sessionRecordingStarted: jest.fn(() => false),
      startSessionRecording: jest.fn(),
      stopSessionRecording: jest.fn(),
      reset: jest.fn(),
      opt_out_capturing: jest.fn(),
    };
    jest.mocked(getPermittedAnalyticsUserId).mockReturnValue("user-123");
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-123");
    mockLoadPostHogClient.mockResolvedValue(posthog);
    const view = render(
      <PostHogProvider analyticsAllowed>child</PostHogProvider>,
    );
    await waitFor(() => expect(posthog.init).toHaveBeenCalledTimes(1));
    const { before_send: beforeSend } = posthog.init.mock.calls[0][1] as {
      before_send: (event: unknown) => Record<string, unknown> | null;
    };

    const eventUuid = "0193a5b2-7c41-7a10-8f00-1234567890ab";
    const retained = {
      token: "phc_test",
      distinct_id: "user-123",
      $session_id: "0193a5b2-7c41-7a10-8f00-aaaaaaaaaaaa",
      $window_id: "0193a5b2-7c41-7a10-8f00-cccccccccccc",
      $lib: "web",
      $lib_version: "1.447.5",
      $is_identified: true,
      agent_start_http413_diagnostic_version: 1,
      http_status: 413,
      request_body_state: "measured",
      request_body_utf8_bytes: 4_718_592,
      app_rejection_marker_state: "absent",
      vercel_error_state: "known",
      platform_request_id_state: "valid",
      platform_request_id: "iad1::8x2kq-1794094000000-0123456789ab",
      build_state: "measured",
      hackerai_frontend_build_commit: "a".repeat(40),
      attempt_denominator_kind: "unmeasured",
    };
    const accessor = jest.fn(() => "private");
    const enriched = (properties: Record<string, unknown>) => ({
      uuid: eventUuid,
      event: "agent_start_http413_diagnostic",
      properties: Object.defineProperties(
        {
          ...properties,
          $current_url: "https://hackerai.co/c/private?code=private",
          $pathname: "/c/private",
          $referrer: "https://private.example/",
          $set: { email: "private" },
          subscription: "private",
          body: '{"messages":[{"text":"private prompt"}]}',
          error: "private",
          response_url: "https://private.vercel.app/api/agent",
          // Forged caller identity; a browser has no native runtime.
          native_app_version: "0.0.99",
          native_platform: "windows",
        },
        { registered_content: { get: accessor, enumerable: true } },
      ),
      timestamp: new Date(1_794_094_000_000),
      $set_once: { $initial_referrer: "private" },
    });

    const sanitized = beforeSend(enriched(retained));
    expect(sanitized).toEqual({
      uuid: eventUuid,
      event: "agent_start_http413_diagnostic",
      properties: retained,
      timestamp: new Date(1_794_094_000_000),
    });
    expect(JSON.stringify(sanitized)).not.toMatch(/private|native_/);
    expect(accessor).not.toHaveBeenCalled();
    // Queued under another owner, or failing the closed schema.
    expect(
      beforeSend(enriched({ ...retained, distinct_id: "user-other" })),
    ).toBeNull();
    expect(beforeSend(enriched({ ...retained, http_status: 403 }))).toBeNull();

    // The private-page gate still runs before the event-specific projection.
    try {
      expect(
        beforeSend({
          ...enriched(retained),
          properties: {
            ...retained,
            $current_url: "https://hackerai.co/abuse/report",
          },
        }),
      ).toBeNull();
    } finally {
      window.sessionStorage.clear();
    }

    // Retained callbacks after consent withdrawal or an owner switch, before
    // the global analytics identity resets.
    view.rerender(
      <PostHogProvider analyticsAllowed={false}>child</PostHogProvider>,
    );
    expect(beforeSend(enriched(retained))).toBeNull();
    view.rerender(<PostHogProvider analyticsAllowed>child</PostHogProvider>);
    mockUseAuth.mockReturnValue({ user: { id: "user-b" } });
    view.rerender(<PostHogProvider analyticsAllowed>child</PostHogProvider>);
    expect(beforeSend(enriched(retained))).toBeNull();
    view.unmount();
  });

  it("exports only the committed owner's strict Desktop operation readiness failure after SDK enrichment", async () => {
    const posthog = {
      __loaded: false,
      init: jest.fn(),
      set_config: jest.fn(),
      opt_in_capturing: jest.fn(),
      has_opted_out_capturing: jest.fn(() => false),
      identify: jest.fn(),
      sessionRecordingStarted: jest.fn(() => false),
      startSessionRecording: jest.fn(),
      stopSessionRecording: jest.fn(),
      reset: jest.fn(),
      opt_out_capturing: jest.fn(),
    };
    jest.mocked(getPermittedAnalyticsUserId).mockReturnValue("user-123");
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-123");
    mockLoadPostHogClient.mockResolvedValue(posthog);
    const view = render(
      <PostHogProvider analyticsAllowed>child</PostHogProvider>,
    );
    await waitFor(() => expect(posthog.init).toHaveBeenCalledTimes(1));
    const { before_send: beforeSend } = posthog.init.mock.calls[0][1] as {
      before_send: (event: unknown) => Record<string, unknown> | null;
    };

    const retained = {
      token: "phc_test",
      distinct_id: "user-123",
      $session_id: "0193a5b2-7c41-7a10-8f00-aaaaaaaaaaaa",
      $lib: "web",
      $lib_version: "1.447.5",
      $is_identified: true,
      state: "error",
      clientSurface: "desktop_bridge",
      source: "operation_channel",
      errorType: "operation_readiness",
      connectionId: "0193a5b2-7c41-7a10-8f00-111111111111",
      operation_readiness_version: 1,
      operation_readiness_phase: "subscription_ready",
      operation_readiness_kind: "command",
      operation_readiness_operation_id: "0193a5b2-7c41-7a10-8f00-222222222222",
      build_state: "measured",
      hackerai_frontend_build_commit: "a".repeat(40),
    };
    const accessor = jest.fn(() => "private");
    const enriched = (properties: Record<string, unknown>) => ({
      uuid: "0193a5b2-7c41-7a10-8f00-333333333333",
      event: "desktop_bridge_relay_error",
      properties: Object.defineProperties(
        {
          ...properties,
          $current_url: "https://hackerai.co/c/private?code=private",
          $pathname: "/c/private",
          $set: { email: "private" },
          error: "private relay reason",
          command: "cat /home/private",
          // Forged caller identity; a browser has no native runtime.
          native_app_version: "0.0.99",
          native_platform: "windows",
        },
        { stack: { get: accessor, enumerable: true } },
      ),
      timestamp: new Date(1_794_094_000_000),
    });

    const sanitized = beforeSend(enriched(retained));
    expect(sanitized).toEqual({
      uuid: "0193a5b2-7c41-7a10-8f00-333333333333",
      event: "desktop_bridge_relay_error",
      properties: retained,
      timestamp: new Date(1_794_094_000_000),
    });
    expect(JSON.stringify(sanitized)).not.toMatch(/private|native_/);
    expect(accessor).not.toHaveBeenCalled();
    // A forged tuple or one queued under another owner is dropped.
    expect(
      beforeSend(enriched({ ...retained, operation_readiness_kind: "shell" })),
    ).toBeNull();
    expect(
      beforeSend(enriched({ ...retained, distinct_id: "user-other" })),
    ).toBeNull();
    // Other relay errors keep their existing shape.
    const relayError = {
      event: "desktop_bridge_relay_error",
      properties: {
        distinct_id: "user-123",
        state: "error",
        errorType: "heartbeat",
        error: "kept",
      },
    };
    expect(beforeSend(relayError)).toEqual(relayError);

    // The private-page gate still runs before the event-specific projection.
    try {
      expect(
        beforeSend({
          ...enriched(retained),
          properties: {
            ...retained,
            $current_url: "https://hackerai.co/abuse/report",
          },
        }),
      ).toBeNull();
    } finally {
      window.sessionStorage.clear();
    }

    // Retained callbacks after consent withdrawal or an owner switch, before
    // the global analytics identity resets.
    view.rerender(
      <PostHogProvider analyticsAllowed={false}>child</PostHogProvider>,
    );
    expect(beforeSend(enriched(retained))).toBeNull();
    view.rerender(<PostHogProvider analyticsAllowed>child</PostHogProvider>);
    mockUseAuth.mockReturnValue({ user: { id: "user-b" } });
    view.rerender(<PostHogProvider analyticsAllowed>child</PostHogProvider>);
    expect(beforeSend(enriched(retained))).toBeNull();
    view.unmount();
  });

  it.each([
    ["withdraws consent", false, { id: "user-123" }],
    ["switches account", true, { id: "user-b" }],
    ["signs out", true, null],
  ] as const)(
    "drops a retained server action context in the commit that %s, before identity resets",
    async (_name, nextAnalyticsAllowed, nextUser) => {
      const posthog = {
        __loaded: false,
        init: jest.fn(),
        set_config: jest.fn(),
        opt_in_capturing: jest.fn(),
        has_opted_out_capturing: jest.fn(() => false),
        identify: jest.fn(),
        sessionRecordingStarted: jest.fn(() => false),
        startSessionRecording: jest.fn(),
        stopSessionRecording: jest.fn(),
        reset: jest.fn(),
        opt_out_capturing: jest.fn(),
      };
      // Global analytics identity is reset only by the provider's passive
      // effect, so it remains the previous owner throughout the new commit.
      jest.mocked(getPermittedAnalyticsUserId).mockReturnValue("user-123");
      jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-123");
      mockLoadPostHogClient.mockResolvedValue(posthog);
      const contextEvent = () => ({
        event: "server_action_client_context",
        properties: {
          token: "phc_test",
          distinct_id: "user-123",
          server_action_client_diagnostic_version: 1,
          caller: "billing_renewal_recovery",
          matched_pattern: "server_action_missing_message",
          reference_shape: "hex42",
          recovery_decision: "locally_handled_no_reload",
          build_state: "unavailable",
          attempt_denominator_kind: "unmeasured",
        },
      });
      const agentStartEvent = () => ({
        event: "agent_start_http413_diagnostic",
        properties: {
          token: "phc_test",
          distinct_id: "user-123",
          agent_start_http413_diagnostic_version: 1,
          http_status: 413,
          request_body_state: "absent",
          app_rejection_marker_state: "absent",
          vercel_error_state: "absent",
          platform_request_id_state: "absent",
          build_state: "unavailable",
          attempt_denominator_kind: "unmeasured",
        },
      });
      const retained: { beforeSend?: (event: unknown) => unknown } = {};
      const layoutResults: unknown[] = [];
      const agentStartResults: unknown[] = [];
      // A parent's layout effect runs after the child provider's layout effects
      // in the same commit and before any passive effect.
      function RetainedBeforeSendCaller({
        children,
      }: {
        children: React.ReactNode;
      }) {
        useLayoutEffect(() => {
          if (retained.beforeSend) {
            layoutResults.push(retained.beforeSend(contextEvent()));
            agentStartResults.push(retained.beforeSend(agentStartEvent()));
          }
        });
        return <>{children}</>;
      }

      const view = render(
        <RetainedBeforeSendCaller>
          <PostHogProvider analyticsAllowed>child</PostHogProvider>
        </RetainedBeforeSendCaller>,
      );
      await waitFor(() => expect(posthog.init).toHaveBeenCalledTimes(1));
      retained.beforeSend = (
        posthog.init.mock.calls[0][1] as {
          before_send: (event: unknown) => unknown;
        }
      ).before_send;

      // Control: an unrelated commit keeps the same allowed owner.
      view.rerender(
        <RetainedBeforeSendCaller>
          <PostHogProvider analyticsAllowed>updated child</PostHogProvider>
        </RetainedBeforeSendCaller>,
      );
      expect(layoutResults).toEqual([
        expect.objectContaining({ event: "server_action_client_context" }),
      ]);
      expect(agentStartResults).toEqual([
        expect.objectContaining({ event: "agent_start_http413_diagnostic" }),
      ]);

      mockUseAuth.mockReturnValue({ user: nextUser });
      view.rerender(
        <RetainedBeforeSendCaller>
          <PostHogProvider analyticsAllowed={nextAnalyticsAllowed}>
            updated child
          </PostHogProvider>
        </RetainedBeforeSendCaller>,
      );
      expect(layoutResults).toHaveLength(2);
      expect(layoutResults[1]).toBeNull();
      expect(agentStartResults).toHaveLength(2);
      expect(agentStartResults[1]).toBeNull();
      // Ordinary events from the retained callback are unchanged.
      expect(
        retained.beforeSend({
          event: "ordinary_event",
          properties: { retained: "value" },
        }),
      ).toEqual({ event: "ordinary_event", properties: { retained: "value" } });
      view.unmount();
    },
  );

  it("adds bounded context through before_send only while identified consent is active", async () => {
    const posthog = {
      __loaded: false,
      init: jest.fn(),
      set_config: jest.fn(),
      opt_in_capturing: jest.fn(),
      has_opted_out_capturing: jest.fn(() => false),
      identify: jest.fn(),
      capture: jest.fn(),
      sessionRecordingStarted: jest.fn(() => false),
      startSessionRecording: jest.fn(),
      stopSessionRecording: jest.fn(),
      reset: jest.fn(),
      opt_out_capturing: jest.fn(),
    };
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-123");
    mockLoadPostHogClient.mockResolvedValue(posthog);
    const view = render(
      <PostHogProvider analyticsAllowed>child</PostHogProvider>,
    );
    await waitFor(() =>
      expect(mockConfirmAuthenticatedAnalyticsUserId).toHaveBeenCalled(),
    );
    window.dispatchEvent(
      new CustomEvent("unhandledrejection", { detail: { reason: undefined } }),
    );
    const entry = {
      type: "UnhandledRejection",
      value: "Non-Error promise rejection captured with value: undefined",
      mechanism: { handled: false, synthetic: true },
    };
    const config = posthog.init.mock.calls[0][1] as {
      before_send: (event: unknown) => any;
    };
    const retained = config.before_send({
      event: "$exception",
      properties: { $exception_list: [entry] },
    });
    expect(retained.properties).toMatchObject({
      hackerai_recent_rejection_count: 1,
    });
    expect(retained.properties.$exception_list).toEqual([entry]);
    expect(posthog.capture).not.toHaveBeenCalled();
    view.rerender(
      <PostHogProvider analyticsAllowed={false}>child</PostHogProvider>,
    );
    expect(getUnhandledRejectionDiagnostics()).toEqual({});
    window.dispatchEvent(
      new CustomEvent("unhandledrejection", { detail: { reason: undefined } }),
    );
    expect(getUnhandledRejectionDiagnostics()).toEqual({});
  });

  it("does not install a rejection observer when SDK loading finishes after unmount", async () => {
    let resolve!: (value: unknown) => void;
    const pending = new Promise((done) => {
      resolve = done;
    });
    mockLoadPostHogClient.mockReturnValue(pending);
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-123");
    const view = render(
      <PostHogProvider analyticsAllowed>child</PostHogProvider>,
    );
    await waitFor(() => expect(mockLoadPostHogClient).toHaveBeenCalled());
    view.unmount();
    const init = jest.fn();
    resolve({ init });
    await pending;
    expect(init).not.toHaveBeenCalled();
    expect(getUnhandledRejectionDiagnostics()).toEqual({});
  });

  it.each(["fr-FR", "es_ES", "invalid locale", "   "])(
    "does not record a paid user's %s session",
    async (locale) => {
      const posthog = {
        __loaded: false,
        init: jest.fn(),
        set_config: jest.fn(),
        opt_in_capturing: jest.fn(),
        has_opted_out_capturing: jest.fn(() => false),
        identify: jest.fn(),
        sessionRecordingStarted: jest.fn(() => false),
        startSessionRecording: jest.fn(),
        stopSessionRecording: jest.fn(),
        reset: jest.fn(),
        opt_out_capturing: jest.fn(),
      };
      mockUseAuth.mockReturnValue({
        user: {
          id: "user-123",
          email: "user@example.com",
          firstName: "Test",
          lastName: "User",
          locale,
        },
      });
      mockLoadPostHogClient.mockResolvedValue(posthog);

      render(
        <PostHogProvider analyticsAllowed>
          <div>child</div>
        </PostHogProvider>,
      );

      await waitFor(() =>
        expect(posthog.stopSessionRecording).toHaveBeenCalledTimes(1),
      );
      expect(posthog.startSessionRecording).not.toHaveBeenCalled();
    },
  );

  it("does not record sessions where analytics consent is required", async () => {
    const posthog = {
      __loaded: false,
      init: jest.fn(),
      set_config: jest.fn(),
      opt_in_capturing: jest.fn(),
      has_opted_out_capturing: jest.fn(() => false),
      identify: jest.fn(),
      sessionRecordingStarted: jest.fn(() => false),
      startSessionRecording: jest.fn(),
      stopSessionRecording: jest.fn(),
      reset: jest.fn(),
      opt_out_capturing: jest.fn(),
    };
    mockLoadPostHogClient.mockResolvedValue(posthog);

    render(
      <PostHogProvider analyticsAllowed consentRequired>
        <div>child</div>
      </PostHogProvider>,
    );

    await waitFor(() =>
      expect(posthog.stopSessionRecording).toHaveBeenCalledTimes(1),
    );
    expect(posthog.startSessionRecording).not.toHaveBeenCalled();
  });

  it("falls back to the primary browser locale when account locale is missing", async () => {
    const languageSpy = jest
      .spyOn(window.navigator, "language", "get")
      .mockReturnValue("en-CA");
    const posthog = {
      __loaded: false,
      init: jest.fn(),
      set_config: jest.fn(),
      opt_in_capturing: jest.fn(),
      has_opted_out_capturing: jest.fn(() => false),
      identify: jest.fn(),
      sessionRecordingStarted: jest.fn(() => false),
      startSessionRecording: jest.fn(),
      stopSessionRecording: jest.fn(),
      reset: jest.fn(),
      opt_out_capturing: jest.fn(),
    };
    mockUseAuth.mockReturnValue({
      user: {
        id: "user-123",
        email: "user@example.com",
        firstName: "Test",
        lastName: "User",
        locale: null,
      },
    });
    mockLoadPostHogClient.mockResolvedValue(posthog);

    try {
      render(
        <PostHogProvider analyticsAllowed>
          <div>child</div>
        </PostHogProvider>,
      );

      await waitFor(() =>
        expect(posthog.startSessionRecording).toHaveBeenCalledTimes(1),
      );
      expect(posthog.stopSessionRecording).not.toHaveBeenCalled();
    } finally {
      languageSpy.mockRestore();
    }
  });

  it("clears the queued analytics identity when the user signs out", () => {
    mockUseAuth.mockReturnValue({ user: null });

    render(
      <PostHogProvider analyticsAllowed>
        <div>child</div>
      </PostHogProvider>,
    );

    expect(mockSetAuthenticatedAnalyticsUserId).toHaveBeenCalledWith(null);
    expect(mockLoadPostHogClient).not.toHaveBeenCalled();
  });

  it("does not initialize or identify PostHog without analytics permission", () => {
    window.localStorage.setItem(
      POSTHOG_IDENTITY_SIGNATURE_STORAGE_KEY,
      "previous-identity",
    );

    render(
      <PostHogProvider analyticsAllowed={false}>
        <div>child</div>
      </PostHogProvider>,
    );

    expect(mockSetAuthenticatedAnalyticsUserId).toHaveBeenCalledWith(null);
    expect(mockLoadPostHogClient).not.toHaveBeenCalled();
    expect(
      window.localStorage.getItem(POSTHOG_IDENTITY_SIGNATURE_STORAGE_KEY),
    ).toBeNull();
  });

  it("stops and clears a loaded PostHog client when consent is withdrawn", () => {
    const posthog = {
      __loaded: true,
      set_config: jest.fn(),
      stopSessionRecording: jest.fn(),
      reset: jest.fn(),
      opt_out_capturing: jest.fn(),
    };
    mockGetPostHogClient.mockReturnValue(posthog);

    render(
      <PostHogProvider analyticsAllowed={false}>
        <div>child</div>
      </PostHogProvider>,
    );

    expect(posthog.stopSessionRecording).toHaveBeenCalledTimes(1);
    expect(posthog.reset).toHaveBeenCalledTimes(1);
    expect(posthog.opt_out_capturing).toHaveBeenCalledTimes(1);
  });

  it("does not resend unchanged person properties across app loads", async () => {
    const posthog = {
      __loaded: false,
      init: jest.fn(),
      set_config: jest.fn(),
      opt_in_capturing: jest.fn(),
      has_opted_out_capturing: jest.fn(() => false),
      identify: jest.fn(),
      sessionRecordingStarted: jest.fn(() => false),
      startSessionRecording: jest.fn(),
      stopSessionRecording: jest.fn(),
      reset: jest.fn(),
      opt_out_capturing: jest.fn(),
    };
    mockUseAuth.mockReturnValue({
      user: {
        id: "user-deduped",
        email: "deduped@example.com",
        firstName: "Deduped",
        lastName: "User",
      },
    });
    const signature = createPostHogIdentitySignature({
      userId: "user-deduped",
      email: "deduped@example.com",
      name: "Deduped User",
      subscription: "pro",
    });
    window.localStorage.setItem(
      POSTHOG_IDENTITY_SIGNATURE_STORAGE_KEY,
      signature,
    );
    mockLoadPostHogClient.mockResolvedValue(posthog);

    render(
      <PostHogProvider analyticsAllowed>
        <div>child</div>
      </PostHogProvider>,
    );

    await waitFor(() => expect(posthog.identify).toHaveBeenCalledTimes(1));
    expect(posthog.identify).toHaveBeenCalledWith("user-deduped", undefined);
  });

  it("sets sanitized first-touch properties once during identification", async () => {
    const posthog = {
      __loaded: false,
      init: jest.fn(),
      set_config: jest.fn(),
      opt_in_capturing: jest.fn(),
      has_opted_out_capturing: jest.fn(() => false),
      identify: jest.fn(),
      sessionRecordingStarted: jest.fn(() => false),
      startSessionRecording: jest.fn(),
      stopSessionRecording: jest.fn(),
      reset: jest.fn(),
      opt_out_capturing: jest.fn(),
    };
    mockLoadPostHogClient.mockResolvedValue(posthog);

    render(
      <PostHogProvider
        analyticsAllowed
        firstTouchAttribution={{
          version: 1,
          source: "github",
          medium: "social",
          campaign: "aug_launch",
          referringDomain: "github.com",
          entrySurface: "home",
          capturedAt: "2026-08-14T12:00:00.000Z",
        }}
      >
        <div>child</div>
      </PostHogProvider>,
    );

    await waitFor(() => expect(posthog.identify).toHaveBeenCalledTimes(1));
    expect(posthog.identify).toHaveBeenCalledWith(
      "user-123",
      {
        email: "user@example.com",
        name: "Test User",
        subscription: "pro",
      },
      {
        acquisition_attribution_version: 1,
        acquisition_source_bucket: "github",
        acquisition_attribution_source: "post_auth_identify",
        referral_link_present: false,
        first_touch_attribution_version: 1,
        first_touch_source: "github",
        first_touch_medium: "social",
        first_touch_campaign: "aug_launch",
        first_touch_referring_domain: "github.com",
        first_touch_entry_surface: "home",
        first_touch_captured_at: "2026-08-14T12:00:00.000Z",
      },
    );
  });

  it("applies exception hooks when the shared client is already initialized", async () => {
    const posthog = {
      __loaded: true,
      init: jest.fn(),
      set_config: jest.fn(),
      opt_in_capturing: jest.fn(),
      has_opted_out_capturing: jest.fn(() => false),
      identify: jest.fn(),
      sessionRecordingStarted: jest.fn(() => false),
      startSessionRecording: jest.fn(),
      stopSessionRecording: jest.fn(),
      reset: jest.fn(),
      opt_out_capturing: jest.fn(),
    };
    mockLoadPostHogClient.mockResolvedValue(posthog);

    render(
      <PostHogProvider analyticsAllowed>
        <div>child</div>
      </PostHogProvider>,
    );

    await waitFor(() => expect(posthog.set_config).toHaveBeenCalledTimes(1));

    expect(posthog.init).not.toHaveBeenCalled();
    expect(posthog.set_config).toHaveBeenCalledWith(
      expect.objectContaining({
        before_send: expect.any(Function),
        capture_exceptions: {
          capture_unhandled_errors: true,
          capture_unhandled_rejections: true,
          capture_console_errors: false,
        },
      }),
    );
  });
});

describe("X referral consent and identity continuity", () => {
  function client(restoredUser?: string) {
    let identified: string | undefined = restoredUser;
    let distinctId = restoredUser ?? "anonymous-x-visitor";
    const posthog = {
      __loaded: false,
      init: jest.fn(() => {
        posthog.__loaded = true;
      }),
      set_config: jest.fn(),
      get_property: jest.fn(() => identified),
      get_distinct_id: jest.fn(() => distinctId),
      capture: jest.fn(() => ({})),
      opt_in_capturing: jest.fn(),
      has_opted_out_capturing: jest.fn(() => false),
      identify: jest.fn((id: string) => {
        identified = id;
        distinctId = id;
      }),
      sessionRecordingStarted: jest.fn(() => false),
      startSessionRecording: jest.fn(),
      stopSessionRecording: jest.fn(),
      reset: jest.fn(() => {
        identified = undefined;
        distinctId = "new-anonymous";
      }),
      opt_out_capturing: jest.fn(),
    };
    return posthog;
  }
  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    document.cookie = "hackerai_partner_visit=; Path=/; Max-Age=0";
    mockUseAuth.mockReturnValue({ user: null });
    mockUseGlobalState.mockReturnValue({ subscription: "free" });
    mockGetPostHogClient.mockReturnValue(null);
    jest
      .spyOn(document, "referrer", "get")
      .mockReturnValue("https://t.co/post");
    jest.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0");
  });
  afterEach(() => jest.restoreAllMocks());

  it.each([false, true])(
    "captures partner arrivals with isolated funnel identity (signed in: %s)",
    async (signedIn) => {
      jest.spyOn(document, "referrer", "get").mockReturnValue("");
      const visitorId = "00000000-0000-4000-8000-000000000001";
      document.cookie = `hackerai_partner_visit=${encodeURIComponent(
        JSON.stringify({
          code: "medusa",
          visitorId,
          visitId: "00000000-0000-4000-8000-000000000002",
          timestamp: Date.now(),
          environment: "preview",
        }),
      )}; Path=/`;
      if (signedIn)
        mockUseAuth.mockReturnValue({ user: { id: "existing-user" } });
      const posthog = client(signedIn ? "existing-user" : undefined);
      mockLoadPostHogClient.mockResolvedValue(posthog);
      const view = render(
        <PostHogProvider analyticsAllowed>content</PostHogProvider>,
      );
      await waitFor(() => expect(posthog.capture).toHaveBeenCalledTimes(1));
      expect(posthog.capture).toHaveBeenCalledWith(
        "influencer_link_visited",
        expect.objectContaining({
          distinct_id: `influencer-visitor:${visitorId}`,
          influencer_code: "medusa",
        }),
        expect.anything(),
      );
      expect(posthog.get_distinct_id()).toBe(
        signedIn ? "existing-user" : "anonymous-x-visitor",
      );
      const config = (
        posthog.init.mock.calls as unknown as [
          string,
          { before_send: (event: unknown) => unknown },
        ][]
      )[0][1];
      expect(
        config.before_send({
          event: "influencer_link_visited",
          properties: {
            distinct_id: `influencer-visitor:${visitorId}`,
            $process_person_profile: true,
            $user_id: "existing-user",
            $current_url: "private",
          },
          $set: { email: "private" },
        }),
      ).toEqual({
        event: "influencer_link_visited",
        properties: {
          distinct_id: `influencer-visitor:${visitorId}`,
          $process_person_profile: false,
          $geoip_disable: true,
        },
      });
      view.unmount();
      render(<PostHogProvider analyticsAllowed>content</PostHogProvider>);
      await waitFor(() => expect(posthog.capture).toHaveBeenCalledTimes(1));
    },
  );

  it("preserves a pending arrival while consent is resolving, then captures after allowance", async () => {
    jest.spyOn(document, "referrer", "get").mockReturnValue("");
    document.cookie = `hackerai_partner_visit=${encodeURIComponent(
      JSON.stringify({
        code: "medusa",
        visitorId: "00000000-0000-4000-8000-000000000001",
        visitId: "00000000-0000-4000-8000-000000000002",
        timestamp: Date.now(),
        environment: "preview",
      }),
    )}; Path=/`;
    const posthog = client();
    mockLoadPostHogClient.mockResolvedValue(posthog);
    const view = render(
      <PostHogProvider analyticsAllowed={false}>content</PostHogProvider>,
    );
    expect(mockLoadPostHogClient).not.toHaveBeenCalled();
    expect(document.cookie).toContain("hackerai_partner_visit=");
    view.rerender(<PostHogProvider analyticsAllowed>content</PostHogProvider>);
    await waitFor(() => expect(posthog.capture).toHaveBeenCalledTimes(1));
  });

  it("clears a pending partner visit without loading analytics when consent is denied", () => {
    document.cookie = "hackerai_partner_visit=pending; Path=/";
    render(
      <PostHogProvider analyticsAllowed={false} consentDeclined>
        content
      </PostHogProvider>,
    );
    expect(document.cookie).not.toContain("hackerai_partner_visit=");
    expect(mockLoadPostHogClient).not.toHaveBeenCalled();
  });

  it("waits for consent, captures only a referral, and preserves its identity into signup", async () => {
    const posthog = client();
    mockLoadPostHogClient.mockResolvedValue(posthog);
    const view = render(
      <PostHogProvider analyticsAllowed={false}>content</PostHogProvider>,
    );
    expect(mockLoadPostHogClient).not.toHaveBeenCalled();
    view.rerender(<PostHogProvider analyticsAllowed>content</PostHogProvider>);
    await waitFor(() => expect(posthog.capture).toHaveBeenCalledTimes(1));
    expect(posthog.identify).not.toHaveBeenCalled();
    expect(posthog.startSessionRecording).not.toHaveBeenCalled();
    const config = (
      posthog.init.mock.calls as unknown as [
        string,
        { before_send: (event: unknown) => unknown },
      ][]
    )[0][1];
    expect(
      config.before_send({
        event: "$exception",
        properties: { message: "private" },
      }),
    ).toBeNull();
    expect(
      config.before_send({ event: "pricing_viewed", properties: {} }),
    ).toBeNull();

    mockGetPostHogClient.mockReturnValue(posthog);
    mockUseAuth.mockReturnValue({
      user: { id: "new-signup", email: "new@example.com" },
    });
    view.rerender(<PostHogProvider analyticsAllowed>content</PostHogProvider>);
    await waitFor(() =>
      expect(posthog.identify).toHaveBeenCalledWith(
        "new-signup",
        expect.anything(),
      ),
    );
    expect(posthog.reset).not.toHaveBeenCalled();
    expect(posthog.opt_out_capturing).not.toHaveBeenCalled();
    expect(posthog.capture).toHaveBeenCalledTimes(1);
    expect(mockConfirmAuthenticatedAnalyticsUserId).toHaveBeenCalledWith(
      "new-signup",
    );
  });

  it("keeps an anonymous identity on subsequent direct pages", async () => {
    const posthog = client();
    posthog.__loaded = true;
    mockGetPostHogClient.mockReturnValue(posthog);
    jest
      .spyOn(document, "referrer", "get")
      .mockReturnValue("https://hackerai.co/");
    render(<PostHogProvider analyticsAllowed>content</PostHogProvider>);
    expect(posthog.reset).not.toHaveBeenCalled();
    expect(posthog.opt_out_capturing).not.toHaveBeenCalled();
    expect(posthog.capture).not.toHaveBeenCalled();
    expect(mockLoadPostHogClient).not.toHaveBeenCalled();
  });

  it("resets a restored signed-out account before capturing a new visitor", async () => {
    const posthog = client("previous-account");
    mockLoadPostHogClient.mockResolvedValue(posthog);
    render(<PostHogProvider analyticsAllowed>content</PostHogProvider>);
    await waitFor(() => expect(posthog.capture).toHaveBeenCalledTimes(1));
    expect(posthog.reset).toHaveBeenCalledTimes(1);
    expect(posthog.get_distinct_id()).toBe("new-anonymous");
    expect(posthog.reset.mock.invocationCallOrder[0]).toBeLessThan(
      posthog.capture.mock.invocationCallOrder[0],
    );
    expect(posthog.identify).not.toHaveBeenCalled();
  });
});

describe("checkout recovery email click-through", () => {
  const { checkoutRecoveryResumeUrl } =
    require("@/lib/checkout-recovery-mail") as typeof import("@/lib/checkout-recovery-mail");
  const originalFetch = global.fetch;
  const fetchMock = jest.fn<typeof fetch>(() =>
    Promise.resolve({ ok: true } as Response),
  );
  const sentProperties = (call = 0) =>
    JSON.parse(String(fetchMock.mock.calls[call][1]?.body)).batch[0].properties;
  const landFromEmail = (plan: string) => {
    const url = new URL(checkoutRecoveryResumeUrl("https://hackerai.co", plan));
    window.history.replaceState(
      {},
      "",
      `${url.pathname}${url.search}${url.hash}`,
    );
  };

  beforeEach(() => {
    jest.clearAllMocks();
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true } as Response);
    global.fetch = fetchMock;
    sessionStorage.clear();
    mockUseAuth.mockReturnValue({ user: null });
    mockGetPostHogClient.mockReturnValue(null);
    // The SDK never finishes loading: the click must not depend on it.
    mockLoadPostHogClient.mockReturnValue(new Promise(() => {}));
    jest.spyOn(document, "referrer", "get").mockReturnValue("");
    jest.spyOn(navigator, "userAgent", "get").mockReturnValue("Mozilla/5.0");
  });
  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
    window.history.replaceState({}, "", "/");
  });

  it("sends a signed-out Team arrival before a child sign-in redirect, without the SDK", () => {
    landFromEmail("team-yearly-plan");
    let fetchesAtRedirect = -1;
    // Like HomePageClient: a passive effect leaves for sign-in immediately.
    function SignInRedirect() {
      useEffect(() => {
        fetchesAtRedirect = fetchMock.mock.calls.length;
        window.history.replaceState({}, "", "/signup?intent=pricing");
      }, []);
      return null;
    }
    render(
      <PostHogProvider analyticsAllowed>
        <SignInRedirect />
      </PostHogProvider>,
    );

    expect(fetchesAtRedirect).toBe(1);
    expect(mockLoadPostHogClient).not.toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://us.i.posthog.com/i/v0/e/");
    expect(init).toMatchObject({
      method: "POST",
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      keepalive: true,
    });
    expect(sentProperties()).toEqual({
      token: "phc_test",
      distinct_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
      recovery_plan_scope: "team",
      recovery_click_version: 1,
      $process_person_profile: false,
      $geoip_disable: true,
    });
  });

  it("sends nothing without consent, touches no click storage, and does not replay after navigating away", () => {
    landFromEmail("pro-monthly-plan");
    const getItem = jest.spyOn(Storage.prototype, "getItem");
    const setItem = jest.spyOn(Storage.prototype, "setItem");
    const view = render(
      <PostHogProvider analyticsAllowed={false}>content</PostHogProvider>,
    );
    const clickKeys = [...getItem.mock.calls, ...setItem.mock.calls].filter(
      ([key]) => key.includes("checkout-recovery"),
    );
    expect(clickKeys).toEqual([]);

    window.history.replaceState({}, "", "/c/next-chat");
    view.rerender(<PostHogProvider analyticsAllowed>content</PostHogProvider>);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends a signed-in arrival once with the account id across rerender and same-tab reload", () => {
    landFromEmail("pro-monthly-plan");
    mockUseAuth.mockReturnValue({ user: { id: "recovery-member" } });
    const view = render(
      <PostHogProvider analyticsAllowed>content</PostHogProvider>,
    );
    view.rerender(<PostHogProvider analyticsAllowed>other</PostHogProvider>);
    view.unmount();
    render(<PostHogProvider analyticsAllowed>content</PostHogProvider>);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(sentProperties()).toMatchObject({
      distinct_id: "recovery-member",
      recovery_plan_scope: "individual",
    });
  });

  it("does not throw or resend after sign-in when storage is blocked and fetch fails", () => {
    landFromEmail("pro-monthly-plan");
    for (const method of ["getItem", "setItem", "removeItem"] as const)
      jest.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new Error("SecurityError");
      });
    fetchMock.mockImplementation(() => {
      throw new TypeError("blocked");
    });
    const view = render(
      <PostHogProvider analyticsAllowed>content</PostHogProvider>,
    );
    mockUseAuth.mockReturnValue({ user: { id: "recovery-signup" } });
    view.rerender(<PostHogProvider analyticsAllowed>content</PostHogProvider>);

    expect(view.container.textContent).toBe("content");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("abuse reporting replay privacy", () => {
  afterEach(() => {
    window.history.replaceState({}, "", "/");
    window.sessionStorage.clear();
  });
  it("stops paid replay on entry and rejects delayed URL-less snapshots after exit and reload", async () => {
    window.history.replaceState({}, "", "/");
    window.sessionStorage.clear();
    mockUseAuth.mockReturnValue({
      user: {
        id: "paid-fixture",
        email: "fixture@example.test",
        locale: "en-US",
      },
    });
    mockUseGlobalState.mockReturnValue({ subscription: "pro" });
    const posthog = {
      __loaded: true,
      set_config: jest.fn(),
      init: jest.fn(),
      get_property: jest.fn(),
      has_opted_out_capturing: () => false,
      identify: jest.fn(),
      sessionRecordingStarted: () => false,
      startSessionRecording: jest.fn(),
      stopSessionRecording: jest.fn(),
      reset: jest.fn(),
      opt_out_capturing: jest.fn(),
    };
    mockGetPostHogClient.mockReturnValue(posthog);
    mockLoadPostHogClient.mockResolvedValue(posthog);
    const view = render(
      <PostHogProvider analyticsAllowed>
        <div>ordinary page</div>
      </PostHogProvider>,
    );
    await waitFor(() =>
      expect(posthog.startSessionRecording).toHaveBeenCalledTimes(1),
    );
    const before = posthog.set_config.mock.calls.at(-1)![0] as {
      before_send: (event: unknown) => unknown;
    };
    window.history.pushState({}, "", "/abuse");
    view.rerender(
      <PostHogProvider analyticsAllowed>
        <div className="ph-no-capture">receipt and private evidence</div>
      </PostHogProvider>,
    );
    await waitFor(() =>
      expect(posthog.stopSessionRecording).toHaveBeenCalled(),
    );
    expect(posthog.set_config).toHaveBeenCalledWith(
      expect.objectContaining({
        disable_session_recording: true,
        capture_exceptions: false,
      }),
    );
    window.history.pushState({}, "", "/");
    view.rerender(
      <PostHogProvider analyticsAllowed>
        <div>ordinary page again</div>
      </PostHogProvider>,
    );
    await waitFor(() =>
      expect(posthog.set_config.mock.calls.at(-1)![0]).toHaveProperty(
        "capture_exceptions.capture_unhandled_errors",
        true,
      ),
    );
    const delayed = {
      event: "$snapshot",
      properties: { $snapshot_data: ["synthetic buffered recording"] },
    };
    expect(before.before_send(delayed)).toBeNull();
    expect(
      (posthog.set_config.mock.calls.at(-1)![0] as typeof before).before_send(
        delayed,
      ),
    ).toBeNull();
    expect(posthog.startSessionRecording).toHaveBeenCalledTimes(1);
    view.unmount();
    render(
      <PostHogProvider analyticsAllowed>
        <div>new document in same tab</div>
      </PostHogProvider>,
    );
    await waitFor(() =>
      expect(posthog.stopSessionRecording.mock.calls.length).toBeGreaterThan(1),
    );
    expect(posthog.startSessionRecording).toHaveBeenCalledTimes(1);
  });
});

describe("Desktop runtime identity", () => {
  const originalBuild = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
  const identity = {
    native_app_version: "0.0.74",
    native_platform: "darwin",
    hackerai_frontend_build_commit: "a".repeat(40),
  };
  const sdk = () => ({
    __loaded: false,
    init: jest.fn(),
    set_config: jest.fn(),
    opt_in_capturing: jest.fn(),
    has_opted_out_capturing: jest.fn(() => false),
    identify: jest.fn(),
    sessionRecordingStarted: jest.fn(() => false),
    startSessionRecording: jest.fn(),
    stopSessionRecording: jest.fn(),
    reset: jest.fn(),
    opt_out_capturing: jest.fn(),
  });
  type BeforeSend = (event: unknown) => {
    event?: string;
    properties?: Record<string, unknown>;
  } | null;

  beforeAll(() => {
    // Natively injected before page scripts; no Desktop bridge is started.
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {},
    });
    Object.defineProperty(window, "__TAURI_OS_PLUGIN_INTERNALS__", {
      configurable: true,
      value: { platform: "macos", version: "private-os", arch: "aarch64" },
    });
  });

  beforeEach(() => {
    process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = "A".repeat(40);
    mockNativeInvoke.mockImplementation(async (command) =>
      command === "plugin:app|version" ? "0.0.74" : undefined,
    );
    mockUseAuth.mockReturnValue({
      user: { id: "user-123", email: "user@example.com", locale: "en-US" },
    });
    mockUseGlobalState.mockReturnValue({ subscription: "pro" });
    mockGetPostHogClient.mockReturnValue(null);
  });

  afterEach(() => {
    window.history.replaceState({}, "", "/");
    window.sessionStorage.clear();
  });

  afterAll(() => {
    delete (window as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    delete (window as { __TAURI_OS_PLUGIN_INTERNALS__?: unknown })
      .__TAURI_OS_PLUGIN_INTERNALS__;
    if (originalBuild === undefined) {
      delete process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
    } else {
      process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = originalBuild;
    }
  });

  async function renderDesktop() {
    const posthog = sdk();
    mockLoadPostHogClient.mockResolvedValue(posthog);
    const view = render(
      <PostHogProvider analyticsAllowed>child</PostHogProvider>,
    );
    await waitFor(() => expect(posthog.init).toHaveBeenCalledTimes(1));
    const { before_send } = posthog.init.mock.calls[0][1] as {
      before_send: BeforeSend;
    };
    // The provider started the lookup; wait for that same bounded promise.
    const { startDesktopRuntimeIdentityLookup } =
      require("@/lib/analytics/desktop-runtime-identity") as typeof import("@/lib/analytics/desktop-runtime-identity");
    await startDesktopRuntimeIdentityLookup();
    return { posthog, view, beforeSend: before_send };
  }

  it("waits for the bounded native identity lookup before enabling startup capture", async () => {
    let answer!: (version: string) => void;
    mockNativeInvoke.mockReturnValue(
      new Promise((resolve) => {
        answer = resolve;
      }),
    );
    const posthog = sdk();
    mockLoadPostHogClient.mockResolvedValue(posthog);
    render(<PostHogProvider analyticsAllowed>child</PostHogProvider>);
    await waitFor(() =>
      expect(mockNativeInvoke).toHaveBeenCalledWith("plugin:app|version"),
    );
    const prematurelyEnabled = posthog.init.mock.calls.length;
    answer("0.0.74");
    await waitFor(() => expect(posthog.init).toHaveBeenCalledTimes(1));
    expect(prematurelyEnabled).toBe(0);
    const { before_send } = posthog.init.mock.calls[0][1] as {
      before_send: BeforeSend;
    };
    expect(
      before_send({ event: "$exception", properties: {} })?.properties,
    ).toMatchObject(identity);
  });

  it("attributes automatic exceptions after URL sanitization and enrichment", async () => {
    const { beforeSend } = await renderDesktop();
    const exception = beforeSend({
      event: "$exception",
      properties: {
        $current_url: "https://hackerai.co/c/chat?token=PRIVATE",
        $exception_list: [
          {
            type: "Error",
            value: "Desktop startup failed",
            mechanism: { handled: false, synthetic: false },
          },
        ],
        native_app_version: "PRIVATE",
        native_platform: "PRIVATE",
        hackerai_frontend_build_commit: "PRIVATE",
      },
    });
    expect(exception?.properties).toMatchObject({
      ...identity,
      $current_url: "https://hackerai.co/c/chat",
      hackerai_exception_category: "unknown",
    });
    expect(JSON.stringify(exception)).not.toContain("PRIVATE");
  });

  it("adds only the fresh measured identity to the strict Agent start 413 diagnostic", async () => {
    jest.mocked(getPermittedAnalyticsUserId).mockReturnValue("user-123");
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-123");
    try {
      const { beforeSend, view } = await renderDesktop();
      const retained = {
        token: "phc_test",
        distinct_id: "user-123",
        $session_id: "0193a5b2-7c41-7a10-8f00-aaaaaaaaaaaa",
        $lib: "web",
        agent_start_http413_diagnostic_version: 1,
        http_status: 413,
        request_body_state: "unmeasured_unsupported",
        app_rejection_marker_state: "known",
        vercel_error_state: "absent",
        platform_request_id_state: "invalid",
        build_state: "measured",
        hackerai_frontend_build_commit: "a".repeat(40),
        attempt_denominator_kind: "unmeasured",
      };
      const sent = beforeSend({
        event: "agent_start_http413_diagnostic",
        properties: {
          ...retained,
          $current_url: "https://hackerai.co/c/PRIVATE",
          $set: { email: "PRIVATE" },
          body: "PRIVATE",
          // Forged caller or SDK identity is replaced by measured values.
          native_app_version: "0.0.99",
          native_platform: "windows",
          native_os_version: "PRIVATE",
        },
      });
      expect(sent?.properties).toEqual({ ...retained, ...identity });
      expect(JSON.stringify(sent)).not.toMatch(/PRIVATE|0\.0\.99|windows/);
      view.unmount();
    } finally {
      jest.mocked(getPermittedAnalyticsUserId).mockReturnValue(null);
      jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue(null);
    }
  });

  it("adds only the fresh measured identity to the strict operation readiness failure", async () => {
    jest.mocked(getPermittedAnalyticsUserId).mockReturnValue("user-123");
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-123");
    try {
      const { beforeSend, view } = await renderDesktop();
      const retained = {
        token: "phc_test",
        distinct_id: "user-123",
        $session_id: "0193a5b2-7c41-7a10-8f00-aaaaaaaaaaaa",
        $lib: "web",
        state: "error",
        clientSurface: "desktop_bridge",
        source: "operation_channel",
        errorType: "operation_readiness",
        connectionId: "0193a5b2-7c41-7a10-8f00-111111111111",
        operation_readiness_version: 1,
        operation_readiness_phase: "readiness_publish",
        operation_readiness_kind: "pty",
        operation_readiness_operation_id:
          "0193a5b2-7c41-7a10-8f00-222222222222",
        build_state: "measured",
        hackerai_frontend_build_commit: "a".repeat(40),
      };
      const sent = beforeSend({
        event: "desktop_bridge_relay_error",
        properties: {
          ...retained,
          $current_url: "https://hackerai.co/c/PRIVATE",
          error: "PRIVATE",
          // Forged caller or SDK identity is replaced by measured values.
          native_app_version: "0.0.99",
          native_platform: "windows",
          native_os_version: "PRIVATE",
        },
      });
      expect(sent?.properties).toEqual({ ...retained, ...identity });
      expect(JSON.stringify(sent)).not.toMatch(/PRIVATE|0\.0\.99|windows/);
      view.unmount();
    } finally {
      jest.mocked(getPermittedAnalyticsUserId).mockReturnValue(null);
      jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue(null);
    }
  });

  it("sends the committed owner's closed stream cancel nonconfirmation once, outside the SDK queue", async () => {
    jest.mocked(getPermittedAnalyticsUserId).mockReturnValue("user-123");
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-123");
    const originalFetch = global.fetch;
    const fetchMock = jest.fn<typeof fetch>(() =>
      Promise.resolve({ ok: false, status: 503 } as Response),
    );
    global.fetch = fetchMock;
    try {
      const { beforeSend, view } = await renderDesktop();
      const retained = {
        token: "phc_test",
        distinct_id: "user-123",
        $session_id: "0193a5b2-7c41-7a10-8f00-aaaaaaaaaaaa",
        $lib: "web",
        version: 1,
        command_id: "0193a5b2-7c41-7a10-8f00-222222222222",
        caller: "relay_command_cancel",
        outcome: "invoke_rejected",
        hackerai_frontend_build_commit: "a".repeat(40),
      };
      const uuid = "0193a5b2-7c41-7a10-8f00-333333333333";
      const enriched = (properties: Record<string, unknown> = {}) => ({
        uuid,
        event: "desktop_stream_cancel_nonconfirmation",
        properties: {
          ...retained,
          $current_url: "https://hackerai.co/c/PRIVATE",
          $referrer: "https://PRIVATE.example/",
          chatId: "PRIVATE",
          error: "PRIVATE",
          native_app_version: "0.0.99",
          native_platform: "windows",
          ...properties,
        },
        $set: { email: "PRIVATE" },
        timestamp: new Date(1_794_094_000_000),
      });
      const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

      // The SDK receives null, so it never queues, batches or retries it.
      expect(beforeSend(enriched())).toBeNull();
      // Exactly one request, started synchronously inside before_send.
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe("https://us.i.posthog.com/i/v0/e/");
      expect(init).toEqual({
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: expect.any(String),
        mode: "cors",
        credentials: "omit",
        referrerPolicy: "no-referrer",
        cache: "no-store",
        redirect: "error",
        keepalive: false,
        signal: expect.any(AbortSignal),
      });
      // The pinned SDK's capture body; measured runtime identity is applied
      // after the strict projection, as for every Desktop event.
      expect(JSON.parse(init!.body as string)).toEqual({
        api_key: "phc_test",
        batch: [
          {
            uuid,
            event: "desktop_stream_cancel_nonconfirmation",
            properties: { ...retained, ...identity },
            timestamp: new Date(1_794_094_000_000).toISOString(),
          },
        ],
        sent_at: expect.any(String),
      });
      expect(init!.body).not.toMatch(/PRIVATE|0\.0\.99|windows/);
      // A 503 response is never retried.
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // A rejected request is swallowed and never retried either.
      fetchMock.mockImplementationOnce(() =>
        Promise.reject(new Error("offline")),
      );
      expect(beforeSend(enriched())).toBeNull();
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // A forged field or another carrier owner never dispatches.
      expect(beforeSend(enriched({ caller: "pty_kill" }))).toBeNull();
      expect(beforeSend(enriched({ distinct_id: "user-other" }))).toBeNull();
      // Unrelated events keep going to the SDK and never dispatch directly.
      expect(
        beforeSend({ event: "pricing_viewed", properties: {} }),
      ).not.toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Withdrawal aborts an in-flight fetch and blocks retained callbacks.
      fetchMock.mockImplementationOnce(
        (_, options) =>
          new Promise((_, reject) => {
            options?.signal?.addEventListener("abort", () =>
              reject(new Error("aborted")),
            );
          }),
      );
      expect(beforeSend(enriched())).toBeNull();
      const pending = fetchMock.mock.calls[2][1]?.signal;
      expect(pending?.aborted).toBe(false);
      view.rerender(
        <PostHogProvider analyticsAllowed={false}>child</PostHogProvider>,
      );
      expect(pending?.aborted).toBe(true);
      expect(beforeSend(enriched())).toBeNull();
      await flush();
      expect(fetchMock).toHaveBeenCalledTimes(3);
      view.unmount();
    } finally {
      global.fetch = originalFetch;
      jest.mocked(getPermittedAnalyticsUserId).mockReturnValue(null);
      jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue(null);
    }
  });

  it("keeps identity through the strict ACK projections and preserves a valid send receipt", async () => {
    const { beforeSend } = await renderDesktop();
    const ack = {
      token: "phc_test",
      distinct_id: "user-123",
      schemaVersion: 2,
      outputProtocol: "ack-v1",
      connectionId: "connection-123",
      commandId: "command-123",
      telemetry_sample_rate: 1,
      terminalAcknowledged: true,
      durationMs: 2000,
    };
    const leaked = {
      $current_url: "https://target.test/PRIVATE",
      command: "PRIVATE",
      error: "PRIVATE",
      // Valid-looking but unreceipted caller identity is not trusted.
      native_app_version: "0.0.99",
      native_platform: "windows",
    };
    for (const final of [
      {
        outcome: "acknowledged",
        reason: "terminal_ack",
        terminalType: "error",
      },
      { outcome: "acknowledged", reason: "terminal_ack", terminalExitCode: 2 },
      { outcome: "incomplete", reason: "deadline_exceeded" },
    ]) {
      const sent = beforeSend({
        event: "desktop_ack_command_settled",
        properties: { ...ack, ...final, ...leaked },
        $set: { email: "PRIVATE" },
      });
      expect(sent?.properties).toEqual({ ...ack, ...final, ...identity });
      expect(JSON.stringify(sent)).not.toContain("PRIVATE");
    }

    const receipt = {
      native_authorization_diagnostic_version: 1,
      native_authorization_send_timeout: false,
      native_authorization_send_connect: true,
      native_authorization_send_request: false,
      native_authorization_send_elapsed_ms: 42,
      native_authorization_origin_class: "canonical_production",
      native_app_version: "0.0.73",
      native_platform: "linux",
    };
    const terminalError = {
      ...ack,
      outcome: "acknowledged",
      reason: "terminal_ack",
      terminalType: "error",
    };
    expect(
      beforeSend({
        event: "desktop_ack_command_settled",
        properties: { ...terminalError, ...receipt },
      })?.properties,
    ).toEqual({
      ...terminalError,
      ...receipt,
      hackerai_frontend_build_commit: "a".repeat(40),
    });

    const counts = {
      schemaVersion: 2,
      startedCount: 10,
      settledCount: 10,
      terminalErrorCount: 0,
      pendingAtEnd: 0,
      telemetry_sample_rate: 1,
    };
    const summary = beforeSend({
      event: "desktop_ack_delivery_summary",
      properties: { ...counts, ...leaked, $set: { content: "PRIVATE" } },
    });
    expect(summary?.properties).toEqual({ ...counts, ...identity });
  });

  it("does not bypass private-page, expected-noise or consent suppression", async () => {
    const { posthog, view, beforeSend } = await renderDesktop();
    const exception = (value: string, url = "https://hackerai.co/c/chat") => ({
      event: "$exception",
      properties: {
        $current_url: url,
        $exception_list: [{ type: "Error", value }],
      },
    });
    expect(
      beforeSend(
        exception("Desktop failure", "https://hackerai.co/abuse/report"),
      ),
    ).toBeNull();
    expect(
      beforeSend(
        exception(
          "ResizeObserver loop completed with undelivered notifications.",
        ),
      ),
    ).toBeNull();

    posthog.__loaded = true;
    mockGetPostHogClient.mockReturnValue(posthog);
    view.rerender(
      <PostHogProvider analyticsAllowed={false}>child</PostHogProvider>,
    );
    const withdrawn = posthog.set_config.mock.calls.at(-1)![0] as {
      before_send: BeforeSend;
    };
    expect(withdrawn.before_send(exception("Desktop failure"))).toBeNull();
    expect(posthog.opt_out_capturing).toHaveBeenCalledTimes(1);
  });

  it("adds closed capture structure only to retained exceptions behind the existing guards", async () => {
    const { posthog, view, beforeSend } = await renderDesktop();
    const transport = (url: string, frames?: unknown[]) => ({
      event: "$exception",
      properties: {
        $current_url: url,
        $exception_list: [
          {
            type: "TypeError",
            value: "Load failed",
            mechanism: { handled: false, synthetic: false },
            ...(frames ? { stacktrace: { frames } } : {}),
          },
        ],
        hackerai_exception_capture_list_shape: "PRIVATE",
        hackerai_exception_capture_raw_value: "PRIVATE",
      },
    });
    const appFrames = [
      { source: "turbopack:///[project]/app/components/chat.tsx" },
    ];

    // Existing bare transport noise still drops before enrichment.
    expect(beforeSend(transport("https://hackerai.co/c/chat"))).toBeNull();

    const retained = beforeSend(
      transport("https://hackerai.co/c/chat?token=PRIVATE", appFrames),
    );
    expect(
      Object.fromEntries(
        Object.entries(retained?.properties ?? {}).filter(([key]) =>
          key.startsWith("hackerai_exception_capture_"),
        ),
      ),
    ).toEqual({
      hackerai_exception_capture_version: 1,
      hackerai_exception_capture_list_shape: "array_one",
      hackerai_exception_capture_frame_source_count_bucket: "1",
      hackerai_exception_capture_frame_source_family: "other",
      hackerai_exception_capture_exact_transport_message: true,
    });
    expect(retained?.properties).toMatchObject({
      ...identity,
      $current_url: "https://hackerai.co/c/chat",
    });
    expect(JSON.stringify(retained)).not.toContain("PRIVATE");

    expect(
      beforeSend(transport("https://hackerai.co/abuse/report", appFrames)),
    ).toBeNull();

    posthog.__loaded = true;
    mockGetPostHogClient.mockReturnValue(posthog);
    view.rerender(
      <PostHogProvider analyticsAllowed={false}>child</PostHogProvider>,
    );
    const withdrawn = posthog.set_config.mock.calls.at(-1)![0] as {
      before_send: BeforeSend;
    };
    expect(
      withdrawn.before_send(transport("https://hackerai.co/c/chat", appFrames)),
    ).toBeNull();
  });

  it("keeps Desktop identity last on a retained exception with React boundary context", async () => {
    jest.mocked(getPermittedAnalyticsUserId).mockReturnValue("user-123");
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-123");
    jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      const posthog = sdk();
      mockLoadPostHogClient.mockResolvedValue(posthog);
      const view = render(
        <PostHogProvider analyticsAllowed>
          <ConvexErrorBoundary diagnosticScope="chat_layout">
            child
          </ConvexErrorBoundary>
        </PostHogProvider>,
      );
      await waitFor(() => expect(posthog.init).toHaveBeenCalledTimes(1));
      const { before_send: beforeSend } = posthog.init.mock.calls[0][1] as {
        before_send: BeforeSend;
      };
      catchNullRemoveChild("chat_layout");

      const exception = nullRemoveChildException();
      const list = exception.properties.$exception_list;
      const sent = beforeSend(exception);
      expect(sent?.properties).toMatchObject({
        ...identity,
        $current_url: "https://hackerai.co/c/chat",
        $exception_list: list,
        hackerai_exception_category: "unknown",
      });
      expect(reactBoundaryFields(sent?.properties)).toEqual({
        hackerai_react_boundary_context_version: 1,
        hackerai_react_boundary_observer_state: "active",
        hackerai_react_boundary_chat_content_mounted: false,
        hackerai_react_boundary_chat_layout_mounted: true,
        hackerai_react_boundary_unknown_scope_mounted: false,
        hackerai_react_boundary_recent_catch_state: "observed",
        hackerai_react_boundary_recent_scope: "chat_layout",
        hackerai_react_boundary_recent_age: "lt_50ms",
      });
      expect(JSON.stringify(sent)).not.toMatch(/PRIVATE|user-123/);
      view.unmount();
    } finally {
      jest.mocked(console.error).mockRestore();
      jest.mocked(getPermittedAnalyticsUserId).mockReturnValue(null);
      jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue(null);
    }
  });
});

describe("message navigator failure context", () => {
  const CANARY = "PRIVATE_NAVIGATOR_CANARY";
  type BeforeSend = (event: unknown) => {
    event?: string;
    properties?: Record<string, unknown>;
  } | null;
  const sdk = () => ({
    __loaded: false,
    init: jest.fn(),
    set_config: jest.fn(),
    opt_in_capturing: jest.fn(),
    has_opted_out_capturing: jest.fn(() => false),
    identify: jest.fn(),
    sessionRecordingStarted: jest.fn(() => false),
    startSessionRecording: jest.fn(),
    stopSessionRecording: jest.fn(),
    reset: jest.fn(),
    opt_out_capturing: jest.fn(),
  });
  const navigatorFields = (properties: Record<string, unknown> | undefined) =>
    Object.fromEntries(
      Object.entries(properties ?? {}).filter(([key]) =>
        key.startsWith("hackerai_recent_navigator_"),
      ),
    );
  // A retained native stack exception as the SDK captures it, plus a stale
  // field from earlier processing that must never survive re-enrichment.
  const stackException = () => ({
    event: "$exception",
    properties: {
      $current_url: "https://hackerai.co/c/chat?token=PRIVATE_URL_TOKEN",
      $exception_list: [
        {
          type: "InternalError",
          value: "too much recursion",
          mechanism: { handled: false, synthetic: false, type: "generic" },
          stacktrace: {
            frames: [
              {
                source:
                  "turbopack:///[project]/app/components/message-navigator.ts",
              },
            ],
          },
        },
      ],
      hackerai_recent_navigator_phase: "PRIVATE_STALE_PHASE",
    },
  });

  /** Throw `original` from one String method, only for the canary, inside the actual navigator. */
  function failNavigatorNormalization(
    method: "replace" | "trim",
    text: string,
    original: Error,
  ) {
    const messages = [
      {
        id: "PRIVATE_USER_MESSAGE_ID",
        role: "user",
        parts: [{ type: "text", text }],
      },
      {
        id: "PRIVATE_ASSISTANT_MESSAGE_ID",
        role: "assistant",
        parts: [{ type: "text", text: "Synthetic answer" }],
      },
    ] as ChatMessage[];
    const rows = deriveChatTimelineRows({
      messages,
      status: "ready",
      lastAssistantMessageIndex: undefined,
      expandedAgentMessageIds: new Set(),
    });
    const prototype = String.prototype as unknown as Record<
      string,
      (...args: unknown[]) => unknown
    >;
    const actual = prototype[method];
    prototype[method] = function (this: unknown, ...args: unknown[]) {
      if (typeof this === "string" && this.includes(CANARY)) throw original;
      return actual.apply(this, args);
    };
    try {
      deriveMessageNavigatorItems(messages, rows);
    } catch (error) {
      return error;
    } finally {
      // Restore before any capture or privacy code runs.
      prototype[method] = actual;
    }
    return undefined;
  }

  beforeEach(() => {
    jest.clearAllMocks();
    window.history.replaceState({}, "", "/");
    mockUseAuth.mockReturnValue({
      user: { id: "user-123", email: "user@example.com", locale: "en-US" },
    });
    mockUseGlobalState.mockReturnValue({ subscription: "pro" });
    mockGetPostHogClient.mockReturnValue(null);
    // Global analytics identity is reset only by the provider's passive
    // effect, so it remains the previous owner throughout each new commit.
    jest.mocked(getPermittedAnalyticsUserId).mockReturnValue("user-123");
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-123");
    // A fixed clock keeps the five-second expiry out of the assertions.
    jest.spyOn(performance, "now").mockReturnValue(1000);
  });

  afterEach(() => {
    jest.mocked(performance.now).mockRestore();
    window.history.replaceState({}, "", "/");
    window.sessionStorage.clear();
  });

  it.each([
    ["replace", "replace_whitespace", `${CANARY}  short\n\ntext`, "le255"],
    [
      "trim",
      "trim_whitespace",
      `  ${CANARY}  ${"x".repeat(5000)}  `,
      "le65535",
    ],
  ] as const)(
    "rethrows the original %s failure and delivers only closed nearby context",
    async (method, phase, text, bucket) => {
      const posthog = sdk();
      mockLoadPostHogClient.mockResolvedValue(posthog);
      const view = render(
        <PostHogProvider analyticsAllowed>child</PostHogProvider>,
      );
      await waitFor(() => expect(posthog.init).toHaveBeenCalledTimes(1));
      const { before_send: beforeSend } = posthog.init.mock.calls[0][1] as {
        before_send: BeforeSend;
      };
      const original = Object.freeze(
        Object.assign(new Error("too much recursion"), {
          name: "InternalError",
          syntheticDetail: "PRIVATE_ERROR_DETAIL",
        }),
      );

      expect(failNavigatorNormalization(method, text, original)).toBe(original);

      const exception = stackException();
      const list = exception.properties.$exception_list;
      const sent = beforeSend(exception);
      expect(navigatorFields(sent?.properties)).toEqual({
        hackerai_recent_navigator_version: 1,
        hackerai_recent_navigator_phase: phase,
        hackerai_recent_navigator_input_shape: "string",
        hackerai_recent_navigator_length_bucket: bucket,
        hackerai_recent_navigator_age: "lt_100ms",
        hackerai_recent_navigator_association: "nearby_only",
      });
      expect(sent?.properties).toMatchObject({
        hackerai_exception_category: "stack_overflow",
        $exception_list: list,
      });
      expect(JSON.stringify(sent)).not.toContain("PRIVATE");

      // The same context never reaches a retained non-stack exception.
      const other = beforeSend({
        event: "$exception",
        properties: {
          $exception_list: [{ type: "Error", value: "Unrelated failure" }],
          hackerai_recent_navigator_phase: "PRIVATE_STALE_PHASE",
        },
      });
      expect(other?.properties).toMatchObject({
        hackerai_exception_category: "unknown",
      });
      expect(navigatorFields(other?.properties)).toEqual({});
      view.unmount();
    },
  );

  const transitions = [
    [
      "withdraws consent",
      () => (
        <PostHogProvider analyticsAllowed={false}>
          updated child
        </PostHogProvider>
      ),
    ],
    [
      "switches account",
      () => {
        mockUseAuth.mockReturnValue({ user: { id: "user-b" } });
        return (
          <PostHogProvider analyticsAllowed>updated child</PostHogProvider>
        );
      },
    ],
    [
      "enters a private page",
      () => {
        window.history.pushState({}, "", "/abuse");
        return (
          <PostHogProvider analyticsAllowed>updated child</PostHogProvider>
        );
      },
    ],
  ] as const;
  const ownerA = () => (
    <PostHogProvider analyticsAllowed>child</PostHogProvider>
  );
  const recordFailure = () =>
    failNavigatorNormalization(
      "replace",
      `${CANARY} text`,
      new Error("too much recursion"),
    );

  /** Run `onCommit` with the first installed before_send in each commit's layout phase. */
  async function renderWithRetainedCallback() {
    const posthog = sdk();
    mockLoadPostHogClient.mockResolvedValue(posthog);
    const retained: {
      beforeSend?: BeforeSend;
      onCommit?: (beforeSend: BeforeSend) => void;
    } = {};
    // A parent's layout effect runs after the child provider's layout effects
    // in the same commit and before any passive effect.
    function RetainedBeforeSendCaller({
      children,
    }: {
      children: React.ReactNode;
    }) {
      useLayoutEffect(() => {
        if (retained.beforeSend) retained.onCommit?.(retained.beforeSend);
      });
      return <>{children}</>;
    }
    const view = render(
      <RetainedBeforeSendCaller>{ownerA()}</RetainedBeforeSendCaller>,
    );
    await waitFor(() => expect(posthog.init).toHaveBeenCalledTimes(1));
    retained.beforeSend = (
      posthog.init.mock.calls[0][1] as { before_send: BeforeSend }
    ).before_send;
    const commit = (
      provider: React.ReactElement,
      onCommit?: (beforeSend: BeforeSend) => void,
    ) => {
      retained.onCommit = onCommit;
      view.rerender(
        <RetainedBeforeSendCaller>{provider}</RetainedBeforeSendCaller>,
      );
      retained.onCommit = undefined;
    };
    return { view, commit };
  }

  it.each(transitions)(
    "drops a failure observed in the commit that %s from a retained callback",
    async (_name, transition) => {
      const { view, commit } = await renderWithRetainedCallback();
      const results: ReturnType<BeforeSend>[] = [];
      // Recorded after the provider's layout cleanup, while global analytics
      // identity still names the previous owner; only the owner gate applies.
      const recordThenSend = (beforeSend: BeforeSend) => {
        recordFailure();
        results.push(beforeSend(stackException()));
      };

      commit(ownerA(), recordThenSend);
      expect(navigatorFields(results[0]?.properties)).toMatchObject({
        hackerai_recent_navigator_phase: "replace_whitespace",
      });
      commit(transition(), recordThenSend);
      expect(results).toHaveLength(2);
      expect(navigatorFields(results[1]?.properties ?? {})).toEqual({});
      view.unmount();
    },
  );

  it.each(transitions)(
    "does not revive an earlier failure after the owner %s and returns",
    async (_name, transition) => {
      const { view, commit } = await renderWithRetainedCallback();
      const results: ReturnType<BeforeSend>[] = [];
      const send = (beforeSend: BeforeSend) => {
        results.push(beforeSend(stackException()));
      };
      recordFailure();
      // Control: a valid same-owner read keeps the observation.
      commit(ownerA(), send);
      expect(navigatorFields(results[0]?.properties)).toMatchObject({
        hackerai_recent_navigator_phase: "replace_whitespace",
      });

      // Nothing reads during the transition, so only its cleanup can clear.
      commit(transition());
      window.history.pushState({}, "", "/");
      mockUseAuth.mockReturnValue({
        user: { id: "user-123", email: "user@example.com", locale: "en-US" },
      });
      commit(ownerA(), send);
      expect(results).toHaveLength(2);
      expect(results[1]).toEqual(
        expect.objectContaining({ event: "$exception" }),
      );
      expect(navigatorFields(results[1]?.properties)).toEqual({});
      view.unmount();
    },
  );
});

describe("React boundary failure context", () => {
  type BeforeSend = (event: unknown) => {
    event?: string;
    properties?: Record<string, unknown>;
  } | null;
  const sdk = () => ({
    __loaded: false,
    init: jest.fn(),
    set_config: jest.fn(),
    opt_in_capturing: jest.fn(),
    has_opted_out_capturing: jest.fn(() => false),
    identify: jest.fn(),
    sessionRecordingStarted: jest.fn(() => false),
    startSessionRecording: jest.fn(),
    stopSessionRecording: jest.fn(),
    reset: jest.fn(),
    opt_out_capturing: jest.fn(),
  });
  const recentCatch = (sent: ReturnType<BeforeSend>) =>
    reactBoundaryFields(sent?.properties)
      .hackerai_react_boundary_recent_catch_state;

  beforeEach(() => {
    jest.clearAllMocks();
    window.history.replaceState({}, "", "/");
    mockUseAuth.mockReturnValue({
      user: { id: "user-123", email: "user@example.com", locale: "en-US" },
    });
    mockUseGlobalState.mockReturnValue({ subscription: "pro" });
    mockGetPostHogClient.mockReturnValue(null);
    // Global analytics identity is reset only by the provider's passive
    // effect, so it remains the previous owner throughout each new commit.
    jest.mocked(getPermittedAnalyticsUserId).mockReturnValue("user-123");
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user-123");
    // A fixed clock keeps the one-second window out of the assertions.
    jest.spyOn(performance, "now").mockReturnValue(1000);
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.mocked(performance.now).mockRestore();
    jest.mocked(console.error).mockRestore();
    window.history.replaceState({}, "", "/");
    window.sessionStorage.clear();
  });

  const transitions = [
    [
      "withdraws consent",
      () => (
        <PostHogProvider analyticsAllowed={false}>
          updated child
        </PostHogProvider>
      ),
    ],
    [
      "switches account",
      () => {
        mockUseAuth.mockReturnValue({ user: { id: "user-b" } });
        return (
          <PostHogProvider analyticsAllowed>updated child</PostHogProvider>
        );
      },
    ],
    [
      "enters a private page",
      () => {
        window.history.pushState({}, "", "/abuse");
        return (
          <PostHogProvider analyticsAllowed>updated child</PostHogProvider>
        );
      },
    ],
  ] as const;
  const ownerA = () => (
    <PostHogProvider analyticsAllowed>
      <ConvexErrorBoundary diagnosticScope="chat_content">
        child
      </ConvexErrorBoundary>
    </PostHogProvider>
  );

  /** Run `onCommit` with the first installed before_send in each commit's layout phase. */
  async function renderWithRetainedCallback() {
    const posthog = sdk();
    mockLoadPostHogClient.mockResolvedValue(posthog);
    const retained: {
      beforeSend?: BeforeSend;
      onCommit?: (beforeSend: BeforeSend) => void;
    } = {};
    function RetainedBeforeSendCaller({
      children,
    }: {
      children: React.ReactNode;
    }) {
      useLayoutEffect(() => {
        if (retained.beforeSend) retained.onCommit?.(retained.beforeSend);
      });
      return <>{children}</>;
    }
    const view = render(
      <RetainedBeforeSendCaller>{ownerA()}</RetainedBeforeSendCaller>,
    );
    await waitFor(() => expect(posthog.init).toHaveBeenCalledTimes(1));
    const beforeSend = (
      posthog.init.mock.calls[0][1] as { before_send: BeforeSend }
    ).before_send;
    retained.beforeSend = beforeSend;
    const commit = (
      provider: React.ReactElement,
      onCommit?: (beforeSend: BeforeSend) => void,
    ) => {
      retained.onCommit = onCommit;
      view.rerender(
        <RetainedBeforeSendCaller>{provider}</RetainedBeforeSendCaller>,
      );
      retained.onCommit = undefined;
    };
    return { view, commit, beforeSend };
  }

  it("delivers only closed nearby context on the exact retained exception", async () => {
    const { view, beforeSend } = await renderWithRetainedCallback();
    catchNullRemoveChild("chat_content");

    const exception = nullRemoveChildException();
    const list = exception.properties.$exception_list;
    const sent = beforeSend(exception);
    expect(reactBoundaryFields(sent?.properties)).toEqual({
      hackerai_react_boundary_context_version: 1,
      hackerai_react_boundary_observer_state: "active",
      hackerai_react_boundary_chat_content_mounted: true,
      hackerai_react_boundary_chat_layout_mounted: false,
      hackerai_react_boundary_unknown_scope_mounted: false,
      hackerai_react_boundary_recent_catch_state: "observed",
      hackerai_react_boundary_recent_scope: "chat_content",
      hackerai_react_boundary_recent_age: "lt_50ms",
    });
    expect(sent?.properties?.$exception_list).toBe(list);
    expect(JSON.stringify(sent)).not.toMatch(/PRIVATE|user-123/);

    // A lookalike retained exception gets none of it, including forged fields.
    const other = beforeSend({
      event: "$exception",
      properties: {
        $exception_list: [{ type: "Error", value: NULL_REMOVE_CHILD }],
        hackerai_react_boundary_recent_catch_state: "PRIVATE_FORGED",
      },
    });
    expect(other?.properties).toMatchObject({
      hackerai_exception_category: "unknown",
    });
    expect(reactBoundaryFields(other?.properties)).toEqual({});
    view.unmount();
  });

  it.each(transitions)(
    "drops a catch recorded in the commit that %s from a retained callback",
    async (_name, transition) => {
      const { view, commit } = await renderWithRetainedCallback();
      const results: ReturnType<BeforeSend>[] = [];
      // Caught after the provider's layout cleanup, while global analytics
      // identity still names the previous owner; only the owner gate applies.
      const catchThenSend = (beforeSend: BeforeSend) => {
        catchNullRemoveChild("chat_content");
        results.push(beforeSend(nullRemoveChildException()));
      };

      commit(ownerA(), catchThenSend);
      expect(recentCatch(results[0])).toBe("observed");
      commit(transition(), catchThenSend);
      expect(results).toHaveLength(2);
      expect(reactBoundaryFields(results[1]?.properties)).toEqual({});
      view.unmount();
    },
  );

  it.each(transitions)(
    "does not revive an earlier catch after the owner %s and returns, but records a fresh one",
    async (_name, transition) => {
      const { view, commit, beforeSend } = await renderWithRetainedCallback();
      const results: ReturnType<BeforeSend>[] = [];
      const send = (retained: BeforeSend) => {
        results.push(retained(nullRemoveChildException()));
      };
      catchNullRemoveChild("chat_content");
      // Control: a valid same-owner read keeps the observation.
      commit(ownerA(), send);
      expect(recentCatch(results[0])).toBe("observed");

      // Nothing reads during the transition, so only its cleanup can clear.
      commit(transition());
      window.history.pushState({}, "", "/");
      mockUseAuth.mockReturnValue({
        user: { id: "user-123", email: "user@example.com", locale: "en-US" },
      });
      const confirmed =
        mockConfirmAuthenticatedAnalyticsUserId.mock.calls.length;
      commit(ownerA(), send);
      expect(results).toHaveLength(2);
      expect(results[1]).toEqual(
        expect.objectContaining({ event: "$exception" }),
      );
      expect(recentCatch(results[1])).not.toBe("observed");

      // Once the provider confirms the returning owner, new catches count.
      await waitFor(() =>
        expect(
          mockConfirmAuthenticatedAnalyticsUserId.mock.calls.length,
        ).toBeGreaterThan(confirmed),
      );
      expect(recentCatch(beforeSend(nullRemoveChildException()))).toBe("none");
      catchNullRemoveChild("chat_content");
      expect(recentCatch(beforeSend(nullRemoveChildException()))).toBe(
        "observed",
      );
      view.unmount();
    },
  );

  it("stops the observer and unregisters boundaries when the provider unmounts", async () => {
    const { view } = await renderWithRetainedCallback();
    catchNullRemoveChild("chat_content");
    view.unmount();
    catchNullRemoveChild("chat_content");
    // Read the module directly: the unmounted provider no longer commits an owner.
    expect(getReactBoundaryDiagnostics("user-123")).toMatchObject({
      hackerai_react_boundary_observer_state: "inactive",
      hackerai_react_boundary_recent_catch_state: "unavailable",
      hackerai_react_boundary_chat_content_mounted: false,
    });
  });

  it("blocks external PostHog script loading when session recording is ineligible", async () => {
    mockUseGlobalState.mockReturnValue({
      subscription: "free",
    });
    const posthog = {
      __loaded: false,
      init: jest.fn(),
      set_config: jest.fn(),
      opt_in_capturing: jest.fn(),
      has_opted_out_capturing: jest.fn(() => false),
      identify: jest.fn(),
      sessionRecordingStarted: jest.fn(() => false),
      startSessionRecording: jest.fn(),
      stopSessionRecording: jest.fn(),
      reset: jest.fn(),
      opt_out_capturing: jest.fn(),
    };
    mockLoadPostHogClient.mockResolvedValue(posthog);

    render(
      <PostHogProvider analyticsAllowed>
        <div>child</div>
      </PostHogProvider>,
    );

    await waitFor(() => expect(posthog.init).toHaveBeenCalledTimes(1));
    expect(posthog.init).toHaveBeenCalledWith(
      "phc_test",
      expect.objectContaining({
        disable_surveys: true,
        disable_conversations: true,
        disable_product_tours: true,
        capture_dead_clicks: false,
        capture_performance: false,
        enable_heatmaps: false,
        disable_external_dependency_loading: true,
      }),
    );
    expect(posthog.startSessionRecording).not.toHaveBeenCalled();
  });
});
