import { after, NextRequest, NextResponse } from "next/server";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { ChatSDKError } from "@/lib/errors";
import { assertUserCanAccessChatHistory } from "@/lib/suspensions";
import {
  getPostHogBooleanFlagDecisionForUser,
  phLogger,
} from "@/lib/posthog/server";
import { createRedisClient } from "@/lib/rate-limit/redis";
import {
  CLOUD_HEALTH_EVENT_VERSION,
  CLOUD_SANDBOX_HEALTH_FLAG,
} from "@/lib/sandbox/cloud-health";
import { getCloudSandboxHealth } from "@/lib/sandbox/cloud-health-service";

export const runtime = "nodejs";
export const maxDuration = 15;

const FLAG_EVAL_TIMEOUT_MS = 1_000;
const REQUEST_TIMEOUT_MS = 10_000;
const RATE_LIMIT_WINDOW_SECONDS = 60;
const RATE_LIMIT_MAX_REQUESTS = 30;

const RESPONSE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Content-Type-Options": "nosniff",
};

const json = (
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
) =>
  NextResponse.json(body, {
    status,
    headers: { ...RESPONSE_HEADERS, ...extraHeaders },
  });

async function evaluateHealthFlag(userId: string): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const decision = await Promise.race([
      getPostHogBooleanFlagDecisionForUser(
        CLOUD_SANDBOX_HEALTH_FLAG,
        userId,
        undefined,
        { sendFeatureFlagEvents: false },
      ).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), FLAG_EVAL_TIMEOUT_MS);
      }),
    ]);
    return decision === true;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function checkPerUserRateLimit(
  userId: string,
): Promise<{ allowed: true } | { allowed: false; retryAfterSeconds: number }> {
  try {
    const redis = createRedisClient();
    if (!redis) return { allowed: true };
    const windowBucket = Math.floor(
      Date.now() / (RATE_LIMIT_WINDOW_SECONDS * 1000),
    );
    const key = `cloud_workspace_health_rl:v1:${userId}:${windowBucket}`;
    const count = await redis.incr(key);
    if (count === 1) {
      await redis.expire(key, RATE_LIMIT_WINDOW_SECONDS + 5);
    }
    if (count > RATE_LIMIT_MAX_REQUESTS) {
      const elapsedSeconds =
        Math.floor(Date.now() / 1000) % RATE_LIMIT_WINDOW_SECONDS;
      const retryAfterSeconds = Math.max(
        1,
        RATE_LIMIT_WINDOW_SECONDS - elapsedSeconds,
      );
      return { allowed: false, retryAfterSeconds };
    }
    return { allowed: true };
  } catch {
    // Rate-limit store blips must not block legitimate read-only checks.
    return { allowed: true };
  }
}

function flushPostHogBestEffort() {
  try {
    after(async () => {
      await phLogger.flush().catch(() => undefined);
    });
  } catch {
    void phLogger.flush().catch(() => undefined);
  }
}

export async function GET(request: NextRequest) {
  const startedAtMs = Date.now();
  let userId: string;
  let subscription: string;
  try {
    const auth = await getUserIDAndPro(request);
    userId = auth.userId;
    subscription = auth.subscription;
  } catch {
    return json({ error: "denied" }, 401);
  }

  if (subscription === "free") {
    return json({ error: "denied" }, 403);
  }

  try {
    await assertUserCanAccessChatHistory(userId);
  } catch (error) {
    if (error instanceof ChatSDKError && error.type === "forbidden") {
      return json({ error: "denied" }, 403);
    }
    return json({ enabled: true, error: "unavailable" }, 503);
  }

  const enabled = await evaluateHealthFlag(userId);
  if (!enabled) {
    return json({ enabled: false }, 200);
  }

  const rateLimit = await checkPerUserRateLimit(userId);
  if (!rateLimit.allowed) {
    return json(
      {
        enabled: true,
        error: "rate_limited",
        retryAfterSeconds: rateLimit.retryAfterSeconds,
      },
      429,
      { "Retry-After": String(rateLimit.retryAfterSeconds) },
    );
  }

  const bypassCache = request.nextUrl.searchParams.get("refresh") === "1";
  const signal = AbortSignal.any([
    request.signal,
    AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  ]);

  let outcome: Awaited<ReturnType<typeof getCloudSandboxHealth>>;
  try {
    outcome = await getCloudSandboxHealth(userId, {
      bypassCache,
      signal,
    });
  } catch {
    outcome = {
      ok: false,
      error: "unavailable",
      cacheHit: false,
      e2bApiCalls: 0,
      acquisitionFailureReason: "redis_unavailable",
    };
  }
  const latencyMs = Math.max(0, Date.now() - startedAtMs);

  if (!outcome.ok) {
    phLogger.event("cloud_sandbox_health_api_served", {
      userId,
      flag_key: CLOUD_SANDBOX_HEALTH_FLAG,
      status_category: outcome.error,
      cache_hit: false,
      e2b_api_calls: outcome.e2bApiCalls,
      latency_ms: latencyMs,
      acquisition_failure_reason: outcome.acquisitionFailureReason,
      event_version: CLOUD_HEALTH_EVENT_VERSION,
      $process_person_profile: false,
    });
    flushPostHogBestEffort();

    const status = outcome.error === "timeout" ? 504 : 503;
    return json({ enabled: true, error: outcome.error }, status);
  }

  const { snapshot } = outcome;
  phLogger.event("cloud_sandbox_health_api_served", {
    userId,
    flag_key: CLOUD_SANDBOX_HEALTH_FLAG,
    status_category: "ok",
    sandbox_state: snapshot.state,
    cache_hit: outcome.cacheHit,
    e2b_api_calls: outcome.e2bApiCalls,
    latency_ms: latencyMs,
    metrics_stale: snapshot.metrics.stale,
    temp_storage_status: snapshot.tempStorage.status,
    process_scope: snapshot.processes.scope,
    process_count: snapshot.processes.totalCount,
    has_warning: snapshot.warnings.length > 0,
    warning_count: snapshot.warnings.length,
    warning_resources: snapshot.warnings.map((w) => w.resource),
    ...(snapshot.workspaceKey
      ? { workspace_fingerprint: snapshot.workspaceKey }
      : {}),
    event_version: CLOUD_HEALTH_EVENT_VERSION,
    $process_person_profile: false,
  });
  flushPostHogBestEffort();

  return json(snapshot, 200);
}
