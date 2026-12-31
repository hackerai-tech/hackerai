import React from "react";
import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  CloudSandboxHealthButton,
  CloudSandboxHealthNotice,
  CloudSandboxHealthProvider,
  CloudSandboxHealthSettings,
} from "../CloudSandboxHealth";
import {
  ComposerStateProvider,
  useComposerActions,
  useComposerInput,
} from "@/app/contexts/ComposerState";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";
import { useGlobalStateCoreCompat } from "@/app/contexts/sidebar-selectors";
import { useIsVisuallyActive } from "@/lib/utils/visual-activity";
import { openSettingsDialog } from "@/lib/utils/settings-dialog";
import {
  cloudHealthAgentPrompt,
  evaluateCloudHealthMetricsAndWarnings,
  type CloudHealthSnapshot,
  type CloudHealthWorkspaceState,
  type SafeProcessEntry,
} from "@/lib/sandbox/cloud-health";

jest.mock("@/app/contexts/sidebar-selectors", () => ({
  useGlobalStateCoreCompat: jest.fn(),
}));
jest.mock("@/lib/utils/visual-activity", () => ({
  useIsVisuallyActive: jest.fn(() => true),
}));
jest.mock("@/lib/utils/settings-dialog", () => ({
  openSettingsDialog: jest.fn(),
}));
jest.mock("@/lib/analytics/client", () => ({
  captureQueuedAuthenticatedEvent: jest.fn(),
}));

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;

type Usage = {
  key?: string | null;
  state?: CloudHealthWorkspaceState;
  cpuPct?: number;
  memoryPct?: number;
  memoryTotalBytes?: number;
  shmPct?: number;
  items?: SafeProcessEntry[];
  /** The server's clock, when it differs from the browser's. */
  nowMs?: number;
};

/** A server reply whose warnings come from the real shared rules. */
function snapshot({
  key = "ws-a",
  state = "running",
  cpuPct = 20,
  memoryPct = 40,
  memoryTotalBytes = 4 * GIB,
  shmPct = 10,
  items = [],
  nowMs = Date.now(),
}: Usage = {}): CloudHealthSnapshot {
  const shmBytes = 512 * MIB;
  const tempStorage: CloudHealthSnapshot["tempStorage"] = {
    status: "available",
    observedAtMs: nowMs,
    ageMs: 0,
    tmp: {
      mount: "/tmp",
      fstype: "disk",
      sizeBytes: 20 * GIB,
      usedBytes: 5 * GIB,
      availableBytes: 15 * GIB,
      usedPct: 25,
    },
    shm: {
      mount: "/dev/shm",
      fstype: "tmpfs",
      sizeBytes: shmBytes,
      usedBytes: (shmBytes * shmPct) / 100,
      availableBytes: (shmBytes * (100 - shmPct)) / 100,
      usedPct: shmPct,
    },
  };
  return {
    enabled: true,
    workspaceKey: key,
    state,
    observedAtMs: nowMs,
    ...evaluateCloudHealthMetricsAndWarnings({
      state,
      samples: [15_000, 10_000, 5_000].map((ageMs) => ({
        timestampMs: nowMs - ageMs,
        cpuUsedPct: cpuPct,
        cpuCount: 4,
        memUsedBytes: (memoryTotalBytes * memoryPct) / 100,
        memTotalBytes: memoryTotalBytes,
        diskUsedBytes: 5 * GIB,
        diskTotalBytes: 20 * GIB,
      })),
      tempStorage,
      nowMs,
    }),
    tempStorage,
    uptime: {
      activeSessionStartedAtMs: nowMs - 18 * 60_000,
      workspaceCreatedAtMs: null,
      leaseEndsAtMs: null,
      pausedExpiresAtMs: null,
    },
    processes: {
      scope: "sandbox_processes",
      label: "Sandbox processes",
      observedAtMs: nowMs,
      stale: false,
      items,
      totalCount: items.length,
    },
    thresholds: {
      memoryWarningPct: 85,
      diskWarningPct: 85,
      tempStorageWarningPct: 80,
      sustainedMinSamples: 3,
      staleSampleMs: 90_000,
    },
  };
}

const process = (
  id: number,
  displayName: string,
  cpuPct: number,
  rssMib: number,
): SafeProcessEntry => ({
  id: `proc-${id}`,
  displayName,
  status: "running",
  cpuPct,
  rssBytes: rssMib * MIB,
});

const fetchMock = jest.fn();
const reply = (body: unknown, status = 200) => ({
  ok: status < 400,
  status,
  json: async () => body,
});
/** Every check from now on reports this usage at the time it is made. */
const serve = (usage: Usage) =>
  fetchMock.mockImplementation(async () => reply(snapshot(usage)));

const events = (name: string) =>
  jest
    .mocked(captureQueuedAuthenticatedEvent)
    .mock.calls.map(([call]) => call)
    .filter(({ event }) => event === name);

const setChatMode = jest.fn();
const useWorkspace = (sandboxPreference: string, subscription = "pro") =>
  jest
    .mocked(useGlobalStateCoreCompat)
    .mockReturnValue({ subscription, sandboxPreference, setChatMode } as never);

function Composer() {
  const input = useComposerInput();
  const { setInput } = useComposerActions();
  return (
    <textarea
      data-testid="chat-input"
      aria-label="Message"
      value={input}
      onChange={(event) => setInput(event.target.value)}
    />
  );
}

function Workspace({
  agentRunning = true,
  computerOpen = true,
}: {
  agentRunning?: boolean;
  computerOpen?: boolean;
}) {
  return (
    <ComposerStateProvider>
      <CloudSandboxHealthProvider agentRunning={agentRunning}>
        <CloudSandboxHealthNotice placement="chat" />
        <Composer />
        <CloudSandboxHealthButton
          phone={false}
          open={computerOpen}
          onRevealChat={jest.fn()}
        />
      </CloudSandboxHealthProvider>
    </ComposerStateProvider>
  );
}

/** Move time in short steps so React applies each reply before the next check. */
const advance = async (ms: number) => {
  for (let left = ms; left >= 0; left -= 5_000) {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(Math.min(left, 5_000));
    });
  }
  await act(async () => {});
};
const setup = () =>
  userEvent.setup({ advanceTimers: (ms) => jest.advanceTimersByTime(ms) });
const headerButton = () =>
  screen.queryByRole("button", { name: /^Cloud workspace/ });

describe("Cloud workspace health", () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: Date.parse("2026-12-30T15:00:00.000Z") });
    jest.clearAllMocks();
    global.fetch = fetchMock as unknown as typeof fetch;
    jest.mocked(useIsVisuallyActive).mockReturnValue(true);
    useWorkspace("e2b");
    serve({});
  });
  afterEach(() => jest.useRealTimers());

  it.each([
    ["a local computer", "desktop", "pro", true],
    ["a free account", "e2b", "free", true],
    ["no Agent task running", "e2b", "pro", false],
  ])("never checks with %s", async (_case, sandbox, plan, agentRunning) => {
    useWorkspace(sandbox, plan);
    serve({ shmPct: 95 });
    render(<Workspace agentRunning={agentRunning} />);
    await advance(60_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows nothing while the only thing under load is the CPU", async () => {
    serve({ cpuPct: 100 });
    render(<Workspace />);
    await advance(60_000);
    expect(fetchMock).toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
    expect(headerButton()).toBeNull();
    expect(events("cloud_sandbox_health_warning_shown")).toHaveLength(0);
  });

  it("puts the fix in the message box without losing the draft or sending it", async () => {
    const user = setup();
    serve({ shmPct: 91, items: [process(1, "secret-tool", 10, 20)] });
    render(<Workspace />);
    await advance(0);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Temporary storage is 91% full",
    );

    await user.type(screen.getByLabelText("Message"), "Then scan port 80");
    const ask = screen.getByRole("button", { name: "Ask Agent to clear it" });
    await user.click(ask);
    await user.click(ask);
    await advance(50);

    const prompt = cloudHealthAgentPrompt({
      resource: "temp_storage",
      affectedMount: "/dev/shm",
    });
    expect(screen.getByLabelText("Message")).toHaveValue(
      `Then scan port 80\n\n${prompt}`,
    );
    expect(screen.getByLabelText("Message")).toHaveFocus();
    expect(setChatMode).toHaveBeenCalledWith("agent");
    expect(events("cloud_sandbox_health_warning_shown")).toHaveLength(1);
    expect(events("cloud_sandbox_health_action_clicked")[0]).toMatchObject({
      properties: { resource: "temp_storage", action: "ask_agent" },
    });
    expect(
      JSON.stringify(jest.mocked(captureQueuedAuthenticatedEvent).mock.calls),
    ).not.toMatch(/secret-tool|port 80/);
  });

  it("offers a bigger workspace for memory only when there is one", async () => {
    const user = setup();
    serve({ memoryPct: 88 });
    const { unmount } = render(<Workspace />);
    await advance(0);
    await user.click(
      screen.getByRole("button", { name: "Change workspace size" }),
    );
    expect(openSettingsDialog).toHaveBeenCalledWith("Agents");
    expect(screen.getByLabelText("Message")).toHaveValue("");
    unmount();

    serve({ memoryPct: 88, memoryTotalBytes: 8 * GIB });
    render(<Workspace />);
    await advance(0);
    expect(
      screen.getByRole("button", { name: "Ask Agent to free it up" }),
    ).toBeInTheDocument();
  });

  it("stays dismissed until the problem gets worse or the workspace changes", async () => {
    const user = setup();
    serve({ shmPct: 84 });
    render(<Workspace />);
    await advance(0);
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    await advance(30_000);
    expect(screen.queryByRole("status")).toBeNull();
    // The way back to it stays in Computer while the problem lasts.
    expect(headerButton()).toBeInTheDocument();

    serve({ shmPct: 93 });
    await advance(30_000);
    expect(screen.getByRole("status")).toHaveTextContent("93% full");
    await user.click(screen.getByRole("button", { name: "Dismiss" }));

    // A recovering workspace has no key, so B must still be told from A.
    serve({ key: null, state: "recovering" });
    await advance(30_000);
    serve({ key: "ws-b", shmPct: 93 });
    await advance(30_000);
    expect(screen.getByRole("status")).toHaveTextContent("93% full");
  });

  it("keeps checking a warning after the task ends, then stops once it clears", async () => {
    serve({ shmPct: 91 });
    const { rerender } = render(<Workspace />);
    await advance(0);
    rerender(<Workspace agentRunning={false} />);
    await advance(30_000);
    expect(screen.getByRole("status")).toBeInTheDocument();

    serve({ shmPct: 20 });
    await advance(30_000);
    expect(screen.queryByRole("status")).toBeNull();
    expect(events("cloud_sandbox_health_warning_recovered")).toHaveLength(1);

    const checks = fetchMock.mock.calls.length;
    await advance(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(checks);
  });

  it("drops a warning once its reading is too old to trust", async () => {
    serve({ memoryPct: 95 });
    render(<Workspace />);
    await advance(0);
    fetchMock.mockImplementation(async () =>
      reply({ enabled: true, error: "unavailable" }, 503),
    );
    await advance(60_000);
    expect(screen.getByRole("status")).toBeInTheDocument();
    await advance(40_000);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("trusts a fresh reading when the browser clock is ahead", async () => {
    serve({ memoryPct: 95, nowMs: Date.now() - 120_000 });
    render(<Workspace />);
    await advance(0);
    expect(screen.getByRole("status")).toHaveTextContent("Memory is 95% full");
  });

  it("cancels a check in flight and stops when the page is hidden", async () => {
    let signal: AbortSignal | undefined;
    fetchMock.mockImplementation((_url: string, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      return new Promise(() => {});
    });
    const { rerender } = render(<Workspace />);
    await advance(0);
    expect(signal?.aborted).toBe(false);

    jest.mocked(useIsVisuallyActive).mockReturnValue(false);
    rerender(<Workspace />);
    expect(signal?.aborted).toBe(true);
    await advance(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("explains the problem first in details, then the three biggest programs", async () => {
    const user = setup();
    serve({
      cpuPct: 68,
      // What a 4 GB workspace reports: the system keeps the rest.
      memoryPct: 42,
      memoryTotalBytes: 3.8 * GIB,
      shmPct: 91,
      items: [
        process(1, "python3", 4, 128),
        process(2, "chromium", 40, 300),
        process(3, "chromium", 12, 320),
        process(4, "httpx", 216, 410),
        process(5, "bash", 0, 4),
      ],
    });
    const { rerender } = render(<Workspace />);
    await advance(0);
    await user.click(headerButton()!);

    const details = screen.getByRole("dialog", { name: "Cloud workspace" });
    expect(within(details).getByText("On for 18 min")).toBeInTheDocument();
    expect(
      within(details)
        .getAllByRole("meter")
        .map((meter) => meter.getAttribute("aria-valuetext")),
    ).toEqual(["91% full", "68%", "1.6 of 4 GB", "5 of 20 GB"]);
    // `ps` reports 216% of one core; that is 54% of this 4 vCPU workspace.
    expect(
      within(details)
        .getAllByRole("row")
        .slice(1)
        .map((row) => row.textContent),
    ).toEqual(["httpx54%410 MB", "chromium13%620 MB", "python31%128 MB"]);

    rerender(<Workspace computerOpen={false} />);
    await advance(500);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  describe("in Settings", () => {
    it("shows readings when nothing is wrong", async () => {
      serve({ cpuPct: 12 });
      render(<CloudSandboxHealthSettings />);
      await advance(0);
      expect(
        screen.getByRole("region", { name: "Cloud workspace usage" }),
      ).toBeInTheDocument();
      expect(screen.getByRole("meter", { name: "CPU" })).toHaveAttribute(
        "aria-valuetext",
        "12%",
      );
      expect(events("cloud_sandbox_health_view_exposed")).toHaveLength(1);
    });

    it("does not present old numbers for a paused workspace", async () => {
      serve({ state: "paused" });
      render(<CloudSandboxHealthSettings />);
      await advance(0);
      expect(screen.getByText("Paused")).toBeInTheDocument();
      expect(screen.queryByRole("meter")).toBeNull();
    });

    it("lets the person retry a failed check", async () => {
      const user = setup();
      fetchMock.mockImplementation(async () =>
        reply({ enabled: true, error: "timeout" }),
      );
      render(<CloudSandboxHealthSettings />);
      await advance(0);
      serve({});
      await user.click(screen.getByRole("button", { name: "Try again" }));
      expect(await screen.findAllByRole("meter")).toHaveLength(3);
    });

    it("stays hidden and stops asking while the feature is off", async () => {
      fetchMock.mockImplementation(async () => reply({ enabled: false }));
      const { container } = render(<CloudSandboxHealthSettings />);
      await advance(120_000);
      expect(container).toBeEmptyDOMElement();
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  });
});
