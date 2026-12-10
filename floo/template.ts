import { readFileSync } from "fs";
import { resolve } from "path";

/**
 * The Floo counterpart of e2b/template.ts: the same sandbox image (the
 * shared docker/Dockerfile) and the same workdir, described the way Floo
 * takes it. Floo has no template registry to build into: an image is built
 * from its Dockerfile text by the sandbox API itself (see
 * FlooSandboxClient.buildImage in lib/ai/tools/utils/floo-sandbox.ts), and
 * sandboxes are created under a named Floo app.
 */
export const template = {
  /** Floo app that owns these sandboxes (App.lookup name in the SDK). */
  appName: "terminal-agent-sandbox",
  /** Alias parity with the E2B template the app uses today. */
  name: "terminal-agent-sandbox",
  fileContextPath: resolve(__dirname, "../docker"),
  dockerfilePath: resolve(__dirname, "../docker/Dockerfile"),
  workdir: "/home/user",
};

/** The Dockerfile text the Floo image call builds and create runs. */
export function templateDockerfile(): string {
  return readFileSync(template.dockerfilePath, "utf8");
}
