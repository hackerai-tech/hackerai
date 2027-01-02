import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const mockCaptureAuthenticatedEvent = jest.fn();
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: (...args: unknown[]) =>
    mockCaptureAuthenticatedEvent(...args),
}));

const { disposeDesktopEventListener } =
  require("../desktop-event-cleanup") as typeof import("../desktop-event-cleanup");

// Jest fails the running test on an unhandled rejection, which surfaces after
// a full event-loop turn.
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("disposeDesktopEventListener", () => {
  beforeEach(() => mockCaptureAuthenticatedEvent.mockReset());

  it.each([
    [
      "a release ACL denial",
      "Command plugin:event|unlisten not allowed by ACL",
      "acl_denied",
    ],
    [
      "a development ACL denial",
      new Error("event.unlisten not allowed. Permissions: private-detail"),
      "acl_denied",
    ],
    ["another failure", new Error("private /Users/someone/path"), "other"],
    ["an empty rejection", undefined, "other"],
  ])(
    "reports %s once with fixed labels, rejected or thrown",
    async (_case, error, reason) => {
      const expected = [
        "desktop_event_cleanup_failed",
        { operation: "system_wake", reason },
      ];

      disposeDesktopEventListener(() => Promise.reject(error), "system_wake");
      await settle();
      expect(mockCaptureAuthenticatedEvent.mock.calls).toEqual([expected]);

      disposeDesktopEventListener(() => {
        throw error;
      }, "system_wake");
      await settle();
      expect(mockCaptureAuthenticatedEvent.mock.calls).toEqual([
        expected,
        expected,
      ]);
    },
  );

  it("disposes synchronously and reports nothing on success", async () => {
    const unlisten = jest.fn(async () => {});

    disposeDesktopEventListener(unlisten, "window_visibility");
    expect(unlisten).toHaveBeenCalledTimes(1);

    await settle();
    expect(unlisten).toHaveBeenCalledTimes(1);
    expect(mockCaptureAuthenticatedEvent).not.toHaveBeenCalled();
  });

  it("does not raise a second failure when the diagnostic itself throws", async () => {
    mockCaptureAuthenticatedEvent.mockImplementation(() => {
      throw new Error("analytics unavailable");
    });

    disposeDesktopEventListener(
      () => Promise.reject("denied"),
      "notification_open",
    );
    await settle();

    expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledTimes(1);
  });
});
