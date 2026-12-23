import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  LiveWorkspaceFilesPanel as WorkspaceFilesPanel,
  WorkspaceFilesPanel as FilesPanel,
} from "../WorkspaceFilesPanel";
import { downloadFile } from "@/lib/utils/file-download";
import {
  DESKTOP_BINARY_SAVE_LIMIT,
  DESKTOP_SAVE_LIMIT_MESSAGE,
} from "@/lib/utils/file-save-limits";
let mockNative = false;

jest.mock("../ComputerCodeBlock", () => ({
  ComputerCodeBlock: ({ children }: { children: string }) => (
    <pre>{children}</pre>
  ),
}));

jest.mock("../AllFilesDialog", () => ({
  AllFilesDialog: () => <div>Saved artifacts dialog</div>,
}));
jest.mock("../ChatFilesPanel", () => ({ ChatFilesPanel: () => null }));
let mockLocalConnections: unknown[] = [];
const mockDesktop = { enabled: false, taskWindows: false, dockBadge: false };
const mockRecordDesktopAction = jest.fn();
const mockRevealFileInDir = jest.fn();
jest.mock("../../contexts/GlobalState", () => ({
  useGlobalState: () => ({
    sandboxPreference: "desktop-environment:qa",
    desktopEnvironmentId: "qa",
    localConnections: mockLocalConnections,
  }),
}));
jest.mock("@/app/contexts/DesktopWorkflow", () => ({
  useDesktopWorkflow: () => mockDesktop,
  recordDesktopAction: (...args: unknown[]) => mockRecordDesktopAction(...args),
  openTaskWindow: jest.fn(),
}));
jest.mock("@/lib/utils/file-download", () => ({ downloadFile: jest.fn() }));
jest.mock("../../hooks/useTauri", () => ({
  isTauriEnvironment: () => mockNative,
  revealFileInDir: (...args: unknown[]) => mockRevealFileInDir(...args),
}));

const fetchMock = jest.fn();
const response = (data: unknown, ok = true) => ({ ok, json: async () => data });
const listing = (entries: unknown[]) => ({
  state: "running",
  sandboxId: "owned",
  entries,
  total: entries.length,
  nextOffset: null,
});
const folder = { name: "reports", kind: "directory", size: 0, modified: 1000 };
const file = { name: "report.txt", kind: "file", size: 5, modified: 1000 };
beforeEach(() => {
  mockNative = false;
  mockDesktop.enabled = false;
  mockLocalConnections = [];
  mockRecordDesktopAction.mockReset();
  mockRevealFileInDir.mockReset();
  global.fetch = fetchMock;
  fetchMock.mockReset();
  (downloadFile as jest.Mock).mockReset();
});

describe("workspace file context menu", () => {
  const thisDesktop = {
    connectionId: "owned",
    environmentId: "qa",
    isDesktop: true,
  };
  const writeText = jest.fn();
  const revealItem = () =>
    screen.queryByRole("menuitem", { name: /Reveal in Finder|Show in folder/ });
  const openMenu = async (view?: string) => {
    if (view) fireEvent.click(screen.getByRole("button", { name: view }));
    const target = await screen.findByRole("button", {
      name: "Preview report.txt",
    });
    return fireEvent.contextMenu(target, { clientX: 20, clientY: 30 });
  };

  beforeEach(() => {
    mockDesktop.enabled = true;
    mockNative = true;
    writeText.mockReset().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    fetchMock.mockImplementation(async (_url, options) =>
      JSON.parse(options.body).action === "download"
        ? response({
            data: btoa("hello"),
            size: 5,
            revision: "r1",
            sandboxId: "owned",
          })
        : response({ ...listing([file, folder]), root: "/Users/qa/work" }),
    );
  });

  it.each(["Tree view", "List view", "Grid view"])(
    "copies the absolute path, downloads, and reveals a file on this Desktop in %s",
    async (view) => {
      mockLocalConnections = [thisDesktop];
      (downloadFile as jest.Mock).mockResolvedValue({ outcome: "saved" });
      render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);

      expect(await openMenu(view)).toBe(false);
      expect(mockRecordDesktopAction).toHaveBeenCalledWith("file_menu");
      fireEvent.click(
        await screen.findByRole("menuitem", { name: "Copy path" }),
      );
      await waitFor(() =>
        expect(writeText).toHaveBeenCalledWith("/Users/qa/work/report.txt"),
      );

      await openMenu();
      fireEvent.click(
        await screen.findByRole("menuitem", { name: "Download" }),
      );
      await waitFor(() =>
        expect(downloadFile).toHaveBeenCalledWith(
          expect.objectContaining({ filename: "report.txt" }),
        ),
      );

      await openMenu();
      fireEvent.click(revealItem()!);
      expect(mockRevealFileInDir).toHaveBeenCalledWith(
        "/Users/qa/work/report.txt",
      );
    },
  );

  it.each([
    [
      "another computer's connection",
      { connectionId: "other" },
      true,
      undefined,
    ],
    [
      "a connection that is not this Desktop",
      { isDesktop: false },
      true,
      undefined,
    ],
    ["the browser", {}, false, undefined],
    ["Cloud", {}, true, "cloud"],
  ])(
    "never offers Reveal for %s",
    async (_case, connection, native, environment) => {
      mockNative = native;
      mockLocalConnections = [{ ...thisDesktop, ...connection }];
      render(
        <WorkspaceFilesPanel
          chatId="chat"
          messages={[]}
          environment={environment}
        />,
      );
      await openMenu();
      expect(
        await screen.findByRole("menuitem", { name: "Copy path" }),
      ).toBeInTheDocument();
      expect(revealItem()).not.toBeInTheDocument();
    },
  );

  it.each(["Tree view", "List view", "Grid view"])(
    "returns focus to the file control after a context menu closes in %s",
    async (view) => {
      render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
      await screen.findByRole("button", { name: "Preview report.txt" });
      fireEvent.click(screen.getByRole("button", { name: view }));
      // Each view renders its own file control; query it after switching.
      const target = await screen.findByRole("button", {
        name: "Preview report.txt",
      });
      fireEvent.contextMenu(target, { clientX: 20, clientY: 30 });
      const menu = await screen.findByRole("menu");

      fireEvent.keyDown(menu, { key: "Escape" });
      await waitFor(() =>
        expect(screen.queryByRole("menu")).not.toBeInTheDocument(),
      );
      expect(target).toBeInTheDocument();
      expect(target).toHaveFocus();
    },
  );

  it("keeps the native menu for folders", async () => {
    render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
    fireEvent.click(screen.getByRole("button", { name: "List view" }));
    expect(
      fireEvent.contextMenu(
        await screen.findByRole("button", { name: "Open folder reports" }),
      ),
    ).toBe(true);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("keeps the native menu when the Desktop workflow is off", async () => {
    mockDesktop.enabled = false;
    render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
    expect(await openMenu("List view")).toBe(true);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(mockRecordDesktopAction).not.toHaveBeenCalled();
  });
});

it("navigates, searches and refreshes the pinned live workspace, then previews escaped text", async () => {
  fetchMock.mockImplementation(async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.action === "preview")
      return response({
        state: "running",
        sandboxId: "owned",
        data: btoa("<script>alert(1)</script>"),
        size: 25,
      });
    return response(listing(body.path === "reports" ? [file] : [folder]));
  });
  await act(async () => {
    render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
  });
  fireEvent.click(screen.getByRole("button", { name: "List view" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Open folder reports" }),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Preview report.txt" }),
  );
  expect(await screen.findByText("<script>alert(1)</script>")).toBeVisible();
  expect(document.querySelector("script")).toBeNull();
  fireEvent.change(screen.getByLabelText("Search this folder"), {
    target: { value: "report" },
  });
  await waitFor(() =>
    expect(JSON.parse(fetchMock.mock.calls.at(-1)[1].body)).toMatchObject({
      path: "reports",
      search: "report",
      sandboxId: "owned",
    }),
  );
  fireEvent.click(screen.getByLabelText("Refresh workspace files"));
  await screen.findByRole("button", { name: "Preview report.txt" });
  fireEvent.click(screen.getByRole("button", { name: "Parent folder" }));
  expect(
    await screen.findByRole("button", { name: "Open folder reports" }),
  ).toBeVisible();
});

it("reconnects after reopening Files when Desktop replaces a fenced connection", async () => {
  fetchMock
    .mockResolvedValueOnce(response({ ...listing([file]), sandboxId: "old" }))
    .mockResolvedValueOnce(
      response({ error: "desktop_stop_unconfirmed" }, false),
    )
    .mockResolvedValueOnce(
      response({
        ...listing([{ ...file, name: "reconnected.txt" }]),
        sandboxId: "new",
      }),
    );
  const { rerender } = render(<FilesPanel chatId="chat" messages={[]} />);
  fireEvent.click(screen.getByRole("button", { name: "Workspace" }));
  await screen.findByRole("button", { name: "Preview report.txt" });
  fireEvent.click(
    screen.getByRole("button", { name: "Refresh workspace files" }),
  );
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Quit and reopen HackerAI Desktop, then close and reopen Workspace Files.",
  );

  rerender(<FilesPanel chatId="chat" messages={[]} openRequest={1} />);
  fireEvent.click(screen.getByRole("button", { name: "Workspace" }));
  expect(
    await screen.findByRole("button", { name: "Preview reconnected.txt" }),
  ).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(
    fetchMock.mock.calls.map(
      ([, request]) => JSON.parse(request.body).sandboxId,
    ),
  ).toEqual([undefined, "old", undefined]);
});

it("explains a generic local reader failure", async () => {
  fetchMock.mockResolvedValue(
    response({ error: "local_reader_unavailable" }, false),
  );
  await act(async () => {
    render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
  });
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Local browsing requires Python 3 on this connected Mac or Linux environment.",
  );
});

it("offers explicit resume for a paused workspace and keeps saved artifacts accessible", async () => {
  fetchMock
    .mockResolvedValueOnce(response({ state: "paused", sandboxId: "owned" }))
    .mockResolvedValueOnce(response(listing([file])));
  await act(async () => {
    render(
      <WorkspaceFilesPanel
        chatId="chat"
        messages={[
          { id: "saved", fileDetails: [{ name: "report.txt", sizeBytes: 5 }] },
        ]}
      />,
    );
  });
  fireEvent.click(screen.getByRole("button", { name: "List view" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Resume workspace" }),
  );
  expect(
    await screen.findByRole("button", { name: "Preview report.txt" }),
  ).toBeVisible();
  expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toMatchObject({
    action: "resume",
    sandboxId: "owned",
  });
  fireEvent.click(screen.getByRole("button", { name: "Saved chat files (1)" }));
  expect(screen.getByText("Saved artifacts dialog")).toBeVisible();
});

it("recovers a disconnected listing by refresh without displaying stale entries", async () => {
  fetchMock
    .mockResolvedValueOnce(response(listing([file])))
    .mockResolvedValueOnce(response({ error: "workspace_unavailable" }, false))
    .mockResolvedValueOnce(response(listing([folder])));
  await act(async () => {
    render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
  });
  fireEvent.click(screen.getByRole("button", { name: "List view" }));
  await screen.findByRole("button", { name: "Preview report.txt" });
  fireEvent.click(screen.getByLabelText("Refresh workspace files"));
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "Workspace unavailable",
  );
  expect(
    screen.queryByRole("button", { name: "Preview report.txt" }),
  ).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText("Refresh workspace files"));
  expect(
    await screen.findByRole("button", { name: "Open folder reports" }),
  ).toBeVisible();
});

it("aborts an in-flight preview when navigating away and never displays its late result", async () => {
  let resolvePreview: (value: unknown) => void = () => {};
  fetchMock.mockImplementation(async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.action === "preview")
      return new Promise((resolve) => {
        resolvePreview = resolve;
      });
    return response(listing(body.path === "reports" ? [file] : [folder]));
  });
  await act(async () => {
    render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
  });
  fireEvent.click(screen.getByRole("button", { name: "List view" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Open folder reports" }),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Preview report.txt" }),
  );
  fireEvent.click(screen.getByLabelText("Parent folder"));
  await screen.findByRole("button", { name: "Open folder reports" });
  await act(async () =>
    resolvePreview(response({ data: btoa("OLD PREVIEW") })),
  );
  expect(screen.queryByText("OLD PREVIEW")).not.toBeInTheDocument();
});

it.each(["Tree view", "List view", "Grid view"])(
  "explains size limits only on affected files in %s",
  async (view) => {
    fetchMock.mockResolvedValue(
      response(
        listing([
          file,
          { ...file, name: "large.txt", size: 300 * 1024 },
          { ...file, name: "huge.txt", size: 51 * 1024 * 1024 },
        ]),
      ),
    );
    render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
    await screen.findByRole("button", { name: "Preview report.txt" });
    fireEvent.click(screen.getByRole("button", { name: view }));
    expect(
      await screen.findByText("Too large to preview · Download available"),
    ).toBeVisible();
    expect(screen.getByText("Exceeds 50 MB download limit")).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Download large.txt" }),
    ).toBeEnabled();
    expect(
      screen.getByRole("button", { name: "Download huge.txt" }),
    ).toBeDisabled();
    expect(screen.queryByText(/Preview ≤256 KB/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Live files can change/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Workspace details" }));
    expect(await screen.findByText(/Live files can change/)).toBeVisible();
  },
);

it("keeps refresh and layout choices usable through the compact file menu", async () => {
  fetchMock.mockResolvedValue(response(listing([file])));
  render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
  await screen.findByRole("button", { name: "Preview report.txt" });
  expect(
    screen.queryByRole("button", { name: /Saved chat files/ }),
  ).not.toBeInTheDocument();
  const openOptions = async () => {
    fireEvent.keyDown(screen.getByRole("button", { name: "File options" }), {
      key: "Enter",
    });
    return await screen.findByRole("menu");
  };
  const menu = await openOptions();
  fireEvent.keyDown(menu, { key: "Escape" });
  await waitFor(() =>
    expect(screen.queryByRole("menu")).not.toBeInTheDocument(),
  );
  expect(
    screen.getByRole("button", { name: "Preview report.txt" }),
  ).toBeVisible();
  await openOptions();
  fireEvent.click(
    screen.getByRole("menuitemradio", { name: "List", exact: true }),
  );
  expect(
    await screen.findByRole("textbox", { name: "Search this folder" }),
  ).toBeVisible();
  await openOptions();
  expect(
    screen.getByRole("menuitemradio", { name: "List", exact: true }),
  ).toHaveAttribute("aria-checked", "true");
  fetchMock.mockResolvedValue(response(listing([folder])));
  fireEvent.click(screen.getByRole("menuitem", { name: "Refresh files" }));
  expect(
    await screen.findByRole("button", { name: "Open folder reports" }),
  ).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Preview report.txt" }),
  ).not.toBeInTheDocument();
  await openOptions();
  fireEvent.click(screen.getByRole("menuitemradio", { name: "Folder tree" }));
  expect(
    await screen.findByRole("navigation", { name: "Workspace file tree" }),
  ).toBeVisible();
});

it("passes exact chunked binary bytes to native Save and preserves cancellation", async () => {
  mockNative = true;
  const bytes = new Uint8Array([0x50, 0x4b, 0xff, 0x00]);
  (downloadFile as jest.Mock).mockResolvedValue({ outcome: "canceled" });
  fetchMock.mockImplementation(async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.action !== "download")
      return response(
        listing([{ ...file, name: "export.zip", size: bytes.length }]),
      );
    const offset = body.byteOffset ?? 0;
    return response({
      data: btoa(String.fromCharCode(...bytes.slice(offset, offset + 2))),
      size: bytes.length,
      revision: "zip-v1",
      sandboxId: "owned",
      nextByteOffset: offset === 0 ? 2 : null,
    });
  });
  render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Download export.zip" }),
  );
  await waitFor(() =>
    expect(downloadFile).toHaveBeenCalledWith({
      filename: "export.zip",
      content: bytes,
    }),
  );
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it.each([
  [
    "a rejected read",
    response({ error: "file_changed" }, false),
    /The file changed during download/,
  ],
  [
    "a read the server rejects as too large",
    response({ error: "file_too_large" }, false),
    /This file exceeds the limit for this action/,
  ],
  [
    "a status without bytes",
    response({ state: "disconnected", sandboxId: "owned" }),
    /This computer is disconnected/,
  ],
])(
  "explains %s without invoking the save",
  async (_case, downloadResponse, message) => {
    fetchMock.mockImplementation(async (_url, options) =>
      JSON.parse(options.body).action === "download"
        ? downloadResponse
        : response(listing([file])),
    );
    render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Download report.txt" }),
    );
    expect(await screen.findByText(message)).toBeVisible();
    expect(downloadFile).not.toHaveBeenCalled();
  },
);

it("starts a browser anchor download on the web instead of native Save", async () => {
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;
  URL.createObjectURL = jest.fn(() => "blob:live");
  URL.revokeObjectURL = jest.fn();
  const click = jest
    .spyOn(HTMLAnchorElement.prototype, "click")
    .mockImplementation(() => {});
  fetchMock.mockImplementation(async (_url, options) =>
    JSON.parse(options.body).action === "download"
      ? response({ data: btoa("hello"), size: 5, revision: "r1" })
      : response(listing([file])),
  );
  try {
    render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
    fireEvent.click(
      await screen.findByRole("button", { name: "Download report.txt" }),
    );
    await waitFor(() => expect(click).toHaveBeenCalledTimes(1));
    expect(downloadFile).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  } finally {
    click.mockRestore();
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
  }
});

it.each([
  [
    "a status without bytes",
    response({ state: "disconnected", sandboxId: "owned" }),
    /This computer is disconnected/,
  ],
  [
    "a rejected read",
    response({ error: "rate_limited" }, false),
    /Too many file requests/,
  ],
  [
    "an unsupported binary format",
    response({ data: btoa("\u0000\u0001"), size: 2, revision: "r1" }),
    /This binary file has no preview/,
  ],
])("explains a live preview of %s", async (_case, previewResponse, message) => {
  fetchMock.mockImplementation(async (_url, options) =>
    JSON.parse(options.body).action === "preview"
      ? previewResponse
      : response(listing([{ ...file, name: "notes" }])),
  );
  render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
  fireEvent.click(screen.getByRole("button", { name: "List view" }));
  fireEvent.click(await screen.findByRole("button", { name: "Preview notes" }));
  expect(await screen.findByText(message)).toBeVisible();
});

describe("Desktop binary Save limit", () => {
  const actions = () =>
    fetchMock.mock.calls.map(([, options]) => JSON.parse(options.body).action);

  it.each([
    ["Desktop at the exact limit", true, DESKTOP_BINARY_SAVE_LIMIT, true],
    ["Desktop one byte over", true, DESKTOP_BINARY_SAVE_LIMIT + 1, false],
    ["the browser over the Desktop limit", false, 30 * 1024 * 1024, true],
  ])(
    "decides from the listed size on %s before any transfer",
    async (_case, native, size, transfers) => {
      mockNative = native;
      fetchMock.mockImplementation(async (_url, options) =>
        JSON.parse(options.body).action === "download"
          ? response({ error: "file_changed" }, false)
          : response(listing([{ ...file, name: "dump.bin", size }])),
      );
      render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
      fireEvent.click(
        await screen.findByRole("button", { name: "Download dump.bin" }),
      );
      // The limit message, or the stubbed transfer's rejection, settles it.
      expect(await screen.findByRole("alert")).toHaveTextContent(
        transfers
          ? /The file changed during download/
          : DESKTOP_SAVE_LIMIT_MESSAGE,
      );
      expect(actions().includes("download")).toBe(transfers);
      expect(downloadFile).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      "the response reports a larger size",
      () =>
        response({
          data: btoa("chunk"),
          size: DESKTOP_BINARY_SAVE_LIMIT + 1,
          revision: "r1",
          nextByteOffset: 5,
        }),
    ],
    [
      "the server rejects the file as too large",
      () => response({ error: "file_too_large" }, false),
    ],
  ])(
    "uses the Desktop save limit after %s",
    async (_case, downloadResponse) => {
      mockNative = true;
      fetchMock.mockImplementation(async (_url, options) =>
        JSON.parse(options.body).action === "download"
          ? downloadResponse()
          : response(listing([{ ...file, name: "grew.log" }])),
      );
      render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
      fireEvent.click(
        await screen.findByRole("button", { name: "Download grew.log" }),
      );
      expect(await screen.findByRole("alert")).toHaveTextContent(
        DESKTOP_SAVE_LIMIT_MESSAGE,
      );
      expect(actions().filter((action) => action === "download")).toHaveLength(
        1,
      );
      expect(downloadFile).not.toHaveBeenCalled();
    },
  );
});

describe("a relay that rejected the request before dispatch", () => {
  const relayDown = () =>
    response({ error: "environment_disconnected", sandboxId: "conn-a" }, false);
  const bodies = () =>
    fetchMock.mock.calls.map(([, options]) => JSON.parse(options.body));
  const disconnected = () =>
    screen.queryByText(/This computer is disconnected/);
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());
  const advance = (ms: number) =>
    act(async () => {
      await jest.advanceTimersByTimeAsync(ms);
    });

  it("shows the disconnected state, then recovers the listing on the same connection", async () => {
    fetchMock
      .mockResolvedValueOnce(relayDown())
      .mockResolvedValueOnce(relayDown())
      .mockResolvedValue(response({ ...listing([file]), sandboxId: "conn-a" }));
    await act(async () => {
      render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
    });
    expect(disconnected()).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await advance(2_000);
    expect(disconnected()).toBeVisible();
    await advance(4_000);
    expect(
      await screen.findByRole("button", { name: "Preview report.txt" }),
    ).toBeVisible();
    expect(disconnected()).not.toBeInTheDocument();
    // The first request had no connection; every recheck pins the one the
    // server resolved for this owner.
    expect(bodies().map((body) => body.sandboxId)).toEqual([
      undefined,
      "conn-a",
      "conn-a",
    ]);
    expect(bodies().every((body) => body.action === "list")).toBe(true);
    await advance(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("stops at a changed connection instead of opening or retrying it", async () => {
    fetchMock
      .mockResolvedValueOnce(relayDown())
      .mockResolvedValue(response({ error: "workspace_changed" }, false));
    await act(async () => {
      render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
    });
    await advance(2_000);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The workspace changed",
    );
    await advance(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(bodies()[1]).toMatchObject({ action: "list", sandboxId: "conn-a" });
  });

  it("does not start an unpinned recheck when the rejection has no connection", async () => {
    fetchMock.mockResolvedValue(
      response({ error: "environment_disconnected" }, false),
    );
    await act(async () => {
      render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
    });
    expect(disconnected()).toBeVisible();
    await advance(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not recheck after another failure or after unmount", async () => {
    fetchMock.mockResolvedValueOnce(
      response({ error: "workspace_unavailable" }, false),
    );
    const first = render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
    await advance(0);
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Workspace unavailable",
    );
    await advance(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    first.unmount();

    fetchMock.mockReset();
    fetchMock.mockResolvedValue(relayDown());
    const second = render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
    await advance(0);
    expect(disconnected()).toBeVisible();
    second.unmount();
    await advance(120_000);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not replay a download that the relay rejected", async () => {
    mockNative = true;
    fetchMock.mockImplementation(async (_url, options) => {
      const body = JSON.parse(options.body);
      if (body.action === "download") return relayDown();
      return response(listing([file]));
    });
    await act(async () => {
      render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
    });
    fireEvent.click(
      await screen.findByRole("button", { name: "Download report.txt" }),
    );
    await advance(0);
    expect(disconnected()).toBeVisible();
    await advance(2_000);
    expect(
      await screen.findByRole("button", { name: "Download report.txt" }),
    ).toBeVisible();
    expect(bodies().map((body) => body.action)).toEqual([
      "list",
      "download",
      "list",
    ]);
    expect(downloadFile).not.toHaveBeenCalled();
  });
});

it("sends knownRevision on cached preview revisit and reuses cached bytes on unchanged response", async () => {
  const revision = "a".repeat(64);
  const previewRequests: Record<string, unknown>[] = [];
  fetchMock.mockImplementation(async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.action === "preview") {
      previewRequests.push(body);
      if (body.knownRevision === revision) {
        return response({
          state: "running",
          sandboxId: "owned",
          unchanged: true,
          size: 12,
          revision,
        });
      }
      return response({
        state: "running",
        sandboxId: "owned",
        data: btoa("cached notes"),
        size: 12,
        revision,
        nextByteOffset: null,
      });
    }
    return response(listing([file]));
  });

  render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Preview report.txt" }),
  );
  expect(await screen.findByText("cached notes")).toBeVisible();
  expect(previewRequests[0].knownRevision).toBeUndefined();

  // Close and reopen the same file: must send knownRevision and reuse cached bytes.
  fireEvent.click(screen.getByLabelText("Close file preview"));
  fireEvent.click(screen.getByRole("button", { name: "Preview report.txt" }));
  expect(await screen.findByText("cached notes")).toBeVisible();
  expect(previewRequests).toHaveLength(2);
  expect(previewRequests[1].knownRevision).toBe(revision);
});

it("consumes raw binary application/octet-stream Cloud downloads in a single request without base64 chunking", async () => {
  mockNative = true;
  const payload = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x00, 0xff]);
  (downloadFile as jest.Mock).mockResolvedValue({ outcome: "saved" });
  fetchMock.mockImplementation(async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.action === "download") {
      expect(options.headers.Accept).toBe(
        "application/octet-stream, application/json",
      );
      return {
        ok: true,
        status: 200,
        headers: new Headers({
          "content-type": "application/octet-stream",
          "content-length": String(payload.byteLength),
          "x-workspace-size": String(payload.byteLength),
          "x-workspace-sandbox-id": "owned",
        }),
        body: {
          getReader: () => {
            let sent = false;
            return {
              read: async () =>
                sent
                  ? { done: true }
                  : ((sent = true), { done: false, value: payload }),
              cancel: async () => {},
            };
          },
        },
      };
    }
    return response(
      listing([{ ...file, name: "archive.zip", size: payload.byteLength }]),
    );
  });

  render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Download archive.zip" }),
  );

  await waitFor(() =>
    expect(downloadFile).toHaveBeenCalledWith({
      filename: "archive.zip",
      content: payload,
    }),
  );
  // Only 1 list + 1 binary download request (no multi-chunk JSON polling).
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("maps mid-stream binary download read rejections to the file_changed error message", async () => {
  mockNative = true;
  fetchMock.mockImplementation(async (_url, options) => {
    const body = JSON.parse(options.body);
    if (body.action === "download") {
      return {
        ok: true,
        status: 200,
        headers: new Headers({
          "content-type": "application/octet-stream",
          "content-length": "6",
          "x-workspace-size": "6",
          "x-workspace-sandbox-id": "owned",
        }),
        body: {
          getReader: () => {
            let step = 0;
            return {
              read: async () => {
                if (step === 0) {
                  step = 1;
                  return { done: false, value: new Uint8Array([1, 2]) };
                }
                throw new TypeError("stream terminated unexpectedly");
              },
              cancel: async () => {},
            };
          },
        },
      };
    }
    return response(listing([{ ...file, name: "archive.zip", size: 6 }]));
  });

  render(<WorkspaceFilesPanel chatId="chat" messages={[]} />);
  fireEvent.click(
    await screen.findByRole("button", { name: "Download archive.zip" }),
  );

  expect(
    await screen.findByText(
      "The file changed during download. Try again after it finishes writing.",
    ),
  ).toBeVisible();
  expect(downloadFile).not.toHaveBeenCalled();
});
