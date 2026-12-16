"use client";

import { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import type { UploadedFileState } from "@/types/file";
import { useCommittedRef } from "@/app/hooks/useLatestRef";
import {
  areDraftSnapshotsEqual,
  createDraftSnapshot,
  draftAttachmentKeys,
  getDraftSnapshot,
  isEmptyDraftSnapshot,
  readConversationDraft,
  replaceDraftIfCurrent,
  restoreRefusedDraft,
  writeConversationDraft,
  type ConversationDraft,
  type ConversationDraftAttachment,
  type ConversationDraftSnapshot,
} from "@/lib/utils/client-storage";

type SavedDraft = {
  draftId: string;
  /** What this composer last restored or saved. */
  snapshot: ConversationDraftSnapshot;
  /**
   * The stored record that holds `snapshot`, null for none, or undefined
   * once this composer has left a record another tab saved in place.
   */
  record: ConversationDraft | null | undefined;
};

/** True when the change adds to the draft rather than only removing from it. */
const addsToDraft = (
  previous: ConversationDraftSnapshot,
  next: ConversationDraftSnapshot,
): boolean => {
  if (next.goalMode && !previous.goalMode) return true;
  if (next.content !== previous.content && next.content.trim()) return true;
  const previousKeys = new Set(draftAttachmentKeys(previous));
  return draftAttachmentKeys(next).some((key) => !previousKeys.has(key));
};

/**
 * Saves the composer's text, attachments and Goal mode together as the chat's
 * single draft record, so two tabs never mix their fields.
 *
 * Typing, attaching or choosing Goal mode always saves the whole draft. A
 * change that only removes something (an accepted send's clear, a mode reset,
 * exiting Goal mode) is saved only while the record is still the one this
 * composer saved; otherwise another tab's newer draft stays intact.
 */
export function useComposerDraft({
  draftId,
  enabled,
  input,
  uploadedFiles,
  goalMode,
  getInput,
  getGoalMode,
  getAttachments,
}: {
  draftId: string;
  /** False while the textarea is not mounted or not restoring its text. */
  enabled: boolean;
  // Rendered values only schedule a save. A restore made in a layout effect
  // is newer than them, so the save reads the getters below.
  input: string;
  uploadedFiles: UploadedFileState[];
  goalMode: boolean;
  getInput: () => string;
  getGoalMode: () => boolean;
  /** Omit to keep the stored attachments for a composer that never shows them. */
  getAttachments?: () => ConversationDraftAttachment[];
}) {
  const savedRef = useRef<SavedDraft | null>(null);
  const sourcesRef = useCommittedRef({ getInput, getGoalMode, getAttachments });

  const readLocal = useCallback(
    (saved: SavedDraft) => {
      const sources = sourcesRef.current;
      return createDraftSnapshot(
        sources.getInput(),
        sources.getAttachments
          ? sources.getAttachments()
          : saved.snapshot.attachments,
        sources.getGoalMode(),
      );
    },
    [sourcesRef],
  );

  // Runs after the textarea, attachment and Goal restores and the new-chat
  // migration, so the draft starts from what they left in storage.
  useLayoutEffect(() => {
    if (!enabled) {
      savedRef.current = null;
      return;
    }
    const record = readConversationDraft(draftId);
    savedRef.current = { draftId, snapshot: getDraftSnapshot(record), record };
  }, [draftId, enabled]);

  useEffect(() => {
    const saved = savedRef.current;
    if (!saved) return;
    const next = readLocal(saved);
    if (areDraftSnapshotsEqual(next, saved.snapshot)) return;
    const record = addsToDraft(saved.snapshot, next)
      ? writeConversationDraft(saved.draftId, next)
      : saved.record === undefined
        ? undefined
        : replaceDraftIfCurrent(saved.draftId, saved.record, next);
    savedRef.current = { draftId: saved.draftId, snapshot: next, record };
  }, [draftId, enabled, input, uploadedFiles, goalMode, readLocal]);

  // Keep the local record (for accepted cleanup) separate from what the
  // other tab may already have stored by the time we submit.
  return useCallback(
    (userId: string | undefined) => {
      const saved = savedRef.current;
      if (!saved) return;
      const atSubmit = readConversationDraft(saved.draftId);
      return {
        record: saved.record,
        restoreAfterRefusal() {
          if (savedRef.current !== saved) return;
          const next = readLocal(saved);
          if (isEmptyDraftSnapshot(next)) return;
          saved.record = restoreRefusedDraft(
            saved.draftId,
            atSubmit,
            next,
            userId,
          );
        },
      };
    },
    [readLocal],
  );
}
