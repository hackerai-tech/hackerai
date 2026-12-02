/**
 * The visible text of a stored message: its text parts only, never tool,
 * reasoning or file parts, joined and cut to `maxChars`.
 */
export const extractMessageText = (
  parts: unknown[],
  maxChars: number,
): string =>
  parts
    .flatMap((part) => {
      if (
        !part ||
        typeof part !== "object" ||
        !("type" in part) ||
        !("text" in part)
      ) {
        return [];
      }
      const candidate = part as { type?: unknown; text?: unknown };
      return candidate.type === "text" && typeof candidate.text === "string"
        ? [candidate.text]
        : [];
    })
    .join("\n")
    .trim()
    .slice(0, maxChars)
    // Convex cannot serialize a surrogate pair split by the UTF-16 limit.
    .replace(/[\uD800-\uDBFF]$/, "");
