import "@testing-library/jest-dom";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "@jest/globals";
import {
  act,
  render,
  screen,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import {
  confirmAuthenticatedAnalyticsUserId,
  loadPostHogClient,
  setAuthenticatedAnalyticsUserId,
} from "@/lib/analytics/client";
import { publishConvexAuthProviderState } from "@/lib/auth/convex-auth-diagnostics";
import { ShareDialog } from "../ShareDialog";

// Create mocks that will be properly hoisted (uses global jest, not @jest/globals)
const mockShareChatFn = jest.fn();
const mockUpdateShareDateFn = jest.fn();
const mockUseQueryFn = jest.fn();
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();
const mockCapture = jest.fn();
let mockConvexAuth = { isLoading: false, isAuthenticated: true };

jest.mock("posthog-js", () => ({
  __esModule: true,
  default: {
    __loaded: true,
    capture: (...args: unknown[]) => mockCapture(...args),
  },
}));

// Mock sonner
jest.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => mockToastSuccess(...args),
    error: (...args: unknown[]) => mockToastError(...args),
  },
}));

// Mock MemoizedMarkdown
jest.mock("@/app/components/MemoizedMarkdown", () => ({
  MemoizedMarkdown: ({ content }: { content: string }) => (
    <div data-testid="markdown-content">{content}</div>
  ),
}));

// Mock HackerAISVG
jest.mock("@/components/icons/hackerai-svg", () => ({
  HackerAISVG: () => <div data-testid="hackerai-svg">Logo</div>,
}));

// Mock Convex api
jest.mock("@/convex/_generated/api", () => ({
  api: {
    sharedChats: {
      shareChat: "sharedChats.shareChat",
      updateShareDate: "sharedChats.updateShareDate",
    },
    messages: {
      getPreviewMessages: "messages.getPreviewMessages",
    },
  },
}));

// Mock Convex hooks
jest.mock("convex/react", () => ({
  useMutation: jest.fn((ref: unknown) =>
    ref === "sharedChats.updateShareDate"
      ? mockUpdateShareDateFn
      : mockShareChatFn,
  ),
  useQuery: jest.fn(() => mockUseQueryFn()),
  useConvexAuth: () => mockConvexAuth,
}));

// Mock clipboard
const mockWriteText = jest.fn();
Object.assign(navigator, {
  clipboard: { writeText: mockWriteText },
});

// Mock window.open
const mockWindowOpen = jest.fn();
global.window.open = mockWindowOpen;

describe("ShareDialog", () => {
  const defaultProps = {
    open: false,
    onOpenChange: jest.fn(),
    chatId: "test-chat-id",
    chatTitle: "Test Chat",
  };

  beforeEach(() => {
    mockShareChatFn.mockReset();
    mockUpdateShareDateFn.mockReset();
    mockUseQueryFn.mockReset();
    mockToastSuccess.mockClear();
    mockToastError.mockClear();
    mockWriteText.mockReset();
    mockWindowOpen.mockClear();

    mockShareChatFn.mockImplementation(() =>
      Promise.resolve({
        shareId: "test-share-id",
        shareDate: Date.now(),
      }),
    );
    mockUpdateShareDateFn.mockImplementation(() =>
      Promise.resolve({
        shareDate: Date.now(),
      }),
    );
    mockUseQueryFn.mockReturnValue(undefined);
    mockWriteText.mockResolvedValue(undefined);
  });

  const renderOpenAndSettle = async (
    overrides: Partial<typeof defaultProps> = {},
  ) => {
    render(<ShareDialog {...defaultProps} open={true} {...overrides} />);
    await waitFor(() => {
      expect(mockShareChatFn).toHaveBeenCalledTimes(1);
      expect(
        screen.queryByText("Generating share link..."),
      ).not.toBeInTheDocument();
    });
  };

  describe("Basic Rendering", () => {
    it("should not render when closed", () => {
      render(<ShareDialog {...defaultProps} open={false} />);
      expect(screen.queryByText("Test Chat")).not.toBeInTheDocument();
      expect(mockShareChatFn).not.toHaveBeenCalled();
    });

    it("should render dialog title when open", async () => {
      await renderOpenAndSettle();
      expect(screen.getByText("Test Chat")).toBeInTheDocument();
    });

    it("should render accessibility description", async () => {
      await renderOpenAndSettle();
      expect(
        screen.getByText("Share this conversation via a public link"),
      ).toBeInTheDocument();
    });
  });

  describe("Loading State", () => {
    it("should show loading message initially", async () => {
      let resolveShare!: (value: {
        shareId: string;
        shareDate: number;
      }) => void;
      mockShareChatFn.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveShare = resolve;
          }),
      );
      render(<ShareDialog {...defaultProps} open={true} />);
      expect(screen.getByText("Generating share link...")).toBeInTheDocument();
      resolveShare({ shareId: "test-share-id", shareDate: Date.now() });
      await waitFor(() => {
        expect(
          screen.queryByText("Generating share link..."),
        ).not.toBeInTheDocument();
      });
    });

    it("should update existing share date when existingShareId is provided", async () => {
      render(
        <ShareDialog
          {...defaultProps}
          open={true}
          existingShareId="existing-share-123"
        />,
      );

      await waitFor(() => {
        expect(mockUpdateShareDateFn).toHaveBeenCalledWith({
          chatId: "test-chat-id",
        });
        expect(
          screen.queryByText("Generating share link..."),
        ).not.toBeInTheDocument();
      });
      expect(mockShareChatFn).not.toHaveBeenCalled();
    });
  });

  describe("Error Handling", () => {
    it("should show error message on failure", async () => {
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      mockShareChatFn.mockRejectedValueOnce(new Error("Network error"));

      try {
        render(<ShareDialog {...defaultProps} open={true} />);

        // An alert, so screen readers hear the failure as well.
        expect(await screen.findByRole("alert")).toHaveTextContent(
          "Failed to generate share link. Please try again.",
        );
        expect(mockShareChatFn).toHaveBeenCalledWith({
          chatId: "test-chat-id",
        });
        expect(errorSpy).toHaveBeenCalledWith(
          "Share error:",
          expect.objectContaining({ message: "Network error" }),
        );
      } finally {
        errorSpy.mockRestore();
      }
    });

    it("should show retry button on error", async () => {
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      mockShareChatFn.mockRejectedValueOnce(new Error("Network error"));

      try {
        render(<ShareDialog {...defaultProps} open={true} />);

        await waitFor(() => {
          expect(screen.getByText("Try again")).toBeInTheDocument();
        });
        expect(mockShareChatFn).toHaveBeenCalledWith({
          chatId: "test-chat-id",
        });
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe("Rejection diagnostic", () => {
    const REQUEST_ID = "0123456789abcdef";
    const FAILED = "Failed to generate share link. Please try again.";
    /** What ConvexReactClient.mutation rejects with in production. */
    const serverError = (fn = "sharedChats:shareChat") =>
      new Error(
        `[CONVEX M(${fn})] [Request ID: ${REQUEST_ID}] Server Error\n  Called by client`,
      );
    const deferredShare = () => {
      let reject!: (error: unknown) => void;
      const promise = new Promise((_, fail) => {
        reject = fail;
      });
      mockShareChatFn.mockReturnValueOnce(promise);
      return { reject };
    };
    const rejections = () =>
      mockCapture.mock.calls
        .filter(([event]) => event === "chat_share_rejected")
        .map(([, properties]) => properties);
    const setOwner = (owner: string | null) => {
      setAuthenticatedAnalyticsUserId(owner);
      if (owner) confirmAuthenticatedAnalyticsUserId(owner);
    };

    const originalKey = process.env.NEXT_PUBLIC_POSTHOG_KEY;
    const originalBuild = process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT;
    const restoreEnv = (name: string, value: string | undefined) => {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    };
    let unpublish: () => void;
    let errorSpy: jest.SpyInstance;

    beforeAll(async () => {
      process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
      process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = "a".repeat(40);
      await loadPostHogClient();
    });

    beforeEach(() => {
      mockCapture.mockReset();
      mockConvexAuth = { isLoading: false, isAuthenticated: true };
      setOwner("user_a");
      unpublish = publishConvexAuthProviderState("ready");
      errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => {
      errorSpy.mockRestore();
      unpublish();
      setOwner(null);
      mockConvexAuth = { isLoading: false, isAuthenticated: true };
    });

    afterAll(() => {
      restoreEnv("NEXT_PUBLIC_POSTHOG_KEY", originalKey);
      restoreEnv("NEXT_PUBLIC_HACKERAI_BUILD_COMMIT", originalBuild);
    });

    it("records the automatic share and each manual retry with their own auth states", async () => {
      const share = deferredShare();
      const view = render(<ShareDialog {...defaultProps} open={true} />);

      // Auth starts token recovery while the automatic share is in flight.
      mockConvexAuth = { isLoading: true, isAuthenticated: false };
      unpublish();
      unpublish = publishConvexAuthProviderState("token_recovery");
      view.rerender(<ShareDialog {...defaultProps} open={true} />);
      const error = serverError();
      await act(async () => share.reject(error));

      expect(screen.getByText(FAILED)).toBeInTheDocument();
      expect(errorSpy).toHaveBeenCalledWith("Share error:", error);
      const automatic = {
        chat_share_rejected_version: 1,
        caller: "automatic",
        convex_request_id: REQUEST_ID,
        request_convex_auth_state: "authenticated",
        convex_auth_state: "loading",
        request_provider_state: "ready",
        provider_state: "token_recovery",
        hackerai_frontend_build_commit: "a".repeat(40),
      };
      expect(rejections()).toEqual([automatic]);

      // Retry during recovery, then restore auth while the retry is in flight.
      expect(mockShareChatFn).toHaveBeenCalledTimes(1);
      const retry = deferredShare();
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(mockShareChatFn).toHaveBeenCalledTimes(2);

      mockConvexAuth = { isLoading: false, isAuthenticated: true };
      unpublish();
      unpublish = publishConvexAuthProviderState("ready");
      view.rerender(<ShareDialog {...defaultProps} open={true} />);
      expect(mockShareChatFn).toHaveBeenCalledTimes(2);

      await act(async () => retry.reject(serverError()));
      expect(screen.getByText(FAILED)).toBeInTheDocument();
      expect(mockShareChatFn).toHaveBeenCalledTimes(2);
      expect(rejections()).toEqual([
        automatic,
        {
          ...automatic,
          caller: "manual_retry",
          request_convex_auth_state: "loading",
          request_provider_state: "token_recovery",
          convex_auth_state: "authenticated",
          provider_state: "ready",
        },
      ]);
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
    ])(
      "still shows the failure but records nothing after %s",
      async (_, change) => {
        const share = deferredShare();
        render(<ShareDialog {...defaultProps} open={true} />);
        change();
        await act(async () => share.reject(serverError()));
        expect(screen.getByText(FAILED)).toBeInTheDocument();
        expect(rejections()).toEqual([]);
      },
    );

    it("records nothing after the dialog unmounts", async () => {
      const share = deferredShare();
      const view = render(<ShareDialog {...defaultProps} open={true} />);
      view.unmount();
      await act(async () => share.reject(serverError()));
      expect(rejections()).toEqual([]);
    });

    it("ignores other share failures and a failed refresh of an existing share", async () => {
      mockShareChatFn.mockRejectedValueOnce(new Error("Network error"));
      const view = render(<ShareDialog {...defaultProps} open={true} />);
      expect(await screen.findByText(FAILED)).toBeInTheDocument();
      view.unmount();

      mockUpdateShareDateFn.mockRejectedValue(
        serverError("sharedChats:updateShareDate"),
      );
      render(
        <ShareDialog
          {...defaultProps}
          open={true}
          existingShareId="existing-share-123"
        />,
      );
      expect(await screen.findByText(FAILED)).toBeInTheDocument();
      await act(async () => {
        fireEvent.click(screen.getByText("Try again"));
      });
      expect(mockUpdateShareDateFn).toHaveBeenCalledTimes(2);
      expect(rejections()).toEqual([]);
    });

    it("keeps the retry working when analytics capture throws", async () => {
      mockCapture.mockImplementation(() => {
        throw new Error("analytics failure");
      });
      mockShareChatFn.mockRejectedValueOnce(serverError());
      render(<ShareDialog {...defaultProps} open={true} />);
      expect(await screen.findByText(FAILED)).toBeInTheDocument();
      expect(mockCapture).toHaveBeenCalled();

      await act(async () => {
        fireEvent.click(screen.getByText("Try again"));
      });
      expect(screen.queryByText(FAILED)).not.toBeInTheDocument();
      expect(screen.getByText("Copy link")).toBeInTheDocument();
      expect(mockShareChatFn).toHaveBeenCalledTimes(2);
    });
  });

  describe("Dialog Close", () => {
    it("should call onOpenChange when close button clicked", async () => {
      const mockOnOpenChange = jest.fn();

      await renderOpenAndSettle({ onOpenChange: mockOnOpenChange });

      fireEvent.click(screen.getByLabelText("Close"));

      expect(mockOnOpenChange).toHaveBeenCalledWith(false);
    });
  });

  describe("Edge Cases", () => {
    it("should handle long chat titles", async () => {
      const longTitle = "A".repeat(100);

      await renderOpenAndSettle({ chatTitle: longTitle });

      expect(screen.getByText(longTitle)).toBeInTheDocument();
    });

    it("wraps a long link in the preview of a shared message", async () => {
      const link = `https://example.com/${"a".repeat(200)}`;
      mockUseQueryFn.mockReturnValue([
        { id: "m1", role: "user", parts: [{ type: "text", text: link }] },
      ]);

      await renderOpenAndSettle();

      expect(
        screen.getByText(link).closest(".overflow-hidden")?.firstElementChild,
      ).toHaveClass("break-words");
    });
  });
});
