import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { render } from "@testing-library/react";
import type { SidebarFile } from "@/types/chat";

let capturedSidebarFile: SidebarFile | null = null;
jest.mock("@/app/hooks/useToolSidebar", () => ({
  useToolSidebar: ({ content }: { content: SidebarFile | null }) => {
    capturedSidebarFile = content;
    return { handleOpenInSidebar: jest.fn(), handleKeyDown: jest.fn() };
  },
}));

const { FileHandler } =
  require("../FileHandler") as typeof import("../FileHandler");
const { extractFileReadContent } =
  require("@/lib/utils/file-read-content") as typeof import("@/lib/utils/file-read-content");
const { extractSidebarContentFromMessage } =
  require("@/lib/utils/sidebar-utils") as typeof import("@/lib/utils/sidebar-utils");
const { collectChatFiles } =
  require("@/lib/workspace-preview/chat-files") as typeof import("@/lib/workspace-preview/chat-files");

describe("FileHandler & file read deduplication", () => {
  beforeEach(() => {
    capturedSidebarFile = null;
  });

  const rawBody = [
    "  function check(a: string) {",
    "",
    '    return a.includes("1|literal|pipe");',
    "  }",
  ].join("\n");

  const numberedOutput = {
    content: [
      "Text file: auth.ts",
      "Latest content with line numbers:",
      "    10|  function check(a: string) {",
      "    11|",
      '    12|    return a.includes("1|literal|pipe");',
      "    13|  }",
    ].join("\n"),
  };

  it("strips line-number prefixes in FileHandler when originalContent is omitted", () => {
    const part = {
      type: "tool-file",
      toolCallId: "read-1",
      state: "output-available",
      input: { action: "read", path: "/app/auth.ts", range: [10, 13] },
      output: numberedOutput,
    };

    render(
      <FileHandler
        message={{ id: "m1", role: "assistant", parts: [part] } as any}
        part={part}
        status="ready"
      />,
    );

    expect(capturedSidebarFile).toMatchObject({
      path: "/app/auth.ts",
      action: "reading",
      content: rawBody,
      range: { start: 10, end: 13 },
    });
  });

  it("preserves legacy originalContent fallback in FileHandler when present", () => {
    const part = {
      type: "tool-file",
      toolCallId: "read-legacy",
      state: "output-available",
      input: { action: "read", path: "/app/legacy.ts" },
      output: {
        content:
          "Text file: legacy.ts\nLatest content with line numbers:\n     1|changed",
        originalContent: "exact legacy raw content",
      },
    };

    render(
      <FileHandler
        message={{ id: "m2", role: "assistant", parts: [part] } as any}
        part={part}
        status="ready"
      />,
    );

    expect(capturedSidebarFile?.content).toBe("exact legacy raw content");
  });

  it("extracts clean text consistently in sidebar-utils and chat-files while ignoring tooLarge notices", () => {
    const message = {
      id: "m3",
      role: "assistant",
      parts: [
        {
          type: "tool-file",
          toolCallId: "read-new",
          state: "output-available",
          input: { action: "read", path: "/app/auth.ts" },
          output: numberedOutput,
        },
        {
          type: "tool-file",
          toolCallId: "read-too-large",
          state: "output-available",
          input: { action: "read", path: "/app/huge.bin" },
          output: {
            content:
              "Text file: huge.bin\nFile is too large to read in full (5 MB, 200000 lines). Use the range parameter to read a smaller slice, e.g. range [1, 200].",
          },
        },
      ],
    };

    const sidebarItems = extractSidebarContentFromMessage(
      message as any,
    ) as SidebarFile[];
    expect(sidebarItems[0].content).toBe(rawBody);
    expect(sidebarItems[1].content).toBe("");

    const captured = collectChatFiles([message as any]);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      path: "/app/auth.ts",
      text: rawBody,
      partial: false,
    });

    expect(
      extractFileReadContent({ content: "     1|alpha\r\n     2|beta" }),
    ).toBe("alpha\r\nbeta");
  });

  it("splits only on LF so lone CR and Unicode line separators preserve source digit-pipe text", () => {
    const output = {
      content: [
        "Text file: weird.txt",
        "Latest content with line numbers:",
        "     1|alpha\r123|beta",
        "     2|gamma\u2028456|delta",
        "     3|epsilon\u2029789|zeta",
      ].join("\n"),
    };

    expect(extractFileReadContent(output)).toBe(
      "alpha\r123|beta\ngamma\u2028456|delta\nepsilon\u2029789|zeta",
    );
  });

  it("strips unnumbered range-truncation notice while preserving identical numbered lines and partial status", () => {
    const noticeText =
      "[Range output truncated at 64.0 KB. Request a narrower line range to continue.]";
    const rangeTruncatedOutput = {
      content: [
        "Text file: doc.md",
        "Latest content with line numbers:",
        "     1|first line",
        `     2|${noticeText}`,
        "",
        noticeText,
      ].join("\n"),
    };

    expect(extractFileReadContent(rangeTruncatedOutput)).toBe(
      `first line\n${noticeText}`,
    );

    const captured = collectChatFiles([
      {
        id: "m-range",
        role: "assistant",
        parts: [
          {
            type: "tool-file",
            toolCallId: "read-range-trunc",
            state: "output-available",
            input: { action: "read", path: "/app/doc.md" },
            output: rangeTruncatedOutput,
          },
        ],
      } as any,
    ]);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({
      path: "/app/doc.md",
      text: `first line\n${noticeText}`,
      partial: true,
    });
  });

  it.each([
    "[Showing lines 1-2 of 40. To continue, read range [3, 40].]",
    "[Showing only the start of line 1 of 40, which is too long to show in full. Use a terminal command such as cut or grep for the rest. To continue, read range [2, 40].]",
  ])("strips the page notice and marks the capture partial: %s", (notice) => {
    const paged = {
      content: `Text file: doc.md\nLatest content with line numbers:\n     1|first\n     2|${notice}\n\n${notice}`,
    };
    const capture = (output: Record<string, unknown>) =>
      collectChatFiles([
        {
          id: "m-page",
          role: "assistant",
          parts: [
            {
              type: "tool-file",
              toolCallId: "read-page",
              state: "output-available",
              input: { action: "read", path: "/app/doc.md" },
              output,
            },
          ],
        } as any,
      ])[0];

    expect(capture(paged)).toMatchObject({
      text: `first\n${notice}`,
      partial: true,
    });
    // The complete source was kept beside the page, so nothing is missing.
    expect(capture({ ...paged, originalContent: "whole file" })).toMatchObject({
      text: "whole file",
      partial: false,
    });
  });

  it("preserves digit-pipe source text on a partial tail line after the token-truncation marker", () => {
    const marker =
      "\n\n[Content truncated due to size limit. Use line ranges to read in chunks]\n\n";
    // Token cut removed the producer prefix "   696|" and left source text "123|literal 696".
    const partialTailOutput = {
      content:
        "Text file: x.txt\nLatest content with line numbers:\n" +
        "     1|123|literal 1" +
        marker +
        "123|literal 696\n   697|123|literal 697",
    };

    expect(extractFileReadContent(partialTailOutput)).toBe(
      `123|literal 1${marker}123|literal 696\n123|literal 697`,
    );

    // When the tail starts on a complete padded producer line, still strip that line's prefix.
    const completeTailOutput = {
      content:
        "Text file: x.txt\nLatest content with line numbers:\n" +
        "     1|123|literal 1" +
        marker +
        "   696|123|literal 696\n   697|123|literal 697",
    };

    expect(extractFileReadContent(completeTailOutput)).toBe(
      `123|literal 1${marker}123|literal 696\n123|literal 697`,
    );

    // When a token cut lands inside the leading spaces of the previous line's
    // padded prefix (e.g. " 746|" before line 747), still strip that prefix.
    const partialPaddingTailOutput = {
      content:
        "Text file: x.txt\nLatest content with line numbers:\n" +
        "     1|literal 1" +
        marker +
        " 746|literal 746\n   747|literal 747",
    };

    expect(extractFileReadContent(partialPaddingTailOutput)).toBe(
      `literal 1${marker}literal 746\nliteral 747`,
    );
  });
});
