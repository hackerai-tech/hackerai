import type { ReactNode } from "react";
import { useRef, useState } from "react";
import { Download, Copy, Check } from "lucide-react";
import { downloadFile } from "@/lib/utils/file-download";
import {
  neutralizeSpreadsheetFormula,
  serializeSpreadsheetCsv,
  serializeSpreadsheetTsv,
} from "@/lib/utils/spreadsheet-export";

// Checkboxes have no text, so exports would make checked, unchecked and
// empty cells identical. Only call this on a clone: it replaces elements.
function replaceCheckboxesWithText(root: Element): void {
  for (const input of Array.from(root.querySelectorAll("input"))) {
    if (input.type === "checkbox") {
      input.replaceWith(input.checked ? "[x]" : "[ ]");
    }
  }
}

// Flatten only for formats that cannot carry the original markup. Otherwise
// a footnoted 12 becomes 121 and 10 raised to the ninth power becomes 109.
function preserveNumericAnnotations(root: Element): void {
  // MarkdownLink retains the GFM fragment but drops data-footnote-ref.
  for (const ref of root.querySelectorAll(
    'sup > a[href^="#user-content-fn-"]',
  )) {
    ref.replaceWith("[" + ref.textContent + "]");
  }

  for (const script of root.querySelectorAll("sup, sub")) {
    const text = script.textContent ?? "";
    if (script.childElementCount || !/^[+−-]?\d+$/.test(text)) continue;

    const glyphs = script.tagName === "SUP" ? "⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻" : "₀₁₂₃₄₅₆₇₈₉₊₋";
    script.replaceWith(
      text.replace(/[0-9+−-]/g, (ch) =>
        glyphs.charAt("0123456789+-".indexOf(ch === "−" ? "-" : ch)),
      ),
    );
  }
}

// Read a cell with each line break as a space: textContent drops <br>
// entirely, which would glue "line 1<br>line 2" into "line 1line 2".
// Other spacing is kept, since inline code can show repeated spaces.
function cellText(cell: Element, format: "plain" | "html"): string {
  const clone = cell.cloneNode(true) as Element;
  if (format === "plain") preserveNumericAnnotations(clone);
  replaceCheckboxesWithText(clone);
  for (const br of Array.from(clone.querySelectorAll("br"))) {
    br.replaceWith(" ");
  }
  return (clone.textContent || "").replace(/\r\n?|\n/g, " ").trim();
}

function extractTableData(tableEl: HTMLTableElement): string[][] {
  const rows: string[][] = [];
  for (const row of Array.from(tableEl.rows)) {
    const cells: string[] = [];
    for (const cell of Array.from(row.cells)) {
      cells.push(cellText(cell, "plain"));
    }
    rows.push(cells);
  }
  return rows;
}

function serializeSpreadsheetTableHtml(tableEl: HTMLTableElement): string {
  const clone = tableEl.cloneNode(true) as HTMLTableElement;
  replaceCheckboxesWithText(clone);

  for (const cell of Array.from(clone.querySelectorAll("th, td"))) {
    const value = cellText(cell, "html");
    if (neutralizeSpreadsheetFormula(value) !== value) {
      cell.insertBefore(document.createTextNode("'"), cell.firstChild);
    }
  }

  return clone.outerHTML;
}

interface MarkdownTableProps {
  children?: ReactNode;
  className?: string;
  node?: unknown;
}

export function MarkdownTable({
  children,
  className,
  node: _node,
  ...props
}: MarkdownTableProps) {
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [copied, setCopied] = useState(false);

  const getTableData = () => {
    const tableEl = wrapperRef.current?.querySelector("table");
    if (!tableEl) return null;
    return extractTableData(tableEl);
  };

  const handleCopy = async () => {
    const data = getTableData();
    if (!data) return;
    const tsv = serializeSpreadsheetTsv(data);
    try {
      const tableEl = wrapperRef.current?.querySelector("table");
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": new Blob([tsv], { type: "text/plain" }),
          ...(tableEl
            ? {
                "text/html": new Blob(
                  [serializeSpreadsheetTableHtml(tableEl)],
                  { type: "text/html" },
                ),
              }
            : {}),
        }),
      ]);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Fallback to plain text copy
      try {
        await navigator.clipboard.writeText(tsv);
        setCopied(true);
        setTimeout(() => setCopied(false), 2000);
      } catch (err) {
        console.error("Failed to copy table:", err);
      }
    }
  };

  const handleDownload = () => {
    const data = getTableData();
    if (!data) return;
    downloadFile({
      filename: "table.csv",
      content: serializeSpreadsheetCsv(data),
      mimeType: "text/csv",
    });
  };

  return (
    <div
      ref={wrapperRef}
      className="my-4 flex flex-col gap-2 rounded-lg border border-border bg-sidebar p-2"
      data-streamdown="table-wrapper"
    >
      <div className="flex items-center justify-end gap-1">
        <button
          className="cursor-pointer p-1 text-muted-foreground transition-all hover:text-foreground"
          onClick={handleDownload}
          title="Download as CSV"
          type="button"
        >
          <Download size={14} />
        </button>
        <button
          className="cursor-pointer p-1 text-muted-foreground transition-all hover:text-foreground"
          onClick={handleCopy}
          title={copied ? "Copied!" : "Copy table"}
          type="button"
        >
          {copied ? <Check size={14} /> : <Copy size={14} />}
        </button>
      </div>
      <div className="border-collapse overflow-x-auto overscroll-y-auto rounded-md border border-border bg-background">
        <table
          className={`w-full divide-y divide-border ${className || ""}`}
          data-streamdown="table"
          {...props}
        >
          {children}
        </table>
      </div>
    </div>
  );
}
