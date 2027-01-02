/** @jest-environment node */
import { NextRequest } from "next/server";
import { ChatSDKError } from "@/lib/errors";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { GET } from "../route";

jest.mock("@/lib/auth/get-user-id", () => ({ getUserIDAndPro: jest.fn() }));

const request = () =>
  new NextRequest(
    "https://app.example.test/api/experiments/free-agent-activation",
  );

it("lets older signed-in tabs resume Ask edits with an explicit inactive status", async () => {
  jest.mocked(getUserIDAndPro).mockResolvedValueOnce({
    userId: "user_synthetic",
    subscription: "free",
  } as Awaited<ReturnType<typeof getUserIDAndPro>>);
  const response = await GET(request());
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  await expect(response.json()).resolves.toEqual({ status: null });
});

it.each([
  [new ChatSDKError("unauthorized:chat"), 401],
  [new Error("identity unavailable"), 503],
] as const)(
  "does not treat an identity failure as a signed-in result (%p)",
  async (error, status) => {
    jest.mocked(getUserIDAndPro).mockRejectedValueOnce(error);
    const response = await GET(request());
    expect(response.status).toBe(status);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
  },
);
