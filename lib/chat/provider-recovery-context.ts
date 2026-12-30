import type { ModelMessage, ToolModelMessage, ToolSet, UIMessage } from "ai";
import { createPromptSerializationTools } from "@/lib/ai/tools/prompt-serialization";
import { convertToModelMessagesWithSteers } from "./agent-steer-model-messages";
import { sourceMessageDigests } from "./message-digests";

/** Request-local only. The canonical UI transcript remains the source of truth. */
export type ProviderRecoveryContext = {
  source: string[];
  messages: ModelMessage[];
};

/**
 * A checkpoint's source is the SDK's live history, but recovery compares it
 * with the saved UI transcript, where two kinds of tool result serialize
 * differently. A failed tool keeps its raw error live but only the masked
 * stream error in the UI. A file view attaches its image live but replays as
 * text. Compare failed results by their tool call alone and multimodal results
 * by their text, so a checkpoint still matches its own run. Any other change to
 * a result, such as an omitted image's replacement text, still rejects it.
 */
const recoveryIdentityPart = (
  part: ToolModelMessage["content"][number],
): ToolModelMessage["content"][number] => {
  if (part.type !== "tool-result") return part;
  const { output } = part;
  if (output.type === "error-text" || output.type === "error-json")
    return { ...part, output: { type: "error-text" as const, value: "" } };
  if (output.type !== "content") return part;
  const text = output.value.flatMap((item) =>
    item.type === "text" ? [item.text] : [],
  );
  return { ...part, output: { type: "text" as const, value: text.join("\n") } };
};

/** Source identity for provider recovery checkpoints; see above. */
export const providerRecoverySourceDigests = (
  messages: ModelMessage[],
): string[] =>
  sourceMessageDigests(
    messages.map((message) =>
      message.role === "tool"
        ? { ...message, content: message.content.map(recoveryIdentityPart) }
        : message,
    ),
  );

/** Reuse a summary only while its covered source is still an exact prefix. */
export function restoreProviderRecoveryContext(
  checkpoint: ProviderRecoveryContext | undefined,
  source: ModelMessage[],
): ModelMessage[] | undefined {
  if (!checkpoint?.source.length) return;
  let matched = 0;
  for (let cursor = 0; cursor < source.length; cursor++) {
    for (const digest of providerRecoverySourceDigests([source[cursor]])) {
      if (digest !== checkpoint.source[matched++]) return;
    }
    if (matched === checkpoint.source.length) {
      return [...checkpoint.messages, ...source.slice(cursor + 1)];
    }
  }
}

/**
 * The model history a replacement stream starts from: the UI transcript
 * serialized as the stream serializes it, with the run's compaction
 * checkpoint restored while it still covers that transcript.
 */
export async function serializeProviderRecoveryInput(
  messages: UIMessage[],
  tools: ToolSet,
  checkpoint: ProviderRecoveryContext | undefined,
): Promise<ModelMessage[]> {
  const raw = await convertToModelMessagesWithSteers(messages, {
    tools: createPromptSerializationTools(tools),
  });
  return restoreProviderRecoveryContext(checkpoint, raw) ?? raw;
}
