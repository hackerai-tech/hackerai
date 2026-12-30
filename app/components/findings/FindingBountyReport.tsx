"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  ArrowLeft,
  Check,
  Minus,
  RefreshCw,
  TriangleAlert,
} from "lucide-react";
import { toast } from "sonner";
import { useSWRConfig } from "swr";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { Button } from "@/components/ui/button";
import { MemoizedMarkdown } from "@/app/components/MemoizedMarkdown";
import { BountyReportBody } from "./FindingBountyReportBody";
import { RefutedExportDialog } from "./RefutedExportDialog";
import { downloadFile } from "@/lib/utils/file-download";
import { cn } from "@/lib/utils";
import type { BountyCheck, BountyCheckId } from "@/lib/findings/bounty-report";
import type { BountySecretView } from "@/lib/findings/bounty-report-service";
import {
  BountyReportRequestError,
  bountyReportKey,
  decideBountySecret,
  loadBountyReportMarkdown,
  useFindingBountyReport,
  type BountyReportView,
} from "@/app/hooks/useFindingBountyReport";

const CHECK_TITLES: Record<
  BountyCheckId,
  Record<BountyCheck["status"], string>
> = {
  scope: {
    pass: "Scope checked",
    warn: "Scope not checked",
    block: "Scope not checked",
  },
  steps: {
    pass: "Requests captured",
    warn: "Requests to check",
    block: "Requests to check",
  },
  control: {
    pass: "Control step included",
    warn: "No control step",
    block: "No control step",
  },
  secrets: {
    pass: "Secrets handled",
    warn: "Secrets to review",
    block: "Secrets to review",
  },
  cvss: {
    pass: "CVSS basis complete",
    warn: "CVSS basis to review",
    block: "CVSS basis to review",
  },
};

const checkTitle = (check: BountyCheck) => CHECK_TITLES[check.id][check.status];

const STATUS_ORDER = { block: 0, warn: 1, pass: 2 } as const;

const findingHref = (findingId: string) =>
  `/findings?finding=${encodeURIComponent(findingId)}`;

const SECRET_KIND_LABELS: Record<string, string> = {
  private_key: "Private key",
  jwt: "JWT",
  aws_access_key: "AWS access key",
  github_token: "GitHub token",
  gitlab_token: "GitLab token",
  slack_token: "Slack token",
  stripe_key: "Stripe key",
  google_api_key: "Google API key",
  sk_api_key: "API key",
  credential: "Credential",
  high_entropy: "Random-looking value",
};

const kindLabel = (kind: string) => {
  const label = SECRET_KIND_LABELS[kind] ?? kind.replace(/_/g, " ");
  return label.charAt(0).toUpperCase() + label.slice(1);
};

// Location 0 is the summary: the title, impact, accounts or CVSS basis.
const locationList = (steps: number[]) => {
  const numbered = steps.filter((step) => step > 0);
  const parts = steps.includes(0) ? ["the summary"] : [];
  if (numbered.length > 0)
    parts.push(
      `${numbered.length === 1 ? "step" : "steps"} ${numbered.join(", ")}`,
    );
  return parts.length > 0 ? parts.join(" and ") : "the report";
};

const secretLabel = (secret: BountySecretView) =>
  `${kindLabel(secret.kind)} in ${locationList(secret.steps)}`;

/**
 * The placeholder that stands for a hit in the report. Values of one kind can
 * share the same steps, so the label alone does not say which one it is.
 */
const SecretPlaceholder = ({ secret }: { secret: BountySecretView }) => (
  <p className="font-mono text-xs break-all text-amber-600 dark:text-amber-400">
    {secret.placeholder}
  </p>
);

const KEEP_UNAVAILABLE = {
  finding_changed:
    "Keep is unavailable: the finding no longer holds this value. Compose the report again to keep it.",
  not_in_finding:
    "Keep is unavailable: this value is not in the finding, so the download cannot restore it. Add it to the finding and compose the report again to keep it.",
} as const;

/** Why Keep is off for a hit, beside its buttons. */
function KeepUnavailable({ secret }: { secret: BountySecretView }) {
  if (secret.keepAvailable || !secret.keepUnavailable) return null;
  return (
    <p className="text-xs text-muted-foreground">
      {KEEP_UNAVAILABLE[secret.keepUnavailable]}
    </p>
  );
}

const joinTitles = (titles: string[]) =>
  titles.length <= 1
    ? (titles[0] ?? "")
    : `${titles.slice(0, -1).join(", ")} and ${titles[titles.length - 1]}`;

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
  const settled = text.then(
    () => undefined,
    () => undefined,
  );
  try {
    if (
      typeof ClipboardItem !== "undefined" &&
      typeof navigator.clipboard?.write === "function"
    ) {
      const blob = text.then(
        (value) => new Blob([value], { type: "text/plain" }),
      );
      // A failed load is reported below, not left to the clipboard.
      blob.catch(() => {});
      await navigator.clipboard.write([
        new ClipboardItem({ "text/plain": blob }),
      ]);
    } else {
      await navigator.clipboard.writeText(await text);
    }
  } catch (error) {
    // The clipboard can refuse before the load ends: report the load's own
    // failure, such as a blocked export, when there is one.
    await settled;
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

// A Keep whose value left the finding is not honored: it counts as undecided.
const lostKeep = (secret: BountySecretView) =>
  secret.decision === "keep" && !secret.keepAvailable;

const needsDecision = (secret: BountySecretView) =>
  !secret.decision || lostKeep(secret);

function DecisionButtons({
  secret,
  pending,
  onDecide,
}: {
  secret: BountySecretView;
  pending: boolean;
  onDecide: (decision: "redact" | "keep") => void;
}) {
  const kept = secret.decision === "keep" && !lostKeep(secret);
  return (
    <div
      role="group"
      aria-label={`${secretLabel(secret)}, ${secret.placeholder}`}
      className="flex gap-2"
    >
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
        variant={kept ? "default" : "outline"}
        aria-pressed={kept}
        disabled={pending || !secret.keepAvailable}
        onClick={() => onDecide("keep")}
      >
        Keep
      </Button>
    </div>
  );
}

/** A hit still waiting for Redact or Keep, as the blocking band shows it. */
function PendingSecret({
  secret,
  pending,
  onDecide,
}: {
  secret: BountySecretView;
  pending: boolean;
  onDecide: (decision: "redact" | "keep") => void;
}) {
  return (
    <li className="space-y-2 py-2">
      <div>
        <p className="font-medium break-words">{secretLabel(secret)}</p>
        <SecretPlaceholder secret={secret} />
        <p className="text-muted-foreground">
          {lostKeep(secret)
            ? "Kept value changed: the finding no longer holds it, so it can only be redacted."
            : secret.keepAvailable
              ? "Choose Redact or Keep to enable Copy and Download."
              : "Choose Redact to enable Copy and Download."}
        </p>
      </div>
      <DecisionButtons secret={secret} pending={pending} onDecide={onDecide} />
      <KeepUnavailable secret={secret} />
    </li>
  );
}

/** A decided hit, listed under the secrets check so it can be changed. */
function DecidedSecret({
  secret,
  pending,
  onDecide,
}: {
  secret: BountySecretView;
  pending: boolean;
  onDecide: (decision: "redact" | "keep") => void;
}) {
  return (
    <li className="space-y-1.5 py-2">
      <p className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="min-w-0 break-words">{secretLabel(secret)}</span>
        <span className="text-xs text-muted-foreground">
          {secret.decision ? DECISION_LABELS[secret.decision] : null}
        </span>
      </p>
      <SecretPlaceholder secret={secret} />
      <DecisionButtons secret={secret} pending={pending} onDecide={onDecide} />
      <KeepUnavailable secret={secret} />
    </li>
  );
}

function CheckRow({
  check,
  children,
}: {
  check: BountyCheck;
  children?: React.ReactNode;
}) {
  return (
    <li data-status={check.status} className="flex gap-2.5 text-sm">
      <span className="mt-0.5 shrink-0">
        <CheckIcon check={check} />
      </span>
      <div className="min-w-0 flex-1">
        <p className="font-medium">{checkTitle(check)}</p>
        <p className="text-xs break-words text-muted-foreground">
          {check.message}
        </p>
        {children}
      </div>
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
  const [showPassing, setShowPassing] = useState(false);
  const sorted = [...report.checks].sort(
    (a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status],
  );
  const blocking = sorted.filter((check) => check.status === "block");
  const warnings = sorted.filter((check) => check.status === "warn");
  const passing = sorted.filter((check) => check.status === "pass");
  const lowConfidence = report.secrets.filter(
    (secret) => secret.confidence === "low",
  );
  const undecided = lowConfidence.filter(needsDecision);
  const decided = lowConfidence.filter((secret) => !needsDecision(secret));
  const pending = pendingSecret !== null;
  const decide = (secret: BountySecretView) => (decision: "redact" | "keep") =>
    onDecide(secret.id, decision);
  const decidedList =
    decided.length > 0 ? (
      <ul className="mt-1 divide-y divide-border">
        {decided.map((secret) => (
          <DecidedSecret
            key={secret.id}
            secret={secret}
            pending={pending}
            onDecide={decide(secret)}
          />
        ))}
      </ul>
    ) : null;
  const row = (check: BountyCheck) => (
    <CheckRow key={check.id} check={check}>
      {check.id === "secrets" ? decidedList : null}
    </CheckRow>
  );

  return (
    <section
      aria-labelledby="bounty-checks-title"
      className="overflow-hidden rounded-xl border border-border"
    >
      <div className="px-4 pt-4 pb-3">
        <h2 id="bounty-checks-title" className="text-sm font-semibold">
          Before you submit
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {passing.length} of {report.checks.length} checks pass
        </p>
      </div>
      {blocking.length > 0 ? (
        <ul className="border-y border-amber-500/30 bg-amber-500/10">
          {blocking.map((check) => (
            <li
              key={check.id}
              data-status="block"
              className="flex gap-2.5 px-4 py-3 text-sm"
            >
              <TriangleAlert
                className="mt-0.5 size-4 shrink-0 text-amber-500"
                aria-hidden="true"
              />
              <div className="min-w-0 flex-1">
                <p className="font-medium">{checkTitle(check)}</p>
                <p className="break-words text-muted-foreground">
                  {check.message}
                </p>
                {check.id === "secrets" && undecided.length > 0 ? (
                  <ul className="mt-1 divide-y divide-amber-500/30">
                    {undecided.map((secret) => (
                      <PendingSecret
                        key={secret.id}
                        secret={secret}
                        pending={pending}
                        onDecide={decide(secret)}
                      />
                    ))}
                  </ul>
                ) : null}
                {check.id === "secrets" ? decidedList : null}
              </div>
            </li>
          ))}
        </ul>
      ) : null}
      {warnings.length > 0 ? (
        <ul className="space-y-3 px-4 py-3">{warnings.map(row)}</ul>
      ) : null}
      {passing.length > 0 ? (
        <div className="border-t border-border px-4 py-3">
          <div className="flex items-center gap-2.5 text-sm lg:hidden">
            {showPassing ? null : (
              <>
                <Check
                  className="size-4 shrink-0 text-emerald-600 dark:text-[#51DA4C]"
                  aria-hidden="true"
                />
                <span
                  data-testid="bounty-passing-summary"
                  className="min-w-0 flex-1 font-medium"
                >
                  {joinTitles(passing.map(checkTitle))}
                </span>
              </>
            )}
            <button
              type="button"
              aria-expanded={showPassing}
              className="ml-auto text-xs text-muted-foreground hover:text-foreground"
              onClick={() => setShowPassing((shown) => !shown)}
            >
              {showPassing ? "Hide" : "Show"}
            </button>
          </div>
          <ul
            className={cn(
              "space-y-3",
              showPassing ? "mt-3 lg:mt-0" : "hidden lg:block",
            )}
          >
            {passing.map(row)}
          </ul>
        </div>
      ) : null}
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
  const { user } = useAuth();
  const { mutate: mutateCache } = useSWRConfig();
  const [pinned, setPinned] = useState(requestedVersion);
  const [pendingSecret, setPendingSecret] = useState<string | null>(null);
  const [busy, setBusy] = useState<"copy" | "download" | null>(null);
  // An export of a refuted finding, waiting for the user's confirmation.
  const [confirming, setConfirming] = useState<{
    action: "copy" | "download";
    version: number;
  } | null>(null);
  // A new ?version= for the same finding pins that version again and clears
  // any pending export confirmation from the previous version.
  const [requested, setRequested] = useState(requestedVersion);
  if (requested !== requestedVersion) {
    setRequested(requestedVersion);
    setPinned(requestedVersion);
    setConfirming(null);
  }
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

  // While a pinned version's own read is pending (a newer compose made it
  // no longer the latest), keep showing the report already on screen.
  const onScreen = useRef<{
    findingId: string;
    report: BountyReportView | null;
  } | null>(null);
  const loaded = shown.data?.enabled === true ? shown.data.report : null;
  const kept = onScreen.current;
  const report =
    loaded ??
    (shown.data === undefined &&
    kept?.findingId === findingId &&
    kept.report?.version === pinned
      ? kept.report
      : null);
  const displayedVersionRef = useRef<number | undefined>(
    report?.version ?? pinned,
  );
  useEffect(() => {
    onScreen.current = { findingId, report };
    displayedVersionRef.current = report?.version ?? pinned;
  });
  const activeConfirming =
    confirming && report && confirming.version === report.version
      ? confirming
      : null;
  const viewLatest = async () => {
    setConfirming(null);
    const fresh = await latest.mutate();
    setPinned(fresh?.enabled ? fresh.report?.version : undefined);
  };
  // A view is stored under its own version, and as the latest only while
  // the latest is still that version: a newer compose that arrived during
  // a request is never overwritten by an older version.
  const store = (view: BountyReportView) => {
    const state = { enabled: true as const, report: view };
    if (user)
      void mutateCache(
        bountyReportKey(user.id, findingId, view.version),
        state,
        { revalidate: false },
      );
    void latest.mutate(
      (current) =>
        current?.enabled && current.report?.version === view.version
          ? state
          : current,
      { revalidate: false },
    );
  };
  // Read a version again from the server, wherever it is cached.
  const refresh = (version: number) => {
    if (user) void mutateCache(bountyReportKey(user.id, findingId, version));
    void latest.mutate();
  };

  // A refusal that carries the server's checks shows them at once, then the
  // version is read again so every control, Keep included, matches it.
  const refused = (error: unknown, version: number) => {
    if (error instanceof BountyReportRequestError) {
      if (error.code === "not_found") {
        toast.error("This version was replaced. Showing the latest one.");
        void viewLatest();
        return;
      }
      if (error.checks && report?.version === version)
        store({ ...report, checks: error.checks, canExport: false });
      if (error.checks || error.code === "conflict") refresh(version);
    }
    toast.error(errorMessage(error));
  };

  const decide = async (secretId: string, decision: "redact" | "keep") => {
    if (!report) return;
    const { version } = report;
    setPendingSecret(secretId);
    try {
      store(
        await decideBountySecret({ findingId, version, secretId, decision }),
      );
    } catch (error) {
      refused(error, version);
    } finally {
      setPendingSecret(null);
    }
  };

  // The server refuses a refuted finding this page did not know about.
  const askRefuted = (
    error: unknown,
    action: "copy" | "download",
    version: number,
  ) => {
    if (
      !(error instanceof BountyReportRequestError) ||
      error.code !== "refuted"
    )
      return false;
    if (displayedVersionRef.current !== version) return true;
    refresh(version);
    setConfirming({ action, version });
    return true;
  };

  const copy = async (confirmRefuted = false, targetVersion?: number) => {
    const version = targetVersion ?? report?.version;
    if (version === undefined) return;
    setBusy("copy");
    try {
      await copyText(() =>
        loadBountyReportMarkdown(findingId, version, confirmRefuted),
      );
      toast.success("Report copied as Markdown.");
    } catch (error) {
      if (askRefuted(error, "copy", version)) return;
      if (error instanceof BountyReportRequestError) refused(error, version);
      else toast.error("Could not copy the report.");
    } finally {
      setBusy(null);
    }
  };

  const download = async (confirmRefuted = false, targetVersion?: number) => {
    const version = targetVersion ?? report?.version;
    if (version === undefined) return;
    setBusy("download");
    try {
      await downloadFile({
        filename: `bug-bounty-report-v${version}.md`,
        content: () =>
          loadBountyReportMarkdown(findingId, version, confirmRefuted),
        mimeType: "text/markdown",
      });
    } catch (error) {
      if (askRefuted(error, "download", version)) return;
      refused(error, version);
    } finally {
      setBusy(null);
    }
  };

  const exportReport = (action: "copy" | "download") => {
    if (!report) return;
    if (report.independentCheck?.refuted)
      setConfirming({ action, version: report.version });
    else
      void (action === "copy"
        ? copy(false, report.version)
        : download(false, report.version));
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
  if (shown.error && !shown.data && !report) {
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
  } else if (!shown.data && !report) {
    body = <Notice title="Loading report…" />;
  } else if (shown.data?.enabled === false) {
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
        <div className="mx-auto flex w-full max-w-[1180px] flex-col gap-6 p-4 lg:flex-row-reverse lg:items-start lg:gap-8 lg:py-8">
          <aside className="lg:sticky lg:top-6 lg:w-[340px] lg:shrink-0">
            <ChecksPanel
              report={report}
              pendingSecret={pendingSecret}
              onDecide={(secretId, decision) => void decide(secretId, decision)}
            />
          </aside>
          <article
            aria-label={`Bug bounty report, version ${report.version}`}
            className={cn(
              "min-w-0 flex-1",
              !report.sections && "rounded-xl border border-border p-4 lg:p-6",
            )}
          >
            {report.sections ? (
              <BountyReportBody sections={report.sections} />
            ) : (
              <MemoizedMarkdown content={report.markdown ?? ""} />
            )}
            {report.independentCheck?.markdown ? (
              <section
                aria-labelledby="bounty-independent-check"
                className="mt-8 border-t border-border pt-6"
              >
                <h2
                  id="bounty-independent-check"
                  className="mb-3 text-lg font-semibold"
                >
                  Independent check
                </h2>
                <MemoizedMarkdown content={report.independentCheck.markdown} />
              </section>
            ) : null}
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
        </h1>
        {report ? (
          <div className="flex w-full gap-2 sm:w-auto">
            <Button
              variant="outline"
              size="sm"
              className="min-h-11 flex-1 sm:min-h-8 sm:flex-none"
              disabled={!canExport}
              onClick={() => exportReport("copy")}
            >
              {busy === "copy" ? "Copying…" : "Copy Markdown"}
            </Button>
            <Button
              size="sm"
              className="min-h-11 flex-1 sm:min-h-8 sm:flex-none"
              disabled={!canExport}
              onClick={() => exportReport("download")}
            >
              {busy === "download" ? "Downloading…" : "Download .md"}
            </Button>
          </div>
        ) : null}
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">{body}</div>
      <RefutedExportDialog
        open={activeConfirming !== null}
        action={activeConfirming?.action === "copy" ? "Copy" : "Download"}
        onCancel={() => setConfirming(null)}
        onConfirm={() => {
          const pending = activeConfirming;
          setConfirming(null);
          if (!pending) return;
          void (pending.action === "copy"
            ? copy(true, pending.version)
            : download(true, pending.version));
        }}
      />
    </div>
  );
}
