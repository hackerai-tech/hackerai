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
const mockList = jest.fn((shouldFetch?: boolean) =>
  shouldFetch ? mockState.logins : undefined,
);
let mockState: {
  enabled: boolean | undefined;
  logins: SavedLoginSummary[] | undefined;
};
jest.mock("@/app/hooks/useSavedLogins", () => ({
  ...jest.requireActual("@/app/hooks/useSavedLogins"),
  useSavedLoginsEnabled: () => mockState.enabled,
  useSavedLoginsList: (shouldFetch?: boolean) => mockList(shouldFetch),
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
  mockList.mockClear();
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
  // Consecutive click before the subscription updates builds on optimistic
  // state, keeping Other project selected when Admin is unchecked.
  await user.click(screen.getByLabelText(/Admin/));
  await waitFor(() =>
    expect(mockSetForChat).toHaveBeenLastCalledWith({
      chatId: "chat-1",
      savedLoginIds: [otherProject._id],
    }),
  );
  expect((screen.getByLabelText(/Admin/) as HTMLInputElement).checked).toBe(
    false,
  );
  expect(
    (screen.getByLabelText(/Other project/) as HTMLInputElement).checked,
  ).toBe(true);
});

it("preserves consecutive selections on an empty existing chat and reverts on failure", async () => {
  setMockQueryResult({
    id: "chat-2",
    project_id: "projects:other",
    sandbox_type: "e2b",
    saved_login_ids: [],
  });
  let resolveFirst!: () => void;
  mockSetForChat.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        resolveFirst = resolve;
      }),
  );
  render(<SavedLoginPicker chatId="chat-2" />);
  const user = await open();
  await user.click(screen.getByLabelText(/Admin/));
  await user.click(screen.getByLabelText(/Other project/));
  expect((screen.getByLabelText(/Admin/) as HTMLInputElement).checked).toBe(
    true,
  );
  expect(
    (screen.getByLabelText(/Other project/) as HTMLInputElement).checked,
  ).toBe(true);
  resolveFirst();
  await waitFor(() => expect(mockSetForChat).toHaveBeenCalledTimes(2));
  expect(mockSetForChat).toHaveBeenNthCalledWith(1, {
    chatId: "chat-2",
    savedLoginIds: [admin._id],
  });
  expect(mockSetForChat).toHaveBeenNthCalledWith(2, {
    chatId: "chat-2",
    savedLoginIds: [admin._id, otherProject._id],
  });

  // On mutation failure, optimistic selection rolls back to the last confirmed server state.
  mockSetForChat.mockRejectedValueOnce(new Error("boom"));
  await user.click(screen.getByLabelText(/Admin/));
  await waitFor(() =>
    expect((screen.getByLabelText(/Admin/) as HTMLInputElement).checked).toBe(
      false,
    ),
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

it("waits for the flag before subscribing to saved logins and stays hidden when off or none apply", () => {
  mockState = { enabled: undefined, logins: [admin] };
  const { container, rerender } = render(
    <SavedLoginPicker chatId="chat-new" />,
  );
  expect(container.innerHTML).toBe("");
  expect(mockList).toHaveBeenLastCalledWith(false);

  mockState = { enabled: false, logins: [admin] };
  rerender(<SavedLoginPicker chatId="chat-new" />);
  expect(container.innerHTML).toBe("");
  expect(mockList).toHaveBeenLastCalledWith(false);

  mockState = { enabled: true, logins: [otherProject] };
  rerender(<SavedLoginPicker chatId="chat-new" />);
  expect(container.innerHTML).toBe("");
  expect(mockList).toHaveBeenLastCalledWith(true);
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

it("wraps a long name and role inside the popover", async () => {
  mockState = {
    enabled: true,
    logins: [login("l", `N${LONG}`, { account_role: `R${LONG}` })],
  };
  render(<SavedLoginPicker chatId="chat-new" />);
  await open();
  wrapsInside(`N${LONG}`, "li");
  wrapsInside(`R${LONG}`, "li");
});

it("never shows or sends a deleted or out-of-scope login stored on a chat", async () => {
  // A personal chat whose row still names a deleted login and a project one.
  setMockQueryResult({
    id: "chat-1",
    sandbox_type: "e2b",
    saved_login_ids: ["saved_logins:gone", viewer._id, otherProject._id],
  });
  render(<SavedLoginPicker chatId="chat-1" />);
  expect(
    screen.getByRole("button", { name: /Saved logins/ }).textContent,
  ).toContain("1");
  const user = await open();
  expect((screen.getByLabelText(/Support/) as HTMLInputElement).disabled).toBe(
    false,
  );
  await user.click(screen.getByLabelText(/Support/));
  await waitFor(() =>
    expect(mockSetForChat).toHaveBeenCalledWith({
      chatId: "chat-1",
      savedLoginIds: [viewer._id, support._id],
    }),
  );
  await user.click(screen.getByLabelText(/Viewer/));
  await waitFor(() =>
    expect(mockSetForChat).toHaveBeenLastCalledWith({
      chatId: "chat-1",
      savedLoginIds: [support._id],
    }),
  );
});

it("drops a new chat's pending login once it is deleted or leaves the chat's scope", async () => {
  setPendingSavedLoginIds("chat-new", [otherProject._id, admin._id]);
  render(<SavedLoginPicker chatId="chat-new" />);
  await waitFor(() =>
    expect(getPendingSavedLoginIds("chat-new")).toEqual([admin._id]),
  );
  mockState = { enabled: true, logins: [viewer, support] };
  render(<SavedLoginPicker chatId="chat-new" />);
  await waitFor(() => expect(getPendingSavedLoginIds("chat-new")).toEqual([]));
});
