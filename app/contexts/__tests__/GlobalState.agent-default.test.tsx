import "@testing-library/jest-dom";
import { useEffect } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { useAccessToken, useAuth } from "@workos-inc/authkit-nextjs/components";
import { useMutation } from "convex/react";
import { api } from "@/convex/_generated/api";
import { SHARED_TOKEN_KEY } from "@/lib/auth/shared-token";

let mockDesktopBridgeActive = false;
let mockHasPendingComposerWork: (() => boolean) | undefined;

jest.mock("@/app/hooks/useSandboxPreference", () => {
  const setSandboxPreference = jest.fn();
  const retryDesktopBridge = jest.fn();
  const resetSandboxPreference = jest.fn();

  return {
    useSandboxPreference: (
      _authenticated: boolean,
      _ownerId: string | undefined,
      hasPendingComposerWork?: () => boolean,
    ) => {
      mockHasPendingComposerWork = hasPendingComposerWork;
      return {
        sandboxPreference: "e2b",
        hasExplicitSandboxPreference: false,
        setSandboxPreference,
        resetSandboxPreference,
        desktopBridgeActive: mockDesktopBridgeActive,
        desktopBridgeStatus: mockDesktopBridgeActive ? "connected" : "idle",
        retryDesktopBridge,
      };
    },
  };
});

let mockDetectedPlatform: { platform: string } | null = { platform: "macos" };
jest.mock("@/app/download/DownloadSection", () => ({
  useDetectedPlatform: () => mockDetectedPlatform,
}));

const { GlobalStateProvider, useGlobalState, useGlobalStateActions } =
  jest.requireActual<typeof import("../GlobalState")>("../GlobalState");

const mockAuthUser = (
  entitlements: string[] | undefined,
  overrides: Partial<ReturnType<typeof useAuth>> = {},
) => {
  jest.mocked(useAuth).mockReturnValue({
    user: { id: "user_ultra" },
    entitlements,
    loading: false,
    isAuthenticated: true,
    signIn: jest.fn(),
    signOut: jest.fn(),
    organizationId: "org_ultra",
    refreshAuth: jest.fn(),
    ...overrides,
  } as ReturnType<typeof useAuth>);
};

function GlobalStateProbe() {
  const {
    agentPermissionMode,
    chatModeAccessResolved,
    chatMode,
    freeDesktopAgentOnlyActive,
    isCheckingProPlan,
    paidAgentOnlyActive,
    sandboxPreference,
    selectedModel,
    subscription,
  } = useGlobalState();

  return (
    <>
      <div data-testid="agent-permission-mode">{agentPermissionMode}</div>
      <div data-testid="chat-mode-access-resolved">
        {String(chatModeAccessResolved)}
      </div>
      <div data-testid="chat-mode">{chatMode}</div>
      <div data-testid="free-desktop-agent-only">
        {String(freeDesktopAgentOnlyActive)}
      </div>
      <div data-testid="checking-pro-plan">{String(isCheckingProPlan)}</div>
      <div data-testid="paid-agent-only">{String(paidAgentOnlyActive)}</div>
      <div data-testid="sandbox-preference">{sandboxPreference}</div>
      <div data-testid="selected-model">{selectedModel}</div>
      <div data-testid="subscription">{subscription}</div>
    </>
  );
}

function FreeAgentGateProbe() {
  const { chatMode, freeAgentGateActive, freeAskAwaitsAdmission, setChatMode } =
    useGlobalState();

  return (
    <>
      <div data-testid="gate-chat-mode">{chatMode}</div>
      <div data-testid="free-agent-gate">{String(freeAgentGateActive)}</div>
      <div data-testid="awaits-admission">{String(freeAskAwaitsAdmission)}</div>
      <button type="button" onClick={() => setChatMode("ask")}>
        Choose Ask
      </button>
    </>
  );
}

function ActiveProjectProbe() {
  const { activeProjectId } = useGlobalState();

  return <div data-testid="active-project-id">{activeProjectId ?? "none"}</div>;
}

function ChatNavigationProbe({
  onNavigate,
}: {
  onNavigate: (nextChatId: string) => void;
}) {
  const { initializeChat, setChatNavigationHandler } = useGlobalState();

  return (
    <>
      <button
        type="button"
        onClick={() => setChatNavigationHandler(onNavigate)}
      >
        Register navigation
      </button>
      <button type="button" onClick={() => initializeChat("destination-chat")}>
        Open destination
      </button>
    </>
  );
}

function NavigationActionRenderProbe({ onRender }: { onRender: () => void }) {
  const { setChatSidebarOpen } = useGlobalStateActions();

  useEffect(() => {
    onRender();
  });

  return (
    <button type="button" onClick={() => setChatSidebarOpen(false)}>
      Close task sidebar
    </button>
  );
}

function UnrelatedGlobalStateUpdater() {
  const { setIsTodoPanelExpanded } = useGlobalState();

  return (
    <button type="button" onClick={() => setIsTodoPanelExpanded(true)}>
      Expand todo panel
    </button>
  );
}

describe("GlobalStateProvider agent defaults", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
    mockDesktopBridgeActive = false;
    mockHasPendingComposerWork = undefined;
    mockDetectedPlatform = { platform: "macos" };
    delete window.__TAURI_INTERNALS__;
    window.history.pushState({}, "", "/");
    window.localStorage.clear();
    jest.mocked(useAccessToken).mockReturnValue({
      getAccessToken: jest.fn().mockResolvedValue("mock-access-token"),
      accessToken: "mock-access-token",
      refresh: jest.fn().mockResolvedValue("mock-access-token"),
    } as ReturnType<typeof useAccessToken>);
    global.fetch = jest.fn(() =>
      Promise.resolve({ ok: false }),
    ) as unknown as typeof fetch;
    mockAuthUser([]);
  });

  it("prevents a reconnect reload while attachments or local follow-ups exist", async () => {
    const observations: (boolean | undefined)[] = [];
    const check = () => observations.push(mockHasPendingComposerWork?.());
    function ComposerWorkProbe() {
      const { setUploadedFiles, queueMessage, clearQueue } = useGlobalState();
      return (
        <button
          onClick={() => {
            check();
            setUploadedFiles([
              {
                file: new File(["draft"], "draft.txt"),
                storage: "local-desktop",
                uploading: false,
                uploaded: true,
              },
            ]);
            check();
            setUploadedFiles([]);
            check();
            queueMessage("A local follow-up");
            check();
            clearQueue();
            check();
          }}
        >
          Check composer work
        </button>
      );
    }

    await act(async () => {
      render(
        <GlobalStateProvider>
          <ComposerWorkProbe />
        </GlobalStateProvider>,
      );
    });
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Check composer work" }),
      );
    });
    expect(observations).toEqual([false, true, false, true, false]);
  });

  it.each(["succeeds", "fails"] as const)(
    "protects a follow-up adopted from another chat when its write %s",
    async (outcome) => {
      let enableSteering!: (response: Response) => void;
      global.fetch = jest.fn((input) =>
        String(input) === "/api/experiments/agent-steering"
          ? new Promise<Response>((resolve) => (enableSteering = resolve))
          : Promise.resolve({ ok: false }),
      ) as unknown as typeof fetch;

      let finishWrite!: () => void;
      const enqueue = jest.mocked(useMutation(api.queuedMessages.enqueue));
      enqueue.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            finishWrite = () =>
              outcome === "succeeds"
                ? resolve(null)
                : reject(new Error("offline"));
          }),
      );

      function QueueProbe() {
        const { queueMessage, selectMessageQueue } = useGlobalState();
        useEffect(
          () => selectMessageQueue("original-chat"),
          [selectMessageQueue],
        );
        return (
          <>
            <button onClick={() => queueMessage("A follow-up before rollout")}>
              Queue follow-up
            </button>
            <button onClick={() => selectMessageQueue("other-chat")}>
              Open another chat
            </button>
          </>
        );
      }

      await act(async () => {
        render(
          <GlobalStateProvider>
            <QueueProbe />
          </GlobalStateProvider>,
        );
      });
      fireEvent.click(screen.getByRole("button", { name: "Queue follow-up" }));
      fireEvent.click(
        screen.getByRole("button", { name: "Open another chat" }),
      );
      expect(mockHasPendingComposerWork?.()).toBe(true);

      await act(async () => {
        enableSteering({
          ok: true,
          json: async () => ({ enabled: true }),
        } as Response);
      });
      expect(enqueue).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: "original-chat",
          text: "A follow-up before rollout",
        }),
      );
      expect(mockHasPendingComposerWork?.()).toBe(true);

      await act(async () => finishWrite());
      expect(mockHasPendingComposerWork?.()).toBe(outcome === "fails");
    },
  );

  it("does not rerender an action-only consumer for unrelated state", () => {
    const onRender = jest.fn();
    render(
      <GlobalStateProvider>
        <NavigationActionRenderProbe onRender={onRender} />
        <UnrelatedGlobalStateUpdater />
      </GlobalStateProvider>,
    );

    const initialCommittedRenderCount = onRender.mock.calls.length;
    expect(initialCommittedRenderCount).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Expand todo panel" }));

    expect(onRender).toHaveBeenCalledTimes(initialCommittedRenderCount);
  });

  it("runs registered stream cleanup before initializing another chat", () => {
    const onNavigate = jest.fn();
    render(
      <GlobalStateProvider>
        <ChatNavigationProbe onNavigate={onNavigate} />
      </GlobalStateProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Register navigation" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Open destination" }));

    expect(onNavigate).toHaveBeenCalledWith("destination-chat");
  });

  it("makes free Desktop users Agent-only before token refresh finishes", async () => {
    window.__TAURI_INTERNALS__ = {};
    const refreshAuth = jest.fn(() => new Promise<void>(() => {}));
    mockAuthUser(undefined, { refreshAuth });
    global.fetch = jest.fn((input) => {
      if (String(input) === "/api/entitlements") {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({ entitlements: [], organizationId: "org_ultra" }),
        });
      }

      return Promise.resolve({ ok: false });
    }) as unknown as typeof fetch;

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(refreshAuth).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
        "true",
      );
      expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent(
        "false",
      );
    });
    await waitFor(() => {
      expect(screen.getByTestId("subscription")).toHaveTextContent("free");
      expect(screen.getByTestId("paid-agent-only")).toHaveTextContent("false");
      expect(screen.getByTestId("free-desktop-agent-only")).toHaveTextContent(
        "true",
      );
      expect(screen.getByTestId("chat-mode")).toHaveTextContent("agent");
    });
  });

  it("does not confirm free model selection during the Tauri entitlement refresh", async () => {
    window.__TAURI_INTERNALS__ = {};
    mockAuthUser([]);
    global.fetch = jest.fn((input) =>
      String(input) === "/api/entitlements"
        ? new Promise(() => {})
        : Promise.resolve({ ok: false }),
    ) as unknown as typeof fetch;

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent("true");
    });
  });

  it("preserves the paid model between a failed Tauri refresh and its retry", async () => {
    jest.useFakeTimers();
    window.__TAURI_INTERNALS__ = {};
    window.localStorage.setItem("selected_model", "hackerai-pro");
    mockAuthUser([]);
    mockDesktopBridgeActive = true;
    let entitlementAttempts = 0;
    global.fetch = jest.fn((input) => {
      if (String(input) === "/api/entitlements") {
        entitlementAttempts += 1;
        return Promise.resolve({ ok: false });
      }
      return Promise.resolve({ ok: false });
    }) as unknown as typeof fetch;

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(entitlementAttempts).toBe(1);
      expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent(
        "false",
      );
    });
    expect(screen.getByTestId("free-desktop-agent-only")).toHaveTextContent(
      "false",
    );
    expect(screen.getByTestId("selected-model")).toHaveTextContent(
      "hackerai-pro",
    );
    expect(screen.getByTestId("chat-mode")).toHaveTextContent("ask");
  });

  it("forces returning free Desktop users out of saved Ask mode", async () => {
    window.__TAURI_INTERNALS__ = {};
    window.localStorage.setItem("chat_mode", "ask");
    window.localStorage.setItem("agent_permission_mode", "full_access");
    mockAuthUser([]);
    global.fetch = jest.fn((input) => {
      if (String(input) === "/api/entitlements") {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({ entitlements: [], organizationId: "org_ultra" }),
        });
      }
      return Promise.resolve({ ok: false });
    }) as unknown as typeof fetch;

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("free-desktop-agent-only")).toHaveTextContent(
        "true",
      );
      expect(screen.getByTestId("chat-mode")).toHaveTextContent("agent");
    });
    expect(screen.getByTestId("agent-permission-mode")).toHaveTextContent(
      "full_access",
    );
  });

  it("reveals free web mode access when AuthKit omits entitlements", async () => {
    const refreshAuth = jest.fn(() => new Promise<void>(() => {}));
    mockAuthUser(undefined, { refreshAuth });
    global.fetch = jest.fn((input) => {
      if (String(input) === "/api/entitlements") {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              entitlements: [],
              subscription: "free",
              organizationId: "org_ultra",
            }),
        });
      }

      return Promise.resolve({ ok: false });
    }) as unknown as typeof fetch;

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "false",
    );

    await waitFor(() => {
      expect(refreshAuth).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
        "true",
      );
    });
    expect(screen.getByTestId("subscription")).toHaveTextContent("free");
    expect(screen.getByTestId("paid-agent-only")).toHaveTextContent("false");
  });

  it("keeps paid web users Agent-only when AuthKit omits entitlements", async () => {
    const refreshAuth = jest.fn(() => new Promise<void>(() => {}));
    mockAuthUser(undefined, { refreshAuth });
    global.fetch = jest.fn((input) => {
      if (String(input) === "/api/entitlements") {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              entitlements: ["pro-plan"],
              subscription: "pro",
              organizationId: "org_ultra",
            }),
        });
      }

      return Promise.resolve({ ok: false });
    }) as unknown as typeof fetch;

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("subscription")).toHaveTextContent("pro");
      expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
        "true",
      );
      expect(screen.getByTestId("paid-agent-only")).toHaveTextContent("true");
      expect(screen.getByTestId("chat-mode")).toHaveTextContent("agent");
    });
  });

  it("keeps web mode access unresolved when missing entitlements cannot be verified", async () => {
    jest.useFakeTimers();
    mockAuthUser(undefined);
    global.fetch = jest.fn((input) =>
      Promise.resolve({ ok: String(input) !== "/api/entitlements" }),
    ) as unknown as typeof fetch;

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/entitlements",
        expect.objectContaining({ credentials: "include" }),
      );
      expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent(
        "false",
      );
    });
    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "false",
    );
    expect(screen.getByTestId("paid-agent-only")).toHaveTextContent("false");
  });

  it("retries missing web entitlements after a transient verification failure", async () => {
    jest.useFakeTimers();
    mockAuthUser(undefined);
    let entitlementAttempts = 0;
    global.fetch = jest.fn((input) => {
      if (String(input) === "/api/entitlements") {
        entitlementAttempts += 1;
        if (entitlementAttempts === 1) {
          return Promise.resolve({ ok: false });
        }
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              entitlements: [],
              subscription: "free",
              organizationId: "org_ultra",
            }),
        });
      }

      return Promise.resolve({ ok: false });
    }) as unknown as typeof fetch;

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(entitlementAttempts).toBe(1);
      expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
        "false",
      );
    });

    await act(async () => {
      await jest.advanceTimersByTimeAsync(1_000);
    });

    await waitFor(() => {
      expect(entitlementAttempts).toBe(2);
      expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
        "true",
      );
    });
    expect(screen.getByTestId("subscription")).toHaveTextContent("free");
  });

  const respondToEntitlements = (body: unknown) => {
    const calls = { count: 0 };
    global.fetch = jest.fn((input) => {
      if (String(input) === "/api/entitlements") {
        calls.count += 1;
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve(body),
        });
      }
      return Promise.resolve({ ok: false });
    }) as unknown as typeof fetch;
    return calls;
  };

  it("shows the server-recovered Pro+ tier for a stale Free web token without refetching", async () => {
    const refreshAuth = jest.fn().mockResolvedValue(undefined);
    mockAuthUser([], { refreshAuth });
    const entitlementRequests = respondToEntitlements({
      entitlements: [],
      subscription: "pro-plus",
      organizationId: "org_ultra",
    });

    const { rerender } = render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
      expect(screen.getByTestId("paid-agent-only")).toHaveTextContent("true");
      expect(screen.getByTestId("chat-mode")).toHaveTextContent("agent");
    });

    // AuthKit later republishes the same stale Free claims with a new user
    // object, as it does after any session refresh.
    mockAuthUser([], { refreshAuth });
    rerender(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
    expect(entitlementRequests.count).toBe(1);
    // The refreshed token carried the same claims, so no extra token refresh.
    expect(refreshAuth).not.toHaveBeenCalled();
  });

  it("recovers a stale Free Desktop token to the server-resolved Pro+ tier", async () => {
    window.__TAURI_INTERNALS__ = {};
    mockAuthUser([], { organizationId: undefined });
    respondToEntitlements({ entitlements: [], subscription: "pro-plus" });

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
      expect(screen.getByTestId("paid-agent-only")).toHaveTextContent("true");
      expect(screen.getByTestId("free-desktop-agent-only")).toHaveTextContent(
        "false",
      );
    });
  });

  it("keeps Free web access available while recovering an unscoped session in the background", async () => {
    window.localStorage.setItem("selected_model", "hackerai-pro");
    mockAuthUser([], { organizationId: undefined });
    let resolveEntitlements: (body: unknown) => void = () => {};
    const entitlementRequests = { count: 0 };
    global.fetch = jest.fn((input) => {
      if (String(input) !== "/api/entitlements") {
        return Promise.resolve({ ok: false });
      }
      entitlementRequests.count += 1;
      return new Promise<unknown>((resolve) => {
        resolveEntitlements = (body) =>
          resolve({ ok: true, json: () => Promise.resolve(body) });
      });
    }) as unknown as typeof fetch;

    const { rerender } = render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    // Ordinary Free use is not held behind the pending billing recheck.
    await waitFor(() => {
      expect(entitlementRequests.count).toBe(1);
    });
    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "true",
    );
    expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent("false");
    expect(screen.getByTestId("subscription")).toHaveTextContent("free");
    // Do not erase a paying user's saved model before recovery finishes.
    expect(screen.getByTestId("selected-model")).toHaveTextContent(
      "hackerai-pro",
    );

    await act(async () => {
      resolveEntitlements({ entitlements: [], subscription: "pro-plus" });
    });

    await waitFor(() => {
      expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
      expect(screen.getByTestId("paid-agent-only")).toHaveTextContent("true");
    });

    mockAuthUser([], { organizationId: undefined });
    rerender(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
    expect(entitlementRequests.count).toBe(1);
  });

  it("drops a recovered tier when the selected organization changes", async () => {
    const refreshAuth = jest.fn().mockResolvedValue(undefined);
    mockAuthUser([], { refreshAuth });
    let resolveOtherOrganization: (body: unknown) => void = () => {};
    let entitlementRequests = 0;
    global.fetch = jest.fn((input) => {
      if (String(input) !== "/api/entitlements") {
        return Promise.resolve({ ok: false });
      }
      entitlementRequests += 1;
      if (entitlementRequests === 1) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              entitlements: [],
              subscription: "pro-plus",
              organizationId: "org_ultra",
            }),
        });
      }
      return new Promise<unknown>((resolve) => {
        resolveOtherOrganization = (body) =>
          resolve({ ok: true, json: () => Promise.resolve(body) });
      });
    }) as unknown as typeof fetch;

    const { rerender } = render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
    });

    mockAuthUser([], { refreshAuth, organizationId: "org_other" });
    rerender(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    // The previous organization's tier is gone before the new one answers.
    await waitFor(() => {
      expect(entitlementRequests).toBe(2);
      expect(screen.getByTestId("subscription")).toHaveTextContent("free");
      expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent("true");
    });

    await act(async () => {
      resolveOtherOrganization({
        entitlements: [],
        subscription: "free",
        organizationId: "org_other",
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent(
        "false",
      );
      expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
        "true",
      );
    });
    expect(screen.getByTestId("subscription")).toHaveTextContent("free");
    expect(screen.getByTestId("paid-agent-only")).toHaveTextContent("false");
    expect(entitlementRequests).toBe(2);
  });

  it("rechecks an organization when returning to it after another organization's paid token", async () => {
    const refreshAuth = jest.fn().mockResolvedValue(undefined);
    mockAuthUser([], { refreshAuth });
    let resolveReturn: (body: unknown) => void = () => {};
    let entitlementRequests = 0;
    global.fetch = jest.fn((input) => {
      if (String(input) !== "/api/entitlements") {
        return Promise.resolve({ ok: false });
      }
      entitlementRequests += 1;
      if (entitlementRequests === 1) {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              entitlements: [],
              subscription: "pro-plus",
              organizationId: "org_ultra",
            }),
        });
      }
      return new Promise<unknown>((resolve) => {
        resolveReturn = (body) =>
          resolve({ ok: true, json: () => Promise.resolve(body) });
      });
    }) as unknown as typeof fetch;

    const renderProvider = () => (
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>
    );
    const { rerender } = render(renderProvider());

    await waitFor(() => {
      expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
    });

    mockAuthUser(["ultra-plan"], { refreshAuth, organizationId: "org_other" });
    rerender(renderProvider());
    await waitFor(() => {
      expect(screen.getByTestId("subscription")).toHaveTextContent("ultra");
    });

    // Back in the first organization with its Free token: the earlier
    // resolution is forgotten, so Ultra is dropped and the server is asked.
    mockAuthUser([], { refreshAuth });
    rerender(renderProvider());
    await waitFor(() => {
      expect(entitlementRequests).toBe(2);
      expect(screen.getByTestId("subscription")).toHaveTextContent("free");
      expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent("true");
    });

    await act(async () => {
      resolveReturn({
        entitlements: [],
        subscription: "free",
        organizationId: "org_ultra",
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent(
        "false",
      );
    });
    expect(screen.getByTestId("subscription")).toHaveTextContent("free");
    expect(entitlementRequests).toBe(2);
  });

  it("moves an unscoped session's shared token into the organization the server recovered", async () => {
    const refreshAuth = jest.fn().mockResolvedValue(undefined);
    const refreshAccessToken = jest.fn().mockResolvedValue("org-scoped-token");
    jest.mocked(useAccessToken).mockReturnValue({
      getAccessToken: jest.fn().mockResolvedValue("unscoped-token"),
      accessToken: "unscoped-token",
      refresh: refreshAccessToken,
    } as ReturnType<typeof useAccessToken>);
    mockAuthUser([], { refreshAuth, organizationId: undefined });
    // The refreshed token is still stale Free: only the organization changed.
    const entitlementRequests = respondToEntitlements({
      entitlements: [],
      subscription: "pro-plus",
      organizationId: "org_only",
    });

    const renderProvider = () => (
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>
    );
    const { rerender } = render(renderProvider());

    await waitFor(() => {
      expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    });
    expect(refreshAuth).toHaveBeenCalledWith({ organizationId: "org_only" });
    expect(JSON.parse(window.localStorage.getItem(SHARED_TOKEN_KEY)!)).toEqual(
      expect.objectContaining({ token: "org-scoped-token" }),
    );

    // AuthKit now reports the recovered organization with the same stale
    // Free claims; the server already resolved that scope.
    mockAuthUser([], { refreshAuth, organizationId: "org_only" });
    rerender(renderProvider());
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
    expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent("false");
    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "true",
    );
    expect(entitlementRequests.count).toBe(1);
  });

  // Each /api/entitlements call takes the next reply; the last one repeats.
  const sequenceEntitlements = (...replies: Array<() => Promise<unknown>>) => {
    const calls = { count: 0 };
    global.fetch = jest.fn((input) => {
      if (String(input) !== "/api/entitlements") {
        return Promise.resolve({ ok: false });
      }
      const reply = replies[Math.min(calls.count, replies.length - 1)];
      calls.count += 1;
      return reply();
    }) as unknown as typeof fetch;
    return calls;
  };
  const answer = (body: unknown) => () =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve(body),
    });
  const deferredAnswer = () => {
    let settle: (value: unknown) => void = () => {};
    const promise = new Promise<unknown>((resolve) => {
      settle = resolve;
    });
    return {
      reply: () => promise,
      resolve: (body: unknown) =>
        settle({ ok: true, status: 200, json: () => Promise.resolve(body) }),
    };
  };
  const renderProvider = () => (
    <GlobalStateProvider>
      <GlobalStateProbe />
    </GlobalStateProvider>
  );

  it("rejects an answer for a different organization without applying its tier or resolving the scope", async () => {
    jest.useFakeTimers();
    const refreshAuth = jest.fn().mockResolvedValue(undefined);
    mockAuthUser([], { refreshAuth });
    const calls = sequenceEntitlements(
      answer({
        entitlements: [],
        subscription: "ultra",
        organizationId: "org_unexpected",
      }),
      answer({
        entitlements: [],
        subscription: "pro-plus",
        organizationId: "org_ultra",
      }),
    );

    render(renderProvider());
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });

    expect(calls.count).toBe(1);
    expect(screen.getByTestId("subscription")).toHaveTextContent("free");
    expect(refreshAuth).not.toHaveBeenCalled();

    // The selected scope stayed unresolved, so the bounded retry asks again
    // and a matching answer applies.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1_000);
    });
    expect(calls.count).toBe(2);
    expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
  });

  it("rechecks a provisional Free answer in the background after the server's delay", async () => {
    jest.useFakeTimers();
    mockAuthUser([]);
    const recheck = deferredAnswer();
    const calls = sequenceEntitlements(
      answer({
        entitlements: [],
        subscription: "free",
        organizationId: "org_ultra",
        recheckAfterMs: 60_000,
      }),
      recheck.reply,
    );

    render(renderProvider());
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(calls.count).toBe(1);
    expect(screen.getByTestId("subscription")).toHaveTextContent("free");
    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "true",
    );

    await act(async () => {
      await jest.advanceTimersByTimeAsync(59_000);
    });
    expect(calls.count).toBe(1);

    // Free access stays available while the recheck runs.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1_000);
    });
    expect(calls.count).toBe(2);
    expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent("false");
    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "true",
    );

    await act(async () => {
      recheck.resolve({
        entitlements: [],
        subscription: "pro-plus",
        organizationId: "org_ultra",
      });
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
  });

  it("bounds provisional rechecks and never rechecks verified Free", async () => {
    jest.useFakeTimers();
    mockAuthUser([]);
    const provisional = sequenceEntitlements(
      answer({
        entitlements: [],
        subscription: "free",
        organizationId: "org_ultra",
        recheckAfterMs: 60_000,
      }),
    );

    const { unmount } = render(renderProvider());
    for (let elapsed = 0; elapsed < 600_000; elapsed += 30_000) {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_000);
      });
    }
    // The first answer plus two rechecks.
    expect(provisional.count).toBe(3);
    expect(screen.getByTestId("subscription")).toHaveTextContent("free");
    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "true",
    );
    unmount();

    const verified = sequenceEntitlements(
      answer({
        entitlements: [],
        subscription: "free",
        organizationId: "org_ultra",
      }),
    );
    render(renderProvider());
    for (let elapsed = 0; elapsed < 600_000; elapsed += 30_000) {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_000);
      });
    }
    expect(verified.count).toBe(1);
  });

  it("rechecks a scope when a paid token superseded its API answer and Free returns", async () => {
    const refreshAuth = jest.fn().mockResolvedValue(undefined);
    mockAuthUser([], { refreshAuth });
    const afterCancellation = deferredAnswer();
    const calls = sequenceEntitlements(
      answer({
        entitlements: [],
        subscription: "pro-plus",
        organizationId: "org_ultra",
      }),
      afterCancellation.reply,
    );

    const { rerender } = render(renderProvider());
    await waitFor(() => {
      expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
    });

    mockAuthUser(["ultra-plan"], { refreshAuth });
    rerender(renderProvider());
    await waitFor(() => {
      expect(screen.getByTestId("subscription")).toHaveTextContent("ultra");
    });

    // The same organization's token is Free again (for example after a
    // cancellation): the superseded answer no longer stands.
    mockAuthUser([], { refreshAuth });
    rerender(renderProvider());
    await waitFor(() => {
      expect(calls.count).toBe(2);
      expect(screen.getByTestId("subscription")).toHaveTextContent("free");
    });

    await act(async () => {
      afterCancellation.resolve({
        entitlements: [],
        subscription: "free",
        organizationId: "org_ultra",
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent(
        "false",
      );
    });
    expect(screen.getByTestId("subscription")).toHaveTextContent("free");
  });

  it("keeps an unchanged stale Free token's recovered tier", async () => {
    mockAuthUser([]);
    const calls = sequenceEntitlements(
      answer({
        entitlements: [],
        subscription: "pro-plus",
        organizationId: "org_ultra",
      }),
    );

    const { rerender } = render(renderProvider());
    await waitFor(() => {
      expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
    });
    mockAuthUser([]);
    rerender(renderProvider());
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
    expect(calls.count).toBe(1);
  });

  it("discards a late checkout refresh after the user selects another organization", async () => {
    const refreshAuth = jest.fn().mockResolvedValue(undefined);
    mockAuthUser([], { refreshAuth, organizationId: undefined });
    window.history.pushState({}, "", "/?refresh=entitlements");
    const stale = deferredAnswer();
    const current = deferredAnswer();
    const calls = sequenceEntitlements(stale.reply, current.reply);

    const { rerender } = render(renderProvider());
    await waitFor(() => {
      expect(calls.count).toBe(1);
    });

    mockAuthUser([], { refreshAuth, organizationId: "org_b" });
    rerender(renderProvider());
    await waitFor(() => {
      expect(calls.count).toBe(2);
    });

    // The unscoped request answers for organization A after B was selected:
    // no AuthKit switch to A, no tier, no loading or URL change.
    await act(async () => {
      stale.resolve({
        entitlements: [],
        subscription: "pro-plus",
        organizationId: "org_a",
      });
    });
    expect(refreshAuth).not.toHaveBeenCalled();
    expect(screen.getByTestId("subscription")).toHaveTextContent("free");
    expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent("true");
    expect(window.location.search).toBe("?refresh=entitlements");

    await act(async () => {
      current.resolve({
        entitlements: ["pro-plan"],
        subscription: "pro",
        organizationId: "org_b",
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId("subscription")).toHaveTextContent("pro");
      expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent(
        "false",
      );
      expect(window.location.search).toBe("");
    });
    expect(refreshAuth).toHaveBeenCalledTimes(1);
    expect(refreshAuth).toHaveBeenCalledWith({ organizationId: "org_b" });
  });

  it("discards a late shared token after the user selects another organization", async () => {
    const refreshAuth = jest.fn().mockResolvedValue(undefined);
    let resolveToken: (token: string) => void = () => {};
    const refreshAccessToken = jest.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveToken = resolve;
        }),
    );
    jest.mocked(useAccessToken).mockReturnValue({
      getAccessToken: jest.fn().mockResolvedValue("unscoped-token"),
      accessToken: "unscoped-token",
      refresh: refreshAccessToken,
    } as unknown as ReturnType<typeof useAccessToken>);
    mockAuthUser([], { refreshAuth, organizationId: undefined });
    sequenceEntitlements(
      answer({
        entitlements: [],
        subscription: "pro-plus",
        organizationId: "org_only",
      }),
      answer({
        entitlements: [],
        subscription: "free",
        organizationId: "org_b",
      }),
    );

    const { rerender } = render(renderProvider());
    await waitFor(() => {
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    });

    mockAuthUser([], { refreshAuth, organizationId: "org_b" });
    rerender(renderProvider());
    await act(async () => {
      resolveToken("org-only-token");
    });

    expect(window.localStorage.getItem(SHARED_TOKEN_KEY)).toBeNull();
  });

  it("keeps resolved chat access during its own background AuthKit handoff only", async () => {
    const refreshAuth = jest.fn(() => new Promise<void>(() => {}));
    mockAuthUser([], { refreshAuth, organizationId: undefined });
    respondToEntitlements({
      entitlements: [],
      subscription: "pro-plus",
      organizationId: "org_only",
    });

    const { rerender } = render(renderProvider());
    await waitFor(() => {
      expect(refreshAuth).toHaveBeenCalledWith({ organizationId: "org_only" });
    });

    // AuthKit reports loading while the handoff it was asked for runs.
    mockAuthUser([], { refreshAuth, organizationId: undefined, loading: true });
    rerender(renderProvider());
    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "true",
    );
    expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");

    // A user-selected organization change keeps the loading guard.
    mockAuthUser([], { refreshAuth, organizationId: "org_b", loading: true });
    rerender(renderProvider());
    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "false",
    );
  });

  it("settles an unscoped multi-membership session as Free until an organization is selected", async () => {
    jest.useFakeTimers();
    mockAuthUser([], { organizationId: undefined });
    let entitlementAttempts = 0;
    global.fetch = jest.fn((input) => {
      if (String(input) !== "/api/entitlements") {
        return Promise.resolve({ ok: false });
      }
      entitlementAttempts += 1;
      // Several active memberships: the server refuses to pick one.
      if (entitlementAttempts === 1) {
        return Promise.resolve({ ok: false, status: 409 });
      }
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            entitlements: [],
            subscription: "pro-plus",
            organizationId: "org_selected",
          }),
      });
    }) as unknown as typeof fetch;

    const { rerender } = render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId("subscription")).toHaveTextContent("free");
    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "true",
    );

    // The 409 is definitive for this scope: no transient retries follow.
    for (let elapsed = 0; elapsed < 30_000; elapsed += 5_000) {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5_000);
      });
    }
    expect(entitlementAttempts).toBe(1);

    mockAuthUser([], { organizationId: "org_selected" });
    rerender(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });

    expect(entitlementAttempts).toBe(2);
    expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
  });

  it("stops rechecking a Free web token after bounded failed attempts", async () => {
    jest.useFakeTimers();
    mockAuthUser([]);
    let entitlementAttempts = 0;
    global.fetch = jest.fn((input) => {
      if (String(input) === "/api/entitlements") entitlementAttempts += 1;
      return Promise.resolve({ ok: false, status: 500 });
    }) as unknown as typeof fetch;

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    // Separate act scopes let each scheduled retry render before the next.
    for (let elapsed = 0; elapsed < 60_000; elapsed += 5_000) {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(5_000);
      });
    }

    expect(entitlementAttempts).toBe(3);
    expect(screen.getByTestId("subscription")).toHaveTextContent("free");
    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "true",
    );
  });

  it("resolves paid desktop users to Agent-only before token refresh finishes", async () => {
    window.__TAURI_INTERNALS__ = {};
    const refreshAuth = jest.fn(() => new Promise<void>(() => {}));
    mockAuthUser([], { refreshAuth });
    global.fetch = jest.fn((input) => {
      if (String(input) === "/api/entitlements") {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              entitlements: ["pro-plan"],
              organizationId: "org_ultra",
            }),
        });
      }

      return Promise.resolve({ ok: false });
    }) as unknown as typeof fetch;

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(refreshAuth).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("subscription")).toHaveTextContent("pro");
      expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
        "true",
      );
      expect(screen.getByTestId("paid-agent-only")).toHaveTextContent("true");
      expect(screen.getByTestId("chat-mode")).toHaveTextContent("agent");
    });
  });

  it("releases free desktop mode access when entitlement refresh times out", async () => {
    jest.useFakeTimers();
    window.__TAURI_INTERNALS__ = {};
    let requestAborted = false;
    global.fetch = jest.fn((input, init) => {
      if (String(input) === "/api/entitlements") {
        return new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            requestAborted = true;
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }

      return Promise.resolve({ ok: false });
    }) as unknown as typeof fetch;

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "false",
    );

    await act(async () => {
      await jest.advanceTimersByTimeAsync(5_000);
    });

    expect(requestAborted).toBe(true);
    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "true",
    );
    expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent("false");
  });

  it("aborts a stale desktop entitlement refresh when the account changes", async () => {
    window.__TAURI_INTERNALS__ = {};
    let requestSignal: AbortSignal | undefined;
    global.fetch = jest.fn((input, init) => {
      if (String(input) === "/api/entitlements") {
        requestSignal = init?.signal ?? undefined;
        return new Promise((_, reject) => {
          requestSignal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }

      return Promise.resolve({ ok: false });
    }) as unknown as typeof fetch;

    const { rerender } = render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(requestSignal).toBeDefined();
    });

    mockAuthUser(["pro-plan"], { user: { id: "user_paid" } });
    rerender(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    expect(requestSignal?.aborted).toBe(true);
    await waitFor(() => {
      expect(screen.getByTestId("subscription")).toHaveTextContent("pro");
      expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent(
        "false",
      );
      expect(screen.getByTestId("paid-agent-only")).toHaveTextContent("true");
    });
  });

  describe("free Agent activation gate", () => {
    const STATUS_PATH = "/api/experiments/free-agent-activation";
    // Free access waits for /api/entitlements to confirm the Free tier.
    const freeFetch = (
      statusResponse: () => Promise<unknown>,
      organizationId?: string,
    ) =>
      jest.fn((input) =>
        String(input) === STATUS_PATH
          ? statusResponse()
          : String(input) === "/api/entitlements"
            ? Promise.resolve({
                ok: true,
                json: () =>
                  Promise.resolve({ entitlements: [], organizationId }),
              })
            : Promise.resolve({ ok: false }),
      ) as unknown as typeof fetch;
    const statusFetch = (status: unknown, organizationId?: string) =>
      freeFetch(
        () =>
          Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ status }),
          }),
        organizationId,
      );
    const gatedStatus = {
      variant: "test",
      completedAskResponses: 3,
      introLimit: 3,
      requiresAgent: true,
    };
    const renderGate = () =>
      render(
        <GlobalStateProvider>
          <FreeAgentGateProbe />
        </GlobalStateProvider>,
      );
    const statusRequests = () =>
      jest
        .mocked(global.fetch)
        .mock.calls.filter(([input]) => String(input) === STATUS_PATH);

    beforeEach(() => {
      window.localStorage.setItem("chat_mode", "ask");
      mockAuthUser([], { organizationId: undefined });
    });

    it("makes a gated free web user Agent-only and ignores switching back to Ask", async () => {
      global.fetch = statusFetch(gatedStatus);
      renderGate();

      await waitFor(() => {
        expect(screen.getByTestId("free-agent-gate")).toHaveTextContent("true");
        expect(screen.getByTestId("gate-chat-mode")).toHaveTextContent("agent");
      });
      fireEvent.click(screen.getByRole("button", { name: "Choose Ask" }));
      expect(screen.getByTestId("gate-chat-mode")).toHaveTextContent("agent");
    });

    it.each([
      [
        "the control variant",
        { ...gatedStatus, variant: "control", requiresAgent: false },
        "false",
      ],
      [
        "introductory replies remain",
        { ...gatedStatus, completedAskResponses: 2, requiresAgent: false },
        "true",
      ],
      ["the user is not enrolled", null, "false"],
    ])("keeps Ask available for %s", async (_, status, awaitsAdmission) => {
      global.fetch = statusFetch(status);
      renderGate();

      await waitFor(() => expect(statusRequests()).toHaveLength(1));
      await waitFor(() =>
        expect(screen.getByTestId("awaits-admission")).toHaveTextContent(
          awaitsAdmission,
        ),
      );
      expect(statusRequests()).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "Choose Ask" }));
      expect(screen.getByTestId("free-agent-gate")).toHaveTextContent("false");
      expect(screen.getByTestId("gate-chat-mode")).toHaveTextContent("ask");
    });

    it("keeps Ask open but protects the draft when status cannot be loaded", async () => {
      global.fetch = freeFetch(() =>
        Promise.reject(new TypeError("Network error")),
      );
      renderGate();

      await waitFor(() => expect(statusRequests()).toHaveLength(1));
      fireEvent.click(screen.getByRole("button", { name: "Choose Ask" }));
      // No stale gate, but the server may still refuse: await its admission.
      expect(screen.getByTestId("free-agent-gate")).toHaveTextContent("false");
      expect(screen.getByTestId("gate-chat-mode")).toHaveTextContent("ask");
      expect(screen.getByTestId("awaits-admission")).toHaveTextContent("true");
    });

    it("re-checks a new account instead of reusing a known answer", async () => {
      global.fetch = statusFetch(null);
      const { rerender } = renderGate();
      await waitFor(() => expect(statusRequests()).toHaveLength(1));
      await waitFor(() =>
        expect(screen.getByTestId("awaits-admission")).toHaveTextContent(
          "false",
        ),
      );

      global.fetch = freeFetch(() => new Promise(() => {}));
      mockAuthUser([], {
        organizationId: undefined,
        user: { id: "user_new" },
      });
      rerender(
        <GlobalStateProvider>
          <FreeAgentGateProbe />
        </GlobalStateProvider>,
      );

      await waitFor(() => expect(statusRequests()).toHaveLength(1));
      expect(screen.getByTestId("awaits-admission")).toHaveTextContent("true");
    });

    it("checks a Free account whose checkout created an organization", async () => {
      // Opening checkout and leaving must not lift the gate.
      mockAuthUser([], { organizationId: "org_checkout" });
      global.fetch = statusFetch(gatedStatus, "org_checkout");
      renderGate();

      await waitFor(() => {
        expect(screen.getByTestId("free-agent-gate")).toHaveTextContent("true");
      });
    });

    it.each([
      [
        "phones and tablets",
        () => {
          mockDetectedPlatform = { platform: "ios" };
        },
      ],
      [
        "native Desktop",
        () => {
          window.__TAURI_INTERNALS__ = {};
        },
      ],
      [
        "paid users",
        () => mockAuthUser(["pro-plan"], { organizationId: undefined }),
      ],
    ])("never requests experiment status for %s", async (_, arrange) => {
      arrange();
      global.fetch = statusFetch(gatedStatus);
      renderGate();

      await waitFor(() => {
        expect(screen.getByTestId("free-agent-gate")).toHaveTextContent(
          "false",
        );
      });
      expect(statusRequests()).toHaveLength(0);
      expect(screen.getByTestId("awaits-admission")).toHaveTextContent("false");
    });
  });

  it("keeps chat mode access unresolved while authentication is loading", () => {
    mockAuthUser([], { loading: true });

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "false",
    );
  });

  it("syncs the active project when browser history changes", async () => {
    window.history.pushState({}, "", "/?project=project-one");

    render(
      <GlobalStateProvider>
        <ActiveProjectProbe />
      </GlobalStateProvider>,
    );

    expect(screen.getByTestId("active-project-id")).toHaveTextContent(
      "project-one",
    );

    act(() => {
      window.history.pushState({}, "", "/?project=project-two");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });

    await waitFor(() => {
      expect(screen.getByTestId("active-project-id")).toHaveTextContent(
        "project-two",
      );
    });
  });

  it("defaults first-time Ultra users to Agent with the auto model and cloud sandbox", async () => {
    window.localStorage.setItem("selected_model", "hackerai-max");
    mockAuthUser(["ultra-plan"]);

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("chat-mode")).toHaveTextContent("agent");
    });

    expect(screen.getByTestId("selected-model")).toHaveTextContent("auto");
    expect(screen.getByTestId("sandbox-preference")).toHaveTextContent("e2b");
  });

  it("defaults first-time Pro Plus users to Agent with the auto model and cloud sandbox", async () => {
    window.localStorage.setItem("selected_model", "hackerai-max");
    mockAuthUser(["pro-plus-plan"]);

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("chat-mode")).toHaveTextContent("agent");
    });

    expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
    expect(screen.getByTestId("selected-model")).toHaveTextContent("auto");
    expect(screen.getByTestId("sandbox-preference")).toHaveTextContent("e2b");
  });

  it("forces returning paid users from saved Ask into Agent without overwriting permission choice", async () => {
    window.localStorage.setItem("chat_mode", "ask");
    window.localStorage.setItem("agent_permission_mode", "ask_approval");
    mockAuthUser(["pro-plan"]);

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("chat-mode")).toHaveTextContent("agent");
      expect(screen.getByTestId("paid-agent-only")).toHaveTextContent("true");
    });
    expect(screen.getByTestId("agent-permission-mode")).toHaveTextContent(
      "ask_approval",
    );
  });

  it("refreshes AuthKit access token after checkout entitlement refresh before showing paid state", async () => {
    const refreshAuth = jest.fn().mockResolvedValue(undefined);
    const refreshAccessToken = jest.fn().mockResolvedValue("fresh-paid-token");

    mockAuthUser([], { refreshAuth });
    jest.mocked(useAccessToken).mockReturnValue({
      getAccessToken: jest.fn().mockResolvedValue("old-free-token"),
      accessToken: "old-free-token",
      refresh: refreshAccessToken,
    } as ReturnType<typeof useAccessToken>);
    window.localStorage.setItem(
      SHARED_TOKEN_KEY,
      JSON.stringify({
        token: "stale-free-token",
        refreshedAt: Date.now(),
      }),
    );
    window.history.pushState({}, "", "/?refresh=entitlements");
    global.fetch = jest.fn((input) => {
      const url = String(input);
      if (url === "/api/entitlements") {
        return Promise.resolve({
          ok: true,
          json: () =>
            Promise.resolve({
              entitlements: ["pro-plan"],
              subscription: "pro",
              organizationId: "org_ultra",
            }),
        });
      }

      if (url === "/api/referrals/attribution") {
        return Promise.resolve({
          ok: true,
          json: () => Promise.resolve({}),
        });
      }

      return Promise.resolve({
        ok: false,
        json: () => Promise.resolve({}),
      });
    }) as unknown as typeof fetch;

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(refreshAccessToken).toHaveBeenCalledTimes(1);
    });

    expect(refreshAuth).toHaveBeenCalledWith({ organizationId: "org_ultra" });
    expect(JSON.parse(window.localStorage.getItem(SHARED_TOKEN_KEY)!)).toEqual(
      expect.objectContaining({ token: "fresh-paid-token" }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("subscription")).toHaveTextContent("pro");
      expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent(
        "false",
      );
    });
  });

  it("preserves paid state when checkout refresh requires organization selection", async () => {
    const refreshAuth = jest.fn().mockResolvedValue(undefined);
    const refreshAccessToken = jest.fn().mockResolvedValue("paid-token");

    mockAuthUser(["pro-plan"], { refreshAuth });
    jest.mocked(useAccessToken).mockReturnValue({
      getAccessToken: jest.fn().mockResolvedValue("paid-token"),
      accessToken: "paid-token",
      refresh: refreshAccessToken,
    } as ReturnType<typeof useAccessToken>);
    window.history.pushState({}, "", "/?refresh=entitlements");
    global.fetch = jest.fn((input) => {
      const url = String(input);
      if (url === "/api/entitlements") {
        return Promise.resolve({ ok: false, status: 409 });
      }

      return Promise.resolve({ ok: false, status: 500 });
    }) as unknown as typeof fetch;

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent(
        "false",
      );
      expect(window.location.search).toBe("");
    });

    expect(screen.getByTestId("subscription")).toHaveTextContent("pro");
    expect(refreshAuth).not.toHaveBeenCalled();
    expect(refreshAccessToken).not.toHaveBeenCalled();
  });

  const failWith = (status: number, retryAfter?: string) => () =>
    Promise.resolve({
      ok: false,
      status,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === "retry-after" ? (retryAfter ?? null) : null,
      },
    });

  it("does not settle a selected organization from an answer that names no organization", async () => {
    jest.useFakeTimers();
    mockAuthUser([]);
    const calls = sequenceEntitlements(
      // A terminal refresh failure answers Free without the session's
      // organization; it is not this organization's verified answer.
      answer({ entitlements: [], subscription: "free" }),
      answer({
        entitlements: [],
        subscription: "pro-plus",
        organizationId: "org_ultra",
      }),
    );

    render(renderProvider());
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(calls.count).toBe(1);

    // A settled (verified Free) scope would never ask again; this one stayed
    // unresolved, so the bounded retry asks and the named answer applies.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(1_000);
    });
    expect(calls.count).toBe(2);
    expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
  });

  it("carries a provisional recheck count into the organization an unscoped session adopts", async () => {
    jest.useFakeTimers();
    const refreshAuth = jest.fn().mockResolvedValue(undefined);
    mockAuthUser([], { refreshAuth, organizationId: undefined });
    const calls = sequenceEntitlements(
      answer({
        entitlements: [],
        subscription: "free",
        organizationId: "org_only",
        recheckAfterMs: 60_000,
      }),
    );

    const { rerender } = render(renderProvider());
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(calls.count).toBe(1);
    expect(refreshAuth).toHaveBeenCalledWith({ organizationId: "org_only" });

    // AuthKit moves into the adopted organization.
    mockAuthUser([], { refreshAuth, organizationId: "org_only" });
    rerender(renderProvider());
    for (let elapsed = 0; elapsed < 600_000; elapsed += 30_000) {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_000);
      });
    }

    // The first answer plus two rechecks in total, not two more per scope.
    expect(calls.count).toBe(3);
    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "true",
    );
  });

  it("discards an automatic answer that arrives after the user changed", async () => {
    jest.useFakeTimers();
    mockAuthUser([]);
    const stale = deferredAnswer();
    const calls = sequenceEntitlements(
      stale.reply,
      () => new Promise(() => {}),
    );

    const { rerender } = render(renderProvider());
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(calls.count).toBe(1);

    mockAuthUser([], { user: { id: "user_other" } } as Partial<
      ReturnType<typeof useAuth>
    >);
    rerender(renderProvider());
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(calls.count).toBe(2);

    await act(async () => {
      stale.resolve({
        entitlements: [],
        subscription: "ultra",
        organizationId: "org_ultra",
      });
      await jest.advanceTimersByTimeAsync(0);
    });

    expect(screen.getByTestId("subscription")).toHaveTextContent("free");
    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "false",
    );
    expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent("true");
  });

  it("does not retry an automatic check before the server's Retry-After", async () => {
    jest.useFakeTimers();
    mockAuthUser([]);
    const calls = sequenceEntitlements(
      failWith(429, "30"),
      answer({
        entitlements: [],
        subscription: "pro-plus",
        organizationId: "org_ultra",
      }),
    );

    render(renderProvider());
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(calls.count).toBe(1);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(29_000);
    });
    expect(calls.count).toBe(1);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(1_000);
    });
    expect(calls.count).toBe(2);
    expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
  });

  it("stops automatic retries when Retry-After exceeds the recheck bound", async () => {
    jest.useFakeTimers();
    mockAuthUser([]);
    const calls = sequenceEntitlements(failWith(503, "3600"));

    render(renderProvider());
    for (let elapsed = 0; elapsed < 900_000; elapsed += 30_000) {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(30_000);
      });
    }

    expect(calls.count).toBe(1);
    expect(screen.getByTestId("subscription")).toHaveTextContent("free");
    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "true",
    );
  });

  it("keeps a resolved paid tier when a checkout refresh fails transiently and rechecks after Retry-After", async () => {
    jest.useFakeTimers();
    mockAuthUser([]);
    const calls = sequenceEntitlements(
      answer({
        entitlements: [],
        subscription: "pro-plus",
        organizationId: "org_ultra",
      }),
      failWith(503, "5"),
      answer({
        entitlements: [],
        subscription: "ultra",
        organizationId: "org_ultra",
      }),
    );

    const { rerender } = render(renderProvider());
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");

    window.history.pushState({}, "", "/?refresh=entitlements");
    mockAuthUser([]);
    rerender(renderProvider());
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });

    expect(calls.count).toBe(2);
    expect(window.location.search).toBe("");
    expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
    expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent("false");

    await act(async () => {
      await jest.advanceTimersByTimeAsync(4_000);
    });
    expect(calls.count).toBe(2);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(1_000);
    });
    expect(calls.count).toBe(3);
    expect(screen.getByTestId("subscription")).toHaveTextContent("ultra");
  });

  const advance = async (ms: number) => {
    await act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });
  };

  it("keeps an organization's Retry-After when another organization gets a shorter one", async () => {
    jest.useFakeTimers();
    mockAuthUser([]);
    const calls = sequenceEntitlements(
      failWith(429, "30"),
      failWith(429, "2"),
      answer({
        entitlements: [],
        subscription: "free",
        organizationId: "org_other",
      }),
      answer({
        entitlements: [],
        subscription: "pro-plus",
        organizationId: "org_ultra",
      }),
    );

    const { rerender } = render(renderProvider());
    await advance(0);
    expect(calls.count).toBe(1);

    // Organization B is told to wait 2 s and then answers.
    mockAuthUser([], { organizationId: "org_other" });
    rerender(renderProvider());
    await advance(0);
    expect(calls.count).toBe(2);
    await advance(2_000);
    expect(calls.count).toBe(3);
    await advance(1_000);

    // Back in organization A, its own 30 s wait still holds.
    mockAuthUser([]);
    rerender(renderProvider());
    await advance(26_000);
    expect(calls.count).toBe(3);
    await advance(1_000);
    expect(calls.count).toBe(4);
    expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
  });

  it("restores an organization's provisional answer on return and rechecks it at its own deadline", async () => {
    jest.useFakeTimers();
    mockAuthUser([]);
    const calls = sequenceEntitlements(
      answer({
        entitlements: [],
        subscription: "free",
        organizationId: "org_ultra",
        recheckAfterMs: 60_000,
      }),
      answer({
        entitlements: [],
        subscription: "free",
        organizationId: "org_other",
      }),
      answer({
        entitlements: [],
        subscription: "pro-plus",
        organizationId: "org_ultra",
      }),
    );

    const { rerender } = render(renderProvider());
    await advance(0);
    expect(calls.count).toBe(1);

    mockAuthUser([], { organizationId: "org_other" });
    rerender(renderProvider());
    await advance(1_000);
    expect(calls.count).toBe(2);

    // Returning keeps Free access without asking before the deadline.
    mockAuthUser([]);
    rerender(renderProvider());
    await advance(0);
    expect(calls.count).toBe(2);
    expect(screen.getByTestId("subscription")).toHaveTextContent("free");
    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "true",
    );
    expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent("false");

    await advance(58_000);
    expect(calls.count).toBe(2);
    await advance(1_000);
    expect(calls.count).toBe(3);
    expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
  });

  it("retries a paid token's failed checkout refresh after Retry-After while keeping its tier", async () => {
    jest.useFakeTimers();
    const refreshAuth = jest.fn().mockResolvedValue(undefined);
    mockAuthUser(["pro-plan"], { refreshAuth });
    window.history.pushState({}, "", "/?refresh=entitlements");
    const calls = sequenceEntitlements(
      failWith(503, "5"),
      answer({
        entitlements: ["ultra-plan"],
        subscription: "ultra",
        organizationId: "org_ultra",
      }),
    );

    render(renderProvider());
    await advance(0);
    expect(calls.count).toBe(1);
    expect(window.location.search).toBe("");
    expect(screen.getByTestId("subscription")).toHaveTextContent("pro");
    expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent("false");
    expect(refreshAuth).not.toHaveBeenCalled();

    await advance(4_000);
    expect(calls.count).toBe(1);

    // The retry runs in the background and syncs AuthKit to the new tier.
    await advance(1_000);
    expect(calls.count).toBe(2);
    expect(screen.getByTestId("checking-pro-plan")).toHaveTextContent("false");
    expect(refreshAuth).toHaveBeenCalledWith({ organizationId: "org_ultra" });
  });

  it("bounds a paid token's checkout refresh retries", async () => {
    jest.useFakeTimers();
    mockAuthUser(["pro-plan"]);
    window.history.pushState({}, "", "/?refresh=entitlements");
    const calls = sequenceEntitlements(failWith(503));

    render(renderProvider());
    for (let elapsed = 0; elapsed < 600_000; elapsed += 30_000) {
      await advance(30_000);
    }

    // The checkout refresh plus two retries.
    expect(calls.count).toBe(3);
    expect(screen.getByTestId("subscription")).toHaveTextContent("pro");
  });

  it("does not let a later, shorter deadline shorten a scope's Retry-After", async () => {
    jest.useFakeTimers();
    mockAuthUser(["pro-plan"]);
    window.history.pushState({}, "", "/?refresh=entitlements");
    const calls = sequenceEntitlements(
      failWith(429, "30"),
      // The checkout refresh fails without a Retry-After (1 s default).
      failWith(503),
      answer({
        entitlements: ["ultra-plan"],
        subscription: "ultra",
        organizationId: "org_ultra",
      }),
    );

    const { rerender } = render(renderProvider());
    await advance(0);
    expect(calls.count).toBe(1);

    await advance(2_000);
    window.history.pushState({}, "", "/?refresh=entitlements");
    mockAuthUser(["pro-plan"]);
    rerender(renderProvider());
    await advance(0);
    expect(calls.count).toBe(2);
    expect(window.location.search).toBe("");

    // The 30 s server wait still holds.
    await advance(27_000);
    expect(calls.count).toBe(2);
    await advance(1_000);
    expect(calls.count).toBe(3);
    expect(screen.getByTestId("subscription")).toHaveTextContent("ultra");
  });

  it("keeps a checkout-recovered tier over the unchanged stale paid token", async () => {
    jest.useFakeTimers();
    const refreshAuth = jest.fn().mockResolvedValue(undefined);
    mockAuthUser(["pro-plan"], { refreshAuth });
    window.history.pushState({}, "", "/?refresh=entitlements");
    sequenceEntitlements(
      failWith(503, "5"),
      answer({
        entitlements: ["ultra-plan"],
        subscription: "ultra",
        organizationId: "org_ultra",
      }),
    );

    const { rerender } = render(renderProvider());
    await advance(0);
    await advance(5_000);
    expect(refreshAuth).toHaveBeenCalledWith({ organizationId: "org_ultra" });
    // AuthKit has not published the refreshed token yet.
    expect(screen.getByTestId("subscription")).toHaveTextContent("ultra");

    // Republishing the same stale claims is not newer evidence.
    mockAuthUser(["pro-plan"], { refreshAuth });
    rerender(renderProvider());
    await advance(0);
    expect(screen.getByTestId("subscription")).toHaveTextContent("ultra");

    // The refreshed token arrives with the recovered tier.
    mockAuthUser(["ultra-plan"], { refreshAuth });
    rerender(renderProvider());
    await advance(0);
    expect(screen.getByTestId("subscription")).toHaveTextContent("ultra");
  });

  it("does not start an automatic check while a checkout retry for the scope runs", async () => {
    jest.useFakeTimers();
    mockAuthUser(["pro-plan"]);
    window.history.pushState({}, "", "/?refresh=entitlements");
    const retry = deferredAnswer();
    const calls = sequenceEntitlements(
      failWith(503, "5"),
      retry.reply,
      () => new Promise(() => {}),
    );

    const { rerender } = render(renderProvider());
    await advance(0);
    await advance(5_000);
    expect(calls.count).toBe(2);

    // The token turns Free (for example after AuthKit refreshed it) while
    // the retry is still in flight.
    mockAuthUser([]);
    rerender(renderProvider());
    await advance(0);
    expect(calls.count).toBe(2);

    await act(async () => {
      retry.resolve({
        entitlements: [],
        subscription: "pro-plus",
        organizationId: "org_ultra",
      });
      await jest.advanceTimersByTimeAsync(0);
    });
    await advance(10_000);
    expect(calls.count).toBe(2);
    expect(screen.getByTestId("subscription")).toHaveTextContent("pro-plus");
  });

  it("hands a pending checkout retry to the automatic check when the token turns Free", async () => {
    jest.useFakeTimers();
    mockAuthUser(["pro-plan"]);
    window.history.pushState({}, "", "/?refresh=entitlements");
    const calls = sequenceEntitlements(
      failWith(503, "5"),
      () => new Promise(() => {}),
    );

    const { rerender } = render(renderProvider());
    await advance(1_000);
    expect(calls.count).toBe(1);

    mockAuthUser([]);
    rerender(renderProvider());
    await advance(3_000);
    expect(calls.count).toBe(1);

    // Exactly one request at the scope's deadline.
    await advance(1_000);
    expect(calls.count).toBe(2);
    await advance(10_000);
    expect(calls.count).toBe(2);
  });

  it("keeps a checkout retry when the paid token is briefly Free and then paid again", async () => {
    jest.useFakeTimers();
    mockAuthUser(["pro-plan"]);
    window.history.pushState({}, "", "/?refresh=entitlements");
    const calls = sequenceEntitlements(
      failWith(503, "5"),
      answer({
        entitlements: ["ultra-plan"],
        subscription: "ultra",
        organizationId: "org_ultra",
      }),
    );

    const { rerender } = render(renderProvider());
    await advance(0);
    expect(calls.count).toBe(1);

    await advance(1_000);
    mockAuthUser([]);
    rerender(renderProvider());
    await advance(1_000);
    mockAuthUser(["pro-plan"]);
    rerender(renderProvider());
    await advance(0);
    expect(calls.count).toBe(1);

    // The retry keeps its deadline and runs once the token is paid again.
    await advance(2_000);
    expect(calls.count).toBe(1);
    await advance(1_000);
    expect(calls.count).toBe(2);
    expect(screen.getByTestId("subscription")).toHaveTextContent("ultra");
  });

  it("retries a failed checkout refresh for a paid scope the API already resolved", async () => {
    jest.useFakeTimers();
    const refreshAuth = jest.fn().mockResolvedValue(undefined);
    mockAuthUser(["pro-plan"], { refreshAuth });
    window.history.pushState({}, "", "/?refresh=entitlements");
    const calls = sequenceEntitlements(
      answer({
        entitlements: ["ultra-plan"],
        subscription: "ultra",
        organizationId: "org_ultra",
      }),
      failWith(503, "5"),
      answer({
        entitlements: ["ultra-plan"],
        subscription: "ultra",
        organizationId: "org_ultra",
      }),
    );

    const { rerender } = render(renderProvider());
    await advance(0);
    expect(calls.count).toBe(1);
    expect(screen.getByTestId("subscription")).toHaveTextContent("ultra");

    // A second checkout refresh for the same, already-resolved scope fails.
    window.history.pushState({}, "", "/?refresh=entitlements");
    mockAuthUser(["pro-plan"], { refreshAuth });
    rerender(renderProvider());
    await advance(0);
    expect(calls.count).toBe(2);
    expect(window.location.search).toBe("");
    expect(screen.getByTestId("subscription")).toHaveTextContent("ultra");

    await advance(4_000);
    expect(calls.count).toBe(2);
    await advance(1_000);
    expect(calls.count).toBe(3);
  });

  it("retries a checkout refresh answered for another organization", async () => {
    jest.useFakeTimers();
    const refreshAuth = jest.fn().mockResolvedValue(undefined);
    mockAuthUser(["pro-plan"], { refreshAuth });
    window.history.pushState({}, "", "/?refresh=entitlements");
    const calls = sequenceEntitlements(
      answer({
        entitlements: ["ultra-plan"],
        subscription: "ultra",
        organizationId: "org_unexpected",
      }),
      answer({
        entitlements: ["ultra-plan"],
        subscription: "ultra",
        organizationId: "org_ultra",
      }),
    );

    render(renderProvider());
    await advance(0);
    expect(calls.count).toBe(1);
    expect(window.location.search).toBe("");
    expect(screen.getByTestId("subscription")).toHaveTextContent("pro");
    expect(refreshAuth).not.toHaveBeenCalled();

    await advance(1_000);
    expect(calls.count).toBe(2);
    expect(refreshAuth).toHaveBeenCalledWith({ organizationId: "org_ultra" });
    expect(screen.getByTestId("subscription")).toHaveTextContent("ultra");
  });

  it("bounds checkout retries answered for another organization", async () => {
    jest.useFakeTimers();
    mockAuthUser(["pro-plan"]);
    window.history.pushState({}, "", "/?refresh=entitlements");
    const calls = sequenceEntitlements(
      answer({
        entitlements: ["ultra-plan"],
        subscription: "ultra",
        organizationId: "org_unexpected",
      }),
    );

    render(renderProvider());
    for (let elapsed = 0; elapsed < 600_000; elapsed += 30_000) {
      await advance(30_000);
    }

    expect(calls.count).toBe(3);
    expect(screen.getByTestId("subscription")).toHaveTextContent("pro");
  });

  it("does not let an older checkout retry release a newer retry for the same scope", async () => {
    jest.useFakeTimers();
    const refreshAuth = jest.fn().mockResolvedValue(undefined);
    mockAuthUser(["pro-plan"], { refreshAuth });
    window.history.pushState({}, "", "/?refresh=entitlements");
    const olderRetry = deferredAnswer();
    const newerRetry = deferredAnswer();
    const calls = sequenceEntitlements(
      failWith(503, "5"),
      olderRetry.reply,
      answer({
        entitlements: ["pro-plan"],
        subscription: "pro",
        organizationId: "org_other",
      }),
      failWith(503, "5"),
      newerRetry.reply,
      () => new Promise(() => {}),
    );

    const { rerender } = render(renderProvider());
    await advance(0);
    await advance(5_000);
    // The older retry is in flight.
    expect(calls.count).toBe(2);

    // A checkout refresh in another organization, then a new one back here
    // whose own retry starts.
    window.history.pushState({}, "", "/?refresh=entitlements");
    mockAuthUser(["pro-plan"], { refreshAuth, organizationId: "org_other" });
    rerender(renderProvider());
    await advance(0);
    expect(calls.count).toBe(3);
    window.history.pushState({}, "", "/?refresh=entitlements");
    mockAuthUser(["pro-plan"], { refreshAuth });
    rerender(renderProvider());
    await advance(0);
    expect(calls.count).toBe(4);
    await advance(5_000);
    expect(calls.count).toBe(5);

    // The older retry settles late; the newer one must still own the scope.
    await act(async () => {
      olderRetry.resolve({
        entitlements: ["ultra-plan"],
        subscription: "ultra",
        organizationId: "org_ultra",
      });
      await jest.advanceTimersByTimeAsync(0);
    });

    // With the token Free, the automatic check must not run concurrently
    // with the newer retry still in flight.
    mockAuthUser([], { refreshAuth });
    rerender(renderProvider());
    await advance(0);
    await advance(10_000);
    expect(calls.count).toBe(5);
  });

  it("rearms a paused checkout retry to a later automatic Retry-After without spending an attempt", async () => {
    jest.useFakeTimers();
    mockAuthUser(["pro-plan"]);
    window.history.pushState({}, "", "/?refresh=entitlements");
    const calls = sequenceEntitlements(
      failWith(503, "5"),
      // The automatic check, while the token is Free, gets a longer wait.
      failWith(429, "30"),
      failWith(503),
      failWith(503),
    );

    const { rerender } = render(renderProvider());
    await advance(0);
    expect(calls.count).toBe(1);

    await advance(1_000);
    mockAuthUser([]);
    rerender(renderProvider());
    await advance(4_000);
    expect(calls.count).toBe(2);

    // Paid again with the checkout retry due: it waits for the 30 s deadline.
    await advance(1_000);
    mockAuthUser(["pro-plan"]);
    rerender(renderProvider());
    await advance(0);
    expect(calls.count).toBe(2);
    await advance(28_000);
    expect(calls.count).toBe(2);
    await advance(1_000);
    expect(calls.count).toBe(3);

    // Waiting spent no attempt: both retries remain.
    await advance(1_000);
    expect(calls.count).toBe(4);
    for (let elapsed = 0; elapsed < 600_000; elapsed += 30_000) {
      await advance(30_000);
    }
    expect(calls.count).toBe(4);
    expect(screen.getByTestId("subscription")).toHaveTextContent("pro");
  });

  it("keeps chat access resolved through a background checkout retry's AuthKit handoff", async () => {
    jest.useFakeTimers();
    const refreshAuth = jest.fn(() => new Promise<void>(() => {}));
    mockAuthUser(["pro-plan"], { refreshAuth });
    window.history.pushState({}, "", "/?refresh=entitlements");
    sequenceEntitlements(
      failWith(503, "5"),
      answer({
        entitlements: ["ultra-plan"],
        subscription: "ultra",
        organizationId: "org_ultra",
      }),
    );

    const { rerender } = render(renderProvider());
    await advance(0);
    await advance(5_000);
    expect(refreshAuth).toHaveBeenCalledTimes(1);

    // AuthKit reports loading while the handoff's refresh runs.
    mockAuthUser(["pro-plan"], { refreshAuth, loading: true });
    rerender(renderProvider());
    await advance(0);
    expect(screen.getByTestId("chat-mode-access-resolved")).toHaveTextContent(
      "true",
    );
    expect(screen.getByTestId("paid-agent-only")).toHaveTextContent("true");
  });
});
