import { describe, expect, it } from "@jest/globals";
import {
  AGENT_BROWSER_COMPACT_GUIDANCE,
  AGENT_BROWSER_EXTENDED_GUIDANCE,
  AGENT_BROWSER_GUIDANCE,
  hasBrowserTaskSignal,
  messagesContainExtendedBrowserGuidance,
  messagesNeedExtendedBrowserGuidance,
} from "../browser-guidance";

describe("browser guidance tiering", () => {
  it("keeps full browser recovery and handoff contracts in extended guidance", () => {
    expect(AGENT_BROWSER_COMPACT_GUIDANCE).toContain("<agent_browser>");
    expect(AGENT_BROWSER_COMPACT_GUIDANCE).toContain(
      "`agent-browser eval --stdin` with a complete quoted heredoc",
    );
    expect(AGENT_BROWSER_EXTENDED_GUIDANCE).toContain(
      "Only when HACKERAI_BROWSER_STATE_DIR is set",
    );
    expect(AGENT_BROWSER_EXTENDED_GUIDANCE).toContain("runtime encrypts it");
    expect(AGENT_BROWSER_EXTENDED_GUIDANCE).toContain(
      "Do not promise recovery across Agent runs",
    );
    expect(AGENT_BROWSER_EXTENDED_GUIDANCE).toContain(
      "authenticate again through the user-approved flow",
    );
    expect(AGENT_BROWSER_EXTENDED_GUIDANCE).toContain(
      "Tabs within one session share cookies",
    );
    expect(AGENT_BROWSER_EXTENDED_GUIDANCE).toContain(
      "agent-browser set viewport 1920 1080",
    );
    expect(AGENT_BROWSER_GUIDANCE).toContain(AGENT_BROWSER_COMPACT_GUIDANCE);
    expect(AGENT_BROWSER_GUIDANCE).toContain(AGENT_BROWSER_EXTENDED_GUIDANCE);
  });

  it("skips extended browser guidance for CLI/API pentest prompts", () => {
    expect(
      hasBrowserTaskSignal([
        "Run nmap and curl against https://api.example.test",
      ]),
    ).toBe(false);
    expect(
      messagesNeedExtendedBrowserGuidance([
        {
          role: "user",
          content: "Test https://api.example.test/v1/users for IDOR using curl",
        },
      ]),
    ).toBe(false);
  });

  it("loads extended browser guidance for browser prompts or tool invocations", () => {
    expect(
      messagesNeedExtendedBrowserGuidance([
        { role: "user", content: "Open the login page and test for DOM XSS" },
      ]),
    ).toBe(true);
    expect(
      messagesNeedExtendedBrowserGuidance([
        { role: "user", content: "Inspect target" },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "tc-1",
              toolName: "run_terminal_cmd",
              input: { command: "agent-browser open https://example.test" },
            },
          ],
        },
      ]),
    ).toBe(true);
    expect(
      messagesNeedExtendedBrowserGuidance([
        { role: "user", content: "Inspect target" },
        {
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: "tc-2",
              toolName: "browser_handoff",
              input: {},
            },
          ],
        },
      ]),
    ).toBe(true);
    expect(
      messagesContainExtendedBrowserGuidance([
        { role: "user", content: "Inspect target" },
        { role: "user", content: AGENT_BROWSER_EXTENDED_GUIDANCE },
      ]),
    ).toBe(true);
    expect(
      messagesContainExtendedBrowserGuidance([
        { role: "user", content: "Inspect target" },
      ]),
    ).toBe(false);
  });
});
