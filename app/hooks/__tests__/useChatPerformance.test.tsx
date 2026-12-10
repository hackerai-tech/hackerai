import { act, renderHook } from "@testing-library/react";
import { useChatPerformance } from "../useChatPerformance";
import { ChatPerformanceTracker } from "@/lib/analytics/chat-performance";
import {
  captureAuthenticatedEvent,
  getIdentifiedAnalyticsUserId,
} from "@/lib/analytics/client";
import type { ChatMessage } from "@/types";

jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: jest.fn(),
  getIdentifiedAnalyticsUserId: jest.fn(),
  subscribeAuthenticatedAnalytics: jest.fn(() => () => {}),
}));
// Select every routine response so paint timing is observable here.
jest.mock("@/lib/analytics/diagnostic-sampling", () => ({
  sampleDiagnosticOperation: () => true,
}));

describe("rendered response measurement", () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();
    jest.mocked(getIdentifiedAnalyticsUserId).mockReturnValue("user");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    global.CSS = { ...global.CSS, escape: (value) => value };
    document.body.innerHTML =
      '<div data-performance-message-id="assistant" data-performance-text-length="2"></div>';
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it.each([true, false])(
    "records visible text only after its paint opportunity (visible=%s)",
    async (visible) => {
      const node = document.querySelector("[data-performance-message-id]")!;
      jest.spyOn(node, "getBoundingClientRect").mockReturnValue({
        width: 100,
        height: 30,
        top: visible ? 10 : 3000,
        bottom: visible ? 40 : 3030,
        left: 0,
        right: 100,
      } as DOMRect);
      const tracker = new ChatPerformanceTracker();
      const messages = [
        {
          id: "assistant",
          role: "assistant",
          parts: [{ type: "text", text: "OK" }],
        },
      ] as ChatMessage[];
      const hook = renderHook(
        ({ status }) =>
          useChatPerformance({ tracker, chatId: "chat", messages, status }),
        { initialProps: { status: "submitted" } },
      );
      act(() => {
        tracker.start("chat", "ask", []);
      });
      hook.rerender({ status: "ready" });
      expect(captureAuthenticatedEvent).not.toHaveBeenCalled();
      await act(async () => {
        await jest.advanceTimersByTimeAsync(50);
      });
      expect(captureAuthenticatedEvent).toHaveBeenCalledWith(
        "chat_visible_response_performance",
        expect.objectContaining({
          visible_text_observed: visible,
          first_visible_text_ms: visible ? expect.any(Number) : null,
        }),
      );
      hook.unmount();
      expect(captureAuthenticatedEvent).toHaveBeenCalledTimes(1);
    },
  );

  it("ignores reasoning-only output and excludes preexisting assistant messages", async () => {
    const tracker = new ChatPerformanceTracker();
    const hook = renderHook(
      ({ status }) =>
        useChatPerformance({
          tracker,
          chatId: "chat",
          messages: [
            {
              id: "assistant",
              role: "assistant",
              parts: [{ type: "reasoning", text: "private" }],
            },
          ] as ChatMessage[],
          status,
        }),
      { initialProps: { status: "submitted" } },
    );
    tracker.start("chat", "agent", ["assistant"]);
    hook.rerender({ status: "ready" });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(50);
    });
    expect(captureAuthenticatedEvent).toHaveBeenCalledWith(
      "chat_visible_response_performance",
      expect.objectContaining({
        first_visible_text_ms: null,
        visible_text_observed: false,
      }),
    );
  });

  it("skips double-RAF measurement while hidden and still finishes on terminal status", () => {
    const rafSpy = jest.spyOn(window, "requestAnimationFrame");
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "hidden",
    });

    const tracker = new ChatPerformanceTracker();
    const messages = [
      {
        id: "assistant",
        role: "assistant",
        parts: [{ type: "text", text: "OK" }],
      },
    ] as ChatMessage[];

    const hook = renderHook(
      ({ status }) =>
        useChatPerformance({ tracker, chatId: "chat", messages, status }),
      { initialProps: { status: "streaming" } },
    );
    act(() => {
      tracker.start("chat", "ask", []);
    });
    hook.rerender({ status: "streaming" });
    expect(rafSpy).not.toHaveBeenCalled();

    hook.rerender({ status: "ready" });
    expect(rafSpy).not.toHaveBeenCalled();
    expect(captureAuthenticatedEvent).toHaveBeenCalledWith(
      "chat_visible_response_performance",
      expect.objectContaining({
        visible_text_observed: false,
        first_visible_text_ms: null,
      }),
    );
    hook.unmount();
  });

  it("hoists viewport rect lookup across multiple nodes and throttles rapid streaming chunks", async () => {
    document.body.innerHTML =
      '<div data-testid="messages-container">' +
      '<div data-performance-message-id="assistant" data-performance-text-length="2"></div>' +
      '<div data-performance-message-id="assistant" data-performance-text-length="3"></div>' +
      '<div data-performance-message-id="assistant" data-performance-text-length="4"></div>' +
      "</div>";

    const viewport = document.querySelector(
      '[data-testid="messages-container"]',
    )!;
    const viewportRectSpy = jest
      .spyOn(viewport, "getBoundingClientRect")
      .mockReturnValue({
        top: 0,
        bottom: 600,
        left: 0,
        right: 800,
        width: 800,
        height: 600,
      } as DOMRect);
    for (const node of document.querySelectorAll(
      "[data-performance-message-id]",
    )) {
      jest.spyOn(node, "getBoundingClientRect").mockReturnValue({
        width: 100,
        height: 30,
        top: 10,
        bottom: 40,
        left: 0,
        right: 100,
      } as DOMRect);
    }

    const tracker = new ChatPerformanceTracker();
    const makeMessages = (text: string) =>
      [
        {
          id: "assistant",
          role: "assistant",
          parts: [{ type: "text", text }],
        },
      ] as ChatMessage[];

    const hook = renderHook(
      ({ messages, status }) =>
        useChatPerformance({ tracker, chatId: "chat", messages, status }),
      {
        initialProps: {
          messages: makeMessages("first"),
          status: "submitted",
        },
      },
    );
    act(() => {
      tracker.start("chat", "ask", []);
    });

    // First visible chunk measures immediately (no throttle delay) and reads
    // viewport rect once for all 3 nodes.
    hook.rerender({
      messages: makeMessages("first chunk"),
      status: "streaming",
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(50);
    });
    expect(viewportRectSpy).toHaveBeenCalledTimes(1);

    // Rapid chunks within 200ms are throttled instead of measuring on every chunk.
    viewportRectSpy.mockClear();
    hook.rerender({ messages: makeMessages("chunk 2"), status: "streaming" });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(50);
    });
    hook.rerender({ messages: makeMessages("chunk 3"), status: "streaming" });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(50);
    });
    expect(viewportRectSpy).not.toHaveBeenCalled();

    // After the throttle window elapses, the trailing measurement executes once.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(200);
    });
    expect(viewportRectSpy).toHaveBeenCalledTimes(1);
    hook.unmount();
  });

  it("resumes pending measurements when visibility returns after hidden arrival or hidden throttle callback", async () => {
    const node = document.querySelector<HTMLElement>(
      "[data-performance-message-id]",
    )!;
    jest.spyOn(node, "getBoundingClientRect").mockReturnValue({
      width: 100,
      height: 30,
      top: 10,
      bottom: 40,
      left: 0,
      right: 100,
    } as DOMRect);

    const setVisibility = (state: DocumentVisibilityState) => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        value: state,
      });
    };

    // Case 1: first assistant text arrives while hidden, then tab becomes visible
    // without another message/status update.
    setVisibility("hidden");
    const tracker = new ChatPerformanceTracker();
    const textPaintedSpy = jest.spyOn(tracker, "textPainted");
    const makeMessages = (text: string) =>
      [
        {
          id: "assistant",
          role: "assistant",
          parts: [{ type: "text", text }],
        },
      ] as ChatMessage[];

    const hook = renderHook(
      ({ messages, status }) =>
        useChatPerformance({ tracker, chatId: "chat", messages, status }),
      {
        initialProps: {
          messages: makeMessages("chunk 1"),
          status: "streaming",
        },
      },
    );
    act(() => {
      tracker.start("chat", "ask", []);
    });
    hook.rerender({ messages: makeMessages("chunk 1"), status: "streaming" });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(50);
    });
    expect(textPaintedSpy).not.toHaveBeenCalled();

    // Restoring visibility schedules a catch-up measurement immediately.
    setVisibility("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(50);
    });
    expect(textPaintedSpy).toHaveBeenCalledTimes(1);

    // Case 2: subsequent chunk starts a throttle timer, document hides before
    // the timer fires, and restoring visibility catches up the dropped throttle.
    node.dataset.performanceTextLength = "12";
    hook.rerender({
      messages: makeMessages("chunk 1 + 2"),
      status: "streaming",
    });
    setVisibility("hidden");
    await act(async () => {
      await jest.advanceTimersByTimeAsync(250);
    });
    expect(textPaintedSpy).toHaveBeenCalledTimes(1);

    setVisibility("visible");
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await act(async () => {
      await jest.advanceTimersByTimeAsync(50);
    });
    expect(textPaintedSpy).toHaveBeenCalledTimes(2);
    hook.unmount();
  });
});
