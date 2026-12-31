import { useState, useEffect, useRef, useCallback } from "react";
import { Button } from "@/components/ui/button";
import TextareaAutosize from "react-textarea-autosize";
import Image from "next/image";
import { X, File } from "lucide-react";
import { useGlobalState } from "../contexts/GlobalState";
import { getMaxTokensForSubscription } from "@/lib/token-limits";
import { getInputTokenLimitStatus } from "@/lib/utils/client-token-validation";
import { toast } from "sonner";
import { canPreviewImageInline } from "@/lib/utils/file-utils";

export interface EditableFile {
  fileId: string;
  name: string;
  mediaType?: string;
  url?: string;
}

// A save can wait on a lost connection for as long as it is down.
const SLOW_SAVE_MS = 10_000;

interface MessageEditorProps {
  initialContent: string;
  initialFiles?: EditableFile[];
  onSave: (content: string, remainingFileIds: string[]) => void | Promise<void>;
  onCancel: () => void;
}

export const MessageEditor = ({
  initialContent,
  initialFiles = [],
  onSave,
  onCancel,
}: MessageEditorProps) => {
  const { subscription } = useGlobalState();
  // Initialize state only once - don't sync with props changes
  // This prevents state from being reset when parent re-renders
  const [content, setContent] = useState(initialContent);
  const [files, setFiles] = useState<EditableFile[]>(initialFiles);
  const [isSaving, setIsSaving] = useState(false);
  const [isCancelLocked, setIsCancelLocked] = useState(false);
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    mountedRef.current = true;
    // Auto-focus and select all text when component mounts
    if (textareaRef.current) {
      textareaRef.current.focus();
      textareaRef.current.select();
    }
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleRemoveFile = useCallback((fileId: string) => {
    setFiles((prev) => prev.filter((f) => f.fileId !== fileId));
  }, []);

  const saveMessage = async () => {
    if (savingRef.current) return;
    const trimmedContent = content.trim();

    // Must have either content or files
    if (!trimmedContent && files.length === 0) return;

    savingRef.current = true;
    setIsSaving(true);
    setIsCancelLocked(true);
    // Never trap the user in a stalled save. Save stays locked until it settles.
    const unlockCancel = setTimeout(
      () => setIsCancelLocked(false),
      SLOW_SAVE_MS,
    );
    try {
      // Check token limit for edited content based on user plan
      const maxTokens = getMaxTokensForSubscription(subscription);
      const tokenLimitStatus = await getInputTokenLimitStatus(
        trimmedContent,
        [],
        maxTokens,
      );

      if (tokenLimitStatus.exceedsLimit) {
        const planText = subscription !== "free" ? "" : " (Free plan limit)";
        toast.error("Message is too long", {
          description: `Your edited message is too large (${tokenLimitStatus.tokenCount.toLocaleString()} tokens). Maximum is ${maxTokens.toLocaleString()} tokens${planText}.`,
        });
        return;
      }

      const remainingFileIds = files.map((f) => f.fileId);
      await onSave(trimmedContent, remainingFileIds);
    } finally {
      clearTimeout(unlockCancel);
      savingRef.current = false;
      if (mountedRef.current) {
        setIsSaving(false);
        setIsCancelLocked(false);
      }
    }
  };

  const handleSave = () => {
    if (savingRef.current) return;
    void saveMessage().catch((error) => {
      console.error("Failed to validate edited message:", error);
      toast.error("Could not validate message", {
        description: "Please try again.",
      });
    });
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    // Keys that confirm or dismiss an IME candidate must not cancel the edit.
    if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
    if (e.key === "Escape") {
      e.preventDefault();
      if (savingRef.current) return;
      onCancel();
    } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
      e.preventDefault();
      handleSave();
    }
  };

  const hasContent = content.trim() || files.length > 0;

  return (
    <div className="w-full bg-secondary border border-border rounded-lg p-4 space-y-3">
      {/* File previews with remove buttons */}
      {files.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {files.map((file) => (
            <div
              key={file.fileId}
              className="group relative inline-block text-sm"
            >
              <div
                className={`relative overflow-hidden border rounded-2xl ${
                  canPreviewImageInline(file.mediaType, file.name)
                    ? "bg-background"
                    : "bg-primary"
                }`}
              >
                {canPreviewImageInline(file.mediaType, file.name) &&
                file.url ? (
                  <div className="h-20 w-20 relative">
                    <Image
                      src={file.url}
                      alt={file.name}
                      className="h-full w-full object-cover"
                      fill
                      unoptimized
                    />
                  </div>
                ) : (
                  <div className="p-2 w-64">
                    <div className="flex flex-row items-center gap-2">
                      <div className="relative h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-[#FF5588] flex items-center justify-center">
                        <File className="h-6 w-6 text-white" />
                      </div>
                      <div className="overflow-hidden flex-1">
                        <div className="truncate font-semibold text-sm">
                          {file.name}
                        </div>
                        <div className="text-muted-foreground truncate text-xs">
                          Document
                        </div>
                      </div>
                    </div>
                  </div>
                )}
              </div>

              {/* Remove button */}
              <div className="absolute end-1.5 top-1.5 inline-flex gap-1">
                <Button
                  type="button"
                  onClick={() => handleRemoveFile(file.fileId)}
                  disabled={isSaving}
                  variant="secondary"
                  size="sm"
                  className="transition-colors flex h-6 w-6 items-center justify-center rounded-full border-[rgba(0,0,0,0.1)] bg-black text-white dark:border-[rgba(255,255,255,0.1)] dark:bg-white dark:text-black p-0"
                  aria-label={`Remove ${file.name}`}
                  data-testid="remove-edit-file"
                >
                  <X className="h-3 w-3" />
                </Button>
              </div>
            </div>
          ))}
        </div>
      )}

      <TextareaAutosize
        ref={textareaRef}
        value={content}
        onChange={(e) => setContent(e.target.value)}
        onKeyDown={handleKeyDown}
        // Unlike disabled, this keeps keyboard focus when a save is refused.
        readOnly={isSaving}
        className="w-full p-3 text-foreground rounded-md resize-none focus:outline-none read-only:opacity-60"
        minRows={2}
        maxRows={10}
        placeholder={
          files.length > 0 ? "Add a message (optional)" : "Enter your message"
        }
      />
      <div className="flex justify-end space-x-2">
        <Button
          variant="outline"
          size="sm"
          onClick={onCancel}
          disabled={isCancelLocked}
        >
          Cancel
        </Button>
        <Button
          size="sm"
          onClick={handleSave}
          disabled={!hasContent || isSaving}
        >
          {isSaving ? "Saving..." : "Save"}
        </Button>
      </div>
    </div>
  );
};
