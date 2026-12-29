import {
  INTRODUCTORY_TERMS_VERSION,
  TERMS_RELEASE,
  getTermsRequirement,
  type TermsRelease,
} from "../terms-acceptance";

const NEW_ACCOUNT = "2026-12-09T10:00:00.000Z";
const PRE_GATE_ACCOUNT = "2026-12-08T23:59:59.000Z";

const MATERIAL: TermsRelease = {
  version: "2027-02-01",
  summary: ["Example change for tests"],
};

const requirement = (
  accountCreatedAt: string | undefined,
  receipts: { acceptedCurrent?: boolean; hasAnyReceipt?: boolean } = {},
  release?: TermsRelease,
) =>
  getTermsRequirement({
    accountCreatedAt,
    acceptedCurrent: receipts.acceptedCurrent ?? false,
    hasAnyReceipt: receipts.hasAnyReceipt ?? receipts.acceptedCurrent ?? false,
    release,
  });

describe("the current Terms release", () => {
  it("has a real ISO date and, after the introductory version, an approved summary", () => {
    const { version, summary } = TERMS_RELEASE;
    expect(version).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(new Date(`${version}T00:00:00.000Z`).toISOString()).toBe(
      `${version}T00:00:00.000Z`,
    );
    expect(summary.every((line) => line.trim().length > 0)).toBe(true);
    if (version !== INTRODUCTORY_TERMS_VERSION)
      expect(summary.length).toBeGreaterThan(0);
  });
});

describe("getTermsRequirement for the introductory version", () => {
  const intro: TermsRelease = {
    version: INTRODUCTORY_TERMS_VERSION,
    summary: [],
  };

  it("asks a new account to accept before first use", () => {
    expect(requirement(NEW_ACCOUNT, {}, intro)).toBe("new_account");
  });

  it("does not prompt accounts created before the gate or without a creation time", () => {
    expect(requirement(PRE_GATE_ACCOUNT, {}, intro)).toBe("none");
    expect(requirement(undefined, {}, intro)).toBe("none");
    expect(requirement("not a date", {}, intro)).toBe("none");
  });

  it("clears an account with a receipt for this version", () => {
    expect(requirement(NEW_ACCOUNT, { acceptedCurrent: true }, intro)).toBe(
      "none",
    );
  });
});

describe("getTermsRequirement for a later release", () => {
  it("asks every account without a receipt for this version", () => {
    for (const createdAt of [
      PRE_GATE_ACCOUNT,
      NEW_ACCOUNT,
      "2027-01-31T23:59:59.000Z",
      undefined,
      "not a date",
    ])
      expect(requirement(createdAt, {}, MATERIAL)).toBe("updated_terms");
  });

  it("gives the one-click update to an account holding an older receipt", () => {
    expect(
      requirement(
        "2027-02-01T08:00:00.000Z",
        { hasAnyReceipt: true },
        MATERIAL,
      ),
    ).toBe("updated_terms");
  });

  it("keeps both confirmations for an account created on or after the version day", () => {
    expect(requirement("2027-02-01T00:00:00.000Z", {}, MATERIAL)).toBe(
      "new_account",
    );
  });

  it("clears only a receipt for this exact version", () => {
    expect(
      requirement(PRE_GATE_ACCOUNT, { acceptedCurrent: true }, MATERIAL),
    ).toBe("none");
    expect(requirement(undefined, { acceptedCurrent: true }, MATERIAL)).toBe(
      "none",
    );
  });
});
