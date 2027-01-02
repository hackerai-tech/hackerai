import "@testing-library/jest-dom";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { fireEvent, render, screen } from "@testing-library/react";

let mockSidebarState: "expanded" | "collapsed" = "expanded";
const mockUseProjects = jest.fn(() => ({
  results: [],
  status: "Exhausted" as const,
  loadMore: jest.fn(),
}));

let mockUseRealSidebar = false;
const mockDesktop = { enabled: false, taskWindows: false, dockBadge: false };
const mockRecordDesktopAction = jest.fn();

jest.mock("@/app/contexts/DesktopWorkflow", () => ({
  useDesktopWorkflow: () => mockDesktop,
  recordDesktopAction: (...args: unknown[]) => mockRecordDesktopAction(...args),
  openTaskWindow: jest.fn(),
}));
jest.mock("@/components/ui/sidebar", () => {
  const actual = jest.requireActual(
    "@/components/ui/sidebar",
  ) as typeof import("@/components/ui/sidebar");
  const Wrapper = ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  );

  return {
    ...actual,
    Sidebar: Wrapper,
    SidebarContent: Wrapper,
    SidebarFooter: Wrapper,
    SidebarGroup: Wrapper,
    SidebarGroupContent: Wrapper,
    SidebarHeader: Wrapper,
    SidebarRail: () => null,
    useSidebar: () =>
      mockUseRealSidebar
        ? actual.useSidebar()
        : {
            state: mockSidebarState,
            isMobile: false,
            width: null,
            setWidth: () => {},
            setResizing: () => {},
          },
  };
});
jest.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({ setChatSidebarOpen: jest.fn() }),
  useGlobalStateActions: () => ({ setChatSidebarOpen: jest.fn() }),
}));
jest.mock("@/app/hooks/useChats", () => ({
  useActiveTasks: () => undefined,
  useChats: () => ({
    results: [],
    status: "Exhausted",
    loadMore: jest.fn(),
  }),
}));
jest.mock("@/app/hooks/useProjects", () => ({
  useProjects: mockUseProjects,
}));
jest.mock("../SidebarHeader", () => ({
  __esModule: true,
  default: ({ isMobileOverlay }: { isMobileOverlay?: boolean }) => (
    <div data-testid="sidebar-header" data-mobile={isMobileOverlay}>
      Header
    </div>
  ),
}));
jest.mock("../SidebarUserNav", () => ({
  __esModule: true,
  default: () => <div>Footer</div>,
}));
jest.mock("../SidebarChatSections", () => ({
  SidebarChatSections: ({
    projects,
    loadMore,
  }: {
    projects?: unknown[];
    loadMore?: unknown;
  }) => (
    <div
      data-testid="sidebar-chat-sections"
      data-project-count={projects?.length}
      data-pagination-enabled={typeof loadMore === "function"}
    >
      Task sections
    </div>
  ),
}));

const MainSidebar = require("../Sidebar")
  .default as typeof import("../Sidebar").default;

const chatListData = {
  results: [{ _id: "chat-doc", id: "chat-1", title: "Target notes" }],
  status: "Exhausted" as const,
  loadMore: jest.fn(),
};
const projectListData = {
  results: [],
  status: "Exhausted" as const,
  loadMore: jest.fn(),
};

describe("MainSidebar", () => {
  it("keeps task content mounted but hidden while the sidebar is collapsed", () => {
    mockSidebarState = "expanded";
    const { rerender } = render(<MainSidebar chatListData={chatListData} />);

    const expandedContent = screen.getByTestId("sidebar-chat-list-visibility");
    expect(expandedContent).toHaveClass("visible", "opacity-100", "delay-200");
    expect(expandedContent).toHaveAttribute("aria-hidden", "false");
    expect(expandedContent).not.toHaveAttribute("data-sidebar-list-hidden");
    expect(screen.getByTestId("sidebar-chat-sections")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-chat-sections")).toHaveAttribute(
      "data-pagination-enabled",
      "true",
    );

    mockSidebarState = "collapsed";
    rerender(<MainSidebar chatListData={chatListData} />);

    const collapsedContent = screen.getByTestId("sidebar-chat-list-visibility");
    expect(collapsedContent).toHaveClass(
      "pointer-events-none",
      "invisible",
      "opacity-0",
    );
    expect(collapsedContent).toHaveAttribute("aria-hidden", "true");
    expect(collapsedContent).toHaveAttribute("inert");
    expect(collapsedContent).toHaveAttribute(
      "data-sidebar-list-hidden",
      "true",
    );
    expect(screen.getByTestId("sidebar-chat-sections")).toBeInTheDocument();
    expect(screen.getByTestId("sidebar-chat-sections")).toHaveAttribute(
      "data-pagination-enabled",
      "false",
    );

    mockSidebarState = "expanded";
    rerender(<MainSidebar chatListData={chatListData} />);
    expect(screen.getByTestId("sidebar-chat-sections")).toHaveAttribute(
      "data-pagination-enabled",
      "true",
    );
  });

  it("adds consistent side gutters to the mobile sidebar", () => {
    mockUseProjects.mockClear();
    render(
      <MainSidebar
        isMobileOverlay={true}
        chatListData={chatListData}
        projectListData={projectListData}
      />,
    );

    expect(screen.getByTestId("sidebar-header")).toHaveAttribute(
      "data-mobile",
      "true",
    );
    expect(screen.getByTestId("mobile-sidebar-chat-content")).toHaveClass(
      "px-2",
    );
    expect(mockUseProjects).toHaveBeenCalledWith(10, false);
    expect(screen.getByTestId("sidebar-chat-sections")).toHaveAttribute(
      "data-project-count",
      "0",
    );
  });

  it("has no resize handle unless the Desktop workflow is enabled", () => {
    mockSidebarState = "expanded";
    render(<MainSidebar chatListData={chatListData} />);
    expect(screen.queryByTestId("sidebar-resizer")).not.toBeInTheDocument();
  });
});

describe("SidebarResizer", () => {
  const { SidebarProvider } = jest.requireActual(
    "@/components/ui/sidebar",
  ) as typeof import("@/components/ui/sidebar");
  const { SidebarResizer, SIDEBAR_WIDTH_STORAGE_KEY } =
    require("../SidebarResizer") as typeof import("../SidebarResizer");

  const renderResizer = () => {
    const view = render(
      // With nothing saved, the provider restores a collapsed sidebar.
      <SidebarProvider open data-testid="wrapper">
        <SidebarResizer />
      </SidebarProvider>,
    );
    return {
      ...view,
      handle: () => screen.getByRole("separator", { name: "Resize sidebar" }),
      width: () =>
        screen.getByTestId("wrapper").style.getPropertyValue("--sidebar-width"),
    };
  };

  beforeEach(() => {
    mockUseRealSidebar = true;
    mockDesktop.enabled = true;
    mockRecordDesktopAction.mockClear();
    window.localStorage.clear();
  });
  afterEach(() => {
    mockUseRealSidebar = false;
    mockDesktop.enabled = false;
  });

  it("restores a persisted width clamped to the allowed range", () => {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, "9999");
    const { width, handle } = renderResizer();
    expect(width()).toBe("480px");
    expect(handle()).toHaveAttribute("aria-valuenow", "480");
  });

  it("resizes from the keyboard, persists, and resets on double-click", () => {
    const { width, handle } = renderResizer();
    expect(width()).toBe("300px");

    fireEvent.keyDown(handle(), { key: "ArrowRight" });
    expect(width()).toBe("316px");
    expect(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBe("316");
    fireEvent.keyDown(handle(), { key: "Home" });
    expect(width()).toBe("240px");
    fireEvent.keyDown(handle(), { key: "ArrowLeft" });
    expect(width()).toBe("240px");
    expect(mockRecordDesktopAction).toHaveBeenCalledTimes(2);

    fireEvent.doubleClick(handle());
    expect(width()).toBe("300px");
    expect(window.localStorage.getItem(SIDEBAR_WIDTH_STORAGE_KEY)).toBeNull();
    expect(mockRecordDesktopAction).toHaveBeenLastCalledWith("sidebar_resize");
  });
});
