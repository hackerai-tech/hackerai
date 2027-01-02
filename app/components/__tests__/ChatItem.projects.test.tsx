import "@testing-library/jest-dom";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import {
  DndContext,
  KeyboardSensor,
  MouseSensor,
  useSensor,
  useSensors,
} from "@dnd-kit/core";
import type { ReactNode } from "react";
import {
  clearAllDrafts,
  clearSidebarTaskLastVisitedAt,
  getDraftContentById,
  markSidebarTaskVisited,
  readSidebarTaskLastVisitedAt,
  upsertDraft,
} from "@/lib/utils/client-storage";
import { getQuestionAnswerKey } from "@/lib/utils/question-answer-storage";

const mockMoveChatToProject = jest.fn<any>();
const mockRenameChat = jest.fn<any>();
const mockRouterPush = jest.fn();
const mockToastSuccess = jest.fn();
const mockToastInfo = jest.fn();
let mockProjects: any[] | undefined;
let mockPathname = "/";
// Mirrors the provider contract: chat navigation entry points advance the
// revision synchronously, before the destination route commits.
let mockChatNavigationRevision = 0;
const mockInitializeChat = jest.fn(() => {
  mockChatNavigationRevision += 1;
});
const mockInitializeNewChat = jest.fn(() => {
  mockChatNavigationRevision += 1;
});

const mockDesktop = { enabled: false, taskWindows: false, dockBadge: false };
const mockRecordDesktopAction = jest.fn();
const mockOpenTaskWindow = jest.fn();
jest.mock("@/app/contexts/DesktopWorkflow", () => ({
  useDesktopWorkflow: () => mockDesktop,
  recordDesktopAction: (...args: unknown[]) => mockRecordDesktopAction(...args),
  openTaskWindow: (...args: unknown[]) => mockOpenTaskWindow(...args),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockRouterPush }),
  usePathname: () => mockPathname,
}));
const mockGlobalStateActions = () => ({
  closeSidebar: jest.fn(),
  setChatSidebarOpen: jest.fn(),
  initializeNewChat: mockInitializeNewChat,
  initializeChat: mockInitializeChat,
  getChatNavigationRevision: () => mockChatNavigationRevision,
  setOptimisticChatId: jest.fn(),
});
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    ...mockGlobalStateActions(),
    optimisticChatId: null,
  }),
  useGlobalStateActions: mockGlobalStateActions,
  useOptimisticChatId: () => null,
}));
const mockUseIsMobile = jest.fn(() => false);
jest.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => mockUseIsMobile(),
}));
jest.mock("convex/react", () => ({
  useConvex: () => ({ query: jest.fn().mockResolvedValue("complete") }),
  useMutation: () => mockRenameChat,
}));
let mockActiveTasks: unknown[] = [];
jest.mock("@/app/hooks/useChats", () => ({
  useActiveTasks: () => mockActiveTasks,
  usePinChat: () => jest.fn(),
  useUnpinChat: () => jest.fn(),
}));
jest.mock("@/app/hooks/useProjects", () => ({
  useMoveChatToProject: () => mockMoveChatToProject,
}));
jest.mock("@/app/contexts/SidebarProjectList", () => ({
  useSidebarProjectList: () => ({ projects: mockProjects }),
}));
jest.mock("sonner", () => ({
  toast: {
    loading: jest.fn(),
    dismiss: jest.fn(),
    success: mockToastSuccess,
    info: mockToastInfo,
    error: jest.fn(),
  },
}));
jest.mock("../ShareDialog", () => ({
  ShareDialog: () => null,
}));
jest.mock("../ProjectCreateDialog", () => ({
  ProjectCreateDialog: ({
    open,
    onCreated,
  }: {
    open: boolean;
    onCreated: (projectId: string, projectName: string) => void;
  }) =>
    open ? (
      <button
        type="button"
        onClick={() => onCreated("project-new", "New target")}
      >
        Complete project creation
      </button>
    ) : null,
}));
jest.mock("../MoveChatToProjectDialog", () => ({
  MoveChatToProjectDialog: ({
    currentProjectId,
  }: {
    currentProjectId?: string;
  }) => (
    <div
      data-testid="move-chat-to-project-dialog"
      data-project-id={currentProjectId}
    />
  ),
}));

const ChatItem = require("../ChatItem")
  .default as typeof import("../ChatItem").default;
const { HoldActiveTasksProvider, useHeldActiveTasks } =
  require("../SidebarActiveTasksHold") as typeof import("../SidebarActiveTasksHold");

function KeyboardDragHarness({ children }: { children: ReactNode }) {
  const sensors = useSensors(useSensor(KeyboardSensor));
  return <DndContext sensors={sensors}>{children}</DndContext>;
}

describe("ChatItem project actions", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUseIsMobile.mockReturnValue(false);
    mockMoveChatToProject.mockResolvedValue(true);
    mockRenameChat.mockResolvedValue(null);
    mockProjects = undefined;
    mockPathname = "/";
    clearSidebarTaskLastVisitedAt();
  });

  it("reveals an accessible move action when the row receives keyboard focus", async () => {
    const user = userEvent.setup();
    render(
      <ChatItem
        id="chat-1"
        title="Target notes"
        projectId={"project-1" as any}
      />,
    );

    act(() => screen.getByRole("button", { name: /Open task:/ }).focus());
    const optionsButton = screen.getByRole("button", {
      name: "Open task options",
    });
    expect(optionsButton).toHaveClass("size-8");
    expect(optionsButton.querySelector("svg")).toHaveClass("size-[18px]");
    await user.click(optionsButton);

    await user.click(
      await screen.findByRole("menuitem", { name: "Move to project…" }),
    );

    await waitFor(() => {
      expect(screen.getByTestId("move-chat-to-project-dialog")).toHaveAttribute(
        "data-project-id",
        "project-1",
      );
    });
  });

  it("shows existing projects in a submenu instead of the move dialog", async () => {
    const user = userEvent.setup();
    mockProjects = [
      {
        _id: "project-1",
        _creationTime: 1,
        user_id: "user-1",
        name: "Acme target",
        created_at: 1,
        updated_at: 1,
      },
    ];
    render(<ChatItem id="chat-1" title="Target notes" />);

    act(() => screen.getByRole("button", { name: /Open task:/ }).focus());
    await user.click(screen.getByRole("button", { name: "Open task options" }));

    const moveTrigger = await screen.findByRole("menuitem", {
      name: "Move to project",
    });
    const taskOptionsMenu = moveTrigger.closest('[role="menu"]');
    expect(taskOptionsMenu).toHaveClass(
      "z-[60]",
      "min-w-52",
      "rounded-xl",
      "border-border/80",
      "p-1.5",
    );
    expect(
      taskOptionsMenu?.querySelectorAll('[role="separator"]'),
    ).toHaveLength(2);
    for (const itemName of ["Share", "Rename", "Pin", "Move to project"]) {
      expect(screen.getByRole("menuitem", { name: itemName })).toHaveClass(
        "h-9",
        "gap-2.5",
        "rounded-md",
        "px-2.5",
        "text-foreground",
      );
    }
    const deleteItem = screen.getByRole("menuitem", { name: "Delete" });
    expect(deleteItem).toHaveAttribute("data-variant", "destructive");
    expect(deleteItem).toHaveClass("h-9", "px-2.5", "text-destructive");

    act(() => moveTrigger.focus());
    fireEvent.keyDown(moveTrigger, { key: "ArrowRight" });

    const destinationItem = await screen.findByRole("menuitem", {
      name: "Acme target",
    });
    expect(within(destinationItem).getByText("Acme target")).toHaveAttribute(
      "dir",
      "auto",
    );
    expect(destinationItem.closest('[role="menu"]')).toHaveClass("z-[60]");
    expect(destinationItem).toHaveClass(
      "h-9",
      "gap-2.5",
      "rounded-md",
      "px-2.5",
      "text-foreground",
    );
    await user.click(destinationItem);

    await waitFor(() => {
      expect(mockMoveChatToProject).toHaveBeenCalledWith({
        chatId: "chat-1",
        projectId: "project-1",
      });
    });
    expect(
      screen.queryByTestId("move-chat-to-project-dialog"),
    ).not.toBeInTheDocument();
    expect(mockToastSuccess).toHaveBeenCalledWith("Moved to Acme target", {
      action: expect.objectContaining({ label: "Undo" }),
    });
  });

  it("creates a project from the submenu and moves the task into it", async () => {
    const user = userEvent.setup();
    mockProjects = [
      {
        _id: "project-1",
        _creationTime: 1,
        user_id: "user-1",
        name: "Acme target",
        created_at: 1,
        updated_at: 1,
      },
    ];
    render(<ChatItem id="chat-1" title="Target notes" />);

    act(() => screen.getByRole("button", { name: /Open task:/ }).focus());
    await user.click(screen.getByRole("button", { name: "Open task options" }));
    const moveTrigger = await screen.findByRole("menuitem", {
      name: "Move to project",
    });
    act(() => moveTrigger.focus());
    fireEvent.keyDown(moveTrigger, { key: "ArrowRight" });
    await user.click(
      await screen.findByRole("menuitem", { name: "New project" }),
    );
    await user.click(
      await screen.findByRole("button", {
        name: "Complete project creation",
      }),
    );

    await waitFor(() => {
      expect(mockMoveChatToProject).toHaveBeenCalledWith({
        chatId: "chat-1",
        projectId: "project-new",
      });
    });
    expect(mockToastSuccess).toHaveBeenCalledWith("Moved to New target", {
      action: expect.objectContaining({ label: "Undo" }),
    });
  });

  it("disables project creation while a move is in progress", async () => {
    const user = userEvent.setup();
    let finishMove: ((moved: boolean) => void) | undefined;
    mockMoveChatToProject.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          finishMove = resolve;
        }),
    );
    mockProjects = [
      {
        _id: "project-1",
        _creationTime: 1,
        user_id: "user-1",
        name: "Acme target",
        created_at: 1,
        updated_at: 1,
      },
    ];
    render(<ChatItem id="chat-1" title="Target notes" />);

    act(() => screen.getByRole("button", { name: /Open task:/ }).focus());
    await user.click(screen.getByRole("button", { name: "Open task options" }));
    let moveTrigger = await screen.findByRole("menuitem", {
      name: "Move to project",
    });
    act(() => moveTrigger.focus());
    fireEvent.keyDown(moveTrigger, { key: "ArrowRight" });
    await user.click(
      await screen.findByRole("menuitem", { name: "Acme target" }),
    );

    await user.click(screen.getByRole("button", { name: "Open task options" }));
    moveTrigger = await screen.findByRole("menuitem", {
      name: "Move to project",
    });
    act(() => moveTrigger.focus());
    fireEvent.keyDown(moveTrigger, { key: "ArrowRight" });
    expect(
      await screen.findByRole("menuitem", { name: "New project" }),
    ).toHaveAttribute("data-disabled");

    await act(async () => finishMove?.(true));
  });

  it("labels the Rename Task field for keyboard and screen-reader users", async () => {
    const user = userEvent.setup();
    render(<ChatItem id="chat-1" title="Target notes" />);

    act(() => screen.getByRole("button", { name: /Open task:/ }).focus());
    await user.click(screen.getByRole("button", { name: "Open task options" }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));

    const input = await screen.findByLabelText("Task name");
    expect(input).toHaveAttribute("name", "taskTitle");
    expect(input).toHaveAttribute("autocomplete", "off");
    expect(input).toHaveAttribute("placeholder", "Task name…");
  });

  it("does not persist the display-only default title when rename is unchanged", async () => {
    const user = userEvent.setup();
    render(<ChatItem id="chat-1" title="New Chat" />);

    act(() => screen.getByRole("button", { name: /Open task:/ }).focus());
    await user.click(screen.getByRole("button", { name: "Open task options" }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));

    expect(await screen.findByLabelText("Task name")).toHaveValue("New Task");
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(mockRenameChat).not.toHaveBeenCalled();
    expect(
      screen.queryByRole("dialog", { name: "Rename Task" }),
    ).not.toBeInTheDocument();
  });

  async function openRenameDialog(user: ReturnType<typeof userEvent.setup>) {
    act(() => screen.getByRole("button", { name: /Open task:/ }).focus());
    await user.click(screen.getByRole("button", { name: "Open task options" }));
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));
    return screen.findByLabelText("Task name");
  }

  it("opens Rename for a task whose run ended while its menu was open", async () => {
    const user = userEvent.setup();
    // Like the sidebar: a task has a separate row in each section.
    function Sections() {
      const { activeTasks, hold } = useHeldActiveTasks();
      const section = activeTasks?.length ? "Active" : "Tasks";
      return (
        <HoldActiveTasksProvider value={hold}>
          <section key={section} aria-label={section}>
            <ChatItem id="chat-1" title="Recon notes" />
          </section>
        </HoldActiveTasksProvider>
      );
    }
    mockActiveTasks = [{ id: "chat-1" }];
    const { rerender } = render(<Sections />);
    act(() => screen.getByRole("button", { name: /Open task:/ }).focus());
    await user.click(screen.getByRole("button", { name: "Open task options" }));
    const rename = await screen.findByRole("menuitem", { name: "Rename" });

    mockActiveTasks = [];
    rerender(<Sections />);
    await user.click(rename);

    expect(await screen.findByLabelText("Task name")).toHaveValue(
      "Recon notes",
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      await screen.findByRole("region", { name: "Tasks" }),
    ).toBeInTheDocument();
  });

  it.each(["Recon notes", " Recon notes "])(
    "keeps a newer incoming title when the opened draft was left untouched (%j)",
    async (openingTitle) => {
      const user = userEvent.setup();
      const { rerender } = render(
        <ChatItem id="chat-1" title={openingTitle} />,
      );
      expect(await openRenameDialog(user)).toHaveValue(openingTitle);

      rerender(<ChatItem id="chat-1" title="Staging API recon" />);
      await user.click(screen.getByRole("button", { name: "Save" }));

      expect(mockRenameChat).not.toHaveBeenCalled();
      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", { name: "Rename Task" }),
        ).not.toBeInTheDocument(),
      );
    },
  );

  it.each([
    ["  Exploit chain  ", "Staging API recon", "Exploit chain"],
    ["Staging API recon", "Staging API recon", null],
    ["Staging API recon", " Staging API recon ", null],
  ])(
    "saves only a draft that differs from the incoming title (%j over %j)",
    async (draft, incomingTitle, expectedTitle) => {
      const user = userEvent.setup();
      const { rerender } = render(<ChatItem id="chat-1" title="Recon notes" />);
      const input = await openRenameDialog(user);
      rerender(<ChatItem id="chat-1" title={incomingTitle} />);

      await user.clear(input);
      await user.type(input, draft);
      await user.click(screen.getByRole("button", { name: "Save" }));

      if (expectedTitle) {
        expect(mockRenameChat).toHaveBeenCalledTimes(1);
        expect(mockRenameChat).toHaveBeenCalledWith({
          chatId: "chat-1",
          newTitle: expectedTitle,
        });
      } else {
        expect(mockRenameChat).not.toHaveBeenCalled();
      }
      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", { name: "Rename Task" }),
        ).not.toBeInTheDocument(),
      );
    },
  );

  it.each([{ isComposing: true }, { keyCode: 229 }])(
    "does not save when Enter confirms an IME candidate (%o)",
    async (composition) => {
      const user = userEvent.setup();
      render(<ChatItem id="chat-1" title="Recon notes" />);
      const input = await openRenameDialog(user);
      await user.clear(input);
      await user.type(input, "Exploit chain");

      fireEvent.keyDown(input, { key: "Enter", ...composition });

      expect(mockRenameChat).not.toHaveBeenCalled();
      expect(
        screen.getByRole("dialog", { name: "Rename Task" }),
      ).toBeInTheDocument();

      fireEvent.keyDown(input, { key: "Enter" });

      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", { name: "Rename Task" }),
        ).not.toBeInTheDocument(),
      );
      expect(mockRenameChat).toHaveBeenCalledTimes(1);
      expect(mockRenameChat).toHaveBeenCalledWith({
        chatId: "chat-1",
        newTitle: "Exploit chain",
      });
    },
  );

  it.each([{ isComposing: true }, { keyCode: 229 }])(
    "keeps the rename open when Escape dismisses an IME candidate (%o)",
    async (composition) => {
      const user = userEvent.setup();
      render(<ChatItem id="chat-1" title="Recon notes" />);
      const input = await openRenameDialog(user);
      await user.clear(input);
      await user.type(input, "Exploit chain");

      fireEvent.keyDown(input, { key: "Escape", ...composition });

      expect(
        screen.getByRole("dialog", { name: "Rename Task" }),
      ).toBeInTheDocument();
      expect(input).toHaveValue("Exploit chain");

      fireEvent.keyDown(input, { key: "Escape" });

      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", { name: "Rename Task" }),
        ).not.toBeInTheDocument(),
      );
      expect(mockRenameChat).not.toHaveBeenCalled();
    },
  );

  it("uses compact side padding for standard and project chat rows", () => {
    render(
      <>
        <ChatItem id="chat-1" title="General notes" />
        <ChatItem id="chat-2" title="Target notes" indentContent />
      </>,
    );

    expect(screen.getByTestId("chat-item-chat-1")).toHaveClass(
      "py-2",
      "ps-2",
      "pe-0.5",
    );
    expect(screen.getByTestId("chat-item-chat-2")).toHaveClass(
      "py-2",
      "ps-6",
      "pe-0.5",
    );
    expect(screen.getByTestId("chat-item-chat-1")).not.toHaveClass("p-2");
    expect(screen.getByTestId("chat-item-chat-2")).not.toHaveClass("p-2");
  });

  it.each(["dialog", "row"])(
    "handles mouse drags starting in the %s",
    async (source) => {
      const onDragStart = jest.fn();
      function Harness() {
        const sensors = useSensors(
          useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
        );
        return (
          <DndContext sensors={sensors} onDragStart={onDragStart}>
            <ChatItem id="chat-1" title="Target notes" />
          </DndContext>
        );
      }
      render(<Harness />);
      const target =
        source === "dialog"
          ? await openRenameDialog(userEvent.setup())
          : screen.getByText("Target notes");
      // Flush the sensor's delayed document click listener cleanup before the next test.
      jest.useFakeTimers();
      try {
        fireEvent.mouseDown(target, { button: 0, clientX: 10, clientY: 10 });
        fireEvent.mouseMove(document, { clientX: 50, clientY: 10 });
        fireEvent.mouseUp(document);
      } finally {
        act(() => {
          jest.runOnlyPendingTimers();
        });
        jest.useRealTimers();
      }
      expect(onDragStart).toHaveBeenCalledTimes(source === "dialog" ? 0 : 1);
    },
  );

  it("keeps the entire task row clickable and removes the dedicated drag handle", () => {
    render(<ChatItem id="chat-1" title="Target notes" />);

    const row = screen.getByRole("button", { name: /Open task:/ });
    expect(row).not.toHaveAttribute("draggable");
    expect(row).toHaveClass("cursor-pointer");
    expect(row).toHaveAttribute("aria-roledescription", "draggable task");

    fireEvent.click(row);

    expect(mockRouterPush).toHaveBeenCalledWith("/c/chat-1");
  });

  it("does not start row navigation from the task options control", () => {
    render(<ChatItem id="chat-1" title="Target notes" />);

    const row = screen.getByRole("button", { name: /Open task:/ });
    fireEvent.mouseEnter(row);
    const options = screen.getByRole("button", {
      name: "Open task options",
    });

    fireEvent.mouseDown(options, { button: 0, clientX: 0, clientY: 0 });
    fireEvent.mouseMove(options, { clientX: 20, clientY: 0 });
    fireEvent.mouseUp(options, { button: 0, clientX: 20, clientY: 0 });
    fireEvent.click(options);

    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  it("uses Enter to open while reserving Space for keyboard dragging", () => {
    render(<ChatItem id="chat-1" title="Target notes" />);

    const row = screen.getByRole("button", { name: /Open task:/ });
    fireEvent.keyDown(row, { key: " " });
    expect(mockRouterPush).not.toHaveBeenCalled();

    fireEvent.keyDown(row, { key: "Enter" });
    expect(mockRouterPush).toHaveBeenCalledWith("/c/chat-1");
  });

  it("does not open the task when Enter completes a keyboard drag", async () => {
    render(
      <KeyboardDragHarness>
        <ChatItem id="chat-1" title="Target notes" />
      </KeyboardDragHarness>,
    );

    const row = screen.getByRole("button", { name: /Open task:/ });
    fireEvent.keyDown(row, { code: "Space", key: " " });
    await waitFor(() => expect(row).toHaveClass("opacity-50"));

    fireEvent.keyDown(row, { code: "Enter", key: "Enter" });
    await waitFor(() => expect(row).not.toHaveClass("opacity-50"));
    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  it("does not expose desktop drag semantics on mobile", () => {
    mockUseIsMobile.mockReturnValue(true);
    render(<ChatItem id="chat-1" title="Target notes" />);

    const row = screen.getByRole("button", { name: /Open task:/ });
    expect(row).not.toHaveAttribute("aria-roledescription");
    expect(row).not.toHaveAttribute("draggable");
  });

  it("keeps compact action padding after removing the drag icon", () => {
    render(<ChatItem id="chat-1" title="Target notes" />);

    const row = screen.getByRole("button", { name: /Open task:/ });
    fireEvent.mouseEnter(row);
    expect(
      screen.getByText("Target notes").parentElement?.parentElement,
    ).toHaveClass("pr-9");
    expect(
      screen.getByText("Target notes").parentElement?.parentElement,
    ).not.toHaveClass("pr-[4.5rem]", "pr-[6.5rem]");
    expect(row).not.toHaveAttribute("draggable");
    expect(
      screen.getByRole("button", { name: "Open task options" }),
    ).toBeVisible();
  });

  it("centers the streaming indicator in the task action slot", () => {
    render(<ChatItem id="chat-1" title="Running task" isStreaming />);

    const streamingIcon = screen.getByTestId("chat-item-streaming-icon");
    expect(streamingIcon).toHaveClass("motion-reduce:animate-none");
    expect(streamingIcon.parentElement).toHaveClass(
      "flex",
      "size-8",
      "items-center",
      "justify-center",
    );
    expect(
      screen.getByText("Running task").parentElement?.parentElement,
    ).toHaveClass("pr-9");
  });

  it("says on the second line what an active task is doing and for how long", () => {
    render(
      <ChatItem
        id="chat-1"
        title="Subdomain recon"
        isStreaming
        activeDetail="Checking DNS for 3 hosts"
        runStartedAt={Date.now() - 6 * 60_000}
        findingCount={2}
      />,
    );

    expect(screen.getByTestId("active-task-detail")).toHaveTextContent(
      "Checking DNS for 3 hosts",
    );
    expect(screen.getByTestId("active-task-status")).toHaveTextContent(
      "Working 6m",
    );
    expect(screen.getByTestId("chat-item-finding-count")).toHaveTextContent(
      "2",
    );
    const row = screen.getByRole("button", {
      name: "Open task: Subdomain recon, working, Checking DNS for 3 hosts, 2 findings",
    });
    // The menu takes the status's place, as the age does on other rows.
    fireEvent.mouseEnter(row);
    expect(screen.queryByTestId("active-task-status")).not.toBeInTheDocument();
    expect(screen.getByTestId("active-task-detail")).toBeInTheDocument();
  });

  it("shows the status again when the pointer leaves a clicked task", async () => {
    const user = userEvent.setup();
    render(
      <ChatItem
        id="chat-1"
        title="Subdomain recon"
        isStreaming
        activeDetail="Checking DNS for 3 hosts"
      />,
    );
    const row = screen.getByRole("button", { name: /Open task:/ });
    // jsdom counts every focus as keyboard focus.
    jest.spyOn(row, "matches").mockReturnValue(false);

    fireEvent.mouseEnter(row);
    act(() => row.focus());
    expect(screen.queryByTestId("active-task-status")).not.toBeInTheDocument();
    fireEvent.mouseLeave(row);
    expect(screen.getByTestId("active-task-status")).toBeInTheDocument();

    await user.tab();
    expect(
      screen.getByRole("button", { name: "Open task options" }),
    ).toHaveFocus();
  });

  it("keeps an active task with nothing to say on one line", () => {
    render(
      <ChatItem
        id="chat-1"
        title="Port scan"
        needsInputReason="approval"
        activeDetail=""
      />,
    );

    expect(screen.queryByTestId("active-task-detail")).not.toBeInTheDocument();
    expect(screen.getByTestId("active-task-status")).toHaveTextContent(
      "Approval",
    );
  });

  it("shows the input status without a completion dot", () => {
    markSidebarTaskVisited("chat-1", 1_000);
    render(
      <ChatItem
        id="chat-1"
        title="Question about target"
        needsInputReason="reply"
        lastRunFinishedAt={2_000}
      />,
    );

    expect(screen.getByTestId("chat-item-needs-input")).toHaveTextContent(
      "Input",
    );
    expect(screen.getByTestId("chat-item-needs-input")).toHaveAttribute(
      "data-reason",
      "reply",
    );
    expect(
      screen.getByRole("button", {
        name: /needs input: agent asked a question/,
      }),
    ).toBeInTheDocument();
    expect(
      screen.queryByTestId("chat-item-unread-completion-indicator"),
    ).not.toBeInTheDocument();
  });

  it("shows a completion dot when the server finish time is newer than the local visit", async () => {
    markSidebarTaskVisited("chat-1", 1_000);
    const view = render(
      <ChatItem
        id="chat-1"
        title="Background task"
        isStreaming
        lastRunFinishedAt={1_000}
      />,
    );

    expect(screen.getByTestId("chat-item-streaming-icon")).toBeInTheDocument();

    view.rerender(
      <ChatItem
        id="chat-1"
        title="Background task"
        lastRunFinishedAt={2_000}
      />,
    );

    const completionIndicator = await screen.findByTestId(
      "chat-item-unread-completion-indicator",
    );
    expect(completionIndicator).toHaveAttribute("aria-label", "Task finished");
    expect(screen.queryByTestId("chat-item-streaming-icon")).toBeNull();
    expect(screen.getByRole("button", { name: /with unread result/ })).toBe(
      screen.getByTestId("chat-item-chat-1"),
    );
    expect(
      screen.getByText("Background task").parentElement?.parentElement,
    ).toHaveClass("pr-9");

    fireEvent.click(screen.getByTestId("chat-item-chat-1"));

    await waitFor(() => {
      expect(
        screen.queryByTestId("chat-item-unread-completion-indicator"),
      ).not.toBeInTheDocument();
    });
    expect(readSidebarTaskLastVisitedAt("chat-1")).toBeGreaterThanOrEqual(
      2_000,
    );
  });

  it("does not show a completion dot while the user is viewing the task", () => {
    markSidebarTaskVisited("chat-1", 1_000);
    mockPathname = "/c/chat-1";
    render(
      <ChatItem id="chat-1" title="Visible task" lastRunFinishedAt={2_000} />,
    );

    expect(
      screen.queryByTestId("chat-item-unread-completion-indicator"),
    ).not.toBeInTheDocument();
  });

  it("treats a task with no local visit as already read", () => {
    render(
      <ChatItem
        id="chat-1"
        title="Historical task"
        lastRunFinishedAt={2_000}
      />,
    );

    expect(
      screen.queryByTestId("chat-item-unread-completion-indicator"),
    ).not.toBeInTheDocument();
  });

  it("shows how many findings a task has, also to screen readers", () => {
    const view = render(
      <ChatItem id="chat-1" title="SSRF check" findingCount={1} />,
    );
    expect(screen.getByTestId("chat-item-finding-count")).toHaveTextContent(
      "1",
    );
    expect(
      screen.getByRole("button", { name: "Open task: SSRF check, 1 finding" }),
    ).toBeInTheDocument();

    view.rerender(
      <ChatItem id="chat-1" title="SSRF check" findingCount={120} />,
    );
    expect(screen.getByTestId("chat-item-finding-count")).toHaveTextContent(
      "99+",
    );
    expect(
      screen.getByRole("button", {
        name: "Open task: SSRF check, 120 findings",
      }),
    ).toBeInTheDocument();

    view.rerender(<ChatItem id="chat-1" title="SSRF check" />);
    expect(
      screen.queryByTestId("chat-item-finding-count"),
    ).not.toBeInTheDocument();
  });

  it("shows when an idle task last ran, and its menu in that place on hover", () => {
    const now = Date.now();
    const view = render(
      <ChatItem
        id="chat-1"
        title="Long scan"
        updatedAt={now - 3 * 60 * 60_000}
        lastRunFinishedAt={now - 5 * 60_000}
      />,
    );
    expect(screen.getByTestId("chat-item-age")).toHaveTextContent("5m");

    fireEvent.mouseEnter(screen.getByTestId("chat-item-chat-1"));
    expect(screen.queryByTestId("chat-item-age")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Open task options" }),
    ).toBeInTheDocument();
    fireEvent.mouseLeave(screen.getByTestId("chat-item-chat-1"));

    view.rerender(
      <ChatItem id="chat-1" title="Long scan" updatedAt={now} isStreaming />,
    );
    expect(screen.queryByTestId("chat-item-age")).not.toBeInTheDocument();
  });

  it("reserves space for streaming and task actions on mobile", () => {
    mockUseIsMobile.mockReturnValue(true);
    render(<ChatItem id="chat-1" title="Running task" isStreaming />);

    expect(
      screen.getByText("Running task").parentElement?.parentElement,
    ).toHaveClass("pr-[4.5rem]");
    expect(
      screen.getByRole("button", { name: "Open task options" }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("chat-item-streaming-icon")).toBeInTheDocument();
  });

  it("hides the passive pin icon while keeping the unpin action", async () => {
    const user = userEvent.setup();
    render(<ChatItem id="chat-1" title="Pinned target" isPinned />);

    expect(screen.queryByTestId("chat-item-pin-icon")).not.toBeInTheDocument();

    act(() => screen.getByRole("button", { name: /Open task:/ }).focus());
    await user.click(screen.getByRole("button", { name: "Open task options" }));

    expect(
      await screen.findByRole("menuitem", { name: "Unpin" }),
    ).toBeInTheDocument();
  });
});

describe("ChatItem desktop interactions", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUseIsMobile.mockReturnValue(false);
    mockRenameChat.mockResolvedValue(null);
    mockProjects = undefined;
    mockPathname = "/c/chat-active";
    mockDesktop.enabled = true;
    mockDesktop.taskWindows = false;
    clearSidebarTaskLastVisitedAt();
  });
  afterEach(() => {
    mockDesktop.enabled = false;
    mockPathname = "/";
  });

  const row = () => screen.getByTestId("chat-item-chat-1");

  it("keeps the native menu and original items when the flag is off", async () => {
    mockDesktop.enabled = false;
    const user = userEvent.setup();
    render(<ChatItem id="chat-1" title="Target notes" />);

    expect(fireEvent.contextMenu(row(), { clientX: 40, clientY: 50 })).toBe(
      true,
    );
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    act(() => row().focus());
    await user.click(screen.getByRole("button", { name: "Open task options" }));
    await screen.findByRole("menuitem", { name: "Rename" });
    expect(
      screen.queryByRole("menuitem", { name: "Copy private link" }),
    ).not.toBeInTheDocument();
    expect(mockRecordDesktopAction).not.toHaveBeenCalled();
  });

  it("opens the task menu at the pointer without navigating, and marks an inactive task unread", async () => {
    const user = userEvent.setup();
    render(<ChatItem id="chat-1" title="Target notes" />);

    expect(fireEvent.contextMenu(row(), { clientX: 40, clientY: 50 })).toBe(
      false,
    );
    const menu = await screen.findByRole("menu");
    for (const name of ["Share", "Copy private link", "Rename", "Pin"]) {
      expect(within(menu).getByRole("menuitem", { name })).toBeInTheDocument();
    }
    expect(
      within(menu).queryByRole("menuitem", { name: "Open in new window" }),
    ).not.toBeInTheDocument();
    expect(mockRouterPush).not.toHaveBeenCalled();
    expect(mockRecordDesktopAction).toHaveBeenCalledWith("task_menu");

    // No lastRunFinishedAt: the manual marker alone makes the task unread.
    await user.click(
      within(menu).getByRole("menuitem", { name: "Mark as unread" }),
    );
    expect(mockRecordDesktopAction).toHaveBeenCalledWith("mark_unread");
    expect(
      await screen.findByRole("button", { name: /with unread result/ }),
    ).toBe(row());
    expect(mockRouterPush).not.toHaveBeenCalled();

    fireEvent.click(row());
    expect(mockRouterPush).toHaveBeenCalledWith("/c/chat-1");
    await waitFor(() =>
      expect(row()).not.toHaveAccessibleName(/with unread result/),
    );
  });

  it("does not reopen the menu from a portaled dialog", async () => {
    const user = userEvent.setup();
    render(<ChatItem id="chat-1" title="Target notes" />);
    fireEvent.contextMenu(row(), { clientX: 40, clientY: 50 });
    await user.click(await screen.findByRole("menuitem", { name: "Rename" }));

    const input = await screen.findByLabelText("Task name");
    expect(fireEvent.contextMenu(input, { clientX: 5, clientY: 5 })).toBe(true);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  it("copies the private task link from the current origin", async () => {
    const user = userEvent.setup();
    const writeText = jest
      .spyOn(navigator.clipboard, "writeText")
      .mockResolvedValue(undefined);
    render(<ChatItem id="chat 1/x" title="Target notes" />);

    fireEvent.contextMenu(screen.getByTestId("chat-item-chat 1/x"), {
      clientX: 40,
      clientY: 50,
    });
    await user.click(
      await screen.findByRole("menuitem", { name: "Copy private link" }),
    );

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        `${window.location.origin}/c/chat%201%2Fx`,
      ),
    );
    expect(mockToastSuccess).toHaveBeenCalledWith("Link copied");
    expect(mockRecordDesktopAction).toHaveBeenCalledWith("copy_link");
  });

  it("offers a new window only when supported, and hides Mark as unread on the open task", async () => {
    mockDesktop.taskWindows = true;
    mockPathname = "/c/chat-1";
    const user = userEvent.setup();
    render(<ChatItem id="chat-1" title="Target notes" />);

    fireEvent.keyDown(row(), { key: "ContextMenu" });
    await screen.findByRole("menu");
    expect(
      screen.queryByRole("menuitem", { name: "Mark as unread" }),
    ).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("menuitem", { name: "Open in new window" }),
    );
    expect(mockOpenTaskWindow).toHaveBeenCalledWith("chat-1");
    await waitFor(() =>
      expect(screen.queryByRole("menu")).not.toBeInTheDocument(),
    );
  });

  it("renames inline on double-click, saving on Enter", async () => {
    const user = userEvent.setup();
    render(<ChatItem id="chat-1" title="Target notes" />);

    await user.dblClick(screen.getByText("Target notes"));
    // Only the first click of the double-click navigates.
    expect(mockRouterPush).toHaveBeenCalledTimes(1);
    const input = screen.getByRole("textbox", { name: "Task name" });
    expect(input).toHaveFocus();
    expect(input).toHaveValue("Target notes");

    await user.clear(input);
    await user.type(input, "  Exploit chain {Enter}");

    await waitFor(() =>
      expect(mockRenameChat).toHaveBeenCalledWith({
        chatId: "chat-1",
        newTitle: "Exploit chain",
      }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("textbox", { name: "Task name" }),
      ).not.toBeInTheDocument(),
    );
    expect(row()).toHaveFocus();
    expect(mockRecordDesktopAction).toHaveBeenCalledWith("rename");
    expect(mockRouterPush).toHaveBeenCalledTimes(1);
  });

  it("cancels inline rename on Escape without saving or navigating", async () => {
    const user = userEvent.setup();
    render(<ChatItem id="chat-1" title="Target notes" />);

    act(() => row().focus());
    fireEvent.keyDown(row(), { key: "F2" });
    const input = screen.getByRole("textbox", { name: "Task name" });
    await user.type(input, " draft");
    await user.keyboard("{Escape}");

    expect(
      screen.queryByRole("textbox", { name: "Task name" }),
    ).not.toBeInTheDocument();
    expect(mockRenameChat).not.toHaveBeenCalled();
    expect(mockRouterPush).not.toHaveBeenCalled();
    expect(row()).toHaveFocus();
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])(
    "keeps the inline rename open when Escape dismisses an IME candidate (%o)",
    async (composition) => {
      const user = userEvent.setup();
      render(<ChatItem id="chat-1" title="Target notes" />);

      fireEvent.focus(row());
      fireEvent.keyDown(row(), { key: "F2" });
      const input = screen.getByRole("textbox", { name: "Task name" });
      await user.type(input, " draft");
      const typed = (input as HTMLInputElement).value;
      fireEvent.keyDown(input, { key: "Escape", ...composition });

      expect(screen.getByRole("textbox", { name: "Task name" })).toHaveValue(
        typed,
      );

      fireEvent.keyDown(input, { key: "Escape" });
      expect(
        screen.queryByRole("textbox", { name: "Task name" }),
      ).not.toBeInTheDocument();
      expect(mockRenameChat).not.toHaveBeenCalled();
    },
  );
});

describe("ChatItem delete navigation", () => {
  const originalFetch = global.fetch;
  let finishDeleteRequest: (() => void) | undefined;

  beforeEach(() => {
    jest.clearAllMocks();
    mockUseIsMobile.mockReturnValue(false);
    mockProjects = undefined;
    mockChatNavigationRevision = 0;
    finishDeleteRequest = undefined;
    clearAllDrafts();
    upsertDraft("chat-a", "Unsent fixture text");
    ["chat-a", "chat-b"].forEach((id) =>
      localStorage.setItem(getQuestionAnswerKey("user", id, "run:call"), "{}"),
    );
    // The DELETE request stays in flight until the test settles it, so the
    // real deletion hook keeps awaiting while the route changes.
    global.fetch = jest.fn(
      () =>
        new Promise<Response>((resolve) => {
          finishDeleteRequest = () =>
            resolve({ ok: true, text: async () => "" } as Response);
        }),
    ) as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    mockPathname = "/";
    window.history.replaceState(null, "", "/");
  });

  function commitRoute(path: string) {
    mockPathname = path;
    window.history.pushState(null, "", path);
  }

  function renderRows(ids: Array<"chat-a" | "chat-b">) {
    const rows = (visible: typeof ids) => (
      <>
        {visible.map((id) => (
          <ChatItem
            key={id}
            id={id}
            title={id === "chat-a" ? "Task A" : "Task B"}
          />
        ))}
      </>
    );
    const view = render(rows(ids));
    return {
      rerenderRows: (visible: typeof ids) => view.rerender(rows(visible)),
    };
  }

  async function startDeletingTaskA(user: ReturnType<typeof userEvent.setup>) {
    const row = screen.getByRole("button", { name: "Open task: Task A" });
    act(() => row.focus());
    await user.click(
      within(row).getByRole("button", { name: "Open task options" }),
    );
    await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
    const dialog = await screen.findByRole("alertdialog");
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() =>
      expect(global.fetch).toHaveBeenCalledWith("/api/chat/chat-a", {
        method: "DELETE",
      }),
    );
  }

  async function finishDeletingTaskA() {
    await act(async () => finishDeleteRequest?.());
    // Draft removal runs in the same continuation as the navigation decision.
    await waitFor(() => expect(getDraftContentById("chat-a")).toBeNull());
  }

  it("returns home once when the deleted task still owns navigation", async () => {
    const user = userEvent.setup();
    commitRoute("/c/chat-a");
    const { rerenderRows } = renderRows(["chat-a"]);

    await startDeletingTaskA(user);
    rerenderRows([]);
    await finishDeletingTaskA();

    // Unsent answers to the deleted task's questions go with its draft.
    expect(
      ["chat-a", "chat-b"].filter((id) =>
        localStorage.getItem(getQuestionAnswerKey("user", id, "run:call")),
      ),
    ).toEqual(["chat-b"]);
    expect(mockInitializeNewChat).toHaveBeenCalledTimes(1);
    expect(mockRouterPush).toHaveBeenCalledTimes(1);
    expect(mockRouterPush).toHaveBeenCalledWith("/");
  });

  it("keeps a route committed to another task while deletion finishes", async () => {
    const user = userEvent.setup();
    commitRoute("/c/chat-a");
    const { rerenderRows } = renderRows(["chat-a", "chat-b"]);

    await startDeletingTaskA(user);
    commitRoute("/c/chat-b");
    rerenderRows(["chat-a", "chat-b"]);
    await finishDeletingTaskA();

    expect(mockInitializeNewChat).not.toHaveBeenCalled();
    expect(mockRouterPush).not.toHaveBeenCalled();
  });

  it("keeps a newer task navigation that has not committed after the deleted row disappears", async () => {
    const user = userEvent.setup();
    commitRoute("/c/chat-a");
    const { rerenderRows } = renderRows(["chat-a", "chat-b"]);

    await startDeletingTaskA(user);
    rerenderRows(["chat-b"]);
    await user.click(screen.getByRole("button", { name: "Open task: Task B" }));
    await finishDeletingTaskA();

    expect(mockInitializeChat).toHaveBeenCalledWith("chat-b");
    expect(mockInitializeNewChat).not.toHaveBeenCalled();
    expect(mockRouterPush.mock.calls).toEqual([["/c/chat-b"]]);
  });

  it("does not reset the active task when deleting another task", async () => {
    const user = userEvent.setup();
    commitRoute("/c/chat-b");
    renderRows(["chat-a", "chat-b"]);

    await startDeletingTaskA(user);
    await finishDeletingTaskA();

    expect(mockInitializeNewChat).not.toHaveBeenCalled();
    expect(mockRouterPush).not.toHaveBeenCalled();
  });
});
