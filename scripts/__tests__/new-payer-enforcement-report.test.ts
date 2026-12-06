import { describe, expect, it, jest } from "@jest/globals";
import { main } from "../new-payer-enforcement-report";

const URL = "https://fixture.convex.cloud";
type Env = Record<string, string | undefined>;
type Query = (...args: unknown[]) => Promise<unknown>;
const env: Env = {
  NEXT_PUBLIC_CONVEX_URL: URL,
  CONVEX_NEW_PAYER_REPORT_KEY: "synthetic-report-key",
  CONVEX_SERVICE_ROLE_KEY: "synthetic-service-key",
};
const window = [
  "--from",
  "2026-12-01T00:00:00-06:00",
  "--to",
  "2026-12-02T00:00:00-06:00",
];

async function cli(
  argv: string[],
  environment: Env = env,
  query = jest.fn<Query>(async () => ({ decisions: [] })),
) {
  const out: string[] = [];
  const err: string[] = [];
  const createClient = jest.fn(() => ({ query }));
  const code = await main(
    argv,
    environment,
    { stdout: (line) => out.push(line), stderr: (line) => err.push(line) },
    createClient as never,
  );
  return { code, out, err, query, createClient };
}

describe("new payer enforcement report CLI", () => {
  it("queries the half-open window on the expected deployment with the report key", async () => {
    const { code, out, query } = await cli([
      "--expect-convex-url",
      URL,
      ...window,
    ]);
    expect(code).toBe(0);
    expect(query).toHaveBeenCalledWith(expect.anything(), {
      serviceKey: "synthetic-report-key",
      from: Date.parse("2026-12-01T06:00:00Z"),
      to: Date.parse("2026-12-02T06:00:00Z"),
    });
    expect(JSON.parse(out[0])).toEqual({
      convexUrl: URL,
      report: { decisions: [] },
    });
  });

  it("asks for review receipts only with --include-reviews", async () => {
    const { query } = await cli([
      "--expect-convex-url",
      URL,
      ...window,
      "--include-reviews",
    ]);
    expect(query).toHaveBeenCalledWith(expect.anything(), {
      serviceKey: "synthetic-report-key",
      from: Date.parse("2026-12-01T06:00:00Z"),
      to: Date.parse("2026-12-02T06:00:00Z"),
      includeReviews: true,
    });
  });

  it.each([
    [
      "another deployment",
      ["--expect-convex-url", "https://other.convex.cloud", ...window],
      env,
    ],
    [
      "a report key equal to the service key",
      ["--expect-convex-url", URL, ...window],
      { ...env, CONVEX_NEW_PAYER_REPORT_KEY: env.CONVEX_SERVICE_ROLE_KEY },
    ],
    [
      "no report key",
      ["--expect-convex-url", URL, ...window],
      { ...env, CONVEX_NEW_PAYER_REPORT_KEY: undefined },
    ],
  ])("refuses %s before any network call", async (_name, argv, environment) => {
    const { code, err, createClient } = await cli(argv, environment);
    expect(code).toBe(1);
    expect(JSON.parse(err[0])).toEqual({ error: "environment_mismatch" });
    expect(createClient).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a time without an offset",
      ["--from", "2026-12-01T00:00:00", "--to", "2026-12-02T00:00:00Z"],
    ],
    [
      "a window over 26 hours",
      ["--from", "2026-12-01T00:00:00Z", "--to", "2026-12-02T02:00:01Z"],
    ],
    [
      "a reversed window",
      ["--from", "2026-12-02T00:00:00Z", "--to", "2026-12-01T00:00:00Z"],
    ],
  ])("rejects %s", async (_name, times) => {
    const { code, err, createClient } = await cli([
      "--expect-convex-url",
      URL,
      ...times,
    ]);
    expect(code).toBe(1);
    expect(JSON.parse(err[0])).toEqual({ error: "invalid_window" });
    expect(createClient).not.toHaveBeenCalled();
  });

  it("reports a failed read without its details and never as an empty report", async () => {
    const query = jest.fn<Query>(async () => {
      throw new Error("request details synthetic-report-key");
    });
    const { code, out, err } = await cli(
      ["--expect-convex-url", URL, ...window],
      env,
      query,
    );
    expect(code).toBe(1);
    expect(out).toEqual([]);
    expect(err).toEqual([JSON.stringify({ error: "report_unavailable" })]);
  });
});
