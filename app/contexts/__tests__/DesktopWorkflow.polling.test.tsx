import "@testing-library/jest-dom";
import { act, render, screen } from "@testing-library/react";
import { captureAuthenticatedEvent } from "@/lib/analytics/client";
import {
  DesktopWorkflowProvider,
  useDesktopWorkflow,
} from "../DesktopWorkflow";

let mockOwner = "owner";
jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { id: mockOwner } }),
}));
jest.mock("@tauri-apps/api/core", () => ({
  invoke: jest.fn(async () => ({ taskWindows: true, dockBadge: true })),
}));
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: jest.fn(() => true),
  getIdentifiedAnalyticsUserId: () => mockOwner,
  subscribeAuthenticatedAnalytics: () => () => {},
}));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Answer = () => Promise<unknown>;
const json =
  (body: unknown): Answer =>
  async () => ({ ok: true, json: async () => body });
const on = json({ enabled: true, status: "on" });
const off = json({ enabled: false, status: "off" });
const unconfirmed = json({ enabled: false, status: "unconfirmed" });
const routeError = json({ enabled: false, status: "error" });
/** What a deployment from before `status` answers for every disabled case. */
const olderRoute = json({ enabled: false });
const unavailable: Answer = async () => ({
  ok: false,
  status: 503,
  json: async () => ({}),
});
const offline: Answer = async () => {
  throw new TypeError("Failed to fetch");
};
const notJson: Answer = async () => ({
  ok: true,
  json: async () => {
    throw new SyntaxError("Unexpected token <");
  },
});

let answer: Answer;
const fetchMock = jest.fn((_url: string, _init: { signal: AbortSignal }) =>
  answer(),
);
const originalFetch = global.fetch;
let visibility: DocumentVisibilityState;

beforeEach(() => {
  jest.useFakeTimers();
  mockOwner = "owner";
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
  window.__TAURI_INTERNALS__ = {};
  global.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => {
  jest.useRealTimers();
  jest.clearAllMocks();
  global.fetch = originalFetch;
  Reflect.deleteProperty(document, "visibilityState");
  delete window.__TAURI_INTERNALS__;
});

function Status() {
  return <span>{useDesktopWorkflow().enabled ? "enabled" : "disabled"}</span>;
}
const tree = () => (
  <DesktopWorkflowProvider>
    <Status />
  </DesktopWorkflowProvider>
);
const pass = (ms: number) =>
  act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
async function open(first: Answer) {
  answer = first;
  const view = render(tree());
  await pass(0);
  return view;
}
async function setVisible(next: DocumentVisibilityState) {
  visibility = next;
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await pass(0);
}
async function returnToWindow() {
  await setVisible("hidden");
  await setVisible("visible");
}
const requests = () => fetchMock.mock.calls.length;

describe("requests per simulated day", () => {
  it.each([
    ["enabled", on, 289],
    ["confirmed off, visible throughout", off, 1],
    ["failing", unavailable, 289],
    ["without analytics consent", unconfirmed, 289],
    ["on a route from before the split", olderRoute, 289],
  ])("%s", async (_name, state, expected) => {
    await open(state);
    await pass(24 * HOUR);
    expect(requests()).toBe(expected);
  });

  it("confirmed off, hidden after an hour", async () => {
    await open(off);
    await pass(HOUR);
    await setVisible("hidden");
    await pass(23 * HOUR);
    expect(requests()).toBe(1);
  });

  it("confirmed off, reopened every ten minutes", async () => {
    await open(off);
    for (let i = 0; i < 24 * 6; i++) {
      await pass(10 * MINUTE);
      await returnToWindow();
    }
    expect(requests()).toBe(25);
  });
});

it.each([
  ["a confirmed off", off],
  ["a flag PostHog no longer returns, or withdrawn consent", unconfirmed],
  ["an older route's off", olderRoute],
])(
  "turns an enabled window off within five minutes on %s",
  async (_n, next) => {
    await open(on);
    expect(screen.getByText("enabled")).toBeVisible();
    answer = next;
    await pass(5 * MINUTE);
    expect(screen.getByText("disabled")).toBeVisible();
  },
);

describe.each([
  ["a network failure", offline],
  ["a non-200 answer", unavailable],
  ["an unreadable answer", notJson],
  ["a failure reported by the route", routeError],
])("%s", (_name, failure) => {
  it("keeps an enabled window on and still lets the next answer turn it off", async () => {
    await open(on);
    answer = failure;
    await pass(15 * MINUTE);
    expect(requests()).toBe(4);
    expect(screen.getByText("enabled")).toBeVisible();
    answer = off;
    await pass(5 * MINUTE);
    expect(screen.getByText("disabled")).toBeVisible();
  });

  it("returns a confirmed-off window to five-minute checks", async () => {
    await open(off);
    await pass(HOUR);
    answer = failure;
    await returnToWindow();
    expect(requests()).toBe(2);
    expect(screen.getByText("disabled")).toBeVisible();
    answer = on;
    await pass(5 * MINUTE);
    expect(requests()).toBe(3);
    expect(screen.getByText("enabled")).toBeVisible();
  });
});

it("retries a request that never settles and ignores its late answer", async () => {
  await open(off);
  await pass(HOUR);
  let settle!: (value: unknown) => void;
  answer = () => new Promise((resolve) => (settle = resolve));
  await returnToWindow();
  answer = on;
  await pass(5 * MINUTE);
  expect(requests()).toBe(3);
  expect(screen.getByText("enabled")).toBeVisible();
  await act(async () => settle(await off()));
  await pass(5 * MINUTE);
  expect(requests()).toBe(4);
  expect(screen.getByText("enabled")).toBeVisible();
});

it("picks up analytics consent accepted mid-session within five minutes", async () => {
  await open(unconfirmed);
  await pass(20 * MINUTE);
  expect(screen.getByText("disabled")).toBeVisible();
  answer = on;
  await pass(5 * MINUTE);
  expect(screen.getByText("enabled")).toBeVisible();
});

it("aborts and re-checks at once when the account changes", async () => {
  let settle!: (value: unknown) => void;
  const view = await open(() => new Promise((resolve) => (settle = resolve)));
  mockOwner = "second";
  answer = off;
  view.rerender(tree());
  await pass(0);
  expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
  expect(requests()).toBe(2);
  await act(async () => settle(await on()));
  expect(screen.getByText("disabled")).toBeVisible();

  // The second account's confirmed "off" must not delay the third's check.
  mockOwner = "third";
  answer = on;
  view.rerender(tree());
  await pass(0);
  expect(requests()).toBe(3);
  expect(screen.getByText("enabled")).toBeVisible();
});

it("records one exposure per owner across failures", async () => {
  const view = await open(on);
  answer = offline;
  await pass(10 * MINUTE);
  answer = on;
  await pass(10 * MINUTE);
  expect(jest.mocked(captureAuthenticatedEvent).mock.calls).toEqual([
    ["desktop_workflow_exposed"],
  ]);
  mockOwner = "second";
  view.rerender(tree());
  await pass(10 * MINUTE);
  expect(captureAuthenticatedEvent).toHaveBeenCalledTimes(2);
});

describe("turning the flag on for a confirmed-off window", () => {
  it.each([
    ["becomes visible", returnToWindow],
    // WebView2 is not told about minimizing, so Windows may only see a focus.
    [
      "gets focus",
      async () => {
        act(() => {
          window.dispatchEvent(new Event("focus"));
        });
        await pass(0);
      },
    ],
  ])("waits until it %s after an hour", async (_name, comeBack) => {
    await open(off);
    answer = on;
    await pass(59 * MINUTE);
    await comeBack();
    expect(requests()).toBe(1);
    await pass(MINUTE);
    expect(requests()).toBe(1);
    await comeBack();
    expect(requests()).toBe(2);
    expect(screen.getByText("enabled")).toBeVisible();
    await pass(5 * MINUTE);
    expect(requests()).toBe(3);
  });

  it("applies at once on reload", async () => {
    const view = await open(off);
    view.unmount();
    await open(on);
    expect(screen.getByText("enabled")).toBeVisible();
  });
});
