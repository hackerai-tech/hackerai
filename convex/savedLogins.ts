import { ConvexError, v } from "convex/values";
import {
  internalMutation,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./lib/serviceFunctions";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { validateServiceKey } from "./lib/utils";
import { isUserDeletionFenced } from "./lib/userDeletionFence";
import { isSavedLoginEnvelope } from "./lib/savedLoginEnvelope";
import { deleteSavedLogin } from "./lib/savedLoginCascade";
import { hasSavedLoginRuntimeIsolation } from "../lib/security/saved-login-runtime-isolation";
import {
  invalid,
  normalizeAccountRole,
  normalizeIdentityMarker,
  savedLoginScopeValidator,
  validateCheckPath,
  validateSavedLoginCounters,
  validateSavedLoginName,
  validateSavedLoginOrigins,
} from "./lib/savedLoginFields";

import { MAX_PROJECTS_PER_USER } from "./projects";

export const MAX_PERSONAL_SAVED_LOGINS = 20;
export const MAX_PROJECT_SAVED_LOGINS = 5;
export const MAX_CHAT_SAVED_LOGINS = 2;
// Complete bound derived from the enforced account limits (20 personal +
// 5 per project across up to 100 projects = 520 small metadata rows).
export const MAX_LISTED_SAVED_LOGINS =
  MAX_PERSONAL_SAVED_LOGINS + MAX_PROJECTS_PER_USER * MAX_PROJECT_SAVED_LOGINS;
export const SAVED_LOGIN_STALE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
// Each purged login reads its envelope once to delete it; 50 envelopes at the
// maximum size stay well under the 16 MiB transaction limit.
export const SAVED_LOGIN_PURGE_BATCH_SIZE = 50;
/**
 * Chats one cleanup step reads after a delete. The byte cap keeps a step far
 * below the transaction read limit however large the chat rows are.
 */
export const SAVED_LOGIN_CHAT_CLEANUP_PAGE_SIZE = 100;
const SAVED_LOGIN_CHAT_CLEANUP_MAX_BYTES = 4 * 1024 * 1024;

const statusValidator = v.union(
  v.literal("verified"),
  v.literal("logged_out"),
  v.literal("unknown"),
);

// Metadata only. The envelope never reaches a client.
const savedLoginSummary = v.object({
  _id: v.id("saved_logins"),
  scope: savedLoginScopeValidator,
  project_id: v.optional(v.id("projects")),
  name: v.string(),
  account_role: v.string(),
  origins: v.array(v.string()),
  check_path: v.optional(v.string()),
  identity_marker: v.optional(v.string()),
  status: statusValidator,
  cookie_count: v.number(),
  storage_origin_count: v.number(),
  state_bytes: v.number(),
  dropped_cookie_domains: v.optional(v.array(v.string())),
  last_verified_at: v.optional(v.number()),
  last_used_at: v.optional(v.number()),
  created_at: v.number(),
  updated_at: v.number(),
});

const savedLoginForWorker = v.object({
  _id: v.id("saved_logins"),
  user_id: v.string(),
  scope: savedLoginScopeValidator,
  project_id: v.optional(v.id("projects")),
  name: v.string(),
  account_role: v.string(),
  origins: v.array(v.string()),
  check_path: v.optional(v.string()),
  identity_marker: v.optional(v.string()),
  status: statusValidator,
  updated_at: v.number(),
  envelope: v.string(),
});

const notFound = (): never => {
  throw new ConvexError({
    code: "SAVED_LOGIN_NOT_FOUND",
    message: "Saved login not found",
  });
};

async function requireUser(ctx: QueryCtx | MutationCtx) {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) {
    throw new ConvexError({
      code: "UNAUTHORIZED",
      message: "Not authenticated",
    });
  }
  return identity.subject;
}

const summarize = (row: Doc<"saved_logins">) => ({
  _id: row._id,
  scope: row.scope,
  ...(row.project_id ? { project_id: row.project_id } : {}),
  name: row.name,
  account_role: row.account_role,
  origins: row.origins,
  ...(row.check_path ? { check_path: row.check_path } : {}),
  ...(row.identity_marker ? { identity_marker: row.identity_marker } : {}),
  status: row.status,
  cookie_count: row.cookie_count,
  storage_origin_count: row.storage_origin_count,
  state_bytes: row.state_bytes,
  ...(row.dropped_cookie_domains
    ? { dropped_cookie_domains: row.dropped_cookie_domains }
    : {}),
  ...(row.last_verified_at !== undefined
    ? { last_verified_at: row.last_verified_at }
    : {}),
  ...(row.last_used_at !== undefined ? { last_used_at: row.last_used_at } : {}),
  created_at: row.created_at,
  updated_at: row.updated_at,
});

/** Resolves a live project owned by the user, or null. */
async function ownedProject(
  ctx: QueryCtx | MutationCtx,
  userId: string,
  projectId: string,
) {
  const id = ctx.db.normalizeId("projects", projectId);
  if (!id) return null;
  const project = await ctx.db.get(id);
  if (
    !project ||
    project.user_id !== userId ||
    project.deletion_started_at !== undefined
  ) {
    return null;
  }
  return project;
}

/** A saved login the user may use in a chat of the given project (or none). */
async function usableInChat(
  ctx: QueryCtx | MutationCtx,
  userId: string,
  savedLoginId: string,
  chatProjectId: string | undefined,
) {
  const id = ctx.db.normalizeId("saved_logins", savedLoginId);
  const row = id ? await ctx.db.get(id) : null;
  if (!row || row.user_id !== userId) return null;
  // A personal login works in any of the user's chats; a project login only
  // in its own, live project.
  if (row.scope === "personal") return row;
  if (
    !row.project_id ||
    row.project_id !== chatProjectId ||
    !(await ownedProject(ctx, userId, row.project_id))
  ) {
    return null;
  }
  return row;
}

export const list = query({
  args: {
    projectId: v.optional(v.union(v.id("projects"), v.null())),
  },
  returns: v.array(savedLoginSummary),
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);

    // Scoped chat picker path: query only personal rows (and optionally one
    // project's rows) via the existing `by_user_and_project` index so other
    // projects' `updated_at` writes never invalidate this subscription.
    if (args.projectId === null) {
      const personalRows = await ctx.db
        .query("saved_logins")
        .withIndex("by_user_and_project", (q) =>
          q.eq("user_id", userId).eq("project_id", undefined),
        )
        .take(MAX_PERSONAL_SAVED_LOGINS);
      return personalRows.map(summarize);
    }

    if (args.projectId !== undefined) {
      const targetProjectId = args.projectId;
      const [personalRows, projectRows, project] = await Promise.all([
        ctx.db
          .query("saved_logins")
          .withIndex("by_user_and_project", (q) =>
            q.eq("user_id", userId).eq("project_id", undefined),
          )
          .take(MAX_PERSONAL_SAVED_LOGINS),
        ctx.db
          .query("saved_logins")
          .withIndex("by_user_and_project", (q) =>
            q.eq("user_id", userId).eq("project_id", targetProjectId),
          )
          .take(MAX_PROJECT_SAVED_LOGINS),
        ownedProject(ctx, userId, targetProjectId),
      ]);
      const scopedRows = project
        ? [...personalRows, ...projectRows]
        : personalRows;
      return scopedRows.map(summarize);
    }

    const rows = await ctx.db
      .query("saved_logins")
      .withIndex("by_user_and_project", (q) => q.eq("user_id", userId))
      .take(MAX_LISTED_SAVED_LOGINS);
    const projectIds = [...new Set(rows.flatMap((r) => r.project_id ?? []))];
    const ownedResults = await Promise.all(
      projectIds.map((projectId) => ownedProject(ctx, userId, projectId)),
    );
    const liveProjects = new Map<Id<"projects">, boolean>();
    for (let i = 0; i < projectIds.length; i++) {
      liveProjects.set(projectIds[i], !!ownedResults[i]);
    }
    return rows
      .filter((row) => !row.project_id || liveProjects.get(row.project_id))
      .map(summarize);
  },
});

/** Owner-only delete. Works with the feature flag off. */
export const remove = mutation({
  args: { savedLoginId: v.id("saved_logins") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const userId = await requireUser(ctx);
    const row = await ctx.db.get(args.savedLoginId);
    if (!row || row.user_id !== userId) notFound();
    await deleteSavedLogin(ctx, row!);
    return null;
  },
});

/**
 * Stores a chat's selection. Every stored id names a live login usable in the
 * chat's current scope. A user's own choice is refused whole if any id is not
 * (the picker only offers valid ones); the first message's choice, chosen
 * before the chat existed, keeps its valid part (keepValid).
 */
async function selectForChat(
  ctx: MutationCtx,
  userId: string,
  chatId: string,
  savedLoginIds: Id<"saved_logins">[],
  keepValid = false,
) {
  const chat = await ctx.db
    .query("chats")
    .withIndex("by_chat_id", (q) => q.eq("id", chatId))
    .first();
  if (!chat) return false;
  if (chat.user_id !== userId || chat.deletion_started_at) {
    throw new ConvexError({ code: "FORBIDDEN", message: "Not your chat" });
  }
  if (
    savedLoginIds.length > MAX_CHAT_SAVED_LOGINS ||
    new Set(savedLoginIds).size !== savedLoginIds.length
  ) {
    invalid("Choose up to 2 distinct saved logins");
  }
  const usable: Id<"saved_logins">[] = [];
  for (const id of savedLoginIds) {
    if (await usableInChat(ctx, userId, id, chat.project_id)) usable.push(id);
    else if (!keepValid) notFound();
  }
  await ctx.db.patch(chat._id, {
    saved_login_ids: usable.length ? usable : undefined,
  });
  return true;
}

const chatSelectionArgs = {
  chatId: v.string(),
  savedLoginIds: v.array(v.id("saved_logins")),
};

/**
 * Chooses the logins the worker loads for this chat's runs. Returns false
 * when the chat does not exist yet, so the caller sends the choice with the
 * first message instead.
 */
export const setForChat = mutation({
  args: chatSelectionArgs,
  returns: v.boolean(),
  handler: async (ctx, args) =>
    selectForChat(ctx, await requireUser(ctx), args.chatId, args.savedLoginIds),
});

/** The first Agent message's choice, applied once its chat exists. */
export const setForChatForBackend = mutation({
  args: { serviceKey: v.string(), userId: v.string(), ...chatSelectionArgs },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    return selectForChat(
      ctx,
      args.userId,
      args.chatId,
      args.savedLoginIds,
      true,
    );
  },
});

/**
 * The worker is the only writer: it filters and encrypts the browser state
 * before calling this. With replaceSavedLoginId ("Sign in again") the login
 * is rewritten in place: it keeps its id, name slot and chat selections, and
 * the swap reads no chat.
 */
export const createForWorker = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    scope: savedLoginScopeValidator,
    projectId: v.optional(v.string()),
    name: v.string(),
    accountRole: v.string(),
    origins: v.array(v.string()),
    envelope: v.string(),
    checkPath: v.optional(v.string()),
    identityMarker: v.optional(v.string()),
    cookieCount: v.number(),
    storageOriginCount: v.number(),
    stateBytes: v.number(),
    droppedCookieDomains: v.optional(v.array(v.string())),
    replaceSavedLoginId: v.optional(v.string()),
    saveRequestId: v.optional(v.string()),
  },
  returns: v.object({ savedLoginId: v.id("saved_logins") }),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    if (await isUserDeletionFenced(ctx.db, args.userId)) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Account deletion is in progress",
      });
    }

    let projectId: Id<"projects"> | undefined;
    if (args.scope === "project") {
      const project = args.projectId
        ? await ownedProject(ctx, args.userId, args.projectId)
        : null;
      if (!project) {
        throw new ConvexError({
          code: "PROJECT_NOT_FOUND",
          message: "Project not found",
        });
      }
      projectId = project._id;
    } else if (args.projectId !== undefined) {
      invalid("A personal saved login has no project");
    }

    const name = validateSavedLoginName(args.name);
    const accountRole = normalizeAccountRole(args.accountRole);
    const origins = validateSavedLoginOrigins(args.origins);
    const checkPath = validateCheckPath(args.checkPath);
    const identityMarker = normalizeIdentityMarker(args.identityMarker);
    validateSavedLoginCounters(args, origins.length);
    if (!isSavedLoginEnvelope(args.envelope)) {
      invalid("Saved login envelope is invalid");
    }

    let replaced: Doc<"saved_logins"> | null = null;
    if (args.replaceSavedLoginId !== undefined) {
      const id = ctx.db.normalizeId("saved_logins", args.replaceSavedLoginId);
      replaced = id ? await ctx.db.get(id) : null;
      if (
        !replaced ||
        replaced.user_id !== args.userId ||
        replaced.scope !== args.scope ||
        replaced.project_id !== projectId
      ) {
        notFound();
      }
      if (
        replaced &&
        args.saveRequestId &&
        replaced.save_request_id === args.saveRequestId
      ) {
        return { savedLoginId: replaced._id };
      }
    }

    const limit =
      args.scope === "project"
        ? MAX_PROJECT_SAVED_LOGINS
        : MAX_PERSONAL_SAVED_LOGINS;
    const existing = (
      await ctx.db
        .query("saved_logins")
        .withIndex("by_user_and_project", (q) =>
          q.eq("user_id", args.userId).eq("project_id", projectId),
        )
        .take(limit + 1)
    ).filter((row) => row._id !== replaced?._id);
    if (!replaced && args.saveRequestId) {
      const committed = existing.find(
        (row) => row.save_request_id === args.saveRequestId,
      );
      if (committed) return { savedLoginId: committed._id };
    }
    if (existing.some((row) => row.name === name)) {
      throw new ConvexError({
        code: "SAVED_LOGIN_DUPLICATE_NAME",
        message: "A saved login with this name already exists",
      });
    }
    if (existing.length >= limit) {
      throw new ConvexError({
        code: "SAVED_LOGIN_LIMIT",
        message: `You can save up to ${limit} logins here`,
      });
    }

    const now = Date.now();
    const fields = {
      user_id: args.userId,
      scope: args.scope,
      ...(projectId ? { project_id: projectId } : {}),
      name,
      account_role: accountRole,
      origins,
      ...(checkPath ? { check_path: checkPath } : {}),
      ...(identityMarker ? { identity_marker: identityMarker } : {}),
      status: "unknown" as const,
      cookie_count: args.cookieCount,
      storage_origin_count: args.storageOriginCount,
      state_bytes: args.stateBytes,
      ...(args.droppedCookieDomains?.length
        ? { dropped_cookie_domains: args.droppedCookieDomains }
        : {}),
      ...(args.saveRequestId ? { save_request_id: args.saveRequestId } : {}),
      created_at: replaced?.created_at ?? now,
      updated_at: replaced ? Math.max(now, replaced.updated_at + 1) : now,
    };
    let savedLoginId: Id<"saved_logins">;
    if (replaced) {
      savedLoginId = replaced._id;
      // replace drops the old login's optional fields (check path, marker,
      // last use) along with its envelope below.
      await ctx.db.replace(savedLoginId, fields);
      const envelopes = await ctx.db
        .query("saved_login_envelopes")
        .withIndex("by_user_and_saved_login", (q) =>
          q.eq("user_id", args.userId).eq("saved_login_id", savedLoginId),
        )
        .take(2);
      for (const envelope of envelopes) await ctx.db.delete(envelope._id);
    } else {
      savedLoginId = await ctx.db.insert("saved_logins", fields);
    }
    await ctx.db.insert("saved_login_envelopes", {
      user_id: args.userId,
      saved_login_id: savedLoginId,
      envelope: args.envelope,
    });
    return { savedLoginId };
  },
});

/**
 * One login with its envelope, only when the worker may load it in a chat of
 * chatProjectId (the project the worker read from the chat row).
 */
export const getForWorker = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    savedLoginId: v.string(),
    chatProjectId: v.optional(v.string()),
  },
  returns: v.union(savedLoginForWorker, v.null()),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    // A worker running an older release can still ask for a selected login.
    if (!hasSavedLoginRuntimeIsolation()) return null;
    const row = await usableInChat(
      ctx,
      args.userId,
      args.savedLoginId,
      args.chatProjectId,
    );
    if (!row) return null;
    const envelope = await ctx.db
      .query("saved_login_envelopes")
      .withIndex("by_user_and_saved_login", (q) =>
        q.eq("user_id", args.userId).eq("saved_login_id", row._id),
      )
      .first();
    if (!envelope) return null;
    return {
      _id: row._id,
      user_id: row.user_id,
      scope: row.scope,
      ...(row.project_id ? { project_id: row.project_id } : {}),
      name: row.name,
      account_role: row.account_role,
      origins: row.origins,
      ...(row.check_path ? { check_path: row.check_path } : {}),
      ...(row.identity_marker ? { identity_marker: row.identity_marker } : {}),
      status: row.status,
      updated_at: row.updated_at,
      envelope: envelope.envelope,
    };
  },
});

/** The worker's check result after loading a login into a run. */
export const recordUseForWorker = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    savedLoginId: v.string(),
    status: statusValidator,
    expectedUpdatedAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const id = ctx.db.normalizeId("saved_logins", args.savedLoginId);
    const row = id ? await ctx.db.get(id) : null;
    // A login deleted or replaced in place during the run is not an error.
    if (
      !row ||
      row.user_id !== args.userId ||
      (args.expectedUpdatedAt !== undefined &&
        row.updated_at !== args.expectedUpdatedAt)
    )
      return null;
    const now = Date.now();
    await ctx.db.patch(row._id, {
      status: args.status,
      last_used_at: now,
      ...(args.status === "verified" ? { last_verified_at: now } : {}),
    });
    return null;
  },
});

/**
 * Deletes saved logins unused since the cutoff: by last_used_at, or by
 * updated_at for rows that were never used.
 */
export const purgeStale = internalMutation({
  args: { cutoffTimeMs: v.number(), limit: v.optional(v.number()) },
  returns: v.object({ deletedCount: v.number() }),
  handler: async (ctx, args) => {
    const limit = args.limit ?? SAVED_LOGIN_PURGE_BATCH_SIZE;
    const neverUsed = await ctx.db
      .query("saved_logins")
      .withIndex("by_last_used", (q) =>
        q.eq("last_used_at", undefined).lt("updated_at", args.cutoffTimeMs),
      )
      .take(limit);
    const unused =
      neverUsed.length < limit
        ? await ctx.db
            .query("saved_logins")
            .withIndex("by_last_used", (q) =>
              q.gte("last_used_at", 0).lt("last_used_at", args.cutoffTimeMs),
            )
            .take(limit - neverUsed.length)
        : [];
    for (const row of [...neverUsed, ...unused]) {
      await deleteSavedLogin(ctx, row);
    }
    return { deletedCount: neverUsed.length + unused.length };
  },
});

/**
 * One bounded step of taking a deleted login off the user's chats; schedules
 * the next step until the range is done. A deleted id is never selected
 * again (every write checks the login is live), so a chat behind the cursor
 * cannot gain it.
 */
export const clearDeletedSavedLoginFromChats = internalMutation({
  args: {
    userId: v.string(),
    savedLoginId: v.id("saved_logins"),
    cursor: v.union(v.string(), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    // Paginate by user_id + ascending update_time (existing index): concurrent
    // deletion cleanups only patch saved_login_ids (never update_time), and
    // normal chat updates only advance update_time forward, so no chat can
    // jump behind an active cursor.
    const { page, isDone, continueCursor } = await ctx.db
      .query("chats")
      .withIndex("by_user_and_updated", (q) => q.eq("user_id", args.userId))
      .paginate({
        numItems: SAVED_LOGIN_CHAT_CLEANUP_PAGE_SIZE,
        cursor: args.cursor,
        maximumBytesRead: SAVED_LOGIN_CHAT_CLEANUP_MAX_BYTES,
      });
    for (const chat of page) {
      const ids = chat.saved_login_ids ?? [];
      if (!ids.includes(args.savedLoginId)) continue;
      const next = ids.filter((id) => id !== args.savedLoginId);
      await ctx.db.patch(chat._id, {
        saved_login_ids: next.length ? next : undefined,
      });
    }
    if (!isDone) {
      await ctx.scheduler.runAfter(
        0,
        internal.savedLogins.clearDeletedSavedLoginFromChats,
        { ...args, cursor: continueCursor },
      );
    }
    return null;
  },
});
