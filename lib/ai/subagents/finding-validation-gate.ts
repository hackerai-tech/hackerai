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

const decodeSafeParamName = (part: string): string[] => {
  const eqIndex = part.indexOf("=");
  if (eqIndex <= 0) return [];
  let decoded: string;
  try {
    decoded = decodeURIComponent(part.slice(0, eqIndex));
  } catch {
    return [];
  }
  return /^[\w.[\]-]+$/.test(decoded) ? [decoded] : [];
};

/** Keep parameter names but drop their values, which often hold the payload. */
export const withoutPayloadValues = (location: string): string => {
  const [path, ...query] = location.split("#")[0].split("?");
  const names = query.join("?").split("&").flatMap(decodeSafeParamName);
  return names.length > 0 ? `${path}?${names.join("&")}` : path;
};

const EMBEDDED_URL_PATTERN = /\bhttps?:\/\/[^\s<>"'`)]+/gi;
const TRAILING_PUNCTUATION = /[.,;:!?]+$/;

/** Strip query values from URLs inside free-text titles without truncating prose. */
export const redactEmbeddedUrls = (text: string): string =>
  text.replace(EMBEDDED_URL_PATTERN, (match) => {
    const trailing = match.match(TRAILING_PUNCTUATION)?.[0] ?? "";
    const rawUrl = trailing ? match.slice(0, -trailing.length) : match;
    return `${withoutPayloadValues(rawUrl)}${trailing}`;
  });

/** Without a CWE or known category, the title keeps unrelated findings apart. */
export const findingWeaknessClass = ({
  cwe,
  title,
}: Pick<CheckedFinding, "cwe" | "title">): string => {
  const normalizedCwe = cwe
    ? normalizeText(cwe).replace(/^cwe-0*(\d+)$/, "cwe-$1")
    : "";
  if (normalizedCwe) return normalizedCwe;
  const sanitizedTitle = redactEmbeddedUrls(title);
  const category = deriveFindingCategory({ title: sanitizedTitle });
  return category === "other" ? normalizeText(sanitizedTitle) : category;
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
  const trimmedTarget = target.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmedTarget)) {
    return normalizeText(trimmedTarget);
  }
  const authority = trimmedTarget.split(/[/?#]/)[0];
  const bare =
    /[.:]/.test(authority) || authority.toLowerCase() === "localhost"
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
