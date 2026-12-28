import { invoke } from "@tauri-apps/api/core";
import { open } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { toast } from "sonner";
import {
  DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT,
  DESKTOP_UPDATE_URL,
  getLocalFileMetadata,
  navigateToAuth,
  openCreditCheckout,
  openSubscriptionCheckout,
  pickLocalFiles,
  pickLocalFolder,
  readLocalFile,
  readLocalPreviewFile,
  saveBinaryFileToLocal,
  writeGeneratedTextAttachment,
} from "../useTauri";
import {
  DESKTOP_BINARY_SAVE_LIMIT,
  FileTooLargeError,
} from "@/lib/utils/file-save-limits";

jest.mock("@tauri-apps/api/core", () => ({
  invoke: jest.fn(),
}));

jest.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: jest.fn(),
}));

jest.mock("@tauri-apps/plugin-dialog", () => ({
  open: jest.fn(),
}));

jest.mock("sonner", () => ({
  toast: {
    error: jest.fn(),
    success: jest.fn(),
  },
}));

const mockInvoke = invoke as jest.Mock;
const mockDialogOpen = open as jest.Mock;
const mockOpenUrl = openUrl as jest.Mock;
const mockToastError = toast.error as jest.Mock;
let consoleErrorSpy: jest.SpiedFunction<typeof console.error>;

function setTauriEnvironment() {
  Object.defineProperty(window, "__TAURI_INTERNALS__", {
    configurable: true,
    value: {},
  });
}

describe("navigateToAuth", () => {
  beforeEach(() => {
    setTauriEnvironment();
    consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    mockOpenUrl.mockResolvedValue(undefined);
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: undefined,
    });
  });

  it("opens desktop login with a desktop auth state when supported", async () => {
    const desktopAuthState = "a".repeat(64);
    mockInvoke.mockImplementation(async (command: string) => {
      if (command === "prepare_desktop_auth_state") {
        return desktopAuthState;
      }
      if (command === "get_dev_auth_port") {
        return 0;
      }
      throw new Error(`Unexpected command: ${command}`);
    });

    await navigateToAuth("/signup?returnTo=%2Fsettings");

    expect(mockOpenUrl).toHaveBeenCalledWith(
      `http://localhost/desktop-login?returnTo=%2Fsettings&desktop_state=${desktopAuthState}&screen_hint=sign-up`,
    );
    expect(mockToastError).not.toHaveBeenCalled();
  });

  it("opens the latest desktop release when the secure auth bridge is missing", async () => {
    mockInvoke.mockRejectedValue(new Error("unknown command"));

    await navigateToAuth("/login");

    expect(mockToastError).toHaveBeenCalledWith(
      "Update HackerAI Desktop to sign in",
      expect.objectContaining({
        description: expect.stringContaining("secure sign-in bridge"),
      }),
    );
    expect(mockOpenUrl).toHaveBeenCalledTimes(1);
    expect(mockOpenUrl).toHaveBeenCalledWith(DESKTOP_UPDATE_URL);
  });
});

describe("pickLocalFolder", () => {
  beforeEach(() => {
    setTauriEnvironment();
    mockDialogOpen.mockReset();
  });

  afterEach(() => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: undefined,
    });
  });

  it("opens a single-directory picker and returns the selected path", async () => {
    mockDialogOpen.mockResolvedValue("/Users/hackerai/targets/acme");

    await expect(pickLocalFolder()).resolves.toBe(
      "/Users/hackerai/targets/acme",
    );
    expect(mockDialogOpen).toHaveBeenCalledWith({
      directory: true,
      multiple: false,
    });
  });

  it("returns null when the user cancels", async () => {
    mockDialogOpen.mockResolvedValue(null);

    await expect(pickLocalFolder()).resolves.toBeNull();
  });
});

describe.each(["native", "fallback"])("readLocalPreviewFile (%s)", (mode) => {
  const original = Object.getOwnPropertyDescriptor(Uint8Array, "fromBase64");
  // Older test runtimes need a stand-in for the WebView decoder.
  const decode = jest.fn(
    Uint8Array.fromBase64 ??
      ((input: string) => Uint8Array.from(atob(input), (c) => c.charCodeAt(0))),
  );
  const metadata = {
    name: "preview.bin",
    mediaType: "application/octet-stream",
    lastModified: 1700000000123,
  };

  beforeEach(() => {
    setTauriEnvironment();
    mockInvoke.mockReset();
    decode.mockClear();
    Object.defineProperty(Uint8Array, "fromBase64", {
      configurable: true,
      value: mode === "native" ? decode : undefined,
    });
  });

  afterEach(() => {
    if (original) Object.defineProperty(Uint8Array, "fromBase64", original);
    else Reflect.deleteProperty(Uint8Array, "fromBase64");
    Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
  });

  it("preserves every byte and the file metadata", async () => {
    const expected = Array.from({ length: 256 }, (_, i) => i);
    const base64 = btoa(String.fromCharCode(...expected));
    mockInvoke.mockResolvedValue({ ...metadata, base64 });

    const file = await readLocalPreviewFile("preview.bin");
    expect(mockInvoke).toHaveBeenCalledWith("read_local_preview_file", {
      path: "preview.bin",
    });
    if (mode === "native") expect(decode).toHaveBeenCalledWith(base64);
    expect(file.name).toBe(metadata.name);
    expect(file.type).toBe(metadata.mediaType);
    expect(file.lastModified).toBe(metadata.lastModified);
    const contents = await new Promise<ArrayBuffer>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as ArrayBuffer);
      reader.onerror = () => reject(reader.error);
      reader.readAsArrayBuffer(file);
    });
    expect(Array.from(new Uint8Array(contents))).toEqual(expected);
  });

  it("rejects malformed Base64 instead of returning a partial file", async () => {
    const base64 = "QUJD%";
    mockInvoke.mockResolvedValue({ ...metadata, base64 });
    await expect(readLocalPreviewFile("preview.bin")).rejects.toThrow();
    if (mode === "native") expect(decode).toHaveBeenCalledWith(base64);
  });
});

describe("local attachment feedback after the caller's scope ends", () => {
  beforeEach(() => {
    setTauriEnvironment();
    mockInvoke.mockReset();
    mockToastError.mockClear();
    consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: undefined,
    });
  });

  const failAfterAbort = (scope: AbortController) =>
    mockInvoke.mockImplementation(async () => {
      scope.abort();
      throw new Error("read failed");
    });

  it("does not start a read for an already ended scope", async () => {
    const scope = new AbortController();
    scope.abort();

    await expect(readLocalFile("/tmp/logo.png", scope.signal)).resolves.toBe(
      null,
    );
    expect(mockInvoke).not.toHaveBeenCalled();
  });

  it("reports a failed read only while its scope is current", async () => {
    const stale = new AbortController();
    failAfterAbort(stale);
    await expect(readLocalFile("/tmp/logo.png", stale.signal)).resolves.toBe(
      null,
    );
    expect(mockToastError).not.toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();

    mockInvoke.mockRejectedValue(new Error("read failed"));
    await expect(
      readLocalFile("/tmp/logo.png", new AbortController().signal),
    ).resolves.toBe(null);
    expect(mockToastError).toHaveBeenCalledWith("Failed to read local file");
  });

  it("reports a metadata failure only for a current selection", async () => {
    const stale = new AbortController();
    failAfterAbort(stale);
    await expect(
      getLocalFileMetadata("/tmp/logo.png", stale.signal),
    ).resolves.toBeNull();
    expect(mockToastError).not.toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();

    mockInvoke.mockRejectedValue(new Error("metadata failed"));
    await expect(
      getLocalFileMetadata("/tmp/logo.png", new AbortController().signal),
    ).resolves.toBeNull();
    expect(mockToastError).toHaveBeenCalledWith(
      "Failed to read local file metadata",
    );
  });

  it("does not open a legacy picker when the original scope ends first", async () => {
    const stale = new AbortController();
    mockDialogOpen.mockClear();
    mockInvoke.mockImplementation(async () => {
      stale.abort();
      throw new Error("command not registered");
    });
    await expect(pickLocalFiles(stale.signal)).resolves.toEqual([]);
    expect(mockDialogOpen).not.toHaveBeenCalled();
    expect(mockToastError).not.toHaveBeenCalled();

    mockInvoke.mockRejectedValue(new Error("command not registered"));
    mockDialogOpen.mockResolvedValueOnce(["/tmp/logo.png"]);
    await expect(pickLocalFiles(new AbortController().signal)).resolves.toEqual(
      ["/tmp/logo.png"],
    );
    expect(mockDialogOpen).toHaveBeenCalledTimes(1);
  });

  it("ignores a legacy picker failure after the open selection ends", async () => {
    const scope = new AbortController();
    mockInvoke.mockRejectedValue(new Error("command not registered"));
    mockDialogOpen.mockImplementationOnce(async () => {
      scope.abort();
      throw new Error("legacy picker failed");
    });

    await expect(pickLocalFiles(scope.signal)).resolves.toEqual([]);
    expect(scope.signal.aborted).toBe(true);
    expect(mockToastError).not.toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();
  });

  it("still writes pasted text but reports failure only for the current scope", async () => {
    const stale = new AbortController();
    failAfterAbort(stale);
    await expect(
      writeGeneratedTextAttachment(
        "paste-1",
        "Pasted text.txt",
        "body",
        stale.signal,
      ),
    ).resolves.toBe(null);
    expect(mockInvoke).toHaveBeenCalledWith("write_generated_text_attachment", {
      attachmentId: "paste-1",
      fileName: "Pasted text.txt",
      content: "body",
    });
    expect(mockToastError).not.toHaveBeenCalled();
    expect(consoleErrorSpy).not.toHaveBeenCalled();

    mockInvoke.mockRejectedValue(new Error("write failed"));
    await writeGeneratedTextAttachment("paste-1", "Pasted text.txt", "body");
    expect(mockToastError).toHaveBeenCalledWith(
      "Failed to save pasted text locally",
    );
  });
});

describe("saveBinaryFileToLocal", () => {
  // Desktop rejects base64 longer than 24 MiB; any longer payload fails only
  // after the whole file was encoded and sent.
  const NATIVE_BASE64_LIMIT = 24 * 1024 * 1024;

  beforeEach(() => mockInvoke.mockReset());

  it("sends exactly the largest payload the native command accepts", async () => {
    mockInvoke.mockResolvedValue("/chosen/dump.bin");
    await expect(
      saveBinaryFileToLocal(
        "dump.bin",
        new Uint8Array(DESKTOP_BINARY_SAVE_LIMIT),
      ),
    ).resolves.toBe("/chosen/dump.bin");
    const [command, args] = mockInvoke.mock.calls[0];
    expect(command).toBe("save_binary_file_with_dialog");
    expect(args.contentBase64.length).toBeLessThanOrEqual(NATIVE_BASE64_LIMIT);
  });

  it("rejects one byte over without opening the native dialog", async () => {
    await expect(
      saveBinaryFileToLocal(
        "dump.bin",
        new Uint8Array(DESKTOP_BINARY_SAVE_LIMIT + 1),
      ),
    ).rejects.toBeInstanceOf(FileTooLargeError);
    expect(mockInvoke).not.toHaveBeenCalled();
  });
});

describe("openCreditCheckout", () => {
  // A hash change keeps jsdom on the page instead of navigating away.
  const checkoutUrl = () =>
    `${window.location.href.split("#")[0]}#stripe-checkout`;

  beforeEach(() => {
    window.location.hash = "";
    consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    mockOpenUrl.mockReset().mockResolvedValue(undefined);
    (toast.success as jest.Mock).mockReset();
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: undefined,
    });
  });

  it("opens Desktop checkout in the system browser so local runs keep their page", async () => {
    setTauriEnvironment();
    const url = checkoutUrl();

    await expect(openCreditCheckout(url)).resolves.toBe(true);

    expect(mockOpenUrl).toHaveBeenCalledWith(url);
    expect(window.location.hash).toBe("");
    expect(toast.success).toHaveBeenCalledWith(
      "Checkout opened in your browser",
      expect.anything(),
    );
  });

  it("falls back to the app window when Desktop can't open the browser", async () => {
    setTauriEnvironment();
    mockOpenUrl.mockRejectedValue(new Error("no browser"));

    await expect(openCreditCheckout(checkoutUrl())).resolves.toBe(false);

    expect(window.location.hash).toBe("#stripe-checkout");
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("navigates as before on the web", async () => {
    await expect(openCreditCheckout(checkoutUrl())).resolves.toBe(false);

    expect(mockOpenUrl).not.toHaveBeenCalled();
    expect(window.location.hash).toBe("#stripe-checkout");
  });
});

describe("openSubscriptionCheckout", () => {
  const checkoutUrl = () =>
    `${window.location.href.split("#")[0]}#stripe-subscription-checkout`;

  beforeEach(() => {
    window.location.hash = "";
    consoleErrorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    mockOpenUrl.mockReset().mockResolvedValue(undefined);
    (toast.success as jest.Mock).mockReset();
  });

  afterEach(() => {
    consoleErrorSpy.mockRestore();
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: undefined,
    });
  });

  it("opens Desktop subscription checkout in the system browser and informs the user", async () => {
    setTauriEnvironment();
    const url = checkoutUrl();
    const onCheckoutOpened = jest.fn();
    window.addEventListener(
      DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT,
      onCheckoutOpened,
    );

    try {
      await expect(openSubscriptionCheckout(url)).resolves.toBe(true);

      expect(mockOpenUrl).toHaveBeenCalledWith(url);
      expect(window.location.hash).toBe("");
      expect(onCheckoutOpened).toHaveBeenCalledTimes(1);
      expect(toast.success).toHaveBeenCalledWith(
        "Checkout opened in your browser",
        expect.objectContaining({
          description: expect.stringContaining(
            "plan will update automatically",
          ),
        }),
      );
    } finally {
      window.removeEventListener(
        DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT,
        onCheckoutOpened,
      );
    }
  });

  it("falls back to in-window navigation when Desktop cannot open the browser", async () => {
    setTauriEnvironment();
    mockOpenUrl.mockRejectedValue(new Error("no browser"));
    const onCheckoutOpened = jest.fn();
    window.addEventListener(
      DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT,
      onCheckoutOpened,
    );

    try {
      await expect(openSubscriptionCheckout(checkoutUrl())).resolves.toBe(
        false,
      );

      expect(window.location.hash).toBe("#stripe-subscription-checkout");
      expect(onCheckoutOpened).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(
        DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT,
        onCheckoutOpened,
      );
    }
  });

  it("navigates in-window on the web", async () => {
    const onCheckoutOpened = jest.fn();
    window.addEventListener(
      DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT,
      onCheckoutOpened,
    );

    try {
      await expect(openSubscriptionCheckout(checkoutUrl())).resolves.toBe(
        false,
      );

      expect(mockOpenUrl).not.toHaveBeenCalled();
      expect(window.location.hash).toBe("#stripe-subscription-checkout");
      expect(onCheckoutOpened).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(
        DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT,
        onCheckoutOpened,
      );
    }
  });
});
