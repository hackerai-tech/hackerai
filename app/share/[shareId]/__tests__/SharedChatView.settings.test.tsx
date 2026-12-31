import "@testing-library/jest-dom";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { openSettingsDialog } from "@/lib/utils/settings-dialog";
import { SharedChatView } from "../SharedChatView";

const mockClient = {
  query: jest.fn().mockResolvedValue({
    chat: { id: "task", title: "Shared task", share_date: 1 },
    messages: [],
  }),
};
let mockUser: { id: string } | null = null;

jest.mock("convex/react", () => ({
  useConvex: () => mockClient,
  useMutation: () => jest.fn(),
  useConvexAuth: () => ({ isLoading: false, isAuthenticated: true }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => false }));
jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: mockUser, loading: false }),
}));
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    chatSidebarOpen: true,
    setChatSidebarOpen: jest.fn(),
  }),
}));
jest.mock("@/app/contexts/ComposerState", () => ({
  useComposerInput: () => "",
}));
jest.mock("@/app/components/ComputerSidebar", () => ({
  ComputerSidebarBase: () => null,
}));
jest.mock("@/app/components/Header", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("@/app/components/ChatHeader", () => ({
  __esModule: true,
  default: () => null,
}));
jest.mock("@/app/components/ChatInput", () => ({ ChatInput: () => null }));
jest.mock("@/app/components/KeyboardShortcuts", () => ({
  KeyboardShortcuts: () => null,
}));
jest.mock("@/app/hooks/useUpgrade", () => ({
  useUpgrade: () => ({ handleUpgrade: jest.fn(), upgradeLoading: false }),
}));
jest.mock("../SharedMessages", () => ({
  SharedMessages: () => <p>Shared conversation</p>,
}));
jest.mock("@/app/components/Sidebar", () => {
  const settings = jest.requireActual("@/lib/utils/settings-dialog");
  return {
    __esModule: true,
    default: () => (
      <>
        <button onClick={() => settings.openSettingsDialog()}>Settings</button>
        <button onClick={() => settings.openSettingsDialog("Extra Usage")}>
          Extra usage
        </button>
      </>
    ),
  };
});
jest.mock("@/app/components/SettingsDialog", () => {
  const renewal = jest.requireActual("@/lib/billing/renewal-switch-dialog");
  const offer = {
    targetPlan: "pro-plus-monthly-plan",
    targetAmountDollars: 60,
    currency: "usd",
  };
  const SettingsDialog = ({
    open,
    onOpenChange,
    initialTab,
  }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    initialTab: string | null;
  }) =>
    open ? (
      <div role="dialog" aria-label="Settings">
        <p>Tab: {initialTab ?? "default"}</p>
        <button onClick={() => onOpenChange(false)}>Close settings</button>
        <button
          onClick={() =>
            renewal.openRenewalSwitch({
              offer,
              surface: "account_settings",
              renewalAmount: "$200.00",
              onChanged: async () => undefined,
            })
          }
        >
          Switch plan
        </button>
      </div>
    ) : null;
  return { SettingsDialog };
});

const renderSharedTask = async () => {
  render(<SharedChatView shareId="12345678-1234-1234-1234-123456789012" />);
  await screen.findByText("Shared conversation");
};

it("opens Settings, and the requested tab, for a signed-in viewer", async () => {
  mockUser = { id: "viewer" };
  await renderSharedTask();

  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  expect(
    await screen.findByRole("dialog", { name: "Settings" }),
  ).toHaveTextContent("Tab: default");

  fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Extra usage" }));
  expect(
    await screen.findByRole("dialog", { name: "Settings" }),
  ).toHaveTextContent("Tab: Extra Usage");
});

it("opens the renewal switch that Account settings offers", async () => {
  mockUser = { id: "viewer" };
  await renderSharedTask();

  fireEvent.click(await screen.findByRole("button", { name: "Settings" }));
  fireEvent.click(await screen.findByRole("button", { name: "Switch plan" }));

  expect(
    await screen.findByRole("dialog", { name: "Switch to Pro+" }),
  ).toHaveTextContent("$200.00");
});

it("does not open Settings for a signed-out viewer", async () => {
  mockUser = null;
  await renderSharedTask();

  await act(async () => openSettingsDialog());

  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});
