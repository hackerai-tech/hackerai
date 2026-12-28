import { BoundedStringTail } from "../bounded-string-tail";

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
