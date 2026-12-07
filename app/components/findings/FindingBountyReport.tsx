"use client";

import { useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  Check,
  Copy,
  Download,
  Minus,
  RefreshCw,
  TriangleAlert,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { MemoizedMarkdown } from "@/app/components/MemoizedMarkdown";
import { downloadFile } from "@/lib/utils/file-download";
import { cn } from "@/lib/utils";
import type { BountyCheck, BountyCheckId } from "@/lib/findings/bounty-report";
import type { BountySecretView } from "@/lib/findings/bounty-report-service";
import {
  BountyReportRequestError,
  decideBountySecret,
  loadBountyReportMarkdown,
  useFindingBountyReport,
  type BountyReportView,
} from "@/app/hooks/useFindingBountyReport";

const CHECK_TITLES: Record<BountyCheckId, string> = {
  scope: "Scope",
  steps: "Reproduction",
  control: "Negative control",
  secrets: "Secrets",
  cvss: "CVSS",
};

const findingHref = (findingId: string) =>
  `/findings?finding=${encodeURIComponent(findingId)}`;

const stepList = (steps: number[]) =>
  steps.length === 0
    ? "the report"
    : `${steps.length === 1 ? "step" : "steps"} ${steps.join(", ")}`;

const errorMessage = (error: unknown) =>
  error instanceof BountyReportRequestError
    ? error.message
    : "The report is unavailable right now.";

/** Starts the clipboard write in the click, as Safari requires. */
async function copyText(load: () => Promise<string>) {
  let failure: unknown;
  const text = load().catch((error) => {
    failure = error;
    throw error;
  });
  try {
    if (
      typeof ClipboardItem !== "undefined" &&
      typeof navigator.clipboard?.write === "function"
    ) {
      await navigator.clipboard.write([
        new ClipboardItem({
          "text/plain": text.then(
            (value) => new Blob([value], { type: "text/plain" }),
          ),
        }),
      ]);
    } else {
      await navigator.clipboard.writeText(await text);
    }
  } catch (error) {
    throw failure ?? error;
  }
}

function CheckIcon({ check }: { check: BountyCheck }) {
  if (check.status === "pass")
    return (
      <Check
        className="size-4 text-emerald-600 dark:text-[#51DA4C]"
        aria-hidden="true"
      />
    );
  if (check.id === "scope")
    return (
      <Minus className="size-4 text-muted-foreground" aria-hidden="true" />
    );
  return <TriangleAlert className="size-4 text-amber-500" aria-hidden="true" />;
}

const DECISION_LABELS = {
  redact: "Redacted",
  keep: "Kept",
} as const;

function SecretRow({
  secret,
  pending,
  onDecide,
}: {
  secret: BountySecretView;
  pending: boolean;
  onDecide: (decision: "redact" | "keep") => void;
}) {
  // A Keep whose value left the finding is not honored: it counts as undecided.
  const lostKeep = secret.decision === "keep" && !secret.keepAvailable;
  const status = lostKeep
    ? "Kept value changed"
    : secret.decision
      ? DECISION_LABELS[secret.decision]
      : "Undecided";
  return (
    <li className="space-y-2 py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="min-w-0 break-words font-medium">
          {secret.kind}{" "}
          <span className="font-normal text-muted-foreground">
            in {stepList(secret.steps)}
          </span>
        </span>
        <span className="text-xs text-muted-foreground">{status}</span>
      </div>
      <div className="flex gap-2">
        <Button
          type="button"
          size="sm"
          variant={secret.decision === "redact" ? "default" : "outline"}
          aria-pressed={secret.decision === "redact"}
          disabled={pending}
          onClick={() => onDecide("redact")}
        >
          Redact
        </Button>
        <Button
          type="button"
          size="sm"
          variant={
            secret.decision === "keep" && !lostKeep ? "default" : "outline"
          }
          aria-pressed={secret.decision === "keep" && !lostKeep}
          disabled={pending || !secret.keepAvailable}
          onClick={() => onDecide("keep")}
        >
          Keep
        </Button>
      </div>
      {!secret.keepAvailable ? (
        <p className="text-xs text-muted-foreground">
          The finding no longer holds this value, so it can only be redacted.
        </p>
      ) : null}
    </li>
  );
}

function ChecksPanel({
  report,
  pendingSecret,
  onDecide,
}: {
  report: BountyReportView;
  pendingSecret: string | null;
  onDecide: (secretId: string, decision: "redact" | "keep") => void;
}) {
  const passing = report.checks.filter((check) => check.status === "pass");
  const lowConfidence = report.secrets.filter(
    (secret) => secret.confidence === "low",
  );
  return (
    <section
      aria-labelledby="bounty-checks-title"
      className="rounded-xl border border-border p-4"
    >
      <h2 id="bounty-checks-title" className="text-sm font-semibold">
        Before you submit
      </h2>
      <p className="mt-0.5 text-xs text-muted-foreground">
        {passing.length} of {report.checks.length} checks pass
      </p>
      <ul className="mt-3 space-y-3">
        {report.checks.map((check) => (
          <li
            key={check.id}
            data-status={check.status}
            className={cn(
              "flex gap-2.5 text-sm",
              check.status === "block" &&
                "-mx-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2 py-2",
            )}
          >
            <span className="mt-0.5 shrink-0">
              <CheckIcon check={check} />
            </span>
            <div className="min-w-0 flex-1">
              <p className="font-medium">{CHECK_TITLES[check.id]}</p>
              <p className="break-words text-muted-foreground">
                {check.message}
              </p>
              {check.id === "secrets" && lowConfidence.length > 0 ? (
                <ul className="mt-1 divide-y divide-border">
                  {lowConfidence.map((secret) => (
                    <SecretRow
                      key={secret.id}
                      secret={secret}
                      pending={pendingSecret !== null}
                      onDecide={(decision) => onDecide(secret.id, decision)}
                    />
                  ))}
                </ul>
              ) : null}
              {check.status === "block" ? (
                <p className="mt-2 text-xs font-medium text-amber-600 dark:text-amber-400">
                  {check.id === "secrets"
                    ? "Choose Redact or Keep to enable Copy and Download."
                    : "Resolve this check to enable Copy and Download."}
                </p>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

function Notice({
  title,
  children,
  action,
}: {
  title: string;
  children?: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="mx-auto flex max-w-md flex-col items-center gap-3 px-4 py-16 text-center">
      <h2 className="text-base font-semibold">{title}</h2>
      {children ? (
        <p className="text-sm text-muted-foreground">{children}</p>
      ) : null}
      {action}
    </div>
  );
}

/**
 * A finding's stored, redacted bug bounty report with its checklist. The
 * version first shown stays pinned, so a newer compose never replaces the
 * report under the user's decisions; a banner offers the newer version.
 */
export function FindingBountyReport({
  findingId,
  version: requestedVersion,
}: {
  findingId: string;
  version?: number;
}) {
  const latest = useFindingBountyReport(findingId);
  const [pinned, setPinned] = useState(requestedVersion);
  const latestReport =
    latest.data?.enabled === true ? latest.data.report : null;
  if (pinned === undefined && latestReport) setPinned(latestReport.version);
  const showingLatest =
    pinned === undefined || pinned === latestReport?.version;
  const older = useFindingBountyReport(
    showingLatest ? undefined : findingId,
    pinned,
  );
  const shown = showingLatest ? latest : older;
  const [pendingSecret, setPendingSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState<"copy" | "download" | null>(null);

  const report = shown.data?.enabled === true ? shown.data.report : null;
  const viewLatest = async () => {
    const fresh = await latest.mutate();
    setPinned(fresh?.enabled ? fresh.report?.version : undefined);
  };
  const replace = (view: BountyReportView) =>
    shown.mutate({ enabled: true, report: view }, { revalidate: false });

  // A refusal that carries the server's checks updates the panel with them.
  const refused = (error: unknown) => {
    if (error instanceof BountyReportRequestError) {
      if (error.code === "not_found") {
        toast.error("This version was replaced. Showing the latest one.");
        void viewLatest();
        return;
      }
      if (error.checks && report)
        void replace({ ...report, checks: error.checks, canExport: false });
      else if (error.code === "conflict") void shown.mutate();
    }
    toast.error(errorMessage(error));
  };

  const decide = async (secretId: string, decision: "redact" | "keep") => {
    if (!report) return;
    setPendingSecret(secretId);
    try {
      await replace(
        await decideBountySecret({
          findingId,
          version: report.version,
          secretId,
          decision,
        }),
      );
    } catch (error) {
      refused(error);
    } finally {
      setPendingSecret(null);
    }
  };

  const copy = async () => {
    if (!report) return;
    setBusy("copy");
    try {
      await copyText(() => loadBountyReportMarkdown(findingId, report.version));
      toast.success("Report copied as Markdown.");
    } catch (error) {
      if (error instanceof BountyReportRequestError) refused(error);
      else toast.error("Could not copy the report.");
    } finally {
      setBusy(null);
    }
  };

  const download = async () => {
    if (!report) return;
    setBusy("download");
    try {
      await downloadFile({
        filename: `bug-bounty-report-v${report.version}.md`,
        content: () => loadBountyReportMarkdown(findingId, report.version),
        mimeType: "text/markdown",
      });
    } catch (error) {
      refused(error);
    } finally {
      setBusy(null);
    }
  };

  const canExport = !!report?.canExport && busy === null && !pendingSecret;
  const back = (
    <Link
      href={findingHref(findingId)}
      className="inline-flex min-h-11 items-center gap-1.5 rounded-md text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring sm:min-h-8"
    >
      <ArrowLeft className="size-4" aria-hidden="true" />
      Back to finding
    </Link>
  );

  let body: React.ReactNode;
  if (shown.error && !shown.data) {
    body = (
      <Notice
        title="The report could not be loaded"
        action={
          <Button
            variant="outline"
            size="sm"
            onClick={() => void shown.mutate()}
          >
            <RefreshCw className="size-4" aria-hidden="true" />
            Try again
          </Button>
        }
      >
        {errorMessage(shown.error)}
      </Notice>
    );
  } else if (!shown.data) {
    body = <Notice title="Loading report…" />;
  } else if (!shown.data.enabled) {
    body = (
      <Notice title="Bug bounty reports are not available">
        This export is not available for your account yet.
      </Notice>
    );
  } else if (!report && !showingLatest) {
    body = (
      <Notice
        title={`Version ${pinned} is no longer kept`}
        action={
          <Button variant="outline" size="sm" onClick={() => void viewLatest()}>
            View latest
          </Button>
        }
      >
        Older versions are deleted as new ones are saved.
      </Notice>
    );
  } else if (!report) {
    body = (
      <Notice title="No report yet">
        Ask the Agent in this finding&apos;s task to write a bug bounty report
        for it. The report appears here once it is saved.
      </Notice>
    );
  } else {
    body = (
      <>
        {latestReport && latestReport.version > report.version ? (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/50 px-4 py-2 text-sm"
          >
            <span>
              A newer version (version {latestReport.version}) exists. You are
              viewing version {report.version}.
            </span>
            <Button
              variant="outline"
              size="sm"
              onClick={() => void viewLatest()}
            >
              View latest
            </Button>
          </div>
        ) : null}
        <div className="mx-auto flex w-full max-w-[1140px] flex-col gap-4 p-4 lg:flex-row-reverse lg:items-start lg:gap-6 lg:p-6">
          <aside className="lg:sticky lg:top-6 lg:w-[340px] lg:shrink-0">
            <ChecksPanel
              report={report}
              pendingSecret={pendingSecret}
              onDecide={(secretId, decision) => void decide(secretId, decision)}
            />
          </aside>
          <article
            aria-label={`Bug bounty report, version ${report.version}`}
            className="min-w-0 flex-1 rounded-xl border border-border p-4 lg:p-6"
          >
            <MemoizedMarkdown content={report.markdown} />
          </article>
        </div>
      </>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-border px-4 py-2">
        {back}
        <span
          className="hidden h-5 w-px bg-border sm:block"
          aria-hidden="true"
        />
        <h1 className="min-w-0 flex-1 truncate text-sm font-semibold">
          Bug bounty report
          {report ? (
            <span className="ml-2 font-normal text-muted-foreground">
              Version {report.version}
            </span>
          ) : null}
        </h1>
        {report ? (
          <div className="flex w-full gap-2 sm:w-auto">
            <Button
              variant="outline"
              size="sm"
              className="min-h-11 flex-1 sm:min-h-8 sm:flex-none"
              disabled={!canExport}
              onClick={() => void copy()}
            >
              <Copy className="size-4" aria-hidden="true" />
              {busy === "copy" ? "Copying…" : "Copy Markdown"}
            </Button>
            <Button
              size="sm"
              className="min-h-11 flex-1 sm:min-h-8 sm:flex-none"
              disabled={!canExport}
              onClick={() => void download()}
            >
              <Download className="size-4" aria-hidden="true" />
              {busy === "download" ? "Downloading…" : "Download .md"}
            </Button>
          </div>
        ) : null}
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">{body}</div>
    </div>
  );
}
