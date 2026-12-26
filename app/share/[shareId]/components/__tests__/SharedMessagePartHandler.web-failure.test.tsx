import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, jest } from "@jest/globals";

jest.mock("../../SharedChatContext", () => ({
  useSharedChatContext: () => ({ openSidebar: jest.fn() }),
}));

const { SharedMessagePartHandler } =
  require("../SharedMessagePartHandler") as typeof import("../SharedMessagePartHandler");

describe("SharedMessagePartHandler web tool results", () => {
  it.each([
    [
      "tool-web_search",
      "Error performing web search: Perplexity search failed (HTTP 500).",
      "Search failed",
    ],
    ["tool-web_search", "Error: Operation aborted", "Stopped searching web"],
    ["tool-web_search", [], "Looking up the advisory"],
    [
      "tool-open_url",
      "Error opening URL: The URL reader request failed (HTTP 500).",
      "Failed to open URL",
    ],
    ["tool-open_url", "Error: Operation aborted", "Stopped opening URL"],
    ["tool-open_url", "Example page text", "Looking up the advisory"],
  ])("labels a shared %s that returned %j", (type, output, label) => {
    render(
      <SharedMessagePartHandler
        part={{
          type,
          state: "output-available",
          input: {
            queries: ["example query"],
            url: "https://example.test/page",
            brief: "Looking up the advisory",
          },
          output,
        }}
        partIndex={0}
        isUser={false}
      />,
    );

    expect(screen.getByText(label)).toBeInTheDocument();
    // A failure must not show the brief that was written before it ran.
    if (label !== "Looking up the advisory")
      expect(screen.queryByText("Looking up the advisory")).toBeNull();
    expect(screen.queryByText(/HTTP 500/)).toBeNull();
  });
});
