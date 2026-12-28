export const MIN_MESSAGE_SEARCH_QUERY_LENGTH = 3;
export const MAX_MESSAGE_SEARCH_QUERY_LENGTH = 256;
export const MESSAGE_SEARCH_SNIPPET_MAX_CHARS = 260;

const SEARCH_SNIPPET_LEADING_CONTEXT_CHARS = 60;
const SEARCH_SNIPPET_WORD_SNAP_CHARS = 15;
const ELLIPSIS = "...";

const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

/**
 * Maps a UTF-16 range `[lowerStart, lowerStart + lowerLength)` in
 * `content.toLowerCase()` back to its exact UTF-16 range in `content`, so
 * length-changing case folds (such as `"İ"` → `"i\u0307"`) never shift the
 * snippet window off the matched text.
 */
const mapLowerRangeToOriginal = (
  content: string,
  lowerStart: number,
  lowerLength: number,
): { index: number; length: number } => {
  if (lowerLength <= 0) return { index: 0, length: 0 };

  let lowerPos = 0;
  let origStart = -1;
  const lowerEnd = lowerStart + lowerLength;

  for (let i = 0; i < content.length;) {
    const code = content.charCodeAt(i);
    const step =
      isHighSurrogate(code) &&
      i + 1 < content.length &&
      isLowSurrogate(content.charCodeAt(i + 1))
        ? 2
        : 1;

    if (origStart === -1 && lowerPos >= lowerStart) {
      origStart = i;
    }

    lowerPos += content.slice(i, i + step).toLowerCase().length;
    i += step;

    if (origStart !== -1 && lowerPos >= lowerEnd) {
      return { index: origStart, length: i - origStart };
    }
  }

  if (origStart !== -1) {
    return { index: origStart, length: content.length - origStart };
  }
  return { index: 0, length: 0 };
};

const findSnippetMatchRange = (
  content: string,
  searchQuery: string,
): { index: number; length: number } => {
  const query = searchQuery.trim().toLowerCase();
  if (!query) return { index: 0, length: 0 };

  const lower = content.toLowerCase();
  const resolveRange = (index: number, length: number) =>
    lower.length === content.length
      ? { index, length }
      : mapLowerRangeToOriginal(content, index, length);

  const fullMatch = lower.indexOf(query);
  if (fullMatch !== -1) {
    return resolveRange(fullMatch, query.length);
  }

  const tokens = query.split(/\s+/).filter(Boolean);
  let bestIndex = -1;
  let bestLength = 0;

  for (const token of tokens) {
    if (token.length < 2) continue;
    const idx = lower.indexOf(token);
    if (idx !== -1 && (bestIndex === -1 || idx < bestIndex)) {
      bestIndex = idx;
      bestLength = token.length;
    }
  }

  if (bestIndex !== -1) {
    return resolveRange(bestIndex, bestLength);
  }

  for (const token of tokens) {
    const idx = lower.indexOf(token);
    if (idx !== -1 && (bestIndex === -1 || idx < bestIndex)) {
      bestIndex = idx;
      bestLength = token.length;
    }
  }

  return bestIndex !== -1
    ? resolveRange(bestIndex, bestLength)
    : { index: 0, length: 0 };
};

/**
 * Extracts a compact, surrogate-safe, match-centered snippet around the search
 * query so search results do not ship full multi-kilobyte message bodies.
 */
export function buildMessageSearchSnippet(
  content: string,
  searchQuery: string,
  maxLength: number = MESSAGE_SEARCH_SNIPPET_MAX_CHARS,
): string {
  if (!content || content.length <= maxLength) return content;
  if (maxLength <= ELLIPSIS.length * 2) {
    let end = Math.max(0, maxLength);
    if (end > 0 && isHighSurrogate(content.charCodeAt(end - 1))) end -= 1;
    return content.slice(0, end);
  }

  const { index: matchIndex, length: matchLength } = findSnippetMatchRange(
    content,
    searchQuery,
  );
  const matchEnd = matchIndex + matchLength;

  let start = Math.max(
    0,
    Math.min(
      matchIndex - SEARCH_SNIPPET_LEADING_CONTEXT_CHARS,
      content.length - (maxLength - ELLIPSIS.length),
    ),
  );

  if (start > 0) {
    const spaceIdx = content.indexOf(" ", start);
    if (
      spaceIdx !== -1 &&
      spaceIdx < matchIndex &&
      spaceIdx - start <= SEARCH_SNIPPET_WORD_SNAP_CHARS
    ) {
      start = spaceIdx + 1;
    }
    if (start < content.length && isLowSurrogate(content.charCodeAt(start))) {
      start += 1;
    }
  }

  const hasPrefix = start > 0;
  const prefixLen = hasPrefix ? ELLIPSIS.length : 0;
  const hasSuffix = start + (maxLength - prefixLen) < content.length;
  const suffixLen = hasSuffix ? ELLIPSIS.length : 0;
  let end = Math.min(content.length, start + maxLength - prefixLen - suffixLen);

  if (hasSuffix) {
    const minEnd = Math.min(end, Math.max(start, matchEnd));
    const lastSpaceIdx = content.lastIndexOf(" ", end);
    if (
      lastSpaceIdx >= minEnd &&
      end - lastSpaceIdx <= SEARCH_SNIPPET_WORD_SNAP_CHARS
    ) {
      end = lastSpaceIdx;
    }
    if (end > start && isHighSurrogate(content.charCodeAt(end - 1))) {
      end -= 1;
    }
  }

  return `${hasPrefix ? ELLIPSIS : ""}${content.slice(start, end)}${hasSuffix ? ELLIPSIS : ""}`;
}

export type MessageSearchTextSegment = {
  text: string;
  isMatch: boolean;
};

const SEARCH_COLLATOR = new Intl.Collator(undefined, {
  usage: "search",
  sensitivity: "accent",
});

const PRINTABLE_ASCII_RE = /^[\t\n\r\x20-\x7e]+$/;

const findCaseInsensitiveMatch = (
  text: string,
  query: string,
  fromIndex: number,
  lowerText?: string,
  lowerQuery?: string,
): number => {
  if (lowerText !== undefined && lowerQuery !== undefined) {
    let candidate = lowerText.indexOf(lowerQuery, fromIndex);
    while (candidate !== -1) {
      if (
        SEARCH_COLLATOR.compare(
          text.slice(candidate, candidate + query.length),
          query,
        ) === 0
      ) {
        return candidate;
      }
      candidate = lowerText.indexOf(lowerQuery, candidate + 1);
    }
    return -1;
  }

  const lastStartIndex = text.length - query.length;
  for (let index = fromIndex; index <= lastStartIndex; index += 1) {
    if (
      SEARCH_COLLATOR.compare(
        text.slice(index, index + query.length),
        query,
      ) === 0
    ) {
      return index;
    }
  }
  return -1;
};

/**
 * Split text around literal, case-insensitive matches without compiling user
 * input as a regular expression. This keeps large or regex-like pasted input
 * from becoming part of a browser SyntaxError.
 */
export function splitTextBySearchTerm(
  text: string,
  searchTerm: string,
): MessageSearchTextSegment[] {
  const query = searchTerm.trim();
  if (!query || query.length > MAX_MESSAGE_SEARCH_QUERY_LENGTH) {
    return [{ text, isMatch: false }];
  }

  const useAsciiPrefilter =
    text.length >= query.length &&
    PRINTABLE_ASCII_RE.test(query) &&
    PRINTABLE_ASCII_RE.test(text);
  const lowerText = useAsciiPrefilter ? text.toLowerCase() : undefined;
  const lowerQuery = useAsciiPrefilter ? query.toLowerCase() : undefined;

  const segments: MessageSearchTextSegment[] = [];
  let cursor = 0;

  while (cursor < text.length) {
    const matchIndex = findCaseInsensitiveMatch(
      text,
      query,
      cursor,
      lowerText,
      lowerQuery,
    );
    if (matchIndex === -1) break;

    if (matchIndex > cursor) {
      segments.push({ text: text.slice(cursor, matchIndex), isMatch: false });
    }
    segments.push({
      text: text.slice(matchIndex, matchIndex + query.length),
      isMatch: true,
    });
    cursor = matchIndex + query.length;
  }

  if (cursor < text.length) {
    segments.push({ text: text.slice(cursor), isMatch: false });
  }

  return segments.length > 0 ? segments : [{ text, isMatch: false }];
}
