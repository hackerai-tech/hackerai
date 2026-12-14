import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { render, screen } from "@testing-library/react";
import type { SidebarToolError } from "@/types/chat";

const mockContent = jest.fn<(content: SidebarToolError) => void>();
jest.mock("@/app/hooks/useToolSidebar", () => ({
  useToolSidebar: ({ content }: { content: SidebarToolError }) => {
    mockContent(content);
    return {
      handleOpenInSidebar: jest.fn(),
      handleKeyDown: jest.fn(),
      isSidebarActive: false,
    };
  },
}));
const { ScheduleToolHandler } = require("../ScheduleToolHandler");
const { ToolErrorDetail } = require("../ToolErrorDetail");

const prompt = "Re-run recon on acme.example";
const rawMessage =
  "Agent tasks run unattended, so they need Agent mode with the cloud sandbox and Full access. Ask the user to switch, then try again.";

/** Renders the card for a tool result, then the sidebar it opens. */
function renderFailure(output: unknown, action = "create", state?: string) {
  render(
    <ScheduleToolHandler
      status="ready"
      part={{
        toolCallId: "call-1",
        state: state ?? "output-available",
        input: { action, name: "Nightly recon", prompt },
        output,
      }}
    />,
  );
  const content = mockContent.mock.calls.at(-1)![0];
  render(<ToolErrorDetail content={content} />);
  return content;
}

beforeEach(() => {
  mockContent.mockClear();
});

describe("ScheduleToolHandler refusals", () => {
  it("tells a chat needing approvals how to retry in Cloud with Full access", () => {
    renderFailure({
      success: false,
      error: "unavailable",
      reason: "requires_cloud_full_access",
      message: rawMessage,
    });

    expect(
      screen.getByText("Needs Cloud with Full access"),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("heading", {
        name: "Agent tasks need Cloud with Full access",
      }),
    ).toBeInTheDocument();
    // Eligible on plan, and nothing changes mode for them.
    expect(
      screen.getByText(/Schedules are included in your plan\./),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Switch the sandbox to Cloud, then choose Full access and ask again. Or create the task on Schedules.",
      ),
    ).toBeInTheDocument();
    // Neither the tool's message nor the task's input reaches the UI, and
    // this is not presented as a privacy-filtered validation error.
    expect(document.body).not.toHaveTextContent(rawMessage);
    expect(document.body).not.toHaveTextContent("acme.example");
    expect(document.body).not.toHaveTextContent(/For your privacy/);
  });

  it("points an update to editing the task on Schedules", () => {
    const content = renderFailure(
      { success: false, reason: "requires_cloud_full_access" },
      "update",
    );
    expect(content.nextStep).toMatch(/Or edit the task on Schedules\.$/);
  });

  it.each([
    ["agent_tasks_unavailable", "Scheduled Agent tasks are unavailable"],
    ["plan_check_failed", "Couldn't verify your plan"],
    ["account_unavailable", "Schedules aren't available"],
    ["agent_capacity", "3 Agent tasks are already active"],
    ["agent_interval", "Agent tasks repeat at most every 6 hours"],
    ["schedule_limit", "Schedule limit reached"],
    ["archived", "That schedule is archived"],
  ])("gives %s its own title", (reason, title) => {
    const content = renderFailure({ success: false, reason });
    expect(content.title).toBe(title);
    expect(content.title).not.toMatch(/Cloud/);
  });

  it("doesn't blame the account for a result saved before reasons existed", () => {
    const content = renderFailure({
      success: false,
      error: "unavailable",
      message: rawMessage,
    });
    expect(content.summary).toBe(
      "That schedule change isn't available here. Nothing was changed.",
    );
  });

  it("ignores a reason outside the fixed list", () => {
    const content = renderFailure({
      success: false,
      error: "invalid",
      reason: "Schedule 'Acme' is broken",
    });
    expect(content.summary).toBe(
      "The schedule wasn't valid or a limit was reached. Nothing was changed.",
    );
    expect(document.body).not.toHaveTextContent("Acme");
  });

  it("reports a server failure as an error, not a refusal", () => {
    for (const [output, state] of [
      [{ success: false, error: "general", message: "Try again later." }],
      [undefined, "output-error"],
    ] as const) {
      const content = renderFailure(output, "create", state);
      expect(content).toMatchObject({
        errorKind: "execution",
        action: "Schedule not changed",
        summary: "Schedules couldn't be reached because of an error.",
      });
    }
  });
});
