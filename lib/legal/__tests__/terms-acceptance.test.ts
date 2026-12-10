import {
  CURRENT_TERMS_VERSION,
  getTermsRequirement,
} from "../terms-acceptance";

const NEW_ACCOUNT = "2026-12-09T10:00:00.000Z";
const PRE_GATE_ACCOUNT = "2026-12-08T23:59:59.000Z";

describe("getTermsRequirement", () => {
  it("asks a new account to accept before first use", () => {
    expect(
      getTermsRequirement({
        accountCreatedAt: NEW_ACCOUNT,
        acceptedVersion: undefined,
      }),
    ).toBe("new_account");
  });

  it("does not prompt accounts created before the gate", () => {
    expect(
      getTermsRequirement({
        accountCreatedAt: PRE_GATE_ACCOUNT,
        acceptedVersion: undefined,
      }),
    ).toBe("none");
    expect(
      getTermsRequirement({
        accountCreatedAt: undefined,
        acceptedVersion: undefined,
      }),
    ).toBe("none");
  });

  it("clears an account that accepted the current version", () => {
    expect(
      getTermsRequirement({
        accountCreatedAt: NEW_ACCOUNT,
        acceptedVersion: CURRENT_TERMS_VERSION,
      }),
    ).toBe("none");
  });

  it("asks for the one-click update after the version changes", () => {
    expect(
      getTermsRequirement({
        accountCreatedAt: NEW_ACCOUNT,
        acceptedVersion: "2020-01-01",
      }),
    ).toBe("updated_terms");
  });
});
