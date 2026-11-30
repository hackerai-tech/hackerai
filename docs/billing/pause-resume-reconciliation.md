# Recover an unconfirmed pause restart

Each restart records its Stripe idempotency key before sending the request.
Within 23 hours, cron can replay a saved-card charge using the original key,
card, price and quantity. A manual restart can reopen its hosted invoice.
Regular checkout waits while a restart could still create a subscription.

## Verify an unresolved request

Use the Stripe account, API mode and Convex deployment for the affected
environment. In Stripe Workbench, check the request log for the exact key.
Compare the customer's subscriptions, invoices and payments with the pause ID
and original price. An empty subscription list, a timeout or a cached HTTP 500
leaves the outcome uncertain. Keep the request on hold while Stripe investigates.

If Stripe created the subscription, reconcile it through the existing worker
or paid-invoice webhook. Release a key only after verifying that Stripe rejected
the request without creating a subscription or collecting payment, or after
Stripe confirms it never received the request. Record the evidence privately.

## Release a verified key

Use the application's `createServiceConvexClient` for the verified deployment.
Supply its matching `serviceKey` in memory so the client signs each RPC.
Call the following functions in `subscriptionPauses` in order.

1. Call `claimResume` with the pause ID, current time in milliseconds,
   `manual: true` and the configured maximum attempt count. A null result
   means the claim is unavailable.
2. Check the claimed customer, pause and `resumeCreateKey` against the Stripe
   evidence. For the matching claim, call `authorizeResumeSideEffect` with the
   returned `resumeClaimedAt`, `resumeAttemptCount`, pause ID and current
   `authorizedAt`. Continue only on a true result.
3. Call `markResumeFailed` with the pause ID and
   `unchargedClaim: { claimedAt: resumeClaimedAt, attemptCount: resumeAttemptCount, resolvedCreateKey: verifiedKey }`.
   This restores the previous pause status and keeps the saved-card attempt count.
4. Read `getLatestPauseForUser` and confirm the same pause has cleared
   `resumeReplayUntil`. Check `getResumePurchaseState` for the customer.
   A newly pending request stays protected and requires its own evidence.
