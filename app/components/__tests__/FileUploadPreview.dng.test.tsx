import "@testing-library/jest-dom";
import { fireEvent, render, screen } from "@testing-library/react";
import { FileUploadPreview } from "../FileUploadPreview";
import { fileToBase64 } from "@/lib/utils/file-utils";

jest.mock("@/lib/utils/file-utils", () => ({
  ...jest.requireActual("@/lib/utils/file-utils"),
  fileToBase64: jest.fn(),
}));

jest.mock("next/image", () => ({
  __esModule: true,
  default: ({
    alt,
    src,
    onError,
  }: {
    alt: string;
    src: string;
    onError?: () => void;
  }) => {
    const React = require("react");
    return React.createElement("img", { alt, src, onError });
  },
}));

const imageUpload = (file: File) => ({
  file,
  uploading: false,
  uploaded: true,
});

it("shows a DNG original as a named file card while a neighboring PNG keeps its thumbnail", async () => {
  jest.mocked(fileToBase64).mockResolvedValue("data:image/png;base64,aW1hZ2U=");
  const original = new File(["raw sensor bytes"], "camera-original.dng", {
    type: "image/x-adobe-dng",
  });
  const screenshot = new File(["png bytes"], "screenshot.png", {
    type: "image/png",
  });
  const onRemoveFile = jest.fn();

  render(
    <FileUploadPreview
      uploadedFiles={[
        { file: original, uploading: false, uploaded: true, fileId: "dng-1" },
        { file: screenshot, uploading: false, uploaded: true, fileId: "png-1" },
      ]}
      onRemoveFile={onRemoveFile}
    />,
  );

  expect(await screen.findByAltText("screenshot.png")).toHaveAttribute(
    "src",
    "data:image/png;base64,aW1hZ2U=",
  );
  expect(
    screen.getByRole("button", { name: "View camera-original.dng" }),
  ).toBeInTheDocument();
  expect(screen.getByText(/^Document • /)).toBeInTheDocument();
  expect(screen.queryByAltText("camera-original.dng")).not.toBeInTheDocument();
  expect(fileToBase64).toHaveBeenCalledTimes(1);
  expect(fileToBase64).toHaveBeenCalledWith(screenshot);

  fireEvent.click(screen.getAllByRole("button", { name: "Remove file" })[0]);
  expect(onRemoveFile).toHaveBeenCalledWith(0);
});

it("shows a viewable, removable file card when an image preview fails to load", async () => {
  jest
    .mocked(fileToBase64)
    .mockResolvedValue("data:image/png;base64,Y29ycnVwdA==");
  const corrupt = new File(["not an image"], "corrupt.png", {
    type: "image/png",
  });
  const onRemoveFile = jest.fn();
  render(
    <FileUploadPreview
      uploadedFiles={[imageUpload(corrupt)]}
      onRemoveFile={onRemoveFile}
    />,
  );

  fireEvent.error(await screen.findByAltText("corrupt.png"));

  expect(screen.queryByAltText("corrupt.png")).not.toBeInTheDocument();
  expect(screen.getByText(/^Document • /)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "View corrupt.png" }));
  expect(
    await screen.findByText("Preview isn't available for this file type."),
  ).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Remove file" }));
  expect(onRemoveFile).toHaveBeenCalledWith(0);
});

describe("with object URL previews", () => {
  const { createObjectURL: originalCreate, revokeObjectURL: originalRevoke } =
    URL;
  let nextUrlId: number;
  const createObjectURL = jest.fn(
    (_file: Blob) => `blob:preview-${++nextUrlId}`,
  );
  const revokeObjectURL = jest.fn();

  beforeEach(() => {
    nextUrlId = 0;
    createObjectURL.mockClear();
    revokeObjectURL.mockClear();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
  });

  afterEach(() => {
    Object.assign(URL, {
      createObjectURL: originalCreate,
      revokeObjectURL: originalRevoke,
    });
  });

  it("keeps a failure to its own URL, retries a replacement and revokes every URL", () => {
    const broken = new File(["broken"], "broken.png", { type: "image/png" });
    const healthy = new File(["ok"], "healthy.png", { type: "image/png" });
    const onRemoveFile = jest.fn();
    const { rerender, unmount } = render(
      <FileUploadPreview
        uploadedFiles={[imageUpload(broken), imageUpload(healthy)]}
        onRemoveFile={onRemoveFile}
      />,
    );
    const brokenUrl = screen.getByAltText("broken.png").getAttribute("src");

    fireEvent.error(screen.getByAltText("broken.png"));

    expect(screen.queryByAltText("broken.png")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "View broken.png" }),
    ).toBeInTheDocument();
    expect(screen.getByAltText("healthy.png")).toBeInTheDocument();

    const replacement = new File(["fixed"], "broken.png", {
      type: "image/png",
    });
    rerender(
      <FileUploadPreview
        uploadedFiles={[imageUpload(replacement), imageUpload(healthy)]}
        onRemoveFile={onRemoveFile}
      />,
    );

    const replacementUrl = screen
      .getByAltText("broken.png")
      .getAttribute("src");
    expect(replacementUrl).not.toBe(brokenUrl);
    expect(
      screen.queryByRole("button", { name: "View broken.png" }),
    ).not.toBeInTheDocument();
    expect(revokeObjectURL).toHaveBeenCalledWith(brokenUrl);

    unmount();
    const created = createObjectURL.mock.results.map((result) => result.value);
    expect(created).toHaveLength(3);
    expect(revokeObjectURL.mock.calls.map(([url]) => url).sort()).toEqual(
      created.sort(),
    );
  });
});

it("keeps the direction of a Hebrew file name local to its composer label", async () => {
  const file = new File(["bytes"], "דוח 42.pdf", { type: "application/pdf" });
  render(
    <FileUploadPreview
      uploadedFiles={[imageUpload(file)]}
      onRemoveFile={jest.fn()}
    />,
  );
  expect(await screen.findByText(file.name)).toHaveAttribute("dir", "auto");
  expect(
    screen.getByRole("button", { name: "View " + file.name }),
  ).not.toHaveAttribute("dir");
});
