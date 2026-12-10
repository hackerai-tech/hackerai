/**
 * @jest-environment node
 */
import { ChatSDKError } from "@/lib/errors";
import {
  CURRENT_TERMS_VERSION,
  TERMS_ACCEPTANCE_GATE_FLAG,
} from "../terms-acceptance";
import {
  assertTermsAccepted,
  getPendingTermsAcceptanceForUser,
  getTermsRequirementForUser,
} from "../terms-acceptance.server";

const mockQuery = jest.fn();
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({ query: mockQuery }),
}));

const mockFlag = jest.fn();
jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionForUser: (...args: unknown[]) =>
    mockFlag(...args),
}));

const newAccount = {
  userId: "user_new",
  accountCreatedAt: "2026-12-09T10:00:00.000Z",
};

beforeEach(() => {
  mockQuery.mockReset().mockResolvedValue(null);
  mockFlag.mockReset().mockResolvedValue(true);
});

describe("getTermsRequirementForUser", () => {
  it("skips every read for accounts created before the gate", async () => {
    await expect(
      getTermsRequirementForUser({
        userId: "user_old",
        accountCreatedAt: "2026-11-01T00:00:00.000Z",
      }),
    ).resolves.toBe("none");
    expect(mockQuery).not.toHaveBeenCalled();
    expect(mockFlag).not.toHaveBeenCalled();
  });

  it("requires acceptance from a new account while the gate is on", async () => {
    await expect(getTermsRequirementForUser(newAccount)).resolves.toBe(
      "new_account",
    );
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
  ])("leaves the gate open when the kill switch is %s", async (_, value) => {
    mockFlag.mockResolvedValue(value);
    await expect(getTermsRequirementForUser(newAccount)).resolves.toBe("none");
  });

  it("does not evaluate the flag once the current version is accepted", async () => {
    mockQuery.mockResolvedValue({
      termsVersion: CURRENT_TERMS_VERSION,
      acceptedAt: 1,
    });
    await expect(getTermsRequirementForUser(newAccount)).resolves.toBe("none");
    expect(mockFlag).not.toHaveBeenCalled();
  });

  it("allows an agreement already shown to be saved after the gate is disabled", async () => {
    mockFlag.mockResolvedValue(false);
    await expect(getTermsRequirementForUser(newAccount)).resolves.toBe("none");
    await expect(getPendingTermsAcceptanceForUser(newAccount)).resolves.toBe(
      "new_account",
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
