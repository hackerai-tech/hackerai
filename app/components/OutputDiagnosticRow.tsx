"use client";

import { useId } from "react";
import { CircleCheck, Clock, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { OutputProof } from "./DesktopOutputDiagnostic";

type Action = "run" | "verify";

/** Settings > Agents row for the Windows Desktop output check. */
export function OutputDiagnosticRow({
  previous,
  result,
  pending,
  error,
  verified = false,
  onCheck,
}: {
  previous: string | null;
  result: OutputProof | null;
  pending: Action | null;
  error: string | null;
  verified?: boolean;
  onCheck: (action: Action) => void;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const busy = pending !== null;
  const facts: Array<[string, string]> = result
    ? [
        ["Run", result.id],
        ["Lines", result.lines.toLocaleString("en-US")],
        ["Size", result.bytes.toLocaleString("en-US") + " bytes"],
        ["SHA-256", result.sha256],
      ]
    : previous
      ? [["Run", previous]]
      : [];
  const StatusIcon =
    pending === "verify" ? Loader2 : result ? CircleCheck : Clock;
  const status =
    pending === "verify"
      ? "Verifying saved file…"
      : result
        ? verified
          ? "Verified"
          : "Saved and read back"
        : "Previous run";

  return (
    <div className="space-y-4">
      <div className="py-3 border-b space-y-3">
        <div className="flex items-start justify-between gap-3">
          <div className="flex-1 min-w-0">
            <div id={titleId} className="font-medium">
              Output check
            </div>
            <div id={descriptionId} className="text-sm text-muted-foreground">
              Save a fixed 3,000-line test file through Desktop, then read it
              back.
            </div>
            {error && (
              <div role="alert" className="pt-1.5 text-sm text-destructive">
                {error}
              </div>
            )}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="mt-0.5"
            aria-describedby={descriptionId}
            disabled={busy}
            onClick={() => onCheck("run")}
          >
            {pending === "run" && (
              <Loader2 aria-hidden="true" className="animate-spin" />
            )}
            {pending === "run"
              ? "Checking…"
              : previous || result
                ? "Run again"
                : "Run check"}
          </Button>
        </div>
        {facts.length > 0 && pending !== "run" && (
          <div
            role="status"
            aria-labelledby={titleId}
            className="space-y-2.5 rounded-lg border bg-muted/50 p-3"
          >
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
              <div className="flex items-center gap-2 text-sm font-medium">
                <StatusIcon
                  aria-hidden="true"
                  className={`size-4 shrink-0 ${pending === "verify" ? "animate-spin text-muted-foreground" : result ? "" : "text-muted-foreground"}`}
                />
                {status}
              </div>
              {previous && (
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={busy}
                  onClick={() => onCheck("verify")}
                >
                  Verify saved file
                </Button>
              )}
            </div>
            {result && (
              <div className="pl-6 text-sm text-muted-foreground [overflow-wrap:anywhere]">
                {result.notice}
              </div>
            )}
            <dl className="space-y-1 pl-6 text-[13px] leading-5">
              {facts.map(([label, value]) => (
                <div key={label} className="flex gap-3">
                  <dt className="w-16 shrink-0 text-muted-foreground">
                    {label}
                  </dt>
                  <dd className="min-w-0 flex-1 break-all font-mono">
                    {value}
                  </dd>
                </div>
              ))}
            </dl>
          </div>
        )}
      </div>
    </div>
  );
}
