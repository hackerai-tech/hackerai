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

  it("never leaks any fragment of a longer value containing an inner saved value across every split", () => {
    const inner = "inner42";
    const outer = `lead-${inner}-tail99`;
    const redactor = withValues(inner, outer);
    const full = `before ${outer} and ${inner} after`;
    const expected = `before ${SAVED_LOGIN_REDACTION} and ${SAVED_LOGIN_REDACTION} after`;
    expect(redactor.redact(full)).toBe(expected);

    // Split directly after the inner token inside the outer value.
    const afterInner = full.indexOf(inner) + inner.length;
    const direct = redactor.stream();
    expect(
      direct.push(full.slice(0, afterInner)) +
        direct.push(full.slice(afterInner)) +
        direct.flush(),
    ).toBe(expected);

    // Every single two-chunk split point must produce identical redaction with zero leaks.
    for (let split = 0; split <= full.length; split++) {
      const stream = redactor.stream();
      const out =
        stream.push(full.slice(0, split)) +
        stream.push(full.slice(split)) +
        stream.flush();
      expect(out).toBe(expected);
      expect(out).not.toContain("lead-");
      expect(out).not.toContain("-tail99");
      expect(out).not.toContain(inner);
    }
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

  it("never throws on a lone surrogate and masks the forms output can carry", () => {
    const redactor = new SavedLoginRedactor();
    const value = "abc\ud800def-value";
    expect(() => redactor.add([value, "\udc00lone-low-value"])).not.toThrow();
    expect(redactor.redact(`x ${value} y`)).toBe(
      `x ${SAVED_LOGIN_REDACTION} y`,
    );
    // Written out as UTF-8, a lone surrogate becomes U+FFFD.
    expect(redactor.redact("abc\ufffddef-value")).toBe(SAVED_LOGIN_REDACTION);
    expect(redactor.redact(encodeURIComponent("abc\ufffddef-value"))).toBe(
      SAVED_LOGIN_REDACTION,
    );
  });

  it("keeps a value under the length floor out of every form", () => {
    const redactor = new SavedLoginRedactor();
    redactor.add(["a b", "a/b", 'a"b']);
    expect(redactor.active).toBe(false);
    for (const text of ["a%20b", "a%2Fb", 'a\\"b'])
      expect(redactor.redact(text)).toBe(text);
  });

  it("masks a large browser state that keeps changing", () => {
    const redactor = new SavedLoginRedactor();
    const values: string[] = [];
    for (let round = 0; round < 8; round++) {
      const leaves = Array.from(
        { length: 1500 },
        (_, index) => `synthetic-${round}-${index}-${"x".repeat(24)}`,
      );
      redactor.add([JSON.stringify(leaves), ...leaves]);
      values.push(leaves[0], leaves[1499]);
    }
    const text = `start ${values.join(" and ")} end`;
    const expected = `start ${values.map(() => SAVED_LOGIN_REDACTION).join(" and ")} end`;
    expect(redactor.redact(text)).toBe(expected);
    const stream = redactor.stream();
    let out = "";
    for (let i = 0; i < text.length; i += 7)
      out += stream.push(text.slice(i, i + 7));
    expect(out + stream.flush()).toBe(expected);
  });

  it("preserves object field names while masking values inside plain and null-prototype objects", () => {
    const redactor = new SavedLoginRedactor();
    redactor.add(["synthetic-key-value-8e1f", "status", "paid"]);
    const bare = Object.assign(Object.create(null), {
      status: "synthetic-key-value-8e1f",
      nested: Object.assign(Object.create(null), {
        paid: "synthetic-key-value-8e1f",
      }),
    });
    const out = redactor.redactValue({
      status: "ok",
      "synthetic-key-value-8e1f": "v",
      bare,
    });
    expect(out).toEqual({
      status: "ok",
      "synthetic-key-value-8e1f": "v",
      bare: {
        status: SAVED_LOGIN_REDACTION,
        nested: { paid: SAVED_LOGIN_REDACTION },
      },
    });
  });

  it("escapes regular expression characters in values", () => {
    const redactor = withValues("a.b*c(d)");
    expect(redactor.redact("aXbbbc(d) a.b*c(d)")).toBe(
      `aXbbbc(d) ${SAVED_LOGIN_REDACTION}`,
    );
  });

  it("streams short unrelated progress lines immediately even when a large value is tracked", () => {
    const huge = `eyJ_${"Z".repeat(4000)}`;
    const redactor = withValues(huge);
    const stream = redactor.stream();
    expect(stream.push("Scanning port 443...\n")).toBe(
      "Scanning port 443...\n",
    );
    // A genuine prefix of the large value is still held and masked across chunks.
    expect(stream.push(`tok=${huge.slice(0, 50)}`)).toBe("tok=");
    expect(stream.push(`${huge.slice(50)} done\n`)).toBe(
      `${SAVED_LOGIN_REDACTION} done\n`,
    );
    expect(stream.flush()).toBe("");
  });

  it("masks double-JSON-escaped forms for values containing quotes or backslashes", () => {
    const value = 'synthetic-"quoted"\\token=42';
    const redactor = withValues(value);
    const doubleEncoded = JSON.stringify({
      payload: JSON.stringify({ token: value }),
    });
    const out = redactor.redact(doubleEncoded);
    expect(out).not.toContain("synthetic-");
    expect(out).not.toContain("quoted");
    expect(out).not.toContain("token=42");
    expect(out).toContain(SAVED_LOGIN_REDACTION);
  });

  it("emits one mask promptly for a continuing overlap and preserves its trailing context", () => {
    const redactor = withValues("aaaa", "aabc", "bcde");
    const stream = redactor.stream();
    expect(stream.push("before aaaa")).toBe(`before ${SAVED_LOGIN_REDACTION}`);
    let tail = "";
    for (let i = 0; i < 512; i++) tail += stream.push("aaaa");
    tail += stream.push("b") + stream.push("cdeaaaa!") + stream.flush();
    // The overlap extends through "bcde". The adjacent "aaaa" is a new match.
    expect(tail).toBe(`${SAVED_LOGIN_REDACTION}!`);
    expect(stream.push("aaaa") + stream.flush()).toBe(SAVED_LOGIN_REDACTION);
  });

  it("masks partially overlapping saved values without leaking either tail across single-shot and multi-chunk streams", () => {
    const first = "synthetic_shared_mid";
    const second = "shared_mid_tail_omega";
    const third = "tail_omega_final_99";
    const redactor = withValues(first, second, third);

    const pairText = "before synthetic_shared_mid_tail_omega after";
    const pairExpected = `before ${SAVED_LOGIN_REDACTION} after`;
    expect(redactor.redact(pairText)).toBe(pairExpected);

    for (let split = 0; split <= pairText.length; split++) {
      const stream = redactor.stream();
      const out =
        stream.push(pairText.slice(0, split)) +
        stream.push(pairText.slice(split)) +
        stream.flush();
      expect(out).toBe(pairExpected);
      expect(out).not.toContain("synthetic_");
      expect(out).not.toContain("shared_mid");
      expect(out).not.toContain("_tail_omega");
    }

    const chainedText = "x synthetic_shared_mid_tail_omega_final_99 y";
    const chainedExpected = `x ${SAVED_LOGIN_REDACTION} y`;
    expect(redactor.redact(chainedText)).toBe(chainedExpected);

    for (const size of [1, 2, 3, 5, 7, 11]) {
      const stream = redactor.stream();
      let out = "";
      for (let i = 0; i < chainedText.length; i += size) {
        out += stream.push(chainedText.slice(i, i + size));
      }
      out += stream.flush();
      expect(out).toBe(chainedExpected);
    }
  });

  it("handles long near-matches and long overlaps without quadratic blowup", () => {
    const nearMatch = "a".repeat(32_000) + "b";
    const overlapTail = "b" + "c".repeat(16_000);
    const redactor = withValues(nearMatch, overlapTail);
    const haystack = "a".repeat(128_000);

    const startedAt = performance.now();
    expect(redactor.redact(haystack)).toBe(haystack);

    const stream = redactor.stream();
    let streamed = "";
    for (let i = 0; i < haystack.length; i += 16_384) {
      streamed += stream.push(haystack.slice(i, i + 16_384));
    }
    streamed += stream.flush();
    expect(streamed).toBe(haystack);

    expect(redactor.redact(haystack + "b" + "c".repeat(16_000) + "!")).toBe(
      "a".repeat(128_000 - 32_000) + SAVED_LOGIN_REDACTION + "!",
    );

    const splitStream = redactor.stream();
    const splitOut =
      splitStream.push("x" + "a".repeat(31_999)) +
      splitStream.push("ab" + "c".repeat(16_000) + "y") +
      splitStream.flush();
    expect(splitOut).toBe(`x${SAVED_LOGIN_REDACTION}y`);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it("handles repeated short matches with absent long values and self-overlapping long values linearly", () => {
    const absentLong = "z".repeat(1_024);
    const shortAndLong = withValues("true", absentLong);
    const manyShort = "true ".repeat(100_000);

    const startedAt = performance.now();
    const redactedShort = shortAndLong.redact(manyShort);
    expect(redactedShort.startsWith(`${SAVED_LOGIN_REDACTION} `)).toBe(true);
    expect(redactedShort).not.toContain("true");

    const selfOverlap = withValues("a".repeat(16_000));
    const repeated = "a".repeat(128_000);
    expect(selfOverlap.redact(repeated)).toBe(SAVED_LOGIN_REDACTION);
    const stream = selfOverlap.stream();
    let streamed = "";
    for (let i = 0; i < repeated.length; i += 16_384) {
      streamed += stream.push(repeated.slice(i, i + 16_384));
    }
    expect(streamed + stream.flush()).toBe(SAVED_LOGIN_REDACTION);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });
});
