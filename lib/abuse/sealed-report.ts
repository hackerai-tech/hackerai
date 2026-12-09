import {
  constants,
  createCipheriv,
  createDecipheriv,
  createPublicKey,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
  type KeyLike,
  type KeyObject,
} from "node:crypto";

/**
 * Hybrid envelope for reports only an operator may read: a random AES-256-GCM
 * key encrypts the JSON report, and RSA-OAEP with SHA-256 wraps that key for
 * the operator's 2048-bit public key. The private key never reaches the task.
 *
 * To open a report without this code: `report` is
 * `{ version, wrappedKey, iv, tag, ciphertext }`, each value after `version`
 * standard base64. Reject the report unless `version` is `sealed-report-v1`.
 * Decrypt `wrappedKey` with RSA-OAEP using SHA-256 for both
 * the hash and MGF1, with no label, to get a 32-byte key. Decrypt `ciphertext`
 * with AES-256-GCM using that key, the 12-byte `iv`, the 16-byte `tag` and the
 * UTF-8 additional authenticated data `sealed-report-v1`. The plaintext is
 * UTF-8 JSON. Reject the report if any step fails.
 */
export const SEALED_REPORT_VERSION = "sealed-report-v1";

export type SealedReport = {
  version: typeof SEALED_REPORT_VERSION;
  /** RSA-OAEP-SHA256-wrapped 32-byte AES key, base64. */
  wrappedKey: string;
  /** 12-byte AES-GCM nonce, base64. */
  iv: string;
  /** 16-byte AES-GCM authentication tag, base64. */
  tag: string;
  /** AES-256-GCM ciphertext of the UTF-8 JSON report, base64. */
  ciphertext: string;
};

const RSA_MODULUS_BITS = 2048;
// A 2048-bit RSA SPKI is 294 DER bytes, 392 base64 characters.
export const SEALED_REPORT_PUBLIC_KEY_MAX_CHARS = 600;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Parse a base64 DER SPKI public key, accepting only 2048-bit RSA. Throws a
 * fixed message so the key is never echoed.
 */
export function parseSealedReportPublicKey(base64: string): KeyObject {
  try {
    if (
      base64.length > SEALED_REPORT_PUBLIC_KEY_MAX_CHARS ||
      !BASE64.test(base64)
    )
      throw new Error();
    const key = createPublicKey({
      key: Buffer.from(base64, "base64"),
      format: "der",
      type: "spki",
    });
    if (
      key.asymmetricKeyType !== "rsa" ||
      key.asymmetricKeyDetails?.modulusLength !== RSA_MODULUS_BITS
    )
      throw new Error();
    return key;
  } catch {
    throw new Error("Report public key must be a 2048-bit RSA SPKI in base64");
  }
}

// Binds the ciphertext to this envelope format.
const aad = () => Buffer.from(SEALED_REPORT_VERSION, "utf8");

export function sealReport(
  publicKey: KeyObject,
  report: unknown,
): SealedReport {
  const key = randomBytes(32);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  cipher.setAAD(aad());
  const ciphertext = Buffer.concat([
    cipher.update(JSON.stringify(report), "utf8"),
    cipher.final(),
  ]);
  const wrappedKey = publicEncrypt(
    {
      key: publicKey,
      padding: constants.RSA_PKCS1_OAEP_PADDING,
      oaepHash: "sha256",
    },
    key,
  );
  return {
    version: SEALED_REPORT_VERSION,
    wrappedKey: wrappedKey.toString("base64"),
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

/** Operator-side readback; any tampering fails with one fixed message. */
export function openSealedReport(
  sealed: SealedReport,
  privateKey: KeyLike,
): unknown {
  try {
    if (sealed.version !== SEALED_REPORT_VERSION) throw new Error();
    const key = privateDecrypt(
      {
        key: privateKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256",
      },
      Buffer.from(sealed.wrappedKey, "base64"),
    );
    const iv = Buffer.from(sealed.iv, "base64");
    const tag = Buffer.from(sealed.tag, "base64");
    if (key.length !== 32 || iv.length !== 12 || tag.length !== 16)
      throw new Error();
    const decipher = createDecipheriv("aes-256-gcm", key, iv, {
      authTagLength: 16,
    });
    decipher.setAAD(aad());
    decipher.setAuthTag(tag);
    return JSON.parse(
      Buffer.concat([
        decipher.update(Buffer.from(sealed.ciphertext, "base64")),
        decipher.final(),
      ]).toString("utf8"),
    );
  } catch {
    throw new Error("Sealed report could not be opened");
  }
}
