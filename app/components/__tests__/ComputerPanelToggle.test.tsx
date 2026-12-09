import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import {
  useWorkspaceFilesEnabled,
  WorkspaceFilesShortcut,
} from "../ComputerPanelToggle";
import { useGlobalState } from "../../contexts/GlobalState";

jest.mock("../../contexts/GlobalState", () => ({ useGlobalState: jest.fn() }));
const mockConvex = { query: jest.fn() };
let mockConvexAuthenticated = true;
jest.mock("convex/react", () => ({
  useConvex: () => mockConvex,
  useConvexAuth: () => ({
    isLoading: false,
    isAuthenticated: mockConvexAuthenticated,
  }),
}));

const fetchMock = jest.fn();

const openSidebar = jest.fn();
const closeSidebar = jest.fn();
const setSidebarOpen = jest.fn();
function mockPanel(sidebarOpen: boolean, state: Record<string, unknown> = {}) {
  (useGlobalState as jest.Mock).mockReturnValue({
    sidebarOpen,
    openSidebar,
    closeSidebar,
    setSidebarOpen,
    subscription: "pro",
    chatModeAccessResolved: true,
    sandboxPreference: "e2b",
    localConnections: [],
    ...state,
  });
}
const textOnly = [
  { id: "m1", role: "assistant", parts: [{ type: "text", text: "Hi" }] },
];
const withWrittenFile = [
  ...textOnly,
  {
    id: "m2",
    role: "assistant",
    parts: [
      {
        type: "tool-file",
        toolCallId: "t1",
        state: "output-available",
        input: { action: "write", path: "/work/notes.md", text: "# Notes" },
        output: {},
      },
    ],
  },
];
const olderSavedFile = {
  id: "m0",
  role: "assistant",
  fileDetails: [{ fileId: "f1", name: "report.pdf" }],
};
const mac = {
  connectionId: "mac",
  name: "Mac",
  isDesktop: false,
  osInfo: { platform: "darwin", arch: "arm64", release: "", hostname: "" },
  capabilities: { commands: true, pty: true },
};
const filesButton = () => screen.queryByRole("button", { name: "Open files" });
async function settle() {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(0);
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  mockConvexAuthenticated = true;
  fetchMock.mockReset();
  global.fetch = fetchMock;
  openSidebar.mockClear();
  closeSidebar.mockClear();
  setSidebarOpen.mockClear();
  mockConvex.query.mockReset().mockResolvedValue({ page: [], isDone: true });
  mockPanel(false);
});
afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

it("derives workspace files availability from chatId and auth without issuing GET probes", () => {
  const { result: enabledResult } = renderHook(() =>
    useWorkspaceFilesEnabled("chat"),
  );
  expect(enabledResult.current).toBe(true);

  const { result: missingChat } = renderHook(() =>
    useWorkspaceFilesEnabled(undefined),
  );
  expect(missingChat.current).toBe(false);

  mockConvexAuthenticated = false;
  const { result: signedOut } = renderHook(() =>
    useWorkspaceFilesEnabled("chat"),
  );
  expect(signedOut.current).toBe(false);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("opens Files from the header every time, never closing the open panel", async () => {
  const { rerender } = render(<WorkspaceFilesShortcut chatId="chat" />);
  const files = screen.getByRole("button", { name: "Open files" });
  expect(files).toHaveTextContent("Files");

  const filesSelection = {
    kind: "workspace-files",
    chatId: "chat",
    toolCallId: "workspace-files:chat",
  };
  fireEvent.click(files);
  expect(openSidebar).toHaveBeenLastCalledWith(filesSelection);
  // Already open (for example on Activity): activation still targets Files.
  mockPanel(true);
  rerender(<WorkspaceFilesShortcut chatId="chat" />);
  fireEvent.click(screen.getByRole("button", { name: "Open files" }));
  expect(openSidebar).toHaveBeenCalledTimes(2);
  expect(openSidebar).toHaveBeenLastCalledWith(filesSelection);
  expect(closeSidebar).not.toHaveBeenCalled();
  expect(setSidebarOpen).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each(["pro", "free"])(
  "keeps the header shortcut hidden when unauthenticated (%s)",
  (subscription) => {
    mockConvexAuthenticated = false;
    mockPanel(false, { subscription });
    render(<WorkspaceFilesShortcut chatId="chat" messages={withWrittenFile} />);
    expect(
      screen.queryByRole("button", { name: "Open files" }),
    ).not.toBeInTheDocument();
    expect(fetchMock).not.toHaveBeenCalled();
  },
);

it("hides Files for a Free text-only chat until the chat produces a file", async () => {
  mockPanel(false, { subscription: "free" });
  const { rerender } = render(
    <WorkspaceFilesShortcut chatId="chat" messages={textOnly} />,
  );
  await settle();
  // The entire conversation is loaded, so no separate lookup is needed.
  expect(mockConvex.query).not.toHaveBeenCalled();
  expect(filesButton()).not.toBeInTheDocument();

  rerender(<WorkspaceFilesShortcut chatId="chat" messages={withWrittenFile} />);
  expect(mockConvex.query).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open files" }));
  expect(openSidebar).toHaveBeenLastCalledWith({
    kind: "workspace-files",
    chatId: "chat",
    toolCallId: "workspace-files:chat",
  });
});

it("shows Files when a reopened Free chat has a saved file outside the loaded messages", async () => {
  mockPanel(false, { subscription: "free" });
  mockConvex.query
    .mockResolvedValueOnce({ page: [], continueCursor: "next", isDone: false })
    .mockResolvedValueOnce({
      page: [olderSavedFile],
      continueCursor: "older",
      isDone: false,
    });
  render(
    <WorkspaceFilesShortcut
      chatId="chat"
      messages={textOnly}
      hasOlderMessages
    />,
  );
  await settle();
  expect(filesButton()).toBeInTheDocument();
  expect(
    mockConvex.query.mock.calls.map(([, args]) => args.paginationOpts.cursor),
  ).toEqual([null, "next"]);
});

it("keeps the shortcut usable when the optional saved-file lookup fails", async () => {
  mockPanel(false, { subscription: "free" });
  mockConvex.query.mockRejectedValueOnce(new Error("temporarily unavailable"));
  const { rerender } = render(
    <WorkspaceFilesShortcut
      chatId="chat"
      messages={textOnly}
      hasOlderMessages
    />,
  );
  await settle();
  expect(mockConvex.query).toHaveBeenCalledTimes(1);
  expect(filesButton()).not.toBeInTheDocument();

  rerender(
    <WorkspaceFilesShortcut
      chatId="chat"
      messages={withWrittenFile}
      hasOlderMessages
    />,
  );
  expect(filesButton()).toBeInTheDocument();
  expect(mockConvex.query).toHaveBeenCalledTimes(1);
});

it.each([
  ["the selected connected local environment", [mac], "mac", true],
  [
    "a disconnected selection beside an unrelated one",
    [{ ...mac, connectionId: "other" }],
    "mac",
    false,
  ],
  [
    "a selected Windows environment",
    [{ ...mac, osInfo: { ...mac.osInfo, platform: "win32" } }],
    "mac",
    false,
  ],
])(
  "uses %s to decide Files for a Free text-only chat",
  async (_case, localConnections, sandboxPreference, visible) => {
    mockPanel(false, {
      subscription: "free",
      localConnections,
      sandboxPreference,
    });
    render(<WorkspaceFilesShortcut chatId="chat" messages={textOnly} />);
    await settle();
    expect(!!filesButton()).toBe(visible);
  },
);

it("keeps Files visible for a paid text-only chat without a saved-file lookup", async () => {
  render(
    <WorkspaceFilesShortcut
      chatId="chat"
      messages={textOnly}
      hasOlderMessages
    />,
  );
  await settle();
  expect(filesButton()).toBeInTheDocument();
  expect(mockConvex.query).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});
