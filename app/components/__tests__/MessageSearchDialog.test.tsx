import "@testing-library/jest-dom";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { useConvex } from "convex/react";
import { useState } from "react";
import { ChatLayoutListsProvider } from "@/app/contexts/ChatLayoutLists";
import { MessageSearchDialog } from "../MessageSearchDialog";

let mockDesktop = false;
jest.mock("@/app/contexts/DesktopWorkflow", () => ({
  useDesktopWorkflow: () => ({ enabled: mockDesktop }),
  recordDesktopAction: jest.fn(),
}));

const mockRouterPush = jest.fn();
const mockMarkChatNavigationStarted = jest.fn();

jest.mock("@/convex/_generated/api", () => ({
  api: {
    messages: { searchMessages: "messages.searchMessages" },
  },
}));

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { id: "user-1" } }),
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockRouterPush }),
}));

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    setChatSidebarOpen: jest.fn(),
    closeSidebar: jest.fn(),
  }),
  useGlobalStateActions: () => ({
    setChatSidebarOpen: jest.fn(),
    closeSidebar: jest.fn(),
    markChatNavigationStarted: mockMarkChatNavigationStarted,
  }),
}));

jest.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));

const mockUseChats = jest.fn(() => ({
  results: [],
  status: "Exhausted",
  loadMore: jest.fn(),
  isLoading: false,
}));

jest.mock("@/app/hooks/useChats", () => ({
  useChats: (shouldFetch?: boolean) => mockUseChats(shouldFetch),
}));

const originalIntersectionObserver = global.IntersectionObserver;

const makeSearchResult = (id: string, content: string) => ({
  id,
  chat_id: `chat-${id}`,
  content,
  created_at: Date.now(),
  match_type: "message" as const,
});

const runDebounce = async () => {
  await act(async () => {
    jest.advanceTimersByTime(300);
  });
};

describe("MessageSearchDialog", () => {
  beforeEach(() => {
    mockDesktop = false;
    jest.useFakeTimers();
    (useConvex().query as jest.Mock).mockReset();
    mockRouterPush.mockReset();
    mockMarkChatNavigationStarted.mockClear();
    mockUseChats.mockClear();
  });

  afterEach(() => {
    global.IntersectionObserver = originalIntersectionObserver;
    jest.useRealTimers();
  });

  it.each([{ isComposing: true }, { keyCode: 229 }])(
    "keeps search open for a composing Escape (%j)",
    (composition) => {
      function Search() {
        const [open, setOpen] = useState(true);
        return (
          <MessageSearchDialog isOpen={open} onClose={() => setOpen(false)} />
        );
      }

      render(<Search />);
      const input = screen.getByPlaceholderText("Search messages...");
      const dialog = screen.getByRole("dialog", { name: "Search Messages" });
      fireEvent.keyDown(input, { key: "Escape", ...composition });
      expect(dialog).toBeVisible();
      expect(input).toHaveFocus();

      fireEvent.keyDown(input, { key: "Escape" });
      expect(dialog).not.toBeInTheDocument();
    },
  );

  it("uses one-shot search and clears it when the dialog closes", async () => {
    const query = useConvex().query as jest.Mock;
    query.mockResolvedValue({ page: [], isDone: true, continueCursor: "" });

    const { rerender } = render(
      <MessageSearchDialog isOpen={true} onClose={jest.fn()} />,
    );

    fireEvent.change(screen.getByPlaceholderText("Search messages..."), {
      target: { value: "billing" },
    });
    await runDebounce();

    await waitFor(() => {
      expect(query).toHaveBeenCalledTimes(1);
    });
    expect(query).toHaveBeenCalledWith("messages.searchMessages", {
      searchQuery: "billing",
      paginationOpts: { numItems: 20, cursor: null },
    });

    rerender(<MessageSearchDialog isOpen={false} onClose={jest.fn()} />);
    rerender(<MessageSearchDialog isOpen={true} onClose={jest.fn()} />);

    expect(screen.getByPlaceholderText("Search messages...")).toHaveValue("");
    await runDebounce();
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("marks the chat navigation before starting a search-result route change", async () => {
    const query = useConvex().query as jest.Mock;
    query.mockResolvedValue({
      page: [
        {
          ...makeSearchResult("destination", "Find the destination"),
          chat_title: "Search destination",
        },
      ],
      isDone: true,
      continueCursor: "",
    });
    const onClose = jest.fn();
    mockRouterPush.mockImplementationOnce(() => {
      expect(mockMarkChatNavigationStarted).toHaveBeenCalledTimes(1);
    });
    render(<MessageSearchDialog isOpen={true} onClose={onClose} />);

    fireEvent.change(screen.getByPlaceholderText("Search messages..."), {
      target: { value: "destination" },
    });
    await runDebounce();
    fireEvent.click(await screen.findByText("Search destination"));

    expect(mockRouterPush).toHaveBeenCalledWith("/c/chat-destination");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("selects the matching message with the keyboard, ignoring IME and a pending query change", async () => {
    mockDesktop = true;
    (useConvex().query as jest.Mock).mockResolvedValue({
      page: [
        makeSearchResult("first", "demo"),
        { ...makeSearchResult("m#2", "demo"), chat_id: "second" },
      ],
      isDone: true,
      continueCursor: "",
    });
    render(<MessageSearchDialog isOpen onClose={jest.fn()} />);
    const field = screen.getByRole("combobox");
    fireEvent.change(field, { target: { value: "demo" } });
    await runDebounce();
    fireEvent.keyDown(field, { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1]).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.keyDown(field, { key: "Enter", isComposing: true });
    fireEvent.change(field, { target: { value: "next" } });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(mockRouterPush).not.toHaveBeenCalled();
    await runDebounce();
    fireEvent.keyDown(field, { key: "ArrowUp" });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(mockRouterPush).toHaveBeenCalledWith("/c/second#message=m%232");
  });

  it("opens a recent task and a search result from the keyboard in the web app", async () => {
    (useConvex().query as jest.Mock).mockResolvedValue({
      page: [makeSearchResult("one", "demo"), makeSearchResult("two", "demo")],
      isDone: true,
      continueCursor: "",
    });
    const chatList = {
      results: [
        { id: "newest", title: "Newest", update_time: Date.now() },
        { id: "older", title: "Older", update_time: Date.now() },
      ],
      status: "Exhausted" as const,
      loadMore: jest.fn(),
      isLoading: false,
    };
    const search = () => (
      <ChatLayoutListsProvider chatListData={chatList as any}>
        <MessageSearchDialog isOpen onClose={jest.fn()} />
      </ChatLayoutListsProvider>
    );
    const { unmount } = render(search());
    const field = screen.getByRole("combobox");
    // Enter still held from opening search must not open the first task.
    fireEvent.keyDown(field, { key: "Enter", repeat: true });
    expect(mockRouterPush).not.toHaveBeenCalled();
    fireEvent.keyDown(field, { key: "ArrowDown" });
    fireEvent.keyDown(field, { key: "Enter" });
    expect(mockRouterPush).toHaveBeenLastCalledWith("/c/older");
    unmount();

    render(search());
    fireEvent.change(screen.getByRole("combobox"), {
      target: { value: "demo" },
    });
    await runDebounce();
    expect(screen.getAllByRole("option")[0]).toHaveAttribute(
      "aria-selected",
      "true",
    );
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "ArrowDown" });
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    // Links to the matching message stay a Desktop feature.
    expect(mockRouterPush).toHaveBeenLastCalledWith("/c/chat-two");
  });

  it("leaves Desktop without the workflow as it was", () => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {},
    });
    try {
      render(<MessageSearchDialog isOpen onClose={jest.fn()} />);
      expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    } finally {
      Reflect.deleteProperty(window, "__TAURI_INTERNALS__");
    }
  });

  it("keeps a clipped search excerpt from splitting an emoji", async () => {
    const query = useConvex().query as jest.Mock;
    const prefix = `search ${"a".repeat(192)}`;
    query.mockResolvedValue({
      page: [makeSearchResult("emoji", `${prefix}😀tail`)],
      isDone: true,
      continueCursor: "",
    });

    render(<MessageSearchDialog isOpen={true} onClose={jest.fn()} />);
    fireEvent.change(screen.getByPlaceholderText("Search messages..."), {
      target: { value: "search" },
    });
    await runDebounce();

    expect(
      await screen.findByText("search", { selector: "mark" }),
    ).toBeVisible();
    expect(screen.getByText(`${"a".repeat(192)}...`)).toBeVisible();
  });

  it("isolates right-to-left titles in recent tasks and search results", async () => {
    const title = "בדיקת קבצים 42!";
    const chatList = {
      results: [{ id: "chat-rtl", title, update_time: Date.now() }],
      status: "Exhausted" as const,
      loadMore: jest.fn(),
      isLoading: false,
    };
    (useConvex().query as jest.Mock).mockResolvedValue({
      page: [{ ...makeSearchResult("rtl", "report 42"), chat_title: title }],
      isDone: true,
      continueCursor: "",
    });
    render(
      <ChatLayoutListsProvider chatListData={chatList as any}>
        <MessageSearchDialog isOpen={true} onClose={jest.fn()} />
      </ChatLayoutListsProvider>,
    );
    expect(screen.getByText(title)).toHaveAttribute("dir", "auto");

    fireEvent.change(screen.getByPlaceholderText("Search messages..."), {
      target: { value: "report" },
    });
    await runDebounce();
    expect(await screen.findByText(title)).toHaveAttribute("dir", "auto");
  });

  it("ignores stale results when the query changes", async () => {
    const query = useConvex().query as jest.Mock;
    let resolveFirstSearch!: (value: {
      page: ReturnType<typeof makeSearchResult>[];
      isDone: boolean;
      continueCursor: string;
    }) => void;
    const firstSearch = new Promise<{
      page: ReturnType<typeof makeSearchResult>[];
      isDone: boolean;
      continueCursor: string;
    }>((resolve) => {
      resolveFirstSearch = resolve;
    });

    query
      .mockImplementationOnce(() => firstSearch)
      .mockResolvedValueOnce({
        page: [makeSearchResult("new", "new result")],
        isDone: true,
        continueCursor: "",
      });

    render(<MessageSearchDialog isOpen={true} onClose={jest.fn()} />);
    const input = screen.getByPlaceholderText("Search messages...");

    fireEvent.change(input, { target: { value: "first" } });
    await runDebounce();
    await waitFor(() => expect(query).toHaveBeenCalledTimes(1));

    fireEvent.change(input, { target: { value: "second" } });
    await runDebounce();
    await waitFor(() => expect(screen.getByText("new result")).toBeVisible());

    await act(async () => {
      resolveFirstSearch({
        page: [makeSearchResult("stale", "stale result")],
        isDone: true,
        continueCursor: "",
      });
    });

    expect(screen.queryByText("stale result")).not.toBeInTheDocument();
    expect(screen.getByText("new result")).toBeVisible();
  });

  it("shows a search error instead of an empty-results state", async () => {
    const query = useConvex().query as jest.Mock;
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    query.mockRejectedValueOnce(new Error("search unavailable"));

    render(<MessageSearchDialog isOpen={true} onClose={jest.fn()} />);
    fireEvent.change(screen.getByPlaceholderText("Search messages..."), {
      target: { value: "billing" },
    });
    await runDebounce();

    await waitFor(() =>
      expect(screen.getByText("Search failed")).toBeVisible(),
    );
    expect(screen.queryByText("No messages found")).not.toBeInTheDocument();
    consoleError.mockRestore();
  });

  it("reports pagination failures without discarding existing results", async () => {
    let intersectionCallback: IntersectionObserverCallback | undefined;
    global.IntersectionObserver = jest.fn(
      (callback: IntersectionObserverCallback) => {
        intersectionCallback = callback;
        return {
          disconnect: jest.fn(),
          observe: jest.fn(),
          unobserve: jest.fn(),
        } as unknown as IntersectionObserver;
      },
    ) as unknown as typeof IntersectionObserver;

    const query = useConvex().query as jest.Mock;
    const consoleError = jest
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    query
      .mockResolvedValueOnce({
        page: [makeSearchResult("first", "first result")],
        isDone: false,
        continueCursor: "next-page",
      })
      .mockRejectedValueOnce(new Error("pagination unavailable"));

    render(<MessageSearchDialog isOpen={true} onClose={jest.fn()} />);
    fireEvent.change(screen.getByPlaceholderText("Search messages..."), {
      target: { value: "billing" },
    });
    await runDebounce();
    await waitFor(() => expect(screen.getByText("first result")).toBeVisible());
    expect(intersectionCallback).toBeDefined();

    await act(async () => {
      intersectionCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });

    await waitFor(() => {
      expect(query).toHaveBeenLastCalledWith("messages.searchMessages", {
        searchQuery: "billing",
        paginationOpts: { numItems: 50, cursor: "next-page" },
      });
      expect(
        screen.getByText("Couldn't load more results. Try searching again."),
      ).toBeVisible();
    });
    expect(screen.getByText("first result")).toBeVisible();
    consoleError.mockRestore();
  });

  it("loads subsequent search result pages in batches of 50 while keeping initial page at 20", async () => {
    let intersectionCallback: IntersectionObserverCallback | undefined;
    global.IntersectionObserver = jest.fn(
      (callback: IntersectionObserverCallback) => {
        intersectionCallback = callback;
        return {
          disconnect: jest.fn(),
          observe: jest.fn(),
          unobserve: jest.fn(),
        } as unknown as IntersectionObserver;
      },
    ) as unknown as typeof IntersectionObserver;

    const query = useConvex().query as jest.Mock;
    query
      .mockResolvedValueOnce({
        page: [makeSearchResult("page-1", "first batch result")],
        isDone: false,
        continueCursor: "20",
      })
      .mockResolvedValueOnce({
        page: [makeSearchResult("page-2", "second batch result")],
        isDone: true,
        continueCursor: "",
      });

    render(<MessageSearchDialog isOpen={true} onClose={jest.fn()} />);
    fireEvent.change(screen.getByPlaceholderText("Search messages..."), {
      target: { value: "billing" },
    });
    await runDebounce();
    await waitFor(() =>
      expect(screen.getByText("first batch result")).toBeVisible(),
    );
    expect(query).toHaveBeenNthCalledWith(1, "messages.searchMessages", {
      searchQuery: "billing",
      paginationOpts: { numItems: 20, cursor: null },
    });

    await act(async () => {
      intersectionCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });

    await waitFor(() =>
      expect(screen.getByText("second batch result")).toBeVisible(),
    );
    expect(query).toHaveBeenNthCalledWith(2, "messages.searchMessages", {
      searchQuery: "billing",
      paginationOpts: { numItems: 50, cursor: "20" },
    });
  });

  it("reuses layout chat list data without opening a duplicate useChats subscription", () => {
    const sharedChatList = {
      results: [
        {
          _id: "doc-shared",
          id: "chat-shared",
          title: "Shared layout task",
          update_time: Date.now(),
        },
      ],
      status: "Exhausted" as const,
      loadMore: jest.fn(),
      isLoading: false,
    };

    render(
      <ChatLayoutListsProvider chatListData={sharedChatList as any}>
        <MessageSearchDialog isOpen={true} onClose={jest.fn()} />
      </ChatLayoutListsProvider>,
    );

    expect(screen.getByText("Shared layout task")).toBeVisible();
    expect(mockUseChats).toHaveBeenCalledWith(false);
    expect(mockUseChats).not.toHaveBeenCalledWith(true);
  });

  it("waits for the task list before saying there are no tasks", () => {
    const dialog = (status: "LoadingFirstPage" | "Exhausted") => (
      <ChatLayoutListsProvider
        chatListData={
          {
            results: [],
            status,
            loadMore: jest.fn(),
            isLoading: status === "LoadingFirstPage",
          } as any
        }
      >
        <MessageSearchDialog isOpen={true} onClose={jest.fn()} />
      </ChatLayoutListsProvider>
    );

    const { rerender } = render(dialog("LoadingFirstPage"));
    expect(screen.queryByText("No tasks yet")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Loading tasks…");

    rerender(dialog("Exhausted"));
    expect(screen.getByText("No tasks yet")).toBeVisible();
    expect(screen.queryByText("Loading tasks…")).not.toBeInTheDocument();
  });

  it("attaches the chat pagination observer when a closed dialog opens with a shared CanLoadMore list", async () => {
    const observe = jest.fn();
    let intersectionCallback: IntersectionObserverCallback | undefined;
    global.IntersectionObserver = jest.fn(
      (callback: IntersectionObserverCallback) => {
        intersectionCallback = callback;
        return {
          disconnect: jest.fn(),
          observe,
          unobserve: jest.fn(),
        } as unknown as IntersectionObserver;
      },
    ) as unknown as typeof IntersectionObserver;

    const loadMore = jest.fn();
    const sharedChatList = {
      results: [
        {
          _id: "doc-shared",
          id: "chat-shared",
          title: "Shared layout task",
          update_time: Date.now(),
        },
      ],
      status: "CanLoadMore" as const,
      loadMore,
      isLoading: false,
    };

    const { rerender } = render(
      <ChatLayoutListsProvider chatListData={sharedChatList as any}>
        <MessageSearchDialog isOpen={false} onClose={jest.fn()} />
      </ChatLayoutListsProvider>,
    );
    expect(observe).not.toHaveBeenCalled();

    rerender(
      <ChatLayoutListsProvider chatListData={sharedChatList as any}>
        <MessageSearchDialog isOpen={true} onClose={jest.fn()} />
      </ChatLayoutListsProvider>,
    );

    const loader = screen.getByText("Scroll for more tasks...").parentElement;
    expect(loader).not.toBeNull();
    expect(observe).toHaveBeenCalledWith(loader);

    await act(async () => {
      intersectionCallback?.(
        [{ isIntersecting: true } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    });
    expect(loadMore).toHaveBeenCalledWith(8);
  });
});
