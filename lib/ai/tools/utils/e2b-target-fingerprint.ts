import { createHash } from "node:crypto";
import type { E2BCluster } from "./e2b-cluster";

/** Preserve the existing cluster/target hash domain for cross-phase correlation.
 * Invalid inputs or hashing failures yield null; matching hashes do not validate identity.
 */
export function fingerprintE2BTarget(
  cluster: E2BCluster | null,
  sandboxId: string | null | undefined,
): string | null {
  if (
    !cluster ||
    typeof sandboxId !== "string" ||
    !/^[a-z0-9][a-z0-9-]{0,127}$/i.test(sandboxId)
  )
    return null;
  try {
    // Preserve the existing connect namespace so requested and validated
    // observations can be correlated; equality alone does not validate identity.
    return createHash("sha256")
      .update(`e2b-connect:v1:${cluster}:${sandboxId}`)
      .digest("hex");
  } catch {
    return null;
  }
}
