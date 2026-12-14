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

  it("records a rejection reason only on refusals and only from the fixed list", () => {
    const event = {
      operation: "save",
      rejection_reason: "requires_cloud_full_access",
    } as const;
    expect(
      scheduleEventProperties({ ...event, outcome: "rejected" }),
    ).toMatchObject({ rejection_reason: "requires_cloud_full_access" });
    expect(
      scheduleEventProperties({ ...event, outcome: "failed" }),
    ).not.toHaveProperty("rejection_reason");
    // Error text that reaches the boundary as a reason is dropped.
    const leaked = {
      operation: "save",
      outcome: "rejected",
      rejection_reason: "Schedule 'Acme perimeter' is archived.",
    } as unknown as Parameters<typeof scheduleEventProperties>[0];
    expect(scheduleEventProperties(leaked)).not.toHaveProperty(
      "rejection_reason",
    );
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
