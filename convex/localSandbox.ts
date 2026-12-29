import { internalMutation, mutation, query } from "./lib/serviceFunctions";
import { v, ConvexError } from "convex/values";
import { validateServiceKey } from "./lib/utils";
import { DatabaseReader, type MutationCtx } from "./lib/serviceFunctions";
import {
  findHeartbeat,
  lastHeartbeat,
  recordHeartbeat,
} from "./lib/localSandboxHeartbeat";
import type { Doc } from "./_generated/dataModel";
import { SignJWT } from "jose";
import { isEnvironmentPreference } from "../lib/sandbox/environment";
import { readDesktopSessionIdentity } from "../lib/centrifugo/desktop-session";
import type { UserIdentity } from "convex/server";
import {
  authSessionBinding,
  sameAuthSession,
} from "../lib/auth/session-binding";

/** The verified access token's WorkOS session, as a one-way binding. */
const identitySessionBinding = (identity: UserIdentity) =>
  authSessionBinding((identity as { sid?: unknown }).sid);

/**
 * Whether this signed-in session may keep using a Desktop registration. A
 * registration made under one sign-in session stays with it: a later session
 * of the same account (after a sign-out the page never relayed) registers its
 * own connection instead of renewing this one. Older rows carry no binding and
 * keep the owner-only rule.
 */
async function sessionMayUseConnection(
  identity: UserIdentity,
  connection: Doc<"local_sandbox_connections">,
) {
  return (
    connection.auth_session_binding === undefined ||
    sameAuthSession(
      connection.auth_session_binding,
      await identitySessionBinding(identity),
    )
  );
}

function validatePrivateArtifactNamespace(
  capabilities:
    { privateArtifactNamespace?: string; commandStdin?: boolean } | undefined,
) {
  const namespace = capabilities?.privateArtifactNamespace;
  if (
    namespace !== undefined &&
    (!/^uid-(0|[1-9][0-9]{0,9})$/.test(namespace) ||
      capabilities?.commandStdin !== true)
  ) {
    throw new ConvexError("Invalid private terminal artifact namespace");
  }
}

function validateEnvironmentId(id: string | undefined) {
  if (
    id !== undefined &&
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      id,
    )
  ) {
    throw new ConvexError("Invalid environment ID");
  }
}

async function resolvePreference(
  db: DatabaseReader,
  userId: string,
  preference: string,
) {
  if (
    preference === "desktop" ||
    preference === "e2b" ||
    isEnvironmentPreference(preference)
  )
    return preference;
  const session = await db
    .query("local_sandbox_connections")
    .withIndex("by_connection_id", (q) => q.eq("connection_id", preference))
    .unique();
  return session?.user_id === userId &&
    session.registration_origin === "desktop" &&
    session.environment_id
    ? `desktop-environment:${session.environment_id}`
    : preference;
}

export const resolveEnvironmentPreference = query({
  args: { preference: v.string() },
  returns: v.string(),
  handler: async (ctx, { preference }) => {
    const user = await ctx.auth.getUserIdentity();
    return user
      ? resolvePreference(ctx.db, user.subject, preference)
      : preference;
  },
});

export const resolveEnvironmentPreferenceForBackend = query({
  args: { serviceKey: v.string(), userId: v.string(), preference: v.string() },
  returns: v.string(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    return resolvePreference(ctx.db, args.userId, args.preference);
  },
});

/**
 * Internal mutation: purge disconnected sandbox connections older than cutoff.
 * Disconnected rows accumulate otherwise since they're never garbage-collected
 * on normal client shutdown flows. Uses the `by_status_and_created_at` index
 * to walk the oldest disconnected rows first.
 */
export const purgeStaleDisconnectedConnections = internalMutation({
  args: {
    cutoffTimeMs: v.number(),
    limit: v.optional(v.number()),
  },
  returns: v.object({ deletedCount: v.number() }),
  handler: async (ctx, args) => {
    const limit = args.limit ?? 100;

    const rows = await ctx.db
      .query("local_sandbox_connections")
      .withIndex("by_status_and_created_at", (q) =>
        q.eq("status", "disconnected").lt("created_at", args.cutoffTimeMs),
      )
      .order("asc")
      .take(limit);

    const heartbeats = await Promise.all(
      rows.map((row) => findHeartbeat(ctx.db, row.connection_id)),
    );
    await Promise.all(
      rows.flatMap((row, index) => {
        const heartbeat = heartbeats[index];
        return heartbeat
          ? [ctx.db.delete(heartbeat._id), ctx.db.delete(row._id)]
          : [ctx.db.delete(row._id)];
      }),
    );
    return { deletedCount: rows.length };
  },
});

// ============================================================================
// TOKEN MANAGEMENT
// ============================================================================

function generateToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `hsb_${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
}

// A reviewed abuse restriction revokes local access until its case is
// resolved. Neither token reissue nor a Desktop session may bypass it.
function localAccessRevoked(): never {
  throw new ConvexError({
    code: "LOCAL_SANDBOX_ACCESS_REVOKED",
    message: "Local sandbox access is unavailable for this account.",
  });
}

async function isLocalAccessRevoked(db: DatabaseReader, userId: string) {
  const record = await db
    .query("local_sandbox_tokens")
    .withIndex("by_user_id", (q) => q.eq("user_id", userId))
    .first();
  return record?.revoked_at !== undefined;
}

/**
 * The restriction disconnects sessions in bounded batches. A Desktop session
 * outside that batch is disconnected on its next refresh or heartbeat instead
 * of being renewed. The existing reason keeps current clients compatible.
 */
async function disconnectIfRevoked(
  ctx: MutationCtx,
  connection: Doc<"local_sandbox_connections">,
): Promise<Doc<"local_sandbox_connections">> {
  if (!(await isLocalAccessRevoked(ctx.db, connection.user_id)))
    return connection;
  const disconnected = {
    status: "disconnected" as const,
    disconnected_at: Date.now(),
    disconnect_reason: "token_regenerated" as const,
  };
  await ctx.db.patch(connection._id, disconnected);
  return { ...connection, ...disconnected };
}

// CENTRIFUGO JWT GENERATION
// ============================================================================

async function generateCentrifugoToken(
  userId: string,
  connectionId: string,
): Promise<string> {
  const secret = process.env.CENTRIFUGO_TOKEN_SECRET;
  if (!secret) {
    throw new Error("CENTRIFUGO_TOKEN_SECRET environment variable not set");
  }

  const encodedSecret = new TextEncoder().encode(secret);

  return new SignJWT({ sub: userId, info: { connectionId } })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setExpirationTime("1h")
    .sign(encodedSecret);
}

// ============================================================================
// TOKEN VALIDATION
// ============================================================================

async function validateToken(
  db: DatabaseReader,
  token: string,
): Promise<{ valid: false } | { valid: true; userId: string }> {
  const tokenRecord = await db
    .query("local_sandbox_tokens")
    .withIndex("by_token", (q) => q.eq("token", token))
    .first();

  if (!tokenRecord || tokenRecord.revoked_at !== undefined) {
    return { valid: false };
  }

  return { valid: true, userId: tokenRecord.user_id };
}

const LOCAL_CONNECTION_MODES = ["docker", "dangerous"] as const;

async function collectConnectedLocalConnections(
  db: DatabaseReader,
  userId: string,
) {
  const groups = await Promise.all(
    LOCAL_CONNECTION_MODES.map((mode) =>
      db
        .query("local_sandbox_connections")
        .withIndex("by_user_and_status_and_mode", (q) =>
          q.eq("user_id", userId).eq("status", "connected").eq("mode", mode),
        )
        .collect(),
    ),
  );
  return groups
    .flat()
    .sort((left, right) => left._creationTime - right._creationTime);
}

export const getToken = mutation({
  args: {},
  returns: v.object({
    token: v.string(),
  }),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Unauthorized: User not authenticated",
      });
    }

    const userId = identity.subject;

    const existing = await ctx.db
      .query("local_sandbox_tokens")
      .withIndex("by_user_id", (q) => q.eq("user_id", userId))
      .first();

    if (existing?.revoked_at !== undefined) localAccessRevoked();
    if (existing) {
      return { token: existing.token };
    }

    const token = generateToken();

    await ctx.db.insert("local_sandbox_tokens", {
      user_id: userId,
      token: token,
      token_created_at: Date.now(),
      updated_at: Date.now(),
    });

    return { token };
  },
});

export const regenerateToken = mutation({
  args: {},
  returns: v.object({
    token: v.string(),
  }),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Unauthorized: User not authenticated",
      });
    }

    const userId = identity.subject;
    const token = generateToken();

    const existing = await ctx.db
      .query("local_sandbox_tokens")
      .withIndex("by_user_id", (q) => q.eq("user_id", userId))
      .first();

    if (existing?.revoked_at !== undefined) localAccessRevoked();
    if (existing) {
      await ctx.db.patch(existing._id, {
        token: token,
        token_created_at: Date.now(),
        updated_at: Date.now(),
      });
    } else {
      await ctx.db.insert("local_sandbox_tokens", {
        user_id: userId,
        token: token,
        token_created_at: Date.now(),
        updated_at: Date.now(),
      });
    }

    // Disconnect existing *connected* rows. Skip already-disconnected rows so
    // we don't clobber their original disconnect_reason/disconnected_at —
    // those are the diagnostic signal we're trying to preserve.
    const connections = await collectConnectedLocalConnections(ctx.db, userId);

    const now = Date.now();
    await Promise.all(
      connections.map((connection) =>
        ctx.db.patch(connection._id, {
          status: "disconnected",
          disconnected_at: now,
          disconnect_reason: "token_regenerated",
        }),
      ),
    );

    return { token };
  },
});

// ============================================================================
// CONNECTION MANAGEMENT
// ============================================================================

export const connect = mutation({
  args: {
    environmentId: v.optional(v.string()),
    token: v.string(),
    connectionName: v.string(),
    clientVersion: v.string(),
    osInfo: v.optional(
      v.object({
        platform: v.string(),
        arch: v.string(),
        release: v.string(),
        hostname: v.string(),
      }),
    ),
    capabilities: v.optional(
      v.object({
        commands: v.boolean(),
        pty: v.boolean(),
        files: v.optional(v.boolean()),
        commandStdin: v.optional(v.boolean()),
        privateArtifactNamespace: v.optional(v.string()),
        operationChannels: v.optional(v.boolean()),
        sessionRecovery: v.optional(v.boolean()),
      }),
    ),
  },
  returns: v.object({
    success: v.boolean(),
    userId: v.optional(v.string()),
    connectionId: v.optional(v.string()),
    centrifugoToken: v.optional(v.string()),
    centrifugoWsUrl: v.optional(v.string()),
    error: v.optional(v.string()),
  }),
  handler: async (ctx, args) => {
    validatePrivateArtifactNamespace(args.capabilities);
    // Verify token
    const tokenRecord = await ctx.db
      .query("local_sandbox_tokens")
      .withIndex("by_token", (q) => q.eq("token", args.token))
      .first();

    if (!tokenRecord || tokenRecord.revoked_at !== undefined) {
      return { success: false, error: "Invalid token" };
    }

    const userId = tokenRecord.user_id;
    const centrifugoWsUrl = process.env.CENTRIFUGO_WS_URL;
    if (!centrifugoWsUrl) {
      return { success: false, error: "Centrifugo not configured" };
    }

    validateEnvironmentId(args.environmentId);
    const connectionId = crypto.randomUUID();

    // Create new connection (multiple connections allowed)
    await ctx.db.insert("local_sandbox_connections", {
      user_id: userId,
      connection_id: connectionId,
      environment_id: args.environmentId,
      ...(args.environmentId ? { ready: false } : {}),
      connection_name: args.connectionName,
      client_version: args.clientVersion,
      registration_origin: "runner",
      mode: "dangerous",
      os_info: args.osInfo,
      capabilities: args.capabilities ?? { commands: true, pty: true },
      last_heartbeat: Date.now(),
      status: "connected",
      created_at: Date.now(),
    });

    const centrifugoToken = await generateCentrifugoToken(userId, connectionId);

    return {
      success: true,
      userId,
      connectionId,
      centrifugoToken,
      centrifugoWsUrl,
    };
  },
});

export const ready = mutation({
  args: { token: v.string(), connectionId: v.string() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const auth = await validateToken(ctx.db, args.token);
    const connection = await ctx.db
      .query("local_sandbox_connections")
      .withIndex("by_connection_id", (q) =>
        q.eq("connection_id", args.connectionId),
      )
      .unique();
    if (
      !auth.valid ||
      !connection ||
      connection.user_id !== auth.userId ||
      connection.status !== "connected"
    ) {
      throw new ConvexError("Connection is no longer active");
    }
    await recordHeartbeat(ctx, connection);
    if (connection.ready !== true)
      await ctx.db.patch(connection._id, { ready: true });
    return null;
  },
});

// Shared return shape for both refresh handlers. Connection-state failures
// (row missing, ownership mismatch, status flipped to disconnected) used to
// throw ConvexError, but they're expected lifecycle outcomes — every reconnect
// after a token regen, presence sweep, or desktop kick produced a logged
// error. They now return a discriminated union so the client can shut down
// the Centrifuge retry loop without polluting the error dashboard.
const refreshCentrifugoTokenReturns = v.union(
  v.object({
    ok: v.literal(true),
    centrifugoToken: v.string(),
  }),
  v.object({
    ok: v.literal(false),
    terminated: v.literal(true),
    reason: v.union(
      v.literal("connection_not_found"),
      v.literal("ownership_mismatch"),
      v.literal("connection_inactive"),
    ),
    connectionId: v.string(),
    clientVersion: v.union(v.string(), v.null()),
    status: v.union(v.string(), v.null()),
    disconnectReason: v.union(
      v.literal("client_disconnect"),
      v.literal("desktop_disconnect"),
      v.literal("desktop_kicked_by_new_session"),
      v.literal("token_regenerated"),
      v.literal("presence_sweep"),
      v.literal("command_unresponsive"),
      v.null(),
    ),
    msSinceDisconnected: v.union(v.number(), v.null()),
    msSinceLastHeartbeat: v.union(v.number(), v.null()),
    msSinceCreated: v.union(v.number(), v.null()),
  }),
);

type ConnectionRow = {
  connection_id: string;
  client_version: string;
  status: "connected" | "disconnected";
  disconnect_reason?:
    | "client_disconnect"
    | "desktop_disconnect"
    | "desktop_kicked_by_new_session"
    | "token_regenerated"
    | "presence_sweep"
    | "command_unresponsive";
  disconnected_at?: number;
  last_heartbeat: number;
  created_at: number;
};

function terminatedResult(
  reason: "connection_not_found" | "ownership_mismatch" | "connection_inactive",
  connectionId: string,
  connection: ConnectionRow | null,
) {
  const now = Date.now();
  return {
    ok: false as const,
    terminated: true as const,
    reason,
    connectionId,
    clientVersion: connection?.client_version ?? null,
    status: connection?.status ?? null,
    disconnectReason: connection?.disconnect_reason ?? null,
    msSinceDisconnected:
      connection?.disconnected_at != null
        ? now - connection.disconnected_at
        : null,
    msSinceLastHeartbeat:
      connection != null ? now - connection.last_heartbeat : null,
    msSinceCreated: connection != null ? now - connection.created_at : null,
  };
}

export const refreshCentrifugoToken = mutation({
  args: {
    token: v.string(),
    connectionId: v.string(),
  },
  returns: refreshCentrifugoTokenReturns,
  handler: async (ctx, { token, connectionId }) => {
    const tokenResult = await validateToken(ctx.db, token);
    if (!tokenResult.valid) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Invalid token",
      });
    }

    const connection = await ctx.db
      .query("local_sandbox_connections")
      .withIndex("by_connection_id", (q) => q.eq("connection_id", connectionId))
      .first();

    if (!connection) {
      return terminatedResult("connection_not_found", connectionId, null);
    }

    if (connection.user_id !== tokenResult.userId) {
      return terminatedResult("ownership_mismatch", connectionId, null);
    }

    if (connection.status !== "connected") {
      return terminatedResult("connection_inactive", connectionId, {
        ...connection,
        last_heartbeat: await lastHeartbeat(ctx.db, connection),
      });
    }

    await recordHeartbeat(ctx, connection);

    const centrifugoToken = await generateCentrifugoToken(
      connection.user_id,
      connection.connection_id,
    );
    return { ok: true as const, centrifugoToken };
  },
});

export const disconnect = mutation({
  args: {
    token: v.string(),
    connectionId: v.string(),
  },
  returns: v.object({
    success: v.boolean(),
  }),
  handler: async (ctx, { token, connectionId }) => {
    const tokenResult = await validateToken(ctx.db, token);
    if (!tokenResult.valid) {
      return { success: false };
    }

    const connection = await ctx.db
      .query("local_sandbox_connections")
      .withIndex("by_connection_id", (q) => q.eq("connection_id", connectionId))
      .first();

    if (
      connection &&
      connection.user_id === tokenResult.userId &&
      connection.status === "connected"
    ) {
      await ctx.db.patch(connection._id, {
        status: "disconnected",
        disconnected_at: Date.now(),
        disconnect_reason: "client_disconnect",
      });
    }

    return { success: true };
  },
});

// ============================================================================
export const connectDesktop = mutation({
  args: {
    environmentId: v.optional(v.string()),
    connectionName: v.string(),
    osInfo: v.optional(
      v.object({
        platform: v.string(),
        arch: v.string(),
        release: v.string(),
        hostname: v.string(),
      }),
    ),
    capabilities: v.optional(
      v.object({
        commands: v.boolean(),
        pty: v.boolean(),
        files: v.optional(v.boolean()),
        commandStdin: v.optional(v.boolean()),
        privateArtifactNamespace: v.optional(v.string()),
        operationChannels: v.optional(v.boolean()),
      }),
    ),
    // The bridge's native launch and page document, read at its startup.
    // Older binaries omit it; their stops never continue automatically.
    nativeSession: v.optional(
      v.object({ launchId: v.string(), pageGeneration: v.number() }),
    ),
  },
  returns: v.object({
    connectionId: v.string(),
    centrifugoToken: v.string(),
    centrifugoWsUrl: v.string(),
  }),
  handler: async (ctx, args) => {
    validatePrivateArtifactNamespace(args.capabilities);
    const nativeSession = readDesktopSessionIdentity(args.nativeSession);
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Unauthorized: User not authenticated",
      });
    }

    const userId = identity.subject;
    validateEnvironmentId(args.environmentId);
    if (await isLocalAccessRevoked(ctx.db, userId)) localAccessRevoked();
    const authSession = await identitySessionBinding(identity);

    // Disconnect stale desktop connections for this user (page reload, etc.)
    const existingDesktop = await ctx.db
      .query("local_sandbox_connections")
      .withIndex("by_user_and_status", (q) =>
        q.eq("user_id", userId).eq("status", "connected"),
      )
      .collect();
    const now = Date.now();
    await Promise.all(
      existingDesktop
        .filter(
          (conn) =>
            conn.registration_origin === "desktop" &&
            conn.environment_id === args.environmentId,
        )
        .map((conn) =>
          ctx.db.patch(conn._id, {
            status: "disconnected",
            disconnected_at: now,
            disconnect_reason: "desktop_kicked_by_new_session",
          }),
        ),
    );

    const connectionId = crypto.randomUUID();

    await ctx.db.insert("local_sandbox_connections", {
      user_id: userId,
      connection_id: connectionId,
      environment_id: args.environmentId,
      connection_name: args.connectionName,
      container_id: undefined,
      ...(args.environmentId ? { ready: false } : {}),
      client_version: "desktop",
      registration_origin: "desktop",
      mode: "dangerous",
      os_info: args.osInfo,
      capabilities: args.capabilities ?? { commands: true, pty: true },
      last_heartbeat: Date.now(),
      status: "connected",
      created_at: Date.now(),
      ...(nativeSession && {
        native_launch_id: nativeSession.launchId,
        native_page_generation: nativeSession.pageGeneration,
      }),
      ...(authSession !== undefined && { auth_session_binding: authSession }),
    });

    const centrifugoToken = await generateCentrifugoToken(userId, connectionId);
    const centrifugoWsUrl = process.env.CENTRIFUGO_WS_URL;
    if (!centrifugoWsUrl) {
      throw new Error("CENTRIFUGO_WS_URL environment variable not set");
    }

    return {
      connectionId,
      centrifugoToken,
      centrifugoWsUrl,
    };
  },
});

export const refreshCentrifugoTokenDesktop = mutation({
  args: {
    connectionId: v.string(),
  },
  returns: refreshCentrifugoTokenReturns,
  handler: async (ctx, { connectionId }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Unauthorized: User not authenticated",
      });
    }

    const userId = identity.subject;

    const connection = await ctx.db
      .query("local_sandbox_connections")
      .withIndex("by_connection_id", (q) => q.eq("connection_id", connectionId))
      .first();

    if (!connection) {
      return terminatedResult("connection_not_found", connectionId, null);
    }

    if (
      connection.user_id !== userId ||
      !(await sessionMayUseConnection(identity, connection))
    ) {
      return terminatedResult("ownership_mismatch", connectionId, null);
    }

    const current = await disconnectIfRevoked(ctx, connection);
    if (current.status !== "connected") {
      return terminatedResult("connection_inactive", connectionId, {
        ...current,
        last_heartbeat: await lastHeartbeat(ctx.db, current),
      });
    }

    await recordHeartbeat(ctx, current);

    const centrifugoToken = await generateCentrifugoToken(userId, connectionId);
    return { ok: true as const, centrifugoToken };
  },
});

export const heartbeatDesktop = mutation({
  args: {
    connectionId: v.string(),
  },
  returns: v.object({
    success: v.boolean(),
  }),
  handler: async (ctx, { connectionId }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Unauthorized: User not authenticated",
      });
    }

    const connection = await ctx.db
      .query("local_sandbox_connections")
      .withIndex("by_connection_id", (q) => q.eq("connection_id", connectionId))
      .first();

    if (
      !connection ||
      connection.user_id !== identity.subject ||
      connection.registration_origin !== "desktop" ||
      connection.status !== "connected" ||
      !(await sessionMayUseConnection(identity, connection)) ||
      (await disconnectIfRevoked(ctx, connection)).status !== "connected"
    ) {
      return { success: false };
    }

    await recordHeartbeat(ctx, connection);
    if (connection.ready !== true)
      await ctx.db.patch(connection._id, { ready: true });
    return { success: true };
  },
});

export const disconnectDesktop = mutation({
  args: {
    connectionId: v.string(),
  },
  returns: v.object({
    success: v.boolean(),
  }),
  handler: async (ctx, { connectionId }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) {
      throw new ConvexError({
        code: "UNAUTHORIZED",
        message: "Unauthorized: User not authenticated",
      });
    }

    const userId = identity.subject;

    const connection = await ctx.db
      .query("local_sandbox_connections")
      .withIndex("by_connection_id", (q) => q.eq("connection_id", connectionId))
      .first();

    if (!connection || connection.user_id !== userId) {
      return { success: false };
    }

    if (connection.status === "connected") {
      await ctx.db.patch(connection._id, {
        status: "disconnected",
        disconnected_at: Date.now(),
        disconnect_reason: "desktop_disconnect",
      });
    }

    return { success: true };
  },
});

export const disconnectByBackend = mutation({
  args: {
    serviceKey: v.string(),
    connectionId: v.string(),
    reason: v.optional(
      v.union(v.literal("presence_sweep"), v.literal("command_unresponsive")),
    ),
  },
  returns: v.object({
    success: v.boolean(),
  }),
  handler: async (ctx, { serviceKey, connectionId, reason }) => {
    validateServiceKey(serviceKey);

    const connection = await ctx.db
      .query("local_sandbox_connections")
      .withIndex("by_connection_id", (q) => q.eq("connection_id", connectionId))
      .first();

    if (connection && connection.status === "connected") {
      await ctx.db.patch(connection._id, {
        status: "disconnected",
        disconnected_at: Date.now(),
        disconnect_reason: reason ?? "presence_sweep",
      });
    }

    return { success: true };
  },
});

const connectionDetailsFields = {
  connectionId: v.string(),
  environmentId: v.optional(v.string()),
  createdAt: v.optional(v.number()),
  name: v.string(),
  osInfo: v.optional(
    v.object({
      platform: v.string(),
      arch: v.string(),
      release: v.string(),
      hostname: v.string(),
    }),
  ),
  isDesktop: v.boolean(),
  capabilities: v.object({
    commands: v.boolean(),
    pty: v.boolean(),
    files: v.optional(v.boolean()),
    commandStdin: v.optional(v.boolean()),
    privateArtifactNamespace: v.optional(v.string()),
    operationChannels: v.optional(v.boolean()),
    sessionRecovery: v.optional(v.boolean()),
  }),
};

function connectionDetails(conn: Doc<"local_sandbox_connections">) {
  return {
    connectionId: conn.connection_id,
    environmentId: conn.environment_id,
    createdAt: conn._creationTime,
    name: conn.connection_name,
    osInfo: conn.os_info,
    isDesktop: conn.registration_origin === "desktop",
    capabilities: conn.capabilities ?? { commands: true, pty: true },
  };
}

// Connection selectors need membership/readiness/capabilities, not a timestamp
// change every 30 seconds. Do not join heartbeat rows into this subscription.
export const listConnectionDetails = query({
  args: {},
  returns: v.array(v.object(connectionDetailsFields)),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    const connections = await collectConnectedLocalConnections(
      ctx.db,
      identity.subject,
    );
    return connections
      .filter((conn) => conn.ready !== false)
      .map(connectionDetails);
  },
});

// Only selected remote Desktop sessions need reactive freshness in the UI.
// Heartbeat ownership is immutable; membership/readiness comes from the stable
// list. Legacy sessions fall back until their first separated heartbeat arrives.
const MAX_CONNECTION_HEARTBEAT_LOOKUP_IDS = 50;

export const getConnectionHeartbeats = query({
  args: { connectionIds: v.array(v.string()) },
  returns: v.array(
    v.object({ connectionId: v.string(), lastSeen: v.number() }),
  ),
  handler: async (ctx, { connectionIds }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return [];
    const uniqueIds = [...new Set(connectionIds)].slice(
      0,
      MAX_CONNECTION_HEARTBEAT_LOOKUP_IDS,
    );
    const entries = await Promise.all(
      uniqueIds.map(async (connectionId) => {
        const heartbeat = await findHeartbeat(ctx.db, connectionId);
        if (heartbeat) {
          return heartbeat.user_id === identity.subject
            ? { connectionId, lastSeen: heartbeat.last_heartbeat }
            : null;
        }
        const connection = await ctx.db
          .query("local_sandbox_connections")
          .withIndex("by_connection_id", (q) =>
            q.eq("connection_id", connectionId),
          )
          .unique();
        return connection?.user_id === identity.subject
          ? { connectionId, lastSeen: connection.last_heartbeat }
          : null;
      }),
    );
    return entries.filter(
      (entry): entry is { connectionId: string; lastSeen: number } =>
        entry !== null,
    );
  },
});

async function connectionsWithHeartbeats(db: DatabaseReader, userId: string) {
  const connections = await collectConnectedLocalConnections(db, userId);
  return Promise.all(
    connections
      .filter((conn) => conn.ready !== false)
      .map(async (conn) => ({
        ...connectionDetails(conn),
        lastSeen: await lastHeartbeat(db, conn),
      })),
  );
}

// Preserve fresh timestamps for already-open clients during a rolling deploy.
export const listConnections = query({
  args: {},
  returns: v.array(
    v.object({ ...connectionDetailsFields, lastSeen: v.number() }),
  ),
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    return identity ? connectionsWithHeartbeats(ctx.db, identity.subject) : [];
  },
});

export const listConnectionsForBackend = query({
  args: { serviceKey: v.string(), userId: v.string() },
  returns: v.array(
    v.object({ ...connectionDetailsFields, lastSeen: v.number() }),
  ),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    return connectionsWithHeartbeats(ctx.db, args.userId);
  },
});

// A reload can tear down the relay before the page's unload notice arrives.
// Confirm replacement without exposing the launch or sign-in binding. This
// retires the old run only. The new page must still pass normal readiness gates.
export const isDesktopPageReplacedForBackend = query({
  args: {
    serviceKey: v.string(),
    userId: v.string(),
    connectionId: v.string(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    validateServiceKey(args.serviceKey);
    const old = await ctx.db
      .query("local_sandbox_connections")
      .withIndex("by_connection_id", (q) =>
        q.eq("connection_id", args.connectionId),
      )
      .unique();
    if (
      !old ||
      old.user_id !== args.userId ||
      old.registration_origin !== "desktop" ||
      old.status !== "disconnected" ||
      old.disconnect_reason !== "desktop_kicked_by_new_session" ||
      !old.environment_id ||
      !old.native_launch_id ||
      old.native_page_generation === undefined ||
      !old.auth_session_binding
    )
      return false;
    const generation = old.native_page_generation;
    const active = await ctx.db
      .query("local_sandbox_connections")
      .withIndex("by_user_and_status", (q) =>
        q.eq("user_id", args.userId).eq("status", "connected"),
      )
      .collect();
    return active.some(
      (row) =>
        row.registration_origin === "desktop" &&
        row.environment_id === old.environment_id &&
        row.native_launch_id === old.native_launch_id &&
        row.native_page_generation !== undefined &&
        row.native_page_generation > generation &&
        sameAuthSession(row.auth_session_binding, old.auth_session_binding),
    );
  },
});
