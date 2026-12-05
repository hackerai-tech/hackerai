import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockCapture = jest.fn<any>();
jest.mock("@/lib/analytics/client", () => ({
  captureQueuedAuthenticatedEvent: (...args: unknown[]) => mockCapture(...args),
}));

const { RetestReminderCard, RetestReminderSendContext } =
  require("../RetestReminderCard") as typeof import("../RetestReminderCard");
const { MessagePartHandler } =
  require("../MessagePartHandler") as typeof import("../MessagePartHandler");
const { retestReminderMessage } =
  require("@/lib/schedules/retest-reminder") as typeof import("@/lib/schedules/retest-reminder");

const REQUEST = "Retest this saved finding against the authorized target.";
const send = jest.fn<(request: string) => Promise<boolean>>();
const renderCard = (
  props: { isLatest?: boolean; ready?: boolean } = {},
  sender: typeof send | null = send,
) =>
  render(
    <RetestReminderSendContext.Provider value={sender}>
      <RetestReminderCard
        request={REQUEST}
        isLatest={props.isLatest ?? true}
        ready={props.ready ?? true}
      />
    </RetestReminderSendContext.Provider>,
  );
const sendButton = () =>
  screen.queryByRole("button", { name: "Send retest request" });

describe("RetestReminderCard", () => {
  beforeEach(() => jest.clearAllMocks());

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

  it("does not count a send the chat refused", async () => {
    send.mockResolvedValue(false);
    renderCard();

    fireEvent.click(sendButton()!);
    await waitFor(() => expect(sendButton()).toBeEnabled());
    expect(send).toHaveBeenCalledTimes(1);
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it("cannot be sent while the task is busy", () => {
    renderCard({ ready: false });

    expect(sendButton()).toBeDisabled();
  });

  it("offers no Send for an older reminder or outside a live task", () => {
    const older = renderCard({ isLatest: false });
    expect(sendButton()).not.toBeInTheDocument();
    older.unmount();

    renderCard({}, null);
    expect(sendButton()).not.toBeInTheDocument();
    expect(screen.getByText(REQUEST)).toBeVisible();
  });
});

describe("a posted retest reminder in the task", () => {
  const { parts } = retestReminderMessage({
    finding_id: "finding-1",
    title: "IDOR",
    updated_at: 1,
  });
  const renderPart = (part: unknown, isLastMessage: boolean) =>
    render(
      <RetestReminderSendContext.Provider value={send}>
        <MessagePartHandler
          message={{ id: "m", role: "assistant", parts } as any}
          part={part as any}
          partIndex={1}
          status="ready"
          isLastMessage={isLastMessage}
        />
      </RetestReminderSendContext.Provider>,
    );

  beforeEach(() => jest.clearAllMocks());

  it("sends the posted request in one click while it is the latest message", async () => {
    send.mockResolvedValue(true);
    renderPart(parts[1], true);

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
});
