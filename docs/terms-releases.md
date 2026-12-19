# Terms releases

How to publish a Terms of Service version that every account must accept in
the app.

## Prepare the release PR

Change the approved Terms copy in `app/terms-of-service/page.tsx` and
`TERMS_RELEASE` in `lib/legal/terms-acceptance.ts` in the same PR. Both come
from the same approved legal decision.

- `version` is the effective date in `YYYY-MM-DD` form, read as a UTC day.
  The public Terms page date and the sitemap entry use it.
- `summary` holds the approved bullet points for the "We've updated our Terms"
  screen. Type checking rejects a later version with an empty summary, and a
  unit test rejects a date that does not exist.
- Use one version per date. Receipts are keyed by version, so two releases on
  the same date would share receipts. Choose the next day instead.
- A correction that keeps the effective date keeps the version and prompts
  nobody.

## Effective date and publication

Deploy the release to Production on its effective date (UTC), not earlier.
Accounts created before that day get the one-click update screen without the
authorized testing confirmation. Deploying early would let signups in the gap
skip that confirmation. Deploying late only delays the prompt.

Ship the Convex functions from the same commit. The schedule and queued
message claim paths read the release from the Convex bundle, which keeps
previously deployed Trigger workers on the current policy.

## Effect on accounts

Any version after `2026-11-10` requires each authenticated account to hold a
receipt for that exact version.

- Ask and Agent requests are refused until the account accepts. The
  `terms-acceptance-gate` PostHog flag applies only to `2026-11-10`.
- Scheduled Agent occurrences are skipped and the schedule keeps its next run.
- Unattended queued sends stay in the queue for the browser to send after
  acceptance. Unread steers still join the queue first.
- Work already admitted, running Goal continuations, cancellation and billing
  are unaffected.
- After a refused request, an open tab reloads when the status check reports
  a different version. A failed status check keeps the loading shell and
  shows its Reload action.

## Preview acceptance

The fresh-account row needs an account created on or after the version day.
Run the matrix on the release PR's Preview on the effective date, or on a
throwaway Preview branch dated the test day that is never merged. Use the
designated Preview backend and worker.

| Account or condition                                              | Expected result                                                                      |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| Created before the version day with a `2026-11-10` receipt        | One-click update screen with the summary. Agreeing opens chat.                       |
| Created before `2026-12-09` with no receipt                       | One-click update screen                                                              |
| Created on or after the version day with no receipt               | "Before you start" with both confirmations                                           |
| Holds a receipt for the new version                               | Chat opens with no prompt, also after reload and on Desktop                          |
| Accepts, then reloads                                             | No second prompt                                                                     |
| `terms-acceptance-gate` off for the account                       | Gate still shown                                                                     |
| `/api/terms-acceptance` blocked in the browser                    | Loading shell, then the Reload notice. Chat stays closed.                            |
| Tab opened before deploy attempts an Ask or Agent request         | Refusal triggers a version check and reload before showing the prompt                |
| Ask or Agent request before accepting                             | Refused with `terms_acceptance_required`, then the gate opens                        |
| Scheduled Agent task due before accepting                         | Occurrence skipped, next run unchanged. The next occurrence after acceptance starts. |
| Full access run finishes with a queued message, before acceptance | Message stays queued and sends after acceptance                                      |

## Reverting

Revert a release only with an approved release decision, as with publishing
one. Revert the Terms copy and `TERMS_RELEASE` together. Receipts stay per
version, so an account that accepted the restored version earlier is not
asked again. Reverting to `2026-11-10` restores the signup cohort and the
PostHog kill switch.
