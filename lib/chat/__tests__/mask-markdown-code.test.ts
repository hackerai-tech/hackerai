import { describe, expect, it } from "@jest/globals";
import { maskMarkdownCode } from "../mask-markdown-code";

// The expression the queued preview used before the scanner: correct, but its
// fence search repeats work for every shorter run inside a long fence.
const REFERENCE = /(`{3,}|~{3,})[\s\S]*?(?:\1|$)|`[^`\n]*`/g;
const reference = (text: string) => text.replace(REFERENCE, " ");

describe("maskMarkdownCode", () => {
  it("masks fences and inline code and keeps the prose around them", () => {
    expect(maskMarkdownCode("שלום `ls -la` עולם")).toBe("שלום   עולם");
    expect(maskMarkdownCode("before\n```js\nconst a = 1;\n```\nafter")).toBe(
      "before\n \nafter",
    );
    expect(maskMarkdownCode("text ~~~\nunclosed fence")).toBe("text  ");
    expect(maskMarkdownCode("a `b\nc` d")).toBe("a `b\nc` d");
    // A shorter fence line inside a longer fence stays code.
    expect(maskMarkdownCode("````\n```\nstill code\n````\nprose")).toBe(
      " \nprose",
    );
    expect(maskMarkdownCode("plain prose, no code")).toBe(
      "plain prose, no code",
    );
  });

  it("matches the previous expression on generated Markdown", () => {
    // Small alphabet so fences, spans, newlines and mixed markers collide often.
    const alphabet = ["`", "`", "~", "~", "a", "ש", " ", "\n"];
    let seed = 7;
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    for (let sample = 0; sample < 5_000; sample++) {
      const length = Math.floor(random() * 40);
      let text = "";
      for (let i = 0; i < length; i++) {
        text += alphabet[Math.floor(random() * alphabet.length)];
      }
      expect([text, maskMarkdownCode(text)]).toEqual([text, reference(text)]);
    }
  });

  it("stays linear inside a long fence full of slightly shorter runs", () => {
    const fence = "`".repeat(100_000);
    const text = `שלום ${fence}\n${`${"`".repeat(99_999)}x`.repeat(4)}`;
    const started = Date.now();
    expect(maskMarkdownCode(text)).toBe("שלום  ");
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
