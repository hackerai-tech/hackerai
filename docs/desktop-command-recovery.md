# Desktop command output recovery

A command start and its output delivery have different lifetimes. Reconnecting
must never invoke an execution request again. `OperationChannelRouter` owns the
existing per-command channel and duplicate-start fence; the Desktop bridge owns
the native invocation; `AcknowledgedCommandOutput` owns retained delivery.

## Negotiation and receipt

New workers request `outputProtocol: "ack-v1"` only on an isolated command
channel of a host that can prove its session: Desktop, or a CLI that advertises
`sessionRecovery` (see [CLI hosts](#cli-hosts)). A supporting host labels every
output frame with that protocol and a consecutive sequence. An older host
ignores the request and emits its existing stream; the worker keeps its legacy
completeness checks. File and PTY protocols are unchanged.

The worker accepts only the next consecutive frame, deduplicates older frames,
and requests resume at its last contiguous cursor when a gap or resubscription
occurs. Cumulative `command_output_ack` messages acknowledge receiver acceptance,
not merely broker acceptance. Desktop retains frames until that cursor advances;
a lost frame or ACK causes output replay with the original sequence, never
execution replay. Stale controls cannot rewind the cursor, and a future cursor
cannot discard output that has not been sent. Controls remain scoped to the
accepted command route and target connection.

A native exit does not close the operation channel. The terminal frame stays
available until acknowledged or the original execution-plus-delivery deadline
expires. Stop still uses the existing idempotent cancellation protocol. Auth
termination, session replacement and explicit bridge stop end delivery ownership.
Confirmed cancellation discards the output window immediately; the lightweight
route stays available until its existing TTL so a lost cancellation response can
still be answered on retry.

## Bounds and failure semantics

The unacknowledged window is capped at 8 MiB and 4,096 frames per command; the
router caps concurrent operations at 100. The sender sends at most 32 outstanding
frames per pass, retries unacknowledged frames after one second, and uses the
existing execution timeout plus 30-second delivery grace. It does not extend
native execution. A full window or exhausted deadline reports unavailable
output; the worker preserves partial output and reports an unknown outcome.

Acknowledgements describe the live receiver's contiguous output, not a durable
worker checkpoint. This protocol recovers transport disconnects while the native
bridge and worker operation remain alive. It does not reconstruct a killed
worker, restart a process after app exit, or promise exactly-once execution across
crashes. Existing persisted terminal execution records remain the recovery source
for process loss. A finished command returns before its record is saved, so a
worker or computer lost in that gap leaves no record, or one that still says
"running". The answer does not wait for that save either. The Agent worker does,
after the answer has ended, and it keeps watching the connection until then,
because a stopped watch refuses the save's remaining requests. The worker does
not stay for a save to a computer that is gone.
Missing state must never be repaired by rerunning a command.

Tests should drop both publications and ACKs, interrupt only one peer, lose the
terminal frame, reorder controls, cancel during recovery, exhaust bounds, and
verify duplicate starts do not execute. Native acceptance must additionally show
real command output before an outage, completion afterward, and saved-result
persistence after restarting the app.

## Run recovery windows

An Agent run recovers a host outage only within a window fixed at its first
interruption. A host that has not proven its session (an older CLI, or an
older Desktop binary without launch identity) cannot vouch for earlier
commands, so its departure stops the run; only the observer's own outage may
recover, within 15 seconds. A host that proved its session may return for the
presence grace, 120 seconds. The run notices a silent host up to about a
minute late (the relay's ping timeout), and that silence can begin up to one
heartbeat interval (30 seconds) after the last heartbeat. So presence sweeps
retire an absent connection only 240 seconds after its last heartbeat (one
more interval absorbs a late heartbeat), and a
run never sweeps the connection it is watching: its watcher ends that wait.
Readiness after any outage still requires a fresh proof from the same launch
and page. Every in-flight command must then be either reconciled or settled
as unknown (see below), and nothing is re-sent.

Re-registering mints a connection that can never satisfy a waiting run and
discards retained output. After a session challenge or targeted operation in
the last 15 minutes, the Desktop bridge therefore keeps reconnecting the same
connection for 180 seconds, until the run's window has surely ended; an idle
bridge still renegotiates its transport after 30 seconds. When the relay
closes a late connect handshake (code 3502, common on wake from sleep), the
bridge reconnects the same connection up to three times before a subscription
is ready. Any other terminal SDK disconnect still re-registers at once, and a
run stopped this way continues automatically once its stop is recorded: the
Desktop watches for stops waiting on its computer and reports its return then,
even if it reconnected earlier. A bridge stopping on purpose (sign-out,
switching Desktop off) first publishes an end notice on its own connection, so
its run stops at once and never continues automatically. A sign-out waits up
to 1.5 seconds for that notice and the Desktop's disconnect before the page
navigates away. A notice sent while a page unloads may never leave it: WebKit
(macOS) closes the page's sockets first. A disconnect still in flight makes
Convex ask the user to confirm leaving (WebView2 on Windows). An unloading
page (a reload, a navigation, or a window closing) publishes a page-unloaded
notice instead: its run also stops at once, and may continue on the same
launch's next page. Either notice stops the run at
once only if it is delivered; the bridge waits at most one second for it. A
lost notice, a force quit, or a crash that runs no page code is a departure
like any other: the run stops as replaced if it next asks for this computer and
finds the new connection, or otherwise when its recovery window expires.
Either notice can only end a run, and only the relay's publisher record makes
it authoritative.

Automatic continuation needs the same native launch on the same or a later
page; a relaunch keeps the manual Resume. It also needs the same WorkOS
sign-in session: each Desktop connection records a one-way binding of the
session that registered it, a stop keeps its own connection's binding, and the
returning connection, the report, the claim and the Agent start must all carry
that same binding. This does not depend on the sign-out notice, so a sign-out
whose notice is lost never continues automatically, even when the same account
signs back in on that launch; the stop keeps the manual Resume. The run then
uses only the exact connection it was admitted for, never the computer's newest
connection, and stops if that connection is gone. A Desktop registration also
stays with its session: a later session of the account cannot renew or
heartbeat it. Stops recorded before session bindings, or on a connection
registered without one, keep the manual Resume. It also needs a return within 30
minutes of the stop, no newer message from the user in the chat, room under
the chat's cap of three automatic starts in five minutes, and an account that
has not chosen to resume Desktop runs manually.

## CLI hosts

`@hackerai/local` 0.9.0 and later advertise `capabilities.sessionRecovery`.
Only then does a run treat the CLI like Desktop above: it challenges the host,
waits the same 120 seconds for it to return, and requests `ack-v1` output. An
older CLI never advertises it and keeps stopping the run when it leaves.

The CLI's identity is an ID minted once per process, with page generation 0.
The relay SDK reconnects with the same connection ID, so a network drop keeps
the session; a restarted process registers a new connection and can never
answer for the old one. Commands keep running through a drop. Their output
stays in the process's bounded window and is replayed from the receiver's
cursor. A filled window stops the command, as an overflowing unretained stream
already did.

Ctrl+C, SIGTERM, a closed terminal (SIGHUP) and the idle timeout publish the
end notice before cleanup, so a waiting run that receives it stops at once. The
notice is best effort: it is sent only while the client is subscribed to the
relay and shutdown waits at most one second for it. When it is not delivered,
as after a stop during an outage, a crash or SIGKILL, the run stops when its
recovery window ends, or at once if this client had not yet proven its session
to that run. A CLI terminal session has no replay, so one open across an outage
is handled as on Desktop: see [Open terminals](#open-terminals).

The backend must accept the capability before a CLI that sends it is
published: the connect mutation rejects unknown capability fields.

## Unknown outcomes

When the same session returns but cannot account for an operation, the run
continues instead of stopping. This covers a command whose output the session
no longer retains, and a terminal that was open when the host left, since
terminal output is unsequenced and has no replay. Each such operation is
settled as an unknown outcome before dispatch reopens. Its tool call reports
`executionOutcome: "unknown"` with the same do-not-rerun guidance as Ask mode.
A terminal refuses further input. The operation stays recorded for the run as
unknown. It is never named in a later challenge and never published again.

An operation can also lose its outcome while the host is verified. Causes
include a delivery deadline, unavailable output, an unconfirmed Stop, a
terminal transport failure, unconfirmed input, or a kill with no observed
exit. The operation is recorded the same way, and no later dispatch is
admitted until the same session answers a fresh challenge. That re-verification
does not settle other operations, because their streams were not interrupted.
Neither does the completion check, which can find a record save in flight.
The rejection carries the unknown outcome, so automatic retries, such as an
attachment transfer's timeout retry or a re-staging after reconnect, never send
it again. An exit that arrives while the host is unverified is still reported
as an exit, with a warning that output sent before it may be missing.

A Stop or kill never reports such a command as terminated. Its receiver is
already closed, so no `command_cancel` is sent; the tool keeps the session and
reports the outcome as unknown. The remaining fragments of a request whose
outcome became unknown during publication are never sent.

A host that never proved its session (an older CLI or an older binary) cannot
answer such a challenge, so an unknown outcome still stops its run. A
different launch or page still stops the run as before.

Terminals are still killed at the end of each response. A live terminal
handle belongs to the run's worker process, there is no protocol for a later
run to reattach to it, and the native side does not reap idle terminals. When
a kill gets no exit in time, the terminal's execution record says `unknown`
(possibly still running) for later turns, and the completion check proceeds
normally rather than reporting a lost connection. A terminal that fails while
its connection stays usable keeps its route open until that kill is sent.

A stop for `desktop_command_unreconciled` records a closed cause and the
operation kind. Any stop while verification is open records whether that was
an outage, the completion check, or re-verification. Runs also report how many
operations they continued past with an unknown outcome.

A native write larger than one relay message is sent as a truncating first
chunk plus appends. If any chunk is unconfirmed, the result is unknown: the
file may be truncated or partly written. The tool says so and asks for one
complete rewrite rather than appending the remainder.

## Open terminals

A run waiting for an approval pauses its worker, which drops the worker's own
relay connections while the host stays connected. That alone does not end an
open terminal. If the host was not seen leaving, the terminal asks the host:
a host stays subscribed to a terminal's own channel exactly as long as it
holds that terminal, so its presence there means the terminal is still open.
Input waits for that answer and is then sent once. If the host no longer holds
the terminal, or the worker cannot reconnect in about two minutes, the terminal
is settled as an unknown outcome as above, and the input is never sent.
A resumed worker may not have noticed yet that its connection died, so input
also asks first whenever the connection has been silent for 30 seconds.

Output printed during the interruption is lost. The terminal's results are then
marked as truncated, and the next one says why. While a terminal waits for an
approval its idle limit does not run; its lifetime limit still does.

The relay SDK reports every failed reconnect or expired token as an error and
then retries, so those errors do not end a terminal on a host that can prove its
session. Only a final disconnect does.

A cloud terminal has no relay, but the same pause breaks its output stream while
the shell keeps running in the workspace. The terminal reconnects to that shell
by its process ID. It first waits until no request to the user is pending, since
contacting a paused workspace wakes it, unless input for the terminal has
already been approved. It also checks that the run still uses the same
workspace. Input waits for the reconnection and is sent once. If the shell is
gone the terminal has exited. If the reconnection fails three times, input is
refused.
