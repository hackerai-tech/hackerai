"use node";

import { runWalletSettlement, linkWalletReload } from "./lib/settlementAction";

import { action } from "./lib/serviceFunctions";
import { api, internal } from "./_generated/api";
import { v } from "convex/values";
import Stripe from "stripe";
import { WorkOS } from "@workos-inc/node";
import { convexLogger } from "./lib/logger";
import { extraUsageDollarsToPoints } from "./lib/extraUsagePricing";
import { BILLING_ERRORS } from "../lib/billing/billing-errors";
import {
  createAutoReloadInvoice,
  extractInvoicePaymentIntentId,
  getDefaultPaymentMethodId,
  isMissingStripeResource,
  retireAutoReloadInvoice,
} from "../lib/billing/stripe-auto-reload";
import { getSuspensionMessage } from "../lib/suspensionMessage";

// =============================================================================
// SDK Initialization (lazy, cached)
// =============================================================================

let stripeInstance: Stripe | null = null;
let workosInstance: WorkOS | null = null;

function getStripe(): Stripe {
  if (!stripeInstance) {
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) throw new Error("STRIPE_SECRET_KEY not configured");
    stripeInstance = new Stripe(key);
  }
  return stripeInstance;
}

function getWorkOS(): WorkOS {
  if (!workosInstance) {
    const key = process.env.WORKOS_API_KEY;
    if (!key) throw new Error("WORKOS_API_KEY not configured");
    workosInstance = new WorkOS(key, {
      clientId: process.env.WORKOS_CLIENT_ID,
    });
  }
  return workosInstance;
}

// =============================================================================
// Helpers (org-scoped variants of the per-user helpers in extraUsageActions.ts)
// =============================================================================

async function getOrgStripeCustomerId(
  organizationId: string,
): Promise<string | null> {
  const workos = getWorkOS();
  const organization =
    await workos.organizations.getOrganization(organizationId);
  return organization.stripeCustomerId || null;
}

// =============================================================================
// Actions
// =============================================================================

/**
 * Create a Stripe Checkout session for buying team extra usage credits.
 * Charges the org's existing Stripe customer (the one used for the team
 * subscription). Admin-only check happens in the API route caller.
 */
export const createTeamPurchaseSession = action({
  args: {
    serviceKey: v.string(),
    organizationId: v.string(),
    userId: v.string(),
    amountDollars: v.number(),
    baseUrl: v.string(),
    checkoutAttemptId: v.optional(v.string()),
  },
  returns: v.object({
    url: v.union(v.string(), v.null()),
    error: v.optional(v.string()),
    checkoutSessionId: v.optional(v.string()),
  }),
  handler: async (_ctx, args) => {
    if (args.serviceKey !== process.env.CONVEX_SERVICE_ROLE_KEY) {
      return { url: null, error: "Invalid service key" };
    }

    const activeSuspension = await _ctx.runQuery(
      api.userSuspensions.getActiveByUser,
      {
        serviceKey: args.serviceKey,
        userId: args.userId,
      },
    );
    if (activeSuspension?.status === "active") {
      return { url: null, error: BILLING_ERRORS.accountSuspended };
    }

    if (!Number.isInteger(args.amountDollars)) {
      return { url: null, error: "Amount must be a whole dollar value" };
    }
    if (args.amountDollars < 15) {
      return { url: null, error: "Minimum amount is $15" };
    }
    if (args.amountDollars > 999_999) {
      return { url: null, error: "Maximum amount is $999,999" };
    }
    if (!args.baseUrl || !args.baseUrl.startsWith("http")) {
      return { url: null, error: "Invalid base URL" };
    }

    try {
      const stripeCustomerId = await getOrgStripeCustomerId(
        args.organizationId,
      );
      if (!stripeCustomerId) {
        return {
          url: null,
          error: "No Stripe customer found for organization.",
        };
      }

      const stripe = getStripe();
      // The fraud webhook blocks the org's customer but suspends only the
      // members active at that moment, so a later member is not suspended.
      const customer = await stripe.customers.retrieve(stripeCustomerId);
      if (!customer.deleted && customer.metadata?.blocked === "true") {
        return {
          url: null,
          error: getSuspensionMessage(customer.metadata.blocked_reason),
        };
      }

      const amountCents = args.amountDollars * 100;

      const session = await stripe.checkout.sessions.create({
        customer: stripeCustomerId,
        mode: "payment",
        line_items: [
          {
            price_data: {
              currency: "usd",
              product_data: {
                name: "HackerAI Team Extra Usage Credits",
                description: `$${args.amountDollars} in team extra usage credits`,
              },
              unit_amount: amountCents,
            },
            quantity: 1,
          },
        ],
        invoice_creation: { enabled: true },
        saved_payment_method_options: {
          allow_redisplay_filters: ["always", "limited"],
          payment_method_save: "enabled",
        },
        metadata: {
          type: "team_extra_usage_purchase",
          organizationId: args.organizationId,
          amountDollars: String(args.amountDollars),
          ...(args.checkoutAttemptId && {
            checkoutAttemptId: args.checkoutAttemptId,
          }),
        },
        success_url: `${args.baseUrl}/api/team/extra-usage/confirm?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: args.baseUrl,
      });

      convexLogger.info("team_purchase_session_created", {
        organization_id: args.organizationId,
        amount_dollars: args.amountDollars,
        session_id: session.id,
      });

      return { url: session.url, checkoutSessionId: session.id };
    } catch (error) {
      convexLogger.error("team_purchase_session_failed", {
        organization_id: args.organizationId,
        amount_dollars: args.amountDollars,
        error: error instanceof Error ? error.message : "Unknown error",
      });
      const message =
        error instanceof Stripe.errors.StripeError
          ? error.message
          : error instanceof Error
            ? error.message
            : "An error occurred";
      return { url: null, error: message };
    }
  },
});

/**
 * Deduct from team balance with auto-reload support.
 * Called from the backend rate limit logic.
 *
 * Flow:
 * 1. Look up team-pool config + per-member state (via Convex query).
 * 2. If auto-reload threshold hit, charge org's Stripe customer.
 * 3. Run deductTeamPoints mutation (enforces caps and updates per-member tally).
 */
export const deductWithAutoReloadForTeam = action({
  args: {
    serviceKey: v.string(),
    organizationId: v.string(),
    userId: v.string(),
    amountPoints: v.number(),
    usageSettlementId: v.optional(v.string()),
    settlementOperationId: v.optional(v.string()),
  },
  returns: v.object({
    success: v.boolean(),
    newBalanceDollars: v.number(),
    insufficientFunds: v.boolean(),
    monthlyCapExceeded: v.boolean(),
    memberCapExceeded: v.boolean(),
    memberDisabled: v.boolean(),
    poolDisabled: v.boolean(),
    autoReloadTriggered: v.boolean(),
    autoReloadResult: v.optional(
      v.object({
        success: v.boolean(),
        chargedAmountDollars: v.optional(v.number()),
        reason: v.optional(v.string()),
      }),
    ),
  }),
  handler: async (ctx, args) =>
    runWalletSettlement(ctx, args, async () => {
      let debitSequence = 0;
      if (args.serviceKey !== process.env.CONVEX_SERVICE_ROLE_KEY) {
        throw new Error("Invalid service key");
      }

      const activeSuspension = await ctx.runQuery(
        api.userSuspensions.getActiveByUser,
        {
          serviceKey: args.serviceKey,
          userId: args.userId,
        },
      );
      if (activeSuspension?.status === "active") {
        return {
          success: false,
          newBalanceDollars: 0,
          insufficientFunds: true,
          monthlyCapExceeded: false,
          memberCapExceeded: false,
          memberDisabled: false,
          poolDisabled: true,
          autoReloadTriggered: false,
          autoReloadResult: {
            success: false,
            reason: "account_suspended",
          },
        };
      }

      if (args.amountPoints <= 0) {
        return {
          success: true,
          newBalanceDollars: 0,
          insufficientFunds: false,
          monthlyCapExceeded: false,
          memberCapExceeded: false,
          memberDisabled: false,
          poolDisabled: false,
          autoReloadTriggered: false,
        };
      }

      const state: {
        enabled: boolean;
        balanceDollars: number;
        balancePoints: number;
        autoReloadEnabled: boolean;
        autoReloadThresholdDollars?: number;
        autoReloadThresholdPoints?: number;
        autoReloadAmountDollars?: number;
        autoReloadOperationPending: boolean;
        memberDisabled: boolean;
      } = await ctx.runQuery(
        api.teamExtraUsage.getTeamExtraUsageStateForBackend,
        {
          serviceKey: args.serviceKey,
          organizationId: args.organizationId,
          userId: args.userId,
        },
      );

      const deductWithoutReload: {
        success: boolean;
        newBalancePoints: number;
        newBalanceDollars: number;
        insufficientFunds: boolean;
        monthlyCapExceeded: boolean;
        memberCapExceeded: boolean;
        memberDisabled: boolean;
        poolDisabled: boolean;
      } = await ctx.runMutation(api.teamExtraUsage.deductTeamPoints, {
        serviceKey: args.serviceKey,
        organizationId: args.organizationId,
        userId: args.userId,
        amountPoints: args.amountPoints,
        usageSettlementId: args.usageSettlementId,
        ...(args.settlementOperationId && {
          settlementOperationId: args.settlementOperationId,
          settlementDebitSequence: debitSequence++,
        }),
      });

      let deductResult = deductWithoutReload;

      // If deduction was blocked for reasons unrelated to available balance,
      // do not attempt to auto-reload.
      const blockedForNonBalanceReason =
        !deductResult.success &&
        (!deductResult.insufficientFunds ||
          deductResult.monthlyCapExceeded ||
          deductResult.memberCapExceeded ||
          deductResult.memberDisabled ||
          deductResult.poolDisabled);

      if (blockedForNonBalanceReason && !state.autoReloadOperationPending) {
        return {
          success: deductResult.success,
          newBalanceDollars: deductResult.newBalanceDollars,
          insufficientFunds: deductResult.insufficientFunds,
          monthlyCapExceeded: deductResult.monthlyCapExceeded,
          memberCapExceeded: deductResult.memberCapExceeded,
          memberDisabled: deductResult.memberDisabled,
          poolDisabled: deductResult.poolDisabled,
          autoReloadTriggered: false,
        };
      }

      const requestNeedsReload =
        !deductResult.success &&
        deductResult.insufficientFunds &&
        !deductResult.monthlyCapExceeded &&
        !deductResult.memberCapExceeded &&
        !deductResult.memberDisabled &&
        !deductResult.poolDisabled;
      const thresholdReached =
        deductResult.success &&
        deductResult.newBalancePoints <= (state.autoReloadThresholdPoints ?? 0);
      let autoReloadTriggered = false;
      let autoReloadResult:
        | { success: boolean; chargedAmountDollars?: number; reason?: string }
        | undefined;

      if (
        state.autoReloadOperationPending ||
        (state.enabled &&
          !state.memberDisabled &&
          state.autoReloadEnabled &&
          (requestNeedsReload || thresholdReached))
      ) {
        for (let reloadAttempt = 0; reloadAttempt < 2; reloadAttempt++) {
          let retryAutoReload = false;
          const candidateOperationId = crypto.randomUUID();
          const candidateExecutorId = crypto.randomUUID();
          let claim = await ctx.runMutation(
            internal.teamExtraUsage.claimTeamAutoReloadOperation,
            {
              organizationId: args.organizationId,
              candidateOperationId,
              candidateExecutorId,
              requestedAmountPoints: requestNeedsReload ? args.amountPoints : 0,
            },
          );

          if (
            claim.status === "operation" &&
            !claim.claimed &&
            requestNeedsReload
          ) {
            for (const delayMs of [250, 500, 1_000, 2_000]) {
              await new Promise((resolve) => setTimeout(resolve, delayMs));
              claim = await ctx.runMutation(
                internal.teamExtraUsage.claimTeamAutoReloadOperation,
                {
                  organizationId: args.organizationId,
                  candidateOperationId,
                  candidateExecutorId,
                  requestedAmountPoints: args.amountPoints,
                },
              );
              if (claim.status !== "operation" || claim.claimed) break;
            }
          }

          if (claim.status === "not_needed" && requestNeedsReload) {
            deductResult = await ctx.runMutation(
              api.teamExtraUsage.deductTeamPoints,
              {
                serviceKey: args.serviceKey,
                organizationId: args.organizationId,
                userId: args.userId,
                amountPoints: args.amountPoints,
                usageSettlementId: args.usageSettlementId,
                ...(args.settlementOperationId && {
                  settlementOperationId: args.settlementOperationId,
                  settlementDebitSequence: debitSequence++,
                }),
              },
            );
          } else if (claim.status === "cooldown") {
            autoReloadTriggered = true;
            autoReloadResult = {
              success: false,
              reason: claim.reason ?? "payment_failed",
            };
          } else if (claim.status === "blocked") {
            if (
              claim.reason === "monthly_cap_exceeded" &&
              !deductResult.success
            ) {
              deductResult = {
                ...deductResult,
                insufficientFunds: true,
                monthlyCapExceeded: true,
              };
            }
          } else if (claim.status === "operation" && !claim.claimed) {
            if (requestNeedsReload) {
              autoReloadTriggered = true;
            }
          } else if (
            claim.status === "operation" &&
            claim.claimed &&
            claim.operationId &&
            claim.executorId &&
            claim.amountDollars !== undefined
          ) {
            autoReloadTriggered = true;
            const operationId = claim.operationId;
            const executorId = claim.executorId;
            const amountDollars = claim.amountDollars;
            const completeOperation = (
              outcome:
                | "success"
                | "released"
                | "executor_released"
                | "definitive_failure",
              failureReason?: string,
            ) =>
              ctx.runMutation(
                internal.teamExtraUsage.completeTeamAutoReloadOperation,
                {
                  organizationId: args.organizationId,
                  operationId,
                  executorId,
                  outcome,
                  failureReason,
                },
              );
            try {
              await linkWalletReload(ctx, args, operationId);
            } catch (error) {
              await completeOperation("executor_released");
              throw error;
            }

            const releasePreCharge = () =>
              completeOperation(
                operationId === candidateOperationId && !claim.stripeInvoiceId
                  ? "released"
                  : "executor_released",
              );
            const creditOperation = async ({
              invoiceId,
              paymentIntentId,
              stripeCustomerId,
            }: {
              invoiceId: string;
              paymentIntentId?: string;
              stripeCustomerId?: string;
            }) => {
              const creditResult = await ctx.runMutation(
                api.teamExtraUsage.addTeamCredits,
                {
                  serviceKey: args.serviceKey,
                  organizationId: args.organizationId,
                  amountDollars,
                  idempotencyKey: `team_auto_reload:${operationId}`,
                  revenueSource: "team_extra_usage_auto_reload",
                  stripeCustomerId,
                  stripePaymentIntentId: paymentIntentId,
                  stripeInvoiceId: invoiceId,
                },
              );
              const completed = await completeOperation("success");
              autoReloadResult = {
                success: true,
                chargedAmountDollars: amountDollars,
              };
              if (deductResult.success && !creditResult.alreadyProcessed) {
                deductResult = {
                  ...deductResult,
                  newBalancePoints: extraUsageDollarsToPoints(
                    creditResult.newBalance,
                  ),
                  newBalanceDollars: creditResult.newBalance,
                };
              }
              if (completed) {
                try {
                  await ctx.runMutation(
                    internal.teamExtraUsage.recordTeamAutoReloadOutcome,
                    { organizationId: args.organizationId, success: true },
                  );
                } catch {
                  // The charge, credit, and operation completion already succeeded.
                  // Health telemetry is best-effort and must not change that result.
                }
              }
            };

            let shouldPreparePayment = true;
            if (claim.stripeInvoiceId) {
              try {
                const existingInvoice = await getStripe().invoices.retrieve(
                  claim.stripeInvoiceId,
                );
                if (existingInvoice.status === "paid") {
                  await creditOperation({
                    invoiceId: existingInvoice.id,
                    paymentIntentId:
                      extractInvoicePaymentIntentId(existingInvoice),
                  });
                  shouldPreparePayment = false;
                } else if (
                  (!requestNeedsReload && !thresholdReached) ||
                  claim.paymentAllowed === false ||
                  existingInvoice.status === "void" ||
                  existingInvoice.status === "uncollectible"
                ) {
                  const reason =
                    claim.paymentBlockedReason ??
                    (existingInvoice.status === "void" ||
                    existingInvoice.status === "uncollectible"
                      ? "invoice_not_payable"
                      : "reload_not_needed");
                  autoReloadResult = {
                    success: false,
                    reason,
                  };
                  const retirement = await retireAutoReloadInvoice(
                    getStripe(),
                    existingInvoice,
                    operationId,
                  );
                  if (retirement.status === "paid") {
                    await creditOperation({
                      invoiceId: retirement.invoice.id,
                      paymentIntentId: extractInvoicePaymentIntentId(
                        retirement.invoice,
                      ),
                    });
                  } else if (retirement.status === "released") {
                    const released = await completeOperation("released");
                    retryAutoReload =
                      requestNeedsReload && released && reloadAttempt === 0;
                  } else {
                    await completeOperation("executor_released");
                  }
                  shouldPreparePayment = false;
                }
              } catch (error) {
                const invoiceMissing = isMissingStripeResource(error);
                autoReloadResult = {
                  success: false,
                  reason: invoiceMissing
                    ? "invoice_missing"
                    : "payment_state_unknown",
                };
                if (invoiceMissing) {
                  const released = await completeOperation("released");
                  retryAutoReload =
                    requestNeedsReload && released && reloadAttempt === 0;
                } else {
                  await completeOperation("executor_released");
                }
                shouldPreparePayment = false;
              }
            } else if (
              (!requestNeedsReload && !thresholdReached) ||
              claim.paymentAllowed === false
            ) {
              autoReloadResult = {
                success: false,
                reason: claim.paymentBlockedReason ?? "reload_not_needed",
              };
              const released = await completeOperation("released");
              retryAutoReload =
                requestNeedsReload && released && reloadAttempt === 0;
              shouldPreparePayment = false;
            }

            if (shouldPreparePayment) {
              let paymentStarted = false;
              try {
                const stripeCustomerId = await getOrgStripeCustomerId(
                  args.organizationId,
                );
                if (!stripeCustomerId) {
                  autoReloadResult = {
                    success: false,
                    reason: "no_stripe_customer",
                  };
                  await releasePreCharge();
                } else {
                  const customerObj =
                    await getStripe().customers.retrieve(stripeCustomerId);
                  const isBlocked =
                    !customerObj.deleted &&
                    (customerObj as Stripe.Customer).metadata?.blocked ===
                      "true";
                  const paymentMethodId = isBlocked
                    ? null
                    : await getDefaultPaymentMethodId(
                        getStripe(),
                        stripeCustomerId,
                      );
                  if (isBlocked || !paymentMethodId) {
                    autoReloadResult = {
                      success: false,
                      reason: isBlocked
                        ? "customer_blocked"
                        : "no_default_payment_method",
                    };
                    await releasePreCharge();
                  } else {
                    paymentStarted = true;
                    const amountCents = Math.round(amountDollars * 100);
                    const paymentResult = await createAutoReloadInvoice(
                      getStripe(),
                      {
                        customerId: stripeCustomerId,
                        paymentMethodId,
                        amountCents,
                        operationId,
                        existingInvoiceId: claim.stripeInvoiceId,
                        metadata: {
                          type: "team_extra_usage_auto_reload",
                          organizationId: args.organizationId,
                          amountDollars: String(amountCents / 100),
                          operationId,
                        },
                        description: `HackerAI Team Extra Usage Auto-Reload ($${amountCents / 100})`,
                        recordInvoice: async (stripeInvoiceId) => {
                          const recorded = await ctx.runMutation(
                            internal.teamExtraUsage.recordTeamAutoReloadInvoice,
                            {
                              organizationId: args.organizationId,
                              operationId,
                              executorId,
                              stripeInvoiceId,
                            },
                          );
                          if (!recorded) {
                            throw new Error(
                              "Auto-reload operation executor changed",
                            );
                          }
                        },
                      },
                    );
                    if (paymentResult.success && paymentResult.invoiceId) {
                      await creditOperation({
                        invoiceId: paymentResult.invoiceId,
                        paymentIntentId: paymentResult.paymentIntentId,
                        stripeCustomerId,
                      });
                    } else {
                      const reason =
                        paymentResult.error ||
                        (paymentResult.success
                          ? "missing_invoice"
                          : "payment_failed");
                      autoReloadResult = { success: false, reason };
                      if (paymentResult.failureKind === "definitive") {
                        const completed = await completeOperation(
                          "definitive_failure",
                          reason,
                        );
                        if (completed) {
                          try {
                            await ctx.runMutation(
                              internal.teamExtraUsage
                                .recordTeamAutoReloadOutcome,
                              {
                                organizationId: args.organizationId,
                                success: false,
                                failureReason: reason,
                              },
                            );
                          } catch {
                            // Best-effort health telemetry after a completed op.
                          }
                        }
                      } else if (paymentResult.failureKind === "released") {
                        await releasePreCharge();
                      } else {
                        await completeOperation("executor_released");
                      }
                    }
                  }
                }
              } catch {
                autoReloadResult = {
                  success: false,
                  reason: paymentStarted
                    ? "payment_state_unknown"
                    : "stripe_lookup_failed",
                };
                if (paymentStarted) {
                  await completeOperation("executor_released");
                } else {
                  await releasePreCharge();
                }
              }
            }

            if (requestNeedsReload && autoReloadResult?.success) {
              deductResult = await ctx.runMutation(
                api.teamExtraUsage.deductTeamPoints,
                {
                  serviceKey: args.serviceKey,
                  organizationId: args.organizationId,
                  userId: args.userId,
                  amountPoints: args.amountPoints,
                  usageSettlementId: args.usageSettlementId,
                  ...(args.settlementOperationId && {
                    settlementOperationId: args.settlementOperationId,
                    settlementDebitSequence: debitSequence++,
                  }),
                },
              );
              retryAutoReload =
                reloadAttempt === 0 &&
                !deductResult.success &&
                deductResult.insufficientFunds &&
                !deductResult.monthlyCapExceeded &&
                !deductResult.memberCapExceeded &&
                !deductResult.memberDisabled &&
                !deductResult.poolDisabled;
            }
          }
          if (retryAutoReload) {
            autoReloadResult = undefined;
            continue;
          }
          break;
        }
      }

      convexLogger.info("team_deduct_with_auto_reload", {
        organization_id: args.organizationId,
        user_id: args.userId,
        settlement_operation_id: args.settlementOperationId,
        amount_points: args.amountPoints,
        usage_settlement_id: args.usageSettlementId,
        success: deductResult.success,
        new_balance_dollars: deductResult.newBalanceDollars,
        insufficient_funds: deductResult.insufficientFunds,
        monthly_cap_exceeded: deductResult.monthlyCapExceeded,
        member_cap_exceeded: deductResult.memberCapExceeded,
        member_disabled: deductResult.memberDisabled,
        pool_disabled: deductResult.poolDisabled,
        auto_reload_triggered: autoReloadTriggered,
        auto_reload_success: autoReloadResult?.success,
        auto_reload_charged_dollars: autoReloadResult?.chargedAmountDollars,
        auto_reload_failure_reason: autoReloadResult?.reason,
      });

      return {
        success: deductResult.success,
        newBalanceDollars: deductResult.newBalanceDollars,
        insufficientFunds: deductResult.insufficientFunds,
        monthlyCapExceeded: deductResult.monthlyCapExceeded,
        memberCapExceeded: deductResult.memberCapExceeded,
        memberDisabled: deductResult.memberDisabled,
        poolDisabled: deductResult.poolDisabled,
        autoReloadTriggered,
        autoReloadResult,
      };
    }),
});
