import "@testing-library/jest-dom";
import { describe, expect, it, jest } from "@jest/globals";
import { render, screen } from "@testing-library/react";
import { getActionText } from "@/app/components/computer-sidebar-utils";
import { APPROVAL_EXPIRED_TOOL_ERROR_TEXT } from "@/lib/chat/tool-abort-utils";
import type { SidebarContent } from "@/types/chat";

let sidebar: unknown;
jest.mock("@/app/hooks/useToolSidebar", () => ({
  useToolSidebar: ({ content }: { content: unknown }) => {
    sidebar = content;
    return { handleOpenInSidebar: jest.fn(), handleKeyDown: jest.fn() };
  },
}));
jest.mock("@/app/share/[shareId]/SharedChatContext", () => ({
  useSharedChatContext: () => ({ openSidebar: jest.fn() }),
}));

const { FileHandler } =
  require("../FileHandler") as typeof import("../FileHandler");
const { TerminalToolHandler } =
  require("../TerminalToolHandler") as typeof import("../TerminalToolHandler");
const { SharedMessagePartHandler } =
  require("@/app/share/[shareId]/components/SharedMessagePartHandler") as typeof import("@/app/share/[shareId]/components/SharedMessagePartHandler");

const expired = {
  toolCallId: "call-1",
  state: "output-error",
  errorText: APPROVAL_EXPIRED_TOOL_ERROR_TEXT,
};
const command = {
  ...expired,
  type: "tool-run_terminal_cmd",
  input: { command: "nmap -sV 10.0.0.5", is_background: false },
};
const edit = {
  ...expired,
  type: "tool-file",
  input: { action: "edit", path: "/app/auth.ts", brief: "Fix the check" },
};
const messageWith = (part: unknown) =>
  ({ id: "m1", role: "assistant", parts: [part] }) as any;

describe("a tool whose approval expired", () => {
  it("names the expiry on the command card and explains it in the sidebar", () => {
    render(
      <TerminalToolHandler
        message={messageWith(command)}
        part={command}
        status="ready"
      />,
    );

    expect(screen.getByText("Approval expired")).toBeInTheDocument();
    expect(screen.getByText("nmap -sV 10.0.0.5")).toBeInTheDocument();
    expect(getActionText(sidebar as SidebarContent)).toBe("Approval expired");
    expect(sidebar).toMatchObject({ output: APPROVAL_EXPIRED_TOOL_ERROR_TEXT });
  });

  it("names the expiry on the file card and in the sidebar", () => {
    render(
      <FileHandler message={messageWith(edit)} part={edit} status="ready" />,
    );

    expect(screen.getByText("Approval expired")).toBeInTheDocument();
    expect(getActionText(sidebar as SidebarContent)).toBe("Approval expired");
  });

  it.each([command, edit])("names the expiry on a shared page", (part) => {
    render(
      <SharedMessagePartHandler part={part} partIndex={0} isUser={false} />,
    );

    expect(screen.getByText("Approval expired")).toBeInTheDocument();
  });
});
