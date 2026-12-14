import { useCallback, useRef, useState } from "react";
import { useAction, useConvexAuth } from "convex/react";
import { ConvexError } from "convex/values";
import {
  readBounded,
  DESKTOP_BINARY_SAVE_LIMIT,
  DESKTOP_SAVE_LIMIT_MESSAGE,
  FileTooLargeError,
} from "@/lib/utils/file-save-limits";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import type { Id } from "@/convex/_generated/dataModel";
import { useFileUrlCacheContext } from "@/app/contexts/FileUrlCacheContext";
import { isTauriEnvironment } from "./useTauri";
import { downloadFile, startBlobDownload } from "@/lib/utils/file-download";
import { useS3ActionDiagnostics } from "./useS3ActionDiagnostics";

export type AttachmentDownloadOutcome =
  | "downloaded"
  | "canceled"
  | "opened-fallback"
  | "unavailable"
  | "failed"
  | "busy";

interface AttachmentDownloadRequest {
  fileId?: Id<"files">;
  /** Direct URL for transient attachments without a stored file ID. */
  url?: string;
  fileName: string;
  sizeBytes?: number;
}

/**
 * Download one stored attachment. A file ID always resolves a fresh
 * authenticated URL unless the shared cache still holds an unexpired one.
 * Failures leave the caller's control usable so the user can retry.
 */
export function useAttachmentDownload() {
  const getFileUrlAction = useS3ActionDiagnostics(
    "attachment_download",
    useAction(api.s3Actions.getFileUrlAction),
  );
  const fileUrlCache = useFileUrlCacheContext();
  const { isLoading: isAuthLoading } = useConvexAuth();
  const inFlightRef = useRef(false);
  const [isDownloading, setIsDownloading] = useState(false);

  const downloadFromUrl = useCallback(
    async (
      url: string,
      fileName: string,
    ): Promise<AttachmentDownloadOutcome> => {
      // Desktop WebViews ignore anchor downloads. Save exact bytes through the
      // native dialog; it reports its own result and never opens a browser tab.
      if (isTauriEnvironment()) {
        try {
          const { outcome } = await downloadFile({
            filename: fileName,
            content: async () =>
              readBounded(
                await fetch(url),
                DESKTOP_BINARY_SAVE_LIMIT,
                DESKTOP_SAVE_LIMIT_MESSAGE,
              ),
          });
          return outcome === "success"
            ? "downloaded"
            : outcome === "canceled"
              ? "canceled"
              : "failed";
        } catch (error) {
          console.error("Error downloading file:", error);
          toast.error(
            error instanceof FileTooLargeError
              ? error.message
              : "Failed to download file",
          );
          return "failed";
        }
      }

      try {
        const response = await fetch(url);
        if (!response.ok) throw new Error("File download request failed");
        const blob = await response.blob();
        startBlobDownload(blob, fileName);
        return "downloaded";
      } catch (error) {
        console.error("Error downloading file:", error);
        toast.error("Failed to download file");
        window.open(url, "_blank", "noopener,noreferrer");
        return "opened-fallback";
      }
    },
    [],
  );

  const downloadAttachment = useCallback(
    async ({
      fileId,
      url: directUrl,
      sizeBytes,
      fileName,
    }: AttachmentDownloadRequest): Promise<AttachmentDownloadOutcome> => {
      if (inFlightRef.current) return "busy";
      if (
        sizeBytes !== undefined &&
        sizeBytes > DESKTOP_BINARY_SAVE_LIMIT &&
        isTauriEnvironment()
      ) {
        toast.error(DESKTOP_SAVE_LIMIT_MESSAGE);
        return "failed";
      }
      inFlightRef.current = true;
      setIsDownloading(true);
      try {
        // Recheck expiry on every click; component state can outlive a signed URL.
        const cachedUrl =
          fileId && fileUrlCache ? fileUrlCache.getCachedUrl(fileId) : null;
        if (cachedUrl) return await downloadFromUrl(cachedUrl, fileName);

        // Signing needs the session; a request sent while it loads is rejected.
        if (fileId && isAuthLoading) {
          toast.error("Reconnecting. Try the download again in a moment.");
          return "failed";
        }

        let url: string | null = null;
        try {
          if (fileId) {
            url = await getFileUrlAction({ fileId });
            if (url && fileUrlCache) fileUrlCache.setCachedUrl(fileId, url);
          } else if (directUrl) {
            url = directUrl;
          }
        } catch (error) {
          console.error("Failed to fetch download URL:", error);
          const errorMessage =
            error instanceof ConvexError
              ? (error.data as { message?: string })?.message ||
                error.message ||
                "Failed to fetch download URL"
              : error instanceof Error
                ? error.message
                : "Failed to fetch download URL";
          toast.error(errorMessage);
          return "failed";
        }

        if (!url) {
          toast.error("Failed to get download URL");
          return "unavailable";
        }
        return await downloadFromUrl(url, fileName);
      } finally {
        inFlightRef.current = false;
        setIsDownloading(false);
      }
    },
    [downloadFromUrl, fileUrlCache, getFileUrlAction, isAuthLoading],
  );

  return { downloadAttachment, isDownloading };
}
