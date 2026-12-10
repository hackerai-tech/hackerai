"use client";

import { toast } from "sonner";
import { hasAuthenticatedBefore } from "@/lib/utils/client-storage";
import {
  DESKTOP_BINARY_SAVE_LIMIT,
  DESKTOP_SAVE_LIMIT_MESSAGE,
  FileTooLargeError,
} from "@/lib/utils/file-save-limits";

export const DESKTOP_UPDATE_URL =
  "https://github.com/hackerai-tech/hackerai/releases/latest";

export const DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT =
  "hackerai:desktop-subscription-checkout-opened";

declare global {
  interface Window {
    __TAURI_INTERNALS__?: unknown;
  }
}

function detectTauri(): boolean {
  return (
    typeof window !== "undefined" && window.__TAURI_INTERNALS__ !== undefined
  );
}

export function isTauriEnvironment(): boolean {
  return detectTauri();
}

export function useTauri(): { isTauri: boolean } {
  const isTauri = detectTauri();
  return { isTauri };
}

export async function openInBrowser(url: string): Promise<boolean> {
  if (!detectTauri()) {
    return false;
  }

  try {
    const opener = await import("@tauri-apps/plugin-opener");
    await opener.openUrl(url);
    return true;
  } catch (err) {
    console.error("[Tauri] Failed to open URL in browser:", url, err);
    return false;
  }
}

async function openExternalCheckout(
  url: string,
  nextStep: string,
): Promise<boolean> {
  if (await openInBrowser(url)) {
    toast.success("Checkout opened in your browser", {
      description: nextStep,
    });
    return true;
  }
  window.location.href = url;
  return false;
}

/**
 * Opens a credit checkout without replacing the Desktop app's page: unloading
 * it ends every local run on this computer. Desktop uses the system browser;
 * the balance updates in the app once payment completes. The web app, or a
 * Desktop whose browser won't open, navigates as before. Returns true when the
 * checkout opened in the system browser.
 */
export async function openCreditCheckout(
  url: string,
  {
    nextStep = "Finish paying there. Your balance updates here automatically.",
  }: { nextStep?: string } = {},
): Promise<boolean> {
  return openExternalCheckout(url, nextStep);
}

/**
 * Opens a subscription or hosted-invoice checkout in the system browser on
 * Desktop so Apple Pay, Google Pay, saved cards, and password managers work
 * without unloading the app window or interrupting local runs. Falls back to
 * in-window navigation on the web or if the system browser fails to open.
 */
export async function openSubscriptionCheckout(
  url: string,
  {
    nextStep = "Finish paying there. Return here and your plan will update automatically.",
  }: { nextStep?: string } = {},
): Promise<boolean> {
  const openedInBrowser = await openExternalCheckout(url, nextStep);
  if (openedInBrowser) {
    window.dispatchEvent(new Event(DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT));
  }
  return openedInBrowser;
}

async function promptDesktopUpdate(): Promise<void> {
  toast.error("Update HackerAI Desktop to sign in", {
    description:
      "This version is missing the secure sign-in bridge. Opening the latest desktop download in your browser.",
  });

  const opened = await openInBrowser(DESKTOP_UPDATE_URL);
  if (!opened) {
    window.location.href = DESKTOP_UPDATE_URL;
  }
}

type AuthFallbackPath =
  "/login" | "/signup" | `/login?${string}` | `/signup?${string}`;

type NavigateToAuthOptions = {
  preferSignInForReturningUser?: boolean;
};

function resolveAuthPath(
  fallbackPath: AuthFallbackPath,
  options?: NavigateToAuthOptions,
): AuthFallbackPath {
  if (!options?.preferSignInForReturningUser || !hasAuthenticatedBefore()) {
    return fallbackPath;
  }

  const authUrl = new URL(fallbackPath, window.location.origin);
  if (authUrl.pathname !== "/signup") {
    return fallbackPath;
  }

  authUrl.pathname = "/login";
  return `${authUrl.pathname}${authUrl.search}` as AuthFallbackPath;
}

export async function navigateToAuth(
  fallbackPath: AuthFallbackPath,
  options?: NavigateToAuthOptions,
): Promise<void> {
  const resolvedPath = resolveAuthPath(fallbackPath, options);

  if (detectTauri()) {
    try {
      let loginUrl = `${window.location.origin}/desktop-login`;
      const fallbackUrl = new URL(resolvedPath, window.location.origin);
      const authSearchParams = new URLSearchParams(fallbackUrl.search);
      let invoke: <T>(
        cmd: string,
        args?: Record<string, unknown>,
      ) => Promise<T>;

      try {
        ({ invoke } = await import("@tauri-apps/api/core"));
      } catch (err) {
        console.error("[Tauri] Failed to load Tauri invoke API:", err);
        await promptDesktopUpdate();
        return;
      }

      try {
        const desktopAuthState = await invoke<string>(
          "prepare_desktop_auth_state",
        );
        authSearchParams.set("desktop_state", desktopAuthState);
      } catch (err) {
        console.error("[Tauri] Failed to prepare desktop auth state:", err);
        await promptDesktopUpdate();
        return;
      }

      if (fallbackUrl.pathname === "/signup") {
        authSearchParams.set("screen_hint", "sign-up");
      }

      // In dev mode, pass the local auth callback port so the server
      // redirects to localhost instead of the hackerai:// deep link
      try {
        const port = await invoke<number>("get_dev_auth_port");
        if (port > 0) {
          authSearchParams.set("dev_callback_port", String(port));
        }
      } catch {
        // Not in dev mode or command not available
      }

      const query = authSearchParams.toString();
      if (query) {
        loginUrl += `?${query}`;
      }

      const opened = await openInBrowser(loginUrl);
      if (opened) return;
    } catch {
      // Fall through to web navigation
    }
  }
  window.location.href = resolvedPath;
}

/**
 * Get the local command execution server info (port + auth token).
 * Returns null if not in Tauri or server not started.
 */
export async function getCmdServerInfo(): Promise<{
  port: number;
  token: string;
} | null> {
  if (!detectTauri()) {
    return null;
  }

  try {
    const { invoke } = await import("@tauri-apps/api/core");
    const info = await invoke<{
      port: number;
      token: string;
    }>("get_cmd_server_info");
    if (info.port > 0 && info.token) {
      return info;
    }
    return null;
  } catch {
    return null;
  }
}

export type LocalFileMetadata = {
  path: string;
  name: string;
  mediaType: string;
  size: number;
  lastModified: number;
};

export type LocalFileData = LocalFileMetadata & {
  base64: string;
};

export type LocalTextFileData = LocalFileMetadata & {
  content: string;
};

export async function pickLocalFiles(signal?: AbortSignal): Promise<string[]> {
  if (!detectTauri() || signal?.aborted) return [];

  try {
    const { invoke } = await import("@tauri-apps/api/core");
    if (signal?.aborted) return [];
    return await invoke<string[]>("pick_local_files");
  } catch (error) {
    if (signal?.aborted) return [];
    // Keep older installed binaries usable until they receive the native
    // picker update. A new binary's ACL denial must not select this fallback.
    if (!/not found|unknown command|not registered/i.test(String(error))) {
      console.error("[Tauri] Failed to open native file picker:", error);
      toast.error("Failed to open file picker");
      return [];
    }
  }

  try {
    const dialog = await import("@tauri-apps/plugin-dialog");
    if (signal?.aborted) return [];
    const selected = await dialog.open({
      multiple: true,
      directory: false,
    });
    if (!selected) return [];
    return Array.isArray(selected) ? selected : [selected];
  } catch (err) {
    if (signal?.aborted) return [];
    console.error("[Tauri] Failed to pick local files:", err);
    toast.error("Failed to open file picker");
    return [];
  }
}

export async function pickLocalFolder(): Promise<string | null> {
  if (!detectTauri()) return null;

  try {
    const dialog = await import("@tauri-apps/plugin-dialog");
    const selected = await dialog.open({
      multiple: false,
      directory: true,
    });
    return typeof selected === "string" ? selected : null;
  } catch (err) {
    console.error("[Tauri] Failed to pick local folder:", err);
    toast.error("Failed to open folder picker");
    return null;
  }
}

export async function getLocalFileMetadata(
  path: string,
  signal?: AbortSignal,
): Promise<LocalFileMetadata | null> {
  if (!detectTauri() || signal?.aborted) return null;

  try {
    const { invoke } = await import("@tauri-apps/api/core");
    if (signal?.aborted) return null;
    return await invoke<LocalFileMetadata>("get_local_file_metadata", {
      path,
    });
  } catch (err) {
    if (signal?.aborted) return null;
    console.error("[Tauri] Failed to read local file metadata:", err);
    toast.error("Failed to read local file metadata");
    return null;
  }
}

/** `signal` ends the caller's interest: no read starts and no stale feedback. */
export async function readLocalFile(
  path: string,
  signal?: AbortSignal,
): Promise<LocalFileData | null> {
  if (!detectTauri() || signal?.aborted) return null;

  try {
    const { invoke } = await import("@tauri-apps/api/core");
    if (signal?.aborted) return null;
    return await invoke<LocalFileData>("read_local_file", {
      path,
    });
  } catch (err) {
    if (signal?.aborted) return null;
    console.error("[Tauri] Failed to read local file:", err);
    toast.error("Failed to read local file");
    return null;
  }
}

/** Preview reads stay on-device and are bounded again by the native command. */
export async function readLocalPreviewFile(path: string): Promise<File> {
  if (!detectTauri()) throw new Error("Local previews require Desktop");
  const { invoke } = await import("@tauri-apps/api/core");
  const data = await invoke<LocalFileData>("read_local_preview_file", {
    path,
  });
  const bytes = Uint8Array.from(atob(data.base64), (char) =>
    char.charCodeAt(0),
  );
  return new File([bytes], data.name, {
    type: data.mediaType,
    lastModified: data.lastModified,
  });
}

/**
 * The write always runs once called; `signal` only suppresses failure
 * feedback after the caller's scope has ended.
 */
export async function writeGeneratedTextAttachment(
  attachmentId: string,
  fileName: string,
  content: string,
  signal?: AbortSignal,
): Promise<LocalFileMetadata | null> {
  if (!detectTauri()) return null;

  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<LocalFileMetadata>("write_generated_text_attachment", {
      attachmentId,
      fileName,
      content,
    });
  } catch (err) {
    if (signal?.aborted) return null;
    console.error("[Tauri] Failed to write generated text attachment:", err);
    toast.error("Failed to save pasted text locally");
    return null;
  }
}

export async function readGeneratedTextAttachment(
  attachmentId: string,
  fileName: string,
): Promise<LocalTextFileData | null> {
  if (!detectTauri()) return null;

  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<LocalTextFileData>("read_generated_text_attachment", {
      attachmentId,
      fileName,
    });
  } catch (err) {
    console.error("[Tauri] Failed to read generated text attachment:", err);
    toast.error("Failed to read pasted text attachment");
    return null;
  }
}

export async function removeGeneratedTextAttachment(
  attachmentId: string,
  fileName: string,
): Promise<boolean> {
  if (!detectTauri()) return false;

  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("remove_generated_text_attachment", {
      attachmentId,
      fileName,
    });
    return true;
  } catch (err) {
    console.error("[Tauri] Failed to remove generated text attachment:", err);
    return false;
  }
}

/**
 * Reveal a file or folder in the OS file manager (Finder/Explorer).
 */
export async function revealFileInDir(path: string): Promise<boolean> {
  if (!detectTauri()) {
    return false;
  }

  try {
    const opener = await import("@tauri-apps/plugin-opener");
    await opener.revealItemInDir(path);
    return true;
  } catch (err) {
    console.error("[Tauri] Failed to reveal file:", path, err);
    toast.error("File not found", { description: path });
    return false;
  }
}

/**
 * Ask the user where to save a file. Cancellation returns null; write errors reject.
 * The native command writes only to the path selected in the save dialog.
 */
export async function saveFileToLocal(
  filename: string,
  content: string,
): Promise<string | null> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<string | null>("save_file_with_dialog", { filename, content });
}

/** Binary reports use a separate command so older Desktop versions fail safely
 * instead of saving base64 text under a .pdf extension. Content over the native
 * limit rejects with FileTooLargeError before any dialog opens. */
export async function saveBinaryFileToLocal(
  filename: string,
  content: Uint8Array,
): Promise<string | null> {
  if (content.length > DESKTOP_BINARY_SAVE_LIMIT)
    throw new FileTooLargeError(DESKTOP_SAVE_LIMIT_MESSAGE);
  const { invoke } = await import("@tauri-apps/api/core");
  let binary = "";
  for (let offset = 0; offset < content.length; offset += 8192)
    binary += String.fromCharCode(...content.subarray(offset, offset + 8192));
  return invoke<string | null>("save_binary_file_with_dialog", {
    filename,
    contentBase64: btoa(binary),
  });
}

export async function openDownloadsFolder(): Promise<boolean> {
  if (!detectTauri()) {
    return false;
  }

  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("open_downloads_folder");
    return true;
  } catch (error) {
    if (!/not found|unknown command|not registered/i.test(String(error))) {
      console.error("[Tauri] Failed to open Downloads folder:", error);
      return false;
    }
  }

  try {
    // Dynamic imports for Tauri plugins - only available in desktop context

    const opener = await (import("@tauri-apps/plugin-opener") as Promise<any>);

    const path = await (import("@tauri-apps/api/path") as Promise<any>);
    const downloadsPath = await path.downloadDir();
    await opener.openPath(downloadsPath);
    return true;
  } catch (err) {
    console.error("[Tauri] Failed to open Downloads folder:", err);
    return false;
  }
}
