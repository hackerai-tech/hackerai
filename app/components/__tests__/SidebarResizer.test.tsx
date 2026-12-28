import "@testing-library/jest-dom";
import { createEvent, fireEvent, render, screen } from "@testing-library/react";
import { SidebarResizer } from "../SidebarResizer";

const mockSetWidth = jest.fn();
const mockSetResizing = jest.fn();

jest.mock("@/app/contexts/DesktopWorkflow", () => ({
  useDesktopWorkflow: () => ({ enabled: true }),
  recordDesktopAction: jest.fn(),
}));
jest.mock("@/components/ui/sidebar", () => ({
  SIDEBAR_DEFAULT_WIDTH_PX: 300,
  useSidebarWidth: () => 300,
  useSidebar: () => ({
    isMobile: false,
    state: "expanded",
    width: 300,
    setWidth: mockSetWidth,
    setResizing: mockSetResizing,
  }),
}));

beforeEach(() => {
  mockSetWidth.mockReset();
  mockSetResizing.mockReset();
  window.localStorage.clear();
});

it("keeps a resize bound to its initiating pointer", () => {
  render(<SidebarResizer />);
  const separator = screen.getByRole("separator", { name: "Resize sidebar" });
  const pointer = (
    type: "pointerDown" | "pointerMove" | "pointerUp",
    pointerId: number,
    clientX: number,
  ) => {
    const event = createEvent[type](separator, { button: 0, clientX });
    Object.defineProperty(event, "button", { value: 0 });
    Object.defineProperty(event, "clientX", { value: clientX });
    Object.defineProperty(event, "pointerId", { value: pointerId });
    fireEvent(separator, event);
  };

  pointer("pointerDown", 1, 100);
  pointer("pointerDown", 2, 200);
  pointer("pointerUp", 2, 200);
  pointer("pointerMove", 1, 120);
  pointer("pointerUp", 1, 120);

  expect(mockSetWidth).toHaveBeenCalledWith(320);
  expect(mockSetResizing).toHaveBeenNthCalledWith(1, true);
  expect(mockSetResizing).toHaveBeenLastCalledWith(false);
});
