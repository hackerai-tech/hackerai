import { withTerminalCallTiming } from "./utils/terminal-call-timing";
import { tool } from "ai";
import type { AnySandbox, ToolContext } from "@/types";
import {
  StoppedBeforeRequestError,
  terminalRecordPersistenceFields,
  type PtySession,
} from "./utils/pty-session-manager";
import {
  cleanPtyForUI,
  formatPersistedRawSnapshot,
  getSessionSnapshots,
  MAX_PERSISTED_RAW_SNAPSHOT_BYTES,
  slicePtyTailBytes,
  type PtyParserLogContext,
} from "./utils/pty-output-formatter";
import {
  waitForOutput,
  stripAnsi,
  terminalModelResult,
  terminalOutputFields,
  peekExited,
  terminalExitFields,
  TERMINAL_OUTCOME_UNKNOWN_ERROR,
  TERMINAL_OUTPUT_GAP_WARNING,
  TERMINAL_OUTPUT_INCOMPLETE_ERROR,
} from "./utils/pty-wait-utils";
import {
  TerminalInputCanceledError,
  TerminalInputRefusedError,
} from "./utils/pty-exited-promise";
import { translateInput } from "./utils/pty-keys";
import {
  INTERACT_TERMINAL_DEFAULT_WAIT_TIMEOUT_SECONDS,
  INTERACT_TERMINAL_MAX_WAIT_TIMEOUT_SECONDS,
  createInteractTerminalSessionToolSchema,
  interactTerminalSessionTool,
} from "./schemas";
import {
  getAgentApprovalSandboxIdentity,
  getSandboxWithFallbackGuard,
  resolveToolErrorMessage,
} from "./utils/sandbox-fallback";
import { createTerminalRecordStore } from "./utils/terminal-execution-record";
import { isCentrifugoSandbox } from "./utils/sandbox-types";
import {
  type HostCommandRisk,
  applyTerminalInput,
  classifyHostCommand,
  getHostRiskReason,
  describeHostCommandRisks,
} from "./utils/host-command-guard";
import { terminalExecutionProvenance } from "./utils/terminal-execution-provenance";
import { formatTerminalInteraction } from "@/lib/chat/agent-approval-grants";

// ─── Interactive PTY constants ──────────────────────────────────────────
const MAX_INPUT_BYTES_PER_SEND = 8 * 1024;
const DEFAULT_WAIT_TIMEOUT_SECONDS =
  INTERACT_TERMINAL_DEFAULT_WAIT_TIMEOUT_SECONDS;
const MAX_WAIT_TIMEOUT_SECONDS = INTERACT_TERMINAL_MAX_WAIT_TIMEOUT_SECONDS;
// Brief window to capture the immediate response to a `send` (e.g. a prompt
// echoing "Hello, X!"). Too short and we miss instant CLI replies; too long
// and we block the agent on long-running processes that need explicit `wait`.
const SEND_IMMEDIATE_OUTPUT_WINDOW_MS = 500;
// For `wait`, treat `WAIT_QUIET_WINDOW_MS` of silence (after the first chunk)
// as "process settled" — typically a redrawn prompt or completed command.
// `timeout` remains the hard ceiling for processes that never settle.
const WAIT_QUIET_WINDOW_MS = 500;
const MAX_AUTO_REVIEW_TERMINAL_OUTPUT_CHARS = 6_000;
/** Unsubmitted shell line per session on a user's machine. Survives tool
 * rebuilds because sessions outlive a single tool instance. */
const pendingHostLines = new WeakMap<
  PtySession,
  { line: string; incomplete: boolean }
>();
const hostSendTails = new WeakMap<PtySession, Promise<void>>();

// The line used for review must include each earlier send's delivery outcome.
function inHostSendOrder<T>(session: PtySession, send: () => Promise<T>) {
  const result = (hostSendTails.get(session) ?? Promise.resolve()).then(send);
  const tail = result.then(
    () => undefined,
    () => undefined,
  );
  hostSendTails.set(session, tail);
  void tail.then(() => {
    if (hostSendTails.get(session) === tail) hostSendTails.delete(session);
  });
  return result;
}

export const createInteractTerminalSession = (context: ToolContext) => {
  const { writer, chatId, ptySessionManager } = context;
  const ptyScopeId = context.ptyScopeId ?? chatId;
  const measureTerminalWait = <T>(operation: () => Promise<T>): Promise<T> =>
    context.measureAgentActiveTime
      ? context.measureAgentActiveTime("terminal_wait", operation)
      : operation();
  const buildPtyParserLogContext = (
    sessionId: string,
  ): PtyParserLogContext => ({
    service: context.triggerRunId ? "agent-long" : "chat-handler",
    environment:
      process.env.TRIGGER_ENV ??
      process.env.VERCEL_ENV ??
      process.env.NODE_ENV ??
      "unknown",
    request_id: context.triggerRunId ?? process.env.VERCEL_REQUEST_ID ?? null,
    trigger_run_id: context.triggerRunId ?? null,
    chat_id: context.chatId,
    user_id: context.userID,
    session_id: sessionId,
    log_budget: context.ptyParserLogBudget,
  });

  const terminalTool = tool({
    ...interactTerminalSessionTool,
    inputSchema: createInteractTerminalSessionToolSchema({
      modelName: context.getCurrentModelName?.() ?? context.modelName,
    }).inputSchema,
    execute: async (
      {
        session: sessionId,
        action,
        brief,
        input,
        timeout,
      }: {
        session: string;
        action: "send" | "wait" | "view" | "kill";
        brief?: string;
        input?: string;
        timeout?: number;
      },
      { toolCallId, abortSignal },
    ) => {
      const timeoutMs =
        Math.min(
          timeout ?? DEFAULT_WAIT_TIMEOUT_SECONDS,
          MAX_WAIT_TIMEOUT_SECONDS,
        ) * 1000;

      // Emit raw bytes to UI terminal stream - no cleaning during streaming.
      // The sessionSnapshot in the final result is properly cleaned via xterm
      // headless, and the UI prefers it once the tool completes.
      let emitQueue: Promise<void> = Promise.resolve();
      const emitTerminal = (bytes: Uint8Array): void => {
        emitQueue = emitQueue
          .then(() => {
            // Send raw text - UI will show progress, then switch to clean
            // sessionSnapshot when tool completes
            const text = new TextDecoder().decode(bytes);
            writer.write({
              type: "data-terminal",
              id: `pty-${toolCallId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              data: {
                terminal: text,
                toolCallId,
                action,
                session: sessionId,
              } as unknown as { terminal: string; toolCallId: string },
            });
          })
          .catch((err) =>
            console.error(
              "[interact-terminal-session] emitTerminal failed:",
              err,
            ),
          );
      };
      const drainEmitQueue = () => emitQueue;

      // ─── Action result type ────────────────────────────────────────────────
      type ActionResult = { result: Record<string, unknown> };

      const errorResult = (error: string): ActionResult => ({
        result: { output: "", error },
      });

      // A command can finish before its record is saved. Until then its output
      // is read from memory; it has no process left to write to or to kill.
      const justFinished =
        sessionId && (action === "view" || action === "wait")
          ? ptySessionManager.finishedWhileSaving(ptyScopeId, sessionId)
          : undefined;

      const getSessionOrError = (
        actionName: string,
        sid: string | undefined,
      ): { session: PtySession } | { error: ActionResult } => {
        if (!sid) {
          return {
            error: errorResult(`action=${actionName} requires \`session\`.`),
          };
        }
        const found = ptySessionManager.get(ptyScopeId, sid) ?? justFinished;
        if (!found) {
          return {
            error: errorResult(
              `Session ${sid} not found. Only use the exact session ID returned by run_terminal_cmd; a PID is not a session ID and must never be converted into one. Missing tracking or a missing record does not prove that the command never ran; do not repeat it solely because this lookup failed.`,
            ),
          };
        }
        return { session: found };
      };

      const emitPriorContext = (session: PtySession) => {
        // Stream only newly arrived unconsumed bytes (capped tail) instead of
        // replaying the full 256 KiB ring buffer on every send/wait call.
        const delta = ptySessionManager.consumeDelta(session);
        if (delta.byteLength > 0) {
          emitTerminal(
            slicePtyTailBytes(delta, MAX_PERSISTED_RAW_SNAPSHOT_BYTES),
          );
        }
      };

      // Reads the (internal) `exitedNaturally` field. The session stays
      // around after natural exit so `view`/`wait` can read final output,
      // but `send` has no live process to write to.
      const peekSessionExit = (
        s: PtySession,
      ): { exitCode: number | null } | null => {
        const internal = s as {
          exitedNaturally?: { exitCode: number | null } | null;
        };
        return internal.exitedNaturally ?? null;
      };

      // A dead terminal may still run: input is refused, never resent.
      const refusedSendError = (): ActionResult =>
        errorResult(`Input was not sent. ${TERMINAL_OUTCOME_UNKNOWN_ERROR}`);

      const exitedSendError = (
        sid: string,
        exited: { exitCode: number | null },
        during: boolean,
      ): ActionResult => ({
        result: {
          output: "",
          error: `Session ${sid} ${during ? "exited during send" : "has exited"} (exitCode=${exited.exitCode}). Use action=view to read final output, or start a new session via run_terminal_cmd.`,
          exited,
        },
      });

      type TerminalReviewState = {
        session: PtySession;
        lastActivityAt: number;
        snapshotByteLength: number;
        bufferTruncated: boolean;
        exited: { exitCode: number | null } | null;
      };

      const captureTerminalReviewState = (session: PtySession) => {
        const snapshot = ptySessionManager.snapshot(session);
        const cleanedOutput = stripAnsi(new TextDecoder().decode(snapshot));
        const outputComplete =
          !session.bufferTruncated &&
          cleanedOutput.length <= MAX_AUTO_REVIEW_TERMINAL_OUTPUT_CHARS;
        return {
          state: {
            session,
            lastActivityAt: session.lastActivityAt,
            snapshotByteLength: snapshot.byteLength,
            bufferTruncated: session.bufferTruncated,
            exited: peekSessionExit(session),
          } satisfies TerminalReviewState,
          recentOutput: cleanedOutput.slice(
            -MAX_AUTO_REVIEW_TERMINAL_OUTPUT_CHARS,
          ),
          outputComplete,
        };
      };

      const terminalStateChanged = (
        sessionIdToCheck: string,
        expected: TerminalReviewState,
      ): boolean => {
        const current = ptySessionManager.get(ptyScopeId, sessionIdToCheck);
        if (!current || current !== expected.session) return true;
        const currentExit = peekSessionExit(current);
        return (
          current.lastActivityAt !== expected.lastActivityAt ||
          ptySessionManager.snapshot(current).byteLength !==
            expected.snapshotByteLength ||
          current.bufferTruncated !== expected.bufferTruncated ||
          currentExit?.exitCode !== expected.exited?.exitCode
        );
      };

      const requestTerminalInteractionApproval = async ({
        target,
        session,
        action,
        inputToSend,
        translatedInput,
        reviewState,
        hostRisks,
      }: {
        target: string;
        session: PtySession;
        action: "send" | "kill";
        inputToSend?: string;
        translatedInput?: string;
        reviewState: ReturnType<typeof captureTerminalReviewState>;
        hostRisks?: HostCommandRisk[];
      }): Promise<{ denied: ActionResult } | { autoReviewed: boolean }> => {
        const hostCommandGuard = hostRisks?.length
          ? describeHostCommandRisks(hostRisks)
          : undefined;
        const requestApproval = hostCommandGuard
          ? (context.requestHostCommandApproval ?? context.requestToolApproval)
          : context.requestToolApproval;
        if (hostCommandGuard && !requestApproval) {
          return {
            denied: {
              result: {
                output: "",
                error: `${hostCommandGuard} Approval is unavailable in this run, so the input was not sent.`,
                approvalDenied: true,
              },
            },
          };
        }
        const approval =
          requestApproval &&
          (await ptySessionManager.holdOpenWhile(session, () =>
            requestApproval({
              toolCallId,
              toolName: "interact_terminal_session",
              operation: "terminal_interact",
              target,
              brief,
              autoReviewContext: {
                type: "terminal_interaction",
                interaction: target,
                action,
                sessionId: session.sessionId,
                ...(inputToSend === undefined ? {} : { input: inputToSend }),
                ...(translatedInput === undefined ? {} : { translatedInput }),
                originalCommand: session.originalCommand,
                ...(session.workingDirectory
                  ? { workingDirectory: session.workingDirectory }
                  : {}),
                recentOutput: reviewState.recentOutput,
                outputComplete: reviewState.outputComplete,
              },
              ...(hostCommandGuard
                ? {
                    hostCommandGuard,
                    hostRiskCategory: hostRisks?.[0].category,
                    hostRiskReason: hostRisks && getHostRiskReason(hostRisks),
                  }
                : {}),
            }),
          ));
        if (!approval || approval.approved) {
          return {
            autoReviewed:
              approval?.approved === true &&
              approval.approvalSource === "auto_review",
          };
        }
        return {
          denied: {
            result: {
              output: "",
              error: approval.reason,
              approvalDenied: true,
            },
          },
        };
      };

      const changedDuringAutoReviewError = (
        sid: string,
        attemptedAction: "send" | "kill",
      ): ActionResult =>
        errorResult(
          `Session ${sid} changed while HackerAI was reviewing the action. ${attemptedAction === "send" ? "The input was not sent." : "The session was not killed."} Use action=view to refresh the terminal state, then retry the exact interaction.`,
        );

      const getMatchingSessionSandbox = async (
        session: PtySession,
      ): Promise<{ sandbox: AnySandbox } | { error: ActionResult }> => {
        try {
          const { sandbox } = await getSandboxWithFallbackGuard({
            sandboxManager: context.sandboxManager,
          });
          if (
            getAgentApprovalSandboxIdentity(sandbox) !== session.sandboxIdentity
          ) {
            return {
              error: errorResult(
                "The selected sandbox no longer matches the sandbox that created this terminal session. The action was not run. Return to the original sandbox or start a new terminal session in the current sandbox.",
              ),
            };
          }
          return { sandbox: sandbox as AnySandbox };
        } catch (error) {
          return { error: errorResult(resolveToolErrorMessage(error)) };
        }
      };

      const verifySessionSandboxIdentity = async (
        session: PtySession,
      ): Promise<ActionResult | null> => {
        const result = await getMatchingSessionSandbox(session);
        return "error" in result ? result.error : null;
      };

      const sendInputToSession = async (
        session: PtySession,
        input: string,
      ): Promise<ActionResult | undefined> => {
        const getHostSendError = () => {
          if (session.sandboxIdentity === "e2b") return;
          if (abortSignal?.aborted) {
            return errorResult(
              "Input was not sent because the action was canceled.",
            );
          }
          if (ptySessionManager.get(ptyScopeId, sessionId) !== session) {
            return errorResult(
              `Session ${sessionId} is no longer active. Input was not sent.`,
            );
          }
        };
        const queuedSendError = getHostSendError();
        if (queuedSendError) return queuedSendError;

        // Fast-fail if the PTY already exited — otherwise sendInput on E2B
        // rejects with an opaque `[not_found] process with pid N not found`
        // that doesn't tell the model the session is dead.
        const priorExit =
          (await peekExited(session)) ?? peekSessionExit(session);
        if (priorExit && "outcomeUnknown" in priorExit)
          return refusedSendError();
        if (priorExit) return exitedSendError(sessionId, priorExit, false);

        const sessionSandbox = await getMatchingSessionSandbox(session);
        if ("error" in sessionSandbox) return sessionSandbox.error;

        // Translate and size-check before approval so the exact bounded action
        // reaching the reviewer is the action that can subsequently execute.
        const bytes = translateInput(input);
        if (bytes.byteLength > MAX_INPUT_BYTES_PER_SEND) {
          return errorResult(
            `Input exceeds MAX_INPUT_BYTES_PER_SEND=${MAX_INPUT_BYTES_PER_SEND} (got ${bytes.byteLength}).`,
          );
        }

        const translatedInput = new TextDecoder().decode(bytes);
        // Input typed into a shell on a user's machine is a command too. The
        // unsubmitted part of the line from earlier sends is classified with
        // it, so a command split across sends is still seen whole.
        const isHostSession = isCentrifugoSandbox(sessionSandbox.sandbox);
        const pending = pendingHostLines.get(session);
        const hostInput = isHostSession
          ? applyTerminalInput(pending?.line ?? "", translatedInput)
          : undefined;
        const hostCommandRisks = hostInput
          ? classifyHostCommand(hostInput.typed)
          : [];
        // A pending line kept only in part (over the cap, or after a send
        // whose delivery was not confirmed) cannot be checked in full, so
        // submitting it asks first. Editing it or discarding it (a lone
        // Ctrl-C) does not.
        if (hostInput && pending?.incomplete && hostInput.pendingSubmitted) {
          hostCommandRisks.push({
            category: "obfuscated_execution",
            label:
              "a terminal line that could not be reviewed in full before it is submitted",
          });
        }
        const reviewState = captureTerminalReviewState(session);
        const approvalResult = await requestTerminalInteractionApproval({
          target: formatTerminalInteraction({
            action: "send",
            sessionId,
            input,
          }),
          session,
          action: "send",
          inputToSend: input,
          translatedInput,
          reviewState,
          hostRisks: hostCommandRisks,
        });
        if ("denied" in approvalResult) return approvalResult.denied;

        const postApprovalSandbox = await getMatchingSessionSandbox(session);
        if ("error" in postApprovalSandbox) return postApprovalSandbox.error;
        // The shell may have exited while the approval was pending.
        const postApprovalExit =
          (await peekExited(session)) ?? peekSessionExit(session);
        const postApprovalSendError = getHostSendError();
        if (postApprovalSendError) return postApprovalSendError;

        if (
          approvalResult.autoReviewed &&
          terminalStateChanged(sessionId, reviewState.state)
        ) {
          return changedDuringAutoReviewError(sessionId, "send");
        }

        if (postApprovalExit && "outcomeUnknown" in postApprovalExit)
          return refusedSendError();
        if (postApprovalExit)
          return exitedSendError(sessionId, postApprovalExit, false);

        emitPriorContext(session);

        // Tmux key names (C-c, Up, Enter, ...) were translated before review;
        // raw text has a trailing newline normalized to CR for submission.
        try {
          await session.handle.sendInput(bytes, abortSignal);
          if (hostInput)
            pendingHostLines.set(session, {
              line: hostInput.pendingLine,
              // Once incomplete, a line stays so until it is submitted or
              // discarded: shortening it does not bring back what was lost.
              incomplete:
                hostInput.pendingTruncated ||
                (!!pending?.incomplete &&
                  !hostInput.pendingSubmitted &&
                  !hostInput.pendingDiscarded),
            });
        } catch (err) {
          if (err instanceof TerminalInputCanceledError)
            return errorResult(err.message);
          // The bytes may have reached the shell even though the send
          // failed, so the pending line is unknown from here on.
          if (hostInput)
            pendingHostLines.set(session, {
              line: hostInput.pendingLine,
              incomplete: true,
            });
          if (err instanceof TerminalInputRefusedError)
            return refusedSendError();
          // sendInput may have raced with a natural exit between the
          // pre-check and now — surface that explicitly when it's the cause.
          const raceExit =
            (await peekExited(session)) ?? peekSessionExit(session);
          // Delivery is unconfirmed: the input may already have run.
          if (raceExit && "outcomeUnknown" in raceExit)
            return {
              result: {
                output: "",
                executionOutcome: "unknown",
                error: `Input delivery was not confirmed. ${TERMINAL_OUTCOME_UNKNOWN_ERROR}`,
              },
            };
          if (raceExit) return exitedSendError(sessionId, raceExit, true);
          return errorResult(
            `Failed to send input: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
        session.lastActivityAt = Date.now();
      };

      // ─── Handler: send ─────────────────────────────────────────────────────
      const handleSend = async (): Promise<ActionResult> => {
        if (input === undefined || input.length === 0) {
          return errorResult(
            'action=send requires `input`. To submit just Enter (e.g. to terminate a Python multi-line block or accept a default prompt), pass input="Enter" or input="\\n".',
          );
        }
        const lookup = getSessionOrError("send", sessionId);
        if ("error" in lookup) return lookup.error;
        const { session } = lookup;
        if (session.kind === "command") {
          return errorResult(
            `Session ${sessionId} belongs to a non-interactive command and does not accept input. Use action=wait, view, or kill.`,
          );
        }

        const sendError =
          session.sandboxIdentity === "e2b"
            ? await sendInputToSession(session, input)
            : await inHostSendOrder(session, () =>
                sendInputToSession(session, input),
              );
        if (sendError) return sendError;

        // Capture the immediate response chunk — prompts that echo a reply
        // ("Hello, X!") show up here. Use action=wait for processes that
        // take longer to respond.
        const delta = await measureTerminalWait(() =>
          waitForOutput(
            session,
            SEND_IMMEDIATE_OUTPUT_WINDOW_MS,
            abortSignal,
            emitTerminal,
            (s) => ptySessionManager.consumeDelta(s),
          ),
        );
        await drainEmitQueue();
        const snapshots = await getSessionSnapshots(
          ptySessionManager,
          session,
          buildPtyParserLogContext(session.sessionId),
          context.redactSavedLoginText,
        );
        return {
          result: {
            ...terminalOutputFields(
              new TextDecoder().decode(delta),
              context.redactSavedLoginText,
            ),
            sessionSnapshot: snapshots.cleaned,
            ...(snapshots.raw !== undefined
              ? { rawSnapshot: snapshots.raw }
              : {}),
            ...(session.bufferTruncated ? { bufferTruncated: true } : {}),
            // The terminal may have ended, or lost its outcome, during the
            // wait; a still-active terminal adds nothing.
            ...terminalExitFields(await peekExited(session)),
          },
        };
      };

      // ─── Handler: wait ─────────────────────────────────────────────────────
      const handleWait = async (): Promise<ActionResult> => {
        const lookup = getSessionOrError("wait", sessionId);
        if ("error" in lookup) return lookup.error;
        const { session } = lookup;

        emitPriorContext(session);

        const alreadyExited = await peekExited(session);
        const delta = await measureTerminalWait(() =>
          waitForOutput(
            session,
            timeoutMs,
            abortSignal,
            emitTerminal,
            (s) => ptySessionManager.consumeDelta(s),
            { quietMs: WAIT_QUIET_WINDOW_MS },
          ),
        );
        await drainEmitQueue();
        const snapshots = await getSessionSnapshots(
          ptySessionManager,
          session,
          buildPtyParserLogContext(session.sessionId),
          context.redactSavedLoginText,
        );
        const exited = alreadyExited ?? (await peekExited(session));
        const out: Record<string, unknown> = {
          ...terminalOutputFields(
            new TextDecoder().decode(delta),
            context.redactSavedLoginText,
          ),
          sessionSnapshot: snapshots.cleaned,
          ...(snapshots.raw !== undefined
            ? { rawSnapshot: snapshots.raw }
            : {}),
        };
        if (session.bufferTruncated) out.bufferTruncated = true;
        Object.assign(out, terminalExitFields(exited));
        return { result: out };
      };

      // ─── Handler: view ─────────────────────────────────────────────────────
      const handleView = async (): Promise<ActionResult> => {
        const lookup = getSessionOrError("view", sessionId);
        if ("error" in lookup) return lookup.error;
        const { session } = lookup;

        const snapshot = ptySessionManager.snapshot(session);
        const rawText = new TextDecoder().decode(snapshot);
        const redactedRaw = context.redactSavedLoginText
          ? context.redactSavedLoginText(rawText)
          : rawText;
        const persistedRaw = formatPersistedRawSnapshot(redactedRaw);
        return {
          result: {
            ...terminalOutputFields(redactedRaw, context.redactSavedLoginText),
            // A finished command's lines end without a carriage return, which
            // a drawn screen indents step by step. Like its saved record, it
            // is shown as plain output.
            ...(!justFinished && {
              sessionSnapshot: await cleanPtyForUI(
                rawText,
                buildPtyParserLogContext(session.sessionId),
                context.redactSavedLoginText,
              ),
              ...(persistedRaw !== undefined && { rawSnapshot: persistedRaw }),
            }),
            ...(session.bufferTruncated ? { bufferTruncated: true } : {}),
            ...terminalExitFields(
              (await peekExited(session)) ?? peekSessionExit(session),
            ),
          },
        };
      };

      // ─── Handler: kill ─────────────────────────────────────────────────────
      const handleKill = async (): Promise<ActionResult> => {
        const lookup = getSessionOrError("kill", sessionId);
        if ("error" in lookup) return lookup.error;
        const { session } = lookup;

        const sandboxMismatch = await verifySessionSandboxIdentity(session);
        if (sandboxMismatch) return sandboxMismatch;

        const reviewState = captureTerminalReviewState(session);
        const approvalResult = await requestTerminalInteractionApproval({
          target: formatTerminalInteraction({ action: "kill", sessionId }),
          session,
          action: "kill",
          reviewState,
        });
        if ("denied" in approvalResult) return approvalResult.denied;

        const postApprovalSandboxMismatch =
          await verifySessionSandboxIdentity(session);
        if (postApprovalSandboxMismatch) return postApprovalSandboxMismatch;
        if (
          approvalResult.autoReviewed &&
          terminalStateChanged(sessionId, reviewState.state)
        ) {
          return changedDuringAutoReviewError(sessionId, "kill");
        }

        // Skip the snapshot dump — the user already saw the final state via
        // prior view/wait/send blocks; a one-line confirmation reads cleaner
        // in both the agent transcript and the sidebar.
        const exitPromise = session.handle.exited;
        try {
          await ptySessionManager.close(ptyScopeId, session.sessionId);
        } catch (err) {
          const retained = ptySessionManager.get(ptyScopeId, session.sessionId);
          return errorResult(
            `Failed to kill session ${sessionId}: ${err instanceof Error ? err.message : String(err)}. ${retained ? "The session was retained so cleanup can be retried." : "The bounded cleanup limit was reached, so local session tracking was removed."}`,
          );
        }
        const exit = await exitPromise.catch(() => ({ exitCode: null }));
        if ("outcomeUnknown" in exit)
          return {
            result: {
              output: "Kill was requested, but no exit was confirmed.",
              exitCode: null,
              ...terminalExitFields(exit),
            },
          };
        return {
          result: {
            output:
              session.kind === "pty"
                ? "Successfully killed interactive shell."
                : "Successfully killed non-interactive command session.",
            exitCode: exit.exitCode,
          },
        };
      };

      // ─── Dispatch ──────────────────────────────────────────────────────────
      const handlers: Record<string, () => Promise<ActionResult>> = {
        send: handleSend,
        wait: handleWait,
        view: handleView,
        kill: handleKill,
      };

      const waitBeforeRequest = async (): Promise<ActionResult | undefined> => {
        try {
          await ptySessionManager.waitForLateSaves(ptyScopeId, abortSignal);
        } catch (error) {
          if (!(error instanceof StoppedBeforeRequestError)) throw error;
          return errorResult(
            `The ${action} was canceled because the run was stopped. Nothing was sent to the terminal.`,
          );
        }
      };

      // Nothing is left to wait for once the command has finished.
      const handler = justFinished ? handleView : handlers[action];
      // Historical records are evidence only: never adopt their PIDs, replay
      // commands, or perform send/kill without a live handle.
      if (!ptySessionManager.get(ptyScopeId, sessionId) && !justFinished) {
        if (
          await ptySessionManager.waitForPendingRecord(ptyScopeId, sessionId)
        ) {
          return {
            result: {
              session: sessionId,
              resumable: false,
              recordPersistencePending: true,
              output:
                "The execution record is still being saved. Use view or wait with this same session ID again to inspect it; do not rerun the command just because its record is pending.",
              ...(action === "send" || action === "kill"
                ? {
                    error:
                      "The requested action was not performed because no live session is available.",
                  }
                : {}),
            },
          };
        }
        const stopped = await waitBeforeRequest();
        if (stopped) return stopped;
        try {
          const { sandbox } = await getSandboxWithFallbackGuard({
            sandboxManager: context.sandboxManager,
          });
          const store = createTerminalRecordStore(
            sandbox as AnySandbox,
            context.userID,
            ptyScopeId,
            context.triggerRunId,
          );
          const record = await store.read(sessionId);
          if (record) {
            return {
              result: {
                ...terminalExecutionProvenance(
                  getAgentApprovalSandboxIdentity(sandbox),
                  record.workingDirectory,
                ),
                session: sessionId,
                recordPath: store.pathFor(sessionId),
                recovered: true,
                resumable: false,
                status: record.status === "running" ? "unknown" : record.status,
                lastRecordedStatus: record.status,
                exitCode: record.exitCode,
                exitReason: record.exitReason,
                sandboxInstance: record.sandboxInstance,
                updatedAt: record.updatedAt,
                ...terminalOutputFields(
                  record.output,
                  context.redactSavedLoginText,
                ),
                outputTruncated: record.outputTruncated,
                ...(record.outputIncomplete && {
                  outputIncomplete: true as const,
                  warning: TERMINAL_OUTPUT_INCOMPLETE_ERROR,
                }),
                artifactPaths: record.artifactPaths,
                note: "Historical execution record from the sandbox. No live handle is available. Inspect saved output and artifacts before deciding whether any work remains; this record does not authorize adopting a PID or automatically rerunning the command.",
                ...(action === "send" || action === "kill"
                  ? {
                      error:
                        "The requested action was not performed because this is a historical record, not a live session.",
                    }
                  : {}),
              },
            };
          }
        } catch {
          /* Fall through to the normal missing-session result. */
        }
      }
      if (handler) {
        const session =
          ptySessionManager.get(ptyScopeId, sessionId) ?? justFinished;
        if (action === "send" || action === "kill") {
          const stopped = await waitBeforeRequest();
          if (stopped) return stopped;
        }
        const result = await handler();
        if (session) {
          // The save of a command that just finished is already on its way.
          if (!justFinished) await ptySessionManager.checkpoint(session);
          // The outcome can become unknown during the checkpoint wait: report
          // it now, not on the next call. A running terminal is unchanged.
          // A result that already reports it, or any error such as a refused
          // send, keeps its own more specific message.
          const exitedNow = await peekExited(session);
          if (
            (exitedNow?.outcomeUnknown || exitedNow?.outputIncomplete) &&
            !("executionOutcome" in result.result) &&
            !("outputIncomplete" in result.result) &&
            result.result.error === undefined
          )
            Object.assign(result.result, terminalExitFields(exitedNow));
          // Said once, on the first result that is not itself an error.
          if (
            session.outputGapUnreported &&
            result.result.error === undefined
          ) {
            session.outputGapUnreported = false;
            result.result.warning = TERMINAL_OUTPUT_GAP_WARNING;
          }
          Object.assign(
            result.result,
            terminalExecutionProvenance(
              session.sandboxIdentity,
              session.workingDirectory,
            ),
          );
          result.result.session = sessionId;
          if (!justFinished) {
            if (session.recordPath)
              result.result.recordPath = session.recordPath;
            Object.assign(
              result.result,
              terminalRecordPersistenceFields(session),
            );
          }
        }
        return result;
      }

      return errorResult(`Unknown action: ${action}`);
    },
    // The model only needs cleaned output and structural fields. Keep timing
    // in diagnostics and rawSnapshot in the persisted result for xterm replay.
    toModelOutput({ output }) {
      if (typeof output !== "object" || output === null) {
        return { type: "text", value: String(output ?? "") };
      }
      const result = (output as { result?: unknown }).result;
      if (typeof result !== "object" || result === null) {
        return { type: "text", value: JSON.stringify(output) };
      }
      const rest = terminalModelResult(result as Record<string, unknown>);
      return { type: "text", value: JSON.stringify({ result: rest }) };
    },
  });
  return {
    ...terminalTool,
    execute: withTerminalCallTiming(
      context,
      "interact_terminal_session",
      async (
        input: Parameters<NonNullable<typeof terminalTool.execute>>[0],
        options,
      ) =>
        // Terminal tools return one result, never an AsyncIterable.
        (await terminalTool.execute!(input, options)) as {
          result: Record<string, unknown>;
        },
    ),
  };
};
