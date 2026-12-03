const mockCapture = jest.fn();
jest.mock("@/app/posthog", () => ({
  __esModule: true,
  default: () => ({
    capture: (...args: unknown[]) => mockCapture(...args),
    shutdown: async () => undefined,
  }),
}));

import { captureAgentFollowUp } from "../agent-follow-up";

describe("captureAgentFollowUp", () => {
  beforeEach(() => mockCapture.mockReset());

  // Readouts join browser submissions to worker outcomes on these names.
  it("reports the follow-up IDs a readout joins on", async () => {
    await captureAgentFollowUp("steer_read", {
      userId: "user",
      chatId: "chat",
      runId: "run",
      steerCount: 2,
      followUpIds: ["steer-a", "steer-b"],
    });
    await captureAgentFollowUp("queue_dispatch_started", {
      userId: "user",
      chatId: "chat",
      runId: "run-next",
      followUpId: "steer-a",
    });

    expect(mockCapture.mock.calls.map(([event]) => event.properties)).toEqual([
      expect.objectContaining({
        action: "steer_read",
        follow_up_ids: ["steer-a", "steer-b"],
      }),
      expect.objectContaining({
        action: "queue_dispatch_started",
        follow_up_id: "steer-a",
      }),
    ]);
  });
});
