/** @jest-environment node */
import { readdirSync } from "node:fs";
import { join, posix, sep } from "node:path";
import { describe, expect, it } from "@jest/globals";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { normalizeAppPath } from "next/dist/shared/lib/router/utils/app-paths";
import nextConfig from "../next.config";
import { config } from "../proxy";

const SELF_CHECKED_ROUTE = "/api/desktop/authorized-operation";

// The matcher as it was while every app route still ran the proxy.
const FULL_COVERAGE_MATCHER = [
  "/((?!_next|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|avif|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)",
  "/(api|trpc)(.*)",
];

const runsProxy = (matcher: string[], url: string) =>
  unstable_doesMiddlewareMatch({ config: { matcher }, nextConfig, url });

/** One result per entry, so an entry cannot loosen while the other hides it. */
const matchesByEntry = (matcher: string[], url: string) =>
  matcher.map((entry) => runsProxy([entry], url));

/** Every page and route handler under app/, with a sample dynamic value. */
const appRoutes = readdirSync(join(__dirname, "../app"), {
  recursive: true,
  encoding: "utf8",
})
  .map((file) => posix.join("/", ...file.split(sep)))
  .filter((file) => /\/(?:page|route)\.[jt]sx?$/.test(file))
  .map((file) =>
    normalizeAppPath(file.replace(/\.[jt]sx?$/, "")).replace(
      /\[+[^\]]+\]+/g,
      "sample",
    ),
  )
  .sort();

describe("proxy matcher", () => {
  it("runs for every app route except the one that checks its own requests", () => {
    // Guards the directory walk: an empty list would pass the checks below.
    expect(appRoutes).toEqual(
      expect.arrayContaining([
        "/",
        "/c/sample",
        "/findings",
        "/api/chat",
        "/api/delete-account",
        "/api/desktop/workflow",
        SELF_CHECKED_ROUTE,
      ]),
    );

    expect(
      appRoutes.filter((route) => !runsProxy(FULL_COVERAGE_MATCHER, route)),
    ).toEqual([]);
    expect(
      appRoutes.filter((route) => !runsProxy(config.matcher, route)),
    ).toEqual([SELF_CHECKED_ROUTE]);
  });

  it.each(["", "?", "?x=1", "?file=report.png"])(
    "skips the self-checked route with query %j",
    (query) => {
      const url = `${SELF_CHECKED_ROUTE}${query}`;
      expect(runsProxy(FULL_COVERAGE_MATCHER, url)).toBe(true);
      expect(runsProxy(config.matcher, url)).toBe(false);
    },
  );

  it.each([
    `${SELF_CHECKED_ROUTE}/`,
    `${SELF_CHECKED_ROUTE}/x`,
    `${SELF_CHECKED_ROUTE}/?x=1`,
    `${SELF_CHECKED_ROUTE}s`,
    `${SELF_CHECKED_ROUTE}-x`,
    `${SELF_CHECKED_ROUTE}.json`,
    `${SELF_CHECKED_ROUTE}.rsc`,
    `${SELF_CHECKED_ROUTE}.png`,
    `${SELF_CHECKED_ROUTE}%0A`,
    `${SELF_CHECKED_ROUTE}%2F`,
    "/api/desktop/authorized%2Doperation",
    "/api/desktop%2Fauthorized-operation",
    // Next compares letter case here, but Vercel's router ignores it and skips the
    // proxy for these two as well. No route has these names, so they are not found.
    "/API/desktop/authorized-operation",
    "/api/desktop/Authorized-Operation",
    "/api//desktop/authorized-operation",
    "//api/desktop/authorized-operation",
    `/x${SELF_CHECKED_ROUTE}`,
    `/_next/data/build${SELF_CHECKED_ROUTE}.json`,
    "/api/desktop",
    "/api/desktop/",
    "/api",
    "/trpc/x",
  ])("still runs for %s", (url) => {
    expect(runsProxy(config.matcher, url)).toBe(true);
    expect(matchesByEntry(config.matcher, url)).toEqual(
      matchesByEntry(FULL_COVERAGE_MATCHER, url),
    );
  });
});
