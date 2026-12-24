import { memo } from "react";
import {
  Streamdown,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  parseMarkdownIntoBlocks,
  type Components,
  type StreamdownProps,
} from "streamdown";
import { CodeHighlight } from "./CodeHighlight";
import { MarkdownTable } from "./MarkdownTable";
import { SandboxAttachmentLink } from "./SandboxAttachmentLink";
import { isTauriEnvironment, revealFileInDir } from "@/app/hooks/useTauri";
import {
  bareUrlRepairHandlers,
  remarkBareUrlSuffixes,
} from "@/lib/chat/markdown-autolinks";
import { rehypeMarkdownDirection } from "@/lib/chat/markdown-direction";
import { rehypeIpv6LinkHosts } from "@/lib/chat/markdown-ipv6-links";
import { isInAppHref } from "@/lib/chat/in-app-links";
import {
  SANDBOX_ATTACHMENT_HREF_PREFIX,
  remarkSandboxAttachmentLinks,
} from "@/lib/chat/sandbox-attachment-links";
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from "@/components/ui/tooltip";

/** Local file path: starts with / or ~/ */
function isLocalFilePath(href: string | undefined): boolean {
  if (!href) return false;
  return href.startsWith("/") || href.startsWith("~/");
}

/**
 * Decode a local path href without throwing during render: quote a stray `%`
 * and retry, then fall back to the raw href (e.g. `%FF` is not UTF-8).
 */
function decodeLocalPath(href: string): string {
  try {
    return decodeURIComponent(href);
  } catch {
    try {
      return decodeURIComponent(href.replace(/%(?![0-9a-f]{2})/gi, "%25"));
    } catch {
      return href;
    }
  }
}

// A raw `#L12` or `#L3-L9` points at lines; an escaped `%23` is part of a name.
const LINE_ANCHOR = /#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?$/i;

interface MemoizedMarkdownProps {
  content: string;
  isAnimating?: boolean;
}

const MarkdownLink: NonNullable<Components["a"]> = ({ children, href }) => {
  // dir="auto" isolates link text so a URL or path keeps its slashes in
  // place inside right-to-left prose, while Arabic link text stays RTL.
  if (href?.startsWith(SANDBOX_ATTACHMENT_HREF_PREFIX)) {
    return (
      <span dir="auto">
        <SandboxAttachmentLink href={href}>{children}</SandboxAttachmentLink>
      </span>
    );
  }
  if (isInAppHref(href)) {
    return (
      // Same tab: the destination is this app, not an external page.
      <a
        href={href}
        dir="auto"
        className="text-link hover:text-link/80 hover:underline transition-colors duration-200"
      >
        {children}
      </a>
    );
  }
  // Local file paths: clickable in Tauri, plain text on web
  if (isLocalFilePath(href)) {
    const decodedPath = decodeLocalPath(href!.replace(LINE_ANCHOR, ""));
    if (isTauriEnvironment()) {
      return (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              dir="auto"
              onClick={() => revealFileInDir(decodedPath)}
              className="text-link hover:text-link/80 hover:underline transition-colors duration-200 cursor-pointer inline"
            >
              {children}
            </button>
          </TooltipTrigger>
          <TooltipContent side="top">{decodedPath}</TooltipContent>
        </Tooltip>
      );
    }
    // Web: render as plain text, not a navigable link
    return (
      <span dir="auto" className="text-muted-foreground">
        {children}
      </span>
    );
  }
  return (
    <a
      href={href}
      dir="auto"
      target="_blank"
      rel="noopener noreferrer"
      className="text-link hover:text-link/80 hover:underline transition-colors duration-200"
    >
      {children}
    </a>
  );
};

// Streamdown includes component identity in its per-block memoization check.
// Keep this map stable so appending one block does not re-render completed
// code blocks earlier in the same streaming response.
const MARKDOWN_COMPONENTS: Components = {
  code: CodeHighlight,
  table: MarkdownTable,
  a: MarkdownLink,
};

// Passing remarkPlugins replaces Streamdown's defaults, so keep them first.
// The bare URL suffix and sandbox rewrites run before the default rehype
// sanitize/harden plugins, which still check every resulting URL.
const MARKDOWN_REMARK_PLUGINS: NonNullable<StreamdownProps["remarkPlugins"]> = [
  ...Object.values(defaultRemarkPlugins),
  remarkBareUrlSuffixes,
  remarkSandboxAttachmentLinks,
];

// Passing rehypePlugins also replaces the defaults (raw HTML, sanitize,
// harden), so keep them. The IPv6 pass runs first, so they still check every
// URL it changes. The direction pass runs last and only adds a literal `dir`
// to top-level blocks, after every URL and attribute check.
const MARKDOWN_REHYPE_PLUGINS: NonNullable<StreamdownProps["rehypePlugins"]> = [
  rehypeIpv6LinkHosts,
  ...Object.values(defaultRehypePlugins),
  rehypeMarkdownDirection,
];

// Streamdown repairs incomplete Markdown before parsing on every render, not
// only while streaming. These handlers keep that repair from treating a bare
// URL's `_`/`~` as formatting delimiters.
const MARKDOWN_REMEND: NonNullable<StreamdownProps["remend"]> = {
  handlers: [...bareUrlRepairHandlers],
};

// Streamdown renders each block separately and keeps a document whole only
// for footnote labels made of ASCII word characters or `-`. GFM labels may be
// any non-space text (`[^é]`, `[^注]`, `[^note.1]`); split, the citation stays
// literal and its definition disappears. Matching definition lines, not every
// `[^...]`, keeps code with regex classes like `[^"]*` split incrementally.
const FOOTNOTE_DEFINITION = /^ {0,3}\[\^(?:[^ \t\n\r\\[\]]|\\[^\r\n])+\]:/m;

// Streamdown's splitter can miss an inline `<details>` opening tag (e.g. after
// a multiline code span) and render the disclosure body as a separate block,
// so raw HTML parsing never pairs it with `</details>`. Match only the opening
// tag name followed by HTML whitespace or `>`, so `<detailsfoo>` and ordinary
// text keep the incremental splitter.
const DETAILS_OPENING_TAG = /<details[\t\n\f\r >]/i;

const parseMarkdownBlocks: NonNullable<
  StreamdownProps["parseMarkdownIntoBlocksFn"]
> = (markdown) =>
  FOOTNOTE_DEFINITION.test(markdown) || DETAILS_OPENING_TAG.test(markdown)
    ? [markdown]
    : parseMarkdownIntoBlocks(markdown);

// Streamdown styles quotes and nested lists with physical left-side classes.
// Mirror them only for right-to-left content so LTR keeps its classes as-is.
// Table headers use `start`, which is `left` in LTR and still yields to a
// column's explicit Markdown alignment (an inline style).
const MARKDOWN_RTL_SIDES =
  "[&_blockquote:is([dir=rtl],[dir=rtl]_*)]:border-l-0 [&_blockquote:is([dir=rtl],[dir=rtl]_*)]:border-r-4 [&_blockquote:is([dir=rtl],[dir=rtl]_*)]:pl-0 [&_blockquote:is([dir=rtl],[dir=rtl]_*)]:pr-4 [&_[dir=rtl]_li_:is(ul,ol)]:pl-0 [&_[dir=rtl]_li_:is(ul,ol)]:pr-6 [&_th]:text-start";

export const MemoizedMarkdown = memo(
  ({ content, isAnimating = false }: MemoizedMarkdownProps) => {
    return (
      <Streamdown
        className={MARKDOWN_RTL_SIDES}
        components={MARKDOWN_COMPONENTS}
        remarkPlugins={MARKDOWN_REMARK_PLUGINS}
        rehypePlugins={MARKDOWN_REHYPE_PLUGINS}
        remend={MARKDOWN_REMEND}
        parseMarkdownIntoBlocksFn={parseMarkdownBlocks}
        isAnimating={isAnimating}
      >
        {content}
      </Streamdown>
    );
  },
);

MemoizedMarkdown.displayName = "MemoizedMarkdown";
