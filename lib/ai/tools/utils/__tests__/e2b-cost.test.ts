import { e2bCostPerMs } from "../e2b-cost";
import { CLOUD_WORKSPACE_SIZES } from "../e2b-workspace-size";

const perHour = (costPerMs: number) => costPerMs * 60 * 60 * 1000;

describe("E2B runtime cost", () => {
  it("charges the standard 4 vCPU / 4 GiB workspace at E2B's rate", () => {
    expect(perHour(e2bCostPerMs(CLOUD_WORKSPACE_SIZES.standard))).toBeCloseTo(
      0.2664,
      10,
    );
  });

  it("charges the performance 4 vCPU / 8 GiB workspace about a quarter more", () => {
    expect(
      perHour(e2bCostPerMs(CLOUD_WORKSPACE_SIZES.performance)),
    ).toBeCloseTo(0.3312, 10);
  });
});
