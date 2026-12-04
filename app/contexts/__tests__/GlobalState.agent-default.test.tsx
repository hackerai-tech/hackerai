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
import { SHARED_TOKEN_KEY } from "@/lib/auth/shared-token";

let mockDesktopBridgeActive = false;

jest.mock("@/app/hooks/useSandboxPreference", () => {
  const setSandboxPreference = jest.fn();
  const retryDesktopBridge = jest.fn();
  const resetSandboxPreference = jest.fn();

  return {
    useSandboxPreference: () => ({
      sandboxPreference: "e2b",
      hasExplicitSandboxPreference: false,
      setSandboxPreference,
      resetSandboxPreference,
      desktopBridgeActive: mockDesktopBridgeActive,
      desktopBridgeStatus: mockDesktopBridgeActive ? "connected" : "idle",
      retryDesktopBridge,
    }),
  };
});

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
          json: () => Promise.resolve({ entitlements: [] }),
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
          json: () => Promise.resolve({ entitlements: [] }),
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
            Promise.resolve({ entitlements: [], subscription: "free" }),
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
            Promise.resolve({ entitlements: [], subscription: "free" }),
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
            Promise.resolve({ entitlements: [], subscription: "pro-plus" }),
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
      resolveOtherOrganization({ entitlements: [], subscription: "free" });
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
            Promise.resolve({ entitlements: [], subscription: "pro-plus" }),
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
      resolveReturn({ entitlements: [], subscription: "free" });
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

  it("does not move a selected organization into a different server-named organization", async () => {
    const refreshAuth = jest.fn().mockResolvedValue(undefined);
    mockAuthUser([], { refreshAuth });
    respondToEntitlements({
      entitlements: ["pro-plan"],
      subscription: "pro",
      organizationId: "org_unexpected",
    });

    render(
      <GlobalStateProvider>
        <GlobalStateProbe />
      </GlobalStateProvider>,
    );

    await waitFor(() => {
      expect(refreshAuth).toHaveBeenCalledTimes(1);
    });
    expect(refreshAuth).toHaveBeenCalledWith({ organizationId: "org_ultra" });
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
          Promise.resolve({ entitlements: [], subscription: "pro-plus" }),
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
          json: () => Promise.resolve({ entitlements: ["pro-plan"] }),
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
});
