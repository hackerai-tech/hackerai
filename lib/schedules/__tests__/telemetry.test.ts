import { scheduleEventProperties, scheduleOutcome } from "../telemetry";

describe("schedule telemetry", () => {
  it("drops schedule content that reaches the event boundary", () => {
    const leaked = {
      operation: "save",
      outcome: "success",
      cadence: "weekly",
      created: true,
      kind: "agent",
      name: "Acme external perimeter",
      timezone: "America/New_York",
      prompt: "Re-run recon on acme.example and list new subdomains",
    } as Parameters<typeof scheduleEventProperties>[0];
    expect(scheduleEventProperties(leaked)).toEqual({
      schedule_event_version: 1,
      operation: "save",
      outcome: "success",
      cadence: "weekly",
      created: true,
      kind: "agent",
    });
  });

  it("separates user rejections from server failures", () => {
    expect([200, 403, 429, 500].map(scheduleOutcome)).toEqual([
      "success",
      "rejected",
      "rejected",
      "failed",
    ]);
  });
});
