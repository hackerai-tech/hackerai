import "@testing-library/jest-dom";
import React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const mockOpenSidebar = jest.fn();

jest.mock("../../SharedChatContext", () => ({
  useSharedChatContext: () => ({ openSidebar: mockOpenSidebar }),
}));

const { SharedMessagePartHandler } =
  require("../SharedMessagePartHandler") as typeof import("../SharedMessagePartHandler");

describe("SharedMessagePartHandler file read deduplication", () => {
  beforeEach(() => {
    mockOpenSidebar.mockReset();
  });

  it("strips line-number prefixes when opening a file read without originalContent", () => {
    render(
      <SharedMessagePartHandler
        part={{
          type: "tool-file",
          state: "output-available",
          input: { action: "read", path: "/app/config.yaml" },
          output: {
            content:
              "Text file: config.yaml\nLatest content with line numbers:\n     1|host: example.test\n     2|port: 443",
          },
        }}
        partIndex={0}
        isUser={false}
      />,
    );

    fireEvent.click(screen.getByText("Read"));
    expect(mockOpenSidebar).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/app/config.yaml",
        action: "reading",
        content: "host: example.test\nport: 443",
      }),
    );
  });

  it("falls back to legacy originalContent when present on shared file reads", () => {
    render(
      <SharedMessagePartHandler
        part={{
          type: "tool-file",
          state: "output-available",
          input: { action: "read", path: "/app/legacy.txt" },
          output: {
            content:
              "Text file: legacy.txt\nLatest content with line numbers:\n     1|other",
            originalContent: "legacy raw file body",
          },
        }}
        partIndex={0}
        isUser={false}
      />,
    );

    fireEvent.click(screen.getByText("Read"));
    expect(mockOpenSidebar).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/app/legacy.txt",
        action: "reading",
        content: "legacy raw file body",
      }),
    );
  });
});
