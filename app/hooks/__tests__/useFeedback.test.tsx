import { act, renderHook } from "@testing-library/react";
import type { ChatMessage } from "@/types";
import { useFeedback } from "../useFeedback";

const mockCreateFeedback = jest.fn();

jest.mock("convex/react", () => ({
  useMutation: () => mockCreateFeedback,
  useConvexAuth: () => ({ isLoading: false, isAuthenticated: true }),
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
    mockCreateFeedback.mockReset();
    mockCreateFeedback.mockResolvedValue("feedback-1");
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
});
