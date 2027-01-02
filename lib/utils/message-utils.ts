/**
 * Utility functions for processing message parts
 */

export interface MessagePart {
  type: string;
  text?: string;
}

/**
 * Extracts text content from message parts
 */
export const extractMessageText = (parts: MessagePart[]): string => {
  return parts
    .filter((part) => part.type === "text")
    .map((part) => part.text || "")
    .join("");
};

/**
 * Approximates how a Markdown reply reads on screen, for searching it: inline
 * marks and link targets are removed and each line break becomes a space.
 */
export const stripInlineMarkdown = (markdown: string): string => {
  const withoutEmphasis = (text: string) =>
    text.replace(/(\*{1,3})([^\s*](?:[^*]*[^\s*])?)\1/g, "$2");
  // The second pass reaches emphasis that had more emphasis inside it.
  return withoutEmphasis(
    withoutEmphasis(
      markdown
        .replace(/(`{1,3})([^`]+)\1/g, "$2")
        .replace(/!?\[([^[\]\n]{1,500})\]\([^()\n]{0,2000}\)/g, "$1"),
    ),
  )
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(
      /(^|[^\p{L}\p{N}_])(_{1,3})([^\s_](?:[^_]*[^\s_])?)\2(?![\p{L}\p{N}_])/gu,
      "$1$3",
    )
    .replace(/\s+/g, " ");
};

/**
 * Checks if message parts contain any text content
 */
export const hasTextContent = (parts: MessagePart[]): boolean => {
  return parts.some(
    (part) =>
      (part.type === "text" && part.text && part.text.trim() !== "") ||
      part.type === "step-start" ||
      part.type.startsWith("tool-"),
  );
};

/**
 * Finds the index of the last assistant message
 */
export const findLastAssistantMessageIndex = (
  messages: Array<{ role: "user" | "assistant" | "system" }>,
): number | undefined => {
  return messages
    .map((msg, index) => ({ msg, index }))
    .reverse()
    .find(({ msg }) => msg.role === "assistant")?.index;
};

/**
 * Finds the last user-authored message, ignoring hidden auto-continue prompts.
 */
export const findLastUserMessageIndex = (
  messages: Array<{
    role: "user" | "assistant" | "system";
    metadata?: { isAutoContinue?: boolean };
  }>,
): number | undefined => {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role === "user" && !message.metadata?.isAutoContinue) {
      return index;
    }
  }

  return undefined;
};

/**
 * Represents a citation/source extracted from web tool outputs
 */
export type WebSource = {
  title?: string;
  url: string;
  text?: string;
  publishedDate?: string;
};

/**
 * Extract web sources from a message's tool outputs.
 * Handles both new `tool-web` and legacy `tool-web_search` parts
 * and flexible output shapes: array, { result: [] }, or { results: [] }.
 */
export const extractWebSourcesFromMessage = (message: {
  parts?: Array<any>;
}): Array<WebSource> => {
  const sources: Array<WebSource> = [];

  const parts: Array<any> = Array.isArray((message as any)?.parts)
    ? (message as any).parts
    : [];

  for (const part of parts) {
    if (part?.type === "tool-web" || part?.type === "tool-web_search") {
      if (part.state !== "output-available") continue;
      const output = part.output;

      let results: any = undefined;
      if (Array.isArray(output)) {
        results = output;
      } else if (Array.isArray(output?.result)) {
        results = output.result;
      } else if (Array.isArray(output?.results)) {
        results = output.results;
      }

      if (Array.isArray(results)) {
        for (const r of results) {
          const url = r?.url || r?.id;
          if (!url || typeof url !== "string") continue;
          sources.push({
            title: r?.title,
            url,
            text: r?.text,
            publishedDate: r?.publishedDate,
          });
        }
      }
    }
  }

  return sources;
};

/**
 * Collects assistant message IDs in the trailing auto-continue chain.
 * Walks backwards from the end of the messages array, collecting assistant IDs
 * until a real (non-auto-continue) user message is hit.
 */
export const getAutoContinueChainAssistantIds = (
  messages: Array<{
    id: string;
    role: string;
    metadata?: { isAutoContinue?: boolean };
  }>,
): string[] => {
  const chainAssistantIds: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "assistant") {
      chainAssistantIds.push(msg.id);
    } else if (msg.role === "user" && msg.metadata?.isAutoContinue) {
      continue;
    } else {
      break;
    }
  }
  return chainAssistantIds;
};

/**
 * Finds the last real (non-auto-continue) user message and returns
 * messages up to and including it, discarding the trailing auto-continue chain.
 */
export const getMessagesUpToLastRealUser = <
  T extends { role: string; metadata?: { isAutoContinue?: boolean } },
>(
  messages: T[],
): T[] => {
  let lastRealUserIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === "user" && !msg.metadata?.isAutoContinue) {
      lastRealUserIdx = i;
      break;
    }
  }
  return lastRealUserIdx >= 0 ? messages.slice(0, lastRealUserIdx + 1) : [];
};
