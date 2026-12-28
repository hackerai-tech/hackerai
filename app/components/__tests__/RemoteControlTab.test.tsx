import "@testing-library/jest-dom";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { ConvexError } from "convex/values";

type MockConnection = {
  connectionId: string;
  name: string;
  osInfo?: {
    platform: string;
    arch: string;
    release: string;
    hostname: string;
  };
  lastSeen: number;
  isDesktop: boolean;
};

let mockConnections: MockConnection[] | undefined;
let mockSandboxPreference = "e2b";
let mockChatMode = "ask";
const mockSetSandboxPreference = jest.fn();
const mockSetChatMode = jest.fn();
const mockSetSelectedModel = jest.fn();
const mockGetToken = jest.fn<() => Promise<{ token: string }>>();
const mockRegenerateToken = jest.fn<() => Promise<{ token: string }>>();
const mockWriteText = jest.fn<(text: string) => Promise<void>>();

jest.mock("@/convex/_generated/api", () => ({
  api: {
    localSandbox: {
      getToken: "getToken",
      regenerateToken: "regenerateToken",
    },
  },
}));

const mockCapture = jest.fn();
jest.mock("posthog-js", () => ({
  __esModule: true,
  default: {
    __loaded: true,
    capture: mockCapture,
    get_distinct_id: () => "user_a",
  },
}));

jest.mock("convex/react", () => ({
  ...jest.requireActual<object>("convex/react"),
  useMutation: jest.fn((mutation: string) =>
    mutation === "getToken" ? mockGetToken : mockRegenerateToken,
  ),
}));

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    localConnections: mockConnections,
    sandboxPreference: mockSandboxPreference,
    setSandboxPreference: mockSetSandboxPreference,
    chatMode: mockChatMode,
    setChatMode: mockSetChatMode,
    subscription: "free",
    chatModeAccessResolved: true,
    selectedModel: "hackerai-pro",
    setSelectedModel: mockSetSelectedModel,
  }),
}));

jest.mock("sonner", () => ({
  toast: {
    success: jest.fn(),
    info: jest.fn(),
    error: jest.fn(),
  },
}));

const { setMockConvexAuth, resetMockConvexAuth } =
  jest.requireMock<typeof import("../../../__mocks__/convex-react")>(
    "convex/react",
  );
const { RemoteControlTab } = jest.requireActual<
  typeof import("../RemoteControlTab")
>("../RemoteControlTab");
const { toast } = jest.requireMock<typeof import("sonner")>("sonner");
const {
  confirmAuthenticatedAnalyticsUserId,
  loadPostHogClient,
  setAuthenticatedAnalyticsUserId,
} = jest.requireActual<typeof import("@/lib/analytics/client")>(
  "@/lib/analytics/client",
);
const { createConvexAuthTokenDecisionOwner, publishConvexAuthProviderState } =
  jest.requireActual<typeof import("@/lib/auth/convex-auth-diagnostics")>(
    "@/lib/auth/convex-auth-diagnostics",
  );
const {
  REMOTE_CONTROL_GET_TOKEN_AUTH_DIAGNOSTIC,
  sanitizeRemoteControlGetTokenAuthDiagnosticEvent,
} = jest.requireActual<
  typeof import("@/lib/analytics/remote-control-get-token-auth-diagnostics")
>("@/lib/analytics/remote-control-get-token-auth-diagnostics");

const remoteConnection: MockConnection = {
  connectionId: "conn-remote-1",
  name: "My Machine",
  osInfo: {
    platform: "darwin",
    arch: "arm64",
    release: "25.0.0",
    hostname: "devbox",
  },
  lastSeen: 123,
  isDesktop: false,
};

const secondRemoteConnection: MockConnection = {
  ...remoteConnection,
  connectionId: "conn-remote-2",
  name: "Second Machine",
  osInfo: {
    ...remoteConnection.osInfo!,
    hostname: "second-devbox",
  },
};

const desktopConnection: MockConnection = {
  connectionId: "conn-desktop-1",
  name: "HackerAI Desktop",
  osInfo: {
    platform: "darwin",
    arch: "arm64",
    release: "25.0.0",
    hostname: "bobbys-mac",
  },
  lastSeen: 123,
  isDesktop: true,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockConnections = [];
  mockSandboxPreference = "e2b";
  mockChatMode = "ask";
  mockGetToken.mockResolvedValue({ token: "test-token" });
  mockRegenerateToken.mockResolvedValue({ token: "regenerated-token" });
  mockWriteText.mockResolvedValue(undefined);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: mockWriteText },
  });
});

describe("RemoteControlTab", () => {
  it("hides setup when a new local connection appears", async () => {
    mockConnections = [remoteConnection];
    const { rerender } = render(<RemoteControlTab />);

    fireEvent.click(
      screen.getByRole("button", { name: "Connect another machine" }),
    );
    expect(
      screen.getByRole("button", { name: "Copy connect command" }),
    ).toBeInTheDocument();

    mockConnections = [remoteConnection, secondRemoteConnection];
    rerender(<RemoteControlTab />);

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Connect another machine" }),
      ).toBeInTheDocument(),
    );
    expect(
      screen.queryByRole("button", { name: "Copy connect command" }),
    ).not.toBeInTheDocument();
  });

  it("treats existing connections as the initial UI baseline", async () => {
    mockConnections = undefined;
    const { rerender } = render(<RemoteControlTab />);

    mockConnections = [remoteConnection];
    rerender(<RemoteControlTab />);

    await waitFor(() => {
      expect(screen.getByText("devbox")).toBeInTheDocument();
    });
    expect(screen.queryByText("Quick Start")).not.toBeInTheDocument();
  });

  it("does not report missing connections before the list has loaded", () => {
    mockConnections = undefined;
    const { rerender } = render(<RemoteControlTab />);

    expect(screen.getByRole("status")).toHaveTextContent(
      "Checking connections...",
    );
    expect(screen.queryByText("No active connections")).not.toBeInTheDocument();
    // Connecting a computer does not have to wait for the list.
    expect(
      screen.getByRole("button", { name: "Copy connect command" }),
    ).toBeEnabled();

    mockConnections = [];
    rerender(<RemoteControlTab />);

    expect(screen.getByText("No active connections")).toBeInTheDocument();
    expect(
      screen.queryByText("Checking connections..."),
    ).not.toBeInTheDocument();
  });

  it("shows a desktop bridge as an active connection", () => {
    mockConnections = [desktopConnection];

    render(<RemoteControlTab />);

    expect(screen.getByText("bobbys-mac")).toBeInTheDocument();
    expect(screen.getByText("Desktop app connected")).toBeInTheDocument();
    expect(screen.queryByText("No active connections")).not.toBeInTheDocument();
  });

  it("requires a click to select the exact runner and enter Agent mode", () => {
    mockConnections = [remoteConnection, secondRemoteConnection];
    render(<RemoteControlTab />);
    expect(mockSetSandboxPreference).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole("button", { name: "Select" })[1]);
    expect(mockSetSandboxPreference).toHaveBeenCalledWith("conn-remote-2", {
      remember: true,
    });
    expect(mockSetSelectedModel).toHaveBeenCalledWith("auto");
    expect(mockSetChatMode).toHaveBeenCalledWith("agent");
  });

  it("allows a selected runner to switch from Ask back to Agent", () => {
    mockConnections = [remoteConnection];
    mockSandboxPreference = remoteConnection.connectionId;
    mockChatMode = "ask";
    render(<RemoteControlTab />);

    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    expect(mockSetChatMode).toHaveBeenCalledWith("agent");
  });

  it("replaces setup with a connect-another action when already connected", () => {
    mockConnections = [remoteConnection];
    render(<RemoteControlTab />);

    expect(screen.queryByText("Quick Start")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Copy connect command" }),
    ).not.toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Connect another machine" }),
    );

    expect(screen.getByText("Connect Another Machine")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Copy connect command" }),
    ).toBeInTheDocument();
  });

  it("generates a token and copies a ready-to-run command in one action", async () => {
    render(<RemoteControlTab />);

    expect(screen.getByText(/--token <token>/)).toBeInTheDocument();
    expect(screen.getByText("Copy command")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "Copy connect command" }),
    );

    await waitFor(() => {
      expect(mockWriteText).toHaveBeenCalledWith(
        expect.stringContaining("--token test-token"),
      );
    });
    expect(mockGetToken).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith(
      "Connect command copied. Paste it into your terminal.",
    );
    expect(
      screen.getByRole("button", { name: "Connect command copied" }),
    ).toHaveTextContent("Copied");
    expect(screen.queryByText(/test-token/)).not.toBeInTheDocument();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("reuses the generated token when the command is copied again", async () => {
    render(<RemoteControlTab />);

    const copyButton = screen.getByRole("button", {
      name: "Copy connect command",
    });
    fireEvent.click(copyButton);
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledTimes(1));

    fireEvent.click(copyButton);
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledTimes(2));

    expect(mockGetToken).toHaveBeenCalledTimes(1);
    expect(mockWriteText).toHaveBeenLastCalledWith(
      expect.stringContaining("--token test-token"),
    );
  });

  it("disables the action while the connect command is being prepared", async () => {
    let resolveToken: ((value: { token: string }) => void) | undefined;
    mockGetToken.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveToken = resolve;
        }),
    );
    render(<RemoteControlTab />);

    const copyButton = screen.getByRole("button", {
      name: "Copy connect command",
    });
    fireEvent.click(copyButton);

    expect(copyButton).toBeDisabled();
    expect(
      screen.getByText("Preparing connect command..."),
    ).toBeInTheDocument();

    resolveToken?.({ token: "test-token" });
    await waitFor(() => expect(copyButton).toBeEnabled());
  });

  it("allows the generated token to be reset", async () => {
    render(<RemoteControlTab />);

    fireEvent.click(
      screen.getByRole("button", { name: "Copy connect command" }),
    );
    const resetButton = await screen.findByRole("button", {
      name: "Reset token",
    });
    fireEvent.click(resetButton);

    await waitFor(() => expect(mockRegenerateToken).toHaveBeenCalledTimes(1));
    expect(toast.success).toHaveBeenLastCalledWith(
      "Access token reset. Existing connections were stopped.",
    );
  });

  it("keeps command copying and token reset mutually exclusive", async () => {
    render(<RemoteControlTab />);

    fireEvent.click(
      screen.getByRole("button", { name: "Copy connect command" }),
    );
    const resetButton = await screen.findByRole("button", {
      name: "Reset token",
    });

    let resolveClipboard: (() => void) | undefined;
    mockWriteText.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveClipboard = resolve;
        }),
    );
    const copyButton = screen.getByRole("button", {
      name: "Connect command copied",
    });
    fireEvent.click(copyButton);

    expect(resetButton).toBeDisabled();
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledTimes(2));
    resolveClipboard?.();
    await waitFor(() => expect(resetButton).toBeEnabled());

    let resolveReset: ((value: { token: string }) => void) | undefined;
    mockRegenerateToken.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReset = resolve;
        }),
    );
    fireEvent.click(resetButton);

    expect(copyButton).toBeDisabled();
    expect(resetButton).toHaveTextContent("Resetting...");
    await waitFor(() => expect(mockRegenerateToken).toHaveBeenCalledTimes(1));
    resolveReset?.({ token: "regenerated-token" });
    await waitFor(() => expect(copyButton).toBeEnabled());
  });

  it("handles a rejected clipboard write without a false success", async () => {
    mockWriteText.mockRejectedValue(
      new DOMException("Document is not focused"),
    );
    render(<RemoteControlTab />);

    fireEvent.click(
      screen.getByRole("button", { name: "Copy connect command" }),
    );

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        "Failed to copy connect command",
      );
    });
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("does not copy a placeholder command when token generation fails", async () => {
    mockGetToken.mockRejectedValue(new Error("Token service unavailable"));
    render(<RemoteControlTab />);

    fireEvent.click(
      screen.getByRole("button", { name: "Copy connect command" }),
    );

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith(
        "Failed to copy connect command",
      );
    });
    expect(mockWriteText).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe("RemoteControlTab while the session is loading", () => {
  const SESSION_LOADING =
    "Your session is still loading. Please try again in a moment.";

  afterEach(() => {
    resetMockConvexAuth();
  });

  it("asks for an explicit retry instead of requesting a token, then copies once ready", async () => {
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    setMockConvexAuth({ isAuthenticated: false, isLoading: true });
    const view = render(<RemoteControlTab />);

    fireEvent.click(
      screen.getByRole("button", { name: "Copy connect command" }),
    );

    // Rejected before any busy state, dispatch, clipboard write or log.
    expect(
      screen.getByRole("button", { name: "Copy connect command" }),
    ).toBeEnabled();
    expect(
      screen.queryByText("Preparing connect command..."),
    ).not.toBeInTheDocument();
    await act(async () => {});
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(SESSION_LOADING);
    expect(mockGetToken).not.toHaveBeenCalled();
    expect(mockWriteText).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(consoleError).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("button", { name: "Reset token" }),
    ).not.toBeInTheDocument();
    consoleError.mockRestore();

    resetMockConvexAuth();
    view.rerender(<RemoteControlTab />);
    expect(mockGetToken).not.toHaveBeenCalled();
    expect(mockWriteText).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("button", { name: "Copy connect command" }),
    );

    await waitFor(() =>
      expect(mockWriteText).toHaveBeenCalledWith(
        expect.stringContaining("--token test-token"),
      ),
    );
    expect(mockGetToken).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledWith(
      "Connect command copied. Paste it into your terminal.",
    );
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("keeps the cached command and token reset available", async () => {
    const view = render(<RemoteControlTab />);
    fireEvent.click(
      screen.getByRole("button", { name: "Copy connect command" }),
    );
    const reset = await screen.findByRole("button", { name: "Reset token" });

    setMockConvexAuth({ isAuthenticated: false, isLoading: true });
    view.rerender(<RemoteControlTab />);
    fireEvent.click(
      screen.getByRole("button", { name: "Connect command copied" }),
    );
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledTimes(2));
    expect(mockWriteText).toHaveBeenLastCalledWith(
      expect.stringContaining("--token test-token"),
    );
    expect(mockGetToken).toHaveBeenCalledTimes(1);

    fireEvent.click(reset);
    await waitFor(() =>
      expect(toast.success).toHaveBeenLastCalledWith(
        "Access token reset. Existing connections were stopped.",
      ),
    );
    expect(mockRegenerateToken).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("still lets a settled signed-out client request a token", async () => {
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    mockGetToken.mockRejectedValue(new Error("Unauthorized"));
    setMockConvexAuth({ isAuthenticated: false, isLoading: false });
    render(<RemoteControlTab />);

    fireEvent.click(
      screen.getByRole("button", { name: "Copy connect command" }),
    );

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Failed to copy connect command",
      ),
    );
    expect(mockGetToken).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalledWith(SESSION_LOADING);
    consoleError.mockRestore();
  });

  describe("with ClipboardItem", () => {
    const originalItem = Object.getOwnPropertyDescriptor(
      globalThis,
      "ClipboardItem",
    );
    const mockWrite = jest.fn<(items: unknown[]) => Promise<void>>();
    class FakeClipboardItem {
      constructor(readonly items: Record<string, Promise<Blob>>) {}
    }

    beforeEach(() => {
      mockWrite.mockReset();
      mockWrite.mockResolvedValue(undefined);
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { write: mockWrite, writeText: mockWriteText },
      });
      Object.defineProperty(globalThis, "ClipboardItem", {
        configurable: true,
        writable: true,
        value: FakeClipboardItem,
      });
    });

    afterEach(() => {
      if (originalItem)
        Object.defineProperty(globalThis, "ClipboardItem", originalItem);
      else delete (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
    });

    it("starts the clipboard write within the click once ready", async () => {
      setMockConvexAuth({ isAuthenticated: false, isLoading: true });
      const view = render(<RemoteControlTab />);
      fireEvent.click(
        screen.getByRole("button", { name: "Copy connect command" }),
      );
      await act(async () => {});
      expect(mockWrite).not.toHaveBeenCalled();
      expect(mockGetToken).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith(SESSION_LOADING);

      resetMockConvexAuth();
      view.rerender(<RemoteControlTab />);
      let resolveToken!: (value: { token: string }) => void;
      mockGetToken.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveToken = resolve;
        }),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Copy connect command" }),
      );

      // Safari requires the write to begin synchronously with the gesture.
      expect(mockWrite).toHaveBeenCalledTimes(1);
      expect(mockGetToken).toHaveBeenCalledTimes(1);
      const [item] = mockWrite.mock.calls[0][0] as FakeClipboardItem[];
      resolveToken({ token: "test-token" });
      const blob = await item.items["text/plain"];
      const text = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.readAsText(blob);
      });
      expect(text).toContain("--token test-token");
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith(
          "Connect command copied. Paste it into your terminal.",
        ),
      );
      expect(mockWriteText).not.toHaveBeenCalled();
    });
  });
});

const DIAGNOSTIC_EVENT = "remote_control_get_token_auth_diagnostic";
const GUARD = "Unauthorized: User not authenticated";

/** The rejection the Convex browser client builds for getToken's guard. */
function unauthorized(
  data: unknown = { code: "UNAUTHORIZED", message: GUARD },
) {
  const error = new ConvexError(
    "[CONVEX M(localSandbox:getToken)] [Request ID: 0123456789abcdef] Server Error\n  Called by client",
  );
  // The SDK's forwardData assigns the server's errorData after construction.
  (error as { data: unknown }).data = data;
  return error;
}

function diagnostics() {
  return mockCapture.mock.calls
    .filter(([event]) => event === DIAGNOSTIC_EVENT)
    .map(([, properties]) => properties as Record<string, unknown>);
}

function setOwner(owner: string | null) {
  act(() => {
    setAuthenticatedAnalyticsUserId(owner);
    if (owner) confirmAuthenticatedAnalyticsUserId(owner);
  });
}

const flush = () => act(async () => {});

const REPORTED = {
  remote_control_get_token_auth_diagnostic_version: 1,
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
};

describe("RemoteControlTab getToken auth diagnostic", () => {
  let unpublish: () => void;
  let consoleError: ReturnType<typeof jest.spyOn>;

  const originalKey = process.env.NEXT_PUBLIC_POSTHOG_KEY;
  const originalBuild = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;

  beforeAll(async () => {
    delete process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
    process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
    await loadPostHogClient();
  });

  beforeEach(() => {
    setOwner("user_a");
    unpublish = publishConvexAuthProviderState(
      "ready",
      createConvexAuthTokenDecisionOwner(),
    );
    consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterAll(() => {
    if (originalKey === undefined) delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
    else process.env.NEXT_PUBLIC_POSTHOG_KEY = originalKey;
    if (originalBuild !== undefined)
      process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = originalBuild;
  });

  afterEach(() => {
    resetMockConvexAuth();
    mockCapture.mockReset();
    consoleError.mockRestore();
    unpublish();
    setAuthenticatedAnalyticsUserId(null);
  });

  const copy = () =>
    fireEvent.click(
      screen.getByRole("button", { name: "Copy connect command" }),
    );
  const copyFailed = () =>
    waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Failed to copy connect command",
      ),
    );

  it("reports an uncached copy's exact guard rejection once and keeps its handling", async () => {
    const error = unauthorized();
    let reject!: (error: unknown) => void;
    mockGetToken.mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    const view = render(<RemoteControlTab />);

    copy();
    // Auth falls back into token recovery while the request is in flight.
    setMockConvexAuth({ isAuthenticated: false, isLoading: true });
    unpublish();
    unpublish = publishConvexAuthProviderState(
      "token_recovery",
      createConvexAuthTokenDecisionOwner(),
    );
    view.rerender(<RemoteControlTab />);
    reject(error);
    await copyFailed();
    await flush();

    // One dispatch per click, no retry, no clipboard write or success.
    expect(mockGetToken).toHaveBeenCalledTimes(1);
    expect(mockGetToken).toHaveBeenCalledWith();
    expect(mockWriteText).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(
      "Failed to prepare connect command:",
      error,
    );
    expect(
      screen.getByRole("button", { name: "Copy connect command" }),
    ).toBeEnabled();
    // Exactly the closed fields; nothing from the error, command or URL.
    expect(diagnostics()).toEqual([
      {
        ...REPORTED,
        convex_auth_state: "loading",
        provider_state: "token_recovery",
      },
    ]);
    expect(JSON.stringify(diagnostics())).not.toMatch(
      /Request ID|0123456789abcdef|localSandbox|getToken|Unauthorized|UNAUTHORIZED|--token|test-token|https?:/,
    );
  });

  it.each<[string, () => unknown]>([
    [
      "the revoked-access rejection",
      () =>
        unauthorized({
          code: "LOCAL_SANDBOX_ACCESS_REVOKED",
          message: "Local sandbox access is unavailable for this account.",
        }),
    ],
    [
      "another guard's message",
      () =>
        unauthorized({ code: "UNAUTHORIZED", message: "Not authenticated" }),
    ],
    [
      "extra error data",
      () => unauthorized({ code: "UNAUTHORIZED", message: GUARD, detail: "x" }),
    ],
    ["a plain Error with the guard text", () => new Error(GUARD)],
    ["string error data", () => new ConvexError(GUARD)],
  ])("does not report %s", async (_, make) => {
    mockGetToken.mockRejectedValue(make());
    render(<RemoteControlTab />);

    copy();
    await copyFailed();
    await flush();
    expect(mockGetToken).toHaveBeenCalledTimes(1);
    expect(diagnostics()).toEqual([]);
  });

  it("does not report a successful or cached copy", async () => {
    render(<RemoteControlTab />);

    copy();
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledTimes(1));
    // The cached token is reused even if a later getToken would be rejected.
    mockGetToken.mockRejectedValue(unauthorized());
    fireEvent.click(
      screen.getByRole("button", { name: "Connect command copied" }),
    );
    await waitFor(() => expect(mockWriteText).toHaveBeenCalledTimes(2));
    await flush();

    expect(mockGetToken).toHaveBeenCalledTimes(1);
    expect(mockWriteText).toHaveBeenLastCalledWith(
      expect.stringContaining("--token test-token"),
    );
    expect(toast.success).toHaveBeenCalledTimes(2);
    expect(diagnostics()).toEqual([]);
  });

  it("does not report a token reset rejected by the same guard", async () => {
    render(<RemoteControlTab />);
    copy();
    const reset = await screen.findByRole("button", { name: "Reset token" });
    mockRegenerateToken.mockRejectedValue(unauthorized());

    fireEvent.click(reset);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Failed to reset access token"),
    );
    await flush();
    expect(mockRegenerateToken).toHaveBeenCalledTimes(1);
    expect(diagnostics()).toEqual([]);
  });

  it("drops a rejection after the analytics owner changes", async () => {
    let reject!: (error: unknown) => void;
    mockGetToken.mockReturnValue(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    render(<RemoteControlTab />);

    copy();
    setOwner("user_b");
    reject(unauthorized());
    await copyFailed();
    await flush();
    expect(diagnostics()).toEqual([]);
  });

  it("attributes the report to the loaded frontend build", async () => {
    process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = "A".repeat(40);
    try {
      mockGetToken.mockRejectedValue(unauthorized());
      render(<RemoteControlTab />);

      copy();
      await copyFailed();
      await flush();
      expect(diagnostics()).toEqual([
        { ...REPORTED, hackerai_frontend_build_commit: "a".repeat(40) },
      ]);
    } finally {
      delete process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
    }
  });

  it("keeps the existing failure handling when analytics throws", async () => {
    mockCapture.mockImplementation(() => {
      throw new Error("SDK unavailable");
    });
    const error = unauthorized();
    mockGetToken.mockRejectedValue(error);
    render(<RemoteControlTab />);

    copy();
    await copyFailed();
    await flush();
    expect(mockCapture).toHaveBeenCalled();
    expect(mockGetToken).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(
      "Failed to prepare connect command:",
      error,
    );
  });
});

describe("RemoteControlTab getToken auth diagnostic privacy", () => {
  it("rebuilds only the committed owner's closed fields in before_send", () => {
    const retained = {
      token: "phc_test",
      distinct_id: "user_a",
      $lib: "web",
      ...REPORTED,
      hackerai_frontend_build_commit: "a".repeat(40),
    };
    const enriched = (properties: Record<string, unknown>) => ({
      event: DIAGNOSTIC_EVENT,
      properties: {
        ...properties,
        $current_url: "https://hackerai.co/c/private",
        $pathname: "/c/private",
        command: "npx @hackerai/local --token private",
        access_token: "private",
        $set: { email: "private" },
      },
    });
    const expected = () => ({ owner: "user_a", token: "phc_test" });

    const sanitized = sanitizeRemoteControlGetTokenAuthDiagnosticEvent(
      enriched(retained),
      expected,
    );
    expect(sanitized).toEqual({
      event: DIAGNOSTIC_EVENT,
      properties: retained,
    });
    expect(JSON.stringify(sanitized)).not.toMatch(/private|--token/);
    expect(
      sanitizeRemoteControlGetTokenAuthDiagnosticEvent(
        enriched({ ...retained, distinct_id: "user_b" }),
        expected,
      ),
    ).toBeNull();
    expect(
      sanitizeRemoteControlGetTokenAuthDiagnosticEvent(
        enriched({
          ...retained,
          remote_control_get_token_auth_diagnostic_version: undefined,
          feedback_create_auth_diagnostic_version: 1,
        }),
        expected,
      ),
    ).toBeNull();
  });

  it("matches only getToken's exact guard data", () => {
    expect(
      REMOTE_CONTROL_GET_TOKEN_AUTH_DIAGNOSTIC.isRejection(unauthorized()),
    ).toBe(true);
    expect(
      REMOTE_CONTROL_GET_TOKEN_AUTH_DIAGNOSTIC.isRejection(
        Object.defineProperty(new ConvexError("x"), "data", {
          get: () => ({ code: "UNAUTHORIZED", message: GUARD }),
        }),
      ),
    ).toBe(false);
  });
});
