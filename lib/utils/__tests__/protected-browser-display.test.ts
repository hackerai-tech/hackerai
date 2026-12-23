import { extractSidebarContentFromMessage } from "@/lib/utils/sidebar-utils";
import { agentBrowserPreviewIntent } from "@/lib/utils/agent-browser-command";
import { isSidebarTerminal } from "@/types/chat";

describe("protected_browser and browser_handoff sidebar extraction", () => {
  it("extracts tool-protected_browser start_sign_in and open as open_only browser commands without query secrets", () => {
    const items = extractSidebarContentFromMessage(
      {
        role: "assistant",
        parts: [
          {
            type: "tool-protected_browser",
            toolCallId: "pb-start",
            state: "output-available",
            input: {
              action: "start_sign_in",
              url: "https://app.example.test/login?token=SECRET_QUERY#frag",
              allowedOrigins: ["https://app.example.test"],
            },
            output: {
              ok: true,
              session: "sign-in-1",
              url: "https://app.example.test/login",
              message: "Sign-in page opened.",
            },
          },
          {
            type: "tool-protected_browser",
            toolCallId: "pb-open",
            state: "input-available",
            input: {
              action: "open",
              session: "sign-in-1",
              url: "https://app.example.test/dashboard?sid=SECRET_SID",
            },
          },
        ],
      },
      true,
    );

    expect(items).toHaveLength(2);
    expect(isSidebarTerminal(items[0])).toBe(true);
    expect(isSidebarTerminal(items[1])).toBe(true);
    if (!isSidebarTerminal(items[0]) || !isSidebarTerminal(items[1])) return;

    expect(items[0]).toMatchObject({
      command: "agent-browser open https://app.example.test/login",
      commandSource: "command",
      output: "Sign-in page opened.",
      isExecuting: false,
      exitCode: 0,
      toolCallId: "pb-start",
    });
    expect(items[1]).toMatchObject({
      command: "agent-browser open https://app.example.test/dashboard",
      commandSource: "command",
      isExecuting: true,
      toolCallId: "pb-open",
    });
    expect(agentBrowserPreviewIntent(items[0].command)).toBe("open_only");
    expect(agentBrowserPreviewIntent(items[1].command)).toBe("open_only");
    expect(JSON.stringify(items)).not.toContain("SECRET_QUERY");
    expect(JSON.stringify(items)).not.toContain("SECRET_SID");
  });

  it("lists protected sessions by name", () => {
    const [item] = extractSidebarContentFromMessage(
      {
        role: "assistant",
        parts: [
          {
            type: "tool-protected_browser",
            toolCallId: "pb-list",
            state: "output-available",
            input: { action: "list_sessions" },
            output: {
              ok: true,
              sessions: [
                {
                  sessionName: "saved-admin",
                  allowedOrigins: ["https://app.example.test"],
                },
                {
                  sessionName: "sign-in",
                  allowedOrigins: ["https://auth.example.test"],
                },
              ],
            },
          },
        ],
      },
      false,
    );
    expect(isSidebarTerminal(item) && item.output).toBe(
      "Protected browser sessions: saved-admin, sign-in",
    );
  });

  it("never exposes fill/type values or raw screenshot base64 in sidebar content", () => {
    const fakePng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB";
    const items = extractSidebarContentFromMessage(
      {
        role: "assistant",
        parts: [
          {
            type: "tool-protected_browser",
            toolCallId: "pb-fill",
            state: "output-available",
            input: {
              action: "fill",
              session: "saved-demo",
              target: "@e3",
              value: "SUPER_SECRET_PASSWORD_123",
            },
            output: { ok: true, session: "saved-demo", output: "Filled." },
          },
          {
            type: "tool-protected_browser",
            toolCallId: "pb-shot",
            state: "output-available",
            input: { action: "screenshot", session: "saved-demo" },
            output: { ok: true, session: "saved-demo", imageBase64: fakePng },
          },
          {
            type: "tool-protected_browser",
            toolCallId: "pb-blocked",
            state: "output-available",
            input: {
              action: "open",
              session: "saved-demo",
              url: "https://evil.example.test/steal",
            },
            output: {
              ok: false,
              session: "saved-demo",
              blocked: true,
              blockedOrigin: "https://evil.example.test",
            },
          },
        ],
      },
      false,
    );

    expect(items).toHaveLength(3);
    expect(JSON.stringify(items)).not.toContain("SUPER_SECRET_PASSWORD_123");
    expect(JSON.stringify(items)).not.toContain(fakePng);

    expect(isSidebarTerminal(items[0]) && items[0].command).toBe(
      "agent-browser fill @e3",
    );
    expect(isSidebarTerminal(items[1]) && items[1].output).toBe(
      "Screenshot captured.",
    );
    expect(isSidebarTerminal(items[2]) && items[2]).toMatchObject({
      output: "Navigation blocked (https://evil.example.test).",
      exitCode: 1,
    });
    for (const item of items) {
      expect(isSidebarTerminal(item)).toBe(true);
      if (isSidebarTerminal(item)) {
        expect(agentBrowserPreviewIntent(item.command)).not.toBeNull();
      }
    }
  });

  it("extracts tool-browser_handoff as a browser preview terminal entry and holds input-streaming parts", () => {
    const streaming = extractSidebarContentFromMessage(
      {
        role: "assistant",
        parts: [
          {
            type: "tool-browser_handoff",
            toolCallId: "bh-stream",
            state: "input-streaming",
            input: { reason: "Sign" },
          },
        ],
      },
      true,
    );
    expect(streaming).toHaveLength(0);

    const waiting = extractSidebarContentFromMessage(
      {
        role: "assistant",
        parts: [
          {
            type: "tool-browser_handoff",
            toolCallId: "bh-wait",
            state: "input-available",
            input: { reason: "Sign in to the demo app" },
          },
        ],
      },
      true,
    );
    expect(waiting).toHaveLength(1);
    expect(isSidebarTerminal(waiting[0])).toBe(true);
    if (!isSidebarTerminal(waiting[0])) return;
    expect(waiting[0]).toMatchObject({
      command: "agent-browser handoff",
      commandSource: "command",
      output: "Sign in to the demo app",
      isExecuting: true,
      toolCallId: "bh-wait",
    });
    expect(agentBrowserPreviewIntent(waiting[0].command)).not.toBeNull();
  });
});
