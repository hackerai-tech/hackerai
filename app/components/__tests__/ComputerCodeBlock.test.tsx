import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ComputerCodeBlock } from "../ComputerCodeBlock";

describe("ComputerCodeBlock", () => {
  it("lazily highlights supported languages using the JS engine even without WebAssembly", async () => {
    const originalWasm = globalThis.WebAssembly;
    Object.defineProperty(globalThis, "WebAssembly", {
      configurable: true,
      value: undefined,
      writable: true,
    });

    try {
      const { container } = render(
        <ComputerCodeBlock language="py" showButtons={false}>
          {"def exploit():\n    return True"}
        </ComputerCodeBlock>,
      );

      // Plain code is immediately visible before async highlighting resolves.
      expect(container.querySelector("pre > code")).toHaveTextContent(
        "def exploit(): return True",
      );

      // Async lazy highlighter upgrades to themed line spans.
      await waitFor(() => {
        expect(container.querySelectorAll("span.line")).toHaveLength(2);
      });
      expect(screen.getByTestId("shiki-container")).toBeInTheDocument();
    } finally {
      Object.defineProperty(globalThis, "WebAssembly", {
        configurable: true,
        value: originalWasm,
        writable: true,
      });
    }
  });

  it("copies a block with the indentation of its first line", async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    render(
      <ComputerCodeBlock language="unmapped-format">
        {"  key:\n    nested: true\n"}
      </ComputerCodeBlock>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy" }));

    expect(
      await screen.findByRole("button", { name: "Copied!" }),
    ).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith("  key:\n    nested: true");
  });

  it("renders plain code directly for unmapped languages without mounting Shiki", () => {
    const { container } = render(
      <ComputerCodeBlock language="unmapped-format" showButtons={false}>
        {"raw plain text"}
      </ComputerCodeBlock>,
    );

    expect(screen.queryByTestId("shiki-container")).not.toBeInTheDocument();
    expect(container.querySelector("pre > code")).toHaveTextContent(
      "raw plain text",
    );
  });
});
