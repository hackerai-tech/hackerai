/**
 * Note text is untrusted data. Reserved prompt-wrapper tags must not survive a
 * note, or a note can close the surrounding block and forge new instructions.
 *
 * Any `<` that starts a reserved name is neutralized, with or without a
 * closing `>` and with spaces inside, so a tag split across note fields cannot
 * reassemble. Callers apply this to the assembled note text as well as to each
 * field. Nothing is removed, so neutralizing cannot form a new tag.
 */
// One whitespace run on each side of the optional slash: two adjacent
// `\s*` around an optional `/` backtrack quadratically on a long space run.
const RESERVED_TAG_START =
  /<(\s*(?:\/\s*)?(?:notes|user_notes|system-reminder)\b)([^<>]*)(>?)/gi;

export const neutralizePromptWrapperTags = (text: string): string =>
  text.replace(
    RESERVED_TAG_START,
    (_tag, name: string, rest: string, close: string) =>
      `‹${name}${rest}${close ? "›" : ""}`,
  );
