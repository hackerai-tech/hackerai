/**
 * @jest-environment node
 */
import { ChatSDKError } from "@/lib/errors";
import {
  TERMS_ACCEPTANCE_GATE_FLAG,
  type TermsRelease,
} from "../terms-acceptance";
import {
  assertTermsAccepted,
  getEnforcedTermsStatus,
  getTermsAcceptanceStatus,
} from "../terms-acceptance.server";

let mockRelease: TermsRelease | undefined;
jest.mock("../terms-acceptance", () => {
  const actual = jest.requireActual("../terms-acceptance");
  return {
    ...actual,
    get TERMS_RELEASE() {
      return mockRelease ?? actual.TERMS_RELEASE;
    },
  };
});

const mockQuery = jest.fn();
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({ query: mockQuery }),
}));

const mockFlag = jest.fn();
jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: (...args: unknown[]) =>
    mockFlag(...args),
}));

const MATERIAL: TermsRelease = {
  version: "2027-02-01",
  summary: ["Example change for tests"],
};

const newAccount = {
  userId: "user_new",
  accountCreatedAt: "2026-12-09T10:00:00.000Z",
};
const olderAccount = {
  userId: "user_old",
  accountCreatedAt: "2026-11-01T00:00:00.000Z",
};
const noReceipt = { acceptedAt: null, hasAnyReceipt: false };

beforeEach(() => {
  mockRelease = undefined;
  mockQuery.mockReset().mockResolvedValue(noReceipt);
  mockFlag.mockReset().mockResolvedValue(true);
});

describe("introductory version", () => {
  it("skips every read for accounts created before the gate", async () => {
    await expect(getEnforcedTermsStatus(olderAccount)).resolves.toEqual({
      requirement: "none",
      accepted: false,
    });
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockFlag).not.toHaveBeenCalled();
  });

  it("requires acceptance from a new account while the gate is on", async () => {
    await expect(getEnforcedTermsStatus(newAccount)).resolves.toEqual({
      requirement: "new_account",
      accepted: false,
    });
    expect(mockFlag).toHaveBeenCalledWith(
      TERMS_ACCEPTANCE_GATE_FLAG,
      "user_new",
      undefined,
      { sendFeatureFlagEvents: false },
    );
  });

  it.each([
    ["off", false],
    ["unavailable", null],
  ])(
    "leaves the gate open without claiming a receipt when the kill switch is %s",
    async (_, value) => {
      mockFlag.mockResolvedValue(value);
      await expect(getEnforcedTermsStatus(newAccount)).resolves.toEqual({
        requirement: "none",
        accepted: false,
      });
      await expect(assertTermsAccepted(newAccount)).resolves.toBeUndefined();
    },
  );

  it("does not evaluate the flag once the current version is accepted", async () => {
    mockQuery.mockResolvedValue({ acceptedAt: 1, hasAnyReceipt: true });
    await expect(getEnforcedTermsStatus(newAccount)).resolves.toEqual({
      requirement: "none",
      accepted: true,
    });
    expect(mockFlag).not.toHaveBeenCalled();
  });

  it("allows an agreement already shown to be saved after the gate is disabled", async () => {
    mockFlag.mockResolvedValue(false);
    await expect(getTermsAcceptanceStatus(newAccount)).resolves.toEqual({
      requirement: "new_account",
      accepted: false,
    });
  });
});

describe("later release", () => {
  beforeEach(() => {
    mockRelease = MATERIAL;
  });

  it("reads the receipt for exactly the current version", async () => {
    await getTermsAcceptanceStatus(olderAccount);
    expect(mockQuery).toHaveBeenCalledWith(expect.anything(), {
      serviceKey: process.env.CONVEX_SERVICE_ROLE_KEY,
      userId: "user_old",
      termsVersion: MATERIAL.version,
    });
  });

  it.each([
    ["on", true],
    ["off", false],
    ["unavailable", null],
  ])(
    "refuses an account with only an older receipt while the kill switch is %s",
    async (_, value) => {
      mockFlag.mockResolvedValue(value);
      mockQuery.mockResolvedValue({ acceptedAt: null, hasAnyReceipt: true });
      await expect(getEnforcedTermsStatus(olderAccount)).resolves.toEqual({
        requirement: "updated_terms",
        accepted: false,
      });
      await expect(assertTermsAccepted(olderAccount)).rejects.toBeInstanceOf(
        ChatSDKError,
      );
      expect(mockFlag).not.toHaveBeenCalled();
    },
  );

  it("admits an account with a receipt for the current version", async () => {
    mockQuery.mockResolvedValue({ acceptedAt: 5, hasAnyReceipt: true });
    await expect(assertTermsAccepted(olderAccount)).resolves.toBeUndefined();
  });

  it("does not admit a request when receipts cannot be read", async () => {
    mockQuery.mockRejectedValue(new Error("convex unavailable"));
    await expect(assertTermsAccepted(olderAccount)).rejects.toThrow(
      "convex unavailable",
    );
  });
});

describe("assertTermsAccepted", () => {
  it("refuses with metadata the client uses to reopen the gate", async () => {
    const refusal = await assertTermsAccepted(newAccount).catch(
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(ChatSDKError);
    expect(refusal).toMatchObject({
      statusCode: 403,
      cause: "Accept the Terms of Service to continue.",
      metadata: { terms_acceptance_required: true },
    });
  });
});
