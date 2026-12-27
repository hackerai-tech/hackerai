import { ConvexError, v } from "convex/values";
import {
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./lib/serviceFunctions";
import type { Doc } from "./_generated/dataModel";
import type { UserIdentity } from "convex/server";
import { validateServiceKey } from "./lib/utils";
import { getOwnedChat } from "./lib/ownedChat";
import { isUserDeletionFenced } from "./lib/userDeletionFence";
import {
  localAutoContinueReasonValidator,
  localAutoContinueStateValidator,
} from "./lib/localAutoContinueValidators";
import { LOCAL_CONNECTION_LOST_FINISH_REASON } from "../lib/chat/local-connection-stop";
import {
  LOCAL_AUTO_CONTINUE_CAP_WINDOW_MS,
  LOCAL_AUTO_CONTINUE_MAX_STOP_AGE_MS,
  LOCAL_AUTO_CONTINUE_START_LEASE_MS,
  localAutoContinueCapAllows,
  localAutoContinueMessageId,
  localAutoContinueSandboxPreference,
  localAutoContinueStopEligibility,
  type LocalAutoContinueReason,
} from "../lib/chat/local-auto-continue";
import {
  authSessionBinding,
  sameAuthSession,
} from "../lib/auth/session-binding";

/**
 * The durable decision record for HAC-275. Each row is keyed by the stopped
 * run's ID; every transition out of `awaiting_return` happens in one Convex
 * mutation, so concurrent reports (retries, reconnect storms, two tabs) can
 * never let more than one caller claim a stop's continuation.
 *
 * A stop continues automatically only for the WorkOS sign-in session that ran
 * it. The stop keeps its own connection's session binding; the returning
 * connection and the server request that reports, claims and admits it must
 * each carry that same binding. Equality is required, never inferred from a
 * missing sign-out notice, so a sign-out the page could not relay still ends
 * the continuation. A stop without a binding only offers manual Resume.
 */

type Row = Doc<"agent_local_auto_continues">;
type Ctx = QueryCtx | MutationCtx;

const cancelReasonValidator = v.union(
  v.literal("user_stop"),
  v.literal("user_message"),
  v.literal("manual_resume"),
  v.literal("environment_switched"),
);
type BlockReason = Doc<"agent_local_auto_continue_blocks">["reason"];
// A claimed start can only belong to a stop this recent.
const RECENT_STOP_MS =
  LOCAL_AUTO_CONTINUE_MAX_STOP_AGE_MS +
  LOCAL_AUTO_CONTINUE_CAP_WINDOW_MS +
  LOCAL_AUTO_CONTINUE_START_LEASE_MS;

const rowFor = (ctx: Ctx, stoppedRunId: string) =>
  ctx.db
    .query("agent_local_auto_continues")
    .withIndex("by_stopped_run_id", (q) => q.eq("stopped_run_id", stoppedRunId))
    .unique();

const customizationFor = (ctx: Ctx, userId: string) =>
  ctx.db
    .query("user_customization")
    .withIndex("by_user_id", (q) => q.eq("user_id", userId))
    .first();

async function requiresManualResume(ctx: Ctx, userId: string) {
  return (
    (await customizationFor(ctx, userId))?.require_manual_desktop_resume ??
    false
  );
}

export const getManualResumePreference = query({
  args: {},
  returns: v.union(v.boolean(), v.null()),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity || (await isUserDeletionFenced(ctx.db, identity.subject)))
      return null;
    return requiresManualResume(ctx, identity.subject);
  },
});

export const setManualResumePreference = mutation({
  args: { required: v.boolean() },
  returns: v.null(),
  handler: async (ctx, { required }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity)
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Sign in to update this preference.",
      });
    if (await isUserDeletionFenced(ctx.db, identity.subject))
      throw new ConvexError({
        code: "ACCOUNT_DELETING",
        message: "This account is being deleted.",
      });
    const existing = await customizationFor(ctx, identity.subject);
    if ((existing?.require_manual_desktop_resume ?? false) === required)
      return null;
    const patch = {
      require_manual_desktop_resume: required,
      updated_at: Date.now(),
    };
    if (existing) await ctx.db.patch(existing._id, patch);
    else
      await ctx.db.insert("user_customization", {
        user_id: identity.subject,
        ...patch,
      });
    return null;
  },
});

const recentRowsForChat = (ctx: Ctx, chatId: string, now: number) =>
  ctx.db
    .query("agent_local_auto_continues")
    .withIndex("by_chat_and_stopped_at", (q) =>
      q.eq("chat_id", chatId).gt("stopped_at", now - RECENT_STOP_MS),
    )
    .collect();

/**
 * The automatic continuation that is the chat's active run, however long ago
 * its stop was: a continuation can run past any stop-age window. It may be
 * `cancelled` too, when the user acted while it started and stopping it
 * failed.
 */
async function activeContinuation(
  ctx: Ctx,
  chat: Doc<"chats">,
  userId: string,
) {
  if (!chat.active_trigger_run_id) return undefined;
  const runId = chat.active_trigger_run_id;
  const row = await ctx.db
    .query("agent_local_auto_continues")
    .withIndex("by_continued_run_id", (q) => q.eq("continued_run_id", runId))
    .first();
  return row && row.chat_id === chat.id && row.user_id === userId
    ? row
    : undefined;
}

/** The caller's verified WorkOS session, as a one-way binding. */
const callerSession = (identity: UserIdentity) =>
  authSessionBinding((identity as { sid?: unknown }).sid);

const connectionFor = (ctx: Ctx, connectionId: string) =>
  ctx.db
    .query("local_sandbox_connections")
    .withIndex("by_connection_id", (q) => q.eq("connection_id", connectionId))
    .unique();

/** The user's own Desktop connection that proved its native session. */
async function desktopSession(ctx: Ctx, userId: string, connectionId: string) {
  const connection = await connectionFor(ctx, connectionId);
  if (
    !connection ||
    connection.user_id !== userId ||
    connection.registration_origin !== "desktop" ||
    connection.native_launch_id === undefined ||
    connection.native_page_generation === undefined
  )
    return undefined;
  return connection;
}

/**
 * The user's connected Desktop connection, registered under the same sign-in
 * session as the request reporting it. `requestSession` comes only from the
 * server's own validation of the request's session, never from its body.
 */
async function returningSession(
  ctx: Ctx,
  userId: string,
  connectionId: string,
  requestSession: string | undefined,
) {
  const connection = await desktopSession(ctx, userId, connectionId);
  if (
    !connection ||
    connection.status !== "connected" ||
    !connection.environment_id ||
    !sameAuthSession(connection.auth_session_binding, requestSession)
  )
    return undefined;
  return connection;
}

/** Whether a stop belongs to the sign-in session of this connection. */
const sameSignInSession = (
  row: Row,
  connection: Doc<"local_sandbox_connections">,
) => sameAuthSession(row.auth_session_binding, connection.auth_session_binding);

/**
 * Whether the user saved a message (a send, a manual Resume) in the chat
 * after this stop released it. Read from the messages themselves, so a user
 * action holds even when its cancellation write or its run start failed.
 */
async function userMessagedSince(ctx: Ctx, row: Row, ownHiddenId?: string) {
  const since = row.chat_finished_at ?? row.stopped_at;
  const limit = 20;
  const newer = await ctx.db
    .query("messages")
    .withIndex("by_chat_id", (q) =>
      q.eq("chat_id", row.chat_id).gt("_creationTime", since),
    )
    .take(limit);
  // A full page cannot prove that no later user action exists.
  return (
    newer.length === limit ||
    newer.some(
      (message) =>
        message.role === "user" &&
        !(message.is_hidden && message.id === ownHiddenId),
    )
  );
}

/** Whether the chat's recent automatic starts leave room for one more. */
function capAllowsStart(chatRows: Row[], now: number) {
  const recentStarts = chatRows
    .filter(
      (other) =>
        other.claimed_at !== undefined &&
        (other.state === "starting" ||
          other.state === "started" ||
          // A Stop during startup can cancel a run that was still admitted.
          (other.state === "cancelled" &&
            other.continued_run_id !== undefined)),
    )
    .map((other) => other.claimed_at!);
  return localAutoContinueCapAllows(recentStarts, now);
}

/**
 * The user's Stop or environment switch that applies to a run created at
 * `runStartedAt`. `cancelForChat` settles the stops recorded before the
 * action in the same transaction; this covers the ones recorded after it.
 */
async function userBlock(
  ctx: Ctx,
  chatId: string,
  userId: string,
  runStartedAt: number | undefined,
): Promise<BlockReason | undefined> {
  const block = await ctx.db
    .query("agent_local_auto_continue_blocks")
    .withIndex("by_chat_id", (q) => q.eq("chat_id", chatId))
    .unique();
  if (!block || block.user_id !== userId) return undefined;
  // A stop without its run's start (an older worker) honors any block.
  return runStartedAt === undefined || block.blocked_at >= runStartedAt
    ? block.reason
    : undefined;
}

/**
 * How a reporting connection relates to the stopped run's Desktop session.
 * The same launch returns on the stopped page or a later one (a reload); a
 * new launch (a restart) never does. An earlier page of the same launch is
 * stale, not a replacement, so it settles nothing.
 */
const returnMatch = (
  row: Row,
  connection: Doc<"local_sandbox_connections">,
): "same_launch" | "replaced" | "stale" => {
  if (
    row.environment_id !== connection.environment_id ||
    row.native_launch_id !== connection.native_launch_id ||
    row.native_page_generation === undefined ||
    connection.native_page_generation === undefined
  )
    return "replaced";
  return connection.native_page_generation >= row.native_page_generation
    ? "same_launch"
    : "stale";
};

const finish = (
  ctx: MutationCtx,
  row: Row,
  state: Row["state"],
  reason: LocalAutoContinueReason | undefined,
  now: number,
) =>
  ctx.db.patch(row._id, {
    state,
    ...(reason ? { reason } : {}),
    settled_at: now,
  });

const decisionValidator = v.object({
  stoppedRunId: v.string(),
  chatId: v.string(),
  state: localAutoContinueStateValidator,
  reason: v.optional(localAutoContinueReasonValidator),
  stopReason: v.optional(v.string()),
  stoppedAt: v.number(),
});

const decision = (row: Row, patch: Partial<Row> = {}) => {
  const next = { ...row, ...patch };
  return {
    stoppedRunId: next.stopped_run_id,
    chatId: next.chat_id,
    state: next.state,
    ...(next.reason ? { reason: next.reason } : {}),
    ...(next.stop_reason ? { stopReason: next.stop_reason } : {}),
    stoppedAt: next.stopped_at,
  };
};

/**
 * Called by the worker after a Desktop run stopped for a lost connection and
 * released its chat. Idempotent: a repeated call returns the first decision.
 */
export const recordStop = mutation({
  args: {
    serviceKey: v.string(),
    stoppedRunId: v.string(),
    chatId: v.string(),
    userId: v.string(),
    stopReason: v.optional(v.string()),
    /** When Trigger created the stopped run. */
    runStartedAt: v.optional(v.number()),
    connectionId: v.optional(v.string()),
    usageLimited: v.boolean(),
    sandboxPreference: v.optional(v.string()),
    agentPermissionMode: v.optional(v.string()),
    selectedModel: v.optional(v.string()),
  },
  returns: v.object({ created: v.boolean(), decision: decisionValidator }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    // Account deletion has started: never write a row its cleanup may have
    // already swept. Not created, so the worker reports nothing.
    if (await isUserDeletionFenced(ctx.db, args.userId))
      return {
        created: false,
        decision: {
          stoppedRunId: args.stoppedRunId,
          chatId: args.chatId,
          state: "ineligible" as const,
          reason: "account_deleting" as const,
          stoppedAt: Date.now(),
        },
      };
    const existing = await rowFor(ctx, args.stoppedRunId);
    if (existing) return { created: false, decision: decision(existing) };
    const now = Date.now();
    const chat = await getOwnedChat(ctx, args.chatId, args.userId);
    const connection = args.connectionId
      ? await desktopSession(ctx, args.userId, args.connectionId)
      : undefined;
    const eligibility = localAutoContinueStopEligibility(args.stopReason);
    const chatReleased =
      !!chat &&
      chat.finish_reason === LOCAL_CONNECTION_LOST_FINISH_REASON &&
      chat.active_trigger_run_id === undefined;
    const chatRows = await recentRowsForChat(ctx, args.chatId, now);
    // A late report: a later run's stop already recorded the chat's current
    // finish, so that finish is not this run's.
    const laterStopRecorded =
      chatReleased &&
      chat.last_run_finished_at !== undefined &&
      chatRows.some(
        (other) =>
          other.stopped_run_id !== args.stoppedRunId &&
          other.chat_finished_at !== undefined &&
          other.chat_finished_at >= chat.last_run_finished_at!,
      );
    // Whether this run is still the chat's latest: no other run owns it or
    // changed its finish since this one stopped.
    const latestRun =
      !!chat &&
      (chat.active_trigger_run_id === undefined ||
        chat.active_trigger_run_id === args.stoppedRunId) &&
      chat.finish_reason === LOCAL_CONNECTION_LOST_FINISH_REASON &&
      !laterStopRecorded;
    // The user stopped or left this computer while this run was theirs.
    const blocked = await userBlock(
      ctx,
      args.chatId,
      args.userId,
      args.runStartedAt,
    );
    const reason: LocalAutoContinueReason | undefined = !eligibility.eligible
      ? eligibility.reason
      : args.usageLimited
        ? "usage_limit"
        : !connection ||
            // Only the sign-in session that ran it may continue it.
            connection.auth_session_binding === undefined ||
            // The continuation must be able to target exactly this computer.
            !localAutoContinueSandboxPreference(
              args.sandboxPreference,
              connection.environment_id,
            )
          ? "session_unproven"
          : !latestRun
            ? laterStopRecorded
              ? "superseded"
              : "chat_changed"
            : blocked;
    // An earlier stop that never continued is replaced by this newer one. A
    // stale report never replaces the stop of a run that came after it.
    if (latestRun) {
      for (const older of chatRows) {
        if (older.state === "awaiting_return")
          await finish(ctx, older, "cancelled", "superseded", now);
      }
    }
    const id = await ctx.db.insert("agent_local_auto_continues", {
      stopped_run_id: args.stoppedRunId,
      chat_id: args.chatId,
      user_id: args.userId,
      state: reason
        ? reason === "chat_changed" ||
          reason === "superseded" ||
          reason === blocked
          ? "cancelled"
          : "ineligible"
        : "awaiting_return",
      ...(reason ? { reason, settled_at: now } : {}),
      ...(args.stopReason ? { stop_reason: args.stopReason } : {}),
      stopped_at: now,
      ...(chatReleased && latestRun && chat.last_run_finished_at !== undefined
        ? { chat_finished_at: chat.last_run_finished_at }
        : {}),
      ...(args.connectionId ? { connection_id: args.connectionId } : {}),
      ...(connection && {
        environment_id: connection.environment_id,
        native_launch_id: connection.native_launch_id,
        native_page_generation: connection.native_page_generation,
      }),
      // From the stopped run's own connection only, never from a request.
      ...(connection?.auth_session_binding !== undefined && {
        auth_session_binding: connection.auth_session_binding,
      }),
      ...(args.sandboxPreference
        ? { sandbox_preference: args.sandboxPreference }
        : {}),
      ...(args.agentPermissionMode
        ? { agent_permission_mode: args.agentPermissionMode }
        : {}),
      ...(args.selectedModel ? { selected_model: args.selectedModel } : {}),
    });
    const row = await ctx.db.get(id);
    return { created: true, decision: decision(row!) };
  },
});

/** Bounds one report's work per page; the caller reads a few pages. */
const RETURN_BATCH = 50;

/**
 * A Desktop connection reported that it is connected again. Returns one page
 * of the user's waiting stops from that same native launch, newest first;
 * pass `continueCursor` and `stoppedAfter` back for the next. A cursor is
 * valid only for the index range it was read from, so every page of a report
 * keeps its first page's range while the clock moves. Candidates the caller
 * cannot claim yet stay waiting, so a page never hides the older stops behind
 * them. The same computer under a new launch can never be the stopped
 * session again, so its waiting stops become ineligible here, as do stops too
 * old to continue. Only this computer's recent stops are read, so stops
 * elsewhere cannot crowd them out.
 */
export const observeReturn = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    connectionId: v.string(),
    /**
     * The reporting request's validated sign-in session binding. Optional
     * only so an older web deployment's call validates; without it nothing
     * is returned or settled.
     */
    authSessionBinding: v.optional(v.string()),
    cursor: v.optional(v.union(v.string(), v.null())),
    /** The lower bound the cursor's first page returned. */
    stoppedAfter: v.optional(v.number()),
  },
  returns: v.object({
    candidates: v.array(v.object({ stoppedRunId: v.string() })),
    settled: v.array(decisionValidator),
    continueCursor: v.string(),
    isDone: v.boolean(),
    stoppedAfter: v.optional(v.number()),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const connection = await returningSession(
      ctx,
      args.userId,
      args.connectionId,
      args.authSessionBinding,
    );
    const environmentId = connection?.environment_id;
    if (!connection || !environmentId)
      return { candidates: [], settled: [], continueCursor: "", isDone: true };
    const now = Date.now();
    // A later page may reach stops that aged past the bound since page one;
    // `claimReturn` settles those as too old.
    const oldest =
      (args.cursor ? args.stoppedAfter : undefined) ??
      now - LOCAL_AUTO_CONTINUE_MAX_STOP_AGE_MS;
    const waiting = (range: "recent" | "expired") =>
      ctx.db
        .query("agent_local_auto_continues")
        .withIndex("by_user_environment_state_stopped_at", (q) => {
          const scoped = q
            .eq("user_id", args.userId)
            .eq("environment_id", environmentId)
            .eq("state", "awaiting_return");
          return range === "recent"
            ? scoped.gt("stopped_at", oldest)
            : scoped.lte("stopped_at", oldest);
        })
        .order("desc");
    const recent = await waiting("recent").paginate({
      cursor: args.cursor ?? null,
      numItems: RETURN_BATCH,
    });
    const candidates = [];
    const settled = [];
    for (const row of recent.page) {
      const match = returnMatch(row, connection);
      if (match === "same_launch" && sameSignInSession(row, connection)) {
        candidates.push({ stoppedRunId: row.stopped_run_id });
      } else if (match === "same_launch") {
        // A newer page of this launch signed in again (or the stop predates
        // session bindings): the stopped session can never return here.
        const reason =
          row.auth_session_binding === undefined
            ? "session_unproven"
            : "session_replaced";
        await finish(ctx, row, "ineligible", reason, now);
        settled.push(decision(row, { state: "ineligible", reason }));
      } else if (match === "replaced") {
        await finish(ctx, row, "ineligible", "session_replaced", now);
        settled.push(
          decision(row, { state: "ineligible", reason: "session_replaced" }),
        );
      }
    }
    // Once per report, on its first page.
    const expired = args.cursor
      ? []
      : await waiting("expired").take(RETURN_BATCH);
    for (const row of expired) {
      await finish(ctx, row, "ineligible", "stop_too_old", now);
      settled.push(
        decision(row, { state: "ineligible", reason: "stop_too_old" }),
      );
    }
    return {
      candidates,
      settled,
      continueCursor: recent.continueCursor,
      isDone: recent.isDone,
      stoppedAfter: oldest,
    };
  },
});

/**
 * The eligible moment: the stopped run's own Desktop launch is back. Exactly
 * one caller moves the row out of `awaiting_return`; everyone else gets
 * `claimed: false`. `exposed` is true only for that caller, and only when the
 * stop was still eligible, so exposure is counted once per stop.
 */
export const claimReturn = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    stoppedRunId: v.string(),
    connectionId: v.string(),
    /** The claiming request's validated sign-in session binding. */
    authSessionBinding: v.optional(v.string()),
    /** Deprecated and ignored. Web deployed before this cleanup still sends it. */
    variant: v.optional(v.union(v.literal("control"), v.literal("test"))),
  },
  returns: v.union(
    v.object({ claimed: v.literal(false), pending: v.boolean() }),
    v.object({
      claimed: v.literal(true),
      exposed: v.boolean(),
      decision: decisionValidator,
      settings: v.object({
        sandboxPreference: v.optional(v.string()),
        agentPermissionMode: v.optional(v.string()),
        selectedModel: v.optional(v.string()),
      }),
    }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await rowFor(ctx, args.stoppedRunId);
    if (!row || row.user_id !== args.userId || row.state !== "awaiting_return")
      return { claimed: false as const, pending: false };
    const connection = await returningSession(
      ctx,
      args.userId,
      args.connectionId,
      args.authSessionBinding,
    );
    if (
      !connection ||
      returnMatch(row, connection) !== "same_launch" ||
      !sameSignInSession(row, connection)
    )
      return { claimed: false as const, pending: false };
    // The run will be pinned to this exact connection, so it must already
    // serve commands. The Desktop reports again shortly.
    if (connection.ready === false)
      return { claimed: false as const, pending: true };
    const now = Date.now();
    const sandboxPreference = localAutoContinueSandboxPreference(
      row.sandbox_preference,
      row.environment_id,
    );
    const settings = {
      ...(sandboxPreference ? { sandboxPreference } : {}),
      ...(row.agent_permission_mode
        ? { agentPermissionMode: row.agent_permission_mode }
        : {}),
      ...(row.selected_model ? { selectedModel: row.selected_model } : {}),
    };
    const settle = async (
      state: Row["state"],
      reason: LocalAutoContinueReason | undefined,
      exposed: boolean,
      patch: Partial<Row> = {},
    ) => {
      await ctx.db.patch(row._id, {
        state,
        ...(reason ? { reason } : {}),
        ...(state === "starting" ? {} : { settled_at: now }),
        ...patch,
      });
      return {
        claimed: true as const,
        exposed,
        decision: decision(row, { state, reason, ...patch }),
        settings,
      };
    };
    if (now - row.stopped_at > LOCAL_AUTO_CONTINUE_MAX_STOP_AGE_MS)
      return settle("ineligible", "stop_too_old", false);
    // Never start on a generic preference that could pick another Desktop.
    if (!sandboxPreference)
      return settle("ineligible", "session_unproven", false);
    const chat = await getOwnedChat(ctx, row.chat_id, args.userId);
    // The stopped run has not released its chat yet; ask again shortly.
    if (chat?.active_trigger_run_id === row.stopped_run_id)
      return { claimed: false as const, pending: true };
    if (
      !chat ||
      chat.active_trigger_run_id !== undefined ||
      chat.active_agent_user_wait !== undefined ||
      chat.canceled_at !== undefined ||
      chat.finish_reason !== LOCAL_CONNECTION_LOST_FINISH_REASON ||
      (row.chat_finished_at !== undefined &&
        chat.last_run_finished_at !== row.chat_finished_at)
    )
      return settle("cancelled", "chat_changed", false);
    // The user's own message wins, even if cancelling this stop failed.
    if (await userMessagedSince(ctx, row))
      return settle("cancelled", "user_message", false);
    if (await requiresManualResume(ctx, args.userId))
      return settle("manual", "user_opt_out", false, { returned_at: now });
    if (!capAllowsStart(await recentRowsForChat(ctx, row.chat_id, now), now))
      return settle("suppressed", "cap", true, { returned_at: now });
    return settle("starting", undefined, true, {
      returned_at: now,
      claimed_at: now,
      claimed_connection_id: connection.connection_id,
    });
  },
});

/**
 * Settles a claimed start. When the user cancelled while it started, returns
 * `cancelled: true` and the user's action, so the caller stops the run it just
 * created. That run stays recorded on the row, so the chat keeps showing it
 * while it still runs (see `getForChat`).
 */
export const settleStart = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    stoppedRunId: v.string(),
    continuedRunId: v.optional(v.string()),
    failureReason: v.optional(
      v.union(v.literal("admission_refused"), v.literal("start_error")),
    ),
  },
  returns: v.object({
    cancelled: v.boolean(),
    reason: v.optional(localAutoContinueReasonValidator),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await rowFor(ctx, args.stoppedRunId);
    if (!row || row.user_id !== args.userId) return { cancelled: false };
    const now = Date.now();
    if (row.state === "starting") {
      await ctx.db.patch(row._id, {
        ...(args.continuedRunId
          ? { state: "started", continued_run_id: args.continuedRunId }
          : { state: "start_failed", reason: args.failureReason }),
        settled_at: now,
      });
      return { cancelled: false };
    }
    if (row.state === "cancelled" && args.continuedRunId) {
      await ctx.db.patch(row._id, { continued_run_id: args.continuedRunId });
      return { cancelled: true, ...(row.reason ? { reason: row.reason } : {}) };
    }
    return { cancelled: false };
  },
});

/**
 * The user acted first: stopped, sent a message, resumed manually or picked
 * another environment. Waiting and in-flight stops of that chat never
 * continue automatically. A Stop or an environment switch is also stored as
 * the chat's block, so a stop recorded later honors it too. Returns the rows
 * it settled, for telemetry, and, for a Stop or switch, the continuation that
 * is the chat's active run, for the caller to stop.
 *
 * A Stop or switch is one user action however often it is sent. Its client
 * sends the same `actionId` with every retry, and a repeat applies the
 * action as first stored: it keeps `blocked_at`, and cancels or stops only
 * stops recorded and continuations claimed by then. So a retry never blocks
 * or cancels a run the user started after acting. A new action has a new ID
 * and blocks from now. Without an ID (the Agent cancel route), every call is
 * a new action.
 */
export const cancelForChat = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    chatId: v.string(),
    reason: cancelReasonValidator,
    actionId: v.optional(v.string()),
  },
  returns: v.object({
    cancelled: v.array(decisionValidator),
    running: v.array(
      v.object({ decision: decisionValidator, continuedRunId: v.string() }),
    ),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    // Account deletion owns this user's rows and runs from here on.
    if (await isUserDeletionFenced(ctx.db, args.userId))
      return { cancelled: [], running: [] };
    const now = Date.now();
    // When the action was first stored; it covers only what existed then.
    let actedAt = now;
    const running = [];
    if (args.reason === "user_stop" || args.reason === "environment_switched") {
      const chat = await getOwnedChat(ctx, args.chatId, args.userId);
      if (!chat) return { cancelled: [], running: [] };
      const block = await ctx.db
        .query("agent_local_auto_continue_blocks")
        .withIndex("by_chat_id", (q) => q.eq("chat_id", args.chatId))
        .unique();
      if (args.actionId !== undefined && block?.action_id === args.actionId)
        actedAt = block.blocked_at;
      // Patching `undefined` clears an earlier action's ID.
      else if (block)
        await ctx.db.patch(block._id, {
          reason: args.reason,
          blocked_at: now,
          action_id: args.actionId,
        });
      else
        await ctx.db.insert("agent_local_auto_continue_blocks", {
          chat_id: args.chatId,
          user_id: args.userId,
          reason: args.reason,
          blocked_at: now,
          ...(args.actionId !== undefined && { action_id: args.actionId }),
        });
      // A continuation that already started would keep running on the
      // computer the user stopped or left.
      const active = await activeContinuation(ctx, chat, args.userId);
      if (
        active?.continued_run_id &&
        active.claimed_at !== undefined &&
        active.claimed_at <= actedAt
      )
        running.push({
          decision: decision(active),
          continuedRunId: active.continued_run_id,
        });
    }
    const cancelled = [];
    for (const row of await recentRowsForChat(ctx, args.chatId, now)) {
      if (row.user_id !== args.userId || row.stopped_at > actedAt) continue;
      if (row.state === "awaiting_return" || row.state === "starting") {
        await finish(ctx, row, "cancelled", args.reason, now);
        cancelled.push(
          decision(row, { state: "cancelled", reason: args.reason }),
        );
      }
    }
    return { cancelled, running };
  },
});

/** Recheck after the worker reads history, which omits the hidden turn.
 * A send or manual resume wins even if its own dispatch never succeeded. */
export const isCurrentForWorker = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    chatId: v.string(),
    stoppedRunId: v.string(),
    runId: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await rowFor(ctx, args.stoppedRunId);
    if (!row || row.user_id !== args.userId || row.chat_id !== args.chatId)
      return false;
    // Trigger can run before the start route finishes associating its handle.
    if (row.state === "starting") {
      if (
        row.claimed_at === undefined ||
        Date.now() - row.claimed_at > LOCAL_AUTO_CONTINUE_START_LEASE_MS
      )
        return false;
    } else if (row.state !== "started" || row.continued_run_id !== args.runId)
      return false;
    const chat = await getOwnedChat(ctx, args.chatId, args.userId);
    if (
      !chat ||
      chat.canceled_at !== undefined ||
      (chat.active_trigger_run_id !== undefined &&
        chat.active_trigger_run_id !== args.runId)
    )
      return false;
    return !(await userMessagedSince(
      ctx,
      row,
      localAutoContinueMessageId(row.stopped_run_id),
    ));
  },
});

/** For the start route: whether this stop's continuation is claimed now. */
export const getClaim = query({
  args: {
    serviceKey: v.string(),
    stoppedRunId: v.string(),
    /** The admitting request's validated sign-in session binding. */
    authSessionBinding: v.optional(v.string()),
  },
  returns: v.union(
    v.null(),
    v.object({
      chatId: v.string(),
      userId: v.string(),
      claimedAt: v.number(),
      /** The only sandbox this start may use: the computer that came back. */
      sandboxPreference: v.string(),
      /** The exact connection that claimed it; the run may use no other. */
      connectionId: v.string(),
    }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await rowFor(ctx, args.stoppedRunId);
    const sandboxPreference = row
      ? localAutoContinueSandboxPreference(
          row.sandbox_preference,
          row.environment_id,
        )
      : undefined;
    if (
      !row ||
      !sandboxPreference ||
      row.state !== "starting" ||
      row.claimed_at === undefined ||
      Date.now() - row.claimed_at > LOCAL_AUTO_CONTINUE_START_LEASE_MS
    )
      return null;
    if (
      !row.claimed_connection_id ||
      !sameAuthSession(row.auth_session_binding, args.authSessionBinding)
    )
      return null;
    // Still the same session's connected, ready registration of the stopped
    // computer and launch, as when it claimed.
    const connection = await returningSession(
      ctx,
      row.user_id,
      row.claimed_connection_id,
      args.authSessionBinding,
    );
    if (
      !connection ||
      connection.ready === false ||
      returnMatch(row, connection) !== "same_launch"
    )
      return null;
    if (await requiresManualResume(ctx, row.user_id)) return null;
    return {
      chatId: row.chat_id,
      userId: row.user_id,
      claimedAt: row.claimed_at,
      sandboxPreference,
      connectionId: connection.connection_id,
    };
  },
});

/**
 * The chat's automatic continuation: waiting for its computer, starting, or
 * running. A waiting stop is shown only while it is still the chat's current
 * stop and could continue, so the notice never promises what cannot happen.
 */
export const getForChat = query({
  args: { chatId: v.string() },
  returns: v.union(
    v.null(),
    v.object({
      state: v.union(
        v.literal("awaiting_return"),
        v.literal("starting"),
        v.literal("started"),
      ),
      stoppedRunId: v.string(),
      continuedRunId: v.optional(v.string()),
      /**
       * A waiting stop's last moment to continue. Time alone never re-runs
       * this query, so the client stops showing the promise at this time.
       */
      continuesUntil: v.optional(v.number()),
    }),
  ),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    // Probe the small chat-scoped continuation index before reading the full
    // chats document so Ask, Cloud E2B, and uninterrupted chats do not add
    // chats(args.chatId) to this query's reactive invalidation set.
    const latestRow = await ctx.db
      .query("agent_local_auto_continues")
      .withIndex("by_chat_and_stopped_at", (q) => q.eq("chat_id", args.chatId))
      .order("desc")
      .first();
    if (!latestRow) return null;
    const chat = await getOwnedChat(ctx, args.chatId, identity.subject);
    if (!chat) return null;
    // A continuation the user cancelled while it started is shown too: if
    // stopping it failed, it is still the chat's run and Stop must reach it.
    // Found by its run, so a later stop report for the chat cannot hide it.
    const active = await activeContinuation(ctx, chat, identity.subject);
    if (active)
      return {
        state: "started" as const,
        stoppedRunId: active.stopped_run_id,
        ...(active.continued_run_id
          ? { continuedRunId: active.continued_run_id }
          : {}),
      };
    const now = Date.now();
    if (latestRow.stopped_at < now - RECENT_STOP_MS) return null;
    // Waiting and starting stops are this sign-in session's own: another
    // session's stop can never continue here, so it neither shows nor hides
    // this session's stop.
    const session = await callerSession(identity);
    // Any recent row, not only the newest: a late stop report for the chat
    // can land while a continuation starts. A claim is made within its stop's
    // age limit, so a start still in its lease belongs to a recent stop.
    const rows = await recentRowsForChat(ctx, args.chatId, now);
    const starting = rows.find(
      (row) =>
        row.user_id === identity.subject &&
        sameAuthSession(row.auth_session_binding, session) &&
        row.state === "starting" &&
        row.claimed_at !== undefined &&
        now - row.claimed_at <= LOCAL_AUTO_CONTINUE_START_LEASE_MS,
    );
    // The chat's own stop still waiting for its computer to come back, under
    // the chat conditions `claimReturn` requires.
    const chatWaits =
      chat.active_trigger_run_id === undefined &&
      chat.active_agent_user_wait === undefined &&
      chat.canceled_at === undefined &&
      chat.finish_reason === LOCAL_CONNECTION_LOST_FINISH_REASON;
    const waiting =
      starting || !chatWaits
        ? undefined
        : rows.find(
            (row) =>
              row.user_id === identity.subject &&
              sameAuthSession(row.auth_session_binding, session) &&
              row.state === "awaiting_return" &&
              now - row.stopped_at <= LOCAL_AUTO_CONTINUE_MAX_STOP_AGE_MS &&
              (row.chat_finished_at === undefined ||
                row.chat_finished_at === chat.last_run_finished_at),
          );
    if (starting) {
      if (await requiresManualResume(ctx, identity.subject)) return null;
      return {
        state: "starting" as const,
        stoppedRunId: starting.stopped_run_id,
      };
    }
    // The checks `claimReturn` makes at the return, so the notice never
    // promises a start it would refuse. Its own checks stay: these can change.
    if (
      !waiting ||
      !capAllowsStart(rows, now) ||
      (await userMessagedSince(ctx, waiting)) ||
      (await requiresManualResume(ctx, identity.subject))
    )
      return null;
    return {
      state: "awaiting_return" as const,
      stoppedRunId: waiting.stopped_run_id,
      continuesUntil: waiting.stopped_at + LOCAL_AUTO_CONTINUE_MAX_STOP_AGE_MS,
    };
  },
});

/**
 * The newest stop waiting for this computer, for the Desktop to report its
 * return. A computer can be back before its run's stop is recorded (the stop
 * waits out the recovery window), so the Desktop asks again whenever this
 * changes. Reporting only nudges: `claimReturn` decides.
 */
export const getAwaitingReturn = query({
  args: { environmentId: v.string() },
  returns: v.union(v.null(), v.string()),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    const session = await callerSession(identity);
    if (session === undefined) return null;
    const row = await ctx.db
      .query("agent_local_auto_continues")
      .withIndex("by_user_environment_session_state_stopped_at", (q) =>
        q
          .eq("user_id", identity.subject)
          .eq("environment_id", args.environmentId)
          .eq("auth_session_binding", session)
          .eq("state", "awaiting_return"),
      )
      .order("desc")
      .first();
    return row?.stopped_run_id ?? null;
  },
});
