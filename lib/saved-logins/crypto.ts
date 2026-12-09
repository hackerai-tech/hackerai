import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import {
  SAVED_LOGIN_ENVELOPE_VERSION,
  SAVED_LOGIN_MAX_PLAINTEXT_BYTES,
} from "../../convex/lib/savedLoginEnvelope";
import { SavedLoginKeysError, savedLoginKeyring } from "./keyring";

/**
 * Where a saved login belongs and where it may be used. The AAD binds all of
 * it, so an envelope copied to another user, project, the personal scope,
 * another name or another origin list fails to open.
 */
export type SavedLoginBinding = {
  userId: string;
  /** Omit for the personal scope. */
  projectId?: string;
  name: string;
  /** Exact http(s) origins. Order does not matter to the binding. */
  origins: string[];
};

// IDs are bound as plain fields, so they must not contain ":". The name and
// origins are hashed, so their free text cannot shift into another field.
const BINDING_ID = /^[A-Za-z0-9_-]{1,128}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

const sha256 = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");

function isOrigin(value: string) {
  try {
    return new URL(value).origin === value && /^https?:/.test(value);
  } catch {
    return false;
  }
}

function additionalData({
  userId,
  projectId,
  name,
  origins,
}: SavedLoginBinding) {
  if (
    !BINDING_ID.test(userId) ||
    (projectId !== undefined && !BINDING_ID.test(projectId)) ||
    !name ||
    origins.length === 0 ||
    new Set(origins).size !== origins.length ||
    !origins.every(isOrigin)
  ) {
    throw new Error("Saved login binding is invalid");
  }
  // Origins cannot contain a newline, so the join is unambiguous.
  const originsHash = sha256([...origins].sort().join("\n"));
  return Buffer.from(
    `saved-login:${SAVED_LOGIN_ENVELOPE_VERSION}:${userId}:${projectId ?? "personal"}:${sha256(name)}:${originsHash}`,
    "utf8",
  );
}

/** Strict base64url: no padding, no other alphabet, canonical length. */
function decodeBase64Url(value: string, expectedBytes?: number) {
  if (!BASE64URL.test(value)) throw new Error();
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) throw new Error();
  if (expectedBytes !== undefined && bytes.length !== expectedBytes)
    throw new Error();
  return bytes;
}

/** Encrypts with the active key. Errors never include the plaintext. */
export function encryptSavedLogin(
  binding: SavedLoginBinding,
  plaintext: string,
): string {
  const data = Buffer.from(plaintext, "utf8");
  if (data.length === 0 || data.length > SAVED_LOGIN_MAX_PLAINTEXT_BYTES) {
    throw new Error("Saved login state is empty or too large");
  }
  const aad = additionalData(binding);
  const config = savedLoginKeyring();
  const iv = randomBytes(12);
  const cipher = createCipheriv(
    "aes-256-gcm",
    Buffer.from(config.keys[config.active], "hex"),
    iv,
  );
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
  return [
    SAVED_LOGIN_ENVELOPE_VERSION,
    config.active,
    iv.toString("base64url"),
    cipher.getAuthTag().toString("base64url"),
    ciphertext.toString("base64url"),
  ].join(".");
}

/** Decrypts with the envelope's own key id, so rotated keys still open. */
export function decryptSavedLogin(
  binding: SavedLoginBinding,
  envelope: string,
): string {
  try {
    const parts = envelope.split(".");
    if (parts.length !== 5) throw new Error();
    const [version, keyId, iv, tag, ciphertext] = parts;
    const config = savedLoginKeyring();
    if (
      version !== SAVED_LOGIN_ENVELOPE_VERSION ||
      !Object.hasOwn(config.keys, keyId)
    )
      throw new Error();
    const data = decodeBase64Url(ciphertext);
    if (data.length > SAVED_LOGIN_MAX_PLAINTEXT_BYTES) throw new Error();
    const decipher = createDecipheriv(
      "aes-256-gcm",
      Buffer.from(config.keys[keyId], "hex"),
      decodeBase64Url(iv, 12),
    );
    decipher.setAAD(additionalData(binding));
    decipher.setAuthTag(decodeBase64Url(tag, 16));
    return Buffer.concat([decipher.update(data), decipher.final()]).toString(
      "utf8",
    );
  } catch (error) {
    // A missing keyring is the worker's setup, not this envelope.
    if (error instanceof SavedLoginKeysError) throw error;
    throw new Error("Saved login could not be read");
  }
}
