import { createHash } from "node:crypto";
import { z } from "zod";
import type { E2BCluster } from "@/lib/ai/tools/utils/e2b-cluster";
import { e2bNetwork, type NetworkPolicy } from "./policy";
import {
  ATTRIBUTED_USERNAME_PREFIX,
  parseEgressAttribution,
  type EgressAttributionConfig,
  type RegionAttribution,
} from "./egress-attribution";

/**
 * Server-managed E2B egress, enabled for every account or for exact pilot
 * accounts. Configuration is read from server-only environment variables and
 * never stored in, or returned with, the user's saved network settings.
 */

/**
 * E2B clusters HackerAI can tunnel through a managed proxy. Every other cluster
 * always uses E2B's direct egress. Only HackerAI writes proxies to its
 * workspaces, so a proxy found on a direct-egress workspace is a retired
 * HackerAI identity and is cleared in place rather than rejected.
 */
export const MANAGED_EGRESS_CLUSTERS = [
  "eu",
  "us",
] as const satisfies readonly E2BCluster[];
export type ManagedEgressCluster = (typeof MANAGED_EGRESS_CLUSTERS)[number];

/**
 * Clusters whose proxy is HackerAI's own host: one shared address, with
 * per-workspace attribution, a telemetry collector and a health monitor. A
 * foreign proxy on these workspaces is rejected, never replaced.
 */
export const OWNED_PROXY_CLUSTERS = [
  "eu",
] as const satisfies readonly ManagedEgressCluster[];
export type OwnedProxyCluster = (typeof OWNED_PROXY_CLUSTERS)[number];
export const isOwnedProxyCluster = (
  cluster: E2BCluster,
): cluster is OwnedProxyCluster =>
  (OWNED_PROXY_CLUSTERS as readonly E2BCluster[]).includes(cluster);

/**
 * Clusters served by a pool of third-party static IPs that share one login,
 * each account pinned to one address. The provider cannot verify attributed
 * credentials and has no HackerAI collector, so these clusters have neither.
 * Every pool address, the retired US proxy and a disenrolled account's former
 * address are HackerAI identities: a mismatching proxy is rewritten in place
 * (to this account's address, or cleared for direct egress), never rejected.
 */
const POOL_CLUSTERS = ["us"] as const satisfies readonly ManagedEgressCluster[];
type PoolCluster = (typeof POOL_CLUSTERS)[number];
export const isPoolCluster = (cluster: E2BCluster): cluster is PoolCluster =>
  (POOL_CLUSTERS as readonly E2BCluster[]).includes(cluster);

/**
 * The managed clusters whose proxy is in use, from the comma-separated
 * E2B_MANAGED_EGRESS_CLUSTERS. Unset or empty pauses managed egress: every
 * cluster uses E2B's direct egress and its HackerAI proxies are cleared in
 * place. An unknown entry throws rather than silently dropping a region.
 */
export function proxiedEgressClusters(
  env: NodeJS.ProcessEnv = process.env,
): ManagedEgressCluster[] {
  const entries = (env.E2B_MANAGED_EGRESS_CLUSTERS ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (
    !entries.every((entry): entry is ManagedEgressCluster =>
      (MANAGED_EGRESS_CLUSTERS as readonly string[]).includes(entry),
    )
  )
    throw new ManagedEgressUnavailableError();
  return [...new Set(entries)];
}
export const isManagedEgressCluster = (
  cluster: E2BCluster,
  env: NodeJS.ProcessEnv = process.env,
): cluster is ManagedEgressCluster =>
  (proxiedEgressClusters(env) as readonly E2BCluster[]).includes(cluster);

type EgressProxy = { address: string; username: string; password: string };
/**
 * `"*"` is general egress: the saved policy maps exactly as without a proxy.
 * A list is the pilot's operator hostname allowlist.
 */
type Destinations = "*" | string[];
/** Validated configuration for every proxied cluster. */
export type ManagedEgressConfig = {
  proxies: Partial<Record<ManagedEgressCluster, EgressProxy>>;
  destinations: Destinations;
  attribution: EgressAttributionConfig | null;
};
/**
 * The egress for one workspace, selected by the cluster that hosts it. `proxy`
 * is the region's shared identity; attribution may replace only its username
 * and password once the workspace's owner is confirmed.
 */
export type ManagedEgress = {
  proxy: EgressProxy;
  destinations: Destinations;
  attribution: RegionAttribution | null;
};
type ProxyReadback = { address: string; username?: string } | undefined;

/** Each owned-proxy cluster tunnels only through its own region's proxy. */
const PROXY_ENV: Record<OwnedProxyCluster, string> = {
  eu: "E2B_MANAGED_EGRESS_EU_PROXY",
};
/**
 * A pool cluster's addresses and shared login, and the optional exact
 * account-to-address pins. A new variable name, so a leftover value of the
 * retired E2B_MANAGED_EGRESS_US_PROXY is never read.
 */
const POOL_ENV: Record<PoolCluster, { pool: string; assignments: string }> = {
  us: {
    pool: "E2B_MANAGED_EGRESS_US_POOL",
    assignments: "E2B_MANAGED_EGRESS_US_ASSIGNMENTS",
  },
};
const MAX_POOL_ADDRESSES = 256;

/** Deliberately generic: never describe which value was missing or invalid. */
export class ManagedEgressUnavailableError extends Error {
  constructor() {
    super("Managed network egress is unavailable for this account.");
    this.name = "ManagedEgressUnavailableError";
  }
}

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_DESTINATIONS = 100;
const ALL_TRAFFIC = "0.0.0.0/0";

/** Lowercase multi-label DNS name with no wildcard, port, path or IP form. */
function isCanonicalDnsName(value: string) {
  const labels = value.split(".");
  return (
    value.length <= 253 &&
    labels.length >= 2 &&
    labels.every((label) => DNS_LABEL.test(label)) &&
    !/^\d+$/.test(labels[labels.length - 1]) &&
    // The URL parser also recognizes alternate numeric IP spellings.
    URL.parse(`https://${value}`)?.hostname === value
  );
}
function isCanonicalIPv4(value: string) {
  const octets = value.split(".");
  return (
    octets.length === 4 &&
    octets.every(
      (octet) =>
        /^\d{1,3}$/.test(octet) && String(+octet) === octet && +octet <= 255,
    )
  );
}
function isProxyAddress(value: string) {
  const match = /^([^:]+):(\d{1,5})$/.exec(value);
  if (!match) return false;
  const port = Number(match[2]);
  return (
    String(port) === match[2] &&
    port >= 1 &&
    port <= 65_535 &&
    (isCanonicalDnsName(match[1]) || isCanonicalIPv4(match[1]))
  );
}
const socksCredential = z
  .string()
  .min(1)
  .refine((value) => Buffer.byteLength(value, "utf8") <= 255);
const proxySchema = z
  .object({
    address: z.string().refine(isProxyAddress),
    username: socksCredential,
    password: socksCredential,
  })
  .strict();
const poolSchema = z
  .object({
    addresses: z
      .array(z.string().refine(isProxyAddress))
      .min(1)
      .max(MAX_POOL_ADDRESSES)
      .refine((list) => new Set(list).size === list.length),
    username: socksCredential,
    password: socksCredential,
  })
  .strict();

/**
 * The pool address for one account: its exact pin when listed, otherwise a
 * stable hash of the account over the pool's address order. A pin outside the
 * pool, a duplicate or malformed pin, or an invalid pool throws.
 */
function poolProxyFor(
  cluster: PoolCluster,
  userId: string,
  env: NodeJS.ProcessEnv,
): EgressProxy {
  const { addresses, username, password } = poolSchema.parse(
    JSON.parse(env[POOL_ENV[cluster].pool] ?? ""),
  );
  const pins = new Map<string, string>();
  for (const entry of (env[POOL_ENV[cluster].assignments] ?? "").split(",")) {
    if (!entry.trim()) continue;
    const match = /^\s*([^=\s]+)=([^=\s]+)\s*$/.exec(entry);
    if (!match || pins.has(match[1]) || !addresses.includes(match[2]))
      throw new Error("Invalid pool assignment");
    pins.set(match[1], match[2]);
  }
  const index =
    createHash("sha256").update(userId, "utf8").digest().readUInt32BE(0) %
    addresses.length;
  return {
    address: pins.get(userId) ?? addresses[index],
    username,
    password,
  };
}

/**
 * Whether a proxied pool cluster pins this account. Only the account named on
 * the left of an entry is matched here, so a malformed entry never enrolls
 * anyone else; poolProxyFor validates every entry for enrolled accounts.
 */
function isPinned(
  userId: string,
  clusters: ManagedEgressCluster[],
  env: NodeJS.ProcessEnv,
) {
  return clusters.some(
    (cluster) =>
      isPoolCluster(cluster) &&
      (env[POOL_ENV[cluster].assignments] ?? "")
        .split(",")
        .some((entry) => entry.split("=")[0].trim() === userId),
  );
}

/**
 * E2B_MANAGED_EGRESS_ENABLED=true enrolls every account. Unset, empty or
 * "false" keeps the exact pilot list, plus every account pinned to a proxied
 * pool address. Any other value throws: a mistyped global toggle must not
 * silently route everyone through direct egress.
 */
function isEnrolled(
  userId: string,
  clusters: ManagedEgressCluster[],
  env: NodeJS.ProcessEnv,
) {
  const enabled = env.E2B_MANAGED_EGRESS_ENABLED;
  if (enabled === "true") return true;
  if (enabled && enabled !== "false") throw new ManagedEgressUnavailableError();
  return (
    new Set(
      (env.E2B_MANAGED_EGRESS_USERS ?? "")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean),
    ).has(userId) || isPinned(userId, clusters, env)
  );
}

function parseDestinations(value = ""): Destinations {
  const destinations = value.split(",").map((entry) => entry.trim());
  // "*" is valid only alone; mixed with hostnames it is ambiguous.
  if (destinations.length === 1 && destinations[0] === "*") return "*";
  // An unset or empty list yields [""], which is rejected like any other
  // non-canonical entry.
  if (
    destinations.length > MAX_DESTINATIONS ||
    !destinations.every(isCanonicalDnsName)
  )
    throw new Error("Invalid destinations");
  return [...new Set(destinations)].sort();
}

/**
 * Returns null, without reading the proxy configuration, while no cluster is
 * proxied and for every account that is not enrolled. An enrolled account
 * needs every proxied region's proxy, and valid destinations while an owned
 * proxy is in use, whichever region it uses: missing or malformed
 * configuration throws, so a proxied region never falls back to direct egress.
 */
export function resolveManagedEgress(
  userId: string,
  env: NodeJS.ProcessEnv = process.env,
): ManagedEgressConfig | null {
  const clusters = proxiedEgressClusters(env);
  if (!clusters.length || !isEnrolled(userId, clusters, env)) return null;
  try {
    const proxies = Object.fromEntries(
      clusters.map((cluster) => [
        cluster,
        isPoolCluster(cluster)
          ? poolProxyFor(cluster, userId, env)
          : proxySchema.parse(JSON.parse(env[PROXY_ENV[cluster]] ?? "")),
      ]),
    ) as ManagedEgressConfig["proxies"];
    const attribution = parseEgressAttribution(userId, env);
    // The proxy rejects a reserved name outright, never as a shared login.
    if (
      attribution &&
      Object.values(proxies).some(({ username }) =>
        username.startsWith(ATTRIBUTED_USERNAME_PREFIX),
      )
    )
      throw new Error("Shared username uses the attributed prefix");
    return {
      proxies,
      // Pool clusters always use general egress, so the hostname list is
      // read only while one of HackerAI's own proxies is in use.
      destinations: clusters.some(isOwnedProxyCluster)
        ? parseDestinations(env.E2B_MANAGED_EGRESS_DESTINATIONS)
        : "*",
      attribution,
    };
  } catch {
    throw new ManagedEgressUnavailableError();
  }
}

/**
 * Selects the proxy of the E2B cluster that hosts the workspace. Callers pass
 * the cluster chosen by Trigger region routing or the inventory being listed,
 * never one inferred from the user or provider metadata. There is no
 * cross-region fallback. A cluster that is not proxied has no proxy for anyone.
 */
export function managedEgressForCluster(
  config: ManagedEgressConfig | null,
  cluster: E2BCluster,
): ManagedEgress | null {
  if (!config || !isManagedEgressCluster(cluster)) return null;
  const proxy = config.proxies[cluster];
  if (!proxy) throw new ManagedEgressUnavailableError();
  const { attribution } = config;
  return {
    proxy,
    // A hostname list must also be enforced on the proxy, which a third-party
    // pool cannot do, so pool clusters always use general egress.
    destinations: isPoolCluster(cluster) ? "*" : config.destinations,
    // Only HackerAI's own proxy hosts can verify attributed credentials.
    attribution:
      attribution && isOwnedProxyCluster(cluster)
        ? {
            region: cluster,
            key: attribution.keys[cluster],
            enrolled: attribution.enrolled,
          }
        : null,
  };
}

/** A saved entry covers an operator destination only by exact host or wildcard subdomain. */
function covers(entry: string, destination: string) {
  return entry.startsWith("*.")
    ? destination.endsWith(entry.slice(1))
    : entry === destination;
}

/**
 * The single desired E2B network for create, Settings saves and acquisition.
 * Non-enrolled accounts keep the existing mapping exactly. General egress
 * ("*") keeps that same mapping and only adds the proxy. With an operator
 * list, the network is deny-all plus listed destinations narrowed by the saved
 * policy; saved IPs/CIDRs never grant anything. Offline stays deny-all in both
 * modes. The proxy is always present so E2B's full-replacement update never
 * drops tunneling.
 */
export function desiredE2BNetwork(
  policy: NetworkPolicy,
  egress: ManagedEgress | null,
) {
  if (!egress) return e2bNetwork(policy);
  const { destinations } = egress;
  if (destinations === "*")
    return { ...e2bNetwork(policy), egressProxy: { ...egress.proxy } };
  const allowOut =
    policy.mode === "offline"
      ? []
      : destinations.filter(
          (destination) =>
            policy.mode === "unrestricted" ||
            policy.allow.some((entry) => covers(entry, destination)),
        );
  return {
    allowOut,
    denyOut: [ALL_TRAFFIC],
    egressProxy: { ...egress.proxy },
  };
}

/**
 * Compares E2B's masked proxy readback (the password is never returned).
 * Returns false when the desired proxy is absent so the writer can set it, and
 * for any proxy on a cluster that is not proxied so the writer clears it: only
 * HackerAI's managed egress writes proxies to these workspaces, so it is a
 * retired or paused HackerAI identity. A pool cluster's mismatching proxy is
 * also a HackerAI identity and is rewritten. On an owned-proxy cluster any
 * other present proxy is foreign and is rejected, never replaced or cleared.
 */
export function hasDesiredEgressProxy(
  actual: ProxyReadback,
  egress: ManagedEgress | null,
  cluster: E2BCluster,
) {
  if (!actual) return !egress;
  if (!isManagedEgressCluster(cluster)) return false;
  if (
    egress &&
    actual.address === egress.proxy.address &&
    actual.username === egress.proxy.username
  )
    return true;
  if (isPoolCluster(cluster)) return false;
  throw new Error("Externally managed network configuration");
}
