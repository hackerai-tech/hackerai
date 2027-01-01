import "@testing-library/jest-dom";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { updateFindingReport } from "@/app/hooks/useFindingReports";
import { SchedulesPage } from "../SchedulesPage";

const schedule = {
  id: "schedule-1",
  name: "Weekly report",
  state: "active",
  timing: {
    type: "weekly",
    time: "09:00",
    weekdays: [1],
    timezone: "UTC",
  },
  nextAt: null,
  runs: [],
};
let mockSchedules: unknown[] = [];

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalStateActions: () => ({ setChatSidebarOpen: jest.fn() }),
}));
jest.mock("@/lib/analytics/client", () => ({
  captureQueuedAuthenticatedEvent: jest.fn(),
}));
jest.mock("@/app/hooks/useFindingReports", () => ({
  useFindingReports: () => {
    const [, refresh] = jest.requireActual("react").useState(0);
    return {
      data: { enabled: true, schedules: mockSchedules },
      mutate: async () => refresh((count: number) => count + 1),
    };
  },
  updateFindingReport: jest.fn(),
}));

const mockUpdate = updateFindingReport as jest.Mock;
const newSchedule = () => screen.getByRole("button", { name: "New schedule" });
const actions = () =>
  screen.getByRole("button", { name: "Actions for Weekly report" });
const chooseAction = async (
  user: ReturnType<typeof userEvent.setup>,
  name: string,
) => {
  await user.click(actions());
  await user.click(await screen.findByRole("menuitem", { name }));
};

beforeEach(() => {
  mockSchedules = [schedule];
  mockUpdate.mockReset().mockResolvedValue({});
});

it.each(["{Escape}", "Save"])(
  "returns to the edited row's actions when it is not the first (%s)",
  async (way) => {
    mockSchedules = [{ ...schedule, id: "first", name: "First" }, schedule];
    const user = userEvent.setup();
    render(<SchedulesPage />);
    await chooseAction(user, "Edit");
    expect(
      await screen.findByRole("dialog", { name: "Edit schedule" }),
    ).toBeVisible();
    if (way === "Save")
      await user.click(screen.getByRole("button", { name: /save/i }));
    else await user.keyboard(way);
    await waitFor(() => expect(actions()).toHaveFocus());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mockUpdate).toHaveBeenCalledTimes(way === "Save" ? 1 : 0);
  },
);

it("returns to New schedule after closing a new schedule", async () => {
  const user = userEvent.setup();
  render(<SchedulesPage />);
  await user.click(newSchedule());
  expect(
    await screen.findByRole("dialog", { name: "New schedule" }),
  ).toBeVisible();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(newSchedule()).toHaveFocus());
});

it("returns to New schedule when the edited row is gone", async () => {
  const user = userEvent.setup();
  render(<SchedulesPage />);
  await chooseAction(user, "Edit");
  await screen.findByRole("dialog", { name: "Edit schedule" });
  mockUpdate.mockImplementation(async () => {
    mockSchedules = [];
    return {};
  });
  await user.click(screen.getByRole("button", { name: /save/i }));
  await waitFor(() => expect(newSchedule()).toHaveFocus());
});

it("returns to the row after cancelling a delete and to New schedule after deleting", async () => {
  mockSchedules = [{ ...schedule, state: "archived" }];
  const user = userEvent.setup();
  render(<SchedulesPage />);
  await chooseAction(user, "Delete schedule and history");
  await user.click(await screen.findByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(actions()).toHaveFocus());

  mockUpdate.mockImplementation(async () => {
    mockSchedules = [];
    return {};
  });
  await chooseAction(user, "Delete schedule and history");
  await user.click(
    await screen.findByRole("button", { name: "Delete schedule" }),
  );
  await waitFor(() => expect(newSchedule()).toHaveFocus());
  expect(mockUpdate).toHaveBeenCalledWith("delete", expect.anything());
});

it("keeps the draft and refreshes the list when the schedule changed elsewhere", async () => {
  const user = userEvent.setup();
  render(<SchedulesPage />);
  await chooseAction(user, "Edit");
  await screen.findByRole("dialog", { name: "Edit schedule" });
  await user.type(screen.getByLabelText("Name"), " draft");
  mockUpdate.mockImplementation(async () => {
    mockSchedules = [{ ...schedule, name: "Renamed elsewhere" }];
    throw new Error("This schedule was changed somewhere else.");
  });
  await user.click(screen.getByRole("button", { name: /save/i }));

  expect(await screen.findByRole("alert")).toHaveTextContent(
    "This schedule was changed somewhere else.",
  );
  expect(screen.getByLabelText("Name")).toHaveValue("Weekly report draft");
  expect(screen.getByText("Renamed elsewhere")).toBeInTheDocument();
  expect(mockUpdate).toHaveBeenCalledWith(
    "save",
    schedule,
    expect.objectContaining({ name: "Weekly report draft" }),
  );
});
