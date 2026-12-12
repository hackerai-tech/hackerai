import { useState, useCallback, Dispatch, SetStateAction } from "react";
import { useConvexAuth, useMutation } from "convex/react";
import { ConvexError } from "convex/values";
import { api } from "@/convex/_generated/api";
import { toast } from "sonner";
import type { ChatMessage } from "@/types";
import { captureMessageFeedback } from "@/lib/analytics/client";
import { useCommittedRef, useLatestRef } from "@/app/hooks/useLatestRef";
import { useMutationAuthDiagnostic } from "@/app/hooks/useMutationAuthDiagnostic";
import { FEEDBACK_CREATE_AUTH_DIAGNOSTIC } from "@/lib/analytics/feedback-create-auth-diagnostics";

// Creates dispatched while Convex auth is still loading (for example, during
// token recovery) have been rejected as unauthorized. Ask for an explicit
// retry instead; a settled signed-out client still dispatches so the backend
// decides.
const AUTH_LOADING_MESSAGE =
  "Your session is still loading. Please try again in a moment.";

interface UseFeedbackProps {
  messages: ChatMessage[];
  setMessages: Dispatch<SetStateAction<ChatMessage[]>>;
}

export const useFeedback = ({ messages, setMessages }: UseFeedbackProps) => {
  // Track feedback input state for negative feedback
  const [feedbackInputMessageId, setFeedbackInputMessageId] = useState<
    string | null
  >(null);

  // Convex mutation for feedback; an exact missing-identity rejection is
  // also attributed, without changing the promise any caller handles.
  const createFeedback = useMutationAuthDiagnostic(
    useMutation(api.feedback.createFeedback),
    FEEDBACK_CREATE_AUTH_DIAGNOSTIC,
  );
  const messagesRef = useLatestRef(messages);
  const isAuthLoadingRef = useCommittedRef(useConvexAuth().isLoading);

  // Handle feedback submission (positive/negative)
  const handleFeedback = useCallback(
    async (messageId: string, type: "positive" | "negative") => {
      // Find the current message to check existing feedback
      const currentMessage = messagesRef.current.find(
        (msg) => msg.id === messageId,
      );
      const existingFeedback = currentMessage?.metadata?.feedbackType;

      if (type === "positive") {
        // Skip if positive feedback already exists
        if (existingFeedback === "positive") {
          return;
        }

        if (isAuthLoadingRef.current) {
          toast.error(AUTH_LOADING_MESSAGE);
          return;
        }

        // For positive feedback, save immediately
        try {
          const feedbackId = await createFeedback({
            feedback_type: "positive",
            message_id: messageId,
          });

          if (!feedbackId) {
            toast.error("That message is no longer available.");
            return;
          }

          captureMessageFeedback({
            messageId,
            feedbackType: "positive",
            previousFeedbackType: existingFeedback,
          });

          // Update local message state and merge metadata
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === messageId
                ? {
                    ...msg,
                    metadata: { ...msg.metadata, feedbackType: "positive" },
                  }
                : msg,
            ),
          );

          toast.success("Thank you for your feedback!");
        } catch (error) {
          console.error("Failed to save feedback:", error);
          const errorMessage =
            error instanceof ConvexError
              ? (error.data as { message?: string })?.message ||
                error.message ||
                "Failed to save feedback"
              : error instanceof Error
                ? error.message
                : "Failed to save feedback. Please try again.";
          toast.error(errorMessage);
        }
      } else {
        // For negative feedback
        if (existingFeedback === "negative") {
          // If negative feedback already exists, just show input for details
          setFeedbackInputMessageId(messageId);
          return;
        }

        if (isAuthLoadingRef.current) {
          toast.error(AUTH_LOADING_MESSAGE);
          return;
        }

        // Save negative feedback immediately without details and show input
        try {
          const feedbackId = await createFeedback({
            feedback_type: "negative",
            message_id: messageId,
          });

          if (!feedbackId) {
            toast.error("That message is no longer available.");
            return;
          }

          captureMessageFeedback({
            messageId,
            feedbackType: "negative",
            previousFeedbackType: existingFeedback,
          });

          // Update local message state and merge metadata
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === messageId
                ? {
                    ...msg,
                    metadata: { ...msg.metadata, feedbackType: "negative" },
                  }
                : msg,
            ),
          );

          // Then show input for additional details
          setFeedbackInputMessageId(messageId);
        } catch (error) {
          console.error("Failed to save initial negative feedback:", error);
          const errorMessage =
            error instanceof ConvexError
              ? (error.data as { message?: string })?.message ||
                error.message ||
                "Failed to save feedback"
              : error instanceof Error
                ? error.message
                : "Failed to save feedback. Please try again.";
          toast.error(errorMessage);
        }
      }
    },
    [createFeedback, isAuthLoadingRef, messagesRef, setMessages],
  );

  // Handle negative feedback details submission (updates existing feedback)
  const handleFeedbackSubmit = useCallback(
    async (details: string) => {
      if (!feedbackInputMessageId) return;
      // The open editor keeps the details for an explicit retry.
      if (isAuthLoadingRef.current) {
        toast.error(AUTH_LOADING_MESSAGE);
        return;
      }

      try {
        // Update the existing negative feedback with details
        const feedbackId = await createFeedback({
          feedback_type: "negative",
          feedback_details: details,
          message_id: feedbackInputMessageId,
        });

        if (!feedbackId) {
          toast.error("That message is no longer available.");
          setFeedbackInputMessageId(null);
          return;
        }

        // Local state already shows negative feedback, just hide the input
        setFeedbackInputMessageId(null);
        toast.success("Thank you for your feedback!");
      } catch (error) {
        console.error("Failed to update feedback details:", error);
        const errorMessage =
          error instanceof ConvexError
            ? (error.data as { message?: string })?.message ||
              error.message ||
              "Failed to save feedback details"
            : error instanceof Error
              ? error.message
              : "Failed to save feedback details. Please try again.";
        toast.error(errorMessage);
      }
    },
    [createFeedback, feedbackInputMessageId, isAuthLoadingRef],
  );

  // Handle feedback input cancellation
  const handleFeedbackCancel = useCallback(() => {
    setFeedbackInputMessageId(null);
  }, []);

  return {
    feedbackInputMessageId,
    handleFeedback,
    handleFeedbackSubmit,
    handleFeedbackCancel,
  };
};
