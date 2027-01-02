"use client";

import React, { useEffect, useRef, useState } from "react";
import { DiffEditor, type DiffOnMount } from "@monaco-editor/react";
import { ComputerCodeBlock } from "./ComputerCodeBlock";
import { createDiffViewDiagnostics } from "@/lib/analytics/diff-view-diagnostics";
import { subscribeAuthenticatedAnalytics } from "@/lib/analytics/client";

type ViewMode = "diff" | "original" | "modified";

interface DiffViewProps {
  originalContent: string;
  modifiedContent: string;
  language: string;
  wrap?: boolean;
}

export const DiffView: React.FC<DiffViewProps> = ({
  originalContent,
  modifiedContent,
  language,
  wrap = true,
}) => {
  const [viewMode, setViewMode] = useState<ViewMode>("diff");
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const [diagnostics] = useState(createDiffViewDiagnostics);
  useEffect(() => {
    const unsubscribe = subscribeAuthenticatedAnalytics(diagnostics.retry);
    // A child editor can mount before this effect subscribes to readiness.
    diagnostics.retry();
    return unsubscribe;
  }, [diagnostics]);
  useEffect(() => {
    diagnostics.viewRendered(viewMode);
  }, [diagnostics, viewMode]);
  const handleEditorMount: DiffOnMount = (editor) => {
    const models = editor.getModel();
    if (!models) return;

    let live = true;
    let diffSubscription: { dispose(): void } | undefined;
    const recordIfComputed = () => {
      try {
        // Monaco also notifies when a computation resets; null is not success.
        if (live && editor.getLineChanges() !== null) diagnostics.computed();
      } catch {
        // Optional observation must not affect editor operation.
      }
    };
    try {
      diffSubscription = editor.onDidUpdateDiff(recordIfComputed);
      recordIfComputed();
    } catch {
      // Retain normal rendering and cleanup if observation is unavailable.
    }

    // The React wrapper disposes models before the diff widget, which Monaco
    // rejects. Retain them until the widget's synchronous teardown finishes.
    // Monaco fires this event on its inner editor, not the diff wrapper.
    editor.getModifiedEditor().onDidDispose(() => {
      live = false;
      try {
        diffSubscription?.dispose();
      } catch {
        // Diagnostic subscription cleanup cannot prevent model disposal.
      }
      queueMicrotask(() => {
        if (!models.original.isDisposed()) models.original.dispose();
        if (!models.modified.isDisposed()) models.modified.dispose();
      });
      try {
        diagnostics.modifiedEditorDisposed();
      } catch {
        // Optional observation cannot affect model release.
      }
    });
  };

  const tabs: Array<{ id: ViewMode; label: string }> = [
    { id: "diff", label: "Diff" },
    { id: "original", label: "Original" },
    { id: "modified", label: "Modified" },
  ];

  const handleTabChange = (tab: ViewMode) => {
    setViewMode(tab);
  };

  const handleTabKeyDown = (e: React.KeyboardEvent, index: number) => {
    let next: number | undefined;
    if (e.key === "Enter" || e.key === " ") next = index;
    if (e.key === "ArrowRight") next = (index + 1) % tabs.length;
    if (e.key === "ArrowLeft") next = (index - 1 + tabs.length) % tabs.length;
    if (e.key === "Home") next = 0;
    if (e.key === "End") next = tabs.length - 1;
    if (next === undefined) return;
    e.preventDefault();
    setViewMode(tabs[next].id);
    tabRefs.current[next]?.focus();
  };

  // Map common language names to Monaco language IDs
  const getMonacoLanguage = (lang: string): string => {
    const languageMap: Record<string, string> = {
      js: "javascript",
      ts: "typescript",
      py: "python",
      rb: "ruby",
      yml: "yaml",
      md: "markdown",
      sh: "shell",
      bash: "shell",
      zsh: "shell",
      txt: "plaintext",
      text: "plaintext",
    };
    const normalized = lang.toLowerCase();
    return Object.hasOwn(languageMap, normalized)
      ? languageMap[normalized]
      : normalized;
  };

  return (
    <div className="flex flex-col h-full">
      <div
        role="tablist"
        aria-label="Diff view"
        className="flex gap-1 px-3 py-2 border-b border-border/30 bg-muted/20"
      >
        {tabs.map((tab, index) => (
          <button
            key={tab.id}
            ref={(el) => {
              tabRefs.current[index] = el;
            }}
            type="button"
            onClick={() => handleTabChange(tab.id)}
            onKeyDown={(e) => handleTabKeyDown(e, index)}
            className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors ${
              viewMode === tab.id
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:text-foreground hover:bg-muted/50"
            }`}
            tabIndex={viewMode === tab.id ? 0 : -1}
            aria-selected={viewMode === tab.id}
            role="tab"
          >
            {tab.label}
          </button>
        ))}
      </div>

      <div className="flex-1 min-h-0 overflow-hidden bg-background">
        {viewMode === "diff" && (
          <>
            <style>{`
              .original-in-monaco-diff-editor { display: none !important; }
              .monaco-editor,
              .monaco-editor .margin,
              .monaco-editor-background,
              .monaco-editor .inputarea.ime-input {
                background-color: transparent !important;
              }
              .monaco-editor .lines-content {
                background-color: transparent !important;
              }
            `}</style>
            <DiffEditor
              original={originalContent}
              modified={modifiedContent}
              language={getMonacoLanguage(language)}
              theme="vs-dark"
              keepCurrentOriginalModel
              keepCurrentModifiedModel
              onMount={handleEditorMount}
              options={{
                readOnly: true,
                renderSideBySide: false,
                // Indentation changes what Python and YAML do, so show it.
                ignoreTrimWhitespace: false,
                wordWrap: wrap ? "on" : "off",
                minimap: { enabled: false },
                scrollBeyondLastLine: false,
                lineNumbers: "off",
                glyphMargin: false,
                folding: false,
                lineDecorationsWidth: 0,
                lineNumbersMinChars: 0,
                renderOverviewRuler: false,
                overviewRulerBorder: false,
                hideCursorInOverviewRuler: true,
                scrollbar: {
                  vertical: "auto",
                  horizontal: "auto",
                  verticalScrollbarSize: 6,
                  horizontalScrollbarSize: 6,
                },
                fontSize: 13,
                fontFamily: "Menlo, Monaco, 'Courier New', monospace",
                padding: { top: 8, bottom: 8 },
              }}
            />
          </>
        )}
        {viewMode === "original" && (
          <ComputerCodeBlock
            language={language}
            wrap={wrap}
            showButtons={false}
          >
            {originalContent}
          </ComputerCodeBlock>
        )}
        {viewMode === "modified" && (
          <ComputerCodeBlock
            language={language}
            wrap={wrap}
            showButtons={false}
          >
            {modifiedContent}
          </ComputerCodeBlock>
        )}
      </div>
    </div>
  );
};

export default DiffView;
