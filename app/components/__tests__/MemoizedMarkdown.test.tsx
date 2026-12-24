import "@testing-library/jest-dom";
import type { ComponentType, ReactNode } from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoizedMarkdown } from "../MemoizedMarkdown";
import { revealFileInDir } from "@/app/hooks/useTauri";
import { rehypeMarkdownDirection } from "@/lib/chat/markdown-direction";
import { rehypeIpv6LinkHosts } from "@/lib/chat/markdown-ipv6-links";

type MockLink = ComponentType<{ href?: string; children?: ReactNode }>;

const mockComponentMaps: { a: MockLink }[] = [];
const mockRehypePluginLists: unknown[][] = [];
const mockIsTauri = jest.fn(() => false);

// Stands in for Streamdown's default splitter, which renders each paragraph
// as its own block. A footnote resolves only within one block.
const mockDefaultBlocks = (markdown: string) => markdown.split(/(?<=\n\n)/);

jest.mock("streamdown", () => ({
  defaultRemarkPlugins: {},
  // Stands in for Streamdown's raw HTML, sanitize and harden plugins.
  defaultRehypePlugins: { sanitize: "default-sanitize" },
  parseMarkdownIntoBlocks: (markdown: string) => mockDefaultBlocks(markdown),
  Streamdown: ({
    children,
    components,
    isAnimating,
    parseMarkdownIntoBlocksFn = mockDefaultBlocks,
    rehypePlugins,
  }: {
    children: string;
    components: { a: MockLink };
    isAnimating: boolean;
    parseMarkdownIntoBlocksFn?: (markdown: string) => string[];
    rehypePlugins: unknown[];
  }) => {
    mockComponentMaps.push(components);
    mockRehypePluginLists.push(rehypePlugins);
    return (
      <div data-animating={String(isAnimating)} data-testid="streamdown">
        {parseMarkdownIntoBlocksFn(children).map((block, index) => (
          <div data-testid="markdown-block" key={index}>
            {block}
          </div>
        ))}
      </div>
    );
  },
}));

jest.mock("@/app/hooks/useTauri", () => ({
  isTauriEnvironment: () => mockIsTauri(),
  revealFileInDir: jest.fn(),
}));

describe("MemoizedMarkdown", () => {
  beforeEach(() => {
    mockComponentMaps.length = 0;
    mockRehypePluginLists.length = 0;
    mockIsTauri.mockReturnValue(false);
  });

  it("keeps Streamdown component identities stable across content updates", () => {
    const { rerender } = render(
      <MemoizedMarkdown content="first block" isAnimating />,
    );

    rerender(
      <MemoizedMarkdown content="first block\n\nnext block" isAnimating />,
    );

    expect(mockComponentMaps.length).toBeGreaterThanOrEqual(2);
    expect(
      mockComponentMaps.every(
        (componentMap) => componentMap === mockComponentMaps[0],
      ),
    ).toBe(true);
  });

  it("forwards streaming state to Streamdown", () => {
    const { rerender } = render(
      <MemoizedMarkdown content="streaming" isAnimating />,
    );

    expect(screen.getByTestId("streamdown")).toHaveAttribute(
      "data-animating",
      "true",
    );

    rerender(<MemoizedMarkdown content="complete" isAnimating={false} />);

    expect(screen.getByTestId("streamdown")).toHaveAttribute(
      "data-animating",
      "false",
    );
  });

  // Without the direction pass, Arabic blocks inherit the page's LTR direction
  // and mixed Arabic/Latin clauses render in reverse order. It must run after
  // the default sanitizers, and a stable list keeps finished blocks memoized.
  // IPv6 hosts must be restored before the link check that rejects them.
  it("runs the IPv6 pass before and the direction pass after the default rehype plugins", () => {
    const { rerender } = render(
      <MemoizedMarkdown
        content={"افتح الملف `/tmp/report.json`"}
        isAnimating
      />,
    );
    rerender(
      <MemoizedMarkdown
        content={"افتح الملف `/tmp/report.json`\n\nRun it"}
        isAnimating
      />,
    );

    expect(mockRehypePluginLists[0]).toEqual([
      rehypeIpv6LinkHosts,
      "default-sanitize",
      rehypeMarkdownDirection,
    ]);
    expect(
      mockRehypePluginLists.every(
        (plugins) => plugins === mockRehypePluginLists[0],
      ),
    ).toBe(true);
  });

  // Streamdown keeps a footnote document whole only for ASCII word labels.
  // Split, the citation renders as literal `[^é]` and the definition is lost.
  it("keeps footnotes with accented, CJK or dotted labels in one block", () => {
    for (const label of ["é", "注", "note.1"]) {
      const { unmount } = render(
        <MemoizedMarkdown
          content={`Claim[^${label}].\n\nSecond paragraph.\n\n[^${label}]: The source.`}
        />,
      );
      expect(screen.getByTestId("markdown-block")).toHaveTextContent(
        `Claim[^${label}]. Second paragraph. [^${label}]: The source.`,
      );
      unmount();
    }
  });

  // Regex classes in code are not footnotes; forcing one block would re-render
  // every finished code block on each streamed token.
  it("keeps the default block splitter for code without footnote definitions", () => {
    render(
      <MemoizedMarkdown
        content={'Run this:\n\n```js\nconst value = /"[^"]*"/;\n```\n\nDone.'}
      />,
    );

    expect(screen.getAllByTestId("markdown-block")).toHaveLength(3);
  });

  // A URL or path that is not isolated loses its leading/trailing slash to
  // the surrounding right-to-left text.
  it("isolates link and local path text from surrounding prose direction", () => {
    render(<MemoizedMarkdown content="links" />);
    const MarkdownLink = mockComponentMaps[0].a;

    render(
      <>
        <MarkdownLink href="https://docs.example.com/scan/">
          https://docs.example.com/scan/
        </MarkdownLink>
        <MarkdownLink href="/tmp/report.json">/tmp/report.json</MarkdownLink>
        <MarkdownLink href="#hackerai-sandbox-file=%2Ftmp%2Fout%2Fscan.txt">
          /tmp/out/scan.txt
        </MarkdownLink>
      </>,
    );

    expect(
      screen.getByRole("link", { name: "https://docs.example.com/scan/" }),
    ).toHaveAttribute("dir", "auto");
    expect(screen.getByText("/tmp/report.json")).toHaveAttribute("dir", "auto");
    expect(
      screen.getByText("/tmp/out/scan.txt").closest("[dir]"),
    ).toHaveAttribute("dir", "auto");
  });

  // Desktop reveals the decoded path. An escape that is not UTF-8 (`%FF`) or a
  // stray `%` must not throw while the message renders.
  it("reveals decoded local paths on Desktop, tolerating malformed escapes", () => {
    mockIsTauri.mockReturnValue(true);
    render(<MemoizedMarkdown content="links" />);
    const MarkdownLink = mockComponentMaps[0].a;

    for (const [href, path] of [
      ["/tmp/my%20notes.md", "/tmp/my notes.md"],
      ["/tmp/50%_off%20sale.txt", "/tmp/50%_off sale.txt"],
      ["/tmp/scan%FF.log", "/tmp/scan%FF.log"],
      // Agents add line anchors; the file manager needs the bare path.
      ["/tmp/app/Makefile#L12", "/tmp/app/Makefile"],
      ["~/app/main.ts#L3-L9", "~/app/main.ts"],
      ["/tmp/main.ts#L3C5-L9C1", "/tmp/main.ts"],
      // An escaped or unrelated `#` belongs to the file name.
      ["/tmp/notes%23L12", "/tmp/notes#L12"],
      ["/tmp/draft#Launch.md", "/tmp/draft#Launch.md"],
    ]) {
      const { unmount } = render(
        <MarkdownLink href={href}>{href}</MarkdownLink>,
      );
      fireEvent.click(screen.getByRole("button", { name: href }));
      expect(revealFileInDir).toHaveBeenLastCalledWith(path);
      unmount();
    }
  });
});
