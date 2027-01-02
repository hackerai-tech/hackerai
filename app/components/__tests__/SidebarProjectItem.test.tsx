import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Doc } from "@/convex/_generated/dataModel";
import { markSidebarTaskVisited } from "@/lib/utils/client-storage";
import {
  type SidebarChatDragData,
  type SidebarChatDropData,
} from "../sidebar-chat-drag";

const mockProjectThreads = jest.fn(() => (
  <div data-testid="project-threads">
    <button type="button" data-testid="nested-project-task">
      Existing task
    </button>
  </div>
));
const mockPinProject = jest.fn<any>().mockResolvedValue(null);
const mockUnpinProject = jest.fn<any>().mockResolvedValue(null);
let mockProjectDropData: SidebarChatDropData;
let mockProjectIsOver = false;

const mockDesktop = { enabled: false, taskWindows: false, dockBadge: false };
const mockRecordDesktopAction = jest.fn();
jest.mock("@/app/contexts/DesktopWorkflow", () => ({
  useDesktopWorkflow: () => mockDesktop,
  recordDesktopAction: (...args: unknown[]) => mockRecordDesktopAction(...args),
  openTaskWindow: jest.fn(),
}));

const mockCloseSidebar = jest.fn();
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({ closeSidebar: mockCloseSidebar }),
}));

jest.mock("@dnd-kit/core", () => ({
  useDroppable: ({ data }: { data: SidebarChatDropData }) => {
    mockProjectDropData = data;
    return {
      isOver: mockProjectIsOver,
      setNodeRef: jest.fn(),
    };
  },
}));

jest.mock("@/app/hooks/useProjects", () => ({
  usePinProject: () => mockPinProject,
  useUnpinProject: () => mockUnpinProject,
}));

jest.mock("../SidebarProjectThreads", () => ({
  SidebarProjectThreads: () => mockProjectThreads(),
}));
jest.mock("../ProjectEditDialog", () => ({
  ProjectEditDialog: ({ open }: { open: boolean }) => (
    <div data-testid="project-edit-dialog" data-open={String(open)} />
  ),
}));
jest.mock("../ProjectDeleteDialog", () => ({
  ProjectDeleteDialog: ({ open }: { open: boolean }) => (
    <div data-testid="project-delete-dialog" data-open={String(open)} />
  ),
}));

const { SidebarProjectItem } =
  require("../SidebarProjectItem") as typeof import("../SidebarProjectItem");

const project = {
  _id: "project-1",
  _creationTime: 1,
  user_id: "user-1",
  name: "Acme",
  created_at: 1,
  updated_at: 1,
} as unknown as Doc<"projects">;

describe("SidebarProjectItem", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockProjectIsOver = false;
    mockDesktop.enabled = false;
  });

  it("lets the project name determine its own direction within the row", () => {
    const name = "مراجعة المشروع 2026";
    render(
      <SidebarProjectItem
        project={{ ...project, name }}
        open={false}
        onOpenChange={jest.fn()}
        onNewThread={jest.fn()}
        onDropChat={jest.fn<() => Promise<void>>()}
      />,
    );

    expect(screen.getByText(name)).toHaveAttribute("dir", "auto");
  });

  it("shows a dot while closed until the finished task inside is opened", () => {
    window.localStorage.clear();
    markSidebarTaskVisited("read", 300);
    markSidebarTaskVisited("finished", 100);
    const props = {
      project,
      recentTasks: [
        { id: "read", last_run_finished_at: 200 },
        { id: "finished", last_run_finished_at: 200 },
      ],
      onOpenChange: jest.fn(),
      onNewThread: jest.fn(),
      onDropChat: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    };
    const { rerender } = render(<SidebarProjectItem {...props} open={false} />);
    expect(screen.getByTestId("project-unread-indicator")).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: "Expand project Acme, with unread result",
      }),
    ).toBeInTheDocument();

    // Once open, the task row carries the dot.
    rerender(<SidebarProjectItem {...props} open />);
    expect(
      screen.queryByTestId("project-unread-indicator"),
    ).not.toBeInTheDocument();

    rerender(<SidebarProjectItem {...props} open={false} />);
    act(() => markSidebarTaskVisited("finished", 300));
    expect(
      screen.queryByTestId("project-unread-indicator"),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Expand project Acme" }),
    ).toBeInTheDocument();
  });

  it("unmounts the thread list when collapsed so pagination resets", () => {
    const props = {
      project,
      onOpenChange: jest.fn(),
      onNewThread: jest.fn(),
      onDropChat: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    };
    const { rerender } = render(<SidebarProjectItem {...props} open />);

    expect(screen.getByTestId("project-folder-open")).toBeInTheDocument();
    expect(screen.getByTestId("project-chevron")).toHaveClass("rotate-90");
    expect(
      screen.queryByTestId("project-folder-closed"),
    ).not.toBeInTheDocument();
    expect(screen.getByTestId("project-threads")).toBeInTheDocument();
    expect(mockProjectThreads).toHaveBeenCalledTimes(1);

    rerender(<SidebarProjectItem {...props} open={false} />);
    expect(screen.getByTestId("project-folder-closed")).toBeInTheDocument();
    expect(screen.getByTestId("project-chevron")).not.toHaveClass("rotate-90");
    expect(screen.queryByTestId("project-folder-open")).not.toBeInTheDocument();
    expect(screen.queryByTestId("project-threads")).not.toBeInTheDocument();

    rerender(<SidebarProjectItem {...props} open />);
    expect(screen.getByTestId("project-threads")).toBeInTheDocument();
    expect(mockProjectThreads).toHaveBeenCalledTimes(2);
  });

  it("accepts a sidebar task from the project sensor target", () => {
    const onDropChat = jest
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined);
    const dragData: SidebarChatDragData = {
      type: "sidebar-chat",
      chatId: "chat-1",
      isPinned: false,
      projectId: "project-previous",
      title: "Target notes",
    };

    const { rerender } = render(
      <SidebarProjectItem
        project={project}
        open={false}
        onOpenChange={jest.fn()}
        onNewThread={jest.fn()}
        onDropChat={onDropChat}
      />,
    );

    const dropTarget = screen.getByTestId("project-project-1-drop-target");
    expect(dropTarget).not.toHaveClass("ring-1");

    mockProjectIsOver = true;
    rerender(
      <SidebarProjectItem
        project={project}
        open={false}
        onOpenChange={jest.fn()}
        onNewThread={jest.fn()}
        onDropChat={onDropChat}
      />,
    );
    expect(dropTarget).toHaveClass("ring-1");

    act(() => {
      void mockProjectDropData.onDrop(dragData);
    });
    expect(onDropChat).toHaveBeenCalledWith("chat-1", "project-previous");
  });

  it("covers existing tasks inside an open project drop target", () => {
    const onDropChat = jest
      .fn<() => Promise<void>>()
      .mockResolvedValue(undefined);
    const dragData: SidebarChatDragData = {
      type: "sidebar-chat",
      chatId: "chat-1",
      isPinned: false,
      projectId: "project-previous",
      title: "Target notes",
    };

    render(
      <div>
        <SidebarProjectItem
          project={project}
          open
          onOpenChange={jest.fn()}
          onNewThread={jest.fn()}
          onDropChat={onDropChat}
        />
      </div>,
    );

    const projectDropTarget = screen.getByTestId(
      "project-project-1-drop-target",
    );
    const nestedTask = screen.getByTestId("nested-project-task");
    expect(projectDropTarget).toContainElement(nestedTask);

    act(() => {
      void mockProjectDropData.onDrop(dragData);
    });
    expect(onDropChat).toHaveBeenCalledWith("chat-1", "project-previous");
  });

  it("shows the linked Desktop folder in the project menu", async () => {
    const user = userEvent.setup();
    const linkedProject = {
      ...project,
      folder_path: "/Users/hackerai/targets/acme",
    } as Doc<"projects">;

    render(
      <SidebarProjectItem
        project={linkedProject}
        open={false}
        onOpenChange={jest.fn()}
        onNewThread={jest.fn()}
        onDropChat={jest.fn<() => Promise<void>>().mockResolvedValue(undefined)}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Project options for Acme" }),
    );
    expect(
      await screen.findByText("/Users/hackerai/targets/acme"),
    ).toBeInTheDocument();
  });

  it("offers pin, edit, and delete actions from the project menu", async () => {
    const user = userEvent.setup();
    render(
      <SidebarProjectItem
        project={project}
        open={false}
        onOpenChange={jest.fn()}
        onNewThread={jest.fn()}
        onDropChat={jest.fn<() => Promise<void>>().mockResolvedValue(undefined)}
      />,
    );

    await user.click(
      screen.getByRole("button", { name: "Project options for Acme" }),
    );
    await user.click(await screen.findByRole("menuitem", { name: "Pin" }));
    await waitFor(() => {
      expect(mockPinProject).toHaveBeenCalledWith({ projectId: "project-1" });
    });

    await user.click(
      screen.getByRole("button", { name: "Project options for Acme" }),
    );
    await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
    expect(screen.getByTestId("project-edit-dialog")).toHaveAttribute(
      "data-open",
      "true",
    );

    await user.click(
      screen.getByRole("button", { name: "Project options for Acme" }),
    );
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    expect(screen.getByTestId("project-delete-dialog")).toHaveAttribute(
      "data-open",
      "true",
    );
  });

  it("opens the same project actions at the pointer on Desktop", async () => {
    const user = userEvent.setup();
    const props = {
      project,
      open: true,
      onOpenChange: jest.fn(),
      onNewThread: jest.fn(),
      onDropChat: jest.fn<() => Promise<void>>().mockResolvedValue(undefined),
    };
    const { rerender } = render(<SidebarProjectItem {...props} />);

    // Flag off: the native menu stays.
    expect(
      fireEvent.contextMenu(screen.getByText("Acme"), {
        clientX: 30,
        clientY: 40,
      }),
    ).toBe(true);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    mockDesktop.enabled = true;
    rerender(<SidebarProjectItem {...props} />);
    // Right-clicking a task inside the project leaves the project menu closed.
    fireEvent.contextMenu(screen.getByTestId("nested-project-task"), {
      clientX: 30,
      clientY: 80,
    });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    expect(
      fireEvent.contextMenu(screen.getByText("Acme"), {
        clientX: 30,
        clientY: 40,
      }),
    ).toBe(false);
    const menu = await screen.findByRole("menu");
    for (const name of ["Pin", "Edit", "Delete"]) {
      expect(within(menu).getByRole("menuitem", { name })).toBeInTheDocument();
    }
    expect(mockRecordDesktopAction).toHaveBeenCalledWith("project_menu");
    expect(props.onOpenChange).not.toHaveBeenCalled();

    await user.click(within(menu).getByRole("menuitem", { name: "Edit" }));
    expect(screen.getByTestId("project-edit-dialog")).toHaveAttribute(
      "data-open",
      "true",
    );
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument(),
    );
  });

  it("hides the passive pin icon while allowing unpinning", async () => {
    const user = userEvent.setup();
    const pinnedProject = { ...project, pinned_at: 10 } as Doc<"projects">;
    render(
      <SidebarProjectItem
        project={pinnedProject}
        open={false}
        onOpenChange={jest.fn()}
        onNewThread={jest.fn()}
        onDropChat={jest.fn<() => Promise<void>>().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.queryByTestId("project-pin-icon")).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Project options for Acme" }),
    );
    await user.click(await screen.findByRole("menuitem", { name: "Unpin" }));
    await waitFor(() => {
      expect(mockUnpinProject).toHaveBeenCalledWith({
        projectId: "project-1",
      });
    });
  });
});
