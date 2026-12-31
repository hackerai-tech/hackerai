import React from "react";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { AttachmentButton } from "@/app/components/AttachmentButton";
import { useCloudTaskNetwork } from "@/app/hooks/useCloudTaskNetwork";
import { CloudTaskNetworkChip } from "../CloudTaskNetworkChip";
import { CloudTaskNetworkApprovalPrompt } from "../CloudTaskNetworkApprovalPrompt";
import { useGlobalStateCoreCompat } from "@/app/contexts/sidebar-selectors";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";

jest.mock("@/app/contexts/sidebar-selectors", () => ({
  useGlobalStateCoreCompat: jest.fn(),
}));

jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: jest.fn(),
  captureQueuedAuthenticatedEvent: jest.fn(),
  captureUpgradeCtaImpression: jest.fn(),
}));

jest.mock("sonner", () => ({ toast: { error: jest.fn() } }));

function Harness({
  chatId = "chat-ui-1",
  isGenerating = false,
  hasMessages = false,
}: {
  chatId?: string;
  isGenerating?: boolean;
  hasMessages?: boolean;
}) {
  const controller = useCloudTaskNetwork({
    chatId,
    chatMode: "agent",
    isGenerating,
    hasMessages,
  });
  return (
    <div>
      <CloudTaskNetworkApprovalPrompt controller={controller} />
      <AttachmentButton
        onAttachClick={jest.fn()}
        goalMenu={{
          active: false,
          layout: "desktop",
          onSelect: jest.fn(),
          onFocusComposer: jest.fn(),
        }}
        taskNetwork={controller.canChoose ? controller : undefined}
      />
      <CloudTaskNetworkChip controller={controller} />
    </div>
  );
}

const ALL_MODES = [
  "workspace_default",
  "internet",
  "restricted",
  "offline",
  "ask_before_connecting",
];

function ok(body: unknown) {
  return { ok: true, status: 200, json: async () => body };
}

function unavailable() {
  return {
    ok: false,
    status: 503,
    json: async () => ({ error: "unavailable" }),
  };
}

function taskState({
  mode = "workspace_default",
  workspaceMode = "unrestricted",
  allowedModes = ALL_MODES,
  approvedDestinations = [],
  deniedDestinations = [],
  pendingApproval = null,
}: {
  mode?: string;
  workspaceMode?: string;
  allowedModes?: string[];
  approvedDestinations?: string[];
  deniedDestinations?: string[];
  pendingApproval?: ReturnType<typeof approval> | null;
} = {}) {
  return ok({
    enabled: true,
    workspacePolicy: { mode: workspaceMode, allowCount: 0 },
    allowedModes,
    cappedByWorkspace: workspaceMode !== "unrestricted",
    taskPolicy: {
      policy: { mode, allow: [] },
      locked: mode !== "workspace_default",
      verified: mode !== "workspace_default",
      explicitSelection: mode !== "workspace_default",
      approvedDestinations,
      deniedDestinations,
    },
    pendingApproval,
  });
}

function approval(chatId: string, destination: string) {
  return {
    requestId: `req-${chatId}`,
    chatId,
    destination,
    destinationKind: "hostname",
    reason: "Fetch authorized OpenAPI specification",
    status: "pending",
    createdAtMs: Date.now(),
    expiresAtMs: Date.now() + 300_000,
  };
}

const openPlusMenu = async (user: ReturnType<typeof userEvent.setup>) => {
  await user.click(
    screen.getByRole("button", { name: "Add files or pursue a goal" }),
  );
  return screen.findByRole("menu");
};

const accessRequest = () =>
  screen.queryByRole("region", { name: "Internet access request" });

describe("Internet access per Cloud task (HAC-361)", () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
    (useGlobalStateCoreCompat as jest.Mock).mockReturnValue({
      subscription: "pro",
      sandboxPreference: "e2b",
    });
  });

  test("is not offered on a local computer", async () => {
    const user = userEvent.setup();
    (useGlobalStateCoreCompat as jest.Mock).mockReturnValue({
      subscription: "pro",
      sandboxPreference: "local",
    });
    render(<Harness />);
    const menu = await openPlusMenu(user);
    expect(within(menu).queryByText("Internet access")).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("shows nothing in the message box until a limit is chosen from the + menu, and can undo it", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? ok({ ok: true, policy: JSON.parse(String(init.body)).policy })
        : taskState(),
    );
    const savedModes = () =>
      fetchMock.mock.calls
        .filter(([, init]) => init?.method === "POST")
        .map(([, init]) => JSON.parse(String(init.body)).policy.mode);

    render(<Harness />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(screen.queryByText("No internet")).not.toBeInTheDocument();
    expect(captureQueuedAuthenticatedEvent).not.toHaveBeenCalled();

    await openPlusMenu(user);
    await user.click(
      await screen.findByRole("menuitem", { name: "Internet access On" }),
    );
    expect(captureQueuedAuthenticatedEvent).toHaveBeenCalledWith(
      expect.objectContaining({ event: "cloud_task_network_exposed" }),
    );
    expect(
      screen.getAllByRole("menuitemradio").map((item) => item.textContent),
    ).toEqual([
      "On",
      "Ask firstApprove each new site.",
      "OffNo internet for this task.",
    ]);
    // Swapping pages removes the focused row; the keyboard must follow.
    expect(screen.getByRole("menuitemradio", { name: "On" })).toHaveFocus();

    await user.keyboard("{ArrowDown}{ArrowDown}{Enter}");
    expect(await screen.findByText("No internet")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument(),
    );
    expect(savedModes()).toEqual(["offline"]);

    await user.click(
      screen.getByRole("button", { name: "Use default internet access" }),
    );
    await waitFor(() =>
      expect(screen.queryByText("No internet")).not.toBeInTheDocument(),
    );
    expect(savedModes()).toEqual(["offline", "workspace_default"]);
  });

  test("returns to the + menu with the keyboard still in place", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async () => taskState());
    render(<Harness />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await openPlusMenu(user);
    await user.click(
      await screen.findByRole("menuitem", { name: "Internet access On" }),
    );
    await user.click(
      screen.getByRole("menuitem", { name: "Back from Internet access" }),
    );
    expect(
      screen.getByRole("menuitem", { name: "Internet access On" }),
    ).toHaveFocus();
    expect(
      screen.getByRole("menuitem", { name: "Add photos & files" }),
    ).toBeInTheDocument();
  });

  test("does not claim the internet is off when saving fails", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === "POST" ? unavailable() : taskState(),
    );
    render(<Harness />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await openPlusMenu(user);
    await user.click(
      await screen.findByRole("menuitem", { name: "Internet access On" }),
    );
    await user.click(screen.getByRole("menuitemradio", { name: /^Off/ }));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Couldn’t change internet access. Try again.",
      ),
    );
    expect(screen.getByRole("menuitemradio", { name: "On" })).toBeChecked();
    expect(screen.queryByText("No internet")).not.toBeInTheDocument();
  });

  test("offers no choice when the workspace is already offline, and says when it is limited", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (url: string) =>
      url.includes("offline-workspace")
        ? taskState({
            workspaceMode: "offline",
            allowedModes: ["workspace_default", "offline"],
          })
        : taskState({ workspaceMode: "restricted" }),
    );
    const { unmount } = render(<Harness chatId="offline-workspace" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const menu = await openPlusMenu(user);
    expect(within(menu).queryByText("Internet access")).not.toBeInTheDocument();
    unmount();

    render(<Harness chatId="limited-workspace" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    await openPlusMenu(user);
    await user.click(
      await screen.findByRole("menuitem", { name: "Internet access Limited" }),
    );
    expect(
      screen.getByRole("menuitemradio", {
        name: "On Only the sites allowed in Settings.",
      }),
    ).toBeChecked();
  });

  test("locks the choice once the task has started and lists decided sites", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async () =>
      taskState({
        mode: "ask_before_connecting",
        approvedDestinations: ["docs.example.com"],
        deniedDestinations: ["tracker.example.net"],
      }),
    );
    render(<Harness hasMessages />);
    await user.click(await screen.findByRole("button", { name: "Ask first" }));
    expect(await screen.findByText("docs.example.com")).toBeInTheDocument();
    expect(screen.getByText("tracker.example.net")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Use default internet access" }),
    ).not.toBeInTheDocument();
    await user.keyboard("{Escape}");

    const menu = await openPlusMenu(user);
    expect(within(menu).queryByText("Internet access")).not.toBeInTheDocument();
  });

  test.each([
    ["Allow", "approve"],
    ["Don’t allow", "deny"],
  ])(
    "asks about the exact site and sends %s once",
    async (button, decision) => {
      const user = userEvent.setup();
      fetchMock.mockImplementation(async (url: string) =>
        url === "/api/agent/task-network/decision"
          ? ok({ ok: true, destination: "staging.example.com" })
          : taskState({
              mode: "ask_before_connecting",
              pendingApproval: approval("chat-ui-ask", "staging.example.com"),
            }),
      );
      render(<Harness chatId="chat-ui-ask" isGenerating hasMessages />);

      expect(
        await screen.findByText("Let Agent connect to staging.example.com?"),
      ).toBeInTheDocument();
      expect(accessRequest()).toHaveTextContent(
        "Fetch authorized OpenAPI specification",
      );
      await user.click(screen.getByRole("button", { name: button }));

      await waitFor(() => expect(accessRequest()).not.toBeInTheDocument());
      expect(
        fetchMock.mock.calls.filter(([url]) =>
          String(url).endsWith("decision"),
        ),
      ).toEqual([
        [
          "/api/agent/task-network/decision",
          expect.objectContaining({
            method: "POST",
            body: JSON.stringify({
              chatId: "chat-ui-ask",
              requestId: "req-chat-ui-ask",
              decision,
            }),
          }),
        ],
      ]);
    },
  );

  test("re-enables approval buttons after a failed decision POST triggers refresh", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (url: string) =>
      url === "/api/agent/task-network/decision"
        ? unavailable()
        : taskState({
            mode: "ask_before_connecting",
            pendingApproval: approval("chat-retry-dec", "retry.example.com"),
          }),
    );
    render(<Harness chatId="chat-retry-dec" isGenerating hasMessages />);

    const allow = await screen.findByRole("button", { name: "Allow" });
    await user.click(allow);

    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await waitFor(() => {
      expect(allow).toBeEnabled();
      expect(screen.getByRole("button", { name: "Don’t allow" })).toBeEnabled();
    });
  });

  test("keeps approval polling recoverable after a transient HTTP 503 failure", async () => {
    jest.useFakeTimers();
    try {
      let calls = 0;
      fetchMock.mockImplementation(async () => {
        calls += 1;
        if (calls === 2) return unavailable();
        return taskState({
          mode: "ask_before_connecting",
          pendingApproval:
            calls >= 3
              ? approval("chat-poll-503", "recovered.example.com")
              : null,
        });
      });
      render(<Harness chatId="chat-poll-503" isGenerating hasMessages />);

      // Initial load succeeds.
      await waitFor(() =>
        expect(screen.getByText("Ask first")).toBeInTheDocument(),
      );
      expect(calls).toBe(1);

      // First poll hits transient 503; polling must stay enabled with backoff (8s).
      await act(async () => {
        jest.advanceTimersByTime(4_000);
      });
      await waitFor(() => expect(calls).toBe(2));

      // Next poll runs after 8s backoff and recovers with the pending approval.
      await act(async () => {
        jest.advanceTimersByTime(8_000);
      });
      expect(
        await screen.findByText("Let Agent connect to recovered.example.com?"),
      ).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  test("retries transient HTTP 503 on initial load and surfaces pending approval once recovered", async () => {
    jest.useFakeTimers();
    try {
      let calls = 0;
      fetchMock.mockImplementation(async () => {
        calls += 1;
        return calls === 1
          ? unavailable()
          : taskState({
              mode: "ask_before_connecting",
              pendingApproval: approval(
                "chat-init-503",
                "init-recovered.example.com",
              ),
            });
      });
      render(<Harness chatId="chat-init-503" isGenerating hasMessages />);

      // Let the initial 503 fetch settle and commit transientLoadError state.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(calls).toBe(1);
      expect(screen.queryByText("Ask first")).not.toBeInTheDocument();

      await act(async () => {
        await jest.advanceTimersByTimeAsync(8_000);
      });
      expect(
        screen.getByText("Let Agent connect to init-recovered.example.com?"),
      ).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  test("retries transient 503 after switching from a loaded chat A to chat B", async () => {
    jest.useFakeTimers();
    try {
      let chatBCalls = 0;
      fetchMock.mockImplementation(async (url: string) => {
        if (!url.includes("chatId=chat-switch-b")) {
          return taskState({ mode: "offline" });
        }
        chatBCalls += 1;
        return chatBCalls === 1
          ? unavailable()
          : taskState({
              mode: "ask_before_connecting",
              pendingApproval: approval(
                "chat-switch-b",
                "switch-b.example.com",
              ),
            });
      });

      const { rerender } = render(
        <Harness chatId="chat-switch-a" hasMessages />,
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByText("No internet")).toBeInTheDocument();

      // Switch to chat B whose first GET returns 503.
      rerender(<Harness chatId="chat-switch-b" isGenerating hasMessages />);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(chatBCalls).toBe(1);

      // Backoff retry recovers chat B's Ask policy and pending approval.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(8_000);
      });
      expect(
        screen.getByText("Let Agent connect to switch-b.example.com?"),
      ).toBeInTheDocument();
    } finally {
      jest.useRealTimers();
    }
  });

  test("ignores stale chat A responses after switching to chat B", async () => {
    let resolveChatA: ((value: unknown) => void) | undefined;
    fetchMock.mockImplementation((url: string) =>
      url.includes("chatId=chat-a")
        ? new Promise((resolve) => {
            resolveChatA = resolve;
          })
        : Promise.resolve(
            taskState({
              mode: "ask_before_connecting",
              pendingApproval: approval("chat-b", "chat-b.example.com"),
            }),
          ),
    );

    const { rerender } = render(
      <Harness chatId="chat-a" isGenerating hasMessages />,
    );
    rerender(<Harness chatId="chat-b" isGenerating hasMessages />);
    await screen.findByText("Let Agent connect to chat-b.example.com?");

    // Resolve the older chat-a Offline response AFTER chat-b has loaded.
    await act(async () => {
      resolveChatA?.(taskState({ mode: "offline" }));
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(
      screen.getByText("Let Agent connect to chat-b.example.com?"),
    ).toBeInTheDocument();
    expect(screen.getByText("Ask first")).toBeInTheDocument();
    expect(screen.queryByText("No internet")).not.toBeInTheDocument();
  });
});
