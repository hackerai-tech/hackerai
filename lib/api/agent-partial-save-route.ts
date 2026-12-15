import { runs } from "@trigger.dev/sdk";
import { NextRequest, NextResponse } from "next/server";
import type { UIMessagePart } from "ai";

import {
  AGENT_DETACHED_CHAT_STATE_HEADER,
  AGENT_DETACHED_CHAT_STATES,
  AGENT_PARTIAL_SAVE_ORIGIN_HEADER,
  AGENT_PARTIAL_SAVE_ORIGINS,
  type AgentDetachedChatState,
  type AgentPartialSaveOrigin,
} from "@/lib/api/agent-endpoints";
import { getUserID } from "@/lib/auth/get-user-id";
import {
  getChatStatusForBackend,
  saveMessage,
  updateChat,
} from "@/lib/db/actions";
import { ChatSDKError } from "@/lib/errors";
import { hasVisibleAssistantContent } from "@/lib/chat/abort-persistence";
import { assertUserCanAccessChatHistory } from "@/lib/suspensions";
import { createRedisClient } from "@/lib/rate-limit/redis";
import { verifyAgentRunCorrelationToken } from "@/lib/api/agent-run-correlation";
import { SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS } from "@/lib/api/trigger-run-retrieve";

import { CLIENT_SAVED_FINISH_REASON } from "@/lib/chat/stop-conditions";
const MAX_PARTIAL_SAVE_BODY_BYTES = 4 * 1024 * 1024;
// Two history reads plus the gate's 250ms backoff settle within ~8.25s, well
// inside the route's 30s limit and before its first 10s slow-request snapshot.
const PARTIAL_SAVE_HISTORY_READ_ATTEMPT_TIMEOUT_MS = 4_000;
const PARTIAL_SAVE_RATE_LIMIT_MAX_REQUESTS = 60;
const PARTIAL_SAVE_RATE_LIMIT_WINDOW_SECONDS = 10 * 60;
const PARTIAL_SAVE_RATE_LIMIT_SCRIPT = `
local key = KEYS[1]
local limit = tonumber(ARGV[1])
local ttlSeconds = tonumber(ARGV[2])

local count = redis.call("INCR", key)
if count == 1 then
  redis.call("EXPIRE", key, ttlSeconds)
end

if count > limit then
  return 0
end

return 1
`;

type PartialSaveBody = {
  chatId: string;
  message: {
    id: string;
    role: "assistant";
    parts: UIMessagePart<any, any>[];
  };
  generationStartedAt?: number;
  generationTimeMs?: number;
  clientReason?: string;
  triggerRunId: string;
  runCorrelationToken: string;
};

const getOptionalFiniteNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

const throwPartialSavePayloadTooLarge = (): never => {
  throw new ChatSDKError(
    "bad_request:api",
    "Partial save payload is too large.",
  );
};

const assertPartialSaveContentLengthWithinLimit = (req: NextRequest) => {
  const contentLength = req.headers.get("content-length");
  if (!contentLength) return;

  const bytes = Number(contentLength);
  if (Number.isFinite(bytes) && bytes > MAX_PARTIAL_SAVE_BODY_BYTES) {
    throwPartialSavePayloadTooLarge();
  }
};

const readRequestTextWithLimit = async (req: NextRequest): Promise<string> => {
  assertPartialSaveContentLengthWithinLimit(req);

  if (!req.body) {
    const text = await req.text();
    if (Buffer.byteLength(text, "utf8") > MAX_PARTIAL_SAVE_BODY_BYTES) {
      throwPartialSavePayloadTooLarge();
    }
    return text;
  }

  const reader = req.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let byteLength = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    byteLength += value.byteLength;
    if (byteLength > MAX_PARTIAL_SAVE_BODY_BYTES) {
      await reader.cancel();
      throwPartialSavePayloadTooLarge();
    }
    text += decoder.decode(value, { stream: true });
  }

  text += decoder.decode();
  return text;
};

const assertPartialSaveRateLimit = async (userId: string) => {
  const redis = createRedisClient();
  if (!redis) return;

  const key = `agent_partial_save:${userId}`;
  try {
    const result = await redis.eval(
      PARTIAL_SAVE_RATE_LIMIT_SCRIPT,
      [key],
      [
        PARTIAL_SAVE_RATE_LIMIT_MAX_REQUESTS,
        PARTIAL_SAVE_RATE_LIMIT_WINDOW_SECONDS,
      ],
    );
    if (Number(result) !== 1) {
      throw new ChatSDKError(
        "rate_limit:chat",
        "Too many partial-save requests. Please wait a moment and try again.",
      );
    }
  } catch (error) {
    if (error instanceof ChatSDKError) throw error;
    console.warn(
      "[agent-partial-save] rate limit unavailable, continuing partial save:",
      error,
    );
  }
};

const parsePartialSaveBody = async (
  req: NextRequest,
): Promise<PartialSaveBody> => {
  const text = await readRequestTextWithLimit(req);

  let rawBody: unknown;
  try {
    rawBody = JSON.parse(text);
  } catch {
    throw new ChatSDKError("bad_request:api", "Invalid JSON body");
  }

  if (typeof rawBody !== "object" || rawBody === null) {
    throw new ChatSDKError("bad_request:api", "Invalid JSON body");
  }

  const body = rawBody as Record<string, unknown>;
  const chatId = body.chatId;
  const rawMessage = body.message;

  if (typeof chatId !== "string" || chatId.length === 0) {
    throw new ChatSDKError("bad_request:api", "chatId required");
  }
  if (
    typeof rawMessage !== "object" ||
    rawMessage === null ||
    Array.isArray(rawMessage)
  ) {
    throw new ChatSDKError("bad_request:api", "assistant message required");
  }

  const message = rawMessage as Record<string, unknown>;
  if (typeof message.id !== "string" || message.id.length === 0) {
    throw new ChatSDKError("bad_request:api", "message.id required");
  }
  if (message.role !== "assistant") {
    throw new ChatSDKError(
      "bad_request:api",
      "Only assistant messages can be partially saved.",
    );
  }
  if (!Array.isArray(message.parts) || message.parts.length === 0) {
    throw new ChatSDKError("bad_request:api", "message.parts required");
  }

  const triggerRunId =
    typeof body.triggerRunId === "string" && body.triggerRunId.length > 0
      ? body.triggerRunId
      : undefined;
  const runCorrelationToken =
    typeof body.runCorrelationToken === "string" &&
    body.runCorrelationToken.length > 0
      ? body.runCorrelationToken
      : undefined;
  if (!triggerRunId || !runCorrelationToken) {
    throw new ChatSDKError(
      "bad_request:api",
      "Agent run correlation is incomplete.",
    );
  }

  const parsed: PartialSaveBody = {
    chatId,
    message: {
      id: message.id,
      role: "assistant",
      parts: message.parts as UIMessagePart<any, any>[],
    },
    generationStartedAt: getOptionalFiniteNumber(body.generationStartedAt),
    generationTimeMs: getOptionalFiniteNumber(body.generationTimeMs),
    clientReason:
      typeof body.clientReason === "string" ? body.clientReason : undefined,
    triggerRunId,
    runCorrelationToken,
  };

  if (!hasVisibleAssistantContent([parsed.message])) {
    throw new ChatSDKError(
      "bad_request:api",
      "No visible assistant content to save.",
    );
  }

  return parsed;
};

type PartialSaveDenialStage =
  "history_access" | "chat_lookup" | "run_correlation";
type ChatLookupDenialResult = "missing" | "owner_mismatch";

// Client-reported and untrusted: names the client branch that scheduled the
// snapshot, never why the chat is missing. Any other value, including old
// clients' absent header, combined duplicates or a throwing read, is omitted.
const readClientFinishOrigin = (
  req: NextRequest,
): AgentPartialSaveOrigin | undefined => {
  try {
    const value = req.headers.get(AGENT_PARTIAL_SAVE_ORIGIN_HEADER);
    return AGENT_PARTIAL_SAVE_ORIGINS.find((origin) => origin === value);
  } catch {
    return undefined;
  }
};

// Same contract as the origin, read separately so a bad value omits only
// this field.
const readClientDetachedChatState = (
  req: NextRequest,
): AgentDetachedChatState | undefined => {
  try {
    const value = req.headers.get(AGENT_DETACHED_CHAT_STATE_HEADER);
    return AGENT_DETACHED_CHAT_STATES.find((state) => state === value);
  } catch {
    return undefined;
  }
};

// Typed denials return before terminal logging. Keep only closed labels,
// without raw header values, identifiers or error contents.
const reportPartialSaveDenial = (
  stage: PartialSaveDenialStage,
  lookupResult: ChatLookupDenialResult | undefined,
  clientFinishOrigin: AgentPartialSaveOrigin | undefined,
  clientDetachedChatState: AgentDetachedChatState | undefined,
) => {
  try {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "agent_long_client_partial_save_denied",
        stage,
        lookup_result_v1: lookupResult,
        client_finish_origin_v1: clientFinishOrigin,
        client_detached_chat_state_v1: clientDetachedChatState,
      }),
    );
  } catch {
    // A diagnostic must never change the denial response.
  }
};

export const createAgentPartialSavePost =
  () =>
  async (req: NextRequest): Promise<Response> => {
    let stage:
      | "identify_user"
      | "history_access"
      | "rate_limit"
      | "parse_request"
      | "chat_lookup"
      | "run_correlation"
      | "retrieve_run"
      | "save_message"
      | "update_chat" = "identify_user";
    let userId: string | undefined;
    let body: PartialSaveBody | undefined;
    let correlationVerified = false;
    let messageSaveCompleted = false;
    // Set only by this route's own ownership check, immediately before it
    // throws, so a dependency's typed 403 at the same stage stays unlabelled.
    let chatLookupDenial: ChatLookupDenialResult | undefined;
    const startedAt = Date.now();
    // A platform timeout can bypass catch. Take two snapshots across the whole
    // request, using the same bounded identifiers as terminal diagnostics.
    const getDiagnosticContext = () => {
      const requestId = req.headers.get("x-vercel-id");
      return {
        stage,
        request_id:
          requestId &&
          requestId.length <= 128 &&
          /^(?:[a-z0-9-]{1,32}::)?[a-z0-9]{3,12}-\d{13}-[a-f0-9]{12,64}$/.test(
            requestId,
          )
            ? requestId
            : undefined,
        user_id:
          userId && /^user_[0-9A-HJKMNP-TV-Z]{26}$/.test(userId)
            ? userId
            : undefined,
        requested_chat_id:
          body &&
          /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(
            body.chatId,
          )
            ? body.chatId
            : undefined,
        trigger_run_id:
          correlationVerified &&
          body &&
          /^run_[a-z0-9]{20,32}$/.test(body.triggerRunId)
            ? body.triggerRunId
            : undefined,
        run_correlation_verified: correlationVerified,
        message_save_completed: messageSaveCompleted,
      };
    };
    const slowRequestTimers = [10_000, 20_000].map((delayMs) =>
      setTimeout(() => {
        const elapsedMs = Date.now() - startedAt;
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "agent_long_client_partial_save_slow",
            service: "chat-handler",
            route: "/api/agent/partial-save",
            timestamp: new Date().toISOString(),
            elapsed_ms: elapsedMs,
            warning_threshold_ms: delayMs,
            timer_lateness_ms: Math.max(0, elapsedMs - delayMs),
            outcome: "pending",
            ...getDiagnosticContext(),
          }),
        );
      }, delayMs),
    );
    try {
      userId = await getUserID(req);
      stage = "history_access";
      await assertUserCanAccessChatHistory(userId, {
        retryNetworkFailure: true,
        retryServiceUnavailable: true,
        signal: req.signal,
        attemptTimeoutMs: PARTIAL_SAVE_HISTORY_READ_ATTEMPT_TIMEOUT_MS,
      });
      stage = "rate_limit";
      await assertPartialSaveRateLimit(userId);

      stage = "parse_request";
      body = await parsePartialSaveBody(req);
      stage = "chat_lookup";
      const chat = await getChatStatusForBackend({ id: body.chatId });
      const ownerId = chat && chat.user_id;
      if (!chat || ownerId !== userId) {
        if (chat === null) chatLookupDenial = "missing";
        else if (chat && typeof ownerId === "string" && ownerId.length > 0)
          chatLookupDenial = "owner_mismatch";
        throw new ChatSDKError("forbidden:chat");
      }
      stage = "run_correlation";
      if (
        !verifyAgentRunCorrelationToken({
          token: body.runCorrelationToken,
          userId,
          chatId: body.chatId,
          runId: body.triggerRunId,
        })
      ) {
        throw new ChatSDKError("forbidden:chat");
      }

      correlationVerified = true;
      stage = "retrieve_run";
      // Missing or unavailable status is not proof that the worker crashed.
      // Keep the snapshot recoverable even when the status service is offline.
      let terminal = false;
      let statusDeadline: ReturnType<typeof setTimeout> | undefined;
      try {
        const run = await Promise.race([
          runs.retrieve(body.triggerRunId, {
            retry: { maxAttempts: 1 },
            ...SKIP_TRIGGER_RUN_DATA_DOWNLOAD_OPTIONS,
          }),
          new Promise<never>((_, reject) => {
            statusDeadline = setTimeout(
              () => reject(new Error("Run status deadline")),
              3_000,
            );
          }),
        ]);
        terminal = [
          "COMPLETED",
          "CANCELED",
          "FAILED",
          "CRASHED",
          "SYSTEM_FAILURE",
          "EXPIRED",
          "TIMED_OUT",
        ].includes(run.status);
      } catch {
        // The signed correlation already binds this snapshot to its owner/run.
      } finally {
        if (statusDeadline) clearTimeout(statusDeadline);
      }
      stage = "save_message";
      await saveMessage({
        chatId: body.chatId,
        userId,
        message: body.message,
        mode: "agent",
        generationStartedAt: body.generationStartedAt,
        generationTimeMs: body.generationTimeMs,
        finishReason: terminal ? CLIENT_SAVED_FINISH_REASON : undefined,
        triggerRunId: body.triggerRunId,
        clientSnapshot: true,
        wasAborted: terminal,
      });
      messageSaveCompleted = true;

      if (terminal && !chat.finish_reason) {
        stage = "update_chat";
        await updateChat({
          chatId: body.chatId,
          finishReason: CLIENT_SAVED_FINISH_REASON,
          defaultModelSlug: "agent",
          expectedActiveTriggerRunId: body.triggerRunId,
        });
      }

      console.info(
        JSON.stringify({
          level: "info",
          event: "agent_long_client_partial_saved",
          service: "chat-handler",
          timestamp: new Date().toISOString(),
          chat_id: body.chatId,
          user_id: userId,
          message_id: body.message.id,
          client_reason: body.clientReason,
          part_count: body.message.parts.length,
        }),
      );

      return NextResponse.json({ saved: true });
    } catch (error) {
      const databaseError =
        error instanceof ChatSDKError && error.surface === "database"
          ? error
          : undefined;
      if (error instanceof ChatSDKError && !databaseError) {
        if (
          error.type === "forbidden" &&
          error.surface === "chat" &&
          error.statusCode === 403 &&
          (stage === "history_access" ||
            stage === "chat_lookup" ||
            stage === "run_correlation")
        ) {
          const clientFinishOrigin =
            stage === "chat_lookup" && chatLookupDenial === "missing"
              ? readClientFinishOrigin(req)
              : undefined;
          reportPartialSaveDenial(
            stage,
            chatLookupDenial,
            clientFinishOrigin,
            clientFinishOrigin === "persisted_run_detached"
              ? readClientDetachedChatState(req)
              : undefined,
          );
        }
        return error.toResponse();
      }
      const causeCode =
        error instanceof Error && error.cause instanceof Error
          ? (error.cause as NodeJS.ErrnoException).code
          : undefined;
      const transportCode =
        causeCode &&
        [
          "ECONNRESET",
          "ECONNREFUSED",
          "ETIMEDOUT",
          "ENOTFOUND",
          "EAI_AGAIN",
          "UND_ERR_SOCKET",
          "UND_ERR_CONNECT_TIMEOUT",
          "UND_ERR_HEADERS_TIMEOUT",
        ].includes(causeCode)
          ? causeCode
          : undefined;
      // Error objects can carry private arguments. Emit only bounded reasons
      // and identifiers of known shapes; a client run is authoritative only
      // after its ownership and correlation checks have passed.
      console.error(
        JSON.stringify({
          level: "error",
          event: "agent_long_client_partial_save_failed",
          service: "chat-handler",
          route: "/api/agent/partial-save",
          timestamp: new Date().toISOString(),
          outcome: "error",
          status_code: databaseError?.statusCode ?? 500,
          reason: databaseError
            ? "database_error"
            : error instanceof TypeError && error.message === "fetch failed"
              ? "network_fetch_failed"
              : "unexpected_error",
          error_type: databaseError
            ? "ChatSDKError"
            : error instanceof TypeError
              ? "TypeError"
              : error instanceof Error
                ? "Error"
                : "NonError",
          transport_code: transportCode,
          ...getDiagnosticContext(),
        }),
      );
      if (databaseError) return databaseError.toResponse();
      return NextResponse.json(
        { saved: false, message: "Failed to save partial response" },
        { status: 500 },
      );
    } finally {
      for (const timer of slowRequestTimers) clearTimeout(timer);
    }
  };
