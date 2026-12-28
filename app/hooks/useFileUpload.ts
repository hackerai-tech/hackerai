import { useDeletionConfirmation } from "@/app/hooks/useDeletionConfirmation";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useCallback,
} from "react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { toast } from "sonner";
import { useMutation, useAction, useConvexAuth } from "convex/react";
import { ConvexError } from "convex/values";
import { api } from "@/convex/_generated/api";
import {
  getMaxFilesLimitForMode,
  MAX_IMAGE_SIZE,
  validateFile,
  validateImageFile,
  createFileMessagePartFromUploadedFile,
  isImageFile,
  RateLimitInfo,
} from "@/lib/utils/file-utils";
import { getMaxFileTokens } from "@/lib/token-limits";
import {
  FileProcessingResult,
  LocalDesktopFile,
  UploadedFileState,
} from "@/types/file";
import type { ChatMode } from "@/types/chat";
import { useGlobalStateCoreCompat } from "../contexts/sidebar-selectors";
import { Id } from "@/convex/_generated/dataModel";
import { isAgentMode } from "@/lib/utils/mode-helpers";
import { useS3ActionDiagnostics } from "./useS3ActionDiagnostics";
import {
  getLocalFileMetadata,
  isTauriEnvironment,
  pickLocalFiles,
  readLocalFile,
  removeGeneratedTextAttachment,
  writeGeneratedTextAttachment,
} from "./useTauri";
import { PASTED_TEXT_ATTACHMENT_MIN_CHARS } from "@/lib/utils/pasted-text-attachments";
import { getPreferredFileStorageRegion } from "@/lib/storage/file-storage-region";

import {
  browserUploadTransfers,
  putBrowserFile,
  imageUploadChecksum,
  queueUploadReservation,
  UploadTransportError,
  waitUnlessAborted,
  type UploadScope,
} from "@/lib/utils/browser-file-upload";

type CommittedUploadScope = UploadScope & { signal: AbortSignal };

// A restored attachment keeps its spinner only while its own transfer runs.
const restoredUpload = (previous: UploadedFileState): UploadedFileState => {
  if (!previous.uploading) return previous;
  const transfer =
    previous.file instanceof File
      ? browserUploadTransfers.get(previous.file)
      : undefined;
  return transfer?.running && !transfer.controller.signal.aborted
    ? previous
    : { ...previous, uploading: false };
};

// The account or organization changed after this upload started.
class UploadScopeChangedError extends Error {
  constructor() {
    super("Upload scope changed");
    this.name = "UploadScopeChangedError";
  }
}

// Convex had not finished authenticating when the reservation would be sent.
// Nothing reached the server, so an ordinary attachment can be retried.
class ConvexAuthLoadingError extends Error {
  constructor() {
    super("Still connecting. Try the upload again in a moment.");
    this.name = "ConvexAuthLoadingError";
  }
}

// Show warning when remaining uploads are at or below this threshold
const RATE_LIMIT_WARNING_THRESHOLD = 10;
const UPLOAD_INTERRUPTED_STATE: Partial<UploadedFileState> = {
  uploading: false,
  uploaded: false,
  retryable: false,
  error: "Upload interrupted. Remove and attach the file again.",
};
const PASTED_TEXT_ATTACHMENT_BASE_NAME = "Pasted text";
const PASTED_TEXT_ATTACHMENT_EXTENSION = ".txt";
const TEXT_PLAIN_MEDIA_TYPE = "text/plain";

const createGeneratedTextFile = (content: string, name: string): File =>
  new File([content], name, {
    type: TEXT_PLAIN_MEDIA_TYPE,
    lastModified: Date.now(),
  });

const createGeneratedTextLocalFile = (
  metadata: {
    name: string;
    mediaType: string;
    size: number;
    lastModified: number;
  },
  fallbackName: string,
): LocalDesktopFile => ({
  name: metadata.name || fallbackName,
  type: metadata.mediaType || TEXT_PLAIN_MEDIA_TYPE,
  size: metadata.size,
  lastModified: metadata.lastModified || Date.now(),
});

const getClipboardPlainText = (event: ClipboardEvent): string => {
  const clipboardData = event.clipboardData;
  if (!clipboardData) return "";
  return (
    clipboardData.getData("text/plain") || clipboardData.getData("text") || ""
  );
};

const createGeneratedTextAttachmentId = () =>
  typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;

const getGeneratedPasteFileName = (
  existingFiles: UploadedFileState[],
): string => {
  const existingNames = new Set(existingFiles.map((file) => file.file.name));
  const firstName = `${PASTED_TEXT_ATTACHMENT_BASE_NAME}${PASTED_TEXT_ATTACHMENT_EXTENSION}`;
  if (!existingNames.has(firstName)) return firstName;

  let suffix = 2;
  while (
    existingNames.has(
      `${PASTED_TEXT_ATTACHMENT_BASE_NAME} ${suffix}${PASTED_TEXT_ATTACHMENT_EXTENSION}`,
    )
  ) {
    suffix += 1;
  }

  return `${PASTED_TEXT_ATTACHMENT_BASE_NAME} ${suffix}${PASTED_TEXT_ATTACHMENT_EXTENSION}`;
};

const hasFileDragData = (dataTransfer: DataTransfer | null): boolean => {
  if (!dataTransfer) return false;
  if (Array.from(dataTransfer.types).includes("Files")) return true;
  return Array.from(dataTransfer.items).some((item) => item.kind === "file");
};

const logLocalAttachmentDebug = (
  event: string,
  data: Record<string, unknown>,
) => {
  if (typeof window === "undefined") return;
  const enabled =
    process.env.NODE_ENV === "development" ||
    window.localStorage.getItem("hackerai:debug-local-attachments") === "1";
  if (!enabled) return;
  console.info(`[local-attachments] ${event}`, data);
};

const getFilenameFromPath = (path: string) =>
  path.split(/[\\/]/).filter(Boolean).pop() || "selected file";

const getConvexErrorCode = (error: unknown): string | undefined => {
  if (error instanceof ConvexError) {
    const errorData = error.data as { code?: string };
    return errorData?.code;
  }
  return undefined;
};

const isExpectedFileUploadError = (error: unknown): boolean => {
  const code = getConvexErrorCode(error);
  return (
    code === "FILE_TOKEN_LIMIT_EXCEEDED" ||
    code === "FILE_UPLOAD_RATE_LIMIT" ||
    code === "STORAGE_LIMIT_EXCEEDED" ||
    code === "PAID_PLAN_REQUIRED"
  );
};

const fileFromBase64 = (
  base64: string,
  name: string,
  type: string,
  lastModified: number,
): File => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new File([bytes], name, {
    type: type || "application/octet-stream",
    lastModified,
  });
};

const formatFileLimitTruncation = (addedCount: number, maxFiles: number) =>
  `Only ${addedCount} ${addedCount === 1 ? "file was" : "files were"} added. Maximum ${maxFiles} files allowed.`;

export const useFileUpload = (mode: ChatMode = "ask") => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const webPickerSignalRef = useRef<AbortSignal | undefined>(undefined);
  const maxFilesLimit = getMaxFilesLimitForMode(mode);
  const {
    uploadedFiles,
    getUploadedFiles,
    addUploadedFile,
    updateUploadedFile,
    removeUploadedFile,
    subscription,
    getTotalTokens,
    sandboxPreference,
    desktopEnvironmentId,
  } = useGlobalStateCoreCompat();
  const { user, organizationId } = useAuth();
  const scopeUserId = user?.id ?? null;
  const scopeOrganizationId = organizationId || null;
  const uploadedFilesRef = useRef(uploadedFiles);
  // Upload work started under one committed account/organization must not
  // continue after the session switches; this hook does not remount on a switch.
  const uploadScopeRef = useRef<CommittedUploadScope | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    uploadScopeRef.current = {
      userId: scopeUserId,
      organizationId: scopeOrganizationId,
      signal: controller.signal,
    };
    return () => controller.abort(new UploadScopeChangedError());
  }, [scopeUserId, scopeOrganizationId]);
  // Committed Convex auth loading state, read when a reservation is sent.
  const { isLoading: convexAuthLoading } = useConvexAuth();
  const convexAuthLoadingRef = useRef(convexAuthLoading);
  useLayoutEffect(() => {
    convexAuthLoadingRef.current = convexAuthLoading;
  }, [convexAuthLoading]);
  const activeTransfersRef = useRef(new Set<File>());
  const preferredStorageRegionPromiseRef = useRef<ReturnType<
    typeof getPreferredFileStorageRegion
  > | null>(null);

  useEffect(() => {
    uploadedFilesRef.current = uploadedFiles;
    for (const file of activeTransfersRef.current) {
      if (!uploadedFiles.some((item) => item.file === file)) {
        browserUploadTransfers.get(file)?.controller.abort();
      }
    }
  }, [uploadedFiles]);

  useEffect(() => {
    const activeTransfers = activeTransfersRef.current;
    return () => {
      for (const file of activeTransfers) {
        browserUploadTransfers.get(file)?.controller.abort();
        updateUploadedFile(file, UPLOAD_INTERRUPTED_STATE);
      }
      activeTransfers.clear();
    };
  }, [updateUploadedFile]);

  // Drag and drop state
  const [isDragOver, setIsDragOver] = useState(false);
  const [showDragOverlay, setShowDragOverlay] = useState(false);
  const dragCounterRef = useRef(0);
  const fileDragActiveRef = useRef(false);

  // Track last shown rate limit warning to avoid spamming (show once per minute max)
  const lastRateLimitWarningRef = useRef<number>(0);

  const confirmDeletion = useDeletionConfirmation();
  const removingFilesRef = useRef(new Set<object>());
  const deleteFile = useMutation(api.fileStorage.deleteFile);
  const saveFile = useAction(api.fileActions.saveFile);
  const generateS3UploadUrlAction = useS3ActionDiagnostics(
    "upload",
    useAction(api.s3Actions.generateS3UploadUrlAction),
  );

  const shouldUseLocalDesktopAttachments =
    isTauriEnvironment() &&
    isAgentMode(mode) &&
    (sandboxPreference === "desktop" ||
      (desktopEnvironmentId !== undefined &&
        sandboxPreference === `desktop-environment:${desktopEnvironmentId}`));

  const applyUploadedFileUpdate = useCallback(
    (indexToUpdate: number, updates: Partial<UploadedFileState>) => {
      const target = uploadedFilesRef.current[indexToUpdate]?.file;
      if (!target) return;
      uploadedFilesRef.current = uploadedFilesRef.current.map((file, index) =>
        index === indexToUpdate ? { ...file, ...updates } : file,
      );
      updateUploadedFile(target, updates);
    },
    [updateUploadedFile],
  );

  // Helper to show rate limit warning (throttled to once per minute)
  const showRateLimitWarning = useCallback((rateLimit: RateLimitInfo) => {
    if (rateLimit.remaining > RATE_LIMIT_WARNING_THRESHOLD) {
      return;
    }

    const now = Date.now();
    const timeSinceLastWarning = now - lastRateLimitWarningRef.current;
    const ONE_MINUTE = 60 * 1000;

    if (timeSinceLastWarning < ONE_MINUTE) {
      return;
    }

    lastRateLimitWarningRef.current = now;

    // Calculate time until reset
    const resetMs = rateLimit.reset - now;
    const hours = Math.floor(resetMs / (1000 * 60 * 60));
    const minutes = Math.floor((resetMs % (1000 * 60 * 60)) / (1000 * 60));
    const timeString = hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;

    toast.warning(
      `You have ${rateLimit.remaining} file uploads remaining. Resets in ${timeString}.`,
    );
  }, []);

  // Helper function to check and validate files before processing
  const validateAndFilterFiles = useCallback(
    async (files: File[]): Promise<FileProcessingResult> => {
      const existingUploadedCount = uploadedFiles.length;
      const remainingSlots = maxFilesLimit - existingUploadedCount;

      if (remainingSlots <= 0) {
        return {
          validFiles: [],
          invalidFiles: [],
          truncated: false,
          processedCount: 0,
        };
      }

      // Validate each file (including image validation). Only admitted files
      // consume slots, so a rejected file never displaces a later valid one.
      const validFiles: File[] = [];
      const invalidFiles: string[] = [];
      let truncated = false;

      for (const file of files) {
        if (validFiles.length >= remainingSlots) {
          truncated = true;
          break;
        }

        // Basic validation (size, etc.)
        const basicValidation = validateFile(file, { mode });
        if (!basicValidation.valid) {
          invalidFiles.push(`${file.name}: ${basicValidation.error}`);
          continue;
        }

        // Provider-visible images should be decodable; larger Agent images are
        // staged into the sandbox instead of sent inline to the model.
        if (
          isImageFile(file) &&
          (mode !== "agent" || file.size <= MAX_IMAGE_SIZE)
        ) {
          const imageValidation = await validateImageFile(file);
          if (!imageValidation.valid) {
            invalidFiles.push(`${file.name}: ${imageValidation.error}`);
            continue;
          }
        }

        validFiles.push(file);
      }

      return {
        validFiles,
        invalidFiles,
        truncated,
        processedCount: validFiles.length,
      };
    },
    [uploadedFiles.length, maxFilesLimit, mode],
  );

  // Helper function to show feedback messages
  const showProcessingFeedback = useCallback(
    (result: FileProcessingResult, hasRemainingSlots: boolean = true) => {
      const messages: string[] = [];

      // Handle case where no slots are available
      if (!hasRemainingSlots) {
        toast.error(
          `Maximum ${maxFilesLimit} files allowed. Please remove some files before adding more.`,
        );
        return;
      }

      // Add truncation message
      if (result.truncated) {
        messages.push(
          formatFileLimitTruncation(result.processedCount, maxFilesLimit),
        );
      }

      // Add validation errors
      if (result.invalidFiles.length > 0) {
        messages.push(
          `Some files were invalid:\n${result.invalidFiles.join("\n")}`,
        );
      }

      // Show error messages if any
      if (messages.length > 0) {
        toast.error(messages.join("\n\n"));
      }
    },
    [maxFilesLimit],
  );

  // Upload file to S3 storage
  const uploadFileToS3 = useCallback(
    async (
      file: File,
      options: {
        fallbackLocalFile?: LocalDesktopFile & { path: string };
        expectedGeneratedTextAttachment?: {
          previousFileId?: string;
          previousTokens?: number;
          previousUploadedFile?: UploadedFileState;
        };
      } = {},
    ) => {
      let transfer = browserUploadTransfers.get(file);
      if (transfer?.running) return;
      transfer ??= {
        mode,
        controller: new AbortController(),
        running: false,
        retryable: false,
      };
      transfer.controller = new AbortController();
      transfer.running = true;
      transfer.retryable = false;
      browserUploadTransfers.set(file, transfer);
      activeTransfersRef.current.add(file);
      const uploadMode = transfer.mode;
      const { controller } = transfer;
      const { signal } = controller;
      const scope = uploadScopeRef.current;
      const scopeSignal = scope?.signal;
      const stopSignals = scopeSignal ? [signal, scopeSignal] : [signal];
      // The server rejects the reservation if its signed session differs.
      const expectedUploadScope = scope?.userId
        ? { userId: scope.userId, organizationId: scope.organizationId }
        : undefined;
      // No new PUT or save once the scope this reservation was signed for ends.
      const assertUploadScope = () => {
        scopeSignal?.throwIfAborted();
        const reserved = transfer?.reservationScope;
        if (
          reserved &&
          scope &&
          (reserved.userId !== scope.userId ||
            reserved.organizationId !== scope.organizationId)
        )
          throw new UploadScopeChangedError();
      };
      const getCurrentUploadIndex = () => {
        if (signal.aborted) return null;
        const index = uploadedFilesRef.current.findIndex(
          (item) => item.file === file,
        );
        return index >= 0 ? index : null;
      };

      try {
        logLocalAttachmentDebug("s3-upload-start", {
          fileName: file.name,
          mode: uploadMode,
          sandboxPreference,
        });

        // Step 1: Generate presigned S3 upload URL in the closest configured
        // storage region. Region lookup failure safely uses legacy storage.
        if (!transfer.reservation) {
          preferredStorageRegionPromiseRef.current ??=
            getPreferredFileStorageRegion();
          const [storageRegion, checksumSHA256] = await waitUnlessAborted(
            Promise.all([
              preferredStorageRegionPromiseRef.current,
              imageUploadChecksum(file),
            ]),
            stopSignals,
          );
          // Cancellation or a scope change stops this wait at once, even after
          // sending; the sent request still holds the queue until it settles.
          const reservation = await waitUnlessAborted(
            queueUploadReservation(() => {
              // The store drops a cleared attachment before this hook's passive
              // effects run, so check membership at the moment of sending.
              if (!getUploadedFiles().some((item) => item.file === file)) {
                controller.abort();
                return Promise.reject(signal.reason);
              }
              // A fresh reservation can be retried after Convex finishes
              // authenticating. Do not send it while the client is loading.
              if (convexAuthLoadingRef.current) {
                return Promise.reject(new ConvexAuthLoadingError());
              }
              return generateS3UploadUrlAction({
                fileName: file.name,
                contentType: file.type || "application/octet-stream",
                size: file.size,
                mode: uploadMode,
                ...(checksumSHA256 && { checksumSHA256 }),
                ...(storageRegion ? { storageRegion } : {}),
                ...(expectedUploadScope ? { expectedUploadScope } : {}),
              });
            }, stopSignals),
            stopSignals,
          );
          transfer.reservation = reservation;
          transfer.authLoadingRetry = undefined;
          transfer.reservationScope = scope
            ? { userId: scope.userId, organizationId: scope.organizationId }
            : undefined;
          scopeSignal?.throwIfAborted();
          if (reservation.rateLimit)
            showRateLimitWarning(reservation.rateLimit);
        }
        signal.throwIfAborted();
        assertUploadScope();
        const { uploadUrl, s3Key } = transfer.reservation;
        await putBrowserFile(file, uploadUrl, signal, scopeSignal);
        signal.throwIfAborted();
        assertUploadScope();

        // Step 3: Save file metadata to database with S3 key. A scope change
        // stops this wait; the old-scope file is left in place. Removal does
        // not, so the returned fileId can still be cleaned up below.
        const { url, fileId, tokens } = await waitUnlessAborted(
          saveFile({
            s3Key,
            name: file.name,
            mediaType: file.type,
            size: file.size,
            mode: uploadMode,
            ...(expectedUploadScope ? { expectedUploadScope } : {}),
          }),
          scopeSignal ? [scopeSignal] : [],
        );
        assertUploadScope();

        const currentUploadIndex = getCurrentUploadIndex();
        if (currentUploadIndex === null) {
          deleteFile({ fileId: fileId as Id<"files"> }).catch(console.error);
          return;
        }

        // Only check token limit for "ask" mode
        // In "agent" mode, files are accessed in sandbox, no token limit applies
        if (uploadMode === "ask") {
          const currentTotal = Math.max(
            0,
            getTotalTokens() -
              (options.expectedGeneratedTextAttachment?.previousTokens ?? 0),
          );
          const newTotal = currentTotal + tokens;

          const maxFileTokens = getMaxFileTokens(subscription);
          if (newTotal > maxFileTokens) {
            // Exceeds limit - delete file from storage and remove from upload list
            deleteFile({ fileId: fileId as Id<"files"> }).catch(console.error);
            const previousUploadedFile =
              options.expectedGeneratedTextAttachment?.previousUploadedFile;
            if (previousUploadedFile) {
              applyUploadedFileUpdate(currentUploadIndex, {
                ...restoredUpload(previousUploadedFile),
                error: `${file.name} exceeds the Ask mode token limit`,
              });
            } else {
              uploadedFilesRef.current = uploadedFilesRef.current.filter(
                (item) => item.file !== file,
              );
              removeUploadedFile(file);
            }

            toast.error(
              `${file.name} exceeds token limit (${newTotal.toLocaleString()}/${maxFileTokens.toLocaleString()} tokens). Tip: Switch to Agent mode to upload larger files.`,
            );
            return;
          }
        }

        // Set success state with tokens
        applyUploadedFileUpdate(currentUploadIndex, {
          tokens,
          error: undefined,
          retryable: false,
          uploading: false,
          uploaded: true,
          fileId,
          url,
        });

        const previousFileId =
          options.expectedGeneratedTextAttachment?.previousFileId;
        if (previousFileId && previousFileId !== fileId) {
          deleteFile({ fileId: previousFileId as Id<"files"> }).catch(
            console.error,
          );
        }
      } catch (error) {
        const currentUploadIndex = getCurrentUploadIndex();
        if (currentUploadIndex === null) {
          return;
        }

        // The account or organization changed, here or as signed on the server.
        if (
          scopeSignal?.aborted ||
          error instanceof UploadScopeChangedError ||
          getConvexErrorCode(error) === "UPLOAD_CONTEXT_CHANGED"
        ) {
          const previousUploadedFile =
            options.expectedGeneratedTextAttachment?.previousUploadedFile;
          applyUploadedFileUpdate(
            currentUploadIndex,
            previousUploadedFile
              ? {
                  ...previousUploadedFile,
                  uploading: false,
                  retryable: false,
                  error: UPLOAD_INTERRUPTED_STATE.error,
                }
              : UPLOAD_INTERRUPTED_STATE,
          );
          return;
        }

        if (
          getConvexErrorCode(error) === "FILE_UPLOAD_RATE_LIMIT" &&
          options.fallbackLocalFile
        ) {
          const fallbackFile = options.fallbackLocalFile;
          applyUploadedFileUpdate(currentUploadIndex, {
            file: {
              name: fallbackFile.name,
              type: fallbackFile.type,
              size: fallbackFile.size,
              lastModified: fallbackFile.lastModified,
            },
            uploading: false,
            uploaded: true,
            storage: "local-desktop",
            localAttachmentId:
              typeof crypto !== "undefined" && crypto.randomUUID
                ? crypto.randomUUID()
                : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
            localPath: fallbackFile.path,
            tokens: 0,
            error: undefined,
          });
          toast.warning(
            `${fallbackFile.name} was added for desktop Agent access. Cloud preview is temporarily limited.`,
          );
          return;
        }

        const authLoading = error instanceof ConvexAuthLoadingError;
        if (!authLoading && !isExpectedFileUploadError(error)) {
          console.error("Failed to upload file:", error);
        }

        // Extract error message from ConvexError or regular Error
        const errorMessage = (() => {
          if (error instanceof ConvexError) {
            const errorData = error.data as { message?: string };
            return errorData?.message || error.message || "Upload failed";
          }
          if (error instanceof Error) {
            return error.message;
          }
          return "Upload failed";
        })();

        const previousUploadedFile =
          options.expectedGeneratedTextAttachment?.previousUploadedFile;
        if (previousUploadedFile) {
          applyUploadedFileUpdate(currentUploadIndex, {
            ...restoredUpload(previousUploadedFile),
            error: errorMessage,
          });
          toast.error(errorMessage);
          return;
        }

        const currentItem = uploadedFilesRef.current[currentUploadIndex];
        transfer.retryable =
          (error instanceof UploadTransportError && error.retryable) ||
          // Only attachments the Retry action accepts keep their transfer.
          (authLoading &&
            scope !== null &&
            !currentItem.generatedSource &&
            !currentItem.generatedTextAttachment);
        if (authLoading && transfer.retryable && scope) {
          transfer.authLoadingRetry ??= {
            scope,
            fallbackLocalFile: options.fallbackLocalFile,
          };
        }
        // Update the upload state to error
        applyUploadedFileUpdate(currentUploadIndex, {
          uploading: false,
          uploaded: false,
          error: errorMessage,
          retryable: transfer.retryable,
        });

        toast.error(errorMessage);
      } finally {
        transfer.running = false;
        if (!transfer.retryable) browserUploadTransfers.delete(file);
        activeTransfersRef.current.delete(file);
      }
    },
    [
      generateS3UploadUrlAction,
      getUploadedFiles,
      saveFile,
      getTotalTokens,
      deleteFile,
      removeUploadedFile,
      applyUploadedFileUpdate,
      showRateLimitWarning,
      mode,
      sandboxPreference,
      subscription,
    ],
  );

  // Helper function to start file uploads
  const startFileUploads = useCallback(
    (
      files: File[],
      options: {
        generatedSource?: "pasted-text";
      } = {},
    ) => {
      files.forEach((selectedFile) => {
        const file = new File([selectedFile], selectedFile.name, {
          type: selectedFile.type,
          lastModified: selectedFile.lastModified,
        });
        const uploadedFile: UploadedFileState = {
          file,
          uploading: true,
          uploaded: false,
          storage: "s3",
          ...(options.generatedSource
            ? { generatedSource: options.generatedSource }
            : {}),
        };
        uploadedFilesRef.current = [...uploadedFilesRef.current, uploadedFile];
        addUploadedFile(uploadedFile);

        // Start upload in background
        void uploadFileToS3(file);
      });
    },
    [addUploadedFile, uploadFileToS3],
  );

  const processGeneratedPastedText = useCallback(
    async (content: string): Promise<boolean> => {
      const selectionSignal = uploadScopeRef.current?.signal;
      const existingUploadedCount = uploadedFiles.length;
      const remainingSlots = maxFilesLimit - existingUploadedCount;
      const hasRemainingSlots = remainingSlots > 0;
      if (!hasRemainingSlots) {
        toast.error(
          `Maximum ${maxFilesLimit} files allowed. Please remove some files before adding more.`,
        );
        return false;
      }

      const fileName = getGeneratedPasteFileName(uploadedFiles);
      const attachmentId = createGeneratedTextAttachmentId();
      const file = createGeneratedTextFile(content, fileName);
      const result = await validateAndFilterFiles([file]);
      if (selectionSignal?.aborted) return false;

      showProcessingFeedback(result, hasRemainingSlots);

      const validFile = result.validFiles[0];
      if (!validFile) {
        return false;
      }

      if (shouldUseLocalDesktopAttachments) {
        const localMetadata = await writeGeneratedTextAttachment(
          attachmentId,
          fileName,
          content,
          selectionSignal,
        );
        // A completed local write belongs to the original scope. Preserve its
        // contents without adding it to a draft under a different account.
        if (!localMetadata || selectionSignal?.aborted) {
          return false;
        }

        const localFile = createGeneratedTextLocalFile(localMetadata, fileName);
        const generatedUploadedFile: UploadedFileState = {
          file: localFile,
          uploading: false,
          uploaded: true,
          storage: "local-desktop",
          generatedSource: "pasted-text",
          generatedTextAttachmentId: attachmentId,
          localAttachmentId: attachmentId,
          localPath: localMetadata.path,
          tokens: 0,
          generatedTextAttachment: {
            id: attachmentId,
            content,
          },
        };

        uploadedFilesRef.current = [
          ...uploadedFilesRef.current,
          generatedUploadedFile,
        ];
        addUploadedFile(generatedUploadedFile);
        logLocalAttachmentDebug("generated-text-local-file-added", {
          fileName: localFile.name,
          size: localFile.size,
          hasLocalPath: Boolean(localMetadata.path),
        });
        return true;
      }

      const generatedUploadedFile: UploadedFileState = {
        file: validFile,
        uploading: true,
        uploaded: false,
        storage: "s3",
        generatedSource: "pasted-text",
        generatedTextAttachment: {
          id: attachmentId,
          content,
        },
      };

      uploadedFilesRef.current = [
        ...uploadedFilesRef.current,
        generatedUploadedFile,
      ];
      addUploadedFile(generatedUploadedFile);

      void uploadFileToS3(validFile);

      return true;
    },
    [
      addUploadedFile,
      maxFilesLimit,
      showProcessingFeedback,
      uploadFileToS3,
      uploadedFiles,
      validateAndFilterFiles,
      shouldUseLocalDesktopAttachments,
    ],
  );

  const startDesktopSelectedFiles = useCallback(
    (
      files: Array<
        | {
            storage: "local-desktop";
            file: LocalDesktopFile & { path: string };
          }
        | {
            storage: "s3";
            file: File;
            fallbackLocalFile?: LocalDesktopFile & { path: string };
          }
      >,
    ) => {
      files.forEach((entry) => {
        if (entry.storage === "s3") {
          const uploadedFile: UploadedFileState = {
            file: entry.file,
            uploading: true,
            uploaded: false,
            storage: "s3",
          };
          uploadedFilesRef.current = [
            ...uploadedFilesRef.current,
            uploadedFile,
          ];
          addUploadedFile(uploadedFile);
          void uploadFileToS3(entry.file, {
            fallbackLocalFile: entry.fallbackLocalFile,
          });
          return;
        }

        addUploadedFile({
          file: {
            name: entry.file.name,
            type: entry.file.type,
            size: entry.file.size,
            lastModified: entry.file.lastModified,
          },
          uploading: false,
          uploaded: true,
          storage: "local-desktop",
          localAttachmentId:
            typeof crypto !== "undefined" && crypto.randomUUID
              ? crypto.randomUUID()
              : `${Date.now()}-${Math.random().toString(36).slice(2)}`,
          localPath: entry.file.path,
          tokens: 0,
        });
        logLocalAttachmentDebug("local-file-added", {
          fileName: entry.file.name,
          mediaType: entry.file.type,
          size: entry.file.size,
          hasLocalPath: Boolean(entry.file.path),
        });
      });
    },
    [addUploadedFile, uploadFileToS3],
  );

  const processLocalDesktopPaths = useCallback(
    async (paths: string[], selectionSignal: AbortSignal | undefined) => {
      if (selectionSignal?.aborted) return;
      if (subscription === "free") {
        toast.error("Upgrade plan to upload files.");
        return;
      }

      const existingUploadedCount = uploadedFiles.length;
      const remainingSlots = maxFilesLimit - existingUploadedCount;
      if (remainingSlots <= 0) {
        toast.error(
          `Maximum ${maxFilesLimit} files allowed. Please remove some files before adding more.`,
        );
        return;
      }

      const selectedPaths = paths.slice(0, remainingSlots);
      if (paths.length > selectedPaths.length) {
        toast.error(
          formatFileLimitTruncation(selectedPaths.length, maxFilesLimit),
        );
      }

      const validFiles: Array<
        | {
            storage: "local-desktop";
            file: LocalDesktopFile & { path: string };
          }
        | {
            storage: "s3";
            file: File;
            fallbackLocalFile?: LocalDesktopFile & { path: string };
          }
      > = [];
      const invalidFiles: string[] = [];

      for (const path of selectedPaths) {
        if (selectionSignal?.aborted) return;
        let metadata: Awaited<ReturnType<typeof getLocalFileMetadata>>;
        try {
          metadata = await getLocalFileMetadata(path, selectionSignal);
        } catch (error) {
          if (selectionSignal?.aborted) return;
          logLocalAttachmentDebug("local-metadata-error", {
            fileName: getFilenameFromPath(path),
            error: error instanceof Error ? error.message : String(error),
          });
          invalidFiles.push(
            `${getFilenameFromPath(path)}: could not read file metadata`,
          );
          continue;
        }
        if (selectionSignal?.aborted) return;
        if (!metadata) {
          invalidFiles.push(
            `${getFilenameFromPath(path)}: could not read file metadata`,
          );
          continue;
        }

        const file = {
          path: metadata.path,
          name: metadata.name,
          type: metadata.mediaType || "application/octet-stream",
          size: metadata.size,
          lastModified: metadata.lastModified || Date.now(),
        };
        logLocalAttachmentDebug("local-metadata-read", {
          fileName: file.name,
          mediaType: file.type,
          size: file.size,
          hasLocalPath: Boolean(file.path),
        });
        const validation = validateFile(file, { mode });
        if (!validation.valid) {
          invalidFiles.push(`${file.name}: ${validation.error}`);
          continue;
        }

        if (isImageFile(file)) {
          if (isAgentMode(mode) && file.size > MAX_IMAGE_SIZE) {
            validFiles.push({ storage: "local-desktop", file });
            continue;
          }

          const localFileData = await readLocalFile(path, selectionSignal);
          if (selectionSignal?.aborted) return;
          if (!localFileData) {
            invalidFiles.push(`${file.name}: could not read image file`);
            continue;
          }
          const browserFile = fileFromBase64(
            localFileData.base64,
            localFileData.name,
            localFileData.mediaType || "application/octet-stream",
            localFileData.lastModified || Date.now(),
          );
          const imageValidation = await validateImageFile(browserFile);
          if (!imageValidation.valid) {
            invalidFiles.push(`${browserFile.name}: ${imageValidation.error}`);
            continue;
          }
          validFiles.push({
            storage: "s3",
            file: browserFile,
            fallbackLocalFile: file,
          });
          continue;
        }

        validFiles.push({ storage: "local-desktop", file });
      }

      if (selectionSignal?.aborted) return;
      if (invalidFiles.length > 0) {
        toast.error(`Some files were invalid:\n${invalidFiles.join("\n")}`);
      }
      if (validFiles.length > 0) {
        startDesktopSelectedFiles(validFiles);
      }
    },
    [
      subscription,
      uploadedFiles.length,
      maxFilesLimit,
      startDesktopSelectedFiles,
      mode,
    ],
  );

  // Unified file processing function
  const processFiles = useCallback(
    async (
      files: File[],
      options: {
        generatedSource?: "pasted-text";
      } = {},
    ): Promise<boolean> => {
      // Check if user has pro plan for file uploads
      if (subscription === "free") {
        toast.error("Upgrade plan to upload files.");
        return false;
      }

      // Validation can wait for image decoding. A selection must still belong
      // to the sign-in scope that admitted it when we add it to the draft.
      const selectionSignal = uploadScopeRef.current?.signal;
      const result = await validateAndFilterFiles(files);
      if (selectionSignal?.aborted) return false;

      // Check if we have slots available
      const existingUploadedCount = uploadedFiles.length;
      const remainingSlots = maxFilesLimit - existingUploadedCount;
      const hasRemainingSlots = remainingSlots > 0;

      // Show feedback messages
      showProcessingFeedback(result, hasRemainingSlots);

      // Start uploads for valid files
      if (result.validFiles.length > 0 && hasRemainingSlots) {
        startFileUploads(result.validFiles, options);
        return true;
      }

      return false;
    },
    [
      subscription,
      validateAndFilterFiles,
      showProcessingFeedback,
      startFileUploads,
      uploadedFiles.length,
      maxFilesLimit,
    ],
  );

  const handleFileUploadEvent = async (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const pickerSignal = webPickerSignalRef.current;
    webPickerSignalRef.current = undefined;
    const selectedFiles = event.target.files;
    if (!selectedFiles || selectedFiles.length === 0) return;

    if (!pickerSignal?.aborted) {
      await processFiles(Array.from(selectedFiles));
    }

    // Clear the input
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
  };

  const handleRemoveFile = async (indexToRemove: number) => {
    const uploadedFile = uploadedFilesRef.current[indexToRemove];
    if (
      !uploadedFile ||
      uploadedFile.removing ||
      removingFilesRef.current.has(uploadedFile.file)
    )
      return;
    removingFilesRef.current.add(uploadedFile.file);
    updateUploadedFile(uploadedFile.file, { removing: true });
    const matchesAttachment = (item: UploadedFileState) =>
      item.file === uploadedFile.file ||
      (uploadedFile.generatedTextAttachment !== undefined &&
        item.generatedTextAttachment?.id ===
          uploadedFile.generatedTextAttachment.id);
    try {
      if (uploadedFile.fileId && uploadedFile.storage !== "local-desktop") {
        const fileId = uploadedFile.fileId as Id<"files">;
        await confirmDeletion(
          () => deleteFile({ fileId }),
          { fileId },
          "Removing file…",
        );
      }
      if (
        uploadedFile.storage === "local-desktop" &&
        uploadedFile.generatedSource === "pasted-text"
      ) {
        const attachmentId =
          uploadedFile.generatedTextAttachment?.id ||
          uploadedFile.generatedTextAttachmentId ||
          uploadedFile.localAttachmentId;
        if (attachmentId && isTauriEnvironment()) {
          const removed = await removeGeneratedTextAttachment(
            attachmentId,
            uploadedFile.file.name,
          );
          if (!removed)
            throw new Error("Failed to remove pasted text attachment");
        }
      }
      // A replacement may finish while the previous stored file is deleted.
      const currentFile = uploadedFilesRef.current.find(matchesAttachment);
      if (
        currentFile?.fileId &&
        currentFile.fileId !== uploadedFile.fileId &&
        currentFile.storage !== "local-desktop"
      ) {
        const fileId = currentFile.fileId as Id<"files">;
        await confirmDeletion(
          () => deleteFile({ fileId }),
          { fileId },
          "Removing file…",
        );
      }
      if (uploadedFile.file instanceof File)
        browserUploadTransfers.get(uploadedFile.file)?.controller.abort();
      const currentIndex =
        uploadedFilesRef.current.findIndex(matchesAttachment);
      if (currentIndex !== -1) {
        const target = uploadedFilesRef.current[currentIndex].file;
        if (target instanceof File)
          browserUploadTransfers.get(target)?.controller.abort();
        uploadedFilesRef.current = uploadedFilesRef.current.filter(
          (item) => !matchesAttachment(item),
        );
        removeUploadedFile(target);
      }
    } catch (error) {
      console.error("Failed to delete file from storage:", error);
      toast.error(
        error instanceof Error
          ? error.message
          : "Failed to delete file from storage",
      );
    } finally {
      removingFilesRef.current.delete(uploadedFile.file);
      const remainingFile = uploadedFilesRef.current.find(matchesAttachment);
      if (remainingFile)
        updateUploadedFile(remainingFile.file, { removing: false });
    }
  };

  const handleRetryFile = (index: number) => {
    const item = uploadedFilesRef.current[index];
    if (
      !item ||
      !(item.file instanceof File) ||
      item.generatedSource ||
      item.generatedTextAttachment ||
      !item.retryable ||
      item.uploading
    )
      return;
    const transfer = browserUploadTransfers.get(item.file);
    if (!transfer?.retryable || transfer.running) return;
    const deferred = transfer.authLoadingRetry;
    const scope = uploadScopeRef.current;
    if (
      deferred &&
      (deferred.scope.signal.aborted ||
        deferred.scope.userId !== scope?.userId ||
        deferred.scope.organizationId !== scope?.organizationId)
    ) {
      browserUploadTransfers.delete(item.file);
      applyUploadedFileUpdate(index, UPLOAD_INTERRUPTED_STATE);
      return;
    }
    applyUploadedFileUpdate(index, {
      error: undefined,
      retryable: false,
      uploading: true,
      uploaded: false,
    });
    void uploadFileToS3(item.file, {
      fallbackLocalFile: deferred?.fallbackLocalFile,
    });
  };

  const handleUpdateGeneratedTextFile = useCallback(
    (indexToUpdate: number, content: string) => {
      const uploadedFile = uploadedFilesRef.current[indexToUpdate];
      const generatedTextAttachment = uploadedFile?.generatedTextAttachment;

      if (!uploadedFile || !generatedTextAttachment) {
        return;
      }

      if (
        content === generatedTextAttachment.content &&
        uploadedFile.uploaded &&
        !uploadedFile.uploading &&
        !uploadedFile.error
      ) {
        return;
      }

      const nextFile = createGeneratedTextFile(content, uploadedFile.file.name);
      const previousFileId =
        uploadedFile.storage !== "local-desktop"
          ? uploadedFile.fileId
          : undefined;
      const previousTokens = uploadedFile.tokens;

      if (uploadedFile.storage === "local-desktop") {
        const generatedTextAttachmentId =
          generatedTextAttachment.id ||
          uploadedFile.generatedTextAttachmentId ||
          uploadedFile.localAttachmentId;
        if (!generatedTextAttachmentId) {
          return;
        }

        const getCurrentLocalTextIndex = () =>
          uploadedFilesRef.current.findIndex((currentFile) => {
            const currentGeneratedId =
              currentFile.generatedTextAttachment?.id ||
              currentFile.generatedTextAttachmentId ||
              currentFile.localAttachmentId;

            return (
              currentGeneratedId === generatedTextAttachmentId &&
              currentFile.generatedTextAttachment?.content === content
            );
          });

        const pendingUploadedFile: UploadedFileState = {
          ...uploadedFile,
          file: {
            name: uploadedFile.file.name,
            type: uploadedFile.file.type || TEXT_PLAIN_MEDIA_TYPE,
            size: nextFile.size,
            lastModified: nextFile.lastModified,
          },
          uploading: true,
          uploaded: false,
          error: undefined,
          storage: "local-desktop",
          generatedSource: "pasted-text",
          generatedTextAttachmentId,
          localAttachmentId:
            uploadedFile.localAttachmentId || generatedTextAttachmentId,
          tokens: 0,
          generatedTextAttachment: {
            id: generatedTextAttachmentId,
            content,
          },
        };

        applyUploadedFileUpdate(indexToUpdate, pendingUploadedFile);

        // A scope change stops the UI wait for this exact entry. The write
        // can still settle on disk without publishing a new draft receipt.
        const selectionSignal = uploadScopeRef.current?.signal;
        const interruptPendingEdit = () => {
          const pendingFile = pendingUploadedFile.file;
          uploadedFilesRef.current = uploadedFilesRef.current.map(
            (currentFile) =>
              currentFile.file === pendingFile
                ? { ...currentFile, ...UPLOAD_INTERRUPTED_STATE }
                : currentFile,
          );
          updateUploadedFile(pendingFile, UPLOAD_INTERRUPTED_STATE);
        };

        void waitUnlessAborted(
          writeGeneratedTextAttachment(
            generatedTextAttachmentId,
            uploadedFile.file.name,
            content,
            selectionSignal,
          ),
          selectionSignal ? [selectionSignal] : [],
        )
          .then((localMetadata) => {
            if (selectionSignal?.aborted) {
              interruptPendingEdit();
              return;
            }
            const currentIndex = getCurrentLocalTextIndex();
            if (currentIndex < 0) {
              return;
            }

            if (!localMetadata) {
              applyUploadedFileUpdate(currentIndex, {
                ...uploadedFile,
                error: "Failed to save pasted text locally",
              });
              return;
            }

            const updatedUploadedFile: UploadedFileState = {
              ...pendingUploadedFile,
              file: createGeneratedTextLocalFile(
                localMetadata,
                uploadedFile.file.name,
              ),
              uploading: false,
              uploaded: true,
              localPath: localMetadata.path,
              tokens: 0,
            };

            applyUploadedFileUpdate(currentIndex, updatedUploadedFile);
          })
          .catch((error) => {
            if (selectionSignal?.aborted) {
              interruptPendingEdit();
              return;
            }
            console.error("Failed to update local generated text file:", error);
            const currentIndex = getCurrentLocalTextIndex();
            if (currentIndex >= 0) {
              applyUploadedFileUpdate(currentIndex, {
                ...uploadedFile,
                error: "Failed to save pasted text locally",
              });
            }
            toast.error("Failed to save pasted text locally");
          });
        return;
      }

      const updatedUploadedFile: UploadedFileState = {
        ...uploadedFile,
        file: nextFile,
        uploading: true,
        uploaded: false,
        error: undefined,
        storage: "s3",
        generatedSource: "pasted-text",
        fileId: previousFileId,
        tokens: previousTokens,
        generatedTextAttachment: {
          id: generatedTextAttachment.id,
          content,
        },
      };

      applyUploadedFileUpdate(indexToUpdate, updatedUploadedFile);

      void uploadFileToS3(nextFile, {
        expectedGeneratedTextAttachment: {
          previousFileId,
          previousTokens,
          previousUploadedFile: uploadedFile,
        },
      });
    },
    [applyUploadedFileUpdate, updateUploadedFile, uploadFileToS3],
  );

  const handleAttachClick = (source: "camera" | "files" = "files") => {
    const isTauri = isTauriEnvironment();
    logLocalAttachmentDebug("attach-click", {
      isTauri,
      mode,
      sandboxPreference,
      shouldUseLocalDesktopAttachments,
    });

    if (shouldUseLocalDesktopAttachments) {
      const selectionSignal = uploadScopeRef.current?.signal;
      pickLocalFiles(selectionSignal)
        .then(async (paths) => {
          logLocalAttachmentDebug("local-picker-result", {
            selectedCount: paths.length,
          });
          if (paths.length > 0) {
            await processLocalDesktopPaths(paths, selectionSignal);
          }
        })
        .catch((error) => {
          if (selectionSignal?.aborted) return;
          logLocalAttachmentDebug("local-picker-error", {
            error: error instanceof Error ? error.message : String(error),
          });
          toast.error("Failed to open file picker");
        });
      return;
    }
    const input = fileInputRef.current;
    if (!input) return;
    // Configure every opening so Camera cannot restrict a later Files picker.
    input.accept = source === "files" ? "" : "image/*";
    input.multiple = source !== "camera";
    if (source === "camera") {
      input.setAttribute("capture", "environment");
    } else {
      input.removeAttribute("capture");
    }
    webPickerSignalRef.current = uploadScopeRef.current?.signal;
    input.click();
  };

  const handlePastedTextAttachment = useCallback(
    async (text: string): Promise<boolean> => {
      if (subscription === "free" || !isAgentMode(mode) || !text.trim()) {
        return false;
      }

      const started = await processGeneratedPastedText(text);
      if (started) {
        toast.info("Pasted text added as an attachment");
      }
      return started;
    },
    [mode, processGeneratedPastedText, subscription],
  );

  const handlePasteEvent = async (event: ClipboardEvent): Promise<boolean> => {
    const items = event.clipboardData?.items;
    const pastedText = getClipboardPlainText(event);

    if (
      pastedText.length >= PASTED_TEXT_ATTACHMENT_MIN_CHARS &&
      !pastedText.trim()
    ) {
      event.preventDefault();
      toast.info("No readable text was added from the paste.");
      return true;
    }

    if (
      subscription !== "free" &&
      isAgentMode(mode) &&
      pastedText.length >= PASTED_TEXT_ATTACHMENT_MIN_CHARS &&
      (!items || Array.from(items).every((item) => item.kind !== "file"))
    ) {
      event.preventDefault();
      await handlePastedTextAttachment(pastedText);
      return true;
    }

    if (!items) return false;

    const files: File[] = [];

    // Extract files from clipboard
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) {
          files.push(file);
        }
      }
    }

    if (files.length === 0) return false;

    // Prevent default paste behavior to avoid pasting file names as text
    event.preventDefault();

    await processFiles(files);
    return true;
  };

  // Helper to get all uploaded file message parts for sending
  const getUploadedFileMessageParts = () => {
    return uploadedFiles
      .map(createFileMessagePartFromUploadedFile)
      .filter((part): part is NonNullable<typeof part> => part !== null);
  };

  // Helper to check if all files have finished uploading
  const allFilesUploaded = () => {
    return (
      uploadedFiles.length > 0 &&
      uploadedFiles.every((file) => file.uploaded && !file.uploading)
    );
  };

  // Helper to check if any files are currently uploading
  const anyFilesUploading = () => {
    return uploadedFiles.some((file) => file.uploading);
  };

  // Drag and drop event handlers
  const handleDragEnter = useCallback((e: DragEvent) => {
    if (!hasFileDragData(e.dataTransfer)) return;

    e.preventDefault();
    e.stopPropagation();

    fileDragActiveRef.current = true;
    dragCounterRef.current++;

    setShowDragOverlay(true);
  }, []);

  const handleDragLeave = useCallback((e: DragEvent) => {
    if (!fileDragActiveRef.current && !hasFileDragData(e.dataTransfer)) return;

    e.preventDefault();
    e.stopPropagation();

    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);

    if (dragCounterRef.current === 0) {
      fileDragActiveRef.current = false;
      setShowDragOverlay(false);
      setIsDragOver(false);
    }
  }, []);

  const handleDragOver = useCallback((e: DragEvent) => {
    if (!fileDragActiveRef.current && !hasFileDragData(e.dataTransfer)) return;

    e.preventDefault();
    e.stopPropagation();

    if (e.dataTransfer) {
      e.dataTransfer.dropEffect = "copy";
    }

    setIsDragOver(true);
  }, []);

  const handleDrop = useCallback(
    async (e: DragEvent) => {
      if (!fileDragActiveRef.current && !hasFileDragData(e.dataTransfer)) {
        return;
      }

      e.preventDefault();
      e.stopPropagation();

      // Reset drag state
      fileDragActiveRef.current = false;
      setShowDragOverlay(false);
      setIsDragOver(false);
      dragCounterRef.current = 0;

      const files = e.dataTransfer?.files;
      if (!files || files.length === 0) return;

      await processFiles(Array.from(files));
    },
    [processFiles],
  );

  return {
    fileInputRef,
    handleFileUploadEvent,
    handleRemoveFile,
    handleRetryFile,
    handleUpdateGeneratedTextFile,
    handleAttachClick,
    handlePasteEvent,
    handlePastedTextAttachment,
    getUploadedFileMessageParts,
    allFilesUploaded,
    anyFilesUploading,
    getTotalTokens,
    // Drag and drop state and handlers
    isDragOver,
    showDragOverlay,
    handleDragEnter,
    handleDragLeave,
    handleDragOver,
    handleDrop,
  };
};
