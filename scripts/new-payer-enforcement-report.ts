import { parseArgs } from "node:util";
import { api } from "../convex/_generated/api";
import { createServiceConvexClient } from "../lib/db/service-client";

const USAGE = `Usage: pnpm exec tsx scripts/new-payer-enforcement-report.ts \\
  --expect-convex-url <url> --from <ISO time with offset> --to <ISO time with offset>
  [--include-reviews]

Reads automatic new-payer decisions reserved in [from, to), at most 26 hours.
--include-reviews also reads every scheduled review receipt in the window
and the other support bans made in it.
Environment: NEXT_PUBLIC_CONVEX_URL, CONVEX_NEW_PAYER_REPORT_KEY.`;

const MAX_WINDOW_MS = 26 * 60 * 60 * 1000;
// An explicit offset or Z, so the window never depends on the host time zone.
const ISO_WITH_OFFSET =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

type Failure =
  "usage" | "environment_mismatch" | "invalid_window" | "report_unavailable";

class CliError extends Error {
  constructor(readonly code: Failure) {
    super(code);
  }
}

type ReportClient = {
  query: (
    reference: typeof api.newPayerEnforcementReport.daily,
    args: {
      serviceKey: string;
      from: number;
      to: number;
      includeReviews?: boolean;
    },
  ) => Promise<unknown>;
};

const parseTime = (value: string | undefined) => {
  if (!value || !ISO_WITH_OFFSET.test(value)) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : undefined;
};

export async function main(
  argv: string[],
  env: Record<string, string | undefined>,
  io: { stdout: (line: string) => void; stderr: (line: string) => void },
  createClient: (url: string) => ReportClient = createServiceConvexClient,
): Promise<number> {
  try {
    let values;
    try {
      ({ values } = parseArgs({
        args: argv,
        options: {
          "expect-convex-url": { type: "string" },
          from: { type: "string" },
          to: { type: "string" },
          "include-reviews": { type: "boolean" },
        },
      }));
    } catch {
      throw new CliError("usage");
    }
    const expected = values["expect-convex-url"];
    if (!expected) throw new CliError("usage");
    // Identity checks precede any network call. The report key must be its
    // own secret, never the general service key.
    const convexUrl = env.NEXT_PUBLIC_CONVEX_URL;
    const reportKey = env.CONVEX_NEW_PAYER_REPORT_KEY;
    if (
      !convexUrl ||
      convexUrl !== expected ||
      !reportKey ||
      reportKey === env.CONVEX_SERVICE_ROLE_KEY ||
      reportKey === env.CONVEX_USER_RESEARCH_SERVICE_KEY
    )
      throw new CliError("environment_mismatch");
    const from = parseTime(values.from);
    const to = parseTime(values.to);
    if (
      from === undefined ||
      to === undefined ||
      to <= from ||
      to - from > MAX_WINDOW_MS
    )
      throw new CliError("invalid_window");
    let report;
    try {
      report = await createClient(convexUrl).query(
        api.newPayerEnforcementReport.daily,
        {
          serviceKey: reportKey,
          from,
          to,
          ...(values["include-reviews"] ? { includeReviews: true } : {}),
        },
      );
    } catch {
      throw new CliError("report_unavailable");
    }
    io.stdout(JSON.stringify({ convexUrl, report }, null, 2));
    return 0;
  } catch (error) {
    const code = error instanceof CliError ? error.code : "report_unavailable";
    // Closed codes only: SDK errors can carry request details. A failure
    // must never look like an empty report.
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
