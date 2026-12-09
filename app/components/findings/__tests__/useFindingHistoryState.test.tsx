import "@testing-library/jest-dom";
import { act, renderHook } from "@testing-library/react";
import { useFindingRetestState } from "../FindingAgentRetests";
import { useFindingHuntState } from "../FindingVariantHunts";

// Both Agent check histories share one request lifecycle; each case runs
// against both callers so neither adapter can drift from it.
const idleRetests = { enabled: true, chat_title: "Scan", retests: [] };
const runningRetests = {
  ...idleRetests,
  retests: [{ retest_id: "r1", status: "running" }],
};
const idleHunts = { enabled: true, chat_title: "Scan", hunts: [] };
const runningHunts = {
  ...idleHunts,
  hunts: [{ hunt_id: "h1", status: "running", candidates: [] }],
};

const CALLERS = [
  ["retests", useFindingRetestState, idleRetests, runningRetests],
  ["hunts", useFindingHuntState, idleHunts, runningHunts],
] as const;

const ok = (body: unknown) =>
  ({ ok: true, json: async () => body }) as Response;

let fetchMock: jest.Mock;
let visibility: DocumentVisibilityState;
let isDocumentHidden: boolean;

/** Resolves the next read on demand, to observe in-flight behavior. */
const deferredRead = () => {
  let resolve!: (response: Response) => void;
  fetchMock.mockReturnValueOnce(
    new Promise<Response>((done) => {
      resolve = done;
    }),
  );
  return (body: unknown) => act(async () => resolve(ok(body)));
};

const setVisibility = (next: DocumentVisibilityState) =>
  act(() => {
    visibility = next;
    isDocumentHidden = next === "hidden";
    document.dispatchEvent(new Event("visibilitychange"));
  });

const advance = (ms: number) =>
  act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });

beforeEach(() => {
  jest.useFakeTimers();
  fetchMock = jest.fn();
  (global as any).fetch = fetchMock;
  visibility = "visible";
  isDocumentHidden = false;
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => isDocumentHidden,
  });
});
afterEach(() => {
  jest.useRealTimers();
  delete (global as any).fetch;
  delete (document as any).visibilityState;
  delete (document as any).hidden;
});

describe.each(CALLERS)("%s history", (_name, useHistory, idle, running) => {
  it("throttles idle focus/visibility refreshes to >=60s, catches up after hidden return or reconnect, with one read at a time", async () => {
    fetchMock.mockResolvedValueOnce(ok(idle));
    const { result } = renderHook(() => useHistory("finding-1"));
    await act(async () => {});
    expect(result.current).toEqual(idle);

    // Idle focus/visibility within 60s does not hammer the endpoint.
    await advance(59_999);
    act(() => window.dispatchEvent(new Event("focus")));
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // After 60s, returning focus triggers one read; concurrent visibility/online join it.
    await advance(1);
    const finishFocusRead = deferredRead();
    act(() => window.dispatchEvent(new Event("focus")));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    setVisibility("visible");
    act(() => window.dispatchEvent(new Event("online")));
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await finishFocusRead(running);
    expect(result.current).toEqual(running);

    // A hidden tab makes no requests (even while running), then catches up immediately on return.
    setVisibility("hidden");
    act(() => window.dispatchEvent(new Event("online")));
    await advance(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    fetchMock.mockResolvedValueOnce(ok(idle));
    setVisibility("visible");
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.current).toEqual(idle);

    // Reconnect refreshes immediately even when idle.
    fetchMock.mockResolvedValueOnce(ok(running));
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(result.current).toEqual(running);
  });

  it("does not schedule periodic idle polls when no run is active, while polling a running check every 5s", async () => {
    fetchMock.mockResolvedValue(ok(idle));
    renderHook(() => useHistory("finding-1"));
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Even after 5 minutes visible and idle, zero periodic idle polls fire.
    await advance(5 * 60_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Becoming visible / focusing after >=60s picks up an active run and resumes 5s polling.
    fetchMock.mockResolvedValue(ok(running));
    act(() => window.dispatchEvent(new Event("focus")));
    await act(async () => {});
    expect(fetchMock).toHaveBeenCalledTimes(2);
    await advance(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // A read slower than the interval never overlaps the next one.
    const finishSlow = deferredRead();
    await advance(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await advance(20_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await finishSlow(running);
    await advance(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("retries a failed first read and keeps the last good state when a refresh fails", async () => {
    fetchMock
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(ok(running))
      .mockResolvedValueOnce({ ok: false, json: async () => ({}) });
    const { result } = renderHook(() => useHistory("finding-1"));
    await act(async () => {});
    // No rollout-gated action is offered before a read succeeds.
    expect(result.current).toEqual({ enabled: false });
    await advance(2_000);
    expect(result.current).toEqual(running);
    await advance(5_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(result.current).toEqual(running);
  });

  it("makes no further requests when the rollout is off", async () => {
    fetchMock.mockResolvedValue(ok({ enabled: false }));
    const { result } = renderHook(() => useHistory("finding-1"));
    await act(async () => {});
    expect(result.current).toEqual({ enabled: false });
    act(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("online"));
    });
    await advance(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("ignores responses for a previous finding and stops after unmount", async () => {
    const finishFirst = deferredRead();
    fetchMock.mockResolvedValueOnce(ok(idle));
    const { result, rerender, unmount } = renderHook(
      ({ id }) => useHistory(id),
      { initialProps: { id: "finding-a" } },
    );
    rerender({ id: "finding-b" });
    await act(async () => {});
    expect(result.current).toEqual(idle);
    await finishFirst(running);
    expect(result.current).toEqual(idle);

    unmount();
    act(() => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await advance(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
