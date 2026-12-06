import { afterEach, describe, expect, it } from "@jest/globals";
import { savedLoginKeyring } from "../keyring";

const KEY = "a".repeat(64);
const original = process.env.SAVED_LOGIN_KEYS;
afterEach(() => {
  if (original === undefined) delete process.env.SAVED_LOGIN_KEYS;
  else process.env.SAVED_LOGIN_KEYS = original;
});

describe("saved login keyring", () => {
  it("reads SAVED_LOGIN_KEYS at call time", () => {
    process.env.SAVED_LOGIN_KEYS = JSON.stringify({
      active: "k1",
      keys: { k1: KEY },
    });
    expect(savedLoginKeyring().active).toBe("k1");
    process.env.SAVED_LOGIN_KEYS = JSON.stringify({
      active: "k2",
      keys: { k1: KEY, k2: "b".repeat(64) },
    });
    expect(savedLoginKeyring().active).toBe("k2");
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["malformed JSON", "{active:"],
    [
      "an unknown active key",
      JSON.stringify({ active: "k2", keys: { k1: KEY } }),
    ],
    [
      "an active key name that is only inherited",
      JSON.stringify({ active: "constructor", keys: { k1: KEY } }),
    ],
    [
      "more than five keys",
      JSON.stringify({
        active: "k1",
        keys: Object.fromEntries(
          Array.from({ length: 6 }, (_, i) => [`k${i + 1}`, KEY]),
        ),
      }),
    ],
    [
      "a short key",
      JSON.stringify({ active: "k1", keys: { k1: "a".repeat(63) } }),
    ],
    [
      "a non-hex key",
      JSON.stringify({ active: "k1", keys: { k1: "g".repeat(64) } }),
    ],
    [
      "an invalid key id",
      JSON.stringify({ active: "k.1", keys: { "k.1": KEY } }),
    ],
  ])("fails closed when the value is %s", (_label, value) => {
    if (value === undefined) delete process.env.SAVED_LOGIN_KEYS;
    else process.env.SAVED_LOGIN_KEYS = value;
    expect(() => savedLoginKeyring()).toThrow(
      "Saved login storage is unavailable",
    );
  });

  it("does not echo key material in its error", () => {
    process.env.SAVED_LOGIN_KEYS = JSON.stringify({
      active: "k2",
      keys: { k1: KEY },
    });
    expect(() => savedLoginKeyring()).toThrow(
      expect.objectContaining({ message: expect.not.stringContaining(KEY) }),
    );
  });
});
