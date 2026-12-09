/** Variables `pnpm run setup` can write into the .env.local.example template. */
export const SETUP_ENV_KEYS = [
  "WORKOS_API_KEY",
  "WORKOS_CLIENT_ID",
  "WORKOS_AUTH_DOMAIN",
  "NEXT_PUBLIC_WORKOS_REDIRECT_URI",
  "CONVEX_DEPLOYMENT",
  "NEXT_PUBLIC_CONVEX_URL",
  "OPENROUTER_API_KEY",
  "WORKOS_COOKIE_PASSWORD",
  "CONVEX_SERVICE_ROLE_KEY",
  "ACCOUNT_IDENTITY_HMAC_SECRET",
  "NEXT_PUBLIC_BASE_URL",
  "OPENAI_API_KEY",
  "E2B_API_KEY",
  "AWS_S3_ACCESS_KEY_ID",
  "AWS_S3_SECRET_ACCESS_KEY",
  "AWS_S3_REGION",
  "AWS_S3_BUCKET_NAME",
] as const;

export type SetupEnvKey = (typeof SETUP_ENV_KEYS)[number];

/**
 * Fill the uncommented `NAME=` lines of the example env file, keeping its
 * comments and defaults. Empty values keep the template line, so a skipped
 * optional key stays blank and a default such as AWS_S3_REGION is kept.
 * Throws when the template has no line for a key, so a renamed variable in
 * .env.local.example cannot silently drop a value setup collected.
 */
export function fillEnvTemplate(
  template: string,
  values: Partial<Record<SetupEnvKey, string>>,
): string {
  const templateKeys = new Set(
    [...template.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((match) => match[1]),
  );
  const missing = SETUP_ENV_KEYS.filter((key) => !templateKeys.has(key));
  if (missing.length > 0) {
    throw new Error(
      `.env.local.example has no line for: ${missing.join(", ")}`,
    );
  }

  return template.replace(/^([A-Z][A-Z0-9_]*)=.*$/gm, (line, name) => {
    const value = values[name as SetupEnvKey];
    return value ? `${name}=${value}` : line;
  });
}
