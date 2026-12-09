/** @jest-environment node */
import { readFileSync } from "node:fs";
import path from "node:path";
import { REPORT_REFRESH_MIN_AGE_MS } from "@/lib/health/trigger-health";
import { MAX_REPORT_AGE_MS } from "@/lib/health/trigger-report";

describe("vercel.json background cron schedules", () => {
  const config = JSON.parse(
    readFileSync(path.join(process.cwd(), "vercel.json"), "utf8"),
  ) as { crons: Array<{ path: string; schedule: string }> };

  const scheduleFor = (cronPath: string) =>
    config.crons.find((entry) => entry.path === cronPath)?.schedule;

  it("runs trigger-health every 2 minutes within probe/report freshness SLAs", () => {
    expect(scheduleFor("/api/cron/trigger-health")).toBe("*/2 * * * *");
    // A healthy report skipped just under REPORT_REFRESH_MIN_AGE_MS still gets
    // refreshed on the next 2-minute tick before MAX_REPORT_AGE_MS expires.
    expect(REPORT_REFRESH_MIN_AGE_MS + 120_000).toBeLessThan(MAX_REPORT_AGE_MS);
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
