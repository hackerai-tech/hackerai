import "@testing-library/jest-dom";
import {
  afterAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { SWRConfig } from "swr";

const mockCapture = jest.fn<any>();
const mockToastError = jest.fn<any>();
jest.mock("@/lib/analytics/client", () => ({
  captureQueuedAuthenticatedEvent: (...args: unknown[]) => mockCapture(...args),
  getPermittedAnalyticsScope: () => "scope",
  subscribeAuthenticatedAnalytics: () => () => {},
}));
jest.mock("sonner", () => ({
  toast: { error: (...args: unknown[]) => mockToastError(...args) },
}));
jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { id: "user-1" } }),
}));
jest.mock("@/app/hooks/useToolSidebar", () => ({
  useToolSidebar: () => ({
    handleOpenInSidebar: jest.fn(),
    handleKeyDown: jest.fn(),
    isSidebarActive: false,
  }),
}));
const { ScheduleToolHandler } = require("../ScheduleToolHandler");

const PROMPT = "Check example.com for new subdomains.";
const task = (extra: Record<string, unknown> = {}) => ({
  id: "task-1",
  name: "Morning check",
  prompt: PROMPT,
  timing: { type: "interval", minutes: 1440 },
  state: "paused",
  nextAt: null,
  revision: 3,
  runs: [],
  ...extra,
});

/** The server: what the list holds, and how it answers a change. */
let schedules: ReturnType<typeof task>[];
let onPost: (body: any) => { status: number; body: unknown };
let posts: any[];
let failReads: boolean;
/** Scrolls every observed element into view. */
let scrollIntoView: () => void;
const originalObserver = global.IntersectionObserver;
afterAll(() => {
  global.IntersectionObserver = originalObserver;
});

beforeEach(() => {
  jest.clearAllMocks();
  mockCapture.mockReturnValue(true);
  failReads = false;
  const observers = new Set<(entries: any[]) => void>();
  scrollIntoView = () =>
    observers.forEach((notify) =>
      notify([{ isIntersecting: true, intersectionRatio: 1 }]),
    );
  global.IntersectionObserver = jest.fn((notify: any) => ({
    observe: () => observers.add(notify),
    disconnect: () => observers.delete(notify),
  })) as any;
  schedules = [task()];
  posts = [];
  onPost = () => ({ status: 200, body: { ok: true } });
  global.fetch = jest.fn(async (_url: any, init?: any) => {
    if (init?.method !== "POST")
      return {
        ok: !failReads,
        json: async () => ({
          visible: true,
          enabled: true,
          agentEnabled: true,
          schedules,
        }),
      };
    const body = JSON.parse(init.body);
    posts.push(body);
    const answer = onPost(body);
    return { ok: answer.status < 400, json: async () => answer.body };
  }) as any;
});

const created = {
  toolCallId: "call-1",
  type: "tool-manage_schedules",
  state: "output-available",
  input: { action: "create", name: "Morning check", prompt: PROMPT },
  output: {
    success: true,
    action: "create",
    schedule_id: "task-1",
    schedule: {
      name: "Morning check",
      prompt: PROMPT,
      timing: { type: "interval", minutes: 1440 },
    },
  },
};
const show = (part: unknown = created, cache = new Map()) =>
  render(
    <SWRConfig value={{ provider: () => cache, dedupingInterval: 0 }}>
      <ScheduleToolHandler part={part} status="ready" />
    </SWRConfig>,
  );
const activate = () => screen.queryByRole("button", { name: "Activate" });

describe("scheduled Agent task card", () => {
  it("activates the revision on screen once, then offers Pause", async () => {
    onPost = () => {
      schedules = [
        task({ state: "active", nextAt: Date.now() + 86_400_000, revision: 4 }),
      ];
      return { status: 200, body: { ok: true } };
    };
    show();
    // The task is readable at once, but can't be activated before its saved
    // revision is known.
    expect(screen.getByText(PROMPT)).toBeVisible();
    expect(activate()).toBeDisabled();
    await waitFor(() => expect(activate()).toBeEnabled());
    // Rendered above or below the visible part of the chat isn't seen.
    expect(mockCapture).not.toHaveBeenCalled();
    act(() => scrollIntoView());

    // Both clicks land before React re-renders the disabled button.
    fireEvent.click(activate()!);
    fireEvent.click(activate()!);

    expect(await screen.findByRole("button", { name: "Pause" })).toBeEnabled();
    expect(screen.getByRole("status")).toHaveTextContent(/Active.*Next/);
    expect(activate()).toBeNull();
    expect(posts).toEqual([
      { action: "resume", id: "task-1", revision: 3, surface: "chat" },
    ]);
    // Neither the name nor the task reaches analytics.
    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mockCapture.mock.calls)).not.toMatch(
      /example\.com|Morning/,
    );
  });

  it("shows the latest task after the server refuses a stale one", async () => {
    onPost = () => {
      schedules = [task({ prompt: "Edited in another tab", revision: 9 })];
      return { status: 409, body: { message: "Review the latest task." } };
    };
    show();
    await waitFor(() => expect(activate()).toBeEnabled());
    fireEvent.click(activate()!);

    expect(await screen.findByText("Edited in another tab")).toBeVisible();
    expect(mockToastError).toHaveBeenCalledWith("Review the latest task.");
    await waitFor(() => expect(activate()).toBeEnabled());
    onPost = () => {
      schedules = [
        task({
          prompt: "Edited in another tab",
          state: "active",
          nextAt: Date.now() + 86_400_000,
          revision: 10,
        }),
      ];
      return { status: 200, body: { ok: true } };
    };
    fireEvent.click(activate()!);
    expect(await screen.findByRole("button", { name: "Pause" })).toBeEnabled();
    expect(posts.map((body) => body.revision)).toEqual([3, 9]);
  });

  it("finds a task saved after the list was first loaded", async () => {
    const saved = schedules;
    schedules = [];
    let reads = 0;
    const serve = global.fetch;
    global.fetch = jest.fn(async (...args: any[]) => {
      if (++reads > 1) schedules = saved;
      return (serve as any)(...args);
    }) as any;
    show();
    await waitFor(() => expect(activate()).toBeEnabled());
  });

  it("offers Retry, not a deleted task, when that second look fails", async () => {
    const saved = schedules;
    schedules = [];
    const serve = global.fetch;
    let reads = 0;
    global.fetch = jest.fn(async (...args: any[]) => {
      failReads = ++reads === 2;
      return (serve as any)(...args);
    }) as any;
    show();
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.getByText(PROMPT)).toBeVisible();

    schedules = saved;
    await waitFor(() => expect(retry).toBeEnabled());
    fireEvent.click(retry);
    await waitFor(() => expect(activate()).toBeEnabled());
  });

  it("falls back to the plain receipt once the task is deleted", async () => {
    schedules = [];
    show();
    expect(
      await screen.findByRole("link", {
        name: "Schedule created. Open Schedules",
      }),
    ).toBeVisible();
    expect(activate()).toBeNull();
  });

  it("offers no Activate for a one-time task whose time has passed", async () => {
    schedules = [task({ timing: { type: "once", at: Date.now() - 60_000 } })];
    show();
    expect(await screen.findByText(/This time has passed/)).toBeVisible();
    expect(activate()).toBeNull();
    act(() => scrollIntoView());
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it("shows the task when the Agent was refused to resume it", async () => {
    show({
      ...created,
      input: { action: "resume", schedule_id: "task-1" },
      output: {
        success: false,
        error: "unavailable",
        reason: "requires_user_confirmation",
        message: "Only the user can change an Agent task.",
      },
    });
    await waitFor(() => expect(activate()).toBeEnabled());
    expect(screen.queryByText("Schedule not changed")).toBeNull();
  });
});
