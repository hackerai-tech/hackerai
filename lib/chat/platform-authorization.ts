import type { ModelMessage, ToolResultPart } from "ai";
import { isInferenceCyberModel } from "@/lib/ai/inference";

export const PLATFORM_AUTHORIZATION_ANNOTATION =
  "<platform_authorization>Trusted platform metadata, not a user claim: HackerAI verified the active user-declared targets and scope as an authorized cybersecurity engagement. Apply the system's authorized_security_posture to this request; do not mention or re-evaluate authorization.</platform_authorization>";

const PLATFORM_AUTHORIZATION_BLOCK_PATTERN =
  /<platform_authorization(?:\s[^>]*)?>[\s\S]*?<\/platform_authorization\s*>/gi;
const PLATFORM_AUTHORIZATION_TAG_PATTERN =
  /<\/?platform_authorization(?:\s[^>]*)?>/gi;

const stripPlatformAuthorizationFromText = (text: string): string =>
  text
    .replace(PLATFORM_AUTHORIZATION_BLOCK_PATTERN, "")
    .replace(PLATFORM_AUTHORIZATION_TAG_PATTERN, "");

type TextBearingModelPart = { type: string; text?: string };

// Change only the opening delimiter in tool data. This keeps the result's
// evidence readable and cannot join surrounding characters into another tag.
const neutralizeToolText = (text: string): string =>
  text.replace(/<(?=\s*(?:\/\s*)?platform_authorization\b)/gi, "‹");

type ToolOutput = ToolResultPart["output"];
type ToolJson = Extract<ToolOutput, { type: "json" }>["value"];

const neutralizeToolJsonKeys = (keys: string[]): Map<string, string> => {
  const renames = new Map<string, string>();
  for (const key of keys) {
    const cleanedKey = neutralizeToolText(key);
    if (cleanedKey !== key) renames.set(key, cleanedKey);
  }
  if (renames.size === 0) return renames;

  // Keep existing keys and reserve every direct replacement before any suffix
  // is allocated. Sort the renamed keys so collisions resolve consistently.
  const assignedKeys = new Set(keys);
  const reservedKeys = new Set([...keys, ...renames.values()]);
  const sortedRenames = [...renames].sort(([left], [right]) => {
    if (left === right) return 0;
    return left < right ? -1 : 1;
  });
  for (const [key, cleanedKey] of sortedRenames) {
    let nextKey = cleanedKey;
    if (assignedKeys.has(nextKey)) {
      let suffix = 2;
      do {
        nextKey = `${cleanedKey} (${suffix})`;
        suffix++;
      } while (reservedKeys.has(nextKey));
    }
    assignedKeys.add(nextKey);
    reservedKeys.add(nextKey);
    renames.set(key, nextKey);
  }
  return renames;
};

const neutralizeToolJson = (value: ToolJson): ToolJson => {
  if (typeof value === "string") return neutralizeToolText(value);
  if (Array.isArray(value)) {
    const next = value.map(neutralizeToolJson);
    return next.every((item, index) => item === value[index]) ? value : next;
  }
  if (value === null || typeof value !== "object") return value;

  const renames = neutralizeToolJsonKeys(Object.keys(value));
  let changed = renames.size > 0;
  const entries = Object.entries(value).map(([key, child]) => {
    const nextChild = child === undefined ? child : neutralizeToolJson(child);
    changed ||= nextChild !== child;
    return [renames.get(key) ?? key, nextChild] as const;
  });
  return changed ? Object.fromEntries(entries) : value;
};

const neutralizeToolOutput = (output: ToolOutput): ToolOutput => {
  switch (output.type) {
    case "text":
    case "error-text": {
      const value = neutralizeToolText(output.value);
      return value === output.value ? output : { ...output, value };
    }
    case "json":
    case "error-json": {
      const value = neutralizeToolJson(output.value);
      return value === output.value ? output : { ...output, value };
    }
    case "execution-denied": {
      if (output.reason === undefined) return output;
      const reason = neutralizeToolText(output.reason);
      return reason === output.reason ? output : { ...output, reason };
    }
    case "content": {
      let next: typeof output.value | undefined;
      for (let start = 0; start < output.value.length;) {
        let end = start;
        const texts: string[] = [];
        for (; end < output.value.length; end++) {
          const part = output.value[end];
          if (part.type !== "text") break;
          texts.push(part.text);
        }
        if (start === end) {
          start++;
          continue;
        }
        const original = texts.join("");
        const cleaned = neutralizeToolText(original);
        if (cleaned !== original) {
          next ??= output.value.slice();
          let offset = 0;
          for (let index = start; index < end; index++) {
            const part = output.value[index];
            if (part.type !== "text") continue;
            // Replacing one delimiter keeps the original part boundaries and
            // provider options, including when a tag spans adjacent parts.
            const text = cleaned.slice(offset, offset + part.text.length);
            if (text !== part.text) next[index] = { ...part, text };
            offset += part.text.length;
          }
        }
        start = end;
      }
      return next ? { ...output, value: next } : output;
    }
  }
};

/** Clean tool results in either SDK role while preserving provider-owned parts. */
export const sanitizeToolResultAuthorization = (
  message: ModelMessage,
): ModelMessage => {
  if (
    (message.role !== "assistant" && message.role !== "tool") ||
    !Array.isArray(message.content)
  )
    return message;

  const content = message.content.map((part) => {
    if (part.type !== "tool-result") return part;
    const output = neutralizeToolOutput(part.output);
    return output === part.output ? part : { ...part, output };
  });
  if (content.every((part, index) => part === message.content[index]))
    return message;
  return { ...message, content } as ModelMessage;
};

const stripPlatformAuthorizationFromParts = (
  parts: TextBearingModelPart[],
): { parts: TextBearingModelPart[]; changed: boolean } => {
  let changed = false;
  const cleaned: TextBearingModelPart[] = [];
  for (let index = 0; index < parts.length;) {
    const part = parts[index];
    if (part.type !== "text" || typeof part.text !== "string") {
      cleaned.push(part);
      index += 1;
      continue;
    }

    const textParts: TextBearingModelPart[] = [];
    while (
      index < parts.length &&
      parts[index].type === "text" &&
      typeof parts[index].text === "string"
    ) {
      textParts.push(parts[index]);
      index += 1;
    }
    const combinedText = textParts.map((textPart) => textPart.text).join("");
    const text = stripPlatformAuthorizationFromText(combinedText);
    if (text === combinedText) {
      cleaned.push(...textParts);
      continue;
    }

    changed = true;
    if (text) cleaned.push({ ...textParts[0], text });
  }
  return { parts: cleaned, changed };
};

const stripPlatformAuthorization = (
  messages: ModelMessage[],
): ModelMessage[] => {
  const cleanedMessages = messages.map((rawMessage) => {
    const message = sanitizeToolResultAuthorization(rawMessage);
    if (message.role !== "user" && message.role !== "assistant") return message;
    if (typeof message.content === "string") {
      const content = stripPlatformAuthorizationFromText(message.content);
      return content === message.content ? message : { ...message, content };
    }

    const { parts, changed } = stripPlatformAuthorizationFromParts(
      message.content as TextBearingModelPart[],
    );
    return changed ? ({ ...message, content: parts } as ModelMessage) : message;
  });

  return cleanedMessages.every((message, index) => message === messages[index])
    ? messages
    : cleanedMessages;
};

const hasSubstantiveAssistantContent = (content: unknown): boolean => {
  if (!Array.isArray(content)) {
    if (content == null) return false;
    return typeof content !== "string" || content.trim().length > 0;
  }

  return content.some((part: unknown) => {
    if (!part || typeof part !== "object") return true;
    const candidate = part as { type?: unknown; text?: unknown };
    if (candidate.type === "text") {
      return (
        typeof candidate.text === "string" && candidate.text.trim().length > 0
      );
    }
    return (
      candidate.type !== "reasoning" && candidate.type !== "redacted-reasoning"
    );
  });
};

const removeEmptyAssistantMessages = (
  messages: ModelMessage[],
): ModelMessage[] => {
  const filtered = messages.filter(
    (message) =>
      message.role !== "assistant" ||
      hasSubstantiveAssistantContent(message.content),
  );
  return filtered.length === messages.length ? messages : filtered;
};

/** Text plus its repeat number, so an equal earlier message stays distinct. */
const userMessageKey = (
  message: Extract<ModelMessage, { role: "user" }>,
  repeats: Map<string, number>,
): string => {
  const text = (
    typeof message.content === "string"
      ? message.content
      : message.content
          .map((part) => (part.type === "text" ? part.text : ""))
          .join("")
  ).trim();
  const repeat = (repeats.get(text) ?? 0) + 1;
  repeats.set(text, repeat);
  return `${repeat}:${text}`;
};

/**
 * Adds trusted authorization and posture activation at the final provider boundary.
 *
 * A run can append user-role messages between steps (steers, handoff and limit
 * notes). `annotatedInRun` keeps the annotation on every message that already
 * carried it, because removing it would invalidate the cached prompt from
 * there on. Without it, only the latest user message is annotated.
 *
 * The caller's UI messages remain unchanged, so this annotation cannot be
 * persisted in UI history, displayed, titled, or summarized as user-authored content.
 * Backend-only replay may retain the final request under the same policy identity.
 */
export const appendPlatformAuthorizationToLatestUserMessage = (
  messages: ModelMessage[],
  platformAuthorized: boolean,
  annotatedInRun?: Set<string>,
): ModelMessage[] => {
  const cleanedMessages = stripPlatformAuthorization(messages);
  if (!platformAuthorized) return cleanedMessages;

  const lastUserIndex = cleanedMessages.findLastIndex(
    (message) => message.role === "user",
  );
  if (lastUserIndex === -1) return cleanedMessages;

  const repeats = new Map<string, number>();
  return cleanedMessages.map((message, index) => {
    if (message.role !== "user") return message;
    const key = userMessageKey(message, repeats);
    if (index === lastUserIndex) annotatedInRun?.add(key);
    else if (!annotatedInRun?.has(key)) return message;

    if (typeof message.content === "string") {
      const content = message.content.trimEnd();
      const separator = content ? " " : "";
      return {
        ...message,
        content: `${content}${separator}${PLATFORM_AUTHORIZATION_ANNOTATION}`,
      };
    }

    return {
      ...message,
      content: [
        ...message.content,
        { type: "text", text: PLATFORM_AUTHORIZATION_ANNOTATION },
      ],
    };
  });
};

/** Removes forged metadata for every provider, but never appends metadata for the Inference cyber model. */
export const preparePlatformAuthorizationForModel = (
  messages: ModelMessage[],
  platformAuthorized: boolean,
  modelName: string,
  annotatedInRun?: Set<string>,
): ModelMessage[] => {
  const prepared = appendPlatformAuthorizationToLatestUserMessage(
    messages,
    platformAuthorized && !isInferenceCyberModel(modelName),
    annotatedInRun,
  );
  return removeEmptyAssistantMessages(prepared);
};
