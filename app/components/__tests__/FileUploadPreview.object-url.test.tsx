import "@testing-library/jest-dom";
import { fireEvent, render, screen } from "@testing-library/react";
import { FileUploadPreview } from "../FileUploadPreview";
import { fileToBase64 } from "@/lib/utils/file-utils";

jest.mock("@/lib/utils/file-utils", () => ({
  ...jest.requireActual("@/lib/utils/file-utils"),
  fileToBase64: jest.fn(),
}));

describe("FileUploadPreview object URL lifecycle", () => {
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;
  let createObjectURLSpy: jest.Mock;
  let revokeObjectURLSpy: jest.Mock;

  beforeEach(() => {
    let counter = 0;
    createObjectURLSpy = jest.fn(
      (blob: Blob) => `blob:preview-${++counter}-${(blob as File).name}`,
    );
    revokeObjectURLSpy = jest.fn();
    URL.createObjectURL = createObjectURLSpy;
    URL.revokeObjectURL = revokeObjectURLSpy;
    jest.mocked(fileToBase64).mockReset();
  });

  afterEach(() => {
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it("uses object URLs without base64 decoding, reuses across status changes, revokes removed files, and cleans up on unmount", () => {
    const fileA = new File(["img-a"], "a.png", { type: "image/png" });
    const fileB = new File(["img-b"], "b.png", { type: "image/png" });

    const { rerender, unmount } = render(
      <FileUploadPreview
        uploadedFiles={[
          { file: fileA, uploading: true, uploaded: false },
          { file: fileB, uploading: false, uploaded: true },
        ]}
        onRemoveFile={jest.fn()}
      />,
    );

    expect(fileToBase64).not.toHaveBeenCalled();
    expect(createObjectURLSpy).toHaveBeenCalledTimes(2);
    expect(screen.getByAltText("a.png")).toHaveAttribute(
      "src",
      "blob:preview-1-a.png",
    );
    expect(screen.getByAltText("b.png")).toHaveAttribute(
      "src",
      "blob:preview-2-b.png",
    );

    // Transitioning upload state for the same File reuses its existing object URL.
    rerender(
      <FileUploadPreview
        uploadedFiles={[
          { file: fileA, uploading: false, uploaded: true },
          { file: fileB, uploading: false, uploaded: true },
        ]}
        onRemoveFile={jest.fn()}
      />,
    );
    expect(createObjectURLSpy).toHaveBeenCalledTimes(2);
    expect(revokeObjectURLSpy).not.toHaveBeenCalled();

    // Open preview modal for fileA, then remove fileA -> URL revoked and modal cleared.
    fireEvent.click(screen.getByAltText("a.png"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    rerender(
      <FileUploadPreview
        uploadedFiles={[{ file: fileB, uploading: false, uploaded: true }]}
        onRemoveFile={jest.fn()}
      />,
    );
    expect(revokeObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectURLSpy).toHaveBeenCalledWith("blob:preview-1-a.png");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Unmounting revokes any remaining object URLs.
    unmount();
    expect(revokeObjectURLSpy).toHaveBeenCalledTimes(2);
    expect(revokeObjectURLSpy).toHaveBeenLastCalledWith("blob:preview-2-b.png");
  });
});
