import type { NextRequest } from "next/server";
import { GET } from "../route";
import { getUserIDAndPro } from "@/lib/auth/get-user-id";
import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";

jest.mock("@/lib/auth/get-user-id", () => ({ getUserIDAndPro: jest.fn() }));
jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(),
}));
Object.defineProperty(globalThis, "Response", {
  configurable: true,
  value: { json: (body: unknown) => ({ json: async () => body }) },
});
const request = {} as NextRequest;
const available = async () => (await (await GET(request)).json()).available;

beforeEach(() => jest.clearAllMocks());

it("offers the size setting only to paid users in the rollout", async () => {
  jest.mocked(getUserIDAndPro).mockResolvedValue({
    userId: "user-1",
    subscription: "pro",
  } as Awaited<ReturnType<typeof getUserIDAndPro>>);
  jest.mocked(getPostHogBooleanFlagDecisionForUser).mockResolvedValue(true);
  expect(await available()).toBe(true);
  expect(getPostHogBooleanFlagDecisionForUser).toHaveBeenCalledWith(
    "cloud-workspace-resizing",
    "user-1",
    undefined,
    { sendFeatureFlagEvents: false },
  );

  // An unavailable flag service hides the setting.
  jest.mocked(getPostHogBooleanFlagDecisionForUser).mockResolvedValue(null);
  expect(await available()).toBe(false);
});

it("hides the setting from free users without evaluating the rollout", async () => {
  jest.mocked(getUserIDAndPro).mockResolvedValue({
    userId: "user-1",
    subscription: "free",
  } as Awaited<ReturnType<typeof getUserIDAndPro>>);
  expect(await available()).toBe(false);
  expect(getPostHogBooleanFlagDecisionForUser).not.toHaveBeenCalled();
});

it("hides the setting when the session cannot be read", async () => {
  jest.mocked(getUserIDAndPro).mockRejectedValue(new Error("unauthorized"));
  expect(await available()).toBe(false);
});
