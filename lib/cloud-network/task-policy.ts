import { createHash } from "node:crypto";
import { z } from "zod";
import type { E2BCluster } from "@/lib/ai/tools/utils/e2b-cluster";
import {
  DEFAULT_NETWORK_POLICY,
  normalizeNetworkPolicy,
  type NetworkPolicy,
} from "./policy";
import {
  desiredE2BNetwork,
  hasDesiredEgressProxy,
  type ManagedEgress,
} from "./managed-egress";
import {
  CLOUD_TASK_NETWORK_LIMITATIONS_COPY,
  CLOUD_TASK_NETWORK_MODES,
  DEFAULT_TASK_NETWORK_POLICY,
  MAX_TASK_NETWORK_DESTINATION_LENGTH,
  MAX_TASK_NETWORK_DESTINATIONS,
  type CloudTaskNetworkMode,
  type IsolatedTaskNetworkMode,
  type TaskDestinationKind,
  type TaskNetworkPolicy,
} from "./task-types";

export {
  CLOUD_TASK_NETWORK_LIMITATIONS_COPY,
  CLOUD_TASK_NETWORK_MODES,
  DEFAULT_TASK_NETWORK_POLICY,
  MAX_TASK_NETWORK_DESTINATION_LENGTH,
  MAX_TASK_NETWORK_DESTINATIONS,
  type CloudTaskNetworkMode,
  type IsolatedTaskNetworkMode,
  type TaskDestinationKind,
  type TaskNetworkPolicy,
};

/**
 * Non-overridable IPv4 ranges enforced in E2B `network.denyOut` on isolated
 * Cloud task sandboxes, even in `internet` mode.
 *
 * `0.0.0.0/8` is rejected by E2B's provider API (`invalid denied CIDR`), so
 * it is enforced in user allowlist validation (`MANDATORY_DENY_VALIDATION_CIDRS`)
 * while the remaining eight ranges are sent in `denyOut`.
 *
 * RFC 5737 documentation/test nets (`192.0.2.0/24`, `198.51.100.0/24`,
 * `203.0.113.0/24`) are intentionally NOT in this list so controlled harmless
 * test endpoints remain usable.
 */
export const MANDATORY_DENY_OUT = [
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "224.0.0.0/4",
  "240.0.0.0/4",
] as const;

const MANDATORY_DENY_VALIDATION_CIDRS = [
  "0.0.0.0/8",
  ...MANDATORY_DENY_OUT,
] as const;

const BLOCKED_EXACT_HOSTNAMES = new Set([
  "localhost",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
  "instance-data.ec2.internal",
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".home.arpa",
] as const;

export const taskNetworkPolicyInputSchema = z
  .object({
    mode: z.enum(CLOUD_TASK_NETWORK_MODES),
    allow: z
      .array(z.string().max(MAX_TASK_NETWORK_DESTINATION_LENGTH))
      .max(MAX_TASK_NETWORK_DESTINATIONS)
      .default([]),
  })
  .strict();

export function isIsolatedTaskNetworkMode(
  mode: CloudTaskNetworkMode,
): mode is IsolatedTaskNetworkMode {
  return mode !== "workspace_default";
}

function parseIPv4ToUint32(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part) || String(Number(part)) !== part) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    value = ((value << 8) | octet) >>> 0;
  }
  return value >>> 0;
}

function parseCidrRange(cidr: string): { start: number; end: number } | null {
  const slashIdx = cidr.indexOf("/");
  if (slashIdx === -1) {
    const ip = parseIPv4ToUint32(cidr);
    return ip === null ? null : { start: ip, end: ip };
  }
  const ipStr = cidr.slice(0, slashIdx);
  const prefixStr = cidr.slice(slashIdx + 1);
  if (!/^\d{1,2}$/.test(prefixStr) || String(Number(prefixStr)) !== prefixStr) {
    return null;
  }
  const prefix = Number(prefixStr);
  if (prefix < 0 || prefix > 32) return null;
  const ip = parseIPv4ToUint32(ipStr);
  if (ip === null) return null;
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  const start = (ip & mask) >>> 0;
  const end = (start | (~mask >>> 0)) >>> 0;
  return { start, end };
}

const MANDATORY_DENY_RANGES = MANDATORY_DENY_VALIDATION_CIDRS.map((cidr) => {
  const parsed = parseCidrRange(cidr);
  if (!parsed) throw new Error(`Invalid mandatory deny CIDR: ${cidr}`);
  return parsed;
});

function rangesOverlap(
  a: { start: number; end: number },
  b: { start: number; end: number },
): boolean {
  return a.start <= b.end && b.start <= a.end;
}

export function cidrOverlapsMandatoryDeny(ipv4OrCidr: string): boolean {
  const range = parseCidrRange(ipv4OrCidr);
  if (!range) return true;
  return MANDATORY_DENY_RANGES.some((denied) => rangesOverlap(range, denied));
}

function isBlockedHostname(host: string): boolean {
  const bare = host.startsWith("*.") ? host.slice(2) : host;
  if (BLOCKED_EXACT_HOSTNAMES.has(bare)) return true;
  return BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => bare.endsWith(suffix));
}

export function classifyTaskDestination(dest: string): TaskDestinationKind {
  if (dest.includes("/")) return "cidr";
  if (dest.startsWith("*.")) return "wildcard";
  if (parseIPv4ToUint32(dest) !== null) return "ipv4";
  return "hostname";
}

/**
 * Validate and canonicalize one destination entry (hostname, `*.domain`, IPv4,
 * or IPv4 CIDR) while rejecting URLs, ports, IPv6, internal/metadata hosts, and
 * any IPv4 address or CIDR overlapping mandatory private/link-local deny ranges.
 */
export function normalizeTaskDestination(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_TASK_NETWORK_DESTINATION_LENGTH) {
    throw new Error(
      "Use a valid hostname, wildcard, IPv4 address, or IPv4 CIDR without URLs or ports.",
    );
  }
  if (/[\s/@?#\\%:]/.test(trimmed.replace(/\/\d{1,2}$/, ""))) {
    throw new Error(
      "Use a valid hostname, wildcard, IPv4 address, or IPv4 CIDR. URLs and ports are not supported.",
    );
  }
  if (trimmed.includes(":") || trimmed.startsWith("[")) {
    throw new Error("IPv6 is not supported by this setting.");
  }

  // Reuse base canonicalization from workspace network policy first.
  const baseNormalized = normalizeNetworkPolicy({
    mode: "restricted",
    allow: [trimmed],
  }).allow[0];

  const kind = classifyTaskDestination(baseNormalized);
  if (kind === "ipv4" || kind === "cidr") {
    if (cidrOverlapsMandatoryDeny(baseNormalized)) {
      throw new Error(
        "Private, loopback, link-local, metadata, and reserved IP ranges cannot be allowed.",
      );
    }
    return baseNormalized;
  }

  if (isBlockedHostname(baseNormalized)) {
    throw new Error(
      "Local, internal, and cloud metadata hostnames cannot be allowed.",
    );
  }

  return baseNormalized;
}

/**
 * Determine whether `candidate` is permitted by an allowlist `allowedList`.
 * Supports exact matches, wildcard parent domains (`*.example.com` matches
 * `api.example.com` and `*.sub.example.com`), and IPv4 CIDR containment.
 */
export function isDestinationCoveredByAllowlist(
  candidate: string,
  allowedList: readonly string[],
): boolean {
  const candidateKind = classifyTaskDestination(candidate);
  const candidateRange =
    candidateKind === "ipv4" || candidateKind === "cidr"
      ? parseCidrRange(candidate)
      : null;

  for (const allowed of allowedList) {
    if (allowed === candidate) return true;
    const allowedKind = classifyTaskDestination(allowed);

    if (
      allowedKind === "wildcard" &&
      (candidateKind === "hostname" || candidateKind === "wildcard")
    ) {
      const suffix = allowed.slice(1); // ".example.com"
      const candidateBare =
        candidateKind === "wildcard" ? candidate.slice(2) : candidate;
      if (
        candidateBare.endsWith(suffix) &&
        candidateBare.length > suffix.length
      ) {
        return true;
      }
    }

    if (candidateRange && (allowedKind === "ipv4" || allowedKind === "cidr")) {
      const allowedRange = parseCidrRange(allowed);
      if (
        allowedRange &&
        candidateRange.start >= allowedRange.start &&
        candidateRange.end <= allowedRange.end
      ) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Compute which isolated per-task modes are allowed within the user's
 * applicable workspace and account limits.
 *
 * - Default/unrestricted workspace -> all 4 isolated modes available.
 * - Restricted workspace -> `offline`, `restricted` (subset of workspace allow),
 *   and `ask_before_connecting` (approvals capped to workspace allow).
 * - Offline workspace -> `offline` only (cannot expand past offline workspace).
 */
export function computeAllowedTaskModes(
  workspacePolicy: NetworkPolicy,
  managedEgress?: ManagedEgress | null,
): {
  allowedModes: CloudTaskNetworkMode[];
  cappedByWorkspace: boolean;
  cappedByManagedEgress: boolean;
} {
  const cappedByManagedEgress = Boolean(
    managedEgress && managedEgress.destinations !== "*",
  );
  if (workspacePolicy.mode === "offline") {
    return {
      allowedModes: ["workspace_default", "offline"],
      cappedByWorkspace: true,
      cappedByManagedEgress,
    };
  }
  if (workspacePolicy.mode === "restricted") {
    return {
      allowedModes: [
        "workspace_default",
        "restricted",
        "offline",
        "ask_before_connecting",
      ],
      cappedByWorkspace: true,
      cappedByManagedEgress,
    };
  }
  return {
    allowedModes: [
      "workspace_default",
      "internet",
      "restricted",
      "offline",
      "ask_before_connecting",
    ],
    cappedByWorkspace: false,
    cappedByManagedEgress,
  };
}

/**
 * Validate and normalize a user-requested per-task network policy against
 * mandatory restrictions, workspace limits, and managed-egress account limits.
 */
export function normalizeTaskNetworkPolicy(
  input: unknown,
  options: {
    workspacePolicy?: NetworkPolicy | null;
    managedEgress?: ManagedEgress | null;
  } = {},
): TaskNetworkPolicy {
  const parsed = taskNetworkPolicyInputSchema.safeParse(input);
  if (!parsed.success) {
    throw new Error(
      "Choose a valid task network mode and at most 100 destinations.",
    );
  }
  const workspacePolicy = options.workspacePolicy
    ? normalizeNetworkPolicy(options.workspacePolicy)
    : DEFAULT_NETWORK_POLICY;
  const { allowedModes } = computeAllowedTaskModes(
    workspacePolicy,
    options.managedEgress,
  );

  if (!allowedModes.includes(parsed.data.mode)) {
    throw new Error(
      "This network mode exceeds your current workspace network limit.",
    );
  }

  if (
    parsed.data.mode === "workspace_default" ||
    parsed.data.mode === "internet" ||
    parsed.data.mode === "offline"
  ) {
    return { mode: parsed.data.mode, allow: [] };
  }

  const normalizedAllow = [
    ...new Set(
      parsed.data.allow.map((entry) => normalizeTaskDestination(entry)),
    ),
  ].sort();

  if (parsed.data.mode === "restricted" && normalizedAllow.length === 0) {
    throw new Error(
      "Add at least one allowed destination for Restricted mode, or choose Offline.",
    );
  }

  for (const dest of normalizedAllow) {
    assertDestinationWithinLimits(dest, workspacePolicy, options.managedEgress);
  }

  return {
    mode: parsed.data.mode,
    allow: normalizedAllow,
  };
}

/**
 * Verify a single destination (at task start or during `ask_before_connecting`
 * approval) against mandatory deny rules, workspace policy limits, and
 * managed-egress operator limits.
 */
export function assertDestinationWithinLimits(
  rawDestination: string,
  workspacePolicy: NetworkPolicy,
  managedEgress?: ManagedEgress | null,
): string {
  const dest = normalizeTaskDestination(rawDestination);

  if (workspacePolicy.mode === "offline") {
    throw new Error(
      "Workspace network policy is set to No internet, so outbound destinations cannot be approved.",
    );
  }
  if (
    workspacePolicy.mode === "restricted" &&
    !isDestinationCoveredByAllowlist(dest, workspacePolicy.allow)
  ) {
    throw new Error(
      "This destination is outside your workspace allowed destinations list.",
    );
  }
  if (
    managedEgress &&
    managedEgress.destinations !== "*" &&
    !isDestinationCoveredByAllowlist(dest, managedEgress.destinations)
  ) {
    throw new Error(
      "This destination is outside your account managed network allowlist.",
    );
  }

  return dest;
}

export type TaskE2BNetworkConfig = {
  allowOut: string[];
  denyOut: string[];
  egressProxy?: {
    address: string;
    username: string;
    password: string;
  };
  exposeLocalhostPorts: false;
  /** Set only on limited tasks. E2B fixes this when the sandbox is created. */
  allowPublicTraffic?: false;
};

/** Tasks whose own internet access is limited or off. */
export function isLimitedTaskNetworkPolicy(
  policy: TaskNetworkPolicy | null | undefined,
): boolean {
  return (
    policy?.mode === "offline" ||
    policy?.mode === "restricted" ||
    policy?.mode === "ask_before_connecting"
  );
}

/**
 * Compute the COMPLETE atomic E2B `network` object for an isolated task
 * sandbox. Every `Sandbox.create` and `sandbox.updateNetwork` call MUST send
 * this full object because E2B replaces the entire network configuration on
 * update.
 *
 * Guarantees:
 * - Preserves `MANDATORY_DENY_OUT` on every mode and every update.
 * - Preserves attributed `egressProxy` routing when managed egress is active.
 * - Sets `exposeLocalhostPorts: false` to prevent localhost port exposure.
 * - Gives limited tasks no public address, so only our own SDK calls reach them.
 */
export function desiredTaskE2BNetwork(
  policy: TaskNetworkPolicy,
  egress: ManagedEgress | null,
  approvedDestinations: readonly string[] = [],
): TaskE2BNetworkConfig {
  if (policy.mode === "workspace_default") {
    throw new Error(
      "desiredTaskE2BNetwork only applies to isolated per-task policies.",
    );
  }

  if (policy.mode === "offline") {
    const base = desiredE2BNetwork({ mode: "offline", allow: [] }, egress);
    return {
      ...base,
      allowOut: [],
      denyOut: ["0.0.0.0/0"],
      exposeLocalhostPorts: false,
      allowPublicTraffic: false,
    };
  }

  if (policy.mode === "internet") {
    const base = desiredE2BNetwork({ mode: "unrestricted", allow: [] }, egress);
    const denyOut = [
      ...new Set([...base.denyOut, ...MANDATORY_DENY_OUT]),
    ].sort();
    return {
      ...base,
      allowOut: [...base.allowOut].sort(),
      denyOut,
      exposeLocalhostPorts: false,
    };
  }

  // `restricted` or `ask_before_connecting`
  const combinedAllow = [
    ...new Set([
      ...policy.allow,
      ...(policy.mode === "ask_before_connecting" ? approvedDestinations : []),
    ]),
  ]
    .map((entry) => normalizeTaskDestination(entry))
    .sort();

  if (combinedAllow.length === 0) {
    // Starts completely denied until explicit approval grants a destination.
    const base = desiredE2BNetwork({ mode: "offline", allow: [] }, egress);
    return {
      ...base,
      allowOut: [],
      denyOut: ["0.0.0.0/0"],
      exposeLocalhostPorts: false,
      allowPublicTraffic: false,
    };
  }

  const base = desiredE2BNetwork(
    { mode: "restricted", allow: combinedAllow },
    egress,
  );
  const denyOut = [...new Set([...base.denyOut, "0.0.0.0/0"])].sort();
  return {
    ...base,
    allowOut: [...base.allowOut].sort(),
    denyOut,
    exposeLocalhostPorts: false,
    allowPublicTraffic: false,
  };
}

function sameSortedStrings(
  a: readonly string[] | undefined,
  b: readonly string[],
) {
  const sa = [...(a ?? [])].sort();
  const sb = [...b].sort();
  if (sa.length !== sb.length) return false;
  for (let i = 0; i < sa.length; i += 1) {
    if (sa[i] !== sb[i]) return false;
  }
  return true;
}

type ProviderNetworkReadback =
  | {
      allowOut?: string[];
      denyOut?: string[];
      egressProxy?: { address: string; username?: string };
      rules?: Record<string, unknown>;
      allowPublicTraffic?: boolean;
    }
  | null
  | undefined;

/**
 * Fail-closed verification that E2B's live `sandbox.getInfo().network` matches
 * the exact desired isolated task network configuration and egress routing.
 */
export function verifyTaskNetworkReadback(
  actual: ProviderNetworkReadback,
  expected: TaskE2BNetworkConfig,
  egress: ManagedEgress | null,
  cluster: E2BCluster,
): boolean {
  if (!actual) return false;
  if (Object.keys(actual.rules ?? {}).length > 0) return false;
  if (!hasDesiredEgressProxy(actual.egressProxy, egress, cluster)) {
    return false;
  }
  if (!sameSortedStrings(actual.allowOut, expected.allowOut)) {
    return false;
  }
  if (!sameSortedStrings(actual.denyOut, expected.denyOut)) {
    return false;
  }
  if (
    expected.allowPublicTraffic === false &&
    actual.allowPublicTraffic !== false
  ) {
    return false;
  }
  return true;
}

/**
 * Server-side web tools (`web_search`, `open_url`) run on the worker rather
 * than inside E2B. Disable them whenever the isolated task restricts or
 * disables outbound internet so the Agent cannot bypass task network limits.
 */
export function shouldDisableServerWebToolsForTaskPolicy(
  policy: TaskNetworkPolicy | null | undefined,
): boolean {
  return isLimitedTaskNetworkPolicy(policy);
}

/** Opaque, non-reversible correlation key for PostHog funnels and joins. */
export function computeOpaqueTaskKey(chatId: string, runId?: string): string {
  return `tn_${createHash("sha256")
    .update(`hac-361:task-key:v1:${chatId}:${runId ?? "chat"}`)
    .digest("hex")
    .slice(0, 24)}`;
}

export function toCountBucket(
  count: number,
): "0" | "1" | "2_5" | "6_20" | "21_plus" {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count === 1) return "1";
  if (count <= 5) return "2_5";
  if (count <= 20) return "6_20";
  return "21_plus";
}
