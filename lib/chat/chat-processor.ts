import { DEEPSEEK_FLASH_LATEST_MODEL_KEY } from "@/lib/experiments/paid-deepseek-1017";
import { getModerationResult } from "@/lib/moderation";
import {
  normalizeMaxModelForSubscription,
  type ChatMode,
  type SelectedModel,
  type SubscriptionTier,
} from "@/types";
import { assertChatModeAccess, isAgentMode } from "@/lib/utils/mode-helpers";
import { UIMessage } from "ai";
import { processMessageFiles } from "@/lib/utils/file-transform-utils";
import {
  getMaxFilesLimitForMode,
  isSupportedImageMediaType,
} from "@/lib/utils/file-utils";
import {
  isAnthropicModel,
  resolveAgentTierToProviderKey,
  type ModelName,
} from "@/lib/ai/providers";
import {
  INTERRUPTED_TOOL_ERROR_TEXT,
  getIncompleteToolErrorText,
  hasMeaningfulToolInput,
} from "@/lib/chat/tool-abort-utils";
import { stripOpenRouterReasoningMetadataFromMessages } from "@/lib/chat/provider-metadata-sanitizer";
import { usesGlmFlashForStandardVision } from "@/lib/chat/auxiliary-vision-eligibility";
import { CONTEXT_USAGE_PART_TYPE } from "@/lib/chat/context-pressure";
import { isAgentSteerPart } from "@/lib/chat/agent-steer";
import { RETEST_REMINDER_PART_TYPE } from "@/lib/schedules/retest-reminder";
import {
  BACKEND_UI_ONLY_PART_TYPES,
  stripBulkyUiToolOutputFieldsFromPart,
} from "@/lib/chat/backend-message-part-sanitizer";
import { terminalModelResult } from "@/lib/ai/tools/utils/pty-wait-utils";
/**
 * Get maximum steps allowed for a request.
 * Agent mode: 500 steps. Ask mode: 15 steps (free users only).
 */
export const getMaxStepsForUser = (mode: ChatMode): number => {
  if (isAgentMode(mode)) return 500;
  return 15;
};

/**
 * Selects the appropriate model based on mode and subscription.
 * @param mode - Chat mode (ask or agent)
 * @param hasImageAttachment - Whether any message has an image attachment.
 * @param hasPdfAttachment - Whether any message has a PDF attachment.
 *   Every paid Auto route (Pro, Pro Plus, Ultra, Team) and Agent Pro use
 *   DeepSeek V4.1 Flash. Paid Fast uses the same snapshot with low
 *   reasoning; explicit Pro uses max reasoning, including images.
 *   Max uses DeepSeek for native images and parsed PDFs. The durable
 *   worker resolves its text baseline separately.
 *   Free Agent uses the same DeepSeek V4.1 Flash snapshot with max reasoning
 *   for every attachment type, falling back to GLM 5.3 Flash.
 *   Pro/Pro+ Auto image turns also use GLM 5.3 Flash; other eligible
 *   image turns use DeepSeek V4.1 Flash vision before fallbacks.
 * @returns Model name to use
 */
export function selectModel(
  mode: ChatMode,
  subscription: SubscriptionTier,
  selectedModel?: SelectedModel,
  hasImageAttachment?: boolean,
  hasPdfAttachment?: boolean,
  options: {
    extraUsageAvailable?: boolean;
    auxiliaryVisionEnabled?: boolean;
    directGlmVisionEnabled?: boolean;
  } = {},
): ModelName {
  assertChatModeAccess({ mode, subscription });
  const isAgent = isAgentMode(mode);
  const allowedSelectedModel = normalizeMaxModelForSubscription(
    selectedModel,
    subscription,
    options,
  );
  // Free users cannot pick a tier; DeepSeek reads images and PDFs natively.
  if (subscription === "free" && isAgent) return "agent-model-free";
  // Resolve explicit Fast before legacy media promotions so text, images
  // and PDFs retain the same native DeepSeek snapshot on every paid plan.
  if (subscription !== "free" && allowedSelectedModel === "hackerai-fast") {
    return resolveAgentTierToProviderKey(allowedSelectedModel);
  }
  // Pro/Pro+ Auto uses GLM Flash for lower-cost direct vision.
  // Other paid image routes retain DeepSeek Vision. The auxiliary treatment
  // is reserved for MiniMax summary recovery after direct routes fail.
  // PDFs remain on DeepSeek via OpenRouter's file parser in both routes.
  const hasProviderImage =
    !!hasImageAttachment && !options.auxiliaryVisionEnabled;
  if (
    allowedSelectedModel === "hackerai-max" &&
    (hasProviderImage || hasPdfAttachment)
  ) {
    return DEEPSEEK_FLASH_LATEST_MODEL_KEY;
  }
  // Paid Auto text and PDF turns use DeepSeek V4.1 Flash on every plan.
  const paidAutoTextModel: ModelName = "model-deepseek-v4-flash-vision-pro";
  // Paid Agent Pro accepts original images without a separate vision route.
  if (subscription !== "free" && allowedSelectedModel === "hackerai-pro") {
    return resolveAgentTierToProviderKey(allowedSelectedModel);
  }
  // Direct image routes retain Standard vision reasoning for Auto.
  const isAutoSelection =
    !allowedSelectedModel || allowedSelectedModel === "auto";
  const directVisionModel: ModelName =
    allowedSelectedModel === "hackerai-pro"
      ? "model-deepseek-v4-flash-vision-pro"
      : "model-deepseek-v4-flash-vision";
  if (
    options.directGlmVisionEnabled &&
    hasImageAttachment &&
    allowedSelectedModel !== "hackerai-max"
  ) {
    if (usesGlmFlashForStandardVision(subscription, allowedSelectedModel)) {
      return "model-glm-5.3-flash";
    }
    return directVisionModel;
  }
  const autoModel: ModelName =
    subscription === "free"
      ? "ask-model-free-glm"
      : hasProviderImage
        ? "model-grok-4.5"
        : paidAutoTextModel;

  // Free users always route through the auto router; paid users may pick an
  // entitled Agent tier explicitly.
  if (isAutoSelection || subscription === "free") {
    return autoModel;
  }

  const providerKey = resolveAgentTierToProviderKey(allowedSelectedModel);
  return providerKey ?? autoModel;
}

/**
 * Media file parts used by selectModel and OpenRouter PDF parser setup.
 */
function getMediaAttachmentRouting(messages: UIMessage[]): {
  hasImage: boolean;
  hasPdf: boolean;
} {
  let hasImage = false;
  let hasPdf = false;

  messages.forEach((msg) => {
    msg.parts?.forEach((part: any) => {
      if (part.type !== "file") return;
      const mediaType: string = part.mediaType ?? "";
      if (mediaType.startsWith("image/")) hasImage = true;
      if (mediaType === "application/pdf") hasPdf = true;
    });
  });

  return { hasImage, hasPdf };
}

const ABORT_RENDERABLE_TOOL_TYPES = new Set([
  "tool-file",
  "tool-file_edit",
  "tool-file_write",
  "tool-read_file",
  "tool-write_file",
  "tool-delete_file",
  "tool-search_replace",
  "tool-multi_edit",
  "tool-web_search",
  "tool-open_url",
  "tool-web",
  "tool-shell",
  "tool-run_terminal_cmd",
  "tool-interact_terminal_session",
  "tool-http_request",
  "tool-get_terminal_files",
  "tool-todo_write",
  "tool-create_note",
  "tool-list_notes",
  "tool-update_note",
  "tool-delete_note",
  "tool-get_note",
  "tool-create_vulnerability_report",
  "tool-list_reports",
  "tool-get_report",
  "tool-update_vulnerability_report",
  "tool-list_requests",
  "tool-view_request",
  "tool-send_request",
  "tool-scope_rules",
  "tool-list_sitemap",
  "tool-view_sitemap_entry",
]);

type IncompleteMessagePartsLogContext = {
  service?: string;
  source?: string;
  chatId?: string;
  userId?: string;
  messageId?: string;
  mode?: string;
  finishReason?: string;
  updateOnly?: boolean;
};

function logIncompleteToolPartHandled({
  action,
  part,
  context,
}: {
  action: "converted_to_output_error" | "dropped";
  part: any;
  context?: IncompleteMessagePartsLogContext;
}) {
  if (!context) return;

  console.info(
    JSON.stringify({
      level: "info",
      event: "incomplete_tool_part_handled",
      service: context.service ?? "chat-processor",
      timestamp: new Date().toISOString(),
      source: context.source,
      chat_id: context.chatId,
      user_id: context.userId,
      message_id: context.messageId,
      mode: context.mode,
      finish_reason: context.finishReason,
      update_only: context.updateOnly,
      action,
      tool_type: part.type,
      tool_call_id: part.toolCallId,
      original_state: part.state,
      has_input: part.input != null,
      has_meaningful_input: hasMeaningfulToolInput(part.input),
      input_keys:
        part.input &&
        typeof part.input === "object" &&
        !Array.isArray(part.input)
          ? Object.keys(part.input as Record<string, unknown>).sort()
          : [],
    }),
  );
}

function createAbortedToolPart(
  part: any,
  errorText = INTERRUPTED_TOOL_ERROR_TEXT,
): any | null {
  if (
    !ABORT_RENDERABLE_TOOL_TYPES.has(part.type) ||
    !part.toolCallId ||
    !hasMeaningfulToolInput(part.input)
  ) {
    return null;
  }

  const { output: _output, result: _result, ...restPart } = part;
  return {
    ...restPart,
    state: "output-error",
    errorText,
  };
}

/**
 * Fixes incomplete tool invocations and removes incomplete reasoning from message parts.
 * This can happen when a stream is interrupted. Without proper handling:
 * - Tool invocations without results cause AI_MissingToolResultsError
 * - Incomplete reasoning parts may cause "must include at least one parts field" errors
 *
 * We mark renderable aborted tools as output-error when they have enough input
 * to show what was stopped, and remove empty incomplete tools/reasoning (along
 * with any step-start that immediately precedes them).
 *
 * This function is exported for use in db/actions.ts as well.
 */
export function fixIncompleteMessageParts(
  parts: any[],
  options?: {
    logContext?: IncompleteMessagePartsLogContext;
    userInitiatedAbort?: boolean;
  },
): any[] {
  // First pass: fix incomplete tool invocations
  const partsWithFixedTools = parts.map((part: any) => {
    // Check for custom tool-xxx parts that aren't in a completed state
    const isToolPart = part.type && part.type.startsWith("tool-");

    // Skip parts that already have errorText - they're error states, not incomplete
    if (isToolPart && part.errorText) {
      return part;
    }

    const isIncomplete = isToolPart && part.state !== "output-available";

    // Also fix tool parts that incorrectly have state: "result" (legacy format)
    // Custom tool-xxx types need state: "output-available" with output, not state: "result" with result
    const hasWrongFormat =
      isToolPart && part.state === "result" && part.result !== undefined;

    if (isIncomplete || hasWrongFormat) {
      if (isIncomplete && part.output == null && part.result == null) {
        const abortedPart = createAbortedToolPart(
          part,
          getIncompleteToolErrorText(
            options?.logContext?.finishReason,
            options?.userInitiatedAbort,
          ),
        );
        if (abortedPart) {
          logIncompleteToolPartHandled({
            action: "converted_to_output_error",
            part,
            context: options?.logContext,
          });
          return abortedPart;
        }

        // Empty or unknown tools were interrupted before producing any useful
        // display state. Removing them avoids polluting model history with
        // fabricated tool calls and prevents provider errors on resume.
        logIncompleteToolPartHandled({
          action: "dropped",
          part,
          context: options?.logContext,
        });
        return null; // Mark for removal in second pass
      }

      // Custom tool-xxx format uses state: "output-available" with output property
      // Convert result to output if it exists (legacy data migration)
      const output = part.output ?? part.result;
      const { result: _result, ...restPart } = part;
      return {
        ...restPart,
        state: "output-available",
        output,
      };
    }
    return part;
  });

  // Second pass: remove incomplete reasoning, removed tool parts, and their preceding step-starts
  const filteredParts: any[] = [];
  for (let i = 0; i < partsWithFixedTools.length; i++) {
    const part = partsWithFixedTools[i];

    // Skip tool parts marked for removal (interrupted before receiving input)
    if (part === null) {
      // Remove the step-start that immediately precedes this tool (if any)
      if (
        filteredParts.length > 0 &&
        filteredParts[filteredParts.length - 1].type === "step-start"
      ) {
        filteredParts.pop();
      }
      continue;
    }

    // Check if this is an incomplete reasoning part
    const isIncompleteReasoning =
      part.type === "reasoning" &&
      part.state !== "done" &&
      part.state !== undefined;

    if (isIncompleteReasoning) {
      // Remove the step-start that immediately precedes this reasoning (if any)
      if (
        filteredParts.length > 0 &&
        filteredParts[filteredParts.length - 1].type === "step-start"
      ) {
        filteredParts.pop();
      }
      // Skip adding this incomplete reasoning part
      continue;
    }

    filteredParts.push(part);
  }

  // Third pass: trim trailing incomplete steps that would become empty model messages.
  // When a stream is interrupted mid-reasoning (before producing text or tool calls),
  // the message ends with [step-start, reasoning, ...] but no text/tool content for that step.
  // convertToModelMessages() splits by step boundaries, creating an assistant model message
  // with only reasoning content, which providers can reject as an empty
  // assistant message.
  let lastStepStartIdx = -1;
  for (let i = filteredParts.length - 1; i >= 0; i--) {
    if (filteredParts[i].type === "step-start") {
      lastStepStartIdx = i;
      break;
    }
  }

  if (lastStepStartIdx >= 0) {
    const lastStepHasContent = filteredParts
      .slice(lastStepStartIdx + 1)
      .some((part: any) => {
        if (part.type === "text") return !!part.text?.trim();
        if (part.type?.startsWith("tool-") || part.type === "dynamic-tool")
          return true;
        if (part.type === "file") return true;
        // reasoning and step-start alone are not provider-visible content
        return false;
      });

    if (!lastStepHasContent) {
      return filteredParts.slice(0, lastStepStartIdx);
    }
  }

  return filteredParts;
}

/**
 * Applies fixIncompleteMessageParts to all assistant messages in a conversation.
 */
function fixIncompleteToolInvocations(messages: UIMessage[]): UIMessage[] {
  return messages.map((message) => {
    if (message.role !== "assistant" || !message.parts) {
      return message;
    }

    const fixedParts = fixIncompleteMessageParts(message.parts);
    const hasChanges =
      fixedParts.length !== message.parts.length ||
      fixedParts.some((part, i) => part !== message.parts[i]);

    return hasChanges ? { ...message, parts: fixedParts } : message;
  });
}

/**
 * Removes duplicate tool parts from messages.
 *
 * When a model calls an unavailable tool, both a custom `tool-{toolName}` part
 * AND a `dynamic-tool` part may be created with the same `toolCallId`.
 * This causes "tool call id is duplicated" errors from providers like Moonshot AI.
 *
 * This function removes `dynamic-tool` parts when there's already a matching
 * custom `tool-xxx` part with the same toolCallId.
 */
export function removeDuplicateToolParts(messages: UIMessage[]): UIMessage[] {
  return messages.map((message) => {
    if (message.role !== "assistant" || !message.parts) {
      return message;
    }

    // Collect toolCallIds from custom tool-xxx parts (excluding dynamic-tool)
    const customToolIds = new Set(
      message.parts
        .filter(
          (p: any) =>
            p.type?.startsWith("tool-") &&
            p.type !== "dynamic-tool" &&
            p.toolCallId,
        )
        .map((p: any) => p.toolCallId),
    );

    const metadata = message.metadata as Record<string, unknown> | undefined;
    const rawOriginalIndices = metadata?.hackeraiOriginalPartIndices;
    const originalIndices =
      Array.isArray(rawOriginalIndices) &&
      rawOriginalIndices.length === message.parts.length
        ? (rawOriginalIndices as number[])
        : undefined;

    // Filter out dynamic-tool parts that duplicate custom tool-xxx parts while
    // keeping any tracked original-message part coordinates aligned.
    const filteredParts: UIMessage["parts"] = [];
    const filteredOriginalIndices: number[] = [];
    for (let i = 0; i < message.parts.length; i++) {
      const p = message.parts[i] as any;
      if (p.type === "dynamic-tool" && customToolIds.has(p.toolCallId)) {
        continue; // Skip this duplicate
      }
      filteredParts.push(p);
      if (originalIndices) {
        filteredOriginalIndices.push(originalIndices[i]);
      }
    }

    if (filteredParts.length === message.parts.length) {
      return message;
    }
    return originalIndices
      ? {
          ...message,
          parts: filteredParts,
          metadata: {
            ...metadata,
            hackeraiOriginalPartIndices: filteredOriginalIndices,
          },
        }
      : { ...message, parts: filteredParts };
  });
}

const TERMINAL_PART_TYPES = new Set([
  "tool-run_terminal_cmd",
  "tool-interact_terminal_session",
]);

/**
 * Strips bulky UI-only fields from historical tool outputs before they're
 * fed back into the model context.
 *
 * Tools' own `toModelOutput` handles the current step's result, but
 * `convertToModelMessages` is called here without the tools registry, so
 * `toModelOutput` is bypassed for past results — we strip explicitly.
 *
 * - `tool-file` (read/edit/append): drops originalContent / modifiedContent
 * - `tool-update_note`: drops original / modified diff data
 * - `tool-run_terminal_cmd` / `tool-interact_terminal_session`: drops
 *   rawSnapshot and sessionSnapshot (sidebar xterm buffers) and callTiming
 *   (the model already has bounded `output`), and applies `agentCuts`. The
 *   stripper shared with Convex must not cut, because the approval reviewer
 *   reads those messages and needs the full `output`.
 */
function stripOriginalContentFromMessages(messages: UIMessage[]): UIMessage[] {
  return messages.map((message) => {
    if (message.role !== "assistant" || !message.parts) {
      return message;
    }

    let hasChanges = false;
    const cleanedParts = message.parts.map((part: any) => {
      const stripped = stripBulkyUiToolOutputFieldsFromPart(part);
      if (stripped.changed) hasChanges = true;
      const result = stripped.part?.output?.result;
      if (
        !TERMINAL_PART_TYPES.has(part?.type) ||
        !Array.isArray(result?.agentCuts)
      )
        return stripped.part;
      hasChanges = true;
      return {
        ...stripped.part,
        output: {
          ...stripped.part.output,
          result: terminalModelResult(result),
        },
      };
    });

    return hasChanges ? { ...message, parts: cleanedParts } : message;
  });
}

/**
 * Limits the number of image file parts across all messages to stay within provider limits.
 * Only counts image files — PDFs and other file types
 * are left untouched. Keeps the most recent images by removing the oldest ones first.
 */
export function limitImageParts(
  messages: UIMessage[],
  mode: ChatMode = "ask",
): UIMessage[] {
  const maxImagesPerConversation = getMaxFilesLimitForMode(mode);
  const imagePositions: Array<{ messageIndex: number; partIndex: number }> = [];

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg.parts) continue;
    (msg.parts as any[]).forEach((part: any, j) => {
      if (
        part.type === "file" &&
        part.mediaType &&
        isSupportedImageMediaType(part.mediaType)
      ) {
        imagePositions.push({ messageIndex: i, partIndex: j });
      }
    });
  }

  if (imagePositions.length <= maxImagesPerConversation) {
    return messages;
  }

  const removedCount = imagePositions.length - maxImagesPerConversation;
  console.log(
    `[limitImageParts] Removing ${removedCount} oldest image parts (${imagePositions.length} total, limit ${maxImagesPerConversation})`,
  );

  // Remove the oldest images, keep the last maxImagesPerConversation.
  const toRemove = new Set(
    imagePositions
      .slice(0, imagePositions.length - maxImagesPerConversation)
      .map(({ messageIndex, partIndex }) => `${messageIndex}:${partIndex}`),
  );

  return messages.map((msg, msgIdx) => {
    if (!msg.parts) return msg;

    const filteredParts = msg.parts.filter(
      (_, partIdx) => !toRemove.has(`${msgIdx}:${partIdx}`),
    );

    return filteredParts.length !== msg.parts.length
      ? { ...msg, parts: filteredParts }
      : msg;
  });
}

// isAnthropicModel is imported from @/lib/ai/providers.

/**
 * Strips providerMetadata from all parts in all messages.
 * Anthropic models require valid signatures on thinking blocks, and signatures
 * from other models (or different Anthropic models) cause "Invalid signature in
 * thinking block" 400 errors. Stripping providerMetadata removes these signatures.
 * Only applied for Anthropic models; other providers may need providerMetadata
 * for tool calling to work.
 */
function stripProviderMetadata(messages: UIMessage[]): UIMessage[] {
  return messages.map((message) => {
    if (!message.parts) return message;

    let hasChanges = false;
    const cleanedParts = message.parts.map((part: any) => {
      if (
        part.providerMetadata ||
        part.callProviderMetadata ||
        part.providerExecuted ||
        part.providerOptions
      ) {
        hasChanges = true;
        const {
          providerMetadata,
          callProviderMetadata,
          providerExecuted,
          providerOptions,
          ...rest
        } = part;
        return rest;
      }
      return part;
    });

    return hasChanges ? { ...message, parts: cleanedParts } : message;
  });
}

// UI-only part types that should not be sent to AI providers
const UI_ONLY_PART_TYPES = new Set([
  ...BACKEND_UI_ONLY_PART_TYPES,
  CONTEXT_USAGE_PART_TYPE,
  RETEST_REMINDER_PART_TYPE,
]);

/**
 * Filters out UI-only parts from a message that AI providers don't understand.
 */
const filterUIOnlyParts = <T extends { parts?: any[] }>(message: T): T => {
  if (!message.parts) return message;

  const filteredParts = message.parts.filter(
    (part: any) => !UI_ONLY_PART_TYPES.has(part.type),
  );

  // Only create new object if parts were actually filtered
  if (filteredParts.length === message.parts.length) return message;

  return { ...message, parts: filteredParts };
};

/**
 * Processes chat messages with moderation, truncation, and analytics
 */
export async function processChatMessages({
  messages,
  mode,
  userId,
  subscription,
  uploadBasePath,
  modelOverride,
  extraUsageAvailable = false,
  allowLocalDesktopFiles = false,
  auxiliaryVisionEnabled = false,
  directGlmVisionEnabled = false,
  chatId,
  triggerRunId,
  requestId,
}: {
  messages: UIMessage[];
  mode: ChatMode;
  userId: string;
  subscription: SubscriptionTier;
  uploadBasePath?: string;
  modelOverride?: SelectedModel;
  extraUsageAvailable?: boolean;
  allowLocalDesktopFiles?: boolean;
  auxiliaryVisionEnabled?: boolean;
  directGlmVisionEnabled?: boolean;
  chatId?: string;
  triggerRunId?: string;
  requestId?: string;
}) {
  const messagesWithoutOpenRouterReasoningMetadata =
    stripOpenRouterReasoningMetadataFromMessages(messages);

  // Filter out UI-only parts (data-summarization) that AI providers don't understand
  const messagesWithoutUIOnlyParts =
    messagesWithoutOpenRouterReasoningMetadata.map(filterUIOnlyParts);

  // Limit image parts before fetching URLs to avoid unnecessary S3 requests
  // Keep image attachment pruning aligned with the per-message upload cap.
  const messagesWithLimitedFiles = limitImageParts(
    messagesWithoutUIOnlyParts,
    mode,
  );

  // Moderation only inspects text parts of the last 3 retained user messages.
  // Overlap moderation with processMessageFiles only when every one of the
  // last 3 user messages has non-empty text and no file parts, guaranteeing
  // that file processing and empty-message cleanup cannot drop or alter any
  // turn in the moderation window.
  let canOverlapModeration = true;
  let userSeen = 0;
  for (
    let i = messagesWithLimitedFiles.length - 1;
    i >= 0 && userSeen < 3;
    i--
  ) {
    const msg = messagesWithLimitedFiles[i];
    if (msg?.role !== "user") continue;
    userSeen++;
    const parts = Array.isArray(msg.parts) ? msg.parts : [];
    const hasFilePart = parts.some((part: any) => part?.type === "file");
    const hasNonEmptyText = parts.some(
      (part: any) =>
        part?.type === "text" &&
        typeof part.text === "string" &&
        part.text.trim().length > 0,
    );
    if (hasFilePart || !hasNonEmptyText) {
      canOverlapModeration = false;
      break;
    }
  }

  const earlyModerationPromise = canOverlapModeration
    ? getModerationResult(messagesWithLimitedFiles, subscription !== "free")
    : null;

  // Process all file attachments: transform URLs, detect media/PDFs, and add document content
  const {
    messages: messagesWithUrls,
    sandboxFiles,
    ownerCheckedUserImageUrls,
  } = await processMessageFiles(
    messagesWithLimitedFiles,
    mode,
    userId,
    uploadBasePath,
    subscription,
    allowLocalDesktopFiles,
    { chatId, triggerRunId, requestId },
  );

  // Fix incomplete tool invocations and reasoning (from interrupted streams) before filtering.
  // This must happen BEFORE the empty-content filter because fixing incomplete parts can
  // remove tool invocations and step-starts, potentially leaving messages with no content.
  const messagesWithFixedTools = fixIncompleteToolInvocations(messagesWithUrls);

  // Filter out messages with empty parts or parts without meaningful content
  // This prevents provider errors for assistant messages with no visible content.
  const messagesWithContent = messagesWithFixedTools.filter((msg) => {
    if (!msg.parts || msg.parts.length === 0) return false;

    // For assistant messages, we need actual content (text or tool parts), not just reasoning/step-start.
    if (msg.role === "assistant") {
      return msg.parts.some((part: any) => {
        // Text parts need actual text content
        if (part.type === "text") return part.text?.trim().length > 0;
        // Tool parts are valid content
        if (part.type?.startsWith("tool-")) return true;
        // File parts are valid content
        if (part.type === "file") return !!part.url || !!part.fileId;
        // A steer the run read is the user's message, even before any output.
        if (isAgentSteerPart(part)) return true;
        // reasoning and step-start alone are NOT sufficient for assistant messages
        return false;
      });
    }

    // For user messages, check that at least one part has meaningful content
    return msg.parts.some((part: any) => {
      if (part.type === "text") return part.text?.trim().length > 0;
      if (part.type === "file") return !!part.url || !!part.fileId;
      // reasoning must have text content
      if (part.type === "reasoning") return !!part.text?.trim();
      // Keep other part types as they have implicit content
      return true;
    });
  });

  // Remove duplicate tool parts (dynamic-tool duplicates of tool-xxx parts)
  // This prevents "tool call id is duplicated" errors from providers
  const messagesWithoutDuplicates =
    removeDuplicateToolParts(messagesWithContent);
  const mediaAttachmentRouting = getMediaAttachmentRouting(
    messagesWithoutDuplicates,
  );

  // Select the appropriate model early so we can make model-aware decisions below
  const selectedModel = selectModel(
    mode,
    subscription,
    modelOverride,
    mediaAttachmentRouting.hasImage,
    mediaAttachmentRouting.hasPdf,
    {
      extraUsageAvailable,
      auxiliaryVisionEnabled,
      directGlmVisionEnabled,
    },
  );

  // Strip providerMetadata for Anthropic models to prevent cross-model signature errors.
  // Anthropic requires valid signatures on thinking blocks, and signatures from other
  // models (or different Anthropic models) cause "Invalid signature in thinking block"
  // 400 errors. Other providers may need providerMetadata for tool calling,
  // so we only strip it when targeting Anthropic.
  const sanitizedMessages = isAnthropicModel(selectedModel)
    ? stripProviderMetadata(messagesWithoutDuplicates)
    : messagesWithoutDuplicates;

  // Strip originalContent from file edit outputs (large data not needed by model)
  const cleanedMessages = stripOriginalContentFromMessages(sanitizedMessages);

  const moderationResult = await (earlyModerationPromise ??
    getModerationResult(cleanedMessages, subscription !== "free"));

  return {
    processedMessages: cleanedMessages,
    selectedModel,
    sandboxFiles,
    ownerCheckedUserImageUrls,
    moderationChecked: true,
    platformAuthorized: moderationResult.shouldUncensorResponse,
    allowsFreeAbliteration: moderationResult.allowsFreeAbliteration,
    moderationTiming: moderationResult.timing,
  };
}
