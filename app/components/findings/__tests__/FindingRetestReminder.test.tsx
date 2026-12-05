import "@testing-library/jest-dom";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockCapture = jest.fn<any>();
const mockUpdate = jest.fn<any>();
const mockMutate = jest.fn<any>();
let mockData: unknown;
jest.mock("@/lib/analytics/client", () => ({
  captureQueuedAuthenticatedEvent: (...args: unknown[]) => mockCapture(...args),
}));
jest.mock("@/app/hooks/useFindingReports", () => ({
  useFindingReports: () => ({ data: mockData, mutate: mockMutate }),
  updateFindingReport: (...args: unknown[]) => mockUpdate(...args),
}));

const { FindingRetestReminder } =
  require("../FindingRetestReminder") as typeof import("../FindingRetestReminder");

const NOW = Date.UTC(2026, 11, 4, 13, 30);
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const finding = { finding_id: "finding-1", title: "IDOR on invoices" };
const reminder = (overrides: Record<string, unknown> = {}) => ({
  id: "schedule-1",
  name: "Retest: IDOR on invoices",
  timing: { type: "once", at: NOW + WEEK_MS },
  nextAt: NOW + WEEK_MS,
  state: "active",
  runs: [],
  findingId: "finding-1",
  ...overrides,
});
const view = (arm: "test" | "control" = "test") => (
  <FindingRetestReminder arm={arm} finding={finding} chatTitle="Shop scan" />
);
const events = () =>
  mockCapture.mock.calls.map(([{ event, properties }]) => ({
    event,
    properties,
  }));
const EXPOSED = {
  event: "finding_retest_reminder_exposed",
  properties: {
    retest_reminder_event_version: 1,
    "$feature/finding_retest_reminders_v1": "test",
  },
};

describe("FindingRetestReminder", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockData = { visible: true, enabled: true, schedules: [] };
    mockUpdate.mockResolvedValue({});
    jest.spyOn(Date, "now").mockReturnValue(NOW);
  });
  afterEach(() => jest.restoreAllMocks());

  it("records one exposure on the open tab, and the actions only once they render", () => {
    // Still loading, then schedules unavailable: exposed to the tab, but
    // no actions shown yet.
    mockData = undefined;
    const { rerender } = render(view());
    mockData = { visible: false, enabled: false, schedules: [] };
    rerender(view());
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(events()).toEqual([EXPOSED]);

    mockData = { visible: true, enabled: true, schedules: [] };
    rerender(view());
    expect(
      screen.getByRole("button", { name: "Retest in 7 days" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Retest weekly" })).toBeVisible();
    rerender(view());
    expect(events()).toEqual([
      EXPOSED,
      {
        event: "finding_retest_reminder_shown",
        properties: {
          retest_reminder_event_version: 1,
          "$feature/finding_retest_reminders_v1": "test",
          scheduled: false,
        },
      },
    ]);
  });

  it("records the exposure of the control arm and shows it nothing", () => {
    const { container, rerender } = render(view("control"));
    rerender(view("control"));

    expect(container).toBeEmptyDOMElement();
    expect(events()).toEqual([
      {
        event: "finding_retest_reminder_exposed",
        properties: {
          retest_reminder_event_version: 1,
          "$feature/finding_retest_reminders_v1": "control",
        },
      },
    ]);
  });

  it("saves a one-time reminder seven days out for this finding", async () => {
    render(view());
    fireEvent.click(screen.getByRole("button", { name: "Retest in 7 days" }));

    await waitFor(() => expect(mockMutate).toHaveBeenCalled());
    expect(mockUpdate).toHaveBeenCalledWith(
      "save",
      undefined,
      {
        name: "Retest: IDOR on invoices",
        timing: { type: "once", at: NOW + WEEK_MS },
      },
      "finding-1",
    );
  });

  it("saves a weekly reminder in the viewer's time zone", async () => {
    render(view());
    fireEvent.click(screen.getByRole("button", { name: "Retest weekly" }));

    await waitFor(() => expect(mockMutate).toHaveBeenCalled());
    const [action, id, definition, findingId] = mockUpdate.mock.calls[0];
    expect([action, id, findingId]).toEqual(["save", undefined, "finding-1"]);
    expect(definition.timing).toMatchObject({
      type: "weekly",
      timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    expect(definition.timing.weekdays).toHaveLength(1);
  });

  it("shows the scheduled reminder instead of the actions and cancels it", async () => {
    mockData = {
      visible: true,
      enabled: true,
      schedules: [
        // A report schedule and another finding's reminder are not this one.
        reminder({ id: "report", findingId: undefined }),
        reminder({ id: "other", findingId: "finding-2" }),
        reminder(),
      ],
    };
    render(view());

    expect(screen.getByText(/^Retest on /)).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Retest in 7 days" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Manage" })).toHaveAttribute(
      "href",
      "/schedules",
    );
    expect(events()[1]).toMatchObject({
      event: "finding_retest_reminder_shown",
      properties: { scheduled: true },
    });

    fireEvent.click(screen.getByRole("button", { name: "Cancel reminder" }));
    await waitFor(() => expect(mockMutate).toHaveBeenCalled());
    expect(mockUpdate).toHaveBeenCalledWith("pause", "schedule-1");
  });

  it("offers the actions again once a reminder is spent or paused", () => {
    mockData = {
      visible: true,
      enabled: true,
      schedules: [reminder({ state: "paused", nextAt: null })],
    };
    render(view());

    expect(
      screen.getByRole("button", { name: "Retest in 7 days" }),
    ).toBeVisible();
  });
});
