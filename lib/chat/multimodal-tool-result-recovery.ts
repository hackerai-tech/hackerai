import type { UIMessage } from "ai";
import {
  extractErrorDetails,
  getProviderErrorCategory,
  getProviderStatusCode,
} from "@/lib/utils/error-utils";

const isImageToolResult = (
  name: unknown,
  output: unknown,
): output is Record<string, unknown> =>
  name === "file" && isImageViewToolOutput(output);

const isImageToolPart = (
  part: unknown,
): part is Record<string, unknown> & { output: Record<string, unknown> } =>
  isRecord(part) &&
  typeof part.type === "string" &&
  part.type.startsWith("tool-") &&
  isImageToolResult(part.type.slice(5), part.output);

/** Historical chats may hold a protected_browser screenshot; never route them to vision, but still strip them on retry. */
const isLegacyProtectedBrowserImagePart = (
  part: unknown,
): part is Record<string, unknown> & { output: Record<string, unknown> } =>
  isRecord(part) &&
  part.type === "tool-protected_browser" &&
  isRecord(part.output) &&
  "imageBase64" in part.output &&
  part.output.imageBase64 !== undefined;

const IMAGE_TOOL_RESULT_OMITTED_TEXT =
  "[Image view omitted because the model provider rejected image tool output. Continue without visual inspection. Use text extraction, browser snapshot refs, or ask the user to switch to a vision-capable model if visual inspection is required.]";

type ImageViewOutput = {
  action?: unknown;
  kind?: unknown;
  mediaType?: unknown;
  imageOmittedAfterProviderRejection?: unknown;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isImageViewToolOutput = (
  output: unknown,
): output is Record<string, unknown> & ImageViewOutput => {
  if (!isRecord(output)) return false;
  return (
    output.action === "view" &&
    output.kind === "image" &&
    typeof output.mediaType === "string" &&
    output.mediaType.startsWith("image/") &&
    output.imageOmittedAfterProviderRejection !== true
  );
};

export const uiMessagesContainImageViewResult = (
  messages: UIMessage[],
): boolean => messages.some((message) => message.parts?.some(isImageToolPart));

export const toolResultsContainImageViewResult = (
  toolResults: unknown[],
): boolean =>
  toolResults.some(
    (result) =>
      isRecord(result) && isImageToolResult(result.toolName, result.output),
  );

export function omitImageViewToolResultsForProviderRetry(
  messages: UIMessage[],
): { messages: UIMessage[]; omittedCount: number } {
  let omittedCount = 0;

  const nextMessages = messages.map((message) => {
    let changed = false;
    const parts = message.parts?.map((part) => {
      if (!isImageToolPart(part) && !isLegacyProtectedBrowserImagePart(part)) {
        return part;
      }

      omittedCount++;
      changed = true;
      const output =
        part.type === "tool-protected_browser"
          ? { ok: false, session: part.output.session }
          : part.output;

      return {
        ...part,
        output: {
          ...output,
          error: IMAGE_TOOL_RESULT_OMITTED_TEXT,
          content: IMAGE_TOOL_RESULT_OMITTED_TEXT,
          previewFiles: undefined,
          data: undefined,
          imageOmittedAfterProviderRejection: true,
        },
      };
    });

    return changed ? ({ ...message, parts } as UIMessage) : message;
  });

  return {
    messages: omittedCount > 0 ? nextMessages : messages,
    omittedCount,
  };
}

export const omitTrailingStepStartAssistantMessage = (
  messages: UIMessage[],
): UIMessage[] => {
  const lastMessage = messages.at(-1);
  if (
    lastMessage?.role !== "assistant" ||
    lastMessage.parts?.length !== 1 ||
    lastMessage.parts[0]?.type !== "step-start"
  ) {
    return messages;
  }

  return messages.slice(0, -1);
};

const MULTIMODAL_REJECTION_PATTERNS = [
  /图片输入格式\/解析错误/,
  /image[-_\s]?data/i,
  /input[_\s-]?image/i,
  /image(?:\s+content|\s+input|\s+part|\s+block|\s+tool|\s+output)/i,
  /(?:vision|multimodal).{0,80}(?:not supported|unsupported|reject|invalid|disabled|unavailable)/i,
  /(?:not supported|unsupported|reject|invalid).{0,80}(?:vision|multimodal|image)/i,
  /model does not support images/i,
  /image.*(?:must be|should be).*(?:url|text)/i,
  /fetching image from URL/i,
  /content.*image.*not.*allowed/i,
] as const;

const MEDIA_OVERFLOW_PATTERN =
  /image(?: file)? too large|media(?: file)? too large|base64.*too large/i;

const detailsToSearchText = (details: Record<string, unknown>): string =>
  [
    details.errorMessage,
    details.providerErrorMessage,
    details.providerRawError,
    details.cause,
    details.responseBody,
    details.errorCode,
    details.providerErrorCode,
  ]
    .filter((value) => typeof value === "string" || typeof value === "number")
    .join(" ");

export const isProviderMultimodalToolResultRejectionError = (
  error: unknown,
): boolean => {
  const details = extractErrorDetails(error);
  const category = getProviderErrorCategory(details);
  const statusCode = getProviderStatusCode(details);

  if (
    category !== "provider_4xx" &&
    category !== "unknown" &&
    category !== "stream_terminated"
  ) {
    return false;
  }

  if (
    statusCode != null &&
    statusCode !== 400 &&
    statusCode !== 404 &&
    statusCode !== 415 &&
    statusCode !== 422
  ) {
    return false;
  }

  const text = detailsToSearchText(details);
  if (!text || MEDIA_OVERFLOW_PATTERN.test(text)) return false;

  // Together can reject a tool image URL with this specific HTTP 415 error.
  // Generic unsupported-media responses do not establish a safe image retry.
  if (statusCode === 415) return /\bURL did not return an image\b/i.test(text);

  return MULTIMODAL_REJECTION_PATTERNS.some((pattern) => pattern.test(text));
};

export const getImageToolResultOmittedText = () =>
  IMAGE_TOOL_RESULT_OMITTED_TEXT;
