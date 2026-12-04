/**
 * Note text is untrusted data. Reserved prompt-wrapper tags must not survive a
 * note, or a note can close the surrounding block and forge new instructions.
 */
export const neutralizePromptWrapperTags = (text: string): string =>
  text.replace(/<\/?(?:notes|user_notes|system-reminder)\b[^>]*>/gi, (tag) =>
    tag.replace(/</g, "\u2039").replace(/>/g, "\u203a"),
  );
