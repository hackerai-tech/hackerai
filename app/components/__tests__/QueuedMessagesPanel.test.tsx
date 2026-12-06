import "@testing-library/jest-dom";
import { fireEvent, render, screen } from "@testing-library/react";
import { QueuedMessagesPanel } from "../QueuedMessagesPanel";
import type { QueuedMessage } from "@/types/chat";
import { SubmitStopButton } from "../ChatInput/SubmitStopButton";
import { TooltipProvider } from "@/components/ui/tooltip";

const messages: QueuedMessage[] = [
  {
    id: "message-1",
    text: "do ping now",
    timestamp: 1,
  },
  {
    id: "message-2",
    text: "then check the headers",
    timestamp: 2,
  },
];

describe("QueuedMessagesPanel", () => {
  it("cancels a queued edit with Escape while leaving the response running", async () => {
    const onStop = jest.fn();
    render(
      <TooltipProvider>
        <QueuedMessagesPanel
          messages={[messages[0]]}
          onSendNow={jest.fn()}
          onEdit={jest.fn()}
          onEditingMessageChange={jest.fn()}
          onDelete={jest.fn()}
          isStreaming
        />
        <SubmitStopButton
          isGenerating
          hideStop={false}
          onStop={onStop}
          onSubmit={jest.fn()}
          status="streaming"
          isUploadingFiles={false}
          input=""
          uploadedFiles={[]}
          chatMode="agent"
        />
      </TooltipProvider>,
    );
    fireEvent.keyDown(
      screen.getByRole("button", {
        name: "More options for queued message: do ping now",
      }),
      { key: "Enter" },
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Edit message" }),
    );
    fireEvent.keyDown(
      screen.getByRole("textbox", { name: "Edit queued message" }),
      { key: "Escape" },
    );
    expect(
      screen.queryByRole("textbox", { name: "Edit queued message" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Stop generation" }),
    ).toBeInTheDocument();
    expect(onStop).not.toHaveBeenCalled();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onStop).toHaveBeenCalledTimes(1);
  });
  it("shows a single queued message directly with compact steer actions", async () => {
    const onSendNow = jest.fn();
    const onDelete = jest.fn();
    const onQueueBehaviorChange = jest.fn();

    const { rerender } = render(
      <QueuedMessagesPanel
        messages={[messages[0]]}
        onSendNow={onSendNow}
        onEdit={jest.fn()}
        onEditingMessageChange={jest.fn()}
        onDelete={onDelete}
        isStreaming
        onQueueBehaviorChange={onQueueBehaviorChange}
      />,
    );

    expect(screen.getByText("do ping now")).toBeInTheDocument();
    expect(screen.queryByText("1 Queued")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Collapse queued messages" }),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Steer" }));
    fireEvent.click(
      screen.getByRole("button", {
        name: "Remove queued message: do ping now",
      }),
    );

    expect(onSendNow).toHaveBeenCalledWith("message-1");
    expect(onDelete).toHaveBeenCalledWith("message-1");
    expect(
      screen.getByRole("button", {
        name: "More options for queued message: do ping now",
      }),
    ).toBeInTheDocument();

    fireEvent.keyDown(
      screen.getByRole("button", {
        name: "More options for queued message: do ping now",
      }),
      { key: "Enter" },
    );
    fireEvent.click(
      await screen.findByRole("menuitem", {
        name: "Turn off queueing",
      }),
    );

    expect(onQueueBehaviorChange).toHaveBeenCalledWith("stop-and-send");

    rerender(
      <QueuedMessagesPanel
        messages={[messages[0]]}
        onSendNow={onSendNow}
        onEdit={jest.fn()}
        onEditingMessageChange={jest.fn()}
        onDelete={onDelete}
        isStreaming
        queueBehavior="stop-and-send"
        onQueueBehaviorChange={onQueueBehaviorChange}
      />,
    );

    fireEvent.keyDown(
      screen.getByRole("button", {
        name: "More options for queued message: do ping now",
      }),
      { key: "Enter" },
    );
    expect(
      await screen.findByRole("menuitem", { name: "Turn on queueing" }),
    ).toBeInTheDocument();
  });

  it("shows multiple queued messages as a flat list", () => {
    const onQueueBehaviorChange = jest.fn();

    render(
      <QueuedMessagesPanel
        messages={messages}
        onSendNow={jest.fn()}
        onEdit={jest.fn()}
        onEditingMessageChange={jest.fn()}
        onDelete={jest.fn()}
        isStreaming
        onQueueBehaviorChange={onQueueBehaviorChange}
      />,
    );

    expect(screen.queryByText("2 Queued")).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Steer" })).toHaveLength(2);
    expect(screen.getByText("do ping now")).toBeInTheDocument();
    expect(screen.getByText("then check the headers")).toBeInTheDocument();
    expect(
      screen.queryByText("When to send follow-ups"),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Queue settings" }),
    ).not.toBeInTheDocument();
  });

  it("allows a stopped queued message to be sent immediately", () => {
    const onSendNow = jest.fn();

    render(
      <QueuedMessagesPanel
        messages={[messages[0]]}
        onSendNow={onSendNow}
        onEdit={jest.fn()}
        onEditingMessageChange={jest.fn()}
        onDelete={jest.fn()}
        isStreaming={false}
      />,
    );

    const steerButton = screen.getByRole("button", { name: "Steer" });
    expect(steerButton).toBeEnabled();
    expect(steerButton).toHaveAttribute(
      "title",
      "Send this queued message now",
    );

    fireEvent.click(steerButton);
    expect(onSendNow).toHaveBeenCalledWith("message-1");
  });

  it("edits a specific queued message from its menu", async () => {
    const onEdit = jest.fn();
    const onEditingMessageChange = jest.fn();

    render(
      <QueuedMessagesPanel
        messages={messages}
        onSendNow={jest.fn()}
        onEdit={onEdit}
        onEditingMessageChange={onEditingMessageChange}
        onDelete={jest.fn()}
        isStreaming
      />,
    );

    fireEvent.keyDown(
      screen.getByRole("button", {
        name: "More options for queued message: do ping now",
      }),
      { key: "Enter" },
    );
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Edit message" }),
    );

    expect(onEditingMessageChange).toHaveBeenCalledWith("message-1");

    const editor = screen.getByRole("textbox", { name: "Edit queued message" });
    fireEvent.change(editor, { target: { value: "do ping carefully" } });
    for (const compositionEvent of [{ isComposing: true }, { keyCode: 229 }]) {
      fireEvent.keyDown(editor, { key: "Escape", ...compositionEvent });
      fireEvent.keyDown(editor, {
        key: "Enter",
        ctrlKey: true,
        ...compositionEvent,
      });
      expect(
        screen.getByRole("textbox", { name: "Edit queued message" }),
      ).toHaveValue("do ping carefully");
      expect(onEdit).not.toHaveBeenCalled();
      expect(onEditingMessageChange).toHaveBeenLastCalledWith("message-1");
    }
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(onEdit).toHaveBeenCalledWith("message-1", "do ping carefully");
    expect(onEditingMessageChange).toHaveBeenLastCalledWith(null);
    expect(
      screen.queryByRole("button", { name: /Reorder queued message/ }),
    ).not.toBeInTheDocument();
  });

  describe("reading direction", () => {
    const hebrewMessage: QueuedMessage = {
      id: "message-rtl",
      text: "שלום, תבדוק את הכותרות",
      timestamp: 3,
    };
    // HTML direction is inherited from the nearest ancestor with `dir`.
    const directionOf = (element: HTMLElement) =>
      element.closest("[dir]")?.getAttribute("dir");
    const panelProps = {
      onSendNow: jest.fn(),
      onEdit: jest.fn(),
      onEditingMessageChange: jest.fn(),
      onDelete: jest.fn(),
      isStreaming: true,
    };

    it("shows each queued preview in the direction of its own text", () => {
      render(
        <QueuedMessagesPanel
          {...panelProps}
          messages={[hebrewMessage, messages[0]]}
        />,
      );

      expect(directionOf(screen.getByText(hebrewMessage.text))).toBe("rtl");
      expect(directionOf(screen.getByText("do ping now"))).toBe("ltr");
    });

    it("leaves code out when choosing a preview's direction", () => {
      const text = "اكتب دالة `function add(a, b) { return a + b; }`";
      render(
        <QueuedMessagesPanel
          {...panelProps}
          messages={[{ id: "message-code", text, timestamp: 4 }]}
        />,
      );

      expect(directionOf(screen.getByText(text))).toBe("rtl");
    });

    it("keeps prose after a fence that contains a shorter fence line", () => {
      const text = "Explain\n````\n```\n````\nاشرح هذا الآن";
      render(
        <QueuedMessagesPanel
          {...panelProps}
          messages={[{ id: "message-fence", text, timestamp: 5 }]}
        />,
      );

      // Text matching collapses the line breaks to spaces.
      const preview = screen.getByText("Explain ```` ``` ```` اشرح هذا الآن");
      expect(directionOf(preview)).toBe("rtl");
    });

    it("keeps a right-to-left preview and its full-text tooltip right to left on hover devices", async () => {
      const { matchMedia, ResizeObserver } = window;
      window.matchMedia = (query: string) => ({
        ...matchMedia(query),
        matches: true,
      });
      // The tooltip's positioning measures its arrow; jsdom has no observer.
      window.ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
      };
      try {
        render(
          <QueuedMessagesPanel {...panelProps} messages={[hebrewMessage]} />,
        );

        const preview = screen.getByText(hebrewMessage.text);
        expect(directionOf(preview)).toBe("rtl");
        fireEvent.focus(preview);
        expect(directionOf(await screen.findByRole("tooltip"))).toBe("rtl");
      } finally {
        window.matchMedia = matchMedia;
        window.ResizeObserver = ResizeObserver;
      }
    });
  });
});

it("shows a held failure with explicit Retry and disables sends while checking", () => {
  const props = {
    onSendNow: jest.fn(),
    onEdit: jest.fn(),
    onEditingMessageChange: jest.fn(),
    onDelete: jest.fn(),
    isStreaming: false,
  };
  const { rerender } = render(
    <QueuedMessagesPanel
      {...props}
      messages={[{ ...messages[0], deliveryStatus: "failed" }]}
    />,
  );
  expect(screen.getByRole("status")).toHaveTextContent(
    "Delivery not confirmed",
  );
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(props.onSendNow).toHaveBeenCalledWith(messages[0].id);
  rerender(
    <QueuedMessagesPanel
      {...props}
      messages={[{ ...messages[0], deliveryStatus: "sending" }]}
    />,
  );
  expect(screen.getByRole("button", { name: "Steer" })).toBeDisabled();
});
