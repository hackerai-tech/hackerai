import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { SavedLoginSummary } from "@/app/hooks/useSavedLogins";
import { SavedLoginsTab } from "../SavedLoginsTab";

const mockCapture = jest.fn();
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: (...args: unknown[]) => mockCapture(...args),
}));
const mockRemove = jest.fn(async (_args: unknown) => null);
let mockState: {
  enabled: boolean | undefined;
  logins: SavedLoginSummary[] | undefined;
};
jest.mock("@/app/hooks/useSavedLogins", () => ({
  ...jest.requireActual("@/app/hooks/useSavedLogins"),
  useSavedLogins: () => mockState,
  useRemoveSavedLogin: () => mockRemove,
}));
jest.mock("@/app/hooks/useProjects", () => ({
  useProjects: () => ({
    results: [{ _id: "projects:a", name: "Acme staging" }],
  }),
}));
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }));

const login = (
  overrides: Partial<SavedLoginSummary> = {},
): SavedLoginSummary => ({
  _id: "saved_logins:1" as SavedLoginSummary["_id"],
  scope: "personal",
  name: "Staging admin",
  account_role: "admin",
  origins: ["https://staging.example.test"],
  status: "verified",
  cookie_count: 3,
  storage_origin_count: 1,
  state_bytes: 900,
  created_at: 1,
  updated_at: 1,
  ...overrides,
});

beforeEach(() => {
  mockCapture.mockClear();
  mockRemove.mockClear();
  mockState = {
    enabled: true,
    logins: [
      login(),
      login({
        _id: "saved_logins:2" as SavedLoginSummary["_id"],
        scope: "project",
        project_id: "projects:a" as SavedLoginSummary["project_id"],
        name: "Viewer",
        account_role: "viewer",
        status: "logged_out",
      }),
      login({
        _id: "saved_logins:3" as SavedLoginSummary["_id"],
        name: "Support",
        account_role: "support",
        status: "unknown",
      }),
    ],
  };
});

it("groups logins by scope with their status and the limits of what is saved", () => {
  render(<SavedLoginsTab />);
  const personal = screen.getByRole("region", { name: "Personal" });
  expect(within(personal).getByText("Staging admin")).toBeTruthy();
  expect(within(personal).getByText("Logged in")).toBeTruthy();
  expect(within(personal).getByText("Not checked")).toBeTruthy();
  expect(
    within(personal).getAllByText("https://staging.example.test"),
  ).toHaveLength(2);
  const project = screen.getByRole("region", { name: "Acme staging" });
  expect(within(project).getByText("Viewer")).toBeTruthy();
  expect(within(project).getByText("Needs login")).toBeTruthy();
  expect(screen.getByText(/IndexedDB/).textContent).toMatch(
    /not saved or restored/,
  );
  expect(screen.getByText(/only test accounts/)).toBeTruthy();
  expect(mockCapture).toHaveBeenCalledTimes(1);
  expect(mockCapture).toHaveBeenCalledWith("saved_test_logins_exposed", {
    surface: "settings",
  });
});

// Long unbroken values must wrap inside their box instead of overflowing it.
const LONG = "x".repeat(120);
const wrapsInside = (text: string, boundary: string) => {
  const element = screen.getByText(text);
  expect(element.className).toMatch(/\[overflow-wrap:anywhere\]|break-all/);
  let node: HTMLElement | null = element;
  while (node && !node.matches(boundary)) {
    if (node.className.includes("min-w-0")) return;
    node = node.parentElement;
  }
  throw new Error(`${text.slice(0, 12)} has no shrinkable box`);
};

it("wraps a long name, role and site inside the settings list", () => {
  mockState = {
    enabled: true,
    logins: [
      login({
        name: `N${LONG}`,
        account_role: `R${LONG}`,
        origins: [`https://${"o".repeat(120)}.example.test`],
      }),
    ],
  };
  render(<SavedLoginsTab />);
  wrapsInside(`N${LONG}`, "ul.divide-y > li");
  wrapsInside(`R${LONG}`, "ul.divide-y > li");
  wrapsInside(`https://${"o".repeat(120)}.example.test`, "ul.divide-y > li");
});

it("deletes a login only after confirmation", async () => {
  const user = userEvent.setup();
  render(<SavedLoginsTab />);
  await user.click(
    screen.getByRole("button", { name: "Delete saved login Viewer" }),
  );
  expect(mockRemove).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Delete" }));
  await waitFor(() =>
    expect(mockRemove).toHaveBeenCalledWith({
      savedLoginId: "saved_logins:2",
    }),
  );
});

it("keeps existing logins deletable when saved logins are off", () => {
  mockState = { enabled: false, logins: [login()] };
  render(<SavedLoginsTab />);
  expect(screen.getByText(/not available for your account/)).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Delete saved login Staging admin" }),
  ).toBeTruthy();
  expect(mockCapture).not.toHaveBeenCalled();
});

it("explains how to add the first login", () => {
  mockState = { enabled: true, logins: [] };
  render(<SavedLoginsTab />);
  expect(screen.getByText(/Take control/)).toBeTruthy();
  expect(screen.queryByRole("region")).toBeNull();
});
