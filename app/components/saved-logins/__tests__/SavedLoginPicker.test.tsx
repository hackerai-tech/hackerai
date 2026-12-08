import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { setMockQueryResult } from "@/__mocks__/convex-react";
import {
  getPendingSavedLoginIds,
  setPendingSavedLoginIds,
  type SavedLoginSummary,
} from "@/app/hooks/useSavedLogins";
import { SavedLoginPicker } from "../SavedLoginPicker";

const mockCapture = jest.fn();
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: (...args: unknown[]) => mockCapture(...args),
}));
const mockSetForChat = jest.fn(async (_args: unknown) => true);
let mockState: {
  enabled: boolean | undefined;
  logins: SavedLoginSummary[] | undefined;
};
jest.mock("@/app/hooks/useSavedLogins", () => ({
  ...jest.requireActual("@/app/hooks/useSavedLogins"),
  useSavedLogins: () => mockState,
  useSetChatSavedLogins: () => mockSetForChat,
}));
let mockGlobal: { sandboxPreference: string; activeProjectId?: string };
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => mockGlobal,
}));
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }));

const login = (
  id: string,
  name: string,
  overrides: Partial<SavedLoginSummary> = {},
): SavedLoginSummary => ({
  _id: `saved_logins:${id}` as SavedLoginSummary["_id"],
  scope: "personal",
  name,
  account_role: "tester",
  origins: ["https://staging.example.test"],
  status: "verified",
  cookie_count: 1,
  storage_origin_count: 0,
  state_bytes: 100,
  created_at: 1,
  updated_at: 1,
  ...overrides,
});
const admin = login("a", "Admin");
const viewer = login("b", "Viewer");
const support = login("c", "Support");
const otherProject = login("p", "Other project", {
  scope: "project",
  project_id: "projects:other" as SavedLoginSummary["project_id"],
});

beforeEach(() => {
  mockCapture.mockClear();
  mockSetForChat.mockClear();
  setPendingSavedLoginIds("chat-new", []);
  mockState = { enabled: true, logins: [admin, viewer, support, otherProject] };
  mockGlobal = { sandboxPreference: "e2b" };
  setMockQueryResult(null);
});

const open = async () => {
  const user = userEvent.setup();
  await user.click(screen.getByRole("button", { name: /Saved logins/ }));
  return user;
};

it("keeps a new chat's choice for its first message, up to two logins in scope", async () => {
  render(<SavedLoginPicker chatId="chat-new" />);
  const user = await open();
  expect(screen.queryByLabelText(/Other project/)).toBeNull();
  await user.click(screen.getByLabelText(/Admin/));
  await user.click(screen.getByLabelText(/Viewer/));
  expect(getPendingSavedLoginIds("chat-new")).toEqual([admin._id, viewer._id]);
  expect((screen.getByLabelText(/Support/) as HTMLInputElement).disabled).toBe(
    true,
  );
  expect(mockSetForChat).not.toHaveBeenCalled();
  expect(mockCapture).toHaveBeenCalledWith("saved_test_logins_exposed", {
    surface: "composer",
  });
});

it("writes an existing chat's choice to the chat", async () => {
  setMockQueryResult({
    id: "chat-1",
    project_id: "projects:other",
    sandbox_type: "e2b",
    saved_login_ids: [admin._id],
  });
  render(<SavedLoginPicker chatId="chat-1" />);
  expect(
    screen.getByRole("button", { name: /Saved logins/ }).textContent,
  ).toContain("1");
  const user = await open();
  expect((screen.getByLabelText(/Admin/) as HTMLInputElement).checked).toBe(
    true,
  );
  await user.click(screen.getByLabelText(/Other project/));
  await waitFor(() =>
    expect(mockSetForChat).toHaveBeenCalledWith({
      chatId: "chat-1",
      savedLoginIds: [admin._id, otherProject._id],
    }),
  );
  await user.click(screen.getByLabelText(/Admin/));
  await waitFor(() =>
    expect(mockSetForChat).toHaveBeenLastCalledWith({
      chatId: "chat-1",
      savedLoginIds: [],
    }),
  );
});

it("explains that saved logins need a Cloud run", () => {
  mockGlobal = { sandboxPreference: "desktop" };
  render(<SavedLoginPicker chatId="chat-new" />);
  const button = screen.getByRole("button", { name: /Saved logins/ });
  expect((button as HTMLButtonElement).disabled).toBe(true);
  expect(button.getAttribute("title")).toBe(
    "Saved logins work in Cloud runs only",
  );
});

it("stays hidden when saved logins are off or none apply", () => {
  mockState = { enabled: false, logins: [admin] };
  const { container, rerender } = render(
    <SavedLoginPicker chatId="chat-new" />,
  );
  expect(container.innerHTML).toBe("");
  mockState = { enabled: true, logins: [otherProject] };
  rerender(<SavedLoginPicker chatId="chat-new" />);
  expect(container.innerHTML).toBe("");
  expect(mockCapture).not.toHaveBeenCalled();
});

it("sends a new chat's choice with Agent requests only", () => {
  const { savedLoginRequestFields } = jest.requireActual(
    "@/app/hooks/useSavedLogins",
  );
  setPendingSavedLoginIds("chat-new", [admin._id]);
  expect(savedLoginRequestFields("chat-new", "agent")).toEqual({
    savedLoginIds: [admin._id],
  });
  expect(savedLoginRequestFields("chat-new", "ask")).toEqual({});
  expect(savedLoginRequestFields("chat-other", "agent")).toEqual({});
});
