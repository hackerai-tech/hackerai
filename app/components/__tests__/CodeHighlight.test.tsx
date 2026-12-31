import "@testing-library/jest-dom";
import { fireEvent, render, screen } from "@testing-library/react";
import { downloadFile } from "@/lib/utils/file-download";
import {
  CodeHighlight,
  MAX_HIGHLIGHT_CHARS,
  MAX_HIGHLIGHT_LINES,
  MAX_STREAMING_HIGHLIGHT_CHARS,
} from "../CodeHighlight";

let mockInlineCode = true;
let mockCodeFenceIncomplete = false;
let mockShikiRenderCount = 0;

jest.mock("@/lib/utils/shiki", () => {
  const actual = jest.requireActual("@/lib/utils/shiki");
  return {
    ...actual,
    ShikiCodeHighlighter: ({
      children,
      language,
    }: {
      children?: React.ReactNode;
      language?: string;
    }) => {
      const React = require("react");
      mockShikiRenderCount += 1;
      return React.createElement(
        "div",
        { "data-testid": "shiki", "data-language": language },
        children,
      );
    },
    isInlineCode: () => mockInlineCode,
  };
});

jest.mock("@/lib/utils/file-download", () => ({ downloadFile: jest.fn() }));

jest.mock("streamdown", () => ({
  useIsCodeFenceIncomplete: () => mockCodeFenceIncomplete,
}));

describe("CodeHighlight", () => {
  beforeEach(() => {
    mockInlineCode = true;
    mockCodeFenceIncomplete = false;
    mockShikiRenderCount = 0;
    jest.mocked(downloadFile).mockClear();
  });

  it("wraps long inline code tokens instead of forcing horizontal scrolling", () => {
    render(
      <CodeHighlight node={{ type: "element", tagName: "code" } as any}>
        53‡‡†305))6*;4826)4‡.)4‡);806*;48†8¶60))85
      </CodeHighlight>,
    );

    const code = screen.getByText(/53‡‡†305/);

    expect(code).toHaveClass("whitespace-pre-wrap");
    expect(code).toHaveClass("break-words");
    expect(code).toHaveClass("[overflow-wrap:anywhere]");
  });

  // Inside an RTL Markdown block, code that inherits RTL reorders paths
  // (`tmp/report.json/`) and flips fence lines and controls.
  it("keeps inline code and code fences LTR inside right-to-left prose", () => {
    const { rerender } = render(
      <div dir="rtl">
        <CodeHighlight node={{ type: "element", tagName: "code" } as any}>
          /tmp/report.json
        </CodeHighlight>
      </div>,
    );

    expect(
      screen.getByText("/tmp/report.json").closest("[dir]"),
    ).toHaveAttribute("dir", "ltr");

    mockInlineCode = false;
    rerender(
      <div dir="rtl">
        <CodeHighlight
          className="language-bash"
          node={{ type: "element", tagName: "code" } as any}
        >
          cat /tmp/report.json
        </CodeHighlight>
      </div>,
    );

    expect(screen.getByTestId("shiki").closest("[dir]")).toHaveAttribute(
      "dir",
      "ltr",
    );
  });

  it("keeps large incomplete code fences plain while they stream", () => {
    mockInlineCode = false;
    mockCodeFenceIncomplete = true;
    const code = "x".repeat(MAX_STREAMING_HIGHLIGHT_CHARS + 1);

    const { container } = render(
      <CodeHighlight
        className="language-js"
        node={{ type: "element", tagName: "code" } as any}
      >
        {code}
      </CodeHighlight>,
    );

    expect(
      container.querySelector('[data-highlight-mode="plain-streaming"]'),
    ).toBeInTheDocument();
    expect(container.querySelector("pre > code")).toHaveTextContent(code);
    expect(mockShikiRenderCount).toBe(0);
  });

  it("highlights a completed block after the streaming guard releases", () => {
    mockInlineCode = false;
    const code = "const answer = 42;";

    const { container } = render(
      <CodeHighlight
        className="language-js"
        node={{ type: "element", tagName: "code" } as any}
      >
        {code}
      </CodeHighlight>,
    );

    expect(
      container.querySelector('[data-highlight-mode="highlighted"]'),
    ).toBeInTheDocument();
    expect(screen.getByTestId("shiki")).toHaveTextContent(code);
  });

  it.each([
    ["c++", "c++", "code.cpp"],
    ["C#", "C#", "code.cs"],
    ["c", "c", "code.c"],
    // Only the leading word of these names a known language.
    ["ts:src/file.ts", "ts", "code.ts"],
    ["js{1,3}", "js", "code.js"],
  ])(
    "labels, highlights and downloads a %s fence as its own language",
    (fence, label, filename) => {
      mockInlineCode = false;
      const { container } = render(
        <CodeHighlight
          className={`language-${fence}`}
          node={{ type: "element", tagName: "code" } as any}
        >
          int answer = 42;
        </CodeHighlight>,
      );

      expect(screen.getByText(label)).toBeInTheDocument();
      expect(
        container.querySelector('[data-highlight-mode="highlighted"]'),
      ).toBeInTheDocument();
      expect(screen.getByTestId("shiki")).toHaveAttribute(
        "data-language",
        label,
      );

      fireEvent.click(screen.getByRole("button", { name: "Download" }));
      expect(downloadFile).toHaveBeenCalledWith({
        filename,
        content: "int answer = 42;",
      });
    },
  );

  it("keeps the code actions in view while a long block scrolls", () => {
    mockInlineCode = false;
    const { container } = render(
      <CodeHighlight
        className="language-ts"
        node={{ type: "element", tagName: "code" } as any}
      >
        const answer = 42;
      </CodeHighlight>,
    );

    const block = container.querySelector("[data-highlight-mode]")!;
    expect(
      screen.getByRole("button", { name: "Copy" }).closest(".sticky.top-0"),
    ).toBe(block.firstElementChild);
    // A hidden overflow would make the block itself the sticky header's scroller.
    expect(block).toHaveClass("overflow-clip");
    expect(block).not.toHaveClass("overflow-hidden");
  });

  it("copies a block with the indentation of its first line", async () => {
    mockInlineCode = false;
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    render(
      <CodeHighlight
        className="language-python"
        node={{ type: "element", tagName: "code" } as any}
      >
        {"    def run(self):\n        return True\n"}
      </CodeHighlight>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));

    expect(
      await screen.findByRole("button", { name: "Copied!" }),
    ).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith(
      "    def run(self):\n        return True",
    );
  });

  it("falls back to plain code for unmapped languages without invoking Shiki", () => {
    mockInlineCode = false;
    const code = "custom-dsl-token = 123";

    const { container } = render(
      <CodeHighlight
        className="language-unknownlang"
        node={{ type: "element", tagName: "code" } as any}
      >
        {code}
      </CodeHighlight>,
    );

    expect(
      container.querySelector('[data-highlight-mode="plain-unsupported"]'),
    ).toBeInTheDocument();
    expect(container.querySelector("pre > code")).toHaveTextContent(code);
    expect(mockShikiRenderCount).toBe(0);
  });

  it("keeps oversized completed blocks plain without a highlighting override", () => {
    mockInlineCode = false;
    const code = "x".repeat(MAX_HIGHLIGHT_CHARS + 1);

    const { container } = render(
      <CodeHighlight
        className="language-js"
        node={{ type: "element", tagName: "code" } as any}
      >
        {code}
      </CodeHighlight>,
    );

    expect(
      container.querySelector('[data-highlight-mode="plain-large"]'),
    ).toBeInTheDocument();
    expect(mockShikiRenderCount).toBe(0);
  });

  it("also bounds completed blocks with extremely many short lines", () => {
    mockInlineCode = false;
    const code = "x\n".repeat(MAX_HIGHLIGHT_LINES);

    const { container } = render(
      <CodeHighlight
        className="language-js"
        node={{ type: "element", tagName: "code" } as any}
      >
        {code}
      </CodeHighlight>,
    );

    expect(code.length).toBeLessThan(MAX_HIGHLIGHT_CHARS);
    expect(
      container.querySelector('[data-highlight-mode="plain-large"]'),
    ).toBeInTheDocument();
    expect(mockShikiRenderCount).toBe(0);
  });

  it("skips re-rendering finished blocks when only the HAST node object reference changes", () => {
    mockInlineCode = false;
    const code = "const x = 1;";

    const { rerender } = render(
      <CodeHighlight
        className="language-js"
        node={
          {
            type: "element",
            tagName: "code",
            position: { start: { line: 1 } },
          } as any
        }
      >
        {code}
      </CodeHighlight>,
    );
    expect(mockShikiRenderCount).toBe(1);

    // Passing a brand-new HAST node object with identical inline semantics must keep memo hit.
    rerender(
      <CodeHighlight
        className="language-js"
        node={
          {
            type: "element",
            tagName: "code",
            position: { start: { line: 2 } },
          } as any
        }
      >
        {code}
      </CodeHighlight>,
    );
    expect(mockShikiRenderCount).toBe(1);
  });
});
