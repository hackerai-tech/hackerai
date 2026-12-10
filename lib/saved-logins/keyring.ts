import { z } from "zod";

/*
 * SAVED_LOGIN_KEYS: {"active":"<id>","keys":{"<id>":"<64 hex>"}}. The Trigger
 * worker seals every saved login with the active key before it reaches Convex;
 * Convex stores the envelope but cannot open it, and the app never reads this.
 *
 * Deploy: generate a separate keyring for Development, Preview and Production
 * (never copy a key between them), set it in Trigger.dev Environment Variables
 * for that environment, then verify with a save from a new Agent run. A run
 * already in progress when the variable changed is not a valid check. A worker
 * without a valid keyring cannot save or load logins; its run log shows
 * `stage: keys` (see runtime.ts).
 *
 * Rotation: add the new key, make it active, and keep older keys (five at
 * most) while envelopes sealed with them exist. Each envelope names its key, so
 * removing a key makes every login sealed with it unreadable: those are
 * skipped at load and must be saved again.
 *
 * Worker only: app/ and convex/ must never import this module (a test checks).
 */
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
