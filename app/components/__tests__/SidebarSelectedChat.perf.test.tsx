import "@testing-library/jest-dom";
import React from "react";
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

let mockPathname = "/c/chat-0";
let mockOptimisticChatId: string | null = null;
const mockSetOptimisticChatId = jest.fn((next: string | null) => {
  mockOptimisticChatId = next;
});
const mockRenderCounts = new Map<string, number>();
let mockProjectListHookCalls = 0;

jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
  useRouter: () => ({ push: jest.fn(), prefetch: jest.fn() }),
}));
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalStateActions: () => ({
    closeSidebar: jest.fn(),
    setChatSidebarOpen: jest.fn(),
    initializeNewChat: jest.fn(),
    initializeChat: jest.fn(),
    getChatNavigationRevision: () => 0,
    setOptimisticChatId: mockSetOptimisticChatId,
  }),
  useOptimisticChatId: () => mockOptimisticChatId,
}));
jest.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));
jest.mock("@/app/contexts/DesktopWorkflow", () => ({
  useDesktopWorkflow: () => ({
    enabled: false,
    taskWindows: false,
    dockBadge: false,
  }),
  recordDesktopAction: jest.fn(),
  openTaskWindow: jest.fn(),
}));
jest.mock("convex/react", () => ({
  useConvex: () => ({ query: jest.fn() }),
  useMutation: () => jest.fn(),
}));
jest.mock("@/app/hooks/useChats", () => ({
  usePinChat: () => jest.fn(),
  useUnpinChat: () => jest.fn(),
}));
jest.mock("@/app/hooks/useProjects", () => ({
  useMoveChatToProject: () => jest.fn(),
}));
jest.mock("@/app/hooks/useDeletionConfirmation", () => ({
  useDeletionConfirmation: () => jest.fn(),
}));
jest.mock("@/app/hooks/useSidebarTaskUnreadCompletion", () => ({
  useSidebarTaskUnreadCompletion: (args: { taskId: string }) => {
    mockRenderCounts.set(
      args.taskId,
      (mockRenderCounts.get(args.taskId) ?? 0) + 1,
    );
    return false;
  },
}));
jest.mock("@/app/contexts/SidebarProjectList", () => {
  const ReactMod = require("react");
  const Ctx = ReactMod.createContext({ projects: [] });
  return {
    SidebarProjectListProvider: ({
      projects,
      children,
    }: {
      projects: unknown[];
      children: React.ReactNode;
    }) =>
      ReactMod.createElement(Ctx.Provider, { value: { projects } }, children),
    useSidebarProjectList: () => {
      mockProjectListHookCalls++;
      return ReactMod.useContext(Ctx);
    },
  };
});

const { SidebarSelectedChatProvider } =
  require("../SidebarSelectedChatContext") as typeof import("../SidebarSelectedChatContext");
const { SidebarProjectListProvider } =
  require("@/app/contexts/SidebarProjectList") as {
    SidebarProjectListProvider: React.FC<{
      projects: unknown[];
      children: React.ReactNode;
    }>;
  };
const SidebarHistory = require("../SidebarHistory")
  .default as typeof import("../SidebarHistory").default;

describe("SidebarSelectedChatProvider and ChatItem render isolation", () => {
  beforeEach(() => {
    mockPathname = "/c/chat-0";
    mockOptimisticChatId = null;
    mockSetOptimisticChatId.mockClear();
    mockRenderCounts.clear();
    mockProjectListHookCalls = 0;
  });

  it("re-renders only the 2 affected ChatItem rows on active chat switch and 0 rows on route commit or project updates", () => {
    const chats = Array.from({ length: 40 }, (_, i) => ({
      _id: `doc-${i}`,
      id: `chat-${i}`,
      title: `Task ${i}`,
    }));

    const Harness = ({ projects }: { projects: unknown[] }) => (
      <SidebarSelectedChatProvider>
        <SidebarProjectListProvider projects={projects}>
          <SidebarHistory chats={chats} paginationStatus="Exhausted" />
        </SidebarProjectListProvider>
      </SidebarSelectedChatProvider>
    );

    const { rerender } = render(<Harness projects={[]} />);
    expect(screen.getByTestId("chat-item-chat-0")).toHaveClass(
      "bg-sidebar-accent",
    );
    // Closed menus must not subscribe to SidebarProjectList at all.
    expect(mockProjectListHookCalls).toBe(0);

    // 1. Switch active chat via optimistic click -> only chat-0 and chat-1 re-render.
    mockRenderCounts.clear();
    mockOptimisticChatId = "chat-1";
    act(() => {
      rerender(<Harness projects={[]} />);
    });
    expect([...mockRenderCounts.keys()].sort()).toEqual(["chat-0", "chat-1"]);
    expect(screen.getByTestId("chat-item-chat-1")).toHaveClass(
      "bg-sidebar-accent",
    );
    expect(screen.getByTestId("chat-item-chat-0")).not.toHaveClass(
      "bg-sidebar-accent",
    );

    // 2. Route commit + optimistic clear -> selectedChatId stays "chat-1" -> 0 row re-renders.
    mockRenderCounts.clear();
    mockPathname = "/c/chat-1";
    mockOptimisticChatId = null;
    act(() => {
      rerender(<Harness projects={[]} />);
    });
    expect(mockRenderCounts.size).toBe(0);

    // 3. Updating project list with all menus closed -> 0 row re-renders.
    mockRenderCounts.clear();
    act(() => {
      rerender(
        <Harness projects={[{ _id: "project-1", name: "New Project" }]} />,
      );
    });
    expect(mockRenderCounts.size).toBe(0);
    expect(mockProjectListHookCalls).toBe(0);
  });
});
