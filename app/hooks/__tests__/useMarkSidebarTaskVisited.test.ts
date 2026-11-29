import { renderHook } from "@testing-library/react";
import { useMarkSidebarTaskVisited } from "../useMarkSidebarTaskVisited";
import { markSidebarTaskVisited } from "@/lib/utils/client-storage";

jest.mock("@/lib/utils/client-storage", () => ({
  markSidebarTaskVisited: jest.fn(),
}));

const setVisibility = (state: DocumentVisibilityState) => {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    value: state,
  });
};

describe("useMarkSidebarTaskVisited", () => {
  afterEach(() => {
    setVisibility("visible");
    jest.clearAllMocks();
  });

  it("leaves a run that finished in a hidden tab unread until the tab is shown", () => {
    setVisibility("hidden");
    const { rerender } = renderHook(
      ({ lastRunFinishedAt }) =>
        useMarkSidebarTaskVisited({
          taskId: "chat-1",
          enabled: true,
          lastRunFinishedAt,
        }),
      { initialProps: { lastRunFinishedAt: 1_000 } },
    );
    rerender({ lastRunFinishedAt: 2_000 });
    expect(markSidebarTaskVisited).not.toHaveBeenCalled();

    setVisibility("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    expect(markSidebarTaskVisited).toHaveBeenCalledTimes(1);
    expect(jest.mocked(markSidebarTaskVisited).mock.calls[0]).toEqual([
      "chat-1",
      expect.any(Number),
    ]);
    expect(
      jest.mocked(markSidebarTaskVisited).mock.calls[0][1],
    ).toBeGreaterThanOrEqual(2_000);
  });

  it("marks a visible task read when it loads", () => {
    renderHook(() =>
      useMarkSidebarTaskVisited({ taskId: "chat-1", enabled: true }),
    );
    expect(markSidebarTaskVisited).toHaveBeenCalledWith(
      "chat-1",
      expect.any(Number),
    );
  });

  it("waits until the chat document has loaded", () => {
    renderHook(() =>
      useMarkSidebarTaskVisited({ taskId: "chat-1", enabled: false }),
    );
    expect(markSidebarTaskVisited).not.toHaveBeenCalled();
  });
});
