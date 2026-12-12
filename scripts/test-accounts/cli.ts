import type { Browser, BrowserContext, Page } from "@playwright/test";
import { z } from "zod";
import {
  AccountError,
  checkoutManifest,
  previewAccess,
  targetFor,
  tiers,
  type Target,
} from "./manifest";
import { readState, saveState } from "./state";

const usage =
  "pnpm test:account <capture|verify|load|switch> <local|preview> <free|pro|ultra> [--dry-run]\nUse capture with all to sign in to each tier in turn.";
type Action = "capture" | "verify" | "load";

export function checkTier(
  target: Target,
  status: number,
  body: unknown,
  refreshed: boolean,
) {
  if (status === 401 || status === 403 || (status >= 300 && status < 400)) {
    throw new AccountError(
      "App session or Preview access expired or denied. Re-run capture.",
    );
  }
  if (status !== 200) {
    throw new AccountError(
      "App could not verify the plan. Check the service and active organization, then retry.",
    );
  }
  // An unsuccessful refresh can also return 200 with an empty Free fallback.
  if (!refreshed) {
    throw new AccountError(
      "App session expired or could not be refreshed. Re-run capture.",
    );
  }
  const answer = z
    .object({
      subscription: z.enum(tiers),
      recheckAfterMs: z.never().optional(),
    })
    .safeParse(body);
  if (!answer.success) {
    throw new AccountError(
      "Unconfirmed or unsupported subscription. Check the plan and retry.",
    );
  }
  if (answer.data.subscription !== target.tier) {
    throw new AccountError(
      `Tier mismatch. Expected ${target.tier}, got ${answer.data.subscription}. Re-run capture with the correct account.`,
    );
  }
}

async function verify(target: Target, context: BrowserContext) {
  const response = await context.request.get(
    `${target.baseURL}/api/entitlements`,
    {
      headers: { Accept: "application/json" },
      maxRedirects: 0,
      timeout: 30_000,
    },
  );
  const json = response.headers()["content-type"]?.includes("application/json");
  if (response.status() === 200 && !json) {
    throw new AccountError(
      "Unexpected sign-in page. Preview access may have expired. Re-run capture.",
    );
  }
  const refreshed = response
    .headersArray()
    .some(
      ({ name, value }) =>
        name.toLowerCase() === "set-cookie" && /^wos-session=[^;]+/.test(value),
    );
  checkTier(
    target,
    response.status(),
    response.status() === 200 ? await response.json() : null,
    refreshed,
  );
  await saveState(target, context);
}

export function checkIdentity(target: Target, email: string | null) {
  if (
    !email?.trim() ||
    email.trim().toLowerCase() !== target.expectedEmail.trim().toLowerCase()
  ) {
    throw new AccountError(
      "Test account identity mismatch. Check the configured tier email and re-run capture.",
    );
  }
}

async function openApp(
  target: Target,
  context: BrowserContext,
  capture: boolean,
  shareURL?: string,
) {
  const page = await context.newPage();
  if (capture) {
    console.log(
      `Sign in to the ${target.tier} test account in the new browser. Waiting up to 10 minutes.`,
    );
  }
  await page.goto(shareURL ?? target.baseURL + (capture ? "/login" : "/"), {
    waitUntil: "domcontentloaded",
    timeout: 60_000,
  });
  const menu = page
    .getByTestId("user-menu-button")
    .or(page.getByTestId("user-menu-button-collapsed"));
  await menu
    .first()
    .waitFor({ state: "visible", timeout: capture ? 600_000 : 30_000 })
    .catch(() => {
      throw new AccountError(
        capture
          ? "Sign-in did not finish. Re-run capture."
          : "Signed-in app unavailable. Check the app or re-run capture if the session expired.",
      );
    });
  if (new URL(page.url()).origin !== target.baseURL) {
    throw new AccountError(
      "Sign-in returned to a different origin. Check the WorkOS callback.",
    );
  }
  await menu.first().click({ timeout: 10_000 });
  checkIdentity(
    target,
    await page.getByTestId("user-email").textContent({ timeout: 10_000 }),
  );
  await page.keyboard.press("Escape");
  return page;
}

async function run(
  action: Action,
  target: Target,
  access?: ReturnType<typeof previewAccess>,
) {
  const storageState = action === "capture" ? undefined : readState(target);
  const { chromium } = await import("@playwright/test");
  const browser = await chromium.launch({ headless: action !== "capture" });
  try {
    const context = await browser.newContext({ storageState });
    if (access?.headers) {
      // Use the automation header only on the alias, never on a redirect to WorkOS.
      const response = await context.request.get(target.baseURL, {
        headers: access.headers,
        maxRedirects: 0,
      });
      if (response.status() >= 400)
        throw new AccountError(
          "Preview access failed. Check the Share link or automation secret.",
        );
    }
    const page = await openApp(
      target,
      context,
      action === "capture",
      access?.shareURL,
    );
    await verify(target, context);
    console.log(`Verified ${target.environment} ${target.tier}. State saved.`);
    if (action === "load") {
      await serve(browser, page);
    }
  } finally {
    await browser.close();
  }
}

async function serve(browser: Browser, page: Page) {
  const name = `ha-${process.pid}`;
  await browser.bind(name);
  console.log(
    [
      "Keep this process running. From a second terminal in this checkout, run",
      `pnpm exec playwright cli attach ${name}`,
      `pnpm exec playwright cli -s=${name} tab-list`,
      "When finished, run",
      `pnpm exec playwright cli -s=${name} detach`,
      "Then press Ctrl+C here to stop the browser.",
    ].join("\n"),
  );
  await new Promise<void>((done) => {
    browser.once("disconnected", () => done());
    page.once("close", () => done());
  });
}

export async function main(args: string[]) {
  if (args.length === 1 && ["--help", "-h"].includes(args[0])) {
    console.log(usage);
    return;
  }
  const [command, environment, name, flag] = args;
  const action = command === "switch" ? "load" : command;
  if (
    (action !== "capture" && action !== "load" && action !== "verify") ||
    args.length < 3 ||
    args.length > 4 ||
    (flag !== undefined && flag !== "--dry-run")
  ) {
    throw new AccountError(usage);
  }
  const config = checkoutManifest();
  const names = name === "all" && action === "capture" ? config.tiers : [name];
  const targets = names.map((tier) => targetFor(config, environment, tier));
  if (flag === "--dry-run") {
    for (const target of targets) {
      console.log(
        `Dry run: ${action} ${target.environment} ${target.tier} at ${target.baseURL}`,
      );
    }
    return;
  }

  if (
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production"
  ) {
    throw new AccountError(
      "Test accounts are for local development and Preview only.",
    );
  }
  const access =
    action === "capture" && environment === "preview"
      ? previewAccess(targets[0].baseURL, process.env)
      : undefined;
  // Browser subprocesses and Playwright's debug logs must not inherit these.
  delete process.env.HACKERAI_PREVIEW_SHARE_URL;
  delete process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  delete process.env.DEBUG;
  delete process.env.PWDEBUG;
  for (const target of targets) await run(action, target, access);
}

if (require.main === module) {
  main(process.argv.slice(2)).catch((error: unknown) => {
    // Playwright errors can include callback URLs, headers and cookies.
    console.error(
      error instanceof AccountError
        ? error.message
        : "Could not complete the account command. Check Chromium, app connectivity and .test-secrets permissions.",
    );
    process.exitCode = 1;
  });
}
