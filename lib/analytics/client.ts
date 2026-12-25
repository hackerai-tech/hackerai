"use client";

import type posthogJs from "posthog-js";
import { v5 as uuidv5 } from "uuid";
import {
  PAID_FUNNEL_EVENTS,
  UPGRADE_CTA_IMPRESSION_DEDUPE,
  createCheckoutAttemptId,
  paidFunnelProperties,
  upgradeCtaImpressionInsertId,
} from "@/lib/analytics/paid-funnel";
import { POSTHOG_SESSION_ID_HEADER } from "@/lib/analytics/request-context";
import { withDesktopRuntimeIdentity } from "@/lib/analytics/desktop-runtime-identity";
import {
  DESKTOP_STREAM_CANCEL_NONCONFIRMATION_EVENT,
  DESKTOP_STREAM_CANCEL_NONCONFIRMATION_VERSION,
} from "@/lib/analytics/desktop-stream-cancel-diagnostic";

type ClientAnalyticsProperties = Record<string, unknown>;

type PostHogClient = typeof posthogJs & {
  get_session_id?: () => string;
};
type PostHogCaptureOptions = Parameters<PostHogClient["capture"]>[2];

type PendingAuthenticatedEvent = {
  userId: string;
  event: string;
  properties: ClientAnalyticsProperties;
  options?: PostHogCaptureOptions;
};

let posthogClient: PostHogClient | null = null;
let posthogImportPromise: Promise<PostHogClient> | null = null;
let authenticatedAnalyticsUserId: string | null = null;
let identifiedAnalyticsUserId: string | null = null;
let authenticatedAnalyticsDecision: "pending" | "resolved" = "pending";
// An opaque lifetime for in-flight diagnostics. A sign-out or account change
// invalidates pending observations even if the same user signs back in.
let permittedAnalyticsScope: symbol | null = null;

export function getPermittedAnalyticsScope() {
  return permittedAnalyticsScope;
}

const authenticatedAnalyticsListeners = new Set<() => void>();

export function subscribeAuthenticatedAnalytics(listener: () => void) {
  authenticatedAnalyticsListeners.add(listener);
  return () => {
    authenticatedAnalyticsListeners.delete(listener);
  };
}

/** Null until consent permits capture and the provider has identified this user. */
export function getIdentifiedAnalyticsUserId() {
  return identifiedAnalyticsUserId === authenticatedAnalyticsUserId
    ? identifiedAnalyticsUserId
    : null;
}

/** Consent-permitted queue owner, including while SDK identification is pending. */
export function getPermittedAnalyticsUserId() {
  return authenticatedAnalyticsUserId;
}

function notifyAuthenticatedAnalyticsListeners() {
  authenticatedAnalyticsListeners.forEach((listener) => listener());
}
const pendingAuthenticatedEvents: PendingAuthenticatedEvent[] = [];
const MAX_PENDING_AUTHENTICATED_EVENTS = 100;
const UPGRADE_IMPRESSION_STORAGE_KEY =
  "hackerai:analytics:upgrade-impressions:v1";

type UpgradeImpressionState = {
  day: string;
  keys: string[];
};

export function loadPostHogClient(): Promise<PostHogClient> {
  if (posthogClient) return Promise.resolve(posthogClient);

  posthogImportPromise ??= import("posthog-js")
    .then((mod) => {
      posthogClient = mod.default as PostHogClient;
      return posthogClient;
    })
    .catch((error) => {
      posthogImportPromise = null;
      throw error;
    });

  return posthogImportPromise;
}

export function getPostHogClient() {
  return posthogClient;
}

function getReadyPostHogClient() {
  return posthogClient?.__loaded ? posthogClient : null;
}

/** Preserve capture semantics while attributing selected diagnostics to their loaded bundle. */
function captureWithPostHogClient(
  posthog: PostHogClient,
  event: string,
  properties: ClientAnalyticsProperties,
  options?: PostHogCaptureOptions,
) {
  try {
    const buildCommit = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
    if (
      (event === "desktop_file_bridge_probe_failed" ||
        ((event === "sandbox_connection_terminated" ||
          event === "desktop_bridge_relay_state_changed") &&
          properties.native_auth_diagnostic_version === 1) ||
        (event === "react_boundary_failure_context" &&
          properties.version === 1) ||
        (event === "file_action_auth_diagnostic" &&
          properties.file_action_auth_diagnostic_version === 1) ||
        (event === "project_create_auth_diagnostic" &&
          properties.project_create_auth_diagnostic_version === 1) ||
        (event === "feedback_create_auth_diagnostic" &&
          properties.feedback_create_auth_diagnostic_version === 1) ||
        ((event === "agent_steer_create_auth_diagnostic" ||
          event === "queued_message_steer_auth_diagnostic" ||
          event === "queued_message_enqueue_auth_diagnostic" ||
          event === "stream_cancel_with_snapshot_auth_diagnostic" ||
          event === "stream_cancel_without_snapshot_auth_diagnostic" ||
          event === "stream_stop_marker_auth_diagnostic") &&
          properties[`${event}_version`] === 1) ||
        (event === "remote_control_get_token_auth_diagnostic" &&
          properties.remote_control_get_token_auth_diagnostic_version === 1) ||
        (event === "chat_edit_save_rejected" &&
          properties.chat_edit_save_rejected_version === 1) ||
        (event === "chat_share_rejected" &&
          properties.chat_share_rejected_version === 1) ||
        (event === "chat_share_fork_rejected" &&
          properties.chat_share_fork_rejected_version === 1) ||
        (event === "chat_persistence_check_rejected" &&
          properties.chat_persistence_check_rejected_version === 1) ||
        (event === DESKTOP_STREAM_CANCEL_NONCONFIRMATION_EVENT &&
          properties.version ===
            DESKTOP_STREAM_CANCEL_NONCONFIRMATION_VERSION)) &&
      buildCommit &&
      /^[a-f0-9]{40}$/i.test(buildCommit)
    ) {
      // A native version or auth policy marker does not identify the loaded bundle.
      // This build-time commit describes that bundle, not the native binary.
      properties = {
        ...properties,
        hackerai_frontend_build_commit: buildCommit.toLowerCase(),
      };
    }
    // Inside the native app every event carries the measured runtime identity.
    properties = withDesktopRuntimeIdentity(event, properties);
    if (options) {
      posthog.capture(event, properties, options);
    } else {
      posthog.capture(event, properties);
    }
    return true;
  } catch {
    return false;
  }
}

function queueAuthenticatedEvent(event: PendingAuthenticatedEvent) {
  const uuid = event.options?.uuid;
  if (
    uuid &&
    pendingAuthenticatedEvents.some(
      (pendingEvent) =>
        pendingEvent.userId === event.userId &&
        pendingEvent.options?.uuid === uuid,
    )
  ) {
    return;
  }

  pendingAuthenticatedEvents.push(event);
  if (pendingAuthenticatedEvents.length > MAX_PENDING_AUTHENTICATED_EVENTS) {
    pendingAuthenticatedEvents.shift();
  }
}

export function setAuthenticatedAnalyticsUserId(userId: string | null) {
  authenticatedAnalyticsDecision = "resolved";
  if (authenticatedAnalyticsUserId === userId) {
    if (!userId) {
      identifiedAnalyticsUserId = null;
      pendingAuthenticatedEvents.splice(0);
      notifyAuthenticatedAnalyticsListeners();
    }
    return;
  }
  authenticatedAnalyticsUserId = userId;
  permittedAnalyticsScope = userId ? Symbol() : null;
  identifiedAnalyticsUserId = null;
  if (userId) {
    for (
      let index = pendingAuthenticatedEvents.length - 1;
      index >= 0;
      index--
    ) {
      if (pendingAuthenticatedEvents[index].userId !== userId)
        pendingAuthenticatedEvents.splice(index, 1);
    }
  } else {
    pendingAuthenticatedEvents.splice(0);
  }
  notifyAuthenticatedAnalyticsListeners();
}

export function flushPendingAuthenticatedEvents(userId: string) {
  if (
    authenticatedAnalyticsUserId !== userId ||
    identifiedAnalyticsUserId !== userId
  ) {
    return false;
  }

  const posthog = getReadyPostHogClient();
  if (!posthog || pendingAuthenticatedEvents.length === 0) return false;

  const pendingEvents = pendingAuthenticatedEvents.splice(0);
  for (const pendingEvent of pendingEvents) {
    if (pendingEvent.userId !== userId) continue;
    if (
      !captureWithPostHogClient(
        posthog,
        pendingEvent.event,
        pendingEvent.properties,
        pendingEvent.options,
      )
    ) {
      queueAuthenticatedEvent(pendingEvent);
    }
  }
  return pendingAuthenticatedEvents.length === 0;
}

export function confirmAuthenticatedAnalyticsUserId(userId: string) {
  if (authenticatedAnalyticsUserId !== userId) return false;
  identifiedAnalyticsUserId = userId;
  notifyAuthenticatedAnalyticsListeners();
  return flushPendingAuthenticatedEvents(userId);
}

export function captureAuthenticatedEvent(
  event: string,
  properties: ClientAnalyticsProperties = {},
  options?: PostHogCaptureOptions,
) {
  if (!process.env.NEXT_PUBLIC_POSTHOG_KEY) return false;

  const posthog = getReadyPostHogClient();
  if (!posthog) {
    void loadPostHogClient().catch(() => {});
    return false;
  }

  return captureWithPostHogClient(posthog, event, properties, options);
}

export function captureQueuedAuthenticatedEvent({
  event,
  properties = {},
  dedupeKey,
  sendInstantly = false,
  userId: requestedUserId,
}: {
  event: string;
  properties?: ClientAnalyticsProperties;
  dedupeKey: string;
  /** Ask PostHog to send this event immediately before an external navigation. */
  sendInstantly?: boolean;
  /** Optional owner used while the provider is still committing identity. */
  userId?: string;
}) {
  if (
    requestedUserId &&
    authenticatedAnalyticsUserId &&
    requestedUserId !== authenticatedAnalyticsUserId
  )
    return false;
  if (
    !authenticatedAnalyticsUserId &&
    authenticatedAnalyticsDecision === "resolved"
  )
    return false;
  const userId = authenticatedAnalyticsUserId ?? requestedUserId;
  if (!userId) return false;

  const options = {
    uuid: uuidv5([userId, event, dedupeKey].join(":"), uuidv5.URL),
    ...(sendInstantly && { send_instantly: true }),
  };

  if (
    identifiedAnalyticsUserId === userId &&
    captureAuthenticatedEvent(event, properties, options)
  ) {
    return true;
  }
  if (!process.env.NEXT_PUBLIC_POSTHOG_KEY) return false;

  queueAuthenticatedEvent({ userId, event, properties, options });
  void loadPostHogClient()
    .then(() => flushPendingAuthenticatedEvents(userId))
    .catch(() => {});
  return true;
}

export function captureMessageFeedback({
  messageId,
  feedbackType,
  previousFeedbackType,
}: {
  messageId: string;
  feedbackType: "positive" | "negative";
  previousFeedbackType?: "positive" | "negative";
}) {
  const event = "message_feedback_submitted";
  const properties = {
    message_id: messageId,
    feedback_type: feedbackType,
    is_initial_feedback: previousFeedbackType === undefined,
    ...(previousFeedbackType && {
      previous_feedback_type: previousFeedbackType,
    }),
    feedback_event_version: 1,
  };
  return captureQueuedAuthenticatedEvent({
    event,
    properties,
    dedupeKey: [messageId, previousFeedbackType ?? "none", feedbackType].join(
      ":",
    ),
  });
}

export function addAuthenticatedExceptionStep(
  message: string,
  properties: ClientAnalyticsProperties = {},
) {
  if (!process.env.NEXT_PUBLIC_POSTHOG_KEY) return false;

  const posthog = getReadyPostHogClient();
  if (!posthog) {
    void loadPostHogClient().catch(() => {});
    return false;
  }

  try {
    posthog.addExceptionStep(message, properties);
    return true;
  } catch {
    return false;
  }
}

type CtaAnalyticsProperties = ClientAnalyticsProperties & {
  surface: string;
  source?: string;
};

export function captureUpgradeCtaImpression(
  properties: CtaAnalyticsProperties,
) {
  return (
    captureDailyCtaImpression(
      PAID_FUNNEL_EVENTS.upgradeCtaImpressed,
      properties,
    ) === "captured"
  );
}

export function captureComputerActivationImpression(
  properties: CtaAnalyticsProperties,
) {
  // Already recorded today is also handled; only unavailable capture needs retry.
  return (
    captureDailyCtaImpression(
      "computer_activation_cta_impressed",
      properties,
    ) !== "unavailable"
  );
}

function captureDailyCtaImpression(
  event:
    | typeof PAID_FUNNEL_EVENTS.upgradeCtaImpressed
    | "computer_activation_cta_impressed",
  properties: CtaAnalyticsProperties,
): "captured" | "duplicate" | "unavailable" {
  const posthog = getReadyPostHogClient();
  if (!posthog) {
    void loadPostHogClient().catch(() => {});
    return "unavailable";
  }

  const day = new Date().toISOString().slice(0, 10);
  const distinctId = posthog.get_distinct_id();
  const storageKey =
    event === PAID_FUNNEL_EVENTS.upgradeCtaImpressed
      ? UPGRADE_IMPRESSION_STORAGE_KEY
      : "hackerai:analytics:computer-activation-impressions:v1";
  const dedupeKey = [
    distinctId,
    properties.surface,
    properties.source ?? "",
  ].join(":");

  let state: UpgradeImpressionState = { day, keys: [] };
  try {
    const stored = window.localStorage.getItem(storageKey);
    const parsed = stored
      ? (JSON.parse(stored) as UpgradeImpressionState)
      : null;
    if (
      parsed?.day === day &&
      Array.isArray(parsed.keys) &&
      parsed.keys.every((key) => typeof key === "string")
    ) {
      state = parsed;
    }
    if (state.keys.includes(dedupeKey)) return "duplicate";
  } catch {
    // Storage can be unavailable in privacy-restricted browsers. Capture the
    // event normally rather than dropping a legitimate impression.
  }

  const captured = captureAuthenticatedEvent(
    event,
    paidFunnelProperties({
      ...properties,
      impression_dedupe_scope: UPGRADE_CTA_IMPRESSION_DEDUPE.scope,
      impression_dedupe_version: UPGRADE_CTA_IMPRESSION_DEDUPE.version,
      impression_utc_day: day,
    }),
    {
      uuid: uuidv5(
        event === PAID_FUNNEL_EVENTS.upgradeCtaImpressed
          ? upgradeCtaImpressionInsertId({
              distinctId,
              surface: properties.surface,
              source: properties.source,
              utcDay: day,
            })
          : JSON.stringify([
              event,
              1,
              distinctId,
              properties.surface,
              properties.source ?? null,
              day,
            ]),
        uuidv5.URL,
      ),
    },
  );
  if (!captured) return "unavailable";

  try {
    window.localStorage.setItem(
      storageKey,
      JSON.stringify({ day, keys: [...state.keys, dedupeKey].slice(-100) }),
    );
  } catch {
    // Best-effort dedupe only.
  }
  return "captured";
}

export function captureUpgradeCtaClick(properties: CtaAnalyticsProperties) {
  return captureAuthenticatedEvent(
    PAID_FUNNEL_EVENTS.upgradeCtaClicked,
    paidFunnelProperties(properties),
  );
}

export function captureAddCreditCtaImpression(
  properties: CtaAnalyticsProperties,
) {
  return captureAuthenticatedEvent(
    PAID_FUNNEL_EVENTS.addCreditCtaImpressed,
    paidFunnelProperties(properties),
  );
}

export function captureAddCreditCtaClick(properties: CtaAnalyticsProperties) {
  return captureAuthenticatedEvent(
    PAID_FUNNEL_EVENTS.addCreditCtaClicked,
    paidFunnelProperties(properties),
  );
}

export function capturePaidDailyFreeAllowanceImpression(
  properties: CtaAnalyticsProperties,
) {
  return captureAuthenticatedEvent(
    PAID_FUNNEL_EVENTS.paidDailyFreeAllowanceImpressed,
    paidFunnelProperties(properties),
  );
}

export function capturePaidDailyFreeAllowanceClick(
  properties: CtaAnalyticsProperties,
) {
  return captureAuthenticatedEvent(
    PAID_FUNNEL_EVENTS.paidDailyFreeAllowanceClicked,
    paidFunnelProperties(properties),
  );
}

export function newCheckoutAttemptId() {
  return createCheckoutAttemptId();
}

export function getPostHogRequestHeaders(): HeadersInit {
  const posthog = getReadyPostHogClient();
  if (!posthog) return {};

  const sessionId = posthog.get_session_id?.();

  return {
    ...(sessionId && { [POSTHOG_SESSION_ID_HEADER]: sessionId }),
  };
}
