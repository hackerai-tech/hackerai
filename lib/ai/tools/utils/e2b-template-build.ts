import { Template, type ConnectionOpts } from "@e2b/code-interpreter";
import { CURRENT_E2B_SANDBOX_VERSION } from "./e2b-sandbox-version";

/** Pin creation to one build and derive its generation from the same tag snapshot. */
export async function resolveE2BTemplateBuild(
  template: string,
  options?: ConnectionOpts,
) {
  const [name, tag = "default"] = template.split(":");
  const tags = await Template.getTags(name, {
    ...options,
    requestTimeoutMs: 10_000,
  });
  const buildId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(tag)
    ? tag
    : tags.find((entry) => entry.tag === tag)?.buildId;
  if (!buildId) throw new Error("E2B template tag has no verified build");

  // A missing generation tag keeps legacy v12 creation working. A failed
  // lookup must propagate instead of guessing the image generation.
  const currentBuild = tags.find(
    (entry) => entry.tag === CURRENT_E2B_SANDBOX_VERSION,
  )?.buildId;
  return {
    template: `${name}:${buildId}`,
    version: buildId === currentBuild ? CURRENT_E2B_SANDBOX_VERSION : "v12",
  };
}
