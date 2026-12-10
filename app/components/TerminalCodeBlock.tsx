"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import dynamic from "next/dynamic";
import { Terminal } from "lucide-react";
import { Shimmer } from "@/components/ai-elements/shimmer";
import { isInteractiveShellAction } from "@/app/components/tools/shell-tool-utils";
import { escapeHtml, renderAnsiToHtml } from "@/lib/utils/ansi-to-html";
import type { SidebarTerminal } from "@/types/chat";

const XtermRenderer = dynamic(
  () => import("./XtermRenderer").then((m) => m.XtermRenderer),
  { ssr: false },
);

interface TerminalCodeBlockProps {
  command: string;
  output?: string;
  isExecuting?: boolean;
  status?: "ready" | "submitted" | "streaming" | "error";
  isBackground?: boolean;
  variant?: "default" | "sidebar";
  wrap?: boolean;
  shellAction?: string;
  rawBytes?: string; // Raw PTY bytes for xterm rendering
  executionPhase?: SidebarTerminal["executionPhase"];
}

interface AnsiCodeBlockProps {
  code: string;
  isWrapped?: boolean;
  isStreaming?: boolean;
  className?: string;
  style?: React.CSSProperties;
  delay?: number;
}

// Bounded LRU cache for settled ANSI content (skip writes while streaming so
// intermediate prefixes do not accumulate in module memory).
const ansiCache = new Map<string, string>();
const MAX_CACHE_ENTRIES = 40;
const MAX_CACHE_CHARS = 2 * 1024 * 1024;
let ansiCacheTotalChars = 0;

const getEntryChars = (key: string, value: string): number =>
  key.length + value.length;

const getCachedAnsi = (codeToRender: string): string | undefined => {
  const cached = ansiCache.get(codeToRender);
  if (cached === undefined) return undefined;
  // Promote to most-recently-used position.
  ansiCache.delete(codeToRender);
  ansiCache.set(codeToRender, cached);
  return cached;
};

const evictOldestAnsiCacheEntries = (incomingChars: number) => {
  while (
    ansiCache.size > 0 &&
    (ansiCache.size >= MAX_CACHE_ENTRIES ||
      ansiCacheTotalChars + incomingChars > MAX_CACHE_CHARS)
  ) {
    const oldest = ansiCache.entries().next().value;
    if (!oldest) break;
    const [oldestKey, oldestValue] = oldest;
    ansiCache.delete(oldestKey);
    ansiCacheTotalChars = Math.max(
      0,
      ansiCacheTotalChars - getEntryChars(oldestKey, oldestValue),
    );
  }
};

const createPlainTextHtml = (codeToRender: string): string =>
  `<pre><code>${escapeHtml(codeToRender)}</code></pre>`;

const renderCachedAnsi = (
  codeToRender: string,
  { allowCacheWrite = true }: { allowCacheWrite?: boolean } = {},
): string => {
  const cached = getCachedAnsi(codeToRender);
  if (cached !== undefined) return cached;

  let html: string;
  try {
    html = renderAnsiToHtml(codeToRender);
  } catch (error) {
    console.error("Failed to render ANSI code:", error);
    html = createPlainTextHtml(codeToRender);
  }

  if (allowCacheWrite) {
    const entryChars = getEntryChars(codeToRender, html);
    if (entryChars <= MAX_CACHE_CHARS) {
      evictOldestAnsiCacheEntries(entryChars);
      ansiCache.set(codeToRender, html);
      ansiCacheTotalChars += entryChars;
    }
  }
  return html;
};

/**
 * Pure-JS ANSI terminal renderer with bounded streaming batches.
 *
 * Features:
 * - Zero Shiki / WASM downloads; uses Houston's exact 16-color ANSI palette
 * - Bounded rendering batches so continuous streams keep making visible progress
 * - Bounded LRU cache (entry + char budget) for settled output; skipped while streaming
 * - Strict HTML escaping against XSS
 */
const AnsiCodeBlock = ({
  code,
  isWrapped,
  isStreaming = false,
  className,
  style,
  delay: customDelay,
}: AnsiCodeBlockProps) => {
  const effectiveDelay = customDelay ?? (isStreaming ? 150 : 0);
  const immediateOrCachedHtml = useMemo(() => {
    if (!code) return "";
    if (effectiveDelay === 0) {
      return renderCachedAnsi(code, { allowCacheWrite: !isStreaming });
    }
    return getCachedAnsi(code) ?? "";
  }, [code, effectiveDelay, isStreaming]);
  const [streamedHtml, setStreamedHtml] = useState<string>("");
  const renderTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const pendingCodeRef = useRef("");
  const lastRenderedCodeRef = useRef<string>("");

  const scheduleRender = useCallback(
    (nextCode: string) => {
      pendingCodeRef.current = nextCode;

      // Keep the first chunk's deadline. Restarting it on every update can
      // leave the terminal blank until a continuous stream finally stops.
      if (renderTimeoutRef.current !== null) return;

      renderTimeoutRef.current = setTimeout(() => {
        renderTimeoutRef.current = null;
        const codeToRender = pendingCodeRef.current;

        if (lastRenderedCodeRef.current === codeToRender) {
          return;
        }

        setStreamedHtml(
          renderCachedAnsi(codeToRender, { allowCacheWrite: !isStreaming }),
        );
        lastRenderedCodeRef.current = codeToRender;
      }, effectiveDelay);
    },
    [effectiveDelay, isStreaming],
  );

  useEffect(
    () => () => {
      if (renderTimeoutRef.current !== null) {
        clearTimeout(renderTimeoutRef.current);
        renderTimeoutRef.current = null;
      }
    },
    [scheduleRender],
  );

  useEffect(() => {
    if (code && effectiveDelay > 0) {
      scheduleRender(code);
      return;
    }

    if (renderTimeoutRef.current !== null) {
      clearTimeout(renderTimeoutRef.current);
      renderTimeoutRef.current = null;
    }
    pendingCodeRef.current = code;
  }, [code, effectiveDelay, scheduleRender]);

  const htmlContent = !code ? "" : immediateOrCachedHtml || streamedHtml;

  // Memoize the className to prevent unnecessary re-calculations
  const containerClassName = useMemo(() => {
    const heightClasses = "h-full [&_pre]:h-full [&_pre]:flex [&_pre]:flex-col";
    const baseClasses = `shiki not-prose relative bg-transparent text-sm font-[450] text-card-foreground [&_pre]:!bg-transparent [&_pre]:px-[1em] [&_pre]:py-[1em] [&_pre]:rounded-none [&_pre]:m-0 [&_pre]:min-w-0 [&_code]:bg-transparent [&_span]:bg-transparent ${heightClasses} ${
      isWrapped
        ? "[&_pre]:whitespace-pre-wrap [&_pre]:break-words [&_pre]:word-break-break-word"
        : "[&_pre]:whitespace-pre [&_pre]:overflow-x-auto [&_pre]:max-w-full"
    }`;
    return className ? `${baseClasses} ${className}` : baseClasses;
  }, [isWrapped, className]);

  // Show loading state while the initial streaming throttle batch is pending
  if (!htmlContent && code) {
    return (
      <div className="px-4 py-4 text-muted-foreground">
        <Shimmer>
          {isStreaming ? "Processing output..." : "Rendering output..."}
        </Shimmer>
      </div>
    );
  }

  // Show empty state
  if (!htmlContent && !code) {
    return null;
  }

  return (
    <div
      className={containerClassName}
      style={style}
      dangerouslySetInnerHTML={{ __html: htmlContent }}
    />
  );
};

export const TerminalCodeBlock = ({
  command,
  output,
  isExecuting = false,
  status,
  isBackground = false,
  variant = "default",
  wrap = false,
  shellAction,
  rawBytes,
  executionPhase,
}: TerminalCodeBlockProps) => {
  const [isWrapped, setIsWrapped] = useState(wrap);

  // Update wrapping state when prop changes
  useEffect(() => {
    setIsWrapped(wrap);
  }, [wrap]);

  const isInteractiveAction = isInteractiveShellAction(shellAction);
  const commandPrefix = shellAction === "send" ? ">" : "$";

  // For interactive actions the output already contains the full session
  // snapshot (with the PTY echo of the model's input inline). The ToolBlock
  // chip shows "Sent input X" so no prefix/append needed here. Use `??` so
  // an intentionally empty snapshot (e.g. a fresh session that hasn't echoed
  // yet) renders as a blank terminal instead of falling back to the command.
  const terminalContent = isInteractiveAction
    ? (output ?? command)
    : output
      ? `${commandPrefix} ${command}\n${output}`
      : `${commandPrefix} ${command}`;
  const displayContent = output || "";
  const isStreaming = status === "streaming" || isExecuting;

  // For non-sidebar variant, keep the original terminal look
  if (variant !== "sidebar") {
    return (
      <div className="terminal-codeblock not-prose relative rounded-lg bg-card border border-border my-2 overflow-hidden flex flex-col h-full">
        {/* Terminal command input */}
        <div className="flex items-center justify-between px-4 py-2 bg-secondary border-b border-border">
          <div className="flex items-center space-x-2 flex-1 min-w-0">
            <Terminal
              size={14}
              className="text-muted-foreground flex-shrink-0"
            />
            <code className="text-sm font-mono text-foreground truncate">
              {command}
            </code>
          </div>
        </div>

        {/* Background process indicator */}
        {isBackground && (
          <div className="px-4 py-3 text-muted-foreground border-b border-border">
            Running in background
          </div>
        )}

        {/* Terminal output */}
        {(output || isExecuting) && (
          <div className="flex-1 min-h-0 overflow-hidden">
            {isExecuting && !output && status === "streaming" ? (
              <div className="px-4 py-4 text-muted-foreground">
                <Shimmer>
                  {isInteractiveAction
                    ? "Waiting for output"
                    : "Executing command"}
                </Shimmer>
              </div>
            ) : (
              <AnsiCodeBlock
                code={displayContent}
                isWrapped={isWrapped}
                isStreaming={isStreaming}
                delay={isStreaming ? 150 : 0}
              />
            )}
          </div>
        )}
      </div>
    );
  }

  // For sidebar variant, use file block style (no floating buttons since header handles them).
  // rawBytes is only populated for interactive PTY contexts (interact_terminal_session
  // actions or run_terminal_cmd interactive=true) where cursor-movement / TUI rendering
  // matters. Non-interactive exec falls through to AnsiCodeBlock.
  const useXterm = rawBytes !== undefined;
  const preExecutionLabel =
    executionPhase === "reviewing"
      ? "Reviewing before execution…"
      : executionPhase === "awaiting_approval"
        ? "Awaiting approval…"
        : undefined;

  return (
    <div className="shiki not-prose relative h-full w-full bg-transparent overflow-hidden">
      {/* xterm manages its own viewport + scrollbar; AnsiCodeBlock needs the
          wrapper to scroll. Avoid double scrollbars by toggling overflow. */}
      <div
        className={`h-full w-full bg-background ${useXterm ? "overflow-hidden" : "overflow-auto"}`}
      >
        {preExecutionLabel ? (
          <div className="h-full w-full overflow-auto px-[1em] py-[1em] text-sm font-[450] text-card-foreground">
            <pre
              className={`m-0 font-mono ${
                isWrapped
                  ? "whitespace-pre-wrap break-words"
                  : "whitespace-pre overflow-x-auto"
              }`}
            >
              <code>{`${commandPrefix} ${command}`}</code>
            </pre>
            <div className="mt-3 text-muted-foreground">
              {preExecutionLabel}
            </div>
          </div>
        ) : isExecuting && !output && status === "streaming" ? (
          isInteractiveAction ? (
            <div className="px-4 py-4 text-muted-foreground h-full flex items-start">
              <Shimmer>Waiting for output</Shimmer>
            </div>
          ) : (
            <div className="h-full w-full overflow-auto px-[1em] py-[1em] text-sm font-[450] text-card-foreground">
              <pre
                className={`m-0 font-mono ${
                  isWrapped
                    ? "whitespace-pre-wrap break-words"
                    : "whitespace-pre overflow-x-auto"
                }`}
              >
                <code>{`${commandPrefix} ${command}`}</code>
              </pre>
              <div className="mt-3 text-muted-foreground">
                <Shimmer>Executing command</Shimmer>
              </div>
            </div>
          )
        ) : useXterm ? (
          <XtermRenderer
            bytes={rawBytes}
            isStreaming={isStreaming}
            className="h-full w-full"
          />
        ) : (
          <AnsiCodeBlock
            code={terminalContent}
            isWrapped={isWrapped}
            isStreaming={isStreaming}
            delay={isStreaming ? 150 : 0}
            className="h-full w-full"
          />
        )}
      </div>
    </div>
  );
};
