import { describe, expect, it } from "@jest/globals";
import { SAVED_LOGIN_REDACTION, SavedLoginRedactor } from "../redactor";

const SIX = "q7Zp2x";
const FOUR = "k9W1";
const LONG = "synthetic-session-token-0b6e";

const withValues = (...values: string[]) => {
  const redactor = new SavedLoginRedactor();
  redactor.add(values);
  return redactor;
};

describe("saved login redaction", () => {
  it("masks a 6-character and a 4-character value, not shorter ones", () => {
    const redactor = withValues(SIX, FOUR, "abc");
    expect(redactor.redact(`a=${SIX}; b=${FOUR}; c=abc`)).toBe(
      `a=${SAVED_LOGIN_REDACTION}; b=${SAVED_LOGIN_REDACTION}; c=abc`,
    );
  });

  it("masks URL-encoded and JSON-escaped forms", () => {
    const value = 'tok/en+"value"=';
    const redactor = withValues(value);
    const text = [encodeURIComponent(value), JSON.stringify({ v: value })].join(
      " ",
    );
    expect(redactor.redact(text)).not.toContain("en+");
    expect(redactor.redact(text)).not.toContain("en%2B");
  });

  it("prefers the longest value when one contains another", () => {
    const redactor = withValues("abcd", "abcdefgh");
    expect(redactor.redact("xabcdefghx")).toBe(`x${SAVED_LOGIN_REDACTION}x`);
  });

  it("is a no-op until a value is added", () => {
    const redactor = new SavedLoginRedactor();
    expect(redactor.active).toBe(false);
    expect(redactor.redact("anything")).toBe("anything");
  });

  it("masks strings deep inside tool inputs and results", () => {
    const redactor = withValues(LONG);
    expect(
      redactor.redactValue({
        output: `Cookie: sid=${LONG}`,
        nested: [{ text: LONG, n: 3, ok: true }],
      }),
    ).toEqual({
      output: `Cookie: sid=${SAVED_LOGIN_REDACTION}`,
      nested: [{ text: SAVED_LOGIN_REDACTION, n: 3, ok: true }],
    });
  });

  it("catches a value split across stream chunks", () => {
    const redactor = withValues(LONG, FOUR);
    const stream = redactor.stream();
    const text = `before ${LONG} middle ${FOUR} after`;
    for (const size of [1, 2, 3, 5, 7, 11]) {
      let out = "";
      for (let i = 0; i < text.length; i += size)
        out += stream.push(text.slice(i, i + size));
      out += stream.flush();
      expect(out).toBe(
        `before ${SAVED_LOGIN_REDACTION} middle ${SAVED_LOGIN_REDACTION} after`,
      );
    }
  });

  it("does not leak the tail of a long value whose prefix is another value", () => {
    const redactor = withValues("abcd", "abcdefgh");
    const stream = redactor.stream();
    const out = stream.push("x abcdef") + stream.push("gh y") + stream.flush();
    expect(out).toBe(`x ${SAVED_LOGIN_REDACTION} y`);
  });

  it("applies values added after a stream started", () => {
    const redactor = new SavedLoginRedactor();
    const stream = redactor.stream();
    expect(stream.push("one ")).toBe("one ");
    redactor.add([LONG]);
    expect(stream.push(`${LONG} two`) + stream.flush()).toBe(
      `${SAVED_LOGIN_REDACTION} two`,
    );
  });

  it("escapes regular expression characters in values", () => {
    const redactor = withValues("a.b*c(d)");
    expect(redactor.redact("aXbbbc(d) a.b*c(d)")).toBe(
      `aXbbbc(d) ${SAVED_LOGIN_REDACTION}`,
    );
  });
});
