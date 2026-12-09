import "@testing-library/jest-dom";
import { act, renderHook } from "@testing-library/react";
import { notifyFindingHuntChanged } from "@/lib/findings/hunt-events";
import { notifyFindingRetestChanged } from "@/lib/findings/retest-events";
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
  [
    "retests",
    useFindingRetestState,
    idleRetests,
    runningRetests,
    notifyFindingRetestChanged,
  ],
  [
    "hunts",
    useFindingHuntState,
    idleHunts,
    runningHunts,
    notifyFindingHuntChanged,
  ],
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

describe.each(CALLERS)(
  "%s history",
  (_name, useHistory, idle, running, notifyChanged) => {
    it("defers a throttled idle return refresh once until 60s, catches up after hidden return or reconnect, with one read at a time", async () => {
      fetchMock.mockResolvedValueOnce(ok(idle));
      const { result } = renderHook(() => useHistory("finding-1"));
      await act(async () => {});
      expect(result.current).toEqual(idle);

      // Focus/visibility within 60s defers one trailing refresh instead of discarding or hammering.
      await advance(30_000);
      act(() => window.dispatchEvent(new Event("focus")));
      await advance(29_999);
      act(() => window.dispatchEvent(new Event("focus")));
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // At 60s, the single trailing refresh fires without another focus event; concurrent events join it.
      const finishFocusRead = deferredRead();
      await advance(1);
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

    it("cancels a deferred trailing focus refresh when hidden or unmounted", async () => {
      fetchMock.mockResolvedValue(ok(idle));
      const { unmount } = renderHook(() => useHistory("finding-1"));
      await act(async () => {});
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Focus at 30s schedules one trailing refresh for t=60s; hiding cancels it.
      await advance(30_000);
      act(() => window.dispatchEvent(new Event("focus")));
      setVisibility("hidden");
      await advance(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Becoming visible after >=60s refreshes once; a new trailing timer cancels on unmount.
      setVisibility("visible");
      await act(async () => {});
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await advance(15_000);
      act(() => window.dispatchEvent(new Event("focus")));
      unmount();
      await advance(60_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("refreshes immediately on same-tab change notifications without waiting for focus or throttle", async () => {
      fetchMock.mockResolvedValueOnce(ok(idle));
      const { result } = renderHook(() => useHistory("finding-1"));
      await act(async () => {});
      expect(result.current).toEqual(idle);

      // Unrelated finding IDs are ignored.
      act(() => notifyChanged("finding-other"));
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Matching finding notification refreshes immediately even within the 60s idle window.
      const finishChangeRead = deferredRead();
      act(() => notifyChanged("finding-1"));
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // A second notification arriving mid-read queues one follow-up read.
      fetchMock.mockResolvedValueOnce(ok(running));
      act(() => notifyChanged("finding-1"));
      await finishChangeRead(idle);
      await act(async () => {});
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(result.current).toEqual(running);
    });

    it("retries with backoff when a triggered refresh fails after an idle snapshot", async () => {
      fetchMock.mockResolvedValueOnce(ok(idle));
      const { result } = renderHook(() => useHistory("finding-1"));
      await act(async () => {});
      expect(result.current).toEqual(idle);

      // A retest-start notification triggers a read that returns 503.
      fetchMock.mockResolvedValueOnce({
        ok: false,
        status: 503,
      } as Response);
      act(() => notifyChanged("finding-1"));
      await act(async () => {});
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(result.current).toEqual(idle);

      // Backoff retry discovers the newly running retest without needing another event.
      fetchMock.mockResolvedValueOnce(ok(running));
      await advance(5_000);
      await act(async () => {});
      expect(fetchMock).toHaveBeenCalledTimes(3);
      expect(result.current).toEqual(running);
    });
  },
);
