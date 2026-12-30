import { describe, expect, it } from "@jest/globals";
import {
  customerBalanceCoveredRenewal,
  type CustomerBalanceRenewalInput,
  getInvoicePaidBucketResetMode,
  replacedSubscriptionPeriodFromUpdateInvoice,
  type SubscriptionInvoiceLineFacts,
} from "../subscription-invoice-reset";

describe("getInvoicePaidBucketResetMode", () => {
  it("allows full resets for paid renewal invoices", () => {
    expect(
      getInvoicePaidBucketResetMode({
        billing_reason: "subscription_cycle",
        amount_paid: 4000,
      }),
    ).toEqual({
      mode: "full_reset",
      reason: "subscription_cycle",
    });
  });

  it("allows full resets for paid subscription creation invoices", () => {
    expect(
      getInvoicePaidBucketResetMode({
        billing_reason: "subscription_create",
        amount_paid: 2500,
      }),
    ).toEqual({
      mode: "full_reset",
      reason: "subscription_create",
    });
  });

  it("routes subscription updates only through the proration path", () => {
    expect(
      getInvoicePaidBucketResetMode({
        billing_reason: "subscription_update",
        amount_paid: 100,
      }),
    ).toEqual({
      mode: "subscription_update_proration",
      reason: "subscription_update",
    });
  });

  it("skips manual and threshold invoices", () => {
    expect(
      getInvoicePaidBucketResetMode({
        billing_reason: "manual",
        amount_paid: 4000,
      }),
    ).toEqual({
      mode: "skip",
      reason: "manual",
    });

    expect(
      getInvoicePaidBucketResetMode({
        billing_reason: "subscription_threshold",
        amount_paid: 4000,
      }),
    ).toEqual({
      mode: "skip",
      reason: "subscription_threshold",
    });
  });

  it("skips zero-dollar and credit-paid renewal invoices", () => {
    expect(
      getInvoicePaidBucketResetMode({
        billing_reason: "subscription_cycle",
        amount_paid: 0,
      }),
    ).toEqual({
      mode: "skip",
      reason: "subscription_cycle:non_positive_amount",
    });
  });
});

describe("replacedSubscriptionPeriodFromUpdateInvoice", () => {
  const day = 24 * 60 * 60;
  const prorationStart = 1_790_000_000;
  const monthlyEnd = prorationStart + 12 * day;
  // The current annual item's `current_period_end`.
  const annualEnd = prorationStart + 353 * day;
  const line = (
    overrides: Partial<SubscriptionInvoiceLineFacts>,
  ): SubscriptionInvoiceLineFacts => ({
    subscriptionId: "sub_1",
    proration: false,
    amount: 0,
    ...overrides,
  });
  // Observed shape: both lines are prorations from the same date; the annual
  // charge ends exactly at the current item's period end.
  const monthlyCredit = line({
    priceId: "price_monthly",
    proration: true,
    amount: -2_900,
    periodStartSeconds: prorationStart,
    periodEndSeconds: monthlyEnd,
  });
  const annualCharge = line({
    priceId: "price_yearly",
    proration: true,
    amount: 28_800,
    periodStartSeconds: prorationStart,
    periodEndSeconds: annualEnd,
  });
  const classify = (lines: SubscriptionInvoiceLineFacts[]) =>
    replacedSubscriptionPeriodFromUpdateInvoice({
      lines,
      subscriptionId: "sub_1",
      newPriceId: "price_yearly",
      newPeriodEndSeconds: annualEnd,
    });
  const replaced = {
    kind: "replaced",
    replacedPriceId: "price_monthly",
    replacedPeriodEndMs: monthlyEnd * 1000,
  };

  it("returns the credited monthly deadline for a dual-proration switch", () => {
    expect(classify([monthlyCredit, annualCharge])).toEqual(replaced);
  });

  it("returns the debited invoice only when every credit names the same one", () => {
    const credited = { ...monthlyCredit, creditedInvoiceId: "in_tier_change" };
    expect(classify([credited, credited, annualCharge])).toEqual({
      ...replaced,
      creditedInvoiceId: "in_tier_change",
    });
    // Disagreeing or partial provenance is not evidence for any invoice.
    expect(
      classify([
        credited,
        { ...credited, creditedInvoiceId: "in_other" },
        annualCharge,
      ]),
    ).toEqual(replaced);
    expect(classify([credited, monthlyCredit, annualCharge])).toEqual(replaced);
  });

  it("accepts a full annual period charged after a billing-anchor reset", () => {
    expect(
      classify([
        monthlyCredit,
        {
          ...annualCharge,
          proration: false,
          periodStartSeconds: prorationStart + 30,
        },
      ]),
    ).toEqual(replaced);
  });

  it("rejects a switch without the current item's period end", () => {
    expect(
      replacedSubscriptionPeriodFromUpdateInvoice({
        lines: [monthlyCredit, annualCharge],
        subscriptionId: "sub_1",
        newPriceId: "price_yearly",
        newPeriodEndSeconds: undefined,
      }),
    ).toEqual({
      kind: "not_applicable",
      reason: "new_period_end_mismatch",
    });
  });

  it.each([
    {
      name: "a credit and charge for the same Price",
      lines: [{ ...monthlyCredit, priceId: "price_yearly" }, annualCharge],
      reason: "replaced_price_ambiguous",
    },
    {
      name: "a charge ending before the current item's period end",
      lines: [
        monthlyCredit,
        { ...annualCharge, periodEndSeconds: annualEnd - day },
      ],
      reason: "new_period_end_mismatch",
    },
    {
      name: "a prorated charge from a different date than the credit",
      lines: [
        monthlyCredit,
        { ...annualCharge, periodStartSeconds: prorationStart + 60 },
      ],
      reason: "proration_start_mismatch",
    },
    {
      name: "a credited period ending with the new period",
      lines: [{ ...monthlyCredit, periodEndSeconds: annualEnd }, annualCharge],
      reason: "replaced_period_not_overlapping",
    },
    {
      name: "an unrelated extra subscription line",
      lines: [
        monthlyCredit,
        annualCharge,
        line({ priceId: "price_addon", proration: true, amount: 500 }),
      ],
      reason: "unexpected_subscription_lines",
    },
    {
      name: "a quantity or anchor update without a credited period",
      lines: [annualCharge],
      reason: "replaced_line_missing",
    },
    {
      name: "lines from another subscription",
      lines: [
        monthlyCredit,
        annualCharge,
        { ...monthlyCredit, subscriptionId: "sub_other" },
      ],
      reason: "other_subscription_lines",
    },
    {
      name: "an additional charge for the new Price",
      lines: [monthlyCredit, annualCharge, { ...annualCharge, amount: 500 }],
      reason: "new_period_line_not_unique",
    },
    {
      name: "credits for two different Prices",
      lines: [
        monthlyCredit,
        { ...monthlyCredit, priceId: "price_monthly_other" },
        annualCharge,
      ],
      reason: "replaced_price_ambiguous",
    },
    {
      name: "credits ending at different deadlines",
      lines: [
        monthlyCredit,
        { ...monthlyCredit, periodEndSeconds: monthlyEnd + 60 },
        annualCharge,
      ],
      reason: "replaced_period_ambiguous",
    },
    {
      name: "a credited period that ended before the new period",
      lines: [
        { ...monthlyCredit, periodEndSeconds: prorationStart - 60 },
        annualCharge,
      ],
      reason: "replaced_period_not_overlapping",
    },
  ])("rejects $name", ({ lines, reason }) => {
    expect(classify(lines)).toEqual({ kind: "not_applicable", reason });
  });
});

describe("customerBalanceCoveredRenewal", () => {
  const periodStart = 1_790_000_000;
  const periodEnd = periodStart + 30 * 24 * 60 * 60;
  const renewalLine: SubscriptionInvoiceLineFacts = {
    subscriptionId: "sub_1",
    priceId: "price_pro",
    proration: false,
    amount: 2_500,
    quantity: 1,
    periodStartSeconds: periodStart,
    periodEndSeconds: periodEnd,
  };
  // Observed shape: a $25 renewal settled from a $40 credit balance.
  const covered: CustomerBalanceRenewalInput = {
    invoice: {
      billing_reason: "subscription_cycle",
      status: "paid",
      paid_out_of_band: false,
      total: 2_500,
      amount_paid: 0,
      amount_due: 0,
      amount_remaining: 0,
      starting_balance: -4_000,
      ending_balance: -1_500,
    },
    lines: [renewalLine],
    subscription: {
      id: "sub_1",
      status: "active",
      singleItem: true,
      monthly: true,
      priceId: "price_pro",
      unitAmount: 2_500,
      quantity: 1,
      currentPeriodStartSeconds: periodStart,
      currentPeriodEndSeconds: periodEnd,
    },
  };
  const withInvoice = (
    invoice: Partial<CustomerBalanceRenewalInput["invoice"]>,
  ) => ({
    ...covered,
    invoice: { ...covered.invoice, ...invoice },
  });
  const withSubscription = (
    subscription: Partial<CustomerBalanceRenewalInput["subscription"]>,
  ) => ({
    ...covered,
    subscription: { ...covered.subscription, ...subscription },
  });
  const withLine = (line: Partial<SubscriptionInvoiceLineFacts>) => ({
    ...covered,
    lines: [{ ...renewalLine, ...line }],
  });

  it("accepts a full-price current renewal paid from the credit balance", () => {
    expect(customerBalanceCoveredRenewal(covered)).toEqual({ kind: "covered" });
    // A balance that is exactly used up still covered the whole invoice.
    expect(
      customerBalanceCoveredRenewal(
        withInvoice({ starting_balance: -2_500, ending_balance: 0 }),
      ),
    ).toEqual({ kind: "covered" });
  });

  it.each([
    {
      name: "a manual invoice",
      input: withInvoice({ billing_reason: "manual" }),
      reason: "not_a_renewal",
    },
    {
      name: "a first subscription invoice",
      input: withInvoice({ billing_reason: "subscription_create" }),
      reason: "not_a_renewal",
    },
    {
      name: "an invoice marked paid out of band",
      input: withInvoice({ paid_out_of_band: true }),
      reason: "invoice_not_paid_by_stripe",
    },
    {
      name: "a fully discounted renewal",
      input: withInvoice({
        total: 0,
        starting_balance: -4_000,
        ending_balance: -4_000,
      }),
      reason: "non_positive_total",
    },
    {
      name: "a balance that covered only part of the total",
      input: withInvoice({
        amount_due: 1_000,
        amount_remaining: 1_000,
        starting_balance: -1_500,
        ending_balance: 0,
      }),
      reason: "amount_collected_or_outstanding",
    },
    {
      name: "no credit balance before the invoice",
      input: withInvoice({ starting_balance: 0, ending_balance: 2_500 }),
      reason: "balance_did_not_cover_total",
    },
    {
      name: "a balance change that differs from the total",
      input: withInvoice({ ending_balance: -2_000 }),
      reason: "balance_did_not_cover_total",
    },
    {
      name: "a missing ending balance",
      input: withInvoice({ ending_balance: null }),
      reason: "balance_did_not_cover_total",
    },
    {
      name: "a past-due subscription",
      input: withSubscription({ status: "past_due" }),
      reason: "subscription_not_single_monthly_item",
    },
    {
      name: "an annual subscription",
      input: withSubscription({ monthly: false }),
      reason: "subscription_not_single_monthly_item",
    },
    {
      name: "a subscription with several items",
      input: withSubscription({ singleItem: false }),
      reason: "subscription_not_single_monthly_item",
    },
    {
      name: "a tiered Price without a unit amount",
      input: withSubscription({ unitAmount: null }),
      reason: "subscription_not_single_monthly_item",
    },
    {
      name: "an extra invoice line",
      input: {
        ...covered,
        lines: [renewalLine, { ...renewalLine, priceId: "price_addon" }],
      },
      reason: "unexpected_invoice_lines",
    },
    {
      name: "a prorated line",
      input: withLine({ proration: true }),
      reason: "line_not_full_price_renewal",
    },
    {
      name: "a line for another subscription",
      input: withLine({ subscriptionId: "sub_other" }),
      reason: "line_not_full_price_renewal",
    },
    {
      name: "a line for a different Price",
      input: withLine({ priceId: "price_other" }),
      reason: "line_not_full_price_renewal",
    },
    {
      name: "a line for a different quantity",
      input: withLine({ quantity: 2, amount: 5_000 }),
      reason: "line_not_full_price_renewal",
    },
    {
      name: "a partly discounted renewal",
      input: withInvoice({ total: 2_000, ending_balance: -2_000 }),
      reason: "line_not_full_price_renewal",
    },
    {
      name: "a renewal for an earlier period",
      input: withLine({
        periodStartSeconds: periodStart - 30 * 24 * 60 * 60,
        periodEndSeconds: periodStart,
      }),
      reason: "period_not_current",
    },
    {
      name: "a subscription without a current period",
      input: withSubscription({ currentPeriodStartSeconds: undefined }),
      reason: "period_not_current",
    },
    {
      name: "a period end missing from both the line and the item",
      input: {
        ...withSubscription({ currentPeriodEndSeconds: undefined }),
        lines: [{ ...renewalLine, periodEndSeconds: undefined }],
      },
      reason: "period_not_current",
    },
  ])("rejects $name", ({ input, reason }) => {
    expect(customerBalanceCoveredRenewal(input)).toEqual({
      kind: "not_applicable",
      reason,
    });
  });

  describe("team credit-covered renewals", () => {
    it("accepts a balance-paid renewal whose seat credit was fully withheld", () => {
      const prior = {
        subscriptionId: "sub_team",
        priceId: teamPriceId,
        periodStartSeconds: priorStart,
        periodEndSeconds: periodStart,
      };
      const lines = [
        teamRenewalLine,
        { ...prior, proration: true, amount: -16_000 },
        { ...prior, proration: true, amount: 12_000 },
        {
          ...prior,
          priceId: "price_one_off_adjustment",
          proration: false,
          amount: 4_000,
          seatUsageAdjustment: true,
        },
      ];
      const renewal = (startingBalance: number, total: number) =>
        customerBalanceCoveredRenewal({
          invoice: {
            billing_reason: "subscription_cycle",
            status: "paid",
            paid_out_of_band: false,
            total,
            amount_paid: 0,
            amount_due: 0,
            amount_remaining: 0,
            starting_balance: startingBalance,
            ending_balance: startingBalance + total,
          },
          lines,
          subscription: teamSubscription,
          allowPriorPeriodProrationCredits: true,
        });

      expect(renewal(-20_000, 12_000)).toEqual({ kind: "covered" });
      // A total the lines do not explain still needs review.
      expect(renewal(-20_000, 11_000)).toEqual({
        kind: "not_applicable",
        reason: "proration_credit_mismatch",
      });
    });

    const teamPriceId = "price_team_monthly";
    const priorStart = periodStart - 20 * 24 * 60 * 60;
    const teamRenewalLine: SubscriptionInvoiceLineFacts = {
      subscriptionId: "sub_team",
      priceId: teamPriceId,
      proration: false,
      amount: 12_000,
      quantity: 3,
      periodStartSeconds: periodStart,
      periodEndSeconds: periodEnd,
    };
    const teamSubscription: CustomerBalanceRenewalInput["subscription"] = {
      id: "sub_team",
      status: "active",
      singleItem: true,
      monthly: true,
      priceId: teamPriceId,
      unitAmount: 4_000,
      quantity: 3,
      currentPeriodStartSeconds: periodStart,
      currentPeriodEndSeconds: periodEnd,
    };

    it("accepts a multi-seat Team renewal settled from existing customer credit balance", () => {
      expect(
        customerBalanceCoveredRenewal({
          invoice: {
            billing_reason: "subscription_cycle",
            status: "paid",
            paid_out_of_band: false,
            total: 12_000,
            amount_paid: 0,
            amount_due: 0,
            amount_remaining: 0,
            starting_balance: -15_000,
            ending_balance: -3_000,
          },
          lines: [teamRenewalLine],
          subscription: teamSubscription,
          allowPriorPeriodProrationCredits: true,
        }),
      ).toEqual({ kind: "covered" });
    });

    it("accepts a Team renewal offset by prior-period seat-reduction proration credits", () => {
      // Surplus proration credit rolls onto customer ending_balance (total < 0)
      expect(
        customerBalanceCoveredRenewal({
          invoice: {
            billing_reason: "subscription_cycle",
            status: "paid",
            paid_out_of_band: false,
            total: -6_000,
            amount_paid: 0,
            amount_due: 0,
            amount_remaining: 0,
            starting_balance: 0,
            ending_balance: -6_000,
          },
          lines: [
            teamRenewalLine,
            {
              subscriptionId: "sub_team",
              priceId: teamPriceId,
              proration: true,
              amount: -24_000,
              periodStartSeconds: priorStart,
              periodEndSeconds: periodStart,
            },
            {
              subscriptionId: "sub_team",
              priceId: teamPriceId,
              proration: true,
              amount: 6_000,
              periodStartSeconds: priorStart,
              periodEndSeconds: periodStart,
            },
          ],
          subscription: teamSubscription,
          allowPriorPeriodProrationCredits: true,
        }),
      ).toEqual({ kind: "covered" });

      // Used allowance withheld from that credit is a separate one-off line
      expect(
        customerBalanceCoveredRenewal({
          invoice: {
            billing_reason: "subscription_cycle",
            status: "paid",
            paid_out_of_band: false,
            total: -1_000,
            amount_paid: 0,
            amount_due: 0,
            amount_remaining: 0,
            starting_balance: 0,
            ending_balance: -1_000,
          },
          lines: [
            teamRenewalLine,
            {
              subscriptionId: "sub_team",
              priceId: teamPriceId,
              proration: true,
              amount: -24_000,
              periodStartSeconds: priorStart,
              periodEndSeconds: periodStart,
            },
            {
              subscriptionId: "sub_team",
              priceId: teamPriceId,
              proration: true,
              amount: 6_000,
              periodStartSeconds: priorStart,
              periodEndSeconds: periodStart,
            },
            {
              subscriptionId: "sub_team",
              priceId: "price_one_off_adjustment",
              proration: false,
              amount: 5_000,
              periodStartSeconds: priorStart,
              periodEndSeconds: periodStart,
              seatUsageAdjustment: true,
            },
          ],
          subscription: teamSubscription,
          allowPriorPeriodProrationCredits: true,
        }),
      ).toEqual({ kind: "covered" });

      // Negative amount_due equal to negative total is also accepted
      expect(
        customerBalanceCoveredRenewal({
          invoice: {
            billing_reason: "subscription_cycle",
            status: "paid",
            paid_out_of_band: false,
            total: -6_000,
            amount_paid: 0,
            amount_due: -6_000,
            amount_remaining: 0,
            starting_balance: 0,
            ending_balance: -6_000,
          },
          lines: [
            teamRenewalLine,
            {
              subscriptionId: "sub_team",
              priceId: teamPriceId,
              proration: true,
              amount: -18_000,
              periodStartSeconds: priorStart,
              periodEndSeconds: periodStart,
            },
          ],
          subscription: teamSubscription,
          allowPriorPeriodProrationCredits: true,
        }),
      ).toEqual({ kind: "covered" });

      // Exact proration offset (total === 0)
      expect(
        customerBalanceCoveredRenewal({
          invoice: {
            billing_reason: "subscription_cycle",
            status: "paid",
            paid_out_of_band: false,
            total: 0,
            amount_paid: 0,
            amount_due: 0,
            amount_remaining: 0,
            starting_balance: 0,
            ending_balance: 0,
          },
          lines: [
            teamRenewalLine,
            {
              subscriptionId: "sub_team",
              priceId: teamPriceId,
              proration: true,
              amount: -12_000,
              periodStartSeconds: priorStart,
              periodEndSeconds: periodStart,
            },
          ],
          subscription: teamSubscription,
          allowPriorPeriodProrationCredits: true,
        }),
      ).toEqual({ kind: "covered" });

      // Proration reduces total to +4_000 and existing customer credit covers the rest
      expect(
        customerBalanceCoveredRenewal({
          invoice: {
            billing_reason: "subscription_cycle",
            status: "paid",
            paid_out_of_band: false,
            total: 4_000,
            amount_paid: 0,
            amount_due: 0,
            amount_remaining: 0,
            starting_balance: -5_000,
            ending_balance: -1_000,
          },
          lines: [
            teamRenewalLine,
            {
              subscriptionId: "sub_team",
              priceId: teamPriceId,
              proration: true,
              amount: -8_000,
              periodStartSeconds: priorStart,
              periodEndSeconds: periodStart,
            },
          ],
          subscription: teamSubscription,
          allowPriorPeriodProrationCredits: true,
        }),
      ).toEqual({ kind: "covered" });
    });

    it.each([
      {
        name: "a 100%-off coupon with no proration lines",
        input: {
          invoice: {
            billing_reason: "subscription_cycle",
            status: "paid",
            paid_out_of_band: false,
            total: 0,
            amount_paid: 0,
            amount_due: 0,
            amount_remaining: 0,
            starting_balance: 0,
            ending_balance: 0,
          },
          lines: [teamRenewalLine],
          subscription: teamSubscription,
          allowPriorPeriodProrationCredits: true,
        },
        reason: "non_positive_total",
      },
      {
        name: "a coupon combined with a partial proration credit",
        input: {
          invoice: {
            billing_reason: "subscription_cycle",
            status: "paid",
            paid_out_of_band: false,
            total: 0,
            amount_paid: 0,
            amount_due: 0,
            amount_remaining: 0,
            starting_balance: 0,
            ending_balance: 0,
          },
          lines: [
            teamRenewalLine,
            {
              subscriptionId: "sub_team",
              priceId: teamPriceId,
              proration: true,
              amount: -6_000,
              periodStartSeconds: priorStart,
              periodEndSeconds: periodStart,
            },
          ],
          subscription: teamSubscription,
          allowPriorPeriodProrationCredits: true,
        },
        reason: "proration_credit_mismatch",
      },
      {
        name: "a proration line overlapping the new period",
        input: {
          invoice: {
            billing_reason: "subscription_cycle",
            status: "paid",
            paid_out_of_band: false,
            total: 0,
            amount_paid: 0,
            amount_due: 0,
            amount_remaining: 0,
            starting_balance: 0,
            ending_balance: 0,
          },
          lines: [
            teamRenewalLine,
            {
              subscriptionId: "sub_team",
              priceId: teamPriceId,
              proration: true,
              amount: -12_000,
              periodStartSeconds: periodStart,
              periodEndSeconds: periodEnd,
            },
          ],
          subscription: teamSubscription,
          allowPriorPeriodProrationCredits: true,
        },
        reason: "unexpected_proration_line",
      },
      {
        name: "a proration line from a different subscription",
        input: {
          invoice: {
            billing_reason: "subscription_cycle",
            status: "paid",
            paid_out_of_band: false,
            total: 0,
            amount_paid: 0,
            amount_due: 0,
            amount_remaining: 0,
            starting_balance: 0,
            ending_balance: 0,
          },
          lines: [
            teamRenewalLine,
            {
              subscriptionId: "sub_other",
              priceId: teamPriceId,
              proration: true,
              amount: -12_000,
              periodStartSeconds: priorStart,
              periodEndSeconds: periodStart,
            },
          ],
          subscription: teamSubscription,
          allowPriorPeriodProrationCredits: true,
        },
        reason: "unexpected_proration_line",
      },
      {
        name: "only proration lines without a full renewal line",
        input: {
          invoice: {
            billing_reason: "subscription_cycle",
            status: "paid",
            paid_out_of_band: false,
            total: -12_000,
            amount_paid: 0,
            amount_due: 0,
            amount_remaining: 0,
            starting_balance: 0,
            ending_balance: -12_000,
          },
          lines: [
            {
              subscriptionId: "sub_team",
              priceId: teamPriceId,
              proration: true,
              amount: -12_000,
              periodStartSeconds: priorStart,
              periodEndSeconds: periodStart,
            },
          ],
          subscription: teamSubscription,
          allowPriorPeriodProrationCredits: true,
        },
        reason: "unexpected_invoice_lines",
      },
    ])("rejects $name", ({ input, reason }) => {
      expect(customerBalanceCoveredRenewal(input)).toEqual({
        kind: "not_applicable",
        reason,
      });
    });
  });
});
