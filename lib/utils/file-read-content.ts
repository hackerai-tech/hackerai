const NUMBERED_FILE_HEADER_RE =
  /^Text file: [^\n]*\nLatest content with line numbers:\n/;
const TOO_LARGE_FILE_HEADER_RE =
  /^Text file: [^\n]*\nFile is too large to read in full\b/;
// The page notice from a current read, or the older range-size notice.
const RANGE_TRUNCATED_NOTICE_RE =
  /\n\n\[(?:Showing (?:lines \d+-|only the start of line )\d+[^\n]*|Range output truncated at [^\n\]]+\. Request a narrower line range to continue\.)\]$/;
const TOKEN_TRUNCATION_MARKER =
  "\n\n[Content truncated due to size limit. Use line ranges to read in chunks]\n\n";
const LINE_NUMBER_PREFIX_RE = /^[ \t]*\d+\|/;
const PRODUCER_LINE_NUMBER_RE = /^[ \t]*(\d+)\|/;

/**
 * Strips at most one horizontal line-number prefix per LF-delimited line so
 * lone CR (`\r`), U+2028, and U+2029 inside source lines are never treated as
 * line boundaries.
 */
function stripLineNumberPrefixes(body: string): string {
  return body
    .split("\n")
    .map((line) => line.replace(LINE_NUMBER_PREFIX_RE, ""))
    .join("\n");
}

/**
 * Strips line-number prefixes from a `file` `read` body while preserving the
 * first partial fragment after a token-truncation marker so source text like
 * `123|literal` is not misidentified as a line-number prefix.
 */
function stripNumberedReadBody(body: string): string {
  const markerIndex = body.indexOf(TOKEN_TRUNCATION_MARKER);
  if (markerIndex === -1) {
    return stripLineNumberPrefixes(body);
  }

  const head = body.slice(0, markerIndex);
  const tail = body.slice(markerIndex + TOKEN_TRUNCATION_MARKER.length);
  const tailLines = tail.split("\n");

  if (tailLines.length > 0) {
    // Only strip tailLines[0] if it carries the exact padded producer prefix
    // preceding tailLines[1]; otherwise treat it as a partial tail fragment
    // whose producer prefix was already removed by the token cut.
    const nextMatch =
      tailLines.length >= 2 ? PRODUCER_LINE_NUMBER_RE.exec(tailLines[1]) : null;
    const nextLineNumber = nextMatch ? Number.parseInt(nextMatch[1], 10) : NaN;
    const expectedPrevPrefix =
      Number.isFinite(nextLineNumber) && nextLineNumber > 1
        ? `${String(nextLineNumber - 1).padStart(6)}|`
        : null;

    if (expectedPrevPrefix) {
      // Match the full padded prefix or any trailing suffix left by a token cut
      // inside leading spaces (e.g. " 746|" or "746|" for line 746), while
      // leaving unrelated digit-pipe source text such as "123|literal" intact.
      const partialPrefixMatch = /^ *(\d+)\|/.exec(tailLines[0]);
      if (
        partialPrefixMatch &&
        partialPrefixMatch[1] === String(nextLineNumber - 1) &&
        expectedPrevPrefix.endsWith(partialPrefixMatch[0])
      ) {
        tailLines[0] = tailLines[0].slice(partialPrefixMatch[0].length);
      }
    }

    for (let i = 1; i < tailLines.length; i += 1) {
      tailLines[i] = tailLines[i].replace(LINE_NUMBER_PREFIX_RE, "");
    }
  }

  return `${stripLineNumberPrefixes(head)}${TOKEN_TRUNCATION_MARKER}${tailLines.join("\n")}`;
}

/**
 * Reports whether a `file` `read` output carries the producer's unnumbered
 * truncation notice (distinct from numbered source lines) and no complete
 * `originalContent` to show instead.
 */
export function isRangeTruncatedFileReadOutput(output: unknown): boolean {
  if (typeof output !== "object" || output === null) return false;
  const { content, originalContent } = output as Record<string, unknown>;
  return (
    typeof originalContent !== "string" &&
    typeof content === "string" &&
    NUMBERED_FILE_HEADER_RE.test(content) &&
    RANGE_TRUNCATED_NOTICE_RE.test(content)
  );
}

/**
 * Extracts raw file text from a `file` tool `read` output.
 * Keeps full backward compatibility with historical messages that stored
 * `originalContent`, and derives clean content from line-numbered `content`
 * when `originalContent` is omitted.
 */
export function extractFileReadContent(output: unknown): string | undefined {
  if (typeof output !== "object" || output === null) {
    return undefined;
  }

  const record = output as Record<string, unknown>;
  if (typeof record.originalContent === "string") {
    return record.originalContent;
  }

  if (typeof record.content !== "string") {
    return undefined;
  }

  const content = record.content;
  if (TOO_LARGE_FILE_HEADER_RE.test(content)) {
    return undefined;
  }

  if (NUMBERED_FILE_HEADER_RE.test(content)) {
    // Strip the producer's unnumbered range notice before removing line
    // prefixes so identical text inside a numbered source line is preserved.
    const body = content
      .replace(NUMBERED_FILE_HEADER_RE, "")
      .replace(RANGE_TRUNCATED_NOTICE_RE, "");
    return stripNumberedReadBody(body);
  }

  if (LINE_NUMBER_PREFIX_RE.test(content)) {
    return stripLineNumberPrefixes(content);
  }

  return undefined;
}
