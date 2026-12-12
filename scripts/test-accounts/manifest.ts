import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "dotenv";
import { getTestUserEmails, type TestUserTier } from "../test-users-config";

export const root = resolve(__dirname, "../..");
export const tiers = [
  "free",
  "pro",
  "ultra",
] as const satisfies readonly TestUserTier[];

export class AccountError extends Error {}

type Env = Record<string, string | undefined>;

export function manifest(env: Env) {
  return {
    tiers,
    emails: getTestUserEmails(env),
    baseURLs: {
      local: env.HACKERAI_LOCAL_URL ?? "http://localhost:3000",
      preview: env.HACKERAI_PREVIEW_URL,
    },
  };
}

export function checkoutManifest() {
  const file = resolve(root, ".env.e2e");
  // Use only origins and expected identities. Do not export any login credentials.
  const config = existsSync(file) ? parse(readFileSync(file)) : {};
  return manifest({
    TEST_FREE_TIER_USER:
      process.env.TEST_FREE_TIER_USER ?? config.TEST_FREE_TIER_USER,
    TEST_PRO_TIER_USER:
      process.env.TEST_PRO_TIER_USER ?? config.TEST_PRO_TIER_USER,
    TEST_ULTRA_TIER_USER:
      process.env.TEST_ULTRA_TIER_USER ?? config.TEST_ULTRA_TIER_USER,
    HACKERAI_LOCAL_URL:
      process.env.HACKERAI_LOCAL_URL ?? config.HACKERAI_LOCAL_URL,
    HACKERAI_PREVIEW_URL:
      process.env.HACKERAI_PREVIEW_URL ?? config.HACKERAI_PREVIEW_URL,
  });
}

export type Target = {
  environment: "local" | "preview";
  tier: TestUserTier;
  baseURL: string;
  expectedEmail: string;
};

export function targetFor(
  config: ReturnType<typeof manifest>,
  environment: string,
  name: string,
): Target {
  const tier = tiers.find((tier) => tier === name);
  if (!tier || (environment !== "local" && environment !== "preview")) {
    throw new AccountError("Expected local or preview and free, pro or ultra.");
  }

  const raw = config.baseURLs[environment];
  const baseURL = raw?.replace(/\/$/, "");
  const invalid = new AccountError(
    environment === "preview"
      ? "Set HACKERAI_PREVIEW_URL to the clean HTTPS Vercel Preview branch alias in .env.e2e."
      : "HACKERAI_LOCAL_URL must be a loopback HTTP(S) origin.",
  );
  if (!baseURL || !URL.canParse(baseURL)) throw invalid;
  const url = new URL(baseURL);
  if (url.origin !== baseURL) throw invalid;

  if (environment === "preview") {
    if (
      !/^https:\/\/hackerai-git-(?!(?:main|master)-hackerai\.vercel\.app$)[a-z0-9][a-z0-9-]*-hackerai\.vercel\.app$/.test(
        baseURL,
      )
    ) {
      throw invalid;
    }
  } else if (
    !["http:", "https:"].includes(url.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  ) {
    throw invalid;
  }
  return { environment, tier, baseURL, expectedEmail: config.emails[tier] };
}

export function previewAccess(baseURL: string, env: Env) {
  const share = env.HACKERAI_PREVIEW_SHARE_URL;
  const secret = env.VERCEL_AUTOMATION_BYPASS_SECRET;
  if (share && secret) {
    throw new AccountError(
      "Supply either the Preview Share link or the automation secret.",
    );
  }
  if (share) {
    const link = URL.canParse(share) ? new URL(share) : null;
    if (
      !link ||
      link.origin !== baseURL ||
      !link.search ||
      link.username ||
      link.password ||
      link.hash
    ) {
      throw new AccountError(
        "The Vercel Share link must be for the configured Preview branch alias.",
      );
    }
    return { shareURL: link.href };
  }
  if (secret) {
    return {
      headers: {
        "x-vercel-protection-bypass": secret,
        "x-vercel-set-bypass-cookie": "true",
      },
    };
  }
}
