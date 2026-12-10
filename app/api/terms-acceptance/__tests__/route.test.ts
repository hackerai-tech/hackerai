/**
 * @jest-environment node
 */
import { NextRequest } from "next/server";
import { CURRENT_TERMS_VERSION } from "@/lib/legal/terms-acceptance";
import { POST } from "../route";

const mockGetUserIDAndPro = jest.fn();
jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: (...args: unknown[]) => mockGetUserIDAndPro(...args),
}));

const mockRequirement = jest.fn();
const mockRecord = jest.fn();
jest.mock("@/lib/legal/terms-acceptance.server", () => ({
  getPendingTermsAcceptanceForUser: (...args: unknown[]) =>
    mockRequirement(...args),
  recordTermsAcceptance: (...args: unknown[]) => mockRecord(...args),
}));

const post = (body: unknown) =>
  POST(
    new NextRequest("https://hackerai.co/api/terms-acceptance", {
      method: "POST",
      body: JSON.stringify(body),
    }),
  );

beforeEach(() => {
  mockGetUserIDAndPro.mockReset().mockResolvedValue({
    userId: "user_new",
    accountCreatedAt: "2026-12-09T10:00:00.000Z",
  });
  mockRequirement.mockReset().mockResolvedValue("new_account");
  mockRecord.mockReset().mockResolvedValue({ acceptedAt: 1, created: true });
});

describe("POST /api/terms-acceptance", () => {
  it("records a new account's acceptance with the server-decided kind", async () => {
    const response = await post({
      termsVersion: CURRENT_TERMS_VERSION,
      authorizedTestingConfirmed: true,
      surface: "desktop",
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ requirement: "none" });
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
    mockRequirement.mockResolvedValue("updated_terms");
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
});
