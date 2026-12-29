import { config } from "dotenv";
import { defineConfig } from "@trigger.dev/sdk";
import { additionalPackages } from "@trigger.dev/build/extensions/core";
import packageJson from "./package.json";

if (process.env.NODE_ENV !== "production") {
  config({ path: ".env.local" });
}

export default defineConfig({
  project: process.env.TRIGGER_PROJECT_ID!,
  // centrifuge-js relies on globalThis.WebSocket, which is only stable on
  // Node 22+. The default "node" runtime is older and would throw
  // "WebSocket constructor not found" when CentrifugoSandbox connects.
  runtime: "node-22",
  logLevel: "log",
  // Default ceiling; agent-long overrides this with its own runtime budget
  // and reserves time for cleanup before Trigger.dev stops the worker.
  maxDuration: 4 * 60 * 60,
  // A machine that waits for its next run already starts a fresh process and
  // loads the code the last run used, so the next message skips that load.
  // Keep the limit at exactly 1: with more, runs of different people would
  // share one process and its memory.
  // A value copied from process.env while a module loads can be one run old,
  // so deploy after changing a key.
  // To switch the early load off without a deploy, set
  // TRIGGER_PRELOAD_DISABLED=1 in Trigger.dev's environment variables.
  processKeepAlive: { enabled: true, maxExecutionsPerProcess: 1 },
  retries: {
    enabledInDev: false,
    default: {
      maxAttempts: 3,
      minTimeoutInMs: 1000,
      maxTimeoutInMs: 10000,
      factor: 2,
      randomize: true,
    },
  },
  dirs: ["./trigger"],
  build: {
    autoDetectExternal: true,
    keepNames: true,
    minify: false,
    // Native modules that must be installed at deploy time, not bundled.
    // @e2b/code-interpreter is pure JS and intentionally NOT listed here —
    // bundling it lets esbuild convert chalk's ESM to CJS inline, avoiding
    // the ERR_REQUIRE_ESM crash that occurs when Docker installs it via npm.
    external: ["node-pty", "sharp"],
    extensions: [
      additionalPackages({
        // AI SDK's guarded download uses createRequire("undici"), which the
        // bundler cannot discover. Install the same pinned version as the app.
        packages: [
          "node-pty",
          "sharp",
          `undici@${packageJson.dependencies.undici}`,
        ],
      }),
    ],
  },
});
