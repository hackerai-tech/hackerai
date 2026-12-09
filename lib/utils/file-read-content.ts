const NUMBERED_FILE_HEADER_RE =
  /^Text file: [^\n]*\nLatest content with line numbers:\n/;
const TOO_LARGE_FILE_HEADER_RE =
  /^Text file: [^\n]*\nFile is too large to read in full\b/;
const LINE_NUMBER_PREFIX_RE = /^[ \t]*\d+\|/gm;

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
    const body = content.replace(NUMBERED_FILE_HEADER_RE, "");
    return body.replace(LINE_NUMBER_PREFIX_RE, "");
  }

  if (/^[ \t]*\d+\|/.test(content)) {
    return content.replace(LINE_NUMBER_PREFIX_RE, "");
  }

  return undefined;
}
