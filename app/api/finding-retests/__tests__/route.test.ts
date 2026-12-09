/** @jest-environment node */
import type { NextRequest } from "next/server";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { ChatSDKError } from "@/lib/errors";

jest.mock("next/server", () => ({}));
jest.mock("@/lib/posthog/server", () => ({ phLogger: { warn: jest.fn() } }));
class MockResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  constructor(
    private body: unknown,
    init?: { status?: number; headers?: Record<string, string> },
  ) {
    this.status = init?.status ?? 200;
    this.headers = init?.headers ?? {};
  }
  static json(
    body: unknown,
    init?: { status?: number; headers?: Record<string, string> },
  ) {
    return new MockResponse(body, init);
  }
  async json() {
    return this.body;
  }
  async text() {
    return this.body === null || this.body === undefined
      ? ""
      : String(this.body);
  }
}
Object.defineProperty(globalThis, "Response", {
  configurable: true,
  value: MockResponse,
});
jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: jest.fn(async () => ({
    userId: "owner",
    subscription: "pro",
  })),
}));
jest.mock("@/lib/findings/retest-policy", () => ({
  isFindingRetestsEnabled: (...args: unknown[]) => mockEnabled(...args),
}));
jest.mock("@/lib/findings/agent-retest-service", () => ({
  getAgentRetestHistory: (...args: unknown[]) => mockHistory(...args),
}));
jest.mock("@/lib/schedules/access", () => ({
  getRetestReminderArm: (...args: unknown[]) => mockReminders(...args),
}));
import * as route from "../route";

const mockEnabled = jest.fn(),
  mockHistory = jest.fn(),
  mockReminders = jest.fn();

const get = (findingId: string | null, ifNoneMatch?: string) =>
  ({
    signal: new AbortController().signal,
    headers: new Headers(
      ifNoneMatch ? { "if-none-match": ifNoneMatch } : undefined,
    ),
    nextUrl: {
      searchParams: new URLSearchParams(findingId ? { findingId } : {}),
    },
  }) as unknown as NextRequest;

describe("/api/finding-retests", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockEnabled.mockResolvedValue(true);
    mockReminders.mockResolvedValue(null);
  });

  it("requires a signed-in user before reading anything", async () => {
    const unauthorized = new ChatSDKError("unauthorized:auth");
    const toResponse = jest
      .spyOn(unauthorized, "toResponse")
      .mockReturnValue({ status: 401 } as Response);
    jest.mocked(getUserIDAndPro).mockRejectedValueOnce(unauthorized);
    expect((await route.GET(get("finding-1"))).status).toBe(401);
    expect(toResponse).toHaveBeenCalled();
    expect(mockEnabled).not.toHaveBeenCalled();
    expect(mockHistory).not.toHaveBeenCalled();
  });

  it("returns only enabled:false and reads nothing when the rollout is off", async () => {
    mockEnabled.mockResolvedValue(false);
    const response = await route.GET(get("finding-1"));
    expect(await response.json()).toEqual({ enabled: false });
    expect(mockHistory).not.toHaveBeenCalled();
  });

  it("reads the signed-in owner's history for the finding", async () => {
    const retests = [
      {
        retest_id: "r1",
        chat_id: "chat-1",
        assistant_message_id: "m1",
        status: "finished",
        outcome: "reproduced",
        started_at: 1,
      },
    ];
    mockHistory.mockResolvedValue({
      available: true,
      finding: {
        finding_id: "finding-1",
        chat_id: "chat-1",
        chat_title: "Scan",
        updated_at: 5,
      },
      retests,
    });
    const request = get("finding-1");
    const response = await route.GET(request);
    // Default bound, no chat restriction; the request cancels the read.
    expect(mockHistory).toHaveBeenCalledTimes(1);
    const { signal, ...args } = mockHistory.mock.calls[0][0];
    expect(args).toEqual({ userId: "owner", findingId: "finding-1" });
    expect(signal).toBe(request.signal);
    expect(await response.json()).toEqual({
      enabled: true,
      chat_title: "Scan",
      retests,
    });

    // Users in the experiment get their arm, control included, so the
    // browser can record exposure for both.
    for (const arm of ["test", "control"]) {
      mockReminders.mockResolvedValue(arm);
      expect(await (await route.GET(get("finding-1"))).json()).toMatchObject({
        reminder_arm: arm,
      });
    }
    expect(mockReminders).toHaveBeenLastCalledWith("owner", "pro");
  });

  it("hides findings the user can't read and rejects invalid IDs", async () => {
    mockHistory.mockResolvedValue({ available: false });
    expect((await route.GET(get("finding-other"))).status).toBe(404);
    expect((await route.GET(get(null))).status).toBe(400);
    expect(mockHistory).toHaveBeenCalledTimes(1);
  });

  it("fails closed without echoing errors", async () => {
    mockHistory.mockRejectedValue(new Error("secret detail"));
    const response = await route.GET(get("finding-1"));
    expect(response.status).toBe(503);
    expect(JSON.stringify(await response.json())).not.toContain(
      "secret detail",
    );
  });

  it("returns private ETag headers and 304 Not Modified on matching If-None-Match after auth", async () => {
    mockHistory.mockResolvedValue({
      available: true,
      finding: {
        finding_id: "finding-1",
        chat_id: "chat-1",
        chat_title: "Scan",
        updated_at: 5,
      },
      retests: [],
    });

    const first = (await route.GET(
      get("finding-1"),
    )) as unknown as MockResponse;
    expect(first.status).toBe(200);
    expect(first.headers["Cache-Control"]).toBe("private, no-cache");
    expect(first.headers.Vary).toBe("Cookie");
    expect(first.headers.ETag).toMatch(/^W\/"/);

    const cached = (await route.GET(
      get("finding-1", first.headers.ETag),
    )) as unknown as MockResponse;
    expect(cached.status).toBe(304);
    expect(cached.headers["Cache-Control"]).toBe("private, no-cache");
    expect(cached.headers.Vary).toBe("Cookie");
    expect(await cached.text()).toBe("");

    const unauthorized = new ChatSDKError("unauthorized:auth");
    jest
      .spyOn(unauthorized, "toResponse")
      .mockReturnValue({ status: 401 } as Response);
    jest.mocked(getUserIDAndPro).mockRejectedValueOnce(unauthorized);
    expect((await route.GET(get("finding-1", "*"))).status).toBe(401);
  });

  it("has no write or run endpoints", () => {
    expect(Object.keys(route).sort()).toEqual(["GET"]);
  });
});
