import { afterEach, describe, expect, it } from "@jest/globals";
import { decryptSavedLogin, encryptSavedLogin } from "../crypto";
import { SavedLoginKeysError } from "../keyring";
import {
  SAVED_LOGIN_MAX_ENVELOPE_LENGTH,
  SAVED_LOGIN_MAX_PLAINTEXT_BYTES,
  isSavedLoginEnvelope,
} from "../../../convex/lib/savedLoginEnvelope";

const KEY_1 = "1".repeat(64);
const KEY_2 = "2".repeat(64);
const original = process.env.SAVED_LOGIN_KEYS;
const useKeys = (active: string, keys: Record<string, string>) => {
  process.env.SAVED_LOGIN_KEYS = JSON.stringify({ active, keys });
};
afterEach(() => {
  if (original === undefined) delete process.env.SAVED_LOGIN_KEYS;
  else process.env.SAVED_LOGIN_KEYS = original;
});

const ORIGINS = ["https://app.example.test", "https://api.example.test"];
const project = {
  userId: "user_1",
  projectId: "jd7abc123",
  name: "alice",
  origins: ORIGINS,
};
const STATE = JSON.stringify({
  cookies: [
    {
      name: "session",
      value: "synthetic-session-4f1c",
      domain: "app.example.test",
    },
  ],
  origins: [],
});

function readError(
  binding: Parameters<typeof decryptSavedLogin>[0],
  envelope: string,
) {
  try {
    decryptSavedLogin(binding, envelope);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected decryption to fail");
}

/** Replace one segment of `v2.<key>.<iv>.<tag>.<ct>`. */
const withSegment = (envelope: string, index: number, value: string) =>
  envelope
    .split(".")
    .map((part, i) => (i === index ? value : part))
    .join(".");

describe("saved login envelope", () => {
  it("round-trips for a project and for the personal scope", () => {
    useKeys("k1", { k1: KEY_1 });
    const sealed = encryptSavedLogin(project, STATE);
    expect(sealed).toMatch(
      /^v2\.k1\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]+$/,
    );
    expect(sealed).not.toContain("synthetic-session");
    expect(decryptSavedLogin(project, sealed)).toBe(STATE);

    const personal = { userId: "user_1", name: "alice", origins: ORIGINS };
    expect(
      decryptSavedLogin(personal, encryptSavedLogin(personal, STATE)),
    ).toBe(STATE);
  });

  it.each([
    ["another user", { ...project, userId: "user_2" }],
    ["another project", { ...project, projectId: "jd7other" }],
    [
      "the personal scope",
      { userId: "user_1", name: "alice", origins: ORIGINS },
    ],
    ["another name", { ...project, name: "bob" }],
    [
      "an added origin",
      { ...project, origins: [...ORIGINS, "https://evil.test"] },
    ],
    ["a removed origin", { ...project, origins: [ORIGINS[0]] }],
    [
      "a changed origin",
      { ...project, origins: [ORIGINS[0], "https://api.evil.test"] },
    ],
    // Without separators, "a" + ":b" and "a:" + "b" would bind the same bytes.
    ["a name that shifts into the origins", { ...project, name: "alice:x" }],
  ])("does not open for %s (AAD binding)", (_label, binding) => {
    useKeys("k1", { k1: KEY_1 });
    const envelope = encryptSavedLogin(project, STATE);
    expect(readError(binding, envelope)).toBe("Saved login could not be read");
  });

  it("opens with the same origins in another order (origins[0] is only the check target)", () => {
    useKeys("k1", { k1: KEY_1 });
    const envelope = encryptSavedLogin(project, STATE);
    expect(
      decryptSavedLogin(
        { ...project, origins: [...ORIGINS].reverse() },
        envelope,
      ),
    ).toBe(STATE);
  });

  it.each([
    ["no origin", []],
    ["a duplicate origin", [ORIGINS[0], ORIGINS[0]]],
    ["a path", ["https://app.example.test/login"]],
  ])("refuses a binding with %s", (_label, origins) => {
    useKeys("k1", { k1: KEY_1 });
    expect(() => encryptSavedLogin({ ...project, origins }, STATE)).toThrow(
      "Saved login binding is invalid",
    );
  });

  it("refuses a project id that would make the AAD ambiguous", () => {
    useKeys("k1", { k1: KEY_1 });
    expect(() =>
      encryptSavedLogin({ ...project, projectId: "personal:alice" }, STATE),
    ).toThrow("Saved login binding is invalid");
  });

  it.each([
    [
      "a flipped ciphertext byte",
      (e: string) => {
        const ct = Buffer.from(e.split(".")[4], "base64url");
        ct[0] ^= 1;
        return withSegment(e, 4, ct.toString("base64url"));
      },
    ],
    [
      "a flipped tag byte",
      (e: string) => {
        const tag = Buffer.from(e.split(".")[3], "base64url");
        tag[0] ^= 1;
        return withSegment(e, 3, tag.toString("base64url"));
      },
    ],
    [
      "another IV",
      (e: string) => withSegment(e, 2, Buffer.alloc(12).toString("base64url")),
    ],
    [
      "a short IV",
      (e: string) => withSegment(e, 2, Buffer.alloc(8).toString("base64url")),
    ],
    [
      "a truncated tag",
      (e: string) => withSegment(e, 3, Buffer.alloc(12).toString("base64url")),
    ],
    ["padding", (e: string) => `${e}=`],
    ["an extra segment", (e: string) => `${e}.x`],
    ["the retired v1 format", (e: string) => withSegment(e, 0, "v1")],
    ["an unknown key id", (e: string) => withSegment(e, 1, "k9")],
    ["an inherited key id", (e: string) => withSegment(e, 1, "constructor")],
    [
      "a non-canonical base64url character",
      (e: string) => withSegment(e, 4, `${e.split(".")[4]}+`),
    ],
  ])("fails closed on %s without echoing plaintext", (_label, tamper) => {
    useKeys("k1", { k1: KEY_1 });
    const envelope = encryptSavedLogin(project, STATE);
    const message = readError(project, tamper(envelope));
    expect(message).toBe("Saved login could not be read");
    expect(message).not.toContain("synthetic-session");
  });

  it("does not open with a different key under the same key id", () => {
    useKeys("k1", { k1: KEY_1 });
    const envelope = encryptSavedLogin(project, STATE);
    useKeys("k1", { k1: KEY_2 });
    expect(readError(project, envelope)).toBe("Saved login could not be read");
  });

  it("rotates: old key ids still open, new envelopes use the active key", () => {
    useKeys("k1", { k1: KEY_1 });
    const old = encryptSavedLogin(project, STATE);
    useKeys("k2", { k1: KEY_1, k2: KEY_2 });
    expect(decryptSavedLogin(project, old)).toBe(STATE);
    const fresh = encryptSavedLogin(project, STATE);
    expect(fresh.startsWith("v2.k2.")).toBe(true);
    useKeys("k2", { k2: KEY_2 });
    expect(decryptSavedLogin(project, fresh)).toBe(STATE);
    expect(readError(project, old)).toBe("Saved login could not be read");
  });

  it("accepts exactly 64 KiB and the envelope passes the Convex shape check", () => {
    useKeys("k".repeat(32), { ["k".repeat(32)]: KEY_1 });
    const max = "x".repeat(SAVED_LOGIN_MAX_PLAINTEXT_BYTES);
    const sealed = encryptSavedLogin(project, max);
    expect(sealed.length).toBe(SAVED_LOGIN_MAX_ENVELOPE_LENGTH);
    expect(isSavedLoginEnvelope(sealed)).toBe(true);
    expect(decryptSavedLogin(project, sealed)).toBe(max);
  });

  it("refuses empty and oversize state without echoing it", () => {
    useKeys("k1", { k1: KEY_1 });
    const oversize = `synthetic-session-${"x".repeat(SAVED_LOGIN_MAX_PLAINTEXT_BYTES)}`;
    expect(() => encryptSavedLogin(project, oversize)).toThrow(
      "Saved login state is empty or too large",
    );
    expect(() => encryptSavedLogin(project, "")).toThrow(
      "Saved login state is empty or too large",
    );
    // Multi-byte characters count as bytes, not characters.
    expect(() =>
      encryptSavedLogin(
        project,
        "é".repeat(SAVED_LOGIN_MAX_PLAINTEXT_BYTES / 2 + 1),
      ),
    ).toThrow("Saved login state is empty or too large");
  });

  it("refuses to encrypt or decrypt without a usable keyring", () => {
    useKeys("k1", { k1: KEY_1 });
    const envelope = encryptSavedLogin(project, STATE);
    delete process.env.SAVED_LOGIN_KEYS;
    expect(() => encryptSavedLogin(project, STATE)).toThrow(
      "Saved login storage is unavailable",
    );
    // A missing keyring is a worker setup fault, reported apart from a bad
    // envelope so the run log can say which one it was.
    expect(() => decryptSavedLogin(project, envelope)).toThrow(
      SavedLoginKeysError,
    );
    expect(readError(project, envelope)).toBe(
      "Saved login storage is unavailable",
    );
  });
});
