import "@testing-library/jest-dom";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import React from "react";
import TeamPricingDialog from "../TeamPricingDialog";
import { getTeamHistoryWriteDiagnostics } from "@/lib/posthog/team-history-write-diagnostics";

const mockHandleUpgrade = jest.fn();
let mockSubscription = "free";
let mockAnalyticsUserId: string | null = null;

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { id: "synthetic-user" } }),
}));

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({ subscription: mockSubscription }),
}));

jest.mock("@/app/hooks/useUpgrade", () => ({
  useUpgrade: () => ({
    upgradeLoading: false,
    handleUpgrade: mockHandleUpgrade,
  }),
}));

jest.mock("@/lib/analytics/client", () => ({
  getIdentifiedAnalyticsUserId: () => mockAnalyticsUserId,
  subscribeAuthenticatedAnalytics: () => () => {},
}));

jest.mock("../UpgradeConfirmationDialog", () => ({
  __esModule: true,
  default: ({
    isOpen,
    targetPlan,
    quantity,
  }: {
    isOpen: boolean;
    targetPlan: string;
    quantity?: number;
  }) =>
    isOpen ? (
      <div data-testid="confirmation">{`${targetPlan}:${quantity}`}</div>
    ) : null,
}));

const TEAM_HASH = "#team-pricing-seat-selection";
const SETTLE_MS = 5000;

const nativeReplaceState = window.history.replaceState;
const setUrl = (url: string) =>
  nativeReplaceState.call(window.history, {}, "", url);
const currentUrl = () =>
  window.location.pathname + window.location.search + window.location.hash;
const param = (name: string) =>
  new URLSearchParams(window.location.search).get(name);

const seatInput = () => screen.getByLabelText<HTMLInputElement>("Users");
const addSeat = () =>
  fireEvent.click(
    within(seatInput().parentElement!).getAllByRole("button")[1]!,
  );
const continueToBilling = () =>
  fireEvent.click(
    screen.getAllByRole("button", { name: "Continue to billing" })[0]!,
  );
const advance = (ms: number) => act(() => jest.advanceTimersByTime(ms));

let replaceState: jest.SpyInstance;

beforeEach(() => {
  jest.useFakeTimers();
  mockSubscription = "free";
  // An identity change clears the module's recorded writes between tests.
  mockAnalyticsUserId = null;
  getTeamHistoryWriteDiagnostics();
  mockAnalyticsUserId = "synthetic-user";

  // Safari's 100-per-10s budget. Model a router that repeats each app replaceState
  // when it commits the new URL, so one app write spends two browser writes.
  const spent: number[] = [];
  replaceState = jest
    .spyOn(window.history, "replaceState")
    .mockImplementation((...args) => {
      const now = performance.now();
      while (spent.length && now - spent[0]! >= 10000) spent.shift();
      spent.push(now, now);
      if (spent.length > 100) {
        throw new DOMException(
          "Attempt to use history.replaceState() more than 100 times per 10 seconds",
          "SecurityError",
        );
      }
      nativeReplaceState.apply(window.history, args);
    });
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
});

test("rapid seat changes stay within Safari's History budget and end on the latest URL", () => {
  setUrl("/c/existing-chat?project=p1");
  render(<TeamPricingDialog isOpen onClose={jest.fn()} />);
  expect(currentUrl()).toBe(
    `/c/existing-chat?project=p1&numSeats=2&selectedPlan=monthly${TEAM_HASH}`,
  );

  // A held Enter key repeats the focused button for six seconds.
  for (let seats = 3; seats <= 122; seats++) {
    addSeat();
    expect(seatInput()).toHaveValue(seats);
    if (seats === 60) {
      setUrl(currentUrl().replace("project=p1", "project=p2"));
    }
    advance(50);
  }
  // The URL keeps up during the burst instead of waiting for it to end.
  expect(Number(param("numSeats"))).toBeGreaterThan(90);

  fireEvent.click(screen.getByRole("radio", { name: /Yearly/ }));
  advance(SETTLE_MS);
  expect(currentUrl()).toBe(
    `/c/existing-chat?project=p2&numSeats=122&selectedPlan=yearly${TEAM_HASH}`,
  );
  expect(replaceState.mock.calls.length).toBeLessThanOrEqual(16);
  expect(getTeamHistoryWriteDiagnostics()).toMatchObject({
    hackerai_team_history_write_seat_sync_count: replaceState.mock.calls.length,
    hackerai_team_history_write_same_url_count: 0,
  });
});

test("restores a deep link, drops the pending write on close, and syncs a reopen at once", () => {
  setUrl(`/?project=p1&numSeats=7&selectedPlan=yearly${TEAM_HASH}`);
  const dialog = (isOpen: boolean) => (
    <TeamPricingDialog isOpen={isOpen} onClose={jest.fn()} />
  );
  const { rerender } = render(dialog(true));
  expect(seatInput()).toHaveValue(7);
  expect(screen.getByRole("radio", { name: /Yearly/ })).toBeChecked();

  addSeat();
  addSeat();
  rerender(dialog(false));
  expect(currentUrl()).toBe("/?project=p1");
  advance(SETTLE_MS);
  expect(currentUrl()).toBe("/?project=p1");

  rerender(dialog(true));
  expect(currentUrl()).toBe(
    `/?project=p1&numSeats=2&selectedPlan=monthly${TEAM_HASH}`,
  );
});

test("drops the pending write on unmount", () => {
  setUrl("/");
  const { unmount } = render(<TeamPricingDialog isOpen onClose={jest.fn()} />);
  addSeat();
  unmount();
  setUrl("/c/other-chat");
  advance(SETTLE_MS);
  expect(currentUrl()).toBe("/c/other-chat");
});

test.each([
  [
    "a new deep link on the same path",
    `/?numSeats=9&selectedPlan=yearly${TEAM_HASH}`,
    false,
  ],
  ["a client-side navigation", `/c/other-chat${TEAM_HASH}`, false],
  [
    "back/forward to another Team entry",
    `/?numSeats=40&selectedPlan=yearly${TEAM_HASH}`,
    true,
  ],
])("does not write a stale selection after %s", (_name, destination, pop) => {
  setUrl("/");
  render(<TeamPricingDialog isOpen onClose={jest.fn()} />);
  addSeat();
  setUrl(destination);
  if (pop) act(() => void window.dispatchEvent(new PopStateEvent("popstate")));
  advance(SETTLE_MS);
  expect(currentUrl()).toBe(destination);
});

test("checkout gets the latest selection and saves it for returning from Stripe", async () => {
  setUrl("/");
  mockHandleUpgrade.mockResolvedValue({ openedInBrowser: false });
  render(<TeamPricingDialog isOpen onClose={jest.fn()} />);
  addSeat();
  fireEvent.click(screen.getByRole("radio", { name: /Yearly/ }));
  await act(async () => void continueToBilling());

  expect(mockHandleUpgrade).toHaveBeenCalledWith(
    "team-yearly-plan",
    undefined,
    3,
    "free",
    expect.anything(),
  );
  expect(param("numSeats")).toBe("3");
  expect(param("selectedPlan")).toBe("yearly");

  const writes = replaceState.mock.calls.length;
  advance(SETTLE_MS);
  expect(replaceState).toHaveBeenCalledTimes(writes);
});

test("a rejected URL write cannot block checkout", async () => {
  setUrl("/");
  mockHandleUpgrade.mockResolvedValue({ openedInBrowser: true });
  const reported = jest.spyOn(console, "error").mockImplementation(() => {});
  const onClose = jest.fn();
  render(<TeamPricingDialog isOpen onClose={onClose} />);
  addSeat();
  replaceState.mockImplementation(() => {
    throw new DOMException("History budget exhausted", "SecurityError");
  });
  await act(async () => void continueToBilling());
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(reported).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ name: "SecurityError" }),
  );
  expect(mockHandleUpgrade).toHaveBeenCalledWith(
    "team-monthly-plan",
    undefined,
    3,
    "free",
    expect.anything(),
  );
});

test("closing while History rejects writes still resets the next selection", () => {
  setUrl("/?numSeats=4");
  const reported = jest.spyOn(console, "error").mockImplementation(() => {});
  const dialog = (isOpen: boolean) => (
    <TeamPricingDialog isOpen={isOpen} onClose={jest.fn()} />
  );
  const { rerender } = render(dialog(true));
  expect(seatInput()).toHaveValue(4);
  replaceState.mockImplementation(() => {
    throw new DOMException("History budget exhausted", "SecurityError");
  });
  addSeat();
  advance(SETTLE_MS);
  reported.mockClear();
  rerender(dialog(false));
  expect(reported).toHaveBeenCalledWith(
    expect.any(String),
    expect.objectContaining({ name: "SecurityError" }),
  );

  replaceState.mockRestore();
  setUrl(`/?numSeats=9&selectedPlan=yearly${TEAM_HASH}`);
  rerender(dialog(true));
  expect(seatInput()).toHaveValue(9);
  expect(screen.getByRole("radio", { name: /Yearly/ })).toBeChecked();
});

test("subscriber confirmation uses the latest seats before the URL catches up", () => {
  setUrl("/");
  mockSubscription = "pro";
  render(<TeamPricingDialog isOpen onClose={jest.fn()} />);
  addSeat();
  addSeat();
  continueToBilling();
  expect(screen.getByTestId("confirmation")).toHaveTextContent(
    "team-monthly-plan:4",
  );
});
