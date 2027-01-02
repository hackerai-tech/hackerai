import {
  BROWSER_HANDOFF_RESUME_GRACE_MS,
  BROWSER_SESSION_MAX_LIFETIME_MS,
} from "../lib/ai/browser-handoff/constants";
import { v } from "convex/values";
import {
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./lib/serviceFunctions";
import type { Doc } from "./_generated/dataModel";
import { validateServiceKey } from "./lib/utils";
import {
  browserHandoffAbandonAfter,
  effectiveBrowserHandoffState,
} from "./lib/browserHandoffState";
import { recordRunUserWords } from "./lib/agentSteers";
import { syncGoalInputTiming } from "./lib/goalInputTiming";
import { isUserBlockedFromChatHistory } from "./lib/suspensionGuards";
import { hasSavedLoginRuntimeIsolation } from "../lib/security/saved-login-runtime-isolation";
import {
  browserLoginSaveRequestValidator,
  invalid,
  loginSaveFailureCodeValidator,
  normalizeAccountRole,
  normalizeIdentityMarker,
  savedLoginScopeValidator,
  validateCheckPath,
  validateSavedLoginName,
  validateSavedLoginOrigins,
} from "./lib/savedLoginFields";

async function syncParentGoalTiming(
  ctx: MutationCtx,
  row: Pick<
    Doc<"browser_handoffs">,
    "agent_id" | "chat_id" | "user_id" | "run_id"
  >,
) {
  if (row.agent_id === "parent") {
    await syncGoalInputTiming(ctx, {
      chatId: row.chat_id,
      userId: row.user_id,
      runId: row.run_id,
    });
  }
}

const state = v.union(
  v.literal("agent"),
  v.literal("waiting"),
  v.literal("claiming"),
  v.literal("human"),
  v.literal("recovery"),
  v.literal("resuming"),
  v.literal("closed"),
);
const publicSession = v.object({
  sessionId: v.string(),
  runId: v.string(),
  agentId: v.string(),
  state,
  isolatedBrowser: v.optional(v.boolean()),
  grantExpiresAt: v.union(v.number(), v.null()),
  expiresAt: v.number(),
  updatedAt: v.number(),
  // The takeover exit's "Save this login" outcome, for the dialog.
  loginSave: v.optional(
    v.object({
      status: v.union(
        v.literal("pending"),
        v.literal("saved"),
        v.literal("failed"),
      ),
      code: v.optional(loginSaveFailureCodeValidator),
    }),
  ),
});
const privateSession = v.object({
  runActive: v.boolean(),
  hasCompletedTakeover: v.optional(v.boolean()),
  sessionId: v.string(),
  userId: v.string(),
  chatId: v.string(),
  runId: v.string(),
  agentId: v.string(),
  sandboxId: v.string(),
  triggerRegion: v.union(v.string(), v.null()),
  directory: v.string(),
  state,
  grantExpiresAt: v.union(v.number(), v.null()),
  controlledSessionName: v.union(v.string(), v.null()),
  // Parent runs only: when an uncontrolled handoff may be closed as abandoned.
  abandonAfter: v.optional(v.number()),
  // A "Save this login" request waits for the worker (taken with its claim).
  acceptsLoginSaves: v.optional(v.boolean()),
  isolatedBrowser: v.optional(v.boolean()),
  loginSavePending: v.optional(v.boolean()),
  loginSaveRequestedAt: v.optional(v.number()),
  protectedSignInPending: v.optional(v.boolean()),
  protectedSignInRequestedAt: v.optional(v.number()),
  expiresAt: v.number(),
  updatedAt: v.number(),
});
const serviceSessionArgs = {
  serviceKey: v.string(),
  userId: v.string(),
  sessionId: v.string(),
};
const GRANT_MS = 30_000;
const CLAIM_MS = 15_000;
// A worker save that has not finished by then is presumed lost and retaken.
const LOGIN_SAVE_CLAIM_MS = 2 * 60_000;

async function ownsActiveRun(
  ctx: QueryCtx | MutationCtx,
  row: Doc<"browser_handoffs">,
): Promise<boolean> {
  const chat = await ctx.db
    .query("chats")
    .withIndex("by_chat_id", (q) => q.eq("id", row.chat_id))
    .first();
  if (!chat || chat.user_id !== row.user_id || chat.deletion_started_at)
    return false;
  if (row.agent_id === "parent") {
    return chat.active_trigger_run_id === row.run_id;
  }
  const child = await ctx.db
    .query("subagent_runs")
    .withIndex("by_subagent_id", (q) => q.eq("subagent_id", row.agent_id))
    .first();
  return (
    child?.user_id === row.user_id &&
    child.chat_id === row.chat_id &&
    child.trigger_run_id === row.run_id &&
    child.status === "running"
  );
}

async function currentOwner(
  ctx: QueryCtx | MutationCtx,
  row: Doc<"browser_handoffs">,
): Promise<boolean> {
  if (row.state === "closed" || row.expires_at <= Date.now()) return false;
  return ownsActiveRun(ctx, row);
}

async function getSession(
  ctx: QueryCtx | MutationCtx,
  sessionId: string,
  userId: string,
  allowEnded = false,
): Promise<Doc<"browser_handoffs"> | null> {
  const row = await ctx.db
    .query("browser_handoffs")
    .withIndex("by_session_id", (q) => q.eq("session_id", sessionId))
    .first();
  if (!row || row.user_id !== userId) return null;
  if (allowEnded) {
    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", row.chat_id))
      .first();
    if (!chat || chat.user_id !== userId || chat.deletion_started_at)
      return null;
  } else if (!(await currentOwner(ctx, row))) return null;
  // A recovered workspace can register a replacement session in the same
  // run. Older grants must not remain usable even after many replacements.
  const latest = await ctx.db
    .query("browser_handoffs")
    .withIndex("by_chat_and_agent", (q) =>
      q.eq("chat_id", row.chat_id).eq("agent_id", row.agent_id),
    )
    .order("desc")
    .first();
  return latest?._id === row._id ? row : null;
}

function loginSaveView(row: Doc<"browser_handoffs">) {
  if (row.login_save_request) return { status: "pending" as const };
  const result = row.login_save_result;
  if (!result) return undefined;
  return {
    status: result.status,
    ...(result.code ? { code: result.code } : {}),
  };
}

function publicView(row: Doc<"browser_handoffs">) {
  const loginSave = loginSaveView(row);
  return {
    sessionId: row.session_id,
    runId: row.run_id,
    agentId: row.agent_id,
    state: effectiveBrowserHandoffState(row),
    ...(row.isolated_browser && { isolatedBrowser: true }),
    grantExpiresAt: row.grant_expires_at ?? null,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
    ...(loginSave && { loginSave }),
  };
}

/** Browser paths never enter the public reactive result. */
export const getForUser = query({
  args: { chatId: v.string(), agentId: v.string() },
  returns: v.union(publicSession, v.null()),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;
    const row = await ctx.db
      .query("browser_handoffs")
      .withIndex("by_chat_and_agent", (q) =>
        q.eq("chat_id", args.chatId).eq("agent_id", args.agentId),
      )
      .order("desc")
      .first();
    if (
      !row ||
      row.user_id !== identity.subject ||
      !(await currentOwner(ctx, row)) ||
      (await isUserBlockedFromChatHistory(ctx, identity.subject))
    )
      return null;
    return publicView(row);
  },
});

/** Registration is accepted only for the exact running parent or child. */
export const registerForBackend = mutation({
  args: {
    serviceKey: v.string(),
    sessionId: v.string(),
    userId: v.string(),
    chatId: v.string(),
    runId: v.string(),
    agentId: v.string(),
    sandboxId: v.string(),
    triggerRegion: v.optional(v.string()),
    directory: v.string(),
    expiresAt: v.number(),
    acceptsLoginSaves: v.optional(v.boolean()),
    isolatedBrowser: v.optional(v.boolean()),
    replacingSessionId: v.optional(v.string()),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    if (
      !/^\/dev\/shm\/hackerai-browser-[a-f0-9]{24}$/.test(args.directory) ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(args.sandboxId) ||
      args.expiresAt <= Date.now() ||
      args.expiresAt > Date.now() + BROWSER_SESSION_MAX_LIFETIME_MS
    )
      return false;
    const probe = {
      session_id: args.sessionId,
      user_id: args.userId,
      chat_id: args.chatId,
      run_id: args.runId,
      agent_id: args.agentId,
      state: "agent" as const,
      expires_at: args.expiresAt,
    } as Doc<"browser_handoffs">;
    if (!(await currentOwner(ctx, probe))) return false;
    const existing = await ctx.db
      .query("browser_handoffs")
      .withIndex("by_chat_and_agent", (q) =>
        q.eq("chat_id", args.chatId).eq("agent_id", args.agentId),
      )
      .order("desc")
      .take(8);
    // Resolve retries before mutating newer rows, including sessions older than
    // the bounded replacement window. A retired session must never reclaim it.
    const match = await ctx.db
      .query("browser_handoffs")
      .withIndex("by_session_id", (q) => q.eq("session_id", args.sessionId))
      .first();
    if (match)
      return (
        match._id === existing[0]?._id &&
        match.user_id === args.userId &&
        match.run_id === args.runId &&
        match.state !== "closed"
      );
    // Transferring the viewer between runtimes must compare against the
    // current owner in the same mutation that retires its grant.
    const current = existing[0];
    if (args.replacingSessionId !== undefined) {
      if (
        !current ||
        current.session_id !== args.replacingSessionId ||
        current.user_id !== args.userId ||
        current.run_id !== args.runId ||
        current.state !== "agent" ||
        current.expires_at <= Date.now()
      )
        return false;
    } else if (
      current?.isolated_browser &&
      current.run_id === args.runId &&
      current.state !== "closed" &&
      current.expires_at > Date.now()
    ) {
      return false;
    }
    for (const row of existing) {
      if (row.state !== "closed") {
        await ctx.db.patch(row._id, {
          state: "closed",
          grant: undefined,
          grant_expires_at: undefined,
          updated_at: Date.now(),
        });
      }
    }
    await ctx.db.insert("browser_handoffs", {
      session_id: args.sessionId,
      user_id: args.userId,
      chat_id: args.chatId,
      run_id: args.runId,
      agent_id: args.agentId,
      sandbox_id: args.sandboxId,
      trigger_region: args.triggerRegion,
      directory: args.directory,
      state: "agent",
      ...(args.acceptsLoginSaves && { accepts_login_saves: true }),
      ...(args.isolatedBrowser && { isolated_browser: true }),
      // The new viewer owns the outcome, never the consumed request.
      ...(args.replacingSessionId &&
        current?.protected_signin_claimed_at !== undefined && {
          protected_signin_claimed_at: current.protected_signin_claimed_at,
        }),
      expires_at: args.expiresAt,
      updated_at: Date.now(),
    });
    await syncParentGoalTiming(ctx, probe);
    return true;
  },
});

export const getForBackend = query({
  args: {
    ...serviceSessionArgs,
    allowEnded: v.optional(v.boolean()),
    // The signed-in user is asking, not the Agent worker.
    forViewer: v.optional(v.boolean()),
  },
  returns: v.union(privateSession, v.null()),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await getSession(
      ctx,
      args.sessionId,
      args.userId,
      args.allowEnded,
    );
    if (!row) return null;
    if (
      args.forViewer &&
      (await isUserBlockedFromChatHistory(ctx, args.userId))
    )
      return null;
    // Child runs return their own result lifecycle and never get a deadline.
    const abandonAfter =
      row.agent_id === "parent" && row.state !== "closed"
        ? browserHandoffAbandonAfter(row)
        : null;
    return {
      ...(abandonAfter !== null && { abandonAfter }),
      runActive: await currentOwner(ctx, row),
      // Match requestWait's fulfilled-duplicate predicate without reading notes.
      hasCompletedTakeover: !!row.exit_note_ids?.length,
      sessionId: row.session_id,
      userId: row.user_id,
      chatId: row.chat_id,
      runId: row.run_id,
      agentId: row.agent_id,
      sandboxId: row.sandbox_id,
      triggerRegion: row.trigger_region ?? null,
      directory: row.directory,
      state: publicView(row).state,
      grantExpiresAt: row.grant_expires_at ?? null,
      controlledSessionName: row.controlled_session_name ?? null,
      ...(row.accepts_login_saves && { acceptsLoginSaves: true }),
      ...(row.isolated_browser && { isolatedBrowser: true }),
      ...(row.login_save_request && {
        loginSavePending: true,
        loginSaveRequestedAt: row.login_save_request.requested_at,
      }),
      ...(row.protected_signin_request && {
        protectedSignInPending: true,
        protectedSignInRequestedAt: row.protected_signin_request.requested_at,
      }),
      expiresAt: row.expires_at,
      updatedAt: row.updated_at,
    };
  },
});

/** Park the Agent before takeover without keeping a shell command running. */
export const requestWaitForBackend = mutation({
  args: {
    ...serviceSessionArgs,
    expectedUpdatedAt: v.number(),
    requestAnotherTakeover: v.optional(v.boolean()),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (!row) return false;
    if (row.state === "waiting") return true;
    // A takeover or completed resume that won the race must not be overwritten.
    if (row.state !== "agent" || row.updated_at !== args.expectedUpdatedAt)
      return false;
    // The user can finish takeover before the model calls its first wait tool.
    // Treat that request as already fulfilled instead of silently parking again.
    if (row.exit_note_ids?.length && !args.requestAnotherTakeover) return true;
    await ctx.db.patch(row._id, {
      state: "waiting",
      waiting_for_handoff: true,
      updated_at: Date.now(),
    });
    await syncParentGoalTiming(ctx, row);
    return true;
  },
});

export const beginTakeoverForBackend = mutation({
  args: { ...serviceSessionArgs, grant: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (
      !row ||
      args.grant.length < 32 ||
      (row.input_expires_at ?? 0) > Date.now() ||
      (!["agent", "waiting", "recovery"].includes(row.state) &&
        !(
          row.state === "resuming" &&
          row.updated_at + BROWSER_HANDOFF_RESUME_GRACE_MS <= Date.now()
        ) &&
        !(
          ["human", "claiming"].includes(row.state) &&
          (row.grant_expires_at ?? 0) <= Date.now()
        ))
    )
      return false;
    await ctx.db.patch(row._id, {
      state: "claiming",
      grant: args.grant,
      grant_expires_at: Date.now() + CLAIM_MS,
      updated_at: Date.now(),
    });
    await syncParentGoalTiming(ctx, row);
    return true;
  },
});

export const finishTakeoverForBackend = mutation({
  args: {
    ...serviceSessionArgs,
    grant: v.string(),
    browserSessionName: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (
      !row ||
      row.state !== "claiming" ||
      row.grant !== args.grant ||
      (row.grant_expires_at ?? 0) <= Date.now() ||
      !/^[^/\u0000]{1,80}$/.test(args.browserSessionName)
    )
      return false;
    await ctx.db.patch(row._id, {
      state: "human",
      controlled_session_name: args.browserSessionName,
      grant_expires_at: Date.now() + GRANT_MS,
      updated_at: Date.now(),
    });
    return true;
  },
});

export const abortTakeoverForBackend = mutation({
  args: { ...serviceSessionArgs, grant: v.string(), paused: v.boolean() },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (row?.state === "claiming" && row.grant === args.grant) {
      await ctx.db.patch(row._id, {
        state: args.paused
          ? "recovery"
          : row.waiting_for_handoff
            ? "waiting"
            : "agent",
        grant: undefined,
        grant_expires_at: undefined,
        controlled_session_name: undefined,
        updated_at: Date.now(),
      });
      await syncParentGoalTiming(ctx, row);
    }
    return null;
  },
});

export const assertGrantForBackend = mutation({
  args: { ...serviceSessionArgs, grant: v.string(), renew: v.boolean() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (
      !row ||
      row.state !== "human" ||
      row.grant !== args.grant ||
      (row.grant_expires_at ?? 0) <= Date.now()
    )
      return false;
    if (args.renew) {
      await ctx.db.patch(row._id, {
        grant_expires_at: Date.now() + GRANT_MS,
        updated_at: Date.now(),
      });
    }
    return true;
  },
});

export const beginInputForBackend = mutation({
  args: { ...serviceSessionArgs, grant: v.string(), inputId: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (
      !row ||
      row.state !== "human" ||
      row.grant !== args.grant ||
      (row.grant_expires_at ?? 0) <= Date.now() ||
      (row.input_expires_at ?? 0) > Date.now() ||
      args.inputId.length < 16
    )
      return false;
    await ctx.db.patch(row._id, {
      input_id: args.inputId,
      input_expires_at: Date.now() + 30_000,
      grant_expires_at: Date.now() + GRANT_MS,
      updated_at: Date.now(),
    });
    return true;
  },
});

export const finishInputForBackend = mutation({
  args: { ...serviceSessionArgs, inputId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (row?.input_id === args.inputId) {
      await ctx.db.patch(row._id, {
        input_id: undefined,
        input_expires_at: undefined,
        updated_at: Date.now(),
      });
    }
    return null;
  },
});

export const releaseForBackend = mutation({
  args: { ...serviceSessionArgs, grant: v.string() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (!row || row.state !== "human" || row.grant !== args.grant) return false;
    await ctx.db.patch(row._id, {
      state: "recovery",
      grant: undefined,
      grant_expires_at: undefined,
      controlled_session_name: undefined,
      updated_at: Date.now(),
    });
    return true;
  },
});

export const beginResumeForBackend = mutation({
  args: {
    ...serviceSessionArgs,
    grant: v.optional(v.string()),
    protectedSignInRequested: v.optional(v.boolean()),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (
      !row ||
      (!["human", "recovery", "claiming"].includes(row.state) &&
        !(
          row.state === "resuming" &&
          row.updated_at + BROWSER_HANDOFF_RESUME_GRACE_MS <= Date.now()
        )) ||
      (row.input_expires_at ?? 0) > Date.now()
    )
      return false;
    if (
      row.state === "human" &&
      (row.grant_expires_at ?? 0) > Date.now() &&
      row.grant !== args.grant
    )
      return false;
    if (row.state === "claiming" && (row.grant_expires_at ?? 0) > Date.now())
      return false;
    await ctx.db.patch(row._id, {
      state: "resuming",
      ...(!args.protectedSignInRequested && {
        protected_signin_request: undefined,
      }),
      grant: undefined,
      grant_expires_at: undefined,
      controlled_session_name: undefined,
      updated_at: Date.now(),
    });
    return true;
  },
});

export const finishResumeForBackend = mutation({
  args: serviceSessionArgs,
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (!row || row.state !== "resuming") return false;
    await ctx.db.patch(row._id, {
      state: "agent",
      waiting_for_handoff: undefined,
      updated_at: Date.now(),
    });
    await syncParentGoalTiming(ctx, row);
    return true;
  },
});

export const abortResumeForBackend = mutation({
  args: serviceSessionArgs,
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (row?.state === "resuming") {
      await ctx.db.patch(row._id, {
        state: "recovery",
        protected_signin_request: undefined,
        updated_at: Date.now(),
      });
    }
    return null;
  },
});

export const markExposedForBackend = mutation({
  args: serviceSessionArgs,
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (!row || row.exposed_at) return false;
    await ctx.db.patch(row._id, { exposed_at: Date.now() });
    return true;
  },
});

export const closeForBackend = mutation({
  args: { serviceKey: v.string(), sessionId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await ctx.db
      .query("browser_handoffs")
      .withIndex("by_session_id", (q) => q.eq("session_id", args.sessionId))
      .first();
    if (row) {
      await ctx.db.patch(row._id, {
        state: "closed",
        grant: undefined,
        grant_expires_at: undefined,
        controlled_session_name: undefined,
        updated_at: Date.now(),
      });
      await syncParentGoalTiming(ctx, row);
    }
    return null;
  },
});

/**
 * Release the owning parent run from a handoff nobody controls once its
 * deadline passes. Eligibility is rechecked in this transaction: a takeover,
 * renewed grant or resume that commits first defeats it, and every later
 * takeover/resume sees the closed row. The receipt makes a retried or
 * concurrent request for the same still-owned row return the committed result.
 */
export const abandonForBackend = mutation({
  args: serviceSessionArgs,
  returns: v.union(v.literal("abandoned"), v.literal("not_due"), v.null()),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await getSession(ctx, args.sessionId, args.userId, true);
    if (!row || row.agent_id !== "parent" || !(await ownsActiveRun(ctx, row)))
      return null;
    if (row.abandoned_at !== undefined) return "abandoned";
    const now = Date.now();
    if (row.state === "closed" || row.expires_at <= now) return null;
    const deadline = browserHandoffAbandonAfter(row, now);
    if (deadline === null || deadline > now) return "not_due";
    await ctx.db.patch(row._id, {
      state: "closed",
      grant: undefined,
      grant_expires_at: undefined,
      controlled_session_name: undefined,
      input_id: undefined,
      input_expires_at: undefined,
      abandoned_at: now,
      updated_at: now,
    });
    await syncParentGoalTiming(ctx, row);
    return "abandoned";
  },
});

/** Save private Agent context atomically, including after run cleanup. */
export const saveExitNoteForBackend = mutation({
  args: { ...serviceSessionArgs, requestId: v.string(), note: v.string() },
  returns: v.object({
    id: v.string(),
    text: v.string(),
    runActive: v.boolean(),
  }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    if (!/^[a-f0-9-]{36}$/.test(args.requestId) || args.note.length > 4000)
      throw new Error("Invalid handoff note");
    const row = await getSession(ctx, args.sessionId, args.userId, true);
    if (!row) throw new Error("Browser session unavailable");
    const runActive = await currentOwner(ctx, row);
    const id = `browser-handoff-${row.session_id}-${args.requestId}`;
    const existing = await ctx.db
      .query("messages")
      .withIndex("by_message_id", (q) => q.eq("id", id))
      .first();
    if (existing) {
      if (existing.user_id !== args.userId || existing.chat_id !== row.chat_id)
        throw new Error("Invalid handoff message");
      await ctx.db.patch(existing._id, {
        is_hidden: true,
        is_browser_handoff: true,
      });
      return { id, text: "Continue after browser takeover.", runActive };
    }
    if (runActive && row.state !== "resuming")
      throw new Error("Exit takeover must claim resume first");
    const note = args.note.trim();
    const text = note
      ? `I've finished browser takeover.\n\n${note}`
      : "I've finished browser takeover. No additional details to add; please continue the task.";
    await ctx.db.insert("messages", {
      id,
      chat_id: row.chat_id,
      user_id: args.userId,
      role: "user",
      parts: [{ type: "text", text }],
      content: text,
      mode: "agent",
      trigger_run_id: row.run_id,
      is_hidden: true,
      is_browser_handoff: true,
      update_time: Date.now(),
    });
    await ctx.db.patch(row._id, {
      exit_note_ids: [...(row.exit_note_ids ?? []), id].slice(-32),
    });
    // A note left in a helper's browser is for the whole run.
    const parentRunId =
      row.agent_id === "parent"
        ? row.run_id
        : (
            await ctx.db
              .query("subagent_runs")
              .withIndex("by_subagent_id", (q) =>
                q.eq("subagent_id", row.agent_id),
              )
              .first()
          )?.parent_trigger_run_id;
    if (parentRunId)
      await recordRunUserWords(ctx, {
        id,
        chatId: row.chat_id,
        userId: args.userId,
        runId: parentRunId,
        text,
      });
    const chat = await ctx.db
      .query("chats")
      .withIndex("by_chat_id", (q) => q.eq("id", row.chat_id))
      .first();
    if (chat) await ctx.db.patch(chat._id, { update_time: Date.now() });
    // The browser only needs a continuation signal, never the saved note.
    return { id, text: "Continue after browser takeover.", runActive };
  },
});

/** The owning runner re-reads saved notes at model boundaries; no destructive consumption. */
export const getExitNotesForBackend = query({
  args: serviceSessionArgs,
  returns: v.array(
    v.object({
      id: v.string(),
      text: v.string(),
      createdAt: v.optional(v.number()),
    }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    // Browser replacement revokes control, but saved instructions still belong
    // to this run. Do not apply the latest-browser/grant checks to context reads.
    const row = await ctx.db
      .query("browser_handoffs")
      .withIndex("by_session_id", (q) => q.eq("session_id", args.sessionId))
      .first();
    if (!row || row.user_id !== args.userId || !(await ownsActiveRun(ctx, row)))
      return [];
    const messages = await Promise.all(
      (row.exit_note_ids ?? []).map((id) =>
        ctx.db
          .query("messages")
          .withIndex("by_message_id", (q) => q.eq("id", id))
          .first(),
      ),
    );
    return messages.flatMap((message) =>
      message?.user_id === row.user_id &&
      message.chat_id === row.chat_id &&
      message.content
        ? [
            {
              id: message.id,
              text: message.content,
              createdAt: message.update_time ?? message._creationTime,
            },
          ]
        : [],
    );
  },
});

/**
 * Records "Save this login" from the takeover exit, while the user still
 * holds control. Only the authenticated owner's live grant can create it, so
 * no Agent tool can. The worker takes it at its next tool call. A worker that
 * started without saved logins never takes one, so that gets "not_taken".
 */
export const requestLoginSaveForBackend = mutation({
  args: {
    ...serviceSessionArgs,
    grant: v.string(),
    name: v.string(),
    accountRole: v.string(),
    origins: v.array(v.string()),
    checkPath: v.optional(v.string()),
    identityMarker: v.optional(v.string()),
    scope: savedLoginScopeValidator,
    replaceSavedLoginId: v.optional(v.id("saved_logins")),
  },
  returns: v.union(
    v.literal("requested"),
    v.literal("pending"),
    v.literal("unavailable"),
    v.literal("not_taken"),
    v.literal("requires_protected_signin"),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const name = validateSavedLoginName(args.name);
    const accountRole = normalizeAccountRole(args.accountRole);
    const origins = validateSavedLoginOrigins(args.origins);
    const checkPath = validateCheckPath(args.checkPath);
    const identityMarker = normalizeIdentityMarker(args.identityMarker);
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (
      !row ||
      row.state !== "human" ||
      row.grant !== args.grant ||
      (row.grant_expires_at ?? 0) <= Date.now() ||
      !row.controlled_session_name
    )
      return "unavailable";
    if (!row.accepts_login_saves) return "not_taken";
    // When runtime isolation is active, a login can be saved only from a
    // session that lived exclusively in the dedicated browser sandbox.
    if (hasSavedLoginRuntimeIsolation() && !row.isolated_browser) {
      return "requires_protected_signin";
    }
    if (row.login_save_request) return "pending";
    let projectId: Doc<"chats">["project_id"];
    if (args.scope === "project") {
      const chat = await ctx.db
        .query("chats")
        .withIndex("by_chat_id", (q) => q.eq("id", row.chat_id))
        .first();
      projectId = chat?.project_id;
      if (!projectId) invalid("This chat is not in a project");
    }
    await ctx.db.patch(row._id, {
      login_save_request: {
        session_name: row.controlled_session_name,
        name,
        account_role: accountRole,
        origins,
        ...(checkPath ? { check_path: checkPath } : {}),
        ...(identityMarker ? { identity_marker: identityMarker } : {}),
        scope: args.scope,
        ...(projectId ? { project_id: projectId } : {}),
        ...(args.replaceSavedLoginId
          ? { replace_saved_login_id: args.replaceSavedLoginId }
          : {}),
        requested_at: Math.max(
          Date.now(),
          (row.login_save_result?.finished_at ?? 0) + 1,
        ),
      },
      login_save_claimed_at: undefined,
      login_save_result: undefined,
    });
    return "requested";
  },
});

/** The pending save for the running worker, claimed only once handoff ends. */
export const takeLoginSaveForWorker = mutation({
  args: serviceSessionArgs,
  returns: v.union(browserLoginSaveRequestValidator, v.null()),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (
      !row?.login_save_request ||
      row.state !== "agent" ||
      (row.login_save_claimed_at ?? 0) + LOGIN_SAVE_CLAIM_MS > Date.now()
    )
      return null;
    await ctx.db.patch(row._id, { login_save_claimed_at: Date.now() });
    return row.login_save_request;
  },
});

export const finishLoginSaveForWorker = mutation({
  args: {
    ...serviceSessionArgs,
    result: v.union(
      v.object({
        status: v.literal("saved"),
        savedLoginId: v.id("saved_logins"),
      }),
      v.object({
        status: v.literal("failed"),
        code: loginSaveFailureCodeValidator,
      }),
    ),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (!row?.login_save_request || row.login_save_claimed_at === undefined)
      return false;
    const { result } = args;
    await ctx.db.patch(row._id, {
      login_save_request: undefined,
      login_save_claimed_at: undefined,
      login_save_result: {
        status: result.status,
        ...(result.status === "saved"
          ? { saved_login_id: result.savedLoginId }
          : { code: result.code }),
        finished_at: Math.max(Date.now(), row.login_save_request.requested_at),
      },
    });
    return true;
  },
});

const protectedSignInRequestValidator = v.object({
  target_url: v.string(),
  origins: v.array(v.string()),
  requested_at: v.number(),
});

/**
 * Records a seamless transition from an ordinary Agent-VM takeover into a
 * fresh protected sign-in session in the dedicated browser sandbox.
 */
export const requestProtectedSignInForBackend = mutation({
  args: {
    ...serviceSessionArgs,
    grant: v.string(),
    targetUrl: v.string(),
    origins: v.array(v.string()),
  },
  returns: v.union(
    v.literal("requested"),
    v.literal("pending"),
    v.literal("unavailable"),
    v.literal("not_taken"),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    if (!hasSavedLoginRuntimeIsolation()) return "not_taken";
    const origins = validateSavedLoginOrigins(args.origins);
    let parsedTarget: URL | null = null;
    try {
      parsedTarget = new URL(args.targetUrl);
    } catch {
      invalid("Use http or https sites");
    }
    if (
      !parsedTarget ||
      (parsedTarget.protocol !== "http:" &&
        parsedTarget.protocol !== "https:") ||
      parsedTarget.username ||
      parsedTarget.password ||
      !origins.includes(parsedTarget.origin.toLowerCase())
    ) {
      invalid("Sign-in target must match one of the login sites");
      return "unavailable";
    }
    const targetUrl = `${parsedTarget.origin.toLowerCase()}${parsedTarget.pathname || "/"}`;
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (
      !row ||
      row.state !== "human" ||
      row.grant !== args.grant ||
      (row.grant_expires_at ?? 0) <= Date.now()
    )
      return "unavailable";
    if (!row.accepts_login_saves) return "not_taken";
    const pending = row.protected_signin_request;
    if (
      pending &&
      pending.requested_at + LOGIN_SAVE_CLAIM_MS > Date.now() &&
      pending.target_url === targetUrl &&
      pending.origins.length === origins.length &&
      pending.origins.every((origin, i) => origin === origins[i])
    )
      return "pending";
    await ctx.db.patch(row._id, {
      protected_signin_request: {
        target_url: targetUrl,
        origins,
        requested_at: Math.max(
          Date.now(),
          (row.protected_signin_claimed_at ?? 0) + 1,
          (row.login_save_result?.finished_at ?? 0) + 1,
        ),
      },
      protected_signin_claimed_at: undefined,
      login_save_result: undefined,
    });
    return "requested";
  },
});

/** Claims a pending seamless transition into the isolated browser sandbox. */
export const takeProtectedSignInForWorker = mutation({
  args: serviceSessionArgs,
  returns: v.union(protectedSignInRequestValidator, v.null()),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    if (!hasSavedLoginRuntimeIsolation()) return null;
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (!row?.protected_signin_request || row.state !== "agent") return null;
    // The browser side effect must never run twice. A retry needs a new user request.
    const request = row.protected_signin_request;
    if (request.requested_at + LOGIN_SAVE_CLAIM_MS <= Date.now()) {
      await ctx.db.patch(row._id, {
        protected_signin_request: undefined,
        login_save_result: {
          status: "failed",
          code: "failed",
          finished_at: Date.now(),
        },
      });
      return null;
    }
    await ctx.db.patch(row._id, {
      protected_signin_request: undefined,
      protected_signin_claimed_at: request.requested_at,
    });
    return request;
  },
});

export const finishProtectedSignInForWorker = mutation({
  args: { ...serviceSessionArgs, requestedAt: v.number(), failed: v.boolean() },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    if (!hasSavedLoginRuntimeIsolation()) return false;
    const row = await getSession(ctx, args.sessionId, args.userId);
    if (!row || row.login_save_request) return false;
    // A take can fail on either side of the commit. Settle only this request,
    // never a later save or a different viewer's grant.
    const unclaimed =
      args.failed &&
      row.state === "agent" &&
      row.protected_signin_request?.requested_at === args.requestedAt;
    if (!unclaimed && row.protected_signin_claimed_at !== args.requestedAt)
      return false;
    await ctx.db.patch(row._id, {
      ...(unclaimed && { protected_signin_request: undefined }),
      protected_signin_claimed_at: undefined,
      ...(args.failed && {
        login_save_result: {
          status: "failed" as const,
          code: "failed" as const,
          finished_at: Math.max(Date.now(), args.requestedAt),
        },
      }),
    });
    return true;
  },
});
