import {
  Centrifuge,
  type Subscription,
  type SubscriptionErrorContext,
} from "centrifuge";
import { generateCentrifugoToken } from "./jwt";
import { presenceHasConnectionId } from "./presence";
import { trackPresenceTraffic } from "./presence-traffic";
import {
  batchPresenceViaCentrifugoServerApi,
  isCentrifugoServerApiConfigured,
} from "./server-api";
import { sandboxConnectionChannel } from "./types";

export interface PresenceProbeResult {
  reliable: boolean;
  onlineConnectionIds: Set<string>;
  durationMs: number;
  error?: unknown;
}

export interface PresenceProbeOptions {
  timeoutMs: number;
  clientName: string;
  trafficSource: "presence-route" | "sandbox-manager";
  /** Keep connection IDs observed before another WebSocket probe failed. */
  preservePartialOnFailure?: boolean;
}

/**
 * Probe live Centrifugo presence for a user's per-connection channels using
 * the HTTP Server API batch endpoint when enabled, or short-lived WebSocket
 * subscriptions otherwise. Cleanup failures never mask the degraded result.
 */
export async function probeLiveSandboxConnectionIds(
  userId: string,
  connectionIds: string[],
  options: PresenceProbeOptions,
): Promise<PresenceProbeResult> {
  if (connectionIds.length === 0) {
    return {
      reliable: true,
      onlineConnectionIds: new Set(),
      durationMs: 0,
    };
  }

  if (isCentrifugoServerApiConfigured()) {
    const start = Date.now();
    try {
      const channels = connectionIds.map((connectionId) =>
        sandboxConnectionChannel(userId, connectionId),
      );
      const presenceByChannel = await batchPresenceViaCentrifugoServerApi(
        channels,
        { timeoutMs: options.timeoutMs },
      );
      const onlineConnectionIds = new Set<string>();
      for (const connectionId of connectionIds) {
        const result = presenceByChannel.get(
          sandboxConnectionChannel(userId, connectionId),
        );
        if (result && presenceHasConnectionId(result, connectionId)) {
          onlineConnectionIds.add(connectionId);
        }
      }
      return {
        reliable: true,
        onlineConnectionIds,
        durationMs: Date.now() - start,
      };
    } catch (error) {
      return {
        reliable: false,
        onlineConnectionIds: new Set(),
        durationMs: Date.now() - start,
        error,
      };
    }
  }

  const wsUrl = process.env.CENTRIFUGO_WS_URL;
  if (!wsUrl) {
    return {
      reliable: false,
      onlineConnectionIds: new Set(),
      durationMs: 0,
      error: new Error("CENTRIFUGO_WS_URL is not configured"),
    };
  }

  const start = Date.now();
  let client: Centrifuge | null = null;
  let settled = false;
  const subscriptions: Subscription[] = [];
  const finishTraffic: Array<() => void> = [];
  const cleanups: Array<() => void> = [];
  const onlineConnectionIds = new Set<string>();

  try {
    const token = await generateCentrifugoToken(userId, 30);
    client = new Centrifuge(wsUrl, { token, name: options.clientName });

    const probes = connectionIds.map(
      (connectionId) =>
        new Promise<void>((resolve, reject) => {
          const sub = client!.newSubscription(
            sandboxConnectionChannel(userId, connectionId),
          );
          subscriptions.push(sub);
          finishTraffic.push(trackPresenceTraffic(sub, options.trafficSource));

          const timeout = setTimeout(() => {
            cleanup();
            reject(
              new Error(
                `Centrifugo presence timeout for connection ${connectionId}`,
              ),
            );
          }, options.timeoutMs);

          const cleanup = () => {
            clearTimeout(timeout);
            sub.removeListener("subscribed", onSubscribed);
            sub.removeListener("error", onError);
          };
          cleanups.push(cleanup);

          const onSubscribed = async () => {
            try {
              const result = await sub.presence();
              cleanup();
              if (!settled && presenceHasConnectionId(result, connectionId)) {
                onlineConnectionIds.add(connectionId);
              }
              resolve();
            } catch (error) {
              cleanup();
              reject(error);
            }
          };

          const onError = (ctx: SubscriptionErrorContext) => {
            cleanup();
            reject(
              new Error(ctx.error?.message ?? "Centrifugo subscription error"),
            );
          };

          sub.on("subscribed", onSubscribed);
          sub.on("error", onError);
          sub.subscribe();
        }),
    );

    client.connect();
    await Promise.all(probes);

    return {
      reliable: true,
      onlineConnectionIds,
      durationMs: Date.now() - start,
    };
  } catch (error) {
    return {
      reliable: false,
      onlineConnectionIds: options.preservePartialOnFailure
        ? new Set(onlineConnectionIds)
        : new Set(),
      durationMs: Date.now() - start,
      error,
    };
  } finally {
    settled = true;
    cleanups.forEach((cleanup) => cleanup());
    finishTraffic.forEach((finish) => finish());
    for (const sub of subscriptions) {
      try {
        sub.removeAllListeners();
        sub.unsubscribe();
      } catch {
        // Ignore cleanup failures so remaining subscriptions and client still tear down.
      }
    }
    try {
      client?.disconnect();
    } catch {
      // Ignore cleanup failures.
    }
  }
}
