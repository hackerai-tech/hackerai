import type { WorkspaceResources } from "./e2b-workspace-size";

const E2B_COST_PER_VCPU_SECOND_USD = 0.000014;
const E2B_COST_PER_GIB_SECOND_USD = 0.0000045;

// Source: https://e2b.dev/pricing.
export function e2bCostPerMs({
  cpuCount,
  memoryMB,
}: WorkspaceResources): number {
  return (
    (cpuCount * E2B_COST_PER_VCPU_SECOND_USD +
      (memoryMB / 1024) * E2B_COST_PER_GIB_SECOND_USD) /
    1000
  );
}
