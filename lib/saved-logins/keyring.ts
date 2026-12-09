import { z } from "zod";

// Worker only: app/ and convex/ must never import this module (a test checks).
const keyringSchema = z.object({
  active: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/),
  keys: z.record(
    z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/),
    z.string().regex(/^[a-fA-F0-9]{64}$/),
  ),
});

/** A missing or invalid SAVED_LOGIN_KEYS, told apart in the worker's run log. */
export class SavedLoginKeysError extends Error {
  constructor() {
    super("Saved login storage is unavailable");
    this.name = "SavedLoginKeysError";
  }
}

/** Reads SAVED_LOGIN_KEYS at call time and fails closed on any defect. */
export function savedLoginKeyring() {
  try {
    const result = keyringSchema.parse(
      JSON.parse(process.env.SAVED_LOGIN_KEYS ?? ""),
    );
    if (
      !Object.hasOwn(result.keys, result.active) ||
      Object.keys(result.keys).length > 5
    )
      throw new Error();
    return result;
  } catch {
    throw new SavedLoginKeysError();
  }
}
