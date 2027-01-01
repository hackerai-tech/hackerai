import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

let mockSubscription: "free" | "pro" | "team" = "team";
let mockAuth: {
  user?: { id: string };
  organizationId?: string;
  role?: string;
  roles?: string[];
} = { user: { id: "user_1" }, organizationId: "org_1", role: "admin" };

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => mockAuth,
}));

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    subscription: mockSubscription,
  }),
}));

jest.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));

jest.mock("../PersonalizationTab", () => ({
  PersonalizationTab: () => <div>Personalization content</div>,
}));

jest.mock("../DataControlsTab", () => ({
  DataControlsTab: () => <div>Data controls content</div>,
}));

jest.mock("../AgentsTab", () => ({
  AgentsTab: () => <div>Agents content</div>,
}));

jest.mock("../UsageTab", () => ({
  UsageTab: () => <div>Usage content</div>,
}));

jest.mock("../ExtraUsageSection", () => ({
  ExtraUsageSection: () => <div>Personal extra usage content</div>,
}));

jest.mock("../TeamExtraUsageSection", () => ({
  TeamExtraUsageSection: () => <div>Team extra usage content</div>,
}));

jest.mock("../AccountTab", () => ({
  AccountTab: ({ teamAdminOverride }: { teamAdminOverride?: boolean }) => (
    <div data-testid="account-tab-admin">{String(teamAdminOverride)}</div>
  ),
}));

const { SettingsDialog } =
  require("../SettingsDialog") as typeof import("../SettingsDialog");

describe("SettingsDialog", () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    mockSubscription = "team";
    mockAuth = {
      user: { id: "user_1" },
      organizationId: "org_1",
      role: "admin",
    };
    fetchMock = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ isAdmin: true }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it("refreshes current team role via lightweight /api/team/role on reopen without calling /api/team/members", async () => {
    const user = userEvent.setup();
    // Cached session still says member, but the user was promoted to admin mid-session.
    mockAuth = {
      user: { id: "user_1" },
      organizationId: "org_1",
      role: "member",
    };
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ isAdmin: false }),
    });

    const { rerender } = render(
      <SettingsDialog open onOpenChange={jest.fn()} />,
    );

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/team/role",
        expect.objectContaining({ signal: expect.any(AbortSignal) }),
      ),
    );
    expect(
      screen.queryByTestId("settings-tab-extra-usage"),
    ).not.toBeInTheDocument();

    // Close and reopen after mid-session promotion to admin.
    rerender(<SettingsDialog open={false} onOpenChange={jest.fn()} />);
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ isAdmin: true }),
    });
    rerender(<SettingsDialog open onOpenChange={jest.fn()} />);

    expect(await screen.findByTestId("settings-tab-extra-usage")).toBeVisible();

    // Switching to Account passes the refreshed admin state to AccountTab.
    await user.click(screen.getByTestId("settings-tab-account"));
    expect(await screen.findByTestId("account-tab-admin")).toHaveTextContent(
      "true",
    );

    // Never falls back to the heavy N+1 /api/team/members endpoint.
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).includes("/members")),
    ).toBe(false);
  });

  it("does not query /api/team/role for non-team subscriptions", () => {
    mockSubscription = "pro";
    render(<SettingsDialog open onOpenChange={jest.fn()} />);

    expect(screen.getByTestId("settings-tab-extra-usage")).toBeVisible();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ["team", "member", "Usage content"],
    ["team", "admin", "Team extra usage content"],
    ["pro", undefined, "Personal extra usage content"],
  ] as const)(
    "opens an Extra Usage request for a %s %s on: %s",
    async (subscription, role, content) => {
      mockSubscription = subscription;
      mockAuth = { user: { id: "user_1" }, organizationId: "org_1", role };
      fetchMock.mockResolvedValue({
        ok: true,
        json: async () => ({ isAdmin: role === "admin" }),
      });

      render(
        <SettingsDialog
          open
          onOpenChange={jest.fn()}
          initialTab="Extra Usage"
        />,
      );

      expect(await screen.findByText(content)).toBeVisible();
    },
  );

  it("lazily loads non-default tabs when selected", async () => {
    const user = userEvent.setup();
    render(<SettingsDialog open onOpenChange={jest.fn()} />);

    expect(screen.getByText("Personalization content")).toBeVisible();
    expect(screen.queryByText("Agents content")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("settings-tab-agents"));
    expect(await screen.findByText("Agents content")).toBeVisible();
  });
});
