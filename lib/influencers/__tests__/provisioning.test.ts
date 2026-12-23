import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  authorizedPartnerDigest,
  partnerProvisioningUrl,
} from "../provisioning";

it("sends only a scoped proof to an operator-supplied web origin", () => {
  const key = "synthetic-operator-credential";
  const base = "https://unverified.example";
  const targetUrl = "https://test.convex.cloud";
  // Exercise the real CLI, intercepting its first request before any network I/O.
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "-e",
      `
    global.fetch = async (url, options) => {
      console.log(JSON.stringify({url, options}));
      return Response.json({code: "demo", link: new URL("/r/demo", url).href});
    };
    require("./scripts/influencers.ts");
  `,
    ],
    {
      env: {
        PATH: process.env.PATH,
        NEXT_PUBLIC_CONVEX_URL: targetUrl,
        NEXT_PUBLIC_BASE_URL: base,
        CONVEX_SERVICE_ROLE_KEY: key,
      },
      input: JSON.stringify({
        action: "create",
        targetUrl,
        stripeAccountId: "acct_demo",
        live: false,
        code: "demo",
        name: "Demo",
        email: "demo@example.com",
      }),
      encoding: "utf8",
      timeout: 15000,
    },
  );
  expect(result.status).toBe(0);
  expect(result.stdout + result.stderr).not.toContain(key);
  const { url, options } = JSON.parse(result.stdout.split("\n")[0]);
  expect(url).toBe(partnerProvisioningUrl(base).href);
  expect(options.redirect).toBe("error");
  expect(
    authorizedPartnerDigest(key, new URL(url), options.headers.Authorization),
  ).toBe(createHash("sha256").update(options.body).digest("hex"));
});

it.each([
  "https://hackerai.co",
  "http://localhost:3000",
  "http://127.0.0.1:3000",
  "http://[::1]:3000",
])("supports verified HTTPS or local web origins: %s", (base) => {
  expect(partnerProvisioningUrl(base).toString()).toBe(
    `${base}/api/internal/influencers/partners`,
  );
});
it.each([
  "http://hackerai.co",
  "https://user:password@hackerai.co",
  "file:///tmp/test",
  "http://localhost.evil.example",
  "ftp://hackerai.co",
])("does not transmit credentials to unsafe base %s", (base) => {
  expect(() => partnerProvisioningUrl(base)).toThrow();
});
