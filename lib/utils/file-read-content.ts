const NUMBERED_FILE_HEADER_RE =
  /^Text file: [^\n]*\nLatest content with line numbers:\n/;
const TOO_LARGE_FILE_HEADER_RE =
  /^Text file: [^\n]*\nFile is too large to read in full\b/;
const RANGE_TRUNCATED_NOTICE_RE =
  /\n\n\[Range output truncated at [^\n\]]+\. Request a narrower line range to continue\.\]$/;
const LINE_NUMBER_PREFIX_RE = /^[ \t]*\d+\|/;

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
 * Reports whether a `file` `read` output carries the producer's unnumbered
 * range-truncation notice (distinct from numbered source lines).
 */
export function isRangeTruncatedFileReadOutput(output: unknown): boolean {
  if (typeof output !== "object" || output === null) return false;
  const content = (output as Record<string, unknown>).content;
  return (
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
    return stripLineNumberPrefixes(body);
  }

  if (LINE_NUMBER_PREFIX_RE.test(content)) {
    return stripLineNumberPrefixes(content);
  }

  return undefined;
}
