import { resolveUsageRateCard } from "../usage-pricing";

describe("resolveUsageRateCard", () => {
  it.each([
    ["free", false, "standard"],
    // A paid user's daily free allowance must not double when paid rates drop.
    ["pro", true, "standard"],
    ["pro", false, "paid"],
    ["ultra", false, "paid"],
    ["team", false, "paid"],
  ] as const)(
    "prices %s usage (daily free allowance: %s) at the %s rate",
    (subscription, usesPaidDailyFreeAllowance, rateCard) => {
      expect(
        resolveUsageRateCard({ subscription, usesPaidDailyFreeAllowance }),
      ).toBe(rateCard);
    },
  );
});
