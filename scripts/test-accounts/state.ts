import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative } from "node:path";
import type { BrowserContext } from "@playwright/test";
import { z } from "zod";
import { AccountError, root, type Target } from "./manifest";

export function statePath({ environment, tier }: Target) {
  return join(root, ".test-secrets", `${environment}-${tier}.json`);
}

function checkedPath(target: Target) {
  const file = statePath(target);
  const dir = dirname(file);
  // A tracked file fails check-ignore too. Don't follow links out of the checkout.
  try {
    execFileSync("git", ["check-ignore", "-q", "--", relative(root, file)], {
      cwd: root,
      stdio: "ignore",
    });
    const directory = lstatSync(dir, { throwIfNoEntry: false });
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if ((!directory || directory.isDirectory()) && (!entry || entry.isFile())) {
      return file;
    }
  } catch {
    // Fail closed on missing Git or an unprotected checkout.
  }
  throw new AccountError(
    "Expected an untracked, gitignored file inside .test-secrets/.",
  );
}

const cookie = z.object({
  name: z.string().min(1),
  value: z.string(),
  domain: z.string(),
  path: z.string().startsWith("/"),
  expires: z.number(),
  secure: z.boolean(),
  httpOnly: z.boolean(),
  sameSite: z.enum(["Strict", "Lax", "None"]),
});

export function validateState(target: Target, raw: unknown) {
  const parsed = z
    .object({
      environment: z.literal(target.environment),
      tier: z.literal(target.tier),
      baseURL: z.literal(target.baseURL),
      cookies: z.array(cookie),
    })
    .safeParse(raw);
  const host = new URL(target.baseURL).hostname;
  if (
    !parsed.success ||
    parsed.data.cookies.some((c) => c.domain.replace(/^\./, "") !== host)
  ) {
    throw new AccountError(
      "Invalid browser state or wrong tier, environment or origin. Re-run capture.",
    );
  }
  const session = parsed.data.cookies.find(
    (c) => c.name === "wos-session" && c.path === "/",
  );
  if (
    !session?.value ||
    (session.expires !== -1 && session.expires <= Date.now() / 1000)
  ) {
    throw new AccountError("App session missing or expired. Re-run capture.");
  }
  return parsed.data;
}

export function readState(target: Target) {
  const file = checkedPath(target);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new AccountError(
      "Missing or unreadable browser state. Run capture first.",
    );
  }
  return { cookies: validateState(target, raw).cookies, origins: [] };
}

export async function saveState(target: Target, context: BrowserContext) {
  // Both WorkOS and Vercel use cookies on the app origin. Omit third-party
  // sign-in state, unrelated tabs, local storage and browser credentials.
  const cookies = await context.cookies(target.baseURL);
  const state = validateState(target, { ...target, cookies });
  const file = checkedPath(target);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(state), {
      flag: "wx",
      mode: 0o600,
    });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}
