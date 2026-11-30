import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { SWRConfig } from "swr";
import type { ReactNode } from "react";
import {
  useWorkspaceFilesEnabled,
  WorkspaceFilesShortcut,
} from "../ComputerPanelToggle";
import { useGlobalState } from "../../contexts/GlobalState";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";

jest.mock("../../contexts/GlobalState", () => ({ useGlobalState: jest.fn() }));
jest.mock("@/lib/analytics/client", () => ({
  captureQueuedAuthenticatedEvent: jest.fn(() => true),
}));
jest.mock("@/app/hooks/useTauri", () => ({ isTauriEnvironment: () => false }));
const mockConvex = { query: jest.fn() };
jest.mock("convex/react", () => ({
  useConvex: () => mockConvex,
  useConvexAuth: () => ({ isLoading: false, isAuthenticated: true }),
}));

const fetchMock = jest.fn();
const response = (status: number, enabled = false) => ({
  ok: status === 200,
  status,
  json: async () => ({ enabled }),
});
const tracked = (event: string) =>
  (captureQueuedAuthenticatedEvent as jest.Mock).mock.calls
    .filter(([call]) => call.event === event)
    .map(([call]) => call.properties);
function swrWrapper() {
  const cache = new Map();
  return function IsolatedSWR({ children }: { children: ReactNode }) {
    return (
      <SWRConfig value={{ provider: () => cache, dedupingInterval: 0 }}>
        {children}
      </SWRConfig>
    );
  };
}
function mountAvailability() {
  return renderHook(() => useWorkspaceFilesEnabled("chat"), {
    wrapper: swrWrapper(),
  });
}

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
  fetchMock.mockReset();
  global.fetch = fetchMock;
  openSidebar.mockClear();
  closeSidebar.mockClear();
  setSidebarOpen.mockClear();
  (captureQueuedAuthenticatedEvent as jest.Mock).mockClear();
  mockConvex.query.mockReset().mockResolvedValue({ page: [], isDone: true });
  mockPanel(false);
});
afterEach(() => {
  cleanup();
  jest.useRealTimers();
});

it.each([503, 429, "network"])(
  "recovers availability after a transient %s failure",
  async (failure) => {
    if (failure === "network")
      fetchMock.mockRejectedValueOnce(new Error("offline"));
    else fetchMock.mockResolvedValueOnce(response(failure as number));
    fetchMock.mockResolvedValue(response(200, true));
    const { result } = mountAvailability();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(result.current).toBe(false);
    await act(async () => {
      await jest.advanceTimersByTimeAsync(60_000);
    });
    expect(result.current).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  },
);

it.each([200, 403])(
  "keeps a valid disabled or unauthorized response (%s) hidden without retrying",
  async (status) => {
    fetchMock.mockResolvedValue(response(status));
    const { result } = mountAvailability();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(60_000);
    });
    expect(result.current).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  },
);

it("opens Files from the header every time, never closing the open panel, and reports exposure once per chat", async () => {
  fetchMock.mockResolvedValue(response(200, true));
  const { rerender } = render(<WorkspaceFilesShortcut chatId="chat" />, {
    wrapper: swrWrapper(),
  });
  await act(async () => {
    await jest.advanceTimersByTimeAsync(0);
  });
  const files = screen.getByRole("button", { name: "Open files" });
  expect(files).toHaveTextContent("Files");
  expect(tracked("workspace_files_header_exposed")).toEqual([
    { telemetry_version: 1, surface: "web" },
  ]);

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
  expect(tracked("workspace_files_header_clicked")).toEqual([
    { telemetry_version: 1, surface: "web" },
    { telemetry_version: 1, surface: "web" },
  ]);

  // Re-renders do not repeat exposure; another chat in the same header does.
  expect(tracked("workspace_files_header_exposed")).toHaveLength(1);
  rerender(<WorkspaceFilesShortcut chatId="other" />);
  await act(async () => {
    await jest.advanceTimersByTimeAsync(0);
  });
  expect(tracked("workspace_files_header_exposed")).toHaveLength(2);

  rerender(<WorkspaceFilesShortcut chatId="chat" />);
  await act(async () => {
    await jest.advanceTimersByTimeAsync(0);
  });
  expect(
    screen.getByRole("button", { name: "Open files" }),
  ).toBeInTheDocument();
  expect(tracked("workspace_files_header_exposed")).toHaveLength(2);
});

it.each([
  [200, "pro"],
  [403, "pro"],
  [403, "free"],
])(
  "keeps the header shortcut hidden and unreported for a disabled or unauthorized chat (%s, %s)",
  async (status, subscription) => {
    fetchMock.mockResolvedValue(response(status));
    mockPanel(false, { subscription });
    render(
      <WorkspaceFilesShortcut chatId="chat" messages={withWrittenFile} />,
      {
        wrapper: swrWrapper(),
      },
    );
    await act(async () => {
      await jest.advanceTimersByTimeAsync(0);
    });
    expect(
      screen.queryByRole("button", { name: "Open files" }),
    ).not.toBeInTheDocument();
    expect(captureQueuedAuthenticatedEvent).not.toHaveBeenCalled();
  },
);

it("stops retrying a persistent failure after two retries", async () => {
  fetchMock.mockResolvedValue(response(503));
  const { result } = mountAvailability();
  await act(async () => {
    await jest.advanceTimersByTimeAsync(120_000);
  });
  expect(result.current).toBe(false);
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it("hides Files for a Free text-only chat until the chat produces a file", async () => {
  fetchMock.mockResolvedValue(response(200, true));
  mockPanel(false, { subscription: "free" });
  const { rerender } = render(
    <WorkspaceFilesShortcut chatId="chat" messages={textOnly} />,
    { wrapper: swrWrapper() },
  );
  await settle();
  // The entire conversation is loaded, so no separate lookup is needed.
  expect(mockConvex.query).not.toHaveBeenCalled();
  expect(filesButton()).not.toBeInTheDocument();
  expect(tracked("workspace_files_header_exposed")).toEqual([]);

  rerender(<WorkspaceFilesShortcut chatId="chat" messages={withWrittenFile} />);
  expect(mockConvex.query).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Open files" }));
  expect(openSidebar).toHaveBeenLastCalledWith({
    kind: "workspace-files",
    chatId: "chat",
    toolCallId: "workspace-files:chat",
  });
  expect(tracked("workspace_files_header_exposed")).toHaveLength(1);
});

it("shows Files when a reopened Free chat has a saved file outside the loaded messages", async () => {
  fetchMock.mockResolvedValue(response(200, true));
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
    { wrapper: swrWrapper() },
  );
  await settle();
  expect(filesButton()).toBeInTheDocument();
  expect(
    mockConvex.query.mock.calls.map(([, args]) => args.paginationOpts.cursor),
  ).toEqual([null, "next"]);
});

it("keeps the shortcut usable when the optional saved-file lookup fails", async () => {
  fetchMock.mockResolvedValue(response(200, true));
  mockPanel(false, { subscription: "free" });
  mockConvex.query.mockRejectedValueOnce(new Error("temporarily unavailable"));
  const { rerender } = render(
    <WorkspaceFilesShortcut
      chatId="chat"
      messages={textOnly}
      hasOlderMessages
    />,
    { wrapper: swrWrapper() },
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
    fetchMock.mockResolvedValue(response(200, true));
    mockPanel(false, {
      subscription: "free",
      localConnections,
      sandboxPreference,
    });
    render(<WorkspaceFilesShortcut chatId="chat" messages={textOnly} />, {
      wrapper: swrWrapper(),
    });
    await settle();
    expect(!!filesButton()).toBe(visible);
  },
);

it("keeps Files visible for a paid text-only chat without a saved-file lookup", async () => {
  fetchMock.mockResolvedValue(response(200, true));
  render(
    <WorkspaceFilesShortcut
      chatId="chat"
      messages={textOnly}
      hasOlderMessages
    />,
    { wrapper: swrWrapper() },
  );
  await settle();
  expect(filesButton()).toBeInTheDocument();
  expect(mockConvex.query).not.toHaveBeenCalled();
});
