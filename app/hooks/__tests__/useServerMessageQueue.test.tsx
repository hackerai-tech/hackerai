import { act, renderHook, waitFor } from "@testing-library/react";

type Row = {
  editId?: string;
  id: string;
  text: string;
  sentAt: number;
  fromSteer: boolean;
  files?: unknown[];
  dispatchClaimedAt?: number;
};
let mockRows: Row[] | undefined;
const mockEnqueue = jest.fn<Promise<null>, [Record<string, unknown>]>();
const mockUpdate = jest.fn<Promise<null>, [Record<string, unknown>]>();
const mockRemove = jest.fn<Promise<null>, [Record<string, unknown>]>();
const mockApplySettings = jest.fn<Promise<null>, [Record<string, unknown>]>();
const settledAuth = {
  isLoading: false,
  isAuthenticated: true,
  isRefreshing: false,
};
let mockAuth = settledAuth;

jest.mock("@/convex/_generated/api", () => ({
  api: {
    queuedMessages: {
      list: "list",
      enqueue: "enqueue",
      update: "update",
      remove: "remove",
      applySettings: "applySettings",
    },
  },
}));
jest.mock("convex/react", () => ({
  useConvexAuth: () => mockAuth,
  useQuery: (_query: string, args: unknown) =>
    args === "skip" ? undefined : mockRows,
  useMutation: (name: string) =>
    ({
      enqueue: mockEnqueue,
      update: mockUpdate,
      remove: mockRemove,
      applySettings: mockApplySettings,
    })[name],
}));
jest.mock("convex/values", () => ({
  ConvexError: class ConvexError extends Error {
    constructor(readonly data: { code: string; message: string }) {
      super(data.message);
    }
  },
}));
jest.mock("sonner", () => ({ toast: { error: jest.fn() } }));
const mockPostHogCapture = jest.fn();
jest.mock("posthog-js", () => ({
  __esModule: true,
  default: {
    __loaded: true,
    capture: (...args: unknown[]) => mockPostHogCapture(...args),
  },
}));
// Real consent and account scopes; only the capture itself is replaced.
const mockCapture = jest.fn<boolean, [Record<string, unknown>]>();
let mockScopeReadFails = false;
jest.mock("@/lib/analytics/client", () => {
  const actual = jest.requireActual("@/lib/analytics/client");
  return {
    ...actual,
    captureQueuedAuthenticatedEvent: (event: Record<string, unknown>) =>
      mockCapture(event),
    getPermittedAnalyticsScope: () => {
      if (mockScopeReadFails) throw new Error("analytics unavailable");
      return actual.getPermittedAnalyticsScope();
    },
  };
});

const { setAuthenticatedAnalyticsUserId } =
  require("@/lib/analytics/client") as typeof import("@/lib/analytics/client");
const { useServerMessageQueue, markQueuedHere } =
  require("../useServerMessageQueue") as typeof import("../useServerMessageQueue");
const { ConvexError } = require("convex/values") as {
  ConvexError: new (data: { code: string; message: string }) => Error;
};

/** requireUserId's exact missing-identity rejection. */
const unauthorized = () =>
  new ConvexError({
    code: "UNAUTHORIZED",
    message: "Unauthorized: User not authenticated",
  });

const render = () =>
  renderHook(() =>
    useServerMessageQueue({
      userId: "user-1",
      chatId: "chat-1",
      enabled: true,
    }),
  );

describe("useServerMessageQueue", () => {
  beforeEach(() => {
    mockRows = [];
    mockAuth = settledAuth;
    mockEnqueue.mockReset().mockResolvedValue(null);
    mockUpdate.mockReset().mockResolvedValue(null);
    mockRemove.mockReset().mockResolvedValue(null);
    mockApplySettings.mockReset().mockResolvedValue(null);
  });

  it("stores this tab's message and lets only this tab send it automatically", async () => {
    const { result, rerender } = render();
    let id: string | undefined;
    act(() => {
      id = result.current.queueMessage("Also check X");
    });
    // Visible before the server confirms it.
    expect(result.current.messageQueue).toEqual([
      expect.objectContaining({ id, text: "Also check X" }),
    ]);
    await waitFor(() =>
      expect(mockEnqueue).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: "chat-1", id, text: "Also check X" }),
      ),
    );
    mockRows = [{ id: id!, text: "Also check X", sentAt: 1, fromSteer: false }];
    // A row another tab or device queued, or one from before a reload.
    mockRows.push({
      id: "elsewhere",
      text: "Old",
      sentAt: 2,
      fromSteer: false,
    });
    rerender();
    expect(
      result.current.messageQueue.map((item) => [item.id, item.held]),
    ).toEqual([
      [id, undefined],
      ["elsewhere", true],
    ]);
  });

  it("keeps a message queued before the server created the chat and stores it later", async () => {
    jest.useFakeTimers();
    try {
      mockEnqueue
        .mockRejectedValueOnce(
          new ConvexError({ code: "ACCESS_DENIED", message: "Chat not found" }),
        )
        .mockResolvedValue(null);
      const { result } = render();
      act(() => {
        result.current.queueMessage("Queued during the first response");
      });
      await act(async () => {});
      expect(mockEnqueue).toHaveBeenCalledTimes(1);
      expect(result.current.messageQueue).toHaveLength(1);
      await act(async () => {
        jest.advanceTimersByTime(3_000);
      });
      expect(mockEnqueue).toHaveBeenCalledTimes(2);
      // Accepted: never sent to the server again while it waits to be listed.
      await act(async () => {
        jest.advanceTimersByTime(10_000);
      });
      expect(mockEnqueue).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it("drops a stored message once the server no longer lists it", async () => {
    const { result, rerender } = render();
    let id: string | undefined;
    act(() => {
      id = result.current.queueMessage("Sent from this tab");
    });
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalled());
    mockRows = [
      { id: id!, text: "Sent from this tab", sentAt: 1, fromSteer: false },
    ];
    rerender();
    // Saving it as a user message retired the row on the server.
    mockRows = [];
    rerender();
    expect(result.current.messageQueue).toEqual([]);
  });

  it("holds a previously listed draft through auth recovery until the queue confirms its disposition", async () => {
    const { result, rerender } = render();
    act(() => result.current.queueMessage("Already queued"));
    await act(async () => {});
    const { id } = result.current.messageQueue[0];
    const storedRows = [
      { id, text: "Already queued", sentAt: 1, fromSteer: false },
    ];
    mockRows = storedRows;
    rerender();
    expect(result.current.messageQueue[0].held).toBeUndefined();

    mockAuth = { ...settledAuth, isRefreshing: true };
    mockRows = [];
    rerender();
    expect(result.current.messageQueue).toEqual([
      expect.objectContaining({ id, held: true }),
    ]);

    // A cached row can outlive the server's claim while auth is recovering.
    mockRows = storedRows;
    rerender();
    expect(result.current.messageQueue).toEqual([
      expect.objectContaining({ id, held: true, onServer: true }),
    ]);

    // A reconnect can settle auth before the subscription returns a snapshot.
    mockAuth = settledAuth;
    mockRows = undefined;
    rerender();
    expect(result.current.messageQueue).toEqual([
      expect.objectContaining({ id, held: true }),
    ]);

    mockRows = [];
    rerender();
    expect(result.current.messageQueue).toEqual([]);
    expect(mockEnqueue).toHaveBeenCalledTimes(1);
  });

  it("holds an acknowledged enqueue that auth recovery has not listed yet", async () => {
    const { result, rerender } = render();
    act(() => result.current.queueMessage("Saved before the snapshot"));
    await act(async () => {});
    const { id, held } = result.current.messageQueue[0];
    expect(held).toBeUndefined();
    expect(mockEnqueue).toHaveBeenCalledTimes(1);

    mockAuth = { ...settledAuth, isRefreshing: true };
    rerender();
    expect(result.current.messageQueue).toEqual([
      expect.objectContaining({ id, held: true }),
    ]);

    mockAuth = settledAuth;
    mockRows = [
      { id, text: "Saved before the snapshot", sentAt: 1, fromSteer: false },
    ];
    rerender();
    expect(result.current.messageQueue[0]).toMatchObject({
      id,
      onServer: true,
    });
    expect(result.current.messageQueue[0].held).toBeUndefined();
  });

  it("hides a removed message at once and removes it on the server", () => {
    mockRows = [{ id: "a", text: "Remove me", sentAt: 1, fromSteer: true }];
    const { result } = render();
    act(() => result.current.removeQueuedMessage("a"));
    expect(result.current.messageQueue).toEqual([]);
    expect(mockRemove).toHaveBeenCalledWith({ chatId: "chat-1", id: "a" });
  });

  it("refuses an eleventh message without storing it", () => {
    mockRows = Array.from({ length: 10 }, (_, index) => ({
      id: `q${index}`,
      text: "queued",
      sentAt: index,
      fromSteer: false,
    }));
    const { result } = render();
    let id: string | undefined = "unset";
    act(() => {
      id = result.current.queueMessage("One too many");
    });
    expect(id).toBeUndefined();
    expect(mockEnqueue).not.toHaveBeenCalled();
  });

  it("shows an edit at once and keeps it until the server reflects it", () => {
    mockRows = [{ id: "a", text: "Old", sentAt: 1, fromSteer: false }];
    const { result, rerender } = render();
    act(() => result.current.updateQueuedMessage("a", "New"));
    expect(result.current.messageQueue[0].text).toBe("New");
    expect(mockUpdate).toHaveBeenCalledWith({
      chatId: "chat-1",
      id: "a",
      text: "New",
    });
    // A snapshot from before the edit must not undo it on screen.
    mockRows = [{ id: "a", text: "Old", sentAt: 1, fromSteer: false }];
    rerender();
    expect(result.current.messageQueue[0].text).toBe("New");
  });

  it("keeps a saved message's edit behind the reload guard until its write settles", async () => {
    let finishEdit!: () => void;
    mockUpdate.mockImplementationOnce(
      () => new Promise((resolve) => (finishEdit = () => resolve(null))),
    );
    mockRows = [{ id: "a", text: "Old", sentAt: 1, fromSteer: false }];
    const { result, rerender } = renderHook(
      ({ chatId }: { chatId: string }) =>
        useServerMessageQueue({ userId: "user-1", chatId, enabled: true }),
      { initialProps: { chatId: "chat-1" } },
    );
    expect(result.current.hasPendingDrafts()).toBe(false);

    mockAuth = { ...settledAuth, isRefreshing: true };
    rerender({ chatId: "chat-1" });
    act(() => result.current.updateQueuedMessage("a", "New"));
    expect(result.current.messageQueue[0].text).toBe("New");
    expect(result.current.hasPendingDrafts()).toBe(true);

    mockAuth = settledAuth;
    mockRows = [{ id: "a", text: "New", sentAt: 1, fromSteer: false }];
    rerender({ chatId: "chat-1" });
    expect(result.current.hasPendingDrafts()).toBe(true);

    mockRows = [];
    rerender({ chatId: "chat-2" });
    expect(result.current.hasPendingDrafts()).toBe(true);
    await act(async () => finishEdit());
    expect(result.current.hasPendingDrafts()).toBe(false);

    mockRows = [{ id: "a", text: "New", sentAt: 1, fromSteer: false }];
    rerender({ chatId: "chat-1" });
    mockRows = [
      {
        id: "a",
        text: "Later edit on another device",
        sentAt: 1,
        fromSteer: false,
      },
    ];
    rerender({ chatId: "chat-1" });
    expect(result.current.messageQueue[0].text).toBe(
      "Later edit on another device",
    );
  });

  it("shows a newer server edit as soon as the local edit is acknowledged", async () => {
    let finishEdit!: () => void;
    mockUpdate.mockImplementationOnce(
      () => new Promise((resolve) => (finishEdit = () => resolve(null))),
    );
    mockRows = [{ id: "a", text: "Original", sentAt: 1, fromSteer: false }];
    const { result, rerender } = render();
    act(() => result.current.updateQueuedMessage("a", "My edit"));

    // Convex can deliver a snapshot after both writes, then acknowledge ours.
    mockRows = [{ id: "a", text: "Other device", sentAt: 1, fromSteer: false }];
    rerender();
    expect(result.current.messageQueue[0].text).toBe("My edit");
    expect(result.current.hasPendingDrafts()).toBe(true);

    await act(async () => finishEdit());
    expect(result.current.messageQueue[0].text).toBe("Other device");
    expect(result.current.hasPendingDrafts()).toBe(false);
  });

  it("keeps an acknowledged edit in the draft shown while auth obscures its server row", async () => {
    const { result, rerender } = render();
    act(() => result.current.queueMessage("Original draft"));
    await act(async () => {});
    const { id } = result.current.messageQueue[0];
    mockRows = [{ id, text: "Original draft", sentAt: 1, fromSteer: false }];
    rerender();

    mockAuth = { ...settledAuth, isRefreshing: true };
    mockRows = [];
    rerender();
    await act(async () => result.current.updateQueuedMessage(id, "Saved edit"));

    expect(result.current.messageQueue[0]).toMatchObject({
      id,
      text: "Saved edit",
      held: true,
    });
    expect(result.current.hasPendingDrafts()).toBe(false);
  });

  it("keeps the latest queued edit when an earlier write fails and releases the guard on rejection", async () => {
    let rejectEarlier!: (error: Error) => void;
    let rejectLatest!: (error: Error) => void;
    mockUpdate
      .mockImplementationOnce(
        () => new Promise((_resolve, reject) => (rejectEarlier = reject)),
      )
      .mockImplementationOnce(
        () => new Promise((_resolve, reject) => (rejectLatest = reject)),
      );
    mockRows = [{ id: "a", text: "Old", sentAt: 1, fromSteer: false }];
    const { result } = render();
    act(() => result.current.updateQueuedMessage("a", "Earlier edit"));
    act(() => result.current.updateQueuedMessage("a", "Latest edit"));
    const rejection = new ConvexError({
      code: "QUEUED_MESSAGE_SENDING",
      message: "This message is already being sent.",
    });
    await act(async () => rejectEarlier(rejection));
    expect(result.current.messageQueue[0].text).toBe("Latest edit");
    expect(result.current.hasPendingDrafts()).toBe(true);

    await act(async () => rejectLatest(rejection));
    expect(result.current.messageQueue[0].text).toBe("Old");
    expect(result.current.hasPendingDrafts()).toBe(false);
  });

  it("removes a stored message on the server even before a snapshot lists it", async () => {
    const { result } = render();
    let id: string | undefined;
    act(() => {
      id = result.current.queueMessage("Remove me before the snapshot");
    });
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalled());
    await act(async () => {});
    act(() => result.current.removeQueuedMessage(id!));
    expect(mockRemove).toHaveBeenCalledWith({ chatId: "chat-1", id });
    // The stored row arrives in a snapshot taken before the removal.
    expect(result.current.messageQueue).toEqual([]);
  });

  it("holds even this tab's message while another tab edits it", () => {
    const row = {
      id: "remote-edit",
      text: "Tuesday",
      sentAt: 1,
      fromSteer: false,
    };
    markQueuedHere(row.id);
    mockRows = [{ ...row, editId: "edit-1" }];
    const { result, rerender } = render();
    expect(result.current.messageQueue[0]).toMatchObject({
      held: true,
      editId: "edit-1",
    });
    mockRows = [{ ...row, text: "Wednesday" }];
    rerender();
    expect(result.current.messageQueue[0].held).toBeUndefined();
    expect(result.current.messageQueue[0].editId).toBeUndefined();
    expect(result.current.messageQueue[0].text).toBe("Wednesday");
  });

  it("shows a held row as sendable once this tab marks it as its own", () => {
    mockRows = [{ id: "steer-x", text: "Unread", sentAt: 1, fromSteer: true }];
    const { result } = render();
    expect(result.current.messageQueue[0].held).toBe(true);
    act(() => markQueuedHere("steer-x"));
    expect(result.current.messageQueue[0].held).toBeUndefined();
  });

  it("keeps messages queued before the rollout resolved, with their IDs", async () => {
    const { result } = render();
    act(() =>
      result.current.adoptLocalMessages("chat-1", [
        { id: "early", text: "Queued while loading", timestamp: 5 },
      ]),
    );
    expect(result.current.messageQueue).toEqual([
      expect.objectContaining({ id: "early", text: "Queued while loading" }),
    ]);
    expect(result.current.messageQueue[0].held).toBeUndefined();
    await waitFor(() =>
      expect(mockEnqueue).toHaveBeenCalledWith(
        expect.objectContaining({ id: "early", sentAt: 5 }),
      ),
    );
  });

  it("stores messages adopted for a chat that is not open", async () => {
    const { result } = render();
    act(() =>
      result.current.adoptLocalMessages("chat-2", [
        { id: "other-chat", text: "For another chat", timestamp: 7 },
      ]),
    );
    await waitFor(() =>
      expect(mockEnqueue).toHaveBeenCalledWith(
        expect.objectContaining({ chatId: "chat-2", id: "other-chat" }),
      ),
    );
    // It belongs to that chat's queue, not the open one.
    expect(result.current.messageQueue).toEqual([]);
  });

  it("protects the local file path after a queued Desktop attachment is saved", async () => {
    const { result, rerender } = render();
    const attachment = {
      type: "file",
      name: "example.txt",
      size: 7,
      mediaType: "text/plain",
      storage: "local-desktop",
      localAttachmentId: "native-file",
    } as const;
    const files = [{ ...attachment, localPath: "/tmp/example.txt" }];
    act(() => result.current.queueMessage("Attached file", files));
    await act(async () => {});
    const { id } = result.current.messageQueue[0];
    expect(mockEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({ files: [attachment] }),
    );
    const storedRows = [
      {
        id,
        text: "Attached file",
        files: [attachment],
        sentAt: 1,
        fromSteer: false,
      },
    ];
    mockRows = storedRows;
    rerender();
    expect(result.current.messageQueue[0].files).toEqual(files);
    expect(result.current.hasPendingDrafts()).toBe(true);

    // A stale session can briefly see an empty server queue.
    mockAuth = { ...settledAuth, isLoading: true, isAuthenticated: false };
    mockRows = [];
    rerender();
    expect(result.current.messageQueue[0].files).toEqual(files);
    expect(result.current.hasPendingDrafts()).toBe(true);

    mockAuth = settledAuth;
    mockRows = storedRows;
    rerender();
    await act(async () => result.current.removeQueuedMessage(id));
    expect(result.current.hasPendingDrafts()).toBe(false);
  });

  it("releases the reload guard after a removed draft's enqueue is rejected by the server", async () => {
    let rejectEnqueue!: (error: Error) => void;
    mockEnqueue.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (rejectEnqueue = reject)),
    );
    const { result } = render();
    act(() => result.current.queueMessage("Discard this draft"));
    const { id } = result.current.messageQueue[0];
    act(() => result.current.removeQueuedMessage(id));
    expect(result.current.hasPendingDrafts()).toBe(true);

    await act(async () => {
      rejectEnqueue(
        new ConvexError({ code: "ACCESS_DENIED", message: "Chat not found" }),
      );
    });
    expect(result.current.messageQueue).toEqual([]);
    expect(result.current.hasPendingDrafts()).toBe(false);
    expect(mockRemove).not.toHaveBeenCalled();
  });

  it("reconciles an uncertain enqueue failure before releasing a removed draft", async () => {
    let rejectEnqueue!: (error: Error) => void;
    let finishRemoval!: () => void;
    mockEnqueue.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (rejectEnqueue = reject)),
    );
    mockRemove.mockImplementationOnce(
      () => new Promise((resolve) => (finishRemoval = () => resolve(null))),
    );
    const { result } = render();
    act(() => result.current.queueMessage("Discard this draft"));
    const { id } = result.current.messageQueue[0];
    act(() => result.current.removeQueuedMessage(id));
    await act(async () => rejectEnqueue(new Error("Response lost")));
    expect(mockRemove).toHaveBeenCalledWith({ chatId: "chat-1", id });
    expect(result.current.hasPendingDrafts()).toBe(true);

    await act(async () => finishRemoval());
    expect(result.current.messageQueue).toEqual([]);
    expect(result.current.hasPendingDrafts()).toBe(false);
  });

  it("shows a failed removal as held and lets the user retry it", async () => {
    let rejectEnqueue!: (error: Error) => void;
    mockEnqueue.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (rejectEnqueue = reject)),
    );
    mockRemove.mockRejectedValueOnce(new Error("offline"));
    const { result } = render();
    act(() => result.current.queueMessage("Discard this draft"));
    const { id } = result.current.messageQueue[0];
    act(() => result.current.removeQueuedMessage(id));
    await act(async () => rejectEnqueue(new Error("Response lost")));
    expect(result.current.messageQueue).toEqual([
      expect.objectContaining({ id, held: true }),
    ]);
    expect(result.current.hasPendingDrafts()).toBe(true);

    await act(async () => result.current.removeQueuedMessage(id));
    expect(mockRemove).toHaveBeenCalledTimes(2);
    expect(mockEnqueue).toHaveBeenCalledTimes(1);
    expect(result.current.messageQueue).toEqual([]);
    expect(result.current.hasPendingDrafts()).toBe(false);
  });

  it("shows a message again when removing its stored copy fails", async () => {
    let finishStore!: () => void;
    let rejectRemoval!: () => void;
    mockEnqueue.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishStore = () => resolve(null);
        }),
    );
    mockRemove.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectRemoval = () => reject(new Error("offline"));
        }),
    );
    const { result } = render();
    let id: string | undefined;
    act(() => {
      id = result.current.queueMessage("Remove me while storing");
    });
    await waitFor(() => expect(mockEnqueue).toHaveBeenCalled());
    act(() => result.current.removeQueuedMessage(id!));
    expect(result.current.messageQueue).toEqual([]);
    await act(async () => finishStore());
    await waitFor(() => expect(mockRemove).toHaveBeenCalled());
    expect(result.current.hasPendingDrafts()).toBe(true);
    await act(async () => rejectRemoval());
    await waitFor(() =>
      expect(result.current.messageQueue.map((item) => item.id)).toEqual([id]),
    );
    expect(result.current.hasPendingDrafts()).toBe(false);
  });

  it("shows a server send, and stops showing it when its claim expires", () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(100_000);
      mockRows = [
        {
          id: "a",
          text: "Sent by the server",
          sentAt: 1,
          fromSteer: false,
          dispatchClaimedAt: 100_000,
        },
      ];
      const { result } = render();
      expect(result.current.messageQueue[0]).toEqual(
        expect.objectContaining({ dispatching: true, onServer: true }),
      );
      // The dispatcher died: nothing writes the row again.
      act(() => {
        jest.advanceTimersByTime(2 * 60 * 1000 + 100);
      });
      expect(result.current.messageQueue[0].dispatching).toBeUndefined();
      // An expired lease schedules nothing more: no refresh loop.
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([
    ["ahead", 10 * 60 * 1000],
    ["behind", -10 * 60 * 1000],
  ])(
    "shows a server send for one lease when this device's clock is %s",
    (_direction, offset) => {
      jest.useFakeTimers();
      try {
        const serverNow = 1_000_000;
        jest.setSystemTime(serverNow + offset);
        mockRows = [
          {
            id: "a",
            text: "Sent by the server",
            sentAt: 1,
            fromSteer: false,
            dispatchClaimedAt: serverNow,
          },
        ];
        const { result } = render();
        act(() => {
          jest.advanceTimersByTime(2 * 60 * 1000 - 100);
        });
        expect(result.current.messageQueue[0].dispatching).toBe(true);
        act(() => {
          jest.advanceTimersByTime(200);
        });
        expect(result.current.messageQueue[0].dispatching).toBeUndefined();
        expect(jest.getTimerCount()).toBe(0);
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it("does not keep Sending for longer when a fast clock is corrected", () => {
    jest.useFakeTimers();
    try {
      const serverNow = 1_000_000;
      jest.setSystemTime(serverNow + 10 * 60 * 1000);
      mockRows = [
        {
          id: "a",
          text: "Sent by the server",
          sentAt: 1,
          fromSteer: false,
          dispatchClaimedAt: serverNow,
        },
      ];
      const { result, rerender } = render();
      expect(result.current.messageQueue[0].dispatching).toBe(true);
      act(() => {
        jest.advanceTimersByTime(10_000);
      });
      jest.setSystemTime(serverNow + 10_000);
      mockRows = [...mockRows];
      rerender();
      act(() => {
        jest.advanceTimersByTime(110_000 - 100);
      });
      expect(result.current.messageQueue[0].dispatching).toBe(true);
      act(() => {
        jest.advanceTimersByTime(200);
      });
      expect(result.current.messageQueue[0].dispatching).toBeUndefined();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it("still clears Sending when the claim expires between render and effect", () => {
    jest.useFakeTimers();
    try {
      jest.setSystemTime(100_000 + 2 * 60 * 1000 - 1);
      mockRows = [
        {
          id: "a",
          text: "Sent by the server",
          sentAt: 1,
          fromSteer: false,
          dispatchClaimedAt: 100_000,
        },
      ];
      // The render sees a live claim; by the effect, the lease has ended.
      const realNow = Date.now;
      let calls = 0;
      jest
        .spyOn(Date, "now")
        .mockImplementation(() => (calls++ === 0 ? realNow() : realNow() + 10));
      const { result } = render();
      expect(result.current.messageQueue[0].dispatching).toBe(true);
      act(() => {
        jest.advanceTimersByTime(100);
      });
      expect(result.current.messageQueue[0].dispatching).toBeUndefined();
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.restoreAllMocks();
      jest.useRealTimers();
    }
  });

  it("stores a message with the current settings and applies later changes", async () => {
    const full = { agentPermissionMode: "full_access" as const };
    const { result, rerender } = renderHook(
      ({ settings }) =>
        useServerMessageQueue({
          userId: "user-1",
          chatId: "chat-1",
          enabled: true,
          settings,
        }),
      { initialProps: { settings: full } },
    );
    // Mounting applies nothing; only a change does.
    expect(mockApplySettings).not.toHaveBeenCalled();
    act(() => {
      result.current.queueMessage("new task");
    });
    await waitFor(() =>
      expect(mockEnqueue).toHaveBeenCalledWith(
        expect.objectContaining({ settings: full }),
      ),
    );
    const askForApproval = { agentPermissionMode: "ask_approval" as const };
    rerender({ settings: askForApproval });
    expect(mockApplySettings).toHaveBeenCalledWith({
      settings: askForApproval,
    });
    rerender({ settings: { ...askForApproval } });
    expect(mockApplySettings).toHaveBeenCalledTimes(1);
  });

  it("retries a settings change the server did not save", async () => {
    jest.useFakeTimers();
    try {
      mockApplySettings.mockRejectedValueOnce(new Error("offline"));
      const { rerender } = renderHook(
        ({ settings }) =>
          useServerMessageQueue({
            userId: "user-1",
            chatId: "chat-1",
            enabled: true,
            settings,
          }),
        {
          initialProps: {
            settings: { agentPermissionMode: "full_access" as const },
          },
        },
      );
      const askForApproval = { agentPermissionMode: "ask_approval" as const };
      rerender({ settings: askForApproval });
      expect(mockApplySettings).toHaveBeenCalledTimes(1);
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000);
      });
      expect(mockApplySettings).toHaveBeenCalledTimes(2);
      expect(mockApplySettings).toHaveBeenLastCalledWith({
        settings: askForApproval,
      });
      // Once saved, nothing more is sent.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(60_000);
      });
      expect(mockApplySettings).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it("retries a failed full-access write only as a hold on unattended sends", async () => {
    // A late full-access retry could replace a stricter choice saved on
    // another device. A sandbox change under full access must still land.
    jest.useFakeTimers();
    try {
      mockApplySettings.mockRejectedValueOnce(new Error("offline"));
      const { rerender } = renderHook(
        ({ settings }) =>
          useServerMessageQueue({
            userId: "user-1",
            chatId: "chat-1",
            enabled: true,
            settings,
          }),
        {
          initialProps: {
            settings: {
              agentPermissionMode: "full_access" as
                "ask_approval" | "full_access",
              sandboxPreference: "e2b",
            },
          },
        },
      );
      rerender({
        settings: {
          agentPermissionMode: "full_access",
          sandboxPreference: "desktop",
        },
      });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(60_000);
      });
      expect(mockApplySettings.mock.calls.map(([args]) => args)).toEqual([
        {
          settings: {
            agentPermissionMode: "full_access",
            sandboxPreference: "desktop",
          },
        },
        {
          settings: {
            agentPermissionMode: "ask_approval",
            sandboxPreference: "desktop",
          },
        },
      ]);
    } finally {
      jest.useRealTimers();
    }
  });

  it("lets a later choice of the same settings grant full access again", async () => {
    jest.useFakeTimers();
    try {
      mockApplySettings.mockRejectedValueOnce(new Error("offline"));
      type Mode = "ask_approval" | "full_access";
      const desktop = {
        agentPermissionMode: "full_access" as Mode,
        sandboxPreference: "desktop",
      };
      const { rerender } = renderHook(
        ({ settings }) =>
          useServerMessageQueue({
            userId: "user-1",
            chatId: "chat-1",
            enabled: true,
            settings,
          }),
        {
          initialProps: {
            settings: {
              agentPermissionMode: "full_access" as Mode,
              sandboxPreference: "e2b",
            },
          },
        },
      );
      rerender({ settings: desktop });
      // The failed grant is retried as a hold.
      await act(async () => {
        await jest.advanceTimersByTimeAsync(1_000);
      });
      rerender({
        settings: {
          agentPermissionMode: "ask_approval",
          sandboxPreference: "desktop",
        },
      });
      rerender({ settings: { ...desktop } });
      await act(async () => {
        await jest.advanceTimersByTimeAsync(0);
      });
      expect(mockApplySettings).toHaveBeenLastCalledWith({ settings: desktop });
      expect(mockApplySettings).toHaveBeenCalledTimes(4);
    } finally {
      jest.useRealTimers();
    }
  });

  it("ignores the late failure of a request a newer one replaced", async () => {
    jest.useFakeTimers();
    try {
      type Mode = "ask_approval" | "full_access";
      let failFirst: (error: Error) => void = () => undefined;
      mockApplySettings.mockImplementationOnce(
        () => new Promise((_, reject) => (failFirst = reject)),
      );
      const e2b = {
        agentPermissionMode: "full_access" as Mode,
        sandboxPreference: "e2b",
      };
      const desktop = { ...e2b, sandboxPreference: "desktop" };
      const { rerender } = renderHook(
        ({ settings }) =>
          useServerMessageQueue({
            userId: "user-1",
            chatId: "chat-1",
            enabled: true,
            settings,
          }),
        { initialProps: { settings: e2b } },
      );
      rerender({ settings: desktop }); // pending, fails later
      rerender({ settings: e2b });
      rerender({ settings: { ...desktop } }); // succeeds
      await act(async () => {
        failFirst(new Error("offline"));
        await jest.advanceTimersByTimeAsync(60_000);
      });
      expect(mockApplySettings).toHaveBeenCalledTimes(3);
      expect(mockApplySettings).toHaveBeenLastCalledWith({ settings: desktop });
    } finally {
      jest.useRealTimers();
    }
  });

  describe("store diagnostics", () => {
    const ID = "3f2b8c1e-5d4a-4b6f-9a7c-0e1d2c3b4a59";
    const denied = () =>
      new ConvexError({ code: "ACCESS_DENIED", message: "Chat not found" });
    const event = (outcome: string, attempt: number) => ({
      event: "queued_follow_up_store_diagnostic",
      properties: {
        queued_follow_up_store_diagnostic_version: 1,
        outcome,
        attempt,
        follow_up_id: ID,
      },
      dedupeKey: `${outcome}:${ID}`,
      userId: "user-1",
    });
    const captured = () => mockCapture.mock.calls.map(([args]) => args);
    const retry = () =>
      act(async () => {
        await jest.advanceTimersByTimeAsync(3_000);
      });
    const renderDraft = async (id = ID) => {
      const view = renderHook(
        ({ userId }: { userId: string }) =>
          useServerMessageQueue({ userId, chatId: "chat-1", enabled: true }),
        { initialProps: { userId: "user-1" } },
      );
      await act(async () =>
        view.result.current.adoptLocalMessages("chat-1", [
          { id, text: "Private follow-up", timestamp: 5 },
        ]),
      );
      return view;
    };
    /** Leaves the next enqueue in flight until the test settles it. */
    const holdEnqueue = () => {
      let settle!: { resolve: () => void; reject: (error: Error) => void };
      mockEnqueue.mockImplementationOnce(
        () =>
          new Promise((resolve, reject) => {
            settle = { resolve: () => resolve(null), reject };
          }),
      );
      return () => settle;
    };

    beforeEach(() => {
      jest.useFakeTimers();
      mockCapture.mockReset().mockReturnValue(true);
      mockScopeReadFails = false;
      setAuthenticatedAnalyticsUserId("user-1");
    });
    afterEach(() => {
      setAuthenticatedAnalyticsUserId(null);
      jest.useRealTimers();
    });

    it("reports a draft denied on all 40 attempts only twice", async () => {
      mockEnqueue.mockImplementation(() => Promise.reject(denied()));
      const { result } = await renderDraft();
      for (let step = 0; step < 45; step++) await retry();
      expect(mockEnqueue).toHaveBeenCalledTimes(40);
      // Exact payloads: no text, chat, URL or error reaches the event.
      expect(captured()).toEqual([
        event("access_denied", 1),
        event("retry_exhausted", 40),
      ]);
      expect(result.current.messageQueue).toHaveLength(1);
    });

    it("reports the attempt at which a denied draft was stored", async () => {
      mockEnqueue
        .mockRejectedValueOnce(denied())
        .mockRejectedValueOnce(denied());
      await renderDraft();
      for (let step = 0; step < 5; step++) await retry();
      expect(mockEnqueue).toHaveBeenCalledTimes(3);
      expect(captured()).toEqual([
        event("access_denied", 1),
        event("retry_acknowledged", 3),
      ]);
    });

    it("reports a retry that ends with a different rejection", async () => {
      mockEnqueue
        .mockRejectedValueOnce(denied())
        .mockRejectedValueOnce(new Error("Response lost"));
      await renderDraft();
      for (let step = 0; step < 5; step++) await retry();
      expect(mockEnqueue).toHaveBeenCalledTimes(2);
      expect(captured()).toEqual([
        event("access_denied", 1),
        event("retry_rejected", 2),
      ]);
    });

    const enqueueRefusal = {
      event: "queued_message_enqueue_auth_diagnostic",
      properties: {
        queued_message_enqueue_auth_diagnostic_version: 1,
        request_convex_auth_state: "authenticated",
        convex_auth_state: "authenticated",
        request_provider_state: "unavailable",
        provider_state: "unavailable",
        request_token_mode: "unavailable",
        request_token_outcome: "unavailable",
        request_token_result: "unavailable",
        request_token_age: "unavailable",
        request_token_context: "unavailable",
        token_attempt: "unavailable",
      },
      dedupeKey: expect.any(String),
    };

    it("reports a store refused for missing identity once and keeps the draft", async () => {
      mockEnqueue.mockRejectedValueOnce(unauthorized());
      const { result } = await renderDraft();
      for (let step = 0; step < 5; step++) await retry();
      // The refusal still ends storing; this tab can still send the draft.
      expect(mockEnqueue).toHaveBeenCalledTimes(1);
      expect(result.current.messageQueue).toEqual([
        { id: ID, text: "Private follow-up", files: undefined, timestamp: 5 },
      ]);
      expect(result.current.hasPendingDrafts()).toBe(true);
      expect(captured()).toEqual([enqueueRefusal]);
    });

    it("keeps the denial outcomes beside a retry refused for missing identity", async () => {
      mockEnqueue
        .mockRejectedValueOnce(denied())
        .mockRejectedValueOnce(unauthorized());
      await renderDraft();
      for (let step = 0; step < 5; step++) await retry();
      expect(mockEnqueue).toHaveBeenCalledTimes(2);
      expect(captured()).toEqual([
        event("access_denied", 1),
        enqueueRefusal,
        event("retry_rejected", 2),
      ]);
    });

    it.each<[string, (string | null)[]]>([
      ["another account", ["user-2"]],
      ["a switch back to the same account", ["user-2", "user-1"]],
      ["withdrawn consent", [null]],
    ])("drops a missing-identity refusal after %s", async (_label, owners) => {
      const inFlight = holdEnqueue();
      await renderDraft();
      for (const owner of owners) setAuthenticatedAnalyticsUserId(owner);
      await act(async () => inFlight().reject(unauthorized()));
      await retry();
      expect(mockEnqueue).toHaveBeenCalledTimes(1);
      expect(mockCapture).not.toHaveBeenCalled();
    });

    it("attributes a missing-identity refusal to the loaded build", async () => {
      const client = jest.requireActual<
        typeof import("@/lib/analytics/client")
      >("@/lib/analytics/client");
      const env = { ...process.env };
      process.env.NEXT_PUBLIC_POSTHOG_KEY = "phc_test";
      process.env.NEXT_PUBLIC_HACKERAI_BUILD_COMMIT = "A".repeat(40);
      try {
        await client.loadPostHogClient();
        client.confirmAuthenticatedAnalyticsUserId("user-1");
        mockCapture.mockImplementation((input) =>
          client.captureQueuedAuthenticatedEvent(
            input as Parameters<
              typeof client.captureQueuedAuthenticatedEvent
            >[0],
          ),
        );
        mockEnqueue.mockRejectedValueOnce(unauthorized());
        await renderDraft();
        expect(mockPostHogCapture.mock.calls).toEqual([
          [
            enqueueRefusal.event,
            {
              ...enqueueRefusal.properties,
              hackerai_frontend_build_commit: "a".repeat(40),
            },
            expect.anything(),
          ],
        ]);
      } finally {
        process.env = env;
      }
    });

    it.each([
      ["a first success", ID, () => Promise.resolve(null)],
      [
        "an unrelated first failure",
        ID,
        () => Promise.reject(new Error("offline")),
      ],
      [
        "another guard's UNAUTHORIZED message",
        ID,
        () =>
          Promise.reject(
            new ConvexError({
              code: "UNAUTHORIZED",
              message: "Not authenticated",
            }),
          ),
      ],
      [
        "a non-string that converts to a UUID",
        [ID] as unknown as string,
        () => Promise.reject(denied()),
      ],
      ["a non-UUID id", "https://x.test/a", () => Promise.reject(denied())],
      [
        "a UUID of another version",
        "3f2b8c1e-5d4a-1b6f-9a7c-0e1d2c3b4a59",
        () => Promise.reject(denied()),
      ],
    ])("reports nothing for %s", async (_label, id, respond) => {
      mockEnqueue.mockImplementation(respond);
      await renderDraft(id);
      await retry();
      expect(mockEnqueue).toHaveBeenCalled();
      expect(mockCapture).not.toHaveBeenCalled();
    });

    it("reports no outcome for a draft removed during its retry", async () => {
      mockEnqueue.mockRejectedValueOnce(denied());
      const inFlight = holdEnqueue();
      const { result } = await renderDraft();
      await retry();
      act(() => result.current.removeQueuedMessage(ID));
      await act(async () => inFlight().resolve());
      expect(captured()).toEqual([event("access_denied", 1)]);
      expect(mockRemove).toHaveBeenCalledTimes(1);
    });

    it("reports nothing when consent restarts during the first attempt", async () => {
      const inFlight = holdEnqueue();
      await renderDraft();
      setAuthenticatedAnalyticsUserId(null);
      setAuthenticatedAnalyticsUserId("user-1");
      await act(async () => inFlight().reject(denied()));
      await retry();
      expect(mockEnqueue).toHaveBeenCalledTimes(2);
      expect(mockCapture).not.toHaveBeenCalled();
    });

    it("does not join a retry to a denial from an earlier consent", async () => {
      mockEnqueue.mockRejectedValueOnce(denied());
      await renderDraft();
      setAuthenticatedAnalyticsUserId(null);
      setAuthenticatedAnalyticsUserId("user-1");
      await retry();
      expect(mockEnqueue).toHaveBeenCalledTimes(2);
      expect(captured()).toEqual([event("access_denied", 1)]);
    });

    it("never reports a draft under another account", async () => {
      mockEnqueue.mockRejectedValueOnce(denied());
      const inFlight = holdEnqueue();
      const { rerender } = await renderDraft();
      await retry();
      setAuthenticatedAnalyticsUserId("user-2");
      rerender({ userId: "user-2" });
      await act(async () => inFlight().resolve());
      expect(captured()).toEqual([event("access_denied", 1)]);

      // Analytics can still name the previous account when a draft is stored.
      mockCapture.mockClear();
      mockEnqueue.mockRejectedValueOnce(denied());
      await renderDraft();
      await retry();
      expect(mockCapture).not.toHaveBeenCalled();
    });

    it.each(["capture", "scope read"])(
      "stores a denied draft exactly once more when the analytics %s throws",
      async (failure) => {
        if (failure === "scope read") mockScopeReadFails = true;
        else
          mockCapture.mockImplementation(() => {
            throw new Error("analytics unavailable");
          });
        mockEnqueue.mockRejectedValueOnce(denied());
        const { result } = await renderDraft();
        expect(result.current.hasPendingDrafts()).toBe(true);
        for (let step = 0; step < 5; step++) await retry();
        expect(mockEnqueue).toHaveBeenCalledTimes(2);
        expect(mockCapture).toHaveBeenCalledTimes(
          failure === "capture" ? 2 : 0,
        );
        expect(result.current.messageQueue).toHaveLength(1);
        expect(result.current.hasPendingDrafts()).toBe(false);
      },
    );
  });

  describe("settings writes and Convex auth", () => {
    type Mode = "ask_approval" | "full_access";
    type Props = {
      userId: string;
      settings: { agentPermissionMode: Mode; sandboxPreference?: string };
    };
    const ask = { agentPermissionMode: "ask_approval" as Mode };
    const full = { agentPermissionMode: "full_access" as Mode };
    const renderSettings = (initialProps: Props) =>
      renderHook(
        ({ userId, settings }: Props) =>
          useServerMessageQueue({
            userId,
            chatId: "chat-1",
            enabled: true,
            settings,
          }),
        { initialProps },
      );
    const sentSettings = () =>
      mockApplySettings.mock.calls.map(([args]) => args.settings);
    const advance = (ms: number) =>
      act(async () => {
        await jest.advanceTimersByTimeAsync(ms);
      });

    beforeEach(() => jest.useFakeTimers());
    afterEach(() => jest.useRealTimers());

    it("stops retrying a write the server rejects as unauthenticated", async () => {
      // The client still reports a settled session; only the server lacks
      // an identity, so retrying cannot succeed and only adds failed writes.
      mockApplySettings.mockRejectedValue(unauthorized());
      const { rerender } = renderSettings({ userId: "user-1", settings: full });
      rerender({ userId: "user-1", settings: ask });
      await advance(10 * 60_000);
      expect(sentSettings()).toEqual([ask]);
      expect(jest.getTimerCount()).toBe(0);
      // A new choice is still sent once.
      const desktop = { ...ask, sandboxPreference: "desktop" };
      rerender({ userId: "user-1", settings: desktop });
      await advance(10 * 60_000);
      expect(sentSettings()).toEqual([ask, desktop]);
    });

    it.each([
      ["a plain error", () => new Error("Unauthorized")],
      [
        "another Convex code",
        () => new ConvexError({ code: "CHAT_UNAUTHORIZED", message: "No" }),
      ],
    ])("keeps backing off after %s", async (_label, makeError) => {
      mockApplySettings
        .mockRejectedValueOnce(makeError())
        .mockRejectedValueOnce(makeError())
        .mockResolvedValue(null);
      const { rerender } = renderSettings({ userId: "user-1", settings: full });
      rerender({ userId: "user-1", settings: ask });
      await advance(999);
      expect(sentSettings()).toEqual([ask]);
      await advance(1);
      expect(sentSettings()).toEqual([ask, ask]);
      await advance(1_999);
      expect(sentSettings()).toEqual([ask, ask]);
      await advance(1);
      expect(sentSettings()).toEqual([ask, ask, ask]);
    });

    it("retries after the same account's auth settles again, without granting full access", async () => {
      mockApplySettings.mockRejectedValueOnce(unauthorized());
      const desktop = { ...full, sandboxPreference: "desktop" };
      const { rerender } = renderSettings({
        userId: "user-1",
        settings: { ...full, sandboxPreference: "e2b" },
      });
      rerender({ userId: "user-1", settings: desktop });
      await advance(60_000);
      expect(sentSettings()).toEqual([desktop]);
      // Convex re-fetches a rejected token; nothing is written meanwhile.
      mockAuth = { ...settledAuth, isRefreshing: true };
      rerender({ userId: "user-1", settings: desktop });
      await advance(60_000);
      expect(sentSettings()).toEqual([desktop]);
      mockAuth = settledAuth;
      rerender({ userId: "user-1", settings: desktop });
      await advance(60_000);
      // A late full-access write could undo a stricter choice made elsewhere.
      expect(sentSettings()).toEqual([
        desktop,
        { ...desktop, agentPermissionMode: "ask_approval" },
      ]);
    });

    it("retries when auth settled again while the rejected write was in flight", async () => {
      let reject!: (error: Error) => void;
      mockApplySettings.mockImplementationOnce(
        () => new Promise((_, fail) => (reject = fail)),
      );
      const { rerender } = renderSettings({ userId: "user-1", settings: full });
      rerender({ userId: "user-1", settings: ask });
      mockAuth = { ...settledAuth, isLoading: true };
      rerender({ userId: "user-1", settings: ask });
      mockAuth = settledAuth;
      rerender({ userId: "user-1", settings: ask });
      await act(async () => reject(unauthorized()));
      await advance(60_000);
      expect(sentSettings()).toEqual([ask, ask]);
    });

    it("waits for settled auth, then sends only the latest choice", async () => {
      mockAuth = {
        isLoading: true,
        isAuthenticated: false,
        isRefreshing: false,
      };
      const { rerender } = renderSettings({ userId: "user-1", settings: full });
      const desktop = { ...ask, sandboxPreference: "desktop" };
      rerender({ userId: "user-1", settings: ask });
      rerender({ userId: "user-1", settings: desktop });
      await advance(60_000);
      expect(mockApplySettings).not.toHaveBeenCalled();
      mockAuth = settledAuth;
      rerender({ userId: "user-1", settings: desktop });
      await advance(60_000);
      expect(sentSettings()).toEqual([desktop]);
    });

    it("holds a full-access choice deferred by auth recovery even if an older write fails", async () => {
      let reject!: (error: Error) => void;
      mockApplySettings.mockImplementationOnce(
        () => new Promise((_, fail) => (reject = fail)),
      );
      const { rerender } = renderSettings({ userId: "user-1", settings: ask });
      const e2b = { ...full, sandboxPreference: "e2b" };
      rerender({ userId: "user-1", settings: e2b });
      mockAuth = { ...settledAuth, isLoading: true };
      const desktop = { ...full, sandboxPreference: "desktop" };
      rerender({ userId: "user-1", settings: desktop });
      await act(async () => reject(unauthorized()));
      expect(sentSettings()).toEqual([e2b]);

      mockAuth = settledAuth;
      rerender({ userId: "user-1", settings: desktop });
      expect(sentSettings()).toEqual([
        e2b,
        { ...desktop, agentPermissionMode: "ask_approval" },
      ]);
    });

    it("lets a fresh choice grant full access after abandoning a deferred choice", async () => {
      const { rerender } = renderSettings({ userId: "user-1", settings: ask });
      mockAuth = { ...settledAuth, isLoading: true };
      rerender({ userId: "user-1", settings: full });
      rerender({ userId: "user-1", settings: ask });
      mockAuth = settledAuth;
      rerender({ userId: "user-1", settings: ask });
      rerender({ userId: "user-1", settings: full });
      expect(sentSettings()).toEqual([full]);
    });

    it("does not schedule settings retries after unmount", async () => {
      let reject!: (error: Error) => void;
      mockApplySettings.mockImplementationOnce(
        () => new Promise((_, fail) => (reject = fail)),
      );
      const { rerender, unmount } = renderSettings({
        userId: "user-1",
        settings: full,
      });
      rerender({ userId: "user-1", settings: ask });
      unmount();

      await act(async () => reject(new Error("offline")));
      await advance(0);
      expect(jest.getTimerCount()).toBe(0);
      expect(sentSettings()).toEqual([ask]);
    });

    it("drops a previous account's pending write and its retry on account change", async () => {
      mockApplySettings.mockRejectedValueOnce(new Error("offline"));
      const { rerender } = renderSettings({ userId: "user-1", settings: full });
      rerender({ userId: "user-1", settings: ask });
      expect(sentSettings()).toEqual([ask]);
      // Another account's settings arrive with it: a mount, not a choice.
      rerender({ userId: "user-2", settings: full });
      await advance(10 * 60_000);
      expect(sentSettings()).toEqual([ask]);
      expect(jest.getTimerCount()).toBe(0);
    });

    it("ignores a previous account's rejection that arrives after the switch", async () => {
      let reject!: (error: Error) => void;
      mockApplySettings.mockImplementationOnce(
        () => new Promise((_, fail) => (reject = fail)),
      );
      const { rerender } = renderSettings({ userId: "user-1", settings: full });
      rerender({ userId: "user-1", settings: ask });
      rerender({ userId: "user-2", settings: ask });
      await act(async () => reject(new Error("offline")));
      await advance(10 * 60_000);
      expect(sentSettings()).toEqual([ask]);
    });
  });
});
