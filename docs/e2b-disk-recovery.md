# E2B disk-only workspace recovery

This is an operator-only, one-shot path for a **known paused sandbox** whose
memory restore fails. It is never triggered by a model tool, timeout, or normal
Agent retry. The operator must confirm that running processes and unflushed
writes will be lost if a reboot occurs. Reboot does not recover old jobs or
upgrade the sandbox's template/envd. For an envd upgrade, follow the
[template and workspace upgrade procedure](../e2b/README.md#upgrading-envd-and-existing-workspaces).

## Before running

1. Verify the intended HackerAI environment and the matching Convex account,
   project, deployment, URL, Redis database, E2B account/project, and regional
   API key using their authoritative dashboards. Do not copy credentials from
   another environment. The CLI can compare key fingerprint and endpoint, but
   the E2B SDK does not return an account/project ID from `getInfo()`; these
   dashboard checks remain an operator responsibility.
2. Confirm the WorkOS user ID, exact existing sandbox ID, region, template and
   sandbox version from the existing workspace record and E2B inventory. The
   command checks these values again through the selected regional E2B key.
   Keep migration and preservation fences intact.
   The template build-time envd metadata must be a stable version at least `0.5.0`, the
   [documented prerequisite for independent snapshots](https://docs.e2b.dev/sandbox/snapshots).
   Recovery refuses an older, missing or prerelease baseline before reboot, and
   rechecks after fencing. `getInfo().envdVersion` is build-time metadata, not the
   running binary's version after automatic updates. This conservative snapshot
   baseline is separate from automatic-update eligibility and readiness safeguards;
   it does not guarantee snapshot creation. An unverified baseline requires a
   separately approved preservation/recovery plan, not a diagnostic resume of the
   paused source. Rebuilding a template does not upgrade that source in place.
3. Stop new Agent/chat work and other app connections for this user. Quiesce
   inbound traffic to the sandbox, since `autoResume: true` can start it even
   without an app connect. Wait for the Redis workspace activity key to expire
   (15 minutes after the last lease refresh). The atomic claim refuses recent
   activity. A running sandbox, another recovery, cleanup, or failed identity
   check blocks reboot.
4. Obtain the owner's informed approval for disk-only recovery and record an
   operator ticket. The authorization JSON must be supplied on **stdin** and
   include a fresh UUID idempotency key. Never put credentials in the JSON or
   command arguments. Load only the designated environment's credentials into
   the local process; do not print them. Set `HACKERAI_ENVIRONMENT` to
   `preview` or `production` after verifying the other target values.

Authorization JSON schema:

```json
{
  "version": 1,
  "environment": "preview",
  "operatorId": "operator-ticket",
  "idempotencyKey": "fresh-uuid",
  "userId": "verified-workos-user-id",
  "sandboxId": "exact-existing-e2b-id",
  "region": "us-east-1",
  "e2bAccount": "dashboard-verified-account",
  "e2bProject": "dashboard-verified-project",
  "expectedApiKeyHmacSha256": "64-lowercase-hex-characters",
  "expectedRedisHost": "verified.upstash.io",
  "expectedConvexUrl": "https://verified-deployment.convex.cloud",
  "expectedTemplate": "template-from-e2b-metadata",
  "expectedSandboxVersion": "version-from-e2b-metadata",
  "intent": "I accept loss of running processes and unflushed writes",
  "trafficQuiesced": true
}
```

Use `corepack pnpm exec tsx scripts/recover-e2b-disk-only.ts < authorization.json`
from the verified checkout. Protect and remove the local authorization file
according to the incident record policy.

The key proof is HMAC-SHA256 of the fixed context string
`hackerai-e2b-disk-recovery-target-v1`, keyed by the verified regional E2B API
key. Generate it in a protected process with the key in its environment, not
in shell arguments or the authorization file. Confirm the key's project in
the E2B dashboard before recording this proof.

For the US region, with the verified key already loaded into the protected
process environment:

```sh
node -e 'const {createHmac}=require("node:crypto"); const key=process.env.E2B_API_KEY; if (!key) process.exit(1); process.stdout.write(createHmac("sha256",key).update("hackerai-e2b-disk-recovery-target-v1").digest("hex")+"\n")'
```

For Europe, use `E2B_EU_API_KEY` in that snippet.

## What the command does

It checks the target and paused sandbox, atomically writes a durable recovery
fence in `cloud_workspace_migration:v1:<user>`, then checks the identity
again. Normal app acquisitions, cached clients, lease refreshes and cleanup
fail closed while fenced. It issues one
`Sandbox.connect(id, { onResume: "reboot", requestTimeoutMs: 300000, retries: 0 })`,
checks a harmless command, and hashes bounded top-level `/home/user` file
metadata without displaying file names or contents. It captures a separate
ready-state E2B snapshot and independently reads back its receipt before
explicitly pausing, then normally reconnects, checks the metadata fingerprint
and a synthetic probe's exact bytes, removes the probe and pauses again. SDK
retries are disabled for recovery connects, snapshot creation and pauses.
Identity is rechecked after the reboot and both pauses. Only after the final paused
state is verified does it release the fence and store an idempotent result.

The metadata fingerprint proves the same observed top-level listing across
the two resumes. It does **not** prove every file's contents, historical
completeness, or survival of unflushed writes. The probe proves only that our
new synthetic bytes survived the normal pause/resume cycle. Flushed files survive
the reboot, but unflushed writes are lost and partial files are possible. The
original memory cannot be restored into the running rebooted sandbox. The
ready-state snapshot ID is a backup of the recovered state, not a pre-reboot
rollback point, replacement workspace or authorization to create one.

The result separates `templateBuildEnvdVersion`, `installedEnvdVersion` and
`runtimeEnvdVersion`, with
allocated CPU/memory, lifecycle timeout behavior, expiry, connect
duration, and the most recent resource sample from the preceding five minutes,
before and after recovery. The metrics lookup has a two-second timeout and no
retries; missing samples are `null`, not evidence of low pressure. Sampling uses
the control-plane API and does not resume the paused sandbox. Only after recovery
has connected and verified the running sandbox do bounded commands inspect envd.
`/usr/bin/envd -version` records the installed binary. A separate check reads
`envd.service`'s systemd MainPID and runs `/proc/PID/exe -version` as root, then
confirms the service PID did not change. This identifies the serving executable
even after a live upgrade into `envd.next`; it reads no process environment or
customer files. Failure leaves the runtime version and readiness minimum unknown;
neither the installed binary nor build-time metadata is a fallback. An actual version at least `0.10.0` meets the binary minimum for the
readiness safeguard, but provider rollout remains unknown. These observations
do not identify the provider's internal readiness stage or establish why a
previous resume failed. No paths, file names, contents, environment values or
raw provider messages enter these diagnostics.

The [E2B reboot contract](https://docs.e2b.dev/sandbox/resume-without-memory)
distinguishes a failed boot (the original paused snapshot remains intact) from a
successful boot (the old snapshot remains stored until the next pause, but its
memory cannot be restored into the running sandbox). The next pause saves the
rebooted disk and memory state and makes the original memory/process state
unreachable through the API. For HackerAI's `onTimeout: "pause"` lifecycle, this
also happens **automatically at timeout**. The generic timeout-revert paragraph
in the reboot documentation does not apply to that lifecycle. There is no API
rollback to the earlier snapshot; waiting for timeout is not a rollback strategy.
See also [pause lifecycle](https://docs.e2b.dev/sandbox/persistence).

## Customer failures before reboot

Customer approval is single-use. A failed dispatch or preflight may offer a new
approval only when Redis proves the receipt never crossed the execution boundary.
The old receipt is archived and the new offer has a different token, with no
inherited confirmation or organization binding. Fresh eligibility and owner
confirmation are required; this never dispatches recovery from a status read.

Immediately before sending the reboot request, recovery durably records
`reboot_requested`. An owned customer claim can be canceled only before that
marker, restoring its exact previous workspace record and marking the receipt
`failurePhase: before_reboot`. The marker, uncertain Redis writes, a reboot
request, or any later failure keep the durable fence and require support.
An interrupted worker is not automatically canceled merely because it timed out.

Historical failed receipts without phase evidence remain support-only. An
operator may use `reconcileLegacyPreflightFailure` only after verifying the
original task is terminal and obtaining provider confirmation that no reboot
occurred. It compares the exact raw receipt, refuses any workspace/result/activity
record, and archives the review evidence before classifying the failure. It does
not delete consent, renew approval, or touch E2B. Keep account details and the
review reference in the private incident record. Never expose this operation
through a customer endpoint.

Deploy the matching web and recovery worker before enabling a renewed offer.
Expired resume-failure evidence remains expired: the normal acquisition path
must establish fresh evidence before another approval is offered. Do not rewrite
failure timestamps to manufacture eligibility.

## If it stops

The recovery fence has no automatic expiry, but only blocks application admission;
it does not freeze E2B's lifecycle or preserve the original snapshot. Automatic
pause can save rebooted state even after the worker fails. A request timeout or cancellation
does not prove that E2B stopped its provider-side work. A 409, unsupported
reboot, command/inventory failure, snapshot failure, pause failure, or failed
normal resume all require inspecting the exact sandbox and provider activity
before another action. Re-running with the same idempotency key returns the
stored result only if completed; otherwise it does not issue another reboot.
Read the last durable `step`, E2B state, snapshot ID if one was created, and
whether the sandbox is running or paused, its `onTimeout` behavior and expiry.
After a reboot request, error diagnostics report original-memory preservation as
`not_guaranteed`, even when the fence remains. A failed progress write may leave
the durable step behind provider reality, so corroborate it with E2B. Keep the fence while resolving an uncertain
state. Do not kill, delete, reset, create a fresh workspace, or clear a
migration fence to make recovery pass. Escalate to E2B support if provider
state is ambiguous.

Use a disposable synthetic sandbox for an end-to-end rehearsal. Never run a
test against a customer's workspace.

## Customer-confirmed recovery (default off)

The chat error surface can offer one disk-only recovery confirmation for an
owned workspace after two **distinct ordinary acquisitions** fail to resume the
same paused sandbox. SDK retries share an acquisition ID. A single failure
leaves normal retry behavior intact, except for the provider refusal described
[below](#memory-restore-refused-for-an-unresponsive-guest-agent). Successful
acquisition clears the failure
record. New failure records are limited to users assigned the recovery flag and
identities compatible with the pinned retry path. Existing pins remain intact
when the rollout is disabled; disabling a feature never authorizes replacement.
Customer recovery never invokes a model or replays a previous action.

The customer path is deliberately narrower than the operator CLI. It requires:

- A current cloud-enabled subscription, access gates, explicit PostHog assignment,
  and a server-owned target manifest matching the web and worker environments.
- Exact user, sandbox, cluster, template and supported version identity; a complete regional
  inventory containing that exact workspace (legacy unpinned incidents still
  require a single workspace); only the metadata HackerAI writes when it creates
  a workspace, including its creation token (any other key may represent a
  preservation hold).
- No active parent/child Agent resources, recent workspace activity, migration,
  cleanup, unresolved recovery or uncertain provider action. Cloud Agent admission,
  acquisition, cached-client lease refresh and cleanup share the durable fence.
- Independent provider readback of a known boolean `lifecycle.autoResume` and
  `onTimeout === "pause"`, checked before and after the atomic recovery claim.

Existing auto-resume workspaces can use the same one-shot path. The
[E2B reboot contract](https://docs.e2b.dev/sandbox/resume-without-memory) refuses
reboot while a conflicting memory restore is in flight. If inbound traffic has
already started the sandbox, connect returns that running sandbox without
rebooting it. The workflow verifies readiness and persistence in either case;
it does not claim that memory was discarded when the provider returned an
already-running workspace. It never pauses a newly running workspace simply to
force the initial reboot, changes lifecycle settings, or creates a replacement.
Unknown lifecycle, provider conflict or uncertain recovery outcome requires
support. Validate these provider semantics on disposable sandboxes before
rollout, including a real inbound-traffic race.

Only definite 400/422 ordinary resume failures, known SDK/application
connection deadlines, and an E2B SDK `SandboxError` with HTTP 504 from a
verified paused-workspace connect can contribute to a recoverable incident.
These timeouts remain uncertain, including a gateway timeout before the client
deadline: wait the full fifteen-minute idle window after the last
failure, check leases and active work, then independently verify exact paused
identity and regional inventory. E2B must refuse the single reboot request if an
old restore is still starting. Cancellation, other 409s, other 5xx responses and
unknown outcomes remain support-only. Uncertainty from one of those failures
cannot be erased by a later known timeout or definite 400/422 failure.

### Repeated resume timeouts hold further resumes

E2B traces its 504 after a ~70 second resume to a snapshot whose guest agent
stopped answering before the pause but was not marked, so it is not refused
with the 409 below. Every later resume waits the same ~70 seconds and fails,
and each attempt also resets the fifteen-minute idle window and the activity
lease that recovery needs, so a customer who keeps retrying can never confirm
recovery.

When the recorded failures for the pinned workspace are two distinct
acquisitions in a row that ended only in resume timeouts (504 or a connection
deadline, no success between them, no other failure kind merged in), and the
latest is less than two hours old, and E2B still reports that exact workspace
as paused (a timed-out resume can finish later; a running workspace or a failed
state read connects normally), acquisition sends no resume. It stops
before registering activity and fails the run with
`workspace_recovery_required`: the Agent, sidebar and attachments say the
workspace needs recovery, and the existing consent-gated recovery can be
offered once the idle window passes. The acquisition failure event carries
`cloud_resume_timeout_hold: true`.

The hold applies only while `cloud-workspace-customer-recovery` is on for the
customer and `CLOUD_DISK_RECOVERY_TARGETS` is configured, and never after a
recovery that completed since those failures. Any read failure resumes
normally. After two hours one ordinary resume runs again, so a provider-wide
incident cannot keep a healthy workspace from resuming for long. It is not
flagged separately. Nothing reboots, replaces or deletes the workspace
automatically.

### Memory restore refused for an unresponsive guest agent

E2B pauses a sandbox whose guest agent stopped answering and marks the snapshot.
Every later memory restore is
[refused with HTTP 409](https://docs.e2b.dev/sandbox/persistence#when-a-resume-is-refused):
nothing starts, the sandbox stays paused with its disk intact, and only a reboot
resumes it. Retrying never helps. The Agent run therefore stops probing after
the first refusal and tells the customer that the workspace needs recovery and
that saved files are preserved, instead of promising a later retry. This part is
not flagged. Nothing reboots, replaces or deletes the workspace automatically.

The customer path for this refusal has its own flag,
`cloud-workspace-guest-unresponsive-recovery`, evaluated on the server for
customers already assigned `cloud-workspace-customer-recovery`. A missing flag
or failed evaluation is off. While it is off the refusal is recorded as before:
an uncertain failure that only support can reconcile through the operator path
above. While it is on:

- The refusal is recorded as a definite failure with a closed reason. It
  replaces earlier uncertainty for the same workspace, because the provider is
  answering for the paused snapshot itself.
- It stays definite only while it is the latest evidence. Any other failure
  after it is merged as an uncertain 409 always was, until the provider refuses
  again.
- One refusal is enough to offer recovery; a second acquisition would be refused
  the same way.
- Every other requirement in this section still applies: the same consent text,
  entitlement, exact paused identity and inventory, lifecycle readback, no
  active work, and the activity key that every acquisition sets for fifteen
  minutes. The worker runs the same fenced reboot, backup and verification.

Disabling the flag blocks new offers, confirmations and executions for this
refusal. Records already written expire within 24 hours and existing recovery
fences remain. The refusal is recognized from the provider's documented message
on the original connect rejection, because the pinned SDK predates the typed
`GuestUnresponsiveError` and the `envdUnresponsiveAtPause` field of `getInfo()`.
Adopt both when the SDK is upgraded.

A status read with recorded failures reports
`cloud_workspace_recovery_view_resolved` with closed labels only: the status,
why support is required, the eligibility check that refused, and whether the
failure was this refusal. An unchanged state is reported at most once a day, so
customers who stay with support can be counted without workspace, chat or
provider details.

Consent is a user-scoped receipt with a random UUID and server-selected target.
Unconsumed offers expire for confirmation after ten minutes and can be refreshed.
“Not now” defers; the customer can reopen the warning after reload. Renewal uses
an atomic compare-and-set and never resets confirmed, executing or failed
receipts. Only the winner of atomic confirmation dispatches a task; the atomic
workspace claim consumes confirmed consent before any provider mutation.
Execution must begin within ten minutes of confirmation. A newer failure after successful recovery can receive a fresh warning only after
atomic reconciliation archives the verified success, preserves newer failure
evidence, and fresh eligibility checks pass. The archived token can never claim
another reboot. Reconciliation requires the exact matching binding and result,
no preservation fields, no recent activity and no active parent or child tasks;
concurrent changes abort it. It never changes the pinned workspace or contacts
the provider. Workspace management also performs this reconciliation so a
completed recovery does not permanently block the chooser. Task
retries are disabled. An expired confirmation that was never claimed can be
atomically revoked by a status check. A concurrent executing worker wins and
remains untouched. Only proven pre-reboot failure can offer fresh confirmation. Lost dispatch, interruption or uncertain provider mutation
requires reconciliation, never a customer reset or automatic retry.

The worker rechecks environment/region, assignment, eligibility, billing-backed
entitlement and access, then shares the operator recovery procedure. It writes a
unique synthetic probe, reads its bytes, creates a separate snapshot and lists
snapshots for the exact sandbox to corroborate the backup receipt. It explicitly
pauses, resumes normally, checks terminal access, top-level metadata and probe
bytes, removes the probe, pauses again and independently verifies identity
and lifecycle. It then reconnects normally and checks terminal/file access and
running identity before recording `verified_ready` and releasing the fence, pin ordinary acquisition to
the original sandbox and publish completion. Probe persistence proves our test
bytes survived that cycle; it does not prove historical file completeness.

Failure or interruption retains the durable fence after a claim. Progress and
backup IDs remain server-side. The UI displays bounded stage names, then asks
for support if failed or stale; it never clears a fence or retries a reboot.
A timed-out provider operation must be reconciled against provider reality.
After verified recovery the customer can start a new request without reloading.
Completed tool actions and old jobs are never automatically replayed. The
operator CLI retains its `verified_paused` outcome and final paused state.

The recovery card is a persistent banner while Cloud is selected. It reads
server state on navigation/reload and refreshes on cloud acquisition failures,
so a live stream event or opening a menu is not required to rediscover progress
or a deferred warning.
Waiting is polled automatically. Support opens a customer-sendable Messenger
draft with only the opaque incident reference and status; the help center and
visible reference remain available if Messenger is blocked.

### Configuration and rollout

[HAC-188](https://linear.app/hackerai/issue/HAC-188/customer-confirmed-disk-recovery-for-repeatedly-failing-cloud)
owns the hypothesis, guardrails, staged rollout, review date and cleanup plan.
The flag key is `cloud-workspace-customer-recovery`.
[HAC-204](https://linear.app/hackerai/issue/HAC-204) owns the same plan for
`cloud-workspace-guest-unresponsive-recovery`, which only widens what customers
in the first rollout may be offered. No flag or runtime configuration is enabled
by a code change. Missing configuration, a missing flag or unavailable
evaluation fails closed.

Before any enablement, independently verify Preview (`hackerai-dev`, project 401167) and Production (144137), plus their Vercel, Trigger and designated Convex
account/deployment selections. Preview should use 100% of the eligible internal
synthetic test population. Production must remain inactive/0% until separately
authorized. Do not copy configuration or credentials between environments.

Set `HACKERAI_ENVIRONMENT` and a server-only `CLOUD_DISK_RECOVERY_TARGETS` JSON
object on **both** the selected Vercel runtime and matching Trigger worker.
Keys are supported Trigger region names. Each regional entry has exactly:

```json
{
  "environment": "preview",
  "e2bAccount": "dashboard-verified-account",
  "e2bProject": "dashboard-verified-project",
  "expectedApiKeyHmacSha256": "64-lowercase-hex-characters",
  "expectedRedisHost": "verified.upstash.io",
  "expectedConvexUrl": "https://verified-deployment.convex.cloud",
  "expectedDomain": "verified-regional-e2b-domain",
  "expectedPostHogKeyHmacSha256": "64-lowercase-hex-characters"
}
```

Use the same fixed-context key proof as the operator path. The PostHog proof is
HMAC-SHA256 of that runtime's public project key, keyed with its regional E2B
key. Account/project names are operator attestations; the provider SDK cannot
independently resolve them. Record authoritative dashboard evidence before
writing a manifest. Parse/validate the complete JSON and perform sanitized
readback. A manifest/env change needs a new web deployment and matching worker
deployment. A flag-only change needs a new status request/Agent run, provided
both deployed runtimes already have the correct configuration. Disabling the
flag blocks new confirmations/executions; existing recovery fences remain.

### Acceptance before enabling

Use only a disposable synthetic Preview sandbox. Exercise both supported
auto-resume settings. In the actual signed-in Preview app, cause two distinct definite ordinary
resume failures without changing sandbox identity. A single failure must show
normal retry; repeated eligible failures must show the loss warning and explicit
confirmation. Decline, reload, concurrent tabs and a lost response must not
trigger duplicate work. Confirm once and observe backup/verification progress,
then issue a new bounded command/file request without reloading, in the original
workspace. Check terminal and known synthetic file bytes across another normal
pause/resume. Confirm old actions/jobs were not replayed.

For the guest-agent refusal, stop the guest agent in a disposable sandbox and let
it auto-pause so the provider marks the snapshot. With the second flag off, the
Agent must report that the workspace needs recovery and stop probing for the
run, and no restart may be offered. With it on, one refusal must show the
warning after the activity window, and confirmed recovery must return a marker
file written and flushed before the pause.

Also rehearse known connection deadlines before/after the idle window, unknown
resume outcomes, unknown lifecycle, inbound auto-resume conflicts, active work,
recent lease, concurrent recovery, backup/readback failure, probe mismatch and worker
interruption. These must refuse recovery or retain the exact fence and require
support. Unit tests and a synthetic browser component harness do not establish
provider or authenticated Preview acceptance. Do not test customer sandboxes.

### Self-service management and automatic checks

Cloud management shows the same recovery controls directly. Status reads are
bounded and pause in hidden tabs; customers can restart checks manually. They
never confirm, reboot or replay a task automatically. A busy provider is not
presented as proof that a customer task is still running. Retained paused copies
do not disqualify an exactly pinned recovery target; they remain untouched.
Unknown provider outcomes, missing backups, identity conflicts and preservation
holds continue to require reconciliation before any additional provider work.
