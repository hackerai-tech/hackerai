import { config } from "dotenv";
import { resolve } from "path";
import { Template, defaultBuildLogger } from "e2b";
import { template } from "./template";
import { CURRENT_E2B_SANDBOX_VERSION } from "../lib/ai/tools/utils/e2b-sandbox-version";
import { CLOUD_WORKSPACE_TEMPLATE_RESOURCES } from "../lib/ai/tools/utils/e2b-workspace-size";

config({ path: resolve(__dirname, "../.env.local") });

async function main() {
  await Template.build(template, "terminal-agent-sandbox-dev", {
    tags: ["default", CURRENT_E2B_SANDBOX_VERSION],
    skipCache: true,
    ...CLOUD_WORKSPACE_TEMPLATE_RESOURCES,
    onBuildLogs: defaultBuildLogger(),
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
