import { withServiceQueryRecovery } from "@/lib/db/service-query-recovery.node";
import { NextRequest, NextResponse } from "next/server";
import {
  Centrifuge,
  type Subscription,
  type SubscriptionErrorContext,
} from "centrifuge";
import { trackPresenceTraffic } from "@/lib/centrifugo/presence-traffic";
import { getUserID } from "@/lib/auth/get-user-id";
import { generateCentrifugoToken } from "@/lib/centrifugo/jwt";
import { createServiceConvexClient } from "@/lib/db/service-client";
import { api } from "@/convex/_generated/api";
import { phLogger } from "@/lib/posthog/server";
import { sandboxConnectionChannel } from "@/lib/centrifugo/types";
import {
  LOCAL_SANDBOX_RETIRE_AFTER_MS,
  presenceHasConnectionId,
} from "@/lib/centrifugo/presence";
import {
  batchPresenceViaCentrifugoServerApi,
  isCentrifugoServerApiConfigured,
} from "@/lib/centrifugo/server-api";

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

  const onlineConnectionIds = new Set<string>();
  let presenceReliable = false;

  const probeStart = Date.now();
  if (useServerApi) {
    try {
      const channels = connections.map((connection) =>
        sandboxConnectionChannel(userId, connection.connectionId),
      );
      const presenceByChannel = await batchPresenceViaCentrifugoServerApi(
        channels,
        { timeoutMs: 5000 },
      );
      for (const connection of connections) {
        const result = presenceByChannel.get(
          sandboxConnectionChannel(userId, connection.connectionId),
        );
        if (
          result &&
          presenceHasConnectionId(result, connection.connectionId)
        ) {
          onlineConnectionIds.add(connection.connectionId);
        }
      }
      presenceReliable = true;
    } catch (err) {
      phLogger.warn("sandbox_presence_probe_unavailable", {
        event: "sandbox.presence_probe_unavailable",
        userId,
        connection_count: connections.length,
        online_connection_count: onlineConnectionIds.size,
        duration_ms: Date.now() - probeStart,
        error: err,
      });
    }
  } else {
    let client: Centrifuge | null = null;
    const subscriptions: Subscription[] = [];
    const finishTraffic: Array<() => void> = [];
    const cleanups: Array<() => void> = [];
    try {
      const token = await generateCentrifugoToken(userId, 30);
      client = new Centrifuge(wsUrl!, {
        token,
        name: "hackerai-presence-route",
      });

      const probes = connections.map(
        (connection) =>
          new Promise<void>((resolve, reject) => {
            const sub = client!.newSubscription(
              sandboxConnectionChannel(userId, connection.connectionId),
            );
            subscriptions.push(sub);
            finishTraffic.push(trackPresenceTraffic(sub, "presence-route"));

            const timeout = setTimeout(() => {
              cleanup();
              reject(
                new Error(
                  `Centrifugo presence timeout for connection ${connection.connectionId}`,
                ),
              );
            }, 5000);

            const cleanup = () => {
              clearTimeout(timeout);
              sub.removeListener("subscribed", onSubscribed);
              sub.removeListener("error", onError);
            };
            cleanups.push(cleanup);

            const onSubscribed = async () => {
              try {
                const result = await sub.presence();
                if (presenceHasConnectionId(result, connection.connectionId)) {
                  onlineConnectionIds.add(connection.connectionId);
                }
                cleanup();
                resolve();
              } catch (e) {
                cleanup();
                reject(e);
              }
            };

            const onError = (ctx: SubscriptionErrorContext) => {
              cleanup();
              reject(
                new Error(
                  ctx.error?.message ?? "Centrifugo subscription error",
                ),
              );
            };

            sub.on("subscribed", onSubscribed);
            sub.on("error", onError);
            sub.subscribe();
          }),
      );

      client.connect();
      await Promise.all(probes);
      presenceReliable = true;
    } catch (err) {
      phLogger.warn("sandbox_presence_probe_unavailable", {
        event: "sandbox.presence_probe_unavailable",
        userId,
        connection_count: connections.length,
        online_connection_count: onlineConnectionIds.size,
        duration_ms: Date.now() - probeStart,
        error: err,
      });
    } finally {
      cleanups.forEach((cleanup) => cleanup());
      finishTraffic.forEach((finish) => finish());
      for (const sub of subscriptions) {
        sub.removeAllListeners();
        sub.unsubscribe();
      }
      if (client) {
        client.disconnect();
      }
    }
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
