/** @jest-environment node */
import type { NextRequest } from "next/server";
import { getUserID } from "@/lib/auth/get-user-id";
import { getPostHogBooleanFlagDecisionForUser } from "@/lib/posthog/server";
import { GET } from "../route";

jest.mock("@/lib/auth/get-user-id", () => ({ getUserID: jest.fn() }));
jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: jest.fn(),
}));

it("uses the signed-in account, without counting assignment as exposure or sharing cached decisions", async () => {
  const request = new Request(
    "https://example.org/api/agent/follow-ups?userId=other",
  ) as NextRequest;
  jest.mocked(getUserID).mockResolvedValue("owner");
  const decide = jest.mocked(getPostHogBooleanFlagDecisionForUser);
  decide.mockResolvedValueOnce(true).mockResolvedValueOnce(null);
  const response = await GET(request);
  expect(decide).toHaveBeenCalledWith(
    "editable-agent-follow-ups-v1",
    "owner",
    undefined,
    { sendFeatureFlagEvents: false },
  );
  expect(response.headers.get("Cache-Control")).toContain("no-store");
  await expect(response.json()).resolves.toEqual({ enabled: true });
  await expect((await GET(request)).json()).resolves.toEqual({
    enabled: false,
  });
});
