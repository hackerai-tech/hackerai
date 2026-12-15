import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { act, renderHook } from "@testing-library/react";

const mockCapture = jest.fn();
const mockPostHog = { __loaded: true, capture: mockCapture };
jest.mock("posthog-js", () => ({ __esModule: true, default: mockPostHog }));

const {
  confirmAuthenticatedAnalyticsUserId,
  loadPostHogClient,
  setAuthenticatedAnalyticsUserId,
} =
  require("@/lib/analytics/client") as typeof import("@/lib/analytics/client");
const { publishConvexAuthProviderState } =
  require("@/lib/auth/convex-auth-diagnostics") as typeof import("@/lib/auth/convex-auth-diagnostics");
const { useChatPersistenceCheck } =
  require("../useChatPersistenceCheck") as typeof import("../useChatPersistenceCheck");

const EVENT = "chat_persistence_check_rejected";
const ID = "0123456789abcdef";
const serverError = (fn = "messages:isUserMessagePersisted") =>
  new Error(
    `[CONVEX Q(${fn})] [Request ID: ${ID}] Server Error\n  Called by client`,
  );

function deferred() {
  let reject!: (error: unknown) => void;
  const promise = new Promise<boolean>((_, fail) => {
    reject = fail;
  });
  return { promise, reject };
}

const diagnostics = () =>
  mockCapture.mock.calls
    .filter(([event]) => event === EVENT)
    .map(([, properties]) => properties);

function setOwner(owner: string | null) {
  act(() => {
    setAuthenticatedAnalyticsUserId(owner);
    if (owner) confirmAuthenticatedAnalyticsUserId(owner);
  });
}

const flush = () => act(async () => {});

function renderCheck() {
  let auth = { isLoading: false, isAuthenticated: true };
  const view = renderHook(() => useChatPersistenceCheck(auth));
  return {
    ...view,
    setAuth(next: typeof auth) {
      auth = next;
      view.rerender();
    },
  };
}

describe("useChatPersistenceCheck", () => {
  let unpublish: () => void;

  beforeAll(async () => {
    process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
    await loadPostHogClient();
  });

  beforeEach(() => {
    mockCapture.mockReset();
    setOwner("user_a");
    unpublish = publishConvexAuthProviderState("ready");
  });

  afterEach(() => {
    unpublish();
    setAuthenticatedAnalyticsUserId(null);
    delete process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
  });

  it("reports a rejected check with the state at dispatch and at rejection", async () => {
    const request = deferred();
    const query = jest.fn(() => request.promise);
    const { result, setAuth } = renderCheck();

    const returned = result.current("retry", query);
    expect(returned).toBe(request.promise);

    // Auth starts token recovery while the check is in flight.
    setAuth({ isLoading: true, isAuthenticated: false });
    unpublish();
    unpublish = publishConvexAuthProviderState("token_recovery");
    const error = serverError();
    request.reject(error);
    await expect(returned).rejects.toBe(error);
    await flush();

    expect(query).toHaveBeenCalledTimes(1);
    expect(diagnostics()).toEqual([
      {
        chat_persistence_check_rejected_version: 1,
        caller: "retry",
        convex_request_id: ID,
        request_convex_auth_state: "authenticated",
        convex_auth_state: "loading",
        request_provider_state: "ready",
        provider_state: "token_recovery",
      },
    ]);
  });

  it("rethrows a synchronous cached failure unchanged and reports it", async () => {
    process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = "a".repeat(40);
    const error = serverError();
    const { result } = renderCheck();

    expect(() =>
      result.current("failed_admission", () => {
        throw error;
      }),
    ).toThrow(error);
    await flush();

    expect(diagnostics()).toEqual([
      expect.objectContaining({
        caller: "failed_admission",
        convex_request_id: ID,
        hackerai_frontend_build_commit: "a".repeat(40),
      }),
    ]);
  });

  it("does not report a result or another function's failure", async () => {
    const { result } = renderCheck();
    await expect(
      result.current("retry", () => Promise.resolve(false)),
    ).resolves.toBe(false);
    const other = serverError("messages:getMessagesByChatId");
    await expect(
      result.current("retry", () => Promise.reject(other)),
    ).rejects.toBe(other);
    await flush();
    expect(diagnostics()).toEqual([]);
  });

  it.each<[string, () => void]>([
    ["another account", () => setOwner("user_b")],
    [
      "an A→B→A switch",
      () => {
        setOwner("user_b");
        setOwner("user_a");
      },
    ],
    ["withdrawn consent", () => setOwner(null)],
  ])("drops a rejection after %s since dispatch", async (_, change) => {
    const request = deferred();
    const { result } = renderCheck();
    const returned = result.current("retry", () => request.promise);
    change();
    request.reject(serverError());
    await expect(returned).rejects.toThrow("Server Error");
    await flush();
    expect(diagnostics()).toEqual([]);
  });

  it("drops a check dispatched without consent or settled after unmount", async () => {
    setOwner(null);
    const { result, unmount } = renderCheck();
    await expect(
      result.current("retry", () => Promise.reject(serverError())),
    ).rejects.toThrow();
    setOwner("user_a");

    const request = deferred();
    const returned = result.current("retry", () => request.promise);
    unmount();
    request.reject(serverError());
    await expect(returned).rejects.toThrow();
    await flush();
    expect(diagnostics()).toEqual([]);
  });
});
