import {
  getMarkdownDirectionFailureContext,
  rehypeMarkdownDirection,
} from "../markdown-direction";

interface TestNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: TestNode[];
}

function renderParagraph(text: string): TestNode {
  const paragraph: TestNode = {
    type: "element",
    tagName: "p",
    properties: {},
    children: [{ type: "text", value: text }],
  };
  rehypeMarkdownDirection()({ type: "root", children: [paragraph] });
  return paragraph;
}

function textContent(node: TestNode): string {
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(textContent).join("");
}

function isolatedPaths(node: TestNode): string[] {
  return (node.children ?? [])
    .filter((child) => child.tagName === "bdi")
    .map((child) => {
      expect(child.properties).toEqual({ dir: "ltr" });
      return textContent(child);
    });
}

describe("rehypeMarkdownDirection bare path isolation", () => {
  it("isolates a rooted path in an RTL paragraph and leaves trailing punctuation outside", () => {
    const text = "افتح الملف /tmp/report.json.. ثم أكمل";
    const paragraph = renderParagraph(text);

    expect(paragraph.properties?.dir).toBe("rtl");
    expect(isolatedPaths(paragraph)).toEqual(["/tmp/report.json"]);
    expect(textContent(paragraph)).toBe(text);
  });

  // Daybreak report: trimming trailing punctuation with /[.,:;!?]+$/ retried
  // from every comma, so a long comma run followed by a letter took quadratic
  // time on a chat render. A linear trim finishes in a few milliseconds.
  it("handles a long punctuation run inside a path in linear time", () => {
    const path = `/tmp/a${",".repeat(64_000)}x`;
    const text = `افتح الملف ${path} ثم أكمل`;

    const startedAt = performance.now();
    const paragraph = renderParagraph(text);
    const elapsedMs = performance.now() - startedAt;

    expect(isolatedPaths(paragraph)).toEqual([path]);
    expect(textContent(paragraph)).toBe(text);
    expect(elapsedMs).toBeLessThan(1_000);
  });
});

describe("rehypeMarkdownDirection failure context", () => {
  function runPass(children: TestNode[]): unknown {
    try {
      rehypeMarkdownDirection()({ type: "root", children });
    } catch (error) {
      return error;
    }
    throw new Error("expected the direction pass to throw");
  }

  it("tags a stack overflow while collecting prose from a deep tree", () => {
    const block: TestNode = { type: "element", tagName: "p", children: [] };
    let node = block;
    for (let depth = 0; depth < 30_000; depth++) {
      const child: TestNode = {
        type: "element",
        tagName: "span",
        children: [],
      };
      node.children = [child];
      node = child;
    }

    const error = runPass([block]);

    expect(error).toBeInstanceOf(RangeError);
    expect(getMarkdownDirectionFailureContext(error)).toEqual({
      phase: "traversal",
      proseLength: "unknown",
      wordLength: "unknown",
    });
  });

  it("rethrows a word test failure unchanged with only length buckets", () => {
    const word = "w".repeat(300);
    const failure = new RangeError("PRIVATE too much recursion");
    const originalTest = RegExp.prototype.test;
    const regexTest = jest
      .spyOn(RegExp.prototype, "test")
      .mockImplementation(function (this: RegExp, input: string) {
        if (input === word) throw failure;
        return originalTest.call(this, input);
      });

    let error: unknown;
    try {
      error = runPass([
        {
          type: "element",
          tagName: "p",
          children: [{ type: "text", value: `${"مرحبا ".repeat(800)}${word}` }],
        },
      ]);
    } finally {
      regexTest.mockRestore();
    }

    expect(error).toBe(failure);
    expect(failure.message).toBe("PRIVATE too much recursion");
    expect(getMarkdownDirectionFailureContext(error)).toEqual({
      phase: "direction",
      proseLength: "lt_64k",
      wordLength: "lt_4k",
    });
  });

  it("tags a failure while isolating paths in an RTL block", () => {
    const failure = new Error("PRIVATE isolation failure");
    const hostile = {
      type: "element",
      tagName: "span",
      children: [],
      get properties(): Record<string, unknown> {
        throw failure;
      },
    } as TestNode;
    const block: TestNode = {
      type: "element",
      tagName: "p",
      properties: {},
      children: [{ type: "text", value: "افتح الملف ثم أكمل" }, hostile],
    };

    expect(runPass([block])).toBe(failure);
    expect(block.properties).toEqual({ dir: "rtl" });
    expect(getMarkdownDirectionFailureContext(failure)).toEqual({
      phase: "isolation",
      proseLength: "lt_256",
      wordLength: "unknown",
    });
  });

  it("rethrows a primitive unchanged and leaves unrelated errors untagged", () => {
    const hostile = {
      type: "element",
      tagName: "span",
      children: [],
      get properties(): Record<string, unknown> {
        throw "PRIVATE primitive";
      },
    } as TestNode;

    expect(
      runPass([
        {
          type: "element",
          tagName: "p",
          properties: {},
          children: [{ type: "text", value: "افتح الملف" }, hostile],
        },
      ]),
    ).toBe("PRIVATE primitive");
    expect(getMarkdownDirectionFailureContext("PRIVATE primitive")).toBe(
      undefined,
    );
    expect(getMarkdownDirectionFailureContext(new Error("other"))).toBe(
      undefined,
    );
  });
});
