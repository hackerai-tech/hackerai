import "@testing-library/jest-dom";
import { act, render, screen } from "@testing-library/react";
import { VisualActivityController } from "@/app/components/VisualActivityController";
import {
  __resetVisualActivityForTests,
  __setDesktopWindowVisibleForTests,
  isVisuallyActive,
  subscribeVisualActivity,
  useIsVisuallyActive,
  useVisibleSecondTick,
} from "../visual-activity";

const mockInvoke = jest.fn<Promise<unknown>, [string, unknown?]>();
const mockListen = jest.fn<
  Promise<() => void>,
  [string, (event: { payload: unknown }) => void]
>();

jest.mock("@tauri-apps/api/core", () => ({
  invoke: (cmd: string, args?: unknown) => mockInvoke(cmd, args),
}));

jest.mock("@tauri-apps/api/event", () => ({
  listen: (event: string, handler: (event: { payload: unknown }) => void) =>
    mockListen(event, handler),
}));

const mockCaptureAuthenticatedEvent = jest.fn();
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: (...args: unknown[]) =>
    mockCaptureAuthenticatedEvent(...args),
}));

function setDocumentVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => state,
  });
  Object.defineProperty(document, "hidden", {
    configurable: true,
    get: () => state === "hidden",
  });
}

describe("visual-activity", () => {
  const originalVisibilityState = Object.getOwnPropertyDescriptor(
    document,
    "visibilityState",
  );
  const originalHidden = Object.getOwnPropertyDescriptor(document, "hidden");
  const win = window as Window & { __TAURI_INTERNALS__?: unknown };

  beforeEach(() => {
    __resetVisualActivityForTests();
    delete win.__TAURI_INTERNALS__;
    delete document.documentElement.dataset.appHidden;
    setDocumentVisibility("visible");
    mockInvoke.mockReset();
    mockListen.mockReset();
  });

  afterEach(() => {
    __resetVisualActivityForTests();
    delete win.__TAURI_INTERNALS__;
    delete document.documentElement.dataset.appHidden;
    if (originalVisibilityState) {
      Object.defineProperty(
        document,
        "visibilityState",
        originalVisibilityState,
      );
    } else {
      delete (document as unknown as Record<string, unknown>).visibilityState;
    }
    if (originalHidden) {
      Object.defineProperty(document, "hidden", originalHidden);
    } else {
      delete (document as unknown as Record<string, unknown>).hidden;
    }
    jest.useRealTimers();
  });

  it("tracks document visibility changes and mirrors data-app-hidden on html", () => {
    function Probe() {
      const active = useIsVisuallyActive();
      return <span data-testid="active">{String(active)}</span>;
    }

    const { unmount } = render(
      <>
        <VisualActivityController />
        <Probe />
      </>,
    );

    expect(screen.getByTestId("active")).toHaveTextContent("true");
    expect(document.documentElement.dataset.appHidden).toBeUndefined();

    act(() => {
      setDocumentVisibility("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(isVisuallyActive()).toBe(false);
    expect(screen.getByTestId("active")).toHaveTextContent("false");
    expect(document.documentElement.dataset.appHidden).toBe("true");

    act(() => {
      setDocumentVisibility("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });

    expect(isVisuallyActive()).toBe(true);
    expect(screen.getByTestId("active")).toHaveTextContent("true");
    expect(document.documentElement.dataset.appHidden).toBeUndefined();

    act(() => {
      setDocumentVisibility("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(document.documentElement.dataset.appHidden).toBe("true");

    unmount();
    expect(document.documentElement.dataset.appHidden).toBeUndefined();
  });

  it("subscribes to Tauri desktop-window-visibility and queries startup visibility", async () => {
    win.__TAURI_INTERNALS__ = {};
    let handler: ((event: { payload: unknown }) => void) | null = null;
    const unlisten = jest.fn();

    mockListen.mockImplementation(async (eventName, cb) => {
      expect(eventName).toBe("desktop-window-visibility");
      handler = cb;
      return unlisten;
    });
    mockInvoke.mockResolvedValueOnce(false);

    const listener = jest.fn();
    const unsubscribe = subscribeVisualActivity(listener);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(mockInvoke).toHaveBeenCalledWith(
      "get_desktop_window_visible",
      undefined,
    );
    expect(isVisuallyActive()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);

    // Returning document visibility while desktop window is still hidden keeps it inactive.
    act(() => {
      setDocumentVisibility("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
      setDocumentVisibility("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(isVisuallyActive()).toBe(false);

    act(() => {
      handler?.({ payload: { visible: true } });
    });
    expect(isVisuallyActive()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    __resetVisualActivityForTests();
    expect(unlisten).toHaveBeenCalledTimes(1);
  });

  it("does not let a stale startup invoke overwrite a newer desktop-window-visibility event", async () => {
    win.__TAURI_INTERNALS__ = {};
    let handler: ((event: { payload: unknown }) => void) | null = null;
    let resolveInvoke!: (value: boolean) => void;

    mockListen.mockImplementation(async (_eventName, cb) => {
      handler = cb;
      return jest.fn();
    });
    mockInvoke.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolveInvoke = resolve;
        }),
    );

    const unsubscribe = subscribeVisualActivity(jest.fn());

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Live event marks window hidden before startup invoke finishes.
    act(() => {
      handler?.({ payload: { visible: false } });
    });
    expect(isVisuallyActive()).toBe(false);

    // Late startup response reporting true must be ignored.
    await act(async () => {
      resolveInvoke(true);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(isVisuallyActive()).toBe(false);

    unsubscribe();
  });

  it("gracefully falls back on older Desktop binaries missing the native command or event", async () => {
    win.__TAURI_INTERNALS__ = {};
    mockListen.mockRejectedValueOnce(new Error("event not registered"));
    mockInvoke.mockRejectedValueOnce(
      new Error("Command get_desktop_window_visible not found"),
    );

    const listener = jest.fn();
    const unsubscribe = subscribeVisualActivity(listener);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(isVisuallyActive()).toBe(true);

    // Standard document visibility continues to work normally.
    act(() => {
      setDocumentVisibility("hidden");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(isVisuallyActive()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);

    unsubscribe();
  });

  it("disposes a late-resolving Tauri listen unsubscriber after reset", async () => {
    win.__TAURI_INTERNALS__ = {};
    let resolveListen!: (fn: () => void) => void;
    const lateUnlisten = jest.fn();

    mockListen.mockImplementation(
      () =>
        new Promise<() => void>((resolve) => {
          resolveListen = resolve;
        }),
    );
    mockInvoke.mockResolvedValueOnce(true);

    const unsubscribe = subscribeVisualActivity(jest.fn());
    await act(async () => {
      await Promise.resolve();
    });

    unsubscribe();
    __resetVisualActivityForTests();

    await act(async () => {
      resolveListen(lateUnlisten);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(lateUnlisten).toHaveBeenCalledTimes(1);
  });

  it("contains rejected Tauri unlisten calls and still tracks the window after resubscribing", async () => {
    win.__TAURI_INTERNALS__ = {};
    const flush = () =>
      act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    // Tauri types unlisten as void, but it returns the native command's promise.
    const rejectUnlisten = () =>
      Promise.reject("Command plugin:event|unlisten not allowed by ACL");
    mockInvoke.mockResolvedValue(true);

    const unlisten = jest.fn(rejectUnlisten);
    mockListen.mockResolvedValueOnce(unlisten);
    subscribeVisualActivity(jest.fn());
    await flush();
    __resetVisualActivityForTests();
    expect(unlisten).toHaveBeenCalledTimes(1);

    const lateUnlisten = jest.fn(rejectUnlisten);
    let resolveListen!: (fn: () => void) => void;
    mockListen.mockReturnValueOnce(
      new Promise<() => void>((resolve) => {
        resolveListen = resolve;
      }),
    );
    subscribeVisualActivity(jest.fn());
    await flush();
    __resetVisualActivityForTests();
    resolveListen(lateUnlisten);
    await flush();
    expect(lateUnlisten).toHaveBeenCalledTimes(1);

    let handler: ((event: { payload: unknown }) => void) | undefined;
    mockListen.mockImplementationOnce(async (_eventName, cb) => {
      handler = cb;
      return jest.fn();
    });
    const listener = jest.fn();
    subscribeVisualActivity(listener);
    await flush();
    act(() => handler?.({ payload: { visible: false } }));
    expect(isVisuallyActive()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);

    const failure = [
      "desktop_event_cleanup_failed",
      { operation: "window_visibility", reason: "acl_denied" },
    ];
    expect(mockCaptureAuthenticatedEvent.mock.calls).toEqual([
      failure,
      failure,
    ]);
  });

  it("coalesces multiple active useVisibleSecondTick subscribers into one timer, pauses when hidden, snaps on resume, and stops at zero subscribers", () => {
    jest.useFakeTimers();
    jest.setSystemTime(10_000);

    function Clock({ active, id }: { active: boolean; id: string }) {
      const now = useVisibleSecondTick(active);
      return <span data-testid={id}>{now}</span>;
    }

    const { rerender, unmount } = render(
      <>
        <Clock id="a" active />
        <Clock id="b" active />
      </>,
    );

    expect(screen.getByTestId("a")).toHaveTextContent("10000");
    expect(screen.getByTestId("b")).toHaveTextContent("10000");
    // Single shared interval across both active clocks.
    expect(jest.getTimerCount()).toBe(1);

    act(() => {
      jest.advanceTimersByTime(2_000);
    });
    expect(screen.getByTestId("a")).toHaveTextContent("12000");
    expect(screen.getByTestId("b")).toHaveTextContent("12000");

    // Hiding via Desktop window occlusion stops the shared interval completely.
    act(() => {
      __setDesktopWindowVisibleForTests(false);
    });
    expect(jest.getTimerCount()).toBe(0);

    // Time passes while hidden without ticking or re-rendering.
    act(() => {
      jest.advanceTimersByTime(30_000);
    });
    expect(screen.getByTestId("a")).toHaveTextContent("12000");
    expect(screen.getByTestId("b")).toHaveTextContent("12000");

    // Becoming visible immediately snaps clocks forward without waiting 1s and restarts one interval.
    act(() => {
      __setDesktopWindowVisibleForTests(true);
    });
    expect(screen.getByTestId("a")).toHaveTextContent("42000");
    expect(screen.getByTestId("b")).toHaveTextContent("42000");
    expect(jest.getTimerCount()).toBe(1);

    // Deactivating one keeps the shared timer; deactivating both stops it completely.
    rerender(
      <>
        <Clock id="a" active={false} />
        <Clock id="b" active />
      </>,
    );
    expect(jest.getTimerCount()).toBe(1);

    rerender(
      <>
        <Clock id="a" active={false} />
        <Clock id="b" active={false} />
      </>,
    );
    expect(jest.getTimerCount()).toBe(0);

    unmount();
    expect(jest.getTimerCount()).toBe(0);
  });

  it("does not arm the shared timer while mounting hidden", () => {
    jest.useFakeTimers();
    jest.setSystemTime(5_000);
    setDocumentVisibility("hidden");

    function Clock() {
      const now = useVisibleSecondTick(true);
      return <span data-testid="clock">{now}</span>;
    }

    render(<Clock />);
    expect(jest.getTimerCount()).toBe(0);

    act(() => {
      jest.advanceTimersByTime(10_000);
    });
    expect(screen.getByTestId("clock")).toHaveTextContent("5000");

    act(() => {
      setDocumentVisibility("visible");
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(screen.getByTestId("clock")).toHaveTextContent("15000");
    expect(jest.getTimerCount()).toBe(1);
  });
});
