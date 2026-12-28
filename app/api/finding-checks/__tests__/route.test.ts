/** @jest-environment node */
import type { NextRequest } from "next/server";
import { ChatSDKError } from "@/lib/errors";

jest.mock("next/server", () => ({}));
jest.mock("@/lib/posthog/server", () => ({ phLogger: { warn: jest.fn() } }));
class MockResponse {
  constructor(
    private body: unknown,
    private init?: { status?: number; headers?: Record<string, string> },
  ) {}
  get status() {
    return this.init?.status ?? 200;
  }
  get headers() {
    return this.init?.headers ?? {};
  }
  static json(body: unknown, init?: { status?: number }) {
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
const mockAuth = jest.fn();
const mockFlag = jest.fn();
jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: (...args: unknown[]) => mockAuth(...args),
}));
jest.mock("@/lib/findings/feature-flag", () => ({
  isFindingFeatureEnabled: (...args: unknown[]) => mockFlag(...args),
}));
import { GET } from "../route";

const get = () =>
  GET({
    headers: new Headers(),
    signal: new AbortController().signal,
  } as unknown as NextRequest);

beforeEach(() => {
  jest.clearAllMocks();
  mockAuth.mockResolvedValue({ userId: "owner", subscription: "pro" });
  mockFlag.mockResolvedValue(true);
});

it.each([
  ["a paid user with the flag on", "pro", true, true],
  ["a paid user with the flag off or unreadable", "pro", false, false],
  ["a Free user, even with the flag on", "free", true, false],
])("answers for %s", async (_name, subscription, flag, enabled) => {
  mockAuth.mockResolvedValue({ userId: "owner", subscription });
  mockFlag.mockResolvedValue(flag);
  const response = await get();
  expect(response.status).toBe(200);
  await expect(response.json()).resolves.toEqual({ enabled });
});

it("asks the flag for the signed-in user only", async () => {
  await get();
  expect(mockFlag).toHaveBeenCalledWith(
    "finding_independent_check_v1",
    "owner",
  );
  const unauthorized = new ChatSDKError("unauthorized:auth");
  jest
    .spyOn(unauthorized, "toResponse")
    .mockReturnValue({ status: 401 } as Response);
  mockAuth.mockRejectedValue(unauthorized);
  mockFlag.mockClear();
  expect((await get()).status).toBe(401);
  expect(mockFlag).not.toHaveBeenCalled();
});

it("reports an unexpected failure instead of an enabled state", async () => {
  mockAuth.mockRejectedValue(new Error("down"));
  expect((await get()).status).toBe(503);
});
