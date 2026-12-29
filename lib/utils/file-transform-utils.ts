import "server-only";

import { api } from "@/convex/_generated/api";
import { getConvexClient } from "@/lib/db/convex-client";
import { UIMessage } from "ai";
import type { ChatMode, FileContent } from "@/types";
import { Id } from "@/convex/_generated/dataModel";
import {
  isSandboxOnlyAgentUpload,
  isSupportedImageMediaType,
  MAX_PROVIDER_IMAGE_SIZE_BYTES as MAX_IMAGE_SIZE,
} from "./upload-policy";
import type { SandboxFile } from "./sandbox-file-utils";
import {
  collectSandboxFiles,
  sanitizeFilenameForTerminal,
} from "./sandbox-file-utils";
import type { FilePart } from "@/types/file";
import { extractAllFileIdsFromMessages, isFilePart } from "./file-token-utils";
import { getMaxFileTokens } from "../token-utils";
import type { SubscriptionTier } from "@/types";
import { logger } from "@/lib/logger";
import { validateDownloadUrl } from "@/lib/ai/tools/utils/path-validation";
import {
  redactSensitiveErrorMessage,
  stringifyRedactedError,
} from "@/lib/utils/error-redaction";
import {
  normalizeImageMediaType,
  validateImageBytes,
  type ImageValidationResult,
} from "@/lib/utils/image-validation";

const serviceKey = process.env.CONVEX_SERVICE_ROLE_KEY!;
const MAX_PROVIDER_IMAGE_DOWNLOAD_SIZE = 30 * 1024 * 1024;
const MAX_CONVEX_FILE_URL_BATCH_SIZE = 50;

type FileToProcess = {
  fileId?: string;
  url?: string;
  mediaType?: string;
  sizeBytes?: number;
  auxiliaryVisionDescription?: string;
  auxiliaryVisionModel?: string;
  imageValidated?: boolean;
  validatedMediaType?: string;
  positions: Array<{ messageIndex: number; partIndex: number }>;
};

type ResolvedFileUrlInfo = {
  url: string;
  sizeBytes?: number;
  mediaType?: string;
  name?: string;
  auxiliaryVisionDescription?: string;
  auxiliaryVisionModel?: string;
  imageValidated?: boolean;
  validatedMediaType?: string;
};

export type ProcessMessageFilesOptions = {
  /** Force downloading and base64-inlining Ask-mode PDFs (for non-URL providers/fallbacks). */
  inlineAskPdfs?: boolean;
};

/**
 * A provider-visible user image URL that this server just obtained from the
 * owner-checked storage lookup for `fileId`. Durable Agent runs use it as the
 * only provenance for re-signing that exact URL after it expires.
 */
export type OwnerCheckedUserImageUrl = { fileId: string; url: string };

type PersistedFileUrlFetchResult = {
  value: ResolvedFileUrlInfo | string | null;
  lookupPath: "metadata" | "legacy_fallback" | "failed";
};

type PersistedImageReloadTelemetryContext = {
  chatId?: string;
  triggerRunId?: string;
  requestId?: string;
};

type SizeProbeResult = {
  bytes: number;
  source: "file_record" | "content_length" | "content_range" | "download_probe";
};

const providerUnsafeImageParts = new WeakSet<object>();

const redactUrlForLog = (url: string): string => {
  const redacted = redactSensitiveErrorMessage(url);
  if (redacted !== url) return redacted;

  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return url.split("?")[0];
  }
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const getFiniteSizeBytes = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;

const validateResolvedFileUrlInfo = (
  info: ResolvedFileUrlInfo | string | null | undefined,
  fileId: string,
): ResolvedFileUrlInfo | null => {
  const url =
    typeof info === "string"
      ? info
      : isRecord(info) && typeof info.url === "string"
        ? info.url
        : null;
  if (!url) return null;

  try {
    validateDownloadUrl(url);
    if (typeof info === "string") {
      return { url };
    }
    if (!isRecord(info)) {
      return { url };
    }

    return {
      url,
      sizeBytes: getFiniteSizeBytes(info.sizeBytes),
      mediaType:
        typeof info.mediaType === "string" ? info.mediaType : undefined,
      name: typeof info.name === "string" ? info.name : undefined,
      auxiliaryVisionDescription:
        typeof info.auxiliaryVisionDescription === "string"
          ? info.auxiliaryVisionDescription
          : undefined,
      auxiliaryVisionModel:
        typeof info.auxiliaryVisionModel === "string"
          ? info.auxiliaryVisionModel
          : undefined,
      imageValidated: info.imageValidated === true ? true : undefined,
      validatedMediaType:
        typeof info.validatedMediaType === "string"
          ? info.validatedMediaType
          : undefined,
    };
  } catch (error) {
    logger.warn("resolved_file_url_rejected", {
      event: "resolved_file_url_rejected",
      service: "chat-handler",
      file_id: fileId,
      url: redactUrlForLog(url),
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
};

const containsPdfAttachments = (messages: UIMessage[]): boolean =>
  messages.some((msg: any) =>
    (msg.parts || []).some(
      (part: any) => isFilePart(part) && part.mediaType === "application/pdf",
    ),
  );

const isMediaFile = (mediaType?: string) =>
  mediaType &&
  (isSupportedImageMediaType(mediaType) || mediaType === "application/pdf");

const isImageMediaType = (mediaType?: string) =>
  typeof mediaType === "string" && mediaType.toLowerCase().startsWith("image/");

const isHttpsUrl = (value: string): boolean => {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
};

const convertUrlToBase64DataUrl = async (
  url: string,
  mediaType: string,
): Promise<string> => {
  if (!url) return url;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30000);

  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      console.error(
        `Failed to fetch file (${response.status}): ${redactUrlForLog(url)}`,
      );
      return url;
    }

    const buffer = Buffer.from(await response.arrayBuffer());
    return `data:${mediaType};base64,${buffer.toString("base64")}`;
  } catch (error) {
    console.error("Failed to convert file to base64:", {
      url: redactUrlForLog(url),
      error: stringifyRedactedError(error),
    });
    return url;
  } finally {
    clearTimeout(timeoutId);
    // Release an unread body after a non-OK response. Aborting has no effect
    // once the body has been fully consumed.
    controller.abort();
  }
};

const parseContentLength = (value: string | null): number | null => {
  if (!value) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
};

const parseContentRangeTotal = (value: string | null): number | null => {
  if (!value) return null;
  const match = value.match(/\/(\d+)$/);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

const probeContentLength = async (
  url: string,
): Promise<SizeProbeResult | null> => {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await fetch(url, {
      method: "HEAD",
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const parsed = parseContentLength(response.headers.get("content-length"));
    return parsed == null ? null : { bytes: parsed, source: "content_length" };
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
};

const probeDownloadSize = async (
  url: string,
  limitBytes: number,
): Promise<SizeProbeResult | null> => {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30000);

  try {
    const response = await fetch(url, {
      headers: { Range: `bytes=0-${limitBytes}` },
      signal: controller.signal,
    });

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }

    const rangeTotal = parseContentRangeTotal(
      response.headers.get("content-range"),
    );
    if (rangeTotal != null) {
      await response.body?.cancel().catch(() => undefined);
      return { bytes: rangeTotal, source: "content_range" };
    }

    const contentLength = parseContentLength(
      response.headers.get("content-length"),
    );
    if (contentLength != null && response.status !== 206) {
      await response.body?.cancel().catch(() => undefined);
      return { bytes: contentLength, source: "content_length" };
    }

    if (!response.body) {
      return contentLength == null
        ? null
        : { bytes: contentLength, source: "download_probe" };
    }

    const reader = response.body.getReader();
    let bytes = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limitBytes) {
        controller.abort();
        return { bytes, source: "download_probe" };
      }
    }

    return { bytes, source: "download_probe" };
  } catch {
    return null;
  } finally {
    clearTimeout(timeoutId);
  }
};

const probeImageSize = async (
  url: string,
  limitBytes: number,
): Promise<SizeProbeResult | null> =>
  (await probeContentLength(url)) ?? (await probeDownloadSize(url, limitBytes));

const readResponseBytesWithLimit = async (
  response: Response,
  limitBytes: number,
): Promise<Uint8Array | null> => {
  if (!response.body) {
    const contentLength = parseContentLength(
      response.headers.get("content-length"),
    );
    if (contentLength == null || contentLength > limitBytes) return null;
    if (typeof response.arrayBuffer !== "function") return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    return bytes.byteLength > limitBytes ? null : bytes;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    totalBytes += value.byteLength;
    if (totalBytes > limitBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }

  const buffer = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return buffer;
};

const validateImageUrl = async (
  url: string,
  mediaType: string | undefined,
  limitBytes: number,
): Promise<ImageValidationResult> => {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30000);

  try {
    const response = await fetch(url, { signal: controller.signal });
    if (!response.ok) {
      return {
        valid: false,
        reason: `image_validation_download_failed_${response.status}`,
      };
    }

    const contentLength = parseContentLength(
      response.headers.get("content-length"),
    );
    if (contentLength != null && contentLength > limitBytes) {
      return { valid: false, reason: "image_validation_size_exceeded" };
    }

    const bytes = await readResponseBytesWithLimit(response, limitBytes);
    if (!bytes) {
      return { valid: false, reason: "image_validation_size_exceeded" };
    }

    const validation = validateImageBytes(bytes, mediaType);
    if (
      !validation.valid &&
      validation.reason === "declared_media_type_mismatch" &&
      validation.detectedMediaType &&
      isSupportedImageMediaType(validation.detectedMediaType)
    ) {
      // Re-validate binary structure against the sniffed image format before
      // accepting (or persisting image_validated) for a mislabeled file.
      return validateImageBytes(bytes);
    }

    return validation;
  } catch (error) {
    return {
      valid: false,
      reason:
        error instanceof DOMException && error.name === "AbortError"
          ? "image_validation_download_timeout"
          : "image_validation_download_failed",
    };
  } finally {
    clearTimeout(timeoutId);
    // Release any unread body on early rejection. Aborting is synchronous and
    // has no effect once the body has been fully consumed.
    controller.abort();
  }
};

const imageOmittedText = (
  name: unknown,
  sizeBytes: number,
  limitBytes: number,
) =>
  `[Image "${typeof name === "string" && name.length > 0 ? name : "unnamed"}" omitted: ${(sizeBytes / (1024 * 1024)).toFixed(1)} MB exceeds the ${limitBytes / (1024 * 1024)} MB per-image limit]`;

const untrustedImageUrlOmittedText = (name: unknown) =>
  `[Image "${typeof name === "string" && name.length > 0 ? name : "unnamed"}" omitted: URL-backed image attachments must be reattached before they can be sent to the model]`;

const unverifiedImageOmittedText = (name: unknown) =>
  `[Image "${typeof name === "string" && name.length > 0 ? name : "unnamed"}" omitted: could not verify the image size before sending it to the model. Please reattach a smaller image or use Agent mode for large images.]`;

const invalidImageOmittedText = (name: unknown) =>
  `[Image "${typeof name === "string" && name.length > 0 ? name : "unnamed"}" omitted: could not verify valid image bytes before sending it to the model. Please reattach or regenerate the image.]`;

/**
 * Replace non-stored image file parts whose declared size exceeds Anthropic's
 * 5 MiB per-image limit with a short text note. Stored `fileId` images are
 * checked against their resolved storage URL below, so stale message metadata
 * cannot omit an otherwise valid image.
 */
const replaceOversizedImageParts = (messages: UIMessage[]) => {
  messages.forEach((msg) => {
    if (!msg.parts) return;
    msg.parts = (msg.parts as any[]).map((part) => {
      if (
        !isFilePart(part) ||
        !isSupportedImageMediaType(part.mediaType ?? "") ||
        typeof (part as any).fileId === "string" ||
        typeof (part as any).size !== "number" ||
        (part as any).size <= MAX_IMAGE_SIZE
      ) {
        return part;
      }
      return {
        type: "text",
        text: imageOmittedText(
          (part as any).name,
          (part as any).size,
          MAX_IMAGE_SIZE,
        ),
      };
    });
  });
};

/**
 * Legacy URL-only image parts are provider-visible but cannot be owner-checked
 * or safely size-probed server-side. Replace them before OpenRouter can
 * download an oversized image and fail the request with a provider 413.
 */
const replaceUntrustedImageUrlParts = (messages: UIMessage[]) => {
  messages.forEach((msg) => {
    if (!msg.parts) return;
    msg.parts = (msg.parts as any[]).map((part) => {
      if (
        !isFilePart(part) ||
        !isImageMediaType(part.mediaType) ||
        typeof (part as any).fileId === "string" ||
        typeof (part as any).url !== "string"
      ) {
        return part;
      }

      logger.warn("untrusted_image_url_attachment_omitted", {
        event: "untrusted_image_url_attachment_omitted",
        service: "chat-handler",
        media_type: part.mediaType,
        mode: "provider-prep",
      });

      return {
        type: "text",
        text: untrustedImageUrlOmittedText((part as any).name),
      };
    });
  });
};

const collectFilesToProcess = (
  messages: UIMessage[],
  mode: ChatMode,
): {
  hasMedia: boolean;
  files: Map<string, FileToProcess>;
} => {
  let hasMedia = false;
  const files = new Map<string, FileToProcess>();

  messages.forEach((msg, messageIndex) => {
    if (!msg.parts) return;

    (msg.parts as any[]).forEach((part, partIndex) => {
      if (!isFilePart(part)) return;

      const fileId = typeof part.fileId === "string" ? part.fileId : undefined;
      // Auxiliary descriptions and image-validation cache flags are server-derived
      // storage metadata. Never trust values supplied in the request.
      delete (part as any).auxiliaryVisionDescription;
      delete (part as any).auxiliaryVisionModel;
      delete (part as any).imageValidated;
      delete (part as any).validatedMediaType;
      if (fileId) {
        // File IDs are storage references, not proof that a request-supplied URL
        // is safe. Clear any client URL so every server-side fetch/download uses
        // an owner-checked URL resolved from storage below.
        delete (part as any).url;
      }

      if (isMediaFile(part.mediaType)) hasMedia = true;

      const shouldProcess =
        mode === "agent" ||
        part.mediaType === "application/pdf" ||
        isMediaFile(part.mediaType);

      if (shouldProcess) {
        if (!fileId) return;

        const key = `file:${fileId}`;

        if (!files.has(key)) {
          files.set(key, {
            fileId,
            mediaType: part.mediaType,
            positions: [],
          });
        }
        files.get(key)!.positions.push({ messageIndex, partIndex });
      }
    });
  });

  return { hasMedia, files };
};

const fetchFileUrls = async (
  fileIds: string[],
  userId: string | undefined,
): Promise<PersistedFileUrlFetchResult[]> => {
  if (!fileIds.length) return [];
  if (!userId) {
    logger.warn("file_url_fetch_skipped_missing_user_id", {
      event: "file_url_fetch_skipped_missing_user_id",
      service: "chat-handler",
      file_count: fileIds.length,
    });
    return [];
  }

  try {
    const chunks: string[][] = [];
    for (let i = 0; i < fileIds.length; i += MAX_CONVEX_FILE_URL_BATCH_SIZE) {
      chunks.push(fileIds.slice(i, i + MAX_CONVEX_FILE_URL_BATCH_SIZE));
    }

    const chunkResults = await Promise.all(
      chunks.map(
        async (chunk, index): Promise<PersistedFileUrlFetchResult[]> => {
          try {
            const values = await getConvexClient().action(
              api.s3Actions.getFileUrlInfosByFileIdsAction,
              {
                serviceKey,
                userId,
                fileIds: chunk as Id<"files">[],
              },
            );
            return values.map((value) => ({
              value,
              lookupPath: "metadata" as const,
            }));
          } catch (error) {
            logger.warn("file_url_fetch_chunk_failed", {
              event: "file_url_fetch_chunk_failed",
              service: "chat-handler",
              error: stringifyRedactedError(error),
              file_count: fileIds.length,
              chunk_file_count: chunk.length,
              chunk_index: index,
              chunk_count: chunks.length,
            });

            try {
              const values = await getConvexClient().action(
                api.s3Actions.getFileUrlsByFileIdsAction,
                {
                  serviceKey,
                  userId,
                  fileIds: chunk as Id<"files">[],
                },
              );
              return values.map((value) => ({
                value,
                lookupPath: "legacy_fallback" as const,
              }));
            } catch (fallbackError) {
              logger.warn("file_url_legacy_fetch_chunk_failed", {
                event: "file_url_legacy_fetch_chunk_failed",
                service: "chat-handler",
                error: stringifyRedactedError(fallbackError),
                file_count: fileIds.length,
                chunk_file_count: chunk.length,
                chunk_index: index,
                chunk_count: chunks.length,
              });
              return chunk.map(() => ({
                value: null,
                lookupPath: "failed" as const,
              }));
            }
          }
        },
      ),
    );

    return chunkResults.flat();
  } catch (error) {
    logger.warn("file_url_fetch_failed", {
      event: "file_url_fetch_failed",
      service: "chat-handler",
      error: stringifyRedactedError(error),
      file_count: fileIds.length,
    });
    return [];
  }
};

const applyUrlsToFileParts = async (
  messages: UIMessage[],
  filesToProcess: Map<string, FileToProcess>,
  mode: ChatMode,
  userId: string,
  subscription?: SubscriptionTier,
  telemetryContext?: PersistedImageReloadTelemetryContext,
  options?: ProcessMessageFilesOptions,
): Promise<OwnerCheckedUserImageUrl[]> => {
  const ownerCheckedUserImageUrls: OwnerCheckedUserImageUrl[] = [];
  const pendingValidationPersists: Promise<void>[] = [];
  const filesNeedingUrls = Array.from(filesToProcess.values()).filter(
    (file) => file.fileId && !file.url,
  );
  const fileIdsNeedingUrls = filesNeedingUrls.map((file) => file.fileId!);

  const fetchedUrls = await fetchFileUrls(fileIdsNeedingUrls, userId);

  let metadataLookupImageCount = 0;
  let legacyFallbackImageCount = 0;

  filesNeedingUrls.forEach((file, index) => {
    const fetchResult = fetchedUrls[index];
    const resolved = validateResolvedFileUrlInfo(
      fetchResult?.value,
      file.fileId!,
    );
    if (resolved) {
      file.url = resolved.url;
      if (typeof resolved.sizeBytes === "number") {
        file.sizeBytes = resolved.sizeBytes;
      }
      if (!file.mediaType && resolved.mediaType) {
        file.mediaType = resolved.mediaType;
      }
      file.auxiliaryVisionDescription = resolved.auxiliaryVisionDescription;
      file.auxiliaryVisionModel = resolved.auxiliaryVisionModel;
      if (fetchResult?.lookupPath === "metadata") {
        file.imageValidated = resolved.imageValidated;
        file.validatedMediaType = resolved.validatedMediaType;
      }

      const resolvedMediaType =
        normalizeImageMediaType(file.mediaType) ?? file.mediaType ?? "";
      if (isSupportedImageMediaType(resolvedMediaType)) {
        if (fetchResult?.lookupPath === "metadata") {
          metadataLookupImageCount += 1;
        } else if (fetchResult?.lookupPath === "legacy_fallback") {
          legacyFallbackImageCount += 1;
        }
      }
    }
  });

  const persistedImageCount =
    metadataLookupImageCount + legacyFallbackImageCount;
  if (persistedImageCount > 0) {
    console.info(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: "info",
        event: "persisted_image_reload_succeeded",
        service: telemetryContext?.triggerRunId ? "agent-long" : "chat-handler",
        environment:
          process.env.TRIGGER_ENV ??
          process.env.VERCEL_ENV ??
          process.env.NODE_ENV ??
          "unknown",
        request_id:
          telemetryContext?.requestId ??
          telemetryContext?.triggerRunId ??
          "unavailable",
        user_id: userId,
        chat_id: telemetryContext?.chatId,
        trigger_run_id: telemetryContext?.triggerRunId,
        mode,
        subscription_tier: subscription,
        reload_stage: "owner_checked_storage_lookup",
        image_count: persistedImageCount,
        metadata_lookup_image_count: metadataLookupImageCount,
        legacy_fallback_image_count: legacyFallbackImageCount,
      }),
    );
  }

  const entries = Array.from(filesToProcess.entries());
  const REMOTE_IO_CONCURRENCY = 4;
  type PreparedFileResolution = {
    fileKey: string;
    file: (typeof entries)[number][1];
    finalUrl: string;
    isSupportedImage: boolean;
    effectiveImageSize:
      | Awaited<ReturnType<typeof probeImageSize>>
      | { readonly bytes: number; readonly source: "file_record" }
      | null;
    imageLimit: number;
    shouldOmitImage: boolean;
    shouldOmitUnverifiedImage: boolean;
    shouldOmitInvalidImage: boolean;
    canSkipImageValidation: boolean;
    normalizedValidatedMediaType: string | undefined;
    imageValidation: Awaited<ReturnType<typeof validateImageUrl>> | null;
  };
  const resolvedEntries = new Array<PreparedFileResolution | undefined>(
    entries.length,
  );
  let nextEntryIndex = 0;
  const workerCount = Math.min(REMOTE_IO_CONCURRENCY, entries.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextEntryIndex < entries.length) {
        const entryIndex = nextEntryIndex++;
        const [fileKey, file] = entries[entryIndex];
        if (!file.url) continue;

        // Ask and Agent modes both pass owner-checked signed HTTPS S3 URLs directly
        // to OpenRouter's file-parser without re-downloading and base64-encoding the
        // PDF on every turn. Inline base64 remains available as a fallback when a
        // caller explicitly requests it or when a URL is not HTTPS.
        const shouldInlineAskPdf =
          mode === "ask" &&
          file.mediaType === "application/pdf" &&
          (options?.inlineAskPdfs === true || !isHttpsUrl(file.url));
        const finalUrl = shouldInlineAskPdf
          ? await convertUrlToBase64DataUrl(file.url, "application/pdf").catch(
              () => file.url!,
            )
          : file.url;

        const normalizedMediaType =
          normalizeImageMediaType(file.mediaType) ?? file.mediaType;
        const isSupportedImage = isSupportedImageMediaType(
          normalizedMediaType ?? "",
        );
        const trustedImageSize =
          typeof file.sizeBytes === "number"
            ? ({ bytes: file.sizeBytes, source: "file_record" } as const)
            : null;
        // Legacy stored images can lack trusted size metadata in either mode.
        // Probe Agent images too so oversized files stay sandbox-only.
        const shouldProbeImageSize =
          isSupportedImage && file.url && !trustedImageSize;
        const probedImageSize = shouldProbeImageSize
          ? await probeImageSize(file.url, MAX_IMAGE_SIZE)
          : null;
        const effectiveImageSize = trustedImageSize ?? probedImageSize;
        const imageLimit =
          effectiveImageSize &&
          effectiveImageSize.bytes > MAX_PROVIDER_IMAGE_DOWNLOAD_SIZE
            ? MAX_PROVIDER_IMAGE_DOWNLOAD_SIZE
            : MAX_IMAGE_SIZE;
        const shouldOmitImage =
          isSupportedImage &&
          effectiveImageSize != null &&
          effectiveImageSize.bytes > imageLimit;
        const shouldOmitUnverifiedImage =
          isSupportedImage &&
          mode !== "agent" &&
          !!file.url &&
          effectiveImageSize == null;
        const normalizedValidatedMediaType =
          typeof file.validatedMediaType === "string"
            ? (normalizeImageMediaType(file.validatedMediaType) ??
              file.validatedMediaType)
            : undefined;
        const validatedMediaTypeMatches =
          normalizedValidatedMediaType !== undefined
            ? isSupportedImageMediaType(normalizedValidatedMediaType)
            : isSupportedImageMediaType(normalizedMediaType ?? "");
        // Only skip re-downloading immutable S3 objects whose Convex record is
        // already marked image_validated === true with trusted size & media type.
        const canSkipImageValidation =
          Boolean(file.fileId) &&
          file.imageValidated === true &&
          trustedImageSize !== null &&
          validatedMediaTypeMatches;
        const shouldValidateImage =
          isSupportedImage &&
          !!file.url &&
          !shouldOmitImage &&
          !shouldOmitUnverifiedImage &&
          !canSkipImageValidation;
        const imageValidation = shouldValidateImage
          ? await validateImageUrl(file.url, normalizedMediaType, imageLimit)
          : null;
        const shouldOmitInvalidImage = imageValidation?.valid === false;

        resolvedEntries[entryIndex] = {
          fileKey,
          file,
          finalUrl,
          isSupportedImage,
          effectiveImageSize,
          imageLimit,
          shouldOmitImage,
          shouldOmitUnverifiedImage,
          shouldOmitInvalidImage,
          canSkipImageValidation,
          normalizedValidatedMediaType,
          imageValidation,
        };
      }
    }),
  );

  for (let i = 0; i < resolvedEntries.length; i++) {
    const resolved = resolvedEntries[i];
    if (!resolved) continue;
    const {
      fileKey,
      file,
      finalUrl,
      isSupportedImage,
      effectiveImageSize,
      imageLimit,
      shouldOmitImage,
      shouldOmitUnverifiedImage,
      shouldOmitInvalidImage,
      canSkipImageValidation,
      normalizedValidatedMediaType,
      imageValidation,
    } = resolved;

    if (canSkipImageValidation && normalizedValidatedMediaType) {
      file.mediaType = normalizedValidatedMediaType;
    } else if (imageValidation?.valid) {
      file.mediaType = imageValidation.mediaType;
      if (file.fileId) {
        pendingValidationPersists.push(
          markFileImageValidated({
            userId,
            fileId: file.fileId,
            validatedMediaType: imageValidation.mediaType,
          }),
        );
      }
    }

    if (
      (shouldOmitImage ||
        shouldOmitUnverifiedImage ||
        shouldOmitInvalidImage) &&
      mode !== "agent"
    ) {
      logger.warn("image_attachment_omitted_before_provider_call", {
        event: "image_attachment_omitted_before_provider_call",
        service: "chat-handler",
        file_id: file.fileId,
        file_ref: file.fileId ? "file_id" : "inline_url",
        file_key: file.fileId ? fileKey : undefined,
        media_type: file.mediaType,
        size_bytes: effectiveImageSize?.bytes,
        limit_bytes: imageLimit,
        size_source: effectiveImageSize?.source,
        reason: shouldOmitImage
          ? "size_exceeded"
          : shouldOmitUnverifiedImage
            ? "size_unverified"
            : "invalid_image",
        validation_reason:
          imageValidation && !imageValidation.valid
            ? imageValidation.reason
            : undefined,
        detected_media_type:
          imageValidation && !imageValidation.valid
            ? imageValidation.detectedMediaType
            : undefined,
        mode,
      });
    }

    file.positions.forEach(({ messageIndex, partIndex }) => {
      const filePart = messages[messageIndex].parts![partIndex] as any;
      if (filePart.type !== "file") return;
      if (typeof file.sizeBytes === "number") {
        filePart.size = file.sizeBytes;
      }
      if (file.mediaType) {
        filePart.mediaType =
          normalizeImageMediaType(file.mediaType) ?? file.mediaType;
      }
      if (file.auxiliaryVisionDescription) {
        filePart.auxiliaryVisionDescription = file.auxiliaryVisionDescription;
        filePart.auxiliaryVisionModel = file.auxiliaryVisionModel;
      }

      if ((shouldOmitImage || shouldOmitInvalidImage) && mode === "agent") {
        filePart.url = finalUrl;
        providerUnsafeImageParts.add(filePart);
      } else if (shouldOmitImage && mode !== "agent") {
        messages[messageIndex].parts![partIndex] = {
          type: "text",
          text: imageOmittedText(
            filePart.name,
            effectiveImageSize!.bytes,
            imageLimit,
          ),
        };
      } else if (shouldOmitUnverifiedImage) {
        messages[messageIndex].parts![partIndex] = {
          type: "text",
          text: unverifiedImageOmittedText(filePart.name),
        };
      } else if (shouldOmitInvalidImage) {
        messages[messageIndex].parts![partIndex] = {
          type: "text",
          text: invalidImageOmittedText(filePart.name),
        };
      } else {
        filePart.url = finalUrl;
        // `collectFilesToProcess` cleared any request URL for stored files, so
        // a URL here came from the validated owner-checked lookup above.
        if (
          mode === "agent" &&
          isSupportedImage &&
          file.fileId &&
          finalUrl === file.url &&
          messages[messageIndex].role === "user"
        ) {
          ownerCheckedUserImageUrls.push({
            fileId: file.fileId,
            url: finalUrl,
          });
        }
      }
    });
  }
  if (pendingValidationPersists.length > 0) {
    await Promise.allSettled(pendingValidationPersists);
  }
  return ownerCheckedUserImageUrls;
};

const markFileImageValidated = async ({
  userId,
  fileId,
  validatedMediaType,
}: {
  userId: string;
  fileId: string;
  validatedMediaType: string;
}): Promise<void> => {
  const resolvedServiceKey = process.env.CONVEX_SERVICE_ROLE_KEY || serviceKey;
  if (!resolvedServiceKey) return;
  const client = getConvexClient();
  if (typeof client?.mutation !== "function") return;
  try {
    await client.mutation(api.fileStorage.markImageValidated, {
      serviceKey: resolvedServiceKey,
      userId,
      fileId: fileId as Id<"files">,
      validatedMediaType,
    });
  } catch (error) {
    logger.warn("image_validation_cache_failed", {
      event: "image_validation_cache_failed",
      service: "chat-handler",
      user_id: userId,
      file_id: fileId,
      media_type: validatedMediaType,
      error: stringifyRedactedError(error),
    });
  }
};

export const cacheAuxiliaryVisionDescription = async ({
  userId,
  fileId,
  description,
  model,
}: {
  userId: string;
  fileId: string;
  description: string;
  model: string;
}): Promise<void> => {
  if (!serviceKey) {
    logger.warn("auxiliary_vision_description_cache_skipped", {
      event: "auxiliary_vision_description_cache_skipped",
      service: "chat-handler",
      reason: "missing_service_key",
      user_id: userId,
      file_id: fileId,
      model,
    });
    return;
  }
  try {
    await getConvexClient().mutation(
      api.fileStorage.saveAuxiliaryVisionDescription,
      {
        serviceKey,
        userId,
        fileId: fileId as Id<"files">,
        description,
        model,
      },
    );
  } catch (error) {
    logger.warn("auxiliary_vision_description_cache_failed", {
      event: "auxiliary_vision_description_cache_failed",
      service: "chat-handler",
      user_id: userId,
      file_id: fileId,
      model,
      error: stringifyRedactedError(error),
    });
  }
};

/**
 * Removes file parts that don't have a URL (failed to fetch).
 * These would cause AI_InvalidPromptError since file parts require actual content.
 */
const removeFilePartsWithoutUrls = (messages: UIMessage[]) => {
  messages.forEach((msg) => {
    if (!msg.parts) return;
    msg.parts = msg.parts.filter(
      (part: any) => part?.type !== "file" || !!part.url,
    );
  });
};

const isProviderVisibleAgentFilePart = (part: any): boolean => {
  if (part?.type !== "file") return false;
  if (providerUnsafeImageParts.has(part)) return false;
  const mediaType = part.mediaType ?? "";
  if (
    !isSupportedImageMediaType(mediaType) &&
    mediaType !== "application/pdf"
  ) {
    return false;
  }

  const size =
    typeof part.size === "number"
      ? part.size
      : typeof part.sizeBytes === "number"
        ? part.sizeBytes
        : 0;

  return !isSandboxOnlyAgentUpload({
    mode: "agent",
    size,
    mediaType,
  });
};

const applyModeSpecificTransforms = async (
  messages: UIMessage[],
  mode: ChatMode,
  userId: string,
  sandboxFiles: SandboxFile[],
  uploadBasePath?: string,
  maxFileTokens?: number,
  allowLocalDesktopFiles?: boolean,
) => {
  const fileIds = extractAllFileIdsFromMessages(messages);

  if (mode === "agent") {
    collectSandboxFiles(messages, sandboxFiles, uploadBasePath, {
      allowLocalDesktopFiles,
      getAttachmentTagKind: (part) =>
        isProviderVisibleAgentFilePart(part) &&
        isSupportedImageMediaType(part.mediaType ?? "")
          ? "inline-image"
          : "attachment",
    });
    removeNonProviderVisibleAgentFileParts(messages);
  } else {
    const nonMediaFileIds = filterNonMediaFileIds(messages, fileIds);
    if (nonMediaFileIds.length > 0) {
      await addDocumentContentToMessages(
        messages,
        nonMediaFileIds,
        userId,
        maxFileTokens,
      );
    }
    removeAudioFileParts(messages);
  }

  // Remove any file parts that failed to get URLs to prevent AI_InvalidPromptError
  removeFilePartsWithoutUrls(messages);

  for (const message of messages) {
    for (const part of message.parts ?? []) {
      if (part.type !== "file") continue;
      const filename = (part as FilePart).name || part.filename || "file";
      // The SDK reads filename, while saved HackerAI attachments use name.
      // Agent recovery matches this value to the sanitized sandbox tag.
      part.filename =
        mode === "agent" ? sanitizeFilenameForTerminal(filename) : filename;
    }
  }
};

/**
 * Processes all file attachments in messages for AI model consumption
 *
 * Transforms file parts based on chat mode:
 * - **Ask mode**: Converts non-media files to document content, keeps images/PDFs as file parts
 * - **Agent mode**: Prepares all files for sandbox upload and keeps provider-safe images/PDFs as file parts
 *
 * Processing steps:
 * 1. Generates fresh URLs for files (prevents expiration)
 * 2. Keeps signed HTTPS URLs for PDFs (with optional inline base64 fallback)
 * 3. Detects media files (images/PDFs)
 * 4. Applies mode-specific transforms:
 *    - Ask: Injects document content for text files, removes audio
 *    - Agent: Collects files for sandbox, adds attachment tags, removes files that cannot be sent to the provider
 *
 * @param messages - Messages to process
 * @param mode - Chat mode ("ask" or "agent")
 * @param userId - Authenticated requester used to authorize stored file IDs
 * @param uploadBasePath - Override for agent mode (/home/user/upload or /tmp/hackerai-upload for local dangerous)
 * @returns Processed messages with file metadata and sandbox files for upload
 */
export const processMessageFiles = async (
  messages: UIMessage[],
  mode: ChatMode,
  userId: string,
  uploadBasePath?: string,
  subscription?: SubscriptionTier,
  allowLocalDesktopFiles: boolean = false,
  telemetryContext?: PersistedImageReloadTelemetryContext,
  options?: ProcessMessageFilesOptions,
): Promise<{
  messages: UIMessage[];
  hasMediaFiles: boolean;
  sandboxFiles: SandboxFile[];
  containsPdfFiles: boolean;
  ownerCheckedUserImageUrls: OwnerCheckedUserImageUrl[];
}> => {
  if (!messages.length) {
    return {
      messages,
      hasMediaFiles: false,
      sandboxFiles: [],
      containsPdfFiles: false,
      ownerCheckedUserImageUrls: [],
    };
  }

  let hasAnyFilePart = false;
  for (let i = 0; i < messages.length; i++) {
    const parts = messages[i].parts as Array<{ type?: unknown }> | undefined;
    if (!parts) continue;
    for (let j = 0; j < parts.length; j++) {
      if (parts[j]?.type === "file") {
        hasAnyFilePart = true;
        break;
      }
    }
    if (hasAnyFilePart) break;
  }
  if (!hasAnyFilePart) {
    return {
      messages,
      hasMediaFiles: false,
      sandboxFiles: [],
      containsPdfFiles: false,
      ownerCheckedUserImageUrls: [],
    };
  }

  // Only messages containing file parts are mutated downstream; keep all other
  // messages (including large assistant tool outputs) by reference.
  const updatedMessages = messages.map((msg) => {
    const parts = msg.parts as Array<Record<string, unknown>> | undefined;
    if (!parts || !parts.some((part) => part?.type === "file")) {
      return msg;
    }
    return {
      ...msg,
      parts: parts.map((part) => (part?.type === "file" ? { ...part } : part)),
    } as UIMessage;
  });
  const sandboxFiles: SandboxFile[] = [];

  if (mode !== "agent") {
    replaceOversizedImageParts(updatedMessages);
  }
  replaceUntrustedImageUrlParts(updatedMessages);

  const { hasMedia, files } = collectFilesToProcess(updatedMessages, mode);

  const ownerCheckedUserImageUrls =
    files.size > 0
      ? await applyUrlsToFileParts(
          updatedMessages,
          files,
          mode,
          userId,
          subscription,
          telemetryContext,
          options,
        )
      : [];

  const maxFileTokens = subscription
    ? getMaxFileTokens(subscription)
    : undefined;

  await applyModeSpecificTransforms(
    updatedMessages,
    mode,
    userId,
    sandboxFiles,
    uploadBasePath,
    maxFileTokens,
    allowLocalDesktopFiles,
  );

  return {
    messages: updatedMessages,
    hasMediaFiles: hasMedia,
    sandboxFiles,
    containsPdfFiles: containsPdfAttachments(updatedMessages),
    ownerCheckedUserImageUrls,
  };
};

const filterNonMediaFileIds = (
  messages: UIMessage[],
  fileIds: Id<"files">[],
): Id<"files">[] => {
  const mediaFileIds = new Set<string>();

  messages.forEach((msg) => {
    if (!msg.parts) return;
    (msg.parts as any[]).forEach((part) => {
      if (part.type === "file" && part.fileId && isMediaFile(part.mediaType)) {
        mediaFileIds.add(part.fileId);
      }
    });
  });

  return fileIds.filter((fileId) => !mediaFileIds.has(fileId));
};

const formatDocument = (
  id: string,
  name: string,
  content: string,
) => `<document id="${id}">
<source>${name}</source>
<document_content>${content}</document_content>
</document>`;

const formatUnprocessableDocument = (name: string, reason: string) =>
  `<document>
<source>${name}</source>
<document_content>${reason}</document_content>
</document>`;

const addDocumentContentToMessages = async (
  messages: UIMessage[],
  fileIds: Id<"files">[],
  userId: string | undefined,
  maxFileTokens: number = getMaxFileTokens("pro"),
): Promise<void> => {
  if (!fileIds.length || !messages.length) return;
  if (!userId) {
    logger.warn("document_content_fetch_skipped_missing_user_id", {
      event: "document_content_fetch_skipped_missing_user_id",
      service: "chat-handler",
      file_count: fileIds.length,
    });
    return;
  }

  try {
    const fileContents = await getConvexClient().query(
      api.fileStorage.getFileContentByFileIds,
      { serviceKey, userId, fileIds },
    );

    const processableFiles = new Map<
      string,
      { name: string; content: string }
    >();
    const unprocessableFiles = new Map<
      string,
      { name: string; reason: string }
    >();

    fileContents.forEach((file: FileContent) => {
      // Check if file exceeds token limit for ask mode
      if (file.tokenSize > maxFileTokens) {
        unprocessableFiles.set(file.id, {
          name: file.name,
          reason: `This file is too large for ask mode (${file.tokenSize.toLocaleString()} tokens, limit: ${maxFileTokens.toLocaleString()} tokens). Please use agent mode to access this file, where you can use terminal tools to analyze it.`,
        });
      } else if (file.content?.trim()) {
        processableFiles.set(file.id, {
          name: file.name,
          content: file.content,
        });
      } else {
        unprocessableFiles.set(file.id, {
          name: file.name,
          reason:
            "This file has no readable text content. If you need to process this file, please use agent mode where you can use terminal tools to analyze binary or complex file formats.",
        });
      }
    });

    messages.forEach((msg) => {
      if (!msg.parts) return;

      const documents: string[] = [];
      const fileIdsToRemove = new Set<string>();

      (msg.parts as any[]).forEach((part) => {
        if (part.type !== "file" || !part.fileId) return;

        if (unprocessableFiles.has(part.fileId)) {
          const { name, reason } = unprocessableFiles.get(part.fileId)!;
          documents.push(formatUnprocessableDocument(name, reason));
          fileIdsToRemove.add(part.fileId);
        } else if (processableFiles.has(part.fileId)) {
          const { name, content } = processableFiles.get(part.fileId)!;
          documents.push(formatDocument(part.fileId, name, content));
          fileIdsToRemove.add(part.fileId);
        }
      });

      if (documents.length > 0) {
        msg.parts.unshift({
          type: "text",
          text: `<documents>\n${documents.join("\n\n")}\n</documents>`,
        });
        msg.parts = msg.parts.filter(
          (part: any) =>
            part.type !== "file" || !fileIdsToRemove.has(part.fileId),
        );
      }
    });
  } catch (error) {
    logger.warn("document_content_fetch_failed", {
      event: "document_content_fetch_failed",
      service: "chat-handler",
      error: stringifyRedactedError(error),
      file_count: fileIds.length,
    });
  }
};

const pruneFileParts = (
  messages: UIMessage[],
  shouldKeep: (mediaType?: string) => boolean,
) => {
  messages.forEach((msg) => {
    if (!msg.parts) return;
    msg.parts = msg.parts.filter(
      (part: any) => part?.type !== "file" || shouldKeep(part.mediaType),
    );
  });
};

const removeNonProviderVisibleAgentFileParts = (messages: UIMessage[]) => {
  messages.forEach((msg) => {
    if (!msg.parts) return;
    msg.parts = msg.parts.filter((part: any) => {
      if (part?.type !== "file") return true;
      return isProviderVisibleAgentFilePart(part);
    });
  });
};

const removeAudioFileParts = (messages: UIMessage[]) =>
  pruneFileParts(messages, (mediaType) => !mediaType?.startsWith("audio/"));
