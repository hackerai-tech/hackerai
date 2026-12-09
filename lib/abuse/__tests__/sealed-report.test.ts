import { describe, expect, it } from "@jest/globals";
import {
  constants,
  createDecipheriv,
  generateKeyPairSync,
  privateDecrypt,
} from "node:crypto";
import {
  openSealedReport,
  parseSealedReportPublicKey,
  sealReport,
  type SealedReport,
} from "../sealed-report";

const rsa = (modulusLength: number) =>
  generateKeyPairSync("rsa", {
    modulusLength,
    publicKeyEncoding: { type: "spki", format: "der" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
const operator = rsa(2048);
const publicKeyBase64 = operator.publicKey.toString("base64");
const report = { verdict: "legitimate", findings: [{ request: "ok" }] };
const seal = () =>
  sealReport(parseSealedReportPublicKey(publicKeyBase64), report);

describe("parseSealedReportPublicKey", () => {
  it("accepts only a 2048-bit RSA SPKI in base64", () => {
    expect(parseSealedReportPublicKey(publicKeyBase64).asymmetricKeyType).toBe(
      "rsa",
    );
    const ec = generateKeyPairSync("ec", {
      namedCurve: "P-256",
      publicKeyEncoding: { type: "spki", format: "der" },
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
    });
    for (const rejected of [
      rsa(1024).publicKey.toString("base64"),
      rsa(3072).publicKey.toString("base64"),
      ec.publicKey.toString("base64"),
      `-----BEGIN PUBLIC KEY-----\n${publicKeyBase64}`,
      "not base64!",
    ]) {
      expect(() => parseSealedReportPublicKey(rejected)).toThrow(
        "Report public key must be a 2048-bit RSA SPKI in base64",
      );
    }
  });
});

describe("sealed reports", () => {
  it("opens by the documented contract without this module", () => {
    const sealed = seal();
    // Contract in sealed-report.ts: unwrap with RSA-OAEP-SHA256, then AES-256-GCM
    // with the version string as additional authenticated data.
    const key = privateDecrypt(
      {
        key: operator.privateKey,
        padding: constants.RSA_PKCS1_OAEP_PADDING,
        oaepHash: "sha256",
      },
      Buffer.from(sealed.wrappedKey, "base64"),
    );
    const decipher = createDecipheriv(
      "aes-256-gcm",
      key,
      Buffer.from(sealed.iv, "base64"),
    );
    decipher.setAAD(Buffer.from("sealed-report-v1"));
    decipher.setAuthTag(Buffer.from(sealed.tag, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(sealed.ciphertext, "base64")),
      decipher.final(),
    ]).toString("utf8");
    expect(JSON.parse(plaintext)).toEqual(report);
    expect(openSealedReport(sealed, operator.privateKey)).toEqual(report);
  });

  it("uses a fresh key and nonce for every report", () => {
    const [first, second] = [seal(), seal()];
    expect(first.iv).not.toBe(second.iv);
    expect(first.wrappedKey).not.toBe(second.wrappedKey);
  });

  it("refuses a tampered envelope or the wrong private key", () => {
    const flip = (value: string) => {
      const bytes = Buffer.from(value, "base64");
      bytes[0] ^= 1;
      return bytes.toString("base64");
    };
    const sealed = seal();
    const tampered: SealedReport[] = (
      ["wrappedKey", "iv", "tag", "ciphertext"] as const
    ).map((field) => ({ ...sealed, [field]: flip(sealed[field]) }));
    for (const envelope of tampered) {
      expect(() => openSealedReport(envelope, operator.privateKey)).toThrow(
        "Sealed report could not be opened",
      );
    }
    expect(() => openSealedReport(sealed, rsa(2048).privateKey)).toThrow(
      "Sealed report could not be opened",
    );
  });
});
