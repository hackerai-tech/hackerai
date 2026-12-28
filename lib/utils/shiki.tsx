"use client";

import {
  Component,
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type HTMLAttributes,
  type ReactNode,
} from "react";
import type {
  HighlighterCore,
  LanguageRegistration,
  ThemedToken,
} from "shiki/core";

type LanguageModule = {
  default: LanguageRegistration | LanguageRegistration[];
};

const SHIKI_LANGUAGE_LOADERS = {
  apache: () => import("shiki/langs/apache.mjs"),
  asm: () => import("shiki/langs/asm.mjs"),
  bat: () => import("shiki/langs/bat.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cmake: () => import("shiki/langs/cmake.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  csv: () => import("shiki/langs/csv.mjs"),
  dart: () => import("shiki/langs/dart.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  docker: () => import("shiki/langs/docker.mjs"),
  dotenv: () => import("shiki/langs/dotenv.mjs"),
  elixir: () => import("shiki/langs/elixir.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  graphql: () => import("shiki/langs/graphql.mjs"),
  groovy: () => import("shiki/langs/groovy.mjs"),
  haskell: () => import("shiki/langs/haskell.mjs"),
  hcl: () => import("shiki/langs/hcl.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  http: () => import("shiki/langs/http.mjs"),
  ini: () => import("shiki/langs/ini.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  jsonc: () => import("shiki/langs/jsonc.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  log: () => import("shiki/langs/log.mjs"),
  lua: () => import("shiki/langs/lua.mjs"),
  make: () => import("shiki/langs/make.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  nginx: () => import("shiki/langs/nginx.mjs"),
  nix: () => import("shiki/langs/nix.mjs"),
  perl: () => import("shiki/langs/perl.mjs"),
  php: () => import("shiki/langs/php.mjs"),
  powershell: () => import("shiki/langs/powershell.mjs"),
  proto: () => import("shiki/langs/proto.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  r: () => import("shiki/langs/r.mjs"),
  regexp: () => import("shiki/langs/regexp.mjs"),
  ruby: () => import("shiki/langs/ruby.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  scala: () => import("shiki/langs/scala.mjs"),
  scss: () => import("shiki/langs/scss.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  solidity: () => import("shiki/langs/solidity.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  swift: () => import("shiki/langs/swift.mjs"),
  terraform: () => import("shiki/langs/terraform.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  zig: () => import("shiki/langs/zig.mjs"),
} satisfies Record<string, () => Promise<LanguageModule>>;

export type ShikiLanguageId = keyof typeof SHIKI_LANGUAGE_LOADERS;

const SHIKI_LANGUAGE_ALIASES: Record<string, ShikiLanguageId> = {
  assembly: "asm",
  bash: "shellscript",
  batch: "bat",
  "c#": "csharp",
  "c++": "cpp",
  cc: "cpp",
  cfg: "ini",
  cjs: "javascript",
  cmd: "bat",
  conf: "ini",
  cs: "csharp",
  cts: "typescript",
  cxx: "cpp",
  dockerfile: "docker",
  env: "dotenv",
  ex: "elixir",
  exs: "elixir",
  golang: "go",
  gql: "graphql",
  hpp: "cpp",
  hs: "haskell",
  js: "javascript",
  kt: "kotlin",
  kts: "kotlin",
  makefile: "make",
  md: "markdown",
  mjs: "javascript",
  mk: "make",
  mts: "typescript",
  nasm: "asm",
  patch: "diff",
  pl: "perl",
  properties: "ini",
  protobuf: "proto",
  ps: "powershell",
  ps1: "powershell",
  pwsh: "powershell",
  py: "python",
  rb: "ruby",
  regex: "regexp",
  rs: "rust",
  sh: "shellscript",
  shell: "shellscript",
  sol: "solidity",
  tf: "terraform",
  tfvars: "terraform",
  ts: "typescript",
  x86: "asm",
  yml: "yaml",
  zsh: "shellscript",
};

export const SHIKI_SUPPORTED_LANGUAGES = Object.keys(
  SHIKI_LANGUAGE_LOADERS,
) as ShikiLanguageId[];

export const resolveShikiLanguage = (
  lang: string | undefined,
): ShikiLanguageId | undefined => {
  if (!lang) return undefined;
  const normalized = lang.trim().toLowerCase();
  if (!normalized) return undefined;
  if (Object.hasOwn(SHIKI_LANGUAGE_LOADERS, normalized)) {
    return normalized as ShikiLanguageId;
  }
  if (Object.hasOwn(SHIKI_LANGUAGE_ALIASES, normalized)) {
    return SHIKI_LANGUAGE_ALIASES[normalized];
  }
  return undefined;
};

export const isLanguageSupported = (lang: string | undefined): boolean =>
  resolveShikiLanguage(lang) !== undefined;

export const isWebAssemblyAvailable = (): boolean =>
  typeof globalThis.WebAssembly !== "undefined";

/**
 * The shared highlighter uses Shiki's pure-JavaScript regex engine (zero WASM),
 * so highlighting depends only on whether the language is in our curated map.
 */
export const shouldUseShikiHighlighter = (lang: string | undefined): boolean =>
  isLanguageSupported(lang);

export interface HastElementLike {
  children?: Array<{ type?: string; value?: string }>;
}

/**
 * Determines whether a Markdown HAST `<code>` element is inline code based on
 * the absence of line breaks in its direct text children (matching react-shiki).
 */
export const isInlineCode = (node: HastElementLike | undefined): boolean => {
  if (!node) return false;
  return !(node.children ?? [])
    .filter((child) => child.type === "text")
    .map((child) => child.value ?? "")
    .join("")
    .includes("\n");
};

const HOUSTON_THEME_NAME = "houston";

// Matches @shikijs/types FontStyle bitmask without importing runtime enums.
const FONT_STYLE_ITALIC = 1;
const FONT_STYLE_BOLD = 2;
const FONT_STYLE_UNDERLINE = 4;
const FONT_STYLE_STRIKETHROUGH = 8;

export interface HighlightedCodeTokens {
  code: string;
  language: ShikiLanguageId;
  fg?: string;
  bg?: string;
  tokens: ThemedToken[][];
}

let highlighterPromise: Promise<HighlighterCore> | null = null;
const pendingLanguageLoads = new Map<ShikiLanguageId, Promise<void>>();

const getSharedHighlighter = (): Promise<HighlighterCore> => {
  if (!highlighterPromise) {
    highlighterPromise = Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
      import("shiki/themes/houston.mjs"),
    ])
      .then(
        ([
          { createHighlighterCore },
          { createJavaScriptRegexEngine },
          houston,
        ]) =>
          createHighlighterCore({
            themes: [houston.default],
            langs: [],
            engine: createJavaScriptRegexEngine({ forgiving: true }),
          }),
      )
      .catch((error) => {
        highlighterPromise = null;
        throw error;
      });
  }
  return highlighterPromise;
};

const ensureLanguageLoaded = async (
  highlighter: HighlighterCore,
  lang: ShikiLanguageId,
): Promise<void> => {
  if (highlighter.getLoadedLanguages().includes(lang)) return;

  let loadPromise = pendingLanguageLoads.get(lang);
  if (!loadPromise) {
    loadPromise = SHIKI_LANGUAGE_LOADERS[lang]()
      .then((mod) => highlighter.loadLanguage(mod.default))
      .finally(() => {
        pendingLanguageLoads.delete(lang);
      });
    pendingLanguageLoads.set(lang, loadPromise);
  }
  await loadPromise;
};

const HIGHLIGHT_CACHE_MAX_ENTRIES = 60;
const HIGHLIGHT_CACHE_MAX_CHARS = 2_000_000;
const highlightTokenCache = new Map<string, HighlightedCodeTokens>();
let highlightTokenCacheChars = 0;

const getHighlightCacheKey = (canonicalLang: string, code: string): string =>
  `${canonicalLang}\0${code}`;

export const getCachedHighlightedTokens = (
  code: string,
  language: string | undefined,
): HighlightedCodeTokens | null => {
  const canonicalLang = resolveShikiLanguage(language);
  if (!canonicalLang || !code) return null;
  const key = getHighlightCacheKey(canonicalLang, code);
  const cached = highlightTokenCache.get(key);
  if (!cached) return null;
  // Promote entry to most-recently-used.
  highlightTokenCache.delete(key);
  highlightTokenCache.set(key, cached);
  return cached;
};

const setCachedHighlightedTokens = (result: HighlightedCodeTokens): void => {
  if (!result.code || result.code.length > HIGHLIGHT_CACHE_MAX_CHARS) return;
  const key = getHighlightCacheKey(result.language, result.code);
  const existing = highlightTokenCache.get(key);
  if (existing) {
    highlightTokenCacheChars -= existing.code.length;
    highlightTokenCache.delete(key);
  }
  while (
    highlightTokenCache.size >= HIGHLIGHT_CACHE_MAX_ENTRIES ||
    (highlightTokenCache.size > 0 &&
      highlightTokenCacheChars + result.code.length > HIGHLIGHT_CACHE_MAX_CHARS)
  ) {
    const oldestKey = highlightTokenCache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldest = highlightTokenCache.get(oldestKey);
    highlightTokenCache.delete(oldestKey);
    if (oldest) highlightTokenCacheChars -= oldest.code.length;
  }
  highlightTokenCache.set(key, result);
  highlightTokenCacheChars += result.code.length;
};

export const clearShikiHighlightCache = (): void => {
  highlightTokenCache.clear();
  highlightTokenCacheChars = 0;
};

/**
 * Lazily loads `shiki/core` + JS regex engine + Houston theme + the single
 * requested language grammar, returning themed tokens for XSS-safe React JSX.
 */
export const highlightCodeTokens = async (
  code: string,
  language: string | undefined,
  options?: { cacheable?: boolean },
): Promise<HighlightedCodeTokens | null> => {
  const canonicalLang = resolveShikiLanguage(language);
  if (!canonicalLang) return null;

  const cached = getCachedHighlightedTokens(code, canonicalLang);
  if (cached) return cached;

  const highlighter = await getSharedHighlighter();
  await ensureLanguageLoaded(highlighter, canonicalLang);

  const result = highlighter.codeToTokens(code, {
    lang: canonicalLang,
    theme: HOUSTON_THEME_NAME,
  });

  const highlighted: HighlightedCodeTokens = {
    code,
    language: canonicalLang,
    fg: result.fg,
    bg: result.bg,
    tokens: result.tokens,
  };
  if (options?.cacheable !== false) {
    setCachedHighlightedTokens(highlighted);
  }
  return highlighted;
};

const getTokenStyle = (token: ThemedToken): CSSProperties | undefined => {
  const fontStyle = token.fontStyle ?? 0;
  const hasItalic = (fontStyle & FONT_STYLE_ITALIC) !== 0;
  const hasBold = (fontStyle & FONT_STYLE_BOLD) !== 0;
  const hasUnderline = (fontStyle & FONT_STYLE_UNDERLINE) !== 0;
  const hasStrikethrough = (fontStyle & FONT_STYLE_STRIKETHROUGH) !== 0;

  if (
    !token.color &&
    !token.bgColor &&
    !hasItalic &&
    !hasBold &&
    !hasUnderline &&
    !hasStrikethrough
  ) {
    return undefined;
  }

  const style: CSSProperties = {};
  if (token.color) style.color = token.color;
  if (token.bgColor) style.backgroundColor = token.bgColor;
  if (hasItalic) style.fontStyle = "italic";
  if (hasBold) style.fontWeight = "bold";
  if (hasUnderline && hasStrikethrough) {
    style.textDecoration = "underline line-through";
  } else if (hasUnderline) {
    style.textDecoration = "underline";
  } else if (hasStrikethrough) {
    style.textDecoration = "line-through";
  }
  return style;
};

export interface ShikiCodeHighlighterProps extends Omit<
  HTMLAttributes<HTMLDivElement>,
  "children"
> {
  language?: string;
  children: string;
  delay?: number;
  /** Skip LRU insertion for transient streaming prefixes. Defaults to true. */
  cacheable?: boolean;
}

/**
 * Lazy, zero-WASM syntax highlighter component backed by `shiki/core` +
 * `createJavaScriptRegexEngine`. Renders plain `<pre><code>` immediately while
 * the grammar chunk loads and throttles streaming updates cleanly.
 */
export const ShikiCodeHighlighter = ({
  language,
  children: code,
  delay = 150,
  cacheable = true,
  className,
  ...rest
}: ShikiCodeHighlighterProps) => {
  const canonicalLang = resolveShikiLanguage(language);
  const cachedExact =
    canonicalLang && code
      ? getCachedHighlightedTokens(code, canonicalLang)
      : null;
  const [highlighted, setHighlighted] = useState<HighlightedCodeTokens | null>(
    () => cachedExact,
  );
  const requestIdRef = useRef(0);
  const throttleStateRef = useRef<{
    nextAllowedAt: number;
    timerId: ReturnType<typeof setTimeout> | undefined;
  }>({ nextAllowedAt: 0, timerId: undefined });

  useEffect(() => {
    const throttle = throttleStateRef.current;
    clearTimeout(throttle.timerId);
    throttle.timerId = undefined;

    if (!canonicalLang || !code) {
      requestIdRef.current += 1;
      return;
    }

    if (cachedExact) {
      requestIdRef.current += 1;
      return;
    }

    const requestId = ++requestIdRef.current;

    const runHighlight = () => {
      void highlightCodeTokens(code, canonicalLang, { cacheable })
        .then((result) => {
          if (requestId === requestIdRef.current) {
            setHighlighted(result);
          }
        })
        .catch((error) => {
          console.error("[ShikiCodeHighlighter] Highlight failed:", error);
          if (requestId === requestIdRef.current) {
            setHighlighted(null);
          }
        });
    };

    if (delay > 0) {
      const waitMs = Math.max(0, throttle.nextAllowedAt - Date.now());
      if (waitMs === 0) {
        throttle.nextAllowedAt = Date.now() + delay;
        runHighlight();
      } else {
        throttle.timerId = setTimeout(() => {
          throttle.timerId = undefined;
          throttle.nextAllowedAt = Date.now() + delay;
          runHighlight();
        }, waitMs);
      }
    } else {
      runHighlight();
    }

    return () => {
      clearTimeout(throttle.timerId);
      throttle.timerId = undefined;
    };
  }, [code, canonicalLang, delay, cacheable, cachedExact]);

  const activeHighlighted = cachedExact ?? highlighted;
  const canShowHighlighted =
    Boolean(canonicalLang && code) &&
    activeHighlighted !== null &&
    activeHighlighted.language === canonicalLang &&
    (activeHighlighted.code === code ||
      code.startsWith(activeHighlighted.code));

  const trailingPlainText =
    canShowHighlighted && code.length > activeHighlighted.code.length
      ? code.slice(activeHighlighted.code.length)
      : "";

  const renderedTokens = useMemo(
    () =>
      activeHighlighted
        ? activeHighlighted.tokens.map((line, lineIndex) => (
            <Fragment key={lineIndex}>
              <span className="line">
                {line.map((token, tokenIndex) => (
                  <span key={tokenIndex} style={getTokenStyle(token)}>
                    {token.content}
                  </span>
                ))}
              </span>
              {lineIndex < activeHighlighted.tokens.length - 1 ? "\n" : null}
            </Fragment>
          ))
        : null,
    [activeHighlighted],
  );

  return (
    <div
      className={className}
      data-testid="shiki-container"
      data-slot="container"
      {...rest}
    >
      <pre
        className="shiki houston"
        style={
          canShowHighlighted
            ? {
                backgroundColor: activeHighlighted.bg,
                color: activeHighlighted.fg,
              }
            : undefined
        }
        tabIndex={0}
      >
        <code>
          {canShowHighlighted ? (
            <>
              {renderedTokens}
              {trailingPlainText}
            </>
          ) : (
            code
          )}
        </code>
      </pre>
    </div>
  );
};

interface ShikiBoundaryProps {
  fallback: ReactNode;
  children: ReactNode;
}

interface ShikiBoundaryState {
  hasError: boolean;
}

export class ShikiErrorBoundary extends Component<
  ShikiBoundaryProps,
  ShikiBoundaryState
> {
  state: ShikiBoundaryState = { hasError: false };

  static getDerivedStateFromError(error: Error) {
    console.log("[ShikiErrorBoundary] Caught error:", error.message);
    return { hasError: true };
  }

  componentDidCatch(error: Error) {
    console.log(
      "[ShikiErrorBoundary] Error caught and suppressed:",
      error.message,
    );
  }

  render() {
    const { hasError } = this.state;
    return hasError ? this.props.fallback : this.props.children;
  }
}
