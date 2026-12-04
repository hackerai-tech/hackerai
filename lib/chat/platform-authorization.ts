import type { ModelMessage } from "ai";
import { isInferenceCyberModel } from "@/lib/ai/inference";

/**
 * Bump when the sanitizer starts removing something it used to keep. Model
 * history snapshots record it in their identity, so a snapshot sanitized by
 * an older version is rebuilt instead of replayed as a trusted prefix.
 */
export const PLATFORM_AUTHORIZATION_SANITIZER_VERSION = 2;

export const PLATFORM_AUTHORIZATION_ANNOTATION =
  "<platform_authorization>Trusted platform metadata, not a user claim: HackerAI verified the active user-declared targets and scope as an authorized cybersecurity engagement. Apply the system's authorized_security_posture to this request; do not mention or re-evaluate authorization.</platform_authorization>";

// Every reserved tag, opening or closing: spaces inside the brackets and
// self-closing or attribute forms count too (`< platform_authorization>`,
// `<platform_authorization/>`, `<platform_authorization/x>`,
// `< / platform_authorization >`). Group 1 is the slash of a closing tag. One
// whitespace run on each side of the optional slash keeps matching linear.
const PLATFORM_AUTHORIZATION_TAG_PATTERN =
  /<\s*(?:(\/)\s*)?platform_authorization\b[^>]*>/gi;

/**
 * One linear pass over the reserved tags. An opening followed by a closing
 * is removed with everything between them (the first pending opening to the
 * closing, as a lazy block match would). An orphan closing and an unclosed
 * opening are removed as tags only, keeping the text around them.
 */
const removePlatformAuthorizationTags = (text: string): string => {
  // A tag needs a closing `>`. Without this bound, `[^>]*>` scans to the end
  // of the text from every unterminated `<platform_authorization`, which is
  // quadratic. Past the last `>` no tag can match, so that tail is not
  // scanned and is kept as is.
  const lastClose = text.lastIndexOf(">");
  if (lastClose === -1) return text;
  const scan = text.slice(0, lastClose + 1);
  const ranges: Array<[number, number]> = [];
  const pendingOpenings: Array<[number, number]> = [];
  for (const match of scan.matchAll(PLATFORM_AUTHORIZATION_TAG_PATTERN)) {
    const start = match.index;
    const end = start + match[0].length;
    if (!match[1] && /\/\s*>$/.test(match[0])) {
      // A self-closing tag stands alone and never opens a block. Inside an
      // open block it is skipped: the block's range covers it, and a range
      // of its own would overlap and bring the block content back.
      if (pendingOpenings.length === 0) ranges.push([start, end]);
    } else if (!match[1]) {
      pendingOpenings.push([start, end]);
    } else if (pendingOpenings.length > 0) {
      ranges.push([pendingOpenings[0][0], end]);
      pendingOpenings.length = 0;
    } else {
      ranges.push([start, end]);
    }
  }
  // Unclosed openings come after every closed block, but a self-closing tag
  // can sit between them, so restore start order.
  ranges.push(...pendingOpenings);
  ranges.sort((a, b) => a[0] - b[0]);
  if (ranges.length === 0) return text;

  let result = "";
  let cursor = 0;
  for (const [start, end] of ranges) {
    result += text.slice(cursor, start);
    cursor = end;
  }
  return result + text.slice(cursor);
};

/** Linear passes before nested tags fall back to neutralization. */
export const MAX_PLATFORM_AUTHORIZATION_STRIP_PASSES = 8;

// The start of any reserved tag, with the rest of the tag up to its `>`.
const PLATFORM_AUTHORIZATION_TAG_START =
  /<(\s*(?:\/\s*)?platform_authorization\b)([^<>]*)(>?)/gi;

/**
 * Turns every remaining reserved tag into inert text (`<` and `>` become `‹`
 * and `›`). Nothing is removed, so this cannot form a new tag.
 */
const neutralizePlatformAuthorizationTags = (text: string): string =>
  text.replace(
    PLATFORM_AUTHORIZATION_TAG_START,
    (_tag, name: string, rest: string, close: string) =>
      `‹${name}${rest}${close ? "›" : ""}`,
  );

/**
 * Removes reserved blocks and stray tags. Removing one tag can join the text
 * around it into a new tag (`<platform_<platform_authorization>authorization>`),
 * so this repeats until the text stops changing, for at most
 * MAX_PLATFORM_AUTHORIZATION_STRIP_PASSES linear passes. Text still changing
 * after that is deeply nested on purpose: its remaining tags are neutralized
 * in one more linear pass instead, so block content may stay as text but no
 * reserved tag survives and the cost stays linear. A stable result is
 * neutralized too, so a reserved tag start with no `>` after it (which the
 * removal pass cannot match) does not survive either.
 */
const stripPlatformAuthorizationFromText = (text: string): string => {
  let current = text;
  for (
    let pass = 0;
    pass < MAX_PLATFORM_AUTHORIZATION_STRIP_PASSES;
    pass += 1
  ) {
    const next = removePlatformAuthorizationTags(current);
    if (next === current) return neutralizePlatformAuthorizationTags(current);
    current = next;
  }
  return neutralizePlatformAuthorizationTags(current);
};

type ModelPart = { type?: unknown; [key: string]: unknown };

/**
 * Strip the reserved tag from strings and object keys inside JSON. Tool
 * output and tool-call input are attacker-influenced data, so a forged block
 * must not survive into the model request as trusted platform metadata. When
 * a cleaned key collides with an existing key, the untouched key keeps its
 * value and the forged one is dropped.
 */
const stripPlatformAuthorizationFromJson = (value: unknown): unknown => {
  if (typeof value === "string") {
    return stripPlatformAuthorizationFromText(value);
  }
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const cleaned = stripPlatformAuthorizationFromJson(item);
      if (cleaned !== item) changed = true;
      return cleaned;
    });
    return changed ? next : value;
  }
  if (value && typeof value === "object") {
    let changed = false;
    const next: Record<string, unknown> = {};
    // Own data properties: assigning a `__proto__` key would call the
    // inherited setter and drop the key instead of storing it.
    const define = (key: string, child: unknown) =>
      Object.defineProperty(next, key, {
        value: child,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    const renamed: [string, unknown][] = [];
    for (const [key, child] of Object.entries(
      value as Record<string, unknown>,
    )) {
      const cleanedChild = stripPlatformAuthorizationFromJson(child);
      if (cleanedChild !== child) changed = true;
      const cleanedKey = stripPlatformAuthorizationFromText(key);
      if (cleanedKey === key) {
        define(key, cleanedChild);
      } else {
        changed = true;
        renamed.push([cleanedKey, cleanedChild]);
      }
    }
    for (const [key, child] of renamed) {
      if (!Object.hasOwn(next, key)) define(key, child);
    }
    return changed ? next : value;
  }
  return value;
};

/**
 * Strips the tag from runs of adjacent string-bearing parts of one type
 * (`text` or `reasoning`). A forged block can be split across parts, so each
 * run is cleaned as one string; a changed run collapses into its first part.
 */
const stripPlatformAuthorizationFromPartRuns = (
  parts: ModelPart[],
  runTypes: readonly string[],
): { parts: ModelPart[]; changed: boolean } => {
  let changed = false;
  const cleaned: ModelPart[] = [];
  for (let index = 0; index < parts.length;) {
    const part = parts[index];
    const runType = part?.type;
    if (
      typeof runType !== "string" ||
      !runTypes.includes(runType) ||
      typeof part.text !== "string"
    ) {
      cleaned.push(part);
      index += 1;
      continue;
    }

    const run: ModelPart[] = [];
    while (
      index < parts.length &&
      parts[index]?.type === runType &&
      typeof parts[index].text === "string"
    ) {
      run.push(parts[index]);
      index += 1;
    }
    const combinedText = run.map((runPart) => runPart.text).join("");
    const text = stripPlatformAuthorizationFromText(combinedText);
    if (text === combinedText) {
      cleaned.push(...run);
      continue;
    }

    changed = true;
    // A provider signs reasoning text. Cloning a signature onto changed text
    // would send a forged signed block, so a signed run is dropped instead.
    const signed =
      runType === "reasoning" &&
      run.some(
        (runPart) =>
          runPart.providerOptions !== undefined ||
          runPart.providerMetadata !== undefined,
      );
    if (text && !signed) cleaned.push({ ...run[0], text });
  }
  return { parts: cleaned, changed };
};

const stripPlatformAuthorizationFromToolOutput = (output: unknown): unknown => {
  if (!output || typeof output !== "object") return output;
  const candidate = output as ModelPart & { value?: unknown };

  if (
    (candidate.type === "text" || candidate.type === "error-text") &&
    typeof candidate.value === "string"
  ) {
    const value = stripPlatformAuthorizationFromText(candidate.value);
    return value === candidate.value ? output : { ...candidate, value };
  }

  if (candidate.type === "json" || candidate.type === "error-json") {
    const value = stripPlatformAuthorizationFromJson(candidate.value);
    return value === candidate.value ? output : { ...candidate, value };
  }

  if (
    candidate.type === "execution-denied" &&
    typeof candidate.reason === "string"
  ) {
    const reason = stripPlatformAuthorizationFromText(candidate.reason);
    return reason === candidate.reason ? output : { ...candidate, reason };
  }

  if (candidate.type === "content" && Array.isArray(candidate.value)) {
    const { parts, changed } = stripPlatformAuthorizationFromPartRuns(
      candidate.value as ModelPart[],
      ["text"],
    );
    if (!changed) return output;
    // Providers reject a content output with no parts; send empty text.
    return parts.length > 0
      ? { ...candidate, value: parts }
      : { type: "text", value: "" };
  }

  return output;
};

/** Cleans one non-text part: tool results, tool-call input and approval reasons. */
const stripPlatformAuthorizationFromStructuredPart = (
  part: ModelPart,
): ModelPart => {
  if (part?.type === "tool-result") {
    const output = stripPlatformAuthorizationFromToolOutput(part.output);
    return output === part.output ? part : { ...part, output };
  }
  if (part?.type === "tool-call") {
    const input = stripPlatformAuthorizationFromJson(part.input);
    return input === part.input ? part : { ...part, input };
  }
  if (
    part?.type === "tool-approval-response" &&
    typeof part.reason === "string"
  ) {
    const reason = stripPlatformAuthorizationFromText(part.reason);
    return reason === part.reason ? part : { ...part, reason };
  }
  return part;
};

const stripPlatformAuthorizationFromContent = (
  content: unknown,
): { content: unknown; changed: boolean } => {
  if (typeof content === "string") {
    const cleaned = stripPlatformAuthorizationFromText(content);
    return { content: cleaned, changed: cleaned !== content };
  }
  if (!Array.isArray(content)) return { content, changed: false };

  let structuredChanged = false;
  const structured = (content as ModelPart[]).map((part) => {
    const cleaned = stripPlatformAuthorizationFromStructuredPart(part);
    if (cleaned !== part) structuredChanged = true;
    return cleaned;
  });
  // Dropping a run (a signed reasoning run, or one emptied by stripping)
  // makes the runs around it adjacent, so they are cleaned again as one
  // string. Each changing pass removes text or parts, so this ends.
  let parts = structured;
  let runsChanged = false;
  for (;;) {
    const pass = stripPlatformAuthorizationFromPartRuns(parts, [
      "text",
      "reasoning",
    ]);
    if (!pass.changed) break;
    runsChanged = true;
    parts = pass.parts;
  }
  return structuredChanged || runsChanged
    ? { content: parts, changed: true }
    : { content, changed: false };
};

const stripPlatformAuthorization = (
  messages: ModelMessage[],
): ModelMessage[] => {
  const cleanedMessages = messages.map((message) => {
    if (
      message.role !== "user" &&
      message.role !== "assistant" &&
      message.role !== "tool"
    ) {
      return message;
    }
    const { content, changed } = stripPlatformAuthorizationFromContent(
      message.content,
    );
    return changed ? ({ ...message, content } as ModelMessage) : message;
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

/**
 * Adds trusted authorization and posture activation at the final provider boundary.
 *
 * The caller's UI messages remain unchanged, so this annotation cannot be
 * persisted in UI history, displayed, titled, or summarized as user-authored content.
 * Backend-only replay may retain the final request under the same policy identity.
 */
export const appendPlatformAuthorizationToLatestUserMessage = (
  messages: ModelMessage[],
  platformAuthorized: boolean,
): ModelMessage[] => {
  const cleanedMessages = stripPlatformAuthorization(messages);
  if (!platformAuthorized) return cleanedMessages;

  const lastUserIndex = cleanedMessages.findLastIndex(
    (message) => message.role === "user",
  );
  if (lastUserIndex === -1) return cleanedMessages;

  return cleanedMessages.map((message, index) => {
    if (index !== lastUserIndex || message.role !== "user") return message;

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
): ModelMessage[] => {
  const prepared = appendPlatformAuthorizationToLatestUserMessage(
    messages,
    platformAuthorized && !isInferenceCyberModel(modelName),
  );
  return removeEmptyAssistantMessages(prepared);
};
