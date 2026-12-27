import { describe, expect, it } from "@jest/globals";
import { bareUrlRepairHandlers } from "../markdown-autolinks";

function applyHandlers(text: string): string {
  const ordered = [...bareUrlRepairHandlers].sort(
    (a, b) => a.priority - b.priority,
  );
  let current = text;
  for (const handler of ordered) {
    current = handler.handle(current);
  }
  return current;
}

describe("markdown-autolinks repair handlers", () => {
  it("takes the zero-work fast path on plain prose without URL delimiters or asterisk runs", () => {
    const plain =
      "Just regular markdown prose with **bold** and *italic* text.";
    const hideOnly = bareUrlRepairHandlers.filter((h) =>
      h.name.endsWith("-hide"),
    );
    for (const handler of hideOnly) {
      expect(handler.handle(plain)).toBe(plain);
    }
    expect(applyHandlers(plain)).toBe(plain);
  });

  it("masks underscores and tildes inside bare URLs and restores them cleanly", () => {
    const input =
      "Check https://example.com/a_b_c~1_ and www.example.com/path_name~ for details.";
    const hideEmphasis = bareUrlRepairHandlers.find(
      (h) => h.name === "bare-url-delimiters-hide",
    )!;
    const restoreEmphasis = bareUrlRepairHandlers.find(
      (h) => h.name === "bare-url-delimiters-restore",
    )!;

    const masked = hideEmphasis.handle(input);
    expect(masked).not.toBe(input);
    expect(masked).not.toContain("_");
    expect(masked).not.toContain("~");
    expect(restoreEmphasis.handle(masked)).toBe(input);
  });

  it("masks 4+ asterisk runs during emphasis repair even without URLs or underscores", () => {
    const input = "Redacted card ****1234 stays intact.";
    const hideEmphasis = bareUrlRepairHandlers.find(
      (h) => h.name === "bare-url-delimiters-hide",
    )!;
    const restoreEmphasis = bareUrlRepairHandlers.find(
      (h) => h.name === "bare-url-delimiters-restore",
    )!;

    const masked = hideEmphasis.handle(input);
    expect(masked).not.toBe(input);
    expect(masked).not.toContain("****");
    expect(restoreEmphasis.handle(masked)).toBe(input);
  });

  it("preserves balanced parentheses, entities, code spans, explicit links, and open emphasis delimiters", () => {
    const samples = [
      "See https://en.wikipedia.org/wiki/Foo_(bar_baz) and (https://example.com/a_b).",
      "Entity https://example.com/path_a&amp; should trim entity.",
      "Inline code `https://example.com/a_b_` is untouched.",
      "Explicit [link](https://example.com/a_b_) is untouched.",
      "Open emphasis _check https://example.com/path_ keeps closing underscore.",
      "Case-insensitive HTTP://EXAMPLE.COM/A_B_ and WWW.EXAMPLE.COM/C~D~ work.",
    ];

    const hideEmphasis = bareUrlRepairHandlers.find(
      (h) => h.name === "bare-url-delimiters-hide",
    )!;
    const restoreEmphasis = bareUrlRepairHandlers.find(
      (h) => h.name === "bare-url-delimiters-restore",
    )!;

    for (const sample of samples) {
      const masked = hideEmphasis.handle(sample);
      expect(restoreEmphasis.handle(masked)).toBe(sample);
    }

    // Inline code and explicit links should never be masked.
    expect(
      hideEmphasis.handle(
        "`https://example.com/a_b_` and [x](https://a.co/b_c)",
      ),
    ).toBe("`https://example.com/a_b_` and [x](https://a.co/b_c)");

    // Uppercase bare URLs must actually be masked before restoration.
    const upperSample =
      "Case-insensitive HTTP://EXAMPLE.COM/A_B_ and WWW.EXAMPLE.COM/C~D~ work.";
    const upperMasked = hideEmphasis.handle(upperSample);
    expect(upperMasked).not.toBe(upperSample);
    expect(upperMasked).toBe(
      "Case-insensitive HTTP://EXAMPLE.COM/A\uFDD0B\uFDD0 and WWW.EXAMPLE.COM/C\uFDD1D\uFDD1 work.",
    );
    expect(restoreEmphasis.handle(upperMasked)).toBe(upperSample);

    // Open emphasis leaves the closing underscore unmasked.
    const openMasked = hideEmphasis.handle(
      "Open _check https://example.com/path_",
    );
    expect(openMasked.endsWith("_")).toBe(true);
    expect(restoreEmphasis.handle(openMasked)).toBe(
      "Open _check https://example.com/path_",
    );
  });
});
