import { after, NextRequest, NextResponse } from "next/server";
import { v5 as uuidv5 } from "uuid";
import { api } from "@/convex/_generated/api";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { getConvexClient } from "@/lib/db/convex-client";
import { assertUserCanMakeCostIncurringRequest } from "@/lib/suspensions";
import {
  enforceRegionalSubscriptionFirst,
  subscriptionFirstCountryFromRequest,
} from "@/lib/experiments/regional-subscription-first.server";
import { createRedisClient } from "@/lib/rate-limit/redis";
import PostHogClient from "@/app/posthog";
import { getPostHogFlagWithoutExposure } from "@/lib/posthog/flag-assignment";
import {
  NEXT_ACTIONS_FLAG,
  NEXT_ACTIONS_VERSION,
  NEXT_ACTIONS_VALIDATION_VERSION,
  nextActionsRequestSchema,
  nextActionsResponseSchema,
  type NextActionsBatch,
} from "@/lib/chat/next-actions/contracts";
import { generateNextActions } from "@/lib/chat/next-actions/generate";
import { ChatSDKError } from "@/lib/errors";
import {
  NEXT_ACTIONS_REASON_HEADER,
  type NextActionsDeliveryReason,
} from "@/lib/chat/next-actions/delivery";

export const maxDuration = 20;
/**
 * Until when each user and plan can skip the flag lookup after PostHog said
 * "on". Assignments can be user-specific, so a process-global positive cache
 * would let a control user inherit another user's enabled result.
 */
const FLAG_CACHE_TTL_MS = 60_000;
const MAX_FLAG_CACHE_ENTRIES = 1_000;
const flagOnUntilByUser = new Map<string, number>();

const rememberFlagForUser = (key: string, until: number) => {
  flagOnUntilByUser.set(key, until);
  // Expire old entries first, then bound the process-local cache if many users
  // pass through one server instance.
  const now = Date.now();
  for (const [cachedKey, cachedUntil] of flagOnUntilByUser) {
    if (cachedUntil <= now) flagOnUntilByUser.delete(cachedKey);
  }
  while (flagOnUntilByUser.size > MAX_FLAG_CACHE_ENTRIES) {
    const oldest = flagOnUntilByUser.keys().next().value;
    if (oldest === undefined) break;
    flagOnUntilByUser.delete(oldest);
  }
};
const empty = (status = 200, reason?: NextActionsDeliveryReason) =>
  NextResponse.json(
    { suggestions: [] },
    {
      status,
      headers: {
        "Cache-Control": "no-store",
        ...(reason && { [NEXT_ACTIONS_REASON_HEADER]: reason }),
      },
    },
  );

const batchResponse = (batch: NextActionsBatch) => {
  if (batch.validationVersion !== NEXT_ACTIONS_VALIDATION_VERSION)
    return empty(200, "saved_incompatible");
  // Persisted batches can predate current normalization (e.g. a literal "null").
  const parsed = nextActionsResponseSchema.safeParse(batch);
  if (!parsed.success) return empty(200, "saved_incompatible");
  return parsed.data.suggestions.length
    ? NextResponse.json(parsed.data, {
        headers: { "Cache-Control": "no-store" },
      })
    : empty(200, "prediction_empty");
};
// One generation per completed message, including failed/aborted attempts.
// Redis holds only reservations; validated results are private chat data.
// A fixed per-user hourly budget bounds auxiliary spend.
const RESERVE = `
if redis.call('EXISTS', KEYS[1]) == 1 then return 0 end
local count = tonumber(redis.call('GET', KEYS[2]) or '0')
if count >= 30 then return 0 end
redis.call('SET', KEYS[1], '1', 'EX', 3600)
redis.call('INCR', KEYS[2])
redis.call('EXPIRE', KEYS[2], 3600, 'NX')
return 1`;

const VERCEL_REQUEST_ID =
  /^(?:[a-z0-9-]{1,32}::){0,2}[a-z0-9]{3,12}-\d{13}-[a-f0-9]{12,64}$/;
/** Only an opaque, well-formed platform request ID; never other headers. */
const vercelRequestIdField = (req: NextRequest) => {
  const requestId = req.headers.get("x-vercel-id");
  return requestId && VERCEL_REQUEST_ID.test(requestId)
    ? { request_id: requestId }
    : {};
};

type PostStage =
  | "setup"
  | "authenticate"
  | "read_request"
  | "eligibility"
  | "generate"
  | "finalize"
  | "persist"
  | "register_after";
// Between the 15s generation deadline and the 20s maxDuration termination,
// which can bypass finally.
const POST_PENDING_WARNING_MS = 17_000;
const POST_DIAGNOSTIC_EVENTS = {
  warn: "next_actions_post_slow_request",
  error: "next_actions_post_unhandled_error",
} as const;

const logPostDiagnostic = (
  level: keyof typeof POST_DIAGNOSTIC_EVENTS,
  req: NextRequest,
  stage: PostStage,
  startedAt: number,
) => {
  try {
    // Closed fields only: never error messages/types, bodies or identities.
    console[level](
      JSON.stringify({
        event: POST_DIAGNOSTIC_EVENTS[level],
        diagnostic_version: 1,
        stage,
        elapsed_ms: Math.min(Math.max(0, Date.now() - startedAt), 60_000),
        request_aborted: req.signal.aborted,
        ...vercelRequestIdField(req),
      }),
    );
  } catch {
    /* Diagnostics cannot change optional prediction behavior. */
  }
};

/**
 * Attribute the rare POST failures that escape the empty-response contract,
 * and requests still pending near hard termination, to a closed stage.
 */
export async function POST(req: NextRequest) {
  const startedAt = Date.now();
  const progress: { stage: PostStage } = { stage: "setup" };
  const pendingTimer = setTimeout(
    () => logPostDiagnostic("warn", req, progress.stage, startedAt),
    POST_PENDING_WARNING_MS,
  );
  pendingTimer.unref?.();
  try {
    return await handlePost(req, progress);
  } catch (error) {
    logPostDiagnostic("error", req, progress.stage, startedAt);
    throw error;
  } finally {
    clearTimeout(pendingTimer);
  }
}

async function handlePost(req: NextRequest, progress: { stage: PostStage }) {
  const posthog = PostHogClient();
  const signal = AbortSignal.any([req.signal, AbortSignal.timeout(15_000)]);
  try {
    progress.stage = "authenticate";
    const { userId, subscription, analyticsAccountCohort } =
      await getUserIDAndPro(req);
    progress.stage = "read_request";
    const raw = await req.text();
    if (raw.length > 512) return empty(400, "invalid_request");
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      return empty(200, "invalid_request");
    }
    const parsed = nextActionsRequestSchema.safeParse(body);
    if (!parsed.success) return empty(400, "invalid_request");
    const { chatId, messageId } = parsed.data;
    if (!posthog) return empty(200, "analytics_unavailable");
    progress.stage = "eligibility";
    const flagCacheKey = `${userId}:${subscription}`;
    let enabled = (flagOnUntilByUser.get(flagCacheKey) ?? 0) > Date.now();
    if (!enabled) {
      flagOnUntilByUser.delete(flagCacheKey);
      const askedAt = Date.now();
      const assignment = await getPostHogFlagWithoutExposure(
        posthog,
        NEXT_ACTIONS_FLAG,
        userId,
        { subscription_tier: subscription },
      );
      enabled = assignment === true || assignment === "test";
      // A disabled flag is not a randomized control assignment.
      if (!enabled && assignment !== "control")
        return empty(200, "not_offered");
      if (enabled)
        rememberFlagForUser(flagCacheKey, askedAt + FLAG_CACHE_TTL_MS);
    }
    const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY!;
    const convex = getConvexClient(signal);
    const restoreOnly = parsed.data.restoreOnly === true;
    const minFinishedAt = Date.now() - 5 * 60_000;
    const context = await convex.query(
      api.messages.getNextActionsContextForBackend,
      {
        serviceKey,
        userId,
        chatId,
        messageId,
        restoreOnly,
        includeSaved: enabled,
        includeSources: enabled && !restoreOnly,
        minFinishedAt,
      },
    );
    if (!context.preferenceEnabled) return empty(200, "preference_disabled");
    const chat = context.chat;
    if (!chat) return empty(404, "chat_unavailable");
    // Agent persists after its browser finish. The client may retry this read
    // briefly; no reservation/model work occurs until the source is settled.
    const completed =
      chat.finish_reason === "stop" &&
      !chat.active_stream_id &&
      !chat.active_trigger_run_id &&
      !chat.active_agent_approval_pending &&
      !chat.has_active_agent_user_wait &&
      !chat.canceled_at;
    if (!completed)
      return empty(
        409,
        chat.canceled_at
          ? "source_canceled"
          : chat.active_agent_approval_pending ||
              chat.has_active_agent_user_wait
            ? "source_waiting"
            : chat.active_stream_id || chat.active_trigger_run_id
              ? "source_active"
              : "source_not_successful",
      );
    if (
      context.latestMessage?.id !== messageId ||
      context.latestMessage.role !== "assistant"
    )
      return empty(409, "source_stale");
    // Goal completion is persisted separately from model prose. Do not let a
    // prediction reopen a finished workflow, including an older saved draft.
    if (context.latestMessage.goalAchieved) return empty(200, "goal_complete");
    if (!context.hasLatestSourceContext) return empty(200, "context_empty");
    const mode = chat.default_model_slug === "ask" ? "ask" : "agent";
    // Enrollment eligibility must be identical in both randomized arms.
    await assertUserCanMakeCostIncurringRequest(userId, { signal });
    await enforceRegionalSubscriptionFirst({
      userId,
      subscription,
      country: subscriptionFirstCountryFromRequest(req),
      surface: mode,
      captureExposure: false,
    });
    const saved = enabled ? context.saved : null;
    if (saved) {
      if (saved.consumed || !saved.batch) return empty(200, "saved_consumed");
      // Re-check saved state after eligibility awaits so a concurrent dismissal
      // or consumption in another tab cannot be resurrected.
      const freshSaved = await convex.query(api.nextActions.getForBackend, {
        serviceKey,
        userId,
        chatId,
        messageId,
      });
      return !freshSaved || freshSaved.consumed || !freshSaved.batch
        ? empty(200, "saved_consumed")
        : batchResponse(freshSaved.batch);
    }
    // Returning to a chat only restores existing work; it never spends tokens.
    if (restoreOnly) return empty(200, "restore_miss");
    if (
      !chat.last_run_finished_at ||
      Date.now() - chat.last_run_finished_at > 5 * 60_000
    )
      return empty(200, "source_expired");
    if (enabled) {
      // Re-check after eligibility awaits so a concurrent dismissal or save in
      // another tab short-circuits before reserving budget or calling the model.
      const freshSaved = await convex.query(api.nextActions.getForBackend, {
        serviceKey,
        userId,
        chatId,
        messageId,
      });
      if (freshSaved)
        return freshSaved.consumed || !freshSaved.batch
          ? empty(200, "saved_consumed")
          : batchResponse(freshSaved.batch);
    }
    const sources = context.sources;
    const properties = {
      definition_version: NEXT_ACTIONS_VERSION,
      prompt_version: "ordered-tool-single-reply-v6",
      draft_validation_version: NEXT_ACTIONS_VALIDATION_VERSION,
      provider_accounting_version: 2,
      flag_key: NEXT_ACTIONS_FLAG,
      experiment_version: "next-actions-v1",
      account_metadata_version: 1,
      account_cohort: analyticsAccountCohort ?? "unknown",
      [`$feature/${NEXT_ACTIONS_FLAG}`]: enabled ? "test" : "control",
      chat_id: chatId,
      message_id: messageId,
      mode,
      subscription_tier: subscription,
      assignment: enabled ? "test" : "control",
      $process_person_profile: false,
    };
    // The experiments ended and the flag serves one arm, so the former
    // per-request eligibility event only duplicated `_generated`. A new
    // randomized test must record assignment for both arms again.
    if (!enabled) return empty(200, "not_offered");
    const redis = createRedisClient();
    if (!redis) return empty(200, "reservation_unavailable");
    if (
      (await redis.eval(
        RESERVE,
        [
          `next_actions:${userId}:${messageId}`,
          `next_actions_budget:${userId}`,
        ],
        [],
      )) !== 1
    )
      return empty(200, "generation_reserved_or_budgeted");
    const started = Date.now();
    const batchId = crypto.randomUUID();
    let result;
    progress.stage = "generate";
    try {
      result = await generateNextActions(sources, signal);
    } catch {
      posthog.capture({
        distinctId: userId,
        event: "contextual_next_actions_generated",
        properties: {
          ...properties,
          batch_id: batchId,
          outcome: "unavailable",
          latency_ms: Date.now() - started,
          generation_diagnostic_version: 1,
          generation_reason: "internal_error",
        },
      });
      return empty(200, "provider_unavailable");
    }
    posthog.capture({
      distinctId: userId,
      uuid: uuidv5(`hackerai:next-actions-cost:v1:${batchId}`, uuidv5.URL),
      event: "contextual_next_actions_generated",
      properties: {
        ...properties,
        batch_id: batchId,
        outcome: result.unavailable
          ? "unavailable"
          : result.suggestions.length
            ? "generated"
            : "empty",
        suggestion_count: result.suggestions.length,
        latency_ms: Date.now() - started,
        // Closed categories and validated provider metadata only.
        generation_diagnostic_version: 1,
        generation_reason: result.reason,
        ...(result.finishReason && {
          provider_finish_reason: result.finishReason,
        }),
        ...(result.httpStatus !== undefined && {
          provider_http_status: result.httpStatus,
        }),
        input_tokens: result.inputTokens,
        output_tokens: result.outputTokens,
        model: result.modelId,
        reasoning_tokens: result.reasoningTokens,
        cost_usd: result.cost,
        known_cost_usd: result.knownCost,
        // Standalone product spend, never added to the user's usage charge.
        cost_measurement_version: 1,
        cost_measurement_complete: result.unknownProviderCalls === 0,
        provider_calls: result.providerCalls,
        priced_provider_calls: result.pricedProviderCalls,
        unknown_provider_calls: result.unknownProviderCalls,
        models: result.modelIds,
      },
    });
    progress.stage = "finalize";
    signal.throwIfAborted();
    // Single projected re-check replaces separate full chat, message-page, and
    // last-assistant reads while preserving regeneration and goal-completion fences.
    const finalizeCheck = await convex.query(
      api.messages.isLatestAssistantGoalAchievedForBackend,
      {
        serviceKey,
        userId,
        chatId,
        messageId,
        expectedLastRunFinishedAt: chat.last_run_finished_at,
      },
    );
    if (!finalizeCheck.chatMatches) return empty(200, "source_changed");
    if (
      finalizeCheck.latestMessageId !== messageId ||
      finalizeCheck.latestMessageRole !== "assistant"
    )
      return empty(200, "source_stale");
    if (!result.suggestions.length)
      return empty(
        200,
        result.unavailable ? "provider_unavailable" : "prediction_empty",
      );
    if (finalizeCheck.goalAchieved) return empty(200, "goal_complete");
    progress.stage = "persist";
    const savedBatch = await convex.mutation(api.nextActions.saveForBackend, {
      serviceKey,
      userId,
      chatId,
      messageId,
      finishedAt: chat.last_run_finished_at,
      batch: {
        batchId,
        messageId,
        mode,
        suggestions: result.suggestions,
        validationVersion: NEXT_ACTIONS_VALIDATION_VERSION,
      },
    });
    return savedBatch ? batchResponse(savedBatch) : empty(200, "save_rejected");
  } catch (error) {
    // Optional predictions never surface provider/auth/data errors or content.
    return empty(
      200,
      req.signal.aborted
        ? "request_aborted"
        : signal.aborted
          ? "server_deadline"
          : error instanceof ChatSDKError && error.type === "unauthorized"
            ? "auth_required"
            : error instanceof ChatSDKError &&
                (error.type === "forbidden" || error.type === "rate_limit")
              ? "access_denied"
              : "server_error",
    );
  } finally {
    // Keep event delivery in the request lifetime without delaying the draft.
    // The 15s request budget leaves room inside maxDuration for this flush.
    if (posthog) {
      progress.stage = "register_after";
      after(() => posthog.shutdown(4_000).catch(() => {}));
    }
  }
}

/**
 * Consume optional suggestions with the existing empty-response contract,
 * including auth/data failures; observe one pending stage before hard termination.
 */
export async function DELETE(req: NextRequest) {
  let stage: "authenticate" | "read_request" | "consume" = "authenticate";
  const startedAt = Date.now();
  // The platform's 20s termination can bypass finally; record the pending
  // boundary once beforehand, without delaying or retrying the request.
  const slowTimer = setTimeout(() => {
    try {
      console.warn(
        JSON.stringify({
          event: "next_actions_delete_slow_request",
          diagnostic_version: 1,
          stage,
          elapsed_ms: Math.max(0, Date.now() - startedAt),
          warning_threshold_ms: 10_000,
          request_aborted: req.signal.aborted,
          ...vercelRequestIdField(req),
        }),
      );
    } catch {
      /* Diagnostics cannot change optional prediction behavior. */
    }
  }, 10_000);
  slowTimer.unref?.();
  try {
    const { userId } = await getUserIDAndPro(req, undefined, undefined, {
      skipEntitlements: true,
    });
    stage = "read_request";
    const raw = await req.text();
    if (raw.length > 512) return empty(400);
    const parsed = nextActionsRequestSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return empty(400);
    stage = "consume";
    await getConvexClient(
      AbortSignal.any([req.signal, AbortSignal.timeout(5_000)]),
    ).mutation(api.nextActions.consumeForBackend, {
      serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!,
      userId,
      chatId: parsed.data.chatId,
      messageId: parsed.data.messageId,
    });
    return empty();
  } catch {
    return empty();
  } finally {
    clearTimeout(slowTimer);
  }
}
