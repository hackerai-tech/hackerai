import Image from "next/image";
import React, { useState, memo, useCallback, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import { useAction } from "convex/react";
import { ConvexError } from "convex/values";
import { api } from "@/convex/_generated/api";
import { ImageViewer } from "./ImageViewer";
import { LocalFilePreviewCard } from "./LocalFilePreviewCard";
import { AlertCircle, File, Download, Loader2 } from "lucide-react";
import { FilePart, FilePartRendererProps } from "@/types/file";
import { canPreviewImageInline } from "@/lib/utils/file-utils";
import { toast } from "sonner";
import { useFileUrlCacheContext } from "../contexts/FileUrlCacheContext";
import { useAttachmentDownload } from "../hooks/useAttachmentDownload";
import { useS3ActionDiagnostics } from "../hooks/useS3ActionDiagnostics";
import { isAbortError } from "../hooks/useFileUrlCache";

const IMAGE_PREFETCH_ROOT_MARGIN = "300px";

interface FilePreviewCardProps {
  partId: string;
  icon: React.ReactNode;
  fileName: string;
  subtitle: string;
  url?: string;
  fileId?: string;
  downloadingFile: boolean;
  onDownloadClick: (fileName: string) => void;
}

const FilePreviewCard = memo(function FilePreviewCard({
  partId,
  icon,
  fileName,
  subtitle,
  url,
  fileId,
  downloadingFile,
  onDownloadClick,
}: FilePreviewCardProps) {
  const content = (
    <div className="flex flex-row items-center gap-2">
      <div className="relative h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-[#FF5588] flex items-center justify-center">
        {icon}
      </div>
      <div className="overflow-hidden flex-1">
        <div dir="auto" className="truncate font-semibold text-sm text-left">
          {fileName}
        </div>
        <div className="text-muted-foreground truncate text-xs text-left">
          {subtitle}
        </div>
      </div>
      {(url || fileId) && (
        <div className="flex items-center justify-center w-6 h-6 rounded-md border border-border opacity-0 group-hover:opacity-100 transition-opacity">
          <Download className="w-4 h-4 text-muted-foreground" />
        </div>
      )}
    </div>
  );

  if (url || fileId) {
    return (
      <button
        key={partId}
        onClick={() => onDownloadClick(fileName)}
        disabled={downloadingFile}
        className="group p-2 w-full max-w-80 min-w-64 border rounded-lg bg-background hover:bg-secondary transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
        type="button"
        aria-label={`Download ${fileName}`}
      >
        {content}
      </button>
    );
  }

  return (
    <div
      key={partId}
      className="p-2 w-full max-w-80 min-w-64 border rounded-lg bg-background"
    >
      {content}
    </div>
  );
});

interface ConvexFilePartProps {
  part: FilePart;
  partId: string;
  partIndex: number;
  totalFileParts: number;
  fileUrl: string | null;
  urlError: string | null;
  failedImageUrl: string | null;
  showsInlineImage: boolean;
  canLoadImage: boolean;
  downloadingFile: boolean;
  setPlaceholderNode: (node: HTMLDivElement | null) => void;
  onDownloadClick: (fileName: string) => void;
  onSelectImage: (image: { src: string; alt: string }) => void;
  onImageError: (failedUrl: string) => void;
}

const ConvexFilePart = memo(function ConvexFilePart({
  part,
  partId,
  partIndex,
  totalFileParts,
  fileUrl,
  urlError,
  failedImageUrl,
  showsInlineImage,
  canLoadImage,
  downloadingFile,
  setPlaceholderNode,
  onDownloadClick,
  onSelectImage,
  onImageError,
}: ConvexFilePartProps) {
  // Show error state if URL fetch failed
  if (urlError) {
    return (
      <FilePreviewCard
        partId={partId}
        icon={<AlertCircle className="h-6 w-6 text-red-500" />}
        fileName={part.name || part.filename || "Unknown file"}
        subtitle={urlError}
        url={undefined}
        fileId={undefined}
        downloadingFile={downloadingFile}
        onDownloadClick={onDownloadClick}
      />
    );
  }

  // Use the fetched URL or the URL from props. A stored image shows only
  // its resolved URL; part.url may be stale or no longer authorized.
  const actualUrl =
    (showsInlineImage && part.fileId ? fileUrl : fileUrl || part.url) ||
    undefined;

  if (part.storage === "local-desktop") {
    return (
      <LocalFilePreviewCard
        fileName={part.name || part.filename || "Local file"}
      />
    );
  }

  if (!actualUrl && !part.fileId) {
    // Error state for files without URLs or storage references
    return (
      <FilePreviewCard
        partId={partId}
        icon={<AlertCircle className="h-6 w-6 text-red-500" />}
        fileName={part.name || part.filename || "Unknown file"}
        subtitle="File not available"
        url={undefined}
        fileId={undefined}
        downloadingFile={downloadingFile}
        onDownloadClick={onDownloadClick}
      />
    );
  }

  // An image the browser could not display falls back to its file card.
  const imageFailed = Boolean(actualUrl) && actualUrl === failedImageUrl;

  // Handle image files - resolve fetchable URLs before showing a real error
  if (showsInlineImage && !imageFailed) {
    if (!actualUrl) {
      if (part.fileId) {
        const isMultipleImages = totalFileParts > 1;
        const loadingClass = isMultipleImages
          ? "h-32 w-32"
          : "h-36 w-36 max-w-64";

        return (
          <div
            key={partId}
            ref={setPlaceholderNode}
            className="overflow-hidden rounded-lg"
          >
            <div
              className={`${loadingClass} bg-token-main-surface-secondary text-token-text-tertiary relative flex items-center justify-center overflow-hidden rounded-lg`}
              aria-label={`Loading ${part.name || part.filename || "image"}`}
              role="status"
            >
              {canLoadImage ? (
                <Loader2 className="h-5 w-5 animate-spin motion-reduce:animate-none text-muted-foreground" />
              ) : null}
            </div>
          </div>
        );
      }

      return (
        <FilePreviewCard
          partId={partId}
          icon={<AlertCircle className="h-6 w-6 text-red-500" />}
          fileName={part.name || part.filename || "Unknown image"}
          subtitle="Image URL not available"
          url={undefined}
          fileId={undefined}
          downloadingFile={downloadingFile}
          onDownloadClick={onDownloadClick}
        />
      );
    }

    const altText = part.name || `Uploaded image ${partIndex + 1}`;
    const isMultipleImages = totalFileParts > 1;

    // Different styling for single vs multiple images
    const containerClass = isMultipleImages
      ? "overflow-hidden rounded-lg"
      : "overflow-hidden rounded-lg max-w-64";

    const innerContainerClass =
      "bg-token-main-surface-secondary text-token-text-tertiary relative flex items-center justify-center overflow-hidden";

    const buttonClass = isMultipleImages
      ? "overflow-hidden rounded-lg"
      : "overflow-hidden rounded-lg w-full";

    const imageClass = isMultipleImages
      ? "aspect-square object-cover object-center h-32 w-32 rounded-se-2xl rounded-ee-sm overflow-hidden transition-opacity duration-300 opacity-100"
      : "w-full h-auto max-h-96 max-w-64 object-contain rounded-lg transition-opacity duration-300 opacity-100";

    return (
      <div key={partId} className={containerClass}>
        <div className={innerContainerClass}>
          <button
            onClick={() => onSelectImage({ src: actualUrl, alt: altText })}
            className={buttonClass}
            aria-label={`View ${altText} in full size`}
            type="button"
          >
            <Image
              src={actualUrl}
              alt={altText}
              width={902}
              height={2048}
              loading="lazy"
              decoding="async"
              className={imageClass}
              style={{ maxWidth: "100%", height: "auto" }}
              onError={() => onImageError(actualUrl)}
            />
          </button>
        </div>
      </div>
    );
  }

  // Handle all non-image files with the new UI.
  return (
    <FilePreviewCard
      partId={partId}
      icon={<File className="h-6 w-6 text-white" />}
      fileName={part.name || part.filename || "Document"}
      subtitle="Document"
      url={actualUrl}
      fileId={part.fileId}
      downloadingFile={downloadingFile}
      onDownloadClick={onDownloadClick}
    />
  );
});

const FilePartRendererComponent = ({
  part,
  partIndex,
  messageId,
  totalFileParts = 1,
}: FilePartRendererProps) => {
  const getFileUrlAction = useS3ActionDiagnostics(
    "inline_image",
    useAction(api.s3Actions.getFileUrlAction),
  );
  const fileUrlCache = useFileUrlCacheContext();
  // Use ref to access cache without adding to useEffect dependencies
  // This prevents re-renders from triggering URL refetches
  const fileUrlCacheRef = useRef(fileUrlCache);
  useEffect(() => {
    fileUrlCacheRef.current = fileUrlCache;
  }, [fileUrlCache]);
  // Changes when authentication does, so a waiting image loads again.
  const loadImageUrl = fileUrlCache?.loadImageUrl;

  const [selectedImage, setSelectedImage] = useState<{
    src: string;
    alt: string;
  } | null>(null);
  const { downloadAttachment, isDownloading: downloadingFile } =
    useAttachmentDownload();
  // Initialize fileUrl from cache or part.url to prevent flash on remount
  const [fileUrl, setFileUrl] = useState<string | null>(() => {
    // Stored files use a URL resolved for this session, never part.url.
    if (part.fileId) return fileUrlCache?.getCachedUrl(part.fileId) ?? null;
    return part.url || null;
  });
  const [urlError, setUrlError] = useState<string | null>(null);
  // The browser could not display this URL; a replacement URL is tried again.
  const [failedImageUrl, setFailedImageUrl] = useState<string | null>(null);
  const [isNearViewport, setIsNearViewport] = useState(
    () => typeof IntersectionObserver === "undefined",
  );
  const [placeholderNode, setPlaceholderNode] = useState<HTMLDivElement | null>(
    null,
  );

  const fileName = part.name || part.filename;
  const showsInlineImage = canPreviewImageInline(part.mediaType, fileName);
  const canLoadImage =
    isNearViewport ||
    !part.fileId ||
    Boolean(fileUrl) ||
    Boolean(fileUrlCache?.getCachedUrl(part.fileId));

  // Defer signing and downloading off-screen chat images until they scroll near
  // the viewport, avoiding eager multi-MB fetches across long chat histories.
  useEffect(() => {
    if (
      !showsInlineImage ||
      canLoadImage ||
      !placeholderNode ||
      typeof IntersectionObserver !== "function"
    ) {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setIsNearViewport(true);
          observer.disconnect();
        }
      },
      { rootMargin: IMAGE_PREFETCH_ROOT_MARGIN },
    );

    observer.observe(placeholderNode);
    return () => observer.disconnect();
  }, [showsInlineImage, canLoadImage, placeholderNode]);

  // Fetch URL ONLY for near-viewport images (inline display) - non-images are
  // fetched lazily on click. Dependencies stay stable while a reply streams; a
  // new file, authentication state or remount loads again, from cache when fresh.
  useEffect(() => {
    if (!showsInlineImage || !canLoadImage) {
      return;
    }

    // A changed file, authentication or unmount supersedes this request.
    let current = true;

    async function fetchUrl() {
      const cache = fileUrlCacheRef.current;

      // If we have fileId, check cache first
      if (part.fileId) {
        if (cache) {
          const cachedUrl = cache.getCachedUrl(part.fileId);
          if (cachedUrl) {
            setUrlError(null);
            setFileUrl(cachedUrl);
            return;
          }
        }

        // Not in cache, fetch URL for image
        // Don't reset to null - keep showing previous image while fetching
        setUrlError(null);
        try {
          // The shared loader caches what it fetches.
          const url = loadImageUrl
            ? await loadImageUrl(part.fileId)
            : await getFileUrlAction({ fileId: part.fileId });
          if (!current) return;
          if (!url) {
            setFileUrl(null);
            setUrlError("File not available");
            return;
          }

          setFileUrl(url);
          if (!loadImageUrl && cache) {
            cache.setCachedUrl(part.fileId, url);
          }
        } catch (error) {
          if (!current) return;
          if (isAbortError(error)) {
            // Signed for a previous session; loads again once it is ready.
            setFileUrl(null);
            return;
          }
          console.error("Failed to fetch file URL:", error);
          const errorMessage =
            error instanceof ConvexError
              ? (error.data as { message?: string })?.message ||
                error.message ||
                "Failed to load file"
              : error instanceof Error
                ? error.message
                : "Failed to load file";
          setUrlError(errorMessage);
          toast.error(errorMessage);
        }
        return;
      }

      // Fallback for transient already-resolved URLs.
      if (part.url) {
        setUrlError(null);
        setFileUrl(part.url);
      }
    }

    fetchUrl();
    return () => {
      current = false;
    };
    // fileUrlCacheRef is a ref, so it doesn't need to be in deps
  }, [
    part.url,
    part.fileId,
    showsInlineImage,
    canLoadImage,
    getFileUrlAction,
    loadImageUrl,
  ]);

  // Non-images are fetched lazily on click through the shared download owner.
  const handleNonImageFileClick = useCallback(
    async (fileName: string) => {
      const outcome = await downloadAttachment({
        fileId: part.fileId,
        url: part.url,
        sizeBytes: part.sizeBytes ?? part.size,
        fileName,
      });
      if (outcome === "unavailable") setUrlError("Failed to get download URL");
    },
    [downloadAttachment, part.fileId, part.url, part.sizeBytes, part.size],
  );

  const handleImageError = useCallback((failedUrl: string) => {
    setFailedImageUrl(failedUrl);
    setSelectedImage((current) =>
      current?.src === failedUrl ? null : current,
    );
  }, []);

  const partId = `${messageId}-file-${partIndex}`;
  const renderedFilePart =
    part.url || part.fileId || part.storage === "local-desktop" || fileUrl ? (
      <ConvexFilePart
        part={part}
        partId={partId}
        partIndex={partIndex}
        totalFileParts={totalFileParts}
        fileUrl={fileUrl}
        urlError={urlError}
        failedImageUrl={failedImageUrl}
        showsInlineImage={showsInlineImage}
        canLoadImage={canLoadImage}
        downloadingFile={downloadingFile}
        setPlaceholderNode={setPlaceholderNode}
        onDownloadClick={handleNonImageFileClick}
        onSelectImage={setSelectedImage}
        onImageError={handleImageError}
      />
    ) : (
      <FilePreviewCard
        partId={partId}
        icon={<File className="h-6 w-6 text-white" />}
        fileName={part.name || part.filename || "Unknown file"}
        subtitle="Document"
        url={part.url}
        fileId={part.fileId}
        downloadingFile={downloadingFile}
        onDownloadClick={handleNonImageFileClick}
      />
    );

  return (
    <>
      {renderedFilePart}
      {/* Image Viewer Modal - rendered via portal to escape ancestor containment (timeline rows, dialogs) */}
      {selectedImage &&
        typeof document !== "undefined" &&
        createPortal(
          <ImageViewer
            isOpen={!!selectedImage}
            onClose={() => setSelectedImage(null)}
            imageSrc={selectedImage.src}
            imageAlt={selectedImage.alt}
            fileName={part.name || part.filename || selectedImage.alt}
          />,
          document.body,
        )}
    </>
  );
};

// Memoize the entire component to prevent unnecessary re-renders during streaming
export const FilePartRenderer = memo(
  FilePartRendererComponent,
  (prevProps, nextProps) => {
    // Custom comparison to prevent re-renders when props haven't meaningfully changed
    return (
      prevProps.messageId === nextProps.messageId &&
      prevProps.partIndex === nextProps.partIndex &&
      prevProps.totalFileParts === nextProps.totalFileParts &&
      prevProps.part.url === nextProps.part.url &&
      prevProps.part.storage === nextProps.part.storage &&
      prevProps.part.localAttachmentId === nextProps.part.localAttachmentId &&
      prevProps.part.fileId === nextProps.part.fileId &&
      prevProps.part.s3Key === nextProps.part.s3Key &&
      prevProps.part.name === nextProps.part.name &&
      prevProps.part.filename === nextProps.part.filename &&
      prevProps.part.mediaType === nextProps.part.mediaType &&
      prevProps.part.size === nextProps.part.size &&
      prevProps.part.sizeBytes === nextProps.part.sizeBytes
    );
  },
);
