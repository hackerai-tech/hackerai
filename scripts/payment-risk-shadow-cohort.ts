import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import type Stripe from "stripe";
import {
  adjacentChicagoDays,
  chicagoDay,
  chicagoDayStartMs,
  isAutoReloadShadowCandidate,
  isChicagoDayKey,
} from "../lib/billing/payment-risk-shadow-rule";
import type {
  observeAutoReloadPayment,
  PaymentRiskShadowIntakeStatus,
} from "../lib/billing/payment-risk-shadow-intake";

const MAX_ENTRIES = 25;

const USAGE = `Usage: pnpm exec tsx scripts/payment-risk-shadow-cohort.ts \\
  --expect-convex-url <url> --cohort <file.json> --cutoff <ISO time with offset>
  [--execute]

Runs the shadow payment-risk rule over an explicitly selected historical
cohort. The file holds 1-${MAX_ENTRIES} entries of {"stripeCustomerId", "chicagoDay"}
(YYYY-MM-DD, America/Chicago). Each day's paid invoices are verified against
Stripe and WorkOS exactly as the live webhook does; only invoices paid before
--cutoff count, and each review reads messages only up to its own trigger
payment. Without --execute nothing is written or queued.
Environment: VERCEL_ENV (production for live Stripe, preview or development for test),
NEXT_PUBLIC_CONVEX_URL, CONVEX_SERVICE_ROLE_KEY, STRIPE_SECRET_KEY,
WORKOS_API_KEY, and TRIGGER_SECRET_KEY with --execute.`;

/** A day never legitimately holds more auto-reload invoices than this. */
const MAX_DAY_INVOICES = 200;
const DAY_MS = 24 * 60 * 60 * 1000;
/** Reconciliation can pay an auto-reload invoice after the day it was created. */
const CREATED_LOOKBACK_MS = 2 * DAY_MS;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const ISO_WITH_OFFSET =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const CUSTOMER = /^cus_[A-Za-z0-9]{1,64}$/;

type Failure =
  "usage" | "environment_mismatch" | "invalid_cohort" | "cohort_unavailable";

class CliError extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

type CohortEntry = { stripeCustomerId: string; chicagoDay: string };

type DayInvoice = Pick<
  Stripe.Invoice,
  "id" | "metadata" | "currency" | "amount_paid" | "status_transitions"
>;

export type CohortDependencies = {
  /** Paid invoices of one customer created in [fromMs, toMs). */
  listInvoices: (
    customerId: string,
    fromMs: number,
    toMs: number,
  ) => Promise<DayInvoice[]>;
  observe: typeof observeAutoReloadPayment;
};

async function defaultDependencies(): Promise<CohortDependencies> {
  const [{ stripe }, intake] = await Promise.all([
    import("../app/api/stripe"),
    import("../lib/billing/payment-risk-shadow-intake"),
  ]);
  return {
    listInvoices: (customerId, fromMs, toMs) =>
      stripe.invoices
        .list({
          customer: customerId,
          status: "paid",
          created: {
            gte: Math.floor(fromMs / 1000),
            lt: Math.ceil(toMs / 1000),
          },
          limit: 100,
        })
        .autoPagingToArray({ limit: MAX_DAY_INVOICES }),
    observe: intake.observeAutoReloadPayment,
  };
}

function parseCohort(raw: string, cutoff: number): CohortEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new CliError("invalid_cohort");
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    parsed.length > MAX_ENTRIES
  )
    throw new CliError("invalid_cohort");
  const seen = new Set<string>();
  return parsed.map((entry) => {
    const { stripeCustomerId, chicagoDay: day } = (entry ?? {}) as Record<
      string,
      unknown
    >;
    if (
      typeof stripeCustomerId !== "string" ||
      !CUSTOMER.test(stripeCustomerId) ||
      typeof day !== "string" ||
      !isChicagoDayKey(day) ||
      chicagoDayStartMs(day) >= cutoff ||
      seen.has(`${stripeCustomerId}:${day}`)
    )
      throw new CliError("invalid_cohort");
    seen.add(`${stripeCustomerId}:${day}`);
    return { stripeCustomerId, chicagoDay: day };
  });
}

/** The next day's local midnight ends this one (23 or 25 hours on DST days). */
const chicagoDayEndMs = (day: string) =>
  chicagoDayStartMs(adjacentChicagoDays(day)[1]);

export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
  io: { stdout: (line: string) => void; stderr: (line: string) => void },
  loadDependencies: () => Promise<CohortDependencies> = defaultDependencies,
  now: () => number = Date.now,
): Promise<number> {
  try {
    let values;
    try {
      ({ values } = parseArgs({
        args: argv,
        options: {
          "expect-convex-url": { type: "string" },
          cohort: { type: "string" },
          cutoff: { type: "string" },
          execute: { type: "boolean" },
        },
      }));
    } catch {
      throw new CliError("usage");
    }
    const expected = values["expect-convex-url"];
    const cutoffText = values.cutoff;
    if (!expected || !values.cohort || !cutoffText) throw new CliError("usage");
    const execute = values.execute === true;
    // Identity checks precede any network call.
    if (
      env.NEXT_PUBLIC_CONVEX_URL !== expected ||
      !env.CONVEX_SERVICE_ROLE_KEY ||
      !env.STRIPE_SECRET_KEY ||
      !env.WORKOS_API_KEY ||
      (execute && !env.TRIGGER_SECRET_KEY)
    )
      throw new CliError("environment_mismatch");
    const cutoff = ISO_WITH_OFFSET.test(cutoffText)
      ? Date.parse(cutoffText)
      : NaN;
    if (!Number.isFinite(cutoff) || cutoff > now() + CLOCK_SKEW_MS)
      throw new CliError("usage");
    let raw: string;
    try {
      raw = await readFile(values.cohort, "utf8");
    } catch {
      throw new CliError("invalid_cohort");
    }
    const entries = parseCohort(raw, cutoff);

    const deps = await loadDependencies();
    const results = [];
    for (const [index, entry] of entries.entries()) {
      const start = chicagoDayStartMs(entry.chicagoDay);
      const end = Math.min(chicagoDayEndMs(entry.chicagoDay), cutoff);
      let invoices: DayInvoice[];
      try {
        invoices = await deps.listInvoices(
          entry.stripeCustomerId,
          start - CREATED_LOOKBACK_MS,
          end,
        );
      } catch {
        throw new CliError("cohort_unavailable");
      }
      if (invoices.length >= MAX_DAY_INVOICES)
        throw new CliError("cohort_unavailable");
      // Payment order, so a review is due exactly at the fifth payment.
      const candidates = invoices
        .filter((invoice) => {
          const paidAt = (invoice.status_transitions?.paid_at ?? 0) * 1000;
          return (
            !!invoice.id &&
            isAutoReloadShadowCandidate(invoice) &&
            paidAt > 0 &&
            paidAt < cutoff &&
            chicagoDay(paidAt) === entry.chicagoDay
          );
        })
        .sort(
          (a, b) =>
            (a.status_transitions?.paid_at ?? 0) -
            (b.status_transitions?.paid_at ?? 0),
        );
      const statuses: Partial<Record<PaymentRiskShadowIntakeStatus, number>> =
        {};
      for (const invoice of candidates) {
        let status: PaymentRiskShadowIntakeStatus | "failed";
        try {
          status = await deps.observe({
            invoiceId: invoice.id!,
            source: "cohort",
            cutoff,
            execute,
          });
        } catch {
          status = "failed";
        }
        statuses[status as PaymentRiskShadowIntakeStatus] =
          (statuses[status as PaymentRiskShadowIntakeStatus] ?? 0) + 1;
      }
      // Entry positions and closed statuses only; never identifiers.
      results.push({
        entry: index,
        invoicesListed: invoices.length,
        candidates: candidates.length,
        statuses,
      });
    }
    io.stdout(
      JSON.stringify(
        {
          mode: execute ? "execute" : "dry_run",
          cutoff: new Date(cutoff).toISOString(),
          results,
        },
        null,
        2,
      ),
    );
    return 0;
  } catch (error) {
    const code = error instanceof CliError ? error.code : "cohort_unavailable";
    // Closed codes only: SDK errors can carry request details.
    io.stderr(JSON.stringify({ error: code }));
    if (code === "usage") io.stderr(USAGE);
    return 1;
  }
}

if (require.main === module) {
  main(process.argv.slice(2), process.env, {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
  }).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.exitCode = 1;
    },
  );
}
