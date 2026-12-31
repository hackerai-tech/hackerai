import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { fireEvent, render, screen } from "@testing-library/react";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { NEW_CHAT_OPTIMISTIC_ID } from "../chat-route";
import type { SubscriptionTier } from "@/types";

let mockPathname = "/";
// Jest resolves next/link to the Pages Router link; use the one the app ships.
jest.mock("next/link", () =>
  jest.requireActual("next/dist/client/app-dir/link"),
);
jest.mock("react-server-dom-webpack/client", () => ({}), { virtual: true });
jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
const mockToggleSidebar = jest.fn();
const mockStartNewChat = jest.fn();
const mockCloseSidebar = jest.fn();
const mockSetOptimisticChatId = jest.fn();
let mockSubscription: SubscriptionTier = "free";
let mockIsCheckingProPlan = false;

jest.mock("@/components/ui/sidebar", () => ({
  useSidebar: () => ({ toggleSidebar: mockToggleSidebar }),
}));
jest.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
  TooltipContent: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
}));
jest.mock("@/components/icons/hackerai-svg", () => ({
  HackerAISVG: ({ scale }: { scale?: number }) => (
    <div data-testid="hackerai-svg" data-scale={scale} />
  ),
}));
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    subscription: mockSubscription,
    closeSidebar: mockCloseSidebar,
    setChatSidebarOpen: jest.fn(),
    setOptimisticChatId: mockSetOptimisticChatId,
    isCheckingProPlan: mockIsCheckingProPlan,
  }),
}));
let mockSchedulesVisible = false;
const mockUseFindingReports = jest.fn(() => ({
  data: { visible: mockSchedulesVisible },
}));
jest.mock("@/app/hooks/useFindingReports", () => ({
  useFindingReports: (...args: unknown[]) => mockUseFindingReports(...args),
}));
jest.mock("@/app/hooks/useChats", () => ({
  useChats: jest.fn(),
}));
jest.mock("@/app/hooks/useStartNewChat", () => ({
  useStartNewChat: () => mockStartNewChat,
}));
jest.mock("../MessageSearchDialog", () => ({
  MessageSearchDialog: ({ isOpen }: { isOpen: boolean }) =>
    isOpen ? <div role="dialog">Task search</div> : null,
}));

// Next preloads exactly the links it registers with this observer, and repeats
// that for every visible one after each auth token refresh.
const mockObserve = jest.fn();
globalThis.IntersectionObserver = class {
  observe = mockObserve;
  unobserve = jest.fn();
} as unknown as typeof IntersectionObserver;

const Link = require("next/link").default as typeof import("next/link").default;
const SidebarHeaderContent = require("../SidebarHeader")
  .default as typeof import("../SidebarHeader").default;

describe("SidebarHeaderContent", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSubscription = "free";
    mockIsCheckingProPlan = false;
    mockSchedulesVisible = false;
    mockPathname = "/";
  });

  it("places the active Schedules link after Findings and keeps Search a button", () => {
    mockPathname = "/schedules";
    mockSchedulesVisible = true;
    render(
      <SidebarHeaderContent
        handleCloseSidebar={jest.fn()}
        isCollapsed={false}
      />,
    );

    const findings = screen.getByRole("link", { name: "Open findings" });
    const schedules = screen.getByRole("link", { name: "Schedules" });
    expect(findings).toHaveAttribute("href", "/findings");
    expect(
      findings.compareDocumentPosition(schedules) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(schedules).toHaveAttribute("href", "/schedules");
    expect(schedules).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("button", { name: "Search" })).toBeVisible();
  });

  it("shows the sidebar button instead of the HackerAI icon when collapsed", () => {
    render(
      <SidebarHeaderContent
        handleCloseSidebar={jest.fn()}
        isCollapsed={true}
      />,
    );

    const expandButton = screen.getByRole("button", {
      name: "Open sidebar",
    });

    expect(screen.queryByTestId("hackerai-svg")).not.toBeInTheDocument();
    expect(expandButton.querySelector("svg")).toBeInTheDocument();
    expect(expandButton).toHaveClass("size-9");
    expect(expandButton.querySelector("svg")).toHaveClass("size-[18px]");

    const newTaskButton = screen.getByRole("button", {
      name: "Start new task",
    });
    const searchButton = screen.getByRole("button", { name: "Search" });

    expect(newTaskButton).toHaveClass("size-9");
    expect(newTaskButton.querySelector("svg")).toHaveClass("size-[18px]");
    expect(searchButton).toHaveClass("size-9");
    expect(searchButton.querySelector("svg")).toHaveClass("size-[18px]");

    expect(mockToggleSidebar).not.toHaveBeenCalled();
    fireEvent.click(expandButton);
    expect(mockToggleSidebar).toHaveBeenCalledTimes(1);
  });

  it("shows only the HackerAI mark for free users", () => {
    render(
      <SidebarHeaderContent
        handleCloseSidebar={jest.fn()}
        isCollapsed={false}
      />,
    );

    const homeLink = screen.getByRole("link", { name: "HackerAI home" });

    expect(homeLink).toContainElement(screen.getByTestId("hackerai-svg"));
    expect(screen.queryByText("HackerAI")).not.toBeInTheDocument();
    expect(screen.queryByText("Free")).not.toBeInTheDocument();
  });

  it.each<[SubscriptionTier, string]>([
    ["pro", "Pro"],
    ["pro-plus", "Pro+"],
    ["ultra", "Ultra"],
    ["team", "Team"],
  ])("shows the %s subscription in the header", (subscription, label) => {
    mockSubscription = subscription;

    render(
      <SidebarHeaderContent
        handleCloseSidebar={jest.fn()}
        isCollapsed={false}
      />,
    );

    expect(
      screen.getByRole("link", { name: `HackerAI ${label} home` }),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("hackerai-svg")).not.toBeInTheDocument();
    expect(screen.getByText("HackerAI")).toBeInTheDocument();
    expect(screen.getByText(label)).toBeInTheDocument();
  });

  it("uses icon-only branding and roomier spacing in the mobile overlay", () => {
    mockSubscription = "pro";
    const handleCloseSidebar = jest.fn();

    render(
      <SidebarHeaderContent
        handleCloseSidebar={handleCloseSidebar}
        isCollapsed={false}
        isMobileOverlay={true}
      />,
    );

    const homeLink = screen.getByRole("link", {
      name: "HackerAI Pro home",
    });
    const logo = screen.getByTestId("hackerai-svg");

    expect(homeLink).toContainElement(logo);
    expect(logo).toHaveAttribute("data-scale", "0.11");
    expect(screen.queryByText("HackerAI")).not.toBeInTheDocument();
    expect(screen.queryByText("Pro")).not.toBeInTheDocument();
    expect(screen.getByTestId("sidebar-top-header")).toHaveClass(
      "h-14",
      "ps-3",
      "pe-2.5",
    );
    expect(
      screen.getByRole("button", { name: "Start new task" }).parentElement
        ?.parentElement,
    ).toHaveClass("px-2");

    fireEvent.click(homeLink);
    expect(handleCloseSidebar).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["/findings", [[NEW_CHAT_OPTIMISTIC_ID]]],
    ["/", []],
  ])("opens a new chat from the home link on %s", (pathname, optimisticIds) => {
    mockPathname = pathname;
    render(
      <SidebarHeaderContent
        handleCloseSidebar={jest.fn()}
        isCollapsed={false}
      />,
    );

    const homeLink = screen.getByRole("link", { name: "HackerAI home" });
    expect(homeLink).toHaveAttribute("href", "/");
    fireEvent.click(homeLink);

    expect(mockSetOptimisticChatId.mock.calls).toEqual(optimisticIds);
  });

  it.each([
    ["expanded", false, 3],
    ["collapsed", true, 2],
  ])(
    "does not preload pages from the %s sidebar links",
    (_label, isCollapsed, linkCount) => {
      mockSchedulesVisible = true;
      render(
        <AppRouterContext.Provider value={{} as never}>
          <Link href="/pricing">Preloaded control</Link>
          <SidebarHeaderContent
            handleCloseSidebar={jest.fn()}
            isCollapsed={isCollapsed}
          />
        </AppRouterContext.Provider>,
      );

      const [control, ...sidebarLinks] = screen.getAllByRole("link");
      expect(sidebarLinks).toHaveLength(linkCount);
      expect(mockObserve.mock.calls).toEqual([[control]]);
    },
  );

  it("moves search into the header and closes the sidebar from its icon", () => {
    const handleCloseSidebar = jest.fn();

    render(
      <SidebarHeaderContent
        handleCloseSidebar={handleCloseSidebar}
        isCollapsed={false}
      />,
    );

    expect(screen.queryByText("Search tasks")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(screen.getByRole("dialog", { name: "" })).toHaveTextContent(
      "Task search",
    );

    const closeButton = screen.getByRole("button", { name: "Close sidebar" });

    expect(closeButton).not.toHaveClass("cursor-pointer");
    expect(closeButton).not.toHaveClass("cursor-w-resize");

    fireEvent.click(closeButton);
    expect(handleCloseSidebar).toHaveBeenCalledTimes(1);
  });
});

describe("findings navigation", () => {
  it.each([true, false])(
    "marks the active findings destination (collapsed=%s)",
    (isCollapsed) => {
      mockPathname = "/findings";
      render(
        <SidebarHeaderContent
          handleCloseSidebar={jest.fn()}
          isCollapsed={isCollapsed}
          isMobileOverlay
        />,
      );
      expect(
        screen.getByRole("link", { name: "Open findings" }),
      ).toHaveAttribute("aria-current", "page");
      mockPathname = "/";
    },
  );

  it.each([
    ["expanded overlay", false, true, true],
    ["collapsed overlay", true, true, true],
    ["expanded desktop", false, false, false],
    ["collapsed desktop", true, false, false],
  ])(
    "closes panels on a plain click from the %s sidebar",
    (_label, isCollapsed, isMobileOverlay, closesOverlay) => {
      mockCloseSidebar.mockClear();
      mockSchedulesVisible = true;
      const handleCloseSidebar = jest.fn();
      render(
        <SidebarHeaderContent
          handleCloseSidebar={handleCloseSidebar}
          isCollapsed={isCollapsed}
          isMobileOverlay={isMobileOverlay}
        />,
      );

      fireEvent.click(screen.getByRole("link", { name: "Open findings" }));
      fireEvent.click(screen.getByRole("link", { name: "Schedules" }));

      expect(mockCloseSidebar).toHaveBeenCalledTimes(2);
      expect(mockCloseSidebar).toHaveBeenCalledWith({ preserveForChat: true });
      expect(handleCloseSidebar).toHaveBeenCalledTimes(closesOverlay ? 2 : 0);
      mockSchedulesVisible = false;
    },
  );

  it("leaves panels open for modified or non-primary clicks", () => {
    mockCloseSidebar.mockClear();
    mockSchedulesVisible = true;
    const handleCloseSidebar = jest.fn();
    render(
      <SidebarHeaderContent
        handleCloseSidebar={handleCloseSidebar}
        isCollapsed={false}
        isMobileOverlay
      />,
    );
    const findings = screen.getByRole("link", { name: "Open findings" });
    const schedules = screen.getByRole("link", { name: "Schedules" });

    fireEvent.click(findings, { metaKey: true });
    fireEvent.click(findings, { ctrlKey: true });
    fireEvent.click(schedules, { shiftKey: true });
    fireEvent.click(schedules, { altKey: true });
    fireEvent.click(schedules, { button: 1 });

    expect(mockCloseSidebar).not.toHaveBeenCalled();
    expect(handleCloseSidebar).not.toHaveBeenCalled();
    mockSchedulesVisible = false;
  });

  it("shows Schedules for paid users without fetching /api/schedules and disables focus revalidation for free users", () => {
    mockSubscription = "pro";
    mockSchedulesVisible = false;
    const { rerender } = render(
      <SidebarHeaderContent
        handleCloseSidebar={jest.fn()}
        isCollapsed={false}
      />,
    );

    expect(screen.getByRole("link", { name: "Schedules" })).toBeVisible();
    expect(mockUseFindingReports).toHaveBeenLastCalledWith({
      enabled: false,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      revalidateIfStale: false,
    });

    mockSubscription = "free";
    rerender(
      <SidebarHeaderContent
        handleCloseSidebar={jest.fn()}
        isCollapsed={false}
      />,
    );
    expect(
      screen.queryByRole("link", { name: "Schedules" }),
    ).not.toBeInTheDocument();
    expect(mockUseFindingReports).toHaveBeenLastCalledWith({
      enabled: true,
      revalidateOnFocus: false,
      revalidateOnReconnect: false,
      revalidateIfStale: false,
    });
  });
});
