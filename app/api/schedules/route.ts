import { geolocation } from "@vercel/functions";
import { rejectUnsafeRequest } from "@/lib/security/same-origin-request";
import { after, NextRequest, NextResponse } from "next/server";
import { ConvexError } from "convex/values";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { getConvexClient } from "@/lib/db/convex-client";
import type { ServiceQueryResponseObserver } from "@/lib/db/service-client";
import { ChatSDKError } from "@/lib/errors";
import { abortableDelay } from "@/lib/utils/abortable-delay";
import { phLogger } from "@/lib/posthog/server";
import { getRegionalExecutionContextForVercelRequest } from "@/lib/api/trigger-region";
import { privateConditionalJsonResponse } from "@/lib/api/http-cache";
import {
  canUseRetestReminders,
  canUseScheduledAgentRuns,
  canUseSchedules,
} from "@/lib/schedules/access";
import {
  scheduledRunTemplate,
  validateAgentPrompt,
  type ScheduledAgentRunTemplate,
} from "@/lib/schedules/agent-run";
import { enqueueScheduledAgentRun } from "@/lib/schedules/agent-run-dispatch";
import {
  RETEST_REMINDER_EVENTS,
  RETEST_REMINDERS_TEST_VARIANT,
  retestReminderEventProperties,
  type RetestReminderEvent,
} from "@/lib/schedules/retest-reminder";
import { validateSchedule } from "@/lib/schedules/recurrence";
import {
  rejectionReasonForMessage,
  type ScheduleRejectionReason,
} from "@/lib/schedules/rejections";
import {
  SCHEDULE_EVENT,
  scheduleEventProperties,
  scheduleOutcome,
  type ScheduleEvent,
} from "@/lib/schedules/telemetry";
import { assertUserCanAccessChatHistory } from "@/lib/suspensions";

const privateHeaders = { "Cache-Control": "private, no-store" };
// GET reads only. Two bounded history reads plus the gate's 250ms backoff
// settle within ~8.25s; POST keeps its single read before any writes.
const SCHEDULES_GET_HISTORY_READ_ATTEMPT_TIMEOUT_MS = 4_000;
// The list's first read; expiry before response headers may spend the retry.
const SCHEDULES_LIST_INITIAL_READ_TIMEOUT_MS = 10_000;
// The list's one retry, backoff included, ends within this window.
const SCHEDULES_LIST_RETRY_WINDOW_MS = 4_000;
const SCHEDULES_LIST_RETRY_BACKOFF_MS = 250;

type HistoryReadOptions = Parameters<typeof assertUserCanAccessChatHistory>[1];

type SchedulesGetStage =
  | "authenticate"
  | "history_access"
  | "read_request"
  | "read_report"
  | "load_schedules"
  | "response";

async function context(
  req: NextRequest,
  historyRead?: HistoryReadOptions,
  onHistoryAccess?: () => void,
) {
  const { userId, subscription, organizationId } = await getUserIDAndPro(req);
  onHistoryAccess?.();
  await assertUserCanAccessChatHistory(userId, historyRead);
  const enabled = canUseSchedules(subscription);
  return {
    enabled,
    organizationId,
    subscription,
    userId,
    owner: { serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY!, userId },
  };
}

/** Raised only by the list's own deadlines, never by caller cancellation. */
class SchedulesListDeadlineError extends Error {
  override name = "TimeoutError";
}

type ScheduleOwner = { serviceKey: string; userId: string };

/**
 * One list read that aborts its transport at `signal` and settles then even
 * when the transport ignores cancellation, so a late reply is never used.
 */
async function readList(
  owner: ScheduleOwner,
  signal: AbortSignal,
  observe?: ServiceQueryResponseObserver,
) {
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  try {
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    return await Promise.race([
      getConvexClient(signal, observe).query(api.findingReports.list, owner),
      aborted,
    ]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * GET's schedule list. The first read has its own deadline. The request's
 * single shared retry may be spent only when that deadline expires before
 * response headers, or on a raw HTTP 502 or 520 without Retry-After, observed
 * by this read's signed transport and surfaced by the SDK as a plain Error.
 * The retry, backoff included, is bounded and ends with `signal`.
 */
async function listSchedules(
  owner: ScheduleOwner,
  signal: AbortSignal,
  reserveRetry: () => boolean,
  observeInitialStatus: (status: number) => void,
) {
  let observed = false;
  let initialSettled = false;
  let retryStatus: 502 | 520 | undefined;
  const observe: ServiceQueryResponseObserver = ({ status, hasRetryAfter }) => {
    // A late first reply cannot classify the request or authorize a retry.
    if (initialSettled) return;
    observed = true;
    retryStatus =
      !hasRetryAfter && (status === 502 || status === 520) ? status : undefined;
    observeInitialStatus(status);
  };
  const initialDeadline = new AbortController();
  const initialTimer = setTimeout(
    () =>
      initialDeadline.abort(
        new SchedulesListDeadlineError(
          "Schedules list initial read deadline exceeded",
        ),
      ),
    SCHEDULES_LIST_INITIAL_READ_TIMEOUT_MS,
  );
  let reason: "deadline_exceeded" | "bad_gateway" | "http_520" | undefined;
  try {
    return await readList(
      owner,
      AbortSignal.any([signal, initialDeadline.signal]),
      observe,
    );
  } catch (error) {
    if (!signal.aborted) {
      if (
        initialDeadline.signal.aborted &&
        error === initialDeadline.signal.reason
      ) {
        if (!observed) reason = "deadline_exceeded";
      } else if (
        retryStatus !== undefined &&
        error instanceof Error &&
        error.constructor === Error
      )
        reason = retryStatus === 520 ? "http_520" : "bad_gateway";
    }
    if (!reason || !reserveRetry()) throw error;
  } finally {
    initialSettled = true;
    clearTimeout(initialTimer);
  }
  const deadline = new AbortController();
  const retrySignal = AbortSignal.any([signal, deadline.signal]);
  const timer = setTimeout(
    () =>
      deadline.abort(
        new SchedulesListDeadlineError(
          "Schedules list retry deadline exceeded",
        ),
      ),
    SCHEDULES_LIST_RETRY_WINDOW_MS,
  );
  const fields = {
    reason,
    retry_limit: 1,
    retry_window_ms: SCHEDULES_LIST_RETRY_WINDOW_MS,
  };
  try {
    console.warn(
      JSON.stringify({ event: "schedules_list_read_retry", ...fields }),
    );
    await abortableDelay(SCHEDULES_LIST_RETRY_BACKOFF_MS, retrySignal);
    const schedules = await readList(owner, retrySignal);
    console.info(
      JSON.stringify({
        event: "schedules_list_read_retry_result",
        ...fields,
        outcome: "read_succeeded",
      }),
    );
    return schedules;
  } catch (retryError) {
    console.warn(
      JSON.stringify({
        event: "schedules_list_read_retry_result",
        ...fields,
        outcome: signal.aborted
          ? "canceled"
          : deadline.signal.aborted
            ? "deadline_exceeded"
            : "exhausted",
      }),
    );
    throw retryError;
  } finally {
    clearTimeout(timer);
  }
}

function failure(message: string, status: number) {
  return NextResponse.json({ message }, { status, headers: privateHeaders });
}

// The SDK can surface a rejected HTTP response and an application error
// as the same plain Error. Keep only the first observed list response.
function listResponseBucket(status?: number) {
  if (status === undefined) return "unobserved";
  if (status === 200) return "http_200";
  if (status === 429) return "http_429";
  if (status >= 400 && status < 500) return "other_4xx";
  return "other";
}

function handleError(
  error: unknown,
  getStage?: SchedulesGetStage,
  initialListStatus?: number,
) {
  if (error instanceof ChatSDKError) return error.toResponse();
  if (error instanceof ConvexError && typeof error.data === "string") {
    const status =
      error.data === "Schedule not found."
        ? 404
        : error.data.startsWith("Wait ")
          ? 429
          : 400;
    return failure(error.data, status);
  }
  console.error("Finding report schedules request failed", {
    errorType: error instanceof Error ? error.name : "unknown",
    ...(getStage && { schedules_get_stage_v1: getStage }),
    ...(getStage === "load_schedules" && {
      schedules_list_initial_response_v1: listResponseBucket(initialListStatus),
    }),
  });
  return failure("Could not update schedules. Try again.", 500);
}

export async function GET(req: NextRequest) {
  let stage: SchedulesGetStage = "authenticate";
  let initialListStatus: number | undefined;
  // One extra read per request, shared by the history gate and the list.
  let retryAvailable = true;
  const reserveRetry = () => {
    const reserved = retryAvailable;
    retryAvailable = false;
    return reserved;
  };
  // Ends a pending list retry once the response is decided.
  const settled = new AbortController();
  try {
    const { enabled, owner, subscription, userId } = await context(
      req,
      {
        retryNetworkFailure: true,
        retryBadGateway: true,
        signal: req.signal,
        attemptTimeoutMs: SCHEDULES_GET_HISTORY_READ_ATTEMPT_TIMEOUT_MS,
        reserveRetry,
      },
      () => {
        stage = "history_access";
      },
    );
    stage = "read_request";
    const { searchParams } = req.nextUrl;
    const id = searchParams.get("id") as Id<"finding_report_schedules"> | null;
    if (id) {
      const date = searchParams.get("at");
      if (!date || !Number.isSafeInteger(Number(date)) || Number(date) <= 0) {
        return failure("Choose a report.", 400);
      }
      stage = "read_report";
      const entries = await getConvexClient().query(
        api.findingReports.readRun,
        {
          ...owner,
          id,
          at: Number(date),
        },
      );
      stage = "response";
      return entries === null
        ? failure("Report not found.", 404)
        : privateConditionalJsonResponse(req, { entries });
    }
    stage = "load_schedules";
    const [schedules, agentEnabled] = await Promise.all([
      listSchedules(
        owner,
        req.signal
          ? AbortSignal.any([req.signal, settled.signal])
          : settled.signal,
        reserveRetry,
        (status) => {
          initialListStatus ??= status;
        },
      ),
      enabled
        ? canUseScheduledAgentRuns(userId, subscription)
        : Promise.resolve(false),
    ]);
    stage = "response";
    return privateConditionalJsonResponse(req, {
      enabled,
      agentEnabled,
      visible: enabled || schedules.length > 0,
      schedules,
    });
  } catch (error) {
    return handleError(error, stage, initialListStatus);
  } finally {
    settled.abort();
  }
}

/**
 * Only reached after `canUseRetestReminders` passed, so the arm is the
 * evaluated test variant. Best effort; the POST handler flushes after the
 * response.
 */
function captureRetestReminder(
  userId: string,
  event: (typeof RETEST_REMINDER_EVENTS)["scheduleCreated" | "posted"],
  properties: RetestReminderEvent,
) {
  try {
    phLogger.event(event, {
      ...retestReminderEventProperties(
        RETEST_REMINDERS_TEST_VARIANT,
        properties,
      ),
      userId,
    });
  } catch {
    /* best effort */
  }
}

type Tracked = { userId: string } & Omit<
  ScheduleEvent,
  "outcome" | "rejection_reason"
>;
const TRACKED_ACTIONS = new Set<string>([
  "save",
  "pause",
  "resume",
  "archive",
  "delete",
  "run",
]);

export async function POST(req: NextRequest) {
  const rejected = rejectUnsafeRequest(req, { jsonBody: true });
  if (rejected) return rejected;
  let tracked: Tracked | undefined;
  let rejection: ScheduleRejectionReason | undefined;
  const response = await handlePost(
    req,
    (fields) => {
      tracked = fields;
    },
    (reason) => {
      rejection = reason;
    },
  );
  if (tracked) {
    // Observability must never change the response.
    try {
      const { userId, ...event } = tracked;
      phLogger.event(SCHEDULE_EVENT, {
        ...scheduleEventProperties({
          ...event,
          outcome: scheduleOutcome(response.status),
          rejection_reason: rejection ?? "other",
        }),
        userId,
      });
      after(() => phLogger.flush());
    } catch {
      /* best effort */
    }
  }
  return response;
}

async function handlePost(
  req: NextRequest,
  track: (fields: Tracked) => void,
  reject: (reason: ScheduleRejectionReason) => void,
) {
  /** A refusal: the same response, plus its reason for the event. */
  const refuse = (
    message: string,
    status: number,
    reason: ScheduleRejectionReason,
  ) => {
    reject(reason);
    return failure(message, status);
  };
  try {
    const { enabled, owner, organizationId, subscription, userId } =
      await context(req);
    const body = await req.json().catch(() => null);
    if (!body || typeof body.action !== "string")
      return failure("Choose an action.", 400);
    const action = body.action;
    const id =
      typeof body.id === "string"
        ? (body.id as Id<"finding_report_schedules">)
        : undefined;
    if (TRACKED_ACTIONS.has(action)) {
      const cadence = body.definition?.timing?.type;
      track({
        userId,
        operation: action as Tracked["operation"],
        ...(action === "run" && { trigger: "manual" as const }),
        ...(body.surface === "chat" && {
          surface: "chat" as const,
          kind: "agent" as const,
        }),
        ...(action === "save" && {
          created: !id,
          ...(["once", "interval", "weekly"].includes(cadence) && { cadence }),
          ...(typeof body.prompt === "string" && { kind: "agent" as const }),
        }),
      });
    }
    if (action !== "save" && !id)
      return refuse("Choose a schedule.", 400, "invalid");
    if (!enabled && !["pause", "archive", "delete"].includes(action)) {
      return refuse(
        "Schedules are unavailable for this account.",
        403,
        "account_unavailable",
      );
    }
    const db = getConvexClient();
    if (action === "save") {
      let definition;
      try {
        definition = validateSchedule(body.definition);
      } catch (error) {
        return refuse(
          error instanceof Error ? error.message : "Check your schedule.",
          400,
          "invalid",
        );
      }
      // A schedule with a task is an Agent task: each run starts Agent work.
      // An edit sends the task too; the stored kind decides.
      let prompt: string | undefined;
      let agentRun: ScheduledAgentRunTemplate | undefined;
      if (body.prompt !== undefined) {
        try {
          prompt = validateAgentPrompt(body.prompt);
        } catch (error) {
          return refuse(
            error instanceof Error ? error.message : "Check the task.",
            400,
            "invalid",
          );
        }
        if (!(await canUseScheduledAgentRuns(userId, subscription)))
          return refuse(
            "Agent tasks are unavailable for this account.",
            403,
            "agent_tasks_unavailable",
          );
        const userLocation = geolocation(req);
        const placement = getRegionalExecutionContextForVercelRequest(
          req,
          userLocation,
        );
        agentRun = scheduledRunTemplate({
          model: undefined,
          region: placement.triggerRegion,
          region_class: placement.requestRegionClass,
          country: userLocation.country,
        });
      }
      // Tabs opened before this check send no base and save as before.
      let base: (typeof definition & { prompt?: string }) | undefined;
      if (id && body.base) {
        try {
          const { prompt } = body.base;
          if (prompt !== undefined && typeof prompt !== "string") throw prompt;
          base = { ...validateSchedule(body.base), prompt };
        } catch {
          return refuse("Check your schedule.", 400, "invalid");
        }
      }
      // A new schedule for a finding is a retest reminder.
      const findingId =
        !id && typeof body.findingId === "string" ? body.findingId : undefined;
      if (findingId !== undefined) {
        const valid =
          !!findingId &&
          findingId.length <= 128 &&
          definition.timing.type !== "interval";
        if (!valid || !(await canUseRetestReminders(userId, subscription)))
          return refuse(
            "Retest reminders are unavailable for this account.",
            403,
            valid ? "reminders_unavailable" : "invalid",
          );
      }
      const saved = await db.mutation(api.findingReports.save, {
        ...owner,
        ...definition,
        ...(id ? { id } : {}),
        ...(base && { base }),
        ...(organizationId ? { organizationId } : {}),
        ...(findingId !== undefined && { findingId }),
        ...(prompt !== undefined && { prompt, agentRun, userConfirmed: true }),
      });
      if (findingId !== undefined && definition.timing.type !== "interval")
        captureRetestReminder(userId, RETEST_REMINDER_EVENTS.scheduleCreated, {
          cadence: definition.timing.type,
        });
      return NextResponse.json({ id: saved });
    }
    if (!id) return refuse("Choose a schedule.", 400, "invalid");
    // Only the stored schedule determines whether a revision confirms an
    // Agent task. Convex rejects missing or stale confirmations on activation.
    const hasRevision =
      action === "resume" && Number.isSafeInteger(body.revision);
    const schedule =
      action === "run" || hasRevision
        ? (await db.query(api.findingReports.list, owner)).find(
            (row) => row.id === id,
          )
        : undefined;
    const isAgent = schedule?.prompt !== undefined;
    if (action === "run") {
      // A reminder also needs its experiment arm, so the flag gates a manual
      // run as it gates a due one. Report runs keep the check above.
      const isReminder = schedule?.findingId !== undefined;
      const reminderAccess =
        isReminder && (await canUseRetestReminders(userId, subscription));
      const agentAccess =
        isAgent && (await canUseScheduledAgentRuns(userId, subscription));
      const result = await db.mutation(api.findingReports.generate, {
        ...owner,
        id,
        ...(isReminder && { reminderAccess }),
        ...(isAgent && { agentAccess }),
      });
      if (result === null) return failure("This schedule is unavailable.", 409);
      if (typeof result === "number") return NextResponse.json({ at: result });
      if ("agentChatId" in result) {
        // The run was recorded as skipped and nothing started.
        if (result.agentChatId === null)
          return refuse(
            "Agent tasks are unavailable for this account.",
            403,
            "agent_tasks_unavailable",
          );
        await enqueueScheduledAgentRun({
          scheduleId: id,
          userId,
          at: result.at,
          trigger: "manual",
          ...(process.env.NEXT_PUBLIC_CONVEX_URL && {
            convexUrl: process.env.NEXT_PUBLIC_CONVEX_URL,
          }),
        });
        return NextResponse.json({ chatId: result.agentChatId });
      }
      // The run was recorded as skipped and nothing was posted.
      if (!reminderAccess)
        return refuse(
          "Retest reminders are unavailable for this account.",
          403,
          "reminders_unavailable",
        );
      // A retest reminder: the prepared request went to the finding's chat.
      if (result.posted)
        captureRetestReminder(userId, RETEST_REMINDER_EVENTS.posted, {
          trigger: "manual",
          reminder_posted_at: result.at,
        });
      return NextResponse.json({ posted: result.posted });
    }
    if (action === "delete") {
      await db.mutation(api.findingReports.removeArchived, { ...owner, id });
      return NextResponse.json({ ok: true });
    }
    const state =
      action === "pause"
        ? "paused"
        : action === "resume"
          ? "active"
          : action === "archive"
            ? "archived"
            : undefined;
    if (!state) return refuse("Choose an action.", 400, "invalid");
    const confirming = hasRevision && isAgent;
    if (confirming && !(await canUseScheduledAgentRuns(userId, subscription)))
      return refuse(
        "Agent tasks are unavailable for this account.",
        403,
        "agent_tasks_unavailable",
      );
    await db.mutation(api.findingReports.setState, {
      ...owner,
      id,
      state,
      ...(confirming && { confirmedRevision: body.revision }),
    });
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof ConvexError && typeof error.data === "string")
      reject(rejectionReasonForMessage(error.data));
    return handleError(error);
  }
}
