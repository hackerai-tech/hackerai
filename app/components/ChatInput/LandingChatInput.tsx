"use client";

import { useLayoutEffect, useRef } from "react";
import TextareaAutosize from "react-textarea-autosize";
import { AttachmentButton } from "@/app/components/AttachmentButton";
import { SubmitStopButton } from "./SubmitStopButton";
import {
  useComposerActions,
  useComposerInput,
} from "@/app/contexts/ComposerState";
import { getDraftContentById, upsertDraft } from "@/lib/utils/client-storage";
import type { UploadedFileState } from "@/types/file";

const EMPTY_UPLOADED_FILES: UploadedFileState[] = [];
const NOOP = () => {};

interface LandingChatInputProps {
  onSubmit: (e: React.FormEvent) => void | Promise<void>;
  placeholder: string;
}

/**
 * Lightweight unauthenticated composer for signed-out `/`.
 * Keeps authenticated ChatInput, file-upload hooks, model/sandbox selectors,
 * and markdown/zod dependencies out of the landing bundle.
 */
export function LandingChatInput({
  onSubmit,
  placeholder,
}: LandingChatInputProps) {
  const input = useComposerInput();
  const { setInput } = useComposerActions();
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const content = getDraftContentById("new");
    setInput(content || "");
  }, [setInput]);

  return (
    <div className="relative flex max-h-[calc(100dvh-4rem)] min-h-0 min-w-0 flex-col px-4">
      <div
        className="mx-auto flex min-h-0 w-full min-w-0 max-w-full flex-1 flex-col sm:max-w-[768px]"
        data-testid="chat-input-container"
      >
        <div
          className="chat-input-glass-surface relative z-10 order-2 flex shrink-0 max-h-[min(300px,50dvh)] min-w-0 touch-manipulation flex-col gap-3 overflow-hidden rounded-[22px] border border-black/8 py-3 transition-colors dark:border-border min-h-[130px] shadow-[0_18px_55px_rgba(0,0,0,0.24)]"
          data-testid="chat-input-surface"
          onClick={(event) => {
            const target = event.target;
            if (
              !(target instanceof Element) ||
              !event.currentTarget.contains(target) ||
              target.closest(
                "button, a, input, textarea, select, label, [contenteditable], [role='button'], [role='menuitem'], [role='option'], [role='combobox']",
              )
            ) {
              return;
            }
            const textarea = textareaRef.current;
            if (textarea && textarea !== document.activeElement) {
              textarea.focus({ preventScroll: true });
            }
          }}
        >
          <div className="overflow-y-auto pl-4 pr-2">
            <div className="grid min-w-0 grid-cols-[minmax(0,1fr)]">
              <TextareaAutosize
                ref={textareaRef}
                value={input}
                onChange={(e) => {
                  const value = e.target.value;
                  setInput(value);
                  upsertDraft("new", value);
                }}
                aria-label={placeholder}
                placeholder={placeholder}
                className="col-start-1 row-start-1 flex rounded-md border-input focus-visible:outline-none focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50 overflow-hidden flex-1 bg-transparent p-0 pt-[1px] border-0 focus-visible:ring-0 focus-visible:ring-offset-0 w-full placeholder:text-muted-foreground text-base shadow-none resize-none min-h-[28px] placeholder:opacity-100 placeholder:transition-opacity placeholder:duration-200 placeholder:ease-out motion-reduce:placeholder:transition-none"
                minRows={3}
                autoFocus={false}
                data-testid="chat-input"
                onKeyDown={(e) => {
                  if (
                    e.nativeEvent.isComposing ||
                    e.nativeEvent.keyCode === 229
                  ) {
                    return;
                  }
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    if (!e.repeat && input.trim()) void onSubmit(e);
                  }
                }}
              />
            </div>
          </div>

          <div className="flex min-w-0 shrink-0 items-center gap-1 px-3 min-[360px]:gap-2">
            <div
              className="flex min-w-0 flex-1 items-center gap-1 overflow-hidden min-[360px]:gap-2 md:flex-wrap"
              data-testid="chat-input-toolbar-controls"
            >
              <div className="shrink-0">
                <AttachmentButton onAttachClick={NOOP} disabled={false} />
              </div>
            </div>
            <div
              className="flex shrink-0 items-center gap-1 min-[360px]:gap-2.5"
              data-testid="chat-input-primary-actions"
            >
              <SubmitStopButton
                isGenerating={false}
                hideStop={false}
                onStop={NOOP}
                onSubmit={onSubmit}
                status="ready"
                isUploadingFiles={false}
                input={input}
                uploadedFiles={EMPTY_UPLOADED_FILES}
                chatMode="ask"
                isPaid={false}
                isOnline={true}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
