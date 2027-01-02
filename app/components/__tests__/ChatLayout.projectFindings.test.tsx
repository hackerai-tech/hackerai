import "@testing-library/jest-dom";
import type { ComponentProps, ReactNode } from "react";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";

let mockIsMobile = false;
const mockCloseSidebar = jest.fn();
const mockOpenFinding = jest.fn();
const mockProjects = [
  { _id: "project-1", name: "Acme", pinned_at: 1 },
  { _id: "project-2", name: "Lab" },
];

// Keeps the click handler and drops the navigation, which jsdom lacks.
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({
    prefetch: _prefetch,
    onClick,
    ...props
  }: ComponentProps<"a"> & { prefetch?: boolean }) => (
    <a
      {...props}
      onClick={(event) => {
        onClick?.(event);
        event.preventDefault();
      }}
    />
  ),
}));
jest.mock("next/dynamic", () => ({
  __esModule: true,
  default: () => () => null,
}));
// The Findings page stays open and only ?project= changes.
jest.mock("next/navigation", () => ({
  usePathname: () => "/findings",
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mockIsMobile }));
jest.mock("@/hooks/use-workspace-layout", () => ({
  useCompactTaskSidebar: () => true,
}));
jest.mock("@/app/contexts/GlobalState", () => {
  const { useState } = jest.requireActual("react");
  const useMockState = () => {
    const [chatSidebarOpen, setChatSidebarOpen] = useState(true);
    return {
      chatSidebarOpen,
      setChatSidebarOpen,
      sidebarOpen: true,
      closeSidebar: mockCloseSidebar,
    };
  };
  return { useGlobalState: useMockState, useGlobalStateActions: useMockState };
});
jest.mock("@/app/hooks/useChats", () => ({
  ...jest.requireActual("@/app/hooks/useChats"),
  useChats: () => ({ results: [], status: "Exhausted", loadMore: jest.fn() }),
}));
jest.mock("@/app/hooks/useProjects", () => ({
  ...jest.requireActual("@/app/hooks/useProjects"),
  useProjects: () => ({
    results: mockProjects,
    status: "Exhausted",
    loadMore: jest.fn(),
  }),
}));
jest.mock("@/app/hooks/useStartNewChat", () => ({
  useStartNewChat: () => jest.fn(),
}));
jest.mock("@/components/ui/sidebar", () => ({
  ...jest.requireActual("@/components/ui/sidebar"),
  SidebarProvider: ({
    onOpenChange,
  }: {
    children: ReactNode;
    onOpenChange: (open: boolean) => void;
  }) => (
    <button type="button" onClick={() => onOpenChange(true)}>
      Open task sidebar
    </button>
  ),
}));
jest.mock("../SidebarHeader", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("../SidebarUserNav", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("../KeyboardShortcuts", () => ({ KeyboardShortcuts: () => null }));
jest.mock("../AgentInputNotifications", () => ({
  AgentInputNotifications: () => null,
}));
jest.mock("../RenewalSwitchDialog", () => ({
  RenewalSwitchDialog: () => null,
}));

const { ChatLayout } =
  require("../ChatLayout") as typeof import("../ChatLayout");

describe("View findings from a project menu in the task sidebar overlay", () => {
  const openViewFindings = async (projectName: string) => {
    await userEvent.click(
      screen.getByRole("button", {
        name: `Project options for ${projectName}`,
      }),
    );
    return screen.findByRole("menuitem", { name: "View findings" });
  };
  const renderLayout = () =>
    render(
      <ChatLayout>
        <button type="button" onClick={mockOpenFinding}>
          Open finding
        </button>
      </ChatLayout>,
    );

  it.each([
    ["the Pinned list", "Acme", "project-1"],
    ["the Projects list", "Lab", "project-2"],
  ])("closes the phone drawer from %s", async (_label, name, projectId) => {
    mockIsMobile = true;
    renderLayout();

    const link = await openViewFindings(name);
    expect(link).toHaveAttribute("href", `/findings?project=${projectId}`);
    expect(screen.getByTestId("task-sidebar-overlay")).toBeInTheDocument();
    await userEvent.click(link);

    await waitFor(() =>
      expect(
        screen.queryByTestId("task-sidebar-overlay"),
      ).not.toBeInTheDocument(),
    );
    expect(mockCloseSidebar).toHaveBeenCalledWith({ preserveForChat: true });
    // The open menu blocks the pointer on the page; closing it must undo that.
    await userEvent.click(screen.getByRole("button", { name: "Open finding" }));
    expect(mockOpenFinding).toHaveBeenCalledTimes(1);
  });

  it("closes the compact desktop overlay when the Findings page is already open", async () => {
    mockIsMobile = false;
    renderLayout();
    // The layout closes this overlay once after it mounts.
    await act(async () => {});
    fireEvent.click(screen.getByRole("button", { name: "Open task sidebar" }));
    const link = await openViewFindings("Lab");
    expect(screen.getByTestId("task-sidebar-overlay")).toBeInTheDocument();

    fireEvent.click(link);

    await waitFor(() =>
      expect(
        screen.queryByTestId("task-sidebar-overlay"),
      ).not.toBeInTheDocument(),
    );
  });

  it("leaves the drawer open when the findings open in another tab", async () => {
    mockIsMobile = true;
    renderLayout();

    const link = await openViewFindings("Acme");
    fireEvent.click(link, { ctrlKey: true });

    expect(screen.getByTestId("task-sidebar-overlay")).toBeInTheDocument();
    expect(mockCloseSidebar).not.toHaveBeenCalled();
  });
});
