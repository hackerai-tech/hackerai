import type { UIMessage } from "ai";
import { ChatSDKError } from "@/lib/errors";
import { hasCompletedAssistantText } from "@/lib/analytics/free-activation";

const MAX_RESPONSE_ID_LENGTH = 128;
const MAX_DEFERRED_REGENERATE_IDS = 256;

export type DeferredAskEdit = {
  messageId: string;
  newContent: string;
  fileIds: string[];
  expectedAssistantIds: string[];
};

export function parseDeferredAskEdit(
  value: unknown,
): DeferredAskEdit | undefined {
  if (value === undefined) return;
  const { messageId, newContent, fileIds, expectedAssistantIds } = (value ??
    {}) as Partial<DeferredAskEdit>;
  const validId = (id: unknown): id is string =>
    typeof id === "string" &&
    id.trim().length > 0 &&
    id.length <= MAX_RESPONSE_ID_LENGTH;
  const validIds = (ids: unknown): ids is string[] =>
    Array.isArray(ids) &&
    ids.length <= MAX_DEFERRED_REGENERATE_IDS &&
    ids.every(validId) &&
    new Set(ids).size === ids.length;
  if (
    !validId(messageId) ||
    typeof newContent !== "string" ||
    !validIds(fileIds) ||
    (!newContent.trim() && !fileIds.length) ||
    !validIds(expectedAssistantIds)
  ) {
    throw new ChatSDKError("bad_request:api", "Invalid Ask edit.");
  }
  return { messageId, newContent, fileIds, expectedAssistantIds };
}

/**
 * Validates the optional `deferredRegenerateAssistantIds` request field: the
 * exact assistant chain a free Ask regeneration replaces, deleted by the
 * server only after admission. Absent => existing behavior (undefined).
 */
export function parseDeferredRegenerateAssistantIds(
  value: unknown,
  { regenerate }: { regenerate: boolean },
): string[] | undefined {
  if (value === undefined) return;
  const invalid = (reason: string) =>
    new ChatSDKError(
      "bad_request:api",
      "Invalid deferred regeneration request.",
      {
        invalid_request_field: "deferredRegenerateAssistantIds",
        invalid_request_field_reason: reason,
      },
    );
  if (!regenerate) throw invalid("requires_regenerate");
  if (
    !Array.isArray(value) ||
    value.length === 0 ||
    value.length > MAX_DEFERRED_REGENERATE_IDS
  )
    throw invalid("invalid_length");
  if (
    !value.every(
      (id): id is string =>
        typeof id === "string" &&
        id.trim().length > 0 &&
        id.length <= MAX_RESPONSE_ID_LENGTH,
    )
  )
    throw invalid("invalid_id");
  if (new Set(value).size !== value.length) throw invalid("duplicate_id");
  return value;
}

/**
 * True only when saveMessage acknowledged a durable write (`null`) for the
 * final assistant reply. Fenced/no-op acknowledgements such as "stale_run",
 * and saves of user or other assistant messages, are not receipts.
 */
export function isFinalAssistantSaveReceipt(
  message: { id: string; role: string },
  responseId: string,
  acknowledgement: unknown,
): boolean {
  return (
    message.role === "assistant" &&
    message.id === responseId &&
    acknowledgement === null
  );
}

/** Only replace a saved chain after its new answer has durable, visible text. */
export async function persistAskResponse({
  mode,
  succeeded,
  messages,
  responseId,
  persist,
  onPersistedSuccess,
}: {
  mode: string;
  succeeded: boolean;
  messages: UIMessage[];
  responseId: string;
  /** Resolves true only for a durable save receipt of `responseId`. */
  persist: () => Promise<boolean>;
  /** Best-effort work that must only follow a qualified, saved reply. */
  onPersistedSuccess?: () => Promise<void>;
}): Promise<boolean> {
  const finalAssistantSaved = await persist();
  if (!onPersistedSuccess) return finalAssistantSaved;
  const qualified =
    finalAssistantSaved === true &&
    mode === "ask" &&
    succeeded &&
    responseId.length > 0 &&
    responseId.length <= MAX_RESPONSE_ID_LENGTH &&
    hasCompletedAssistantText(messages, responseId);
  if (!qualified) return finalAssistantSaved;
  try {
    await onPersistedSuccess();
  } catch (error) {
    console.warn(
      JSON.stringify({
        level: "warn",
        event: "free_ask_persisted_success_hook_failed",
        service: "ask-regeneration",
        error_name: error instanceof Error ? error.name : typeof error,
      }),
    );
  }
  return finalAssistantSaved;
}
