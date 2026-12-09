/** @jest-environment node */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { NextRequest } from "next/server";

const mockAuthkit = jest.fn();
const mockCreateIdentity = jest.fn();

jest.mock("@workos-inc/authkit-nextjs", () => ({
  authkit: mockAuthkit,
}));

jest.mock("@/lib/intercom/messenger", () => ({
  createIntercomMessengerIdentity: mockCreateIdentity,
}));

jest.mock("next/server", () => ({
  NextResponse: {
    json: jest.fn((body: unknown, init?: ResponseInit) => ({
      status: init?.status ?? 200,
      headers: new Headers(init?.headers),
      json: async () => body,
    })),
  },
}));

describe("GET /api/intercom/identity", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("rejects unauthenticated requests without signing an identity", async () => {
    mockAuthkit.mockResolvedValue({ session: { user: null } } as never);
    const { GET } = await import("../route");

    const response = await GET({} as NextRequest);

    expect(response.status).toBe(401);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Vary")).toBe("Cookie");
    expect(mockCreateIdentity).not.toHaveBeenCalled();
  });

  it("returns the signed Intercom identity with private no-store headers", async () => {
    const user = {
      id: "user_123",
      email: "researcher@example.com",
      firstName: "Ada",
      lastName: "Lovelace",
    };
    const identity = {
      appId: "wjc8uwt3",
      apiBase: "https://api-iam.intercom.io",
      userId: "user_123",
      userJwt: "signed.jwt.token",
    };
    mockAuthkit.mockResolvedValue({ session: { user } } as never);
    mockCreateIdentity.mockResolvedValue(identity as never);
    const { GET } = await import("../route");

    const response = await GET({} as NextRequest);

    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(response.headers.get("Vary")).toBe("Cookie");
    await expect(response.json()).resolves.toEqual({ identity });
    expect(mockCreateIdentity).toHaveBeenCalledWith(user);
  });

  it("returns null identity when Messenger is disabled for the environment", async () => {
    mockAuthkit.mockResolvedValue({
      session: { user: { id: "user_123" } },
    } as never);
    mockCreateIdentity.mockResolvedValue(null as never);
    const { GET } = await import("../route");

    const response = await GET({} as NextRequest);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ identity: null });
  });
});
