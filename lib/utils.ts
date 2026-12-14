import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";
import { ChatSDKError, ErrorCode } from "./errors";
import { ChatMessage, type ChatMode } from "@/types/chat";
import { UIMessagePart } from "ai";
import { Id } from "@/convex/_generated/dataModel";
import { stripOpenRouterReasoningMetadataFromParts } from "@/lib/chat/provider-metadata-sanitizer";

export interface MessageRecord {
  id: string;
  chat_id?: string;
  role: "user" | "assistant" | "system";
  parts: UIMessagePart<any, any>[];
  created_at?: number;
  source_message_id?: string;
  feedback?: {
    feedbackType: "positive" | "negative";
  } | null;
  mode?: ChatMode;
  generation_started_at?: number;
  generation_time_ms?: number;
  goal?: { sent?: boolean; achievedElapsedMs?: number };
  user_stopped?: boolean;
  trigger_run_id?: string;
  local_continuation_run_id?: string;
  fileDetails?: Array<{
    fileId: Id<"files">;
    name: string;
    mediaType?: string;
    url?: string | null;
    s3Key?: string;
    sizeBytes?: number;
  }>;
}

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** Read-only view of a non-OK response; the body stays with the error parser. */
export type HttpErrorResponseMetadata = Readonly<
  Pick<Response, "status" | "headers">
>;

export async function fetchWithErrorHandlers(
  input: RequestInfo | URL,
  init?: RequestInit,
  options?: {
    /** Synchronous diagnostic hook; it can never change the thrown error. */
    onHttpErrorResponse?: (response: HttpErrorResponseMetadata) => void;
  },
) {
  try {
    const response = await fetch(input, init);

    if (!response.ok) {
      try {
        options?.onHttpErrorResponse?.(response);
      } catch {
        // Diagnostics must never replace the original error or its status.
      }
      let errorBody: unknown;
      try {
        errorBody = await response.clone().json();
      } catch {
        errorBody = await response.text();
      }
      const errorRecord =
        errorBody && typeof errorBody === "object"
          ? (errorBody as Record<string, unknown>)
          : null;
      const code =
        typeof errorRecord?.code === "string"
          ? (errorRecord.code as ErrorCode)
          : "bad_request:api";
      const cause =
        typeof errorRecord?.cause === "string"
          ? errorRecord.cause
          : typeof errorRecord?.message === "string"
            ? errorRecord.message
            : typeof errorBody === "string" && errorBody.trim()
              ? errorBody.trim()
              : `Request failed with status ${response.status}`;
      const metadata =
        errorRecord?.metadata && typeof errorRecord.metadata === "object"
          ? (errorRecord.metadata as Record<string, unknown>)
          : undefined;
      const error = new ChatSDKError(code, cause, metadata);
      error.statusCode = response.status;
      throw error;
    }

    return response;
  } catch (error: unknown) {
    if (typeof navigator !== "undefined" && !navigator.onLine) {
      throw new ChatSDKError("offline:chat");
    }

    throw error;
  }
}

export function convertToUIMessages(messages: MessageRecord[]): ChatMessage[] {
  return messages.map((message) => ({
    id: message.id,
    role: message.role,
    ...(typeof message.created_at === "number"
      ? { createdAt: message.created_at }
      : {}),
    // Sanitize parts: remove any old URLs that may be stored in database
    // URLs expire, so we always fetch fresh ones via fileId
    parts: stripOpenRouterReasoningMetadataFromParts(message.parts).map(
      (part: any) => {
        if (part.type === "file" && part.url) {
          const { url, ...partWithoutUrl } = part;
          return partWithoutUrl;
        }
        return part;
      },
    ),
    sourceMessageId: message.source_message_id,
    metadata:
      message.goal ||
      message.feedback ||
      message.mode ||
      message.trigger_run_id ||
      message.local_continuation_run_id ||
      message.user_stopped === true ||
      typeof message.generation_started_at === "number" ||
      typeof message.generation_time_ms === "number"
        ? {
            ...(message.trigger_run_id && {
              triggerRunId: message.trigger_run_id,
            }),
            ...(message.local_continuation_run_id && {
              localContinuationRunId: message.local_continuation_run_id,
            }),
            ...(message.user_stopped === true ? { userStopped: true } : {}),
            ...(message.goal ? { goal: message.goal } : {}),
            ...(message.feedback
              ? { feedbackType: message.feedback.feedbackType }
              : {}),
            ...(message.mode ? { mode: message.mode } : {}),
            ...(typeof message.generation_started_at === "number"
              ? { generationStartedAt: message.generation_started_at }
              : {}),
            ...(typeof message.generation_time_ms === "number"
              ? { generationTimeMs: message.generation_time_ms }
              : {}),
          }
        : undefined,
    fileDetails: message.fileDetails,
  }));
}
