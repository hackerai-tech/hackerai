import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";

const mockCapture = jest.fn<any>();
const mockRetestState = jest.fn<any>();
jest.mock("@/lib/analytics/client", () => ({
  captureQueuedAuthenticatedEvent: (...args: unknown[]) => mockCapture(...args),
}));
jest.mock("../findings/FindingAgentRetests", () => ({
  ...jest.requireActual<typeof import("../findings/FindingAgentRetests")>(
    "../findings/FindingAgentRetests",
  ),
  useFindingRetestState: (...args: unknown[]) => mockRetestState(...args),
}));

const { RetestReminderCard, RetestReminderSendContext } =
  require("../RetestReminderCard") as typeof import("../RetestReminderCard");
const { MessagePartHandler } =
  require("../MessagePartHandler") as typeof import("../MessagePartHandler");
const { retestReminderMessage } =
  require("@/lib/schedules/retest-reminder") as typeof import("@/lib/schedules/retest-reminder");

const REQUEST = "Retest this saved finding against the authorized target.";
const send = jest.fn<(request: string) => Promise<boolean>>();
const inExperiment = (reminder_arm?: "test" | "control") => ({
  enabled: true,
  chat_title: "Shop scan",
  retests: [],
  ...(reminder_arm && { reminder_arm }),
});
const renderCard = (
  props: { isLatest?: boolean; ready?: boolean } = {},
  sender: typeof send | null = send,
) =>
  render(
    <RetestReminderSendContext.Provider value={sender}>
      <RetestReminderCard
        request={REQUEST}
        findingId="finding-1"
        isLatest={props.isLatest ?? true}
        ready={props.ready ?? true}
      />
    </RetestReminderSendContext.Provider>,
  );
const sendButton = () =>
  screen.queryByRole("button", { name: "Send retest request" });

beforeEach(() => {
  jest.clearAllMocks();
  mockRetestState.mockReturnValue(inExperiment("test"));
});

describe("RetestReminderCard", () => {
  it("sends the prepared request only when the user clicks Send", async () => {
    send.mockResolvedValue(true);
    renderCard();

    expect(screen.getByText(REQUEST)).toBeVisible();
    expect(send).not.toHaveBeenCalled();
    expect(mockCapture).not.toHaveBeenCalled();

    fireEvent.click(sendButton()!);
    await waitFor(() => expect(mockCapture).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith(REQUEST);
    expect(mockCapture.mock.calls[0][0]).toMatchObject({
      event: "finding_retest_reminder_sent",
      properties: {
        retest_reminder_event_version: 1,
        "$feature/finding_retest_reminders_v1": "test",
      },
    });
    // The request text never reaches analytics.
    expect(JSON.stringify(mockCapture.mock.calls)).not.toContain(REQUEST);
  });

  it("sends once and records one event for a rapid double click", async () => {
    let accept!: (sent: boolean) => void;
    send.mockReturnValue(
      new Promise<boolean>((resolve) => {
        accept = resolve;
      }),
    );
    renderCard();
    const button = sendButton()!;

    // Both clicks land before React re-renders the disabled button.
    fireEvent.click(button);
    fireEvent.click(button);
    expect(send).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(button).toBeDisabled());

    accept(true);
    await waitFor(() => expect(mockCapture).toHaveBeenCalledTimes(1));
    // A sent request cannot be sent again from the same card.
    fireEvent.click(button);
    expect(button).toBeDisabled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(mockCapture).toHaveBeenCalledTimes(1);
  });

  it("does not count a send the chat refused and allows another try", async () => {
    send.mockResolvedValue(false);
    renderCard();

    fireEvent.click(sendButton()!);
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(send).toHaveBeenCalledTimes(1);
    expect(mockCapture).not.toHaveBeenCalled();

    send.mockResolvedValue(true);
    fireEvent.click(sendButton()!);
    await waitFor(() => expect(mockCapture).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("shows a failed send instead of leaving an unhandled rejection", async () => {
    const error = jest.spyOn(toast, "error").mockImplementation(() => "");
    send.mockRejectedValue(new Error("The task changed. Try again."));
    renderCard();

    fireEvent.click(sendButton()!);
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith("Could not send the retest request", {
        description: "The task changed. Try again.",
      }),
    );
    // Nothing was recorded and the request can be sent again.
    expect(mockCapture).not.toHaveBeenCalled();
    await waitFor(() => expect(sendButton()).toBeEnabled());

    // A deliberate stop is not reported as a failure.
    error.mockClear();
    send.mockRejectedValue(
      Object.assign(new Error("stopped"), { name: "AbortError" }),
    );
    fireEvent.click(sendButton()!);
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(error).not.toHaveBeenCalled();
  });

  it("cannot be sent while the task is busy", () => {
    renderCard({ ready: false });

    expect(sendButton()).toBeDisabled();
  });

  it("offers no Send for an older reminder or outside a live task", () => {
    const older = renderCard({ isLatest: false });
    expect(sendButton()).not.toBeInTheDocument();
    // A card that cannot send does not read the experiment either.
    expect(mockRetestState).toHaveBeenLastCalledWith(undefined);
    older.unmount();

    renderCard({}, null);
    expect(sendButton()).not.toBeInTheDocument();
    expect(screen.getByText(REQUEST)).toBeVisible();
  });

  it.each([
    ["the experiment was turned off", inExperiment()],
    ["the user is in the control arm", inExperiment("control")],
    ["Agent retests are off", { enabled: false }],
    ["the experiment is still loading", undefined],
  ])("offers no Send on a posted card when %s", (_case, state) => {
    mockRetestState.mockReturnValue(state);
    renderCard();

    expect(mockRetestState).toHaveBeenLastCalledWith("finding-1");
    expect(screen.getByText(REQUEST)).toBeVisible();
    expect(sendButton()).not.toBeInTheDocument();
    expect(mockCapture).not.toHaveBeenCalled();
  });
});

describe("a posted retest reminder in the task", () => {
  const { parts } = retestReminderMessage({
    finding_id: "finding-1",
    title: "IDOR",
    updated_at: 1,
  });
  const renderPart = (
    part: unknown,
    isLastMessage: boolean,
    message: Record<string, unknown> = {},
  ) =>
    render(
      <RetestReminderSendContext.Provider value={send}>
        <MessagePartHandler
          message={{ id: "m", role: "assistant", parts, ...message } as any}
          part={part as any}
          partIndex={1}
          status="ready"
          isLastMessage={isLastMessage}
        />
      </RetestReminderSendContext.Provider>,
    );

  it("sends the posted request in one click while it is the latest message", async () => {
    send.mockResolvedValue(true);
    renderPart(parts[1], true);

    expect(mockRetestState).toHaveBeenLastCalledWith("finding-1");
    fireEvent.click(sendButton()!);
    await waitFor(() =>
      expect(send).toHaveBeenCalledWith(parts[1].data.request),
    );
  });

  it("is read-only once the task has moved on, and ignores malformed parts", () => {
    const older = renderPart(parts[1], false);
    expect(screen.getByText("Prepared retest request")).toBeVisible();
    expect(sendButton()).not.toBeInTheDocument();
    older.unmount();

    const { container } = renderPart(
      { type: "data-finding-retest-reminder", data: { findingId: "f" } },
      true,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("is read-only in a branched copy, where the finding's task is another chat", () => {
    renderPart(parts[1], true, { sourceMessageId: "original-message" });

    expect(screen.getByText("Prepared retest request")).toBeVisible();
    expect(sendButton()).not.toBeInTheDocument();
  });
});
