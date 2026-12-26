import { deriveFindingCategory } from "@/lib/findings/category";
import type { CreateVulnerabilityReportInput } from "@/lib/findings/validation";
import { normalizeNoteTarget } from "@/lib/notes/policy";
import type { AgentPermissionMode, SubscriptionTier } from "@/types/chat";
import type { vulnerabilitySeveritySchema } from "./contracts";
import type { z } from "zod";

export const FINDING_INDEPENDENT_CHECK_FLAG = "finding_independent_check_v1";
export const FINDING_VALIDATION_MAX_COST_DOLLARS = 0.5;
export const FINDING_VALIDATION_MAX_AUTO_PER_RUN = 2;

type CheckedFinding = Pick<
  CreateVulnerabilityReportInput,
  "title" | "target" | "endpoint" | "cwe"
>;

const normalizeText = (value: string): string =>
  value.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ");

/** Without a CWE or known category, the title keeps unrelated findings apart. */
export const findingWeaknessClass = ({
  cwe,
  title,
}: Pick<CheckedFinding, "cwe" | "title">): string => {
  const normalizedCwe = cwe ? normalizeText(cwe) : "";
  if (normalizedCwe) return normalizedCwe;
  const category = deriveFindingCategory({ title });
  return category === "other" ? normalizeText(title) : category;
};

const urlHost = (value: string): string | undefined => {
  if (!/^https?:\/\//i.test(value)) return undefined;
  try {
    const url = new URL(value);
    const hostname = url.hostname.replace(/\.$/, "");
    return url.port ? `${hostname}:${url.port}` : hostname;
  } catch {
    return undefined;
  }
};

const canonicalizeBareAuthority = (authority: string): string => {
  const portMatch = authority.match(/^(\[[^\]]+\]|[^:]+):(\d+)$/);
  if (!portMatch) return authority;
  const port = String(Number(portMatch[2]));
  return port === "80" || port === "443"
    ? portMatch[1]
    : `${portMatch[1]}:${port}`;
};

/** An absolute endpoint names the real host; otherwise read it from the target. */
const findingHost = ({
  target,
  endpoint,
}: Pick<CheckedFinding, "target" | "endpoint">): string => {
  const host = urlHost(endpoint ?? "") ?? urlHost(target);
  if (host) return host;
  const authority = target.trim().split(/[/?#]/)[0];
  const bare = /[.:]/.test(authority)
    ? normalizeNoteTarget(authority)
    : undefined;
  // Local paths and descriptions have no host, so compare them whole.
  return bare?.ok
    ? canonicalizeBareAuthority(bare.target)
    : normalizeText(target);
};

/** One automatic check covers the same weakness across a host's endpoints. */
export const findingCheckKey = (finding: CheckedFinding): string =>
  JSON.stringify([findingHost(finding), findingWeaknessClass(finding)]);

export type AutomaticFindingCheckSkipReason =
  | "unsupported_report"
  | "severity"
  | "free_plan"
  | "ask_approval"
  | "disabled_by_user"
  | "repeated_occurrence"
  | "same_weakness_on_host"
  | "run_limit";

/** Decide, without a model call, whether a saved finding gets an automatic check. */
export const decideAutomaticFindingCheck = ({
  toolName,
  finding,
  severity,
  subscription,
  permissionMode,
  autoCheckEnabled,
  repeatedOccurrence,
  startedCheckKeys,
}: {
  toolName: string;
  finding: CheckedFinding;
  severity: z.infer<typeof vulnerabilitySeveritySchema>;
  subscription: SubscriptionTier;
  permissionMode: AgentPermissionMode;
  /** The user's setting for automatic checks. */
  autoCheckEnabled: boolean;
  /** The save only recorded another sighting of an existing finding. */
  repeatedOccurrence: boolean;
  /** Keys of the automatic checks already started in this run. */
  startedCheckKeys: readonly string[];
}):
  | { eligible: true; key: string }
  | { eligible: false; reason: AutomaticFindingCheckSkipReason } => {
  const skip = (reason: AutomaticFindingCheckSkipReason) => ({
    eligible: false as const,
    reason,
  });
  if (toolName !== "create_vulnerability_report")
    return skip("unsupported_report");
  if (severity !== "high" && severity !== "critical") return skip("severity");
  if (subscription === "free") return skip("free_plan");
  if (permissionMode === "ask_approval") return skip("ask_approval");
  if (!autoCheckEnabled) return skip("disabled_by_user");
  if (repeatedOccurrence) return skip("repeated_occurrence");
  const key = findingCheckKey(finding);
  if (startedCheckKeys.includes(key)) return skip("same_weakness_on_host");
  if (startedCheckKeys.length >= FINDING_VALIDATION_MAX_AUTO_PER_RUN)
    return skip("run_limit");
  return { eligible: true, key };
};
