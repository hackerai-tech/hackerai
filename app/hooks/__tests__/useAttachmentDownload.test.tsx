import { act, renderHook } from "@testing-library/react";
import { useAction } from "convex/react";
import { toast } from "sonner";
import type { Id } from "@/convex/_generated/dataModel";
import { FileTooLargeError } from "@/lib/utils/file-save-limits";
import { useAttachmentDownload } from "../useAttachmentDownload";
import { isTauriEnvironment, saveBinaryFileToLocal } from "../useTauri";

jest.mock("../useTauri", () => ({
  isTauriEnvironment: jest.fn(),
  revealFileInDir: jest.fn(),
  saveBinaryFileToLocal: jest.fn(),
  saveFileToLocal: jest.fn(),
}));
jest.mock("sonner", () => ({
  toast: { error: jest.fn(), success: jest.fn() },
}));

const signedUrl = "https://s3.example/report.txt?sig=fresh";
// BOM, a non-UTF-8 byte and NUL: a text round trip would alter these bytes.
const bytes = Uint8Array.of(0xef, 0xbb, 0xbf, 0x6f, 0x6b, 0xff, 0, 10);

describe("useAttachmentDownload", () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;
  let getFileUrlAction: jest.Mock;
  let open: jest.SpyInstance;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.mocked(isTauriEnvironment).mockReturnValue(true);
    jest.mocked(saveBinaryFileToLocal).mockReset();
    getFileUrlAction = useAction({} as never) as unknown as jest.Mock;
    getFileUrlAction.mockResolvedValue(signedUrl);
    fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => bytes.slice().buffer,
      blob: async () => new Blob([bytes]),
    });
    global.fetch = fetchMock;
    open = jest.spyOn(window, "open").mockImplementation(() => null);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  async function download() {
    const { result } = renderHook(() => useAttachmentDownload());
    let outcome: string | undefined;
    await act(async () => {
      outcome = await result.current.downloadAttachment({
        fileId: "file-1" as Id<"files">,
        fileName: "report.txt",
      });
    });
    return outcome;
  }

  it("saves the signed file's exact bytes through the Desktop dialog", async () => {
    jest.mocked(saveBinaryFileToLocal).mockResolvedValue("/Saved/report.txt");
    const createObjectURL = jest.fn();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectURL,
    });

    expect(await download()).toBe("downloaded");

    expect(getFileUrlAction).toHaveBeenCalledWith({ fileId: "file-1" });
    expect(fetchMock).toHaveBeenCalledWith(signedUrl);
    const [name, saved] = jest.mocked(saveBinaryFileToLocal).mock.calls[0];
    expect(name).toBe("report.txt");
    expect(Array.from(saved)).toEqual(Array.from(bytes));
    expect(toast.success).toHaveBeenCalledWith(
      "File saved successfully",
      expect.anything(),
    );
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it("treats a cancelled Desktop dialog as a quiet no-op", async () => {
    jest.mocked(saveBinaryFileToLocal).mockResolvedValue(null);

    expect(await download()).toBe("canceled");

    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(open).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "the signed fetch fails",
      setup: () => fetchMock.mockResolvedValue({ ok: false, status: 403 }),
      message: "Failed to download file",
    },
    {
      name: "the native write fails",
      setup: () =>
        jest.mocked(saveBinaryFileToLocal).mockRejectedValue("disk full"),
      message: "Failed to save file",
    },
    {
      name: "the file exceeds the Desktop save limit",
      setup: () =>
        jest
          .mocked(saveBinaryFileToLocal)
          .mockRejectedValue(new FileTooLargeError("Too large for Desktop")),
      message: "Too large for Desktop",
    },
  ])(
    "reports failure without a browser fallback when $name",
    async ({ setup, message }) => {
      setup();

      expect(await download()).toBe("failed");

      expect(toast.error).toHaveBeenCalledWith(message);
      expect(toast.success).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    },
  );

  it("keeps the web anchor download and its new-tab fallback", async () => {
    jest.mocked(isTauriEnvironment).mockReturnValue(false);
    const click = jest
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: jest.fn(() => "blob:report"),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: jest.fn(),
    });

    expect(await download()).toBe("downloaded");
    expect(click).toHaveBeenCalledTimes(1);

    fetchMock.mockResolvedValue({ ok: false, status: 500 });
    expect(await download()).toBe("opened-fallback");
    expect(open).toHaveBeenCalledWith(
      signedUrl,
      "_blank",
      "noopener,noreferrer",
    );
    expect(saveBinaryFileToLocal).not.toHaveBeenCalled();
  });
});
