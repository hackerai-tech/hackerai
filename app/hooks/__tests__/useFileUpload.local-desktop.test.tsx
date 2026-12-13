import { act, renderHook, waitFor } from "@testing-library/react";
import { ConvexError } from "convex/values";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { useFileUpload } from "../useFileUpload";
import {
  getLocalFileMetadata,
  isTauriEnvironment,
  pickLocalFiles,
  readLocalFile,
  removeGeneratedTextAttachment,
  writeGeneratedTextAttachment,
} from "@/app/hooks/useTauri";
import { toast } from "sonner";
import type { UploadedFileState } from "@/types/file";
import { getMaxFilesLimitForMode } from "@/lib/utils/file-utils";

// Mirrors GlobalState's synchronous membership, read by getUploadedFiles().
let storedFiles: UploadedFileState[] = [];
const matches = (
  item: UploadedFileState,
  index: number,
  target: number | UploadedFileState["file"],
) => (typeof target === "number" ? index === target : item.file === target);
const addUploadedFile = jest.fn((file: UploadedFileState) => {
  storedFiles = [...storedFiles, file];
});
const updateUploadedFile = jest.fn(
  (
    target: number | UploadedFileState["file"],
    updates: Partial<UploadedFileState>,
  ) => {
    storedFiles = storedFiles.map((item, index) =>
      matches(item, index, target) ? { ...item, ...updates } : item,
    );
  },
);
const removeUploadedFile = jest.fn(
  (target: number | UploadedFileState["file"]) => {
    storedFiles = storedFiles.filter(
      (item, index) => !matches(item, index, target),
    );
  },
);
const deleteFile = jest.fn();
const saveFile = jest.fn();
const generateS3UploadUrlAction = jest.fn();

let globalState: any;
let mockConvexAuthLoading = false;

jest.mock("convex/react", () => ({
  useConvex: () => ({ query: jest.fn().mockResolvedValue("complete") }),
  useConvexAuth: () => ({
    isLoading: mockConvexAuthLoading,
    isAuthenticated: !mockConvexAuthLoading,
  }),
  useMutation: () => deleteFile,
  useAction: (action: unknown) =>
    String(action).includes("generateS3UploadUrlAction")
      ? generateS3UploadUrlAction
      : saveFile,
}));

jest.mock("@/convex/_generated/api", () => ({
  api: {
    deletions: { getStatusForUser: "getStatusForUser" },
    fileStorage: { deleteFile: "deleteFile" },
    fileActions: { saveFile: "saveFile" },
    s3Actions: { generateS3UploadUrlAction: "generateS3UploadUrlAction" },
  },
}));

jest.mock("../../contexts/GlobalState", () => ({
  useGlobalState: () => globalState,
}));

jest.mock("@/app/hooks/useTauri", () => ({
  isTauriEnvironment: jest.fn(() => true),
  pickLocalFiles: jest.fn(),
  getLocalFileMetadata: jest.fn(),
  readLocalFile: jest.fn(),
  writeGeneratedTextAttachment: jest.fn(),
  removeGeneratedTextAttachment: jest.fn(),
}));

jest.mock("sonner", () => ({
  toast: {
    loading: jest.fn(),
    dismiss: jest.fn(),
    error: jest.fn(),
    info: jest.fn(),
    warning: jest.fn(),
  },
}));

type MockPasteEvent = ClipboardEvent & {
  preventDefault: jest.Mock;
};

const createTextPasteEvent = (text: string): MockPasteEvent =>
  ({
    clipboardData: {
      items: [],
      getData: jest.fn((type: string) =>
        type === "text/plain" || type === "text" ? text : "",
      ),
    },
    preventDefault: jest.fn(),
  }) as unknown as MockPasteEvent;

describe("useFileUpload desktop-local agent attachments", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    mockConvexAuthLoading = false;
    jest
      .mocked(useAuth)
      .mockReturnValue({ user: null } as ReturnType<typeof useAuth>);
    (isTauriEnvironment as jest.Mock).mockReturnValue(true);
    global.fetch = jest.fn().mockResolvedValue({ ok: true }) as any;
    storedFiles = [];
    globalState = {
      uploadedFiles: [],
      getUploadedFiles: () => storedFiles,
      addUploadedFile,
      updateUploadedFile,
      removeUploadedFile,
      subscription: "pro",
      getTotalTokens: jest.fn(() => 0),
      sandboxPreference: "desktop",
    };
    generateS3UploadUrlAction.mockResolvedValue({
      uploadUrl: "https://s3.example/upload",
      s3Key: "users/u1/report.txt",
    });
    saveFile.mockResolvedValue({
      url: "https://s3.example/download",
      fileId: "file_123",
      tokens: 10,
    });
    (writeGeneratedTextAttachment as jest.Mock).mockResolvedValue({
      path: "/Users/alice/Library/Application Support/HackerAI/generated-text-attachments/paste-1/Pasted text.txt",
      name: "Pasted text.txt",
      mediaType: "text/plain",
      size: 5000,
      lastModified: 123,
    });
    (removeGeneratedTextAttachment as jest.Mock).mockResolvedValue(true);
  });

  afterAll(() => {
    global.fetch = originalFetch;
  });

  it("discards files from a native picker opened before the account changed", async () => {
    const auth = (id: string) =>
      ({ user: { id } }) as ReturnType<typeof useAuth>;
    jest.mocked(useAuth).mockReturnValue(auth("user-a"));
    let finishPicker!: (paths: string[]) => void;
    jest.mocked(pickLocalFiles).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishPicker = resolve;
        }),
    );
    const { result, rerender } = renderHook(() => useFileUpload("agent"));
    act(() => result.current.handleAttachClick());

    jest.mocked(useAuth).mockReturnValue(auth("user-b"));
    rerender();
    await act(async () => finishPicker(["/synthetic/attachment.png"]));

    expect(getLocalFileMetadata).not.toHaveBeenCalled();
    expect(addUploadedFile).not.toHaveBeenCalled();
    expect(generateS3UploadUrlAction).not.toHaveBeenCalled();
  });

  it("uses the singular when only one more file fits", async () => {
    const limit = getMaxFilesLimitForMode("agent");
    globalState.uploadedFiles = Array.from({ length: limit - 1 }, () => ({
      uploaded: true,
    }));
    jest
      .mocked(pickLocalFiles)
      .mockResolvedValueOnce(["/synthetic/one.txt", "/synthetic/two.txt"]);
    const { result } = renderHook(() => useFileUpload("agent"));

    await act(async () => result.current.handleAttachClick());

    expect(toast.error).toHaveBeenCalledWith(
      `Only 1 file was added. Maximum ${limit} files allowed.`,
    );
  });

  it("opens camera and unrestricted photos/files without leaking picker settings", () => {
    (isTauriEnvironment as jest.Mock).mockReturnValue(false);
    globalState.sandboxPreference = "cloud";
    const { result } = renderHook(() => useFileUpload("agent"));
    const input = document.createElement("input");
    input.type = "file";
    result.current.fileInputRef.current = input;
    const selections: unknown[] = [];
    jest.spyOn(input, "click").mockImplementation(() => {
      selections.push({
        accept: input.accept,
        capture: input.getAttribute("capture"),
        multiple: input.multiple,
      });
    });

    act(() => {
      result.current.handleAttachClick("camera");
      result.current.handleAttachClick("files");
      result.current.handleAttachClick();
    });

    expect(selections).toEqual([
      { accept: "image/*", capture: "environment", multiple: false },
      { accept: "", capture: null, multiple: true },
      { accept: "", capture: null, multiple: true },
    ]);
    expect(pickLocalFiles).not.toHaveBeenCalled();
    expect(addUploadedFile).not.toHaveBeenCalled();
  });

  it("keeps an attachment visible when deletion fails", async () => {
    const file = new File(["test"], "test.txt", { type: "text/plain" });
    globalState.uploadedFiles = [
      { file, fileId: "file_123", storage: "s3", uploaded: true },
    ];
    deleteFile.mockRejectedValueOnce(new Error("Storage unavailable"));
    const { result } = renderHook(() => useFileUpload("agent"));
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    await act(async () => {
      await result.current.handleRemoveFile(0);
    });
    expect(removeUploadedFile).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("Storage unavailable");
    errorSpy.mockRestore();
  });

  it.each([true, false])(
    "handles a false local cleanup result with Tauri available: %s",
    async (available) => {
      (isTauriEnvironment as jest.Mock).mockReturnValue(available);
      (removeGeneratedTextAttachment as jest.Mock).mockResolvedValue(false);
      globalState.uploadedFiles = [
        {
          file: new File(["test"], "Pasted text.txt", { type: "text/plain" }),
          storage: "local-desktop",
          generatedSource: "pasted-text",
          generatedTextAttachmentId: "paste-1",
          uploaded: true,
        },
      ];
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const { result } = renderHook(() => useFileUpload("agent"));
      await act(async () => {
        await result.current.handleRemoveFile(0);
      });
      if (available) {
        expect(removeGeneratedTextAttachment).toHaveBeenCalledWith(
          "paste-1",
          "Pasted text.txt",
        );
        expect(removeUploadedFile).not.toHaveBeenCalled();
        expect(toast.error).toHaveBeenCalledWith(
          "Failed to remove pasted text attachment",
        );
      } else {
        expect(removeGeneratedTextAttachment).not.toHaveBeenCalled();
        expect(removeUploadedFile).toHaveBeenCalledWith(
          globalState.uploadedFiles[0].file,
        );
        expect(toast.error).not.toHaveBeenCalled();
      }
      errorSpy.mockRestore();
    },
  );

  it("uses Tauri file paths for large files without calling S3 in desktop Agent mode", async () => {
    (pickLocalFiles as jest.Mock).mockResolvedValue([
      "/Users/alice/report.txt",
    ]);
    (getLocalFileMetadata as jest.Mock).mockResolvedValue({
      path: "/Users/alice/report.txt",
      name: "report.txt",
      mediaType: "text/plain",
      size: 25 * 1024 * 1024,
      lastModified: 123,
    });

    const { result } = renderHook(() => useFileUpload("agent"));

    act(() => {
      result.current.handleAttachClick();
    });

    await waitFor(() => {
      expect(addUploadedFile).toHaveBeenCalledWith(
        expect.objectContaining({
          uploaded: true,
          uploading: false,
          storage: "local-desktop",
          localPath: "/Users/alice/report.txt",
          localAttachmentId: expect.any(String),
        }),
      );
    });
    expect(generateS3UploadUrlAction).not.toHaveBeenCalled();
    expect(saveFile).not.toHaveBeenCalled();
  });

  it("keeps generated pasted text local in desktop Agent mode", async () => {
    const pastedText = "A".repeat(5000);
    const event = createTextPasteEvent(pastedText);
    const { result } = renderHook(() => useFileUpload("agent"));

    let handled = false;
    await act(async () => {
      handled = await result.current.handlePasteEvent(event);
    });

    expect(handled).toBe(true);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(writeGeneratedTextAttachment).toHaveBeenCalledWith(
      expect.any(String),
      "Pasted text.txt",
      pastedText,
      expect.any(AbortSignal),
    );
    expect(addUploadedFile).toHaveBeenCalledWith(
      expect.objectContaining({
        uploaded: true,
        uploading: false,
        storage: "local-desktop",
        localAttachmentId: expect.any(String),
        localPath:
          "/Users/alice/Library/Application Support/HackerAI/generated-text-attachments/paste-1/Pasted text.txt",
        generatedSource: "pasted-text",
        generatedTextAttachmentId: expect.any(String),
        generatedTextAttachment: expect.objectContaining({
          content: pastedText,
        }),
      }),
    );
    expect(generateS3UploadUrlAction).not.toHaveBeenCalled();
    expect(saveFile).not.toHaveBeenCalled();
  });

  it("does not attach a completed local paste to a different account's draft", async () => {
    const auth = (id: string) =>
      ({ user: { id } }) as ReturnType<typeof useAuth>;
    jest.mocked(useAuth).mockReturnValue(auth("user-a"));
    let finishWrite!: (
      metadata: NonNullable<
        Awaited<ReturnType<typeof writeGeneratedTextAttachment>>
      >,
    ) => void;
    jest.mocked(writeGeneratedTextAttachment).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishWrite = resolve;
        }),
    );
    const { result, rerender } = renderHook(() => useFileUpload("agent"));
    let started!: Promise<boolean>;
    await act(async () => {
      started = result.current.handlePastedTextAttachment("x".repeat(5000));
    });
    expect(writeGeneratedTextAttachment).toHaveBeenCalledTimes(1);

    jest.mocked(useAuth).mockReturnValue(auth("user-b"));
    rerender();
    await act(async () => {
      finishWrite({
        path: "/synthetic/generated.txt",
        name: "Pasted text.txt",
        mediaType: "text/plain",
        size: 5000,
        lastModified: 1,
      });
      expect(await started).toBe(false);
    });
    expect(addUploadedFile).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
    expect(removeGeneratedTextAttachment).not.toHaveBeenCalled();
  });

  it("updates generated pasted text locally without uploading edited content", async () => {
    const previousUpload = {
      file: {
        name: "pasted_content.txt",
        type: "text/plain",
        size: 8,
        lastModified: 1000,
      },
      uploading: false,
      uploaded: true,
      storage: "local-desktop" as const,
      generatedSource: "pasted-text" as const,
      generatedTextAttachmentId: "paste_1",
      localAttachmentId: "paste_1",
      localPath: "/Users/alice/pasted_content.txt",
      tokens: 0,
      generatedTextAttachment: {
        id: "paste_1",
        content: "original",
      },
    };
    globalState.uploadedFiles = [previousUpload];
    (writeGeneratedTextAttachment as jest.Mock).mockResolvedValueOnce({
      path: "/Users/alice/pasted_content.txt",
      name: "pasted_content.txt",
      mediaType: "text/plain",
      size: 6,
      lastModified: 2000,
    });
    const { result } = renderHook(() => useFileUpload("agent"));

    act(() => {
      result.current.handleUpdateGeneratedTextFile(0, "edited");
    });

    await waitFor(() => {
      expect(updateUploadedFile).toHaveBeenLastCalledWith(
        expect.any(Object),
        expect.objectContaining({
          uploaded: true,
          uploading: false,
          storage: "local-desktop",
          localPath: "/Users/alice/pasted_content.txt",
          generatedTextAttachment: {
            id: "paste_1",
            content: "edited",
          },
        }),
      );
    });
    expect(writeGeneratedTextAttachment).toHaveBeenCalledWith(
      "paste_1",
      "pasted_content.txt",
      "edited",
      expect.any(AbortSignal),
    );
    expect(generateS3UploadUrlAction).not.toHaveBeenCalled();
    expect(saveFile).not.toHaveBeenCalled();
  });

  it.each([
    [
      "completes",
      (finish: (outcome: unknown) => void) =>
        finish({
          path: "/synthetic/late_pasted_content.txt",
          name: "pasted_content.txt",
          mediaType: "text/plain",
          size: 6,
          lastModified: 2000,
        }),
    ],
    ["returns no result", (finish: (outcome: unknown) => void) => finish(null)],
  ])(
    "does not publish a local text edit that %s after the account changes",
    async (_outcome, settle) => {
      const auth = (id: string) =>
        ({ user: { id } }) as ReturnType<typeof useAuth>;
      jest.mocked(useAuth).mockReturnValue(auth("user-a"));
      const previousUpload: UploadedFileState = {
        file: {
          name: "pasted_content.txt",
          type: "text/plain",
          size: 8,
          lastModified: 1000,
        },
        uploading: false,
        uploaded: true,
        storage: "local-desktop",
        generatedSource: "pasted-text",
        generatedTextAttachmentId: "paste_1",
        localAttachmentId: "paste_1",
        localPath: "/synthetic/pasted_content.txt",
        tokens: 0,
        generatedTextAttachment: { id: "paste_1", content: "original" },
      };
      globalState.uploadedFiles = [previousUpload];
      storedFiles = [previousUpload];
      let finishWrite!: (outcome: unknown) => void;
      jest.mocked(writeGeneratedTextAttachment).mockReturnValueOnce(
        new Promise((resolve) => {
          finishWrite = resolve as (outcome: unknown) => void;
        }) as ReturnType<typeof writeGeneratedTextAttachment>,
      );
      const { result, rerender } = renderHook(() => useFileUpload("agent"));

      act(() => result.current.handleUpdateGeneratedTextFile(0, "edited"));
      const writeSignal = jest.mocked(writeGeneratedTextAttachment).mock
        .calls[0][3] as AbortSignal;
      expect(storedFiles[0]).toMatchObject({ uploading: true });

      jest.mocked(useAuth).mockReturnValue(auth("user-b"));
      globalState.uploadedFiles = storedFiles;
      await act(async () => rerender());
      expect(writeSignal.aborted).toBe(true);
      expect(storedFiles[0]).toMatchObject({
        uploading: false,
        uploaded: false,
      });
      await act(async () => settle(finishWrite));

      // The initiated write still settles; only this pending entry stops.
      expect(storedFiles).toHaveLength(1);
      expect(storedFiles[0]).toMatchObject({
        uploading: false,
        uploaded: false,
        retryable: false,
        localPath: "/synthetic/pasted_content.txt",
        error: "Upload interrupted. Remove and attach the file again.",
      });
      expect(storedFiles[0].file).toMatchObject({ size: 6 });
      expect(toast.error).not.toHaveBeenCalled();
    },
  );

  it("finishes a local text edit after an earlier attachment is removed", async () => {
    const firstUpload = {
      file: {
        name: "first.txt",
        type: "text/plain",
        size: 5,
        lastModified: 500,
      },
      uploading: false,
      uploaded: true,
      storage: "local-desktop" as const,
      localAttachmentId: "first",
      localPath: "/Users/alice/first.txt",
      tokens: 0,
    };
    const editedUpload = {
      file: {
        name: "pasted_content.txt",
        type: "text/plain",
        size: 8,
        lastModified: 1000,
      },
      uploading: false,
      uploaded: true,
      storage: "local-desktop" as const,
      generatedSource: "pasted-text" as const,
      generatedTextAttachmentId: "paste_1",
      localAttachmentId: "paste_1",
      localPath: "/Users/alice/pasted_content.txt",
      tokens: 0,
      generatedTextAttachment: {
        id: "paste_1",
        content: "original",
      },
    };
    globalState.uploadedFiles = [firstUpload, editedUpload];
    let resolveWrite: ((value: Record<string, unknown>) => void) | undefined;
    (writeGeneratedTextAttachment as jest.Mock).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveWrite = resolve;
      }),
    );
    const { result, rerender } = renderHook(() => useFileUpload("agent"));

    act(() => {
      result.current.handleUpdateGeneratedTextFile(1, "edited");
    });

    const pendingUpload = updateUploadedFile.mock.calls[0][1];
    globalState.uploadedFiles = [pendingUpload];
    rerender();

    await act(async () => {
      resolveWrite?.({
        path: "/Users/alice/pasted_content.txt",
        name: "pasted_content.txt",
        mediaType: "text/plain",
        size: 6,
        lastModified: 2000,
      });
    });

    expect(updateUploadedFile).toHaveBeenLastCalledWith(
      expect.any(Object),
      expect.objectContaining({
        uploaded: true,
        uploading: false,
        localPath: "/Users/alice/pasted_content.txt",
        generatedTextAttachment: {
          id: "paste_1",
          content: "edited",
        },
      }),
    );
  });

  it("keeps large desktop-selected images local for sandbox-only Agent access", async () => {
    (pickLocalFiles as jest.Mock).mockResolvedValue(["/Users/alice/large.png"]);
    (getLocalFileMetadata as jest.Mock).mockResolvedValue({
      path: "/Users/alice/large.png",
      name: "large.png",
      mediaType: "image/png",
      size: 8 * 1024 * 1024,
      lastModified: 123,
    });

    const { result } = renderHook(() => useFileUpload("agent"));

    act(() => {
      result.current.handleAttachClick();
    });

    await waitFor(() => {
      expect(addUploadedFile).toHaveBeenCalledWith(
        expect.objectContaining({
          uploaded: true,
          uploading: false,
          storage: "local-desktop",
          localPath: "/Users/alice/large.png",
        }),
      );
    });
    expect(readLocalFile).not.toHaveBeenCalled();
    expect(generateS3UploadUrlAction).not.toHaveBeenCalled();
    expect(saveFile).not.toHaveBeenCalled();
  });

  it("uploads desktop-selected images through S3 for preview and model visibility", async () => {
    (pickLocalFiles as jest.Mock).mockResolvedValue(["/Users/alice/logo.svg"]);
    (getLocalFileMetadata as jest.Mock).mockResolvedValue({
      path: "/Users/alice/logo.svg",
      name: "logo.svg",
      mediaType: "image/svg+xml",
      size: 36,
      lastModified: 123,
    });
    (readLocalFile as jest.Mock).mockResolvedValue({
      path: "/Users/alice/logo.svg",
      name: "logo.svg",
      mediaType: "image/svg+xml",
      size: 36,
      lastModified: 123,
      base64: btoa("<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
    });

    const { result } = renderHook(() => useFileUpload("agent"));

    act(() => {
      result.current.handleAttachClick();
    });

    await waitFor(() => {
      expect(generateS3UploadUrlAction).toHaveBeenCalledWith({
        fileName: "logo.svg",
        contentType: "image/svg+xml",
        size: expect.any(Number),
        mode: "agent",
      });
    });
    expect(addUploadedFile).toHaveBeenCalledWith(
      expect.objectContaining({
        uploading: true,
        uploaded: false,
        storage: "s3",
      }),
    );
    expect(saveFile).toHaveBeenCalled();
  });

  it("falls back to a local desktop attachment when cloud image upload is rate limited", async () => {
    generateS3UploadUrlAction.mockRejectedValueOnce(
      new ConvexError({
        code: "FILE_UPLOAD_RATE_LIMIT",
        message:
          "You've reached your cloud file upload limit of 400 files per 5 hours.",
      }),
    );
    (pickLocalFiles as jest.Mock).mockResolvedValue(["/Users/alice/logo.svg"]);
    (getLocalFileMetadata as jest.Mock).mockResolvedValue({
      path: "/Users/alice/logo.svg",
      name: "logo.svg",
      mediaType: "image/svg+xml",
      size: 36,
      lastModified: 123,
    });
    (readLocalFile as jest.Mock).mockResolvedValue({
      path: "/Users/alice/logo.svg",
      name: "logo.svg",
      mediaType: "image/svg+xml",
      size: 36,
      lastModified: 123,
      base64: btoa("<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
    });

    const { result } = renderHook(() => useFileUpload("agent"));

    act(() => {
      result.current.handleAttachClick();
    });

    await waitFor(() => {
      expect(updateUploadedFile).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({
          uploaded: true,
          uploading: false,
          storage: "local-desktop",
          localPath: "/Users/alice/logo.svg",
          tokens: 0,
        }),
      );
    });
    expect(saveFile).not.toHaveBeenCalled();
  });

  it("keeps the local image fallback when an auth-loading retry is rate limited", async () => {
    mockConvexAuthLoading = true;
    const path = "/Users/alice/logo.svg";
    const image = {
      path,
      name: "logo.svg",
      mediaType: "image/svg+xml",
      size: 36,
      lastModified: 123,
    };
    (pickLocalFiles as jest.Mock).mockResolvedValue([path]);
    (getLocalFileMetadata as jest.Mock).mockResolvedValue(image);
    (readLocalFile as jest.Mock).mockResolvedValue({
      ...image,
      base64: btoa("<svg xmlns='http://www.w3.org/2000/svg'></svg>"),
    });
    generateS3UploadUrlAction.mockRejectedValueOnce(
      new ConvexError({
        code: "FILE_UPLOAD_RATE_LIMIT",
        message: "Rate limited",
      }),
    );

    const { result, rerender } = renderHook(() => useFileUpload("agent"));
    act(() => result.current.handleAttachClick());
    await waitFor(() =>
      expect(storedFiles[0]).toMatchObject({
        retryable: true,
        uploading: false,
      }),
    );
    expect(generateS3UploadUrlAction).not.toHaveBeenCalled();

    mockConvexAuthLoading = false;
    rerender();
    act(() => result.current.handleRetryFile(0));
    await waitFor(() =>
      expect(storedFiles[0]).toMatchObject({
        uploaded: true,
        uploading: false,
        retryable: false,
        storage: "local-desktop",
        localPath: path,
      }),
    );
    expect(generateS3UploadUrlAction).toHaveBeenCalledTimes(1);
    expect(saveFile).not.toHaveBeenCalled();
  });

  it("shows storage quota errors without logging an unexpected upload failure", async () => {
    const consoleErrorSpy = jest
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const message =
      "Storage limit exceeded. You are using 10.00 GB of 10 GB and this file requires 37.94 MB. Please delete some files to upload new ones.";
    generateS3UploadUrlAction.mockRejectedValueOnce(
      new ConvexError({
        code: "STORAGE_LIMIT_EXCEEDED",
        message,
      }),
    );
    const file = new File(["hello"], "report.txt", { type: "text/plain" });
    const { result } = renderHook(() => useFileUpload("ask"));

    await act(async () => {
      await result.current.handleFileUploadEvent({
        target: { files: [file] },
      } as any);
    });

    await waitFor(() => {
      expect(updateUploadedFile).toHaveBeenCalledWith(
        expect.any(Object),
        expect.objectContaining({
          uploading: false,
          uploaded: false,
          error: message,
        }),
      );
    });
    expect(toast.error).toHaveBeenCalledWith(message);
    expect(consoleErrorSpy).not.toHaveBeenCalled();
    expect(saveFile).not.toHaveBeenCalled();

    consoleErrorSpy.mockRestore();
  });

  it("keeps the S3 upload path outside desktop Agent mode", async () => {
    globalState.sandboxPreference = "e2b";
    const file = new File(["hello"], "report.txt", { type: "text/plain" });
    const { result } = renderHook(() => useFileUpload("agent"));

    await act(async () => {
      await result.current.handleFileUploadEvent({
        target: { files: [file] },
      } as any);
    });

    await waitFor(() => {
      expect(generateS3UploadUrlAction).toHaveBeenCalledWith({
        fileName: "report.txt",
        contentType: "text/plain",
        size: file.size,
        mode: "agent",
      });
    });
    expect(addUploadedFile).toHaveBeenCalledWith(
      expect.objectContaining({ uploading: true, uploaded: false }),
    );
  });

  it.each([false, true])(
    "reserves the last slot for the first valid file (overflow: %s)",
    async (overflow) => {
      const limit = getMaxFilesLimitForMode("ask");
      globalState.uploadedFiles = Array.from({ length: limit - 1 }, () => ({
        uploaded: true,
      }));
      const oversized = new File(
        [new Uint8Array(6 * 1024 * 1024)],
        "large.png",
        { type: "image/png" },
      );
      const valid = new File(["hello"], "report.txt", { type: "text/plain" });
      const files = [oversized, valid];
      if (overflow) files.push(new File(["more"], "extra.txt"));
      const { result } = renderHook(() => useFileUpload("ask"));
      await act(async () => {
        await result.current.handleDrop({
          dataTransfer: { types: ["Files"], files },
          preventDefault: jest.fn(),
          stopPropagation: jest.fn(),
        } as unknown as DragEvent);
      });
      expect(addUploadedFile).toHaveBeenCalledTimes(1);
      expect(addUploadedFile.mock.calls[0][0].file.name).toBe(valid.name);
      expect(generateS3UploadUrlAction).toHaveBeenCalledWith(
        expect.objectContaining({ fileName: valid.name }),
      );
      expect(toast.error).toHaveBeenCalledWith(
        expect.stringContaining("large.png"),
      );
      const truncation = expect.stringContaining("Only 1 file was added");
      if (overflow) expect(toast.error).toHaveBeenCalledWith(truncation);
      else expect(toast.error).not.toHaveBeenCalledWith(truncation);
    },
  );

  it("ignores internal sidebar task drags", async () => {
    const { result } = renderHook(() => useFileUpload("ask"));
    const event = {
      dataTransfer: {
        types: ["application/x-hackerai-chat-id"],
        items: [{ kind: "string" }],
        files: [],
        dropEffect: "none",
      },
      preventDefault: jest.fn(),
      stopPropagation: jest.fn(),
    } as unknown as DragEvent;

    act(() => {
      result.current.handleDragEnter(event);
      result.current.handleDragOver(event);
      result.current.handleDragLeave(event);
    });
    await act(async () => {
      await result.current.handleDrop(event);
    });

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.stopPropagation).not.toHaveBeenCalled();
    expect(result.current.showDragOverlay).toBe(false);
    expect(result.current.isDragOver).toBe(false);
  });

  it("keeps the upload overlay behavior for genuine file drags", async () => {
    const { result } = renderHook(() => useFileUpload("ask"));
    const event = {
      dataTransfer: {
        types: ["Files"],
        items: [{ kind: "file" }],
        files: [],
        dropEffect: "none",
      },
      preventDefault: jest.fn(),
      stopPropagation: jest.fn(),
    } as unknown as DragEvent;

    act(() => {
      result.current.handleDragEnter(event);
      result.current.handleDragOver(event);
    });

    expect(event.preventDefault).toHaveBeenCalledTimes(2);
    expect(event.stopPropagation).toHaveBeenCalledTimes(2);
    expect(event.dataTransfer!.dropEffect).toBe("copy");
    expect(result.current.showDragOverlay).toBe(true);
    expect(result.current.isDragOver).toBe(true);

    await act(async () => {
      await result.current.handleDrop(event);
    });
    expect(result.current.showDragOverlay).toBe(false);
    expect(result.current.isDragOver).toBe(false);
  });
});
