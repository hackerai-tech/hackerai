import {
  FileMessagePart,
  LocalDesktopFile,
  UploadedFileState,
} from "@/types/file";
import type { ChatMode } from "@/types/chat";
import {
  AGENT_MODE_MAX_FILES_LIMIT,
  getMaxFilesLimitForUploadMode,
  isSupportedImageMediaType,
  MAX_ASK_FILE_SIZE_BYTES,
  MAX_PROVIDER_IMAGE_SIZE_BYTES,
  validateUploadPolicy,
} from "./upload-policy";

export {
  AGENT_MODE_MAX_FILES_LIMIT,
  ASK_MODE_MAX_FILES_LIMIT,
  isSupportedImageMediaType,
} from "./upload-policy";

/** Rate limit info returned from upload URL generation */
export type RateLimitInfo = {
  remaining: number;
  limit: number;
  reset: number; // Unix timestamp (ms) when the limit resets
};

/** Result of upload URL generation with optional rate limit info */
export type UploadUrlResult = {
  uploadUrl: string;
  rateLimit?: RateLimitInfo;
};

/** Maximum file size allowed (10MB) */
export const MAX_FILE_SIZE = MAX_ASK_FILE_SIZE_BYTES;

/**
 * Maximum image size allowed (5MB).
 * Anthropic's Vertex/API endpoints reject base64 images over 5 MiB of raw bytes,
 * and OpenRouter re-encodes our S3 URLs as base64 before forwarding.
 */
export const MAX_IMAGE_SIZE = MAX_PROVIDER_IMAGE_SIZE_BYTES;

/** Maximum number of files allowed to be uploaded at once */
export const MAX_FILES_LIMIT = AGENT_MODE_MAX_FILES_LIMIT;

export function getMaxFilesLimitForMode(mode: ChatMode): number {
  return getMaxFilesLimitForUploadMode(mode);
}

/**
 * Check if file is an image
 */
export function isImageFile(file: File | LocalDesktopFile): boolean {
  return file.type.startsWith("image/");
}

/** DNG originals use file cards even when labeled as images. */
const DNG_MEDIA_TYPES = new Set([
  "image/dng",
  "image/x-dng",
  "image/x-adobe-dng",
]);

/**
 * Whether an attachment should be shown as an inline image tile rather than
 * the ordinary file card. Raw DNG originals stay downloadable files even when
 * their media type is missing or mislabeled.
 */
export function canPreviewImageInline(
  mediaType?: string,
  fileName?: string,
): boolean {
  if (!mediaType?.startsWith("image/")) return false;
  const essence = mediaType.split(";")[0].trim().toLowerCase();
  if (DNG_MEDIA_TYPES.has(essence)) return false;
  return !fileName?.toLowerCase().endsWith(".dng");
}

/** Media types (besides text/*) whose content can be shown as plain text */
const TEXT_VIEWABLE_MEDIA_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/javascript",
  "application/x-javascript",
  "application/typescript",
  "application/x-typescript",
  "application/x-sh",
  "application/x-csh",
  "application/x-perl",
  "application/x-awk",
  "application/x-powershell",
  "application/x-bat",
  "application/x-yaml",
  "application/yaml",
  "application/csv",
  "application/sql",
  "application/vnd.coffeescript",
  "application/json5",
  "application/xml-dtd",
  "application/x-m4",
  "application/x-code-workspace",
]);

/** File extensions whose content can be shown as plain text */
const TEXT_VIEWABLE_EXTENSIONS = new Set([
  "txt",
  "md",
  "markdown",
  "mdx",
  "csv",
  "tsv",
  "json",
  "jsonl",
  "xml",
  "yaml",
  "yml",
  "toml",
  "ini",
  "env",
  "log",
  "js",
  "jsx",
  "ts",
  "tsx",
  "mjs",
  "cjs",
  "html",
  "htm",
  "css",
  "scss",
  "sass",
  "less",
  "py",
  "rb",
  "go",
  "rs",
  "java",
  "kt",
  "c",
  "h",
  "cpp",
  "cc",
  "hpp",
  "cs",
  "php",
  "sh",
  "bash",
  "zsh",
  "csh",
  "pl",
  "pm",
  "awk",
  "ps1",
  "bat",
  "cmd",
  "sql",
  "graphql",
  "gql",
  "coffee",
  "json5",
  "dtd",
  "m4",
]);

/** Lowercase extensionless or conventional file names that hold plain text */
const TEXT_VIEWABLE_BASENAMES = new Set([
  "dockerfile",
  "containerfile",
  "jenkinsfile",
  "procfile",
  "vagrantfile",
  "brewfile",
  "justfile",
  "tiltfile",
  "caddyfile",
  "makefile",
  "gnumakefile",
  "gemfile",
  "pipfile",
  "podfile",
  "rakefile",
  "copying",
  "go.mod",
  "go.sum",
  "go.work",
  ".editorconfig",
  ".gitattributes",
  ".gitconfig",
  ".gitmodules",
  ".git-blame-ignore-revs",
  "codeowners",
  ".profile",
  ".bash_profile",
  ".bash_login",
  ".zprofile",
  ".zshenv",
  ".zlogin",
  ".bash_logout",
  ".zlogout",
  ".mailmap",
  "notice",
  "authors",
  "contributors",
  "changelog",
  ".node-version",
  ".python-version",
  ".ruby-version",
  ".tool-versions",
  ".java-version",
  ".go-version",
  ".terraform-version",
  "fastfile",
  "appfile",
  ".bazelversion",
  ".php-version",
  ".swift-version",
  ".bun-version",
  ".deno-version",
  "rust-toolchain",
  ".clang-format",
  ".clang-tidy",
  ".flake8",
  ".htaccess",
  ".clangd",
  ".swift-format",
  ".yamllint",
  ".bash_aliases",
  ".login",
  ".logout",
  "build.zig.zon",
]);

/**
 * Lowercase extensions that hold plain text but are only trusted when the
 * media type is missing or generic, so a specific binary type still wins.
 */
const GENERIC_TYPE_TEXT_EXTENSIONS = new Set([
  "rake",
  "gemspec",
  "podspec",
  "tf",
  "tfvars",
  "hcl",
  "proto",
  "prisma",
  "bzl",
  "bazel",
  "nix",
  "astro",
  "erb",
  "code-workspace",
  "nuspec",
  "har",
  "bicep",
  "http",
  "iml",
  "graphqls",
  "dbml",
  "bicepparam",
  "rest",
]);

/**
 * Check if a file is a PDF by media type only.
 * Extension-only detection can route active content into the PDF iframe preview.
 */
export function isPdfFile(file: File | LocalDesktopFile): boolean {
  return file.type?.split(";")[0]?.trim().toLowerCase() === "application/pdf";
}

/**
 * Check if a file's content can be previewed as plain text.
 * Uses the media type first, then falls back to the file extension, then to
 * well-known text file names (Dockerfile, .gitignore) with a generic type.
 */
export function isTextViewableFile(file: File | LocalDesktopFile): boolean {
  const mediaType = file.type?.split(";")[0].trim().toLowerCase() ?? "";
  if (mediaType.startsWith("text/")) return true;
  if (TEXT_VIEWABLE_MEDIA_TYPES.has(mediaType)) return true;

  const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
  if (TEXT_VIEWABLE_EXTENSIONS.has(extension)) return true;

  const basename = file.name.split(/[\\/]/).pop()?.toLowerCase() ?? "";
  // Linux can identify the Go module manifest as music or an object file.
  if (mediaType === "audio/x-mod" || mediaType === "application/x-object") {
    return basename === "go.mod";
  }
  if (mediaType && mediaType !== "application/octet-stream") return false;

  return (
    (basename.includes(".") && GENERIC_TYPE_TEXT_EXTENSIONS.has(extension)) ||
    TEXT_VIEWABLE_BASENAMES.has(basename) ||
    /^licen[cs]e(-[a-z0-9]+)*$/.test(basename) ||
    /^\.[a-z]*ignore$/.test(basename) ||
    /^\.[a-z]+rc$/.test(basename)
  );
}

/**
 * Validate file for upload
 */
export function validateFile(
  file: File | LocalDesktopFile,
  options: { mode?: ChatMode } = {},
): {
  valid: boolean;
  error?: string;
} {
  const validation = validateUploadPolicy({
    mode: options.mode ?? "ask",
    size: file.size,
    mediaType: file.type || "application/octet-stream",
  });
  return validation.valid
    ? { valid: true }
    : { valid: false, error: validation.message };
}

/**
 * Validate that an image file can be decoded/rendered
 * Only validates LLM-supported image formats (PNG, JPEG, WebP, GIF)
 */
export async function validateImageFile(
  file: File,
): Promise<{ valid: boolean; error?: string }> {
  if (!isSupportedImageMediaType(file.type)) {
    return { valid: true };
  }

  try {
    if (typeof createImageBitmap === "function") {
      const bitmap = await createImageBitmap(file);
      bitmap.close();
      return { valid: true };
    }

    // Fallback: Use Image API
    return new Promise((resolve) => {
      const img = new Image();
      const objectUrl = URL.createObjectURL(file);

      img.onload = () => {
        URL.revokeObjectURL(objectUrl);
        resolve({ valid: true });
      };

      img.onerror = () => {
        URL.revokeObjectURL(objectUrl);
        resolve({
          valid: false,
          error: "Image file is corrupt or cannot be decoded",
        });
      };

      img.src = objectUrl;
    });
  } catch (error) {
    return {
      valid: false,
      error: `Image validation failed: ${error instanceof Error ? error.message : "Unknown error"}`,
    };
  }
}

/**
 * Create file message part from uploaded file state
 */
export function createFileMessagePartFromUploadedFile(
  uploadedFile: UploadedFileState,
): FileMessagePart | null {
  if (!uploadedFile.uploaded) {
    return null;
  }

  if (uploadedFile.storage === "local-desktop") {
    if (!uploadedFile.localAttachmentId || !uploadedFile.localPath) {
      return null;
    }

    return {
      type: "file" as const,
      mediaType: uploadedFile.file.type || "application/octet-stream",
      name: uploadedFile.file.name,
      size: uploadedFile.file.size,
      storage: "local-desktop",
      localAttachmentId: uploadedFile.localAttachmentId,
      localPath: uploadedFile.localPath,
      ...(uploadedFile.generatedSource
        ? { generatedSource: uploadedFile.generatedSource }
        : {}),
    };
  }

  if (!uploadedFile.fileId) {
    return null;
  }

  return {
    type: "file" as const,
    mediaType: uploadedFile.file.type || "application/octet-stream",
    fileId: uploadedFile.fileId,
    name: uploadedFile.file.name,
    size: uploadedFile.file.size,
    storage: "s3",
    ...(uploadedFile.generatedSource
      ? { generatedSource: uploadedFile.generatedSource }
      : {}),
  };
}

/**
 * Format file size for display
 */
export function formatFileSize(bytes: number): string {
  if (bytes === 0) return "0 B";

  const k = 1024;
  const sizes = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));

  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(2))} ${sizes[i]}`;
}

/**
 * Convert file to base64 data URL for preview
 */
export function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}
