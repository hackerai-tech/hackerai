import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

let mockSubscription: "free" | "pro" | "team" = "team";
let mockAuth: {
  role?: string;
  roles?: string[];
} = { role: "admin" };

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

const { SettingsDialog } =
  require("../SettingsDialog") as typeof import("../SettingsDialog");

describe("SettingsDialog", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSubscription = "team";
    mockAuth = { role: "admin" };
  });

  it("derives team admin visibility for Extra Usage from useAuth role without fetching /api/team/members", () => {
    const fetchSpy = jest.fn();
    const originalFetch = global.fetch;
    global.fetch = fetchSpy as unknown as typeof fetch;

    try {
      const { rerender } = render(
        <SettingsDialog open onOpenChange={jest.fn()} />,
      );

      expect(screen.getByTestId("settings-tab-extra-usage")).toBeVisible();
      expect(fetchSpy).not.toHaveBeenCalled();

      mockAuth = { role: "member" };
      rerender(<SettingsDialog open onOpenChange={jest.fn()} />);

      expect(
        screen.queryByTestId("settings-tab-extra-usage"),
      ).not.toBeInTheDocument();
      expect(fetchSpy).not.toHaveBeenCalled();

      mockAuth = { role: undefined, roles: ["admin"] };
      rerender(<SettingsDialog open onOpenChange={jest.fn()} />);

      expect(screen.getByTestId("settings-tab-extra-usage")).toBeVisible();
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      global.fetch = originalFetch;
    }
  });

  it("lazily loads non-default tabs when selected", async () => {
    const user = userEvent.setup();
    render(<SettingsDialog open onOpenChange={jest.fn()} />);

    expect(screen.getByText("Personalization content")).toBeVisible();
    expect(screen.queryByText("Agents content")).not.toBeInTheDocument();

    await user.click(screen.getByTestId("settings-tab-agents"));
    expect(await screen.findByText("Agents content")).toBeVisible();
  });
});
