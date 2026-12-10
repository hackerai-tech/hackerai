import { config } from "dotenv";
import { resolve } from "path";
import {
  FlooSandboxClient,
  requireFlooSandboxConfig,
} from "../lib/ai/tools/utils/floo-sandbox";
import { template, templateDockerfile } from "./template";

config({ path: resolve(__dirname, "../.env.local") });

/**
 * Pre-build the production Floo sandbox image, modeled on e2b/build.prod.ts.
 * Floo builds the image from the Dockerfile on first use either way; running
 * this after a docker/Dockerfile change keeps new Floo sandboxes from paying
 * the build on creation. Requires FLOO_KEY (or FLOO_API_KEY) in .env.local.
 *
 * Run with: npx tsx floo/build.prod.ts
 */
async function main() {
  const client = new FlooSandboxClient(requireFlooSandboxConfig());
  await client.appId(template.appName);
  await client.buildImage(templateDockerfile());
  console.log(
    `Floo sandbox image for "${template.name}" is built (workdir ${template.workdir})`,
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
