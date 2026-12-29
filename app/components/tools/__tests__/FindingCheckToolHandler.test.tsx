import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import { FindingCheckToolHandler } from "../FindingCheckToolHandler";

// The real card opens this content in the sidebar.
const mockError = jest.fn((_props: { content: { summary: string } }) => null);
jest.mock("../ToolErrorHandler", () => ({
  ToolErrorHandler: (props: { content: { summary: string } }) =>
    mockError(props),
}));

const part = (output: unknown, state = "output-available") => ({
  type: "tool-check_finding_independently",
  toolCallId: "call-1",
  state,
  input: { finding_id: "finding/1" },
  output,
});

it("links a started check to the finding that will show its result", () => {
  render(
    <FindingCheckToolHandler part={part({ success: true })} status="ready" />,
  );
  expect(screen.getByText("Independent check started")).toBeInTheDocument();
  expect(screen.getByRole("link", { name: /View finding/ })).toHaveAttribute(
    "href",
    "/findings?finding=finding%2F1",
  );
});

it.each([
  ["already_checking", /already running/],
  ["already_checked_in_run", /already checked in this task/],
  ["not_requested", /Check independently/],
  ["something_new", /could not be started/],
  ["constructor", /could not be started/],
  ["toString", /could not be started/],
])("explains a refusal (%s) with fixed copy only", (error, copy) => {
  render(
    <FindingCheckToolHandler
      part={part({ success: false, error, message: "RAW MODEL TEXT" })}
      status="ready"
    />,
  );
  const { content } = mockError.mock.lastCall![0];
  expect(content.summary).toMatch(copy);
  expect(JSON.stringify(content)).not.toContain("RAW MODEL TEXT");
  expect(screen.queryByText("Independent check started")).toBeNull();
});
