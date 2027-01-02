import { Button } from "@/components/ui/button";
import {
  ChevronRight,
  X,
  File as FileIcon,
  FileText,
  Loader2,
} from "lucide-react";
import { useEffect, useState, useCallback, useRef } from "react";
import Image from "next/image";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import {
  canPreviewImageInline,
  fileToBase64,
  formatFileSize,
} from "@/lib/utils/file-utils";
import { ImageViewer } from "./ImageViewer";
import { FileContentViewer } from "./FileContentViewer";
import {
  FileUploadPreviewProps,
  FilePreview,
  LocalDesktopFile,
} from "@/types/file";
import { PASTED_TEXT_INLINE_RESTORE_MAX_CHARS } from "@/lib/utils/pasted-text-attachments";

const isBrowserFile = (file: File | LocalDesktopFile): file is File =>
  typeof globalThis.File !== "undefined" && file instanceof globalThis.File;

const canUseObjectUrls = () =>
  typeof URL !== "undefined" &&
  typeof URL.createObjectURL === "function" &&
  typeof URL.revokeObjectURL === "function";

const GENERATED_TEXT_SAVE_DEBOUNCE_MS = 600;
export const FileUploadPreview = ({
  uploadedFiles,
  onRemoveFile,
  onRetryFile,
  onUpdateGeneratedTextFile,
  onShowGeneratedTextInField,
  generatedTextAttachmentsAvailable = true,
}: FileUploadPreviewProps) => {
  const [removingFile, setRemovingFile] = useState<
    File | LocalDesktopFile | null
  >(null);
  const removalPendingRef = useRef(false);
  const [filePreviews, setFilePreviews] = useState<FilePreview[]>([]);
  const [selectedImage, setSelectedImage] = useState<{
    src: string;
    alt: string;
  } | null>(null);
  const [editingTextAttachmentId, setEditingTextAttachmentId] = useState<
    string | null
  >(null);
  const [draftTextContent, setDraftTextContent] = useState("");
  const [hasPendingTextSave, setHasPendingTextSave] = useState(false);
  const textSaveTimeoutRef = useRef<number | null>(null);
  const draftTextContentRef = useRef("");
  const editingTextAttachmentIdRef = useRef<string | null>(null);
  const hasPendingTextSaveRef = useRef(false);
  const onUpdateGeneratedTextFileRef = useRef(onUpdateGeneratedTextFile);
  const uploadedFilesRef = useRef(uploadedFiles);
  const [selectedFile, setSelectedFile] = useState<{
    file: File | LocalDesktopFile;
    name: string;
    fileId?: string;
    localPath?: string;
  } | null>(null);

  // Map browser File instances to object URLs (revoked on removal / unmount).
  const objectUrlCache = useRef<Map<File, string>>(new Map());
  // Fallback base64 cache for environments without URL.createObjectURL (e.g. jsdom).
  const fallbackPreviewCache = useRef<Map<File, string>>(new Map());
  // A replacement URL gets another chance to load.
  const [failedPreviewUrls, setFailedPreviewUrls] = useState<
    ReadonlySet<string>
  >(() => new Set());

  const handlePreviewError = useCallback((url: string) => {
    setFailedPreviewUrls((current) =>
      current.has(url) ? current : new Set(current).add(url),
    );
    setSelectedImage((current) => (current?.src === url ? null : current));
  }, []);

  const activeTextFile =
    uploadedFiles.find(
      (uploadedFile) =>
        uploadedFile.generatedTextAttachment?.id === editingTextAttachmentId,
    ) || null;
  const activeGeneratedText = activeTextFile?.generatedTextAttachment;

  const saveGeneratedTextFile = useCallback(
    (attachmentId: string, content: string) => {
      const updateGeneratedTextFile = onUpdateGeneratedTextFileRef.current;
      if (!updateGeneratedTextFile) return;

      const currentIndex = uploadedFilesRef.current.findIndex(
        (uploadedFile) =>
          uploadedFile.generatedTextAttachment?.id === attachmentId,
      );
      if (currentIndex !== -1) {
        updateGeneratedTextFile(currentIndex, content);
      }
      hasPendingTextSaveRef.current = false;
      setHasPendingTextSave(false);
    },
    [],
  );

  const clearTextSaveTimeout = useCallback(() => {
    if (textSaveTimeoutRef.current !== null) {
      window.clearTimeout(textSaveTimeoutRef.current);
      textSaveTimeoutRef.current = null;
    }
  }, []);

  const flushPendingTextSave = useCallback(() => {
    const attachmentId = editingTextAttachmentIdRef.current;
    if (attachmentId === null || !hasPendingTextSaveRef.current) return;
    clearTextSaveTimeout();
    saveGeneratedTextFile(attachmentId, draftTextContentRef.current);
  }, [clearTextSaveTimeout, saveGeneratedTextFile]);

  const openTextEditor = useCallback(
    (index: number) => {
      const generatedText = uploadedFiles[index]?.generatedTextAttachment;
      if (!generatedText || !onUpdateGeneratedTextFile) return;

      clearTextSaveTimeout();
      setEditingTextAttachmentId(generatedText.id);
      editingTextAttachmentIdRef.current = generatedText.id;
      setDraftTextContent(generatedText.content);
      draftTextContentRef.current = generatedText.content;
      hasPendingTextSaveRef.current = false;
      setHasPendingTextSave(false);
    },
    [clearTextSaveTimeout, onUpdateGeneratedTextFile, uploadedFiles],
  );

  const handleTextEditorOpenChange = useCallback(
    (open: boolean) => {
      if (open) return;
      flushPendingTextSave();
      setEditingTextAttachmentId(null);
      editingTextAttachmentIdRef.current = null;
      hasPendingTextSaveRef.current = false;
      setHasPendingTextSave(false);
    },
    [flushPendingTextSave],
  );

  const handleDraftTextChange = useCallback(
    (value: string) => {
      if (editingTextAttachmentId === null) return;

      setDraftTextContent(value);
      draftTextContentRef.current = value;
      hasPendingTextSaveRef.current = true;
      setHasPendingTextSave(true);
      clearTextSaveTimeout();

      textSaveTimeoutRef.current = window.setTimeout(() => {
        textSaveTimeoutRef.current = null;
        saveGeneratedTextFile(editingTextAttachmentId, value);
      }, GENERATED_TEXT_SAVE_DEBOUNCE_MS);
    },
    [clearTextSaveTimeout, editingTextAttachmentId, saveGeneratedTextFile],
  );

  const handleRemoveUploadedFile = useCallback(
    async (index: number) => {
      if (removalPendingRef.current) return;
      removalPendingRef.current = true;
      const removedFile = uploadedFiles[index]?.file;
      setRemovingFile(removedFile ?? null);
      if (removedFile) {
        setSelectedFile((current) =>
          current?.file === removedFile ? null : current,
        );
      }
      const removedAttachmentId =
        uploadedFiles[index]?.generatedTextAttachment?.id;
      if (removedAttachmentId === editingTextAttachmentId) {
        clearTextSaveTimeout();
        setEditingTextAttachmentId(null);
        editingTextAttachmentIdRef.current = null;
        hasPendingTextSaveRef.current = false;
        setHasPendingTextSave(false);
      }
      try {
        await onRemoveFile(index);
      } finally {
        removalPendingRef.current = false;
        setRemovingFile(null);
      }
    },
    [
      clearTextSaveTimeout,
      editingTextAttachmentId,
      onRemoveFile,
      uploadedFiles,
    ],
  );

  const handleShowGeneratedTextInField = useCallback(
    (index: number, content: string) => {
      if (
        !onShowGeneratedTextInField ||
        content.length > PASTED_TEXT_INLINE_RESTORE_MAX_CHARS
      ) {
        return;
      }

      clearTextSaveTimeout();
      hasPendingTextSaveRef.current = false;
      setHasPendingTextSave(false);
      onShowGeneratedTextInField(index, content);
      setEditingTextAttachmentId(null);
      editingTextAttachmentIdRef.current = null;
    },
    [clearTextSaveTimeout, onShowGeneratedTextInField],
  );

  useEffect(() => {
    let cancelled = false;
    function showPreviews(previews: FilePreview[]) {
      setFilePreviews(previews);
      setFailedPreviewUrls((current) => {
        if (!current.size) return current;
        const retained = new Set<string>();
        for (const { preview } of previews) {
          if (preview && current.has(preview)) retained.add(preview);
        }
        return retained.size === current.size ? current : retained;
      });
    }
    const activeImageFiles = new Set<File>();

    if (uploadedFiles && uploadedFiles.length > 0) {
      for (const uploadedFile of uploadedFiles) {
        if (
          canPreviewImageInline(
            uploadedFile.file.type,
            uploadedFile.file.name,
          ) &&
          isBrowserFile(uploadedFile.file)
        ) {
          activeImageFiles.add(uploadedFile.file);
        }
      }
    }

    // Revoke object URLs and evict fallback previews for removed files.
    const revokedUrls = new Set<string>();
    for (const [cachedFile, url] of objectUrlCache.current.entries()) {
      if (!activeImageFiles.has(cachedFile)) {
        if (
          typeof URL !== "undefined" &&
          typeof URL.revokeObjectURL === "function"
        ) {
          URL.revokeObjectURL(url);
        }
        revokedUrls.add(url);
        objectUrlCache.current.delete(cachedFile);
      }
    }
    if (revokedUrls.size > 0) {
      setSelectedImage((current) =>
        current && revokedUrls.has(current.src) ? null : current,
      );
    }
    for (const cachedFile of fallbackPreviewCache.current.keys()) {
      if (!activeImageFiles.has(cachedFile)) {
        fallbackPreviewCache.current.delete(cachedFile);
      }
    }

    if (!uploadedFiles || uploadedFiles.length === 0) {
      showPreviews([]);
      return;
    }

    if (canUseObjectUrls()) {
      const previews: FilePreview[] = uploadedFiles.map((uploadedFile) => {
        const preview: FilePreview = {
          file: uploadedFile.file,
          loading: false,
          uploading: uploadedFile.uploading,
          uploaded: uploadedFile.uploaded,
          error: uploadedFile.error,
        };

        if (
          isBrowserFile(uploadedFile.file) &&
          activeImageFiles.has(uploadedFile.file)
        ) {
          let objectUrl = objectUrlCache.current.get(uploadedFile.file);
          if (!objectUrl) {
            objectUrl = URL.createObjectURL(uploadedFile.file);
            objectUrlCache.current.set(uploadedFile.file, objectUrl);
          }
          preview.preview = objectUrl;
        }

        return preview;
      });
      showPreviews(previews);
      return;
    }

    const loadPreviews = async () => {
      const previews: FilePreview[] = [];

      for (const uploadedFile of uploadedFiles) {
        const preview: FilePreview = {
          file: uploadedFile.file,
          loading: false,
          uploading: uploadedFile.uploading,
          uploaded: uploadedFile.uploaded,
          error: uploadedFile.error,
        };

        if (
          isBrowserFile(uploadedFile.file) &&
          activeImageFiles.has(uploadedFile.file)
        ) {
          const cachedPreview = fallbackPreviewCache.current.get(
            uploadedFile.file,
          );

          if (cachedPreview) {
            preview.preview = cachedPreview;
          } else {
            preview.loading = true;
            try {
              const base64Preview = await fileToBase64(uploadedFile.file);
              if (!cancelled) {
                preview.preview = base64Preview;
                fallbackPreviewCache.current.set(
                  uploadedFile.file,
                  base64Preview,
                );
              }
            } catch (error) {
              console.error("Error converting file to base64:", error);
            }
            preview.loading = false;
          }
        }

        previews.push(preview);
      }

      if (!cancelled) showPreviews(previews);
    };

    void loadPreviews();

    return () => {
      cancelled = true;
    };
  }, [uploadedFiles]);

  useEffect(() => {
    const objectUrls = objectUrlCache.current;
    const fallbackPreviews = fallbackPreviewCache.current;
    return () => {
      for (const url of objectUrls.values()) {
        if (
          typeof URL !== "undefined" &&
          typeof URL.revokeObjectURL === "function"
        ) {
          URL.revokeObjectURL(url);
        }
      }
      objectUrls.clear();
      fallbackPreviews.clear();
    };
  }, []);

  useEffect(() => {
    onUpdateGeneratedTextFileRef.current = onUpdateGeneratedTextFile;
  }, [onUpdateGeneratedTextFile]);

  useEffect(() => {
    uploadedFilesRef.current = uploadedFiles;
  }, [uploadedFiles]);

  useEffect(() => {
    return () => {
      const attachmentId = editingTextAttachmentIdRef.current;
      const updateGeneratedTextFile = onUpdateGeneratedTextFileRef.current;
      if (
        attachmentId !== null &&
        hasPendingTextSaveRef.current &&
        updateGeneratedTextFile
      ) {
        const currentIndex = uploadedFilesRef.current.findIndex(
          (uploadedFile) =>
            uploadedFile.generatedTextAttachment?.id === attachmentId,
        );
        if (currentIndex !== -1) {
          updateGeneratedTextFile(currentIndex, draftTextContentRef.current);
        }
      }
      clearTextSaveTimeout();
    };
  }, [clearTextSaveTimeout]);

  if (!uploadedFiles || uploadedFiles.length === 0) {
    return null;
  }

  const hasMultipleFiles = uploadedFiles.length > 1;

  const handleImageClick = (preview: string, fileName: string) => {
    setSelectedImage({ src: preview, alt: fileName });
  };

  const handleFileClick = (
    file: File | LocalDesktopFile,
    fileName: string,
    fileId?: string,
    localPath?: string,
  ) => {
    setSelectedFile({ file, name: fileName, fileId, localPath });
  };

  return (
    <>
      <div className="flex flex-col gap-3 rounded-t-[22px] transition-all relative bg-input-chat py-3 shadow-[0px_12px_32px_0px_rgba(0,0,0,0.02)] border border-black/8 dark:border-border border-b-0">
        <div className="w-full">
          <div className="no-scrollbar horizontal-scroll-fade-mask flex flex-nowrap gap-2 overflow-x-auto px-2.5 [--edge-fade-distance:1rem]">
            {filePreviews.map((filePreview) => {
              const index = uploadedFiles.findIndex(
                (item) => item.file === filePreview.file,
              );
              if (index < 0) return null;
              const uploadedFile = uploadedFiles[index];
              const generatedText = uploadedFile?.generatedTextAttachment;
              const isGeneratedPastedText = Boolean(
                generatedText ||
                uploadedFile?.generatedSource === "pasted-text",
              );
              const isUnavailableGeneratedText = Boolean(
                isGeneratedPastedText && uploadedFile?.unavailable,
              );
              const canEditGeneratedText = Boolean(
                generatedText && onUpdateGeneratedTextFile,
              );
              const previewFailed =
                filePreview.preview &&
                failedPreviewUrls.has(filePreview.preview);
              const showsInlineImage =
                !previewFailed &&
                canPreviewImageInline(
                  filePreview.file.type,
                  filePreview.file.name,
                );
              const canShowGeneratedTextInField = Boolean(
                generatedText &&
                onShowGeneratedTextInField &&
                generatedText.content.length <=
                  PASTED_TEXT_INLINE_RESTORE_MAX_CHARS,
              );

              return (
                <div
                  key={`${filePreview.file.name}-${index}`}
                  className="group text-token-text-primary relative inline-block max-w-full shrink-0 text-sm"
                  data-testid="attached-file"
                >
                  <div
                    className={`relative overflow-hidden border rounded-2xl ${
                      filePreview.error
                        ? "border-red-500 border-2 bg-red-50 dark:bg-red-950/20"
                        : isGeneratedPastedText
                          ? "bg-input-chat border-border/80"
                          : showsInlineImage
                            ? "bg-background"
                            : "bg-primary"
                    }`}
                  >
                    <div
                      className={
                        showsInlineImage &&
                        (filePreview.preview ||
                          filePreview.loading ||
                          filePreview.error)
                          ? filePreview.error
                            ? "size-[100px]"
                            : hasMultipleFiles
                              ? "h-14.5 w-14.5"
                              : "size-[min(9rem,25dvh)]"
                          : ""
                      }
                    >
                      {filePreview.loading && !filePreview.preview ? (
                        <div className="h-full w-full flex items-center justify-center bg-muted">
                          <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-foreground"></div>
                        </div>
                      ) : isGeneratedPastedText ? (
                        <div
                          className="relative w-72 max-w-full p-2"
                          title={`Text · ${formatFileSize(filePreview.file.size)}`}
                        >
                          <button
                            type="button"
                            className="flex w-full flex-row items-start gap-2 rounded-xl pr-7 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                            onClick={() => openTextEditor(index)}
                            disabled={!canEditGeneratedText}
                            aria-label={`Open ${filePreview.file.name}`}
                          >
                            <div
                              className={`relative h-10 w-10 shrink-0 overflow-hidden rounded-lg flex items-center justify-center ${
                                filePreview.error
                                  ? "bg-red-500"
                                  : "bg-black/70 dark:bg-black/80"
                              }`}
                            >
                              {filePreview.uploading ? (
                                <Loader2 className="h-6 w-6 text-white animate-spin" />
                              ) : (
                                <FileText className="h-6 w-6 text-white" />
                              )}
                            </div>
                            <div className="min-w-0 flex-1 overflow-hidden pb-5">
                              <div
                                dir="auto"
                                className="truncate font-semibold text-sm"
                              >
                                {filePreview.file.name}
                              </div>
                            </div>
                          </button>

                          <div
                            className={`absolute bottom-2 left-14 right-8 flex min-w-0 items-center gap-1 truncate text-xs ${
                              filePreview.error
                                ? "font-medium text-red-600 dark:text-red-400"
                                : "text-muted-foreground"
                            }`}
                          >
                            {isUnavailableGeneratedText ? (
                              "Unavailable on this device"
                            ) : filePreview.error ? (
                              "Upload failed"
                            ) : !generatedTextAttachmentsAvailable ? (
                              <>
                                <span className="shrink-0">
                                  Unavailable in Ask
                                </span>
                                {canShowGeneratedTextInField && (
                                  <>
                                    <span aria-hidden="true">·</span>
                                    <button
                                      type="button"
                                      className="inline-flex min-w-0 items-center underline underline-offset-2 hover:text-foreground"
                                      onClick={() =>
                                        handleShowGeneratedTextInField(
                                          index,
                                          generatedText!.content,
                                        )
                                      }
                                    >
                                      <span className="truncate">
                                        Show in text field
                                      </span>
                                      <ChevronRight className="size-3.5 shrink-0" />
                                    </button>
                                  </>
                                )}
                              </>
                            ) : canShowGeneratedTextInField ? (
                              <button
                                type="button"
                                className="inline-flex min-w-0 items-center underline underline-offset-2 hover:text-foreground"
                                onClick={() =>
                                  handleShowGeneratedTextInField(
                                    index,
                                    generatedText!.content,
                                  )
                                }
                              >
                                <span className="truncate">
                                  Show in text field
                                </span>
                                <ChevronRight className="size-3.5 shrink-0" />
                              </button>
                            ) : canEditGeneratedText ? (
                              "Click to edit"
                            ) : (
                              <>
                                Text · {formatFileSize(filePreview.file.size)}
                              </>
                            )}
                          </div>
                        </div>
                      ) : filePreview.error ? (
                        showsInlineImage ? (
                          <div className="h-full w-full flex items-center justify-center min-h-[100px]">
                            <div className="flex flex-col items-center gap-2 p-3">
                              <div className="rounded-full bg-red-500 p-2">
                                <X className="h-5 w-5 text-white" />
                              </div>
                              <span className="text-xs font-semibold text-red-600 dark:text-red-400 text-center">
                                Upload failed
                              </span>
                            </div>
                          </div>
                        ) : (
                          <div className="p-2 w-80 max-w-full">
                            <div className="flex flex-row items-center gap-2">
                              <div className="relative h-10 w-10 shrink-0 overflow-hidden rounded-lg flex items-center justify-center bg-red-500">
                                <X className="h-6 w-6 text-white" />
                              </div>
                              <div className="overflow-hidden flex-1">
                                <div
                                  dir="auto"
                                  className="truncate font-semibold text-sm"
                                >
                                  {filePreview.file.name}
                                </div>
                                <div className="text-red-600 dark:text-red-400 font-medium text-xs">
                                  Upload failed
                                </div>
                              </div>
                            </div>
                          </div>
                        )
                      ) : filePreview.preview && !previewFailed ? (
                        <button
                          className="h-full w-full overflow-hidden relative"
                          onClick={() =>
                            handleImageClick(
                              filePreview.preview!,
                              filePreview.file.name,
                            )
                          }
                        >
                          <Image
                            src={filePreview.preview}
                            alt={filePreview.file.name}
                            className="h-full w-full object-cover"
                            fill
                            unoptimized
                            onError={() =>
                              handlePreviewError(filePreview.preview!)
                            }
                          />
                          {/* Upload overlay - show spinner overlay on top of image while uploading */}
                          {filePreview.uploading && (
                            <div className="absolute inset-0 bg-black/50 flex items-center justify-center">
                              <Loader2 className="h-4 w-4 animate-spin text-white" />
                            </div>
                          )}
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() =>
                            handleFileClick(
                              filePreview.file,
                              filePreview.file.name,
                              uploadedFile?.fileId,
                              uploadedFile?.localPath,
                            )
                          }
                          className="w-80 max-w-full p-2 pr-8 text-left transition-colors hover:bg-accent"
                          aria-label={`View ${filePreview.file.name}`}
                        >
                          <div className="flex flex-row items-center gap-2">
                            <div
                              className={`relative h-10 w-10 shrink-0 overflow-hidden rounded-lg flex items-center justify-center ${
                                filePreview.error
                                  ? "bg-red-500"
                                  : "bg-[#FF5588]"
                              }`}
                            >
                              {filePreview.uploading ? (
                                <Loader2 className="h-6 w-6 text-white animate-spin" />
                              ) : filePreview.error ? (
                                <X className="h-6 w-6 text-white" />
                              ) : (
                                <FileIcon className="h-6 w-6 text-white" />
                              )}
                            </div>
                            <div className="overflow-hidden flex-1">
                              <div
                                dir="auto"
                                className="truncate font-semibold text-sm"
                              >
                                {filePreview.file.name}
                              </div>
                              <div
                                className={`truncate text-xs ${
                                  filePreview.error
                                    ? "text-red-600 dark:text-red-400 font-medium"
                                    : "text-muted-foreground"
                                }`}
                              >
                                {filePreview.error
                                  ? "Upload failed"
                                  : `${uploadedFile?.storage === "local-desktop" ? "Local file" : "Document"} • ${formatFileSize(filePreview.file.size)}`}
                              </div>
                            </div>
                          </div>
                        </button>
                      )}
                    </div>
                  </div>

                  {!isGeneratedPastedText &&
                    uploadedFile?.error &&
                    uploadedFile.retryable &&
                    onRetryFile && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="mt-1 w-full text-foreground"
                        aria-label={`Retry upload of ${filePreview.file.name}`}
                        disabled={
                          uploadedFile.uploading || removingFile !== null
                        }
                        onClick={() => onRetryFile(index)}
                      >
                        Retry
                      </Button>
                    )}
                  <div className="absolute end-1.5 top-1.5 inline-flex gap-1">
                    <Button
                      type="button"
                      onClick={() => handleRemoveUploadedFile(index)}
                      variant="secondary"
                      size="sm"
                      className="transition-colors flex h-6 w-6 items-center justify-center rounded-full border-[rgba(0,0,0,0.1)] bg-black text-white dark:border-[rgba(255,255,255,0.1)] dark:bg-white dark:text-black p-0"
                      disabled={removingFile !== null}
                      aria-label={
                        removingFile === filePreview.file
                          ? "Removing file"
                          : "Remove file"
                      }
                      data-testid="remove-file"
                    >
                      {removingFile === filePreview.file ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <X className="h-3 w-3" />
                      )}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Image Viewer Modal */}
      {selectedImage && selectedImage.src && (
        <ImageViewer
          isOpen={!!selectedImage}
          onClose={() => setSelectedImage(null)}
          imageSrc={selectedImage.src}
          imageAlt={selectedImage.alt}
        />
      )}

      <Dialog
        open={editingTextAttachmentId !== null && !!activeGeneratedText}
        onOpenChange={handleTextEditorOpenChange}
      >
        <DialogContent
          showCloseButton={false}
          overlayClassName="bg-black/55 backdrop-blur-md"
          className="flex h-[calc(100dvh-32px)] w-[calc(100vw-32px)] max-w-[calc(100vw-32px)] flex-col gap-0 overflow-hidden rounded-2xl border-border/80 bg-input-chat p-0 shadow-2xl md:h-[calc(100dvh-80px)] md:w-[calc(100vw-80px)] md:max-w-[calc(100vw-80px)] lg:w-[72vw] lg:min-w-[960px] lg:max-w-[1500px]"
        >
          <DialogHeader className="flex h-14 shrink-0 flex-row items-center justify-between gap-4 border-b border-border/80 px-4 py-3 text-left">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-blue-700 text-white dark:bg-blue-600">
                <FileText className="size-5" />
              </div>
              <div className="min-w-0">
                <DialogTitle
                  dir="auto"
                  className="truncate text-sm font-medium leading-5"
                >
                  {activeTextFile?.file.name}
                </DialogTitle>
                <DialogDescription className="truncate text-xs">
                  {hasPendingTextSave || activeTextFile?.uploading
                    ? "Saving changes..."
                    : activeTextFile?.error
                      ? "Upload failed. Edit the text to retry."
                      : "Changes save automatically as you edit"}
                </DialogDescription>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {activeGeneratedText &&
                onShowGeneratedTextInField &&
                draftTextContent.length <=
                  PASTED_TEXT_INLINE_RESTORE_MAX_CHARS && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-8 rounded-lg px-2 text-xs text-muted-foreground hover:bg-white/10 hover:text-foreground"
                    onClick={() => {
                      const activeIndex = uploadedFiles.findIndex(
                        (uploadedFile) =>
                          uploadedFile.generatedTextAttachment?.id ===
                          activeGeneratedText.id,
                      );
                      if (activeIndex !== -1) {
                        handleShowGeneratedTextInField(
                          activeIndex,
                          draftTextContent,
                        );
                      }
                    }}
                  >
                    Show in text field
                    <ChevronRight className="size-3.5" />
                  </Button>
                )}
              <DialogClose asChild>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="size-8 shrink-0 rounded-lg text-muted-foreground hover:bg-white/10 hover:text-foreground"
                  aria-label="Close pasted text editor"
                >
                  <X className="size-4" />
                </Button>
              </DialogClose>
            </div>
          </DialogHeader>

          <div className="flex min-h-0 flex-1">
            <Textarea
              value={draftTextContent}
              onChange={(event) => handleDraftTextChange(event.target.value)}
              className="h-full min-h-0 flex-1 resize-none rounded-none border-0 bg-transparent p-5 font-mono text-sm leading-6 shadow-none focus-visible:ring-0 focus-visible:ring-offset-0"
              aria-label="Pasted text content"
              spellCheck={false}
            />
          </div>
        </DialogContent>
      </Dialog>

      {/* File Content Viewer Modal */}
      {selectedFile && (
        <FileContentViewer
          isOpen={!!selectedFile}
          onClose={() => setSelectedFile(null)}
          file={selectedFile.file}
          fileName={selectedFile.name}
          fileId={selectedFile.fileId}
          localPath={selectedFile.localPath}
        />
      )}
    </>
  );
};
