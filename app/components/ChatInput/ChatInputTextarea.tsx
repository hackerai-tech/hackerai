"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import TextareaAutosize from "react-textarea-autosize";
import { useGlobalStateCoreCompat } from "@/app/contexts/sidebar-selectors";
import {
  useComposerActions,
  useComposerInput,
} from "@/app/contexts/ComposerState";
import { useFileUpload } from "@/app/hooks/useFileUpload";
import { getDraftContentById, upsertDraft } from "@/lib/utils/client-storage";
import { getMaxTokensForSubscription } from "@/lib/token-limits";
import {
  getInputTokenLimitStatus,
  inputTokenCountCouldExceedLimit,
} from "@/lib/utils/client-token-validation";
import { toast } from "sonner";
import type { ChatMode } from "@/types/chat";
import { isAgentMode } from "@/lib/utils/mode-helpers";
import { useCommittedRef } from "@/app/hooks/useLatestRef";
import { recordComposerChange } from "@/lib/posthog/composer-change-diagnostics";
import { MAX_AGENT_USER_REPLY_LENGTH } from "@/lib/chat/agent-user-wait";

const PREDICTION_MIN_SETTLE_MS = 950;
const PREDICTION_AFTER_CLEAR_DELAY_MS = 450;

export interface ChatInputTextareaProps {
  answerInput?: { value: string; onChange: (value: string) => void };
  prediction?: string;
  /** Key the hint advertises. Tab and Escape always work; Space only in "space". */
  predictionAcceptKey?: "tab" | "space";
  /** Changes whenever a chat switch or assistant turn completes to pace fast reveals. */
  predictionSettleKey?: string;
  onAcceptPrediction?: () => boolean;
  onPredictionExposed?: () => void;
  onPredictionTyping?: () => void;
  onDismissPrediction?: () => void;
  composerRef?: React.RefObject<HTMLTextAreaElement | null>;
  draftId: string;
  chatMode: ChatMode;
  onEnterSubmit: (e: React.FormEvent) => void;
  onCommandKeyDown?: (e: React.KeyboardEvent<HTMLTextAreaElement>) => void;
  disabled?: boolean;
  minRows?: number;
  placeholder?: string;
  autoFocus?: boolean;
  describedBy?: string;
  isReplyingToAgent?: boolean;
  onFocus?: () => void;
  onPointerDown?: () => void;
  onBlur?: (event: React.FocusEvent<HTMLTextAreaElement>) => void;
}

export function ChatInputTextarea({
  answerInput,
  prediction,
  predictionAcceptKey = "tab",
  predictionSettleKey,
  onAcceptPrediction,
  onPredictionExposed,
  onPredictionTyping,
  onDismissPrediction,
  composerRef,
  draftId,
  chatMode,
  onEnterSubmit,
  onCommandKeyDown,
  disabled = false,
  minRows = 1,
  placeholder,
  autoFocus = true,
  describedBy,
  isReplyingToAgent = false,
  onFocus,
  onPointerDown,
  onBlur,
}: ChatInputTextareaProps) {
  const predictionDescriptionId = useId();
  const hasAnswerInput = !!answerInput;
  const composerInput = useComposerInput();
  const input = answerInput?.value ?? composerInput;
  const { setInput, getInput } = useComposerActions();
  const { subscription } = useGlobalStateCoreCompat();
  const { handlePasteEvent, handlePastedTextAttachment } =
    useFileUpload(chatMode);
  const localTextareaRef = useRef<HTMLTextAreaElement>(null);
  const textareaRef = composerRef ?? localTextareaRef;
  const composerGridRef = useRef<HTMLDivElement>(null);
  const predictionRef = useRef<HTMLDivElement>(null);
  const exposed = useCommittedRef(onPredictionExposed);
  const settleKey = predictionSettleKey ?? draftId;
  const [settledKey, setSettledKey] = useState<string | null>(null);
  const [clearToken, setClearToken] = useState(0);
  const [settledClearToken, setSettledClearToken] = useState(0);
  const isRevealPaced =
    settledKey === settleKey && settledClearToken === clearToken;
  const activePrediction =
    input === "" && !disabled && isRevealPaced ? prediction : undefined;
  const defaultPlaceholder =
    placeholder ??
    (chatMode === "agent" ? "Do anything" : "Ask, learn, brainstorm");
  const [prevActivePrediction, setPrevActivePrediction] = useState<
    string | undefined
  >(activePrediction);
  const [exitingPlaceholder, setExitingPlaceholder] = useState<{
    text: string;
    key: number;
  } | null>(null);
  if (prevActivePrediction !== activePrediction) {
    setPrevActivePrediction(activePrediction);
    if (!prevActivePrediction && activePrediction && input === "") {
      setExitingPlaceholder((prev) => ({
        text: defaultPlaceholder,
        key: (prev?.key ?? 0) + 1,
      }));
    } else if (!activePrediction && exitingPlaceholder !== null) {
      setExitingPlaceholder(null);
    }
  }
  const showExitingPlaceholder = Boolean(
    exitingPlaceholder && input === "" && activePrediction,
  );
  const inputRef = useRef(input);
  const prevDraftIdRef = useRef(draftId);
  const lastGridHeightRef = useRef<number | null>(null);
  const prevGridPredictionRef = useRef<string | undefined>(activePrediction);
  useEffect(() => {
    inputRef.current = input;
  });

  useEffect(() => {
    const timer = setTimeout(() => {
      setSettledKey(settleKey);
    }, PREDICTION_MIN_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [settleKey]);

  useEffect(() => {
    if (clearToken === 0) return;
    const timer = setTimeout(() => {
      setSettledClearToken(clearToken);
    }, PREDICTION_AFTER_CLEAR_DELAY_MS);
    return () => clearTimeout(timer);
  }, [clearToken]);

  useEffect(() => {
    if (!exitingPlaceholder) return;
    const timer = setTimeout(() => {
      setExitingPlaceholder(null);
    }, 240);
    return () => clearTimeout(timer);
  }, [exitingPlaceholder]);

  useLayoutEffect(() => {
    const gridEl = composerGridRef.current;
    if (!gridEl) return;

    const clearInlineHeight = () => {
      gridEl.style.height = "";
      gridEl.style.overflow = "";
      gridEl.style.transition = "";
    };

    const prevPrediction = prevGridPredictionRef.current;
    prevGridPredictionRef.current = activePrediction;

    // Never interfere with live typing or disabled/non-empty composer resizing.
    if (input !== "" || disabled || prevPrediction === activePrediction) {
      clearInlineHeight();
      lastGridHeightRef.current = gridEl.getBoundingClientRect().height;
      return;
    }

    const prevHeight = lastGridHeightRef.current;
    clearInlineHeight();
    const nextHeight = gridEl.getBoundingClientRect().height;
    lastGridHeightRef.current = nextHeight;

    const reducedMotion =
      typeof window !== "undefined" &&
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    if (
      reducedMotion ||
      !prevHeight ||
      !nextHeight ||
      Math.abs(nextHeight - prevHeight) <= 1
    ) {
      return;
    }

    gridEl.style.height = `${prevHeight}px`;
    gridEl.style.overflow = "hidden";
    void gridEl.offsetHeight;
    gridEl.style.transition = "height 280ms cubic-bezier(0.22, 1, 0.36, 1)";
    gridEl.style.height = `${nextHeight}px`;

    const handleTransitionEnd = (event: TransitionEvent) => {
      if (event.target === gridEl && event.propertyName === "height") {
        clearInlineHeight();
      }
    };
    gridEl.addEventListener("transitionend", handleTransitionEnd);
    const fallbackTimer = setTimeout(clearInlineHeight, 340);

    return () => {
      gridEl.removeEventListener("transitionend", handleTransitionEnd);
      clearTimeout(fallbackTimer);
      clearInlineHeight();
    };
  }, [activePrediction, disabled, input, minRows]);

  useEffect(() => {
    if (!activePrediction || !predictionRef.current) return;
    let visible = false;
    const record = () => {
      if (visible && document.visibilityState === "visible")
        exposed.current?.();
    };
    const observer = new IntersectionObserver(
      ([entry]) => {
        visible = entry.isIntersecting && entry.intersectionRatio >= 1;
        record();
      },
      { threshold: 1 },
    );
    observer.observe(predictionRef.current);
    document.addEventListener("visibilitychange", record);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", record);
    };
  }, [activePrediction, exposed]);

  const acceptPrediction = () => {
    if (!onAcceptPrediction?.()) return false;
    requestAnimationFrame(() => {
      const textarea = textareaRef.current;
      textarea?.focus({ preventScroll: true });
      textarea?.setSelectionRange(textarea.value.length, textarea.value.length);
    });
    return true;
  };

  useEffect(() => {
    // Mobile composition starts with an explicit tap, without opening its
    // keyboard or Agent controls as soon as a chat mounts.
    if (autoFocus && !window.matchMedia("(max-width: 767px)").matches) {
      textareaRef.current?.focus();
    }
  }, [autoFocus, textareaRef]);

  // Load draft when draftId changes (chat switch or mount)
  useLayoutEffect(() => {
    if (hasAnswerInput) return;
    const prevDraftId = prevDraftIdRef.current;
    prevDraftIdRef.current = draftId;

    // When a new chat gets its real ID after the first response, preserve any
    // text the user typed during streaming rather than wiping it.
    if (prevDraftId === "new" && draftId !== "new") {
      if (inputRef.current.trim()) {
        upsertDraft(draftId, inputRef.current);
      }
      return;
    }

    const content = getDraftContentById(draftId);
    setInput(content || "");
  }, [draftId, setInput, hasAnswerInput]);
  // ChatInput saves edits with its attachments and Goal mode (useComposerDraft).

  // Handle paste events for file uploads and token validation
  useEffect(() => {
    const handlePaste = async (e: ClipboardEvent) => {
      if (textareaRef.current !== document.activeElement) return;

      const clipboardData = e.clipboardData;
      if (isReplyingToAgent) {
        const hasFile = Array.from(clipboardData?.items ?? []).some(
          (item) => item.kind === "file",
        );
        if (hasFile) {
          e.preventDefault();
          toast.info("Replies are text only for now");
          return;
        }
        const pastedText = clipboardData?.getData("text") ?? "";
        const textarea = textareaRef.current;
        const nextLength =
          inputRef.current.length -
          ((textarea?.selectionEnd ?? 0) - (textarea?.selectionStart ?? 0)) +
          pastedText.length;
        if (nextLength > MAX_AGENT_USER_REPLY_LENGTH) {
          e.preventDefault();
          toast.error("Reply is too long", {
            description: `Keep your reply under ${MAX_AGENT_USER_REPLY_LENGTH.toLocaleString()} characters.`,
          });
        }
        return;
      }
      if (!clipboardData) {
        await handlePasteEvent(e);
        return;
      }

      const handledAsFile = await handlePasteEvent(e);
      if (handledAsFile) {
        return;
      }

      const pastedText = clipboardData.getData("text");
      if (!pastedText) {
        return;
      }

      const maxTokens = getMaxTokensForSubscription(subscription, {
        mode: chatMode,
      });
      if (!inputTokenCountCouldExceedLimit(pastedText, [], maxTokens)) {
        await handlePasteEvent(e);
        return;
      }

      // Async tokenization cannot cancel a native paste after dispatch ends.
      // Intercept only potentially oversized content, then manually insert it
      // below when exact tokenization shows that it fits.
      e.preventDefault();
      const tokenLimitStatus = await getInputTokenLimitStatus(
        pastedText,
        [],
        maxTokens,
      );
      if (tokenLimitStatus.exceedsLimit) {
        if (subscription !== "free" && isAgentMode(chatMode)) {
          await handlePastedTextAttachment(pastedText);
          return;
        }

        const planText = subscription !== "free" ? "" : " (Free plan limit)";
        toast.error("Content is too long to paste", {
          description: `The content you're trying to paste is too large (${tokenLimitStatus.tokenCount.toLocaleString()} tokens). Please copy a smaller amount${planText}.`,
        });
        return;
      }

      const textarea = textareaRef.current;
      const currentInput = inputRef.current;
      const selectionStart = textarea?.selectionStart ?? currentInput.length;
      const selectionEnd = textarea?.selectionEnd ?? selectionStart;
      const nextInput =
        currentInput.slice(0, selectionStart) +
        pastedText +
        currentInput.slice(selectionEnd);
      const nextCursorPosition = selectionStart + pastedText.length;

      setInput(nextInput);
      requestAnimationFrame(() => {
        textarea?.focus();
        textarea?.setSelectionRange(nextCursorPosition, nextCursorPosition);
      });
    };
    document.addEventListener("paste", handlePaste);
    return () => document.removeEventListener("paste", handlePaste);
  }, [
    chatMode,
    getInput,
    handlePasteEvent,
    handlePastedTextAttachment,
    isReplyingToAgent,
    setInput,
    textareaRef,
    subscription,
  ]);

  return (
    <div className="overflow-y-auto pl-4 pr-2">
      <div
        ref={composerGridRef}
        className="grid min-w-0 grid-cols-[minmax(0,1fr)]"
      >
        <TextareaAutosize
          ref={textareaRef}
          maxLength={
            isReplyingToAgent ? MAX_AGENT_USER_REPLY_LENGTH : undefined
          }
          value={input}
          onChange={(e) => {
            // Record before setInput: React can throw synchronously in the setter.
            recordComposerChange(e.nativeEvent);
            // Software keyboards can report keyCode 229 for every key.
            // Check the insertion itself so paste and IME stay literal.
            const inserted = e.nativeEvent as Partial<InputEvent>;
            // Japanese and Chinese keyboards insert U+3000 for the Space key.
            const typedSpace =
              e.target.value === " " || e.target.value === "\u3000";
            if (
              predictionAcceptKey === "space" &&
              activePrediction &&
              getInput() === "" &&
              typedSpace &&
              inserted.inputType === "insertText" &&
              !inserted.isComposing &&
              acceptPrediction()
            ) {
              return;
            }
            if (e.target.value !== "") onPredictionTyping?.();
            else if (input !== "") setClearToken((token) => token + 1);
            if (answerInput) answerInput.onChange(e.target.value);
            else setInput(e.target.value);
          }}
          aria-label={defaultPlaceholder}
          aria-describedby={
            describedBy ??
            (activePrediction ? predictionDescriptionId : undefined)
          }
          placeholder={activePrediction ?? defaultPlaceholder}
          className={`col-start-1 row-start-1 flex rounded-md border-input focus-visible:outline-none focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 overflow-hidden flex-1 bg-transparent p-0 pt-[1px] border-0 focus-visible:ring-0 focus-visible:ring-offset-0 w-full placeholder:text-muted-foreground text-base shadow-none resize-none min-h-[28px] ${
            activePrediction
              ? "placeholder:opacity-0 ph-no-capture ph-mask"
              : "placeholder:opacity-100 placeholder:transition-opacity placeholder:duration-200 placeholder:ease-out motion-reduce:placeholder:transition-none"
          }`}
          minRows={minRows}
          onFocus={onFocus}
          onPointerDown={onPointerDown}
          onBlur={onBlur}
          disabled={disabled}
          data-testid="chat-input"
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)
              return;
            if (
              activePrediction &&
              getInput() === "" &&
              !e.nativeEvent.isComposing &&
              e.nativeEvent.keyCode !== 229 &&
              !e.shiftKey &&
              !e.altKey &&
              !e.ctrlKey &&
              !e.metaKey
            ) {
              if (e.key === "Tab" && acceptPrediction()) {
                e.preventDefault();
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                onDismissPrediction?.();
                return;
              }
            }
            onCommandKeyDown?.(e);
            if (e.defaultPrevented) return;
            if (
              e.key === "Enter" &&
              !e.shiftKey &&
              !e.nativeEvent.isComposing &&
              e.nativeEvent.keyCode !== 229
            ) {
              e.preventDefault();
              // Releasing Shift while Enter is held keeps auto-repeating Enter
              // without Shift; only a fresh press sends the draft.
              if (!e.repeat) onEnterSubmit(e);
            }
          }}
        />
        {showExitingPlaceholder && exitingPlaceholder && (
          <div
            key={`placeholder-exit:${exitingPlaceholder.key}`}
            aria-hidden="true"
            onAnimationEnd={() => setExitingPlaceholder(null)}
            className="pointer-events-none select-none col-start-1 row-start-1 min-w-0 whitespace-pre-wrap break-words pt-[1px] text-base text-muted-foreground chat-prediction-placeholder-exit"
          >
            {exitingPlaceholder.text}
          </div>
        )}
        {activePrediction && (
          // The T3-style inline key (MIT; third_party/t3code/LICENSE) shares
          // the grid row so wrapped suggestions reserve room above the toolbar.
          <div
            ref={predictionRef}
            aria-hidden="true"
            className="pointer-events-none col-start-1 row-start-1 min-w-0 whitespace-pre-wrap break-words pt-[1px] text-base text-muted-foreground ph-no-capture ph-mask"
          >
            <div key={activePrediction} className="chat-prediction-enter">
              <span className="chat-prediction-text-enter">
                {activePrediction}
              </span>
              <kbd className="chat-prediction-kbd-enter ml-2 inline-flex h-5 select-none items-center whitespace-nowrap rounded border border-b-2 border-border px-1 align-[1px] font-sans text-[11px] font-medium leading-none text-muted-foreground">
                {predictionAcceptKey === "space" ? "Space to use" : "⇥ Tab"}
              </kbd>
            </div>
          </div>
        )}
      </div>
      {activePrediction && (
        <span
          id={predictionDescriptionId}
          className="sr-only ph-no-capture ph-mask"
        >
          Suggested next message: {activePrediction}.{" "}
          {predictionAcceptKey === "space"
            ? "Press Space to add it to the composer."
            : "Press Tab to add it to the composer, or Escape to dismiss."}{" "}
          Review and send when ready.
        </span>
      )}
    </div>
  );
}
