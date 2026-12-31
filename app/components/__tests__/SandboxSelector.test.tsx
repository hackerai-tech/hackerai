import "@testing-library/jest-dom";
import {
  render,
  screen,
  waitFor,
  fireEvent,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";

let mockIsMobile: boolean | undefined = false;
jest.mock("@/hooks/use-mobile", () => ({ useIsMobile: () => mockIsMobile }));

const mockGlobalState = {
  subscription: "free",
  localConnections: [] as
    | Array<{
        connectionId: string;
        environmentId?: string;
        isDesktop: boolean;
        name?: string;
        osInfo?: { hostname?: string };
      }>
    | undefined,
  desktopBridgeStatus: "connecting",
  desktopEnvironmentId: undefined as string | undefined,
  setAgentPermissionMode: jest.fn(),
};
let mockPresenceConnections: Array<{
  connectionId: string;
  online: boolean;
}> = [];

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => mockGlobalState,
}));

jest.mock("@/app/hooks/useTauri", () => ({
  useTauri: () => ({ isTauri: true }),
}));

jest.mock("@/app/download/DownloadSection", () => ({
  detectPlatform: () => ({ platform: "linux", downloadUrl: "/download" }),
}));

const mockRedirectToPricing = jest.fn();
const mockToastInfo = jest.fn();
let mockBillingEnabled = true;

jest.mock("sonner", () => ({
  toast: { info: (...args: unknown[]) => mockToastInfo(...args) },
}));

jest.mock("@/app/contexts/BillingAvailability", () => ({
  useBillingEnabled: () => mockBillingEnabled,
}));

jest.mock("@/app/hooks/usePricingDialog", () => ({
  redirectToPricing: (...args: unknown[]) => mockRedirectToPricing(...args),
}));

const { SandboxSelector } =
  require("../SandboxSelector") as typeof import("../SandboxSelector");

describe("SandboxSelector", () => {
  it("keeps routine cloud selection free of workspace management", () => {
    mockGlobalState.subscription = "pro";
    const onChange = jest.fn();
    render(<SandboxSelector value="e2b" onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Cloud" }));
    expect(fetch).not.toHaveBeenCalledWith(
      "/api/sandbox/workspaces?manage=1",
      expect.any(Object),
    );

    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Cloud" }),
    );
    expect(onChange).toHaveBeenCalledWith("e2b");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
  it.each([true, false])(
    "closes the menu when the mobile layout changes from %s",
    async (mobile) => {
      mockIsMobile = mobile;
      const { rerender } = render(<SandboxSelector value="e2b" />);
      fireEvent.click(screen.getByRole("button", { name: "Cloud" }));
      expect(screen.getByRole("dialog")).toBeVisible();
      mockIsMobile = !mobile;
      rerender(<SandboxSelector value="e2b" />);
      await waitFor(() =>
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
      );
      fireEvent.click(screen.getByRole("button", { name: "Cloud" }));
      expect(screen.getByRole("dialog")).toBeVisible();
    },
  );

  it("keeps its trigger within constrained mobile toolbars", () => {
    render(<SandboxSelector value="desktop" />);

    expect(screen.getByRole("button", { name: /This computer/i })).toHaveClass(
      "max-w-full",
      "min-w-0",
      "shrink",
    );
  });

  beforeEach(() => {
    mockIsMobile = false;
    mockGlobalState.subscription = "free";
    mockGlobalState.localConnections = [];
    mockGlobalState.desktopBridgeStatus = "connecting";
    mockGlobalState.desktopEnvironmentId = undefined;
    mockGlobalState.setAgentPermissionMode.mockClear();
    mockRedirectToPricing.mockClear();
    mockToastInfo.mockClear();
    mockBillingEnabled = true;
    mockPresenceConnections = [];
    global.fetch = jest.fn().mockImplementation(async () => ({
      ok: true,
      json: async () => ({ connections: mockPresenceConnections }),
    })) as typeof fetch;
  });

  it("shows This computer reconnecting instead of Cloud while Desktop reconnects", () => {
    render(<SandboxSelector value="desktop" />);

    expect(
      screen.getByRole("button", { name: /This computer reconnecting/i }),
    ).toBeInTheDocument();
  });

  it("retains the reconnecting label for the current stable Desktop identity", () => {
    mockGlobalState.desktopEnvironmentId = "this-desktop";
    render(<SandboxSelector value="desktop-environment:this-desktop" />);
    expect(
      screen.getByRole("button", { name: /This computer reconnecting/i }),
    ).toBeInTheDocument();
  });

  it("shows separate exact CLI sessions despite matching claimed machine IDs", () => {
    mockGlobalState.desktopBridgeStatus = "connected";
    mockGlobalState.localConnections = [
      {
        connectionId: "old-session",
        environmentId: "same-computer",
        isDesktop: false,
        name: "Kali",
      },
      {
        connectionId: "new-session",
        environmentId: "same-computer",
        isDesktop: false,
        name: "Kali",
      },
      {
        connectionId: "other-session",
        environmentId: "other-computer",
        isDesktop: false,
        name: "Other",
      },
    ];
    render(<SandboxSelector value="old-session" />);
    fireEvent.click(screen.getByRole("button", { name: "Kali (old-sess)" }));
    expect(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Kali (old-sess)",
      }),
    ).toBeInTheDocument();
    expect(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Kali (new-sess)",
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Other (other-se)" }),
    ).toBeInTheDocument();
  });

  it("keeps the selected computer label neutral while connections hydrate", () => {
    mockGlobalState.desktopBridgeStatus = "idle";
    mockGlobalState.localConnections = undefined;

    render(<SandboxSelector value="desktop" />);

    expect(
      screen.getByRole("button", { name: /^This computer$/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/This computer unavailable/i),
    ).not.toBeInTheDocument();
  });

  it("shows This computer unavailable instead of Cloud after Desktop recovery fails", () => {
    mockGlobalState.desktopBridgeStatus = "failed";
    mockGlobalState.localConnections = [
      { connectionId: "stale-desktop", isDesktop: true },
    ];

    render(<SandboxSelector value="desktop" />);

    expect(
      screen.getByRole("button", { name: /This computer unavailable/i }),
    ).toBeInTheDocument();
  });

  it("shows the selected remote runner when it is connected", () => {
    mockGlobalState.desktopBridgeStatus = "connected";
    mockGlobalState.localConnections = [
      {
        connectionId: "remote-kali",
        isDesktop: false,
        name: "Kali VM",
        osInfo: { hostname: "4p3x" },
      },
    ];

    render(<SandboxSelector value="remote-kali" />);

    expect(screen.getByRole("button", { name: /4p3x/i })).toBeInTheDocument();
  });

  it.each([
    ["failed", "This computer unavailable"],
    ["connecting", "This computer reconnecting"],
  ])(
    "keeps the compact %s label short with an accessible status",
    (status, label) => {
      mockGlobalState.desktopBridgeStatus = status;
      render(<SandboxSelector value="desktop" compact />);

      expect(screen.getByText("This computer")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: label })).toHaveAttribute(
        "title",
        label,
      );
      expect(screen.queryByText(label)).not.toBeInTheDocument();
    },
  );

  it("caps long remote names in the chat toolbar without losing the full name", () => {
    const hostname = "admin1-HP-EliteDesk-800-G3-SFF-with-a-long-suffix";
    mockGlobalState.desktopBridgeStatus = "connected";
    mockGlobalState.localConnections = [
      {
        connectionId: "remote-office-pc",
        isDesktop: false,
        name: "Office PC",
        osInfo: { hostname },
      },
    ];

    render(<SandboxSelector value="remote-office-pc" size="toolbar" />);

    const label = `${hostname} (remote-o)`;
    expect(screen.getByRole("button", { name: label })).toHaveClass(
      "max-w-full",
      "sm:max-w-[min(100%,16rem)]",
      "min-w-0",
    );
    expect(screen.getByTitle(label)).toBeInTheDocument();
    expect(screen.getByText(label)).toHaveClass(
      "min-w-0",
      "flex-1",
      "truncate",
    );
  });

  it("preserves Desktop while the bridge reconnects even with another healthy runner", async () => {
    const onChange = jest.fn();
    mockGlobalState.localConnections = [
      { connectionId: "stale-desktop", isDesktop: true },
      {
        connectionId: "remote-kali",
        isDesktop: false,
        name: "Kali VM",
        osInfo: { hostname: "4p3x" },
      },
    ];
    mockPresenceConnections = [
      { connectionId: "stale-desktop", online: false },
      { connectionId: "remote-kali", online: true },
    ];

    render(<SandboxSelector value="desktop" onChange={onChange} />);

    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(onChange).not.toHaveBeenCalled();
  });

  it.each(["desktop", "remote-kali"])(
    "keeps a paid user's disconnected %s until Cloud is explicitly chosen",
    async (value) => {
      mockGlobalState.subscription = "pro";
      mockGlobalState.desktopBridgeStatus = "connected";
      mockGlobalState.localConnections = [
        {
          connectionId: value,
          isDesktop: value === "desktop",
          name: "My computer",
        },
      ];
      const onChange = jest.fn();
      const { rerender } = render(
        <SandboxSelector value={value} onChange={onChange} />,
      );
      mockGlobalState.localConnections = [];
      mockGlobalState.desktopBridgeStatus = "failed";
      rerender(<SandboxSelector value={value} onChange={onChange} />);
      expect(onChange).not.toHaveBeenCalled();
      fireEvent.click(
        screen.getByRole("button", {
          name:
            value === "desktop"
              ? "This computer unavailable"
              : "Selected computer unavailable",
        }),
      );
      fireEvent.click(await screen.findByRole("button", { name: "Cloud" }));
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledWith("e2b");
    },
  );

  describe("moving a chat with messages to another environment", () => {
    const remoteKali = {
      connectionId: "remote-kali",
      isDesktop: false,
      name: "Kali VM",
      osInfo: { hostname: "4p3x" },
    };
    const openMenuAndPick = (trigger: RegExp | string, option: string) => {
      fireEvent.click(screen.getByRole("button", { name: trigger }));
      fireEvent.click(
        within(screen.getByRole("dialog")).getByRole("button", {
          name: option,
        }),
      );
    };

    beforeEach(() => {
      mockGlobalState.subscription = "pro";
      mockGlobalState.desktopBridgeStatus = "connected";
      mockGlobalState.localConnections = [remoteKali];
    });

    it("keeps the selection, permissions, and keyboard position when the move is cancelled", async () => {
      const onChange = jest.fn();
      render(
        <SandboxSelector
          value="remote-kali"
          onChange={onChange}
          confirmEnvironmentChange
        />,
      );
      openMenuAndPick("4p3x (remote-k)", "Cloud");

      const confirm = screen.getByRole("alertdialog", {
        name: "Switch this chat to Cloud?",
      });
      expect(confirm).toHaveTextContent(
        /Saved conversation.*Your instructions/,
      );
      expect(confirm).toHaveTextContent(
        /Files in the current environment.*Running processes.*Browser sign-ins/,
      );
      expect(onChange).not.toHaveBeenCalled();

      fireEvent.click(within(confirm).getByRole("button", { name: "Cancel" }));
      await waitFor(() =>
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument(),
      );
      expect(onChange).not.toHaveBeenCalled();
      expect(mockGlobalState.setAgentPermissionMode).not.toHaveBeenCalled();
      expect(
        screen.getByRole("button", { name: "4p3x (remote-k)" }),
      ).toHaveFocus();
    });

    it("switches once and resets permissions to Ask for approval after confirming", () => {
      const onChange = jest.fn();
      render(
        <SandboxSelector
          value="remote-kali"
          onChange={onChange}
          confirmEnvironmentChange
        />,
      );
      openMenuAndPick("4p3x (remote-k)", "Cloud");
      fireEvent.click(
        within(screen.getByRole("alertdialog")).getByRole("button", {
          name: "Switch environment",
        }),
      );

      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenCalledWith("e2b");
      expect(mockGlobalState.setAgentPermissionMode).toHaveBeenCalledWith(
        "ask_approval",
      );
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    });

    it("reselects the current environment without asking", () => {
      const onChange = jest.fn();
      render(
        <SandboxSelector
          value="remote-kali"
          onChange={onChange}
          confirmEnvironmentChange
        />,
      );
      openMenuAndPick("4p3x (remote-k)", "4p3x (remote-k)");

      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(onChange).toHaveBeenCalledWith("remote-kali");
      expect(mockGlobalState.setAgentPermissionMode).not.toHaveBeenCalled();
    });

    it("changes directly without confirmation outside a chat with messages", () => {
      const onChange = jest.fn();
      render(<SandboxSelector value="remote-kali" onChange={onChange} />);
      openMenuAndPick("4p3x (remote-k)", "Cloud");

      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(onChange).toHaveBeenCalledWith("e2b");
      expect(mockGlobalState.setAgentPermissionMode).not.toHaveBeenCalled();
    });
  });

  it("does not select a remote runner without live relay presence", async () => {
    const onChange = jest.fn();
    mockGlobalState.localConnections = [
      { connectionId: "stale-desktop", isDesktop: true },
      {
        connectionId: "remote-kali",
        isDesktop: false,
        name: "Kali VM",
        osInfo: { hostname: "4p3x" },
      },
    ];
    mockPresenceConnections = [
      { connectionId: "stale-desktop", online: false },
      { connectionId: "remote-kali", online: false },
    ];

    render(<SandboxSelector value="desktop" onChange={onChange} />);

    await waitFor(() =>
      expect(global.fetch).toHaveBeenCalledWith("/api/sandbox/presence"),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: /4p3x/i }),
      ).not.toBeInTheDocument(),
    );
    expect(onChange).not.toHaveBeenCalledWith("remote-kali");
  });

  it("does not auto-select a reconnecting embedded bridge", async () => {
    const onChange = jest.fn();
    mockGlobalState.localConnections = [
      { connectionId: "stale-desktop", isDesktop: true },
    ];

    render(<SandboxSelector value="e2b" onChange={onChange} />);

    await waitFor(() => expect(onChange).not.toHaveBeenCalled());
  });

  it("opens pricing directly when a free user clicks Cloud in the sandbox selector", () => {
    mockGlobalState.subscription = "free";
    const onChange = jest.fn();
    render(<SandboxSelector value="desktop" onChange={onChange} />);
    fireEvent.click(
      screen.getByRole("button", { name: /This computer reconnecting/i }),
    );
    // The primary color is black in the dark theme, so it cannot be read here.
    expect(within(screen.getByRole("dialog")).getByText("Pro")).toHaveClass(
      "bg-foreground/10",
      "text-foreground",
    );
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: /Cloud/i,
      }),
    );
    expect(mockRedirectToPricing).toHaveBeenCalledWith({
      surface: "sandbox_selector",
      source: "sandbox_selector_cloud",
      from_tier: "free",
      reason: "cloud_sandbox_requires_pro",
      cta_text: "Cloud",
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("keeps explanatory feedback instead of opening pricing when billing is disabled", () => {
    mockGlobalState.subscription = "free";
    mockBillingEnabled = false;
    const onChange = jest.fn();
    render(<SandboxSelector value="desktop" onChange={onChange} />);
    fireEvent.click(
      screen.getByRole("button", { name: /This computer reconnecting/i }),
    );
    fireEvent.click(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: /Cloud/i,
      }),
    );
    expect(mockRedirectToPricing).not.toHaveBeenCalled();
    expect(mockToastInfo).toHaveBeenCalledWith(
      "Cloud sandbox requires a Pro plan",
      expect.any(Object),
    );
    expect(screen.getByRole("dialog")).toBeVisible();
  });

  it("continues to prefer a connected embedded bridge", async () => {
    const onChange = jest.fn();
    mockGlobalState.desktopBridgeStatus = "connected";
    mockGlobalState.localConnections = [
      { connectionId: "desktop-connection", isDesktop: true },
      { connectionId: "remote-kali", isDesktop: false, name: "Kali VM" },
    ];

    render(<SandboxSelector value="e2b" onChange={onChange} />);

    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith("desktop", { remember: false }),
    );
  });
});
