/** @jest-environment node */

import { NextRequest } from "next/server";
import { verifyAndConsumeOAuthState } from "@/lib/desktop-auth";
import { GET } from "../route";

jest.mock("@/lib/desktop-auth", () => ({
  createDesktopTransferToken: jest.fn(),
  verifyAndConsumeOAuthState: jest.fn(),
}));

jest.mock("@/app/api/workos", () => ({ workos: {} }));

const requestId = "iad1::abcd1234-1796497000000-deadbeef";
const originalBuild = process.env.VERCEL_GIT_COMMIT_SHA;

function callbackRequest(id?: string, error = true) {
  const url = new URL("https://hackerai.example/api/auth/desktop-callback");
  url.searchParams.set("code", "private-oauth-code");
  url.searchParams.set("state", "private-oauth-state");
  if (error) url.searchParams.set("error", "private-oauth-error");
  return new NextRequest(url, {
    headers: {
      cookie: "session=private-cookie",
      ...(id ? { "x-vercel-id": id } : {}),
    },
  });
}

describe("Desktop callback entry diagnostic", () => {
  let info: jest.SpyInstance;

  beforeEach(() => {
    info = jest.spyOn(console, "info").mockImplementation(() => {});
    process.env.VERCEL_GIT_COMMIT_SHA = "A".repeat(40);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    if (originalBuild === undefined) delete process.env.VERCEL_GIT_COMMIT_SHA;
    else process.env.VERCEL_GIT_COMMIT_SHA = originalBuild;
  });

  it("records only bounded correlation fields before an early callback rejection", async () => {
    const response = await GET(callbackRequest(requestId));

    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(verifyAndConsumeOAuthState).not.toHaveBeenCalled();
    expect(info).toHaveBeenCalledTimes(1);
    expect(JSON.parse(info.mock.calls[0][0])).toEqual({
      event: "desktop_sign_in_callback_entry",
      diagnostic_version: 1,
      boundary: "handler",
      route_kind: "desktop_oauth_callback",
      vercel_request_id: requestId,
      web_build_commit: "a".repeat(40),
    });
  });

  it("records entry even when state lookup rejects before a response", async () => {
    jest.mocked(verifyAndConsumeOAuthState).mockImplementationOnce(async () => {
      expect(info).toHaveBeenCalledTimes(1);
      throw new Error("synthetic state lookup failure");
    });
    process.env.VERCEL_GIT_COMMIT_SHA = "private-invalid-build";

    await expect(GET(callbackRequest(requestId, false))).rejects.toThrow(
      "synthetic state lookup failure",
    );
    expect(JSON.parse(info.mock.calls[0][0])).toEqual({
      event: "desktop_sign_in_callback_entry",
      diagnostic_version: 1,
      boundary: "handler",
      route_kind: "desktop_oauth_callback",
      vercel_request_id: requestId,
    });
  });

  it.each([undefined, "private-invalid-request-id"])(
    "skips requests without a valid correlation ID",
    async (id) => {
      expect((await GET(callbackRequest(id))).status).toBe(400);
      expect(info).not.toHaveBeenCalled();
    },
  );

  it("preserves the callback response when the diagnostic sink throws", async () => {
    info.mockImplementationOnce(() => {
      throw new Error("synthetic log failure");
    });
    const response = await GET(callbackRequest(requestId));

    expect(info).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(verifyAndConsumeOAuthState).not.toHaveBeenCalled();
  });
});
