import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  clearSavedLoginReauth,
  getSavedLoginReauth,
  type SavedLoginSummary,
} from "@/app/hooks/useSavedLogins";
import { SavedLoginsTab } from "../SavedLoginsTab";

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
}));
const mockGlobal = {
  initializeNewChat: jest.fn(),
  setActiveProjectId: jest.fn(),
  setChatMode: jest.fn(),
  setSandboxPreference: jest.fn(),
  closeSidebar: jest.fn(),
};
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => mockGlobal,
}));
const mockSetInput = jest.fn();
jest.mock("@/app/contexts/ComposerState", () => ({
  useComposerActions: () => ({ setInput: mockSetInput }),
}));
const mockUpsertDraft = jest.fn();
jest.mock("@/lib/utils/client-storage", () => ({
  upsertDraft: (...args: unknown[]) => mockUpsertDraft(...args),
}));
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
const mockToast = { error: jest.fn(), info: jest.fn() };
jest.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => mockToast.error(...args),
    info: (...args: unknown[]) => mockToast.info(...args),
  },
}));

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
  clearSavedLoginReauth();
  mockPush.mockClear();
  mockGlobal.initializeNewChat.mockClear();
  mockGlobal.setActiveProjectId.mockClear();
  mockGlobal.setChatMode.mockClear();
  mockGlobal.setSandboxPreference.mockClear();
  mockGlobal.closeSidebar.mockClear();
  mockSetInput.mockClear();
  mockUpsertDraft.mockClear();
  mockToast.error.mockClear();
  mockToast.info.mockClear();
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

it("keeps existing logins deletable and hides Sign in again when saved logins are off", () => {
  mockState = { enabled: false, logins: [login()] };
  render(<SavedLoginsTab />);
  expect(screen.getByText(/not available for your account/)).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Delete saved login Staging admin" }),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: /Sign in again/ })).toBeNull();
  expect(mockCapture).not.toHaveBeenCalled();
});

it("starts Sign in again for a personal login in a new Cloud Agent chat", async () => {
  const user = userEvent.setup();
  const onClose = jest.fn();
  mockState = {
    enabled: true,
    logins: [
      login({
        check_path: "/secure",
        identity_marker: "Welcome to the Secure Area",
      }),
    ],
  };
  render(<SavedLoginsTab onClose={onClose} />);
  await user.click(
    screen.getByRole("button", { name: "Sign in again for Staging admin" }),
  );
  expect(getSavedLoginReauth()).toEqual({
    savedLoginId: "saved_logins:1",
    scope: "personal",
    name: "Staging admin",
    accountRole: "admin",
    origins: ["https://staging.example.test"],
    checkPath: "/secure",
    identityMarker: "Welcome to the Secure Area",
    startedAt: expect.any(Number),
  });
  expect(mockGlobal.initializeNewChat).toHaveBeenCalledTimes(1);
  expect(mockGlobal.setChatMode).toHaveBeenCalledWith("agent");
  expect(mockGlobal.setSandboxPreference).toHaveBeenCalledWith("e2b", {
    remember: false,
  });
  expect(mockGlobal.setActiveProjectId).not.toHaveBeenCalled();
  expect(mockPush).toHaveBeenCalledWith("/");
  expect(mockSetInput).toHaveBeenCalledWith(
    expect.stringContaining("https://staging.example.test/secure"),
  );
  const prompt = mockSetInput.mock.calls[0]?.[0] as string;
  expect(prompt).toContain("refresh my saved login");
  expect(prompt).toContain("protected_browser tool's start_sign_in action");
  expect(prompt).toContain("browser_handoff");
  expect(prompt).not.toContain("in the Cloud browser");
  expect(mockUpsertDraft).toHaveBeenCalledWith(
    "new",
    expect.stringContaining("https://staging.example.test/secure"),
  );
  expect(mockGlobal.closeSidebar).toHaveBeenCalledTimes(1);
  expect(onClose).toHaveBeenCalledTimes(1);
  expect(mockToast.info).toHaveBeenCalledTimes(1);
});

it("starts Sign in again for a project login inside that project's scope", async () => {
  const user = userEvent.setup();
  const onClose = jest.fn();
  render(<SavedLoginsTab onClose={onClose} />);
  await user.click(
    screen.getByRole("button", { name: "Sign in again for Viewer" }),
  );
  expect(getSavedLoginReauth()).toEqual({
    savedLoginId: "saved_logins:2",
    scope: "project",
    projectId: "projects:a",
    name: "Viewer",
    accountRole: "viewer",
    origins: ["https://staging.example.test"],
    startedAt: expect.any(Number),
  });
  expect(mockGlobal.setSandboxPreference).toHaveBeenCalledWith("e2b", {
    remember: false,
  });
  expect(mockGlobal.setActiveProjectId).toHaveBeenCalledWith("projects:a");
  expect(mockPush).toHaveBeenCalledWith("/?project=projects%3Aa");
  expect(onClose).toHaveBeenCalledTimes(1);
});

it("records the created chat id on the Sign in again target when initializeNewChat returns one", async () => {
  const user = userEvent.setup();
  mockGlobal.initializeNewChat.mockReturnValueOnce("chat-created-1");
  render(<SavedLoginsTab />);
  await user.click(
    screen.getByRole("button", { name: "Sign in again for Staging admin" }),
  );
  expect(getSavedLoginReauth()?.chatId).toBe("chat-created-1");
});

it("includes extra allowed sites in the Sign in again prompt when a login has multiple origins", async () => {
  const user = userEvent.setup();
  mockState = {
    enabled: true,
    logins: [
      login({
        origins: ["https://staging.example.test", "https://auth.example.test"],
        check_path: "/login",
      }),
    ],
  };
  render(<SavedLoginsTab />);
  await user.click(
    screen.getByRole("button", { name: "Sign in again for Staging admin" }),
  );
  const prompt = mockSetInput.mock.calls[0]?.[0] as string;
  expect(prompt).toContain("https://staging.example.test/login");
  expect(prompt).toContain("https://auth.example.test");
  expect(prompt).toContain("refresh my saved login");
});

it("explains how to add the first login", () => {
  mockState = { enabled: true, logins: [] };
  render(<SavedLoginsTab />);
  expect(screen.getByText(/Take control/)).toBeTruthy();
  expect(screen.queryByRole("region")).toBeNull();
});
