import { observeScheduledResult } from "../result-visibility";
import {
  captureQueuedAuthenticatedEvent,
  getPermittedAnalyticsScope,
  subscribeAuthenticatedAnalytics,
} from "@/lib/analytics/client";

jest.mock("@/lib/analytics/client", () => ({
  captureQueuedAuthenticatedEvent: jest.fn(),
  getPermittedAnalyticsScope: jest.fn(),
  subscribeAuthenticatedAnalytics: jest.fn(),
}));

const runId = "run_123456789012345678901234";
const capture = jest.mocked(captureQueuedAuthenticatedEvent);
const originalObserver = global.IntersectionObserver;
let intersect: (ratio: number) => void;
let notify: () => void;
let hidden: boolean;
const disconnect = jest.fn();
const unsubscribe = jest.fn();
beforeEach(() => {
  disconnect.mockClear();
  unsubscribe.mockClear();
  hidden = false;
  jest
    .spyOn(document, "visibilityState", "get")
    .mockImplementation(() => (hidden ? "hidden" : "visible"));
  jest.mocked(getPermittedAnalyticsScope).mockReturnValue(Symbol());
  jest
    .mocked(subscribeAuthenticatedAnalytics)
    .mockImplementation((listener) => {
      notify = listener;
      return unsubscribe;
    });
  capture.mockClear().mockReturnValue(true);
  global.IntersectionObserver = jest.fn(
    (callback: (entries: Partial<IntersectionObserverEntry>[]) => void) => {
      intersect = (ratio) =>
        callback([{ isIntersecting: ratio > 0, intersectionRatio: ratio }]);
      return { observe: jest.fn(), disconnect };
    },
  ) as unknown as typeof IntersectionObserver;
});
afterEach(() => {
  jest.restoreAllMocks();
  global.IntersectionObserver = originalObserver;
});

it("counts the visible result, ignoring hidden tabs, overscan and subsequent scrolls", () => {
  const row = document.createElement("div");
  row.textContent = "sensitive result";
  hidden = true;
  const cleanup = observeScheduledResult(row, runId);
  intersect(0.4);
  intersect(0);
  hidden = false;
  document.dispatchEvent(new Event("visibilitychange"));
  expect(capture).not.toHaveBeenCalled();
  intersect(0.2);
  intersect(1);
  expect(capture).toHaveBeenCalledTimes(1);
  expect(capture).toHaveBeenCalledWith({
    event: "schedule_operation",
    dedupeKey: expect.any(String),
    properties: {
      schedule_event_version: 1,
      operation: "open_agent_result",
      kind: "agent",
      outcome: "success",
      trigger_run_id: runId,
    },
  });
  cleanup?.();
  observeScheduledResult(row, runId);
  intersect(0.5);
  expect(capture.mock.calls[1][0].dedupeKey).toBe(
    capture.mock.calls[0][0].dedupeKey,
  );
});

it("waits for consent and never attributes a pending result to a switched account", () => {
  const row = document.createElement("div");
  jest.mocked(getPermittedAnalyticsScope).mockReturnValue(null);
  const cleanup = observeScheduledResult(row, runId);
  intersect(1);
  expect(capture).not.toHaveBeenCalled();
  jest.mocked(getPermittedAnalyticsScope).mockReturnValue(Symbol());
  notify();
  expect(capture).toHaveBeenCalledTimes(1);
  cleanup?.();
  const stop = observeScheduledResult(row, runId);
  jest.mocked(getPermittedAnalyticsScope).mockReturnValue(Symbol());
  intersect(1);
  stop?.();
  notify();
  expect(capture).toHaveBeenCalledTimes(1);
});

it("retries while analytics is unavailable and releases listeners once queued", () => {
  const remove = jest.spyOn(document, "removeEventListener");
  capture.mockReturnValueOnce(false);
  observeScheduledResult(document.createElement("div"), runId);
  intersect(1);
  expect(disconnect).not.toHaveBeenCalled();
  expect(unsubscribe).not.toHaveBeenCalled();
  notify();
  expect(capture).toHaveBeenCalledTimes(2);
  expect(disconnect).toHaveBeenCalledTimes(1);
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledWith("visibilitychange", notify);
});
