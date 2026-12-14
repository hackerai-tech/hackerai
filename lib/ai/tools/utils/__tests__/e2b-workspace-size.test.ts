import { billedResources, resumeResources } from "../e2b-workspace-size";

const standard = { cpuCount: 4, memoryMB: 4096 };
const performance = { cpuCount: 4, memoryMB: 8192 };

describe("resumeResources", () => {
  it("keeps a workspace already at the selected size", () => {
    expect(resumeResources(standard, "standard")).toBeUndefined();
    expect(resumeResources(performance, "performance")).toBeUndefined();
  });

  it("adds memory for Performance but never takes it away", () => {
    expect(resumeResources(standard, "performance")).toEqual(performance);
    expect(resumeResources(performance, "standard")).toBeUndefined();
  });

  it("brings a larger CPU count back to the selected size", () => {
    expect(
      resumeResources({ cpuCount: 8, memoryMB: 8192 }, "standard"),
    ).toEqual({ cpuCount: 4, memoryMB: 8192 });
  });
});

describe("billedResources", () => {
  it("charges what runs, capped at the selected size", () => {
    expect(billedResources(performance, "performance")).toEqual(performance);
    expect(
      billedResources({ cpuCount: 4, memoryMB: 8192 }, "standard"),
    ).toEqual(standard);
    expect(billedResources(standard, "performance")).toEqual(standard);
  });
});
