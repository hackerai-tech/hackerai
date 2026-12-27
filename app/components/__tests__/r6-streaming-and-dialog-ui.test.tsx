import "@testing-library/jest-dom";
import React from "react";
import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { stripAgentOnlyTerminalGuidance } from "@/app/components/tools/shell-tool-utils";
import { SidebarProvider, useSidebar } from "@/components/ui/sidebar";
import { SidebarResizer } from "@/app/components/SidebarResizer";
import { ProjectCreateDialog } from "@/app/components/ProjectCreateDialog";
import { TaskFind } from "@/app/components/TaskFind";
import { useGlobalState } from "@/app/contexts/GlobalState";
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
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: jest.fn(() => ({
    desktopBridgeActive: false,
    subscription: "pro",
  })),
}));
jest.mock("@/app/hooks/useProjects", () => ({
  useCreateProject: () => jest.fn(),
}));
jest.mock("convex/react", () => ({
  useConvexAuth: () => ({ isAuthenticated: true, isLoading: false }),
}));

describe("Round 6 streaming, sidebar resize, closed dialogs, and TaskFind optimizations", () => {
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

  it("does not subscribe closed ProjectCreateDialog to useGlobalState, and keeps shell mounted during close animation", () => {
    jest.useFakeTimers();
    try {
      const mockGlobal = useGlobalState as jest.Mock;
      const { rerender } = render(
        <ProjectCreateDialog
          open={false}
          onOpenChange={jest.fn()}
          onCreated={jest.fn()}
        />,
      );
      expect(mockGlobal).not.toHaveBeenCalled();

      rerender(
        <ProjectCreateDialog
          open={true}
          onOpenChange={jest.fn()}
          onCreated={jest.fn()}
        />,
      );
      expect(mockGlobal).toHaveBeenCalled();

      mockGlobal.mockClear();
      rerender(
        <ProjectCreateDialog
          open={false}
          onOpenChange={jest.fn()}
          onCreated={jest.fn()}
        />,
      );
      // Shell remains mounted throughout the 250ms close animation window.
      expect(mockGlobal).toHaveBeenCalled();

      act(() => {
        jest.advanceTimersByTime(249);
      });
      mockGlobal.mockClear();
      rerender(
        <ProjectCreateDialog
          open={false}
          onOpenChange={jest.fn()}
          onCreated={jest.fn()}
        />,
      );
      expect(mockGlobal).toHaveBeenCalled();

      // Once the 250ms close delay elapses, the subscribed content unmounts.
      act(() => {
        jest.advanceTimersByTime(1);
      });
      mockGlobal.mockClear();
      rerender(
        <ProjectCreateDialog
          open={false}
          onOpenChange={jest.fn()}
          onCreated={jest.fn()}
        />,
      );
      expect(mockGlobal).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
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
});
