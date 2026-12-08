"use client";

import { useId, useState } from "react";
import { TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import type {
  BountyBasisRow,
  BountyReportSections,
  BountyScore,
  BountySectionStep,
} from "@/lib/findings/bounty-report";

const REDACTION_PLACEHOLDER = /(<REDACTED_[A-Z0-9_]+>)/;
// The shape the Agent is told to write credentials in, such as <USER_A_SESSION>.
const ANY_PLACEHOLDER = /(<[A-Z][A-Z0-9_]{0,63}>)/;

/**
 * Text with each placeholder marked, so a reader sees what was removed or
 * stands in for a value. Code blocks mark only redaction placeholders: a
 * response body can hold upper-case HTML tags.
 */
function Redactable({
  text,
  agentPlaceholders = false,
}: {
  text: string;
  agentPlaceholders?: boolean;
}) {
  return text
    .split(agentPlaceholders ? ANY_PLACEHOLDER : REDACTION_PLACEHOLDER)
    .map((part, index) => {
      if (index % 2 === 0) return part;
      const label = part.startsWith("<REDACTED_")
        ? "Redaction placeholder"
        : "Placeholder";
      return (
        <mark
          key={index}
          title={label}
          className="rounded-sm bg-transparent text-amber-600 dark:text-amber-400"
        >
          {part}
        </mark>
      );
    });
}

// Must match the Markdown's CODE_SPAN in lib/findings/bounty-report.ts.
const CODE_SPAN = /(?<!`)`([^`]+)`(?!`)/;

/**
 * Free text with each well-formed single-backtick span shown as inline code
 * and every placeholder marked. A lone or doubled backtick stays literal.
 */
function Prose({ text }: { text: string }) {
  return text.split(CODE_SPAN).map((part, index) =>
    index % 2 === 0 ? (
      <Redactable key={index} text={part} agentPlaceholders />
    ) : (
      <code
        key={index}
        className="rounded bg-muted px-1 py-px font-mono text-[0.9em] break-words"
      >
        <Redactable text={part} agentPlaceholders />
      </code>
    ),
  );
}

// Tokens stay whole: a long line scrolls sideways instead of wrapping.
const Code = ({ text }: { text: string }) => (
  <pre className="overflow-x-auto px-3.5 py-3 font-mono text-xs leading-5 whitespace-pre">
    <Redactable text={text} />
  </pre>
);

const Score = ({ score }: { score: BountyScore }) => (
  <div className="space-y-0.5">
    <p>
      <span className="font-semibold">{score.score.toFixed(1)}</span>{" "}
      {score.severity}
    </p>
    <p className="font-mono text-xs break-all text-muted-foreground">
      {score.vector}
    </p>
  </div>
);

const stepsLabel = (steps: number[]) =>
  `${steps.length === 1 ? "Step" : "Steps"} ${steps.join(", ")}`;

function BasisTable({ rows }: { rows: BountyBasisRow[] }) {
  return (
    <table className="w-full text-xs">
      <thead>
        <tr className="border-b border-border text-left text-[11px] tracking-wide text-muted-foreground uppercase">
          <th className="py-1.5 pr-3 font-medium">Metric</th>
          <th className="py-1.5 pr-3 font-medium">Value</th>
          <th className="py-1.5 pr-3 font-medium">Basis</th>
          <th className="py-1.5 font-medium">Step or reason</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row) => (
          <tr key={row.metric}>
            <td className="py-1 pr-3 font-mono font-medium">{row.metric}</td>
            <td className="py-1 pr-3">{row.value}</td>
            <td
              className={cn(
                "py-1 pr-3",
                row.kind !== "evidence" && "text-amber-600 dark:text-amber-400",
              )}
            >
              {row.kind === "evidence"
                ? "Evidence"
                : row.kind === "assumption"
                  ? "Assumption"
                  : "Not stated"}
            </td>
            <td className="py-1 text-muted-foreground">
              {row.kind === "evidence" && row.steps.length > 0 ? (
                stepsLabel(row.steps)
              ) : (
                <Prose text={row.note ?? ""} />
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Row({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid gap-1 px-4 py-3 text-sm sm:grid-cols-[108px_1fr] sm:gap-4">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0">{children}</dd>
    </div>
  );
}

async function copy(text: string, what: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(`${what} copied.`);
  } catch {
    toast.error(`Could not copy the ${what.toLowerCase()}.`);
  }
}

function RequestBlock({
  request,
}: {
  request: NonNullable<BountySectionStep["request"]>;
}) {
  const [tab, setTab] = useState<"raw" | "curl">("raw");
  const id = useId();
  const tabClass = (active: boolean) =>
    cn(
      "rounded px-2 py-0.5 text-xs font-medium",
      active
        ? "bg-muted text-foreground"
        : "text-muted-foreground hover:text-foreground",
    );
  return (
    <div className="rounded-lg border border-border">
      <div className="flex items-center gap-1 border-b border-border px-2 py-1.5">
        <div role="tablist" aria-label="Request format" className="flex gap-1">
          <button
            type="button"
            role="tab"
            id={`${id}-raw`}
            aria-selected={tab === "raw"}
            aria-controls={`${id}-panel`}
            className={tabClass(tab === "raw")}
            onClick={() => setTab("raw")}
          >
            Raw HTTP
          </button>
          <button
            type="button"
            role="tab"
            id={`${id}-curl`}
            aria-selected={tab === "curl"}
            aria-controls={`${id}-panel`}
            className={tabClass(tab === "curl")}
            onClick={() => setTab("curl")}
          >
            curl
          </button>
        </div>
        <button
          type="button"
          className="ml-auto rounded px-2 py-0.5 text-xs text-muted-foreground hover:text-foreground"
          onClick={() =>
            void (tab === "raw"
              ? copy(request.raw, "Request")
              : copy(request.curl, "curl command"))
          }
        >
          {tab === "raw" ? "Copy for Burp" : "Copy curl"}
        </button>
      </div>
      <div role="tabpanel" id={`${id}-panel`} aria-labelledby={`${id}-${tab}`}>
        <Code text={tab === "raw" ? request.raw : request.curl} />
      </div>
    </div>
  );
}

const KIND_CHIPS: Partial<Record<BountySectionStep["kind"], string>> = {
  setup: "Setup",
  verify: "Verify",
  control: "Control",
};

const chip =
  "shrink-0 rounded border px-1.5 py-px text-[11px] leading-4 font-medium tracking-wide uppercase";

function Step({ step }: { step: BountySectionStep }) {
  const kind = KIND_CHIPS[step.kind];
  return (
    <li className="space-y-2.5">
      <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start sm:gap-3">
        <span
          className="flex size-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold"
          aria-hidden="true"
        >
          {step.number}
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5 sm:flex-row sm:flex-wrap sm:items-start sm:gap-x-2 sm:gap-y-1 sm:pt-0.5">
          {kind ? (
            <span
              className={cn(
                chip,
                "self-start border-border text-muted-foreground",
              )}
            >
              {kind}
            </span>
          ) : null}
          <p className="min-w-0 text-sm break-words sm:flex-1">
            <span className="sr-only">Step {step.number}: </span>
            {step.actor ? `As ${step.actor}: ` : null}
            <Prose text={step.action} />
          </p>
          {step.request ? (
            step.provenance === "captured" ? (
              <span
                className={cn(
                  chip,
                  "self-start border-border text-muted-foreground",
                )}
              >
                Capture file saved
              </span>
            ) : (
              <span
                className={cn(
                  chip,
                  "self-start border-amber-500/50 text-amber-600 dark:text-amber-400",
                )}
              >
                Reconstructed
              </span>
            )
          ) : null}
        </div>
      </div>
      <div className="space-y-2.5 sm:pl-9">
        {step.request && step.provenance === "reconstructed" ? (
          <p className="flex items-start gap-2 rounded-lg bg-amber-500/10 px-3 py-2 text-sm">
            <TriangleAlert
              className="mt-0.5 size-4 shrink-0 text-amber-500"
              aria-hidden="true"
            />
            Reconstructed from the finding&apos;s evidence, not captured: check
            it before submitting.
          </p>
        ) : null}
        {step.request ? <RequestBlock request={step.request} /> : null}
        {step.response ? (
          <div className="rounded-lg border border-border">
            <p className="border-b border-border px-3.5 py-1.5 text-xs font-semibold">
              Response
            </p>
            <Code text={step.response} />
          </div>
        ) : null}
      </div>
    </li>
  );
}

/** The redacted report laid out as the mockup's preview. */
export function BountyReportBody({
  sections,
}: {
  sections: BountyReportSections;
}) {
  const half = Math.ceil(sections.basis.length / 2);
  return (
    <div className="space-y-8">
      <header className="space-y-2">
        <p className="text-xs tracking-wider text-muted-foreground uppercase">
          Report preview
        </p>
        <h2 className="text-2xl font-semibold tracking-tight break-words">
          <Prose text={sections.title} />
        </h2>
      </header>

      <dl className="divide-y divide-border rounded-xl border border-border">
        <Row label="Asset">
          <span className="flex flex-wrap items-center gap-2">
            <span className="font-mono break-all">
              <Redactable text={sections.asset} agentPlaceholders />
            </span>
            <span className="rounded border border-border px-1.5 text-xs text-muted-foreground">
              Scope not checked
            </span>
          </span>
        </Row>
        {sections.cwe ? (
          <Row label="Weakness">
            CWE-{sections.cwe.id} · {sections.cwe.name}
          </Row>
        ) : null}
        {sections.cve ? <Row label="CVE">{sections.cve}</Row> : null}
        {sections.cvss31 ? (
          <Row label="CVSS 3.1">
            <Score score={sections.cvss31} />
          </Row>
        ) : null}
        <div>
          <Row label="CVSS 4.0">
            <Score score={sections.cvss40} />
          </Row>
          <div className="space-y-2 px-4 pb-3">
            <p className="text-sm text-muted-foreground">
              CVSS 4.0 basis per metric
            </p>
            <div className="grid gap-x-6 gap-y-2 overflow-x-auto lg:grid-cols-2">
              <BasisTable rows={sections.basis.slice(0, half)} />
              <BasisTable rows={sections.basis.slice(half)} />
            </div>
            <p className="text-xs text-muted-foreground">
              An impact metric rated High must cite a step.
            </p>
          </div>
        </div>
        <Row label="Impact">
          <Prose text={sections.impact} />
        </Row>
      </dl>

      {sections.accounts.length > 0 ? (
        <section className="space-y-3">
          <h3 className="text-base font-semibold">Test accounts</h3>
          <ul className="grid gap-2.5 sm:grid-cols-2">
            {sections.accounts.map((account, index) => (
              <li
                key={index}
                className="rounded-lg border border-border px-3.5 py-2.5"
              >
                <p className="text-sm font-medium">
                  {account.name}{" "}
                  <span className="font-normal text-muted-foreground">
                    · {account.role}
                  </span>
                </p>
                <p className="font-mono text-xs break-all text-muted-foreground">
                  {account.session ? (
                    <Redactable text={account.session} agentPlaceholders />
                  ) : (
                    "Session not recorded"
                  )}
                </p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <section className="space-y-4">
        <h3 className="text-base font-semibold">Steps to reproduce</h3>
        <ol aria-label="Steps to reproduce" className="space-y-6">
          {sections.steps.map((step) => (
            <Step key={step.number} step={step} />
          ))}
        </ol>
      </section>
    </div>
  );
}
