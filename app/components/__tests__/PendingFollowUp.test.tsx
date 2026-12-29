import "@testing-library/jest-dom";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { ConvexError } from "convex/values";
import { PendingFollowUp, type PendingFollowUpItem } from "../PendingFollowUp";
import { SubmitStopButton } from "../ChatInput/SubmitStopButton";
import { TooltipProvider } from "@/components/ui/tooltip";
import { captureAuthenticatedEvent } from "@/lib/analytics/client";

const mockChangePending = jest.fn();
jest.mock("convex/react", () => ({
  useMutation: () => mockChangePending,
}));
jest.mock("@/convex/_generated/api", () => ({
  api: { agentSteers: { changePending: "agentSteers:changePending" } },
}));
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: jest.fn(),
}));
let mockEditCount = 0;
jest.mock("uuid", () => ({ v4: () => `edit-${++mockEditCount}` }));

const steer: PendingFollowUpItem = {
  kind: "steer",
  id: "steer-1",
  text: "Use the Tuesday report",
};
const queued: PendingFollowUpItem = {
  kind: "queue",
  id: "queued-1",
  text: "Then draft a summary",
};

const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
};

const editorFor = (noun: string) =>
  screen.queryByRole("textbox", { name: `Edit ${noun}` });

beforeEach(() => {
  mockChangePending.mockReset();
  mockEditCount = 0;
  (captureAuthenticatedEvent as jest.Mock).mockClear();
});

describe("PendingFollowUp", () => {
  it("edits an unread steer only after the server holds it, then saves the new text", async () => {
    const begin = deferred<"ok">();
    mockChangePending.mockReturnValueOnce(begin.promise);
    const { rerender } = render(
      <PendingFollowUp chatId="chat-1" item={steer} />,
    );

    expect(screen.getByText("Use the Tuesday report")).toBeInTheDocument();
    expect(screen.getByText("Steer · waiting to be read")).toBeInTheDocument();
    // An unread steer is already on its way: no second send.
    expect(screen.queryByRole("button", { name: /send/i })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Edit steer" }));
    // A second press while the hold is pending sends nothing more.
    fireEvent.click(screen.getByRole("button", { name: "Edit steer" }));
    expect(mockChangePending).toHaveBeenCalledTimes(1);
    expect(mockChangePending).toHaveBeenCalledWith({
      chatId: "chat-1",
      id: "steer-1",
      kind: "steer",
      action: "begin",
      editId: "edit-1",
      text: "Use the Tuesday report",
    });
    expect(editorFor("steer")).toBeNull();

    await act(async () => begin.resolve("ok"));
    rerender(
      <PendingFollowUp chatId="chat-1" item={{ ...steer, editId: "edit-1" }} />,
    );
    const editor = editorFor("steer")!;
    expect(editor).toHaveValue("Use the Tuesday report");
    fireEvent.change(editor, {
      target: { value: "Use the Wednesday report" },
    });

    mockChangePending.mockResolvedValueOnce("ok");
    await act(async () => {
      fireEvent.keyDown(editor, { key: "Enter", metaKey: true });
    });
    expect(mockChangePending).toHaveBeenLastCalledWith({
      chatId: "chat-1",
      id: "steer-1",
      kind: "steer",
      action: "save",
      editId: "edit-1",
      text: "Use the Wednesday report",
    });
    expect(editorFor("steer")).toBeNull();

    // Analytics carry no text or IDs, and one exposure per mount.
    const events = (captureAuthenticatedEvent as jest.Mock).mock.calls;
    expect(events).toEqual([
      [
        "agent_follow_up_edit",
        { action: "exposed", kind: "steer", outcome: "ok" },
      ],
      [
        "agent_follow_up_edit",
        { action: "begin", kind: "steer", outcome: "ok" },
      ],
      [
        "agent_follow_up_edit",
        { action: "save", kind: "steer", outcome: "ok" },
      ],
    ]);
  });

  it("keeps the row unchanged when the hold cannot start", async () => {
    mockChangePending.mockResolvedValueOnce("unavailable");
    render(<PendingFollowUp chatId="chat-1" item={steer} />);

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Edit steer" }));
    });
    expect(editorFor("steer")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "already sent, removed, or changed in another tab",
    );

    mockChangePending.mockRejectedValueOnce(new Error("offline"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Edit steer" }));
    });
    expect(editorFor("steer")).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Couldn't start editing",
    );
    expect(captureAuthenticatedEvent).toHaveBeenLastCalledWith(
      "agent_follow_up_edit",
      { action: "begin", kind: "steer", outcome: "error" },
    );
  });

  it("keeps the draft when a save is refused", async () => {
    mockChangePending.mockResolvedValueOnce("ok");
    render(<PendingFollowUp chatId="chat-1" item={queued} />);
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Edit queued message" }),
      );
    });
    const editor = editorFor("queued message")!;
    fireEvent.change(editor, { target: { value: "Then draft two" } });

    mockChangePending.mockRejectedValueOnce(
      new ConvexError({ message: "This message is too long." }),
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(editorFor("queued message")).toHaveValue("Then draft two");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This message is too long.",
    );

    mockChangePending.mockResolvedValueOnce("unavailable");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
    });
    expect(editorFor("queued message")).toHaveValue("Then draft two");
  });

  it("cancels an edit with Escape and leaves the running Agent alone", async () => {
    const onStop = jest.fn();
    mockChangePending.mockResolvedValueOnce("ok");
    render(
      <TooltipProvider>
        <PendingFollowUp chatId="chat-1" item={steer} />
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
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Edit steer" }));
    });
    const editor = editorFor("steer")!;
    fireEvent.change(editor, { target: { value: "unsaved" } });

    mockChangePending.mockResolvedValueOnce("ok");
    await act(async () => {
      fireEvent.keyDown(editor, { key: "Escape" });
    });
    expect(mockChangePending).toHaveBeenLastCalledWith({
      chatId: "chat-1",
      id: "steer-1",
      kind: "steer",
      action: "cancel",
      editId: "edit-1",
    });
    expect(editorFor("steer")).toBeNull();
    expect(screen.getByText("Use the Tuesday report")).toBeInTheDocument();
    expect(onStop).not.toHaveBeenCalled();
  });

  it("offers Resume and Remove for an edit held without this editor", async () => {
    const onSend = jest.fn();
    render(
      <PendingFollowUp
        chatId="chat-1"
        item={{ ...queued, editId: "edit-from-reload" }}
        sendNow={{ label: "Send now", onSend }}
      />,
    );
    expect(screen.getByText("Editing paused")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Send now" })).toBeDisabled();

    mockChangePending.mockResolvedValueOnce("ok");
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Resume editing" }));
    });
    expect(mockChangePending).toHaveBeenLastCalledWith({
      chatId: "chat-1",
      id: "queued-1",
      kind: "queue",
      action: "begin",
      editId: "edit-1",
      previousEditId: "edit-from-reload",
      text: "Then draft a summary",
    });
    // The snapshot can still show the replaced hold; Save stays available.
    expect(editorFor("queued message")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("keeps a displaced editor's draft available without overwriting the new editor", async () => {
    mockChangePending.mockResolvedValueOnce("ok");
    const { rerender } = render(
      <PendingFollowUp chatId="chat-1" item={steer} />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Edit steer" }));
    });
    fireEvent.change(editorFor("steer")!, {
      target: { value: "Keep this draft" },
    });
    rerender(
      <PendingFollowUp
        chatId="chat-1"
        item={{ ...steer, editId: "other-tab" }}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("another tab");
    expect(editorFor("steer")).toHaveValue("Keep this draft");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.keyDown(editorFor("steer")!, { key: "Escape" });
    expect(mockChangePending).toHaveBeenCalledTimes(1);
    expect(
      screen.getByRole("button", { name: "Resume editing" }),
    ).toBeEnabled();
  });

  it("removes a held row by its hold, and a free row without one", async () => {
    mockChangePending.mockResolvedValue("ok");
    const { unmount } = render(
      <PendingFollowUp
        chatId="chat-1"
        item={{ ...steer, editId: "edit-other-tab" }}
      />,
    );
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Remove steer" }));
    });
    expect(mockChangePending).toHaveBeenLastCalledWith({
      chatId: "chat-1",
      id: "steer-1",
      kind: "steer",
      action: "remove",
      editId: "edit-other-tab",
    });
    unmount();

    render(<PendingFollowUp chatId="chat-1" item={queued} />);
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Remove queued message" }),
      );
    });
    expect(mockChangePending).toHaveBeenLastCalledWith({
      chatId: "chat-1",
      id: "queued-1",
      kind: "queue",
      action: "remove",
    });
  });

  it("sends a queued message once per press and names an interrupting send", async () => {
    const sending = deferred<void>();
    const onSend = jest.fn(() => sending.promise);
    render(
      <PendingFollowUp
        chatId="chat-1"
        item={queued}
        sendNow={{ label: "Stop and send", onSend }}
      />,
    );
    const button = screen.getByRole("button", { name: "Stop and send" });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend).toHaveBeenCalledWith("queued-1");
    await act(async () => sending.resolve());
    expect(button).toBeEnabled();
  });
});
