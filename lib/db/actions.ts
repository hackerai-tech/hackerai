import "server-only";
import type { DeferredAskEdit } from "@/lib/api/ask-regeneration";
import {
  getAgentHistoryBudget,
  type AgentContextPolicy,
} from "@/lib/ai/agent-context-budget";
import { extractPreviewFileIdsFromParts } from "@/lib/utils/file-preview-ids";
import {
  countIndependentAbliterationResponses,
  type AbliterationHistoryEntry,
  type AbliterationRoutingMarker,
} from "@/lib/experiments/abliteration-history";

import { api } from "@/convex/_generated/api";
import type { FunctionReturnType } from "convex/server";
import { isMissingConvexFunctionError } from "@/lib/utils/convex-errors";
import { ChatSDKError } from "../errors";
import { abortableDelay } from "@/lib/utils/abortable-delay";
import { isConvexWriteRateRejection } from "./convex-write-rate";
import { createServiceConvexClient } from "./service-client";
import { hasServiceQueryRecoveryScope } from "./service-query-recovery";
import {
  getConvexClient,
  getConvexUrl,
  isConvexOutcomeUnknownError,
  setConvexUrl,
  type ConvexCallScope,
} from "./convex-client";
import { UIMessage, UIMessagePart } from "ai";
import { extractFileIdsFromParts } from "@/lib/utils/file-token-utils";
import {
  extractAllFileIdsFromMessages,
  getFileTokensByIds,
  truncateMessagesWithFileTokens,
} from "@/lib/utils/file-token-utils";
import {
  countMessagesTokens,
  truncateMessagesToTokenLimit,
  utf8ByteLength,
} from "@/lib/token-utils";
import { fixIncompleteMessageParts } from "@/lib/chat/chat-processor";
import { compactMessageForStorage } from "@/lib/chat/compaction/prune-tool-outputs";
import { isUserWordsPart } from "@/lib/chat/compaction/storage-compaction";
import type {
  AgentToolApprovalPendingRequest,
  SubscriptionTier,
  NoteCategory,
  Todo,
} from "@/types";
import type {
  UpdateVulnerabilityReportInput,
  CreateVulnerabilityReportInput,
} from "@/lib/findings/validation";
import type { Id } from "@/convex/_generated/dataModel";
import type { UsageModelSelection } from "@/convex/lib/usageModelSelection";
import { v4 as uuidv4 } from "uuid";
import { buildTodoContext } from "@/lib/chat/todo-context";
import { AGENT_RESUME_PREAMBLE } from "@/lib/chat/summarization/prompts";
import {
  appendUserMessageContext,
  buildUserMessageContext,
} from "@/lib/chat/summarization/user-message-context";
import { buildRuntimeContext } from "@/lib/chat/summarization/runtime-context";
import { hasVisibleAssistantContent } from "@/lib/chat/abort-persistence";
import {
  noteStoppedRequests,
  type SavedHistoryMessage,
} from "@/lib/chat/stopped-request-note";
import {
  isRetainedTailProjection,
  projectMessagesToTokenBudget,
  projectRetainedTailFromMessages,
  type RetainedTailMetadata,
} from "@/lib/chat/summarization/retained-tail";
import { isAgentMode } from "@/lib/utils/mode-helpers";
import { hasRestageableLocalDesktopAttachments } from "@/lib/utils/local-attachment-messages";
import type { ChatMode } from "@/types/chat";
import { getMessagePersistenceDiagnostics } from "./message-persistence-diagnostics";
import { sanitizeForConvexValue } from "./convex-value-sanitizer";
import { stringifyRedactedError } from "@/lib/utils/error-redaction";
import { phLogger } from "@/lib/posthog/server";
import { stripOpenRouterReasoningMetadataFromParts } from "@/lib/chat/provider-metadata-sanitizer";
import type { UsageDeductionFailureReason } from "@/lib/rate-limit";
import type { ChatApiEndpoint } from "@/lib/api/agent-endpoints";
import type { PersistedAgentApprovalTargetGrant } from "@/lib/chat/agent-approval-grants";

const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY!;
const MAX_DATABASE_ERROR_MESSAGE_LENGTH = 500;
const MAX_DATABASE_ERROR_DATA_STRING_LENGTH = 500;
const MAX_DATABASE_ERROR_DATA_BYTES = 4 * 1024;
const MAX_DATABASE_ERROR_DATA_DEPTH = 3;
const MAX_DATABASE_ERROR_DATA_ARRAY_LENGTH = 20;
const LARGE_MESSAGE_SAVE_WARNING_BYTES = 850 * 1024;
const SAVE_MESSAGE_RETRY_DELAYS_MS =
  process.env.NODE_ENV === "test" ? [0, 0] : [250, 1000];
const SAVE_CHAT_RETRY_DELAYS_MS =
  process.env.NODE_ENV === "test" ? [0, 0] : [250, 1000];
const UPDATE_CHAT_RETRY_DELAYS_MS =
  process.env.NODE_ENV === "test" ? [0, 0] : [250, 1000];
const GET_CHAT_RETRY_DELAYS_MS =
  process.env.NODE_ENV === "test" ? [0, 0] : [250, 1000];
const GET_PROJECT_RETRY_DELAYS_MS =
  process.env.NODE_ENV === "test" ? [0] : [250];
const GET_MESSAGES_PAGE_RETRY_DELAYS_MS =
  process.env.NODE_ENV === "test" ? [0, 0] : [250, 1000];
const CHAT_DELETION_RETRY_DELAYS_MS =
  process.env.NODE_ENV === "test" ? [0, 0] : [250, 1000];
// Outlasts Convex's per-second write window, yet normally fits the canceled
// Agent settlement budget, which awaits this reporting write.
const USAGE_LOG_WRITE_RATE_RETRY_DELAY_MS = 1000;
const MAX_CHAT_DELETION_FENCE_BATCHES = 50;
const MAX_ACTIVE_AGENT_RESOURCES_TO_RETURN = 100;
const REDACTED_ERROR_DATA_VALUE = "[Redacted]";
type ActiveAgentResource = {
  chatId: string;
  triggerRunId?: string;
  approvalSessionId?: string;
};
type ChatDeletionFencePage = {
  fencedChats: number;
  isDone: boolean;
  continueCursor: string;
  resources: ActiveAgentResource[];
};
type SummaryReason =
  "token_threshold" | "provider_input_threshold" | "provider_pressure";

const sensitiveErrorDataKeys = new Set([
  "authorization",
  "body",
  "content",
  "cookie",
  "cookies",
  "file",
  "files",
  "headers",
  "messages",
  "output",
  "parts",
  "password",
  "prompt",
  "request",
  "requestbody",
  "response",
  "responsebody",
  "result",
  "text",
  "token",
]);

export { setConvexUrl };

const stringifyError = (error: unknown): string => {
  return stringifyRedactedError(error);
};

const getRawErrorData = (error: unknown): unknown => {
  if (!error || typeof error !== "object") return undefined;
  return (error as { data?: unknown }).data;
};

const getErrorData = (error: unknown): unknown =>
  sanitizeErrorData(getRawErrorData(error));

const getJsonByteLength = (value: unknown): number => {
  try {
    return Buffer.byteLength(JSON.stringify(value), "utf-8");
  } catch {
    return 0;
  }
};

const truncateErrorDataString = (value: string): string =>
  value.length > MAX_DATABASE_ERROR_DATA_STRING_LENGTH
    ? `${value.slice(0, MAX_DATABASE_ERROR_DATA_STRING_LENGTH)}...`
    : value;

const isSensitiveErrorDataKey = (key: string): boolean => {
  const normalized = key.replace(/[-_\s]/g, "").toLowerCase();
  return (
    sensitiveErrorDataKeys.has(normalized) ||
    /apikey|authorization|bearer|cookie|password|secret|servicekey/.test(
      normalized,
    )
  );
};

const summarizeErrorDataObject = (value: object) => ({
  truncated: true,
  keys: Object.keys(value).slice(0, MAX_DATABASE_ERROR_DATA_ARRAY_LENGTH),
});

const sanitizeErrorDataValue = (
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
): unknown => {
  if (value === null || value === undefined) return value;

  if (typeof value === "string") return truncateErrorDataString(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean") return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || typeof value === "symbol") {
    return String(value);
  }
  if (typeof value !== "object") return String(value);

  if (seen.has(value)) return "[Circular]";
  if (depth >= MAX_DATABASE_ERROR_DATA_DEPTH) {
    return summarizeErrorDataObject(value);
  }

  seen.add(value);

  if (Array.isArray(value)) {
    const sanitized = value
      .slice(0, MAX_DATABASE_ERROR_DATA_ARRAY_LENGTH)
      .map((item) => sanitizeErrorDataValue(item, depth + 1, seen));
    if (value.length > MAX_DATABASE_ERROR_DATA_ARRAY_LENGTH) {
      sanitized.push({
        truncated: true,
        remaining: value.length - MAX_DATABASE_ERROR_DATA_ARRAY_LENGTH,
      });
    }
    seen.delete(value);
    return sanitized;
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, childValue] of Object.entries(
    value as Record<string, unknown>,
  )) {
    sanitized[key] = isSensitiveErrorDataKey(key)
      ? REDACTED_ERROR_DATA_VALUE
      : sanitizeErrorDataValue(childValue, depth + 1, seen);
  }

  seen.delete(value);
  return sanitized;
};

const sanitizeErrorData = (data: unknown): unknown => {
  if (data === undefined) return undefined;
  const sanitized = sanitizeErrorDataValue(data, 0, new WeakSet<object>());
  const sizeBytes = getJsonByteLength(sanitized);
  if (sizeBytes <= MAX_DATABASE_ERROR_DATA_BYTES) return sanitized;

  if (sanitized && typeof sanitized === "object") {
    return {
      truncated: true,
      size_bytes: sizeBytes,
      keys: Object.keys(sanitized).slice(
        0,
        MAX_DATABASE_ERROR_DATA_ARRAY_LENGTH,
      ),
    };
  }

  return {
    truncated: true,
    size_bytes: sizeBytes,
  };
};

const truncateDiagnosticString = (value: string): string =>
  value.length > MAX_DATABASE_ERROR_MESSAGE_LENGTH
    ? `${value.slice(0, MAX_DATABASE_ERROR_MESSAGE_LENGTH)}...`
    : value;

type UpstreamHttpError = {
  statusCode: number;
  rayId?: string;
};

const getUpstreamHttpError = (
  message: string,
): UpstreamHttpError | undefined => {
  if (!/<(?:!DOCTYPE|html)\b/i.test(message)) return undefined;
  if (!/cloudflare|cf-error-details|haiusercontent\.com/i.test(message)) {
    return undefined;
  }

  const statusMatch =
    message.match(/<title>[^<|]+\|\s*(5\d{2}):/i) ??
    message.match(/<title>\s*(502)\s+Bad Gateway\s*<\/title>/i) ??
    message.match(/Error code\s+(5\d{2})/i);
  if (!statusMatch) return undefined;

  return {
    statusCode: Number(statusMatch[1]),
    rayId: message.match(
      /Cloudflare Ray ID:\s*(?:<[^>]+>)*\s*([a-z0-9]+)/i,
    )?.[1],
  };
};

const getDatabaseErrorDiagnostic = (error: unknown) => {
  const rawMessage = stringifyError(error);
  const upstreamHttpError = getUpstreamHttpError(rawMessage);
  if (!upstreamHttpError) {
    return {
      message: rawMessage,
      upstreamHttpError: undefined,
    };
  }

  return {
    message: `Convex upstream returned HTTP ${upstreamHttpError.statusCode}`,
    upstreamHttpError,
  };
};

const getConvexRequestIdFromMessage = (message: string): string | undefined => {
  const match = message.match(/\[Request ID:\s*([^\]\s]+)\]/i);
  return match?.[1];
};

// Retry receipts admit only Convex's opaque request-ID prefix; the rest of the
// message, or a marker echoed later in it, can carry application content.
const getRetryReceiptConvexRequestId = (
  errorMessage: string,
): string | undefined =>
  /^\[Request ID: ([a-f0-9]{16})\]/.exec(errorMessage.slice(0, 256))?.[1];

const getObjectString = (value: unknown, key: string): string | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const child = (value as Record<string, unknown>)[key];
  return typeof child === "string" ? child : undefined;
};

const getNestedObject = (
  value: unknown,
  key: string,
): Record<string, unknown> | undefined => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const child = (value as Record<string, unknown>)[key];
  return child && typeof child === "object" && !Array.isArray(child)
    ? (child as Record<string, unknown>)
    : undefined;
};

const getDatabasePrimaryErrorCode = (data: unknown): string | undefined =>
  getObjectString(data, "code");

const getDatabaseCauseErrorCode = (data: unknown): string | undefined =>
  getObjectString(getNestedObject(data, "causeData"), "code");

const getDatabaseErrorCode = (data: unknown): string | undefined =>
  getDatabasePrimaryErrorCode(data) ?? getDatabaseCauseErrorCode(data);

const hasDatabaseErrorCode = (data: unknown, code: string): boolean =>
  getDatabasePrimaryErrorCode(data) === code ||
  getDatabaseCauseErrorCode(data) === code;

const getDatabaseFailureStage = (data: unknown): string | undefined =>
  getObjectString(data, "failureStage");

const getRetryableDatabaseErrorReason = (
  error: unknown,
): string | undefined => {
  const rawErrorMessage = stringifyError(error);
  if (getUpstreamHttpError(rawErrorMessage)) {
    return "convex_upstream_http_5xx";
  }

  const dbErrorData = getErrorData(error);
  const dbErrorCode = getDatabaseErrorCode(dbErrorData);
  const dbCauseErrorCode = getDatabaseCauseErrorCode(dbErrorData);
  const errorText = [
    error instanceof Error ? error.name : undefined,
    rawErrorMessage,
    dbErrorCode,
    dbCauseErrorCode,
    getObjectString(dbErrorData, "causeName"),
    getObjectString(dbErrorData, "causeMessage"),
    getObjectString(dbErrorData, "message"),
  ]
    .filter(Boolean)
    .join(" ");

  if (/WorkerOverloaded/i.test(errorText)) return "worker_overloaded";
  if (/ExpiredInQueue|Too many concurrent requests/i.test(errorText)) {
    return "convex_queue_saturated";
  }
  if (
    /InternalServerError|Your request couldn't be completed\.? Try again later|Try again later/i.test(
      errorText,
    ) ||
    (!dbErrorCode && /\[Request ID:\s*[^\]]+\]\s+Server Error/i.test(errorText))
  ) {
    return "convex_server_error";
  }
  if (/failed to fetch|fetch failed/i.test(errorText)) {
    return "network_fetch_failed";
  }
  if (
    /ServiceUnavailable|temporarily unavailable|ECONNRESET|ETIMEDOUT/i.test(
      errorText,
    )
  ) {
    return "transient_service_unavailable";
  }
  // Whole number only: request IDs and document sizes can contain 429.
  if (/TooManyRequests|rate.?limit|\b429\b/i.test(errorText)) {
    return "convex_rate_limited";
  }
  return undefined;
};

// Response-body termination is safe to retry only for idempotent reads (chat
// lookup and history pages). Do not broaden mutation retries: the write may
// already have committed.
const getRetryableReadErrorReason = (error: unknown): string | undefined => {
  if (
    error instanceof TypeError &&
    error.message === "terminated" &&
    getErrorData(error) === undefined
  ) {
    return "network_response_terminated";
  }
  return getRetryableDatabaseErrorReason(error);
};

const CONVEX_WRITE_LIMIT = /Too many writes per second/i;

// Finish diagnostics can inspect the full redacted cause. Only the boolean
// escapes this check. Retry policy and metadata still use bounded error data.
function hasStructuredWriteLimit(data: unknown): boolean {
  try {
    if (!data || typeof data !== "object" || Array.isArray(data)) return false;
    for (const key of ["causeName", "causeMessage", "message"]) {
      const field = Object.getOwnPropertyDescriptor(data, key);
      if (
        field?.enumerable &&
        typeof field.value === "string" &&
        CONVEX_WRITE_LIMIT.test(stringifyError(field.value))
      )
        return true;
    }
  } catch {
    // An unreadable diagnostic must not replace the database failure.
  }
  return false;
}

const isConvexWriteRateLimitError = (
  message: string,
  dbErrorData: unknown,
): boolean => {
  const errorText = [
    message,
    getObjectString(dbErrorData, "causeName"),
    getObjectString(dbErrorData, "causeMessage"),
    getObjectString(dbErrorData, "message"),
  ]
    .filter(Boolean)
    .join(" ");
  return CONVEX_WRITE_LIMIT.test(errorText);
};

const getRetryableSaveMessageErrorReason = (
  error: unknown,
): string | undefined => {
  const retryReason = getRetryableDatabaseErrorReason(error);
  if (retryReason) return retryReason;

  const dbErrorData = getErrorData(error);
  if (isConvexWriteRateLimitError(stringifyError(error), dbErrorData)) {
    return "convex_write_rate_limited";
  }

  return undefined;
};

const getRetryableChatDeletionErrorReason = (
  error: unknown,
): string | undefined => {
  const retryReason = getRetryableDatabaseErrorReason(error);
  if (retryReason) return retryReason;

  if (/OptimisticConcurrencyControlFailure/i.test(stringifyError(error))) {
    return "optimistic_concurrency_conflict";
  }

  return undefined;
};

const getRetryableSaveChatErrorReason = (
  error: unknown,
): string | undefined => {
  const retryReason = getRetryableDatabaseErrorReason(error);
  if (retryReason) return retryReason;

  if (isConvexWriteRateLimitError(stringifyError(error), getErrorData(error))) {
    return "convex_write_rate_limited";
  }

  // Older deployed Convex functions can flatten transient failures to this
  // generic shape before richer error data reaches the Next.js worker.
  if (/\[Request ID:\s*[^\]]+\]\s+Server Error/i.test(stringifyError(error))) {
    return "convex_server_error";
  }

  return undefined;
};

const getRetryableReasonForDatabaseOperation = (
  operation: string,
  error: unknown,
): string | undefined => {
  if (
    operation === "messages.getMessagesPageForBackend" ||
    operation === "chats.getChatById" ||
    operation === "chats.getChatStatusForBackend"
  ) {
    return getRetryableReadErrorReason(error);
  }
  if (operation === "messages.saveMessage") {
    return getRetryableSaveMessageErrorReason(error);
  }
  if (operation === "chats.saveChat") {
    return getRetryableSaveChatErrorReason(error);
  }
  if (
    operation === "chats.deleteChatForBackend" ||
    operation === "chats.deleteAllChatsForBackend"
  ) {
    return getRetryableChatDeletionErrorReason(error);
  }
  return getRetryableDatabaseErrorReason(error);
};

const waitForRetryDelay = (delayMs: number) =>
  new Promise((resolve) => setTimeout(resolve, delayMs));

// A scoped caller's deadline also ends retry sleeps, so retries cannot stack
// past it. Callers without a deadline keep their existing unbounded delay.
const waitForScopedRetryDelay = (
  delayMs: number,
  scope: ConvexCallScope | undefined,
) =>
  scope?.signal
    ? abortableDelay(delayMs, scope.signal)
    : waitForRetryDelay(delayMs);

const runRetryableChatDeletion = async <T>({
  operation,
  metadata,
  mutation,
}: {
  operation: "chats.deleteChatForBackend" | "chats.deleteAllChatsForBackend";
  metadata: Record<string, unknown>;
  mutation: () => Promise<T>;
}): Promise<T> => {
  for (let attemptIndex = 0; ; attemptIndex++) {
    try {
      return await mutation();
    } catch (error) {
      const retryReason = getRetryableChatDeletionErrorReason(error);
      const retryDelayMs = CHAT_DELETION_RETRY_DELAYS_MS[attemptIndex];
      if (!retryReason || retryDelayMs === undefined) {
        throw error;
      }

      console.warn(
        JSON.stringify({
          level: "warn",
          event: "chat_deletion_retry_scheduled",
          service: "chat-handler",
          timestamp: new Date().toISOString(),
          db_operation: operation,
          retry_reason: retryReason,
          attempt: attemptIndex + 1,
          next_attempt: attemptIndex + 2,
          retry_delay_ms: retryDelayMs,
          ...metadata,
        }),
      );
      await waitForRetryDelay(retryDelayMs);
    }
  }
};

const ACCESS_DENIED_ERROR_CODE = "ACCESS_DENIED";
const CHAT_CANCELED_ERROR_CODE = "CHAT_CANCELED";
const CHAT_UNAUTHORIZED_ERROR_CODE = "CHAT_UNAUTHORIZED";
const MESSAGE_UNAUTHORIZED_ERROR_CODE = "MESSAGE_UNAUTHORIZED";
const MESSAGE_TOO_LARGE_ERROR_CODE = "MESSAGE_TOO_LARGE";

const isChatNotFoundMessageSaveError = (
  operation: string,
  dbErrorData: unknown,
): boolean =>
  operation === "messages.saveMessage" &&
  hasDatabaseErrorCode(dbErrorData, "CHAT_NOT_FOUND");

const isChatCanceledMessageSaveError = (
  operation: string,
  dbErrorData: unknown,
): boolean =>
  operation === "messages.saveMessage" &&
  hasDatabaseErrorCode(dbErrorData, CHAT_CANCELED_ERROR_CODE);

const isChatUnauthorizedError = (dbErrorData: unknown): boolean =>
  hasDatabaseErrorCode(dbErrorData, ACCESS_DENIED_ERROR_CODE) ||
  hasDatabaseErrorCode(dbErrorData, CHAT_UNAUTHORIZED_ERROR_CODE) ||
  hasDatabaseErrorCode(dbErrorData, MESSAGE_UNAUTHORIZED_ERROR_CODE);

const isMessageTooLargeError = (
  operation: string,
  dbErrorData: unknown,
): boolean =>
  operation === "messages.saveMessage" &&
  hasDatabaseErrorCode(dbErrorData, MESSAGE_TOO_LARGE_ERROR_CODE);

const logChatMessagePreparationFailure = (
  event: string,
  level: "warn" | "error",
  fields: Record<string, unknown>,
) => {
  const payload = {
    level,
    event,
    service: "chat-handler",
    timestamp: new Date().toISOString(),
    ...fields,
  };
  const line = JSON.stringify(payload);
  if (level === "warn") {
    console.warn(line);
  } else {
    console.error(event, line);
  }
};

type ChatFinishUpdateContext = {
  phase: "primary" | "provider_retry";
  // Observed before persistence. This does not describe the save result.
  outcome: "success" | "error" | "aborted";
};

function chatFinishLogFields(
  context: ChatFinishUpdateContext,
  attempts: number,
) {
  try {
    const { phase, outcome } = context;
    if (
      (phase === "primary" || phase === "provider_retry") &&
      (outcome === "success" || outcome === "error" || outcome === "aborted")
    ) {
      return {
        finish_phase: phase,
        finish_outcome: outcome,
        db_attempt_count: attempts,
      };
    }
  } catch {
    // Diagnostics must never replace the original failure.
  }
  return undefined;
}

const databaseError = (
  operation: string,
  error: unknown,
  metadata: Record<string, unknown> = {},
  deadline?: AbortSignal,
  logContext?:
    | { context: ChatFinishUpdateContext; attempts: number }
    | { userTextLoneSurrogate: boolean },
) => {
  const dbErrorName = error instanceof Error ? error.name : typeof error;
  const { message: redactedMessage, upstreamHttpError } =
    getDatabaseErrorDiagnostic(error);
  const dbErrorMessage = truncateDiagnosticString(redactedMessage);
  const rawErrorData = getRawErrorData(error);
  const dbErrorData = sanitizeErrorData(rawErrorData);
  const isChatNotFound = isChatNotFoundMessageSaveError(operation, dbErrorData);
  const isChatCanceled = isChatCanceledMessageSaveError(operation, dbErrorData);
  const isChatUnauthorized = isChatUnauthorizedError(dbErrorData);
  const isMessageTooLarge = isMessageTooLargeError(operation, dbErrorData);
  const retryReason = getRetryableReasonForDatabaseOperation(operation, error);
  // The RPC may have reached Convex; its committed outcome is unknown.
  const outcomeUnknown = isConvexOutcomeUnknownError(error);
  // The caller's own expired transport deadline is temporary unavailability,
  // not a bad request. Request aborts keep their existing classification.
  const deadlineExceeded =
    deadline?.aborted === true &&
    (error as { name?: unknown } | null)?.name === "TimeoutError";
  const logLevel =
    isChatNotFound || isChatCanceled || isChatUnauthorized || isMessageTooLarge
      ? "warn"
      : "error";
  const event = isChatNotFound
    ? "database_operation_skipped_chat_not_found"
    : isChatCanceled
      ? "message_save_rejected_chat_canceled"
      : isChatUnauthorized
        ? "chat_access_denied"
        : isMessageTooLarge
          ? "message_save_rejected_too_large"
          : "database_operation_failed";
  const errorCode = isChatNotFound
    ? "not_found:chat"
    : isChatCanceled
      ? "bad_request:chat"
      : isChatUnauthorized
        ? "forbidden:chat"
        : isMessageTooLarge
          ? "bad_request:api"
          : retryReason || deadlineExceeded
            ? "offline:database"
            : "bad_request:database";
  const errorMessage = isChatNotFound
    ? `Chat no longer exists while saving message: ${operation}: ${dbErrorMessage}`
    : isChatCanceled
      ? "This chat was stopped before your message could be saved. Please send it again."
      : isChatUnauthorized
        ? `Chat access denied while executing database operation: ${operation}: ${dbErrorMessage}`
        : isMessageTooLarge
          ? "Your message is too large to save. Please shorten it or attach the content as a file instead."
          : retryReason || deadlineExceeded
            ? `Database temporarily unavailable: ${operation}: ${dbErrorMessage}`
            : `Database operation failed: ${operation}: ${dbErrorMessage}`;
  const fileValidationReason = getObjectString(
    dbErrorData,
    "fileValidationReason",
  );
  const boundedFileValidationReason =
    fileValidationReason &&
    ["file_missing", "file_lookup_failed", "file_not_owned"].includes(
      fileValidationReason,
    )
      ? fileValidationReason
      : undefined;
  const diagnosticMetadata: Record<string, unknown> = {
    db_operation: operation,
    db_error_name: dbErrorName,
    db_error_message: dbErrorMessage,
    db_request_id: getConvexRequestIdFromMessage(dbErrorMessage),
    db_error_code: getDatabaseErrorCode(dbErrorData),
    db_cause_error_code: getDatabaseCauseErrorCode(dbErrorData),
    db_failure_stage: getDatabaseFailureStage(dbErrorData),
    db_file_validation_reason: boundedFileValidationReason,
    db_retry_reason: retryReason,
    ...(outcomeUnknown ? { db_outcome_unknown: true } : {}),
    db_error_kind: upstreamHttpError ? "convex_upstream_http_error" : undefined,
    db_upstream_status_code: upstreamHttpError?.statusCode,
    db_upstream_ray_id: upstreamHttpError?.rayId,
    ...metadata,
  };

  const logPayload = {
    level: logLevel,
    event,
    service: "chat-handler",
    timestamp: new Date().toISOString(),
    ...diagnosticMetadata,
    // Keep these diagnostics out of PostHog and the returned error metadata.
    ...(logContext &&
      "userTextLoneSurrogate" in logContext &&
      operation === "messages.saveMessage" &&
      event === "database_operation_failed" && {
        user_text_lone_surrogate_v1: logContext.userTextLoneSurrogate,
      }),
    ...(logContext &&
      "context" in logContext &&
      operation === "chats.updateChat" &&
      event === "database_operation_failed" &&
      (CONVEX_WRITE_LIMIT.test(redactedMessage) ||
        hasStructuredWriteLimit(rawErrorData)) &&
      chatFinishLogFields(logContext.context, logContext.attempts)),
  };

  const logLine = JSON.stringify(logPayload);
  if (logLevel === "warn") {
    console.warn(logLine);
  } else {
    console.error(event, logLine);
    phLogger.event(event, {
      ...diagnosticMetadata,
      service: "chat-handler",
      level: logLevel,
      userId:
        typeof diagnosticMetadata.user_id === "string"
          ? diagnosticMetadata.user_id
          : undefined,
    });
  }

  return new ChatSDKError(errorCode, errorMessage, diagnosticMetadata);
};

type MessagesPageForBackendResult = {
  page: SavedHistoryMessage[];
  abliterationHistory?: AbliterationHistoryEntry[];
  fileTokens?: Array<{ fileId: Id<"files">; tokenSize: number }>;
  isDone: boolean;
  continueCursor: string | null;
};

const isExtraStopAtMessageIdValidationError = (error: unknown): boolean => {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  return (
    message.includes("stopAtMessageId") &&
    /ArgumentValidationError|extra field/i.test(message)
  );
};

const getMessagesPageForBackendWithRetry = async ({
  chatId,
  userId,
  paginationOpts,
  stopAtMessageId,
  mode,
  regenerate,
  newMessagesCount,
  retryBudget,
}: {
  chatId: string;
  userId: string;
  paginationOpts: { numItems: number; cursor: string | null };
  stopAtMessageId?: string;
  mode?: ChatMode;
  regenerate: boolean;
  newMessagesCount: number;
  retryBudget: { used: number };
}): Promise<MessagesPageForBackendResult> => {
  let activeStopAtMessageId = stopAtMessageId;

  for (let attemptIndex = 0; ; attemptIndex++) {
    const queryArgs = {
      serviceKey,
      chatId,
      userId,
      paginationOpts,
      ...(activeStopAtMessageId
        ? { stopAtMessageId: activeStopAtMessageId }
        : {}),
    };
    try {
      return await getConvexClient().query(
        api.messages.getMessagesPageForBackend,
        queryArgs,
      );
    } catch (error) {
      if (
        activeStopAtMessageId &&
        isExtraStopAtMessageIdValidationError(error)
      ) {
        // Deploy-skew guard: if Trigger deploys ahead of Convex, retry without
        // the optional stopAtMessageId parameter rather than failing the turn.
        activeStopAtMessageId = undefined;
        continue;
      }
      const retryReason = getRetryableReadErrorReason(error);
      const retryDelayMs = GET_MESSAGES_PAGE_RETRY_DELAYS_MS[retryBudget.used];
      if (!retryReason || retryDelayMs === undefined) {
        throw error;
      }

      retryBudget.used++;
      console.warn(
        JSON.stringify({
          level: "warn",
          event: "chat_history_fetch_retry_scheduled",
          service: "chat-handler",
          timestamp: new Date().toISOString(),
          db_operation: "messages.getMessagesPageForBackend",
          retry_reason: retryReason,
          attempt: attemptIndex + 1,
          next_attempt: attemptIndex + 2,
          retry_delay_ms: retryDelayMs,
          history_retry_count: retryBudget.used,
          history_retry_limit: GET_MESSAGES_PAGE_RETRY_DELAYS_MS.length,
          chat_id: chatId,
          user_id: userId,
          mode,
          regenerate,
          new_messages_count: newMessagesCount,
          page_size: paginationOpts.numItems,
          cursor_present: paginationOpts.cursor !== null,
        }),
      );
      await waitForRetryDelay(retryDelayMs);
    }
  }
};

/** Whether one of the chat's latest messages has one of these IDs. */
export async function isRecentMessageSaved({
  chatId,
  userId,
  messageIds,
}: {
  chatId: string;
  userId: string;
  messageIds: string[];
}): Promise<boolean> {
  const { page } = await getMessagesPageForBackendWithRetry({
    chatId,
    userId,
    paginationOpts: { numItems: 5, cursor: null },
    regenerate: false,
    newMessagesCount: 0,
    retryBudget: { used: 0 },
  });
  return page.some((message) => messageIds.includes(message.id));
}

async function queryChatDocumentWithRetry<T>(
  operation: "chats.getChatById" | "chats.getChatStatusForBackend",
  queryRef:
    typeof api.chats.getChatById | typeof api.chats.getChatStatusForBackend,
  id: string,
  scope?: ConvexCallScope,
): Promise<T> {
  let lastRetryReason: string | undefined;
  const reportRetryResult = (
    outcome: "read_succeeded" | "retry_exhausted" | "non_retryable_error",
    attempts: number,
  ) => {
    if (!lastRetryReason) return;
    try {
      // A returned read is not proof of a successful caller journey. Record no
      // query result or error content, and keep diagnostics outside the contract.
      console.info(
        JSON.stringify({
          level: "info",
          event: "chat_fetch_retry_result",
          service: "chat-handler",
          timestamp: new Date().toISOString(),
          db_operation: operation,
          outcome,
          attempts,
          retry_reason: lastRetryReason,
          chat_id:
            typeof id === "string" &&
            /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)
              ? id
              : undefined,
        }),
      );
    } catch {
      // Optional logging must not replace the returned read or original error.
    }
  };
  try {
    const queryArgs = {
      serviceKey,
      id,
    };

    const client = scope?.client ?? getConvexClient();
    for (let attemptIndex = 0; ; attemptIndex++) {
      try {
        const chat = await client.query(queryRef, queryArgs);
        reportRetryResult("read_succeeded", attemptIndex + 1);
        return chat as T;
      } catch (error) {
        const retryReason = getRetryableReadErrorReason(error);
        const retryDelayMs = GET_CHAT_RETRY_DELAYS_MS[attemptIndex];
        // An installed request/run scope owns body-termination retries and
        // its shared budget; retry here only for reads outside such a scope.
        const scopeOwnsRetry =
          retryReason === "network_response_terminated" &&
          hasServiceQueryRecoveryScope();
        if (
          !retryReason ||
          retryDelayMs === undefined ||
          scopeOwnsRetry ||
          scope?.signal?.aborted
        ) {
          reportRetryResult(
            retryReason ? "retry_exhausted" : "non_retryable_error",
            attemptIndex + 1,
          );
          throw error;
        }

        lastRetryReason = retryReason;
        console.warn(
          JSON.stringify({
            level: "warn",
            event: "chat_fetch_retry_scheduled",
            service: "chat-handler",
            timestamp: new Date().toISOString(),
            db_operation: operation,
            retry_reason: retryReason,
            attempt: attemptIndex + 1,
            next_attempt: attemptIndex + 2,
            retry_delay_ms: retryDelayMs,
            chat_id: id,
          }),
        );
        await waitForScopedRetryDelay(retryDelayMs, scope);
      }
    }
  } catch (error) {
    throw databaseError(operation, error, { chat_id: id }, scope?.signal);
  }
}

export async function getChatById(
  { id }: { id: string },
  scope?: ConvexCallScope,
): Promise<FunctionReturnType<typeof api.chats.getChatById>> {
  return queryChatDocumentWithRetry(
    "chats.getChatById",
    api.chats.getChatById,
    id,
    scope,
  );
}

export async function getChatStatusForBackend(
  { id }: { id: string },
  scope?: ConvexCallScope,
): Promise<FunctionReturnType<typeof api.chats.getChatStatusForBackend>> {
  try {
    return await queryChatDocumentWithRetry(
      "chats.getChatStatusForBackend",
      api.chats.getChatStatusForBackend,
      id,
      scope,
    );
  } catch (error) {
    // Deploy-skew guard: if Trigger deploys ahead of Convex, fall back to
    // getChatById until chats:getChatStatusForBackend is live.
    if (
      isMissingConvexFunctionError(error) ||
      isMissingConvexFunctionError((error as { cause?: unknown })?.cause)
    ) {
      const fullChat = await getChatById({ id }, scope);
      if (!fullChat) return null;
      return {
        id: fullChat.id,
        user_id: fullChat.user_id,
        ...(fullChat.finish_reason !== undefined
          ? { finish_reason: fullChat.finish_reason }
          : {}),
        ...(fullChat.last_run_finished_at !== undefined
          ? { last_run_finished_at: fullChat.last_run_finished_at }
          : {}),
        ...(fullChat.active_stream_id !== undefined
          ? { active_stream_id: fullChat.active_stream_id }
          : {}),
        ...(fullChat.active_trigger_run_id !== undefined
          ? { active_trigger_run_id: fullChat.active_trigger_run_id }
          : {}),
        ...(fullChat.active_agent_approval_session_id !== undefined
          ? {
              active_agent_approval_session_id:
                fullChat.active_agent_approval_session_id,
            }
          : {}),
        ...(fullChat.active_agent_approval_pending !== undefined
          ? {
              active_agent_approval_pending:
                fullChat.active_agent_approval_pending,
            }
          : {}),
        ...(fullChat.active_agent_approval_request
          ? {
              active_agent_approval_request: {
                approvalId: fullChat.active_agent_approval_request.approvalId,
                toolCallId: fullChat.active_agent_approval_request.toolCallId,
                ...(fullChat.active_agent_approval_request.sourceRunId !==
                undefined
                  ? {
                      sourceRunId:
                        fullChat.active_agent_approval_request.sourceRunId,
                    }
                  : {}),
                ...(fullChat.active_agent_approval_request.sourceAgentId !==
                undefined
                  ? {
                      sourceAgentId:
                        fullChat.active_agent_approval_request.sourceAgentId,
                    }
                  : {}),
              },
            }
          : {}),
        ...(fullChat.active_agent_user_wait
          ? {
              active_agent_user_wait: {
                runId: fullChat.active_agent_user_wait.runId,
                toolCallId: fullChat.active_agent_user_wait.toolCallId,
                tokenId: fullChat.active_agent_user_wait.tokenId,
                status: fullChat.active_agent_user_wait.status,
              },
            }
          : {}),
        ...(fullChat.canceled_at !== undefined
          ? { canceled_at: fullChat.canceled_at }
          : {}),
        ...(fullChat.deletion_started_at !== undefined
          ? { deletion_started_at: fullChat.deletion_started_at }
          : {}),
        ...(fullChat.default_model_slug !== undefined
          ? { default_model_slug: fullChat.default_model_slug }
          : {}),
      };
    }
    throw error;
  }
}

export async function getCurrentAgentEntitlementContext({
  userId,
  organizationId,
}: {
  userId: string;
  organizationId?: string;
}) {
  try {
    return await getConvexClient().action(
      api.agentAutoReviewActions.getCurrentEntitlementContext,
      {
        serviceKey,
        userId,
        ...(organizationId ? { organizationId } : {}),
      },
    );
  } catch (error) {
    throw databaseError(
      "agentAutoReviewActions.getCurrentEntitlementContext",
      error,
      { user_id: userId, organization_id: organizationId },
    );
  }
}

export async function getProjectById({
  id,
  userId,
}: {
  id: string;
  userId: string;
}) {
  const queryArgs = { serviceKey, id, userId };
  try {
    for (let attemptIndex = 0; ; attemptIndex++) {
      try {
        return await getConvexClient().query(
          api.projects.getProjectForBackend,
          queryArgs,
        );
      } catch (error) {
        // Retry only the transport failure observed on this read. Structured
        // guards and server errors remain authoritative on the first attempt.
        const retryReason =
          error instanceof TypeError && getErrorData(error) === undefined
            ? getRetryableDatabaseErrorReason(error)
            : undefined;
        const retryDelayMs = GET_PROJECT_RETRY_DELAYS_MS[attemptIndex];
        if (
          retryReason !== "network_fetch_failed" ||
          retryDelayMs === undefined
        ) {
          throw error;
        }

        try {
          console.warn(
            JSON.stringify({
              level: "warn",
              event: "project_fetch_retry_scheduled",
              service: "chat-handler",
              timestamp: new Date().toISOString(),
              db_operation: "projects.getProjectForBackend",
              retry_reason: retryReason,
              attempt: attemptIndex + 1,
              next_attempt: attemptIndex + 2,
              retry_delay_ms: retryDelayMs,
              project_id: id,
              user_id: userId,
            }),
          );
        } catch {
          // Diagnostics must not prevent the bounded read recovery.
        }
        await waitForRetryDelay(retryDelayMs);
      }
    }
  } catch (error) {
    throw databaseError("projects.getProjectForBackend", error, {
      project_id: id,
      user_id: userId,
    });
  }
}

export async function deleteChatForBackend({
  chatId,
  userId,
  expectedTriggerRunId,
  expectedApprovalSessionId,
}: {
  chatId: string;
  userId: string;
  expectedTriggerRunId: string | null;
  expectedApprovalSessionId: string | null;
}) {
  const mutationArgs = {
    serviceKey,
    chatId,
    userId,
    expectedTriggerRunId,
    expectedApprovalSessionId,
  };

  try {
    return await runRetryableChatDeletion({
      operation: "chats.deleteChatForBackend",
      metadata: { chat_id: chatId, user_id: userId },
      mutation: () =>
        getConvexClient().mutation(
          api.chats.deleteChatForBackend,
          mutationArgs,
        ),
    });
  } catch (error) {
    throw databaseError("chats.deleteChatForBackend", error, {
      chat_id: chatId,
      user_id: userId,
    });
  }
}

/** Must match convex/messages.ts regenerate chain functions. */
const REGENERATE_CHAIN_MISMATCH_CODE = "REGENERATE_CHAIN_MISMATCH";

const regenerateChainError = (error: unknown) =>
  hasDatabaseErrorCode(getErrorData(error), REGENERATE_CHAIN_MISMATCH_CODE)
    ? new ChatSDKError(
        "bad_request:chat",
        "This conversation changed before the answer could be replaced. Reload and try again.",
        { regenerate_chain_mismatch: true },
      )
    : undefined;

export async function commitFreeAskEdit({
  chatId,
  userId,
  requestStartedAt,
  edit,
  todos,
}: {
  chatId: string;
  userId: string;
  requestStartedAt: number;
  edit: DeferredAskEdit;
  todos?: Todo[];
}) {
  try {
    return await getConvexClient().mutation(
      api.messages.editFreeAskForBackend,
      {
        ...edit,
        requestStartedAt,
        serviceKey,
        chatId,
        userId,
        todos,
      },
    );
  } catch (error) {
    throw (
      regenerateChainError(error) ??
      databaseError("messages.editFreeAskForBackend", error, {
        chat_id: chatId,
        user_id: userId,
      })
    );
  }
}

/**
 * Deferred free Ask regeneration, before the provider starts: confirms the
 * owned trailing chain is exactly the one the client is replacing. Read-only;
 * the saved answer stays in place. A changed chain is a definitive refusal
 * the client recovers from by restoring its snapshot.
 */
export async function validateFreeAskRegenerateChain({
  chatId,
  userId,
  expectedAssistantIds,
}: {
  chatId: string;
  userId: string;
  expectedAssistantIds: string[];
}): Promise<void> {
  const operation = "messages.validateRegenerateChainForBackend";
  try {
    await getConvexClient().query(
      api.messages.validateRegenerateChainForBackend,
      { serviceKey, chatId, userId, expectedAssistantIds },
    );
  } catch (error) {
    throw (
      regenerateChainError(error) ??
      databaseError(operation, error, { chat_id: chatId, user_id: userId })
    );
  }
}

/**
 * Deferred free Ask regeneration, after the replacement reply was durably
 * saved: deletes only the verified old chain. Convex refuses (preserving
 * everything) unless the replacement is the newest saved answer followed by
 * exactly the expected old chain.
 */
export async function commitFreeAskRegenerateChain({
  chatId,
  userId,
  expectedAssistantIds,
  replacementAssistantId,
  supersededAssistantId,
  todos,
}: {
  chatId: string;
  userId: string;
  expectedAssistantIds: string[];
  replacementAssistantId: string;
  /**
   * Server-generated ID of this request's own primary attempt, passed only
   * when a provider retry produced the replacement. Never client input.
   */
  supersededAssistantId?: string;
  /** The run's final merged todos. */
  todos?: Todo[];
}): Promise<void> {
  const operation = "messages.deleteRegenerateChainForBackend";
  try {
    await getConvexClient().mutation(
      api.messages.deleteRegenerateChainForBackend,
      {
        serviceKey,
        chatId,
        userId,
        expectedAssistantIds,
        replacementAssistantId,
        ...(supersededAssistantId !== undefined && { supersededAssistantId }),
        // Let Convex invalidate or fall back only when a summary overlaps the
        // replaced chain, preserving valid pre-cutoff summaries.
        ...(todos !== undefined && { todos }),
      },
    );
  } catch (error) {
    throw (
      regenerateChainError(error) ??
      databaseError(operation, error, { chat_id: chatId, user_id: userId })
    );
  }
}

export async function getActiveTriggerRunsForUser({
  userId,
}: {
  userId: string;
}) {
  try {
    return await getConvexClient().query(
      api.chats.getActiveTriggerRunsForUser,
      {
        serviceKey,
        userId,
      },
    );
  } catch (error) {
    throw databaseError("chats.getActiveTriggerRunsForUser", error, {
      user_id: userId,
    });
  }
}

export async function fenceAndGetActiveAgentResourcesForUser({
  userId,
}: {
  userId: string;
}) {
  try {
    const resourcesByChatId = new Map<string, ActiveAgentResource>();
    let cursor: string | null = null;

    for (let batch = 0; batch < MAX_CHAT_DELETION_FENCE_BATCHES; batch++) {
      const result: ChatDeletionFencePage = await getConvexClient().mutation(
        api.chats.fenceChatsForDeletion,
        {
          serviceKey,
          userId,
          cursor,
        },
      );

      for (const resource of result.resources) {
        resourcesByChatId.set(resource.chatId, resource);
      }

      if (result.isDone) {
        const activeSubagents = await getConvexClient().query(
          api.subagents.listActiveForUserBackend,
          {
            serviceKey,
            userId,
            limit: MAX_ACTIVE_AGENT_RESOURCES_TO_RETURN,
          },
        );
        const resources = [
          ...resourcesByChatId.values(),
          ...activeSubagents.runs.flatMap(
            (child: { chat_id: string; trigger_run_id?: string }) =>
              child.trigger_run_id
                ? [
                    {
                      chatId: child.chat_id,
                      triggerRunId: child.trigger_run_id,
                    },
                  ]
                : [],
          ),
        ];
        return {
          resources: resources.slice(0, MAX_ACTIVE_AGENT_RESOURCES_TO_RETURN),
          hasMore:
            activeSubagents.hasMore ||
            resources.length > MAX_ACTIVE_AGENT_RESOURCES_TO_RETURN,
        };
      }

      cursor = result.continueCursor;
    }

    throw new Error(
      "Chat deletion fencing is taking longer than expected. Please retry deletion.",
    );
  } catch (error) {
    throw databaseError("chats.fenceAndGetActiveAgentResourcesForUser", error, {
      user_id: userId,
    });
  }
}

export async function deleteAllChatsForBackend({ userId }: { userId: string }) {
  try {
    await runRetryableChatDeletion({
      operation: "chats.deleteAllChatsForBackend",
      metadata: { user_id: userId },
      mutation: () =>
        getConvexClient().mutation(api.chats.deleteAllChatsForBackend, {
          serviceKey,
          userId,
        }),
    });
  } catch (error) {
    throw databaseError("chats.deleteAllChatsForBackend", error, {
      user_id: userId,
    });
  }
}

export async function saveChat(
  {
    id,
    userId,
    title,
    projectId,
    sandboxType,
  }: {
    id: string;
    userId: string;
    title: string;
    projectId?: string;
    sandboxType?: string;
  },
  scope?: ConvexCallScope,
) {
  const mutationArgs = {
    serviceKey,
    id,
    userId,
    title,
    ...(projectId ? { projectId } : {}),
    ...(sandboxType ? { sandboxType } : {}),
  };

  try {
    const client = scope?.client ?? getConvexClient();
    for (let attemptIndex = 0; ; attemptIndex++) {
      try {
        return await client.mutation(api.chats.saveChat, mutationArgs);
      } catch (error) {
        const retryReason = getRetryableSaveChatErrorReason(error);
        const retryDelayMs = SAVE_CHAT_RETRY_DELAYS_MS[attemptIndex];
        if (
          !retryReason ||
          retryDelayMs === undefined ||
          scope?.signal?.aborted
        ) {
          throw error;
        }

        console.warn(
          JSON.stringify({
            level: "warn",
            event: "chat_save_retry_scheduled",
            service: "chat-handler",
            timestamp: new Date().toISOString(),
            db_operation: "chats.saveChat",
            retry_reason: retryReason,
            attempt: attemptIndex + 1,
            next_attempt: attemptIndex + 2,
            retry_delay_ms: retryDelayMs,
            chat_id: id,
            user_id: userId,
            title_length: title.length,
          }),
        );
        await waitForScopedRetryDelay(retryDelayMs, scope);
      }
    }
  } catch (error) {
    throw databaseError(
      "chats.saveChat",
      error,
      {
        chat_id: id,
        user_id: userId,
        title_length: title.length,
      },
      scope?.signal,
    );
  }
}
export async function saveMessage({
  chatId,
  userId,
  message,
  extraFileIds,
  model,
  mode,
  generationStartedAt,
  generationTimeMs,
  finishReason,
  triggerRunId,
  expectedActiveTriggerRunId,
  clientSnapshot,
  signal,
  usage,
  updateOnly,
  isHidden,
  wasAborted,
  wasPreemptiveTimeout,
  userInitiatedAbort,
  abliterationRouting,
  onPersistedParts,
}: {
  chatId: string;
  userId: string;
  message: {
    id: string;
    role: "user" | "assistant" | "system";
    parts: UIMessagePart<any, any>[];
  };
  extraFileIds?: Array<Id<"files">>;
  model?: string;
  mode?: ChatMode;
  generationStartedAt?: number;
  generationTimeMs?: number;
  finishReason?: string;
  triggerRunId?: string;
  expectedActiveTriggerRunId?: string;
  clientSnapshot?: boolean;
  signal?: AbortSignal;
  usage?: Record<string, unknown>;
  updateOnly?: boolean;
  isHidden?: boolean;
  wasAborted?: boolean;
  wasPreemptiveTimeout?: boolean;
  userInitiatedAbort?: boolean;
  abliterationRouting?: AbliterationRoutingMarker;
  /** Optional observer called with the exact storage-compacted parts after save succeeds. */
  onPersistedParts?: (parts: UIMessagePart<any, any>[]) => void;
}) {
  let userTextLoneSurrogate: boolean | undefined;
  let fixedParts = message.parts;
  let partsForSave = message.parts;
  let cachedDiagnosticsParts: UIMessagePart<any, any>[] | undefined;
  let cachedPersistenceDiagnostics:
    ReturnType<typeof getMessagePersistenceDiagnostics> | undefined;
  const getPersistenceDiagnostics = () => {
    if (
      !cachedPersistenceDiagnostics ||
      cachedDiagnosticsParts !== partsForSave
    ) {
      cachedDiagnosticsParts = partsForSave;
      cachedPersistenceDiagnostics =
        getMessagePersistenceDiagnostics(partsForSave);
    }
    return cachedPersistenceDiagnostics;
  };

  try {
    // Fix incomplete tool invocations for assistant messages (from interrupted streams)
    fixedParts =
      message.role === "assistant"
        ? fixIncompleteMessageParts(message.parts, {
            userInitiatedAbort,
            logContext: {
              service: "chat-handler",
              source: "save_message",
              chatId,
              userId,
              messageId: message.id,
              mode,
              finishReason,
              updateOnly,
            },
          })
        : message.parts;
    fixedParts =
      message.role === "assistant"
        ? stripOpenRouterReasoningMetadataFromParts(fixedParts)
        : fixedParts;
    const convexSafeParts = sanitizeForConvexValue(fixedParts) as UIMessagePart<
      any,
      any
    >[];
    const previewFileIds = extractPreviewFileIdsFromParts(convexSafeParts);
    const storageSafeMessage =
      message.role === "assistant"
        ? compactMessageForStorage({ ...message, parts: convexSafeParts })
        : null;
    const storageSafeParts =
      storageSafeMessage?.message.parts ?? convexSafeParts;
    if (storageSafeMessage?.compacted) {
      console.info("[db] compacted assistant message before save", {
        chatId,
        messageId: message.id,
        beforeSizeBytes: storageSafeMessage.beforeSizeBytes,
        afterSizeBytes: storageSafeMessage.afterSizeBytes,
        prunedCount: storageSafeMessage.prunedCount,
        strippedUiOnlyFields: storageSafeMessage.strippedUiOnlyFields,
      });
    }

    const reusedConvexSafeParts = storageSafeParts === convexSafeParts;
    partsForSave = reusedConvexSafeParts
      ? storageSafeParts
      : (sanitizeForConvexValue(storageSafeParts) as UIMessagePart<any, any>[]);
    if (message.role === "assistant") {
      const shouldCheckLargeMessageWarning =
        !reusedConvexSafeParts ||
        storageSafeMessage === null ||
        storageSafeMessage.afterSizeBytes > LARGE_MESSAGE_SAVE_WARNING_BYTES;
      if (shouldCheckLargeMessageWarning) {
        const persistenceDiagnostics = getPersistenceDiagnostics();
        if (
          persistenceDiagnostics.parts_size_bytes >
          LARGE_MESSAGE_SAVE_WARNING_BYTES
        ) {
          console.warn(
            JSON.stringify({
              level: "warn",
              event: "large_message_save_attempt",
              service: "chat-handler",
              timestamp: new Date().toISOString(),
              chat_id: chatId,
              user_id: userId,
              message_id: message.id,
              mode,
              model,
              finish_reason: finishReason,
              ...persistenceDiagnostics,
            }),
          );
        }
      }
    }

    // Extract file IDs from file parts
    const fileIds = extractFileIdsFromParts(partsForSave);
    const mergedFileIds = [
      ...fileIds,
      ...((extraFileIds || []).filter(Boolean) as string[]),
    ];
    const usageForSave = sanitizeForConvexValue(
      message.role === "assistant" && abliterationRouting
        ? { ...usage, abliterationRouting }
        : usage,
    ) as Record<string, unknown> | undefined;

    const mutationArgs = {
      serviceKey,
      id: message.id,
      chatId,
      userId,
      role: message.role,
      parts: partsForSave,
      fileIds: mergedFileIds.length > 0 ? (mergedFileIds as any) : undefined,
      previewFileIds: previewFileIds.length > 0 ? previewFileIds : undefined,
      model,
      mode,
      generationStartedAt,
      generationTimeMs,
      finishReason,
      triggerRunId,
      expectedActiveTriggerRunId,
      ...(clientSnapshot ? { clientSnapshot: true } : {}),
      usage: usageForSave,
      updateOnly,
      isHidden,
    };

    // Browser snapshots are independent HTTP requests. Keep their writes out of
    // the singleton's SDK queue so an unrelated pending mutation cannot hold a
    // partial save past its request deadline. Signal-specific clients also keep
    // their fetch options separate. Retries still share this invocation's client.
    const client =
      signal || clientSnapshot
        ? createServiceConvexClient(getConvexUrl(), { signal })
        : getConvexClient();
    for (let attemptIndex = 0; ; attemptIndex++) {
      signal?.throwIfAborted();
      try {
        const result = await client.mutation(
          api.messages.saveMessage,
          mutationArgs,
        );
        if (attemptIndex > 0) {
          try {
            // An RPC acknowledgement can also be a fenced/no-op result; it is
            // not proof that this invocation changed durable message contents.
            console.info(
              JSON.stringify({
                level: "info",
                event: "message_save_retry_acknowledged",
                service: "chat-handler",
                timestamp: new Date().toISOString(),
                db_operation: "messages.saveMessage",
                attempts: attemptIndex + 1,
                acknowledgement:
                  result === null
                    ? "acknowledged"
                    : result === "stale_run"
                      ? "stale_run"
                      : "unrecognized_ack",
                chat_id: chatId,
                user_id: userId,
                message_id: message.id,
              }),
            );
          } catch {
            // Diagnostics must never retry or fail an acknowledged mutation.
          }
        }
        if (result !== "stale_run" && onPersistedParts) {
          try {
            onPersistedParts(partsForSave);
          } catch {
            // Optional persistence observer must never fail a saved message.
          }
        }
        return result;
      } catch (error) {
        signal?.throwIfAborted();
        const retryReason = getRetryableSaveMessageErrorReason(error);
        const retryDelayMs = SAVE_MESSAGE_RETRY_DELAYS_MS[attemptIndex];
        if (!retryReason || retryDelayMs === undefined) {
          // Convex can hide invalid arguments behind a generic server error.
          // Inspect only the final failed payload and never change its text.
          if (
            retryReason === "convex_server_error" &&
            mutationArgs.role === "user" &&
            partsForSave.length === 1
          ) {
            try {
              const part = partsForSave[0];
              if (part?.type === "text" && typeof part.text === "string") {
                userTextLoneSurrogate = !part.text.isWellFormed();
              }
            } catch {
              // Preserve the database failure if the diagnostic is unavailable.
            }
          }
          throw error;
        }

        console.warn(
          JSON.stringify({
            level: "warn",
            event: "message_save_retry_scheduled",
            service: "chat-handler",
            timestamp: new Date().toISOString(),
            db_operation: "messages.saveMessage",
            retry_reason: retryReason,
            attempt: attemptIndex + 1,
            next_attempt: attemptIndex + 2,
            retry_delay_ms: retryDelayMs,
            db_request_id: getRetryReceiptConvexRequestId(
              stringifyError(error),
            ),
            chat_id: chatId,
            user_id: userId,
            message_id: message.id,
            message_role: message.role,
            mode,
            model,
            finish_reason: finishReason,
            update_only: updateOnly === true,
            hidden: isHidden === true,
            ...getPersistenceDiagnostics(),
          }),
        );
        if (signal) await abortableDelay(retryDelayMs, signal);
        else await waitForRetryDelay(retryDelayMs);
      }
    }
  } catch (error) {
    throw databaseError(
      "messages.saveMessage",
      error,
      {
        chat_id: chatId,
        user_id: userId,
        message_id: message.id,
        message_role: message.role,
        mode,
        model,
        finish_reason: finishReason,
        update_only: updateOnly === true,
        hidden: isHidden === true,
        was_aborted: wasAborted,
        was_preemptive_timeout: wasPreemptiveTimeout,
        extra_file_count: extraFileIds?.length ?? 0,
        usage_keys: usage ? Object.keys(usage).sort() : undefined,
        ...getPersistenceDiagnostics(),
      },
      signal,
      userTextLoneSurrogate === undefined
        ? undefined
        : { userTextLoneSurrogate },
    );
  }
}

export type InitialChatPersistenceStep =
  "save_chat" | "reset_stream" | "save_user_message";

/**
 * A scope keeps these writes on the caller's bounded client, in order and
 * outside the process singleton's SDK mutation queue. Ask keeps the default.
 */
export async function handleInitialChatAndUserMessage(
  {
    chatId,
    userId,
    messages,
    regenerate,
    chat,
    isHidden,
    projectId,
    sandboxType,
    onPersistenceStep,
  }: {
    chatId: string;
    userId: string;
    messages: { id: string; parts: UIMessagePart<any, any>[] }[];
    regenerate?: boolean;
    chat: any; // Chat data from getMessagesByChatId
    isHidden?: boolean;
    projectId?: string;
    sandboxType?: string;
    onPersistenceStep?: (step: InitialChatPersistenceStep) => void;
  },
  // The message save derives its isolated client from this deadline.
  scope?: ConvexCallScope & { signal: AbortSignal },
) {
  const reportPersistenceStep = (step: InitialChatPersistenceStep) => {
    try {
      onPersistenceStep?.(step);
    } catch {
      // Diagnostics must not interrupt or retry persistence.
    }
  };
  if (!chat) {
    // Save new chat and get the document _id
    let title = "New Chat";

    if (messages.length > 0) {
      const lastMessage = messages[messages.length - 1];
      if (
        lastMessage?.parts &&
        Array.isArray(lastMessage.parts) &&
        lastMessage.parts.length > 0
      ) {
        const firstPart = lastMessage.parts[0];
        if (firstPart?.type === "text" && firstPart.text) {
          title = firstPart.text;
        }
      }
    }

    // Keep the title cap without splitting a surrogate pair Convex cannot store.
    title = (title ?? "New Chat")
      .substring(0, 100)
      .replace(/[\uD800-\uDBFF]$/, "");

    reportPersistenceStep("save_chat");
    await saveChat(
      {
        id: chatId,
        userId,
        title,
        projectId,
        sandboxType,
      },
      scope,
    );
  } else {
    // Check if user owns the chat
    if (chat.user_id !== userId) {
      throw new ChatSDKError(
        "forbidden:chat",
        "You don't have permission to access this chat",
      );
    }
  }

  // Regeneration skips the user-message write that clears cancellation. Reset
  // it after ownership validation, before tools or cancellation polling start.
  if (regenerate && chat) {
    reportPersistenceStep("reset_stream");
    await prepareForNewStream({ chatId }, scope);
  }

  // Only save user message if this is not a regeneration
  if (!regenerate && Array.isArray(messages) && messages.length > 0) {
    reportPersistenceStep("save_user_message");
    await saveMessage({
      chatId,
      userId,
      message: {
        id: messages[messages.length - 1].id,
        role: "user",
        parts: messages[messages.length - 1].parts,
      },
      isHidden,
      // A signal also gives this save its own isolated client and bounded retries.
      ...(scope ? { signal: scope.signal } : {}),
    });
  }
}

export async function updateChat(
  {
    chatId,
    title,
    finishReason,
    todos,
    defaultModelSlug,
    sandboxType,
    selectedModel,
    expectedActiveTriggerRunId,
  }: {
    chatId: string;
    title?: string;
    finishReason?: string;
    todos?: Array<{
      id: string;
      content: string;
      status: "pending" | "in_progress" | "completed" | "cancelled";
      sourceMessageId?: string;
    }>;
    defaultModelSlug?: "ask" | "agent";
    sandboxType?: string;
    selectedModel?: string;
    expectedActiveTriggerRunId?: string;
  },
  // Never sent to Convex; only labels a terminal write-limit failure.
  finishContext?: ChatFinishUpdateContext,
) {
  const mutationArgs = {
    serviceKey,
    chatId,
    title,
    finishReason,
    todos,
    defaultModelSlug,
    sandboxType,
    selectedModel,
    ...(expectedActiveTriggerRunId !== undefined
      ? { expectedActiveTriggerRunId }
      : {}),
  };

  for (let attemptIndex = 0; ; attemptIndex++) {
    try {
      return await getConvexClient().mutation(
        api.chats.updateChat,
        mutationArgs,
      );
    } catch (error) {
      const retryReason = getRetryableDatabaseErrorReason(error);
      const retryDelayMs = UPDATE_CHAT_RETRY_DELAYS_MS[attemptIndex];
      if (!retryReason || retryDelayMs === undefined) {
        throw databaseError(
          "chats.updateChat",
          error,
          { chat_id: chatId },
          undefined,
          finishContext
            ? { context: finishContext, attempts: attemptIndex + 1 }
            : undefined,
        );
      }

      console.warn(
        JSON.stringify({
          level: "warn",
          event: "chat_update_retry_scheduled",
          service: "chat-handler",
          environment:
            process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
          timestamp: new Date().toISOString(),
          db_operation: "chats.updateChat",
          retry_reason: retryReason,
          attempt: attemptIndex + 1,
          next_attempt: attemptIndex + 2,
          retry_delay_ms: retryDelayMs,
          chat_id: chatId,
        }),
      );
      await waitForRetryDelay(retryDelayMs);
    }
  }
}

export async function updateChatTitle({
  chatId,
  title,
}: {
  chatId: string;
  title: string;
}) {
  const mutationArgs = {
    serviceKey,
    chatId,
    title,
  };

  for (let attemptIndex = 0; ; attemptIndex++) {
    try {
      return await getConvexClient().mutation(
        api.chats.updateChatTitle,
        mutationArgs,
      );
    } catch (error) {
      const retryReason = getRetryableDatabaseErrorReason(error);
      const retryDelayMs = UPDATE_CHAT_RETRY_DELAYS_MS[attemptIndex];
      if (!retryReason || retryDelayMs === undefined) {
        throw databaseError("chats.updateChatTitle", error, {
          chat_id: chatId,
          title_length: title.length,
        });
      }

      console.warn(
        JSON.stringify({
          level: "warn",
          event: "chat_title_update_retry_scheduled",
          service: "chat-handler",
          environment:
            process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
          timestamp: new Date().toISOString(),
          db_operation: "chats.updateChatTitle",
          retry_reason: retryReason,
          attempt: attemptIndex + 1,
          next_attempt: attemptIndex + 2,
          retry_delay_ms: retryDelayMs,
          chat_id: chatId,
          title_length: title.length,
        }),
      );
      await waitForRetryDelay(retryDelayMs);
    }
  }
}

const truncateMessagesToTokenLimitCached = (
  messages: UIMessage[],
  fileTokens: Record<Id<"files">, number>,
  maxTokens: number,
  messagePartsTokenCache: WeakMap<UIMessage["parts"], number>,
  skipFileTokens: boolean,
  onEmptyProjection?: (diagnostics: {
    budgetTokens: number;
    newestMessageTokens: number;
  }) => void,
): UIMessage[] => {
  if (messages.length === 0) return messages;

  const result: UIMessage[] = [];
  let totalTokens = 0;

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    // In Ask mode, a transient file-token lookup failure leaves fileId absent
    // from fileTokens until a later page retries it; only cache once every
    // referenced file token is resolved (or when file tokens are skipped).
    const canCache =
      skipFileTokens ||
      extractFileIdsFromParts(message.parts).every((id) => id in fileTokens);
    let messageTokens = canCache
      ? messagePartsTokenCache.get(message.parts)
      : undefined;
    if (messageTokens === undefined) {
      messageTokens = countMessagesTokens([message], fileTokens);
      if (canCache) {
        messagePartsTokenCache.set(message.parts, messageTokens);
      }
    }

    if (totalTokens + messageTokens > maxTokens) {
      if (result.length === 0 && onEmptyProjection) {
        try {
          // Reuse this traversal's cost; diagnostics must not tokenize again.
          onEmptyProjection({
            budgetTokens: maxTokens,
            newestMessageTokens: messageTokens,
          });
        } catch {
          // Optional diagnostics cannot change which messages fit the budget.
        }
      }
      break;
    }

    totalTokens += messageTokens;
    result.unshift(message);
  }

  return result;
};

// Adaptive paginated backfill: keep page 1 at 24 messages for typical
// chats, then ramp subsequent pages (64, 96) within bounded message,
// page, byte, and token caps so long short-message histories load intact.
const HISTORY_BACKFILL_PAGE_SIZES = [24, 64, 96] as const;
const MAX_PAGES = 8;
const MAX_HISTORY_MESSAGES = 400;
const MAX_HISTORY_BYTES = 16 * 1024 * 1024;

/**
 * Rehydrate persisted history within the request's context budget. Paginated
 * regeneration excludes new client messages. Empty paginated
 * projections can retain a bounded Agent tail without changing stored records.
 */
export async function getMessagesByChatId({
  chatId,
  userId,
  newMessages,
  deferredAskEdit,
  regenerate,
  subscription,
  mode,
  useClientMessagesForRegenerate,
  includeUnprojectedSavedMessages = false,
  agentModelContextEnabled = false,
  agentContextPolicy = agentModelContextEnabled ? "expanded" : "baseline",
}: {
  chatId: string;
  userId: string;
  subscription: SubscriptionTier;
  newMessages: UIMessage[];
  deferredAskEdit?: DeferredAskEdit;
  regenerate?: boolean;
  mode?: import("@/types").ChatMode;
  useClientMessagesForRegenerate?: boolean;
  /** Opt in to the bounded saved rows before client merge and projection. */
  includeUnprojectedSavedMessages?: boolean;
  /** Shorthand for the `expanded` policy, retained for existing callers. */
  agentModelContextEnabled?: boolean;
  /** The run's resolved context policy; takes precedence over the shorthand. */
  agentContextPolicy?: AgentContextPolicy;
}) {
  let chat = undefined;
  let isNewChat = true;
  let existingMessages: UIMessage[] = [];
  let historyTruncated = false;
  const abliterationHistory: AbliterationHistoryEntry[] = [];

  // Retry payloads can include client history for local attachment restaging.
  // Keep stored records authoritative and append only the unseen client tail;
  // older client rows must not be reintroduced after paginated/truncated history.
  const appendNewClientMessages = (history: UIMessage[]): UIMessage[] => {
    const seen = new Set(history.map((message) => message.id));
    let lastStoredIndex = -1;
    newMessages.forEach((message, index) => {
      if (seen.has(message.id)) lastStoredIndex = index;
    });
    const newTail = newMessages.slice(lastStoredIndex + 1).filter((message) => {
      if (seen.has(message.id)) return false;
      seen.add(message.id);
      return true;
    });
    return [...history, ...newTail];
  };

  {
    // Check if chat exists first to avoid unnecessary Convex query
    chat = await getChatById({ id: chatId });
    isNewChat = !chat;

    const shouldMergeClientMessagesForRegenerate =
      !!regenerate &&
      !!useClientMessagesForRegenerate &&
      Array.isArray(newMessages) &&
      newMessages.length > 0 &&
      hasRestageableLocalDesktopAttachments(newMessages);

    // Persisted local desktop attachments are saved without source paths.
    // Keep Convex history authoritative and merge only the restageable client
    // user message(s) by ID so regenerate does not require uploading full
    // conversation history.
    const mergeRestageableClientMessages = (
      history: UIMessage[],
    ): UIMessage[] => {
      if (!shouldMergeClientMessagesForRegenerate) return history;
      const restageableById = new Map<string, UIMessage>();
      for (const message of newMessages) {
        if (
          message.role === "user" &&
          hasRestageableLocalDesktopAttachments([message])
        ) {
          restageableById.set(message.id, message);
        }
      }
      if (restageableById.size === 0) return history;
      if (history.length === 0) return newMessages;
      return history.map((stored) =>
        stored.role === "user"
          ? (restageableById.get(stored.id) ?? stored)
          : stored,
      );
    };

    // Only fetch existing messages if chat exists
    if (!isNewChat) {
      try {
        // Fetch latest summary when present (including regenerate, where valid
        // pre-cutoff summaries are preserved unless they overlap the replaced turn).
        const latestSummary = chat?.latest_summary_id
          ? await getLatestSummary({ chatId })
          : null;

        const prepareChronologicalCandidate = (
          savedMessagesDesc: UIMessage[],
        ): {
          candidate: UIMessage[];
          strippedTrailingAssistantIds: Set<string>;
        } => {
          const existingChrono = [...savedMessagesDesc].reverse();
          const strippedTrailingAssistantIds = new Set<string>();
          // The answer being replaced must not consume the regeneration budget
          // or hide the saved user turn when its deletion has not propagated.
          if (regenerate) {
            while (existingChrono.at(-1)?.role === "assistant") {
              const popped = existingChrono.pop();
              if (popped) strippedTrailingAssistantIds.add(popped.id);
            }
          }
          // Budget and moderate the revision without writing it. Only use file
          // parts that survived the owned-file filter on the saved question.
          const last = existingChrono.at(-1);
          if (
            deferredAskEdit &&
            last?.role === "user" &&
            last.id === deferredAskEdit.messageId
          ) {
            const { newContent, fileIds } = deferredAskEdit;
            existingChrono[existingChrono.length - 1] = {
              ...last,
              parts: [
                ...(newContent.trim()
                  ? [{ type: "text" as const, text: newContent }]
                  : []),
                ...last.parts.filter(
                  (part) =>
                    part.type === "file" &&
                    "fileId" in part &&
                    typeof part.fileId === "string" &&
                    fileIds.includes(part.fileId),
                ),
              ],
            };
          }
          return {
            candidate: regenerate
              ? mergeRestageableClientMessages(existingChrono)
              : appendNewClientMessages(existingChrono),
            strippedTrailingAssistantIds,
          };
        };

        type HistoryWindowResult = {
          fetchedDesc: UIMessage[];
          truncatedFromLoop: UIMessage[] | null;
          fileTokensFromLoop: Record<Id<"files">, number>;
          pagesFetched: number;
          emptyProjectionDiagnostics:
            Record<string, number | string> | undefined;
          historyTruncated: boolean;
          abliterationHistory: AbliterationHistoryEntry[];
          strippedTrailingAssistantIds: Set<string>;
          lastCandidate: UIMessage[];
          preSummarizationDroppedMessages: UIMessage[];
          reachedEndOfChat: boolean;
        };

        const fetchHistoryWindow = async (
          activeSummary: typeof latestSummary,
        ): Promise<HistoryWindowResult> => {
          // One budget for the complete history read, not a fresh budget per page.
          const retryBudget = { used: 0 };
          const messagePartsTokenCache = new WeakMap<
            UIMessage["parts"],
            number
          >();
          let cursor: string | null = null;
          let pagesFetched = 0;
          let totalFetchedBytes = 0;
          let savedDesc: SavedHistoryMessage[] = [];
          let fetchedDesc: UIMessage[] = [];
          let truncatedFromLoop: UIMessage[] | null = null;
          const fileTokensFromLoop: Record<Id<"files">, number> = {};
          let emptyProjectionDiagnostics:
            Record<string, number | string> | undefined;
          let loopHistoryTruncated = false;
          const loopAbliterationHistory: AbliterationHistoryEntry[] = [];
          let strippedTrailingAssistantIds = new Set<string>();
          let lastCandidate: UIMessage[] = [];
          let preSummarizationDroppedMessages: UIMessage[] = [];
          let reachedEndOfChat = false;
          const skipFileTokens = mode === "agent";

          while (pagesFetched < MAX_PAGES) {
            const remainingMessages = MAX_HISTORY_MESSAGES - savedDesc.length;
            if (remainingMessages <= 0) break;
            const desiredPageSize =
              HISTORY_BACKFILL_PAGE_SIZES[
                Math.min(pagesFetched, HISTORY_BACKFILL_PAGE_SIZES.length - 1)
              ];
            // Request up to remainingMessages + 1 so an exact cap-length chat
            // observes EOF (isDone=true) while any older row proves truncation.
            const numItems = Math.min(desiredPageSize, remainingMessages + 1);
            const pageResult: {
              page: SavedHistoryMessage[];
              abliterationHistory?: AbliterationHistoryEntry[];
              fileTokens?: Array<{
                fileId: Id<"files">;
                tokenSize: number;
              }>;
              isDone: boolean;
              continueCursor: string | null;
            } = await getMessagesPageForBackendWithRetry({
              chatId,
              userId,
              paginationOpts: { numItems, cursor },
              stopAtMessageId: activeSummary?.summary_up_to_message_id,
              mode,
              regenerate: !!regenerate,
              newMessagesCount: newMessages.length,
              retryBudget,
            });
            const {
              page,
              fileTokens: pageFileTokens = [],
              isDone,
              continueCursor: nextCursor,
            } = pageResult;

            const hitMessageCap = page.length > remainingMessages;
            const pageForSaved = hitMessageCap
              ? page.slice(0, remainingMessages)
              : page;
            totalFetchedBytes += utf8ByteLength(JSON.stringify(pageForSaved));

            // Keep provenance outside model messages and token/summary projection.
            // Regeneration may replace an answer, so it never inherits history.
            if (!regenerate)
              loopAbliterationHistory.push(
                ...(pageResult.abliterationHistory ?? []),
              );
            savedDesc = savedDesc.concat(pageForSaved);
            const savedChrono = [...savedDesc].reverse();
            fetchedDesc = noteStoppedRequests(
              savedChrono,
              !regenerate &&
                appendNewClientMessages(savedChrono).length >
                  savedChrono.length,
            ).reverse();
            pagesFetched++;

            if (!skipFileTokens) {
              for (const { fileId, tokenSize } of pageFileTokens) {
                fileTokensFromLoop[fileId] = tokenSize;
              }
            }

            const prepared = prepareChronologicalCandidate(fetchedDesc);
            const candidate = prepared.candidate;
            strippedTrailingAssistantIds =
              prepared.strippedTrailingAssistantIds;
            lastCandidate = candidate;

            // Incrementally fetch file tokens only for new file IDs not yet cached
            if (!skipFileTokens) {
              const allFileIds = extractAllFileIdsFromMessages(candidate);
              const uncachedIds = allFileIds.filter(
                (id) => !(id in fileTokensFromLoop),
              );
              if (uncachedIds.length > 0) {
                const newTokens = await getFileTokensByIds(uncachedIds, userId);
                Object.assign(fileTokensFromLoop, newTokens);
              }
            }

            const maxTokens = getAgentHistoryBudget(
              subscription,
              mode,
              agentContextPolicy,
            );
            let truncatedMessages = truncateMessagesToTokenLimitCached(
              candidate,
              fileTokensFromLoop,
              maxTokens,
              messagePartsTokenCache,
              skipFileTokens,
              ({ budgetTokens, newestMessageTokens }) => {
                const newest = candidate[candidate.length - 1];
                const counts = { text: 0, tool: 0, file: 0, other: 0 };
                // Stored parts are untyped; only fixed categories reach logs.
                for (const part of newest.parts) {
                  if (part.type === "text") counts.text++;
                  else if (part.type === "file") counts.file++;
                  else if (
                    part.type === "dynamic-tool" ||
                    (typeof part.type === "string" &&
                      part.type.startsWith("tool-"))
                  )
                    counts.tool++;
                  else counts.other++;
                }
                const role = newest.role;
                emptyProjectionDiagnostics = {
                  projection_budget_tokens: budgetTokens,
                  projection_blocked_message_tokens: newestMessageTokens,
                  projection_blocked_message_role:
                    role === "user" || role === "assistant" || role === "system"
                      ? role
                      : "other",
                  projection_blocked_message_part_count: newest.parts.length,
                  projection_blocked_text_part_count: counts.text,
                  projection_blocked_tool_part_count: counts.tool,
                  projection_blocked_file_part_count: counts.file,
                  projection_blocked_other_part_count: counts.other,
                };
              },
            );

            let hitBudget = truncatedMessages.length < candidate.length;
            let usedBoundedTailRecovery = false;
            if (
              truncatedMessages.length === 0 &&
              mode === "agent" &&
              !regenerate &&
              !activeSummary &&
              candidate.at(-1)?.role === "assistant"
            ) {
              const userContext = buildUserMessageContext(candidate);
              if (userContext) {
                const notice: UIMessage = {
                  id: uuidv4(),
                  role: "user",
                  parts: [
                    {
                      type: "text",
                      text:
                        "<context_summary>\nOnly a bounded tail of saved history is included. Earlier instructions and operation outcomes may be missing. Retrieve the original conversation or saved transcript before resolving missing scope or permissions, or repeating an operation whose outcome is not retained.\n</context_summary>" +
                        userContext +
                        buildRuntimeContext(candidate) +
                        buildTodoContext(chat?.todos ?? []),
                    },
                  ],
                };
                const noticeTokens = countMessagesTokens([notice]);
                // Repair before counting: interrupted-tool error parts can be
                // larger than their stored incomplete representation.
                const projectable = candidate.map((message) =>
                  message.role === "assistant"
                    ? {
                        ...message,
                        parts: fixIncompleteMessageParts(message.parts),
                      }
                    : message,
                );
                const tail = projectMessagesToTokenBudget(projectable, {
                  budgetTokens: maxTokens - noticeTokens,
                  fileTokens: fileTokensFromLoop,
                  preserveStepStarts: true,
                });
                if (hasVisibleAssistantContent(tail)) {
                  truncatedMessages = [notice, ...tail];
                  usedBoundedTailRecovery = true;
                  try {
                    console.info(
                      JSON.stringify({
                        level: "info",
                        event: "chat_history_projection_bounded_tail",
                        service: "chat-handler",
                        timestamp: new Date().toISOString(),
                        chat_id: chatId,
                        user_id: userId,
                        mode,
                        pages_fetched: pagesFetched,
                        projected_messages_count: truncatedMessages.length,
                        projection_notice_tokens: noticeTokens,
                        ...emptyProjectionDiagnostics,
                      }),
                    );
                  } catch {
                    // Optional diagnostics cannot discard usable context.
                  }
                }
              } else {
                // An assistant-only page cannot establish user scope. Keep
                // backfilling within the existing page cap before giving up.
                hitBudget = false;
              }
            }
            const reachedMessageCap =
              hitMessageCap || savedDesc.length >= MAX_HISTORY_MESSAGES;
            const hitByteCap = totalFetchedBytes >= MAX_HISTORY_BYTES;
            const reachedLimit =
              isDone ||
              reachedMessageCap ||
              hitByteCap ||
              pagesFetched >= MAX_PAGES;

            if (hitBudget || reachedLimit) {
              if (hitBudget || hitMessageCap || !isDone)
                loopHistoryTruncated = true;
              if (
                hitBudget &&
                !usedBoundedTailRecovery &&
                truncatedMessages.length > 0 &&
                candidate.length > truncatedMessages.length
              ) {
                preSummarizationDroppedMessages = candidate.slice(
                  0,
                  candidate.length - truncatedMessages.length,
                );
              }
              reachedEndOfChat = isDone && !hitMessageCap;
              truncatedFromLoop = truncatedMessages;
              break;
            }

            cursor = nextCursor || null;
            if (!cursor) {
              // No more pages
              if (!isDone) loopHistoryTruncated = true;
              reachedEndOfChat = isDone;
              truncatedFromLoop = truncatedMessages;
              break;
            }
          }

          return {
            fetchedDesc,
            truncatedFromLoop,
            fileTokensFromLoop,
            pagesFetched,
            emptyProjectionDiagnostics,
            historyTruncated: loopHistoryTruncated,
            abliterationHistory: loopAbliterationHistory,
            strippedTrailingAssistantIds,
            lastCandidate,
            preSummarizationDroppedMessages,
            reachedEndOfChat,
          };
        };

        const summaryTouchesReplacedTurn = (
          summary: NonNullable<typeof latestSummary>,
          window: HistoryWindowResult,
        ): boolean => {
          const summaryUpToId = summary.summary_up_to_message_id;
          const retainedStartId = summary.retained_tail?.start_message_id;
          if (
            deferredAskEdit &&
            (summaryUpToId === deferredAskEdit.messageId ||
              retainedStartId === deferredAskEdit.messageId)
          ) {
            return true;
          }
          if (!regenerate) return false;
          if (
            window.strippedTrailingAssistantIds.has(summaryUpToId) ||
            (retainedStartId != null &&
              window.strippedTrailingAssistantIds.has(retainedStartId))
          ) {
            return true;
          }
          const savedChrono = [...window.fetchedDesc].reverse();
          if (
            window.reachedEndOfChat &&
            !savedChrono.some((m) => m.id === summaryUpToId)
          ) {
            return true;
          }
          if (window.lastCandidate.length === 0) {
            return true;
          }
          return false;
        };

        let activeSummary = latestSummary;
        let historyWindow = await fetchHistoryWindow(activeSummary);
        if (
          activeSummary &&
          summaryTouchesReplacedTurn(activeSummary, historyWindow)
        ) {
          activeSummary = null;
          historyWindow = await fetchHistoryWindow(null);
        }

        const buildSummaryProjection = (
          summary: NonNullable<typeof latestSummary>,
          window: HistoryWindowResult,
        ) => {
          const summaryUpToId = summary.summary_up_to_message_id;
          const availableChrono = prepareChronologicalCandidate(
            window.fetchedDesc,
          ).candidate;

          // Create summary message, prepending resume preamble for agent modes
          const summaryPrefix =
            mode && isAgentMode(mode) ? AGENT_RESUME_PREAMBLE : "";
          let summaryBodyText = summary.summary_text;
          const buildSummaryUiMessage = (text: string): UIMessage => ({
            id: uuidv4(),
            role: "user",
            parts: [
              {
                type: "text",
                text: `${summaryPrefix}<context_summary>\n${text}\n</context_summary>${buildTodoContext(chat?.todos ?? [])}`,
              },
            ],
          });
          let summaryMessage = buildSummaryUiMessage(summaryBodyText);
          // Refresh any `<preserved_user_message>` quotes against the edited
          // or regenerated history so obsolete text from an edited question
          // cannot survive as an authoritative quote beside the edited turn.
          if (
            (regenerate || deferredAskEdit) &&
            summaryBodyText.includes("<preserved_user_message>")
          ) {
            const refreshedQuotes = buildUserMessageContext([
              summaryMessage,
              ...availableChrono,
            ]);
            summaryBodyText = appendUserMessageContext(
              summaryBodyText,
              refreshedQuotes,
            );
            summaryMessage = buildSummaryUiMessage(summaryBodyText);
          }

          // Re-truncate real messages to leave room for the summary message
          const maxTokens = getAgentHistoryBudget(
            subscription,
            mode,
            agentContextPolicy,
          );
          const summaryTokens = countMessagesTokens(
            [summaryMessage],
            window.fileTokensFromLoop,
          );
          const budgetForMessages = maxTokens - summaryTokens;
          const retainedTail = summary.retained_tail as
            RetainedTailMetadata | undefined;
          let truncatedAfterCutoff: UIMessage[] = [];
          let droppedAfterCutoff: UIMessage[] = [];

          if (budgetForMessages > 0 && retainedTail) {
            truncatedAfterCutoff = projectRetainedTailFromMessages(
              availableChrono,
              retainedTail,
              {
                budgetTokens: budgetForMessages,
                fileTokens: window.fileTokensFromLoop,
                preserveStepStarts: true,
              },
            );

            let projectedSource: UIMessage[] = [];
            if (truncatedAfterCutoff.length > 0) {
              const startIndex = availableChrono.findIndex(
                (m) => m.id === retainedTail.start_message_id,
              );
              if (startIndex >= 0) {
                const firstMessage = availableChrono[startIndex];
                const startPartIndex = Math.max(
                  0,
                  Math.min(
                    retainedTail.start_part_index,
                    firstMessage.parts.length,
                  ),
                );
                projectedSource = [
                  {
                    ...firstMessage,
                    parts: firstMessage.parts.slice(startPartIndex),
                  },
                  ...availableChrono.slice(startIndex + 1),
                ].filter((m) => m.parts.length > 0);
              }
            } else {
              const cutoffIndex = availableChrono.findIndex(
                (m) => m.id === summaryUpToId,
              );
              const messagesAfterCutoff =
                cutoffIndex >= 0
                  ? availableChrono.slice(cutoffIndex + 1)
                  : availableChrono;
              projectedSource = messagesAfterCutoff;
              truncatedAfterCutoff = projectMessagesToTokenBudget(
                messagesAfterCutoff,
                {
                  budgetTokens: budgetForMessages,
                  fileTokens: window.fileTokensFromLoop,
                  preserveStepStarts: true,
                },
              );
            }

            if (truncatedAfterCutoff.length > 0 && projectedSource.length > 0) {
              const firstKeptId = truncatedAfterCutoff[0].id;
              const firstKeptIdx = projectedSource.findIndex(
                (m) => m.id === firstKeptId,
              );
              if (firstKeptIdx > 0) {
                droppedAfterCutoff = projectedSource.slice(0, firstKeptIdx);
              }
              const fullFirstKept =
                firstKeptIdx >= 0 ? projectedSource[firstKeptIdx] : undefined;
              const firstKeptShortened =
                fullFirstKept !== undefined &&
                (isRetainedTailProjection(truncatedAfterCutoff[0]) ||
                  fullFirstKept.parts.length >
                    truncatedAfterCutoff[0].parts.length);
              if (firstKeptShortened) {
                // Include the full source copy of a partially projected or
                // text-shortened head message so startup compaction sees it.
                droppedAfterCutoff = [...droppedAfterCutoff, fullFirstKept];
              }
            }
          } else if (budgetForMessages > 0) {
            // Legacy summaries only have a whole-message cutoff.
            const cutoffIndex = availableChrono.findIndex(
              (m) => m.id === summaryUpToId,
            );
            const messagesAfterCutoff =
              cutoffIndex >= 0
                ? availableChrono.slice(cutoffIndex + 1)
                : availableChrono;
            truncatedAfterCutoff = truncateMessagesToTokenLimit(
              messagesAfterCutoff,
              window.fileTokensFromLoop,
              budgetForMessages,
            );
            if (
              truncatedAfterCutoff.length > 0 &&
              messagesAfterCutoff.length > truncatedAfterCutoff.length
            ) {
              droppedAfterCutoff = messagesAfterCutoff.slice(
                0,
                messagesAfterCutoff.length - truncatedAfterCutoff.length,
              );
            }
          }

          return {
            summaryMessage,
            truncatedAfterCutoff,
            droppedAfterCutoff,
          };
        };

        let summaryProjection =
          activeSummary && historyWindow.truncatedFromLoop
            ? buildSummaryProjection(activeSummary, historyWindow)
            : null;
        const latestSavedUserId = [...historyWindow.lastCandidate]
          .reverse()
          .find((m) => m.role === "user")?.id;
        if (
          summaryProjection &&
          regenerate &&
          ((latestSavedUserId &&
            !summaryProjection.truncatedAfterCutoff.some(
              (m) => m.id === latestSavedUserId,
            )) ||
            (shouldMergeClientMessagesForRegenerate &&
              !summaryProjection.truncatedAfterCutoff.some(
                (m) => m.role === "user",
              )))
        ) {
          // During regeneration, never drop the latest saved user question (or
          // its restageable local attachments) behind a summary cutoff or budget.
          activeSummary = null;
          summaryProjection = null;
          historyWindow = await fetchHistoryWindow(null);
        }

        const {
          fetchedDesc,
          fileTokensFromLoop,
          pagesFetched,
          emptyProjectionDiagnostics,
        } = historyWindow;
        let truncatedFromLoop = historyWindow.truncatedFromLoop;
        historyTruncated = historyWindow.historyTruncated;
        abliterationHistory.push(...historyWindow.abliterationHistory);

        const projectedMessageCountBeforeRegenerate =
          truncatedFromLoop?.length ?? 0;
        // In regenerate mode the conversation must end with a user message.
        // The client should have deleted the last assistant message before
        // calling regenerate, but if that hasn't propagated yet we must
        // strip it here so all return paths below (summary early-return,
        // no-summary early-return, and the fallthrough) stay consistent.
        if (regenerate && truncatedFromLoop) {
          while (
            truncatedFromLoop.length > 0 &&
            truncatedFromLoop[truncatedFromLoop.length - 1].role === "assistant"
          ) {
            truncatedFromLoop = truncatedFromLoop.slice(0, -1);
          }
        }

        // If loop didn't run or didn't set, fall back to whatever we accumulated
        if (!fetchedDesc.length && !truncatedFromLoop) {
          existingMessages = [];
        } else if (!truncatedFromLoop) {
          // Use all fetched messages chronologically as existing
          existingMessages = mergeRestageableClientMessages(
            [...fetchedDesc].reverse(),
          );
        } else {
          const savedHistory = includeUnprojectedSavedMessages
            ? { unprojectedSavedMessages: [...fetchedDesc].reverse() }
            : {};
          if (activeSummary && summaryProjection) {
            const truncatedWithSummary: UIMessage[] = [
              summaryProjection.summaryMessage,
              ...summaryProjection.truncatedAfterCutoff,
            ];

            return {
              truncatedMessages: truncatedWithSummary,
              historyTruncated: true,
              ...(summaryProjection.droppedAfterCutoff.length > 0
                ? {
                    preSummarizationDroppedMessages:
                      summaryProjection.droppedAfterCutoff,
                  }
                : {}),
              ...savedHistory,
              chat,
              isNewChat,
              fileTokens: fileTokensFromLoop,
              independentAbliterationResponses:
                countIndependentAbliterationResponses(abliterationHistory),
            };
          }

          if (truncatedFromLoop.length === 0) {
            try {
              // This early return bypasses the fallback empty-prompt diagnostics.
              // Counts distinguish an empty source from projection/regen loss
              // without exporting message contents or changing the return.
              logChatMessagePreparationFailure(
                "chat_history_projection_empty",
                "warn",
                {
                  chat_id: chatId,
                  user_id: userId,
                  mode,
                  regenerate: !!regenerate,
                  fetched_messages_count: fetchedDesc.length,
                  new_messages_count: newMessages.length,
                  projected_messages_before_regenerate_count:
                    projectedMessageCountBeforeRegenerate,
                  projected_messages_count: 0,
                  pages_fetched: pagesFetched,
                  ...emptyProjectionDiagnostics,
                  projection_reason:
                    projectedMessageCountBeforeRegenerate > 0 ||
                    (regenerate &&
                      fetchedDesc.length > 0 &&
                      fetchedDesc.every(
                        (message) => message.role === "assistant",
                      ))
                      ? "regenerate_removed_all"
                      : fetchedDesc.length === 0 &&
                          (regenerate || newMessages.length === 0)
                        ? "no_candidate_messages"
                        : "token_projection_empty",
                },
              );
            } catch {
              // Optional diagnostics must not change history/fallback behavior.
            }
          }

          // No summary injection (ask mode or no summary), return as normal
          return {
            truncatedMessages: truncatedFromLoop,
            historyTruncated,
            ...(historyWindow.preSummarizationDroppedMessages.length > 0
              ? {
                  preSummarizationDroppedMessages:
                    historyWindow.preSummarizationDroppedMessages,
                }
              : {}),
            ...savedHistory,
            chat,
            isNewChat,
            fileTokens: fileTokensFromLoop,
            independentAbliterationResponses:
              countIndependentAbliterationResponses(abliterationHistory),
          };
        }
      } catch (error) {
        // Saved history could not be read; callers must treat scope as incomplete.
        historyTruncated = true;
        logChatMessagePreparationFailure("chat_history_fetch_failed", "warn", {
          chat_id: chatId,
          user_id: userId,
          mode,
          regenerate: !!regenerate,
          new_messages_count: newMessages.length,
          error_name: error instanceof Error ? error.name : typeof error,
          error_message: truncateDiagnosticString(stringifyError(error)),
          db_retry_reason: getRetryableReadErrorReason(error),
          db_error_data: getErrorData(error),
        });

        if (
          newMessages.length === 0 ||
          shouldMergeClientMessagesForRegenerate
        ) {
          throw databaseError("messages.getMessagesPageForBackend", error, {
            chat_id: chatId,
            user_id: userId,
            mode,
            regenerate: !!regenerate,
            new_messages_count: newMessages.length,
          });
        }
      }
    }
  }

  // Handle message merging based on regeneration flag
  let allMessages: UIMessage[];

  if (regenerate) {
    // Don't append new messages — use existing history up to the last user message
    allMessages = existingMessages;
    // Defensively strip trailing assistant messages.
    // The client should have deleted the last assistant message before
    // calling regenerate, but if that hasn't propagated yet we must
    // ensure the conversation ends with a user message.
    while (
      allMessages.length > 0 &&
      allMessages[allMessages.length - 1].role === "assistant"
    ) {
      allMessages = allMessages.slice(0, -1);
    }
  } else {
    // For normal chat, merge existing messages with the new user message
    allMessages = appendNewClientMessages(existingMessages);
  }

  const truncateResult = await truncateMessagesWithFileTokens(
    allMessages,
    subscription,
    mode === "agent", // Skip file tokens for agent mode (files go to sandbox)
    mode,
    userId,
    agentContextPolicy,
  );
  const truncatedMessages = truncateResult.messages;
  const fileTokens = truncateResult.fileTokens;

  if (!truncatedMessages || truncatedMessages.length === 0) {
    let emptyPromptMetadata: Record<string, unknown> | undefined;
    try {
      const fileIds = extractAllFileIdsFromMessages(allMessages);
      const fileTokens = await getFileTokensByIds(fileIds as any, userId);
      const maxTokens = getAgentHistoryBudget(
        subscription,
        mode,
        agentContextPolicy,
      );
      const totalTokensBefore = countMessagesTokens(allMessages, fileTokens);
      const largestFileToken = Object.values(fileTokens).length
        ? Math.max(...Object.values(fileTokens))
        : 0;
      emptyPromptMetadata = {
        chat_id: chatId,
        user_id: userId,
        regenerate: !!regenerate,
        subscription,
        mode,
        existing_messages_count: existingMessages.length,
        new_messages_count: newMessages.length,
        all_messages_count: allMessages.length,
        total_tokens_before: totalTokensBefore,
        max_tokens: maxTokens,
        file_ids_count: fileIds.length,
        file_tokens_sample: Object.entries(fileTokens)
          .slice(0, 5)
          .map(([k, v]) => ({ fileId: k, tokens: v })),
        largest_file_token: largestFileToken,
      };
      logChatMessagePreparationFailure(
        allMessages.length === 0
          ? "chat_prompt_empty"
          : "chat_truncation_dropped_all_messages",
        allMessages.length === 0 ? "warn" : "error",
        emptyPromptMetadata,
      );
    } catch {}

    if (allMessages.length === 0) {
      throw new ChatSDKError(
        "bad_request:api",
        "No message content was found for this request. Please send a new message and try again.",
        {
          empty_prompt: true,
          ...emptyPromptMetadata,
        },
      );
    }

    throw new ChatSDKError(
      "bad_request:api",
      "Your input (including any attached files) is too large to process. Please remove some attachments or shorten your message and try again.",
      {
        truncation_dropped_all_messages: true,
        ...emptyPromptMetadata,
      },
    );
  }

  const preSummarizationDroppedMessages =
    truncatedMessages.length > 0 &&
    truncatedMessages.length < allMessages.length
      ? allMessages.slice(0, allMessages.length - truncatedMessages.length)
      : undefined;

  return {
    truncatedMessages,
    historyTruncated:
      historyTruncated || truncatedMessages.length < allMessages.length,
    ...(preSummarizationDroppedMessages?.length
      ? { preSummarizationDroppedMessages }
      : {}),
    chat,
    isNewChat,
    fileTokens,
    independentAbliterationResponses: 0,
  };
}

/**
 * The messages that may authorize work in an Agent run. A saved summary, such
 * as the checkpoint of the previous run, replaces the older ones in the model's
 * history with the Agent's own words. Then read what the user wrote from the
 * saved messages instead, within the bounds of the model history.
 * `historyTruncated` stays true unless the whole chat was read.
 */
export async function getAuthorizationHistory({
  chatId,
  userId,
  regenerate = false,
  hasSummary,
  modelHistory,
}: {
  chatId: string;
  userId: string;
  regenerate?: boolean;
  hasSummary: boolean;
  modelHistory: { messages: UIMessage[]; historyTruncated: boolean };
}): Promise<{ messages: UIMessage[]; historyTruncated: boolean }> {
  if (!hasSummary || !modelHistory.historyTruncated) return modelHistory;
  try {
    const retryBudget = { used: 0 };
    const savedDesc: SavedHistoryMessage[] = [];
    let cursor: string | null = null;
    let fetchedBytes = 0;
    let complete = false;
    for (let pageIndex = 0; pageIndex < MAX_PAGES; pageIndex++) {
      const remaining = MAX_HISTORY_MESSAGES - savedDesc.length;
      const { page, isDone, continueCursor }: MessagesPageForBackendResult =
        await getMessagesPageForBackendWithRetry({
          chatId,
          userId,
          paginationOpts: {
            numItems: Math.min(
              HISTORY_BACKFILL_PAGE_SIZES[
                Math.min(pageIndex, HISTORY_BACKFILL_PAGE_SIZES.length - 1)
              ],
              // One extra row tells a chat at the cap from a longer one.
              remaining + 1,
            ),
            cursor,
          },
          mode: "agent",
          regenerate,
          newMessagesCount: 0,
          retryBudget,
        });
      savedDesc.push(...page.slice(0, remaining));
      fetchedBytes += utf8ByteLength(JSON.stringify(page));
      if (isDone) {
        complete = page.length <= remaining;
        break;
      }
      cursor = continueCursor;
      if (
        !cursor ||
        savedDesc.length >= MAX_HISTORY_MESSAGES ||
        fetchedBytes >= MAX_HISTORY_BYTES
      )
        break;
    }
    const saved = noteStoppedRequests(savedDesc.reverse(), false);
    // The answer being replaced is not part of the regenerated turn.
    while (regenerate && saved.at(-1)?.role === "assistant") saved.pop();
    return {
      messages: saved.map((message) =>
        message.role === "assistant"
          ? {
              ...message,
              // Step boundaries tell in which order the user wrote them.
              parts: message.parts.filter(
                (part) => isUserWordsPart(part) || part.type === "step-start",
              ),
            }
          : message,
      ),
      historyTruncated: !complete,
    };
  } catch (error) {
    logChatMessagePreparationFailure(
      "chat_authorization_history_fetch_failed",
      "warn",
      {
        chat_id: chatId,
        user_id: userId,
        error_name: error instanceof Error ? error.name : typeof error,
        error_message: truncateDiagnosticString(stringifyError(error)),
        db_retry_reason: getRetryableReadErrorReason(error),
      },
    );
    return modelHistory;
  }
}

/** Unlike `getUserCustomization`, a failed read throws instead of looking unset. */
export async function readUserCustomization({ userId }: { userId: string }) {
  return getConvexClient().query(
    api.userCustomization.getUserCustomizationForBackend,
    {
      serviceKey,
      userId,
    },
  );
}

export async function getUserCustomization({ userId }: { userId: string }) {
  try {
    return await readUserCustomization({ userId });
  } catch {
    // If no customization found or error, return null
    return null;
  }
}

export async function replaceActiveTriggerRun(
  args: {
    expectedRunId: string | null;
    expectedApprovalSessionId?: string | null;
    chatId: string;
    triggerRunId: string;
    approvalSessionId: string | null;
  },
  scope?: ConvexCallScope,
) {
  try {
    return await (scope?.client ?? getConvexClient()).mutation(
      api.chats.replaceActiveTriggerRun,
      {
        serviceKey,
        ...args,
      },
    );
  } catch (error) {
    throw databaseError(
      "chats.replaceActiveTriggerRun",
      error,
      {
        chat_id: args.chatId,
        trigger_run_id: args.triggerRunId,
        expected_run_id: args.expectedRunId ?? undefined,
      },
      scope?.signal,
    );
  }
}

export async function setActiveTriggerRun(
  {
    chatId,
    triggerRunId,
    approvalSessionId,
    expectedRunId,
    expectedApprovalSessionId,
    clearApprovalPending,
    recoveredCrash,
  }: {
    chatId: string;
    triggerRunId: string | null;
    approvalSessionId?: string | null;
    expectedRunId?: string;
    expectedApprovalSessionId?: string;
    clearApprovalPending?: boolean;
    recoveredCrash?: boolean;
  },
  scope?: ConvexCallScope,
) {
  try {
    return await (scope?.client ?? getConvexClient()).mutation(
      api.chats.setActiveTriggerRun,
      {
        serviceKey,
        chatId,
        triggerRunId,
        ...(approvalSessionId !== undefined ? { approvalSessionId } : {}),
        ...(expectedRunId !== undefined ? { expectedRunId } : {}),
        ...(expectedApprovalSessionId !== undefined
          ? { expectedApprovalSessionId }
          : {}),
        ...(clearApprovalPending !== undefined ? { clearApprovalPending } : {}),
        ...(recoveredCrash !== undefined ? { recoveredCrash } : {}),
      },
    );
  } catch (error) {
    throw databaseError(
      "chats.setActiveTriggerRun",
      error,
      {
        chat_id: chatId,
        trigger_run_id: triggerRunId,
        expected_run_id: expectedRunId,
      },
      scope?.signal,
    );
  }
}

const AGENT_COMPACTION_TALLY_TIMEOUT_MS = 3_000;
const AGENT_RUN_STEP_TIMEOUT_MS = 3_000;

/**
 * Display-only report of a run's absolute completed-compaction count. Uses
 * its own bounded client so a slow write cannot hold the shared queue; the
 * caller decides how to handle a failure.
 */
export async function recordAgentCompactionTally({
  chatId,
  runId,
  completedCount,
}: {
  chatId: string;
  runId: string;
  completedCount: number;
}) {
  return await getConvexClient(
    AbortSignal.timeout(AGENT_COMPACTION_TALLY_TIMEOUT_MS),
  ).mutation(api.chats.recordAgentCompactionTally, {
    serviceKey,
    chatId,
    runId,
    completedCount,
  });
}

/** Same bounded best-effort write, for the sidebar's Active list. */
export async function recordAgentRunStep({
  chatId,
  runId,
  step,
}: {
  chatId: string;
  runId: string;
  step?: string;
}) {
  return await getConvexClient(
    AbortSignal.timeout(AGENT_RUN_STEP_TIMEOUT_MS),
  ).mutation(api.activeTasks.recordRunStep, {
    serviceKey,
    chatId,
    runId,
    ...(step !== undefined ? { step } : {}),
  });
}

export async function setActiveAgentApprovalPending({
  chatId,
  pending,
  request,
  expectedRunId,
  expectedApprovalSessionId,
  expectedApprovalId,
}: {
  chatId: string;
  pending: boolean;
  request?: AgentToolApprovalPendingRequest;
  expectedRunId?: string;
  expectedApprovalSessionId?: string;
  expectedApprovalId?: string;
}) {
  try {
    return await getConvexClient().mutation(
      api.chats.setActiveAgentApprovalPending,
      {
        serviceKey,
        chatId,
        pending,
        ...(request !== undefined ? { request } : {}),
        ...(expectedRunId !== undefined ? { expectedRunId } : {}),
        ...(expectedApprovalSessionId !== undefined
          ? { expectedApprovalSessionId }
          : {}),
        ...(expectedApprovalId !== undefined ? { expectedApprovalId } : {}),
      },
    );
  } catch (error) {
    // Keep the cause class and whether the write may have committed, so
    // approval-slot retries are diagnosable without logging Convex payloads.
    throw new ChatSDKError(
      "bad_request:database",
      "Failed to set active agent approval state",
      {
        db_operation: "chats.setActiveAgentApprovalPending",
        db_error_name: error instanceof Error ? error.name : typeof error,
        ...(isConvexOutcomeUnknownError(error)
          ? { db_outcome_unknown: true }
          : {}),
      },
    );
  }
}

export async function persistAgentApprovalGrant({
  chatId,
  userId,
  grant,
}: {
  chatId: string;
  userId: string;
  grant: PersistedAgentApprovalTargetGrant;
}) {
  await getConvexClient().mutation(api.chats.persistAgentApprovalGrant, {
    serviceKey,
    chatId,
    userId,
    grant,
  });
}

export async function getActiveTriggerRun({ chatId }: { chatId: string }) {
  try {
    return await getConvexClient().query(api.chats.getActiveTriggerRun, {
      serviceKey,
      chatId,
    });
  } catch {
    return null;
  }
}

export async function startStream({
  chatId,
  streamId,
}: {
  chatId: string;
  streamId: string;
}) {
  try {
    await getConvexClient().mutation(api.chatStreams.startStream, {
      serviceKey,
      chatId,
      streamId,
    });
    return;
  } catch {
    throw new ChatSDKError("bad_request:database", "Failed to start stream");
  }
}

export async function prepareForNewStream(
  {
    chatId,
    preserveCancellationSince,
    expectedActiveTriggerRunId,
  }: {
    chatId: string;
    preserveCancellationSince?: number;
    expectedActiveTriggerRunId?: string;
  },
  scope?: ConvexCallScope,
) {
  try {
    await (scope?.client ?? getConvexClient()).mutation(
      api.chatStreams.prepareForNewStream,
      {
        serviceKey,
        chatId,
        ...(preserveCancellationSince !== undefined
          ? { preserveCancellationSince }
          : {}),
        ...(expectedActiveTriggerRunId !== undefined
          ? { expectedActiveTriggerRunId }
          : {}),
      },
    );
    return;
  } catch {
    throw new ChatSDKError(
      // The caller's expired deadline is temporary, as for the other writes.
      scope?.signal?.aborted ? "offline:database" : "bad_request:database",
      "Failed to prepare for new stream",
    );
  }
}

export async function getCancellationStatus({ chatId }: { chatId: string }) {
  try {
    const status = await getConvexClient().query(
      api.chatStreams.getCancellationStatus,
      {
        serviceKey,
        chatId,
      },
    );
    return status;
  } catch {
    // Silently return null on error for cancellation checks
    return null;
  }
}

export async function saveChatSummary({
  chatId,
  summaryText,
  summaryUpToMessageId,
  metadata,
}: {
  chatId: string;
  summaryText: string;
  summaryUpToMessageId: string;
  metadata?: {
    reason?: SummaryReason;
    promptVersion?: string;
    model?: string;
    status?: string;
    error?: string;
    transcriptPath?: string;
    retainedTail?: RetainedTailMetadata;
    historyReadAt?: number;
  };
}) {
  try {
    const compactedMetadata = metadata
      ? Object.fromEntries(
          Object.entries(metadata).filter(([, value]) => value !== undefined),
        )
      : undefined;

    await getConvexClient().mutation(api.chats.saveLatestSummary, {
      serviceKey,
      chatId,
      summaryText,
      summaryUpToMessageId,
      ...(compactedMetadata ? { metadata: compactedMetadata } : {}),
    });

    return;
  } catch (error) {
    console.error("[DB Actions] Failed to save chat summary", {
      chatId,
      summaryUpToMessageId,
      summaryTextLength: summaryText.length,
      summaryTextSizeKB: Math.round(
        Buffer.byteLength(summaryText, "utf-8") / 1024,
      ),
      error: error instanceof Error ? error.message : String(error),
      errorType: error instanceof Error ? error.constructor.name : typeof error,
      stack: error instanceof Error ? error.stack : undefined,
    });
    throw new ChatSDKError(
      "bad_request:database",
      error instanceof Error ? error.message : "Failed to save chat summary",
    );
  }
}

export async function attachChatSummaryTranscript({
  chatId,
  summaryText,
  summaryUpToMessageId,
  transcriptPath,
}: {
  chatId: string;
  summaryText: string;
  summaryUpToMessageId: string;
  transcriptPath: string;
}): Promise<boolean> {
  return getConvexClient().mutation(api.chats.attachLatestSummaryTranscript, {
    serviceKey,
    chatId,
    summaryText,
    summaryUpToMessageId,
    transcriptPath,
  });
}

export async function getLatestSummary({ chatId }: { chatId: string }) {
  try {
    const summary = await getConvexClient().query(
      api.chats.getLatestSummaryForBackend,
      {
        serviceKey,
        chatId,
      },
    );
    return summary;
  } catch (error) {
    console.error("[DB Actions] Failed to get latest summary:", error);
    return null;
  }
}

// ============================================================================
// Findings Actions
// ============================================================================

export async function getFindingDedupeContext(args: {
  userId: string;
  chatId: string;
  dedupeKey: string;
  /** Lets the backend prove a strict match; omitted, no exact match is claimed. */
  report?: CreateVulnerabilityReportInput;
  projectFindings?: true;
}) {
  return getConvexClient().query(
    api.findings.getFindingDedupeContextForBackend,
    {
      serviceKey,
      ...args,
    },
  );
}

export async function getEarlierChatMatch(args: {
  userId: string;
  chatId: string;
  target: string;
  cwe?: string;
}) {
  return getConvexClient().query(api.findings.getEarlierChatMatchForBackend, {
    serviceKey,
    ...args,
  });
}

export async function createFinding({
  userId,
  chatId,
  messageId,
  toolCallId,
  report,
  evidenceVerification,
  comparisonSnapshot,
  semanticDuplicateId,
  projectFindings,
}: {
  userId: string;
  chatId: string;
  messageId: string;
  toolCallId: string;
  report: CreateVulnerabilityReportInput;
  comparisonSnapshot?: import("@/lib/findings/dedupe-context").FindingDedupeVersion[];
  semanticDuplicateId?: string;
  projectFindings?: true;
  evidenceVerification?: import("@/lib/ai/subagents/contracts").EvidenceVerification;
}) {
  try {
    return await getConvexClient().mutation(
      api.findings.createFindingForBackend,
      {
        serviceKey,
        userId,
        chatId,
        messageId,
        toolCallId,
        report,
        ...(comparisonSnapshot ? { comparisonSnapshot } : {}),
        ...(semanticDuplicateId ? { semanticDuplicateId } : {}),
        ...(projectFindings ? { projectFindings } : {}),
        ...(evidenceVerification ? { evidenceVerification } : {}),
      },
    );
  } catch (error) {
    throw databaseError("findings.createFindingForBackend", error, {
      user_id: userId,
      chat_id: chatId,
      message_id: messageId,
      tool_call_id: toolCallId,
    });
  }
}

export async function listReports({
  userId,
  chatId,
  limit,
  cursor,
  search,
  status,
  projectFindings,
}: {
  userId: string;
  chatId: string;
  limit: number;
  cursor: string | null;
  search?: string;
  status?: "active" | "closed";
  projectFindings?: true;
}) {
  return getConvexClient().query(api.findings.listReportsForBackend, {
    serviceKey,
    userId,
    chatId,
    paginationOpts: { numItems: limit, cursor },
    ...(search !== undefined ? { search } : {}),
    ...(status ? { status } : {}),
    ...(projectFindings ? { projectFindings } : {}),
  });
}

export async function getReport({
  userId,
  chatId,
  findingId,
  projectFindings,
}: {
  userId: string;
  chatId: string;
  findingId: string;
  projectFindings?: true;
}) {
  return getConvexClient().query(api.findings.getReportForBackend, {
    serviceKey,
    userId,
    chatId,
    findingId,
    ...(projectFindings ? { projectFindings } : {}),
  });
}

export async function updateFinding({
  userId,
  chatId,
  messageId,
  toolCallId,
  update,
  evidenceVerification,
  projectFindings,
}: {
  userId: string;
  chatId: string;
  messageId: string;
  toolCallId: string;
  update: UpdateVulnerabilityReportInput;
  projectFindings?: true;
  evidenceVerification?: import("@/lib/ai/subagents/contracts").EvidenceVerification;
}) {
  return getConvexClient().mutation(api.findings.updateFindingForBackend, {
    serviceKey,
    userId,
    chatId,
    messageId,
    toolCallId,
    update,
    ...(evidenceVerification ? { evidenceVerification } : {}),
    ...(projectFindings ? { projectFindings } : {}),
  });
}

// ============================================================================
// Notes Actions
// ============================================================================

export async function createNote({
  userId,
  title,
  content,
  category,
  tags,
  chatId,
  target,
  observedAt,
  recheckAfter,
}: {
  userId: string;
  title: string;
  content: string;
  category?: NoteCategory;
  tags?: string[];
  /** Server-owned source chat; Convex derives the project from it. */
  chatId?: string;
  target?: string;
  observedAt?: number;
  recheckAfter?: number;
}) {
  try {
    const result = await getConvexClient().mutation(
      api.notes.createNoteForBackend,
      {
        serviceKey,
        userId,
        title,
        content,
        category,
        tags,
        chatId,
        target,
        observedAt,
        recheckAfter,
      },
    );
    return result;
  } catch (error) {
    throw new ChatSDKError(
      "bad_request:database",
      error instanceof Error ? error.message : "Failed to create note",
    );
  }
}

export async function listNotes({
  userId,
  category,
  tags,
  search,
}: {
  userId: string;
  category?: NoteCategory;
  tags?: string[];
  search?: string;
}) {
  try {
    const result = await getConvexClient().query(
      api.notes.listNotesForBackend,
      {
        serviceKey,
        userId,
        category,
        tags,
        search,
      },
    );
    return result;
  } catch (error) {
    throw new ChatSDKError(
      "bad_request:database",
      error instanceof Error ? error.message : "Failed to list notes",
    );
  }
}

export async function listNoteSummaries(args: {
  userId: string;
  category?: NoteCategory;
  tags?: string[];
  search?: string;
  target?: string;
  cursor?: string;
}) {
  try {
    return await getConvexClient().query(
      api.notes.listNoteSummariesForBackend,
      { serviceKey, ...args },
    );
  } catch (error) {
    throw new ChatSDKError(
      "bad_request:database",
      error instanceof Error ? error.message : "Failed to list notes",
    );
  }
}

export async function getNoteContent(args: {
  userId: string;
  noteId: string;
  offset?: number;
  /** Revision bound into a continuation cursor. */
  revision?: string;
}) {
  try {
    return await getConvexClient().query(api.notes.getNoteForBackend, {
      serviceKey,
      ...args,
    });
  } catch (error) {
    throw new ChatSDKError(
      "bad_request:database",
      error instanceof Error ? error.message : "Failed to read note",
    );
  }
}

/** Throws on failure: recall must distinguish "no notes" from an outage. */
export async function getNoteRecallCandidates(args: {
  userId: string;
  projectId?: string;
  targets: string[];
  searchText?: string;
}) {
  return await getConvexClient().query(
    api.notes.getNoteRecallCandidatesForBackend,
    { serviceKey, ...args },
  );
}

export async function updateNote({
  userId,
  noteId,
  title,
  content,
  tags,
  target,
  observedAt,
  recheckAfter,
}: {
  userId: string;
  noteId: string;
  title?: string;
  content?: string;
  tags?: string[];
  target?: string | null;
  observedAt?: number;
  recheckAfter?: number | null;
}) {
  try {
    const result = await getConvexClient().mutation(
      api.notes.updateNoteForBackend,
      {
        serviceKey,
        userId,
        noteId,
        title,
        content,
        tags,
        target,
        observedAt,
        recheckAfter,
      },
    );
    return result;
  } catch (error) {
    throw new ChatSDKError(
      "bad_request:database",
      error instanceof Error ? error.message : "Failed to update note",
    );
  }
}

export async function deleteNote({
  userId,
  noteId,
}: {
  userId: string;
  noteId: string;
}) {
  try {
    const result = await getConvexClient().mutation(
      api.notes.deleteNoteForBackend,
      {
        serviceKey,
        userId,
        noteId,
      },
    );
    return result;
  } catch (error) {
    throw new ChatSDKError(
      "bad_request:database",
      error instanceof Error ? error.message : "Failed to delete note",
    );
  }
}

export async function getNotes({
  userId,
  subscription,
  throwOnError = false,
}: {
  userId: string;
  subscription: SubscriptionTier;
  /** State-replacement callers must distinguish deletion from an unavailable lookup. */
  throwOnError?: boolean;
}) {
  try {
    const notes = await getConvexClient().query(api.notes.getNotesForBackend, {
      serviceKey,
      userId,
      subscription,
    });
    return notes;
  } catch (error) {
    if (throwOnError) throw error;
    // Optional prompt enrichment keeps its existing empty-on-error behavior.
    return [];
  }
}

export async function logUsageRecord({
  usageSettlementId,
  admissionOperationId,
  userId,
  organizationId,
  chatId,
  assistantMessageId,
  endpoint,
  mode,
  subscription,
  model,
  type,
  includedCostDollars,
  extraUsageCostDollars,
  uncoveredCostDollars,
  includedPointsDeducted,
  extraUsagePointsDeducted,
  uncoveredPoints,
  usageDeductionFailureReason,
  usageDeductionOutcomeUnknown,
  inputTokens,
  outputTokens,
  cacheReadTokens,
  cacheWriteTokens,
  costDollars,
  modelCostDollars,
  nonModelCostDollars,
  costSource,
  modelSelection,
}: {
  usageSettlementId?: string;
  admissionOperationId?: string;
  userId: string;
  organizationId?: string;
  chatId?: string;
  assistantMessageId?: string;
  endpoint?: ChatApiEndpoint;
  mode?: ChatMode;
  subscription?: SubscriptionTier;
  model: string;
  type: "included" | "extra" | "mixed";
  includedCostDollars?: number;
  extraUsageCostDollars?: number;
  uncoveredCostDollars?: number;
  includedPointsDeducted?: number;
  extraUsagePointsDeducted?: number;
  uncoveredPoints?: number;
  usageDeductionFailureReason?: UsageDeductionFailureReason;
  usageDeductionOutcomeUnknown?: boolean;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  costDollars: number;
  modelCostDollars?: number;
  nonModelCostDollars?: number;
  costSource?: "provider" | "hybrid" | "token_estimate" | "raw_token_estimate";
  modelSelection?: UsageModelSelection;
}): Promise<UsageLogPersistence> {
  try {
    const client = getConvexClient();
    const args = {
      serviceKey,
      usage_settlement_id: usageSettlementId,
      admission_operation_id: admissionOperationId,
      user_id: userId,
      organization_id: organizationId,
      chat_id: chatId,
      assistant_message_id: assistantMessageId,
      endpoint,
      mode,
      subscription,
      model,
      type,
      included_cost_dollars: includedCostDollars,
      extra_usage_cost_dollars: extraUsageCostDollars,
      uncovered_cost_dollars: uncoveredCostDollars,
      included_points_deducted: includedPointsDeducted,
      extra_usage_points_deducted: extraUsagePointsDeducted,
      uncovered_points: uncoveredPoints,
      usage_deduction_failure_reason: usageDeductionFailureReason,
      usage_deduction_outcome_unknown: usageDeductionOutcomeUnknown,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      cache_read_tokens: cacheReadTokens,
      cache_write_tokens: cacheWriteTokens,
      cost_dollars: costDollars,
      model_cost_dollars: modelCostDollars,
      non_model_cost_dollars: nonModelCostDollars,
      cost_source: costSource,
    };
    let sendModelSelection = Boolean(modelSelection);
    let canRetryWriteRate = Boolean(usageSettlementId?.trim());
    // Each branch below can run once, so this sends at most three calls.
    for (;;) {
      try {
        await client.mutation(api.usageLogs.logUsage, {
          ...args,
          ...(sendModelSelection && { model_selection: modelSelection }),
        });
        return { status: "persisted" };
      } catch (error) {
        // Older backends reject this argument before running the mutation. Keep
        // the ledger row during a staggered deploy and never replay an unknown outcome.
        if (
          sendModelSelection &&
          error instanceof Error &&
          error.message.includes(
            "ArgumentValidationError: Object contains extra field `model_selection` that is not in the validator.",
          )
        ) {
          sendModelSelection = false;
          continue;
        }
        // The settlement ID makes the replay idempotent for this account.
        if (canRetryWriteRate && isConvexWriteRateRejection(error)) {
          canRetryWriteRate = false;
          await waitForRetryDelay(USAGE_LOG_WRITE_RATE_RETRY_DELAY_MS);
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    // Ledger persistence is reporting, not money movement. Callers report
    // this outcome with the cost event without failing the response.
    const failureCategory =
      error instanceof Error &&
      error.message.includes("already recorded for another account")
        ? "settlement_scope_conflict"
        : "write_failed";
    console.error("Failed to log usage record:", {
      error,
      usage_settlement_id: usageSettlementId,
      userId,
      organizationId,
      chatId,
      endpoint,
      mode,
      subscription,
      model,
      type,
      costDollars,
      modelCostDollars,
      nonModelCostDollars,
      costSource,
      inputTokens,
      outputTokens,
    });
    return { status: "failed", failureCategory };
  }
}

export type UsageLogPersistence =
  | { status: "persisted" }
  | {
      status: "failed";
      failureCategory: "settlement_scope_conflict" | "write_failed";
    };
