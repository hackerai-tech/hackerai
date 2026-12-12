/** @jest-environment node */
import { execFileSync, spawnSync } from "node:child_process";
import { dirname, join, relative } from "node:path";
import { checkIdentity, checkTier } from "../test-accounts/cli";
import {
  manifest,
  previewAccess,
  root,
  targetFor,
} from "../test-accounts/manifest";
import { statePath, validateState } from "../test-accounts/state";

const alias = "https://hackerai-git-qa-branch-hackerai.vercel.app";
const config = manifest({ HACKERAI_PREVIEW_URL: alias });
const pro = targetFor(config, "preview", "pro");
const free = targetFor(config, "local", "free");

test("six isolated state files and their temporary writes stay ignored by Git", () => {
  const paths = ["local", "preview"].flatMap((environment) =>
    ["free", "pro", "ultra"].map((tier) => {
      const target = targetFor(config, environment, tier);
      expect(target.baseURL).toBe(
        environment === "local" ? "http://localhost:3000" : alias,
      );
      const file = statePath(target);
      expect(dirname(file)).toBe(join(root, ".test-secrets"));
      return relative(root, file).replaceAll("\\", "/");
    }),
  );
  expect(new Set(paths).size).toBe(6);
  const files = paths.flatMap((file) => [file, file + ".random.tmp"]);
  const ignored = execFileSync("git", ["check-ignore", "--stdin", "-z"], {
    cwd: root,
    encoding: "utf8",
    input: files.join("\0") + "\0",
  });
  expect(ignored.split("\0").filter(Boolean)).toEqual(files);
});

test.each(["pro-plus", "team", "../pro", "__proto__", "Free"])(
  "rejects unsupported tier %s",
  (name) => {
    expect(() => targetFor(config, "local", name)).toThrow(
      /free, pro or ultra/,
    );
  },
);

test.each(["main", "master"])(
  "accepts a branch prefixed with %s- but rejects the production alias",
  (branch) => {
    const preview = (name: string) =>
      manifest({
        HACKERAI_PREVIEW_URL: `https://hackerai-git-${name}-hackerai.vercel.app`,
      });
    const fix = preview(`${branch}-fix`);
    expect(targetFor(fix, "preview", "free").baseURL).toBe(
      fix.baseURLs.preview,
    );
    expect(() => targetFor(preview(branch), "preview", "free")).toThrow(
      /HACKERAI_PREVIEW_URL/,
    );
  },
);

test("rejects production, deployment URLs, and credentials in public origins", () => {
  expect(() => targetFor(config, "production", "free")).toThrow();
  for (const url of [
    undefined,
    "https://hackerai.co",
    "https://hackerai-123abc-hackerai.vercel.app",
    alias + ".invalid",
    alias.replace("-hackerai.", "-another-team."),
    alias + "/?token=private",
    alias.replace("https:", "http:"),
    alias.replace("://", "://user:password@"),
  ]) {
    expect(() =>
      targetFor(manifest({ HACKERAI_PREVIEW_URL: url }), "preview", "free"),
    ).toThrow(/HACKERAI_PREVIEW_URL/);
  }
  expect(() =>
    targetFor(manifest({ HACKERAI_LOCAL_URL: alias }), "local", "free"),
  ).toThrow(/loopback/);
});

test("Preview bootstrap stays on the configured alias and sends only one form of access", () => {
  const share = {
    HACKERAI_PREVIEW_SHARE_URL: alias + "/?_vercel_share=fixture",
  };
  const bypass = { VERCEL_AUTOMATION_BYPASS_SECRET: "fixture" };
  expect(previewAccess(alias, share)?.shareURL).toBe(
    share.HACKERAI_PREVIEW_SHARE_URL,
  );
  expect(previewAccess(alias, bypass)?.headers).toEqual({
    "x-vercel-protection-bypass": "fixture",
    "x-vercel-set-bypass-cookie": "true",
  });
  expect(() => previewAccess(alias, { ...share, ...bypass })).toThrow();
  expect(() => previewAccess(alias.replace("qa-", "other-"), share)).toThrow(
    /branch alias/,
  );
});

const session = {
  name: "wos-session",
  value: "fixture",
  domain: new URL(alias).hostname,
  expires: -1,
  path: "/",
  secure: true,
  httpOnly: true,
  sameSite: "Lax",
};
const protection = { ...session, name: "_vercel_jwt" };
const state = { ...pro, cookies: [session, protection] };

test("keeps both host cookies and rejects swapped, expired or malformed state", () => {
  expect(validateState(pro, state).cookies).toEqual([session, protection]);
  for (const bad of [
    null,
    { ...state, tier: "ultra" },
    { ...state, environment: "local" },
    { ...state, baseURL: alias.replace("qa-", "other-") },
    { ...state, cookies: [session, { ...protection, domain: ".vercel.app" }] },
    { ...state, cookies: [{ ...session, value: 123 }] },
  ]) {
    expect(() => validateState(pro, bad)).toThrow(/Invalid browser state/);
  }
  for (const cookies of [
    [protection],
    [{ ...session, expires: 1 }, protection],
    [{ ...session, value: "" }],
  ]) {
    expect(() => validateState(pro, { ...state, cookies })).toThrow(/expired/);
  }
});

test("uses the authorized subscription, never a provisional Free or unauthenticated fallback", () => {
  const paid = { subscription: "pro", entitlements: [] };
  const unpaid = { subscription: "free", entitlements: [] };
  expect(() => checkTier(pro, 200, paid, true)).not.toThrow();
  expect(() => checkTier(free, 200, unpaid, true)).not.toThrow();
  expect(() => checkTier(pro, 200, unpaid, true)).toThrow(/mismatch/);
  expect(() => checkTier(pro, 200, { subscription: "pro-plus" }, true)).toThrow(
    /unsupported/,
  );
  expect(() =>
    checkTier(free, 200, { ...unpaid, recheckAfterMs: 500 }, true),
  ).toThrow(/Unconfirmed/);
  expect(() => checkTier(free, 200, unpaid, false)).toThrow(/expired/);
  for (const status of [302, 401, 403]) {
    expect(() => checkTier(free, status, unpaid, false)).toThrow(/expired/);
  }
  for (const status of [409, 429, 503]) {
    expect(() => checkTier(free, status, unpaid, false)).toThrow(/retry/);
  }
});

test("CLI dry-run resolves a switch without Chromium, session files or Preview credentials", () => {
  const run = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "scripts/test-accounts/cli.ts",
      "switch",
      "preview",
      "ultra",
      "--dry-run",
    ],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        HACKERAI_PREVIEW_URL: alias,
        PLAYWRIGHT_BROWSERS_PATH: join(root, "no-such-browser"),
        HACKERAI_PREVIEW_SHARE_URL: "private-fixture",
        VERCEL_AUTOMATION_BYPASS_SECRET: "private-fixture",
      },
    },
  );
  expect(run.status).toBe(0);
  expect(run.stdout).toContain(`load preview ultra at ${alias}`);
  expect(run.stdout + run.stderr).not.toContain("private-fixture");
});

test("a valid Pro plan still requires the configured test identity", () => {
  const expected = targetFor(
    manifest({
      HACKERAI_PREVIEW_URL: alias,
      TEST_PRO_TIER_USER: "qa-pro@example.test",
    }),
    "preview",
    "pro",
  );
  checkTier(expected, 200, { subscription: "pro" }, true);
  expect(() => checkIdentity(expected, " QA-Pro@example.test ")).not.toThrow();
  for (const other of ["other@example.test", "", null]) {
    expect(() => checkIdentity(expected, other)).toThrow(/identity mismatch/i);
  }
});
