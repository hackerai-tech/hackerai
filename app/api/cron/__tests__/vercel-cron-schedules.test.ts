/** @jest-environment node */
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  MAX_PROBE_AGE_MS,
  REPORT_REFRESH_MIN_AGE_MS,
} from "@/lib/health/trigger-health";
import { PROBE_TIMEOUT_MS } from "@/lib/health/trigger-probe";
import { MAX_REPORT_AGE_MS } from "@/lib/health/trigger-report";

const TRIGGER_HEALTH_INTERVAL_MS = 120_000;
/** Worst-case delay from a 60s refresh lease skip before the next cron tick. */
const REFRESH_LEASE_SKIP_MS = 60_000;
/** Cron start jitter plus Redis publication after the probe settles. */
const COLLECTION_MARGIN_MS = 30_000;

describe("vercel.json background cron schedules", () => {
  const config = JSON.parse(
    readFileSync(path.join(process.cwd(), "vercel.json"), "utf8"),
  ) as { crons: Array<{ path: string; schedule: string }> };

  const scheduleFor = (cronPath: string) =>
    config.crons.find((entry) => entry.path === cronPath)?.schedule;

  it("runs trigger-health every 2 minutes within probe/report freshness SLAs", () => {
    expect(scheduleFor("/api/cron/trigger-health")).toBe("*/2 * * * *");
    // A healthy probe must remain fresh even if an active 60s refresh lease
    // skips one cron tick before the next 2-minute cron runs to
    // PROBE_TIMEOUT_MS plus jitter/publication margin.
    expect(
      REFRESH_LEASE_SKIP_MS +
        TRIGGER_HEALTH_INTERVAL_MS +
        PROBE_TIMEOUT_MS +
        COLLECTION_MARGIN_MS,
    ).toBeLessThanOrEqual(MAX_PROBE_AGE_MS);
    // A healthy report reused just under REPORT_REFRESH_MIN_AGE_MS must still
    // be replaced before MAX_REPORT_AGE_MS even if one 60s lease skip precedes
    // the next cron tick and its probe runs to PROBE_TIMEOUT_MS.
    expect(
      REPORT_REFRESH_MIN_AGE_MS +
        REFRESH_LEASE_SKIP_MS +
        TRIGGER_HEALTH_INTERVAL_MS +
        PROBE_TIMEOUT_MS +
        COLLECTION_MARGIN_MS,
    ).toBeLessThanOrEqual(MAX_REPORT_AGE_MS);
  });

  it("runs influencer-analytics fallback retry every 10 minutes", () => {
    expect(scheduleFor("/api/cron/influencer-analytics")).toBe("*/10 * * * *");
  });

  it("has no every-minute Vercel crons", () => {
    expect(
      config.crons.filter((entry) => entry.schedule === "* * * * *"),
    ).toEqual([]);
  });
});
