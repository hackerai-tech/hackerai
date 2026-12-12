import "@testing-library/jest-dom";
import { useState } from "react";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { toast } from "sonner";
import { captureMessageFeedback } from "@/lib/analytics/client";
import type { ChatMessage } from "@/types";
import { FeedbackInput } from "@/app/components/FeedbackInput";
import { useFeedback } from "../useFeedback";

const mockCreateFeedback = jest.fn();
let mockConvexAuth = { isLoading: false, isAuthenticated: true };

jest.mock("convex/react", () => ({
  useMutation: () => mockCreateFeedback,
  useConvexAuth: () => mockConvexAuth,
}));

jest.mock("@/convex/_generated/api", () => ({
  api: { feedback: { createFeedback: "createFeedback" } },
}));

jest.mock("@/lib/analytics/client", () => ({
  captureMessageFeedback: jest.fn(),
}));

jest.mock("sonner", () => ({
  toast: {
    success: jest.fn(),
    error: jest.fn(),
  },
}));

describe("useFeedback", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockCreateFeedback.mockReset();
    mockCreateFeedback.mockResolvedValue("feedback-1");
    mockConvexAuth = { isLoading: false, isAuthenticated: true };
  });

  it("keeps handleFeedback identity stable across streaming messages and reads the latest messages", async () => {
    let latestMessages: ChatMessage[] = [
      {
        id: "assistant-1",
        role: "assistant",
        parts: [{ type: "text", text: "First chunk" }],
      } as ChatMessage,
    ];
    const setMessages = jest.fn(
      (updater: React.SetStateAction<ChatMessage[]>) => {
        latestMessages =
          typeof updater === "function" ? updater(latestMessages) : updater;
      },
    );

    const { result, rerender } = renderHook(
      ({ messages }) => useFeedback({ messages, setMessages }),
      { initialProps: { messages: latestMessages } },
    );

    const initialHandleFeedback = result.current.handleFeedback;

    // Simulate streaming chunks creating new message array references.
    latestMessages = [
      ...latestMessages,
      {
        id: "assistant-2",
        role: "assistant",
        parts: [{ type: "text", text: "Streaming chunk 2" }],
      } as ChatMessage,
    ];
    rerender({ messages: latestMessages });

    expect(result.current.handleFeedback).toBe(initialHandleFeedback);

    await act(async () => {
      await initialHandleFeedback("assistant-2", "positive");
    });

    expect(mockCreateFeedback).toHaveBeenCalledWith({
      feedback_type: "positive",
      message_id: "assistant-2",
    });
    expect(setMessages).toHaveBeenCalledWith(expect.any(Function));
    expect(
      latestMessages.find((msg) => msg.id === "assistant-2")?.metadata
        ?.feedbackType,
    ).toBe("positive");

    // Duplicate positive feedback is suppressed using latest metadata without recreating callback.
    rerender({ messages: latestMessages });
    expect(result.current.handleFeedback).toBe(initialHandleFeedback);

    mockCreateFeedback.mockClear();
    await act(async () => {
      await initialHandleFeedback("assistant-2", "positive");
    });
    expect(mockCreateFeedback).not.toHaveBeenCalled();
  });

  describe("while Convex auth is loading", () => {
    const AUTH_LOADING =
      "Your session is still loading. Please try again in a moment.";
    const MESSAGE: ChatMessage = {
      id: "assistant-1",
      role: "assistant",
      parts: [{ type: "text", text: "Answer" }],
    } as ChatMessage;
    let consoleError: jest.SpyInstance;

    beforeEach(() => {
      consoleError = jest.spyOn(console, "error").mockImplementation(() => {});
    });

    afterEach(() => consoleError.mockRestore());

    // Wires the real hook to the real editor the way MessageItem does.
    function FeedbackHarness() {
      const [messages, setMessages] = useState<ChatMessage[]>([MESSAGE]);
      const {
        feedbackInputMessageId,
        handleFeedback,
        handleFeedbackSubmit,
        handleFeedbackCancel,
      } = useFeedback({ messages, setMessages });
      return (
        <>
          <button onClick={() => handleFeedback(MESSAGE.id, "negative")}>
            Bad response
          </button>
          {feedbackInputMessageId === MESSAGE.id && (
            <FeedbackInput
              onSend={handleFeedbackSubmit}
              onCancel={handleFeedbackCancel}
            />
          )}
        </>
      );
    }

    async function openEditorWithDraft(draft: string) {
      const view = render(<FeedbackHarness />);
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Bad response" }));
      });
      fireEvent.change(screen.getByPlaceholderText("What went wrong?"), {
        target: { value: draft },
      });
      mockCreateFeedback.mockClear();
      jest.mocked(captureMessageFeedback).mockClear();
      return view;
    }

    const send = () =>
      act(async () => {
        fireEvent.click(screen.getByRole("button", { name: "Send" }));
      });

    it("keeps the draft in the open editor and sends it only on an explicit retry once ready", async () => {
      const { rerender } = await openEditorWithDraft("Missed the CVE");

      mockConvexAuth = { isLoading: true, isAuthenticated: false };
      rerender(<FeedbackHarness />);
      await send();

      expect(mockCreateFeedback).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith(AUTH_LOADING);
      expect(screen.getByPlaceholderText("What went wrong?")).toHaveValue(
        "Missed the CVE",
      );

      // Becoming ready does not resend on its own.
      mockConvexAuth = { isLoading: false, isAuthenticated: true };
      rerender(<FeedbackHarness />);
      expect(mockCreateFeedback).not.toHaveBeenCalled();

      await send();
      expect(mockCreateFeedback).toHaveBeenCalledTimes(1);
      expect(mockCreateFeedback).toHaveBeenCalledWith({
        feedback_type: "negative",
        feedback_details: "Missed the CVE",
        message_id: MESSAGE.id,
      });
      expect(
        screen.queryByPlaceholderText("What went wrong?"),
      ).not.toBeInTheDocument();
      expect(toast.success).toHaveBeenCalledWith(
        "Thank you for your feedback!",
      );
      expect(captureMessageFeedback).not.toHaveBeenCalled();
    });

    it("keeps the draft when a ready save fails", async () => {
      await openEditorWithDraft("Missed the CVE");
      mockCreateFeedback.mockRejectedValueOnce(new Error("Network down"));

      await send();

      expect(mockCreateFeedback).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalledWith("Network down");
      expect(screen.getByPlaceholderText("What went wrong?")).toHaveValue(
        "Missed the CVE",
      );
      expect(screen.getByRole("button", { name: "Send" })).toBeEnabled();
    });

    it("blocks new ratings without saving, updating or capturing them", async () => {
      mockConvexAuth = { isLoading: true, isAuthenticated: false };
      const setMessages = jest.fn();
      const { result } = renderHook(() =>
        useFeedback({ messages: [MESSAGE], setMessages }),
      );

      await act(() => result.current.handleFeedback(MESSAGE.id, "positive"));
      await act(() => result.current.handleFeedback(MESSAGE.id, "negative"));

      expect(mockCreateFeedback).not.toHaveBeenCalled();
      expect(setMessages).not.toHaveBeenCalled();
      expect(captureMessageFeedback).not.toHaveBeenCalled();
      expect(consoleError).not.toHaveBeenCalled();
      expect(result.current.feedbackInputMessageId).toBeNull();
      expect(toast.error).toHaveBeenCalledTimes(2);
      expect(toast.error).toHaveBeenCalledWith(AUTH_LOADING);
    });

    it("leaves stored ratings unchanged: positive is a no-op and negative reopens its details", async () => {
      mockConvexAuth = { isLoading: true, isAuthenticated: false };
      const rated = (id: string, feedbackType: "positive" | "negative") =>
        ({ ...MESSAGE, id, metadata: { feedbackType } }) as ChatMessage;
      const { result } = renderHook(() =>
        useFeedback({
          messages: [rated("liked", "positive"), rated("disliked", "negative")],
          setMessages: jest.fn(),
        }),
      );

      await act(() => result.current.handleFeedback("liked", "positive"));
      await act(() => result.current.handleFeedback("disliked", "negative"));

      expect(result.current.feedbackInputMessageId).toBe("disliked");
      expect(mockCreateFeedback).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("gates retained handlers on the latest committed auth state", async () => {
      const { result, rerender } = renderHook(() =>
        useFeedback({ messages: [MESSAGE], setMessages: jest.fn() }),
      );
      await act(() => result.current.handleFeedback(MESSAGE.id, "negative"));
      mockCreateFeedback.mockClear();

      const readyHandlers = result.current;
      mockConvexAuth = { isLoading: true, isAuthenticated: false };
      rerender();
      await act(() => readyHandlers.handleFeedbackSubmit("details"));
      await act(() => readyHandlers.handleFeedback("assistant-2", "positive"));
      expect(mockCreateFeedback).not.toHaveBeenCalled();

      const loadingHandlers = result.current;
      mockConvexAuth = { isLoading: false, isAuthenticated: true };
      rerender();
      await act(() => loadingHandlers.handleFeedbackSubmit("details"));
      expect(mockCreateFeedback).toHaveBeenCalledWith({
        feedback_type: "negative",
        feedback_details: "details",
        message_id: MESSAGE.id,
      });
    });

    it("still lets the backend decide for a settled signed-out client", async () => {
      mockConvexAuth = { isLoading: false, isAuthenticated: false };
      const { result } = renderHook(() =>
        useFeedback({ messages: [MESSAGE], setMessages: jest.fn() }),
      );

      await act(() => result.current.handleFeedback(MESSAGE.id, "positive"));

      expect(mockCreateFeedback).toHaveBeenCalledTimes(1);
      expect(toast.error).not.toHaveBeenCalledWith(AUTH_LOADING);
    });
  });
});
