import type { UIMessage } from "ai";
import type { ChatMode, SelectedModel, SubscriptionTier } from "@/types";
import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import { uiMessagesContainImageViewResult } from "@/lib/chat/multimodal-tool-result-recovery";
import { DEEPSEEK_FLASH_LATEST_MODEL_KEY } from "@/lib/experiments/paid-deepseek-1017";
import { MAX_ERGO_MODEL_KEY } from "@/lib/experiments/max-ergo-keys";

/**
 * Ergo accepts text only. Uploaded images and PDFs, or image tool results
 * anywhere in the history, require a vision-capable route.
 */
export function messagesNeedMaxVisionModel(messages: UIMessage[]): boolean {
  return (
    messages.some((message) =>
      message.parts?.some(
        (part) =>
          part.type === "file" &&
          ((part.mediaType ?? "").startsWith("image/") ||
            part.mediaType === "application/pdf"),
      ),
    ) || uiMessagesContainImageViewResult(messages)
  );
}

/**
 * Check both histories before starting a durable Max run. File processing
 * can remove a media part before selectModel sees it. Preserve any route
 * already chosen by moderation, rescue or attachment handling.
 */
export function resolveMaxAgentTextModel(args: {
  mode: ChatMode;
  subscription: SubscriptionTier;
  selectedModelOverride?: SelectedModel;
  selectedModel: string;
  hasProviderMedia: boolean;
  limitRescue?: boolean;
}): string {
  if (
    args.mode !== "agent" ||
    args.subscription === "free" ||
    args.selectedModelOverride !== "hackerai-max" ||
    args.selectedModel !== GROK_4_6_BEDROCK_MODEL_KEY ||
    args.limitRescue
  )
    return args.selectedModel;

  return args.hasProviderMedia
    ? DEEPSEEK_FLASH_LATEST_MODEL_KEY
    : MAX_ERGO_MODEL_KEY;
}
