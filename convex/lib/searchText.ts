import { safeCutIndex } from "../../lib/notes/policy";

export const MAX_SEARCH_LENGTH = 200;

/** Keep the 200 UTF-16 unit search limit without sending a partial character. */
export function normalizeSearchText(input?: string) {
  const text = input?.trim();
  return text && text.slice(0, safeCutIndex(text, MAX_SEARCH_LENGTH));
}
