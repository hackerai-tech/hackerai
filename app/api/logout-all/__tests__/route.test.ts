import { beforeEach, describe, expect, it, jest } from "@jest/globals";

const mockGetUserID = jest.fn();
const mockListSessions = jest.fn();
const mockRevokeSession = jest.fn();

jest.mock("@/lib/auth/get-user-id", () => ({ getUserID: mockGetUserID }));
jest.mock("@/app/api/workos", () => ({
  workos: {
    userManagement: {
      listSessions: mockListSessions,
      revokeSession: mockRevokeSession,
    },
  },
}));
jest.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: ResponseInit) => ({
      status: init?.status ?? 200,
      json: async () => body,
    }),
  },
}));

function request(origin: string | null) {
  const headers = new Headers();
  if (origin) headers.set("origin", origin);
  return {
    url: "https://hackerai.example/api/logout-all",
    headers,
  } as never;
}

type Session = { id: string; status: "active" | "expired" | "revoked" };
let sessions: Session[];

describe("POST /api/logout-all", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserID.mockResolvedValue("user_test" as never);
    sessions = [{ id: "session_test", status: "active" }];
    // WorkOS returns the ten newest sessions unless the caller pages on.
    mockListSessions.mockImplementation((async () => ({
      data: sessions.slice(0, 10),
      autoPagination: async () => [...sessions],
    })) as never);
    mockRevokeSession.mockImplementation((async ({
      sessionId,
    }: {
      sessionId: string;
    }) => {
      sessions.find(({ id }) => id === sessionId)!.status = "revoked";
    }) as never);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
  });

  const activeIds = () =>
    sessions.filter(({ status }) => status === "active").map(({ id }) => id);

  it.each(["https://evil.hackerai.example", "https://other.example", null])(
    "rejects origin %s before looking up the user",
    async (origin) => {
      const { POST } = await import("../route");
      expect((await POST(request(origin))).status).toBe(403);
      expect(mockGetUserID).not.toHaveBeenCalled();
      expect(mockRevokeSession).not.toHaveBeenCalled();
    },
  );

  it("still revokes sessions for a same-origin request", async () => {
    const { POST } = await import("../route");
    expect((await POST(request("https://hackerai.example"))).status).toBe(200);
    expect(mockRevokeSession).toHaveBeenCalledWith({
      sessionId: "session_test",
    });
  });

  it("ends every active session, past the first page and ended ones", async () => {
    sessions = Array.from({ length: 25 }, (_, n) => ({
      id: `session_${n}`,
      status: n < 10 ? "expired" : "active",
    }));
    const { POST } = await import("../route");
    const response = await POST(request("https://hackerai.example"));
    expect(activeIds()).toEqual([]);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ revokedSessions: 15 });
  });

  it("reports an error while a session it could not end is still active", async () => {
    sessions.push({ id: "session_stuck", status: "active" });
    const revoke = mockRevokeSession.getMockImplementation()!;
    mockRevokeSession.mockImplementation((async (options: {
      sessionId: string;
    }) => {
      if (options.sessionId === "session_stuck") throw new Error("unavailable");
      return revoke(options as never);
    }) as never);
    const { POST } = await import("../route");
    const response = await POST(request("https://hackerai.example"));
    expect(activeIds()).toEqual(["session_stuck"]);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({
      error: "Some devices are still logged in. Please try again.",
    });
  });

  it("succeeds when a session ends on its own before it is revoked", async () => {
    mockRevokeSession.mockImplementation((async () => {
      sessions[0].status = "expired";
      throw new Error("already ended");
    }) as never);
    const { POST } = await import("../route");
    expect((await POST(request("https://hackerai.example"))).status).toBe(200);
  });
});
