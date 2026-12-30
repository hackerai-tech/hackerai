/**
 * Browser-safe shared types and constants for isolated Cloud per-task network
 * permissions (HAC-361). Must NEVER import Node built-ins or server modules.
 */

export const CLOUD_TASK_NETWORK_FLAG = "cloud-task-network-v1";

export const CLOUD_TASK_NETWORK_MODES = [
  "workspace_default",
  "internet",
  "restricted",
  "offline",
  "ask_before_connecting",
] as const;

export type CloudTaskNetworkMode = (typeof CLOUD_TASK_NETWORK_MODES)[number];
export type IsolatedTaskNetworkMode = Exclude<
  CloudTaskNetworkMode,
  "workspace_default"
>;

export type TaskDestinationKind = "hostname" | "wildcard" | "ipv4" | "cidr";

export const MAX_TASK_NETWORK_DESTINATIONS = 100;
export const MAX_TASK_NETWORK_DESTINATION_LENGTH = 253;

export type TaskNetworkPolicy = {
  mode: CloudTaskNetworkMode;
  allow: string[];
};

export const DEFAULT_TASK_NETWORK_POLICY: TaskNetworkPolicy = {
  mode: "workspace_default",
  allow: [],
};

export const CLOUD_TASK_NETWORK_LIMITATIONS_COPY =
  "Hostnames filter HTTP (80) and TLS (443) via Host/SNI; IP or CIDR rules cover other ports. DNS lookups and shared-IP endpoints still have protocol limitations. Network permissions stay separate from tool and testing approvals.";
