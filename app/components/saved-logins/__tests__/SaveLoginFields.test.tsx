import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { setMockQueryResult } from "@/__mocks__/convex-react";
import {
  SAVED_LOGIN_REAUTH_TTL_MS,
  bindSavedLoginReauthChat,
  clearSavedLoginReauth,
  getSavedLoginReauth,
  savedLoginRequestFields,
  startSavedLoginReauth,
  type SavedLoginSummary,
} from "@/app/hooks/useSavedLogins";
import {
  EMPTY_SAVE_LOGIN_DRAFT,
  SaveLoginFields,
  SavedLoginSaveResult,
  buildSaveLoginRequest,
  type SaveLoginDraft,
} from "../SaveLoginFields";
import { validateSavedLoginOrigins } from "@/convex/lib/savedLoginFields";

const mockCapture = jest.fn();
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: (...args: unknown[]) => mockCapture(...args),
}));
let mockEnabled: boolean | undefined = true;
let mockLogins: SavedLoginSummary[] | undefined = undefined;
jest.mock("@/app/hooks/useSavedLogins", () => ({
  ...jest.requireActual("@/app/hooks/useSavedLogins"),
  useSavedLoginsEnabled: () => mockEnabled,
  useSavedLoginsList: () => mockLogins,
}));

const savedLogin = (
  overrides: Partial<SavedLoginSummary> = {},
): SavedLoginSummary => ({
  _id: "saved_logins:1" as SavedLoginSummary["_id"],
  scope: "personal",
  name: "Staging admin",
  account_role: "admin",
  origins: ["https://staging.example.test"],
  check_path: "/secure",
  identity_marker: "Welcome",
  status: "logged_out",
  cookie_count: 1,
  storage_origin_count: 0,
  state_bytes: 100,
  created_at: 1,
  updated_at: 1,
  ...overrides,
});

const draft = (overrides: Partial<SaveLoginDraft> = {}): SaveLoginDraft => ({
  ...EMPTY_SAVE_LOGIN_DRAFT,
  save: true,
  name: "Staging admin",
  accountRole: "admin",
  sites: "https://staging.example.test/login?next=/\napi.example.test",
  ...overrides,
});

beforeEach(() => {
  clearSavedLoginReauth();
  mockCapture.mockClear();
  mockEnabled = true;
  mockLogins = undefined;
  setMockQueryResult(null);
});

describe("buildSaveLoginRequest", () => {
  it("accepts a bare host:port: loopback over http, everything else over https", () => {
    const sites = [
      "localhost:3000",
      "staging.example.test:8443",
      "127.0.0.1:5173",
      "[::1]:8080",
      "app.localhost:3000",
      "localhost",
      "staging.example.test",
      "http://staging.example.test:8080/login",
    ];
    const origins = [
      "http://localhost:3000",
      "https://staging.example.test:8443",
      "http://127.0.0.1:5173",
      "http://[::1]:8080",
      "http://app.localhost:3000",
      "http://localhost",
      "https://staging.example.test",
      "http://staging.example.test:8080",
    ];
    for (const [index, site] of sites.entries()) {
      expect(buildSaveLoginRequest(draft({ sites: site }))).toMatchObject({
        request: { origins: [origins[index]] },
      });
      // The server refuses anything but exact origins; every origin the
      // fields produce passes its check.
      expect(validateSavedLoginOrigins([origins[index]])).toEqual([
        origins[index],
      ]);
    }
    expect(() => validateSavedLoginOrigins(["localhost:3000"])).toThrow();
  });

  it.each(["javascript:alert(1)", "mailto:a@example.test", "data:text/html,x"])(
    "still refuses a non-web scheme: %s",
    (site) => {
      expect(buildSaveLoginRequest(draft({ sites: site }))).toEqual({
        error: "Use http or https sites",
      });
    },
  );

  it("sends nothing unless the user chose to save", () => {
    expect(buildSaveLoginRequest({ ...draft(), save: false })).toEqual({
      request: undefined,
    });
  });

  it("turns pasted pages into exact origins and keeps optional fields out when blank", () => {
    expect(buildSaveLoginRequest(draft())).toEqual({
      request: {
        name: "Staging admin",
        accountRole: "admin",
        origins: ["https://staging.example.test", "https://api.example.test"],
        scope: "personal",
      },
    });
    expect(
      buildSaveLoginRequest(
        draft({
          checkPath: " /account ",
          identityMarker: " Signed in as admin ",
          scope: "project",
        }),
      ),
    ).toMatchObject({
      request: {
        checkPath: "/account",
        identityMarker: "Signed in as admin",
        scope: "project",
      },
    });
  });

  it.each([
    [{ name: " " }, "Name the login"],
    [{ accountRole: "" }, "Add the account role"],
    [{ sites: "" }, "Add at least one site"],
    [{ sites: "ftp://files.example.test" }, "Use http or https sites"],
    [
      { sites: Array.from({ length: 6 }, (_, i) => `s${i}.test`).join("\n") },
      "Add up to 5 sites",
    ],
    [{ checkPath: "account" }, "The check page must start with /"],
  ])("explains an incomplete form %#", (overrides, error) => {
    expect(buildSaveLoginRequest(draft(overrides))).toEqual({
      error,
    });
    // The same validation errors still apply when updating an existing login.
    expect(
      buildSaveLoginRequest(
        draft({
          ...overrides,
          replaceSavedLoginId:
            "saved_logins:1" as SaveLoginDraft["replaceSavedLoginId"],
        }),
      ),
    ).toEqual({ error });
  });

  it("includes replaceSavedLoginId when updating an existing login", () => {
    expect(
      buildSaveLoginRequest(
        draft({
          replaceSavedLoginId:
            "saved_logins:1" as SaveLoginDraft["replaceSavedLoginId"],
        }),
      ),
    ).toMatchObject({
      request: {
        name: "Staging admin",
        replaceSavedLoginId: "saved_logins:1",
      },
    });
  });
});

function Harness({ chatId = "chat-1" }: { chatId?: string }) {
  const [value, setValue] = useState(EMPTY_SAVE_LOGIN_DRAFT);
  return (
    <>
      <SaveLoginFields chatId={chatId} value={value} onChange={setValue} />
      <output data-testid="draft">{JSON.stringify(value)}</output>
    </>
  );
}

describe("SaveLoginFields", () => {
  it("collects the login details with the limits of what is saved", async () => {
    const user = userEvent.setup();
    setMockQueryResult({ id: "chat-1", project_id: "projects:a" });
    render(<Harness />);
    expect(screen.queryByLabelText("Name")).toBeNull();
    await user.click(screen.getByLabelText(/Save this login/));
    await user.type(screen.getByLabelText("Name"), "Staging admin");
    await user.type(screen.getByLabelText("Account role"), "admin");
    await user.type(
      screen.getByLabelText("Sites"),
      "https://staging.example.test",
    );
    expect(screen.getByText(/IndexedDB/).textContent).toMatch(/not saved/);
    expect(screen.getByText(/only test accounts/)).toBeTruthy();
    const value = JSON.parse(screen.getByTestId("draft").textContent!);
    expect(value).toMatchObject({
      save: true,
      name: "Staging admin",
      accountRole: "admin",
      sites: "https://staging.example.test",
      scope: "project",
    });
    expect(mockCapture).toHaveBeenCalledWith("saved_test_logins_exposed", {
      surface: "takeover_exit",
    });
  });

  it("offers only personal scope outside a project and hides when off", () => {
    const { container, rerender } = render(<Harness />);
    expect(screen.queryByLabelText("Keep it for")).toBeNull();
    mockEnabled = false;
    rerender(<Harness chatId="chat-2" />);
    expect(container.querySelector("input")).toBeNull();
  });

  it("prefills and locks scope when started from Settings Sign in again", async () => {
    const user = userEvent.setup();
    const target = savedLogin();
    mockLogins = [target];
    setMockQueryResult({ id: "chat-1", project_id: "projects:a" });
    startSavedLoginReauth(target);
    render(<Harness />);
    await waitFor(() => {
      const value = JSON.parse(screen.getByTestId("draft").textContent!);
      expect(value).toMatchObject({
        save: true,
        name: "Staging admin",
        accountRole: "admin",
        sites: "https://staging.example.test",
        checkPath: "/secure",
        identityMarker: "Welcome",
        scope: "personal",
        replaceSavedLoginId: "saved_logins:1",
      });
    });
    expect(
      screen.getByText(/Updating .*Staging admin.* in place/),
    ).toBeTruthy();
    expect(screen.queryByLabelText("Keep it for")).toBeNull();

    // Switching back to "New saved login" clears replaceSavedLoginId and restores scope.
    await user.selectOptions(screen.getByLabelText("Save to"), "");
    expect(getSavedLoginReauth()).toBeNull();
    expect(screen.getByLabelText("Keep it for")).toBeTruthy();
    const updated = JSON.parse(screen.getByTestId("draft").textContent!);
    expect(updated.replaceSavedLoginId).toBeUndefined();
    expect(updated.scope).toBe("project");
  });

  it("never prefills a project Sign in again target outside its own project", async () => {
    const projectLogin = savedLogin({
      _id: "saved_logins:p" as SavedLoginSummary["_id"],
      scope: "project",
      project_id: "projects:a" as SavedLoginSummary["project_id"],
      name: "Project viewer",
    });
    mockLogins = [projectLogin];
    startSavedLoginReauth(projectLogin);

    // Outside the project (personal chat): must not prefill or offer it.
    setMockQueryResult({ id: "chat-personal" });
    const { unmount } = render(<Harness chatId="chat-personal" />);
    const personalDraft = JSON.parse(screen.getByTestId("draft").textContent!);
    expect(personalDraft.save).toBe(false);
    expect(personalDraft.replaceSavedLoginId).toBeUndefined();
    unmount();

    // Inside the matching project: prefills with project scope and id.
    setMockQueryResult({ id: "chat-proj", project_id: "projects:a" });
    render(<Harness chatId="chat-proj" />);
    await waitFor(() => {
      const projectDraft = JSON.parse(screen.getByTestId("draft").textContent!);
      expect(projectDraft).toMatchObject({
        save: true,
        scope: "project",
        replaceSavedLoginId: "saved_logins:p",
      });
    });
  });

  it("clears a Sign in again target that was deleted before exit", async () => {
    const gone = savedLogin();
    mockLogins = [];
    startSavedLoginReauth(gone);
    render(<Harness />);
    await waitFor(() => expect(getSavedLoginReauth()).toBeNull());
    const value = JSON.parse(screen.getByTestId("draft").textContent!);
    expect(value.replaceSavedLoginId).toBeUndefined();
  });

  it("does not auto-check Save this login in an unrelated chat once bound or after TTL expiry", () => {
    const target = savedLogin();
    mockLogins = [target];
    startSavedLoginReauth(target);
    savedLoginRequestFields("chat-reauth", "agent");
    expect(getSavedLoginReauth()?.chatId).toBe("chat-reauth");

    // A later unrelated takeover in another chat must stay unchecked.
    const { unmount } = render(<Harness chatId="chat-other" />);
    const unrelated = JSON.parse(screen.getByTestId("draft").textContent!);
    expect(unrelated.save).toBe(false);
    expect(unrelated.replaceSavedLoginId).toBeUndefined();
    unmount();

    // Expired target is dropped and never prefills even in the bound chat.
    const nowSpy = jest
      .spyOn(Date, "now")
      .mockReturnValue(Date.now() + SAVED_LOGIN_REAUTH_TTL_MS + 1000);
    try {
      expect(getSavedLoginReauth()).toBeNull();
      render(<Harness chatId="chat-reauth" />);
      const expired = JSON.parse(screen.getByTestId("draft").textContent!);
      expect(expired.save).toBe(false);
      expect(expired.replaceSavedLoginId).toBeUndefined();
    } finally {
      nowSpy.mockRestore();
      // Keep bindSavedLoginReauthChat exercised for no-op on empty chatId.
      bindSavedLoginReauthChat("");
    }

    // Sending an Agent message outside a project target's project clears it instead of binding.
    startSavedLoginReauth(
      savedLogin({
        _id: "saved_logins:p2" as SavedLoginSummary["_id"],
        scope: "project",
        project_id: "projects:a" as SavedLoginSummary["project_id"],
      }),
    );
    savedLoginRequestFields("chat-wrong-project", "agent", "projects:other");
    expect(getSavedLoginReauth()).toBeNull();
  });
});

describe("SavedLoginSaveResult", () => {
  it.each([
    [{ status: "pending" }, "Saving the login"],
    [{ status: "saved" }, "Login saved"],
    [{ status: "failed", code: "nothing_to_save" }, "Check the site list"],
    [{ status: "failed", code: "limit" }, "Delete one in Settings"],
    [{ status: "failed", code: "duplicate_name" }, "already uses that name"],
    [{ status: "failed", code: "not_found" }, "that saved login was deleted"],
    [{ status: "failed" }, "Please try again"],
  ] as const)("reports %j", (result, text) => {
    render(<SavedLoginSaveResult result={result} />);
    expect(screen.getByRole("status").textContent).toContain(text);
    if (result.status === "failed" && result.code === "not_found") {
      expect(screen.getByRole("status").textContent).not.toContain(
        "Please try again",
      );
    }
  });
});
