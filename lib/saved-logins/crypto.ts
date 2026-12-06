import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { SAVED_LOGIN_MAX_PLAINTEXT_BYTES } from "../../convex/lib/savedLoginEnvelope";
import { savedLoginKeyring } from "./keyring";

/**
 * Where a saved login belongs. The AAD binds all three, so an envelope copied
 * to another user, project, the personal scope or another name fails to open.
 */
export type SavedLoginBinding = {
  userId: string;
  /** Omit for the personal scope. */
  projectId?: string;
  name: string;
};

// IDs are bound before the free-text name, so they must not contain ":".
const BINDING_ID = /^[A-Za-z0-9_-]{1,128}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

function additionalData({ userId, projectId, name }: SavedLoginBinding) {
  if (
    !BINDING_ID.test(userId) ||
    (projectId !== undefined && !BINDING_ID.test(projectId)) ||
    !name
  ) {
    throw new Error("Saved login binding is invalid");
  }
  return Buffer.from(
    `saved-login:v1:${userId}:${projectId ?? "personal"}:${name}`,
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
): { envelope: string; keyVersion: string } {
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
  return {
    envelope: [
      "v1",
      config.active,
      iv.toString("base64url"),
      cipher.getAuthTag().toString("base64url"),
      ciphertext.toString("base64url"),
    ].join("."),
    keyVersion: config.active,
  };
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
    if (version !== "v1" || !Object.hasOwn(config.keys, keyId))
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
  } catch {
    throw new Error("Saved login could not be read");
  }
}
