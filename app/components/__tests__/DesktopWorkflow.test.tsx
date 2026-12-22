import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import {
  DesktopWorkflowProvider,
  useDesktopWorkflow,
} from "../../contexts/DesktopWorkflow";
import { isTauriEnvironment } from "../../hooks/useTauri";
import { DesktopHistory } from "../DesktopHistory";
import { TaskFind } from "../TaskFind";
import type { ChatMessage } from "@/types";

const mockPush = jest.fn();
let mockPath = "/c/a";
const mockInitialize = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  usePathname: () => mockPath,
}));
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalStateActions: () => ({
    initializeChat: mockInitialize,
    setOptimisticChatId: jest.fn(),
  }),
}));
jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { id: "owner" } }),
}));
jest.mock("@tauri-apps/api/core", () => ({ invoke: jest.fn() }));
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: jest.fn(),
}));

const originalFetch = global.fetch;
afterEach(() => {
  jest.resetAllMocks();
  global.fetch = originalFetch;
  delete window.__TAURI_INTERNALS__;
  Reflect.deleteProperty(window, "__HACKERAI_TASK_WINDOW__");
});

function Capabilities() {
  const { enabled, taskWindows, dockBadge } = useDesktopWorkflow();
  return (
    <span>
      {enabled ? (taskWindows && dockBadge ? "native" : "shortcuts") : "off"}
    </span>
  );
}

it("leaves web alone and keeps a secondary task window out of the local bridge even with Tauri internals", async () => {
  global.fetch = jest
    .fn()
    .mockResolvedValue({ ok: true, json: async () => ({ enabled: true }) });
  const web = render(
    <DesktopWorkflowProvider>
      <Capabilities />
    </DesktopWorkflowProvider>,
  );
  expect(global.fetch).not.toHaveBeenCalled();
  web.unmount();
  window.__TAURI_INTERNALS__ = {};
  Object.defineProperty(window, "__HACKERAI_TASK_WINDOW__", {
    value: true,
    configurable: true,
  });
  render(
    <DesktopWorkflowProvider>
      <Capabilities />
    </DesktopWorkflowProvider>,
  );
  await screen.findByText("shortcuts");
  expect(isTauriEnvironment()).toBe(false);
  expect(invoke).not.toHaveBeenCalled();
});

it("enables native actions only on a supported build with an affirmative assignment", async () => {
  window.__TAURI_INTERNALS__ = {};
  global.fetch = jest
    .fn()
    .mockResolvedValueOnce({
      ok: true,
      json: async () => ({ enabled: "false" }),
    })
    .mockResolvedValue({ ok: true, json: async () => ({ enabled: true }) });
  (invoke as jest.Mock).mockResolvedValue({
    taskWindows: true,
    dockBadge: true,
  });
  const disabled = render(
    <DesktopWorkflowProvider>
      <Capabilities />
    </DesktopWorkflowProvider>,
  );
  await waitFor(() => expect(global.fetch).toHaveBeenCalled());
  expect(screen.getByText("off")).toBeVisible();
  expect(invoke).not.toHaveBeenCalled();
  disabled.unmount();
  render(
    <DesktopWorkflowProvider>
      <Capabilities />
    </DesktopWorkflowProvider>,
  );
  await screen.findByText("native");
  expect(invoke).toHaveBeenCalledWith("desktop_workflow_capabilities");
});

it("navigates tasks only, discards the forward branch on a new visit and respects the terminal", () => {
  const view = render(<DesktopHistory />);
  const visit = (path: string) => {
    mockPath = path;
    view.rerender(<DesktopHistory />);
  };
  visit("/findings");
  visit("/c/b");
  fireEvent.keyDown(window, { key: "[", ctrlKey: true });
  expect(mockPush).toHaveBeenLastCalledWith("/c/a");
  visit("/c/a");
  fireEvent.keyDown(window, { key: "]", ctrlKey: true });
  expect(mockPush).toHaveBeenLastCalledWith("/c/b");
  visit("/c/b");
  fireEvent.keyDown(window, { key: "[", ctrlKey: true });
  visit("/c/a");
  visit("/c/c");
  mockPush.mockClear();
  fireEvent.keyDown(window, { key: "]", ctrlKey: true });
  view.rerender(
    <>
      <DesktopHistory />
      <textarea className="xterm" />
    </>,
  );
  fireEvent.keyDown(screen.getByRole("textbox"), { key: "[", ctrlKey: true });
  expect(mockPush).not.toHaveBeenCalled();
});

it("finds off-screen messages, wraps, searches older pages on demand and closes without stopping a run", () => {
  const reveal = jest.fn(() => true);
  const highlight = jest.fn();
  const loadMore = jest.fn();
  const stop = jest.fn();
  const messages: ChatMessage[] = ["Note A", "other", "note B"].map(
    (text, i) => ({
      id: String(i),
      role: "user",
      parts: [{ type: "text", text }],
    }),
  );
  render(
    <div
      onKeyDown={(e) => {
        if (e.key === "Escape") stop();
      }}
    >
      <TaskFind
        messages={messages}
        reveal={reveal}
        highlight={highlight}
        loadMore={loadMore}
        paginationStatus="CanLoadMore"
      />
    </div>,
  );
  fireEvent.keyDown(window, { key: "f", ctrlKey: true });
  const input = screen.getByRole("textbox", { name: "Find in task" });
  fireEvent.change(input, { target: { value: "NOTE" } });
  expect(screen.getByRole("status")).toHaveTextContent("2 of 2");
  expect(reveal).toHaveBeenLastCalledWith("2");
  fireEvent.keyDown(input, { key: "Enter" });
  expect(highlight).toHaveBeenLastCalledWith("0");
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  expect(highlight).toHaveBeenLastCalledWith("2");
  fireEvent.click(screen.getByRole("button", { name: "Search older" }));
  expect(loadMore).toHaveBeenCalledWith(28);
  fireEvent.keyDown(input, { key: "Escape" });
  expect(screen.queryByRole("search")).toBeNull();
  expect(stop).not.toHaveBeenCalled();
  expect(highlight).toHaveBeenLastCalledWith(null);
});
