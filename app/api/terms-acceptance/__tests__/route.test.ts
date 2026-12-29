/**
 * @jest-environment node
 */
import { NextRequest } from "next/server";
import { CURRENT_TERMS_VERSION } from "@/lib/legal/terms-acceptance";
import { GET, POST } from "../route";

const mockGetUserIDAndPro = jest.fn();
jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: (...args: unknown[]) => mockGetUserIDAndPro(...args),
}));

const mockStatus = jest.fn();
const mockEnforcedStatus = jest.fn();
const mockRecord = jest.fn();
jest.mock("@/lib/legal/terms-acceptance.server", () => ({
  getTermsAcceptanceStatus: (...args: unknown[]) => mockStatus(...args),
  getEnforcedTermsStatus: (...args: unknown[]) => mockEnforcedStatus(...args),
  recordTermsAcceptance: (...args: unknown[]) => mockRecord(...args),
}));

const url = "https://hackerai.co/api/terms-acceptance";
const post = (body: unknown) =>
  POST(new NextRequest(url, { method: "POST", body: JSON.stringify(body) }));

beforeEach(() => {
  mockGetUserIDAndPro.mockReset().mockResolvedValue({
    userId: "user_new",
    accountCreatedAt: "2026-12-09T10:00:00.000Z",
  });
  mockStatus
    .mockReset()
    .mockResolvedValue({ requirement: "new_account", accepted: false });
  mockEnforcedStatus.mockReset();
  mockRecord.mockReset().mockResolvedValue({ acceptedAt: 1, created: true });
});

afterEach(() => jest.restoreAllMocks());

describe("GET /api/terms-acceptance", () => {
  it("reports the server version so a stale page can tell", async () => {
    mockEnforcedStatus.mockResolvedValue({
      requirement: "updated_terms",
      accepted: false,
    });
    const response = await GET(new NextRequest(url));
    await expect(response.json()).resolves.toEqual({
      requirement: "updated_terms",
      accepted: false,
      termsVersion: CURRENT_TERMS_VERSION,
    });
  });

  it("answers unknown, never cleared, when receipts cannot be read", async () => {
    mockEnforcedStatus.mockRejectedValue(new Error("convex unavailable"));
    jest.spyOn(console, "error").mockImplementation(() => {});
    const response = await GET(new NextRequest(url));
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ requirement: null });
  });
});

describe("POST /api/terms-acceptance", () => {
  it("records a new account's acceptance with the server-decided kind", async () => {
    const response = await post({
      termsVersion: CURRENT_TERMS_VERSION,
      authorizedTestingConfirmed: true,
      surface: "desktop",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      requirement: "none",
      accepted: true,
    });
    expect(mockRecord).toHaveBeenCalledWith({
      userId: "user_new",
      kind: "new_account",
      authorizedTestingConfirmed: true,
      surface: "desktop",
    });
  });

  it("refuses a new account that did not confirm authorized testing", async () => {
    const response = await post({
      termsVersion: CURRENT_TERMS_VERSION,
      authorizedTestingConfirmed: false,
    });

    expect(response.status).toBe(400);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it("refuses acceptance of a version the account was not shown", async () => {
    const response = await post({
      termsVersion: "2020-01-01",
      authorizedTestingConfirmed: true,
    });

    expect(response.status).toBe(409);
    expect(mockRecord).not.toHaveBeenCalled();
  });

  it("records the one-click update without the testing confirmation", async () => {
    mockStatus.mockResolvedValue({
      requirement: "updated_terms",
      accepted: false,
    });
    const response = await post({ termsVersion: CURRENT_TERMS_VERSION });

    expect(response.status).toBe(200);
    expect(mockRecord).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "updated_terms",
        authorizedTestingConfirmed: false,
        surface: "web",
      }),
    );
  });

  it("claims a receipt only when one exists for an account that owes nothing", async () => {
    mockStatus.mockResolvedValue({ requirement: "none", accepted: false });
    const response = await post({ termsVersion: CURRENT_TERMS_VERSION });

    await expect(response.json()).resolves.toEqual({
      requirement: "none",
      accepted: false,
    });
    expect(mockRecord).not.toHaveBeenCalled();
  });
});
