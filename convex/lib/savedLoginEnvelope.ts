/**
 * Shape checks for the saved-login ciphertext envelope:
 * `v2.<keyId>.<iv>.<tag>.<ciphertext>`, base64url, 12-byte IV, 16-byte tag.
 * v2 binds the origin list in the AAD; v1 (name only) is retired, and no v1
 * row was ever written. Convex validates the shape only; it holds no key and
 * never decrypts.
 */
export const SAVED_LOGIN_ENVELOPE_VERSION = "v2";
export const SAVED_LOGIN_MAX_PLAINTEXT_BYTES = 64 * 1024;

const KEY_ID = /^[A-Za-z0-9_-]{1,32}$/;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const base64UrlLength = (bytes: number) => Math.ceil((bytes * 4) / 3);

// AES-GCM ciphertext is as long as its plaintext.
const MAX_CIPHERTEXT_CHARS = base64UrlLength(SAVED_LOGIN_MAX_PLAINTEXT_BYTES);
export const SAVED_LOGIN_MAX_ENVELOPE_LENGTH =
  SAVED_LOGIN_ENVELOPE_VERSION.length +
  32 +
  base64UrlLength(12) +
  base64UrlLength(16) +
  MAX_CIPHERTEXT_CHARS +
  4;

export function isSavedLoginEnvelope(envelope: string): boolean {
  if (envelope.length > SAVED_LOGIN_MAX_ENVELOPE_LENGTH) return false;
  const parts = envelope.split(".");
  if (parts.length !== 5) return false;
  const [version, keyId, iv, tag, ciphertext] = parts;
  return (
    version === SAVED_LOGIN_ENVELOPE_VERSION &&
    KEY_ID.test(keyId) &&
    BASE64URL.test(iv) &&
    iv.length === base64UrlLength(12) &&
    BASE64URL.test(tag) &&
    tag.length === base64UrlLength(16) &&
    BASE64URL.test(ciphertext) &&
    ciphertext.length <= MAX_CIPHERTEXT_CHARS
  );
}
