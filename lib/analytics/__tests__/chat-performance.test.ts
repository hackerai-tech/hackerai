import { ChatPerformanceTracker } from "../chat-performance";
import {
  captureAuthenticatedEvent,
  getIdentifiedAnalyticsUserId,
} from "../client";
import { sampleDiagnosticOperation } from "../diagnostic-sampling";

jest.mock("../client", () => ({
  captureAuthenticatedEvent: jest.fn(),
  getIdentifiedAnalyticsUserId: jest.fn(),
}));
jest.mock("../diagnostic-sampling", () => ({
  sampleDiagnosticOperation: jest.fn(() => false),
}));

describe("visible chat timings", () => {
  let now = 0;
  beforeEach(() => {
    jest.clearAllMocks();
    now = 0;
    jest.spyOn(performance, "now").mockImplementation(() => now);
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
  });
  afterEach(() => jest.restoreAllMocks());

  describe("routine response sampling", () => {
    const sampled = jest.mocked(sampleDiagnosticOperation);
    type Scenario = {
      firstText?: number | null;
      secondText?: number;
      finishAt?: number;
      background?: boolean;
      outcome?: "aborted" | "error" | "navigated";
      superseded?: boolean;
    };
    // Defaults are just inside every routine threshold.
    const respond = ({
      firstText = 9_999,
      secondText = 14_998,
      finishAt = 44_997,
      background = false,
      outcome,
      superseded = false,
    }: Scenario = {}) => {
      const tracker = new ChatPerformanceTracker();
      tracker.start("chat", "agent", []);
      const id = tracker.id!;
      if (firstText !== null) {
        now = firstText;
        tracker.textPainted(id);
        now = secondText;
        tracker.textPainted(id);
      }
      if (background) tracker.background();
      now = finishAt;
      if (superseded) tracker.start("chat", "agent", []);
      else tracker.finish(outcome);
      return id;
    };

    beforeEach(() => sampled.mockReturnValue(false));

    it("drops an unselected routine foreground response", () => {
      respond();
      expect(captureAuthenticatedEvent).not.toHaveBeenCalled();
    });

    it("emits a response selected by its opaque sample ID at its inclusion probability", () => {
      let selectedId = "";
      sampled.mockImplementation((id) => id === selectedId);
      const tracker = new ChatPerformanceTracker();
      tracker.start("chat", "ask", []);
      selectedId = tracker.id!;
      now = 1000;
      tracker.textPainted(selectedId);
      now = 2000;
      tracker.finish();
      expect(sampled).toHaveBeenCalledWith(selectedId, 0.1);
      expect(captureAuthenticatedEvent).toHaveBeenCalledWith(
        "chat_visible_response_performance",
        expect.objectContaining({
          sample_id: selectedId,
          outcome: "completed",
          first_visible_text_ms: 1000,
          trailing_text_wait_ms: 1000,
          performance_event_version: 2,
          telemetry_sample_rate: 0.1,
        }),
      );
    });

    it.each<[string, Scenario, Record<string, unknown>]>([
      ["error", { outcome: "error" }, { outcome: "error" }],
      ["abort", { outcome: "aborted" }, { outcome: "aborted" }],
      ["navigation", { outcome: "navigated" }, { outcome: "navigated" }],
      ["superseded request", { superseded: true }, { outcome: "superseded" }],
      [
        "missing visible text",
        { firstText: null },
        { visible_text_observed: false, first_visible_text_ms: null },
      ],
      ["background", { background: true }, { backgrounded: true }],
      [
        "first text at 10s",
        { firstText: 10_000, secondText: 10_001, finishAt: 10_002 },
        { first_visible_text_ms: 10_000 },
      ],
      [
        "5s text update stall",
        { secondText: 14_999 },
        { max_visible_text_gap_ms: 5000, visible_text_gap_ge5s_count: 1 },
      ],
      [
        "30s tail after the last text",
        { finishAt: 44_998 },
        { trailing_text_wait_ms: 30_000 },
      ],
    ])("keeps every response with %s", (_, scenario, expected) => {
      const id = respond(scenario);
      expect(captureAuthenticatedEvent).toHaveBeenCalledTimes(1);
      expect(captureAuthenticatedEvent).toHaveBeenCalledWith(
        "chat_visible_response_performance",
        expect.objectContaining({
          ...expected,
          sample_id: id,
          performance_event_version: 2,
          telemetry_sample_rate: 1,
        }),
      );
    });
  });

  it("reports first rendered text and gaps without content", () => {
    const tracker = new ChatPerformanceTracker();
    tracker.start("chat", "agent", ["old"]);
    expect(tracker.accepts("old")).toBe(false);
    expect(tracker.accepts("new")).toBe(true);
    now = 8000;
    tracker.textPainted(tracker.id!);
    now = 14_000;
    tracker.textPainted(tracker.id!);
    tracker.setRunId("run");
    tracker.finish();
    expect(captureAuthenticatedEvent).toHaveBeenCalledWith(
      "chat_visible_response_performance",
      expect.objectContaining({
        first_visible_text_ms: 8000,
        max_visible_text_gap_ms: 6000,
        visible_text_gap_ge5s_count: 1,
        trigger_run_id: "run",
        outcome: "completed",
      }),
    );
    tracker.finish();
    expect(captureAuthenticatedEvent).toHaveBeenCalledTimes(1);
  });

  it("retains no-text outcomes and prevents stale frames crossing requests", () => {
    const tracker = new ChatPerformanceTracker();
    tracker.start("chat", "ask", []);
    const previous = tracker.id!;
    tracker.start("chat", "ask", []);
    tracker.textPainted(previous);
    tracker.setOutcome("aborted");
    tracker.finish();
    expect(captureAuthenticatedEvent).toHaveBeenLastCalledWith(
      "chat_visible_response_performance",
      expect.objectContaining({
        outcome: "aborted",
        first_visible_text_ms: null,
        visible_text_observed: false,
      }),
    );
  });

  it("does not count background time as a streaming gap", () => {
    const tracker = new ChatPerformanceTracker();
    tracker.start("chat", "ask", []);
    now = 1000;
    tracker.textPainted(tracker.id!);
    tracker.background();
    now = 100_000;
    tracker.textPainted(tracker.id!);
    tracker.finish();
    expect(captureAuthenticatedEvent).toHaveBeenCalledWith(
      "chat_visible_response_performance",
      expect.objectContaining({
        backgrounded: true,
        max_visible_text_gap_ms: 0,
        visible_text_gap_ge5s_count: 0,
      }),
    );
  });

  it("drops samples on consent withdrawal or identity change", () => {
    const tracker = new ChatPerformanceTracker();
    tracker.start("chat", "ask", []);
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue(null);
    tracker.finish();
    tracker.start("chat", "ask", []);
    expect(tracker.id).toBeUndefined();
    expect(captureAuthenticatedEvent).not.toHaveBeenCalled();
  });
});
