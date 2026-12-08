import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { setMockQueryResult } from "@/__mocks__/convex-react";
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
jest.mock("@/app/hooks/useSavedLogins", () => ({
  ...jest.requireActual("@/app/hooks/useSavedLogins"),
  useSavedLoginsEnabled: () => mockEnabled,
}));

const draft = (overrides: Partial<SaveLoginDraft> = {}): SaveLoginDraft => ({
  ...EMPTY_SAVE_LOGIN_DRAFT,
  save: true,
  name: "Staging admin",
  accountRole: "admin",
  sites: "https://staging.example.test/login?next=/\napi.example.test",
  ...overrides,
});

beforeEach(() => {
  mockCapture.mockClear();
  mockEnabled = true;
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
});

describe("SavedLoginSaveResult", () => {
  it.each([
    [{ status: "pending" }, "Saving the login"],
    [{ status: "saved" }, "Login saved"],
    [{ status: "failed", code: "nothing_to_save" }, "Check the site list"],
    [{ status: "failed", code: "limit" }, "Delete one in Settings"],
    [{ status: "failed", code: "duplicate_name" }, "already uses that name"],
    [{ status: "failed" }, "Please try again"],
  ] as const)("reports %j", (result, text) => {
    render(<SavedLoginSaveResult result={result} />);
    expect(screen.getByRole("status").textContent).toContain(text);
  });
});
