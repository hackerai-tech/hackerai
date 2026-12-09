import { act, renderHook } from "@testing-library/react";
import { useFollowUpBehavior } from "@/app/hooks/useFollowUpBehavior";

describe("useFollowUpBehavior", () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    localStorage.clear();
    fetchMock.mockReset();
    Object.defineProperty(globalThis, "fetch", {
      configurable: true,
      value: fetchMock,
    });
  });

  it("steers by default for signed-in users without issuing a startup flag fetch", () => {
    // Every earlier load wrote "queue" here, so it is not an explicit choice.
    localStorage.setItem("queue-behavior", "queue");
    const { result } = renderHook(() => useFollowUpBehavior("user-1"));
    expect(result.current.agentSteeringEnabled).toBe(true);
    expect(result.current.queueBehavior).toBe("steer");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps an existing Stop & send choice and later explicit choices", () => {
    localStorage.setItem("queue-behavior", "stop-and-send");
    const { result } = renderHook(() => useFollowUpBehavior("user-1"));
    expect(result.current.queueBehavior).toBe("stop-and-send");

    act(() => result.current.setQueueBehavior("queue"));
    expect(result.current.queueBehavior).toBe("queue");
    const { result: reloaded } = renderHook(() =>
      useFollowUpBehavior("user-1"),
    );
    expect(reloaded.current.queueBehavior).toBe("queue");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps legacy behavior when signed out without issuing a fetch", () => {
    localStorage.setItem("follow-up-behavior", "steer");
    const { result } = renderHook(() => useFollowUpBehavior(undefined));
    expect(result.current.agentSteeringEnabled).toBe(false);
    expect(result.current.queueBehavior).toBe("queue");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps an explicit choice made while signed out once signed in", () => {
    localStorage.setItem("follow-up-behavior", "queue");
    const { result } = renderHook(() => useFollowUpBehavior(undefined));
    act(() => result.current.setQueueBehavior("stop-and-send"));

    const { result: signedIn } = renderHook(() =>
      useFollowUpBehavior("user-1"),
    );
    expect(signedIn.current.queueBehavior).toBe("stop-and-send");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
