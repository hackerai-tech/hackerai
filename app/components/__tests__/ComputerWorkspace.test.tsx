import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { type ComponentProps, useState } from "react";
import { hasOpenShortcutOverlay } from "@/lib/keyboard-shortcuts";
import { ComputerWorkspace } from "../ComputerWorkspace";
import { collectChatFiles } from "@/lib/workspace-preview/chat-files";
import {
  extractAllSidebarContent,
  extractSidebarContentFromMessage,
} from "@/lib/utils/sidebar-utils";
import type { SidebarContent } from "@/types/chat";

jest.mock("@/lib/workspace-preview/chat-files", () => {
  const actual = jest.requireActual<
    typeof import("@/lib/workspace-preview/chat-files")
  >("@/lib/workspace-preview/chat-files");
  return {
    ...actual,
    collectChatFiles: jest.fn(actual.collectChatFiles),
  };
});
jest.mock("@/lib/utils/sidebar-utils", () => {
  const actual = jest.requireActual<typeof import("@/lib/utils/sidebar-utils")>(
    "@/lib/utils/sidebar-utils",
  );
  return {
    ...actual,
    extractAllSidebarContent: jest.fn(actual.extractAllSidebarContent),
    extractSidebarContentFromMessage: jest.fn(
      actual.extractSidebarContentFromMessage,
    ),
  };
});
import { downloadFile } from "@/lib/utils/file-download";
const mockGetUrl = jest.fn();
let mockOverlay = false;
let mockPhone = false;
let mockNative = false;
const mockSavedQuery = jest.fn();
let mockSavedPage: { results: unknown[]; status: string; loadMore: () => void };
jest.mock("convex/react", () => ({
  useAction: () => mockGetUrl,
  useConvexAuth: () => ({ isLoading: false, isAuthenticated: true }),
  usePaginatedQuery: (...args: unknown[]) => {
    mockSavedQuery(...args);
    return args[1] === "skip"
      ? { results: [], status: "LoadingFirstPage", loadMore: () => {} }
      : mockSavedPage;
  },
}));
jest.mock("../ComputerCodeBlock", () => ({
  ComputerCodeBlock: ({ children }: { children: string }) => (
    <pre>{children}</pre>
  ),
}));
jest.mock("../../contexts/GlobalState", () => ({
  useGlobalState: () => ({ sandboxPreference: "cloud" }),
}));
jest.mock("@/hooks/use-workspace-layout", () => ({
  useComputerSidebarOverlay: () => mockOverlay,
}));
jest.mock("@/hooks/use-media-query", () => ({
  useMediaQuery: () => mockPhone,
}));
jest.mock("../AllFilesDialog", () => ({ AllFilesDialog: () => null }));
jest.mock("../../hooks/useTauri", () => ({
  isTauriEnvironment: () => mockNative,
}));
jest.mock("@/lib/utils/file-download", () => ({ downloadFile: jest.fn() }));
const mockDesktop = { enabled: false, taskWindows: false, dockBadge: false };
const mockRecordDesktopAction = jest.fn();
jest.mock("@/app/contexts/DesktopWorkflow", () => ({
  useDesktopWorkflow: () => mockDesktop,
  recordDesktopAction: (...args: unknown[]) => mockRecordDesktopAction(...args),
  openTaskWindow: jest.fn(),
}));
let mockActiveSubagents = 0;
let mockResolveHandles = true;
// Persisted parent per full id; other children belong to the opening turn.
const mockChildParents: Record<string, string> = {};
// Handles are scoped to a turn: "turn:handle" -> full child id.
const mockTurnHandles: Record<string, string> = {};
// Subagent panels own their Convex data; these tests cover how Computer hosts them.
jest.mock("../SubagentsSidebar", () => {
  const { useEffect } = jest.requireActual("react");
  return {
    SubagentListPanel: ({
      content,
      onOpen,
    }: {
      content: { parentMessageId: string };
      onOpen: (id: string) => void;
    }) => (
      <>
        <p>List for {content.parentMessageId}</p>
        <button onClick={() => onOpen("sa_idor_full_identifier")}>
          Open IDOR
        </button>
      </>
    ),
    SubagentTabPanel: ({
      subagentId,
      content,
      onResolve,
      onClose,
    }: {
      subagentId: string;
      content: { parentMessageId: string };
      onResolve: (child: {
        subagentId: string;
        parentMessageId: string;
      }) => void;
      onClose?: () => void;
    }) => {
      const resolved =
        mockTurnHandles[`${content.parentMessageId}:${subagentId}`] ??
        (subagentId === "sa_idor_ful" && mockResolveHandles
          ? "sa_idor_full_identifier"
          : subagentId);
      const parent = mockChildParents[resolved] ?? content.parentMessageId;
      // Like the real panel, report only when the resolved child changes.
      useEffect(() => {
        onResolve({ subagentId: resolved, parentMessageId: parent });
        // eslint-disable-next-line react-hooks/exhaustive-deps
      }, [resolved, parent]);
      return (
        <>
          <p>Transcript {subagentId}</p>
          {onClose && <button onClick={onClose}>Close tab</button>}
        </>
      );
    },
    SubagentTabIcon: () => null,
    useSubagentTabSummaries: (_parent: string | undefined, ids: string[]) => ({
      activeCount: mockActiveSubagents,
      summaries: new Map(
        ids.map((id) => [id, { title: "Validate IDOR", status: "running" }]),
      ),
    }),
  };
});
const subagents: SidebarContent = {
  kind: "subagents",
  parentMessageId: "parent",
  toolCallId: "spawn",
};
const messages = ["cloud", "desktop"].map((environment, index) => ({
  id: `m${index}`,
  role: "assistant",
  parts: [
    {
      type: "tool-file",
      state: "output-available",
      toolCallId: `call${index}`,
      input: { path: "/reports/report.txt", action: "read" },
      output: {
        originalContent: `${environment} historical version`,
        fileSnapshot: {
          environment,
          identity: environment,
          capturedAt: 100 + index,
        },
      },
    },
  ],
}));
const files: SidebarContent = {
  kind: "workspace-files",
  chatId: "chat",
  toolCallId: "workspace-files:chat",
};
const activity = {
  kind: "terminal",
  toolCallId: "terminal1",
  command: "echo hello",
  output: "hello",
} as SidebarContent;
const props = {
  chatId: "chat",
  messages,
  open: true,
  selection: files,
  openRequest: 1,
  onClose: jest.fn(),
  renderActivity: () => <p>Latest activity</p>,
};

beforeEach(() => {
  mockActiveSubagents = 0;
  mockResolveHandles = true;
  for (const id of Object.keys(mockChildParents)) delete mockChildParents[id];
  for (const key of Object.keys(mockTurnHandles)) delete mockTurnHandles[key];
  mockOverlay = false;
  mockPhone = false;
  mockNative = false;
  mockDesktop.enabled = false;
  mockRecordDesktopAction.mockReset();
  mockGetUrl.mockReset();
  mockSavedQuery.mockClear();
  mockSavedPage = { results: [], status: "Exhausted", loadMore: () => {} };
  global.fetch = jest.fn().mockRejectedValue(new Error("offline"));
});

it("reopens an older saved report outside loaded history and downloads its exact bytes with the workspace offline", async () => {
  const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0xff, 0x00]);
  const olderReport = {
    id: "older-report",
    role: "assistant",
    fileDetails: [
      {
        fileId: "file-pdf",
        name: "report.pdf",
        mediaType: "application/pdf",
        sizeBytes: bytes.length,
      },
    ],
  };
  mockSavedPage = {
    results: [olderReport],
    status: "Exhausted",
    loadMore: () => {},
  };
  mockGetUrl.mockResolvedValue("https://signed/report");
  global.fetch = jest.fn(async (url: string) => {
    if (url !== "https://signed/report") throw new Error("workspace offline");
    let sent = false;
    return {
      ok: true,
      headers: { get: () => String(bytes.length) },
      body: {
        getReader: () => ({
          read: async () =>
            sent
              ? { done: true }
              : ((sent = true), { done: false, value: bytes }),
          cancel: async () => {},
        }),
      },
    };
  }) as unknown as typeof fetch;
  (downloadFile as jest.Mock).mockResolvedValue({ outcome: "success" });
  // Loaded history no longer contains the message that delivered the report.
  const view = { ...props, messages: [], selection: activity };
  const { rerender } = render(<ComputerWorkspace {...view} />);
  expect(mockSavedQuery.mock.calls.every(([, args]) => args === "skip")).toBe(
    true,
  );
  fireEvent.click(screen.getByRole("tab", { name: "Files" }));
  expect(mockSavedQuery).toHaveBeenLastCalledWith(
    expect.anything(),
    { chatId: "chat" },
    { initialNumItems: 14 },
  );
  fireEvent.click(
    within(
      screen.getByRole("navigation", { name: "Files in this chat" }),
    ).getByRole("button", { name: /report\.pdf/ }),
  );
  expect(screen.getByRole("tab", { name: "report.pdf" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  // Minimize and reopen: the older tab waits for saved files instead of reporting it gone.
  rerender(<ComputerWorkspace {...view} open={false} selection={null} />);
  mockSavedPage = {
    results: [],
    status: "LoadingFirstPage",
    loadMore: () => {},
  };
  rerender(<ComputerWorkspace {...view} selection={null} />);
  expect(screen.getByRole("status")).toHaveTextContent("Loading saved files");
  expect(screen.queryByText(/no longer in this chat/)).not.toBeInTheDocument();
  mockSavedPage = {
    results: [olderReport],
    status: "Exhausted",
    loadMore: () => {},
  };
  rerender(<ComputerWorkspace {...view} selection={null} />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Download saved file" }),
  );
  await waitFor(() => expect(downloadFile).toHaveBeenCalledTimes(1));
  const [options] = (downloadFile as jest.Mock).mock.calls[0];
  expect(options).toMatchObject({
    filename: "report.pdf",
    mimeType: "application/pdf",
  });
  // The downloader loads bytes only after its save picker has opened.
  expect(mockGetUrl).not.toHaveBeenCalled();
  expect(Array.from(await options.content())).toEqual(Array.from(bytes));
  expect(mockGetUrl).toHaveBeenCalledWith({ fileId: "file-pdf" });
  expect(
    (global.fetch as jest.Mock).mock.calls.map(([url]) => String(url)),
  ).toEqual(["https://signed/report"]);
});

it("keeps two captured versions open, reuses a version, and preserves the selected file through activity updates and minimize", async () => {
  const { rerender } = render(<ComputerWorkspace {...props} />);
  const rows = within(
    screen.getByRole("navigation", { name: "Files in this chat" }),
  ).getAllByRole("button", { name: /report.txt/ });
  fireEvent.click(rows[0]);
  expect(await screen.findByText("desktop historical version")).toBeVisible();
  fireEvent.click(screen.getByRole("tab", { name: "Files" }));
  fireEvent.click(
    within(
      screen.getByRole("navigation", { name: "Files in this chat" }),
    ).getAllByRole("button", { name: /report.txt/ })[1],
  );
  expect(await screen.findByText("cloud historical version")).toBeVisible();
  expect(screen.getAllByRole("tab", { name: "report.txt" })).toHaveLength(2);
  fireEvent.click(screen.getByRole("tab", { name: "Files" }));
  fireEvent.click(
    within(
      screen.getByRole("navigation", { name: "Files in this chat" }),
    ).getAllByRole("button", { name: /report.txt/ })[1],
  );
  expect(screen.getAllByRole("tab", { name: "report.txt" })).toHaveLength(2);
  rerender(<ComputerWorkspace {...props} selection={activity} />);
  expect(screen.getByText("cloud historical version")).toBeVisible();
  rerender(<ComputerWorkspace {...props} open={false} selection={null} />);
  expect(screen.queryByRole("tab")).not.toBeInTheDocument();
  rerender(<ComputerWorkspace {...props} selection={null} />);
  expect(screen.getByText("cloud historical version")).toBeVisible();
  expect(global.fetch).not.toHaveBeenCalled();
});

describe("file preview tab actions", () => {
  const openBothVersions = async () => {
    const chatFiles = () =>
      within(
        screen.getByRole("navigation", { name: "Files in this chat" }),
      ).getAllByRole("button", { name: /report.txt/ });
    fireEvent.click(screen.getByRole("tab", { name: "Files" }));
    fireEvent.click(chatFiles()[0]);
    await screen.findByText("desktop historical version");
    fireEvent.click(screen.getByRole("tab", { name: "Files" }));
    fireEvent.click(chatFiles()[1]);
    await screen.findByText("cloud historical version");
    return screen.getAllByRole("tab", { name: "report.txt" });
  };

  it("keeps the native menu and middle click without the Desktop workflow", async () => {
    render(<ComputerWorkspace {...props} />);
    const [first] = await openBothVersions();
    expect(fireEvent.contextMenu(first)).toBe(true);
    fireEvent(first, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.getAllByRole("tab", { name: "report.txt" })).toHaveLength(2);
  });

  it("closes others, closes all, and middle-click closes only file tabs", async () => {
    mockDesktop.enabled = true;
    render(<ComputerWorkspace {...props} selection={activity} />);

    // Built-in panels keep their native menu and never close.
    for (const name of ["Activity", "Files"]) {
      expect(fireEvent.contextMenu(screen.getByRole("tab", { name }))).toBe(
        true,
      );
      fireEvent(
        screen.getByRole("tab", { name }),
        new MouseEvent("auxclick", { bubbles: true, button: 1 }),
      );
      expect(screen.getByRole("tab", { name })).toBeInTheDocument();
    }
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    let [first] = await openBothVersions();
    expect(fireEvent.contextMenu(first, { clientX: 10, clientY: 10 })).toBe(
      false,
    );
    expect(mockRecordDesktopAction).toHaveBeenCalledWith("tab_menu");
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Close other tabs" }),
    );
    expect(screen.getAllByRole("tab", { name: "report.txt" })).toHaveLength(1);
    expect(screen.getByText("desktop historical version")).toBeVisible();

    [first] = await openBothVersions();
    fireEvent.contextMenu(first, { clientX: 10, clientY: 10 });
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Close all tabs" }),
    );
    expect(screen.queryByRole("tab", { name: "report.txt" })).toBeNull();
    expect(screen.getByRole("tab", { name: "Files" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    const [middle] = await openBothVersions();
    fireEvent(middle, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
    expect(screen.getAllByRole("tab", { name: "report.txt" })).toHaveLength(1);
    expect(mockRecordDesktopAction).toHaveBeenCalledWith("middle_close");
    expect(screen.getByRole("tab", { name: "Activity" })).toBeInTheDocument();
  });
});

it("removes a deleted historical payload immediately instead of retaining cached content", async () => {
  const { rerender } = render(<ComputerWorkspace {...props} />);
  fireEvent.click(
    within(
      screen.getByRole("navigation", { name: "Files in this chat" }),
    ).getAllByRole("button", { name: /report.txt/ })[0],
  );
  expect(await screen.findByText("desktop historical version")).toBeVisible();
  rerender(<ComputerWorkspace {...props} messages={[]} />);
  expect(
    screen.queryByText("desktop historical version"),
  ).not.toBeInTheDocument();
  expect(screen.getByRole("status")).toHaveTextContent(
    "no longer in this chat",
  );
});

it("keeps Files discoverable, loads it on selection, and preserves its search through keyboard navigation", () => {
  render(<ComputerWorkspace {...props} selection={activity} />);
  expect(screen.getByRole("tab", { name: "Files" })).toBeVisible();
  expect(
    screen.queryByRole("textbox", { name: "Search chat files" }),
  ).not.toBeInTheDocument();
  fireEvent.keyDown(screen.getByRole("tab", { name: "Activity" }), {
    key: "ArrowRight",
  });
  fireEvent.change(screen.getByRole("textbox", { name: "Search chat files" }), {
    target: { value: "report" },
  });
  fireEvent.click(screen.getByRole("tab", { name: "Activity" }));
  fireEvent.keyDown(screen.getByRole("tab", { name: "Activity" }), {
    key: "ArrowRight",
  });
  expect(screen.getByRole("tab", { name: "Files" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(
    screen.getByRole("textbox", { name: "Search chat files" }),
  ).toHaveValue("report");
  fireEvent.keyDown(screen.getByRole("tab", { name: "Files" }), {
    key: "Delete",
  });
  expect(screen.getByRole("tab", { name: "Files" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
});

it.each([{ isComposing: true }, { keyCode: 229 }])(
  "keeps the workspace open when an input method uses Escape in a file search (%j)",
  (composition) => {
    const onClose = jest.fn();
    render(<ComputerWorkspace {...props} onClose={onClose} />);
    const search = screen.getByRole("textbox");
    fireEvent.keyDown(search, { key: "Escape", ...composition });
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    fireEvent.keyDown(search, { key: "Escape", ...composition });
    expect(
      screen.getByRole("dialog", { name: "Computer workspace" }),
    ).toBeVisible();

    fireEvent.keyDown(search, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(search, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  },
);

it("is not a dialog while closed, so page shortcuts keep working", () => {
  const { container, rerender } = render(<ComputerWorkspace {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
  expect(hasOpenShortcutOverlay()).toBe(true);

  // Closing keeps the workspace mounted but hidden.
  rerender(<ComputerWorkspace {...props} open={false} />);
  expect(container.firstChild).not.toBeVisible();
  expect(hasOpenShortcutOverlay()).toBe(false);

  rerender(<ComputerWorkspace {...props} />);
  expect(
    screen.getByRole("dialog", { name: "Computer workspace" }),
  ).toBeVisible();
});

it("retains the loaded workspace bytes when the live file changes and opens the new revision separately", async () => {
  let revision = "one";
  global.fetch = jest.fn().mockImplementation(async (_url, options) => {
    const body = JSON.parse(options.body);
    return {
      ok: true,
      json: async () =>
        body.action === "preview"
          ? {
              data: btoa(`version ${revision}`),
              size: 11,
              revision,
              sandboxId: "cloud-owned",
            }
          : {
              state: "running",
              sandboxId: "cloud-owned",
              root: "/home/user",
              environmentLabel: "Cloud",
              entries: [
                { name: "report.txt", kind: "file", size: 11, modified: 1000 },
              ],
              total: 1,
              nextOffset: null,
            },
    };
  });
  render(<ComputerWorkspace {...props} />);
  fireEvent.click(
    screen.getByRole("button", { name: "Workspace", exact: true }),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Preview report.txt" }),
  );
  expect(await screen.findByText("version one")).toBeVisible();
  revision = "two";
  fireEvent.click(screen.getByRole("tab", { name: "Files" }));
  fireEvent.click(screen.getByRole("button", { name: "Preview report.txt" }));
  expect(await screen.findByText("version two")).toBeVisible();
  const fileTabs = screen.getAllByRole("tab", { name: "report.txt" });
  expect(fileTabs).toHaveLength(2);
  fireEvent.click(fileTabs[0]);
  expect(screen.getByText("version one")).toBeVisible();
  expect(screen.getByText("version two")).not.toBeVisible();
  const panel = within(screen.getByRole("tabpanel"));
  expect(panel.getByText("Cloud · Snapshot")).toBeVisible();
  expect(screen.queryByText(/Loaded from Cloud/)).not.toBeInTheDocument();
  fireEvent.click(panel.getByRole("button", { name: "Snapshot details" }));
  const details = await screen.findByRole("dialog", {
    name: "Snapshot details",
  });
  expect(within(details).getByText(/Loaded from Cloud/)).toBeVisible();
  fireEvent.keyDown(details, { key: "Escape" });
  expect(
    screen.queryByRole("dialog", { name: "Snapshot details" }),
  ).not.toBeInTheDocument();
  expect(screen.getByText("version one")).toBeVisible();
});

it("keeps image view tool selections in the existing Activity viewer", () => {
  const kind = "image";

  const preview = {
    type: "file" as const,
    fileId: "saved-preview",
    filename: "page.png",
    mediaType: "image/png",
    size: 524288,
  };
  const viewMessages = [
    {
      id: "view-message",
      role: "assistant",
      parts: [
        {
          type: "tool-file",
          state: "output-available",
          toolCallId: "view-call",
          input: { action: "view", path: `/report.${kind}` },
          output: { previewFiles: [preview] },
        },
      ],
    },
  ];
  const selection = {
    path: `/report.${kind}`,
    content: "",
    action: "viewing" as const,
    kind,
    toolCallId: "view-call",
    previewFiles: [preview],
  };
  const renderActivity = jest.fn(() => <p>Existing full-size viewer</p>);
  render(
    <ComputerWorkspace
      {...props}
      messages={viewMessages}
      selection={selection}
      renderActivity={renderActivity}
    />,
  );
  expect(screen.getByRole("tab", { name: "Activity" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(screen.getByText("Existing full-size viewer")).toBeVisible();
  expect(
    screen.queryByRole("tab", { name: `report.${kind}` }),
  ).not.toBeInTheDocument();
  expect(renderActivity).toHaveBeenLastCalledWith(selection, true);
  expect(mockGetUrl).not.toHaveBeenCalled();
});

it("lets users reach overflowed tabs and disables arrows at the corresponding edge", () => {
  render(<ComputerWorkspace {...props} />);
  const strip = screen.getByRole("tablist", { name: "Computer tabs" });
  Object.defineProperties(strip, {
    clientWidth: { configurable: true, value: 200 },
    scrollWidth: { configurable: true, value: 600 },
    scrollLeft: { configurable: true, writable: true, value: 0 },
  });
  strip.scrollBy = jest.fn(({ left }: ScrollToOptions) => {
    strip.scrollLeft += left ?? 0;
    fireEvent.scroll(strip);
  });
  fireEvent.scroll(strip);
  expect(
    screen.getByRole("button", { name: "Scroll tabs left" }),
  ).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Scroll tabs right" }));
  expect(strip.scrollLeft).toBeGreaterThan(0);
  expect(
    screen.getByRole("button", { name: "Scroll tabs left" }),
  ).toBeEnabled();
  strip.scrollLeft = 400;
  fireEvent.scroll(strip);
  expect(
    screen.getByRole("button", { name: "Scroll tabs right" }),
  ).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Scroll tabs left" }));
  expect(strip.scrollLeft).toBeLessThan(400);
});

describe("focus after closing the docked panel", () => {
  function Chat({
    step = true,
    restored,
  }: {
    step?: boolean;
    restored?: ComponentProps<
      typeof ComputerWorkspace
    >["initialWorkspaceState"];
  }) {
    const [open, setOpen] = useState(false);
    return (
      <>
        {step && <button onClick={() => setOpen(true)}>Ran command</button>}
        <input aria-label="Message" />
        <button onClick={() => setOpen(false)}>Switch task</button>
        <ComputerWorkspace
          {...props}
          selection={activity}
          initialWorkspaceState={restored}
          open={open}
          onClose={() => setOpen(false)}
        />
      </>
    );
  }
  const openPanel = () => {
    const view = render(<Chat />);
    const step = screen.getByRole("button", { name: "Ran command" });
    step.focus();
    fireEvent.click(step);
    const tab = screen.getByRole("tab", { name: "Activity" });
    expect(tab).toHaveFocus();
    return { ...view, step, tab };
  };

  it.each(["Escape", "Minimize"])(
    "returns to the step that opened it without scrolling (%s)",
    (action) => {
      const { step, tab } = openPanel();
      const focus = jest.spyOn(step, "focus");
      if (action === "Escape") fireEvent.keyDown(tab, { key: "Escape" });
      else
        fireEvent.click(
          screen.getByRole("button", { name: "Minimize sidebar" }),
        );
      expect(tab).not.toBeVisible();
      expect(step).toHaveFocus();
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
    },
  );

  it("closes when that step is gone", () => {
    const { rerender, step, tab } = openPanel();
    rerender(<Chat step={false} />);
    fireEvent.keyDown(tab, { key: "Escape" });
    expect(tab).not.toBeVisible();
    expect(step).not.toHaveFocus();
  });

  it("returns to the step after a reload restored the panel's tabs", () => {
    render(
      <Chat restored={{ open: true, updatedAt: 1, activeTab: "activity" }} />,
    );
    const step = screen.getByRole("button", { name: "Ran command" });
    step.focus();
    fireEvent.click(step);
    const minimize = screen.getByRole("button", { name: "Minimize sidebar" });
    minimize.focus();
    fireEvent.click(minimize);
    expect(step).toHaveFocus();
  });

  it("does not return to an earlier step when nothing was focused", () => {
    const { step, tab } = openPanel();
    fireEvent.keyDown(tab, { key: "Escape" });
    expect(step).toHaveFocus();
    step.blur();
    fireEvent.click(step);
    expect(tab).toHaveFocus();
    fireEvent.keyDown(tab, { key: "Escape" });
    expect(tab).not.toBeVisible();
    expect(step).not.toHaveFocus();
  });

  it("still returns to the step after the layout changes", () => {
    const { rerender, step, tab } = openPanel();
    const message = screen.getByRole("textbox", { name: "Message" });
    message.focus();
    for (const overlay of [true, false]) {
      mockOverlay = overlay;
      rerender(<Chat />);
    }
    fireEvent.keyDown(tab, { key: "Escape" });
    expect(message).not.toHaveFocus();
    expect(step).toHaveFocus();
  });

  it("does not move focus when something else closes the panel", () => {
    const { tab } = openPanel();
    const message = screen.getByRole("textbox", { name: "Message" });
    message.focus();
    fireEvent.click(screen.getByRole("button", { name: "Switch task" }));
    expect(tab).not.toBeVisible();
    expect(message).toHaveFocus();
  });

  it("leaves focus to the overlay when the panel covers the chat", () => {
    mockOverlay = true;
    const { step } = openPanel();
    const focus = jest.spyOn(step, "focus");
    fireEvent.click(screen.getByRole("button", { name: "Close Computer" }));
    expect(focus).not.toHaveBeenCalled();
  });
});

it("uses direct tabs and a clear close action in the wider overlay", async () => {
  mockOverlay = true;
  const onClose = jest.fn();
  render(<ComputerWorkspace {...props} onClose={onClose} />);
  fireEvent.click(screen.getByRole("tab", { name: "Activity" }));
  fireEvent.click(screen.getByRole("tab", { name: "Files" }));
  fireEvent.click(
    within(
      screen.getByRole("navigation", { name: "Files in this chat" }),
    ).getAllByRole("button", { name: /report.txt/ })[0],
  );
  expect(await screen.findByText("desktop historical version")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Close Computer" }));
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("returns from a phone preview to the same Files view and reopens the retained preview", async () => {
  mockOverlay = true;
  mockPhone = true;
  render(<ComputerWorkspace {...props} />);
  fireEvent.change(screen.getByRole("textbox", { name: "Search chat files" }), {
    target: { value: "report" },
  });
  fireEvent.click(
    within(
      screen.getByRole("navigation", { name: "Files in this chat" }),
    ).getAllByRole("button", { name: /report.txt/ })[0],
  );
  expect(await screen.findByText("desktop historical version")).toBeVisible();
  const back = screen.getByRole("button", { name: "Back to Files" });
  expect(back).toHaveFocus();
  fireEvent.click(back);
  expect(screen.getByRole("tab", { name: "Files" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(
    screen.getByRole("textbox", { name: "Search chat files" }),
  ).toHaveValue("report");
  expect(screen.getByText("desktop historical version")).not.toBeVisible();
  fireEvent.keyDown(screen.getByRole("button", { name: /Open previews/ }), {
    key: "Enter",
  });
  fireEvent.click(await screen.findByRole("menuitem", { name: /report\.txt/ }));
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Back to Files" })).toHaveFocus(),
  );
  expect(screen.getByText("desktop historical version")).toBeVisible();
});

it("returns each explicit Files open to This chat while keeping Activity, opened tabs and background updates intact", async () => {
  const source = (name: "This chat" | "Workspace") =>
    screen.getByRole("button", { name, exact: true });
  const view = { ...props, selection: activity };
  const { rerender } = render(<ComputerWorkspace {...view} />);
  expect(screen.getByRole("tab", { name: "Activity" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  fireEvent.click(screen.getByRole("tab", { name: "Files" }));
  fireEvent.click(
    within(
      screen.getByRole("navigation", { name: "Files in this chat" }),
    ).getAllByRole("button", { name: /report.txt/ })[0],
  );
  expect(await screen.findByText("desktop historical version")).toBeVisible();
  fireEvent.click(screen.getByRole("tab", { name: "Files" }));
  fireEvent.click(source("Workspace"));
  fireEvent.click(screen.getByRole("tab", { name: "Activity" }));

  // Header shortcut from Activity, with Workspace previously chosen.
  rerender(<ComputerWorkspace {...view} selection={files} openRequest={2} />);
  expect(screen.getByRole("tab", { name: "Files" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(source("This chat")).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("tab", { name: "report.txt" })).toBeInTheDocument();
  expect(screen.getByRole("tab", { name: "Activity" })).toBeInTheDocument();

  // A background Activity update is not an open request: the source stays.
  fireEvent.click(source("Workspace"));
  rerender(<ComputerWorkspace {...view} openRequest={2} />);
  expect(source("Workspace")).toHaveAttribute("aria-pressed", "true");

  // Repeating the shortcut while already on Files returns to This chat.
  rerender(<ComputerWorkspace {...view} selection={files} openRequest={3} />);
  expect(source("This chat")).toHaveAttribute("aria-pressed", "true");
  fireEvent.click(screen.getByRole("tab", { name: "Activity" }));
  expect(screen.getByText("Latest activity")).toBeVisible();
});

it("clears a deleted Activity entry without dismissing the selected Files tab", () => {
  const renderActivity = jest.fn((content: SidebarContent | null) => (
    <p>{content ? "Retained tool" : "No activity"}</p>
  ));
  const { rerender } = render(
    <ComputerWorkspace
      {...props}
      messages={[]}
      selection={activity}
      renderActivity={renderActivity}
    />,
  );
  fireEvent.click(screen.getByRole("tab", { name: "Files" }));
  rerender(
    <ComputerWorkspace
      {...props}
      messages={[]}
      selection={null}
      renderActivity={renderActivity}
    />,
  );
  expect(screen.getByRole("tab", { name: "Files" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  fireEvent.click(screen.getByRole("tab", { name: "Activity" }));
  expect(
    screen.getByText("Agent activity appears here when tools run."),
  ).toBeInTheDocument();
  expect(screen.queryByText("Retained tool")).not.toBeInTheDocument();
});

it("saves retained binary workspace bytes through native Save after the workspace goes offline", async () => {
  mockNative = true;
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00]);
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = jest.fn(() => "blob:qa-image");
  URL.revokeObjectURL = jest.fn();
  (downloadFile as jest.Mock)
    .mockClear()
    .mockResolvedValue({ outcome: "success" });
  global.fetch = jest.fn().mockImplementation(async (_url, options) => {
    const body = JSON.parse(options.body);
    return {
      ok: true,
      json: async () =>
        body.action === "preview"
          ? {
              data: btoa(String.fromCharCode(...bytes)),
              size: bytes.length,
              revision: "image-v1",
              sandboxId: "cloud-owned",
            }
          : {
              state: "running",
              sandboxId: "cloud-owned",
              root: "/home/user",
              environmentLabel: "Cloud",
              entries: [
                {
                  name: "evidence.png",
                  kind: "file",
                  size: bytes.length,
                  modified: 1000,
                },
              ],
              total: 1,
              nextOffset: null,
            },
    };
  });
  const view = render(<ComputerWorkspace {...props} />);
  try {
    fireEvent.click(
      screen.getByRole("button", { name: "Workspace", exact: true }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Preview evidence.png" }),
    );
    const download = await screen.findByRole("button", {
      name: "Download previewed file",
    });
    global.fetch = jest.fn().mockRejectedValue(new Error("workspace offline"));
    fireEvent.click(download);
    await waitFor(() =>
      expect(downloadFile).toHaveBeenCalledWith({
        filename: "evidence.png",
        content: bytes,
      }),
    );
    expect(global.fetch).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

it("hosts subagents as tabs beside Activity without canceling a run when its tab closes", () => {
  mockActiveSubagents = 2;
  const view = { ...props, selection: subagents, openRequest: 2 };
  const { rerender } = render(<ComputerWorkspace {...view} />);
  const list = screen.getByRole("tab", { name: "Subagents (2 working)" });
  expect(list).toHaveAttribute("aria-selected", "true");

  fireEvent.click(screen.getByRole("button", { name: "Open IDOR" }));
  expect(screen.getByRole("tab", { name: "Validate IDOR" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(screen.getByText("Transcript sa_idor_full_identifier")).toBeVisible();

  // Activity stays usable while the child keeps its tab.
  fireEvent.click(screen.getByRole("tab", { name: "Activity" }));
  expect(screen.getByText("Latest activity")).toBeVisible();
  expect(
    screen.getByRole("tab", { name: "Validate IDOR" }),
  ).toBeInTheDocument();

  // Opening the same child from chat focuses its existing tab.
  rerender(
    <ComputerWorkspace
      {...view}
      selection={{
        ...subagents,
        selectedSubagentId: "sa_idor_full_identifier",
      }}
      openRequest={3}
    />,
  );
  expect(screen.getAllByRole("tab", { name: "Validate IDOR" })).toHaveLength(1);
  expect(screen.getByRole("tab", { name: "Validate IDOR" })).toHaveAttribute(
    "aria-selected",
    "true",
  );

  fireEvent.click(
    screen.getByRole("button", { name: "Close Validate IDOR tab" }),
  );
  expect(
    screen.queryByRole("tab", { name: "Validate IDOR" }),
  ).not.toBeInTheDocument();
  expect(list).toHaveAttribute("aria-selected", "true");
  expect(global.fetch).not.toHaveBeenCalled();
});

it("keeps one tab when a short-handle tab resolves to a child opened by full id", () => {
  mockResolveHandles = false;
  mockChildParents.sa_idor_full_identifier = "earlier";
  const view = {
    ...props,
    selection: { ...subagents, selectedSubagentId: "sa_idor_ful" },
    openRequest: 2,
  };
  const { rerender } = render(<ComputerWorkspace {...view} />);
  rerender(
    <ComputerWorkspace
      {...view}
      selection={{
        ...subagents,
        selectedSubagentId: "sa_idor_full_identifier",
      }}
      openRequest={3}
    />,
  );
  expect(screen.getAllByRole("tab", { name: "Validate IDOR" })).toHaveLength(2);
  // The full-id tab owns the list; select the handle tab before it resolves.
  fireEvent.click(screen.getAllByRole("tab", { name: "Validate IDOR" })[0]);

  mockResolveHandles = true;
  rerender(
    <ComputerWorkspace
      {...view}
      selection={{
        ...subagents,
        selectedSubagentId: "sa_idor_full_identifier",
      }}
      openRequest={3}
    />,
  );
  expect(screen.getAllByRole("tab", { name: "Validate IDOR" })).toHaveLength(1);
  expect(screen.getByRole("tab", { name: "Validate IDOR" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(screen.getByText("Transcript sa_idor_full_identifier")).toBeVisible();
  // The surviving tab inherits list ownership and its child's turn.
  fireEvent.click(screen.getByRole("tab", { name: "Subagents" }));
  expect(screen.getByText("List for earlier")).toBeVisible();
});

it("keeps the child's own turn when a later turn reopens its existing tab", () => {
  mockChildParents.sa_idor_full_identifier = "earlier";
  const view = {
    ...props,
    selection: {
      ...subagents,
      parentMessageId: "earlier",
      selectedSubagentId: "sa_idor_full_identifier",
    },
    openRequest: 2,
  };
  const { rerender } = render(<ComputerWorkspace {...view} />);
  rerender(
    <ComputerWorkspace
      {...view}
      selection={{ ...view.selection, parentMessageId: "later" }}
      openRequest={3}
    />,
  );
  fireEvent.click(screen.getByRole("tab", { name: "Subagents" }));
  expect(screen.getByText("List for earlier")).toBeVisible();
});

it("lists the siblings from an earlier turn when a later turn opens its child, even after its tab closes", () => {
  mockChildParents.sa_idor_full_identifier = "earlier";
  render(
    <ComputerWorkspace
      {...props}
      selection={{
        ...subagents,
        parentMessageId: "later",
        selectedSubagentId: "sa_idor_full_identifier",
      }}
      openRequest={2}
    />,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Close Validate IDOR tab" }),
  );
  fireEvent.click(screen.getByRole("tab", { name: "Subagents" }));
  expect(screen.getByText("List for earlier")).toBeVisible();
});

it("opens a later turn's short handle in its own tab instead of an earlier child with that handle", () => {
  mockResolveHandles = false;
  const open = (parentMessageId: string, selectedSubagentId: string) => ({
    ...props,
    selection: { ...subagents, parentMessageId, selectedSubagentId },
  });
  const { rerender } = render(
    <ComputerWorkspace
      {...open("earlier", "sa_idor_full_identifier")}
      openRequest={2}
    />,
  );
  rerender(
    <ComputerWorkspace {...open("later", "sa_idor_ful")} openRequest={3} />,
  );
  const childTabs = screen.getAllByRole("tab", { name: "Validate IDOR" });
  expect(childTabs).toHaveLength(2);
  expect(childTabs[1]).toHaveAttribute("aria-selected", "true");
  expect(screen.getByText("Transcript sa_idor_ful")).toBeVisible();
});

it("keeps one turn's unresolved handle tab separate from the same handle in a later turn", () => {
  mockResolveHandles = false;
  const open = (parentMessageId: string) => ({
    ...props,
    selection: {
      ...subagents,
      parentMessageId,
      selectedSubagentId: "sa_idor_ful",
    },
  });
  const { rerender } = render(
    <ComputerWorkspace {...open("earlier")} openRequest={2} />,
  );
  rerender(<ComputerWorkspace {...open("later")} openRequest={3} />);
  const childTabs = screen.getAllByRole("tab", { name: "Validate IDOR" });
  expect(childTabs).toHaveLength(2);
  expect(childTabs[0]).toHaveAttribute("aria-selected", "false");
  expect(childTabs[1]).toHaveAttribute("aria-selected", "true");
});

it("gives a later turn's handle its own tab after an earlier turn's handle resolved", () => {
  mockTurnHandles["earlier:sa_idor_ful"] = "sa_idor_full_identifier";
  mockTurnHandles["later:sa_idor_ful"] = "sa_idor_full_other";
  mockChildParents.sa_idor_full_identifier = "earlier";
  mockChildParents.sa_idor_full_other = "later";
  const open = (parentMessageId: string) => ({
    ...props,
    selection: {
      ...subagents,
      parentMessageId,
      selectedSubagentId: "sa_idor_ful",
    },
  });
  const { rerender } = render(
    <ComputerWorkspace {...open("earlier")} openRequest={2} />,
  );
  rerender(<ComputerWorkspace {...open("later")} openRequest={3} />);
  const childTabs = screen.getAllByRole("tab", { name: "Validate IDOR" });
  expect(childTabs).toHaveLength(2);
  expect(
    childTabs.filter((tab) => tab.getAttribute("aria-selected") === "true"),
  ).toEqual([childTabs[1]]);
  expect(
    screen.getByText("Transcript sa_idor_full_identifier"),
  ).toBeInTheDocument();
  expect(screen.getByText("Transcript sa_idor_full_other")).toBeVisible();
});

it("shows an opened subagent on phones with ways back to the list and to close it", () => {
  mockPhone = true;
  const view = {
    ...props,
    selection: { ...subagents, selectedSubagentId: "sa_idor_full_identifier" },
    openRequest: 2,
  };
  const { rerender } = render(<ComputerWorkspace {...view} />);
  expect(
    screen.getByRole("heading", { name: "Validate IDOR" }),
  ).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Back to Subagents" }));
  expect(screen.getByRole("tab", { name: "Subagents" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(
    screen.queryByRole("tab", { name: "Validate IDOR" }),
  ).not.toBeInTheDocument();

  // Reopen it, then close the tab from the panel without canceling the run.
  rerender(<ComputerWorkspace {...view} openRequest={3} />);
  fireEvent.click(screen.getByRole("button", { name: "Close tab" }));
  expect(screen.queryByText(/Transcript/)).not.toBeInTheDocument();
  expect(screen.getByRole("tab", { name: "Subagents" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  expect(global.fetch).not.toHaveBeenCalled();
});

it("skips chat-file scanning while closed and disables saved-file queries outside Files and captured previews", () => {
  const collectSpy = jest.mocked(collectChatFiles);
  collectSpy.mockClear();

  const { rerender } = render(
    <ComputerWorkspace {...props} open={false} selection={activity} />,
  );
  expect(collectSpy).not.toHaveBeenCalled();
  expect(mockSavedQuery.mock.calls.every(([, args]) => args === "skip")).toBe(
    true,
  );

  // Opening on Activity scans once for sidebar affordances but keeps saved-files skipped.
  rerender(<ComputerWorkspace {...props} open selection={activity} />);
  expect(collectSpy).toHaveBeenCalledTimes(1);
  expect(mockSavedQuery.mock.calls.every(([, args]) => args === "skip")).toBe(
    true,
  );

  // Switching to Files enables the saved-file query; returning to Activity skips it again.
  fireEvent.click(screen.getByRole("tab", { name: "Files" }));
  expect(mockSavedQuery).toHaveBeenLastCalledWith(
    expect.anything(),
    { chatId: "chat" },
    { initialNumItems: 14 },
  );

  fireEvent.click(screen.getByRole("tab", { name: "Activity" }));
  expect(mockSavedQuery).toHaveBeenLastCalledWith(expect.anything(), "skip", {
    initialNumItems: 14,
  });

  // Opening an older saved captured preview and switching back to Activity
  // must keep saved-file loading enabled so the mounted preview isn't dropped.
  mockSavedPage = {
    results: [
      {
        id: "older-saved",
        role: "assistant",
        fileDetails: [
          {
            fileId: "file-saved",
            name: "evidence.pdf",
            mediaType: "application/pdf",
            sizeBytes: 128,
          },
        ],
      },
    ],
    status: "Exhausted",
    loadMore: () => {},
  };
  fireEvent.click(screen.getByRole("tab", { name: "Files" }));
  fireEvent.click(
    within(
      screen.getByRole("navigation", { name: "Files in this chat" }),
    ).getByRole("button", { name: /evidence\.pdf/ }),
  );
  expect(screen.getByRole("tab", { name: "evidence.pdf" })).toHaveAttribute(
    "aria-selected",
    "true",
  );

  fireEvent.click(screen.getByRole("tab", { name: "Activity" }));
  expect(mockSavedQuery).toHaveBeenLastCalledWith(
    expect.anything(),
    { chatId: "chat" },
    { initialNumItems: 14 },
  );

  // Closing the captured preview while on Activity disables saved loading again.
  fireEvent.click(
    screen.getByRole("button", { name: "Close evidence.pdf tab" }),
  );
  expect(mockSavedQuery).toHaveBeenLastCalledWith(expect.anything(), "skip", {
    initialNumItems: 14,
  });
});

it("restores an exact Activity tool execution by toolCallId across cold message hydration", () => {
  const toolMessages = [
    {
      id: "m1",
      role: "assistant" as const,
      parts: [
        {
          type: "tool-shell",
          toolCallId: "tc-first",
          state: "output-available",
          input: { command: "echo first" },
          output: { output: "first\n" },
        },
        {
          type: "tool-shell",
          toolCallId: "tc-second",
          state: "output-available",
          input: { command: "echo second" },
          output: { output: "second\n" },
        },
      ],
    },
  ];
  const onWorkspaceStateChange = jest.fn();
  const initialWorkspaceState = {
    open: true as const,
    updatedAt: 1,
    activeTab: "activity",
    activityToolCallId: "tc-first",
    activityIndex: 0,
  };

  // Before messages hydrate on cold reload, stay quiet rather than flashing empty activity.
  const { rerender } = render(
    <ComputerWorkspace
      {...props}
      messages={[]}
      selection={null}
      openRequest={2}
      initialWorkspaceState={initialWorkspaceState}
      onWorkspaceStateChange={onWorkspaceStateChange}
      renderActivity={(content) => (
        <div data-testid="restored-activity">
          {content?.toolCallId ?? "none"}
        </div>
      )}
    />,
  );
  expect(
    screen.queryByText("Agent activity appears here when tools run."),
  ).not.toBeInTheDocument();

  // Once messages arrive, lock onto the exact saved toolCallId (not the latest tool).
  rerender(
    <ComputerWorkspace
      {...props}
      messages={toolMessages as any}
      selection={null}
      openRequest={2}
      initialWorkspaceState={initialWorkspaceState}
      onWorkspaceStateChange={onWorkspaceStateChange}
      renderActivity={(content) => (
        <div data-testid="restored-activity">
          {content?.toolCallId ?? "none"}
        </div>
      )}
    />,
  );
  expect(screen.getByTestId("restored-activity")).toHaveTextContent("tc-first");
  expect(onWorkspaceStateChange).toHaveBeenLastCalledWith(
    expect.objectContaining({
      activeTab: "activity",
      activityToolCallId: "tc-first",
      activityIndex: 0,
    }),
  );
});

it("restores Files tab at Workspace source and exact directory path without clobbering on initial openRequest", async () => {
  (global.fetch as jest.Mock).mockResolvedValue({
    ok: true,
    json: async () => ({
      path: "recon/nmap",
      entries: [],
      total: 0,
      nextOffset: null,
    }),
  });
  const onWorkspaceStateChange = jest.fn();
  const { rerender } = render(
    <ComputerWorkspace
      {...props}
      selection={null}
      openRequest={4}
      initialWorkspaceState={{
        open: true,
        updatedAt: 1,
        activeTab: "files",
        filesSource: "workspace",
        workspacePath: "recon/nmap",
        workspaceTree: false,
        workspaceGrid: true,
      }}
      onWorkspaceStateChange={onWorkspaceStateChange}
    />,
  );

  expect(screen.getByRole("tab", { name: "Files" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  const fileSources = screen.getByRole("group", { name: "File sources" });
  expect(
    within(fileSources).getByRole("button", { name: "Workspace" }),
  ).toHaveAttribute("aria-pressed", "true");
  await waitFor(() =>
    expect(global.fetch).toHaveBeenCalledWith(
      "/api/workspace-files",
      expect.objectContaining({
        body: expect.stringContaining('"path":"recon/nmap"'),
      }),
    ),
  );
  expect(onWorkspaceStateChange).toHaveBeenLastCalledWith(
    expect.objectContaining({
      activeTab: "files",
      filesSource: "workspace",
      workspacePath: "recon/nmap",
      workspaceTree: false,
      workspaceGrid: true,
    }),
  );

  // A subsequent explicit Files openRequest still returns to This chat.
  rerender(
    <ComputerWorkspace
      {...props}
      selection={files}
      openRequest={5}
      initialWorkspaceState={{
        open: true,
        updatedAt: 1,
        activeTab: "files",
        filesSource: "workspace",
        workspacePath: "recon/nmap",
        workspaceTree: false,
        workspaceGrid: true,
      }}
      onWorkspaceStateChange={onWorkspaceStateChange}
    />,
  );
  expect(screen.getByRole("button", { name: "This chat" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
});

it("does not re-emit workspace persistence on streaming chunks for the same active tool", () => {
  const onWorkspaceStateChange = jest.fn();
  const makeStreamingMessages = (chunkCount: number): ChatMessage[] => [
    {
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "tool-run_terminal_cmd",
          toolCallId: "tc-stream",
          state: "input-available",
          input: { command: "tail -f log" },
        } as any,
        ...Array.from({ length: chunkCount }, (_, i) => ({
          type: "data-terminal",
          data: { toolCallId: "tc-stream", terminal: `line ${i}\n` },
        })),
      ],
    } as ChatMessage,
  ];

  const { rerender } = render(
    <ComputerWorkspace
      {...props}
      messages={makeStreamingMessages(1)}
      selection={null}
      onWorkspaceStateChange={onWorkspaceStateChange}
    />,
  );
  expect(onWorkspaceStateChange).toHaveBeenCalledTimes(1);

  for (let chunk = 2; chunk <= 6; chunk += 1) {
    rerender(
      <ComputerWorkspace
        {...props}
        messages={makeStreamingMessages(chunk)}
        selection={null}
        onWorkspaceStateChange={onWorkspaceStateChange}
      />,
    );
  }

  expect(onWorkspaceStateChange).toHaveBeenCalledTimes(1);
});

it("reuses extracted activityExecutions for default latest activity without re-scanning messages", () => {
  jest.mocked(extractAllSidebarContent).mockClear();
  jest.mocked(extractSidebarContentFromMessage).mockClear();
  const messages: ChatMessage[] = [
    {
      id: "assistant-1",
      role: "assistant",
      parts: [
        {
          type: "tool-run_terminal_cmd",
          toolCallId: "tc-first",
          state: "output-available",
          input: { command: "echo first-cmd" },
          output: { stdout: "first-cmd\n" },
        } as any,
      ],
    } as ChatMessage,
    {
      id: "assistant-2",
      role: "assistant",
      parts: [
        {
          type: "tool-run_terminal_cmd",
          toolCallId: "tc-second",
          state: "output-available",
          input: { command: "echo latest-cmd" },
          output: { stdout: "latest-cmd\n" },
        } as any,
      ],
    } as ChatMessage,
    {
      id: "assistant-3",
      role: "assistant",
      parts: [{ type: "text", text: "Done." } as any],
    } as ChatMessage,
  ];

  render(
    <ComputerWorkspace
      {...props}
      messages={messages}
      selection={null}
      renderActivity={(content) => (
        <p data-testid="active-tool">{content?.toolCallId ?? "none"}</p>
      )}
    />,
  );
  expect(screen.getByTestId("active-tool")).toHaveTextContent("tc-second");
  expect(extractAllSidebarContent).toHaveBeenCalledTimes(1);
  expect(extractSidebarContentFromMessage).not.toHaveBeenCalled();
});
