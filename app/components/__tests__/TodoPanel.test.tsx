import "@testing-library/jest-dom";
import { render, screen } from "@testing-library/react";
import { TodoPanel } from "../TodoPanel";

const mockGlobalState = {
  todos: [
    { id: "1", content: "בדיקת קבצים 42!", status: "in_progress" },
    { id: "2", content: "Write the report", status: "pending" },
  ],
  isTodoPanelExpanded: false,
  setIsTodoPanelExpanded: jest.fn(),
  sidebarOpen: false,
};
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => mockGlobalState,
}));

// Truncation clips the end of the line. Without its own direction, that end
// holds the first words of a right-to-left task.
it("isolates a right-to-left current task in the collapsed header", () => {
  render(<TodoPanel status="streaming" />);
  expect(
    screen.getByRole("heading", { name: "בדיקת קבצים 42!" }),
  ).toHaveAttribute("dir", "auto");
});
