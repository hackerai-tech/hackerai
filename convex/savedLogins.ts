import { ConvexError, v } from "convex/values";
import {
  internalMutation,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./lib/serviceFunctions";
import type { Doc, Id } from "./_generated/dataModel";
import { validateServiceKey } from "./lib/utils";
import { isUserDeletionFenced } from "./lib/userDeletionFence";
import { isSavedLoginEnvelope } from "./lib/savedLoginEnvelope";

export const MAX_SAVED_LOGINS_PER_SCOPE = 5;
export const SAVED_LOGIN_STALE_TTL_MS = 90 * 24 * 60 * 60 * 1000;
// A delete reads its row again, so one batch reads each envelope twice. 50
// rows at the maximum envelope size stay under the 16 MiB transaction limit.
export const SAVED_LOGIN_PURGE_BATCH_SIZE = 50;
const MAX_NAME_LENGTH = 60;
const MAX_ROLE_LENGTH = 60;
const MAX_ORIGIN_LENGTH = 2048;
const MAX_CHECK_PATH_LENGTH = 2048;
const MAX_IDENTITY_MARKER_LENGTH = 200;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/;

const scopeValidator = v.union(v.literal("project"), v.literal("personal"));
const statusValidator = v.union(
  v.literal("verified"),
  v.literal("logged_out"),
  v.literal("unknown"),
);

// Metadata only. The envelope and key version never reach a client.
const savedLoginSummary = v.object({
  _id: v.id("saved_logins"),
  scope: scopeValidator,
  project_id: v.optional(v.id("projects")),
  name: v.string(),
  account_role: v.string(),
  target_origin: v.string(),
  status: statusValidator,
  revision: v.number(),
  last_verified_at: v.optional(v.number()),
  last_used_at: v.optional(v.number()),
  created_at: v.number(),
  updated_at: v.number(),
});

const savedLoginForWorker = v.object({
  _id: v.id("saved_logins"),
  user_id: v.string(),
  scope: scopeValidator,
  project_id: v.optional(v.id("projects")),
  name: v.string(),
  account_role: v.string(),
  target_origin: v.string(),
  envelope: v.string(),
  key_version: v.string(),
  check_path: v.optional(v.string()),
  identity_marker: v.optional(v.string()),
  status: statusValidator,
  revision: v.number(),
  last_verified_at: v.optional(v.number()),
  last_used_at: v.optional(v.number()),
});

const invalid = (message: string): never => {
  throw new ConvexError({ code: "VALIDATION_ERROR", message });
};

const summarize = (row: Doc<"saved_logins">) => ({
  _id: row._id,
  scope: row.scope,
  ...(row.project_id ? { project_id: row.project_id } : {}),
  name: row.name,
  account_role: row.account_role,
  target_origin: row.target_origin,
  status: row.status,
  revision: row.revision,
  ...(row.last_verified_at !== undefined
    ? { last_verified_at: row.last_verified_at }
    : {}),
  ...(row.last_used_at !== undefined ? { last_used_at: row.last_used_at } : {}),
  created_at: row.created_at,
  updated_at: row.updated_at,
});

// The worker binds the exact name into the envelope's AAD, so a name that
// would change under trimming is refused instead of silently normalized.
function validateName(name: string) {
  if (
    !name ||
    name !== name.trim() ||
    name.length > MAX_NAME_LENGTH ||
    CONTROL_CHARACTERS.test(name)
  ) {
    invalid("Saved login name is invalid");
  }
  return name;
}

function normalizeText(value: string, maxLength: number, label: string) {
  const text = value.trim();
  if (!text || text.length > maxLength || CONTROL_CHARACTERS.test(text)) {
    invalid(`${label} is invalid`);
  }
  return text;
}

function validateOrigin(value: string) {
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  if (
    !url ||
    value.length > MAX_ORIGIN_LENGTH ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.origin !== value
  ) {
    invalid("Target origin must be an http(s) origin");
  }
  return value;
}

function validateCheckPath(value: string | undefined) {
  if (value === undefined) return undefined;
  if (
    !value.startsWith("/") ||
    value.startsWith("//") ||
    // URL parsing reads a backslash as "/", so "/\host" would leave the origin.
    value.includes("\\") ||
    value.length > MAX_CHECK_PATH_LENGTH ||
    CONTROL_CHARACTERS.test(value)
  ) {
    invalid("Check path must be a path on the target origin");
  }
  return value;
}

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

/** Rows in one scope: a project's, or the personal rows of a user. */
async function rowsInScope(
  ctx: QueryCtx | MutationCtx,
  userId: string,
  projectId: Id<"projects"> | undefined,
  limit: number,
) {
  if (projectId) {
    return await ctx.db
      .query("saved_logins")
      .withIndex("by_user_and_project", (q) =>
        q.eq("user_id", userId).eq("project_id", projectId),
      )
      .take(limit);
  }
  return await ctx.db
    .query("saved_logins")
    .withIndex("by_user_and_scope", (q) =>
      q.eq("user_id", userId).eq("scope", "personal"),
    )
    .take(limit);
}

export const list = query({
  args: { projectId: v.optional(v.id("projects")) },
  returns: v.array(savedLoginSummary),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Not authenticated",
      });
    }
    if (
      args.projectId &&
      !(await ownedProject(ctx, identity.subject, args.projectId))
    ) {
      return [];
    }
    const rows = await rowsInScope(
      ctx,
      identity.subject,
      args.projectId,
      MAX_SAVED_LOGINS_PER_SCOPE,
    );
    return rows.map(summarize);
  },
});

export const remove = mutation({
  args: { savedLoginId: v.id("saved_logins"), revision: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Not authenticated",
      });
    }
    const row = await ctx.db.get(args.savedLoginId);
    if (!row || row.user_id !== identity.subject) {
      throw new ConvexError({
        code: "SAVED_LOGIN_NOT_FOUND",
        message: "Saved login not found",
      });
    }
    if (row.revision !== args.revision) {
      throw new ConvexError({
        code: "REVISION_CONFLICT",
        message: "This saved login changed. Reload and try again.",
      });
    }
    await ctx.db.delete(row._id);
    return null;
  },
});

/** The worker is the only writer: it encrypts before calling this. */
export const createForWorker = mutation({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    scope: scopeValidator,
    projectId: v.optional(v.string()),
    name: v.string(),
    accountRole: v.string(),
    targetOrigin: v.string(),
    envelope: v.string(),
    keyVersion: v.string(),
    checkPath: v.optional(v.string()),
    identityMarker: v.optional(v.string()),
    status: v.optional(statusValidator),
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

    const name = validateName(args.name);
    const accountRole = normalizeText(
      args.accountRole,
      MAX_ROLE_LENGTH,
      "Account role",
    );
    const targetOrigin = validateOrigin(args.targetOrigin);
    const checkPath = validateCheckPath(args.checkPath);
    const identityMarker =
      args.identityMarker === undefined
        ? undefined
        : normalizeText(
            args.identityMarker,
            MAX_IDENTITY_MARKER_LENGTH,
            "Identity marker",
          );
    if (!isSavedLoginEnvelope(args.envelope, args.keyVersion)) {
      invalid("Saved login envelope is invalid");
    }

    const existing = await rowsInScope(
      ctx,
      args.userId,
      projectId,
      MAX_SAVED_LOGINS_PER_SCOPE + 1,
    );
    if (existing.some((row) => row.name === name)) {
      throw new ConvexError({
        code: "SAVED_LOGIN_DUPLICATE_NAME",
        message: "A saved login with this name already exists",
      });
    }
    if (existing.length >= MAX_SAVED_LOGINS_PER_SCOPE) {
      throw new ConvexError({
        code: "SAVED_LOGIN_LIMIT",
        message: `You can save up to ${MAX_SAVED_LOGINS_PER_SCOPE} logins here`,
      });
    }

    const now = Date.now();
    const status = args.status ?? "unknown";
    const savedLoginId = await ctx.db.insert("saved_logins", {
      user_id: args.userId,
      scope: args.scope,
      ...(projectId ? { project_id: projectId } : {}),
      name,
      account_role: accountRole,
      target_origin: targetOrigin,
      envelope: args.envelope,
      key_version: args.keyVersion,
      ...(checkPath ? { check_path: checkPath } : {}),
      ...(identityMarker ? { identity_marker: identityMarker } : {}),
      status,
      revision: 1,
      ...(status === "verified" ? { last_verified_at: now } : {}),
      created_at: now,
      updated_at: now,
    });
    return { savedLoginId };
  },
});

/**
 * One row for the worker, only when it belongs to the user and to the scope
 * the worker took from the chat row: a project's chat cannot load a personal
 * login or another project's login.
 */
export const getForWorker = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    savedLoginId: v.string(),
    projectId: v.optional(v.string()),
  },
  returns: v.union(savedLoginForWorker, v.null()),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const id = ctx.db.normalizeId("saved_logins", args.savedLoginId);
    const row = id ? await ctx.db.get(id) : null;
    if (!row || row.user_id !== args.userId) return null;
    if (args.projectId === undefined) {
      if (row.scope !== "personal") return null;
    } else {
      if (row.scope !== "project" || row.project_id !== args.projectId) {
        return null;
      }
      if (!(await ownedProject(ctx, args.userId, args.projectId))) return null;
    }
    return {
      _id: row._id,
      user_id: row.user_id,
      scope: row.scope,
      ...(row.project_id ? { project_id: row.project_id } : {}),
      name: row.name,
      account_role: row.account_role,
      target_origin: row.target_origin,
      envelope: row.envelope,
      key_version: row.key_version,
      ...(row.check_path ? { check_path: row.check_path } : {}),
      ...(row.identity_marker ? { identity_marker: row.identity_marker } : {}),
      status: row.status,
      revision: row.revision,
      ...(row.last_verified_at !== undefined
        ? { last_verified_at: row.last_verified_at }
        : {}),
      ...(row.last_used_at !== undefined
        ? { last_used_at: row.last_used_at }
        : {}),
    };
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
      await ctx.db.delete(row._id);
    }
    return { deletedCount: neverUsed.length + unused.length };
  },
});
