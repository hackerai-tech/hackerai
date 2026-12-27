import { BoundedStringTail } from "../bounded-string-tail";
import { utf8ByteLength } from "../utf8-byte-length";

describe("BoundedStringTail", () => {
  it("matches rolling (acc + chunk).slice(-maxChars) across varied chunk sizes and unicode", () => {
    const limit = 256;
    const tail = new BoundedStringTail(limit);
    let reference = "";

    const chunks = [
      "",
      "a",
      "hello world\n",
      "café naïve résumé 日本語 😀🚀\n",
      "x".repeat(120),
      "y".repeat(255),
      "z".repeat(256),
      "w".repeat(600),
      ...Array.from(
        { length: 200 },
        (_, i) => `line-${i}-${"k".repeat(i % 29)}\n`,
      ),
      "\uD83D",
      "\uDE00",
    ];

    for (const chunk of chunks) {
      tail.append(chunk);
      if (chunk) {
        reference = (reference + chunk).slice(-limit);
      }
      expect(tail.toString()).toBe(reference);
    }
  });

  it("handles zero or empty inputs cleanly", () => {
    const empty = new BoundedStringTail(64);
    expect(empty.toString()).toBe("");
    empty.append("");
    expect(empty.toString()).toBe("");

    const zero = new BoundedStringTail(0);
    zero.append("ignored");
    expect(zero.toString()).toBe("");
  });
});

describe("utf8ByteLength", () => {
  const samples = [
    "",
    "plain ascii 1234567890",
    "café naïve résumé",
    "日本語テスト中文한국어",
    "😀🚀🧪🔥",
    "mix ASCII + café + 日本語 + 😀",
    "\uD800", // lone high surrogate
    "\uDC00", // lone low surrogate
    "\uD800abc\uDC00",
    "\uD83D\uD83D\uDE00", // lone high followed by valid pair
    "a".repeat(8192),
    "é".repeat(4096),
  ];

  it("matches TextEncoder byteLength in Node (Buffer path)", () => {
    const encoder = new TextEncoder();
    for (const sample of samples) {
      expect(utf8ByteLength(sample)).toBe(encoder.encode(sample).byteLength);
    }
  });

  it("matches TextEncoder byteLength in browser WebView fallback (without Buffer)", () => {
    const encoder = new TextEncoder();
    const originalBuffer = globalThis.Buffer;
    try {
      (globalThis as { Buffer?: unknown }).Buffer = undefined;
      for (const sample of samples) {
        expect(utf8ByteLength(sample)).toBe(encoder.encode(sample).byteLength);
      }
    } finally {
      (globalThis as { Buffer?: unknown }).Buffer = originalBuffer;
    }
  });
});
