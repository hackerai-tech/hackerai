import { withServiceQueryRecovery } from "@/lib/db/service-query-recovery.node";
import { NextRequest, NextResponse } from "next/server";
import { getUserID } from "@/lib/auth/get-user-id";
import { createServiceConvexClient } from "@/lib/db/service-client";
import { api } from "@/convex/_generated/api";
import { phLogger } from "@/lib/posthog/server";
import { LOCAL_SANDBOX_RETIRE_AFTER_MS } from "@/lib/centrifugo/presence";
import { probeLiveSandboxConnectionIds } from "@/lib/centrifugo/presence-probe";
import { isCentrifugoServerApiConfigured } from "@/lib/centrifugo/server-api";

async function handlePresence(request: NextRequest) {
  let userId: string;
  try {
    userId = await getUserID(request);
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const wsUrl = process.env.CENTRIFUGO_WS_URL;
  const useServerApi = isCentrifugoServerApiConfigured();
  const convexUrl = process.env.NEXT_PUBLIC_CONVEX_URL;
  const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY;

  if (!wsUrl && !useServerApi) {
    return NextResponse.json(
      { error: "Centrifugo not configured" },
      { status: 500 },
    );
  }

  // Fetch connection metadata from Convex before probing per-connection
  // Centrifugo channels. The previous shared per-user presence channel exposed
  // every connection id to any same-user subscriber.
  if (!convexUrl || !serviceKey) {
    return NextResponse.json({
      connections: [],
      onlineCount: 0,
    });
  }

  const convex = createServiceConvexClient(convexUrl);
  const connections = await convex.query(
    api.localSandbox.listConnectionsForBackend,
    { serviceKey, userId },
  );

  // Short-circuit when the user has no registered local connections: avoids
  // minting a JWT or contacting Centrifugo at all.
  if (connections.length === 0) {
    return NextResponse.json({
      connections: [],
      onlineCount: 0,
    });
  }

  const presence = await probeLiveSandboxConnectionIds(
    userId,
    connections.map((connection) => connection.connectionId),
    {
      timeoutMs: 5000,
      clientName: "hackerai-presence-route",
      trafficSource: "presence-route",
      preservePartialOnFailure: true,
    },
  );
  const { onlineConnectionIds, reliable: presenceReliable } = presence;
  if (!presenceReliable) {
    phLogger.warn("sandbox_presence_probe_unavailable", {
      event: "sandbox.presence_probe_unavailable",
      userId,
      connection_count: connections.length,
      online_connection_count: onlineConnectionIds.size,
      duration_ms: presence.durationMs,
      error: presence.error,
    });
  }

  // Mark each connection with live presence status
  const enriched = connections.map((conn) => ({
    ...conn,
    online: onlineConnectionIds.has(conn.connectionId),
  }));

  // Disconnect stale connections in Convex (connected in DB but not in presence).
  // Skip rows heard from recently — covers the race where a client has just
  // inserted its row but hasn't finished subscribing to Centrifugo and brief
  // WebSocket reconnects on healthy clients (last_heartbeat is bumped on a
  // lightweight client heartbeat). The threshold outlasts a waiting run's
  // recovery after a timely last heartbeat; this sweep doesn't know about
  // runs, so a host whose heartbeats stalled before the outage can still be
  // retired early.
  if (presenceReliable) {
    const now = Date.now();
    const stale = connections.filter(
      (conn) =>
        !onlineConnectionIds.has(conn.connectionId) &&
        now - conn.lastSeen > LOCAL_SANDBOX_RETIRE_AFTER_MS,
    );
    if (stale.length > 0) {
      const results = await Promise.allSettled(
        stale.map((conn) =>
          convex.mutation(api.localSandbox.disconnectByBackend, {
            serviceKey,
            connectionId: conn.connectionId,
          }),
        ),
      );
      results.forEach((result, i) => {
        const conn = stale[i];
        if (result.status === "rejected") {
          phLogger.error("sandbox_presence_sweep_disconnect_failed", {
            userId,
            connectionId: conn.connectionId,
            isDesktop: conn.isDesktop,
            msSinceLastSeen: now - conn.lastSeen,
            error: result.reason,
          });
        } else {
          phLogger.warn("sandbox_presence_sweep_disconnect", {
            userId,
            connectionId: conn.connectionId,
            isDesktop: conn.isDesktop,
            msSinceLastSeen: now - conn.lastSeen,
          });
        }
      });
    }
  }

  return NextResponse.json({
    connections: enriched,
    onlineCount: onlineConnectionIds.size,
  });
}

export const GET = withServiceQueryRecovery(handlePresence);

export const runtime = "nodejs";
