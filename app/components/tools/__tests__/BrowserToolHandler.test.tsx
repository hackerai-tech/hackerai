/** @jest-environment jsdom */
import React from "react";
import "@testing-library/jest-dom";
import { fireEvent, render, screen } from "@testing-library/react";
import type { UIMessage } from "@ai-sdk/react";
import { MessagePartHandler } from "@/app/components/MessagePartHandler";
import { agentBrowserPreviewIntent } from "@/lib/utils/agent-browser-command";
import { isSidebarTerminal, type SidebarContent } from "@/types/chat";

const mockOpenSidebar = jest.fn();
const mockCloseSidebar = jest.fn();
const mockUpdateSidebarContent = jest.fn();

jest.mock("@/app/contexts/GlobalState", () => ({
  useSidebarContent: () => ({
    openSidebar: mockOpenSidebar,
    closeSidebar: mockCloseSidebar,
    sidebarOpen: false,
    sidebarContent: null,
    updateSidebarContent: mockUpdateSidebarContent,
  }),
  useGlobalState: () => ({
    openSidebar: mockOpenSidebar,
    closeSidebar: mockCloseSidebar,
    sidebarOpen: false,
    sidebarContent: null,
    updateSidebarContent: mockUpdateSidebarContent,
  }),
}));

jest.mock("@/app/contexts/ToolSidebarOriginContext", () => ({
  useToolSidebarOrigin: () => undefined,
}));

const baseMessage: UIMessage = {
  id: "msg-1",
  role: "assistant",
  parts: [],
};

beforeEach(() => {
  mockOpenSidebar.mockReset();
  mockCloseSidebar.mockReset();
  mockUpdateSidebarContent.mockReset();
});

describe("BrowserToolHandler via MessagePartHandler", () => {
  it("renders tool-protected_browser rows and opens sidebar with AgentBrowserPreview-compatible content", () => {
    const part = {
      type: "tool-protected_browser",
      toolCallId: "pb-1",
      state: "output-available",
      input: {
        action: "start_sign_in",
        url: "https://app.example.test/login?secret=TOP_SECRET",
        allowedOrigins: ["https://app.example.test"],
      },
      output: {
        ok: true,
        session: "sign-in-1",
        url: "https://app.example.test/login",
        message: "Sign-in page opened.",
      },
    };

    const { container } = render(
      <MessagePartHandler
        message={baseMessage}
        part={part}
        partIndex={0}
        status="ready"
      />,
    );

    expect(screen.getByText("Opened sign-in page")).toBeInTheDocument();
    expect(
      screen.getByText("https://app.example.test/login"),
    ).toBeInTheDocument();
    expect(container.textContent).not.toContain("TOP_SECRET");

    fireEvent.click(screen.getByText("Opened sign-in page"));
    expect(mockOpenSidebar).toHaveBeenCalledTimes(1);
    const opened = mockOpenSidebar.mock.calls[0][0] as SidebarContent;
    expect(isSidebarTerminal(opened)).toBe(true);
    if (isSidebarTerminal(opened)) {
      expect(opened.command).toBe(
        "agent-browser open https://app.example.test/login",
      );
      expect(agentBrowserPreviewIntent(opened.command)).toBe("open_only");
    }
  });

  it("never renders raw fill values or screenshot base64 in tool-protected_browser rows", () => {
    const fillPart = {
      type: "tool-protected_browser",
      toolCallId: "pb-fill",
      state: "output-available",
      input: {
        action: "fill",
        session: "saved-1",
        target: "@e4",
        value: "PRIVATE_FORM_VALUE_XYZ",
      },
      output: { ok: true, session: "saved-1", output: "Done" },
    };

    const { container, rerender } = render(
      <MessagePartHandler
        message={baseMessage}
        part={fillPart}
        partIndex={0}
        status="ready"
      />,
    );

    expect(screen.getByText("Updated form field")).toBeInTheDocument();
    expect(screen.getByText("@e4")).toBeInTheDocument();
    expect(container.textContent).not.toContain("PRIVATE_FORM_VALUE_XYZ");

    const shotPart = {
      type: "tool-protected_browser",
      toolCallId: "pb-shot",
      state: "output-available",
      input: { action: "screenshot", session: "saved-1" },
      output: {
        ok: true,
        session: "saved-1",
        imageBase64: "RAW_BASE64_SHOULD_NOT_APPEAR",
      },
    };

    rerender(
      <MessagePartHandler
        message={baseMessage}
        part={shotPart}
        partIndex={1}
        status="ready"
      />,
    );

    expect(screen.getByText("Captured screenshot")).toBeInTheDocument();
    expect(container.textContent).not.toContain("RAW_BASE64_SHOULD_NOT_APPEAR");
  });

  it("renders tool-browser_handoff waiting and resumed states and opens the browser preview sidebar on click", () => {
    const waitingPart = {
      type: "tool-browser_handoff",
      toolCallId: "bh-1",
      state: "input-available",
      input: { reason: "Sign in as demo user and save login" },
    };

    const { rerender } = render(
      <MessagePartHandler
        message={baseMessage}
        part={waitingPart}
        partIndex={0}
        status="streaming"
      />,
    );

    expect(
      screen.getByText("Waiting for you in the browser"),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Sign in as demo user and save login"),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByText("Waiting for you in the browser"));
    expect(mockOpenSidebar).toHaveBeenCalledTimes(1);
    const opened = mockOpenSidebar.mock.calls[0][0] as SidebarContent;
    expect(isSidebarTerminal(opened)).toBe(true);
    if (isSidebarTerminal(opened)) {
      expect(opened.command).toBe("agent-browser handoff");
      expect(agentBrowserPreviewIntent(opened.command)).not.toBeNull();
    }

    rerender(
      <MessagePartHandler
        message={baseMessage}
        part={{
          ...waitingPart,
          state: "output-available",
          output: { status: "resumed", message: "The user finished takeover." },
        }}
        partIndex={0}
        status="ready"
      />,
    );

    expect(screen.getByText("Browser control returned")).toBeInTheDocument();
  });
});
