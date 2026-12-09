import type { UIMessage } from "ai";
import type { ChatMode, SelectedModel, SubscriptionTier } from "@/types";
import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import { uiMessagesContainImageViewResult } from "@/lib/chat/multimodal-tool-result-recovery";
import { MAX_ERGO_MODEL_KEY } from "@/lib/experiments/max-ergo-keys";

/**
 * Ergo accepts text only. Uploaded images and PDFs, or image tool results
 * anywhere in the history, keep the whole request on Grok 4.6.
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
 * Max Agent serves text on Amazon Ergo through OpenRouter's zero-data-retention
 * providers. Media requests stay on Grok 4.6, which is also Ergo's recovery
 * model. Routes that already replaced
 * the Max Grok baseline, such as moderation or limit rescue, are kept.
 */
export function resolveMaxAgentTextModel(args: {
  mode: ChatMode;
  subscription: SubscriptionTier;
  selectedModelOverride?: SelectedModel;
  selectedModel: string;
  hasProviderMedia: boolean;
  limitRescue?: boolean;
}): string {
  return args.mode === "agent" &&
    args.subscription !== "free" &&
    args.selectedModelOverride === "hackerai-max" &&
    args.selectedModel === GROK_4_6_BEDROCK_MODEL_KEY &&
    !args.limitRescue &&
    !args.hasProviderMedia
    ? MAX_ERGO_MODEL_KEY
    : args.selectedModel;
}
