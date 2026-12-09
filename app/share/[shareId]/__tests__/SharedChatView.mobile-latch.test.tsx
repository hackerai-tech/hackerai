import "@testing-library/jest-dom";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { SharedChatView } from "../SharedChatView";

const mockClient = {
  query: jest.fn().mockResolvedValue({
    chat: { id: "task", title: "Shared task", share_date: 1 },
    messages: [],
  }),
};

jest.mock("convex/react", () => ({
  useConvex: () => mockClient,
  useMutation: () => jest.fn(),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => true }));
jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { id: "qa" }, loading: false }),
}));
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => {
    const [chatSidebarOpen, setChatSidebarOpen] =
      require("react").useState(false);
    return { chatSidebarOpen, setChatSidebarOpen };
  },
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
  KeyboardShortcuts: ({
    onToggleMobileSidebar,
  }: {
    onToggleMobileSidebar: () => void;
  }) => (
    <button type="button" onClick={onToggleMobileSidebar}>
      Toggle mobile sidebar
    </button>
  ),
}));
jest.mock("../SharedMessages", () => ({
  SharedMessages: () => <p>Shared conversation</p>,
}));
// Keep SheetContent mounted across open->closed transition to simulate the 300ms
// closing slide animation where children must stay rendered until unmount.
jest.mock("@/components/ui/sheet", () => ({
  Sheet: ({ open, children }: { open: boolean; children: ReactNode }) => (
    <div data-testid="sheet" data-state={open ? "open" : "closed"}>
      {children}
    </div>
  ),
  SheetContent: ({ children }: { children: ReactNode }) => (
    <div data-testid="sheet-content">{children}</div>
  ),
  SheetTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}));
jest.mock("@/app/components/Sidebar", () => ({
  __esModule: true,
  default: ({ onClose }: { onClose: () => void }) => (
    <div data-testid="mobile-main-sidebar">
      <button type="button" onClick={onClose}>
        Close sidebar
      </button>
    </div>
  ),
}));

describe("SharedChatView mobile sidebar latch", () => {
  it("defers loading MainSidebar until first open and keeps it mounted during close animation", async () => {
    render(<SharedChatView shareId="12345678-1234-1234-1234-123456789012" />);

    await screen.findByText("Shared conversation");
    expect(screen.queryByTestId("mobile-main-sidebar")).not.toBeInTheDocument();

    fireEvent.click(
      await screen.findByRole("button", { name: "Toggle mobile sidebar" }),
    );
    expect(await screen.findByTestId("mobile-main-sidebar")).toBeVisible();
    expect(screen.getByTestId("sheet")).toHaveAttribute("data-state", "open");

    fireEvent.click(screen.getByRole("button", { name: "Close sidebar" }));
    expect(screen.getByTestId("sheet")).toHaveAttribute("data-state", "closed");
    expect(screen.getByTestId("mobile-main-sidebar")).toBeInTheDocument();
  });
});
