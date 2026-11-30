# Recover an unconfirmed pause restart

Each restart records its Stripe idempotency key before sending the request.
Within 23 hours, cron can replay a saved-card charge using the original key,
card, price and quantity. A manual restart can reopen its hosted invoice.
Regular checkout waits while a restart could still create a subscription.

The worker settles a request itself when a Stripe object proves its outcome:
a subscription created by it, an expired one, or a canceled saved-card one,
which fails the pause without another automatic charge. Only requests with no
such object reach an operator.

## When a release is safe

A key may be dispatched until its replay horizon, `resumeReplayUntil`
(23 hours after it was recorded). After the horizon no worker sends it again.
The pause cron and `/api/billing/resume` each have a two-minute execution
limit. Wait for the 15-minute drain margin after the horizon. Verify that all
invocations able to send that key have finished in the affected deployment,
including any running an earlier revision.

`releaseVerifiedResumeRequest` enforces the timing by Convex server time. It
accepts only the exact authorized claim, taken after the horizon plus the
drain margin and less than 15 minutes old, whose pending key is the one
verified. While that claim is valid, neither cron nor a manual click can
dispatch for the pause.

## Verify the request

Use the Stripe account, API mode and Convex deployment for the affected
environment. Work in this order, so the evidence postdates every send:

1. With the application's `createServiceConvexClient` for that deployment,
   holding its matching `serviceKey` only in memory, call
   `subscriptionPauses.claimResume` with the pause ID, the current time in
   milliseconds, `manual: true` and `maxAttempts` set to
   `PAUSE_RESUME_MAX_ATTEMPTS`. Stop on a null result.
2. Call `authorizeResumeSideEffect` with the returned `resumeClaimedAt`,
   `resumeAttemptCount`, pause ID and current `authorizedAt`. Stop unless it
   returns true.
3. Check the claimed pause ID, `stripeCustomerId` and `resumeCreateKey`
   against the case.
4. Now read Stripe. In Workbench, find every request sent with that exact
   idempotency key and confirm each one has finished. Compare
   the customer's subscriptions, invoices and payments with the pause ID, the
   request key in subscription metadata and the original price.

Only provider-confirmed facts justify a release: every request under the key
ended without creating a subscription or collecting payment (for example a
recorded card decline or validation error), or Stripe confirms it never
received the request. An empty subscription list, a missing request log entry,
a timeout or a cached HTTP 500 is not evidence. If Stripe created a
subscription, do not release; the worker or the paid-invoice webhook settles
it. Record the evidence privately.

## Release the verified key

Within the same claim, call `releaseVerifiedResumeRequest` with the pause ID,
`resumeClaimedAt`, `resumeAttemptCount` and `createKey` set to the verified
key. It returns `applied: true` with the resulting status, or `applied: false`
with a reason and no change:

- `claim_not_held` or `claim_stale`: the claim ended or expired. Start again
  from step 1 with a fresh claim and fresh Stripe evidence.
- `replay_window_open`: the claim predates the horizon plus drain margin. Let
  it expire, then start again once the cutoff has passed.
- `key_mismatch`: another request is pending. It needs its own evidence.

A release keeps the counted saved-card charges. When it releases the final
automatic charge, or the pause had already failed, the pause becomes
`resume_failed` and only the customer can restart it. Otherwise it returns to
its previous status and automatic resume continues on schedule.

Read back the same pause with `getLatestPauseForUser`. Verify the returned
status and that `resumeReplayUntil` cleared. Check `getResumePurchaseState`
for the same customer. A newer pending request needs its own evidence.
