import { act, renderHook } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { LOCAL_SANDBOX_PRESENCE_GRACE_MS } from "@/lib/centrifugo/presence";
import { hydrateRoot } from "react-dom/client";
import { afterEach, describe, expect, it, jest } from "@jest/globals";

const mockGlobalState = {
  chatMode: "agent",
  sandboxPreference: "desktop",
  desktopBridgeStatus: "failed",
  localConnections: [{ connectionId: "stale-row", isDesktop: true }] as
    | Array<{
        connectionId: string;
        isDesktop: boolean;
        environmentId?: string;
      }>
    | undefined,
};
let mockHeartbeatsLoading = false;
let mockHeartbeats: Array<{ connectionId: string; lastSeen: number }> = [
  { connectionId: "stale-row", lastSeen: Date.now() },
];
const mockHeartbeatQuery = jest.fn((_query: unknown, args: any) =>
  args === "skip" || mockHeartbeatsLoading
    ? undefined
    : mockHeartbeats.filter((c) => args.connectionIds.includes(c.connectionId)),
);
jest.mock("convex/react", () => ({
  useQuery: (...args: [unknown, any]) => mockHeartbeatQuery(...args),
}));

const mockIsTauriEnvironment = jest.fn(() => true);

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => mockGlobalState,
}));
jest.mock("../useTauri", () => ({
  isTauriEnvironment: mockIsTauriEnvironment,
}));

const { useSelectedComputerConnection } =
  require("../useSelectedComputerConnection") as typeof import("../useSelectedComputerConnection");

function Probe() {
  const { selectedNativeDesktop, sendDisabledReason } =
    useSelectedComputerConnection();
  return (
    <output>
      {selectedNativeDesktop ? "Native" : "Web"}:{sendDisabledReason}
    </output>
  );
}

describe("selected computer hydration", () => {
  it("does not restore a CLI selection from an untrusted claimed machine ID", () => {
    mockIsTauriEnvironment.mockReturnValue(false);
    mockGlobalState.sandboxPreference = "environment:machine-a";
    mockGlobalState.localConnections = [
      {
        connectionId: "session-one",
        environmentId: "machine-a",
        isDesktop: false,
      },
    ];
    const { result, rerender } = renderHook(useSelectedComputerConnection);
    expect(result.current.selectedComputerUnavailable).toBe(true);
    mockGlobalState.localConnections = [
      {
        connectionId: "other-session",
        environmentId: "machine-b",
        isDesktop: false,
      },
    ];
    rerender();
    expect(result.current.selectedComputerUnavailable).toBe(true);
    mockGlobalState.localConnections = [
      {
        connectionId: "session-two",
        environmentId: "machine-a",
        isDesktop: false,
      },
    ];
    rerender();
    expect(result.current.selectedComputerUnavailable).toBe(true);
    expect(mockGlobalState.sandboxPreference).toBe("environment:machine-a");
  });
  it("expires a disconnected computer without a database update and recovers on its new heartbeat", () => {
    jest.useFakeTimers();
    mockIsTauriEnvironment.mockReturnValue(false);
    mockGlobalState.sandboxPreference = "desktop-environment:machine-a";
    mockGlobalState.localConnections = [
      {
        connectionId: "old",
        environmentId: "machine-a",
        isDesktop: true,
      },
    ];
    mockHeartbeats = [
      {
        connectionId: "old",
        lastSeen: Date.now() - LOCAL_SANDBOX_PRESENCE_GRACE_MS + 1000,
      },
    ];
    const stableDetails = mockGlobalState.localConnections;
    const { result, rerender } = renderHook(useSelectedComputerConnection);
    expect(result.current.selectedComputerUnavailable).toBe(false);
    act(() => jest.advanceTimersByTime(2000));
    expect(result.current.selectedComputerUnavailable).toBe(true);
    expect(result.current.sendDisabledReason).toContain("Reconnect");
    mockHeartbeats = [{ connectionId: "old", lastSeen: Date.now() }];
    rerender();
    expect(mockGlobalState.localConnections).toBe(stableDetails);
    expect(result.current.selectedComputerUnavailable).toBe(false);
    expect(mockGlobalState.sandboxPreference).toBe(
      "desktop-environment:machine-a",
    );
  });

  it("recognizes an online computer on a fast clock and still expires it after a crash", () => {
    jest.useFakeTimers();
    mockIsTauriEnvironment.mockReturnValue(false);
    mockGlobalState.sandboxPreference = "desktop-environment:machine-a";
    mockGlobalState.localConnections = [
      { connectionId: "old", environmentId: "machine-a", isDesktop: true },
    ];
    const fastBy = 10 * 60_000;
    const beat = () => {
      mockHeartbeats = [{ connectionId: "old", lastSeen: Date.now() - fastBy }];
    };
    beat();
    const { result, rerender } = renderHook(useSelectedComputerConnection);
    // One old heartbeat may also come from a computer that crashed.
    expect(result.current.selectedComputerUnavailable).toBe(true);

    for (let received = 0; received < 6; received += 1) {
      act(() => jest.advanceTimersByTime(30_000));
      beat();
      rerender();
      expect(result.current.selectedComputerUnavailable).toBe(false);
    }

    act(() => jest.advanceTimersByTime(LOCAL_SANDBOX_PRESENCE_GRACE_MS + 1));
    expect(result.current.selectedComputerUnavailable).toBe(true);
  });

  it("does not read a switch between two crashed computers as a new heartbeat", () => {
    mockIsTauriEnvironment.mockReturnValue(false);
    mockGlobalState.localConnections = ["a", "b"].map((id) => ({
      connectionId: id,
      environmentId: `machine-${id}`,
      isDesktop: true,
    }));
    mockHeartbeats = [
      { connectionId: "a", lastSeen: Date.now() - 2 * 3600_000 },
      { connectionId: "b", lastSeen: Date.now() - 3600_000 },
    ];
    mockGlobalState.sandboxPreference = "desktop-environment:machine-a";
    const { result, rerender } = renderHook(useSelectedComputerConnection);
    mockGlobalState.sandboxPreference = "desktop-environment:machine-b";
    rerender();
    expect(result.current.selectedComputerUnavailable).toBe(true);
  });

  it("does not trust one late heartbeat after sleep once others arrived on time", () => {
    jest.useFakeTimers();
    mockIsTauriEnvironment.mockReturnValue(false);
    mockGlobalState.sandboxPreference = "desktop-environment:machine-a";
    mockGlobalState.localConnections = [
      { connectionId: "old", environmentId: "machine-a", isDesktop: true },
    ];
    mockHeartbeats = [{ connectionId: "old", lastSeen: Date.now() }];
    const { result, rerender } = renderHook(useSelectedComputerConnection);
    act(() => jest.advanceTimersByTime(30_000));
    mockHeartbeats = [{ connectionId: "old", lastSeen: Date.now() }];
    rerender();
    const lastBeat = Date.now() + 30_000;
    act(() => jest.advanceTimersByTime(3600_000));
    mockHeartbeats = [{ connectionId: "old", lastSeen: lastBeat }];
    rerender();
    expect(result.current.selectedComputerUnavailable).toBe(true);
  });

  it("recovers on a fast clock after sleep, and expires even if the clock is then corrected", () => {
    jest.useFakeTimers();
    mockIsTauriEnvironment.mockReturnValue(false);
    mockGlobalState.sandboxPreference = "desktop-environment:machine-a";
    mockGlobalState.localConnections = [
      { connectionId: "old", environmentId: "machine-a", isDesktop: true },
    ];
    const fastBy = 10 * 60_000;
    const { result, rerender } = renderHook(useSelectedComputerConnection);
    const receive = (lateBy: number) => {
      const lastSeen = Date.now() - fastBy - lateBy;
      mockHeartbeats = [{ connectionId: "old", lastSeen }];
      rerender();
    };
    receive(0);
    act(() => jest.advanceTimersByTime(3600_000));
    receive(50 * 60_000);
    expect(result.current.selectedComputerUnavailable).toBe(true);

    act(() => jest.advanceTimersByTime(30_000));
    receive(0);
    expect(result.current.selectedComputerUnavailable).toBe(false);

    jest.setSystemTime(Date.now() - fastBy);
    act(() => jest.advanceTimersByTime(LOCAL_SANDBOX_PRESENCE_GRACE_MS + 2));
    expect(result.current.selectedComputerUnavailable).toBe(true);
  });

  it.each([
    ["runs", (ms: number) => jest.advanceTimersByTime(ms)],
    ["pauses", (ms: number) => jest.setSystemTime(Date.now() + ms)],
  ])(
    "does not trust a heartbeat held up by sleep while the steady clock %s",
    (_name, sleep) => {
      jest.useFakeTimers();
      mockIsTauriEnvironment.mockReturnValue(false);
      mockGlobalState.sandboxPreference = "desktop-environment:machine-a";
      mockGlobalState.localConnections = [
        { connectionId: "old", environmentId: "machine-a", isDesktop: true },
      ];
      mockHeartbeats = [{ connectionId: "old", lastSeen: Date.now() }];
      const { result, rerender } = renderHook(useSelectedComputerConnection);
      // The other computer goes off ten minutes into an hour of sleep here.
      const lastBeat = Date.now() + 10 * 60_000;
      act(() => void sleep(3600_000));
      mockHeartbeats = [{ connectionId: "old", lastSeen: lastBeat }];
      rerender();
      expect(result.current.selectedComputerUnavailable).toBe(true);
    },
  );

  it("keeps a healthy CLI session available between hourly token refreshes", () => {
    jest.useFakeTimers();
    mockIsTauriEnvironment.mockReturnValue(false);
    mockGlobalState.sandboxPreference = "cli-session";
    mockGlobalState.localConnections = [
      {
        connectionId: "cli-session",
        environmentId: "cli-machine",
        isDesktop: false,
      },
    ];
    const { result } = renderHook(useSelectedComputerConnection);
    act(() => jest.advanceTimersByTime(LOCAL_SANDBOX_PRESENCE_GRACE_MS + 1));
    expect(result.current.selectedComputerUnavailable).toBe(false);
    expect(result.current.sendDisabledReason).toBeUndefined();
  });

  afterEach(() => {
    jest.useRealTimers();
    mockHeartbeats = [{ connectionId: "stale-row", lastSeen: Date.now() }];
    mockHeartbeatsLoading = false;
    mockGlobalState.chatMode = "agent";
    mockGlobalState.sandboxPreference = "desktop";
    mockGlobalState.desktopBridgeStatus = "failed";
    mockGlobalState.localConnections = [
      { connectionId: "stale-row", isDesktop: true },
    ];
    mockIsTauriEnvironment.mockReturnValue(true);
  });

  it("uses the same initial markup, then checks the native bridge after mount", async () => {
    const container = document.createElement("div");
    container.innerHTML = renderToString(<Probe />);
    expect(container.textContent).toBe("Web:");
    const onRecoverableError = jest.fn();
    let root: ReturnType<typeof hydrateRoot>;
    await act(async () => {
      root = hydrateRoot(container, <Probe />, { onRecoverableError });
    });
    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(container.textContent).toBe(
      "Native:Reconnect your computer or choose another environment",
    );
    act(() => root.unmount());
  });

  it("keeps an empty initial remote snapshot pending before showing a disconnect", () => {
    jest.useFakeTimers();
    mockIsTauriEnvironment.mockReturnValue(false);
    mockGlobalState.sandboxPreference = "remote-kali";
    mockGlobalState.localConnections = undefined;

    const { result, rerender } = renderHook(() =>
      useSelectedComputerConnection(),
    );

    expect(result.current.computerConnectionPending).toBe(true);
    expect(result.current.sendDisabledReason).toBe(
      "Checking your computer connection",
    );

    mockGlobalState.localConnections = [];
    rerender();

    act(() => jest.advanceTimersByTime(750));

    expect(result.current.computerConnectionPending).toBe(false);
    expect(result.current.sendDisabledReason).toBe(
      "Reconnect your computer or choose another environment",
    );
  });

  it("does not surface a disconnect when the remote appears during the startup grace", () => {
    jest.useFakeTimers();
    mockIsTauriEnvironment.mockReturnValue(false);
    mockGlobalState.sandboxPreference = "remote-kali";
    mockGlobalState.localConnections = undefined;

    const { result, rerender } = renderHook(() =>
      useSelectedComputerConnection(),
    );
    expect(result.current.computerConnectionPending).toBe(true);

    mockGlobalState.localConnections = [];
    rerender();
    expect(result.current.computerConnectionPending).toBe(true);

    mockGlobalState.localConnections = [
      { connectionId: "remote-kali", isDesktop: false },
    ];
    rerender();

    expect(result.current.computerConnectionPending).toBe(false);
    expect(result.current.selectedComputerUnavailable).toBe(false);
    expect(result.current.sendDisabledReason).toBeUndefined();
    act(() => jest.advanceTimersByTime(750));
    expect(result.current.selectedComputerUnavailable).toBe(false);
  });

  it("keeps Ask sendable but reports a disconnected computer for Agent", () => {
    // The native bridge failed: an Agent turn cannot run on this computer.
    mockGlobalState.chatMode = "ask";
    const { result, rerender } = renderHook(useSelectedComputerConnection);
    expect(result.current.selectedComputerUnavailable).toBe(false);
    expect(result.current.sendDisabledReason).toBeUndefined();
    expect(result.current.agentSendDisabledReason).toBe(
      "Reconnect your computer or choose another environment",
    );

    mockGlobalState.chatMode = "agent";
    rerender();
    expect(result.current.sendDisabledReason).toBe(
      result.current.agentSendDisabledReason,
    );

    // Cloud needs no local computer in either mode.
    mockGlobalState.sandboxPreference = "e2b";
    rerender();
    expect(result.current.agentSendDisabledReason).toBeUndefined();
  });
});

it("waits for selected heartbeat loading without asking a healthy computer to reconnect", () => {
  mockIsTauriEnvironment.mockReturnValue(false);
  mockGlobalState.sandboxPreference = "desktop";
  mockGlobalState.localConnections = [
    { connectionId: "fresh", isDesktop: true },
  ];
  mockHeartbeats = [{ connectionId: "fresh", lastSeen: Date.now() }];
  mockHeartbeatsLoading = true;
  const { result, rerender } = renderHook(useSelectedComputerConnection);
  expect(result.current.sendDisabledReason).toBe(
    "Checking your computer connection",
  );
  mockHeartbeatsLoading = false;
  rerender();
  expect(result.current.sendDisabledReason).toBeUndefined();
});

it("does not subscribe to heartbeat updates for the native bridge or Cloud", () => {
  mockIsTauriEnvironment.mockReturnValue(true);
  mockGlobalState.sandboxPreference = "desktop";
  const { rerender } = renderHook(useSelectedComputerConnection);
  expect(mockHeartbeatQuery).toHaveBeenLastCalledWith(
    expect.anything(),
    "skip",
  );
  mockGlobalState.sandboxPreference = "e2b";
  rerender();
  expect(mockHeartbeatQuery).toHaveBeenLastCalledWith(
    expect.anything(),
    "skip",
  );
});

it("immediately marks a stale remote Desktop disconnected on switch without a 1-frame connected flicker", () => {
  jest.useFakeTimers();
  mockIsTauriEnvironment.mockReturnValue(false);
  const startTime = Date.now();
  mockGlobalState.sandboxPreference = "e2b";
  mockGlobalState.localConnections = [
    {
      connectionId: "dead-desktop",
      environmentId: "machine-dead",
      isDesktop: true,
    },
  ];
  mockHeartbeats = [
    {
      connectionId: "dead-desktop",
      lastSeen: startTime + 10_000,
    },
  ];

  const { result, rerender } = renderHook(useSelectedComputerConnection);
  expect(result.current.selectedComputerUnavailable).toBe(false);

  // Advance well past the heartbeat grace window while still on Cloud.
  act(() => {
    jest.advanceTimersByTime(LOCAL_SANDBOX_PRESENCE_GRACE_MS + 60_000);
  });

  // Switching to the stale remote Desktop must report unavailable on the very
  // first render without waiting for a post-render effect tick.
  mockGlobalState.sandboxPreference = "desktop-environment:machine-dead";
  rerender();
  expect(result.current.selectedComputerUnavailable).toBe(true);
  expect(result.current.sendDisabledReason).toContain("Reconnect");
});
