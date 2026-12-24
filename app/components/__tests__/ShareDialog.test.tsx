import "@testing-library/jest-dom";
import { describe, it, expect, beforeEach } from "@jest/globals";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { ShareDialog } from "../ShareDialog";

// Create mocks that will be properly hoisted (uses global jest, not @jest/globals)
const mockShareChatFn = jest.fn();
const mockUpdateShareDateFn = jest.fn();
const mockUseQueryFn = jest.fn();
const mockToastSuccess = jest.fn();
const mockToastError = jest.fn();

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

        await waitFor(() => {
          expect(
            screen.getByText(
              "Failed to generate share link. Please try again.",
            ),
          ).toBeInTheDocument();
        });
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

    it("should handle special characters in title", async () => {
      const specialTitle = "Test <>&\"' Title";

      await renderOpenAndSettle({ chatTitle: specialTitle });

      expect(screen.getByText(specialTitle)).toBeInTheDocument();
    });
  });
});
