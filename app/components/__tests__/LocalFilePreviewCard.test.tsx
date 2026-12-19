import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useAction } from "convex/react";
import { LocalFilePreviewCard } from "../LocalFilePreviewCard";
import {
  getLocalFileMetadata,
  pickLocalFiles,
  readLocalPreviewFile,
  saveBinaryFileToLocal,
} from "@/app/hooks/useTauri";
import { toast } from "sonner";

jest.mock("@/app/hooks/useTauri", () => ({
  isTauriEnvironment: () => true,
  pickLocalFiles: jest.fn(),
  getLocalFileMetadata: jest.fn(),
  readLocalPreviewFile: jest.fn(),
  revealFileInDir: jest.fn(),
  saveBinaryFileToLocal: jest.fn(),
  saveFileToLocal: jest.fn(),
}));
jest.mock("sonner", () => ({
  toast: { error: jest.fn(), info: jest.fn(), success: jest.fn() },
}));

beforeEach(() => jest.clearAllMocks());

it("saves the reselected Desktop file's exact bytes after a cancelled save, without uploading", async () => {
  // BOM, a non-UTF-8 byte and NUL: saving decoded preview text would alter them.
  const bytes = Uint8Array.of(0xef, 0xbb, 0xbf, 0x6f, 0x6b, 0xff, 0, 10);
  jest
    .mocked(pickLocalFiles)
    .mockResolvedValue(["/Users/me/Desktop/notes.txt"]);
  jest.mocked(getLocalFileMetadata).mockResolvedValue({
    path: "/Users/me/Desktop/notes.txt",
    name: "notes.txt",
    mediaType: "text/plain",
    size: bytes.length,
    lastModified: 0,
  });
  const file = new File([bytes], "notes.txt", { type: "text/plain" });
  Object.defineProperty(file, "arrayBuffer", {
    value: async () => bytes.slice().buffer,
  });
  Object.defineProperty(file, "slice", {
    value: () => ({ arrayBuffer: async () => bytes.slice().buffer }),
  });
  jest.mocked(readLocalPreviewFile).mockResolvedValue(file);
  jest
    .mocked(saveBinaryFileToLocal)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce("/Users/me/Documents/notes.txt");
  const originalFetch = global.fetch;
  const fetchSpy = jest.fn();
  global.fetch = fetchSpy;
  const getFileUrlAction = useAction({} as never) as unknown as jest.Mock;

  try {
    await reopenAndSaveTwice();
  } finally {
    global.fetch = originalFetch;
  }
  expect(saveBinaryFileToLocal).toHaveBeenCalledTimes(2);
  for (const [name, saved] of jest.mocked(saveBinaryFileToLocal).mock.calls) {
    expect(name).toBe("notes.txt");
    expect(Array.from(saved)).toEqual(Array.from(bytes));
  }
  expect(toast.success).toHaveBeenCalledWith(
    "File saved successfully",
    expect.anything(),
  );
  expect(readLocalPreviewFile).toHaveBeenCalledTimes(1);
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(getFileUrlAction).not.toHaveBeenCalled();
});

async function reopenAndSaveTwice() {
  render(<LocalFilePreviewCard fileName="notes.txt" />);
  fireEvent.click(
    screen.getByRole("button", { name: "Locate notes.txt to preview" }),
  );
  expect(await screen.findByText(/ok/)).toBeVisible();

  const download = screen.getByRole("button", { name: "Download file" });
  await act(async () => {
    fireEvent.click(download);
  });
  expect(toast.success).not.toHaveBeenCalled();
  expect(toast.error).not.toHaveBeenCalled();

  // Cancelling leaves the same control usable for the next save.
  await act(async () => {
    fireEvent.click(download);
  });
}

it("reopens a saved local attachment through the picker and actual preview component", async () => {
  jest.mocked(pickLocalFiles).mockResolvedValue(["/local/notes.txt"]);
  jest.mocked(getLocalFileMetadata).mockResolvedValue({
    path: "/local/notes.txt",
    name: "notes.txt",
    mediaType: "text/plain",
    size: 12,
    lastModified: 0,
  });
  const file = new File(["saved local text"], "notes.txt", {
    type: "text/plain",
  });
  Object.defineProperty(file, "slice", {
    value: () => ({
      arrayBuffer: async () =>
        new TextEncoder().encode("saved local text").buffer,
    }),
  });
  jest.mocked(readLocalPreviewFile).mockResolvedValue(file);
  render(<LocalFilePreviewCard fileName="notes.txt" />);
  fireEvent.click(
    screen.getByRole("button", { name: "Locate notes.txt to preview" }),
  );
  expect(await screen.findByText("saved local text")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Close file preview" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("does not read a differently named file selected for a saved attachment", async () => {
  jest.mocked(pickLocalFiles).mockResolvedValue(["/local/wrong.txt"]);
  jest.mocked(getLocalFileMetadata).mockResolvedValue({
    path: "/local/wrong.txt",
    name: "wrong.txt",
    mediaType: "text/plain",
    size: 12,
    lastModified: 0,
  });
  render(<LocalFilePreviewCard fileName="notes.txt" />);
  fireEvent.click(
    screen.getByRole("button", { name: "Locate notes.txt to preview" }),
  );
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith(
      "Select notes.txt to preview this attachment.",
    ),
  );
  expect(readLocalPreviewFile).not.toHaveBeenCalled();
});

it("leaves the saved attachment usable after cancelling the picker", async () => {
  jest.mocked(pickLocalFiles).mockResolvedValue([]);
  render(<LocalFilePreviewCard fileName="notes.txt" />);
  fireEvent.click(
    screen.getByRole("button", { name: "Locate notes.txt to preview" }),
  );
  await waitFor(() => expect(screen.getByRole("button")).toBeEnabled());
  expect(getLocalFileMetadata).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("sets the direction on the local attachment name without changing the locate button", () => {
  const name = "تقرير 42.txt";
  render(<LocalFilePreviewCard fileName={name} />);
  expect(screen.getByText(name)).toHaveAttribute("dir", "auto");
  expect(
    screen.getByRole("button", { name: `Locate ${name} to preview` }),
  ).not.toHaveAttribute("dir");
});
