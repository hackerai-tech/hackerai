/** @jest-environment node */
import type { NextRequest } from "next/server";
import { ChatSDKError } from "@/lib/errors";

jest.mock("next/server", () => ({}));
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
}
Object.defineProperty(globalThis, "Response", {
  configurable: true,
  value: MockResponse,
});
jest.mock("@/lib/auth/get-user-id", () => ({
  getUserID: (...args: unknown[]) => mockUser(...args),
}));
jest.mock("@/lib/saved-logins/shared/policy", () => ({
  isSavedTestLoginsEnabled: (...args: unknown[]) => mockEnabled(...args),
}));
import * as route from "../route";

const mockUser = jest.fn(),
  mockEnabled = jest.fn();
const request = {} as NextRequest;

describe("/api/saved-logins", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUser.mockResolvedValue("owner");
  });

  it("reports the flag for the signed-in user, never cached", async () => {
    mockEnabled.mockResolvedValue(true);
    const response = (await route.GET(request)) as unknown as MockResponse;
    expect(await response.json()).toEqual({ enabled: true });
    expect(response.headers["Cache-Control"]).toBe("no-store");
    expect(mockEnabled).toHaveBeenCalledWith("owner");

    mockEnabled.mockResolvedValue(false);
    const off = (await route.GET(request)) as unknown as MockResponse;
    expect(await off.json()).toEqual({ enabled: false });
  });

  it("returns only the flag: no logins, envelopes or keys pass through this route", async () => {
    mockEnabled.mockResolvedValue(true);
    const response = (await route.GET(request)) as unknown as MockResponse;
    expect(Object.keys((await response.json()) as object)).toEqual(["enabled"]);
    expect(Object.keys(route).sort()).toEqual(["GET"]);
  });

  it("answers a signed-out caller with the auth error and reads no flag", async () => {
    mockUser.mockRejectedValue(new ChatSDKError("unauthorized:auth"));
    const response = (await route.GET(request)) as unknown as MockResponse;
    expect(response.status).toBe(401);
    expect(mockEnabled).not.toHaveBeenCalled();
  });
});
