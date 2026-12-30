/** @jest-environment node */

import { NextRequest } from "next/server";
import { workos } from "@/app/api/workos";
import {
  createDesktopTransferToken,
  verifyAndConsumeOAuthState,
} from "@/lib/desktop-auth";
import { GET } from "../route";

jest.mock("@/lib/desktop-auth", () => ({
  createDesktopTransferToken: jest.fn(),
  verifyAndConsumeOAuthState: jest.fn(),
}));

jest.mock("@/app/api/workos", () => ({
  workos: {
    userManagement: {
      authenticateWithCode: jest.fn(),
      listOrganizationMemberships: jest.fn(),
    },
  },
}));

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
      fetch_metadata_v1: "absent",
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
      fetch_metadata_v1: "absent",
    });
  });

  const mode = "sec-fetch-mode";
  const dest = "sec-fetch-dest";
  it.each([
    ["navigate", "document", "document_navigation"],
    ["navigate", "iframe", "other"],
    ["cors", "empty", "other"],
    ["navigate", null, "partial_or_unknown"],
    [null, "document", "partial_or_unknown"],
    ["", "", "partial_or_unknown"],
    ["navigate, navigate", "document", "partial_or_unknown"],
    ["navigate", "document, document", "partial_or_unknown"],
    ["Navigate", "document", "partial_or_unknown"],
  ])(
    "classifies mode %s and destination %s without logging inputs",
    async (modeValue, destValue, expected) => {
      const request = callbackRequest(requestId);
      if (modeValue !== null) request.headers.set(mode, modeValue);
      if (destValue !== null) request.headers.set(dest, destValue);
      const response = await GET(request);
      expect(response.status).toBe(400);
      expect(verifyAndConsumeOAuthState).not.toHaveBeenCalled();
      expect(info).toHaveBeenCalledTimes(1);
      // Exact equality also proves no header or input value reaches the event.
      expect(JSON.parse(info.mock.calls[0][0])).toEqual({
        event: "desktop_sign_in_callback_entry",
        diagnostic_version: 1,
        boundary: "handler",
        route_kind: "desktop_oauth_callback",
        vercel_request_id: requestId,
        fetch_metadata_v1: expected,
        web_build_commit: "a".repeat(40),
      });
    },
  );

  it.each([mode, dest])(
    "keeps the entry event and state lookup when reading %s throws",
    async (throwingHeader) => {
      jest
        .mocked(verifyAndConsumeOAuthState)
        .mockResolvedValueOnce({ valid: false });
      const request = callbackRequest(requestId, false);
      request.headers.set(mode, "navigate");
      request.headers.set(dest, "document");
      const get = request.headers.get.bind(request.headers);
      jest.spyOn(request.headers, "get").mockImplementation((name) => {
        if (name.toLowerCase() === throwingHeader) {
          throw new Error("synthetic header failure");
        }
        return get(name);
      });
      jest.spyOn(console, "warn").mockImplementation(() => {});

      const response = await GET(request);

      expect(response.status).toBe(400);
      expect(verifyAndConsumeOAuthState).toHaveBeenCalledTimes(1);
      expect(verifyAndConsumeOAuthState).toHaveBeenCalledWith(
        "private-oauth-state",
      );
      expect(info).toHaveBeenCalledTimes(1);
      expect(JSON.parse(info.mock.calls[0][0])).toEqual({
        event: "desktop_sign_in_callback_entry",
        diagnostic_version: 1,
        boundary: "handler",
        route_kind: "desktop_oauth_callback",
        vercel_request_id: requestId,
        web_build_commit: "a".repeat(40),
      });
    },
  );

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

describe("Desktop callback error logging", () => {
  const manager = jest.mocked(workos.userManagement);
  let log: jest.SpyInstance;

  beforeEach(() => {
    jest.replaceProperty(process, "env", {
      ...process.env,
      WORKOS_CLIENT_ID: "test-client",
      WORKOS_COOKIE_PASSWORD: "x".repeat(32),
    });
    log = jest.spyOn(console, "error").mockImplementation(() => {});
    jest.mocked(verifyAndConsumeOAuthState).mockResolvedValueOnce({
      valid: true,
      metadata: { desktopAuthState: "a".repeat(64) },
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it("reports an expired grant without logging the authorization code or retrying", async () => {
    manager.authenticateWithCode.mockRejectedValueOnce(
      Object.assign(new Error("private-oauth-code"), {
        error: "invalid_grant",
        errorDescription:
          "Authorization code 'private-oauth-code' has expired.",
        rawData: { error_description: "private-oauth-code" },
      }),
    );

    const response = await GET(callbackRequest(undefined, false));

    expect(response.status).toBe(500);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).not.toContain("private-oauth-code");
    expect(manager.authenticateWithCode).toHaveBeenCalledTimes(1);
    expect(createDesktopTransferToken).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([
      ["[Desktop Auth] Failed to authenticate:", "expired_grant"],
    ]);
  });

  it("keeps the membership fallback without logging provider details", async () => {
    manager.authenticateWithCode.mockResolvedValueOnce({
      user: { id: "user_test" },
      accessToken: "test-access",
      refreshToken: "test-refresh",
      authenticationMethod: "Password",
    } as Awaited<ReturnType<typeof manager.authenticateWithCode>>);
    manager.listOrganizationMemberships.mockRejectedValueOnce(
      new Error("private membership details"),
    );
    jest
      .mocked(createDesktopTransferToken)
      .mockResolvedValueOnce("test-transfer");

    const response = await GET(callbackRequest(undefined, false));

    expect(response.status).toBe(200);
    expect(createDesktopTransferToken).toHaveBeenCalledTimes(1);
    expect(log.mock.calls).toEqual([
      ["[Desktop Auth] Failed to fetch organization memberships"],
    ]);
  });

  it("does not infer expiry from an invalid grant alone", async () => {
    manager.authenticateWithCode.mockRejectedValueOnce({
      error: "invalid_grant",
      errorDescription: "Code 'private-oauth-code' has already been exchanged.",
    });

    expect((await GET(callbackRequest(undefined, false))).status).toBe(500);
    expect(log.mock.calls).toEqual([
      ["[Desktop Auth] Failed to authenticate:", "invalid_grant"],
    ]);
  });

  it("keeps the generic 500 when the exception cannot be inspected", async () => {
    manager.authenticateWithCode.mockRejectedValueOnce({
      get error() {
        throw new Error("private provider detail");
      },
    });

    expect((await GET(callbackRequest(undefined, false))).status).toBe(500);
    expect(log.mock.calls).toEqual([
      ["[Desktop Auth] Failed to authenticate:", "other"],
    ]);
  });
});
