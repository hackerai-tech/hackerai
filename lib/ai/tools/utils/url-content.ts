import { createHash } from "node:crypto";
import { decode } from "gpt-tokenizer";
import { safeCountTokens, safeEncode } from "@/lib/token-utils";

export const OPEN_URL_OUTPUT_TOKENS = 12_000;
export const JINA_INITIAL_TOKEN_BUDGET = 48_000;
export const JINA_ESCALATED_TOKEN_BUDGET = 200_000;
export const JINA_ESCALATION_THRESHOLD_TOKENS =
  JINA_INITIAL_TOKEN_BUDGET - OPEN_URL_OUTPUT_TOKENS;

// Full Markdown preserves content that Reader's default article filter can omit.
// Remove navigation, not generic asides/headers that can contain advisory details.
export const JINA_CONTENT_HEADERS = {
  "X-Timeout": "30",
  "X-Base": "final",
  "X-Token-Budget": String(JINA_INITIAL_TOKEN_BUDGET),
  "X-Respond-With": "markdown",
  "X-Remove-Selector": 'nav, footer, [role="navigation"]',
  "X-Retain-Images": "none",
} as const;

export const getJinaContentHeaders = (
  tokenBudget: number = JINA_INITIAL_TOKEN_BUDGET,
) => ({
  ...JINA_CONTENT_HEADERS,
  "X-Token-Budget": String(tokenBudget),
});

export const getUrlContentFailure = (content: string): string | undefined => {
  // Inspect Reader metadata, not article text that may discuss CAPTCHA or errors.
  const metadata = content.split(/\r?\nMarkdown Content:\r?\n/, 1)[0];
  const upstreamStatus = metadata.match(
    /^Warning: Target URL returned error (\d{3})\b/m,
  )?.[1];
  if (upstreamStatus)
    return `The requested page returned HTTP ${upstreamStatus}.`;
  if (
    /^Warning: This page maybe requiring CAPTCHA\b/m.test(metadata) ||
    (/^Title: Just a moment\.\.\./m.test(metadata) &&
      /Performing security verification/i.test(content))
  ) {
    return "The requested page requires sign-in or browser security verification; no page content was retrieved.";
  }
  if (!content.trim()) return "The URL reader returned no page content.";
};

export type ContentCursor = {
  offset: number;
  digest: string;
  budget?: number;
  prefix?: string;
};

export const hashUrlContent = (url: string, content: string): string =>
  createHash("sha256").update(url).update("\0").update(content).digest("hex");

export const hashUrlContentPrefix = (url: string, prefixText: string): string =>
  createHash("sha256")
    .update(url)
    .update("\0")
    .update(prefixText)
    .digest("hex")
    .slice(0, 32);

export const parseUrlContentCursor = (
  cursor: string,
): ContentCursor | undefined => {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(cursor)) return;
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      Number.isSafeInteger(value?.offset) &&
      value.offset > 0 &&
      typeof value.digest === "string" &&
      /^[a-f0-9]{64}$/.test(value.digest)
    ) {
      const budget =
        value.budget === undefined
          ? undefined
          : value.budget === JINA_INITIAL_TOKEN_BUDGET ||
              value.budget === JINA_ESCALATED_TOKEN_BUDGET
            ? value.budget
            : null;
      const prefix =
        value.prefix === undefined
          ? undefined
          : typeof value.prefix === "string" &&
              /^[a-f0-9]{32}$/.test(value.prefix)
            ? value.prefix
            : null;
      if (budget === null || prefix === null) return;
      return {
        offset: value.offset,
        digest: value.digest,
        ...(budget !== undefined ? { budget } : {}),
        ...(prefix !== undefined ? { prefix } : {}),
      };
    }
  } catch {
    return;
  }
};

export type PreparedUrlContent = {
  url: string;
  content: string;
  digest: string;
  tokens: number[];
  lastCursorOffset?: number;
  lastCursorCharOffset?: number;
};

export type FormatUrlContentPageOptions = {
  tokenBudget?: number;
  includePrefixHash?: boolean;
  verifiedEscalation?: boolean;
  prepared?: PreparedUrlContent;
};

export const formatUrlContentPageWithStats = (
  content: string,
  url: string,
  cursor?: string,
  options?: FormatUrlContentPageOptions,
): {
  formatted: string;
  digest: string;
  tokenCount: number;
  prepared?: PreparedUrlContent;
} => {
  const position = cursor ? parseUrlContentCursor(cursor) : undefined;
  const reusablePrepared =
    options?.prepared &&
    options.prepared.url === url &&
    options.prepared.content === content
      ? options.prepared
      : undefined;
  const digest = reusablePrepared?.digest ?? hashUrlContent(url, content);
  if (cursor && !position) {
    return {
      formatted:
        "Error opening URL: Invalid continuation cursor. Read the URL again without a cursor.",
      digest,
      tokenCount: 0,
    };
  }
  let tokens: number[];
  let prepared: PreparedUrlContent;
  if (reusablePrepared) {
    tokens = reusablePrepared.tokens;
    prepared = reusablePrepared;
  } else {
    tokens = safeEncode(content);
    if (decode(tokens) !== content) {
      return {
        formatted:
          "Error opening URL: The page text could not be decoded losslessly; no partial content was returned.",
        digest,
        tokenCount: tokens.length,
      };
    }
    prepared = { url, content, digest, tokens };
  }

  const start = position?.offset ?? 0;
  let startPrefix: string | undefined;
  let startCharOffset = 0;
  let startPrefixValid = true;
  if (position) {
    if (start >= tokens.length) {
      startPrefixValid = false;
    } else if (
      reusablePrepared?.lastCursorOffset === start &&
      reusablePrepared.lastCursorCharOffset !== undefined
    ) {
      startCharOffset = reusablePrepared.lastCursorCharOffset;
    } else {
      startPrefix = decode(tokens.slice(0, start));
      if (!content.startsWith(startPrefix)) {
        startPrefixValid = false;
      } else {
        startCharOffset = startPrefix.length;
      }
    }
  }

  if (position && position.digest !== digest) {
    const resolvedStartPrefix =
      startPrefix ?? content.slice(0, startCharOffset);
    const escalatedPrefixMatches =
      options?.verifiedEscalation === true &&
      typeof position.prefix === "string" &&
      startPrefixValid &&
      hashUrlContentPrefix(url, resolvedStartPrefix) === position.prefix;
    if (!escalatedPrefixMatches) {
      return {
        formatted:
          "Error opening URL: Page content changed since the previous result. Read the URL again without a cursor; do not combine different page versions.",
        digest,
        tokenCount: tokens.length,
        prepared,
      };
    }
  }
  if (position && !startPrefixValid) {
    return {
      formatted:
        "Error opening URL: Continuation cursor is beyond the page content. Read the URL again without a cursor.",
      digest,
      tokenCount: tokens.length,
      prepared,
    };
  }
  if (!position && tokens.length <= OPEN_URL_OUTPUT_TOKENS) {
    return { formatted: content, digest, tokenCount: tokens.length, prepared };
  }

  // Because `decode(tokens) === content`, a non-replacement boundary at `start`
  // guarantees `decode(tokens.slice(0, end)) === content.slice(0, startCharOffset) + decode(tokens.slice(start, end))`.
  const canDecodeWindowOnly =
    start === 0 ||
    (startCharOffset > 0 && content.charCodeAt(startCharOffset - 1) !== 0xfffd);

  // Reserve room for metadata, then enforce the complete result's token budget.
  let end = Math.min(start + OPEN_URL_OUTPUT_TOKENS - 256, tokens.length);
  for (;;) {
    // Token boundaries can split a Unicode code point. Move back to an exact
    // source prefix so adjacent windows reconstruct the original text losslessly.
    let pageText: string;
    let endCharOffset: number;
    if (canDecodeWindowOnly) {
      pageText = decode(tokens.slice(start, end));
      while (end > start && !content.startsWith(pageText, startCharOffset)) {
        end--;
        pageText = decode(tokens.slice(start, end));
      }
      endCharOffset = startCharOffset + pageText.length;
    } else {
      let prefixText = decode(tokens.slice(0, end));
      while (end > start && !content.startsWith(prefixText)) {
        end--;
        prefixText = decode(tokens.slice(0, end));
      }
      endCharOffset = prefixText.length;
      pageText = end > start ? decode(tokens.slice(start, end)) : "";
    }
    if (end <= start) {
      return {
        formatted:
          "Error opening URL: The page could not be split safely; no continuation cursor was returned.",
        digest,
        tokenCount: tokens.length,
        prepared,
      };
    }
    const cursorPayload: ContentCursor = {
      offset: end,
      digest,
      ...(options?.tokenBudget !== undefined
        ? { budget: options.tokenBudget }
        : {}),
      ...(options?.includePrefixHash
        ? {
            prefix: hashUrlContentPrefix(url, content.slice(0, endCharOffset)),
          }
        : {}),
    };
    const nextCursor = Buffer.from(JSON.stringify(cursorPayload)).toString(
      "base64url",
    );
    const footer =
      end < tokens.length
        ? `\n\n[More page content available. Call open_url with the same URL and cursor="${nextCursor}" to continue. Do not treat this partial page as complete.]`
        : "\n\n[End of page content.]";
    const result = `[Page content tokens ${start + 1}-${end} of ${tokens.length}]\n\n${pageText}${footer}`;
    const overflow = safeCountTokens(result) - OPEN_URL_OUTPUT_TOKENS;
    if (overflow <= 0) {
      prepared.lastCursorOffset = end;
      prepared.lastCursorCharOffset = endCharOffset;
      return { formatted: result, digest, tokenCount: tokens.length, prepared };
    }
    end -= overflow + 1;
  }
};

/** Consecutive, content-bound windows: no middle is discarded or summarized. */
export const formatUrlContentPage = (
  content: string,
  url: string,
  cursor?: string,
  options?: FormatUrlContentPageOptions,
): string =>
  formatUrlContentPageWithStats(content, url, cursor, options).formatted;
