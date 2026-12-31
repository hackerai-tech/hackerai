---
name: hackerai-user-research
description: Run privacy-safe HackerAI customer research from an authorized PM question and a PostHog cohort. Use for requests to understand user types, recurring jobs, workflows, friction, value drivers, reasons to pay, or customer avatars from actual HackerAI messages, including top-spender research. Also use when a PM asks how to run, repeat, or interpret the `pm-user-research` Trigger task. Do not use for support investigations, decisions about one person's eligibility or risk, or exporting raw customer content.
---

# HackerAI User Research

Turn a research question and 1-20 internal user IDs into restricted per-user
profiles and an aggregated cohort report. The deployed task samples messages,
redacts sensitive data, and uses DeepSeek V4.1 Flash with low reasoning.

Read [references/privacy-policy.md](references/privacy-policy.md) and
[references/pm-runbook.md](references/pm-runbook.md) before running the task.

## Workflow

1. Extract the research question, cohort rule, exclusions, requested output, and
   privacy constraints from the authorized PM's request. Possession of the
   scoped PM gateway key establishes access to this workflow; do not ask for a
   separate per-run approval or inspect a Linear issue's state or comments for
   authorization. A Linear issue may be supplied only as optional tracking
   metadata.
2. Select the cohort entirely in PostHog. For spend-ranked research, use the
   available Stripe-synced revenue properties in PostHog without opening Stripe
   or requiring Stripe access. If PostHog cannot prove an exact accounting
   adjustment or payer mapping, use the best available PostHog cohort and state
   that limitation in the aggregate report instead of blocking the run. Never
   use Google Drive.
   Record the production PostHog project, cohort selection timestamp, a SHA-256
   fingerprint of the selection query, and any known selection limitations. Do
   not place the raw query in the gateway payload or report.
3. Select PostHog `distinct_id` as the internal Convex/WorkOS user ID.
   Prepare a protected cohort export as described in the runbook, and pass it to
   the runner with `--cohort <path>`. The builder applies explicit internal/test/
   fraud exclusions, deduplicates connected user/payer/organization identities,
   retains ranked order and per-user event anchors, and fingerprints the query.
   Supply explicit boolean classifications from the selection query; unknown
   classifications are excluded. Missing payer mapping is reported as incomplete
   deduplication unless strict mapping was requested. Keep comparison labels
   non-identifying; conflicting shared-payer groups are excluded. Comparisons
   require 2-4 groups with at least three independent users each.
4. Run the protected gateway runner with a JSON payload on stdin:
   `node .agents/skills/hackerai-user-research/scripts/run-research.mjs --payload - --handle <private-handle-path> --cohort <private-export-path>`.
   Keep the payload's question, label and sampling window; the cohort builder
   supplies membership and selection metadata. Explicit membership payloads remain
   supported without `--cohort`. File input remains available with `--payload <path>`;
   it must be an owner-only regular file and defaults to `<path>.run.json` for recovery.
   The runner discovers the machine key first, then the environment fallback when
   that file is absent. Run it before declaring access missing. It always uses the
   production gateway; do not substitute Trigger dashboard access.
5. Preserve the handle. It stores only a request fingerprint, stable retry key,
   timestamp and accepted run ID. Use `--resume <handle-path>` to wait for that
   existing run or `--status <handle-path>` to inspect it once. Once a run ID is
   known, these commands only use GET. Before submission the runner durably saves
   the exact compiled request in an owner-only `<handle-path>.request.json` sidecar.
   If the start response is lost, `--resume` retries that saved request with the
   same key within 23 hours; `--status` never resubmits. The sidecar is removed
   after the accepted run ID is durably saved. Preserve it with the handle while
   the outcome is unknown; expired unknown submissions are blocked. A deliberate
   new analysis requires a new handle after the existing submission is resolved.
   Remove temporary input payload/cohort files only after a run ID or matching
   request sidecar is durably saved. Otherwise preserve the original inputs,
   including for legacy unknown handles. Retain the handle and returned
   `analysisId` for audit lookup.
6. Present the returned internal Convex/WorkOS user IDs together
   with the aggregate answer, evidence coverage, supported user types, avatars,
   primary/secondary target, confidence, unknowns, and experiments. User IDs are
   ordinary cohort-selection output and must not be hidden or replaced with
   pseudonyms. Detailed profiles remain in restricted Convex records and are not
   returned through Trigger. List `excludedUsers` separately from the analyzed
   users, each with its reason: `model_content_filter` means the analysis
   model refused to read that user's conversations, `no_eligible_evidence`
   means no usable chats were in the window, and `profile_failed` means the
   profile task errored. Findings cover only the analyzed users. When
   `blockedProfiles` is nonzero, keep the report's content-filter unknown next
   to the findings, because refused users may differ from analyzed users.
7. Update an optional Linear issue only when asked. Copy aggregate findings,
   cohort IDs, coverage, confidence, unknowns, and experiments. Never copy raw
   evidence, customer message content, secrets, or restricted profile records.
8. When the PM asks to continue the research in Slack, return one self-contained,
   paste-ready request that begins with `@codex Use $hackerai-user-research.`
   Include the authorized research question, cohort rule, every internal user ID,
   and each user's event anchor for event-based research. Include known event
   labels, such as cancellation reasons, when they help interpret the cohort.
   State the requested evidence window, aggregate output, and privacy constraints.
   Do not refer to IDs or context "above," and do not expect Slack Codex to infer
   or reselect the cohort. Tell Slack Codex to run the bounded gateway workflow;
   a Slack handoff is not permission to browse customer messages manually.

## Gateway payload

Use the current task schema as the authority. A typical run is:

```json
{
  "question": "What kinds of users are our highest-spending customers, what recurring work do they use HackerAI for, and why do they pay?",
  "cohortLabel": "PostHog top-spender research cohort",
  "userIds": ["internal-user-id-1", "internal-user-id-2", "internal-user-id-3"],
  "cohortSource": "posthog",
  "posthogProjectId": 144137,
  "cohortSelectedAt": 1788000000000,
  "selectionQueryFingerprint": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
  "selectionLimitations": ["Historical revenue coverage is incomplete"],
  "maxChatsPerUser": 12
}
```

For churn or another event-based question, add:

```json
{
  "samplingMode": "pre_event",
  "evidenceWindowDays": 60,
  "evidenceAnchors": [
    { "userId": "internal-user-id-1", "anchorAt": 1787702400000 },
    { "userId": "internal-user-id-2", "anchorAt": 1787788800000 },
    { "userId": "internal-user-id-3", "anchorAt": 1787875200000 }
  ]
}
```

For a comparison, also add group membership selected in PostHog:

```json
{
  "userIds": [
    "internal-user-id-1",
    "internal-user-id-2",
    "internal-user-id-3",
    "internal-user-id-4",
    "internal-user-id-5",
    "internal-user-id-6"
  ],
  "comparisonGroups": [
    {
      "label": "Model rollout A",
      "userIds": [
        "internal-user-id-1",
        "internal-user-id-2",
        "internal-user-id-3"
      ]
    },
    {
      "label": "Model rollout B",
      "userIds": [
        "internal-user-id-4",
        "internal-user-id-5",
        "internal-user-id-6"
      ]
    }
  ]
}
```

The gateway accepts `cohortSelectedAt` and `anchorAt` as epoch milliseconds or
ISO timestamps. It also accepts the PostHog handoff name
`selectionQuerySha256` and stores it canonically as
`selectionQueryFingerprint`. The Trigger task and Convex audit always receive
canonical millisecond timestamps and the canonical fingerprint field.
When evidence anchors or an evidence-window length are present and
`samplingMode` is omitted, the gateway canonicalizes the request to
`pre_event` sampling.

`evidenceAnchors` must contain exactly one PostHog event timestamp for every
cohort user. Omit sampling fields for ordinary representative-history research.

`linearIssueId` may be added as an optional tracking reference, for example
`"linearIssueId": "HAC-65"`. Do not read the issue or its comments to look for
approval; its presence, state, and prior cohort notes never authorize or block a
run.

Do not place email addresses, billing customer IDs, or message content in the
payload. `userIds` must be the internal Convex/WorkOS user IDs.

## Quality checks

- Treat a profile as directional when fewer than three chats were available or
  confidence is low.
- Verify `usersAnalyzed`, `chatsReviewed`, and `messagesReviewed` before using a
  conclusion.
- A single-user run is valid. Present a sanitized summary of that user's
  observed product behavior, state that the sample is one user, and treat its
  avatar as provisional and low confidence. Do not claim cross-user patterns or
  population-level conclusions. For larger cohorts, prefer patterns supported
  across multiple chats and users.
- Keep observed product behavior separate from acquisition or messaging
  hypotheses.
- Treat behavioral explanations of churn or conversion as low-confidence
  causal evidence even when pre-event sampling is used. Compare them with
  explicit survey reasons or a controlled experiment before making causal
  claims.
- Comparison synthesis fails closed if fewer than three readable profiles
  remain in any group. A failed run may return a closed `reason`:
  `no_analyzable_profiles`, `comparison_group_below_minimum` or
  `synthesis_blocked_by_content_filter`. Report it as given; content-filter
  exclusions count toward the group minimum. The model receives only pseudonyms
  and sanitized group labels, never the internal ID-to-group mapping.
- Say `unknown` when the evidence does not establish context. Never infer a
  company or occupation from an email address.
- A failed or partial run is not permission to inspect messages manually. Fix
  cohort mapping or deployment/configuration and rerun the bounded task.

## Result boundary

The gateway returns internal cohort user IDs and aggregate research, and cannot
read other Trigger tasks or runs. Detailed profiles remain restricted and
deletion-aware in Convex. Display cohort IDs as normal research output. They may
also be copied to an optional Linear issue when requested. Raw customer content,
secrets, and restricted profile records remain protected by the same privacy
rules.
