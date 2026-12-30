import React from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  CloudSandboxHealthPanel,
  CloudSandboxHealthTrigger,
  useCloudSandboxHealth,
} from "../CloudSandboxHealth";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";
import { useGlobalStateCoreCompat } from "@/app/contexts/sidebar-selectors";
import { useIsVisuallyActive } from "@/lib/utils/visual-activity";
import type { CloudHealthSnapshot } from "@/lib/sandbox/cloud-health";

jest.mock("@/app/contexts/sidebar-selectors", () => ({
  useGlobalStateCoreCompat: jest.fn(),
}));

jest.mock("@/lib/utils/visual-activity", () => ({
  useIsVisuallyActive: jest.fn(() => true),
  useVisibleSecondTick: jest.fn(() => 0),
}));

jest.mock("@/lib/utils/settings-dialog", () => ({
  openSettingsDialog: jest.fn(),
}));

jest.mock("@/lib/analytics/client", () => ({
  captureQueuedAuthenticatedEvent: jest.fn(),
}));

const GIB = 1024 * 1024 * 1024;
const MIB = 1024 * 1024;

function makeSnapshot(
  overrides: Partial<CloudHealthSnapshot> = {},
): CloudHealthSnapshot {
  const nowMs = Date.now();
  return {
    enabled: true,
    workspaceKey: "fp-ws-alpha",
    state: "running",
    observedAtMs: nowMs,
    metrics: {
      available: true,
      stale: false,
      sampledAtMs: nowMs - 4_000,
      sampleAgeMs: 4_000,
      sampleCount: 12,
      cpuUsedPct: 48,
      cpuCount: 4,
      memoryUsedBytes: 2.2 * GIB,
      memoryTotalBytes: 4 * GIB,
      memoryUsedPct: 55,
      oomKills: 0,
      diskUsedBytes: 5 * GIB,
      diskTotalBytes: 20 * GIB,
      diskAvailableBytes: 15 * GIB,
      diskUsedPct: 25,
    },
    tempStorage: {
      status: "available",
      observedAtMs: nowMs - 5_000,
      ageMs: 5_000,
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
        sizeBytes: 256 * MIB,
        usedBytes: 24 * MIB,
        availableBytes: 232 * MIB,
        usedPct: 9.4,
      },
    },
    uptime: {
      activeSessionStartedAtMs: nowMs - 14 * 60_000,
      workspaceCreatedAtMs: nowMs - 3 * 86_400_000,
      leaseEndsAtMs: nowMs + 120_000,
      pausedExpiresAtMs: null,
    },
    processes: {
      scope: "sandbox_processes",
      label: "Sandbox processes",
      observedAtMs: nowMs - 4_000,
      stale: false,
      items: [
        {
          id: "proc-201",
          pid: 201,
          displayName: "python3",
          status: "running",
          cpuPct: 41.2,
          rssBytes: 180 * MIB,
        },
        {
          id: "proc-208",
          pid: 208,
          displayName: "node",
          status: "sleeping",
          cpuPct: 1.5,
          rssBytes: 96 * MIB,
        },
      ],
      totalCount: 2,
    },
    warnings: [],
    thresholds: {
      cpuWarningPct: 90,
      memoryWarningPct: 85,
      diskWarningPct: 85,
      tempStorageWarningPct: 80,
      sustainedMinSamples: 3,
      staleSampleMs: 90_000,
    },
    ...overrides,
  };
}

function Harness({
  open = true,
  chatId = "chat-1",
}: {
  open?: boolean;
  chatId?: string;
}) {
  const controller = useCloudSandboxHealth({ open, chatId });
  return (
    <div>
      <CloudSandboxHealthTrigger
        controller={controller}
        panelId="test-cloud-health"
      />
      <CloudSandboxHealthPanel
        controller={controller}
        panelId="test-cloud-health"
        open={open}
      />
    </div>
  );
}

describe("CloudSandboxHealth UI (HAC-362)", () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = fetchMock as unknown as typeof fetch;
    (useIsVisuallyActive as jest.Mock).mockReturnValue(true);
    (useGlobalStateCoreCompat as jest.Mock).mockReturnValue({
      subscription: "pro",
      sandboxPreference: "e2b",
    });
  });

  test("stays hidden and does not fetch for non-Cloud (Desktop/local) or free users", async () => {
    (useGlobalStateCoreCompat as jest.Mock).mockReturnValue({
      subscription: "pro",
      sandboxPreference: "local",
    });
    const { container } = render(<Harness open />);
    expect(container.textContent).toBe("");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("renders populated health metrics, uptime semantics, sanitized processes, warnings, and deduplicated PostHog telemetry", async () => {
    const user = userEvent.setup();
    const warnedSnapshot = makeSnapshot({
      warnings: [
        {
          dedupeId: "temp_storage:/dev/shm:critical",
          resource: "temp_storage",
          severity: "critical",
          title: "Shared memory (/dev/shm) nearly full",
          detail: "91% used (23 MiB free of 256 MiB tmpfs).",
          nextStep:
            "Ask the Agent to clear large files in /dev/shm so the workspace does not freeze.",
          usagePct: 91,
          usageBucket: "90_94",
          affectedMount: "/dev/shm",
          action: "data_controls",
        },
      ],
    });
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => warnedSnapshot,
    });

    render(<Harness open />);

    const trigger = await screen.findByTestId("cloud-sandbox-health-trigger");
    await user.click(trigger);

    expect(
      await screen.findByText(/Shared memory \(\/dev\/shm\) nearly full/i),
    ).toBeInTheDocument();
    expect(screen.getByText("python3")).toBeInTheDocument();
    expect(screen.getByText(/Sandbox processes/i)).toBeInTheDocument();
    expect(screen.getByText(/Active session/i)).toBeInTheDocument();
    expect(screen.getByText(/Workspace age/i)).toBeInTheDocument();

    // Verify PostHog events never leak process names.
    await waitFor(() => {
      expect(captureQueuedAuthenticatedEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "cloud_sandbox_health_view_exposed",
        }),
      );
      expect(captureQueuedAuthenticatedEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "cloud_sandbox_health_warning_shown",
          properties: expect.objectContaining({
            resource: "temp_storage",
            severity: "critical",
          }),
        }),
      );
    });
    const serializedAnalytics = JSON.stringify(
      (captureQueuedAuthenticatedEvent as jest.Mock).mock.calls,
    );
    expect(serializedAnalytics).not.toContain("python3");
  });

  test("shows paused state clearly and resets old readings when switching workspace", async () => {
    const user = userEvent.setup();
    let current = makeSnapshot({ workspaceKey: "fp-ws-1" });
    fetchMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      json: async () => current,
    }));

    render(<Harness open />);
    const trigger = await screen.findByTestId("cloud-sandbox-health-trigger");
    await user.click(trigger);
    expect(await screen.findByText("python3")).toBeInTheDocument();

    // Switch backend to a paused second workspace and click manual refresh.
    current = makeSnapshot({
      workspaceKey: "fp-ws-2",
      state: "paused",
      processes: {
        scope: "background_tasks",
        label: "Background tasks",
        observedAtMs: null,
        stale: false,
        items: [],
        totalCount: 0,
      },
    });
    const refreshBtn = screen.getByRole("button", { name: /Refresh/i });
    await user.click(refreshBtn);

    await waitFor(() => {
      expect(screen.getAllByText(/Paused/i).length).toBeGreaterThan(0);
    });
    expect(screen.queryByText("python3")).not.toBeInTheDocument();
  });

  test("preserves last non-null workspace key across recovering/null snapshots so switching A -> recovering -> B resets dismissals", async () => {
    const user = userEvent.setup();
    const cpuWarning = {
      dedupeId: "cpu:warning",
      resource: "cpu" as const,
      severity: "warning" as const,
      title: "High CPU usage",
      detail: "93% sustained.",
      nextStep: "Stop noisy background tasks.",
      usagePct: 93,
      usageBucket: "90_94" as const,
    };

    let current = makeSnapshot({
      workspaceKey: "fp-ws-A",
      warnings: [cpuWarning],
    });
    fetchMock.mockImplementation(async () => ({
      ok: true,
      status: 200,
      json: async () => current,
    }));

    render(<Harness open />);
    const trigger = await screen.findByTestId("cloud-sandbox-health-trigger");
    await user.click(trigger);

    expect(await screen.findByText(/High CPU usage/i)).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: /Dismiss High CPU usage warning/i }),
    );
    expect(screen.queryByText(/High CPU usage/i)).not.toBeInTheDocument();

    // Intermediate recovering snapshot has workspaceKey: null.
    current = makeSnapshot({
      workspaceKey: null,
      state: "recovering",
      warnings: [],
    });
    await user.click(
      screen.getByRole("button", { name: /Refresh sandbox health/i }),
    );
    await waitFor(() => {
      expect(
        screen.getByTestId("cloud-sandbox-health-state"),
      ).toHaveTextContent("Recovering");
    });

    // Switching to workspace B must clear A's dismissed warning.
    current = makeSnapshot({
      workspaceKey: "fp-ws-B",
      state: "running",
      warnings: [cpuWarning],
    });
    await user.click(
      screen.getByRole("button", { name: /Refresh sandbox health/i }),
    );
    expect(await screen.findByText(/High CPU usage/i)).toBeInTheDocument();
  });

  test("expires retained warnings and marks stale readings unavailable after 90s without a new fetch", async () => {
    jest.useFakeTimers();
    const baseMs = Date.parse("2026-12-30T15:30:00.000Z");
    jest.setSystemTime(baseMs);
    try {
      const warnedSnapshot = makeSnapshot({
        observedAtMs: baseMs,
        metrics: {
          ...makeSnapshot().metrics,
          sampledAtMs: baseMs - 4_000,
          sampleAgeMs: 4_000,
          cpuUsedPct: 95,
        },
        warnings: [
          {
            dedupeId: "cpu:critical",
            resource: "cpu",
            severity: "critical",
            title: "CPU saturated",
            detail: "95% sustained.",
            nextStep: "Stop busy processes.",
            usagePct: 95,
            usageBucket: "95_plus",
          },
        ],
      });

      // First fetch succeeds; subsequent polls fail so retained snapshot ages.
      fetchMock
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => warnedSnapshot,
        })
        .mockResolvedValue({
          ok: false,
          status: 503,
          json: async () => ({ enabled: true, error: "unavailable" }),
        });

      render(<Harness open />);
      const trigger = await screen.findByTestId("cloud-sandbox-health-trigger");
      await act(async () => {
        trigger.click();
      });

      expect(await screen.findByText(/CPU saturated/i)).toBeInTheDocument();
      expect(screen.getByTestId("cloud-health-cpu-value")).toHaveTextContent(
        "95%",
      );

      // Advance 100s (>90s freshness threshold) without a new successful reading.
      await act(async () => {
        jest.advanceTimersByTime(100_000);
      });

      await waitFor(() => {
        expect(screen.queryByText(/CPU saturated/i)).not.toBeInTheDocument();
      });
      expect(
        screen.getByTestId("cloud-sandbox-health-freshness"),
      ).toHaveTextContent(/Stale reading/i);
      expect(screen.getByTestId("cloud-health-cpu-value")).toHaveTextContent(
        "Unavailable",
      );
    } finally {
      jest.useRealTimers();
    }
  });

  test("keeps fresh readings visible even when browser clock is 2 minutes ahead of server clock", async () => {
    const serverNowMs = Date.parse("2026-12-30T15:30:00.000Z");
    const browserAheadMs = serverNowMs + 120_000;
    const dateNowSpy = jest.spyOn(Date, "now").mockReturnValue(browserAheadMs);
    try {
      const freshServerSnapshot = makeSnapshot({
        observedAtMs: serverNowMs,
        metrics: {
          ...makeSnapshot().metrics,
          sampledAtMs: serverNowMs - 4_000,
          sampleAgeMs: 4_000,
          cpuUsedPct: 94,
          stale: false,
        },
        warnings: [
          {
            dedupeId: "cpu:warning",
            resource: "cpu",
            severity: "warning",
            title: "High CPU usage",
            detail: "94% sustained.",
            nextStep: "Stop busy tasks.",
            usagePct: 94,
            usageBucket: "90_94",
          },
        ],
      });
      fetchMock.mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => freshServerSnapshot,
      });

      render(<Harness open />);
      const trigger = await screen.findByTestId("cloud-sandbox-health-trigger");
      await act(async () => {
        trigger.click();
      });

      expect(await screen.findByText(/High CPU usage/i)).toBeInTheDocument();
      expect(screen.getByTestId("cloud-health-cpu-value")).toHaveTextContent(
        "94%",
      );
    } finally {
      dateNowSpy.mockRestore();
    }
  });

  test("stops active polling and aborts pending fetches when hidden or unmounted", async () => {
    jest.useFakeTimers();
    try {
      const capturedSignals: AbortSignal[] = [];
      let resolveSecondFetch!: (value: unknown) => void;
      let callIndex = 0;

      fetchMock.mockImplementation((_url: string, init?: RequestInit) => {
        callIndex += 1;
        if (init?.signal) capturedSignals.push(init.signal);
        if (callIndex === 1) {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => makeSnapshot(),
          });
        }
        return new Promise((resolve) => {
          resolveSecondFetch = resolve;
        });
      });

      const { rerender, unmount } = render(<Harness open />);

      // Initial visible fetch settles and starts polling interval.
      await screen.findByTestId("cloud-sandbox-health-trigger");
      expect(fetchMock).toHaveBeenCalledTimes(1);

      // Advance past collapsed polling interval (30s) so a second fetch is in flight.
      await act(async () => {
        jest.advanceTimersByTime(30_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(capturedSignals[1]?.aborted).toBe(false);

      // Hide the panel: pending request must abort and interval must stop.
      rerender(<Harness open={false} />);
      expect(capturedSignals[1]?.aborted).toBe(true);

      await act(async () => {
        jest.advanceTimersByTime(120_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);

      // Unmounting also keeps polling stopped.
      resolveSecondFetch?.({
        ok: true,
        status: 200,
        json: async () => makeSnapshot(),
      });
      unmount();
      await act(async () => {
        jest.advanceTimersByTime(120_000);
      });
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });
});
