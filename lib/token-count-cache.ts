import { createHash } from "node:crypto";
import { safeCountTokens } from "@/lib/token-utils";

/** More texts than one conversation holds; a few MB when full. */
export const MAX_REMEMBERED_TOKEN_COUNTS = 20_000;

const countsByHash = new Map<string, number>();

/**
 * `safeCountTokens` for texts an Agent run counts again before every step.
 * Remembers a hash and a number, never the text. Server only: `token-utils`
 * also loads in the browser and Convex, which have no `node:crypto`.
 */
export const countTokensOnce = (text: string): number => {
  // UTF-16 is lossless; UTF-8 would hash all unpaired surrogates alike.
  const hash = createHash("sha256").update(text, "utf16le").digest("base64");
  const remembered = countsByHash.get(hash);
  if (remembered !== undefined) return remembered;
  const count = safeCountTokens(text);
  if (countsByHash.size >= MAX_REMEMBERED_TOKEN_COUNTS) {
    // A Map keeps insertion order, so its first key is the oldest.
    countsByHash.delete(countsByHash.keys().next().value!);
  }
  countsByHash.set(hash, count);
  return count;
};
