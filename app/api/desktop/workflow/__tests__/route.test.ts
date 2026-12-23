/** @jest-environment node */
import type { NextRequest } from "next/server";
import { NextRequest as RealNextRequest } from "next/server";
import { getUserID } from "@/lib/auth/get-user-id";
import { GET } from "../route";

const mockFlag = jest.fn();
jest.mock("@/app/posthog", () => ({
  __esModule: true,
  default: () => ({ getFeatureFlagResult: mockFlag }),
}));
jest.mock("@/lib/auth/get-user-id", () => ({ getUserID: jest.fn() }));

const request = new RealNextRequest(
  "https://example.invalid/api/desktop/workflow?userId=other",
) as NextRequest;

it("assigns only the authenticated owner without tracking exposure, and never caches the decision", async () => {
  process.env.NODE_ENV = "test";
  jest.mocked(getUserID).mockResolvedValue("owner");
  mockFlag.mockResolvedValueOnce({ enabled: true });
  const response = await GET(request);
  expect(mockFlag).toHaveBeenCalledWith(
    "desktop-workflow-shortcuts-v1",
    "owner",
    {
      sendFeatureFlagEvents: false,
    },
  );
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toEqual({ enabled: true });
});

it("fails closed when an eligible request has declined analytics", async () => {
  const declined = new RealNextRequest(request.url, {
    headers: {
      cookie: "hackerai_analytics_consent=declined",
      "x-vercel-ip-country": "DE",
    },
  }) as NextRequest;
  jest.mocked(getUserID).mockResolvedValue("owner");
  mockFlag.mockClear();
  expect(await (await GET(declined)).json()).toEqual({ enabled: false });
  expect(mockFlag).not.toHaveBeenCalled();
});

it("fails closed on expired sessions, unexpected variants and flag outages", async () => {
  mockFlag.mockClear();
  jest
    .mocked(getUserID)
    .mockRejectedValueOnce(new Error("signed out"))
    .mockResolvedValue("owner");
  expect(await (await GET(request)).json()).toEqual({ enabled: false });
  expect(mockFlag).not.toHaveBeenCalled();
  mockFlag
    .mockResolvedValueOnce({ enabled: true, variant: "control" })
    .mockRejectedValueOnce(new Error("offline"));
  expect(await (await GET(request)).json()).toEqual({ enabled: false });
  expect(await (await GET(request)).json()).toEqual({ enabled: false });
});
