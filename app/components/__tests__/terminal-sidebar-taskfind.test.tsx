import "@testing-library/jest-dom";
import React from "react";
import { createEvent, fireEvent, render, screen } from "@testing-library/react";
import { stripAgentOnlyTerminalGuidance } from "@/app/components/tools/shell-tool-utils";
import { SidebarProvider, useSidebar } from "@/components/ui/sidebar";
import { SidebarResizer } from "@/app/components/SidebarResizer";
import { TaskFind } from "@/app/components/TaskFind";
import type { ChatMessage } from "@/types";

jest.mock("@/hooks/use-mobile", () => ({
  useIsMobile: () => false,
}));
jest.mock("@/app/contexts/DesktopWorkflow", () => ({
  useDesktopWorkflow: () => ({
    enabled: true,
    taskWindows: false,
    dockBadge: false,
  }),
  recordDesktopAction: jest.fn(),
}));

describe("Terminal guidance, sidebar resize, and TaskFind", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.localStorage.clear();
  });

  it("strips agent-only terminal guidance and PID clauses while fast-pathing ordinary output", () => {
    const plain = "HTTP/1.1 200 OK\nContent-Type: text/html\n";
    expect(stripAgentOnlyTerminalGuidance(plain)).toBe(plain);

    const pidMsg =
      "Started background process (PID 42; do not pass this PID to interact_terminal_session.\n";
    expect(stripAgentOnlyTerminalGuidance(pidMsg)).toBe(
      "Started background process (PID 42.\n",
    );

    // Chained suffixes preserve original trailing whitespace and strip in
    // canonical suffix order, requiring preceding whitespace.
    const chained =
      "Done.   The session was retained so cleanup can be retried.  Use action=wait, view, or kill.\r\n";
    expect(stripAgentOnlyTerminalGuidance(chained)).toBe("Done.\r\n");

    // Exact replacements still match with trailing whitespace preserved.
    expect(
      stripAgentOnlyTerminalGuidance("action=send requires `session`.\n"),
    ).toBe("Terminal session was not specified.\n");
    expect(
      stripAgentOnlyTerminalGuidance(
        "Input exceeds MAX_INPUT_BYTES_PER_SEND=4096 (got 9000).  ",
      ),
    ).toBe("Terminal input is too large.  ");

    // Mid-string prose matching a guidance sentence must remain untouched.
    const midProse =
      "Use action=wait, view, or kill. More output follows after it.";
    expect(stripAgentOnlyTerminalGuidance(midProse)).toBe(midProse);
  });

  it("resizes the sidebar via SidebarResizer without re-rendering useSidebar consumers", () => {
    const sidebarConsumerRenders = jest.fn();

    const SidebarConsumer = React.memo(function SidebarConsumer() {
      const { state } = useSidebar();
      sidebarConsumerRenders(state);
      return <div data-testid="sidebar-consumer">{state}</div>;
    });

    render(
      <SidebarProvider open={true} persistOpenState={false}>
        <SidebarConsumer />
        <SidebarResizer />
      </SidebarProvider>,
    );

    const baseline = sidebarConsumerRenders.mock.calls.length;
    const separator = screen.getByRole("separator", { name: "Resize sidebar" });

    const firePointer = (
      type: "pointerDown" | "pointerMove" | "pointerUp",
      clientX: number,
    ) => {
      const event = createEvent[type](separator, { button: 0, clientX });
      Object.defineProperty(event, "button", { value: 0 });
      Object.defineProperty(event, "clientX", { value: clientX });
      Object.defineProperty(event, "pointerId", { value: 1 });
      fireEvent(separator, event);
    };

    firePointer("pointerDown", 300);
    for (let dx = 5; dx <= 80; dx += 5) {
      firePointer("pointerMove", 300 + dx);
    }
    firePointer("pointerUp", 380);

    expect(separator).toHaveAttribute("aria-valuenow", "380");
    expect(sidebarConsumerRenders).toHaveBeenCalledTimes(baseline);
  });

  it("invalidates TaskFind search cache when streaming mutates a text part in place", () => {
    const textPart = { type: "text", text: "Alpha" };
    const messages = [
      { id: "m1", role: "assistant", parts: [textPart] },
    ] as unknown as ChatMessage[];

    render(
      <TaskFind
        messages={messages}
        reveal={() => true}
        highlight={jest.fn()}
      />,
    );

    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const input = screen.getByRole("textbox");

    fireEvent.change(input, { target: { value: "Alpha" } });
    expect(screen.getByRole("status")).toHaveTextContent("1 of 1");

    // Simulate AI SDK streaming in-place text mutation on the same parts array.
    textPart.text += " Beta";

    fireEvent.change(input, { target: { value: "Beta" } });
    expect(screen.getByRole("status")).toHaveTextContent("1 of 1");
  });

  it("finds a phrase as it reads on screen when part of it is formatted", () => {
    const text = [
      "First, run the **build** command and open `report.md` *again*.",
      "See [the setup guide](https://example.com/setup) for",
      "details. Keep ***both* files**, ~~not one~~, and __never__ edit",
      "snake_case_name or 2 * 3 * 4.",
    ].join("\n");
    render(
      <TaskFind
        messages={
          [
            { id: "m1", role: "assistant", parts: [{ type: "text", text }] },
          ] as unknown as ChatMessage[]
        }
        reveal={() => true}
        highlight={jest.fn()}
      />,
    );
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const find = (value: string) => {
      fireEvent.change(screen.getByRole("textbox"), { target: { value } });
      return screen.getByRole("status").textContent;
    };

    for (const phrase of [
      "run the build command",
      "open report.md again.",
      "see the setup guide for details",
      "keep both files, not one, and never edit",
      // The text as written still matches.
      "**build**",
      "https://example.com/setup",
      "snake_case_name or 2 * 3 * 4",
    ])
      expect([phrase, find(phrase)]).toEqual([phrase, "1 of 1"]);
    for (const phrase of ["snakecasename", "2 3 4"])
      expect([phrase, find(phrase)]).toEqual([phrase, "No matches"]);
  });

  it("searches the formatted text of a reply that is still streaming", () => {
    const textPart = { type: "text", text: "Alpha **Beta**" };
    render(
      <TaskFind
        messages={
          [
            { id: "m1", role: "assistant", parts: [textPart] },
          ] as unknown as ChatMessage[]
        }
        reveal={() => true}
        highlight={jest.fn()}
      />,
    );
    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    const find = (value: string) => {
      fireEvent.change(screen.getByRole("textbox"), { target: { value } });
      return screen.getByRole("status").textContent;
    };
    expect(find("Alpha Beta")).toBe("1 of 1");

    textPart.text = "Alpha **Gamma**";
    expect(find("Alpha Gamma")).toBe("1 of 1");
    expect(find("Alpha Beta")).toBe("No matches");
  });

  it("steps through matches with the keyboard from anywhere in the task", () => {
    const reveal = jest.fn(() => true);
    render(
      <>
        <textarea aria-label="Message" />
        <div className="xterm">
          <textarea aria-label="Terminal" />
        </div>
        <TaskFind
          messages={
            ["m1", "m2", "m3"].map((id) => ({
              id,
              role: "assistant",
              parts: [{ type: "text", text: "Alpha" }],
            })) as unknown as ChatMessage[]
          }
          reveal={reveal}
          highlight={jest.fn()}
        />
      </>,
    );
    const message = screen.getByRole("textbox", { name: "Message" });
    // False when the shortcut was handled, so the browser does not act on it.
    const press = (target: Element, shiftKey = false) =>
      fireEvent.keyDown(target, {
        key: shiftKey ? "G" : "g",
        ctrlKey: true,
        shiftKey,
      });
    // Find is closed, so the keys are left alone.
    expect(press(message)).toBe(true);

    fireEvent.keyDown(window, { key: "f", ctrlKey: true });
    fireEvent.change(screen.getByRole("textbox", { name: "Find in task" }), {
      target: { value: "Alpha" },
    });
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("3 of 3");

    message.focus();
    expect(press(message)).toBe(false);
    expect(status).toHaveTextContent("1 of 3");
    expect(reveal).toHaveBeenLastCalledWith("m1");
    press(message);
    expect(status).toHaveTextContent("2 of 3");
    expect(reveal).toHaveBeenLastCalledWith("m2");
    expect(press(message, true)).toBe(false);
    expect(status).toHaveTextContent("1 of 3");
    expect(reveal).toHaveBeenLastCalledWith("m1");
    expect(message).toHaveFocus();

    // The terminal keeps Ctrl+G.
    expect(press(screen.getByRole("textbox", { name: "Terminal" }))).toBe(true);
    // The open sidebar covers the task.
    const sidebar = document.createElement("div");
    sidebar.dataset.shortcutsScope = "navigation";
    document.body.append(sidebar);
    expect(press(message)).toBe(true);
    sidebar.remove();
    expect(status).toHaveTextContent("1 of 3");

    fireEvent.click(screen.getByRole("button", { name: "Close find" }));
    expect(press(message)).toBe(true);
  });
});
