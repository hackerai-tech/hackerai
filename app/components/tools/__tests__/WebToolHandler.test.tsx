import "@testing-library/jest-dom";
import { describe, expect, it, jest } from "@jest/globals";
import { render, screen } from "@testing-library/react";

jest.mock("@/app/hooks/useToolSidebar", () => ({
  useToolSidebar: () => ({
    handleOpenInSidebar: jest.fn(),
    handleKeyDown: jest.fn(),
  }),
}));

const { WebToolHandler } =
  require("../WebToolHandler") as typeof import("../WebToolHandler");

describe("WebToolHandler", () => {
  it("falls back to the legacy query when queries is not an array", () => {
    render(
      <WebToolHandler
        status="ready"
        part={{
          toolCallId: "call-1",
          state: "output-available",
          input: {
            queries: { 0: "unexpected", length: 1 },
            query: "fallback query",
          } as never,
        }}
      />,
    );

    expect(screen.getByText("Searched web")).toBeInTheDocument();
    expect(screen.getByText("fallback query")).toBeInTheDocument();
  });

  it.each([
    [
      "tool-web_search",
      "Error performing web search: Perplexity search failed (HTTP 500).",
      "Search failed",
    ],
    ["tool-web_search", "Error: Operation aborted", "Stopped searching web"],
    [
      "tool-open_url",
      "Error opening URL: The URL reader request failed (HTTP 500).",
      "Failed to open URL",
    ],
    ["tool-open_url", "Error: Operation aborted", "Stopped opening URL"],
  ])("shows how %s ended when it returned %s", (type, output, label) => {
    render(
      <WebToolHandler
        status="ready"
        part={{
          type,
          toolCallId: "call-1",
          state: "output-available",
          input: {
            queries: ["example query"],
            url: "https://example.test/page",
            brief: "Looking up the advisory",
          },
          output,
        }}
      />,
    );

    expect(screen.getByText(label)).toBeInTheDocument();
    expect(
      screen.getByText(
        type === "tool-open_url"
          ? "https://example.test/page"
          : "example query",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("Looking up the advisory")).toBeNull();
    expect(screen.queryByText(output)).toBeNull();
  });

  it("keeps a search without matches and a readable page as completed", () => {
    render(
      <>
        <WebToolHandler
          status="ready"
          part={{
            type: "tool-web_search",
            toolCallId: "call-1",
            state: "output-available",
            input: { queries: ["example query"] },
            output: [],
          }}
        />
        <WebToolHandler
          status="ready"
          part={{
            type: "tool-open_url",
            toolCallId: "call-2",
            state: "output-available",
            input: { url: "https://example.test/page" },
            output: "How to fix Error opening URL: messages",
          }}
        />
      </>,
    );

    expect(screen.getByText("Searched web")).toBeInTheDocument();
    expect(screen.getByText("Opened URL")).toBeInTheDocument();
  });
});
