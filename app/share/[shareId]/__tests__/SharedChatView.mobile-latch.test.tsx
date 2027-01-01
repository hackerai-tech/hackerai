import "@testing-library/jest-dom";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { FormEvent, ReactNode } from "react";
import {
  confirmAuthenticatedAnalyticsUserId,
  loadPostHogClient,
  setAuthenticatedAnalyticsUserId,
} from "@/lib/analytics/client";
import { publishConvexAuthProviderState } from "@/lib/auth/convex-auth-diagnostics";
import { getDraftContentById } from "@/lib/utils/client-storage";
import { redirectToPricing } from "@/app/hooks/usePricingDialog";
import { SharedChatView } from "../SharedChatView";

const mockClient = {
  query: jest.fn().mockResolvedValue({
    chat: { id: "task", title: "Shared task", share_date: 1 },
    messages: [],
  }),
};

const mockFork = jest.fn();
const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockCapture = jest.fn();
let mockConvexAuth = { isLoading: false, isAuthenticated: true };
let mockInput = "";

jest.mock("posthog-js", () => ({
  __esModule: true,
  default: {
    __loaded: true,
    capture: (...args: unknown[]) => mockCapture(...args),
  },
}));
jest.mock("convex/react", () => ({
  useConvex: () => mockClient,
  useMutation: () => mockFork,
  useConvexAuth: () => mockConvexAuth,
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
}));
let mockIsMobile = true;
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mockIsMobile }));
jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { id: "qa" }, loading: false }),
}));
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => {
    const [chatSidebarOpen, setChatSidebarOpen] =
      require("react").useState(false);
    return { chatSidebarOpen, setChatSidebarOpen };
  },
}));
jest.mock("@/app/contexts/ComposerState", () => ({
  useComposerInput: () => mockInput,
}));
jest.mock("@/app/components/ComputerSidebar", () => ({
  ComputerSidebarBase: () => null,
}));
jest.mock("@/app/components/Header", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("@/app/components/ChatHeader", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("@/app/components/ChatInput", () => ({
  ChatInput: ({
    onSubmit,
    status,
  }: {
    onSubmit: (event: FormEvent) => void;
    status: string;
  }) => (
    <button type="button" data-status={status} onClick={onSubmit}>
      Continue
    </button>
  ),
}));
jest.mock("@/app/components/KeyboardShortcuts", () => ({
  KeyboardShortcuts: ({
    onToggleMobileSidebar,
  }: {
    onToggleMobileSidebar: () => void;
  }) => (
    <button type="button" onClick={onToggleMobileSidebar}>
      Toggle mobile sidebar
    </button>
  ),
}));
jest.mock("../SharedMessages", () => ({
  SharedMessages: () => <p>Shared conversation</p>,
}));
// Keep SheetContent mounted across open->closed transition to simulate the 300ms
// closing slide animation where children must stay rendered until unmount.
jest.mock("@/components/ui/sheet", () => ({
  Sheet: ({ open, children }: { open: boolean; children: ReactNode }) => (
    <div data-testid="sheet" data-state={open ? "open" : "closed"}>
      {children}
    </div>
  ),
  SheetContent: ({ children }: { children: ReactNode }) => (
    <div data-testid="sheet-content">{children}</div>
  ),
  SheetTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}));
jest.mock("@/app/components/Sidebar", () => ({
  __esModule: true,
  default: ({ onClose }: { onClose: () => void }) => (
    <div data-testid="mobile-main-sidebar">
      <button type="button" onClick={onClose}>
        Close sidebar
      </button>
    </div>
  ),
}));

describe("SharedChatView mobile sidebar latch", () => {
  it("defers loading MainSidebar until first open and keeps it mounted during close animation", async () => {
    render(<SharedChatView shareId="12345678-1234-1234-1234-123456789012" />);

    await screen.findByText("Shared conversation");
    expect(screen.queryByTestId("mobile-main-sidebar")).not.toBeInTheDocument();

    fireEvent.click(
      await screen.findByRole("button", { name: "Toggle mobile sidebar" }),
    );
    expect(await screen.findByTestId("mobile-main-sidebar")).toBeVisible();
    expect(screen.getByTestId("sheet")).toHaveAttribute("data-state", "open");

    fireEvent.click(screen.getByRole("button", { name: "Close sidebar" }));
    expect(screen.getByTestId("sheet")).toHaveAttribute("data-state", "closed");
    expect(screen.getByTestId("mobile-main-sidebar")).toBeInTheDocument();
  });
});

describe("SharedChatView upgrade", () => {
  it("opens plans in the chat shell, which owns the pricing dialog", async () => {
    render(<SharedChatView shareId="12345678-1234-1234-1234-123456789012" />);
    await screen.findByText("Shared conversation");

    act(() => redirectToPricing({ surface: "sidebar_upgrade_banner" }));

    expect(mockReplace.mock.calls).toEqual([
      ["/?pricing_surface=sidebar_upgrade_banner#pricing"],
    ]);
  });
});

describe("SharedChatView fork rejection diagnostic", () => {
  const SHARE_ID = "12345678-1234-1234-1234-123456789012";
  const NEW_CHAT_ID = "87654321-4321-4321-4321-210987654321";
  const DRAFT = "PRIVATE_DRAFT_CANARY";
  const REQUEST_ID = "0123456789abcdef";
  /** What ConvexReactClient.mutation rejects with in production. */
  const serverError = (fn = "sharedChats:forkSharedChat") =>
    new Error(
      `[CONVEX M(${fn})] [Request ID: ${REQUEST_ID}] Server Error\n  Called by client`,
    );
  const receipt = {
    chat_share_fork_rejected_version: 1,
    convex_request_id: REQUEST_ID,
    request_convex_auth_state: "authenticated",
    convex_auth_state: "authenticated",
    request_provider_state: "ready",
    provider_state: "ready",
    hackerai_frontend_build_commit: "a".repeat(40),
  };

  const originalKey = process.env.NEXT_PUBLIC_POSTHOG_KEY;
  const originalBuild = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
  const restoreEnv = (name: string, value: string | undefined) => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  let unpublish: () => void;
  let errorSpy: jest.SpyInstance;

  const setAuth = (
    auth: typeof mockConvexAuth,
    provider: Parameters<typeof publishConvexAuthProviderState>[0],
  ) => {
    mockConvexAuth = auth;
    unpublish();
    unpublish = publishConvexAuthProviderState(provider);
  };
  const setOwner = (owner: string | null) => {
    setAuthenticatedAnalyticsUserId(owner);
    if (owner) confirmAuthenticatedAnalyticsUserId(owner);
  };
  const deferFork = () => {
    let reject!: (error: unknown) => void;
    mockFork.mockReturnValueOnce(
      new Promise((_, fail) => {
        reject = fail;
      }),
    );
    return (error: unknown) => act(async () => reject(error));
  };
  const renderTask = async () => {
    mockClient.query.mockResolvedValueOnce({
      chat: { id: "task", title: "Shared task", share_date: 1 },
      messages: [{ id: "message" }],
    });
    const view = render(<SharedChatView shareId={SHARE_ID} />);
    await screen.findByRole("button", { name: "Continue" });
    return view;
  };
  const composer = () => screen.getByRole("button", { name: "Continue" });
  const expectNotForked = () => {
    expect(composer()).toHaveAttribute("data-status", "ready");
    expect(mockPush).not.toHaveBeenCalled();
    expect(getDraftContentById(NEW_CHAT_ID)).toBeNull();
    expect(sessionStorage.getItem("autoSendChatId")).toBeNull();
  };
  const expectForked = () => {
    expect(mockPush.mock.calls).toEqual([[`/c/${NEW_CHAT_ID}`]]);
    expect(getDraftContentById(NEW_CHAT_ID)).toBe(DRAFT);
    expect(sessionStorage.getItem("autoSendChatId")).toBe(NEW_CHAT_ID);
  };

  beforeAll(async () => {
    process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
    process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = "a".repeat(40);
    await loadPostHogClient();
  });

  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    mockFork.mockReset();
    mockPush.mockReset();
    mockCapture.mockReset();
    mockInput = DRAFT;
    mockConvexAuth = { isLoading: false, isAuthenticated: true };
    setOwner("user_a");
    unpublish = publishConvexAuthProviderState("ready");
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    errorSpy.mockRestore();
    unpublish();
    setOwner(null);
    mockInput = "";
  });

  afterAll(() => {
    restoreEnv("NEXT_PUBLIC_POSTHOG_KEY", originalKey);
    restoreEnv("NEXT_PUBLIC_HACKERAI_BUILD_COMMIT", originalBuild);
  });

  it("records one receipt across an auth change, then retries into the new chat", async () => {
    const reject = deferFork();
    const view = await renderTask();

    fireEvent.click(composer());
    // Dispatched within the submit itself, and only once while pending.
    expect(mockFork.mock.calls).toEqual([[{ shareId: SHARE_ID }]]);
    expect(composer()).toHaveAttribute("data-status", "submitted");
    fireEvent.click(composer());

    setAuth({ isLoading: true, isAuthenticated: false }, "token_recovery");
    view.rerender(<SharedChatView shareId={SHARE_ID} />);
    const error = serverError();
    await reject(error);

    expect(mockFork).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledWith("Failed to fork shared chat:", error);
    expectNotForked();
    expect(mockCapture.mock.calls).toEqual([
      [
        "chat_share_fork_rejected",
        {
          ...receipt,
          convex_auth_state: "loading",
          provider_state: "token_recovery",
        },
        { uuid: expect.any(String) },
      ],
    ]);

    mockFork.mockResolvedValueOnce(NEW_CHAT_ID);
    await act(async () => {
      fireEvent.click(composer());
    });
    expect(mockFork).toHaveBeenCalledTimes(2);
    expectForked();
    expect(mockCapture).toHaveBeenCalledTimes(1);
  });

  it("records each rejected attempt separately", async () => {
    await renderTask();
    for (let attempt = 0; attempt < 2; attempt++) {
      const reject = deferFork();
      fireEvent.click(composer());
      await reject(serverError());
    }
    expect(mockFork).toHaveBeenCalledTimes(2);
    expect(mockCapture.mock.calls.map(([, fields]) => fields)).toEqual([
      receipt,
      receipt,
    ]);
    // Event deduplication must not merge two attempts.
    const [first, second] = mockCapture.mock.calls.map(([, , o]) => o.uuid);
    expect(first).not.toBe(second);
    expectNotForked();
  });

  it("opens the new chat and records nothing on success", async () => {
    mockFork.mockResolvedValueOnce(NEW_CHAT_ID);
    await renderTask();
    await act(async () => {
      fireEvent.click(composer());
    });
    expect(mockFork).toHaveBeenCalledTimes(1);
    expectForked();
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it.each([
    ["a lost connection", new Error("Connection lost while action in flight")],
    ["another function", serverError("sharedChats:shareChat")],
  ])("recovers without a receipt after %s", async (_, error) => {
    const reject = deferFork();
    await renderTask();
    fireEvent.click(composer());
    await reject(error);
    expectNotForked();
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    [
      "an A→B→A account switch",
      () => {
        setOwner("user_b");
        setOwner("user_a");
      },
    ],
    ["withdrawn consent", () => setOwner(null)],
  ])("recovers without a receipt after %s", async (_, change) => {
    const reject = deferFork();
    await renderTask();
    fireEvent.click(composer());
    change();
    await reject(serverError());
    expectNotForked();
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it("keeps the retry working when analytics capture throws", async () => {
    mockCapture.mockImplementation(() => {
      throw new Error("analytics failure");
    });
    const reject = deferFork();
    await renderTask();
    fireEvent.click(composer());
    await reject(serverError());
    expect(mockCapture).toHaveBeenCalled();
    expectNotForked();

    mockFork.mockResolvedValueOnce(NEW_CHAT_ID);
    await act(async () => {
      fireEvent.click(composer());
    });
    expect(mockFork).toHaveBeenCalledTimes(2);
    expectForked();
  });
});

describe("SharedChatView main landmark", () => {
  const SHARE_ID = "12345678-1234-1234-1234-123456789012";

  it.each([
    ["an invalid link", "not-a-share-id", undefined, "Invalid share link"],
    ["a missing task", SHARE_ID, null, "Task not found"],
    [
      "a shared task",
      SHARE_ID,
      {
        chat: { id: "task", title: "Shared task", share_date: 1 },
        messages: [],
      },
      "Shared conversation",
    ],
  ])("wraps %s in one main landmark", async (_, shareId, result, text) => {
    // An invalid link never queries, so queue a result only when one is read.
    if (result !== undefined) mockClient.query.mockResolvedValueOnce(result);
    render(<SharedChatView shareId={shareId} />);
    const content = await screen.findByText(text);
    expect(screen.getByRole("main")).toContainElement(content);
  });

  it("keeps the desktop task sidebar outside the main landmark", async () => {
    mockIsMobile = false;
    try {
      render(<SharedChatView shareId={SHARE_ID} />);
      const conversation = await screen.findByText("Shared conversation");
      const main = screen.getByRole("main");
      expect(main).toContainElement(conversation);
      expect(main).not.toContainElement(
        await screen.findByTestId("mobile-main-sidebar"),
      );
    } finally {
      mockIsMobile = true;
    }
  });

  it("wraps the loading state in one main landmark", () => {
    mockClient.query.mockReturnValueOnce(new Promise(() => {}));
    render(<SharedChatView shareId={SHARE_ID} />);
    expect(screen.getByRole("main")).toContainElement(
      screen.getByText("Loading shared task..."),
    );
  });
});
