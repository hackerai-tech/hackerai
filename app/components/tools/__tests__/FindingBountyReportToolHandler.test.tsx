import "@testing-library/jest-dom";
import { beforeEach, expect, it, jest } from "@jest/globals";
import { render, screen } from "@testing-library/react";
const mockContent = jest.fn();
jest.mock("@/app/hooks/useToolSidebar", () => ({
  useToolSidebar: ({ content }: any) => {
    mockContent(content);
    return {
      handleOpenInSidebar: jest.fn(),
      handleKeyDown: jest.fn(),
      isSidebarActive: false,
    };
  },
}));
const {
  FindingBountyReportToolHandler,
} = require("../FindingBountyReportToolHandler");

const input = {
  finding_id: "finding 1",
  steps: [{ kind: "exploit", action: "private step" }],
};

beforeEach(() => jest.clearAllMocks());

it("links a saved report to its version and summarizes the checks, never its text", () => {
  render(
    <FindingBountyReportToolHandler
      status="ready"
      part={{
        toolCallId: "t1",
        state: "output-available",
        input,
        output: {
          success: true,
          version: 3,
          can_export: false,
          checks: [
            { id: "scope", status: "warn", message: "private" },
            { id: "control", status: "pass", message: "private" },
            { id: "secrets", status: "block", message: "private" },
          ],
          secrets: [],
        },
      }}
    />,
  );
  expect(screen.getByText("Bug bounty report saved")).toBeVisible();
  expect(screen.getByText("1 of 3 checks pass")).toBeVisible();
  expect(
    screen.getByText(/Review the report before you copy or download it/),
  ).toBeVisible();
  expect(screen.getByRole("link", { name: /Open report/ })).toHaveAttribute(
    "href",
    "/findings/bounty-report?finding=finding%201&version=3",
  );
  expect(screen.queryByText(/private/)).toBeNull();
});

it("shows fixed copy for a refused compose, never the tool's message", () => {
  render(
    <FindingBountyReportToolHandler
      status="ready"
      part={{
        toolCallId: "t1",
        state: "output-available",
        input,
        output: {
          success: false,
          error: "conflict",
          message: "private detail",
        },
      }}
    />,
  );
  expect(mockContent).toHaveBeenCalledWith(
    expect.objectContaining({
      title: "The bug bounty report wasn't saved",
      summary:
        "The finding changed after the Agent read it. No report was saved.",
    }),
  );
  expect(screen.queryByText(/private/)).toBeNull();
});
