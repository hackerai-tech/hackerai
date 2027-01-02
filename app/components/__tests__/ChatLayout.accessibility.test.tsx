import "@testing-library/jest-dom";
import type { ReactNode } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

let mockIsMobile = true;
let mockCompactTaskSidebar = false;
let mockChatSidebarOpen = true;
let mockComputerSidebarOpen = false;
let mockPathname = "/c/task-1";
let mockHistoryError = false;
const mockSetChatSidebarOpen = jest.fn();
const mockDynamicProps: Array<Record<string, unknown>> = [];

jest.mock("next/dynamic", () => ({
  __esModule: true,
  default: () => (props: Record<string, unknown>) => {
    mockDynamicProps.push(props);
    return null;
  },
}));
jest.mock("../KeyboardShortcuts", () => ({ KeyboardShortcuts: () => null }));
jest.mock("../RenewalSwitchDialog", () => ({
  RenewalSwitchDialog: () => null,
}));
jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
}));
jest.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mockIsMobile,
}));
jest.mock("@/hooks/use-workspace-layout", () => ({
  useCompactTaskSidebar: () => mockCompactTaskSidebar,
}));
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    chatSidebarOpen: mockChatSidebarOpen,
    setChatSidebarOpen: mockSetChatSidebarOpen,
    sidebarOpen: mockComputerSidebarOpen,
  }),
}));
jest.mock("@/app/hooks/useChats", () => ({
  useActiveTasks: () => undefined,
  useChats: () => {
    if (mockHistoryError) throw new Error("History unavailable");
    return {
      results: [],
      status: "Exhausted",
      loadMore: jest.fn(),
    };
  },
}));
jest.mock("@/app/hooks/useProjects", () => ({
  useProjects: () => ({
    results: [],
    status: "Exhausted",
    loadMore: jest.fn(),
  }),
}));
jest.mock("@/components/ui/sidebar", () => ({
  SidebarProvider: ({
    children,
    onOpenChange,
    open,
    persistOpenState,
  }: {
    children: ReactNode;
    onOpenChange?: (open: boolean) => void;
    open?: boolean;
    persistOpenState?: boolean;
  }) => (
    <div
      data-testid="sidebar-provider"
      data-open={open ? "true" : "false"}
      data-persist={persistOpenState ? "true" : "false"}
    >
      <button type="button" onClick={() => onOpenChange?.(true)}>
        Open task sidebar
      </button>
      {children}
    </div>
  ),
}));
jest.mock("../Sidebar", () => ({
  __esModule: true,
  default: ({
    isMobileOverlay,
    onClose,
    projectListData,
  }: {
    isMobileOverlay?: boolean;
    onClose?: () => void;
    projectListData?: { results?: unknown[] };
  }) => (
    <div
      data-testid="main-sidebar"
      data-project-count={projectListData?.results?.length}
      data-overlay={isMobileOverlay ? "true" : "false"}
    >
      Task navigation
      {onClose ? (
        <button type="button" onClick={onClose}>
          Close task sidebar
        </button>
      ) : null}
    </div>
  ),
}));
jest.mock("@/lib/utils/settings-dialog", () => ({
  onOpenSettingsDialog: () => () => undefined,
}));

const { ChatLayout } =
  require("../ChatLayout") as typeof import("../ChatLayout");

describe("ChatLayout responsive accessibility", () => {
  beforeEach(() => {
    mockHistoryError = false;
    mockIsMobile = true;
    mockCompactTaskSidebar = false;
    mockChatSidebarOpen = true;
    mockComputerSidebarOpen = false;
    mockPathname = "/c/task-1";
    mockSetChatSidebarOpen.mockReset();
  });

  it("catches history subscription failures and can retry after recovery", () => {
    mockHistoryError = true;
    const log = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      render(
        <ChatLayout>
          <div>Task content</div>
        </ChatLayout>,
      );
      expect(screen.getByText("Something went wrong")).toBeInTheDocument();
      expect(screen.queryByText("Task content")).not.toBeInTheDocument();
      mockHistoryError = false;
      fireEvent.click(screen.getByRole("button", { name: "Try Again" }));
      expect(screen.getByText("Task content")).toBeInTheDocument();
    } finally {
      log.mockRestore();
    }
  });

  it("opens Account settings from a billing email link until they are closed", async () => {
    window.history.replaceState(null, "", "/?utm_source=hackerai#billing");
    mockDynamicProps.length = 0;
    await act(async () => {
      render(
        <ChatLayout>
          <main>Task content</main>
        </ChatLayout>,
      );
    });
    const settings = mockDynamicProps.find(
      (props) => props.open === true && props.initialTab === "Account",
    ) as { onOpenChange: (open: boolean) => void } | undefined;
    expect(settings).toBeDefined();
    act(() => settings!.onOpenChange(false));
    expect(window.location.hash).toBe("");
    expect(window.location.search).toBe("?utm_source=hackerai");
  });

  it("gives the mobile task sidebar dialog an accessible name", () => {
    render(
      <ChatLayout>
        <main>Task content</main>
      </ChatLayout>,
    );

    expect(
      screen.getByRole("dialog", { name: "Task sidebar" }),
    ).toHaveAttribute("aria-modal", "true");
  });

  it("passes the persistent empty project result into the mobile sidebar", () => {
    render(
      <ChatLayout>
        <main>Task content</main>
      </ChatLayout>,
    );

    expect(screen.getByTestId("main-sidebar")).toHaveAttribute(
      "data-project-count",
      "0",
    );
  });

  it("leaves a portaled dialog alone, then closes navigation from body focus", () => {
    render(
      <ChatLayout>
        <main>Task content</main>
      </ChatLayout>,
    );
    const settings = document.createElement("div");
    settings.setAttribute("role", "dialog");
    document.body.append(settings);
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(mockSetChatSidebarOpen).not.toHaveBeenCalled();
    settings.remove();
    document.body.focus();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(mockSetChatSidebarOpen).toHaveBeenCalledWith(false);
  });

  it("uses a rail and opens the task sidebar as an overlay in a compact workspace", () => {
    mockIsMobile = false;
    mockCompactTaskSidebar = true;
    mockComputerSidebarOpen = true;

    render(
      <ChatLayout>
        <main>Task content</main>
      </ChatLayout>,
    );

    expect(screen.getByTestId("sidebar")).toHaveAttribute(
      "data-layout",
      "compact-rail",
    );
    expect(screen.getByTestId("sidebar-provider")).toHaveAttribute(
      "data-open",
      "false",
    );
    expect(screen.getByTestId("sidebar-provider")).toHaveAttribute(
      "data-persist",
      "false",
    );
    expect(screen.queryByRole("dialog", { name: "Task sidebar" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Open task sidebar" }));

    expect(
      screen.getByRole("dialog", { name: "Task sidebar" }),
    ).toBeInTheDocument();
    expect(screen.getAllByTestId("main-sidebar").at(-1)).toHaveAttribute(
      "data-overlay",
      "true",
    );

    fireEvent.keyDown(document, { key: "Escape", isComposing: true });
    fireEvent.keyDown(document, { key: "Escape", keyCode: 229 });
    expect(screen.getByRole("dialog", { name: "Task sidebar" })).toBeVisible();

    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Task sidebar" })).toBeNull();
  });

  it("keeps the preferred expanded sidebar in a wide workspace", () => {
    mockIsMobile = false;
    mockCompactTaskSidebar = false;
    mockComputerSidebarOpen = true;

    render(
      <ChatLayout>
        <main>Task content</main>
      </ChatLayout>,
    );

    expect(screen.getByTestId("sidebar")).toHaveAttribute(
      "data-layout",
      "standard",
    );
    expect(screen.getByTestId("sidebar-provider")).toHaveAttribute(
      "data-open",
      "true",
    );
  });

  it("enables autoResume on existing chat routes and disables it on the home route", () => {
    mockIsMobile = false;
    mockDynamicProps.length = 0;
    mockPathname = "/c/task-1";

    const view = render(
      <ChatLayout persistChatRoute>
        <main>Task content</main>
      </ChatLayout>,
    );
    expect(mockDynamicProps.some((props) => props.autoResume === true)).toBe(
      true,
    );

    mockDynamicProps.length = 0;
    mockPathname = "/";
    view.rerender(
      <ChatLayout persistChatRoute>
        <main>Home content</main>
      </ChatLayout>,
    );
    expect(mockDynamicProps.some((props) => props.autoResume === false)).toBe(
      true,
    );
  });
});
