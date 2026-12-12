import "@testing-library/jest-dom";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ConvexError } from "convex/values";

const mockCapture = jest.fn();
const mockPostHog = {
  __loaded: true,
  capture: mockCapture,
  get_distinct_id: jest.fn(() => "user_a"),
};
jest.mock("posthog-js", () => ({ __esModule: true, default: mockPostHog }));
const mockToastError = jest.fn();
jest.mock("sonner", () => ({
  toast: {
    success: jest.fn(),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({ desktopBridgeActive: false }),
}));
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
jest.mock("@/app/hooks/useTauri", () => ({
  isTauriEnvironment: () => false,
  pickLocalFolder: jest.fn(),
}));

const convexReact =
  require("convex/react") as typeof import("../../../__mocks__/convex-react");
const { resetMockConvexAuth, setMockConvexAuth } = convexReact;
const mockMutation = convexReact.useMutation() as unknown as jest.Mock<
  (args: unknown) => Promise<unknown>
>;
const {
  confirmAuthenticatedAnalyticsUserId,
  loadPostHogClient,
  setAuthenticatedAnalyticsUserId,
} =
  require("@/lib/analytics/client") as typeof import("@/lib/analytics/client");
const {
  beginConvexAuthTokenDecision,
  createConvexAuthTokenDecisionOwner,
  publishConvexAuthProviderState,
} =
  require("@/lib/auth/convex-auth-diagnostics") as typeof import("@/lib/auth/convex-auth-diagnostics");
const {
  isProjectCreateUnauthorizedRejection,
  sanitizeProjectCreateAuthDiagnosticEvent,
} =
  require("@/lib/analytics/project-create-auth-diagnostics") as typeof import("@/lib/analytics/project-create-auth-diagnostics");
const { useCreateProject } =
  require("../useProjects") as typeof import("../useProjects");
const { ProjectCreateDialog } =
  require("@/app/components/ProjectCreateDialog") as typeof import("@/app/components/ProjectCreateDialog");

const EVENT = "project_create_auth_diagnostic";

/** The rejection the Convex browser client builds for the backend guard. */
function unauthorized(
  data: unknown = {
    code: "UNAUTHORIZED",
    message: "Not authenticated",
  },
) {
  const error = new ConvexError(
    "[CONVEX M(projects:createProject)] [Request ID: 0123456789abcdef] Server Error\n  Called by client",
  );
  // The SDK's forwardData assigns the server's errorData after construction.
  (error as { data: unknown }).data = data;
  return error;
}

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<unknown>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function diagnostics() {
  return mockCapture.mock.calls
    .filter(([event]) => event === EVENT)
    .map(([, properties]) => properties as Record<string, unknown>);
}

function setOwner(owner: string | null) {
  act(() => {
    setAuthenticatedAnalyticsUserId(owner);
    if (owner) confirmAuthenticatedAnalyticsUserId(owner);
  });
}

const flush = () => act(async () => {});

describe("useCreateProject auth diagnostic", () => {
  let tokenDecisions: ReturnType<typeof createConvexAuthTokenDecisionOwner>;
  let unpublish: () => void;

  beforeAll(async () => {
    process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
    await loadPostHogClient();
  });

  beforeEach(() => {
    mockCapture.mockReset();
    mockMutation.mockReset();
    mockToastError.mockReset();
    resetMockConvexAuth();
    setOwner("user_a");
    tokenDecisions = createConvexAuthTokenDecisionOwner();
    unpublish = publishConvexAuthProviderState("ready", tokenDecisions);
  });

  afterEach(() => {
    unpublish();
    setAuthenticatedAnalyticsUserId(null);
  });

  it("reports the dialog's exact guard rejection once and keeps its error UI", async () => {
    const error = unauthorized();
    mockMutation.mockRejectedValue(error);
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    try {
      const user = userEvent.setup();
      render(
        <ProjectCreateDialog
          open
          onCreated={jest.fn()}
          onOpenChange={jest.fn()}
        />,
      );
      await user.type(screen.getByLabelText("Project name"), "Private name");
      await user.click(screen.getByRole("button", { name: "Create project" }));

      await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(1));
      expect(mockMutation).toHaveBeenCalledTimes(1);
      expect(mockMutation).toHaveBeenCalledWith({ name: "Private name" });
      // The existing handling is unchanged: one log, the same toast.
      expect(consoleError).toHaveBeenCalledTimes(1);
      expect(consoleError).toHaveBeenCalledWith(
        "Failed to create project:",
        error,
      );
      expect(mockToastError).toHaveBeenCalledWith("Failed to create project", {
        description: error.message,
      });
      expect(diagnostics()).toEqual([
        {
          project_create_auth_diagnostic_version: 1,
          request_convex_auth_state: "authenticated",
          convex_auth_state: "authenticated",
          request_provider_state: "ready",
          provider_state: "ready",
          request_token_mode: "unavailable",
          request_token_outcome: "unavailable",
          request_token_result: "unavailable",
          request_token_age: "unavailable",
          request_token_context: "unavailable",
          token_attempt: "unavailable",
        },
      ]);
      expect(JSON.stringify(mockCapture.mock.calls)).not.toMatch(
        /Private name|Request ID|0123456789abcdef|Not authenticated/,
      );
    } finally {
      consoleError.mockRestore();
    }
  });

  it("returns the same promise and records state committed at dispatch", async () => {
    setMockConvexAuth({ isLoading: true, isAuthenticated: false });
    unpublish();
    unpublish = publishConvexAuthProviderState(
      "token_recovery",
      tokenDecisions,
    );
    const settleToken = beginConvexAuthTokenDecision(
      tokenDecisions,
      "recovery",
      true,
    );
    const request = deferred();
    mockMutation.mockReturnValue(request.promise);
    const { result, rerender } = renderHook(() => useCreateProject());
    const args = { name: "Acme" };

    const returned = result.current(args);
    expect(returned).toBe(request.promise);
    expect(mockMutation.mock.calls[0][0]).toBe(args);

    // Auth settles before the rejection arrives.
    setMockConvexAuth({ isLoading: false, isAuthenticated: true });
    rerender();
    unpublish();
    unpublish = publishConvexAuthProviderState("ready", tokenDecisions);
    settleToken("token");
    beginConvexAuthTokenDecision(tokenDecisions, "ordinary", true);
    const error = unauthorized();
    request.reject(error);
    await expect(returned).rejects.toBe(error);
    await flush();

    expect(diagnostics()).toEqual([
      expect.objectContaining({
        request_convex_auth_state: "loading",
        convex_auth_state: "authenticated",
        request_provider_state: "token_recovery",
        provider_state: "ready",
        request_token_mode: "recovery",
        request_token_outcome: "pending",
        request_token_result: "pending",
        request_token_context: "same",
        token_attempt: "changed",
      }),
    ]);
  });

  it("distinguishes a signed-out Convex client at dispatch", async () => {
    setMockConvexAuth({ isLoading: false, isAuthenticated: false });
    mockMutation.mockRejectedValue(unauthorized());
    const { result } = renderHook(() => useCreateProject());

    await result.current({ name: "Acme" }).catch(() => {});
    await flush();

    expect(diagnostics()).toEqual([
      expect.objectContaining({
        request_convex_auth_state: "unauthenticated",
        convex_auth_state: "unauthenticated",
      }),
    ]);
  });

  it.each<[string, () => unknown]>([
    ["a plain Error with the guard text", () => new Error("Not authenticated")],
    [
      "a plain Error carrying the guard data",
      () =>
        Object.assign(new Error("x"), {
          data: { code: "UNAUTHORIZED", message: "Not authenticated" },
        }),
    ],
    [
      "another ConvexError code",
      () => unauthorized({ code: "PROJECT_LIMIT_REACHED", message: "Limit" }),
    ],
    [
      "extra error data",
      () =>
        unauthorized({
          code: "UNAUTHORIZED",
          message: "Not authenticated",
          detail: "x",
        }),
    ],
    ["string error data", () => new ConvexError("Not authenticated")],
    [
      "a data getter",
      () =>
        Object.defineProperty(new ConvexError("x"), "data", {
          get: () => ({ code: "UNAUTHORIZED", message: "Not authenticated" }),
        }),
    ],
    ["a non-error rejection", () => ({ code: "UNAUTHORIZED" })],
  ])("does not report %s and rejects with it unchanged", async (_, make) => {
    const error = make();
    mockMutation.mockRejectedValue(error);
    const { result } = renderHook(() => useCreateProject());

    await expect(result.current({ name: "Acme" })).rejects.toBe(error);
    await flush();
    expect(diagnostics()).toEqual([]);
  });

  it("does not report a successful create", async () => {
    mockMutation.mockResolvedValue("project_1");
    const { result } = renderHook(() => useCreateProject());

    await expect(result.current({ name: "Acme" })).resolves.toBe("project_1");
    await flush();
    expect(diagnostics()).toEqual([]);
  });

  it.each<[string, string[]]>([
    ["another account", ["user_b"]],
    ["an A→B→A switch", ["user_b", "user_a"]],
    ["withdrawn consent", []],
  ])("drops a rejection after %s since dispatch", async (_, switches) => {
    const request = deferred();
    mockMutation.mockReturnValue(request.promise);
    const { result } = renderHook(() => useCreateProject());

    const returned = result.current({ name: "Acme" });
    if (switches.length === 0) setOwner(null);
    for (const owner of switches) setOwner(owner);
    const error = unauthorized();
    request.reject(error);
    await expect(returned).rejects.toBe(error);
    await flush();

    expect(diagnostics()).toEqual([]);
  });

  it("does not report a dispatch without an analytics owner", async () => {
    setOwner(null);
    mockMutation.mockRejectedValue(unauthorized());
    const { result } = renderHook(() => useCreateProject());

    await result.current({ name: "Acme" }).catch(() => {});
    setOwner("user_a");
    await flush();
    expect(diagnostics()).toEqual([]);
  });

  it("drops a rejection that settles after unmount", async () => {
    const request = deferred();
    mockMutation.mockReturnValue(request.promise);
    const { result, unmount } = renderHook(() => useCreateProject());

    const returned = result.current({ name: "Acme" });
    unmount();
    request.reject(unauthorized());
    await returned.catch(() => {});
    await flush();
    expect(diagnostics()).toEqual([]);
  });

  it("keeps the original rejection when analytics and readers throw", async () => {
    mockCapture.mockImplementation(() => {
      throw new Error("SDK unavailable");
    });
    Object.defineProperty(tokenDecisions, "latest", {
      get: () => {
        throw new Error("PRIVATE_READER");
      },
    });
    const error = unauthorized();
    mockMutation.mockRejectedValue(error);
    const { result } = renderHook(() => useCreateProject());

    await expect(result.current({ name: "Acme" })).rejects.toBe(error);
    await flush();
    // Delivery was attempted and failed without reaching the caller.
    expect(mockCapture).toHaveBeenCalled();
  });

  it("propagates a synchronous throw unchanged", () => {
    const error = new Error("sync");
    mockMutation.mockImplementation(() => {
      throw error;
    });
    const { result } = renderHook(() => useCreateProject());
    expect(() => result.current({ name: "Acme" })).toThrow(error);
  });
});

describe("project create auth diagnostic privacy", () => {
  it("matches only the exact guard data", () => {
    expect(isProjectCreateUnauthorizedRejection(unauthorized())).toBe(true);
    expect(
      isProjectCreateUnauthorizedRejection(
        new Proxy(unauthorized(), {
          getOwnPropertyDescriptor: () => {
            throw new Error("trap");
          },
        }),
      ),
    ).toBe(false);
  });

  it("rebuilds only the committed owner's closed fields in before_send", () => {
    const retained = {
      token: "phc_test",
      distinct_id: "user_a",
      $lib: "web",
      project_create_auth_diagnostic_version: 1,
      request_convex_auth_state: "loading",
      convex_auth_state: "authenticated",
      request_provider_state: "authkit_loading",
      provider_state: "ready",
      request_token_mode: "ordinary",
      request_token_outcome: "pending",
      request_token_result: "pending",
      request_token_age: "lt_1s",
      request_token_context: "same",
      token_attempt: "changed",
      hackerai_frontend_build_commit: "a".repeat(40),
    };
    const enriched = (properties: Record<string, unknown>) => ({
      event: EVENT,
      properties: {
        ...properties,
        $current_url: "https://hackerai.co/c/private",
        $pathname: "/c/private",
        name: "private",
        folderPath: "/Users/private",
        $set: { email: "private" },
      },
    });
    const expected = () => ({ owner: "user_a", token: "phc_test" });

    const sanitized = sanitizeProjectCreateAuthDiagnosticEvent(
      enriched(retained),
      expected,
    );
    expect(sanitized).toEqual({ event: EVENT, properties: retained });
    expect(JSON.stringify(sanitized)).not.toContain("private");
    expect(
      sanitizeProjectCreateAuthDiagnosticEvent(
        enriched({ ...retained, distinct_id: "user_b" }),
        expected,
      ),
    ).toBeNull();
    expect(
      sanitizeProjectCreateAuthDiagnosticEvent(
        enriched({ ...retained, convex_auth_state: "signed_in" }),
        expected,
      ),
    ).toBeNull();
    expect(
      sanitizeProjectCreateAuthDiagnosticEvent(enriched(retained), () => ({
        owner: null,
        token: "phc_test",
      })),
    ).toBeNull();
  });
});
