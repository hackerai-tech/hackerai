import { afterAll, beforeAll, describe, expect, it, jest } from "@jest/globals";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main, type CohortDependencies } from "../payment-risk-shadow-cohort";

// Synthetic identifiers only.
const URL = "https://fixture.convex.cloud";
const env = {
  NEXT_PUBLIC_CONVEX_URL: URL,
  CONVEX_SERVICE_ROLE_KEY: "synthetic-service-key",
  STRIPE_SECRET_KEY: "synthetic-stripe-key",
  WORKOS_API_KEY: "synthetic-workos-key",
};
const NOW = Date.parse("2026-04-01T00:00:00Z");
// 2026-03-08 is the spring-forward day: 23 hours from 06:00Z to 05:00Z.
const DAY = "2026-03-08";
const DAY_START = Date.parse("2026-03-08T06:00:00Z");
const DAY_END = Date.parse("2026-03-09T05:00:00Z");
const CUTOFF = "2026-03-08T20:00:00-05:00";

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "payment-risk-cohort-"));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function cohortFile(entries: unknown) {
  const path = join(dir, `${Math.random().toString(36).slice(2)}.json`);
  await writeFile(path, JSON.stringify(entries));
  return path;
}

const invoice = (id: string, paidAtMs: number, amount = 1_000) =>
  ({
    id,
    currency: "usd",
    amount_paid: amount,
    metadata: { type: "extra_usage_auto_reload" },
    status_transitions: { paid_at: paidAtMs / 1000 },
  }) as unknown as Awaited<
    ReturnType<CohortDependencies["listInvoices"]>
  >[number];

async function cli(argv: string[], environment: Record<string, string> = env) {
  const out: string[] = [];
  const err: string[] = [];
  const deps = {
    listInvoices: jest.fn<CohortDependencies["listInvoices"]>(async () => [
      invoice("in_late", DAY_START + 3 * 60 * 60 * 1000),
      invoice("in_early", DAY_START + 60 * 60 * 1000),
      invoice("in_too_large", DAY_START + 2 * 60 * 60 * 1000, 2_000),
      invoice("in_previous_day", DAY_START - 1_000),
      invoice("in_after_cutoff", Date.parse(CUTOFF) + 1_000),
    ]),
    observe: jest.fn<CohortDependencies["observe"]>(async () => "qualified"),
  };
  const load = jest.fn(async () => deps);
  const code = await main(
    argv,
    environment,
    { stdout: (line) => out.push(line), stderr: (line) => err.push(line) },
    load,
    () => NOW,
  );
  return { code, out, err, deps, load };
}

const args = async (
  entries: unknown = [{ stripeCustomerId: "cus_cohort1", chicagoDay: DAY }],
) => [
  "--expect-convex-url",
  URL,
  "--cohort",
  await cohortFile(entries),
  "--cutoff",
  CUTOFF,
];

describe("payment risk shadow cohort CLI", () => {
  it("dry-runs the local day's invoices before the cutoff in paid order", async () => {
    const { code, out, deps } = await cli(await args());

    expect(code).toBe(0);
    expect(deps.listInvoices).toHaveBeenCalledWith(
      "cus_cohort1",
      DAY_START - 2 * 24 * 60 * 60 * 1000,
      Math.min(DAY_END, Date.parse(CUTOFF)),
    );
    expect(deps.observe.mock.calls.map(([call]) => call)).toEqual([
      {
        invoiceId: "in_early",
        source: "cohort",
        cutoff: Date.parse(CUTOFF),
        execute: false,
      },
      {
        invoiceId: "in_late",
        source: "cohort",
        cutoff: Date.parse(CUTOFF),
        execute: false,
      },
    ]);
    const report = JSON.parse(out.join("\n"));
    expect(report).toMatchObject({
      mode: "dry_run",
      results: [{ entry: 0, candidates: 2, statuses: { qualified: 2 } }],
    });
    expect(out.join("\n")).not.toContain("cus_cohort1");
  });

  it("writes only with --execute and a Trigger key", async () => {
    const withoutKey = await cli([...(await args()), "--execute"]);
    expect(withoutKey.code).toBe(1);
    expect(withoutKey.load).not.toHaveBeenCalled();

    const executed = await cli([...(await args()), "--execute"], {
      ...env,
      TRIGGER_SECRET_KEY: "synthetic-trigger-key",
    });
    expect(executed.code).toBe(0);
    expect(executed.deps.observe).toHaveBeenCalledWith(
      expect.objectContaining({ execute: true }),
    );
  });

  it("refuses another deployment before any lookup", async () => {
    const { code, err, load } = await cli(await args(), {
      ...env,
      NEXT_PUBLIC_CONVEX_URL: "https://other.convex.cloud",
    });
    expect(code).toBe(1);
    expect(err[0]).toBe(JSON.stringify({ error: "environment_mismatch" }));
    expect(load).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a day starting after the cutoff",
      [{ stripeCustomerId: "cus_cohort1", chicagoDay: "2026-03-09" }],
    ],
    [
      "a duplicate entry",
      [
        { stripeCustomerId: "cus_cohort1", chicagoDay: DAY },
        { stripeCustomerId: "cus_cohort1", chicagoDay: DAY },
      ],
    ],
    [
      "more than 25 entries",
      Array.from({ length: 26 }, (_, n) => ({
        stripeCustomerId: `cus_cohort${n}`,
        chicagoDay: DAY,
      })),
    ],
    ["a malformed customer", [{ stripeCustomerId: "org_x", chicagoDay: DAY }]],
  ])("rejects %s", async (_name, entries) => {
    const { code, err, load } = await cli(await args(entries));
    expect(code).toBe(1);
    expect(err[0]).toBe(JSON.stringify({ error: "invalid_cohort" }));
    expect(load).not.toHaveBeenCalled();
  });

  it("rejects a cutoff in the future", async () => {
    const argv = await args();
    argv[argv.indexOf("--cutoff") + 1] = "2026-05-01T00:00:00Z";
    const { code, load } = await cli(argv);
    expect(code).toBe(1);
    expect(load).not.toHaveBeenCalled();
  });
});
