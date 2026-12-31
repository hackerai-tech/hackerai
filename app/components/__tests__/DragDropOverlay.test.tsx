import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import { DragDropOverlay } from "../DragDropOverlay";

it("outlines the drop area in a readable color while files are over it", () => {
  render(<DragDropOverlay isVisible isDragOver />);

  // The primary color is black in the dark theme.
  expect(screen.getByText("Add anything").parentElement).toHaveClass(
    "border-foreground",
  );
});
