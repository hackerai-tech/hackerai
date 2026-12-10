import {
  PRO_MONTHLY_PRICING_EXPERIMENT_KEY,
  PRO_MONTHLY_PRICING_METADATA,
  proMonthlyPricingAssignmentFromMetadata,
  proMonthlyPricingExperimentProperties,
} from "@/lib/experiments/pro-monthly-pricing";

describe("HAC-46 Pro monthly pricing experiment historical attribution", () => {
  const testMetadata = {
    [PRO_MONTHLY_PRICING_METADATA.experimentKey]:
      PRO_MONTHLY_PRICING_EXPERIMENT_KEY,
    [PRO_MONTHLY_PRICING_METADATA.experimentVariant]: "test",
    [PRO_MONTHLY_PRICING_METADATA.priceLookupKey]:
      "pro-monthly-plan-29-experiment",
  };

  it("reads valid historical Stripe metadata and rejects price mismatches", () => {
    expect(
      proMonthlyPricingAssignmentFromMetadata(
        testMetadata,
        "pro-monthly-plan-29-experiment",
      ),
    ).toEqual({
      key: PRO_MONTHLY_PRICING_EXPERIMENT_KEY,
      variant: "test",
      priceLookupKey: "pro-monthly-plan-29-experiment",
      displayedAmountDollars: 29,
      currency: "usd",
      billingInterval: "month",
    });
    expect(
      proMonthlyPricingAssignmentFromMetadata(testMetadata, "pro-monthly-plan"),
    ).toBeUndefined();
  });

  it("emits analytics properties for a recovered assignment", () => {
    const assignment = proMonthlyPricingAssignmentFromMetadata(
      testMetadata,
      "pro-monthly-plan-29-experiment",
    );
    expect(proMonthlyPricingExperimentProperties(assignment)).toMatchObject({
      experiment_key: PRO_MONTHLY_PRICING_EXPERIMENT_KEY,
      experiment_variant: "test",
      stripe_price_lookup_key: "pro-monthly-plan-29-experiment",
      displayed_amount_dollars: 29,
    });
  });
});
