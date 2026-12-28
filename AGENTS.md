# AGENTS.md instructions

These instructions apply to Codex and other coding agents working in this
repository. Keep them durable, repo-scoped, and free of volatile business
metrics.

## Start Here

Use [README.md](README.md) for setup and `package.json` for available commands.
`CLAUDE.md` imports this file so repository instructions have one source.

The Next.js app handles UI and HTTP requests; Convex owns persisted data;
Trigger.dev owns durable Agent runs. Ask and Agent share model-streaming logic
in `lib/api/agent-stream-runner.ts`. Trace both callers when changing that
boundary. Local and desktop clients connect through separate sandbox transports;
success on one transport does not prove the others work.

## Code Design and Maintenance

When fixing recurring engineering mistakes or proposing a new rule, skill, or
`AGENTS.md` instruction, follow the
[code-first engineering skill](.agents/skills/hackerai-code-first-engineering/SKILL.md).
Prefer clearer APIs and safe defaults, then automated checks and verification;
reserve prose for the judgment and constraints those mechanisms cannot express.

Prefer the smallest design that handles the actual requirement. Keep provider
and transport differences at their adapters and share domain logic across
callers. Extract a module when it gives a responsibility a clear owner, not just
to reduce a file's line count. Avoid speculative abstractions and pass-through
wrappers that add navigation without behavior.

Before deleting code or dependencies, check imports, scripts, framework entry
points, generated references, and dynamic loading. Treat unused-code reports as
candidates to verify. Keep refactors focused on one concern and preserve public
contracts and authorization boundaries.

## Documentation and Skills

Repository documentation is public. Keep internal product and business plans,
experiment plans and readouts, rollout evidence, and account-specific operational
notes in Linear under the owning issue or a team document. Do not recreate
`docs/internal/` or commit those materials elsewhere in the repository.

Keep documentation for decisions, cross-service constraints, operational
procedures, and pitfalls that are hard to infer from the code. Put local
implementation explanations beside the code they explain. Avoid file catalogs,
restating types or control flow, and recording PR summaries in durable docs.
Rewrite or remove stale guidance when behavior changes.

Keep `.agents/skills/` for HackerAI-owned workflows, such as user research.
Do not vendor generic third-party coding skills or copy SDK manuals into the
repository; consult the installed dependency's docs or its official reference
when needed. Product runtime skills under `lib/ai/subagents/` and their vendored
sources under `third_party/` are a separate application dependency.

## Focused Validation

Before you write, change, review, or remove a test, even one assertion, load the
[test-quality skill](.agents/skills/hackerai-test-quality/SKILL.md). Require a
concrete failure each test would catch; preserve unique regression coverage
when simplifying the suite. Test count and coverage percentage are not goals.

To show that a test fails without your fix, commit or copy the fixed file, restore
the old one with `git show <base>:<path>`, and put yours back afterwards. If the
path was added by the fix and is absent at the base, move or remove it temporarily
before the test and restore it afterward. Never use `git stash`: every worktree
shares one stash, and another session may be using it.

Use the smallest check that proves the changed behavior: targeted tests, lint,
and type checking for the affected scope. Test outcomes and meaningful logic,
not assertions that repeat the implementation. Preserve required commit hooks
and CI checks; avoid repeating the full suite after it passes unless new changes
or failures justify another run.

For cross-cutting changes, identify the affected paths: Ask and Agent, web and
desktop, cloud and local sandboxes, and relevant model providers. Check recovery
as well as the happy path, including cancellation, retry, and reconnect when
applicable. Apply the visual and manual verification rules below.

For fixes affecting Linux execution, shell commands, file transfers, or network
behavior, reproduce the failure and verify the fix in an isolated Linux Docker
container or VM using the actual application code and relevant system tools.
Check available local Docker contexts and VMs before asking the user for a test
machine; a missing default Docker socket does not establish that Docker is
unavailable. Exercise the affected success and failure/recovery paths, record
the OS and tool versions, and clean up task-owned resources. Distinguish injected
lab failures from independently confirmed customer causes. Linux checks
supplement required Windows CI and native Desktop acceptance; they do not replace
them. Documentation-only changes do not require a container run.

For Windows-specific reproduction, check available Windows VMs before asking
for another test machine. Record the guest architecture and whether the tested
executable uses emulation; Windows ARM with an x64 executable is not physical
x64 Windows evidence. Follow the [Windows VM checks](docs/desktop-local-acceptance.md#windows-vm-checks)
and retain required Windows CI and native Desktop acceptance.

For native Desktop Computer Use, use the
[hackerai-desktop-qa skill](.agents/skills/hackerai-desktop-qa/SKILL.md) and its
local QA runner to reuse builds, record diagnostics and clean up owned processes.

## Preview-First Validation and Shared Host Resources

For browser and web UI acceptance, prefer the task's Vercel Preview deployment
instead of starting another local Next.js server or production build. Push a
reviewable branch, wait for its Preview deployment, verify the deployed commit
and the designated Preview backend/worker, and test through Computer Use. Keep
Preview and Production environment boundaries; do not use Production as a test
fallback. Preview UI success does not replace required tests or CI.

Before detailed Preview QA, verify the designated Preview backend and Trigger
worker, then use the existing Preview test account to complete one harmless
Agent request and confirm its saved response survives reload. Resolve
configuration failures before continuing. Never use masked configuration values
as credentials or substitute Production.

Run `pnpm test:changed` for local iteration: it runs Jest tests related to
uncommitted changes with one worker, plus relevant Node tooling suites outside
Jest. Tooling selection includes staged, unstaged and untracked paths; unknown
paths or Git discovery failures run every tooling suite.
The commit hook retains staged lint/format checks and type checking, then uses
this focused command. It includes staged, unstaged and untracked files.
Documentation-only changes may select no Jest tests. Configuration changes,
dynamic imports, and missing dependency links can escape automatic selection, so
this is a feedback shortcut, not full acceptance. PR CI compares committed
changes against the PR base, runs related frontend tests or the full suite for
shared runtime changes, and falls back to all checks for unknown paths or missing
history. Main and nightly CI run all checks with coverage, except that a main push
runs CodeQL only for the languages it changed. The required `CI` gate
rejects failed, cancelled, missing, or unexpectedly skipped jobs, including
server-side lint. The required `Review and security` status blocks new
high/critical findings from selected CodeQL scans; inert documentation retains
intentional skips. CodeRabbit is advisory and is not required by that gate.
Use the `Update review and security policy` workflow's PR-number input to
re-evaluate after missing scan evidence becomes available. Automatic events use
main; a maintainer can manually select a policy revision for a policy update.
Run an explicit
affected suite when the dependency graph cannot represent the change. Do not rerun
the full suite locally for every review correction; use `pnpm test` when a local full run is needed.

Run focused local tests first, with one worker for small suites. The repository
limits Jest to two workers by default so concurrent worktrees do not each consume
half the host's CPU cores. Do not increase concurrency on a shared host without
checking capacity. Avoid overlapping a full suite, typecheck, and frontend/native
build in the same task. Let required hooks and CI complete; do not run duplicate
full suites when an unchanged result already provides the needed evidence.

For Desktop changes, still build and operate the actual local native app through
Computer Use. Prefer a prebuilt local frontend for acceptance when practical;
finish the build before starting the test so on-demand compilation cannot consume
request deadlines. Retain local backend/worker/relay and transport verification.
Use local web development when debugging requires it or Preview cannot exercise
the affected behavior, and state that reason in the verification record.

For process health and authentication troubleshooting, use the fixed-field
[local diagnostic helpers](docs/safe-local-diagnostics.md). Avoid raw process
arguments/environment dumps and full login-page snapshots; these can expose
credentials or verification codes.

Track task-owned process IDs and ports. Stop unused servers, watchers, and test
runners when finished; never stop another task's processes to reclaim capacity.
Report any services intentionally left running for continued testing.

## Worktree Dependencies

Each checkout or worktree must have its own `node_modules` links. Never copy,
move, or manually link an installed `node_modules` tree between the main
checkout and another worktree. Sharing pnpm's global content-addressable store
is safe; sharing the installed dependency tree is not.

After creating a worktree, install its dependencies with
`corepack pnpm install --frozen-lockfile`. If the local dependency guard reports
links outside the checkout, repair that checkout with
`corepack pnpm install --force --frozen-lockfile` before running development
commands.

Do not pre-create a Convex deployment for worktrees that may only need static
checks or PR publication. `pnpm run dev:local` owns lazy local Convex setup: it
selects an existing local deployment and creates one for the current worktree
only when the Convex CLI reports that none exists. Never copy `.convex` state
between worktrees.

## HackerAI Product Direction

HackerAI is primarily built for individual security practitioners: bug bounty
hunters, solo pentesters, students, and technical builders who want practical
AI-assisted security workflows. Teams exist, but they are a secondary surface;
do not optimize product decisions, copy, onboarding, or UI around enterprise
procurement, compliance checklists, or admin-heavy workflows unless the task
explicitly asks for it.

When working on product, growth, pricing, onboarding, analytics, or UX,
optimize first for fast solo-user activation: chat-to-value, Agent mode,
local/desktop sandbox setup, cloud agent upgrade paths, file uploads, cost
clarity, referrals, and limit-pressure conversion. Favor self-serve flows,
simple language, and trust-through-transparency over enterprise sales language.

Security and trust work should be candid about current capabilities: public
source code, sandbox boundaries, subprocessors, data deletion, account security,
and any missing formal certifications. Do not imply enterprise-grade compliance,
managed security guarantees, or organizational trust claims unless they are
already implemented and documented.

For business, analytics, reliability, or production-regression questions, check
the codebase docs and instrumentation first, then use PostHog, Vercel
logs/inspect, Linear, or GitHub only when current external evidence is needed.
For production Vercel logs, use `--no-branch` unless intentionally investigating
a preview branch. Avoid hard-coding current revenue, user counts, team-share
percentages, pricing, or other volatile metrics in durable instructions; use
qualitative direction and source-of-truth references instead.

## OpenRouter Request Diagnostics

Check existing provider telemetry first. If attribution or usage metadata is
missing and a recorded generation ID is available, call
`GET https://openrouter.ai/api/v1/generation?id=<generation_id>` using the existing
`OPENROUTER_API_KEY` from the authorized environment source. Load the key inside
the request process; never print it, place it in command arguments, or copy
environment files between checkouts. Return only provider, model, timing, token
usage, cost, and finish reason. Report missing records or lookup failures without
inferring an upstream provider or requesting a new key before checking access.

## Feature Rollouts and Measurement

For meaningful user-facing features or behavior changes, consider a PostHog
feature flag or experiment so the release can be staged and its impact
evaluated. Good candidates include new workflows, changed defaults,
onboarding or pricing changes, costly Agent behavior, operationally risky
behavior, and UX changes with uncertain impact. Do not require a flag for every
change: routine refactors, minor visual polish, accessibility fixes, and
correctness or security fixes that should reach everyone immediately are not
flag candidates.

Before implementation, document in the owning Linear issue the hypothesis,
eligible population, primary success metric, guardrail metrics, actual exposure
event, rollback condition, owner, readout or review date, and flag removal plan.
Start with internal users or an explicit allowlist, then ramp gradually. Choose
each rollout percentage based on risk, expected sample size, and current
traffic, and record it in Linear and PostHog rather than assuming a universal
percentage. Assignment must be deterministic and stable.

Keep assignment, exposure, activation, and outcome distinct. Emit exposure
only when the user actually encounters the changed experience. Analytics must
remain privacy-safe: never send prompts, targets, findings, evidence, code,
payloads, or other user content.

Shipping the implementation does not complete the experiment. Review the
PostHog readout before expanding the rollout, removing the flag, or calling the
experiment complete. Every flag needs an owner and cleanup plan so stale flags
do not accumulate.

For churn, retention, renewal, or a change's effect on subscribers, follow
the [hackerai-retention-analysis skill](.agents/skills/hackerai-retention-analysis/SKILL.md).

## Linear Issue Handoff

When implementing or operating work tracked in Linear, read the owning issue
before starting or resuming. Confirm the issue ID, title, scope, current state,
and acceptance criteria. Search for an existing issue if the request refers to
tracked work without an ID. Create a new issue only when the task calls for one.
Read-only investigations do not authorize tracker writes.

Link the PR or other delivery evidence to the owning issue when available. Use a
non-closing GitHub reference such as `Refs HAC-123` if merge leaves any acceptance,
release, rollout, readout, or customer follow-up pending. Use `Related to HAC-123`
when the PR should leave the issue's status alone. Verify the issue link and
state after any [automatic transition](https://linear.app/docs/github#magic-words).

Refresh the issue at material milestones and before handoff, including Full
Send, Full Stop, direct pushes, and operational follow-ups. Record the PR or
commit, the checks and environments actually verified, and any remaining gate
with its next action and owner or dependency. Update the state when the evidence
warrants it. Use In Review when PR review is the current gate. Mark Done only
when the issue's own acceptance criteria are met. If PR automation closed it
early, restore the appropriate open state and record the remaining gate. Keep
private receipts in Linear and avoid duplicate updates.

Read back the saved issue state and link the issue in the handoff. If Linear is
unavailable, report the specific update that could not be recorded and continue
independent work within the authorized scope.

## Pull Request Review Workflow

When a PR has been pushed and is ready for review, wait for required CI and
security checks. CodeRabbit is advisory: do not block completion or merging on
its availability, quota, skipped review, or review completion.

For `main`, use the direct PR-check and squash-merge policy in
[Main merge policy](docs/main-merge-queue.md). There is no required merge queue.
Wait for the PR's current required checks before merging. A newer `main` commit
alone does not require updating the branch; investigate failed checks or actual
merge conflicts instead of bypassing them.

Wait for checks with your harness's watch tool (in T3 Code,
`watch_pull_request`) and end the turn; it wakes the thread when they change. Do
not sleep or loop on check status. Only where no watch tool exists, read the
checks every 2-3 minutes.

Review available bot and human comments as hypotheses. Fix valid actionable
findings with the smallest appropriate change, or explain why a suggestion does
not apply. Do not request repeated CodeRabbit reviews to satisfy a merge gate.

Only finish when:

- The PR is not draft, the branch is pushed, and the local worktree is clean.
- Required CI and security checks pass.
- Available valid actionable comments are fixed or explicitly answered.
- Visual verification is done when the PR has meaningful UI/user-visible impact.
- Relevant manual verification steps are included.
- Any remaining human-review or acceptance blocker is stated clearly.

## Thread Coordination

Codex can use separate threads for independent work when that improves
execution, review, or verification.

Consider a separate thread when the work has a clear boundary, such as:

- a distinct feature or bug that should become its own PR;
- broad or high-risk visual QA worth an independent pass;
- a long investigation that can run while implementation or PR checks continue;
- a validation or follow-up task that does not need the current thread's full
  context.

Keep work in the current thread when it is one PR, a tightly coupled refactor, a
small follow-up, overlapping file edits, or depends heavily on context from the
current conversation.

When creating or handing off a thread, include a compact brief with: objective,
repo/worktree/branch, relevant files or PR, constraints, what not to change,
required verification, expected deliverable, and how results should be reported
back.

For multi-PR work, split threads only when each PR can be reviewed and merged
independently. Keep one parent thread responsible for coordinating scope,
avoiding overlap, and integrating results.

## Visual Verification

For new user-facing workflows, define one concrete acceptance example before
implementation, including relevant history or environment changes. Inspect the
first functional desktop and narrow-screen layouts early, before extensive
polish. Ask the user only when a material product decision remains unclear.

Use visual verification in the same PR thread by default when the PR changes UI,
chat message rendering, file/image display, onboarding, pricing, sandbox
selection, frontend routes/components, or prompt behavior that creates a
meaningful user-visible UI result.

Do not require browser/computer visual checks for backend-only, test-only,
prompt-only, CI, logging, or non-visual agent orchestration changes unless there
is a plausible user-facing UI impact.

Create a separate visual QA thread only for broad or high-risk UI changes where
independent review is worth the handoff cost, such as multi-page flows, many
responsive states, login/session setup, or visual polish passes.

## Local Desktop Acceptance

For changes affecting Desktop behavior, native commands, or the Desktop sandbox
transport, follow [Local Desktop acceptance](docs/desktop-local-acceptance.md).
Build and launch the actual native app from the task's source and exercise the
affected journey through Computer Use before claiming Desktop verification.
PR creation, CI, unit tests, and website testing alone do not establish native
acceptance. Rebuild and retest after native-code changes.

Use an isolated checkout with its own dependencies, environment files, local
Convex state, and services. Verify the frontend, backend, worker, relay, account
environment, and actual command transport independently. Prefer local services;
verify designated Development/Preview targets before using external services.
Never use Production as a local-test fallback or copy credentials/state between
checkouts. Preserve the installed app and unrelated services.

Test completion and relevant failure/recovery paths, including reload/reconnect,
normal/narrow windows, and native file dialogs when affected. Report PASS, FAIL,
or BLOCKED with screenshots and recorded commit/build/runtime identities. If
login or graphical access needs human action, explain the exact blocker and
preserve partial evidence. Keep researcher-feedback and human release gates;
testing does not authorize merging or releasing.

## Release Receipts

For every meaningful change, include a short release receipt in the PR
description using the five fields in the
[pull request template](pull_request_template.md). Keep each field to one or two
lines so the founder can approve the result without reading the diff. The chat
handoff links the PR instead of repeating the receipt; it adds only what the
founder must decide or do.

Link the working Preview/demo and identify the tested commit and environment.
For docs, CI, or tooling changes without an app demo, link the relevant
verification instead. Give the observed recovery-test result and concrete
rollback steps. Separate expected customer/cost impact from measured outcomes;
state unknowns. Use N/A with a reason only for unaffected behavior; mark required
but unverified acceptance BLOCKED. Keep private customer, cost, and rollout
evidence in the owning Linear issue and keep public PR receipts sanitized.

## Manual Verification Notes

After required checks are complete, include short manual verification
steps when the PR is user-facing, risky, important, or cannot be fully validated
by tests.

Use this for changes involving payments, auth/account security, agent or
sandbox behavior, local/desktop connections, file uploads, browser automation,
important prompt behavior, analytics, or major UI flows.

Manual steps should say:

- Where to test.
- What to do.
- What should happen.

If manual verification is not needed, say automated validation was sufficient.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
