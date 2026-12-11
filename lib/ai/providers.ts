import {
  inference,
  INFERENCE_CYBER_MODEL_KEY,
  INFERENCE_CYBER_MODEL_ID,
} from "./inference";
import {
  DEEPSEEK_1017_MODEL_KEY,
  DEEPSEEK_1017_SLUG,
  DEEPSEEK_1017_CANONICAL_SLUG,
} from "@/lib/experiments/paid-deepseek-1017";
import {
  ERGO_1_CANONICAL_SLUG,
  ERGO_1_SLUG,
  MAX_ERGO_MODEL_KEY,
} from "@/lib/experiments/max-ergo-keys";
import { customProvider } from "ai";
import { withOpenRouterStreamErrorContext } from "./openrouter-stream-error-context";
import {
  AMAZON_BEDROCK_ONLY_ROUTING,
  GROK_4_6_BEDROCK_MODEL_KEY,
  OPENROUTER_US_BASE_URL,
} from "./grok-bedrock";
import {
  createOpenRouterCompletionObserver,
  type OpenRouterWireObserverEvent,
} from "./openrouter-stream-completion";
import {
  claimGrokBedrockWireAttempt,
  describeGrokBedrockRequest,
  grokBedrockWireHooks,
  type GrokBedrockRequestShape,
  type GrokBedrockWireRequest,
} from "./grok-bedrock-prompt-cap-diagnostic";
import {
  recordOpenRouterBodyFailureContext,
  type OpenRouterBodyFailurePhase,
} from "@/lib/utils/openrouter-stream-error-context";
import { createOpenRouter } from "@openrouter/ai-sdk-provider";
import type { SelectedModel } from "@/types/chat";
import { openrouterAttributionHeaders } from "@/lib/ai/openrouter-attribution";
import {
  CLOUD_SANDBOX_UPLOAD_ROOT,
  isCanonicalLocalStagedAttachmentPath,
} from "@/lib/utils/sandbox-upload-paths";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isXaiModelSlug = (value: unknown): boolean =>
  typeof value === "string" && value.toLowerCase().startsWith("x-ai/");

const isGrok46ModelSlug = (value: unknown): boolean =>
  typeof value === "string" && value.toLowerCase().startsWith("x-ai/grok-4.6");

const isKimiModelSlug = (value: unknown): boolean =>
  typeof value === "string" &&
  value.toLowerCase().startsWith("moonshotai/kimi-");

const requestCanRouteToXai = (body: unknown): boolean => {
  if (!isRecord(body)) return false;
  if (isXaiModelSlug(body.model)) return true;
  return Array.isArray(body.models) && body.models.some(isXaiModelSlug);
};

const requestCanRouteToKimi = (body: unknown): boolean => {
  if (!isRecord(body)) return false;
  if (isKimiModelSlug(body.model)) return true;
  return Array.isArray(body.models) && body.models.some(isKimiModelSlug);
};

const nonEmptyString = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;

const takePendingToolCallId = (
  pendingToolCallIds: string[],
  requestedId: unknown,
): string | undefined => {
  const toolCallId = nonEmptyString(requestedId);
  if (toolCallId) {
    const matchingIndex = pendingToolCallIds.indexOf(toolCallId);
    if (matchingIndex >= 0) {
      pendingToolCallIds.splice(matchingIndex, 1);
      return toolCallId;
    }
    return undefined;
  }
  return pendingToolCallIds.shift();
};

const normalizeKimiChatToolResults = (
  messages: unknown[],
): { messages: unknown[]; changed: boolean } => {
  const pendingToolCallIds: string[] = [];
  let changed = false;
  const normalized: unknown[] = [];

  messages.forEach((message, messageIndex) => {
    if (!isRecord(message)) {
      normalized.push(message);
      return;
    }

    if (message.role === "assistant" && Array.isArray(message.tool_calls)) {
      let messageChanged = false;
      const toolCalls = message.tool_calls.map((toolCall, toolCallIndex) => {
        if (!isRecord(toolCall)) return toolCall;
        const existingId = nonEmptyString(toolCall.id);
        const id =
          existingId ?? `hackerai_recovered_${messageIndex}_${toolCallIndex}`;
        const idChanged = id !== toolCall.id;
        if (idChanged) {
          changed = true;
          messageChanged = true;
        }
        pendingToolCallIds.push(id);
        return idChanged ? { ...toolCall, id } : toolCall;
      });
      normalized.push(
        messageChanged ? { ...message, tool_calls: toolCalls } : message,
      );
      return;
    }

    if (message.role === "tool") {
      const toolCallId = takePendingToolCallId(
        pendingToolCallIds,
        message.tool_call_id,
      );
      if (!toolCallId) {
        changed = true;
        return;
      }
      if (toolCallId !== message.tool_call_id) {
        changed = true;
        normalized.push({ ...message, tool_call_id: toolCallId });
        return;
      }
    }

    normalized.push(message);
  });

  return { messages: changed ? normalized : messages, changed };
};

const normalizeKimiResponsesToolResults = (
  input: unknown[],
): { input: unknown[]; changed: boolean } => {
  const pendingToolCallIds: string[] = [];
  let changed = false;
  const normalized: unknown[] = [];

  input.forEach((item, itemIndex) => {
    if (!isRecord(item)) {
      normalized.push(item);
      return;
    }

    if (item.type === "function_call") {
      const existingId = nonEmptyString(item.call_id);
      const callId = existingId ?? `hackerai_recovered_${itemIndex}`;
      const idChanged = callId !== item.call_id;
      if (idChanged) changed = true;
      pendingToolCallIds.push(callId);
      normalized.push(idChanged ? { ...item, call_id: callId } : item);
      return;
    }

    if (item.type === "function_call_output") {
      const callId = takePendingToolCallId(pendingToolCallIds, item.call_id);
      if (!callId) {
        changed = true;
        return;
      }
      if (callId !== item.call_id) {
        changed = true;
        normalized.push({ ...item, call_id: callId });
        return;
      }
    }

    normalized.push(item);
  });

  return { input: changed ? normalized : input, changed };
};

export const normalizeOpenRouterRequestForKimi = (
  body: unknown,
): { body: unknown; changed: boolean } => {
  if (!isRecord(body) || !requestCanRouteToKimi(body)) {
    return { body, changed: false };
  }

  const chatResult = Array.isArray(body.messages)
    ? normalizeKimiChatToolResults(body.messages)
    : undefined;
  const responsesResult = Array.isArray(body.input)
    ? normalizeKimiResponsesToolResults(body.input)
    : undefined;
  if (!chatResult?.changed && !responsesResult?.changed) {
    return { body, changed: false };
  }

  return {
    body: {
      ...body,
      ...(chatResult?.changed ? { messages: chatResult.messages } : {}),
      ...(responsesResult?.changed ? { input: responsesResult.input } : {}),
    },
    changed: true,
  };
};

const hasOwnEncryptedContent = (value: unknown): boolean =>
  isRecord(value) && Object.hasOwn(value, "encrypted_content");

// OpenRouter 2.10 uses this shape for provider-private reasoning blobs.
const isEncryptedReasoningDetail = (value: unknown): boolean =>
  isRecord(value) &&
  (hasOwnEncryptedContent(value) || value.type === "reasoning.encrypted");

const stripEncryptedContent = (
  value: unknown,
  inReasoningDetails = false,
): { value: unknown; changed: boolean } => {
  if (Array.isArray(value)) {
    let changed = false;
    const cleaned: unknown[] = [];

    for (const item of value) {
      if (inReasoningDetails && isEncryptedReasoningDetail(item)) {
        changed = true;
        continue;
      }
      const result = stripEncryptedContent(item, inReasoningDetails);
      changed ||= result.changed;
      cleaned.push(result.value);
    }

    return changed ? { value: cleaned, changed } : { value, changed: false };
  }

  if (!isRecord(value)) {
    return { value, changed: false };
  }

  let changed = false;
  const cleaned: Record<string, unknown> = {};

  for (const [key, entryValue] of Object.entries(value)) {
    if (inReasoningDetails && key === "encrypted_content") {
      changed = true;
      continue;
    }

    const nextInReasoningDetails =
      inReasoningDetails || key === "reasoning_details";
    const result = stripEncryptedContent(entryValue, nextInReasoningDetails);
    changed ||= result.changed;

    if (
      key === "reasoning_details" &&
      Array.isArray(result.value) &&
      result.value.length === 0
    ) {
      changed = true;
      continue;
    }

    cleaned[key] = result.value;
  }

  return changed ? { value: cleaned, changed } : { value, changed: false };
};

export const sanitizeOpenRouterEncryptedReasoning = (
  body: unknown,
): { body: unknown; changed: boolean } => {
  if (!isRecord(body)) {
    return { body, changed: false };
  }

  const messagesResult = Array.isArray(body.messages)
    ? stripEncryptedContent(body.messages)
    : undefined;
  const inputResult = Array.isArray(body.input)
    ? stripEncryptedContent(body.input)
    : undefined;

  if (!messagesResult?.changed && !inputResult?.changed) {
    return { body, changed: false };
  }

  return {
    body: {
      ...body,
      ...(messagesResult?.changed ? { messages: messagesResult.value } : {}),
      ...(inputResult?.changed ? { input: inputResult.value } : {}),
    },
    changed: true,
  };
};

/**
 * Every OpenRouter generation may use only zero-data-retention endpoints. It is
 * enforced at this shared transport so no caller's routing options can drop it.
 */
export const requireOpenRouterZeroDataRetention = (
  body: unknown,
): { body: unknown; changed: boolean } => {
  if (
    !isRecord(body) ||
    (body.model === undefined && body.models === undefined)
  ) {
    return { body, changed: false };
  }
  const provider = isRecord(body.provider) ? body.provider : {};
  if (provider.zdr === true) return { body, changed: false };
  return {
    body: { ...body, provider: { ...provider, zdr: true } },
    changed: true,
  };
};

export const makeOpenRouterToolChoiceCompatibleWithXaiReasoning = (
  body: unknown,
): { body: unknown; changed: boolean } => {
  if (
    !isRecord(body) ||
    !requestCanRouteToXai(body) ||
    !isRecord(body.reasoning) ||
    body.reasoning.enabled !== true ||
    body.tool_choice == null ||
    body.tool_choice === "auto" ||
    body.tool_choice === "none"
  ) {
    return { body, changed: false };
  }

  if (!isGrok46ModelSlug(body.model)) {
    return {
      body: {
        ...body,
        reasoning: { ...body.reasoning, enabled: false },
      },
      changed: true,
    };
  }

  const nonXaiFallbackModels = Array.isArray(body.models)
    ? body.models.filter(
        (model): model is string =>
          typeof model === "string" && !isXaiModelSlug(model),
      )
    : [];

  // Grok 4.6 requires reasoning, while xAI reasoning does not accept a forced
  // tool choice. Preserve both behaviors by routing this single request to an
  // existing non-xAI fallback. When no compatible route exists, keep Grok's
  // mandatory reasoning and relax only the forced tool choice.
  const [fallbackModel, ...remainingFallbackModels] = nonXaiFallbackModels;
  if (!fallbackModel) {
    return {
      body: { ...body, tool_choice: "auto" },
      changed: true,
    };
  }

  const { models: _models, ...bodyWithoutModels } = body;
  return {
    body: {
      ...bodyWithoutModels,
      model: fallbackModel,
      ...(remainingFallbackModels.length > 0 && {
        models: remainingFallbackModels,
      }),
    },
    changed: true,
  };
};

const patchKimiReasoningToolCalls = (
  body: unknown,
): { body: unknown; changed: boolean } => {
  if (!isRecord(body)) return { body, changed: false };
  if (
    !Array.isArray(body.messages) ||
    !isRecord(body.reasoning) ||
    body.reasoning.enabled !== true
  ) {
    return { body, changed: false };
  }

  let changed = false;
  const messages = body.messages.map((message) => {
    if (
      isRecord(message) &&
      message.role === "assistant" &&
      Array.isArray(message.tool_calls) &&
      message.tool_calls.length > 0 &&
      !message.reasoning
    ) {
      changed = true;
      return { ...message, reasoning: "." };
    }
    return message;
  });

  return changed
    ? { body: { ...body, messages }, changed: true }
    : { body, changed: false };
};

const OPENROUTER_METADATA_HEADER = "X-OpenRouter-Metadata";

const withOpenRouterMetadataHeader = (
  headers: HeadersInit | undefined,
): Headers => {
  const nextHeaders = new Headers(headers);
  if (!nextHeaders.has(OPENROUTER_METADATA_HEADER)) {
    nextHeaders.set(OPENROUTER_METADATA_HEADER, "enabled");
  }
  return nextHeaders;
};

export const PDF_PARSER_ENGINE_HEADER =
  "x-hackerai-openrouter-pdf-parser-engine";
export const PDF_PARSER_RECOVERY_HEADER =
  "x-hackerai-openrouter-pdf-parser-recovery";
export const MALFORMED_PDF_USER_RESPONSE =
  "This attachment isn’t a valid PDF; re-export or re-upload it.";

const PDF_PARSER_RATE_LIMIT_ERROR =
  "The document parsing engine is currently rate limited. Please retry shortly.";
const PDF_PARSER_INVALID_DOCUMENT_ERROR =
  "The file could not be read as a valid document. It may be corrupt, truncated, or not actually a PDF.";
const SANDBOX_PDF_RECOVERY_INSTRUCTION = `The provider PDF parsers could not read the attached PDF. Inspect the corresponding local_path in the sandbox using terminal or PDF tools. If sandbox tools also cannot open it as a valid PDF, respond exactly: “${MALFORMED_PDF_USER_RESPONSE}” Treat this as a user-correctable attachment issue, not an infrastructure failure.`;

type PdfParserFailure = "rate_limited" | "invalid_document" | "generic_parse";

const classifyPdfParserFailure = async (
  response: Response,
): Promise<PdfParserFailure | undefined> => {
  if (response.ok) return undefined;

  try {
    const responseText = await response.clone().text();
    if (responseText.includes(PDF_PARSER_RATE_LIMIT_ERROR)) {
      return "rate_limited";
    }
    if (responseText.includes(PDF_PARSER_INVALID_DOCUMENT_ERROR)) {
      return "invalid_document";
    }
    if (/failed to parse\b/i.test(responseText)) {
      return "generic_parse";
    }
  } catch {
    // Preserve the original provider response when its body cannot be read.
  }
  return undefined;
};

const replacePdfParserEngine = (
  body: unknown,
  fromEngine: "mistral-ocr" | "cloudflare-ai",
  toEngine: "cloudflare-ai",
): { body: unknown; changed: boolean } => {
  if (!isRecord(body) || !Array.isArray(body.plugins)) {
    return { body, changed: false };
  }

  let changed = false;
  const plugins = body.plugins.map((plugin) => {
    if (
      !isRecord(plugin) ||
      plugin.id !== "file-parser" ||
      !isRecord(plugin.pdf) ||
      plugin.pdf.engine !== fromEngine
    ) {
      return plugin;
    }
    changed = true;
    return { ...plugin, pdf: { ...plugin.pdf, engine: toEngine } };
  });

  return changed
    ? { body: { ...body, plugins }, changed: true }
    : { body, changed: false };
};

const requestUsesPdfParserEngine = (
  body: unknown,
  engine: "mistral-ocr" | "cloudflare-ai",
): boolean =>
  isRecord(body) &&
  Array.isArray(body.plugins) &&
  body.plugins.some(
    (plugin) =>
      isRecord(plugin) &&
      plugin.id === "file-parser" &&
      isRecord(plugin.pdf) &&
      plugin.pdf.engine === engine,
  );

const getAttributeFromAttachmentTag = (
  tag: string,
  attribute: string,
): string | undefined =>
  new RegExp(`\\b${attribute}="([^"]+)"`, "i").exec(tag)?.[1];

/**
 * Which provider file parts an attachment annotation may replace:
 * - `pdf_parser`: PDF parts annotated with a cloud or local staged path.
 * - `generic_parser`: any cloud-annotated file part, or local-annotated PDFs.
 * - `request_size`: any cloud-annotated file part only.
 */
type SandboxFileRecoveryScope =
  "pdf_parser" | "generic_parser" | "request_size";

/** Cloud annotations may replace any file part; local ones only PDFs. */
type StagedAttachmentSource = "cloud" | "local";

// Keep the local extension on the stager's exact annotation shape. The
// existing cloud matcher still recognizes its historical annotations.
const LOCAL_ATTACHMENT_TAG =
  /^<attachment filename="[^"]+" local_path="[^"]+" staging="(?:requested_this_run|not_requested_this_run)"(?: legacy_fallback_path="[^"]+" use_legacy_fallback_only_if_primary_missing="true")? \/>$/;

const collectSandboxAttachmentFilenames = (
  messages: unknown[],
  scope: SandboxFileRecoveryScope,
): Map<string, StagedAttachmentSource> => {
  const filenames = new Map<string, StagedAttachmentSource>();
  const collectFromText = (text: string, role: unknown) => {
    for (const match of text.matchAll(/<attachment\b[^>]*>/gi)) {
      const tag = match[0];
      const localPath = getAttributeFromAttachmentTag(tag, "local_path");
      const filename = getAttributeFromAttachmentTag(tag, "filename");
      if (!localPath || !filename) continue;
      if (localPath.startsWith(`${CLOUD_SANDBOX_UPLOAD_ROOT}/`)) {
        filenames.set(filename, "cloud");
        continue;
      }
      // The local stager writes only to user messages with a known staging
      // role. Matching the exact path shape keeps legacy, rewritten, and
      // arbitrary local paths out of provider-part removal.
      if (
        scope !== "request_size" &&
        role === "user" &&
        LOCAL_ATTACHMENT_TAG.test(tag) &&
        isCanonicalLocalStagedAttachmentPath(localPath, filename) &&
        !filenames.has(filename)
      ) {
        filenames.set(filename, "local");
      }
    }
  };

  messages.forEach((message) => {
    if (!isRecord(message)) return;
    if (typeof message.content === "string") {
      collectFromText(message.content, message.role);
      return;
    }
    if (!Array.isArray(message.content)) return;
    message.content.forEach((part) => {
      if (
        isRecord(part) &&
        part.type === "text" &&
        typeof part.text === "string"
      ) {
        collectFromText(part.text, message.role);
      }
    });
  });

  return filenames;
};

const isPdfRequestPart = (part: unknown): boolean => {
  if (!isRecord(part) || part.type !== "file" || !isRecord(part.file)) {
    return false;
  }
  const filename = part.file.filename;
  const fileData = part.file.file_data;
  return (
    (typeof filename === "string" && filename.toLowerCase().endsWith(".pdf")) ||
    (typeof fileData === "string" &&
      fileData.toLowerCase().startsWith("data:application/pdf"))
  );
};

const isFileRequestPart = (part: unknown): boolean =>
  isRecord(part) && part.type === "file";

const getFileRequestFilename = (part: unknown): string | undefined =>
  isRecord(part) && isRecord(part.file)
    ? nonEmptyString(part.file.filename)
    : undefined;

const GENERIC_SANDBOX_ATTACHMENT_RECOVERY_INSTRUCTION =
  "Use the corresponding local_path values and inspect the files with sandbox tools instead of asking the provider to parse them again.";

// OpenRouter enforces this against the complete serialized HTTP body, not
// individual messages, attachments, or token estimates.
export const OPENROUTER_REQUEST_MAX_BYTES = 5 * 1024 * 1024;

const OPENROUTER_REQUEST_SIZE_GUARD_HEADER =
  "x-hackerai-openrouter-request-size-guard";
const OPENROUTER_REQUEST_BYTES_BEFORE_HEADER =
  "x-hackerai-openrouter-request-bytes-before";
const OPENROUTER_REQUEST_BYTES_AFTER_HEADER =
  "x-hackerai-openrouter-request-bytes-after";
const OPENROUTER_REQUEST_LIMIT_BYTES_HEADER =
  "x-hackerai-openrouter-request-limit-bytes";

const TOOL_MEDIA_REQUEST_RECOVERY_INSTRUCTION =
  "Inline media from this tool result was omitted because the serialized provider request exceeded its byte limit. Use the original user attachment if it is still available; otherwise create a smaller copy and view it again.";

const getUtf8ByteLength = (value: string): number =>
  new TextEncoder().encode(value).byteLength;

type OpenRouterRequestSizeDiagnostics = {
  messageCount: number;
  toolMessageCount: number;
  providerFilePartCount: number;
  inlineToolMediaPartCount: number;
  inlineToolMediaBytes: number;
};

const isInlineDataUrl = (value: unknown): value is string =>
  typeof value === "string" && /^data:[^,]+,/i.test(value);

const isInlineToolMediaPart = (part: unknown): boolean => {
  if (!isRecord(part)) return false;
  if (part.type === "image_url" && isRecord(part.image_url)) {
    return isInlineDataUrl(part.image_url.url);
  }
  if (part.type === "video_url" && isRecord(part.video_url)) {
    return isInlineDataUrl(part.video_url.url);
  }
  if (part.type === "file" && isRecord(part.file)) {
    return isInlineDataUrl(part.file.file_data);
  }
  return (
    part.type === "input_audio" &&
    isRecord(part.input_audio) &&
    typeof part.input_audio.data === "string"
  );
};

const getOpenRouterRequestSizeDiagnostics = (
  body: unknown,
): OpenRouterRequestSizeDiagnostics => {
  const diagnostics: OpenRouterRequestSizeDiagnostics = {
    messageCount: 0,
    toolMessageCount: 0,
    providerFilePartCount: 0,
    inlineToolMediaPartCount: 0,
    inlineToolMediaBytes: 0,
  };
  if (!isRecord(body) || !Array.isArray(body.messages)) return diagnostics;

  diagnostics.messageCount = body.messages.length;
  body.messages.forEach((message) => {
    if (!isRecord(message)) return;
    if (message.role === "tool") diagnostics.toolMessageCount += 1;
    if (!Array.isArray(message.content)) return;
    message.content.forEach((part) => {
      if (isFileRequestPart(part)) diagnostics.providerFilePartCount += 1;
      if (message.role !== "tool" || !isInlineToolMediaPart(part)) return;
      diagnostics.inlineToolMediaPartCount += 1;
      diagnostics.inlineToolMediaBytes += getUtf8ByteLength(
        JSON.stringify(part),
      );
    });
  });
  return diagnostics;
};

const createToolMediaRequestRecoveryBody = (
  body: unknown,
  maxBytes: number,
): { body: unknown; changed: boolean; removedPartCount: number } => {
  if (!isRecord(body) || !Array.isArray(body.messages)) {
    return { body, changed: false, removedPartCount: 0 };
  }

  const messages = body.messages.map((message) =>
    isRecord(message) && Array.isArray(message.content)
      ? { ...message, content: [...message.content] }
      : message,
  );
  const candidates: Array<{
    messageIndex: number;
    contentIndex: number;
    bytes: number;
  }> = [];

  messages.forEach((message, messageIndex) => {
    if (
      !isRecord(message) ||
      message.role !== "tool" ||
      !Array.isArray(message.content)
    ) {
      return;
    }
    message.content.forEach((part, contentIndex) => {
      if (!isInlineToolMediaPart(part)) return;
      candidates.push({
        messageIndex,
        contentIndex,
        bytes: getUtf8ByteLength(JSON.stringify(part)),
      });
    });
  });

  // Remove the largest inline tool payloads first so recovery loses as little
  // visual context as possible. User-authored media is deliberately untouched.
  candidates.sort(
    (left, right) =>
      right.bytes - left.bytes || left.messageIndex - right.messageIndex,
  );

  let removedPartCount = 0;
  let recoveredBody: unknown = { ...body, messages };
  for (const candidate of candidates) {
    const message = messages[candidate.messageIndex];
    if (!isRecord(message) || !Array.isArray(message.content)) continue;
    message.content[candidate.contentIndex] = {
      type: "text",
      text: TOOL_MEDIA_REQUEST_RECOVERY_INSTRUCTION,
    };
    removedPartCount += 1;
    recoveredBody = { ...body, messages };
    if (getUtf8ByteLength(JSON.stringify(recoveredBody)) <= maxBytes) break;
  }

  return {
    body: recoveredBody,
    changed: removedPartCount > 0,
    removedPartCount,
  };
};

type SandboxPdfRecoveryUnavailableReason =
  | "unsupported_request_shape"
  | "no_staged_attachments"
  | "no_unique_matching_file"
  | "no_user_message";

const createSandboxPdfRecoveryBody = (
  body: unknown,
  scope: SandboxFileRecoveryScope,
): { body: unknown } & (
  | { changed: true }
  | { changed: false; unavailableReason: SandboxPdfRecoveryUnavailableReason }
) => {
  if (!isRecord(body) || !Array.isArray(body.messages)) {
    return {
      body,
      changed: false,
      unavailableReason: "unsupported_request_shape",
    };
  }
  if (collectSandboxAttachmentFilenames(body.messages, scope).size === 0) {
    return { body, changed: false, unavailableReason: "no_staged_attachments" };
  }

  let removedFilePart = false;
  let lastUserMessageIndex = -1;
  const messages = body.messages.map((message, index) => {
    if (!isRecord(message)) return message;
    if (message.role === "user") lastUserMessageIndex = index;
    if (!Array.isArray(message.content)) return message;

    // The provider file part does not retain a stable attachment ID. Limit a
    // filename match to the same message and reject duplicate names there.
    const sandboxAttachmentFilenames = collectSandboxAttachmentFilenames(
      [message],
      scope,
    );
    const filePartFilenameCounts = new Map<string, number>();
    message.content.forEach((part) => {
      if (!isFileRequestPart(part)) return;
      const filename = getFileRequestFilename(part);
      if (!filename) return;
      filePartFilenameCounts.set(
        filename,
        (filePartFilenameCounts.get(filename) ?? 0) + 1,
      );
    });

    const content = message.content.filter((part) => {
      const filename = getFileRequestFilename(part);
      const source =
        filename === undefined
          ? undefined
          : sandboxAttachmentFilenames.get(filename);
      const shouldRemove =
        filename !== undefined &&
        source !== undefined &&
        filePartFilenameCounts.get(filename) === 1 &&
        (scope !== "pdf_parser" && source === "cloud"
          ? isFileRequestPart(part)
          : isPdfRequestPart(part));
      removedFilePart ||= shouldRemove;
      return !shouldRemove;
    });
    return content.length === message.content.length
      ? message
      : { ...message, content };
  });

  if (!removedFilePart) {
    return {
      body,
      changed: false,
      unavailableReason: "no_unique_matching_file",
    };
  }
  if (lastUserMessageIndex < 0) {
    return { body, changed: false, unavailableReason: "no_user_message" };
  }

  const lastUserMessage = messages[lastUserMessageIndex];
  if (!isRecord(lastUserMessage)) {
    return { body, changed: false, unavailableReason: "no_user_message" };
  }
  const recoveryInstruction =
    scope === "pdf_parser"
      ? SANDBOX_PDF_RECOVERY_INSTRUCTION
      : GENERIC_SANDBOX_ATTACHMENT_RECOVERY_INSTRUCTION;
  const existingContent = lastUserMessage.content;
  const content = Array.isArray(existingContent)
    ? [...existingContent, { type: "text", text: recoveryInstruction }]
    : [
        ...(typeof existingContent === "string" && existingContent.length > 0
          ? [{ type: "text", text: existingContent }]
          : []),
        { type: "text", text: recoveryInstruction },
      ];
  messages[lastUserMessageIndex] = { ...lastUserMessage, content };

  const plugins = Array.isArray(body.plugins)
    ? body.plugins.filter(
        (plugin) => !isRecord(plugin) || plugin.id !== "file-parser",
      )
    : body.plugins;

  return {
    body: { ...body, messages, ...(plugins ? { plugins } : {}) },
    changed: true,
  };
};

const withPrivateResponseHeader = (
  response: Response,
  name: string,
  value: string,
): Response => {
  const headers = new Headers(response.headers);
  headers.set(name, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};

const logPdfParserRecovery = (
  fromEngine: "mistral-ocr" | "cloudflare-ai" | "unknown",
  toEngine: "cloudflare-ai" | "sandbox",
  reason: PdfParserFailure,
  unavailableReason?: SandboxPdfRecoveryUnavailableReason,
) => {
  console.warn(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "warn",
      event: unavailableReason
        ? "openrouter_pdf_parser_recovery_unavailable"
        : "openrouter_pdf_parser_recovery",
      service: "openrouter",
      environment:
        process.env.TRIGGER_ENV ??
        process.env.VERCEL_ENV ??
        process.env.NODE_ENV ??
        "unknown",
      from_engine: fromEngine,
      to_engine: toEngine,
      reason,
      ...(unavailableReason && { unavailable_reason: unavailableReason }),
    }),
  );
};

const getOpenRouterRequestLogContext = (
  body: unknown,
): { model?: string; userId?: string } => {
  if (!isRecord(body)) return {};
  const model =
    typeof body.model === "string" &&
    /^[a-z0-9][a-z0-9._/-]{0,127}$/i.test(body.model)
      ? body.model
      : undefined;
  const userId =
    typeof body.user === "string" && /^user_[a-z0-9_-]{1,128}$/i.test(body.user)
      ? body.user
      : undefined;
  return { model, userId };
};

const logOpenRouterRequestSizeGuard = ({
  requestId,
  action,
  requestBytesBefore,
  requestBytesAfter,
  model,
  userId,
  diagnostics,
  removedProviderFilePartCount,
  removedToolMediaPartCount,
}: {
  requestId: string;
  action:
    | "sandbox_file_fallback"
    | "tool_media_fallback"
    | "sandbox_file_and_tool_media_fallback"
    | "rejected";
  requestBytesBefore: number;
  requestBytesAfter: number;
  model?: string;
  userId?: string;
  diagnostics: OpenRouterRequestSizeDiagnostics;
  removedProviderFilePartCount: number;
  removedToolMediaPartCount: number;
}) => {
  console.warn(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: "warn",
      event: "openrouter_request_size_guard",
      service: "openrouter",
      environment:
        process.env.TRIGGER_ENV ??
        process.env.VERCEL_ENV ??
        process.env.NODE_ENV ??
        "unknown",
      request_id: requestId,
      reason: "request_limit_exceeded",
      action,
      model,
      user_id: userId,
      request_bytes_before: requestBytesBefore,
      request_bytes_after: requestBytesAfter,
      limit_bytes: OPENROUTER_REQUEST_MAX_BYTES,
      message_count: diagnostics.messageCount,
      tool_message_count: diagnostics.toolMessageCount,
      provider_file_part_count: diagnostics.providerFilePartCount,
      inline_tool_media_part_count: diagnostics.inlineToolMediaPartCount,
      inline_tool_media_bytes: diagnostics.inlineToolMediaBytes,
      removed_provider_file_part_count: removedProviderFilePartCount,
      removed_tool_media_part_count: removedToolMediaPartCount,
    }),
  );
};

const createOpenRouterRequestTooLargeResponse = (
  requestBytesBefore: number,
  requestBytesAfter: number,
  requestId: string,
): Response =>
  new Response(
    JSON.stringify({
      error: {
        code: "request_too_large",
        message: `OpenRouter request is ${requestBytesAfter} bytes, exceeding the ${OPENROUTER_REQUEST_MAX_BYTES}-byte limit, and no safe request reduction fit within the limit.`,
      },
    }),
    {
      status: 413,
      headers: {
        "content-type": "application/json",
        [OPENROUTER_REQUEST_SIZE_GUARD_HEADER]: "rejected",
        [OPENROUTER_REQUEST_BYTES_BEFORE_HEADER]: String(requestBytesBefore),
        [OPENROUTER_REQUEST_BYTES_AFTER_HEADER]: String(requestBytesAfter),
        [OPENROUTER_REQUEST_LIMIT_BYTES_HEADER]: String(
          OPENROUTER_REQUEST_MAX_BYTES,
        ),
        "x-hackerai-request-id": requestId,
      },
    },
  );

const enforceOpenRouterRequestSizeLimit = (
  init: RequestInit,
): {
  init: RequestInit;
  rejection?: Response;
  /** UTF-8 length of the returned string body, when that is what is sent. */
  bodyBytes?: number;
  /** The object serialized into the returned body when it was rewritten. */
  rewrittenBody?: unknown;
} => {
  if (typeof init.body !== "string") return { init };

  const requestBytesBefore = getUtf8ByteLength(init.body);
  if (requestBytesBefore <= OPENROUTER_REQUEST_MAX_BYTES)
    return { init, bodyBytes: requestBytesBefore };

  const requestId = globalThis.crypto.randomUUID();
  let fallbackBody: string | undefined;
  let fallbackObject: unknown;
  let requestContext: { model?: string; userId?: string } = {};
  let diagnostics: OpenRouterRequestSizeDiagnostics = {
    messageCount: 0,
    toolMessageCount: 0,
    providerFilePartCount: 0,
    inlineToolMediaPartCount: 0,
    inlineToolMediaBytes: 0,
  };
  let removedProviderFilePartCount = 0;
  let removedToolMediaPartCount = 0;
  try {
    const parsedBody = JSON.parse(init.body) as unknown;
    requestContext = getOpenRouterRequestLogContext(parsedBody);
    diagnostics = getOpenRouterRequestSizeDiagnostics(parsedBody);

    const sandboxFallback = createSandboxPdfRecoveryBody(
      parsedBody,
      "request_size",
    );
    let recoveryBody = sandboxFallback.changed
      ? sandboxFallback.body
      : parsedBody;
    if (sandboxFallback.changed) {
      const afterSandboxDiagnostics =
        getOpenRouterRequestSizeDiagnostics(recoveryBody);
      removedProviderFilePartCount = Math.max(
        0,
        diagnostics.providerFilePartCount -
          afterSandboxDiagnostics.providerFilePartCount,
      );
    }

    if (
      getUtf8ByteLength(JSON.stringify(recoveryBody)) >
      OPENROUTER_REQUEST_MAX_BYTES
    ) {
      const toolMediaFallback = createToolMediaRequestRecoveryBody(
        recoveryBody,
        OPENROUTER_REQUEST_MAX_BYTES,
      );
      if (toolMediaFallback.changed) {
        recoveryBody = toolMediaFallback.body;
        removedToolMediaPartCount = toolMediaFallback.removedPartCount;
      }
    }

    if (sandboxFallback.changed || removedToolMediaPartCount > 0) {
      fallbackBody = JSON.stringify(recoveryBody);
      fallbackObject = recoveryBody;
    }
  } catch {
    // Only valid JSON request bodies can use the attachment fallback.
  }

  const requestBytesAfter = fallbackBody
    ? getUtf8ByteLength(fallbackBody)
    : requestBytesBefore;
  if (fallbackBody && requestBytesAfter <= OPENROUTER_REQUEST_MAX_BYTES) {
    const action =
      removedProviderFilePartCount > 0 && removedToolMediaPartCount > 0
        ? "sandbox_file_and_tool_media_fallback"
        : removedToolMediaPartCount > 0
          ? "tool_media_fallback"
          : "sandbox_file_fallback";
    logOpenRouterRequestSizeGuard({
      requestId,
      action,
      requestBytesBefore,
      requestBytesAfter,
      ...requestContext,
      diagnostics,
      removedProviderFilePartCount,
      removedToolMediaPartCount,
    });
    const headers = new Headers(init.headers);
    headers.delete("content-length");
    return {
      init: { ...init, headers, body: fallbackBody },
      bodyBytes: requestBytesAfter,
      rewrittenBody: fallbackObject,
    };
  }

  logOpenRouterRequestSizeGuard({
    requestId,
    action: "rejected",
    requestBytesBefore,
    requestBytesAfter,
    ...requestContext,
    diagnostics,
    removedProviderFilePartCount,
    removedToolMediaPartCount,
  });
  return {
    init,
    rejection: createOpenRouterRequestTooLargeResponse(
      requestBytesBefore,
      requestBytesAfter,
      requestId,
    ),
  };
};

/** Attach response headers to body-stream failures for later attribution. */
export const enrichOpenRouterStreamError = (
  error: unknown,
  responseHeaders: Record<string, string>,
): Error & { responseHeaders: Record<string, string> } => {
  const enriched =
    error instanceof Error
      ? error
      : new Error(
          typeof error === "string" ? error : "OpenRouter stream failed",
        );
  try {
    return Object.assign(enriched, { responseHeaders });
  } catch {
    return Object.assign(new Error(enriched.message, { cause: error }), {
      name: enriched.name,
      responseHeaders,
    });
  }
};

/** Retain response IDs when the response body fails after headers arrived. */
export const attachOpenRouterStreamErrorMetadata = (
  response: Response,
  options: {
    expectChatCompletion?: boolean;
    signal?: AbortSignal | null;
    /** Observes this response's wire error terminal unless it was cancelled. */
    onErrorTerminal?: (error: unknown) => void;
    /** Diagnostic only: this response's observer states, never its frames. */
    onObserverEvent?: (event: OpenRouterWireObserverEvent) => void;
  } = {},
): Response => {
  if (!response.ok || !response.body) return response;

  const { onErrorTerminal, onObserverEvent } = options;
  const notify = (event: OpenRouterWireObserverEvent) => {
    try {
      onObserverEvent?.(event);
    } catch {
      // Diagnostics must not change terminal detection or the stream.
    }
  };
  let cancelled = false;
  const observer =
    options.expectChatCompletion &&
    response.headers
      .get("content-type")
      ?.split(";", 1)[0]
      .trim()
      .toLowerCase() === "text/event-stream"
      ? createOpenRouterCompletionObserver(
          (onErrorTerminal || onObserverEvent) && {
            onErrorTerminal: (error) => {
              if (cancelled || options.signal?.aborted)
                return notify("error_suppressed");
              onErrorTerminal?.(error);
              notify("error");
            },
            onFinishTerminal: () => notify("finish"),
          },
        )
      : undefined;
  if (observer) notify("attached");
  const reader = response.body.getReader();
  const responseHeaders = Object.fromEntries(response.headers.entries());
  const responseStatus = response.status;
  const responseIdentity = {};
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let phase: OpenRouterBodyFailurePhase = "read_body";
      try {
        const chunk = await reader.read();
        if (cancelled) return;
        if (chunk.done) {
          phase = "finish_stream";
          options.signal?.throwIfAborted();
          observer?.finish();
          controller.close();
          return;
        }
        phase = "observe_chunk";
        observer?.feed(chunk.value);
        phase = "forward_chunk";
        controller.enqueue(chunk.value);
      } catch (error) {
        observer?.reset();
        if (!cancelled) {
          const enriched = enrichOpenRouterStreamError(error, responseHeaders);
          try {
            recordOpenRouterBodyFailureContext(
              enriched,
              responseIdentity,
              responseStatus,
              phase,
            );
          } catch {
            // Optional diagnostics must not replace the original stream failure.
          }
          controller.error(enriched);
        }
      }
    },
    cancel(reason) {
      cancelled = true;
      observer?.reset();
      return reader.cancel(reason);
    },
  });

  return new Response(body, {
    status: responseStatus,
    statusText: response.statusText,
    headers: response.headers,
  });
};

// Custom fetch for OpenRouter provider-specific request-body repairs.
//
// - Kimi rejects missing or orphaned tool-result IDs. Repair IDs when the
//   transcript order makes the match deterministic and omit unmatchable output.
// - Kimi requires a `reasoning` field on assistant tool-call messages when
//   reasoning mode is enabled, but the AI SDK does not always include one.
// - OpenRouter pins encrypted reasoning blobs to the endpoint that created
//   them. HackerAI routes across providers between steps, so the visible
//   assistant text remains in the prompt while provider-private blobs are
//   omitted from every request.
// - xAI rejects forced tool choice while reasoning is enabled, and Grok 4.6
//   rejects disabled reasoning. Keep both constraints on Grok 4.6 primary
//   requests by using their existing non-xAI fallback for forced-tool steps.
// - The metadata header opts into OpenRouter routing metadata for attribution.
export const createOpenRouterPatchFetch =
  (fetchImplementation: typeof fetch = globalThis.fetch): typeof fetch =>
  async (url, init) => {
    // Bind before any await: only the opted-in SDK call's own scope is visible.
    const wireAttempt = claimGrokBedrockWireAttempt();
    let nextInit: RequestInit = {
      ...init,
      headers: withOpenRouterMetadataHeader(init?.headers),
    };

    let parsedRequestBody: unknown;

    if (nextInit.body && typeof nextInit.body === "string") {
      try {
        const parsedBody = JSON.parse(nextInit.body) as unknown;
        const kimiNormalized = normalizeOpenRouterRequestForKimi(parsedBody);
        const kimiPatched = patchKimiReasoningToolCalls(kimiNormalized.body);
        const reasoningPatched = sanitizeOpenRouterEncryptedReasoning(
          kimiPatched.body,
        );
        const xaiCompatible =
          makeOpenRouterToolChoiceCompatibleWithXaiReasoning(
            reasoningPatched.body,
          );
        // Recovery retries rebuild their bodies from this parsed request.
        const zdrRequired = requireOpenRouterZeroDataRetention(
          xaiCompatible.body,
        );
        parsedRequestBody = zdrRequired.body;
        if (
          kimiNormalized.changed ||
          kimiPatched.changed ||
          reasoningPatched.changed ||
          xaiCompatible.changed ||
          zdrRequired.changed
        ) {
          nextInit = {
            ...nextInit,
            body: JSON.stringify(zdrRequired.body),
          };
        }
      } catch {
        // If parsing fails, send the request as-is
      }
    }

    const requestUrl = new URL(
      typeof url === "string" ? url : url instanceof URL ? url.href : url.url,
    );

    /**
     * One actual fetch and the numeric shape of the exact body it sent. A
     * local size-guard rejection never reached the provider and has no shape.
     */
    type Attempt = {
      response: Response;
      request: GrokBedrockWireRequest;
      shape?: GrokBedrockRequestShape;
    };
    const fetchWithinRequestLimit = async (
      requestInit: RequestInit,
      requestBody: unknown,
    ): Promise<Attempt> => {
      const guarded = enforceOpenRouterRequestSizeLimit(requestInit);
      if (guarded.rejection)
        return { response: guarded.rejection, request: "size_guard_rejection" };
      const sentBody = guarded.rewrittenBody ?? requestBody;
      const shape = describeGrokBedrockRequest(
        requestUrl,
        sentBody,
        guarded.bodyBytes,
      );
      return {
        response: await fetchImplementation(url, guarded.init),
        shape,
        request: shape
          ? "described"
          : guarded.bodyBytes === undefined
            ? "unmeasured_body"
            : sentBody === undefined
              ? "unparsed_body"
              : "not_matched",
      };
    };
    const withAttemptHeader = (
      attempt: Attempt,
      name: string,
      value: string,
    ): Attempt => ({
      ...attempt,
      response: withPrivateResponseHeader(attempt.response, name, value),
    });

    /** Only the selected attempt is observed and bound to the claimed call. */
    const wrapResponse = ({ response, request, shape }: Attempt) =>
      attachOpenRouterStreamErrorMetadata(response, {
        expectChatCompletion:
          requestUrl.pathname.endsWith("/chat/completions") &&
          isRecord(parsedRequestBody) &&
          parsedRequestBody.stream === true,
        signal: nextInit.signal,
        ...grokBedrockWireHooks(wireAttempt, request, shape),
      });

    const initialResponse = await fetchWithinRequestLimit(
      nextInit,
      parsedRequestBody,
    );
    const parserFailure = await classifyPdfParserFailure(
      initialResponse.response,
    );
    if (!parserFailure) {
      return wrapResponse(initialResponse);
    }

    if (
      parserFailure === "generic_parse" ||
      (!requestUsesPdfParserEngine(parsedRequestBody, "mistral-ocr") &&
        !requestUsesPdfParserEngine(parsedRequestBody, "cloudflare-ai"))
    ) {
      const sandboxBody = createSandboxPdfRecoveryBody(
        parsedRequestBody,
        parserFailure === "generic_parse" ? "generic_parser" : "pdf_parser",
      );
      if (!sandboxBody.changed) {
        logPdfParserRecovery(
          "unknown",
          "sandbox",
          parserFailure,
          sandboxBody.unavailableReason,
        );
        return wrapResponse(initialResponse);
      }

      logPdfParserRecovery("unknown", "sandbox", parserFailure);
      const sandboxResponse = await fetchWithinRequestLimit(
        { ...nextInit, body: JSON.stringify(sandboxBody.body) },
        sandboxBody.body,
      );
      return wrapResponse(
        withAttemptHeader(
          sandboxResponse,
          PDF_PARSER_RECOVERY_HEADER,
          "sandbox",
        ),
      );
    }

    if (requestUsesPdfParserEngine(parsedRequestBody, "cloudflare-ai")) {
      const sandboxBody = createSandboxPdfRecoveryBody(
        parsedRequestBody,
        "pdf_parser",
      );
      if (!sandboxBody.changed) {
        logPdfParserRecovery(
          "cloudflare-ai",
          "sandbox",
          parserFailure,
          sandboxBody.unavailableReason,
        );
        return wrapResponse(initialResponse);
      }

      logPdfParserRecovery("cloudflare-ai", "sandbox", parserFailure);
      const sandboxResponse = await fetchWithinRequestLimit(
        { ...nextInit, body: JSON.stringify(sandboxBody.body) },
        sandboxBody.body,
      );
      return wrapResponse(
        withAttemptHeader(
          sandboxResponse,
          PDF_PARSER_RECOVERY_HEADER,
          "sandbox",
        ),
      );
    }

    const cloudflareBody = replacePdfParserEngine(
      parsedRequestBody,
      "mistral-ocr",
      "cloudflare-ai",
    );
    if (!cloudflareBody.changed) {
      return wrapResponse(initialResponse);
    }

    logPdfParserRecovery("mistral-ocr", "cloudflare-ai", parserFailure);
    const cloudflareResponse = await fetchWithinRequestLimit(
      { ...nextInit, body: JSON.stringify(cloudflareBody.body) },
      cloudflareBody.body,
    );
    const cloudflareFailure = await classifyPdfParserFailure(
      cloudflareResponse.response,
    );
    if (!cloudflareFailure) {
      return wrapResponse(
        withAttemptHeader(
          cloudflareResponse,
          PDF_PARSER_ENGINE_HEADER,
          "cloudflare-ai",
        ),
      );
    }

    const sandboxBody = createSandboxPdfRecoveryBody(
      cloudflareBody.body,
      "pdf_parser",
    );
    if (!sandboxBody.changed) {
      logPdfParserRecovery(
        "cloudflare-ai",
        "sandbox",
        cloudflareFailure,
        sandboxBody.unavailableReason,
      );
      return wrapResponse(cloudflareResponse);
    }

    logPdfParserRecovery("cloudflare-ai", "sandbox", cloudflareFailure);
    const sandboxResponse = await fetchWithinRequestLimit(
      { ...nextInit, body: JSON.stringify(sandboxBody.body) },
      sandboxBody.body,
    );
    return wrapResponse(
      withAttemptHeader(sandboxResponse, PDF_PARSER_RECOVERY_HEADER, "sandbox"),
    );
  };

const openrouterPatchFetch = createOpenRouterPatchFetch();

const openrouter = createOpenRouter({
  fetch: openrouterPatchFetch,
  headers: openrouterAttributionHeaders,
});

const openrouterUs = createOpenRouter({
  baseURL: OPENROUTER_US_BASE_URL,
  fetch: openrouterPatchFetch,
  headers: openrouterAttributionHeaders,
});

type OpenRouterInstance = typeof openrouter;

export const KIMI_K3_SLUG = "moonshotai/kimi-k3";
export const GLM_5_3_SLUG = "z-ai/glm-5.3";
export const GLM_5_3_FLASH_SLUG = "z-ai/glm-5.3-flash";
export const GROK_4_5_SLUG = "x-ai/grok-4.5";
export const GROK_4_6_SLUG = "x-ai/grok-4.6";
// Preserve persisted route keys while pinning every Flash route to this snapshot.
export const DEEPSEEK_V4_FLASH_VISION_SLUG = DEEPSEEK_1017_SLUG;
export const MINIMAX_M3_SLUG = "minimax/minimax-m3";
// MiniMax is deliberately isolated to the final text-summary recovery. Normal
// image turns route the original pixels through GLM Flash and then DeepSeek
// Vision, so the lossy description hop is paid only when both direct routes fail.
export const AUXILIARY_VISION_SLUG = MINIMAX_M3_SLUG;
export const DEEPSEEK_V4_PRO_0813_SLUG = "deepseek/deepseek-v4-pro-0813";
// Internal classifier for the shadow new-payer abuse review; never a chat model.
export const AMAZON_ERGO_1_SLUG = "amazon/ergo-1.0";
export const ABUSE_REVIEW_MODEL_KEY = "abuse-review-model";

/**
 * Preferred OpenRouter endpoint order for DeepSeek V4.1 Flash within the
 * account's Allowed Providers. Uses exact variant slugs where providers also
 * expose higher-cost `/fast` tiers, keeping `allow_fallbacks: true` for
 * resilience and cross-model fallbacks.
 */
export const DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING: {
  order: string[];
  allow_fallbacks: true;
} = {
  order: [
    "morph/fp8",
    "inference-net/fp8",
    "inference-net/us",
    "reka",
    "fireworks/spot",
    "together/spot",
    "modal",
    "fireworks",
    "baseten",
    "together",
    "google-vertex/global",
  ],
  allow_fallbacks: true,
};

/**
 * Preferred OpenRouter endpoint order for Amazon Ergo 1.0 within the account's
 * Allowed Providers. Prefers lower-cost, lower-TTFT ZDR endpoints first,
 * Bedrock global over Bedrock US, and places Reka last due to higher cache-read
 * pricing, while keeping `allow_fallbacks: true`.
 */
export const ERGO_1_PROVIDER_ROUTING: {
  order: string[];
  allow_fallbacks: true;
} = {
  order: [
    "inference-net/mxfp4",
    "morph/fp4",
    "amazon-bedrock/global",
    "amazon-bedrock/us",
    "reka",
  ],
  allow_fallbacks: true,
};

export const getOpenRouterProviderRoutingForModel = (
  modelSlug: string,
  modelName?: string,
):
  | { sort: "latency"; data_collection: "deny" }
  | typeof AMAZON_BEDROCK_ONLY_ROUTING
  | typeof DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING
  | typeof ERGO_1_PROVIDER_ROUTING
  | undefined => {
  // Max pins Grok 4.6 to Amazon Bedrock. DeepSeek V4.1 Flash and Ergo 1.0
  // prefer cheaper, fast ZDR endpoints in order with fallbacks enabled; the
  // shared transport keeps every request zero-data-retention.
  if (modelName === GROK_4_6_BEDROCK_MODEL_KEY) {
    return AMAZON_BEDROCK_ONLY_ROUTING;
  }
  if (
    modelSlug === DEEPSEEK_1017_SLUG ||
    modelSlug === DEEPSEEK_1017_CANONICAL_SLUG
  ) {
    return DEEPSEEK_V4_1_FLASH_PROVIDER_ROUTING;
  }
  if (modelSlug === ERGO_1_SLUG || modelSlug === ERGO_1_CANONICAL_SLUG) {
    return ERGO_1_PROVIDER_ROUTING;
  }
  if (modelSlug === GLM_5_3_FLASH_SLUG) {
    return { sort: "latency", data_collection: "deny" };
  }
  return undefined;
};

const buildProviderMap = (
  provider: OpenRouterInstance,
  // Preserve the DeepSeek alias used by paid daily free allowance rescue.
  // Regular free Ask uses ask-model-free-glm with low reasoning per request.
  freeAskModelSlug = DEEPSEEK_V4_FLASH_VISION_SLUG,
  freeAgentModelSlug = DEEPSEEK_V4_FLASH_VISION_SLUG,
) => {
  const or = (id: Parameters<OpenRouterInstance>[0]) =>
    withOpenRouterStreamErrorContext(provider(id));
  return {
    [DEEPSEEK_1017_MODEL_KEY]: or(DEEPSEEK_1017_SLUG),
    "ask-model-free": or(freeAskModelSlug),
    "ask-model-free-glm": or(GLM_5_3_FLASH_SLUG),
    "ask-model-free-deepseek-v41": or(DEEPSEEK_V4_FLASH_VISION_SLUG),
    "agent-model-free": or(freeAgentModelSlug),
    "model-grok-4.6": or(GROK_4_6_SLUG),
    // Separate internal keys use the same Grok 4.5 provider model while
    // provider reasoning options distinguish Standard from Pro vision.
    "model-grok-4.5": or(GROK_4_5_SLUG),
    "model-grok-4.5-pro": or(GROK_4_5_SLUG),
    "model-deepseek-v4-pro-0813": or(DEEPSEEK_V4_PRO_0813_SLUG),
    "model-glm-5.3": or(GLM_5_3_SLUG),
    "model-glm-5.3-flash": or(GLM_5_3_FLASH_SLUG),
    "model-glm-5.3-flash-pro": or(GLM_5_3_FLASH_SLUG),
    "model-glm-5.3-flash-agent": or(GLM_5_3_FLASH_SLUG),
    "model-deepseek-v4-flash-vision": or(DEEPSEEK_V4_FLASH_VISION_SLUG),
    "model-deepseek-v4-flash-vision-pro": or(DEEPSEEK_V4_FLASH_VISION_SLUG),
    "model-kimi-k3": or(KIMI_K3_SLUG),
    // Text-only Max model and paid recovery; any ZDR provider serves it.
    [MAX_ERGO_MODEL_KEY]: or(ERGO_1_SLUG),
    "fallback-agent-model": or(GROK_4_6_SLUG),
    "fallback-ask-model": or(GROK_4_6_SLUG),
    // GLM supports the title schema and requires reasoning to stay enabled.
    "title-generator-model": or(GLM_5_3_FLASH_SLUG),
    // Image understanding for text-only routes. The resulting description is
    // injected as untrusted text; this model never becomes the active agent.
    "auxiliary-vision-model": or(AUXILIARY_VISION_SLUG),
    [ABUSE_REVIEW_MODEL_KEY]: or(AMAZON_ERGO_1_SLUG),
  } as Record<string, any>;
};

const baseProviders: ReturnType<typeof buildProviderMap> &
  Record<typeof INFERENCE_CYBER_MODEL_KEY, ReturnType<typeof inference>> = {
  [INFERENCE_CYBER_MODEL_KEY]: inference(INFERENCE_CYBER_MODEL_ID),
  ...buildProviderMap(openrouter),
  [GROK_4_6_BEDROCK_MODEL_KEY]: withOpenRouterStreamErrorContext(
    openrouterUs(GROK_4_6_SLUG),
    {
      bedrockToolPairingDiagnostic: true,
      bedrockStreamRejectionDiagnostic: true,
    },
  ),
};

export type ModelName = keyof typeof baseProviders;

export const modelCutoffDates: Partial<Record<ModelName, string>> &
  Record<string, string | undefined> = {
  "model-grok-4.6": "August 2026",
  [GROK_4_6_BEDROCK_MODEL_KEY]: "August 2026",
  "model-deepseek-v4-pro-0813": "August 2026",
  "model-glm-5.3-flash": "August 2026",
  "model-glm-5.3-flash-pro": "August 2026",
  "model-glm-5.3-flash-agent": "August 2026",
  [DEEPSEEK_1017_MODEL_KEY]: "August 2026",
  "model-deepseek-v4-flash-vision": "August 2026",
  "model-deepseek-v4-flash-vision-pro": "August 2026",
  "fallback-agent-model": "August 2026",
  "fallback-ask-model": "August 2026",
  "title-generator-model": "August 2026",
  "auxiliary-vision-model": "July 2026",
};

export const modelDisplayNames: Record<ModelName, string> &
  Record<string, string> = {
  [INFERENCE_CYBER_MODEL_KEY]: "Inference DeepSeek V4.1 Flash 1017 Cyber",
  "ask-model-free": "Auto, an intelligent model router built by HackerAI",
  "ask-model-free-glm": "Auto, an intelligent model router built by HackerAI",
  "ask-model-free-deepseek-v41":
    "Auto, an intelligent model router built by HackerAI",
  "agent-model-free": "Auto, an intelligent model router built by HackerAI",
  "model-grok-4.6": "xAI Grok 4.6",
  [GROK_4_6_BEDROCK_MODEL_KEY]: "xAI Grok 4.6",
  "model-grok-4.5": "xAI Grok 4.5",
  "model-grok-4.5-pro": "xAI Grok 4.5",
  "model-deepseek-v4-pro-0813": "DeepSeek V4 Pro 0813",
  "model-glm-5.3": "Z.ai GLM 5.3",
  "model-glm-5.3-flash": "Z.ai GLM 5.3 Flash",
  "model-glm-5.3-flash-pro": "Z.ai GLM 5.3 Flash",
  "model-glm-5.3-flash-agent": "Z.ai GLM 5.3 Flash",
  "model-deepseek-v4-flash-vision": "DeepSeek V4.1 Flash",
  "model-deepseek-v4-flash-vision-pro": "DeepSeek V4.1 Flash",
  [DEEPSEEK_1017_MODEL_KEY]: "DeepSeek V4.1 Flash 1017",
  [MAX_ERGO_MODEL_KEY]: "Amazon Ergo",
  "model-kimi-k3": "Moonshot Kimi K3",
  "fallback-agent-model": "Auto, an intelligent model router built by HackerAI",
  "fallback-ask-model": "Auto, an intelligent model router built by HackerAI",
  "title-generator-model": "GLM 5.3 Flash",
  "auxiliary-vision-model": "Auxiliary vision model",
  [ABUSE_REVIEW_MODEL_KEY]: "Amazon Ergo 1.0",
};

export const getModelDisplayName = (modelName: ModelName): string => {
  return modelDisplayNames[modelName];
};

export const getModelCutoffDate = (
  modelName: ModelName,
): string | undefined => {
  return modelCutoffDates[modelName];
};

export function isAnthropicModel(modelName: string): boolean {
  const normalized = modelName.toLowerCase();
  return normalized.startsWith("anthropic/") || normalized.includes("claude");
}

/** Returns whether a provider key uses a DeepSeek V4 route. */
export function isDeepSeekModel(modelName: string): boolean {
  return (
    modelName === DEEPSEEK_1017_MODEL_KEY ||
    modelName === "ask-model-free" ||
    modelName === "ask-model-free-deepseek-v41" ||
    modelName === "agent-model-free" ||
    modelName === "model-deepseek-v4-flash-vision" ||
    modelName === "model-deepseek-v4-flash-vision-pro" ||
    modelName === "model-deepseek-v4-pro-0813"
  );
}

export function isKimiModel(modelName: string): boolean {
  const normalized = modelName.toLowerCase();
  return (
    normalized === "model-kimi-k3" || normalized.includes("moonshotai/kimi")
  );
}

function isGrokModel(modelName: string): boolean {
  const normalized = modelName.toLowerCase();
  return (
    normalized === "fallback-agent-model" ||
    normalized === "fallback-ask-model" ||
    normalized === "model-grok-4.6" ||
    normalized === GROK_4_6_BEDROCK_MODEL_KEY ||
    normalized === "model-grok-4.5" ||
    normalized === "model-grok-4.5-pro" ||
    normalized.includes("x-ai/") ||
    normalized === "grok-4.5" ||
    normalized === "grok-4.6"
  );
}

export function supportsMultimodalToolResults(modelName?: string): boolean {
  if (!modelName) return false;

  const normalized = modelName.toLowerCase();

  return (
    normalized === DEEPSEEK_1017_MODEL_KEY ||
    normalized === DEEPSEEK_1017_SLUG ||
    normalized === DEEPSEEK_1017_CANONICAL_SLUG ||
    normalized === "model-glm-5.3-flash" ||
    normalized === "ask-model-free-glm" ||
    normalized === "ask-model-free" ||
    normalized === "ask-model-free-deepseek-v41" ||
    normalized === "agent-model-free" ||
    normalized === "model-glm-5.3-flash-pro" ||
    normalized === "model-glm-5.3-flash-agent" ||
    normalized === "model-deepseek-v4-flash-vision" ||
    normalized === "model-deepseek-v4-flash-vision-pro" ||
    normalized.includes("z-ai/glm-5.3-flash") ||
    normalized.includes("deepseek-v4-flash-vision") ||
    normalized === "deepseek/deepseek-v4.1-flash" ||
    normalized === "deepseek/deepseek-v4.1-flash-20260910" ||
    isKimiModel(normalized) ||
    isGrokModel(normalized) ||
    isAnthropicModel(normalized) ||
    normalized.includes("anthropic/") ||
    normalized.includes("claude") ||
    normalized.includes("openai/") ||
    normalized.includes("gpt-") ||
    normalized.includes("o1") ||
    normalized.includes("o3") ||
    normalized.includes("o4")
  );
}

/** Resolve a paid Agent tier. Auto is selected by the caller. */
export function resolveAgentTierToProviderKey(
  tier: Exclude<SelectedModel, "auto">,
): ModelName;
export function resolveAgentTierToProviderKey(tier: "auto"): null;
export function resolveAgentTierToProviderKey(
  tier: SelectedModel,
): ModelName | null;
export function resolveAgentTierToProviderKey(
  tier: SelectedModel,
): ModelName | null {
  switch (tier) {
    case "auto":
      return null;
    case "hackerai-fast":
      return DEEPSEEK_1017_MODEL_KEY;
    case "hackerai-pro":
      return DEEPSEEK_1017_MODEL_KEY;
    case "hackerai-max":
      return GROK_4_6_BEDROCK_MODEL_KEY;
  }
}

export const myProvider = customProvider({
  languageModels: baseProviders,
});

export const createTrackedProvider = () => myProvider;
