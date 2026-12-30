import { Component, StrictMode, Suspense, type ReactNode } from "react";
import { act, render, renderHook, waitFor } from "@testing-library/react";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import type { FunctionReference } from "convex/server";
import { DesktopFileBridgeError } from "@/lib/centrifugo/desktop-file-errors";
import {
  createConvexAuthTokenDecisionOwner,
  publishConvexAuthProviderState,
  setConvexAuthStaleServerAction,
  type ConvexAuthProviderState,
} from "@/lib/auth/convex-auth-diagnostics";
import { LOCAL_SANDBOX_PRESENCE_GRACE_MS } from "@/lib/centrifugo/presence";

const mockResolvedPreferences = new Map<string, string>();
type ConvexAuthState = {
  isLoading: boolean;
  isAuthenticated: boolean;
  isRefreshing?: boolean;
};
const signedInConvexAuth = (): ConvexAuthState => ({
  isLoading: false,
  isAuthenticated: true,
});
let mockConvexAuth = signedInConvexAuth;
/** Stops waiting for a computer, by its environment ID. */
const mockAwaitingStops = new Map<string, string | null>();
const mockHeartbeatDesktop =
  jest.fn<(args: { connectionId: string }) => Promise<{ success: boolean }>>();
jest.mock("convex/react", () => ({
  useMutation: (reference: FunctionReference<"mutation">) =>
    jest
      .requireActual<typeof import("convex/server")>("convex/server")
      .getFunctionName(reference) === "localSandbox:heartbeatDesktop"
      ? mockHeartbeatDesktop
      : jest.fn(),
  useQuery: (
    _query: unknown,
    args: "skip" | { preference: string } | { environmentId: string },
  ) =>
    args === "skip"
      ? undefined
      : "environmentId" in args
        ? mockAwaitingStops.get(args.environmentId)
        : mockResolvedPreferences.get(args.preference),
  useConvexAuth: () => mockConvexAuth(),
}));

const mockIsSigningOut = jest.fn(() => false);
const mockSignOutHandlers = new Set<() => Promise<void>>();
jest.mock("@/lib/utils/sign-out-intent", () => ({
  isSigningOut: () => mockIsSigningOut(),
  onSignOut: (handler: () => Promise<void>) => {
    mockSignOutHandlers.add(handler);
    return () => mockSignOutHandlers.delete(handler);
  },
}));

const mockIsTauriEnvironment = jest.fn(() => true);
const mockOpenInBrowser = jest
  .fn<() => Promise<boolean>>()
  .mockResolvedValue(true);

const mockListenHandlers = new Map<string, Set<() => void>>();
const mockListen = jest.fn<
  (event: string, handler: () => void) => Promise<() => void>
>(async (event, handler) => {
  let handlers = mockListenHandlers.get(event);
  if (!handlers) mockListenHandlers.set(event, (handlers = new Set()));
  handlers.add(handler);
  return () => {
    handlers?.delete(handler);
  };
});
jest.mock("@tauri-apps/api/event", () => ({
  listen: (...args: [string, () => void]) => mockListen(...args),
}));

jest.mock("@/app/hooks/useTauri", () => ({
  isTauriEnvironment: mockIsTauriEnvironment,
  DESKTOP_UPDATE_URL:
    "https://github.com/hackerai-tech/hackerai/releases/latest",
  openInBrowser: mockOpenInBrowser,
}));

jest.mock("@/app/services/desktop-sandbox-bridge", () => ({
  DesktopSandboxBridge: jest.fn(),
}));

const mockCaptureAuthenticatedEvent = jest.fn();
const mockPermittedAnalyticsUser = jest.fn<() => string | null>();
const mockSubscribeAuthenticatedAnalytics = jest.fn<
  (listener: () => void) => () => void
>(() => jest.fn());
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: mockCaptureAuthenticatedEvent,
  getPermittedAnalyticsUserId: mockPermittedAnalyticsUser,
  subscribeAuthenticatedAnalytics: mockSubscribeAuthenticatedAnalytics,
}));

// The real per-tab reload budget; only the navigation itself is replaced.
const mockReloadDocument = jest.fn();
jest.mock("@/app/components/ChunkLoadRecovery", () => ({
  ...jest.requireActual<object>("@/app/components/ChunkLoadRecovery"),
  reloadDocument: mockReloadDocument,
}));

// The committed provider after an AuthKit token call in its current auth
// context was rejected as a stale Server Action.
function publishStaleTokenAction(state: ConvexAuthProviderState) {
  const owner = createConvexAuthTokenDecisionOwner();
  setConvexAuthStaleServerAction(owner, owner.context, true);
  return publishConvexAuthProviderState(state, owner);
}

jest.mock("sonner", () => ({
  toast: { error: jest.fn(), info: jest.fn() },
}));
const { toast } = require("sonner") as typeof import("sonner");

const { DesktopSandboxBridge } =
  require("@/app/services/desktop-sandbox-bridge") as typeof import("@/app/services/desktop-sandbox-bridge");
const { useSandboxPreference } =
  require("../useSandboxPreference") as typeof import("../useSandboxPreference");

type BridgeConfig = {
  heartbeatDesktop?: typeof mockHeartbeatDesktop;
  onTerminated?: (
    reason:
      | "unauthenticated"
      | "connection_not_found"
      | "ownership_mismatch"
      | "session_replaced"
      | "connection_inactive"
      | "transport_disconnected",
  ) => void;
  onConnectionState?: (
    state: "connecting" | "connected",
    environmentId?: string,
  ) => void;
  readNativeAuthFrontendState?: () => unknown;
  readNativeAuthProviderState?: () => unknown;
};

describe("useSandboxPreference", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockListenHandlers.clear();
    mockIsTauriEnvironment.mockReturnValue(true);
    window.localStorage.clear();
    window.sessionStorage.clear();
    mockResolvedPreferences.clear();
    mockConvexAuth = signedInConvexAuth;
  });

  describe("native auth frontend state for bridge diagnostics", () => {
    let configs: BridgeConfig[];
    const readState = () => configs[0]?.readNativeAuthFrontendState?.();
    const setConvexAuth = (isLoading: boolean, isAuthenticated: boolean) => {
      mockConvexAuth = () => ({ isLoading, isAuthenticated });
    };
    const mountConsumer = (
      wrapper?: (props: { children: ReactNode }) => ReactNode,
    ) =>
      renderHook(({ authenticated }) => useSandboxPreference(authenticated), {
        initialProps: { authenticated: true },
        wrapper,
      });

    beforeEach(() => {
      configs = [];
      (DesktopSandboxBridge as jest.Mock).mockImplementation(
        (config: BridgeConfig) => {
          configs.push(config);
          return {
            start: jest.fn().mockResolvedValue("connection"),
            stop: jest.fn().mockResolvedValue(undefined),
            getConnectionId: () => "connection",
          };
        },
      );
    });

    it("reads the current committed state without restarting the bridge", async () => {
      const view = mountConsumer(({ children }) => (
        <StrictMode>{children}</StrictMode>
      ));
      try {
        await waitFor(() =>
          expect(view.result.current.desktopBridgeStatus).toBe("connected"),
        );
        expect(readState()).toBe("owner_present_convex_authenticated");
        setConvexAuth(true, false);
        view.rerender({ authenticated: true });
        expect(readState()).toBe("owner_present_convex_loading");
        setConvexAuth(false, false);
        view.rerender({ authenticated: true });
        expect(readState()).toBe("owner_present_convex_unauthenticated");
        setConvexAuth(false, true);
        view.rerender({ authenticated: true });
        expect(readState()).toBe("owner_present_convex_authenticated");
        expect(DesktopSandboxBridge).toHaveBeenCalledTimes(1);
        expect(view.result.current.desktopBridgeStatus).toBe("connected");

        await act(async () => view.rerender({ authenticated: false }));
        expect(readState()).toBe("owner_absent");
      } finally {
        await act(async () => view.rerender({ authenticated: false }));
        view.unmount();
      }
      expect(readState()).toBe("unavailable");
    });

    it("reads the remounted consumer, not the bridge creator", async () => {
      const first = mountConsumer();
      await waitFor(() =>
        expect(first.result.current.desktopBridgeStatus).toBe("connected"),
      );
      first.unmount();
      expect(readState()).toBe("unavailable");

      setConvexAuth(true, false);
      const second = mountConsumer();
      try {
        await waitFor(() =>
          expect(second.result.current.desktopBridgeStatus).toBe("connected"),
        );
        expect(configs).toHaveLength(1);
        expect(readState()).toBe("owner_present_convex_loading");
      } finally {
        await act(async () => second.rerender({ authenticated: false }));
        second.unmount();
      }
    });

    it("does not let an older consumer's cleanup clear a newer consumer", async () => {
      const older = mountConsumer();
      await waitFor(() =>
        expect(older.result.current.desktopBridgeStatus).toBe("connected"),
      );
      setConvexAuth(false, false);
      const newer = mountConsumer();
      try {
        expect(readState()).toBe("owner_present_convex_unauthenticated");
        older.unmount();
        expect(readState()).toBe("owner_present_convex_unauthenticated");
      } finally {
        await act(async () => newer.rerender({ authenticated: false }));
        newer.unmount();
        older.unmount();
      }
      expect(readState()).toBe("unavailable");
    });

    it.each(["suspended", "abandoned"])(
      "does not publish a %s render",
      async (interruption) => {
        class Boundary extends Component<
          { children: ReactNode },
          { failed: boolean }
        > {
          state = { failed: false };
          static getDerivedStateFromError() {
            return { failed: true };
          }
          render() {
            return this.state.failed ? null : this.props.children;
          }
        }
        const never = new Promise<never>(() => {});
        function Interrupted(): ReactNode {
          useSandboxPreference(false);
          if (interruption === "suspended") throw never;
          throw new Error("render abandoned");
        }
        const error = jest.spyOn(console, "error").mockImplementation(() => {});
        const committed = mountConsumer();
        try {
          await waitFor(() =>
            expect(committed.result.current.desktopBridgeStatus).toBe(
              "connected",
            ),
          );
          setConvexAuth(false, false);
          const interrupted = render(
            <Boundary>
              <Suspense fallback={null}>
                <Interrupted />
              </Suspense>
            </Boundary>,
          );
          expect(readState()).toBe("owner_present_convex_authenticated");
          expect(committed.result.current.desktopBridgeStatus).toBe(
            "connected",
          );
          interrupted.unmount();
          expect(readState()).toBe("owner_present_convex_authenticated");
        } finally {
          await act(async () => committed.rerender({ authenticated: false }));
          committed.unmount();
          error.mockRestore();
        }
      },
    );

    it("reads the committed Convex auth provider state", async () => {
      const { useAuthFromAuthKit } =
        require("@/lib/auth/use-auth-from-authkit") as typeof import("@/lib/auth/use-auth-from-authkit");
      const { CrossTabMutex } =
        require("@/lib/auth/cross-tab-mutex") as typeof import("@/lib/auth/cross-tab-mutex");
      const readProviderState = () =>
        configs[0]?.readNativeAuthProviderState?.();
      let authKitLoading = true;
      const deps = {
        useAuth: () => ({
          user: { id: "user-1" },
          loading: authKitLoading,
          refreshAuth: jest.fn(),
        }),
        useAccessToken: () => ({
          accessToken: "token",
          getAccessToken: jest.fn(),
          refresh: jest.fn(),
        }),
        mutex: new CrossTabMutex(),
        isCrossTabEnabled: () => false,
      } as unknown as Parameters<typeof useAuthFromAuthKit>[0];
      const consumer = mountConsumer();
      try {
        await waitFor(() =>
          expect(consumer.result.current.desktopBridgeStatus).toBe("connected"),
        );
        expect(readProviderState()).toBe("unavailable");
        // The bridge reads the provider committed after it was created.
        const provider = renderHook(() => useAuthFromAuthKit(deps));
        expect(readProviderState()).toBe("authkit_loading");
        authKitLoading = false;
        provider.rerender();
        expect(readProviderState()).toBe("ready");
        provider.unmount();
        expect(readProviderState()).toBe("unavailable");
        expect(DesktopSandboxBridge).toHaveBeenCalledTimes(1);
      } finally {
        await act(async () => consumer.rerender({ authenticated: false }));
        consumer.unmount();
      }
    });
  });

  describe("registration auth wait during token recovery", () => {
    type GateConfig = BridgeConfig & {
      registrationAuthGate?: (signal: AbortSignal) => true | Promise<void>;
      readRegistrationAuthRefreshing?: () => unknown;
    };
    let configs: GateConfig[];
    let beforeGate: Promise<void> | undefined;
    // The committed frontend state each registration was sent under.
    let registrations: unknown[];
    // The diagnostics refreshing flag read at each registration.
    let refreshingAtRegistration: unknown[];
    let clearProviderState: (() => void) | undefined;
    const setProviderState = (state: ConvexAuthProviderState) => {
      clearProviderState?.();
      clearProviderState = publishConvexAuthProviderState(state);
    };
    let convexAuth: ConvexAuthState;
    const setConvexAuth = (isLoading: boolean, isAuthenticated: boolean) => {
      convexAuth = { isLoading, isAuthenticated };
    };
    type Props = { authenticated: boolean; ownerId?: string };
    const mountConsumer = (hasPendingComposerWork?: () => boolean) =>
      renderHook(
        ({ authenticated, ownerId }: Props) =>
          useSandboxPreference(authenticated, ownerId, hasPendingComposerWork),
        { initialProps: { authenticated: true, ownerId: "user-a" } as Props },
      );
    const flush = () => act(async () => {});

    // Mirrors the bridge's registration contract, which its own suite covers:
    // publish local identity, ask the gate, await each wake, register on true.
    const startThroughGate = async (
      config: GateConfig,
      signal: AbortSignal,
    ) => {
      config.onConnectionState?.("connecting", "native-environment");
      const gate = config.registrationAuthGate ?? (() => true as const);
      for (let ready = gate(signal); ready !== true; ready = gate(signal)) {
        await ready;
        if (signal.aborted) throw new Error("stopped during startup");
      }
      registrations.push(config.readNativeAuthFrontendState?.());
      refreshingAtRegistration.push(config.readRegistrationAuthRefreshing?.());
    };

    beforeEach(() => {
      configs = [];
      beforeGate = undefined;
      registrations = [];
      refreshingAtRegistration = [];
      setConvexAuth(true, false);
      mockConvexAuth = () => convexAuth;
      setProviderState("token_recovery");
      (DesktopSandboxBridge as jest.Mock).mockImplementation(
        (config: GateConfig) => {
          configs.push(config);
          const stopped = new AbortController();
          let connectionId: string | null = null;
          return {
            start: jest.fn(async () => {
              if (beforeGate) await beforeGate;
              await startThroughGate(config, stopped.signal);
              connectionId = "connection";
              return connectionId;
            }),
            stop: jest.fn(async () => {
              stopped.abort();
              connectionId = null;
            }),
            getConnectionId: () => connectionId,
            getEnvironmentId: () => "native-environment",
          };
        },
      );
    });

    afterEach(() => {
      clearProviderState?.();
      clearProviderState = undefined;
    });

    const signOut = async (view: ReturnType<typeof mountConsumer>) => {
      await act(async () => view.rerender({ authenticated: false }));
      view.unmount();
    };

    it("registers once, only after Convex acknowledges the recovered session", async () => {
      const view = mountConsumer();
      try {
        // Local identity is published while backend registration waits.
        await waitFor(() =>
          expect(view.result.current.desktopEnvironmentId).toBe(
            "native-environment",
          ),
        );
        expect(view.result.current.desktopBridgeStatus).toBe("connecting");
        expect(registrations).toEqual([]);

        // The provider can finish recovery before the backend acknowledges.
        setProviderState("ready");
        view.rerender({ authenticated: true, ownerId: "user-a" });
        await flush();
        expect(registrations).toEqual([]);

        setConvexAuth(false, true);
        view.rerender({ authenticated: true, ownerId: "user-a" });
        await waitFor(() =>
          expect(view.result.current.desktopBridgeStatus).toBe("connected"),
        );
        expect(registrations).toEqual(["owner_present_convex_authenticated"]);
        expect(DesktopSandboxBridge).toHaveBeenCalledTimes(1);
        expect(toast.error).not.toHaveBeenCalled();
      } finally {
        await signOut(view);
      }
    });

    it("waits for Convex when token recovery finishes during the native probes", async () => {
      let finishProbes!: () => void;
      beforeGate = new Promise<void>((resolve) => {
        finishProbes = resolve;
      });
      const view = mountConsumer();
      try {
        await waitFor(() => expect(configs).toHaveLength(1));

        setProviderState("ready");
        view.rerender({ authenticated: true, ownerId: "user-a" });
        await act(async () => finishProbes());

        expect(view.result.current.desktopEnvironmentId).toBe(
          "native-environment",
        );
        expect(view.result.current.desktopBridgeStatus).toBe("connecting");
        expect(registrations).toEqual([]);

        setConvexAuth(false, true);
        view.rerender({ authenticated: true, ownerId: "user-a" });
        await waitFor(() =>
          expect(view.result.current.desktopBridgeStatus).toBe("connected"),
        );
        expect(registrations).toEqual(["owner_present_convex_authenticated"]);
      } finally {
        finishProbes();
        await signOut(view);
      }
    });

    it("lets a terminal unauthenticated result register into its existing rejection path", async () => {
      setProviderState("authkit_loading_and_token_recovery");
      const view = mountConsumer();
      try {
        await waitFor(() => expect(configs).toHaveLength(1));
        await flush();
        expect(registrations).toEqual([]);
        setProviderState("ready");
        setConvexAuth(false, false);
        view.rerender({ authenticated: true, ownerId: "user-a" });
        await waitFor(() =>
          expect(registrations).toEqual([
            "owner_present_convex_unauthenticated",
          ]),
        );
      } finally {
        await signOut(view);
      }
    });

    it.each<[ConvexAuthProviderState | "uncommitted", boolean]>([
      ["ready", false],
      ["authkit_loading", true],
      ["uncommitted", true],
    ])(
      "does not wait outside token recovery (provider %s, Convex loading %s)",
      async (providerState, convexLoading) => {
        if (providerState === "uncommitted") {
          clearProviderState?.();
          clearProviderState = undefined;
        } else {
          setProviderState(providerState);
        }
        setConvexAuth(convexLoading, !convexLoading);
        const view = mountConsumer();
        try {
          await waitFor(() =>
            expect(view.result.current.desktopBridgeStatus).toBe("connected"),
          );
          expect(registrations).toEqual([
            convexLoading
              ? "owner_present_convex_loading"
              : "owner_present_convex_authenticated",
          ]);
        } finally {
          await signOut(view);
        }
      },
    );

    it("asks again at dispatch when auth returns to loading after a wake", async () => {
      // This test answers the gate itself; settle the start it released.
      let settleStart!: () => void;
      const started = new Promise<void>((resolve) => {
        settleStart = resolve;
      });
      (DesktopSandboxBridge as jest.Mock).mockImplementation(
        (config: GateConfig) => {
          configs.push(config);
          return {
            start: jest.fn(() => started),
            stop: jest.fn().mockResolvedValue(undefined),
            getConnectionId: () => null,
          };
        },
      );
      const view = mountConsumer();
      try {
        await waitFor(() => expect(configs).toHaveLength(1));
        const gate = configs[0].registrationAuthGate!;
        const signal = new AbortController().signal;
        const woken = gate(signal);
        expect(woken).toBeInstanceOf(Promise);

        setConvexAuth(false, true);
        view.rerender({ authenticated: true, ownerId: "user-a" });
        setConvexAuth(true, false);
        view.rerender({ authenticated: true, ownerId: "user-a" });
        await woken;
        // The wake no longer reflects the committed state.
        const again = gate(signal);
        expect(again).toBeInstanceOf(Promise);

        setConvexAuth(false, true);
        view.rerender({ authenticated: true, ownerId: "user-a" });
        await again;
        expect(gate(signal)).toBe(true);
      } finally {
        await signOut(view);
        await act(async () => settleStart());
      }
    });

    it("settles an aborted wait without a later auth commit", async () => {
      (DesktopSandboxBridge as jest.Mock).mockImplementation(
        (config: GateConfig) => {
          configs.push(config);
          return {
            start: jest.fn(() => new Promise(() => {})),
            stop: jest.fn().mockResolvedValue(undefined),
            getConnectionId: () => null,
          };
        },
      );
      const view = mountConsumer();
      try {
        await waitFor(() => expect(configs).toHaveLength(1));
        const controller = new AbortController();
        const woken = configs[0].registrationAuthGate!(controller.signal);
        controller.abort();
        await expect(woken).resolves.toBeUndefined();
        expect(() =>
          configs[0].registrationAuthGate!(controller.signal),
        ).toThrow("stopped during startup");
      } finally {
        await signOut(view);
      }
    });

    it("cancels a waiting registration at sign-out without sending it under the next session", async () => {
      const view = mountConsumer();
      await waitFor(() => expect(configs).toHaveLength(1));
      await act(async () =>
        view.rerender({ authenticated: false, ownerId: undefined }),
      );
      expect(view.result.current.desktopBridgeStatus).toBe("idle");

      setProviderState("ready");
      setConvexAuth(false, true);
      view.rerender({ authenticated: true, ownerId: "user-a" });
      try {
        await waitFor(() =>
          expect(view.result.current.desktopBridgeStatus).toBe("connected"),
        );
        expect(configs).toHaveLength(2);
        // Only the new session's start registered.
        expect(registrations).toEqual(["owner_present_convex_authenticated"]);
        expect(toast.error).not.toHaveBeenCalled();
      } finally {
        await signOut(view);
      }
    });

    it("replaces a waiting start on Retry without reporting it failed", async () => {
      const view = mountConsumer();
      try {
        await waitFor(() => expect(configs).toHaveLength(1));
        act(() => view.result.current.retryDesktopBridge());
        await waitFor(() => expect(configs).toHaveLength(2));
        await flush();
        expect(view.result.current.desktopBridgeStatus).toBe("connecting");
        expect(registrations).toEqual([]);

        setProviderState("ready");
        setConvexAuth(false, true);
        view.rerender({ authenticated: true, ownerId: "user-a" });
        await waitFor(() =>
          expect(view.result.current.desktopBridgeStatus).toBe("connected"),
        );
        expect(registrations).toEqual(["owner_present_convex_authenticated"]);
        expect(toast.error).not.toHaveBeenCalled();
      } finally {
        await signOut(view);
      }
    });

    it("fences an older start when the account changes before its first gate check", async () => {
      setProviderState("ready");
      setConvexAuth(false, true);
      let finishFirstProbe!: () => void;
      const firstProbe = new Promise<void>((resolve) => {
        finishFirstProbe = resolve;
      });
      (DesktopSandboxBridge as jest.Mock).mockImplementation(
        (config: GateConfig) => {
          const firstStart = configs.length === 0;
          configs.push(config);
          const stopped = new AbortController();
          return {
            start: jest.fn(async () => {
              if (firstStart) await firstProbe;
              await startThroughGate(config, stopped.signal);
            }),
            stop: jest.fn(async () => stopped.abort()),
            getConnectionId: () => null,
            getEnvironmentId: () => "native-environment",
          };
        },
      );
      const view = mountConsumer();
      try {
        await waitFor(() => expect(configs).toHaveLength(1));
        view.rerender({ authenticated: true, ownerId: "user-b" });
        await act(async () => finishFirstProbe());
        await waitFor(() => expect(configs).toHaveLength(2));
        expect(registrations).toEqual(["owner_present_convex_authenticated"]);
        expect(toast.error).not.toHaveBeenCalled();
      } finally {
        await signOut(view);
      }
    });

    it("restarts for a replacement account that stays signed in while registration waits", async () => {
      const view = mountConsumer();
      try {
        await waitFor(() => expect(configs).toHaveLength(1));
        view.rerender({ authenticated: true, ownerId: "user-b" });
        await waitFor(() => expect(configs).toHaveLength(2));
        await flush();
        expect(registrations).toEqual([]);
        expect(view.result.current.desktopBridgeStatus).toBe("connecting");

        setProviderState("ready");
        setConvexAuth(false, true);
        view.rerender({ authenticated: true, ownerId: "user-b" });
        await waitFor(() =>
          expect(view.result.current.desktopBridgeStatus).toBe("connected"),
        );
        // The first account's start never registered under the second's auth.
        expect(registrations).toEqual(["owner_present_convex_authenticated"]);
        expect(toast.error).not.toHaveBeenCalled();
      } finally {
        await signOut(view);
      }
    });

    describe("registration refreshing diagnostics", () => {
      const commitConvex = (
        view: ReturnType<typeof mountConsumer>,
        isRefreshing: boolean,
        props: Props = { authenticated: true, ownerId: "user-a" },
      ) => {
        convexAuth = { isLoading: false, isAuthenticated: true, isRefreshing };
        act(() => view.rerender(props));
      };
      const connected = async (view: ReturnType<typeof mountConsumer>) =>
        waitFor(() =>
          expect(view.result.current.desktopBridgeStatus).toBe("connected"),
        );

      beforeEach(() => {
        setProviderState("ready");
        convexAuth = {
          isLoading: false,
          isAuthenticated: true,
          isRefreshing: true,
        };
      });

      it("reads the start owner's committed flag at registration and after a flip", async () => {
        const view = mountConsumer();
        try {
          await connected(view);
          // A committed refresh alone does not hold registration.
          expect(registrations).toEqual(["owner_present_convex_authenticated"]);
          expect(refreshingAtRegistration).toEqual([true]);
          commitConvex(view, false);
          expect(configs[0].readRegistrationAuthRefreshing?.()).toBe(false);
          commitConvex(view, true);
          expect(configs[0].readRegistrationAuthRefreshing?.()).toBe(true);
          expect(DesktopSandboxBridge).toHaveBeenCalledTimes(1);
          expect(view.result.current.desktopBridgeStatus).toBe("connected");
        } finally {
          await signOut(view);
        }
      });

      it.each<[string, (view: ReturnType<typeof mountConsumer>) => unknown]>([
        [
          "the account is replaced while signed in",
          async (view) => {
            commitConvex(view, false, {
              authenticated: true,
              ownerId: "user-b",
            });
            await waitFor(() => expect(configs).toHaveLength(2));
          },
        ],
        [
          "the owner signs out",
          async (view) => {
            await act(async () => view.rerender({ authenticated: false }));
          },
        ],
        [
          "the same owner's bridge generation is replaced",
          async (view) => {
            await act(async () => view.rerender({ authenticated: false }));
            commitConvex(view, false);
            await waitFor(() => expect(configs).toHaveLength(2));
            await connected(view);
          },
        ],
      ])("omits the flag once %s", async (_label, invalidate) => {
        const view = mountConsumer();
        try {
          await connected(view);
          const staleRead = configs[0].readRegistrationAuthRefreshing;
          expect(staleRead?.()).toBe(true);
          await invalidate(view);
          expect(staleRead?.()).toBeUndefined();
          if (configs[1]) {
            expect(configs[1].readRegistrationAuthRefreshing?.()).toBe(false);
          }
        } finally {
          await signOut(view);
        }
      });

      it("omits the flag for a consumer without a session owner", async () => {
        const view = renderHook(
          ({ authenticated }) => useSandboxPreference(authenticated),
          { initialProps: { authenticated: true } },
        );
        try {
          await waitFor(() =>
            expect(view.result.current.desktopBridgeStatus).toBe("connected"),
          );
          expect(refreshingAtRegistration).toEqual([undefined]);
          expect(configs[0].readRegistrationAuthRefreshing?.()).toBeUndefined();
        } finally {
          await act(async () => view.rerender({ authenticated: false }));
          view.unmount();
        }
      });
    });

    describe("explicit Retry after a stale token Server Action", () => {
      const setStaleProviderState = (state: ConvexAuthProviderState) => {
        clearProviderState?.();
        clearProviderState = publishStaleTokenAction(state);
      };
      const waitForParkedStart = (view: ReturnType<typeof mountConsumer>) =>
        waitFor(() =>
          expect(view.result.current.desktopEnvironmentId).toBe(
            "native-environment",
          ),
        );

      it("reloads once instead of restarting a start that waits on the same auth", async () => {
        setStaleProviderState("token_recovery");
        const view = mountConsumer();
        try {
          await waitForParkedStart(view);
          act(() => view.result.current.retryDesktopBridge());
          await flush();
          expect(mockReloadDocument).toHaveBeenCalledTimes(1);
          // No replacement start races the unload.
          expect(configs).toHaveLength(1);
          expect(registrations).toEqual([]);

          // Inside the shared reload cooldown, Retry keeps its transport path.
          act(() => view.result.current.retryDesktopBridge());
          await waitFor(() => expect(configs).toHaveLength(2));
          expect(mockReloadDocument).toHaveBeenCalledTimes(1);
          expect(view.result.current.desktopBridgeStatus).toBe("connecting");
        } finally {
          await signOut(view);
        }
      });

      it("keeps Reconnect available while a reload would discard composer work", async () => {
        setStaleProviderState("token_recovery");
        let hasPendingComposerWork = true;
        const view = mountConsumer(() => hasPendingComposerWork);
        try {
          await waitForParkedStart(view);
          act(() => view.result.current.retryDesktopBridge());
          await flush();
          expect(configs).toHaveLength(1);
          expect(mockReloadDocument).not.toHaveBeenCalled();
          expect(toast.info).toHaveBeenCalledWith(
            "Reconnect needs to reload the app",
            expect.objectContaining({
              description:
                "Remove any attached files or queued messages, then try again.",
            }),
          );

          hasPendingComposerWork = false;
          act(() => view.result.current.retryDesktopBridge());
          expect(mockReloadDocument).toHaveBeenCalledTimes(1);
        } finally {
          await signOut(view);
        }
      });

      it.each<[string, () => void]>([
        ["no stale evidence", () => setProviderState("token_recovery")],
        [
          "AuthKit loading without token recovery",
          () => setStaleProviderState("authkit_loading"),
        ],
      ])(
        "restarts the transport without reloading for %s",
        async (_name, arrange) => {
          arrange();
          (DesktopSandboxBridge as jest.Mock).mockImplementation(
            (config: GateConfig) => {
              configs.push(config);
              return {
                start: jest.fn(() => new Promise(() => {})),
                stop: jest.fn().mockResolvedValue(undefined),
                getConnectionId: () => null,
              };
            },
          );
          const view = mountConsumer();
          try {
            await waitFor(() => expect(configs).toHaveLength(1));
            act(() => view.result.current.retryDesktopBridge());
            await waitFor(() => expect(configs).toHaveLength(2));
            expect(mockReloadDocument).not.toHaveBeenCalled();
          } finally {
            await signOut(view);
          }
        },
      );

      it("does not reload under a live connection held in token recovery", async () => {
        setProviderState("ready");
        setConvexAuth(false, true);
        const view = mountConsumer();
        try {
          await waitFor(() =>
            expect(view.result.current.desktopBridgeStatus).toBe("connected"),
          );
          setStaleProviderState("token_recovery");
          setConvexAuth(true, false);
          view.rerender({ authenticated: true, ownerId: "user-a" });
          act(() => view.result.current.retryDesktopBridge());
          await flush();
          expect(mockReloadDocument).not.toHaveBeenCalled();
          expect(configs).toHaveLength(1);
          expect(view.result.current.desktopBridgeStatus).toBe("connected");
        } finally {
          await signOut(view);
        }
      });

      it("does not reload while a released registration is in flight", async () => {
        let finishRegistration = () => {};
        setProviderState("ready");
        setConvexAuth(false, true);
        (DesktopSandboxBridge as jest.Mock).mockImplementation(
          (config: GateConfig) => {
            configs.push(config);
            return {
              start: jest.fn(async () => {
                await startThroughGate(config, new AbortController().signal);
                // The backend has not answered the registration yet.
                await new Promise<void>((resolve) => {
                  finishRegistration = resolve;
                });
              }),
              stop: jest.fn().mockResolvedValue(undefined),
              getConnectionId: () => null,
              getEnvironmentId: () => "native-environment",
            };
          },
        );
        const view = mountConsumer();
        try {
          await waitFor(() => expect(registrations).toHaveLength(1));
          setStaleProviderState("token_recovery");
          setConvexAuth(true, false);
          view.rerender({ authenticated: true, ownerId: "user-a" });
          act(() => view.result.current.retryDesktopBridge());
          await waitFor(() => expect(configs).toHaveLength(2));
          expect(mockReloadDocument).not.toHaveBeenCalled();
        } finally {
          await act(async () => finishRegistration());
          await signOut(view);
        }
      });

      it("keeps the transport retry when storage cannot record the reload cooldown", async () => {
        setStaleProviderState("token_recovery");
        const view = mountConsumer();
        const setItem = Storage.prototype.setItem;
        const save = jest.spyOn(Storage.prototype, "setItem");
        try {
          await waitForParkedStart(view);
          save.mockImplementation(function (this: Storage, key, value) {
            if (this === window.sessionStorage) {
              throw new DOMException("Storage is full", "QuotaExceededError");
            }
            setItem.call(this, key, value);
          });
          act(() => view.result.current.retryDesktopBridge());
          await waitFor(() => expect(configs).toHaveLength(2));
          expect(mockReloadDocument).not.toHaveBeenCalled();
        } finally {
          save.mockRestore();
          await signOut(view);
        }
      });

      it("does not reload for a replaced owner's Retry", async () => {
        setStaleProviderState("token_recovery");
        const view = mountConsumer();
        try {
          await waitForParkedStart(view);
          const previousOwnerRetry = view.result.current.retryDesktopBridge;
          view.rerender({ authenticated: true, ownerId: "user-b" });
          await waitFor(() => expect(configs).toHaveLength(2));
          act(() => previousOwnerRetry());
          await flush();
          expect(mockReloadDocument).not.toHaveBeenCalled();
        } finally {
          await signOut(view);
        }
      });

      it("does not reload while offline", async () => {
        setStaleProviderState("token_recovery");
        const view = mountConsumer();
        const online = jest.spyOn(navigator, "onLine", "get");
        try {
          await waitForParkedStart(view);
          online.mockReturnValue(false);
          act(() => view.result.current.retryDesktopBridge());
          await flush();
          expect(mockReloadDocument).not.toHaveBeenCalled();
          expect(view.result.current.desktopBridgeStatus).toBe("connecting");
        } finally {
          online.mockRestore();
          await signOut(view);
        }
      });
    });
  });

  describe("heartbeat auth hold during token recovery", () => {
    type HeartbeatGate = (
      signal: AbortSignal,
      previouslyDeferred: boolean,
    ) => boolean | Promise<void>;
    type GateConfig = BridgeConfig & {
      heartbeatAuthGate?: HeartbeatGate;
      readHeartbeatAuthHoldFrontendState?: () => unknown;
    };
    type Props = { authenticated: boolean; ownerId?: string };
    const OWNER_A: Props = { authenticated: true, ownerId: "user-a" };
    let configs: GateConfig[];
    let convexAuth: ConvexAuthState;
    let clearProviderState: (() => void) | undefined;
    const setProviderState = (state: ConvexAuthProviderState) => {
      clearProviderState?.();
      clearProviderState = publishConvexAuthProviderState(state);
    };
    const mountConsumer = () =>
      renderHook(
        ({ authenticated, ownerId }: Props) =>
          useSandboxPreference(authenticated, ownerId),
        { initialProps: OWNER_A },
      );
    type View = ReturnType<typeof mountConsumer>;
    const commit = (
      view: View,
      isLoading: boolean,
      isAuthenticated: boolean,
      props: Props = OWNER_A,
      isRefreshing = false,
    ) => {
      convexAuth = { isLoading, isAuthenticated, isRefreshing };
      act(() => view.rerender(props));
    };
    const flush = () => act(async () => {});

    // Mirrors the bridge's heartbeat contract, which its own suite covers
    // (including the one-interval deadline): ask the gate, await each wake,
    // then send on true or stop unsent on false. Resolves with the committed
    // frontend state the heartbeat was sent under, or "stopped".
    const heartbeatThroughGate = async (
      config: GateConfig,
      signal = new AbortController().signal,
    ) => {
      const gate: HeartbeatGate = config.heartbeatAuthGate ?? (() => true);
      for (let held = false; ; held = true) {
        const answer = gate(signal, held);
        if (answer === true) return config.readNativeAuthFrontendState?.();
        if (answer === false) return "stopped";
        await answer;
      }
    };
    // Settled outcome of a heartbeat, or "held" while it is still waiting.
    const track = (heartbeat: Promise<unknown>) => {
      let outcome: unknown = "held";
      void heartbeat.then((value) => {
        outcome = value;
      });
      return () => outcome;
    };

    beforeEach(() => {
      configs = [];
      convexAuth = signedInConvexAuth();
      mockConvexAuth = () => convexAuth;
      setProviderState("ready");
      (DesktopSandboxBridge as jest.Mock).mockImplementation(
        (config: GateConfig) => {
          configs.push(config);
          let connectionId: string | null = null;
          return {
            start: jest.fn(async () => {
              connectionId = "connection";
              return connectionId;
            }),
            stop: jest.fn(async () => {
              connectionId = null;
            }),
            getConnectionId: () => connectionId,
            getEnvironmentId: () => "native-environment",
          };
        },
      );
    });
    afterEach(() => {
      clearProviderState?.();
      clearProviderState = undefined;
      renderHook(() => useSandboxPreference(false)).unmount();
    });

    async function connectedConsumer() {
      const view = mountConsumer();
      await waitFor(() =>
        expect(view.result.current.desktopBridgeStatus).toBe("connected"),
      );
      return view;
    }
    // The committed owner's Convex session enters our token recovery.
    function enterRecovery(
      view: View,
      provider: ConvexAuthProviderState = "token_recovery",
    ) {
      setProviderState(provider);
      commit(view, true, false);
    }

    it.each<ConvexAuthProviderState>([
      "token_recovery",
      "authkit_loading_and_token_recovery",
    ])(
      "holds a heartbeat during %s until Convex acknowledges the same owner, even after the provider is ready",
      async (provider) => {
        const view = await connectedConsumer();
        enterRecovery(view, provider);
        const outcome = track(heartbeatThroughGate(configs[0]));
        await flush();
        expect(outcome()).toBe("held");

        // Recovery finished, but Convex still awaits the token acknowledgement.
        setProviderState("ready");
        commit(view, true, false);
        await flush();
        expect(outcome()).toBe("held");

        // Convex can retain isAuthenticated during a background refresh.
        commit(view, false, true, OWNER_A, true);
        await flush();
        expect(outcome()).toBe("held");

        commit(view, false, true);
        await flush();
        expect(outcome()).toBe("owner_present_convex_authenticated");
        expect(DesktopSandboxBridge).toHaveBeenCalledTimes(1);
        expect(view.result.current.desktopBridgeStatus).toBe("connected");
      },
    );

    it.each<[string, ConvexAuthProviderState, boolean, boolean]>([
      ["authenticated", "ready", false, true],
      ["loading outside our recovery", "authkit_loading", true, false],
      // The server decides; its rejection keeps the existing terminal path.
      ["terminally unauthenticated", "ready", false, false],
    ])(
      "sends without holding when %s",
      async (_label, provider, isLoading, isAuthenticated) => {
        const view = await connectedConsumer();
        setProviderState(provider);
        commit(view, isLoading, isAuthenticated);
        const outcome = track(heartbeatThroughGate(configs[0]));
        await flush();
        expect(outcome()).toBe(
          isLoading
            ? "owner_present_convex_loading"
            : isAuthenticated
              ? "owner_present_convex_authenticated"
              : "owner_present_convex_unauthenticated",
        );
      },
    );

    it.each<[string, (view: View) => Promise<void> | void]>([
      ["Convex settles unauthenticated", (view) => commit(view, false, false)],
      [
        "the account is replaced while signed in",
        (view) =>
          commit(view, false, true, { authenticated: true, ownerId: "user-b" }),
      ],
      [
        "the owner signs out",
        async (view) => {
          await act(async () => view.rerender({ authenticated: false }));
        },
      ],
    ])("stops a held heartbeat unsent when %s", async (_label, change) => {
      const view = await connectedConsumer();
      enterRecovery(view);
      const outcome = track(heartbeatThroughGate(configs[0]));
      await flush();
      expect(outcome()).toBe("held");
      await change(view);
      await flush();
      expect(outcome()).toBe("stopped");
    });

    it("does not resume a held heartbeat for a replaced bridge generation", async () => {
      const view = await connectedConsumer();
      enterRecovery(view);
      const staleGate = configs[0].heartbeatAuthGate!;
      const signal = new AbortController().signal;
      expect(staleGate(signal, false)).toBeInstanceOf(Promise);
      // Sign-out and a fresh sign-in of the same owner start a new bridge.
      await act(async () => view.rerender({ authenticated: false }));
      setProviderState("ready");
      commit(view, false, true);
      await waitFor(() => expect(configs).toHaveLength(2));
      // Same owner, authenticated again, but the older generation's hold.
      expect(staleGate(signal, true)).toBe(false);
      await expect(heartbeatThroughGate(configs[1])).resolves.toBe(
        "owner_present_convex_authenticated",
      );
    });

    it("detaches a held wait when the bridge aborts it", async () => {
      const view = await connectedConsumer();
      enterRecovery(view);
      const controller = new AbortController();
      const wait = configs[0].heartbeatAuthGate!(controller.signal, false);
      expect(wait).toBeInstanceOf(Promise);
      controller.abort();
      await expect(wait).resolves.toBeUndefined();
    });

    it("reads the held owner's committed state for the deadline snapshot without waking or ending the hold", async () => {
      const view = await connectedConsumer();
      enterRecovery(view);
      const outcome = track(heartbeatThroughGate(configs[0]));
      await flush();
      expect(configs[0].readHeartbeatAuthHoldFrontendState?.()).toBe(
        "owner_present_convex_loading",
      );
      await flush();
      expect(outcome()).toBe("held");
      expect(DesktopSandboxBridge).toHaveBeenCalledTimes(1);
    });

    it.each<[string, (view: View) => Promise<void> | void]>([
      [
        "the account is replaced while signed in",
        (view) =>
          commit(view, true, false, { authenticated: true, ownerId: "user-b" }),
      ],
      [
        "the owner signs out",
        async (view) => {
          await act(async () => view.rerender({ authenticated: false }));
        },
      ],
    ])("omits the deadline snapshot state when %s", async (_label, change) => {
      const view = await connectedConsumer();
      enterRecovery(view);
      await change(view);
      await flush();
      expect(configs[0].readHeartbeatAuthHoldFrontendState?.()).toBe(undefined);
    });

    it("omits the deadline snapshot state for a replaced bridge generation of the same owner", async () => {
      const view = await connectedConsumer();
      enterRecovery(view);
      const staleRead = configs[0].readHeartbeatAuthHoldFrontendState;
      expect(staleRead?.()).toBe("owner_present_convex_loading");
      await act(async () => view.rerender({ authenticated: false }));
      setProviderState("ready");
      commit(view, false, true);
      await waitFor(() => expect(configs).toHaveLength(2));
      expect(staleRead?.()).toBe(undefined);
      expect(configs[1].readHeartbeatAuthHoldFrontendState?.()).toBe(
        "owner_present_convex_authenticated",
      );
    });
  });

  describe("heartbeat auth settlement observation", () => {
    type Outcome = "authenticated" | "unauthenticated" | "unsettled";
    type ObserverConfig = BridgeConfig & {
      observeHeartbeatAuthSettlement?: (
        report: (outcome: Outcome) => void,
      ) => void;
    };
    type Props = { authenticated: boolean; ownerId?: string };
    const OWNER_A: Props = { authenticated: true, ownerId: "user-a" };
    let configs: ObserverConfig[];
    let convexAuth: ConvexAuthState;
    const mountConsumer = () =>
      renderHook(
        ({ authenticated, ownerId }: Props) =>
          useSandboxPreference(authenticated, ownerId),
        { initialProps: OWNER_A },
      );
    type View = ReturnType<typeof mountConsumer>;
    const commit = (
      view: View,
      isLoading: boolean,
      isAuthenticated: boolean,
      props: Props = OWNER_A,
    ) => {
      convexAuth = { isLoading, isAuthenticated };
      act(() => view.rerender(props));
    };

    beforeEach(() => {
      configs = [];
      convexAuth = signedInConvexAuth();
      mockPermittedAnalyticsUser.mockReturnValue("user-a");
      mockConvexAuth = () => convexAuth;
      (DesktopSandboxBridge as jest.Mock).mockImplementation(
        (config: ObserverConfig) => {
          configs.push(config);
          return {
            start: jest.fn().mockResolvedValue("connection"),
            stop: jest.fn().mockResolvedValue(undefined),
            getConnectionId: () => null,
            getEnvironmentId: () => "native-environment",
          };
        },
      );
    });
    afterEach(() => {
      jest.useRealTimers();
      // Signed out resets the page-lifetime bridge state for the next case.
      renderHook(() => useSandboxPreference(false)).unmount();
    });

    // A connected bridge whose heartbeat stops while token recovery holds
    // Convex in loading: the existing terminal callback, then the offer.
    async function stopDuringRecovery({
      fakeTimers = false,
      analyticsOwner = "user-a",
    }: { fakeTimers?: boolean; analyticsOwner?: string } = {}) {
      const view = mountConsumer();
      await waitFor(() =>
        expect(view.result.current.desktopBridgeStatus).toBe("connected"),
      );
      commit(view, true, false);
      if (fakeTimers) jest.useFakeTimers();
      mockPermittedAnalyticsUser.mockReturnValue(analyticsOwner);
      const report = jest.fn<(outcome: Outcome) => void>();
      act(() => {
        configs[0].onTerminated?.("unauthenticated");
        configs[0].observeHeartbeatAuthSettlement?.(report);
      });
      return { view, report };
    }

    it.each<[string, boolean, Outcome]>([
      ["authenticated", true, "authenticated"],
      ["unauthenticated", false, "unauthenticated"],
    ])(
      "reports the first committed %s result for the same owner, once, and auto-recovers once when Convex authenticates",
      async (_label, isAuthenticated, outcome) => {
        const { view, report } = await stopDuringRecovery();
        try {
          expect(report).not.toHaveBeenCalled();
          commit(view, false, isAuthenticated);
          expect(report.mock.calls).toEqual([[outcome]]);
          if (!isAuthenticated) {
            expect(view.result.current.desktopBridgeStatus).toBe("failed");
            expect(configs).toHaveLength(1);
          }
          commit(view, true, false);
          commit(view, false, !isAuthenticated);
          expect(report).toHaveBeenCalledTimes(1);
          // Once Convex transitions into authenticated for the same owner, one
          // bounded automatic bridge restart is triggered.
          await waitFor(() => expect(configs).toHaveLength(2));
        } finally {
          view.unmount();
        }
      },
    );

    it("reports unsettled only when the presence grace window closes", async () => {
      const { view, report } = await stopDuringRecovery({ fakeTimers: true });
      try {
        act(() =>
          jest.advanceTimersByTime(LOCAL_SANDBOX_PRESENCE_GRACE_MS - 1),
        );
        expect(report).not.toHaveBeenCalled();
        act(() => jest.advanceTimersByTime(1));
        expect(report.mock.calls).toEqual([["unsettled"]]);
        expect(view.result.current.desktopBridgeStatus).toBe("failed");
        expect(configs).toHaveLength(1);
        // Released: a later commit is not associated with the stop's report,
        // while Convex auth recovery can restart the stopped bridge.
        commit(view, false, true);
        expect(report).toHaveBeenCalledTimes(1);
      } finally {
        view.unmount();
      }
    });

    it.each<[string, (view: View) => void]>([
      [
        "the account changes while signed in",
        (view) =>
          commit(view, false, true, { authenticated: true, ownerId: "user-b" }),
      ],
      [
        "the owner signs out",
        (view) => commit(view, false, false, { authenticated: false }),
      ],
      [
        "Retry replaces the bridge",
        (view) => act(() => view.result.current.retryDesktopBridge()),
      ],
    ])("never associates a later result after %s", async (_label, change) => {
      const { view, report } = await stopDuringRecovery({ fakeTimers: true });
      try {
        change(view);
        // Even the original owner's settlement, inside the window.
        commit(view, false, true);
        act(() => jest.advanceTimersByTime(LOCAL_SANDBOX_PRESENCE_GRACE_MS));
        expect(report).not.toHaveBeenCalled();
      } finally {
        view.unmount();
      }
    });

    it("reports nothing at expiry after the consumer unmounted", async () => {
      const { view, report } = await stopDuringRecovery({ fakeTimers: true });
      view.unmount();
      act(() => jest.advanceTimersByTime(LOCAL_SANDBOX_PRESENCE_GRACE_MS));
      expect(report).not.toHaveBeenCalled();
    });

    it("does not carry an observation across a consumer remount", async () => {
      const { view, report } = await stopDuringRecovery();
      view.unmount();
      convexAuth = signedInConvexAuth();
      const replacement = mountConsumer();
      try {
        await waitFor(() => expect(configs).toHaveLength(2));
        expect(report).not.toHaveBeenCalled();
      } finally {
        replacement.unmount();
      }
    });

    it("declines when analytics still identifies the previous owner", async () => {
      const { view, report } = await stopDuringRecovery({
        analyticsOwner: "previous-owner",
      });
      try {
        commit(view, false, true);
        expect(report).not.toHaveBeenCalled();
      } finally {
        view.unmount();
      }
    });

    it.each([true, false])(
      "preserves only the same consent period (withdrawn: %s)",
      async (withdrawn) => {
        const { view, report } = await stopDuringRecovery();
        try {
          const [notifyAnalytics] =
            mockSubscribeAuthenticatedAnalytics.mock.calls.at(-1)!;
          act(() => {
            if (withdrawn) {
              mockPermittedAnalyticsUser.mockReturnValue(null);
              notifyAnalytics();
              mockPermittedAnalyticsUser.mockReturnValue("user-a");
            }
            notifyAnalytics();
          });
          commit(view, false, true);
          expect(report.mock.calls).toEqual(
            withdrawn ? [] : [["authenticated"]],
          );
        } finally {
          view.unmount();
        }
      },
    );

    it("drops a late commit when the host has not run the expiry timer", async () => {
      const { view, report } = await stopDuringRecovery({ fakeTimers: true });
      const clock = jest
        .spyOn(performance, "now")
        .mockReturnValue(performance.now() + LOCAL_SANDBOX_PRESENCE_GRACE_MS);
      try {
        commit(view, false, true);
        expect(report).not.toHaveBeenCalled();
      } finally {
        clock.mockRestore();
        view.unmount();
      }
    });

    it("does not observe a stop after Convex already settled", async () => {
      const view = mountConsumer();
      try {
        await waitFor(() =>
          expect(view.result.current.desktopBridgeStatus).toBe("connected"),
        );
        const report = jest.fn();
        act(() => {
          configs[0].onTerminated?.("unauthenticated");
          configs[0].observeHeartbeatAuthSettlement?.(report);
        });
        expect(view.result.current.desktopBridgeStatus).toBe("failed");
        expect(configs).toHaveLength(1);
        commit(view, true, false);
        commit(view, false, true);
        expect(report).not.toHaveBeenCalled();
      } finally {
        view.unmount();
      }
    });

    it("ignores a duplicate offer and a superseded bridge's offer", async () => {
      const { view, report } = await stopDuringRecovery();
      try {
        const duplicate = jest.fn();
        act(() => configs[0].observeHeartbeatAuthSettlement?.(duplicate));
        commit(view, false, true);
        expect(report.mock.calls).toEqual([["authenticated"]]);
        expect(duplicate).not.toHaveBeenCalled();

        act(() => view.result.current.retryDesktopBridge());
        await waitFor(() => expect(configs).toHaveLength(2));
        commit(view, true, false);
        const superseded = jest.fn();
        act(() => configs[0].observeHeartbeatAuthSettlement?.(superseded));
        commit(view, false, true);
        expect(superseded).not.toHaveBeenCalled();
      } finally {
        view.unmount();
      }
    });
  });

  it("defaults Desktop to the local sandbox when no preference is saved", () => {
    const { result } = renderHook(() => useSandboxPreference(false));

    expect(result.current.sandboxPreference).toBe("desktop");
  });

  it("defaults the web app to the cloud sandbox when no preference is saved", () => {
    mockIsTauriEnvironment.mockReturnValue(false);

    const { result } = renderHook(() => useSandboxPreference(false));

    expect(result.current.sandboxPreference).toBe("e2b");
  });

  // Agent requests send this value as `sandboxPreference`. The server opens an
  // approval session for Full access only when it names a connected machine,
  // so the Desktop app must never send an empty preference for local runs.
  it.each([
    ["no saved preference", null],
    ["the legacy tauri preference", "tauri"],
  ])("defaults Desktop to the local sandbox with %s", (_case, stored) => {
    if (stored) window.localStorage.setItem("sandbox-preference", stored);

    const { result } = renderHook(() => useSandboxPreference(false));

    expect(result.current.sandboxPreference).toBe("desktop");
  });

  it("preserves an explicit saved cloud preference on Desktop", () => {
    window.localStorage.setItem("sandbox-preference", "e2b");

    const { result } = renderHook(() => useSandboxPreference(false));

    expect(result.current.sandboxPreference).toBe("e2b");
  });

  it("persists a remote computer across remounts without falling back to Cloud", () => {
    mockIsTauriEnvironment.mockReturnValue(false);
    const first = renderHook(() => useSandboxPreference(false));
    act(() => first.result.current.setSandboxPreference("remote-kali"));
    first.unmount();
    const second = renderHook(() => useSandboxPreference(false));
    expect(second.result.current.sandboxPreference).toBe("remote-kali");
  });

  it("upgrades an owned legacy session preference and remembers the logical environment", () => {
    mockIsTauriEnvironment.mockReturnValue(false);
    localStorage.setItem("sandbox-preference", "old-session");
    mockResolvedPreferences.set("old-session", "environment:same-computer");
    const first = renderHook(() => useSandboxPreference(true));
    expect(first.result.current.sandboxPreference).toBe(
      "environment:same-computer",
    );
    expect(localStorage.getItem("sandbox-preference")).toBe(
      "environment:same-computer",
    );
    first.unmount();
    const second = renderHook(() => useSandboxPreference(true));
    expect(second.result.current.sandboxPreference).toBe(
      "environment:same-computer",
    );
  });

  it("upgrades a restored task without overwriting the new-task default", () => {
    mockIsTauriEnvironment.mockReturnValue(false);
    localStorage.setItem("sandbox-preference", "environment:default-computer");
    mockResolvedPreferences.set("task-session", "environment:task-computer");
    const { result } = renderHook(() => useSandboxPreference(true));
    act(() =>
      result.current.setSandboxPreference("task-session", { remember: false }),
    );
    expect(result.current.sandboxPreference).toBe("environment:task-computer");
    expect(localStorage.getItem("sandbox-preference")).toBe(
      "environment:default-computer",
    );
    act(() => result.current.resetSandboxPreference());
    expect(result.current.sandboxPreference).toBe(
      "environment:default-computer",
    );
  });

  it("does not let a queued legacy upgrade replace a newer explicit selection", async () => {
    mockIsTauriEnvironment.mockReturnValue(false);
    localStorage.setItem("sandbox-preference", "old-session");
    mockResolvedPreferences.set("old-session", "environment:old-computer");
    const { result } = renderHook(() => useSandboxPreference(true));
    act(() => result.current.setSandboxPreference("environment:new-computer"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.sandboxPreference).toBe("environment:new-computer");
    expect(localStorage.getItem("sandbox-preference")).toBe(
      "environment:new-computer",
    );
  });

  it.each(["desktop", "remote-kali", "e2b"])(
    "restores a task on %s without changing the new-chat default, including after reload",
    (taskPreference) => {
      window.localStorage.setItem("sandbox-preference", "my-default-computer");
      const first = renderHook(() => useSandboxPreference(false));
      act(() =>
        first.result.current.setSandboxPreference(taskPreference, {
          remember: false,
        }),
      );
      expect(first.result.current.sandboxPreference).toBe(taskPreference);
      expect(localStorage.getItem("sandbox-preference")).toBe(
        "my-default-computer",
      );
      act(() => first.result.current.resetSandboxPreference());
      expect(first.result.current.sandboxPreference).toBe(
        "my-default-computer",
      );
      act(() =>
        first.result.current.setSandboxPreference(taskPreference, {
          remember: false,
        }),
      );
      first.unmount();
      const second = renderHook(() => useSandboxPreference(false));
      expect(second.result.current.sandboxPreference).toBe(
        "my-default-computer",
      );
    },
  );

  it("remembers an explicit selection even when it already matches the restored task", () => {
    window.localStorage.setItem("sandbox-preference", "e2b");
    const { result } = renderHook(() => useSandboxPreference(false));
    act(() =>
      result.current.setSandboxPreference("desktop", { remember: false }),
    );
    act(() => result.current.setSandboxPreference("desktop"));
    act(() =>
      result.current.setSandboxPreference("other-task", { remember: false }),
    );
    act(() => result.current.resetSandboxPreference());
    expect(result.current.sandboxPreference).toBe("desktop");
    expect(localStorage.getItem("sandbox-preference")).toBe("desktop");
  });

  it("distinguishes untouched Cloud from an explicit Cloud choice across reloads", () => {
    mockIsTauriEnvironment.mockReturnValue(false);
    const first = renderHook(() => useSandboxPreference(false));
    expect(first.result.current.hasExplicitSandboxPreference).toBe(false);
    act(() => first.result.current.setSandboxPreference("e2b"));
    expect(first.result.current.hasExplicitSandboxPreference).toBe(true);
    first.unmount();
    const second = renderHook(() => useSandboxPreference(false));
    expect(second.result.current.sandboxPreference).toBe("e2b");
    expect(second.result.current.hasExplicitSandboxPreference).toBe(true);
  });

  it("restores legacy Desktop preferences on the web", () => {
    mockIsTauriEnvironment.mockReturnValue(false);
    window.localStorage.setItem("sandbox-preference", "tauri");
    const { result } = renderHook(() => useSandboxPreference(false));
    expect(result.current.sandboxPreference).toBe("desktop");
  });

  it("does not initialize the desktop bridge in a web browser", async () => {
    mockIsTauriEnvironment.mockReturnValue(false);

    const { result } = renderHook(() => useSandboxPreference(true));

    await waitFor(() => {
      expect(result.current.desktopBridgeStatus).toBe("idle");
    });
    expect(DesktopSandboxBridge).not.toHaveBeenCalled();
  });

  it("binds the Desktop default to this installation rather than another online Desktop", async () => {
    (DesktopSandboxBridge as jest.Mock).mockImplementation(() => ({
      start: jest.fn().mockResolvedValue("new-session"),
      stop: jest.fn().mockResolvedValue(undefined),
      getConnectionId: jest.fn().mockReturnValue("new-session"),
      getEnvironmentId: jest.fn().mockReturnValue("this-installation"),
    }));
    const { result, rerender } = renderHook(
      ({ authenticated }) => useSandboxPreference(authenticated),
      { initialProps: { authenticated: true } },
    );
    await waitFor(() =>
      expect(result.current.desktopBridgeStatus).toBe("connected"),
    );
    expect(result.current.sandboxPreference).toBe(
      "desktop-environment:this-installation",
    );
    expect(result.current.desktopEnvironmentId).toBe("this-installation");
    await act(async () => rerender({ authenticated: false }));
  });

  it("ends a run on purpose and waits for it before a sign-out navigates", async () => {
    let finishStop!: () => void;
    const stop = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          finishStop = resolve;
        }),
    );
    (DesktopSandboxBridge as jest.Mock).mockImplementation(() => ({
      start: jest.fn().mockResolvedValue("connection-1"),
      stop,
      getConnectionId: jest.fn().mockReturnValue("connection-1"),
      getEnvironmentId: jest.fn().mockReturnValue("this-installation"),
    }));
    const { result, rerender } = renderHook(
      ({ authenticated }) => useSandboxPreference(authenticated),
      { initialProps: { authenticated: true } },
    );
    try {
      await waitFor(() =>
        expect(result.current.desktopBridgeStatus).toBe("connected"),
      );
      expect(mockSignOutHandlers.size).toBe(1);
      let signOutDone = false;
      const signOut = Promise.all(
        [...mockSignOutHandlers].map((handler) => handler()),
      ).then(() => {
        signOutDone = true;
      });
      // The intentional stop, not a page unload, and sign-out waits for it
      // and its disconnect.
      expect(stop).toHaveBeenCalledTimes(1);
      expect(stop).toHaveBeenCalledWith({ awaitDisconnect: true });
      await Promise.resolve();
      expect(signOutDone).toBe(false);
      finishStop();
      await signOut;
      expect(signOutDone).toBe(true);

      // The navigation's unload finds nothing left to stop.
      mockIsSigningOut.mockReturnValue(true);
      act(() => window.dispatchEvent(new Event("beforeunload")));
      expect(stop).toHaveBeenCalledTimes(1);
    } finally {
      mockIsSigningOut.mockReturnValue(false);
      await act(async () => rerender({ authenticated: false }));
    }
  });

  it("ends a run on purpose when a sign-out unloads before its own stop ran", async () => {
    const stop = jest.fn().mockResolvedValue(undefined);
    (DesktopSandboxBridge as jest.Mock).mockImplementation(() => ({
      start: jest.fn().mockResolvedValue("connection-1"),
      stop,
      getConnectionId: jest.fn().mockReturnValue("connection-1"),
      getEnvironmentId: jest.fn().mockReturnValue("this-installation"),
    }));
    const { result, rerender } = renderHook(
      ({ authenticated }) => useSandboxPreference(authenticated),
      { initialProps: { authenticated: true } },
    );
    try {
      await waitFor(() =>
        expect(result.current.desktopBridgeStatus).toBe("connected"),
      );
      mockIsSigningOut.mockReturnValue(true);
      act(() => window.dispatchEvent(new Event("beforeunload")));
      expect(stop).toHaveBeenCalledTimes(1);
      expect(stop).toHaveBeenCalledWith({ pageUnloading: false });
    } finally {
      mockIsSigningOut.mockReturnValue(false);
      await act(async () => rerender({ authenticated: false }));
    }
  });

  it.each([
    ["just before the last regular report", 59_000, 4],
    ["after the regular reports are exhausted", 61_000, 5],
  ])(
    "retries a transient return-report failure when readiness arrives %s",
    async (_scenario, waitMs, regularReports) => {
      jest.useFakeTimers();
      const originalFetch = globalThis.fetch;
      const fetchMock = jest.fn(
        async () =>
          ({
            ok: true,
            json: async () => ({ pending: true }),
          }) as Response,
      );
      globalThis.fetch = fetchMock as unknown as typeof fetch;
      mockAwaitingStops.set("this-installation", "run-1");
      mockHeartbeatDesktop.mockResolvedValue({ success: false });
      let config!: BridgeConfig;
      (DesktopSandboxBridge as jest.Mock).mockImplementation(
        (value: BridgeConfig) => {
          config = value;
          return {
            start: jest.fn().mockResolvedValue("connection-1"),
            stop: jest.fn().mockResolvedValue(undefined),
            getConnectionId: () => "connection-1",
            getEnvironmentId: () => "this-installation",
          };
        },
      );
      const view = renderHook(
        ({ authenticated }) => useSandboxPreference(authenticated),
        { initialProps: { authenticated: true } },
      );
      try {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(0);
        });
        act(() => config.onConnectionState?.("connected", "this-installation"));
        await act(async () => {
          await jest.advanceTimersByTimeAsync(waitMs);
        });
        expect(fetchMock).toHaveBeenCalledTimes(regularReports);
        fetchMock.mockClear();

        await config.heartbeatDesktop!({ connectionId: "connection-1" });
        await jest.advanceTimersByTimeAsync(1);
        expect(fetchMock).not.toHaveBeenCalled();

        mockHeartbeatDesktop.mockResolvedValue({ success: true });
        await config.heartbeatDesktop!({
          connectionId: "displaced-connection",
        });
        await jest.advanceTimersByTimeAsync(1);
        expect(fetchMock).not.toHaveBeenCalled();

        fetchMock.mockResolvedValueOnce({ ok: false, status: 503 } as Response);
        await config.heartbeatDesktop!({ connectionId: "connection-1" });
        await jest.advanceTimersByTimeAsync(1);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock).toHaveBeenLastCalledWith(
          "/api/agent/local-auto-continue",
          expect.objectContaining({
            body: JSON.stringify({
              action: "return",
              connectionId: "connection-1",
            }),
          }),
        );

        await jest.advanceTimersByTimeAsync(3_000);
        expect(fetchMock).toHaveBeenCalledTimes(2);
        await expect(fetchMock.mock.results[1].value).resolves.toMatchObject({
          ok: true,
        });

        await config.heartbeatDesktop!({ connectionId: "connection-1" });
        await jest.advanceTimersByTimeAsync(61_000);
        expect(fetchMock).toHaveBeenCalledTimes(5);
      } finally {
        view.rerender({ authenticated: false });
        view.unmount();
        mockAwaitingStops.clear();
        mockHeartbeatDesktop.mockReset();
        globalThis.fetch = originalFetch;
        jest.useRealTimers();
      }
    },
  );

  it("reports this computer's return when the server lists a stop waiting for it", async () => {
    const originalFetch = globalThis.fetch;
    const fetchMock = jest.fn(async () => ({ ok: true }) as Response);
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    // The run's stop was recorded after this page had already reconnected.
    mockAwaitingStops.set("this-installation", "run-1");
    let config!: BridgeConfig;
    (DesktopSandboxBridge as jest.Mock).mockImplementation(
      (value: BridgeConfig) => {
        config = value;
        return {
          start: jest.fn().mockResolvedValue("connection-1"),
          stop: jest.fn().mockResolvedValue(undefined),
          getConnectionId: jest.fn().mockReturnValue("connection-1"),
          getEnvironmentId: jest.fn().mockReturnValue("this-installation"),
        };
      },
    );
    const { result, rerender } = renderHook(
      ({ authenticated }) => useSandboxPreference(authenticated),
      { initialProps: { authenticated: true } },
    );
    try {
      await waitFor(() => expect(config).toBeDefined());
      act(() => config.onConnectionState?.("connecting", "this-installation"));
      // Not connected: nothing is reported while the computer is away.
      expect(fetchMock).not.toHaveBeenCalled();
      act(() => config.onConnectionState?.("connected"));
      await waitFor(() =>
        expect(result.current.desktopBridgeStatus).toBe("connected"),
      );
      await waitFor(() =>
        expect(fetchMock).toHaveBeenCalledWith(
          "/api/agent/local-auto-continue",
          expect.objectContaining({
            body: JSON.stringify({
              action: "return",
              connectionId: "connection-1",
            }),
          }),
        ),
      );
    } finally {
      await act(async () => rerender({ authenticated: false }));
      mockAwaitingStops.clear();
      globalThis.fetch = originalFetch;
    }
  });

  it("recognizes a saved native computer before startup completes, including in StrictMode", async () => {
    localStorage.setItem(
      "sandbox-preference",
      "desktop-environment:this-installation",
    );
    let config!: BridgeConfig;
    let finishStart!: (value: string) => void;
    const pending = new Promise<string>((resolve) => {
      finishStart = resolve;
    });
    (DesktopSandboxBridge as jest.Mock).mockImplementation(
      (value: BridgeConfig) => {
        config = value;
        return {
          start: jest.fn().mockReturnValue(pending),
          stop: jest.fn().mockResolvedValue(undefined),
          getConnectionId: jest.fn().mockReturnValue(null),
          getEnvironmentId: jest.fn().mockReturnValue("this-installation"),
        };
      },
    );
    const wrapper = ({ children }: { children: ReactNode }) => (
      <StrictMode>{children}</StrictMode>
    );
    const { result, rerender } = renderHook(
      ({ authenticated }) => useSandboxPreference(authenticated),
      { initialProps: { authenticated: true }, wrapper },
    );
    try {
      await waitFor(() => expect(config).toBeDefined());
      act(() => config.onConnectionState?.("connecting", "this-installation"));
      expect(result.current.desktopEnvironmentId).toBe("this-installation");
      expect(result.current.desktopBridgeActive).toBe(false);
      expect(result.current.desktopBridgeStatus).toBe("connecting");
      expect(result.current.sandboxPreference).toBe(
        "desktop-environment:this-installation",
      );
    } finally {
      await act(async () => rerender({ authenticated: false }));
      act(() => config.onConnectionState?.("connecting", "stale-installation"));
      expect(result.current.desktopEnvironmentId).toBeUndefined();
      await act(async () => {
        finishStart("stale-session");
        await pending;
      });
    }
  });

  it("automatically retries a bridge that fails during startup readiness", async () => {
    const bridgeInstances: Array<{
      start: jest.Mock;
      stop: jest.Mock;
      getConnectionId: jest.Mock;
    }> = [];
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    (DesktopSandboxBridge as jest.Mock).mockImplementation(() => {
      const index = bridgeInstances.length;
      const instance = {
        start: jest
          .fn()
          .mockImplementation(() =>
            index === 0
              ? Promise.reject(new Error("transport closed"))
              : Promise.resolve("connection-2"),
          ),
        stop: jest.fn().mockResolvedValue(undefined),
        getConnectionId: jest.fn().mockReturnValue("connection-2"),
      };
      bridgeInstances.push(instance);
      return instance;
    });

    jest.useFakeTimers();
    try {
      const { result, rerender } = renderHook(
        ({ isAuthenticated }) => useSandboxPreference(isAuthenticated),
        { initialProps: { isAuthenticated: true } },
      );

      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(bridgeInstances).toHaveLength(1);
      expect(result.current.desktopBridgeStatus).toBe("connecting");
      expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledWith(
        "desktop_bridge_recovery_scheduled",
        expect.objectContaining({
          clientSurface: "desktop_bridge",
          reason: "startup_failed",
          attempt: 1,
          delayMs: 1_000,
        }),
      );

      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000);
      });
      expect(bridgeInstances).toHaveLength(2);
      expect(result.current.desktopBridgeStatus).toBe("connected");
      expect(result.current.desktopBridgeActive).toBe(true);

      rerender({ isAuthenticated: false });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(result.current.desktopBridgeStatus).toBe("idle");
    } finally {
      jest.useRealTimers();
      warnSpy.mockRestore();
    }
  });

  it("pauses startup retries while offline and resumes once on network recovery", async () => {
    const online = jest
      .spyOn(navigator, "onLine", "get")
      .mockReturnValue(false);
    (DesktopSandboxBridge as jest.Mock).mockImplementation(() => ({
      start: jest.fn().mockResolvedValue("online-connection"),
      stop: jest.fn().mockResolvedValue(undefined),
      getConnectionId: jest.fn().mockReturnValue("online-connection"),
    }));
    jest.useFakeTimers();
    const { result, rerender } = renderHook(
      ({ authenticated }) => useSandboxPreference(authenticated),
      { initialProps: { authenticated: true } },
    );
    try {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(120_000);
      });
      expect(DesktopSandboxBridge).not.toHaveBeenCalled();
      expect(mockCaptureAuthenticatedEvent).not.toHaveBeenCalled();
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        await jest.advanceTimersByTimeAsync(120_000);
      });
      expect(DesktopSandboxBridge).not.toHaveBeenCalled();
      online.mockReturnValue(true);
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        window.dispatchEvent(new Event("online"));
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(DesktopSandboxBridge).toHaveBeenCalledTimes(1);
      expect(result.current.desktopBridgeStatus).toBe("connected");
    } finally {
      act(() => rerender({ authenticated: false }));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      online.mockRestore();
      jest.useRealTimers();
    }
  });

  it("keeps exhausted retries stopped across remounts and rapid wake events", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    (DesktopSandboxBridge as jest.Mock).mockImplementation(() => ({
      start: jest.fn().mockRejectedValue(new Error("relay unavailable")),
      stop: jest.fn().mockResolvedValue(undefined),
      getConnectionId: jest.fn().mockReturnValue(null),
    }));
    jest.useFakeTimers();
    let view = renderHook(
      ({ authenticated }) => useSandboxPreference(authenticated),
      { initialProps: { authenticated: true } },
    );
    try {
      for (let attempt = 0; attempt < 7; attempt++) {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(
            attempt === 0
              ? 0
              : [1_000, 3_000, 8_000, 16_000, 30_000, 60_000][attempt - 1],
          );
        });
      }
      expect(view.result.current.desktopBridgeStatus).toBe("failed");
      const starts = (DesktopSandboxBridge as jest.Mock).mock.calls.length;
      expect(starts).toBe(7);
      view.unmount();
      view = renderHook(
        ({ authenticated }) => useSandboxPreference(authenticated),
        { initialProps: { authenticated: true } },
      );
      await act(async () => {
        window.dispatchEvent(new Event("focus"));
        window.dispatchEvent(new Event("online"));
        document.dispatchEvent(new Event("visibilitychange"));
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(DesktopSandboxBridge).toHaveBeenCalledTimes(starts);
      expect(view.result.current.desktopBridgeStatus).toBe("failed");
      await act(async () => {
        view.result.current.retryDesktopBridge();
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(DesktopSandboxBridge).toHaveBeenCalledTimes(starts + 1);
    } finally {
      act(() => view.rerender({ authenticated: false }));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      jest.useRealTimers();
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("resumes exhausted recovery automatically without reloading for a stale token Server Action", async () => {
    const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
    const error = jest.spyOn(console, "error").mockImplementation(() => {});
    mockConvexAuth = () => ({ isLoading: true, isAuthenticated: false });
    const clearProviderState = publishStaleTokenAction("token_recovery");
    (DesktopSandboxBridge as jest.Mock).mockImplementation(() => ({
      start: jest.fn().mockRejectedValue(new Error("relay unavailable")),
      stop: jest.fn().mockResolvedValue(undefined),
      getConnectionId: jest.fn().mockReturnValue(null),
    }));
    jest.useFakeTimers();
    const view = renderHook(
      ({ authenticated }) => useSandboxPreference(authenticated, "user-a"),
      { initialProps: { authenticated: true } },
    );
    try {
      for (const delay of [0, 1_000, 3_000, 8_000, 16_000, 30_000, 60_000]) {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(delay);
        });
      }
      expect(view.result.current.desktopBridgeStatus).toBe("failed");
      expect(DesktopSandboxBridge).toHaveBeenCalledTimes(7);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(60_000);
        window.dispatchEvent(new Event("focus"));
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(DesktopSandboxBridge).toHaveBeenCalledTimes(8);
      expect(mockReloadDocument).not.toHaveBeenCalled();
    } finally {
      act(() => view.rerender({ authenticated: false }));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      jest.useRealTimers();
      clearProviderState();
      warn.mockRestore();
      error.mockRestore();
    }
  });

  it("resumes an offline-paused bridge when remounted after the network returned", async () => {
    const online = jest
      .spyOn(navigator, "onLine", "get")
      .mockReturnValue(false);
    (DesktopSandboxBridge as jest.Mock).mockImplementation(() => ({
      start: jest.fn().mockResolvedValue("online-connection"),
      stop: jest.fn().mockResolvedValue(undefined),
      getConnectionId: jest.fn().mockReturnValue("online-connection"),
    }));
    jest.useFakeTimers();
    let view = renderHook(
      ({ authenticated }) => useSandboxPreference(authenticated),
      { initialProps: { authenticated: true } },
    );
    try {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(DesktopSandboxBridge).not.toHaveBeenCalled();
      view.unmount();
      online.mockReturnValue(true);
      view = renderHook(
        ({ authenticated }) => useSandboxPreference(authenticated),
        { initialProps: { authenticated: true } },
      );
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(DesktopSandboxBridge).toHaveBeenCalledTimes(1);
      expect(view.result.current.desktopBridgeStatus).toBe("connected");
    } finally {
      act(() => view.rerender({ authenticated: false }));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      online.mockRestore();
      jest.useRealTimers();
    }
  });

  it.each(["brief", "stable"])(
    "only replenishes flapping retry budgets after stable recovery (%s)",
    async (recovery) => {
      const configs: BridgeConfig[] = [];
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      (DesktopSandboxBridge as jest.Mock).mockImplementation(
        (config: BridgeConfig) => {
          configs.push(config);
          return {
            start: jest.fn().mockResolvedValue("flapping-connection"),
            stop: jest.fn().mockResolvedValue(undefined),
            getConnectionId: jest.fn().mockReturnValue("flapping-connection"),
          };
        },
      );
      jest.useFakeTimers();
      const { result, rerender } = renderHook(
        ({ authenticated }) => useSandboxPreference(authenticated),
        { initialProps: { authenticated: true } },
      );
      try {
        await act(async () => {
          await jest.advanceTimersByTimeAsync(0);
        });
        for (const delay of [1_000, 3_000, 8_000, 16_000, 30_000, 60_000]) {
          act(() => configs.at(-1)?.onConnectionState?.("connected"));
          await act(async () => {
            await jest.advanceTimersByTimeAsync(75_000);
          });
          act(() => configs.at(-1)?.onTerminated?.("transport_disconnected"));
          await act(async () => {
            await jest.advanceTimersByTimeAsync(delay);
          });
        }
        if (recovery === "stable") {
          act(() => configs.at(-1)?.onConnectionState?.("connected"));
          await act(async () => {
            await jest.advanceTimersByTimeAsync(5 * 60_000);
          });
        }
        act(() => configs.at(-1)?.onTerminated?.("transport_disconnected"));
        expect(result.current.desktopBridgeStatus).toBe(
          recovery === "stable" ? "connecting" : "failed",
        );
        await act(async () => {
          await jest.advanceTimersByTimeAsync(1_000);
        });
        expect(DesktopSandboxBridge).toHaveBeenCalledTimes(
          recovery === "stable" ? 8 : 7,
        );
      } finally {
        act(() => rerender({ authenticated: false }));
        await act(async () => {
          await jest.advanceTimersByTimeAsync(0);
        });
        jest.useRealTimers();
        warn.mockRestore();
      }
    },
  );

  it.each([
    ["unauthorized", "manual retry"],
    ["unauthorized", "fresh sign-in"],
    ["native ACL", "manual retry"],
    ["native ACL", "fresh sign-in"],
  ])("stops %s startup retries until %s", async (failure, recovery) => {
    const instances: Array<{ start: jest.Mock; stop: jest.Mock }> = [];
    const unauthorized =
      failure === "native ACL"
        ? new DesktopFileBridgeError(
            "native_ipc_denied",
            "Native file access denied",
          )
        : Object.assign(new Error("Registration rejected"), {
            data: { code: "UNAUTHORIZED" },
          });
    (DesktopSandboxBridge as jest.Mock).mockImplementation(() => {
      const index = instances.length;
      const instance = {
        start: jest
          .fn()
          .mockImplementation(() =>
            index === 0
              ? Promise.reject(unauthorized)
              : Promise.resolve("new-connection"),
          ),
        stop: jest.fn().mockResolvedValue(undefined),
        getConnectionId: jest
          .fn()
          .mockReturnValue(index === 0 ? null : "new-connection"),
      };
      instances.push(instance);
      return instance;
    });
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.useFakeTimers();
    const { result, rerender } = renderHook(
      ({ authenticated }) => useSandboxPreference(authenticated),
      { initialProps: { authenticated: true } },
    );
    try {
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(result.current.desktopBridgeStatus).toBe("failed");
      expect(result.current.desktopBridgeActive).toBe(false);
      expect(instances[0].stop).toHaveBeenCalledTimes(1);
      if (failure === "native ACL") {
        expect(toast.error).toHaveBeenCalledWith(
          "HackerAI Desktop can't access files",
          expect.objectContaining({
            action: expect.objectContaining({ label: "Download update" }),
          }),
        );
        const action = (toast.error as jest.Mock).mock.calls[0][1] as {
          action: { onClick: () => void };
        };
        await act(async () => action.action.onClick());
        expect(mockOpenInBrowser).toHaveBeenCalledWith(
          "https://github.com/hackerai-tech/hackerai/releases/latest",
        );
      }

      await act(async () => {
        await jest.advanceTimersByTimeAsync(120_000);
        window.dispatchEvent(new Event("online"));
        window.dispatchEvent(new Event("focus"));
        document.dispatchEvent(new Event("visibilitychange"));
        await jest.advanceTimersByTimeAsync(120_000);
      });
      expect(instances).toHaveLength(1);
      expect(mockCaptureAuthenticatedEvent).not.toHaveBeenCalledWith(
        "desktop_bridge_recovery_scheduled",
        expect.anything(),
      );
      expect(result.current.desktopBridgeStatus).toBe("failed");

      if (recovery === "manual retry") {
        await act(async () => {
          result.current.retryDesktopBridge();
        });
      } else {
        act(() => rerender({ authenticated: false }));
        await act(async () => {
          await jest.advanceTimersByTimeAsync(0);
        });
        expect(result.current.desktopBridgeStatus).toBe("idle");
        await act(async () => rerender({ authenticated: true }));
      }
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(instances).toHaveLength(2);
      expect(result.current.desktopBridgeStatus).toBe("connected");
      expect(result.current.desktopBridgeActive).toBe(true);
    } finally {
      act(() => rerender({ authenticated: false }));
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      jest.useRealTimers();
      errorSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it.each(["before outage", "during backoff", "during reconnect"])(
    "recovers on the current mount after remounting %s",
    async (timing) => {
      const configs: BridgeConfig[] = [];
      (DesktopSandboxBridge as jest.Mock).mockImplementation(
        (config: BridgeConfig) => {
          configs.push(config);
          let connected = true;
          const terminate = config.onTerminated;
          config.onTerminated = (reason) => {
            connected = false;
            terminate?.(reason);
          };
          return {
            start: jest.fn().mockResolvedValue("connection"),
            stop: jest.fn().mockResolvedValue(undefined),
            getConnectionId: () => (connected ? "connection" : null),
            getEnvironmentId: () => "this-computer",
          };
        },
      );
      const first = renderHook(
        ({ authenticated }) => useSandboxPreference(authenticated),
        { initialProps: { authenticated: true } },
      );
      await waitFor(() =>
        expect(first.result.current.desktopBridgeStatus).toBe("connected"),
      );
      jest.useFakeTimers();
      let second:
        | ReturnType<
            typeof renderHook<
              ReturnType<typeof useSandboxPreference>,
              { authenticated: boolean }
            >
          >
        | undefined;
      try {
        if (timing === "during backoff") {
          act(() => configs[0].onTerminated?.("transport_disconnected"));
        } else if (timing === "during reconnect") {
          act(() => configs[0].onConnectionState?.("connecting"));
        }
        first.unmount();
        second = renderHook(
          ({ authenticated }) => useSandboxPreference(authenticated),
          { initialProps: { authenticated: true } },
        );
        await act(async () => {
          await jest.advanceTimersByTimeAsync(0);
        });
        if (timing !== "before outage") {
          expect(second.result.current.desktopBridgeStatus).toBe("connecting");
          expect(second.result.current.desktopBridgeActive).toBe(false);
          expect(configs).toHaveLength(1);
        }
        if (timing !== "during backoff") {
          act(() => configs[0].onTerminated?.("transport_disconnected"));
        }
        expect(second.result.current.desktopBridgeStatus).toBe("connecting");
        await act(async () => {
          await jest.advanceTimersByTimeAsync(1_000);
        });
        expect(configs).toHaveLength(2);
        expect(second.result.current.desktopBridgeStatus).toBe("connected");
        expect(second.result.current.desktopBridgeActive).toBe(true);
      } finally {
        second?.rerender({ authenticated: false });
        second?.unmount();
        first.unmount();
        jest.useRealTimers();
      }
    },
  );

  it("keeps live reconnect callbacks valid when Retry is clicked", async () => {
    let config!: BridgeConfig;
    (DesktopSandboxBridge as jest.Mock).mockImplementation(
      (value: BridgeConfig) => {
        config = value;
        return {
          start: jest.fn().mockResolvedValue("connection"),
          stop: jest.fn().mockResolvedValue(undefined),
          getConnectionId: () => "connection",
        };
      },
    );
    const mounted = renderHook(
      ({ authenticated }) => useSandboxPreference(authenticated),
      {
        initialProps: { authenticated: true },
      },
    );
    try {
      await waitFor(() =>
        expect(mounted.result.current.desktopBridgeStatus).toBe("connected"),
      );
      act(() => config.onConnectionState?.("connecting"));
      act(() => mounted.result.current.retryDesktopBridge());
      act(() => config.onConnectionState?.("connected"));
      expect(mounted.result.current.desktopBridgeStatus).toBe("connected");
      expect(mounted.result.current.desktopBridgeActive).toBe(true);
      expect(DesktopSandboxBridge).toHaveBeenCalledTimes(1);
    } finally {
      mounted.rerender({ authenticated: false });
      mounted.unmount();
    }
  });

  it("preserves a terminal failure across remounts until an explicit retry", async () => {
    const configs: BridgeConfig[] = [];
    (DesktopSandboxBridge as jest.Mock).mockImplementation(
      (config: BridgeConfig) => {
        configs.push(config);
        return {
          start: jest.fn().mockResolvedValue("connection"),
          stop: jest.fn().mockResolvedValue(undefined),
          getConnectionId: () => "connection",
        };
      },
    );
    const first = renderHook(() => useSandboxPreference(true));
    await waitFor(() =>
      expect(first.result.current.desktopBridgeStatus).toBe("connected"),
    );
    act(() => configs[0].onTerminated?.("session_replaced"));
    first.unmount();
    const second = renderHook(
      ({ authenticated }) => useSandboxPreference(authenticated),
      { initialProps: { authenticated: true } },
    );
    try {
      await waitFor(() =>
        expect(second.result.current.desktopBridgeStatus).toBe("failed"),
      );
      expect(configs).toHaveLength(1);
      act(() => second.result.current.retryDesktopBridge());
      await waitFor(() =>
        expect(second.result.current.desktopBridgeStatus).toBe("connected"),
      );
      expect(configs).toHaveLength(2);
      act(() => window.dispatchEvent(new Event("beforeunload")));
      const unloadStop = (DesktopSandboxBridge as jest.Mock).mock.results[1]
        .value.stop;
      expect(unloadStop).toHaveBeenCalledTimes(1);
      // A reload is a departure the next page may continue, not a quit.
      expect(unloadStop).toHaveBeenCalledWith({ pageUnloading: true });
    } finally {
      second.rerender({ authenticated: false });
      second.unmount();
    }
  });

  it("invalidates on auth loss and automatically recovers a stale connection", async () => {
    let resolveFirstStart: ((connectionId: string) => void) | undefined;
    const firstStart = new Promise<string>((resolve) => {
      resolveFirstStart = resolve;
    });
    const bridgeConfigs: BridgeConfig[] = [];
    const bridgeInstances: Array<{
      start: jest.Mock;
      stop: jest.Mock;
      getConnectionId: jest.Mock;
    }> = [];

    (DesktopSandboxBridge as jest.Mock).mockImplementation(
      (config: BridgeConfig) => {
        const index = bridgeInstances.length;
        const instance = {
          start: jest
            .fn()
            .mockImplementation(() =>
              index === 0
                ? firstStart
                : Promise.resolve(`connection-${index + 1}`),
            ),
          stop: jest.fn().mockResolvedValue(undefined),
          getConnectionId: jest.fn().mockReturnValue(`connection-${index + 1}`),
        };
        bridgeConfigs.push(config);
        bridgeInstances.push(instance);
        return instance;
      },
    );

    const wrapper = ({ children }: { children: ReactNode }) => (
      <StrictMode>{children}</StrictMode>
    );
    const { result, rerender } = renderHook(
      ({ isAuthenticated }) => useSandboxPreference(isAuthenticated),
      { initialProps: { isAuthenticated: true }, wrapper },
    );

    await waitFor(() => {
      expect(result.current.desktopBridgeStatus).toBe("connecting");
      expect(bridgeInstances).toHaveLength(1);
    });

    rerender({ isAuthenticated: false });
    await waitFor(() => {
      expect(result.current.desktopBridgeStatus).toBe("idle");
      expect(result.current.desktopBridgeActive).toBe(false);
    });

    await act(async () => {
      resolveFirstStart?.("connection-1");
      await firstStart;
    });
    await waitFor(() => {
      expect(bridgeInstances[0].stop).toHaveBeenCalledTimes(1);
    });
    expect(result.current.desktopBridgeStatus).toBe("idle");

    rerender({ isAuthenticated: true });
    await waitFor(() => {
      expect(result.current.desktopBridgeStatus).toBe("connected");
      expect(result.current.desktopBridgeActive).toBe(true);
    });

    jest.useFakeTimers();
    try {
      act(() => {
        bridgeConfigs[1].onTerminated?.("connection_inactive");
      });
      expect(result.current.desktopBridgeStatus).toBe("connecting");
      expect(result.current.desktopBridgeActive).toBe(false);

      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000);
      });

      expect(bridgeInstances).toHaveLength(3);
      expect(result.current.desktopBridgeStatus).toBe("connected");
      expect(result.current.desktopBridgeActive).toBe(true);
    } finally {
      jest.useRealTimers();
    }

    rerender({ isAuthenticated: false });
    await waitFor(() => {
      expect(result.current.desktopBridgeStatus).toBe("idle");
      expect(result.current.desktopBridgeActive).toBe(false);
      expect(bridgeInstances[2].stop).toHaveBeenCalledTimes(1);
    });
  });

  it.each(["online", "focus", "visibilitychange"])(
    "resumes exhausted transient recovery on %s without duplicate starts",
    async (resumeEvent) => {
      const bridgeConfigs: BridgeConfig[] = [];
      const bridgeInstances: Array<{
        start: jest.Mock;
        stop: jest.Mock;
        getConnectionId: jest.Mock;
      }> = [];
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

      (DesktopSandboxBridge as jest.Mock).mockImplementation(
        (config: BridgeConfig) => {
          const instance = {
            start: jest
              .fn()
              .mockResolvedValue(`connection-${bridgeInstances.length + 1}`),
            stop: jest.fn().mockResolvedValue(undefined),
            getConnectionId: jest
              .fn()
              .mockReturnValue(`connection-${bridgeInstances.length + 1}`),
          };
          bridgeConfigs.push(config);
          bridgeInstances.push(instance);
          return instance;
        },
      );

      const { result, rerender } = renderHook(
        ({ isAuthenticated }) => useSandboxPreference(isAuthenticated),
        { initialProps: { isAuthenticated: true } },
      );

      await waitFor(() => {
        expect(result.current.desktopBridgeStatus).toBe("connected");
        expect(bridgeInstances).toHaveLength(1);
      });

      jest.useFakeTimers();
      try {
        const delays = [1_000, 3_000, 8_000, 16_000, 30_000, 60_000];
        for (const delay of delays) {
          act(() => {
            bridgeConfigs.at(-1)?.onTerminated?.("connection_inactive");
          });
          expect(result.current.desktopBridgeStatus).toBe("connecting");

          await act(async () => {
            await jest.advanceTimersByTimeAsync(delay);
          });
          expect(result.current.desktopBridgeStatus).toBe("connected");
        }

        expect(bridgeInstances).toHaveLength(7);
        // A socket that drops before the stability window is not a recovery.
        // Its old reset timer must not replenish the finite retry budget.
        act(() => bridgeConfigs.at(-1)?.onConnectionState?.("connected"));
        await act(async () => {
          await jest.advanceTimersByTimeAsync(50_000);
        });
        act(() => bridgeConfigs.at(-1)?.onConnectionState?.("connecting"));
        await act(async () => {
          await jest.advanceTimersByTimeAsync(10_000);
        });
        act(() => {
          bridgeConfigs.at(-1)?.onTerminated?.("connection_inactive");
        });

        expect(result.current.desktopBridgeStatus).toBe("failed");
        expect(result.current.desktopBridgeActive).toBe(false);
        await act(async () => {
          await jest.advanceTimersByTimeAsync(60_000);
        });
        expect(bridgeInstances).toHaveLength(7);
        expect(warnSpy).toHaveBeenCalledWith(
          "[DesktopSandboxBridge] Automatic recovery exhausted",
          { reason: "connection_inactive", attempts: 6 },
        );

        const visibilitySpy = jest
          .spyOn(document, "visibilityState", "get")
          .mockReturnValue("hidden");
        try {
          act(() => {
            document.dispatchEvent(new Event("visibilitychange"));
            window.dispatchEvent(new Event("focus"));
          });
          expect(result.current.desktopBridgeStatus).toBe("failed");
          if (resumeEvent !== "online")
            visibilitySpy.mockReturnValue("visible");
          await act(async () => {
            const target =
              resumeEvent === "visibilitychange" ? document : window;
            target.dispatchEvent(new Event(resumeEvent));
            target.dispatchEvent(new Event(resumeEvent));
            window.dispatchEvent(new Event("online"));
          });
          expect(bridgeInstances).toHaveLength(8);
          expect(result.current.desktopBridgeStatus).toBe("connected");
          expect(result.current.desktopBridgeActive).toBe(true);

          act(() => {
            bridgeConfigs
              .at(-1)
              ?.onTerminated?.(
                resumeEvent === "focus"
                  ? "unauthenticated"
                  : resumeEvent === "online"
                    ? "session_replaced"
                    : "ownership_mismatch",
              );
          });
          await act(async () => {
            window.dispatchEvent(new Event("online"));
            window.dispatchEvent(new Event("focus"));
            document.dispatchEvent(new Event("visibilitychange"));
            await jest.advanceTimersByTimeAsync(60_000);
          });
          expect(bridgeInstances).toHaveLength(8);
          expect(result.current.desktopBridgeStatus).toBe("failed");
        } finally {
          visibilitySpy.mockRestore();
        }
      } finally {
        jest.useRealTimers();
        warnSpy.mockRestore();
      }

      rerender({ isAuthenticated: false });
      await waitFor(() => {
        expect(result.current.desktopBridgeStatus).toBe("idle");
      });
    },
  );

  describe("Convex auth auto-recovery, owner switch, start race, and native wake", () => {
    afterEach(() => {
      mockIsSigningOut.mockReturnValue(false);
      mockConvexAuth = signedInConvexAuth;
      renderHook(() => useSandboxPreference(false)).unmount();
    });

    it("auto-restarts once on Convex auth recovery after unauthenticated termination and never loops on real rejection", async () => {
      let convexAuth: ConvexAuthState = signedInConvexAuth();
      mockConvexAuth = () => convexAuth;
      const configs: BridgeConfig[] = [];
      (DesktopSandboxBridge as jest.Mock).mockImplementation(
        (config: BridgeConfig) => {
          const index = configs.length;
          configs.push(config);
          return {
            start: jest.fn(() =>
              index === 1
                ? Promise.reject(
                    Object.assign(new Error("Backend revoked"), {
                      data: { code: "UNAUTHORIZED" },
                    }),
                  )
                : Promise.resolve(`conn-${index}`),
            ),
            stop: jest.fn().mockResolvedValue(undefined),
            getConnectionId: () => (index === 0 ? "conn-0" : null),
          };
        },
      );
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const view = renderHook(
        ({ authenticated, ownerId }) =>
          useSandboxPreference(authenticated, ownerId),
        { initialProps: { authenticated: true, ownerId: "user-a" } },
      );
      try {
        await waitFor(() =>
          expect(view.result.current.desktopBridgeStatus).toBe("connected"),
        );
        // Enter Convex token recovery, then simulate unauthenticated termination.
        convexAuth = { isLoading: true, isAuthenticated: false };
        view.rerender({ authenticated: true, ownerId: "user-a" });
        act(() => configs[0].onTerminated?.("unauthenticated"));
        expect(view.result.current.desktopBridgeStatus).toBe("failed");

        // Still refreshing: must NOT restart yet.
        convexAuth = {
          isLoading: false,
          isAuthenticated: true,
          isRefreshing: true,
        };
        view.rerender({ authenticated: true, ownerId: "user-a" });
        expect(configs).toHaveLength(1);

        // Convex settles authenticated with !isRefreshing -> auto-restarts once.
        convexAuth = {
          isLoading: false,
          isAuthenticated: true,
          isRefreshing: false,
        };
        view.rerender({ authenticated: true, ownerId: "user-a" });
        await waitFor(() => expect(configs).toHaveLength(2));
        await waitFor(() =>
          expect(view.result.current.desktopBridgeStatus).toBe("failed"),
        );

        // Even if Convex toggles loading -> authenticated again after the real
        // backend rejection, the bounded recovery flag prevents any loop.
        convexAuth = { isLoading: true, isAuthenticated: false };
        view.rerender({ authenticated: true, ownerId: "user-a" });
        convexAuth = { isLoading: false, isAuthenticated: true };
        view.rerender({ authenticated: true, ownerId: "user-a" });
        await act(async () => {});
        expect(configs).toHaveLength(2);
        expect(view.result.current.desktopBridgeStatus).toBe("failed");
      } finally {
        errorSpy.mockRestore();
        await act(async () =>
          view.rerender({ authenticated: false, ownerId: undefined as never }),
        );
        view.unmount();
      }
    });

    it("auto-restarts once after startup UNAUTHORIZED when Convex transitions to authenticated", async () => {
      let convexAuth: ConvexAuthState = {
        isLoading: true,
        isAuthenticated: false,
      };
      mockConvexAuth = () => convexAuth;
      const configs: BridgeConfig[] = [];
      (DesktopSandboxBridge as jest.Mock).mockImplementation(
        (config: BridgeConfig) => {
          const index = configs.length;
          configs.push(config);
          return {
            start: jest.fn(() =>
              index === 0
                ? Promise.reject(
                    Object.assign(new Error("Unauthorized"), {
                      data: { code: "UNAUTHORIZED" },
                    }),
                  )
                : Promise.resolve("conn-recovered"),
            ),
            stop: jest.fn().mockResolvedValue(undefined),
            getConnectionId: () => (index === 0 ? null : "conn-recovered"),
          };
        },
      );
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const view = renderHook(
        ({ authenticated, ownerId }) =>
          useSandboxPreference(authenticated, ownerId),
        { initialProps: { authenticated: true, ownerId: "user-a" } },
      );
      try {
        await waitFor(() =>
          expect(view.result.current.desktopBridgeStatus).toBe("failed"),
        );
        expect(configs).toHaveLength(1);

        convexAuth = { isLoading: false, isAuthenticated: true };
        view.rerender({ authenticated: true, ownerId: "user-a" });
        await waitFor(() =>
          expect(view.result.current.desktopBridgeStatus).toBe("connected"),
        );
        expect(configs).toHaveLength(2);
      } finally {
        errorSpy.mockRestore();
        await act(async () =>
          view.rerender({ authenticated: false, ownerId: undefined as never }),
        );
        view.unmount();
      }
    });

    it("restarts once immediately when startup UNAUTHORIZED lands after Convex already committed authenticated for the same owner, and never loops on a second rejection", async () => {
      let convexAuth: ConvexAuthState = {
        isLoading: true,
        isAuthenticated: false,
      };
      mockConvexAuth = () => convexAuth;
      const configs: BridgeConfig[] = [];
      let rejectFirstStart!: (err: unknown) => void;
      let secondStartShouldFail = false;
      (DesktopSandboxBridge as jest.Mock).mockImplementation(
        (config: BridgeConfig) => {
          const index = configs.length;
          configs.push(config);
          return {
            start: jest.fn(() => {
              if (index === 0) {
                return new Promise<string>((_resolve, reject) => {
                  rejectFirstStart = reject;
                });
              }
              if (secondStartShouldFail) {
                return Promise.reject(
                  Object.assign(new Error("Still rejected"), {
                    data: { code: "UNAUTHORIZED" },
                  }),
                );
              }
              return Promise.resolve(`conn-${index}`);
            }),
            stop: jest.fn().mockResolvedValue(undefined),
            getConnectionId: () =>
              index === 0 || secondStartShouldFail ? null : `conn-${index}`,
          };
        },
      );
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const view = renderHook(
        ({ authenticated, ownerId }) =>
          useSandboxPreference(authenticated, ownerId),
        { initialProps: { authenticated: true, ownerId: "user-a" } },
      );
      try {
        await waitFor(() => expect(configs).toHaveLength(1));

        // Convex commits authenticated BEFORE the in-flight startup UNAUTHORIZED lands.
        convexAuth = {
          isLoading: false,
          isAuthenticated: true,
          isRefreshing: false,
        };
        view.rerender({ authenticated: true, ownerId: "user-a" });

        // First start rejects with UNAUTHORIZED while Convex is already ready:
        // must restart once immediately without waiting for another non-ready transition.
        await act(async () => {
          rejectFirstStart(
            Object.assign(new Error("Stale unauthorized"), {
              data: { code: "UNAUTHORIZED" },
            }),
          );
        });
        await waitFor(() => expect(configs).toHaveLength(2));
        await waitFor(() =>
          expect(view.result.current.desktopBridgeStatus).toBe("connected"),
        );

        // Verify the one-time guard prevents looping if the immediate restart
        // ALSO rejects with UNAUTHORIZED (real backend rejection).
        await act(async () =>
          view.rerender({ authenticated: false, ownerId: undefined as never }),
        );
        configs.length = 0;
        secondStartShouldFail = true;
        convexAuth = { isLoading: true, isAuthenticated: false };
        view.rerender({ authenticated: true, ownerId: "user-a" });
        await waitFor(() => expect(configs).toHaveLength(1));

        convexAuth = {
          isLoading: false,
          isAuthenticated: true,
          isRefreshing: false,
        };
        view.rerender({ authenticated: true, ownerId: "user-a" });
        await act(async () => {
          rejectFirstStart(
            Object.assign(new Error("Stale unauthorized"), {
              data: { code: "UNAUTHORIZED" },
            }),
          );
        });
        await waitFor(() => expect(configs).toHaveLength(2));
        await waitFor(() =>
          expect(view.result.current.desktopBridgeStatus).toBe("failed"),
        );
        await act(async () => {});
        expect(configs).toHaveLength(2);
      } finally {
        errorSpy.mockRestore();
        await act(async () =>
          view.rerender({ authenticated: false, ownerId: undefined as never }),
        );
        view.unmount();
      }
    });

    it("does not overwrite failed or connecting state after bridgeStartPromise resolves", async () => {
      let relayConnected = false;
      (DesktopSandboxBridge as jest.Mock).mockImplementation(
        (config: BridgeConfig) => ({
          start: jest.fn(async () => {
            if (!relayConnected) {
              config.onConnectionState?.("connecting");
            }
            return "conn-1";
          }),
          stop: jest.fn().mockResolvedValue(undefined),
          getConnectionId: () => "conn-1",
          isRelayConnected: () => relayConnected,
        }),
      );
      const view = renderHook(
        ({ authenticated }) => useSandboxPreference(authenticated, "user-a"),
        { initialProps: { authenticated: true } },
      );
      try {
        await act(async () => {});
        // Because bridge.isRelayConnected() is false, resolving bridgeStartPromise
        // must not overwrite "connecting" with a false "connected".
        expect(view.result.current.desktopBridgeStatus).toBe("connecting");
        expect(view.result.current.desktopBridgeActive).toBe(false);
        relayConnected = true;
      } finally {
        await act(async () => view.rerender({ authenticated: false }));
        view.unmount();
      }
    });

    it("stops the old owner's live bridge and starts a fresh bridge when ownerId switches without signing out", async () => {
      type GateConfig = BridgeConfig & {
        heartbeatAuthGate?: (
          signal: AbortSignal,
          previouslyDeferred: boolean,
        ) => boolean | Promise<void>;
      };
      const instances: Array<{
        config: GateConfig;
        stop: jest.Mock;
      }> = [];
      (DesktopSandboxBridge as jest.Mock).mockImplementation(
        (config: GateConfig) => {
          const id = `conn-${instances.length}`;
          const stop = jest.fn().mockResolvedValue(undefined);
          instances.push({ config, stop });
          return {
            start: jest.fn().mockResolvedValue(id),
            stop,
            getConnectionId: () => id,
          };
        },
      );
      const view = renderHook(
        ({ authenticated, ownerId }) =>
          useSandboxPreference(authenticated, ownerId),
        { initialProps: { authenticated: true, ownerId: "user-a" } },
      );
      try {
        await waitFor(() =>
          expect(view.result.current.desktopBridgeStatus).toBe("connected"),
        );
        expect(instances).toHaveLength(1);
        const oldGate = instances[0].config.heartbeatAuthGate!;
        expect(oldGate(new AbortController().signal, false)).toBe(true);

        // Switch directly from user-a to user-b while isAuthenticated stays true.
        view.rerender({ authenticated: true, ownerId: "user-b" });
        await waitFor(() => expect(instances).toHaveLength(2));
        expect(instances[0].stop).toHaveBeenCalledTimes(1);
        // Old owner's heartbeat gate must immediately return false even on
        // previouslyDeferred === false so it cannot send under user-b.
        expect(oldGate(new AbortController().signal, false)).toBe(false);
        await waitFor(() =>
          expect(view.result.current.desktopBridgeStatus).toBe("connected"),
        );
      } finally {
        await act(async () =>
          view.rerender({ authenticated: false, ownerId: undefined as never }),
        );
        view.unmount();
      }
    });

    it("stops an in-flight pending bridge immediately on owner switch before start() resolves, and keeps late-settlement cleanup", async () => {
      const instances: Array<{ stop: jest.Mock }> = [];
      let resolveFirstStart!: (id: string) => void;
      (DesktopSandboxBridge as jest.Mock).mockImplementation(() => {
        const index = instances.length;
        const stop = jest.fn().mockResolvedValue(undefined);
        instances.push({ stop });
        return {
          start: jest.fn(() =>
            index === 0
              ? new Promise<string>((resolve) => {
                  resolveFirstStart = resolve;
                })
              : Promise.resolve(`conn-${index}`),
          ),
          stop,
          getConnectionId: () => `conn-${index}`,
        };
      });
      const view = renderHook(
        ({ authenticated, ownerId }) =>
          useSandboxPreference(authenticated, ownerId),
        { initialProps: { authenticated: true, ownerId: "user-a" } },
      );
      try {
        await waitFor(() => expect(instances).toHaveLength(1));
        expect(instances[0].stop).not.toHaveBeenCalled();

        // Owner changes while user-a's bridge is still awaiting relay readiness.
        view.rerender({ authenticated: true, ownerId: "user-b" });
        await waitFor(() => expect(instances).toHaveLength(2));
        // Pending bridge for user-a must be stopped immediately before start() settles.
        expect(instances[0].stop).toHaveBeenCalledTimes(1);
        await waitFor(() =>
          expect(view.result.current.desktopBridgeStatus).toBe("connected"),
        );

        // If user-a's start() resolves late, late-settlement awaits the same
        // stop cleanly without double-stopping or disturbing user-b's active bridge.
        await act(async () => {
          resolveFirstStart("conn-0");
        });
        expect(instances[0].stop).toHaveBeenCalledTimes(1);
        expect(instances[1].stop).not.toHaveBeenCalled();
        expect(view.result.current.desktopBridgeStatus).toBe("connected");
      } finally {
        await act(async () =>
          view.rerender({ authenticated: false, ownerId: undefined as never }),
        );
        view.unmount();
      }
    });

    it("subscribes to desktop-system-wake, nudges active bridge on wake, and cleans up async unlisten on unmount", async () => {
      const handleSystemWake = jest.fn();
      (DesktopSandboxBridge as jest.Mock).mockImplementation(() => ({
        start: jest.fn().mockResolvedValue("conn-wake"),
        stop: jest.fn().mockResolvedValue(undefined),
        getConnectionId: () => "conn-wake",
        handleSystemWake,
      }));
      const unlisten = jest.fn();
      let resolveListen!: (fn: () => void) => void;
      mockListen.mockImplementationOnce(async (event, handler) => {
        let handlers = mockListenHandlers.get(event);
        if (!handlers) mockListenHandlers.set(event, (handlers = new Set()));
        handlers.add(handler);
        return () => {
          handlers?.delete(handler);
          unlisten();
        };
      });

      const view = renderHook(
        ({ authenticated }) => useSandboxPreference(authenticated, "user-a"),
        { initialProps: { authenticated: true } },
      );
      await waitFor(() =>
        expect(view.result.current.desktopBridgeStatus).toBe("connected"),
      );
      await waitFor(() =>
        expect(mockListen).toHaveBeenCalledWith(
          "desktop-system-wake",
          expect.any(Function),
        ),
      );

      act(() => {
        for (const handler of mockListenHandlers.get("desktop-system-wake") ??
          []) {
          handler();
        }
      });
      expect(handleSystemWake).toHaveBeenCalledTimes(1);

      view.unmount();
      expect(unlisten).toHaveBeenCalledTimes(1);

      // Verify async cleanup when unmounted AFTER listen() starts but BEFORE it resolves.
      const lateUnlisten = jest.fn();
      mockListen.mockImplementationOnce(
        () =>
          new Promise<() => void>((resolve) => {
            resolveListen = resolve;
          }),
      );
      const fastUnmount = renderHook(() =>
        useSandboxPreference(true, "user-a"),
      );
      await waitFor(() => expect(resolveListen).toBeDefined());
      fastUnmount.unmount();
      await act(async () => {
        resolveListen(lateUnlisten);
      });
      expect(lateUnlisten).toHaveBeenCalledTimes(1);
    });

    it("contains rejected desktop-system-wake cleanups and still handles wake after a remount", async () => {
      const handleSystemWake = jest.fn();
      (DesktopSandboxBridge as jest.Mock).mockImplementation(() => ({
        start: jest.fn().mockResolvedValue("conn-wake"),
        stop: jest.fn().mockResolvedValue(undefined),
        getConnectionId: () => "conn-wake",
        handleSystemWake,
      }));
      // Tauri types unlisten as void, but it returns the native command's promise.
      const rejectUnlisten = () =>
        Promise.reject("Command plugin:event|unlisten not allowed by ACL");

      const unlisten = jest.fn(rejectUnlisten);
      mockListen.mockImplementationOnce(async () => unlisten);
      const first = renderHook(() => useSandboxPreference(true, "user-a"));
      await waitFor(() =>
        expect(first.result.current.desktopBridgeStatus).toBe("connected"),
      );
      await waitFor(() => expect(mockListen).toHaveBeenCalledTimes(1));
      await act(async () => {});
      first.unmount();
      expect(unlisten).toHaveBeenCalledTimes(1);

      const lateUnlisten = jest.fn(rejectUnlisten);
      let resolveListen: ((fn: () => void) => void) | undefined;
      mockListen.mockImplementationOnce(
        () =>
          new Promise<() => void>((resolve) => {
            resolveListen = resolve;
          }),
      );
      const late = renderHook(() => useSandboxPreference(true, "user-a"));
      await waitFor(() => expect(resolveListen).toBeDefined());
      late.unmount();
      await act(async () => resolveListen?.(lateUnlisten));
      expect(lateUnlisten).toHaveBeenCalledTimes(1);

      const view = renderHook(
        ({ authenticated }) => useSandboxPreference(authenticated, "user-a"),
        { initialProps: { authenticated: true } },
      );
      try {
        await waitFor(() =>
          expect(mockListenHandlers.get("desktop-system-wake")?.size).toBe(1),
        );
        act(() =>
          mockListenHandlers
            .get("desktop-system-wake")
            ?.forEach((handler) => handler()),
        );
        expect(handleSystemWake).toHaveBeenCalledTimes(1);

        // Unhandled rejections surface after a full event-loop turn.
        await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
        const failure = [
          "desktop_event_cleanup_failed",
          { operation: "system_wake", reason: "acl_denied" },
        ];
        expect(
          mockCaptureAuthenticatedEvent.mock.calls.filter(
            ([event]) => event === "desktop_event_cleanup_failed",
          ),
        ).toEqual([failure, failure]);
      } finally {
        await act(async () => view.rerender({ authenticated: false }));
        view.unmount();
      }
    });

    it("does not fall through into startup_failed recovery when onTerminated fires during bridge.start()", async () => {
      let capturedOnTerminated: ((reason: string) => void) | undefined;
      (DesktopSandboxBridge as jest.Mock).mockImplementation((cfg: any) => {
        capturedOnTerminated = cfg.onTerminated;
        return {
          start: jest.fn().mockImplementation(async () => {
            capturedOnTerminated?.("session_replaced");
            throw { code: 3, message: "client disconnected" };
          }),
          stop: jest.fn().mockResolvedValue(undefined),
          getConnectionId: () => null,
        };
      });

      const view = renderHook(() => useSandboxPreference(true, "user-a"));
      await waitFor(() =>
        expect(view.result.current.desktopBridgeStatus).toBe("failed"),
      );
      expect(DesktopSandboxBridge).toHaveBeenCalledTimes(1);
      expect(
        mockCaptureAuthenticatedEvent.mock.calls.filter(
          ([event]) =>
            event === "desktop_bridge_recovery_scheduled" ||
            event === "desktop_bridge_recovery_exhausted",
        ),
      ).toHaveLength(0);
      view.unmount();
    });

    it("flushes Convex auth auto-recovery after a startup-terminated bridge finishes settling stop()", async () => {
      let resolveStop!: () => void;
      let startCalls = 0;
      (DesktopSandboxBridge as jest.Mock).mockImplementation((cfg: any) => {
        startCalls += 1;
        if (startCalls === 1) {
          return {
            start: jest.fn().mockImplementation(async () => {
              cfg.onTerminated?.("unauthenticated");
              throw { code: 3, message: "client disconnected" };
            }),
            stop: jest.fn().mockImplementation(
              () =>
                new Promise<void>((resolve) => {
                  resolveStop = resolve;
                }),
            ),
            getConnectionId: () => null,
          };
        }
        return {
          start: jest.fn().mockResolvedValue("conn-recovered"),
          stop: jest.fn().mockResolvedValue(undefined),
          getConnectionId: () => "conn-recovered",
        };
      });

      mockConvexAuth = () => ({
        isLoading: true,
        isAuthenticated: false,
        isRefreshing: true,
      });
      const view = renderHook(
        ({ authenticated }) => useSandboxPreference(authenticated, "user-a"),
        { initialProps: { authenticated: true } },
      );

      // First start terminates as unauthenticated and pauses inside bridge.stop().
      await waitFor(() => expect(resolveStop).toBeDefined());
      expect(view.result.current.desktopBridgeStatus).toBe("failed");

      // Auth commits ready BEFORE bridge.stop() resolves (while bridgeStartPromise is still non-null).
      mockConvexAuth = signedInConvexAuth;
      view.rerender({ authenticated: true });
      expect(DesktopSandboxBridge).toHaveBeenCalledTimes(1);

      // Once bridge.stop() resolves and bridgeStartPromise clears, auth recovery flushes automatically.
      await act(async () => {
        resolveStop();
      });
      await waitFor(() =>
        expect(view.result.current.desktopBridgeStatus).toBe("connected"),
      );
      expect(DesktopSandboxBridge).toHaveBeenCalledTimes(2);
      view.unmount();
    });

    it("treats LOCAL_SANDBOX_ACCESS_REVOKED as terminal without scheduling recovery or focus retries", async () => {
      const revokedError = Object.assign(new Error("Access revoked"), {
        data: { code: "LOCAL_SANDBOX_ACCESS_REVOKED" },
      });
      (DesktopSandboxBridge as jest.Mock).mockImplementation(() => ({
        start: jest.fn().mockRejectedValue(revokedError),
        stop: jest.fn().mockResolvedValue(undefined),
        getConnectionId: () => null,
      }));

      const view = renderHook(() => useSandboxPreference(true, "user-a"));
      await waitFor(() =>
        expect(view.result.current.desktopBridgeStatus).toBe("failed"),
      );
      expect(DesktopSandboxBridge).toHaveBeenCalledTimes(1);

      // Refocusing the window must not restart retry loops for revoked access.
      act(() => {
        window.dispatchEvent(new Event("focus"));
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(DesktopSandboxBridge).toHaveBeenCalledTimes(1);
      expect(
        mockCaptureAuthenticatedEvent.mock.calls.filter(
          ([event]) =>
            event === "desktop_bridge_recovery_scheduled" ||
            event === "desktop_bridge_recovery_exhausted",
        ),
      ).toHaveLength(0);
      view.unmount();
    });
  });
});

describe("useSandboxPreference with Sign in again", () => {
  const {
    clearSavedLoginReauth,
    getSavedLoginReauth,
    savedLoginRequestFields,
    startSavedLoginReauth,
  } =
    require("@/app/hooks/useSavedLogins") as typeof import("@/app/hooks/useSavedLogins");

  beforeEach(() => {
    clearSavedLoginReauth();
    localStorage.clear();
  });

  afterEach(() => {
    clearSavedLoginReauth();
    localStorage.clear();
  });

  it.each(["desktop", "local_conn_1"] as const)(
    "keeps Cloud across new-chat mount and reset for Sign in again while preserving remembered %s default",
    (savedDefault) => {
      localStorage.setItem("sandbox-preference", savedDefault);
      const { result, unmount } = renderHook(() => useSandboxPreference(false));
      expect(result.current.sandboxPreference).toBe(savedDefault);

      // Start Sign in again: reset old chat, record target, set non-remembered Cloud.
      act(() => {
        clearSavedLoginReauth();
        result.current.resetSandboxPreference();
        startSavedLoginReauth({
          _id: "saved_logins:1" as never,
          scope: "personal",
          name: "Staging admin",
          account_role: "admin",
          origins: ["https://staging.example.test"],
          status: "logged_out",
          cookie_count: 1,
          storage_origin_count: 0,
          state_bytes: 100,
          created_at: 1,
          updated_at: 1,
        });
        result.current.setSandboxPreference("e2b", { remember: false });
      });
      expect(result.current.sandboxPreference).toBe("e2b");
      expect(localStorage.getItem("sandbox-preference")).toBe(savedDefault);

      // Simulate the new chat page mount calling resetSandboxPreference() (chat.tsx:2199).
      act(() => {
        result.current.resetSandboxPreference();
      });
      expect(result.current.sandboxPreference).toBe("e2b");
      expect(localStorage.getItem("sandbox-preference")).toBe(savedDefault);
      unmount();

      // Simulate a fresh page/provider mount while the unbound Sign in again target is pending.
      const fresh = renderHook(() => useSandboxPreference(false));
      expect(fresh.result.current.sandboxPreference).toBe("e2b");
      act(() => {
        fresh.result.current.resetSandboxPreference();
      });
      expect(fresh.result.current.sandboxPreference).toBe("e2b");
      expect(localStorage.getItem("sandbox-preference")).toBe(savedDefault);

      // First Agent send binds the target to its chat; a later new chat restores the saved default.
      act(() => {
        savedLoginRequestFields("chat-reauth", "agent");
      });
      expect(getSavedLoginReauth()?.chatId).toBe("chat-reauth");
      act(() => {
        fresh.result.current.resetSandboxPreference();
      });
      expect(fresh.result.current.sandboxPreference).toBe(savedDefault);
      expect(localStorage.getItem("sandbox-preference")).toBe(savedDefault);

      // Explicit new chat after clearing also stays on the user's saved default.
      act(() => {
        clearSavedLoginReauth();
        fresh.result.current.resetSandboxPreference();
      });
      expect(fresh.result.current.sandboxPreference).toBe(savedDefault);

      // When Sign in again already received a created chatId from initializeNewChat,
      // Cloud still survives mount/reset until first send or back/forward away.
      act(() => {
        startSavedLoginReauth(
          {
            _id: "saved_logins:2" as never,
            scope: "personal",
            name: "Staging admin",
            account_role: "admin",
            origins: ["https://staging.example.test"],
            status: "logged_out",
            cookie_count: 1,
            storage_origin_count: 0,
            state_bytes: 100,
            created_at: 1,
            updated_at: 1,
          },
          "chat-created",
        );
        fresh.result.current.resetSandboxPreference();
      });
      expect(fresh.result.current.sandboxPreference).toBe("e2b");
      act(() => {
        savedLoginRequestFields("chat-created", "agent");
        fresh.result.current.resetSandboxPreference();
      });
      expect(fresh.result.current.sandboxPreference).toBe(savedDefault);
      fresh.unmount();
    },
  );
});
