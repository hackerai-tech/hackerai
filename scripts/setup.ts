import readline from "node:readline";
import { exec, execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { promisify } from "node:util";
import crypto from "node:crypto";
import path from "node:path";
import chalk from "chalk";
import dotenv from "dotenv";
import { fillEnvTemplate, type SetupEnvKey } from "./lib/env-template";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

function question(query: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) =>
    rl.question(query, (ans) => {
      rl.close();
      resolve(ans);
    }),
  );
}

async function getRequiredAnswer(
  prompt: string,
  defaultValue?: string,
): Promise<string> {
  const answer = (await question(prompt)).trim() || defaultValue;
  if (answer) return answer;

  console.log(chalk.red("This value is required"));
  return await getRequiredAnswer(prompt, defaultValue);
}

async function getOpenRouterApiKey(): Promise<string> {
  console.log(`\n${chalk.bold("Getting OpenRouter API Key")}`);
  console.log(
    "You can find your OpenRouter API Key at: https://openrouter.ai/keys",
  );
  const key = await question("Enter your OpenRouter API Key: ");

  if (key.startsWith("sk-")) {
    return key;
  }

  console.log(chalk.red("Please enter a valid OpenRouter API Key"));
  console.log('OpenRouter keys should start with "sk-"');

  return await getOpenRouterApiKey();
}

async function getOpenAiApiKey(): Promise<string> {
  console.log(`\n${chalk.bold("Getting OpenAI API Key (optional)")}`);
  console.log(
    "OpenAI moderation recognises security requests and adds HackerAI's authorized-engagement context.",
  );
  console.log(
    chalk.yellow(
      "Without it, HackerAI still works, but security requests are refused more often.",
    ),
  );
  console.log(
    "You can find your OpenAI API Key at: https://platform.openai.com/api-keys",
  );
  const key = (
    await question("Enter your OpenAI API Key (press enter to skip): ")
  ).trim();

  if (!key || key.startsWith("sk-")) {
    return key;
  }

  console.log(chalk.red("Invalid OpenAI API Key format"));
  console.log('OpenAI keys should start with "sk-"');

  return await getOpenAiApiKey();
}

type S3Config = Pick<
  Record<SetupEnvKey, string>,
  | "AWS_S3_ACCESS_KEY_ID"
  | "AWS_S3_SECRET_ACCESS_KEY"
  | "AWS_S3_REGION"
  | "AWS_S3_BUCKET_NAME"
>;

async function getS3Config(): Promise<S3Config | null> {
  console.log(`\n${chalk.bold("Amazon S3 file storage (optional)")}`);
  console.log("Needed for file uploads and files that Agent mode saves.");
  const configure = await question("Configure Amazon S3 now? (y/N): ");
  if (configure.trim().toLowerCase() !== "y") return null;

  console.log("Create a bucket and credentials at: https://aws.amazon.com/s3/");

  return {
    AWS_S3_ACCESS_KEY_ID: await getRequiredAnswer(
      "Enter your AWS S3 access key ID: ",
    ),
    AWS_S3_SECRET_ACCESS_KEY: await getRequiredAnswer(
      "Enter your AWS S3 secret access key: ",
    ),
    AWS_S3_REGION: await getRequiredAnswer(
      "Enter your AWS S3 region [us-east-1]: ",
      "us-east-1",
    ),
    AWS_S3_BUCKET_NAME: await getRequiredAnswer(
      "Enter your AWS S3 bucket name: ",
    ),
  };
}

async function getE2bApiKey(): Promise<string> {
  console.log(`\n${chalk.bold("Getting E2B API Key (optional)")}`);
  console.log(
    "Paid plans run Agent mode in an E2B cloud sandbox by default. Without it, choose your local sandbox.",
  );
  console.log("You can find your E2B API Key at: https://e2b.dev/dashboard");
  const key = (
    await question("Enter your E2B API Key (press enter to skip): ")
  ).trim();

  if (!key || key.startsWith("e2b_")) {
    return key;
  }

  console.log(chalk.red("Invalid E2B API Key format"));
  console.log('E2B keys should start with "e2b_"');

  return await getE2bApiKey();
}

async function getWorkOSApiKey(): Promise<string> {
  console.log(`\n${chalk.bold("Getting WorkOS API Key")}`);
  console.log(
    'You can find your WorkOS API Key in the dashboard under the "Quick start" section: https://dashboard.workos.com/get-started',
  );

  const key = await question("Enter your WorkOS API Key: ");

  if (key.startsWith("sk_")) {
    return key;
  }

  console.log(chalk.red("Invalid WorkOS API Key format"));
  console.log('WorkOS keys should start with "sk_"');

  return await getWorkOSApiKey();
}

async function getWorkOSClientId(): Promise<string> {
  console.log(`\n${chalk.bold("Getting WorkOS Client ID")}`);
  console.log(
    'You can find your WorkOS Client ID in the dashboard under the "Quick start" section: https://dashboard.workos.com/get-started',
  );
  return await question("Enter your WorkOS Client ID: ");
}

async function getWorkOSAuthDomain(): Promise<string> {
  console.log(`\n${chalk.bold("Getting WorkOS Authentication API Domain")}`);
  console.log(
    "Press enter to use api.workos.com, or enter the custom domain configured in WorkOS.",
  );

  const input = (
    await question("Enter your WorkOS auth domain [api.workos.com]: ")
  ).trim();
  const configuredDomain = input || "api.workos.com";

  try {
    const authOrigin = new URL(
      configuredDomain.includes("://")
        ? configuredDomain
        : `https://${configuredDomain}`,
    );

    if (
      authOrigin.protocol === "https:" &&
      !authOrigin.username &&
      !authOrigin.password &&
      !authOrigin.port &&
      /^[a-z0-9.-]+$/i.test(authOrigin.hostname) &&
      /^\/+$/.test(authOrigin.pathname) &&
      !authOrigin.search &&
      !authOrigin.hash
    ) {
      return authOrigin.hostname;
    }
  } catch {
    // Show the validation message below.
  }

  console.log(
    chalk.red(
      "Invalid WorkOS auth domain. Enter a hostname or HTTPS origin without a path.",
    ),
  );
  return await getWorkOSAuthDomain();
}

function generateWorkOSCookiePassword(): string {
  console.log(`\n${chalk.bold("Generating WORKOS_COOKIE_PASSWORD")}`);
  console.log(
    "Generated a secure random password for WorkOS cookie encryption",
  );
  return crypto.randomBytes(32).toString("base64");
}

function generateConvexServiceRoleKey(): string {
  console.log(`\n${chalk.bold("Generating CONVEX_SERVICE_ROLE_KEY")}`);
  console.log("Generated a secure random key for Convex service role");
  return crypto.randomBytes(32).toString("base64");
}

function generateAccountIdentityHmacSecret(): string {
  console.log(`\n${chalk.bold("Generating ACCOUNT_IDENTITY_HMAC_SECRET")}`);
  console.log("Generated a secure random key for free quota identity hashing");
  return crypto.randomBytes(32).toString("base64");
}

async function configureWorkOSDashboard() {
  console.log(`\n${chalk.bold("Configure WorkOS Dashboard")}`);
  console.log("Please complete the following steps in your WorkOS dashboard:");
  console.log(
    '1. Set redirect URI to: http://localhost:3000/callback (in "Redirects" section)',
  );
  console.log('2. Create an "Admin" role (in "Roles" section)');
  console.log("\nVisit: https://dashboard.workos.com/");
  return await question(
    "Hit enter after you have configured the WorkOS dashboard",
  );
}

async function configureConvexDashboard(
  convexEnv: Record<string, string>,
  staleNames: readonly string[],
) {
  console.log(`\n${chalk.bold("Configure Convex Dashboard")}`);
  console.log(
    "Please add the following environment variables to your Convex Dashboard:",
  );
  console.log("\n1. Go to: https://dashboard.convex.dev/");
  console.log("2. Select your project");
  console.log("3. Go to Settings → Environment Variables");
  console.log("4. Add the following required variables:\n");
  for (const [name, value] of Object.entries(convexEnv)) {
    console.log(chalk.bold(`   ${name}=${value}`));
  }
  if (staleNames.length > 0) {
    console.log("\nDelete these variables if they are set:\n");
    for (const name of staleNames) console.log(chalk.bold(`   ${name}`));
  }
  console.log("\nOptional variables (add later if using these features):");
  console.log("   - AWS_S3_* variables (if using file storage)");
  console.log("   - REDIS_URL (if using Redis for stream resumption)");
  console.log("   - STRIPE_* variables (if using Stripe payments)");
  return await question(
    "\nHit enter after you have added the required environment variables to Convex Dashboard",
  );
}

async function writeEnvFile(envVars: Partial<Record<SetupEnvKey, string>>) {
  console.log(`\n${chalk.bold("Writing environment variables to .env.local")}`);

  const template = await fs.readFile(
    path.join(process.cwd(), ".env.local.example"),
    "utf8",
  );
  await fs.writeFile(
    path.join(process.cwd(), ".env.local"),
    fillEnvTemplate(template, envVars),
  );
  console.log(
    chalk.green(
      "✓ .env.local created from .env.local.example; optional sections are left blank",
    ),
  );
}

async function setupConvex(): Promise<{
  NEXT_PUBLIC_CONVEX_URL: string;
  CONVEX_DEPLOYMENT: string;
  useLocal: boolean;
}> {
  console.log(`\n${chalk.bold("Setting up Convex Database")}`);
  console.log(
    "Convex provides the real-time database and authentication backend",
  );

  const deploymentType = await question(
    "\nUse a local Convex deployment? (y/N): ",
  );
  const useLocal = deploymentType.trim().toLowerCase() === "y";

  if (useLocal) {
    console.log(
      chalk.cyan(
        "\nLocal deployment selected. Convex will run on your machine.",
      ),
    );
    console.log(
      "No Convex account required. Code sync is faster and doesn't count against quotas.",
    );

    try {
      console.log(
        "\nInitializing local Convex deployment (this may take a moment)...",
      );
      await execAsync("npx convex dev --local --once");
      console.log(
        chalk.green("✓ Local Convex deployment initialized successfully"),
      );

      // Read Convex variables from the generated .env.local file
      try {
        const envContent = await fs.readFile(
          path.join(process.cwd(), ".env.local"),
          "utf8",
        );
        const convexUrlMatch = envContent.match(
          /^NEXT_PUBLIC_CONVEX_URL=(.*)$/m,
        );
        const deploymentMatch = envContent.match(/^CONVEX_DEPLOYMENT=(.*)$/m);
        return {
          NEXT_PUBLIC_CONVEX_URL:
            convexUrlMatch?.[1] || "http://localhost:3210",
          CONVEX_DEPLOYMENT: deploymentMatch?.[1] || "",
          useLocal: true,
        };
      } catch {
        return {
          NEXT_PUBLIC_CONVEX_URL: "http://localhost:3210",
          CONVEX_DEPLOYMENT: "",
          useLocal: true,
        };
      }
    } catch (error) {
      console.log(chalk.red("✗ Failed to initialize local Convex deployment"));
      console.log(error);
      process.exit(1);
    }
  }

  console.log(`\nFirst, login to Convex: ${chalk.bold("npx convex login")}`);
  await question("Hit enter after you have logged into Convex");

  const projectName = await question(
    "\nEnter a name for your new Convex project: ",
  );
  const safeProject = projectName.trim();
  if (!/^[a-zA-Z0-9_-]+$/.test(safeProject)) {
    console.log(chalk.red("Project name must match /^[a-zA-Z0-9_-]+$/."));
    return await setupConvex();
  }

  try {
    console.log("Creating new Convex project (this may take a few moments)...");
    await execAsync(
      `npx convex dev --once --configure=new --project=${safeProject}`,
    );
    console.log(chalk.green("✓ Convex project created successfully"));

    // Read Convex variables from the generated .env.local file
    try {
      const envContent = await fs.readFile(
        path.join(process.cwd(), ".env.local"),
        "utf8",
      );
      const convexUrlMatch = envContent.match(/^NEXT_PUBLIC_CONVEX_URL=(.*)$/m);
      const deploymentMatch = envContent.match(/^CONVEX_DEPLOYMENT=(.*)$/m);
      return {
        NEXT_PUBLIC_CONVEX_URL: convexUrlMatch?.[1] || "",
        CONVEX_DEPLOYMENT: deploymentMatch?.[1] || "",
        useLocal: false,
      };
    } catch {
      console.log(
        chalk.yellow("⚠️  Could not read Convex env from generated file"),
      );
      return {
        NEXT_PUBLIC_CONVEX_URL: "",
        CONVEX_DEPLOYMENT: "",
        useLocal: false,
      };
    }
  } catch (error) {
    console.log(chalk.red("✗ Failed to create Convex project"));
    console.log("Please check your internet connection and try again");
    console.log(error);
    process.exit(1);
  }
}

async function main() {
  console.log(chalk.bold.blue("🚀 HackerAI Setup Script"));
  console.log(
    "This script asks for the required keys first, then optional ones you can skip.\n",
  );

  // Required: models and sign-in.
  const OPENROUTER_API_KEY = await getOpenRouterApiKey();
  const WORKOS_API_KEY = await getWorkOSApiKey();
  const WORKOS_CLIENT_ID = await getWorkOSClientId();
  const WORKOS_AUTH_DOMAIN = await getWorkOSAuthDomain();
  const NEXT_PUBLIC_BASE_URL = "http://localhost:3000";
  const NEXT_PUBLIC_WORKOS_REDIRECT_URI = `${NEXT_PUBLIC_BASE_URL}/callback`;
  const WORKOS_COOKIE_PASSWORD = generateWorkOSCookiePassword();
  const CONVEX_SERVICE_ROLE_KEY = generateConvexServiceRoleKey();
  const ACCOUNT_IDENTITY_HMAC_SECRET = generateAccountIdentityHmacSecret();

  // Optional: each can be added to .env.local later.
  const OPENAI_API_KEY = await getOpenAiApiKey();
  const E2B_API_KEY = await getE2bApiKey();
  const s3Config = await getS3Config();

  await configureWorkOSDashboard();

  const { NEXT_PUBLIC_CONVEX_URL, CONVEX_DEPLOYMENT, useLocal } =
    await setupConvex();

  await writeEnvFile({
    OPENROUTER_API_KEY,
    OPENAI_API_KEY,
    E2B_API_KEY,
    WORKOS_API_KEY,
    WORKOS_CLIENT_ID,
    WORKOS_AUTH_DOMAIN,
    NEXT_PUBLIC_WORKOS_REDIRECT_URI,
    WORKOS_COOKIE_PASSWORD,
    ACCOUNT_IDENTITY_HMAC_SECRET,
    NEXT_PUBLIC_CONVEX_URL,
    CONVEX_DEPLOYMENT,
    CONVEX_SERVICE_ROLE_KEY,
    NEXT_PUBLIC_BASE_URL,
    ...s3Config,
  });

  // Convex must use the plan .env.local got, so uploads, model choices and
  // Agent plan checks agree with the app.
  const { SELF_HOSTED_MODE, SELF_HOSTED_PLAN } = dotenv.parse(
    await fs.readFile(path.join(process.cwd(), ".env.local"), "utf8"),
  );
  const convexEnv: Record<string, string> = {
    WORKOS_CLIENT_ID,
    WORKOS_AUTH_DOMAIN,
    CONVEX_SERVICE_ROLE_KEY,
    SELF_HOSTED_MODE: SELF_HOSTED_MODE === "true" ? "true" : "false",
    ...(SELF_HOSTED_PLAN ? { SELF_HOSTED_PLAN } : {}),
    ...s3Config,
  };
  // A blank plan means Free; a value left on Convex from an earlier run would
  // otherwise keep granting the old plan there.
  const staleConvexEnv = SELF_HOSTED_PLAN ? [] : ["SELF_HOSTED_PLAN"];

  if (useLocal) {
    // For local deployments, set env vars directly on the local backend.
    // `convex env` has no --local flag; it targets the local deployment
    // through CONVEX_DEPLOYMENT, which .env.local now holds.
    console.log(
      `\n${chalk.bold("Setting environment variables on local Convex deployment...")}`,
    );
    try {
      for (const [name, value] of Object.entries(convexEnv)) {
        await execFileAsync("npx", ["convex", "env", "set", name, value]);
      }
      for (const name of staleConvexEnv) {
        await execFileAsync("npx", ["convex", "env", "remove", name]);
      }
      console.log(
        chalk.green("✓ Environment variables set on local Convex deployment"),
      );
    } catch {
      console.log(
        chalk.yellow(
          "⚠️  Could not set env vars on local deployment. You can set them manually with:",
        ),
      );
      console.log(
        `   npx convex env set <NAME> <VALUE> (for ${Object.keys(convexEnv).join(", ")})`,
      );
      if (staleConvexEnv.length > 0) {
        console.log(
          `   npx convex env remove <NAME> (for ${staleConvexEnv.join(", ")})`,
        );
      }
    }
  } else {
    // Configure Convex Dashboard for cloud deployments
    await configureConvexDashboard(convexEnv, staleConvexEnv);
  }

  const devCommand = useLocal ? "pnpm run dev:local" : "pnpm run dev";

  console.log(`\n${chalk.green.bold("🎉 Setup completed successfully!")}`);
  console.log("\nNext steps:");
  console.log(`1. Review your ${chalk.bold(".env.local")} file`);
  console.log(`2. Start the development server: ${chalk.bold(devCommand)}`);
  console.log(`3. Visit: ${chalk.bold("http://localhost:3000")}`);
  console.log(
    "\nFor an unbilled plan, set SELF_HOSTED_MODE=true and SELF_HOSTED_PLAN in .env.local and on Convex.",
  );
  console.log(
    `Ask mode works now. To add Agent mode, file uploads or search, fill in section 3 of ${chalk.bold(".env.local")}.`,
  );
  if (!OPENAI_API_KEY) {
    console.log(
      chalk.yellow(
        "\nOPENAI_API_KEY is blank, so security requests are refused more often.",
      ),
    );
  }
  if (useLocal) {
    console.log(
      `\n${chalk.cyan("Note:")} Local Convex deployment runs as a subprocess of the dev command.`,
    );
    console.log(
      "To stop using local deployments, run: npx convex disable-local-deployments",
    );
  }
}

main().catch(console.error);
