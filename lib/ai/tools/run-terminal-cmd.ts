import { STOP_UNCONFIRMED_MESSAGE } from "@/lib/analytics/desktop-invocation-rejection-diagnostics";
import { withTerminalScratch } from "./utils/terminal-scratch";
import { verifiedProjectBuildCleanup } from "./utils/project-build-cleanup";
import { withTerminalCallTiming } from "./utils/terminal-call-timing";
import { trackForegroundCommand } from "./utils/foreground-commands";
import { tool, type Tool } from "ai";
import { CommandExitError } from "@e2b/code-interpreter";
import { randomUUID } from "crypto";
import type {
  AgentAutoReviewTerminalInspection,
  SandboxReadinessFailureReason,
  ToolContext,
} from "@/types";
import { createTerminalHandler } from "@/lib/utils/terminal-executor";
import { abortableDelay } from "@/lib/utils/abortable-delay";
import {
  SAVED_TERMINAL_OUTPUT_MAX_TOKENS,
  TIMEOUT_MESSAGE,
} from "@/lib/token-utils";
import { saveTruncatedOutput } from "./utils/terminal-output-saver";
import { terminalExecutionProvenance } from "./utils/terminal-execution-provenance";
import { BackgroundProcessTracker } from "./utils/background-process-tracker";
import {
  formatCloudBackgroundCapReached,
  formatCloudBackgroundStarted,
  newCloudBackgroundId,
  startCloudBackgroundProcess,
} from "./utils/cloud-background-processes";
import { terminateProcessReliably } from "./utils/process-termination";
import { retryWithBackoff } from "./utils/retry-with-backoff";
import {
  waitForSandboxReady,
  classifySandboxReadinessFailureReason,
  invalidateSandboxReadiness,
  isSandboxRecentlyReady,
  markSandboxReady,
  observeSandboxResourceFailure,
  observeSandboxRecovery,
  observeTerminalTimeoutRecovery,
  withConnectedSandboxHealthMonitoring,
} from "./utils/sandbox-health";
import {
  isE2BPermanentError,
  isE2BSandboxUnavailableError,
  SandboxUnreachableError,
} from "./utils/e2b-errors";
import {
  isCloudSandbox,
  isE2BSandbox,
  isCentrifugoSandbox,
} from "./utils/sandbox-types";
import {
  buildSandboxCommandOptions,
  augmentCommandPath,
} from "./utils/sandbox-command-options";
import { createE2BPtyHandle } from "./utils/e2b-pty-adapter";
import { TerminalInputCanceledError } from "./utils/pty-exited-promise";
import {
  createCommandSessionHandle,
  type CommandSessionHandle,
} from "./utils/command-session-handle";
import {
  DEFAULT_PTY_COLS,
  DEFAULT_PTY_ROWS,
  StoppedBeforeRequestError,
  terminalRecordPersistenceFields,
  type PtySession,
} from "./utils/pty-session-manager";
import {
  getSessionSnapshots,
  type PtyParserLogContext,
} from "./utils/pty-output-formatter";
import {
  getSandboxWithFallbackGuard,
  getAgentApprovalSandboxIdentity,
  resolveToolErrorMessage,
} from "./utils/sandbox-fallback";
import {
  classifyHostCommand,
  getHostRiskReason,
  describeHostCommandRisks,
} from "./utils/host-command-guard";
import {
  waitForOutput,
  terminalModelResult,
  terminalOutputFields,
  peekExited,
  terminalExitFields,
  TERMINAL_OUTCOME_UNKNOWN_ERROR,
} from "./utils/pty-wait-utils";
import {
  captureAgentBrowserUsage,
  getAgentBrowserRuntimeEnv,
  detectAgentBrowserUsage,
} from "./utils/agent-browser-usage";
import { AGENT_BROWSER_IDLE_TIMEOUT_MS } from "./utils/agent-browser-runtime";
import { captureAgentBrowserOpenFailure } from "./utils/agent-browser-open-failure";
import {
  createRunTerminalCmdToolSchema,
  MAX_CLOUD_BACKGROUND_PROCESSES,
  RUN_TERMINAL_DEFAULT_STREAM_TIMEOUT_SECONDS,
  RUN_TERMINAL_MAX_TIMEOUT_SECONDS,
} from "./schemas";
import { withE2BSandboxLeaseHeartbeat } from "./utils/sandbox";
import { CLOUD_COOLDOWN_BASE_MS } from "./utils/cloud-acquisition-budget";
import { describeCloudUnavailability } from "./utils/cloud-unavailability-message";
import {
  collectAgentAutoReviewTerminalInspection,
  getAgentAutoReviewInspectionKind,
  terminalInspectionMatches,
} from "@/lib/chat/agent-auto-review-evidence";
import {
  hasUnknownExecutionOutcome,
  isLocalCommandRelayUnsubscribedError,
  isLocalCommandDispatchError,
} from "./utils/local-sandbox-errors";
import {
  createTerminalRecordStore,
  terminalSandboxInstance,
} from "./utils/terminal-execution-record";
import type { AnySandbox } from "@/types";
import type { Sandbox } from "@e2b/code-interpreter";
import { phLogger } from "@/lib/posthog/server";

const DEFAULT_STREAM_TIMEOUT_SECONDS =
  RUN_TERMINAL_DEFAULT_STREAM_TIMEOUT_SECONDS;

const MAX_TIMEOUT_SECONDS = RUN_TERMINAL_MAX_TIMEOUT_SECONDS;
// Once an interactive PTY emits its first bytes, treat `quietMs` of silence
// as "settled" (prompt drew, REPL banner finished, etc.). Lets `bash`/`python3`
// return in ~half a second instead of blocking the user-supplied timeout
// ceiling. The agent can follow up with action=wait/send.
const INTERACTIVE_QUIET_WINDOW_MS = 500;
// A local sandbox stays unavailable for the run; cloud managers report a
// cooldown or a disabled reason instead and never suggest deleting the workspace.
const LOCAL_SANDBOX_UNAVAILABLE_ERROR =
  "Sandbox is unavailable after repeated health check failures. Do NOT retry any terminal or sandbox commands. Inform the user that the sandbox could not be reached and suggest they wait a moment and try a new run. If the issue persists, contact HackerAI support.";
const READINESS_RECONNECT_FAILED =
  "The sandbox did not respond to its readiness check or to a reconnect. ";
const getTerminalProcessStatus = (
  result: Record<string, unknown>,
): string | undefined => {
  // A session whose outcome is unknown may or may not still be running.
  if (result.executionOutcome === "unknown") return "Process outcome unknown";

  if (result.processStarted === true && typeof result.exitCode === "number") {
    return `Process exited with code ${result.exitCode}`;
  }

  if (
    typeof result.exited === "object" &&
    result.exited !== null &&
    typeof (result.exited as { exitCode?: unknown }).exitCode === "number"
  ) {
    return `Process exited with code ${(result.exited as { exitCode: number }).exitCode}${result.outputIncomplete === true ? "; its output may be incomplete" : ""}`;
  }

  if (typeof result.session === "string" && result.session) {
    return `Process running with session ID ${result.session}`;
  }

  return undefined;
};

type TerminalCommandResult = { result: Record<string, unknown> };

type RunTerminalCmdInput = {
  temporary_directory?: boolean;
  command: string;
  brief?: string;
  justification?: string;
  prefix_rule?: string[];
  is_background: boolean;
  timeout?: number;
  interactive: boolean;
};

const isPreDispatchSandboxUnavailableError = (error: unknown): boolean =>
  isE2BSandboxUnavailableError(error) ||
  (error instanceof Error &&
    (error.name === "NotFoundError" ||
      error.message.includes("not running anymore") ||
      error.message.includes("Sandbox not found")));

class CachedReadinessPreDispatchError extends Error {
  constructor(readonly causeError: unknown) {
    super("Cached sandbox became unavailable before command dispatch");
    this.name = "CachedReadinessPreDispatchError";
  }
}

export const createRunTerminalCmd = (context: ToolContext) => {
  const {
    sandboxManager,
    writer,
    backgroundProcessTracker,
    ptySessionManager,
    chatId,
  } = context;
  const ptyScopeId = context.ptyScopeId ?? chatId;
  const executionRecord = (sandbox: AnySandbox, command: string) => ({
    ...createTerminalRecordStore(
      sandbox,
      context.userID,
      ptyScopeId,
      context.triggerRunId,
    ),
    sandboxInstance: terminalSandboxInstance(sandbox),
    artifactPaths: BackgroundProcessTracker.extractOutputFiles(command),
  });
  /** Without a wait for the record, its state is unknown: say nothing of it. */
  const recoveryFields = (
    session: PtySession | null,
    waitedForRecord = true,
  ) =>
    session
      ? {
          ...terminalExecutionProvenance(
            session.sandboxIdentity,
            session.workingDirectory,
          ),
          session: session.sessionId,
          ...(waitedForRecord && session.recordPath
            ? { recordPath: session.recordPath }
            : {}),
          ...(session.outputPath ? { outputPath: session.outputPath } : {}),
          ...(waitedForRecord ? terminalRecordPersistenceFields(session) : {}),
        }
      : {};
  const measureTerminalWait = <T>(operation: () => Promise<T>): Promise<T> =>
    context.measureAgentActiveTime
      ? context.measureAgentActiveTime("terminal_wait", operation)
      : operation();
  const measureSandboxRecovery = <T>(
    operation: () => Promise<T>,
  ): Promise<T> =>
    context.measureAgentActiveTime
      ? context.measureAgentActiveTime("sandbox_recovery", operation)
      : operation();
  const buildTerminalLogContext = (): Pick<
    PtyParserLogContext,
    "service" | "environment" | "request_id" | "trigger_run_id"
  > => ({
    service: context.triggerRunId ? "agent-long" : "chat-handler",
    environment:
      process.env.TRIGGER_ENV ??
      process.env.VERCEL_ENV ??
      process.env.NODE_ENV ??
      "unknown",
    request_id: context.triggerRunId ?? process.env.VERCEL_REQUEST_ID ?? null,
    trigger_run_id: context.triggerRunId ?? null,
  });
  const buildPtyParserLogContext = (
    sessionId: string,
  ): PtyParserLogContext => ({
    ...buildTerminalLogContext(),
    chat_id: context.chatId,
    user_id: context.userID,
    session_id: sessionId,
    log_budget: context.ptyParserLogBudget,
  });
  const buildTerminalOutputPersistenceTelemetry = () => ({
    service: context.triggerRunId
      ? ("agent-long" as const)
      : ("chat-handler" as const),
    environment:
      process.env.TRIGGER_ENV ??
      process.env.VERCEL_ENV ??
      process.env.NODE_ENV ??
      "unknown",
    requestId: context.triggerRunId ?? process.env.VERCEL_REQUEST_ID ?? null,
    triggerRunId: context.triggerRunId ?? null,
    chatId: context.chatId,
    userId: context.userID,
  });
  const logSandboxReadinessRecovery = (args: {
    level: "info" | "warn" | "error";
    outcome: "started" | "reconnected" | "failed" | "skipped_unavailable";
    sandboxId?: string;
    initialFailureReason: SandboxReadinessFailureReason;
    finalFailureReason?: SandboxReadinessFailureReason;
  }): void => {
    const payload = JSON.stringify({
      timestamp: new Date().toISOString(),
      level: args.level,
      event: "e2b_sandbox_readiness_recovery",
      ...buildTerminalLogContext(),
      chat_id: context.chatId,
      user_id: context.userID,
      subscription: context.subscription ?? "unknown",
      sandbox_id: args.sandboxId ?? null,
      outcome: args.outcome,
      initial_failure_reason: args.initialFailureReason,
      final_failure_reason: args.finalFailureReason ?? null,
    });
    if (args.level === "error") console.error(payload);
    else if (args.level === "warn") console.warn(payload);
    else console.info(payload);
  };
  const connectedFullAccess =
    !!context.requestHostCommandApproval &&
    !context.requestToolApproval &&
    sandboxManager?.getEffectivePreference?.() !== "e2b";
  const runTerminalCmdTool = createRunTerminalCmdToolSchema({
    approvalGated: !!context.requestToolApproval,
    connectedFullAccess,
    modelName: context.getCurrentModelName?.() ?? context.modelName,
    // Guidance follows the selected sandbox. Execution checks the acquired
    // sandbox, so a local-to-cloud fallback still detaches cloud services.
    // Benchmark harnesses build tools before attaching a sandbox manager.
    cloudBackgroundServices:
      sandboxManager?.getEffectivePreference?.() === "e2b",
    // Mode-specific fields normalize to the same execution input below.
  }) as unknown as Tool<RunTerminalCmdInput, unknown>;

  const prepareBrowserEnv = async (
    sandbox: AnySandbox,
    command: string,
    interactiveShell = false,
  ): Promise<Record<string, string> | undefined> => {
    const env = getAgentBrowserRuntimeEnv(command);
    // An ordinary script can outlive this step and run during a later
    // takeover. Install the guard before dispatch, even on the first command.
    const scoped = context.browserSessions?.hasHandoffScope();
    if (!env && !scoped && !(interactiveShell && context.browserSessions))
      return undefined;
    const sessionEnv = await context.browserSessions?.prepare(
      sandbox,
      interactiveShell
        ? "interactive_shell"
        : env
          ? "recognized_browser_command"
          : "gate_only",
    );
    if (scoped && !sessionEnv?.PATH)
      throw new Error("Browser command gate path is missing.");
    return {
      AGENT_BROWSER_IDLE_TIMEOUT_MS: String(AGENT_BROWSER_IDLE_TIMEOUT_MS),
      ...env,
      ...sessionEnv,
    };
  };

  const withBrowserGatePath = (
    command: string,
    browserEnv: Record<string, string> | undefined,
  ) => {
    const path = browserEnv?.PATH;
    if (!path) return command;
    const gateBin = path.split(":", 1)[0];
    if (!/^\/tmp\/hackerai-browser-[a-f0-9]{24}\/bin$/.test(gateBin))
      throw new Error("Browser command gate path is invalid.");
    // E2B's command shell restores its own PATH after applying envs. Source
    // the command guard and export PATH inside it, including for later PTY
    // input and nested Bash scripts.
    const guard = `${gateBin}/../guard.sh`;
    return `source ${guard} || exit 75; export BASH_ENV=${guard} PATH=${gateBin}:"$PATH"; ${command}`;
  };

  const terminalTool = tool({
    ...runTerminalCmdTool,
    execute: async (
      {
        command,
        temporary_directory,
        brief,
        justification,
        prefix_rule,
        is_background,
        timeout,
        interactive,
      }: RunTerminalCmdInput,
      { toolCallId, abortSignal },
    ) => {
      if (
        connectedFullAccess &&
        !temporary_directory &&
        /\$\{?HACKERAI_SCRATCH\b/.test(command)
      ) {
        return {
          result: {
            output: "",
            exitCode: 1,
            error:
              "HACKERAI_SCRATCH requires temporary_directory=true. The command was not run.",
          },
        };
      }
      if (
        temporary_directory &&
        (interactive || is_background || !connectedFullAccess)
      ) {
        return {
          result: {
            output: "",
            exitCode: 1,
            error:
              "A temporary directory requires a foreground, non-interactive Full access command on a connected machine.",
          },
        };
      }
      // PTY geometry is fixed server-side (DEFAULT_PTY_COLS / DEFAULT_PTY_ROWS).
      // The model intentionally has no knob for this — a terminal size should
      // match a real display, not a model-chosen value. UIs that render the
      // PTY can call `PtyHandle.resize()` directly.
      const cols = DEFAULT_PTY_COLS;
      const rows = DEFAULT_PTY_ROWS;

      // Helper: emit a raw-byte chunk to the UI terminal stream.
      // The `data-terminal` part shape in `UIMessageStreamWriter` only types
      // the minimal `{terminal, toolCallId}` fields, but the frontend
      // (`TerminalToolHandler`/`ComputerSidebar`) reads the extra `action`
      // and `session` fields at runtime. This cast is intentional — keep
      // the minimal typed surface while carrying the extra metadata.
      //
      // To keep emitTerminal fire-and-forget from sync onData callbacks while
      // preserving FIFO order of writer.write, we chain the write calls
      // through a per-invocation promise queue. Raw bytes are sent during
      // streaming; sessionSnapshot in the result is cleaned via xterm headless.
      //
      // `activePtySessionId` tracks the session id that should be attached
      // to data-terminal events. For interactive exec the id is only known
      // AFTER create, so the exec branch updates it before emitting anything.
      // Send raw bytes during streaming - sessionSnapshot in result is cleaned
      let activePtySessionId: string | undefined;
      let emitQueue: Promise<void> = Promise.resolve();
      const emitTerminal = (bytes: Uint8Array): void => {
        const emitSessionId = activePtySessionId;
        emitQueue = emitQueue
          .then(() => {
            const text = new TextDecoder().decode(bytes);
            writer.write({
              type: "data-terminal",
              id: `pty-${toolCallId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
              data: {
                terminal: text,
                toolCallId,
                action: "exec",
                session: emitSessionId,
              } as unknown as { terminal: string; toolCallId: string },
            });
          })
          .catch((err) =>
            console.error("[run-terminal-cmd] emitTerminal failed:", err),
          );
      };
      const drainEmitQueue = () => emitQueue;

      // An earlier result may have left its save open. See waitForLateSaves.
      try {
        await ptySessionManager.waitForLateSaves(ptyScopeId, abortSignal);
      } catch (error) {
        if (!(error instanceof StoppedBeforeRequestError)) throw error;
        return {
          result: {
            output: "",
            exitCode: 130,
            error: "Command execution aborted by user",
          },
        };
      }

      // Calculate effective stream timeout (capped at MAX_TIMEOUT_SECONDS)
      // This controls how long we wait for output, not how long the command runs
      const effectiveStreamTimeout = Math.min(
        timeout ?? DEFAULT_STREAM_TIMEOUT_SECONDS,
        MAX_TIMEOUT_SECONDS,
      );

      let terminalInspection: AgentAutoReviewTerminalInspection | undefined;
      const inspectionKind = context.autoReviewEvidenceEnabled
        ? getAgentAutoReviewInspectionKind(command)
        : null;
      if (inspectionKind) {
        try {
          const { sandbox } = await getSandboxWithFallbackGuard({
            sandboxManager,
          });
          terminalInspection = await collectAgentAutoReviewTerminalInspection({
            command,
            sandbox,
          });
        } catch (error) {
          console.warn({
            timestamp: new Date().toISOString(),
            level: "warn",
            event: "agent_auto_review_inspection_failed",
            service: "agent",
            environment:
              process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? "unknown",
            tool_call_id: toolCallId,
            inspection_kind: inspectionKind,
            failure_class: error instanceof Error ? error.name : typeof error,
          });
          terminalInspection = {
            kind: inspectionKind,
            status: "unresolved" as const,
            reason: "inspection_failed" as const,
          };
        }
      }

      // On a user's machine (Desktop or Remote Control), flagged commands need
      // a person's approval in every permission mode, Full access included.
      // The isolated cloud sandbox keeps its existing behavior. With a cloud
      // preference the sandbox is not acquired here, so a flagged command does
      // not provision one early; the execution check below still refuses a
      // connected machine that was not reviewed.
      const hostCommandRisks = classifyHostCommand(command);
      let hostCommandGuard: string | undefined;
      let verifiedCleanup: { sandbox: AnySandbox; root: string } | undefined;
      if (
        hostCommandRisks.length > 0 &&
        sandboxManager?.getEffectivePreference?.() !== "e2b"
      ) {
        try {
          const { sandbox } = await getSandboxWithFallbackGuard({
            sandboxManager,
          });
          if (isCentrifugoSandbox(sandbox)) {
            // Full access has only the host requester. Keep ordinary approval
            // modes and interactive shells on their existing review paths.
            const root =
              !context.requestToolApproval &&
              context.requestHostCommandApproval &&
              !interactive &&
              !is_background &&
              hostCommandRisks.length === 1 &&
              hostCommandRisks[0].category === "destructive"
                ? await verifiedProjectBuildCleanup(
                    command,
                    sandbox,
                    abortSignal,
                  )
                : undefined;
            if (root) verifiedCleanup = { sandbox, root };
            else hostCommandGuard = describeHostCommandRisks(hostCommandRisks);
          }
        } catch (error) {
          return {
            result: {
              output: "",
              exitCode: 1,
              error: resolveToolErrorMessage(error),
            },
          };
        }
      }
      const requestApproval = hostCommandGuard
        ? (context.requestHostCommandApproval ?? context.requestToolApproval)
        : context.requestToolApproval;
      if (hostCommandGuard && !requestApproval) {
        return {
          result: {
            output: "",
            exitCode: 1,
            error: `${hostCommandGuard} Approval is unavailable in this run, so the command was not run.`,
            approvalDenied: true,
          },
        };
      }

      const approval = await requestApproval?.({
        toolCallId,
        toolName: "run_terminal_cmd",
        operation: "terminal_execute",
        target: command,
        brief,
        justification,
        prefixRule: prefix_rule,
        autoReviewContext: {
          type: "terminal_command",
          command,
          ...(terminalInspection ? { inspection: terminalInspection } : {}),
        },
        ...(hostCommandGuard
          ? {
              hostCommandGuard,
              hostRiskCategory: hostCommandRisks[0].category,
              hostRiskReason: getHostRiskReason(hostCommandRisks),
            }
          : {}),
      });
      if (approval && !approval.approved) {
        return {
          result: {
            output: "",
            exitCode: 1,
            error: approval.reason,
            approvalDenied: true,
          },
        };
      }
      const approvedSandboxIdentity = approval?.approved
        ? approval.sandboxIdentity
        : undefined;
      let terminalInspectionRevalidated = false;
      const getApprovedExecutionSandbox = async () => {
        const result = await getSandboxWithFallbackGuard({
          sandboxManager,
          expectedSandboxIdentity: approvedSandboxIdentity,
        });
        if (verifiedCleanup) {
          if (
            result.sandbox !== verifiedCleanup.sandbox ||
            !isCentrifugoSandbox(result.sandbox) ||
            result.sandbox.getWorkingDirectory() !== verifiedCleanup.root
          ) {
            throw new Error(
              "The project changed during the build output check. The command was not run. Retry it in the selected project.",
            );
          }
        } else if (
          hostCommandRisks.length > 0 &&
          !hostCommandGuard &&
          isCentrifugoSandbox(result.sandbox)
        ) {
          throw new Error(
            "The sandbox changed to a connected machine after this command was checked. The command was not run. Retry it so it can be reviewed.",
          );
        }
        if (
          approval?.approved &&
          approval.approvalSource === "auto_review" &&
          terminalInspection?.status === "resolved" &&
          !terminalInspectionRevalidated
        ) {
          const currentInspection =
            await collectAgentAutoReviewTerminalInspection({
              command,
              sandbox: result.sandbox,
            });
          if (
            !terminalInspectionMatches({
              reviewed: terminalInspection,
              current: currentInspection,
            })
          ) {
            throw new Error(
              "The command's inspected files changed after automatic review. The command was not run. Retry it so the current action can be reviewed.",
            );
          }
          terminalInspectionRevalidated = true;
        }
        return result;
      };

      // ─── Interactive PTY exec branch ─────────────────────────────────
      if (interactive) {
        try {
          const { sandbox } = await getApprovedExecutionSandbox();
          const isCentrifugo = isCentrifugoSandbox(sandbox);
          const isE2B = isE2BSandbox(sandbox);

          if (!isE2B && !isCentrifugo) {
            return {
              result: {
                output: "",
                exitCode: 1,
                error:
                  "Interactive PTY requires E2B or local (Centrifugo) sandbox.",
              },
            };
          }

          const supportsCentrifugoPty =
            !isCentrifugo ||
            typeof sandbox.supportsPty !== "function" ||
            sandbox.supportsPty();

          if (!supportsCentrifugoPty) {
            return {
              result: {
                output: "",
                exitCode: 1,
                error:
                  "Interactive terminal sessions are unavailable on this local connection. Use non-interactive terminal commands instead.",
              },
            };
          }

          captureAgentBrowserUsage({
            context,
            command,
            sandbox,
            interactive: true,
            isBackground: false,
          });
          // A persistent shell can launch the browser in a later send, including
          // through a script. Establish its ownership before any input runs.
          const agentBrowserEnv = isE2B
            ? await prepareBrowserEnv(sandbox, command, true)
            : undefined;

          // Validate the guard before creating a persistent Cloud shell.
          const initialInput = isE2B
            ? withBrowserGatePath(
                context.browserSessions && agentBrowserEnv
                  ? `umask 077; unset AGENT_BROWSER_SESSION_NAME AGENT_BROWSER_PROFILE AGENT_BROWSER_STATE; ${command}`
                  : command,
                agentBrowserEnv,
              )
            : undefined;

          // Factory is invoked BY `ptySessionManager.create` — this ensures
          // that if the concurrency cap is hit, the factory is never called
          // and no PTY is spawned (see FIX 4).
          const session = await ptySessionManager.create(ptyScopeId, {
            executionRecord: executionRecord(sandbox, command),
            cols,
            rows,
            sandboxIdentity: getAgentApprovalSandboxIdentity(sandbox),
            originalCommand: command,
            workingDirectory: isCentrifugo
              ? typeof sandbox.getWorkingDirectory === "function"
                ? sandbox.getWorkingDirectory()
                : undefined
              : buildSandboxCommandOptions(sandbox).cwd,
            createHandle: async () => {
              if (isCentrifugo) {
                const { createCentrifugoPtyHandle } =
                  await import("./utils/centrifugo-pty-adapter");
                return createCentrifugoPtyHandle(sandbox, {
                  command,
                  cols,
                  rows,
                  cwd: sandbox.getWorkingDirectory(),
                  ...(agentBrowserEnv && { envs: agentBrowserEnv }),
                });
              }
              return createE2BPtyHandle(sandbox, {
                cols,
                rows,
                envs: agentBrowserEnv,
                beforeReconnect: async (needed) => {
                  await Promise.race([needed, context.whenNoHumanWait?.()]);
                  // Renews the lease, and refuses a workspace that has since
                  // been replaced: this terminal is not in the new one.
                  const { sandbox: current } =
                    await context.sandboxManager.getSandbox();
                  if (
                    !isE2BSandbox(current) ||
                    current.sandboxId !== sandbox.sandboxId
                  )
                    throw new Error("The terminal's workspace was replaced");
                },
              });
            },
          });

          // Now that the session exists, tag subsequent data-terminal events
          // with its sessionId (was undefined at emitTerminal definition time).
          activePtySessionId = session.sessionId;

          // For E2B, the PTY starts a bare shell — fire the command + Enter
          // so the shell actually runs it. For Centrifugo, the command is
          // passed in pty_create and the local runner spawns it directly.
          if (initialInput !== undefined) {
            await session.handle.sendInput(
              new TextEncoder().encode(initialInput + "\n"),
              abortSignal,
            );
          }
          session.lastActivityAt = Date.now();

          // Stream output chunks as they arrive. Resolve early on a brief
          // quiet window so launching a REPL/shell returns when its prompt
          // finishes drawing rather than blocking the full timeout ceiling.
          const waitForInitialOutput = () =>
            measureTerminalWait(() =>
              waitForOutput(
                session,
                effectiveStreamTimeout * 1000,
                abortSignal,
                emitTerminal,
                (s) => ptySessionManager.consumeDelta(s),
                { quietMs: INTERACTIVE_QUIET_WINDOW_MS },
              ),
            );
          const delta = await (isE2B
            ? withE2BSandboxLeaseHeartbeat(sandbox, () =>
                withConnectedSandboxHealthMonitoring(
                  sandbox,
                  {
                    onResourceMetrics: context.onSandboxResourceMetrics,
                    signal: abortSignal,
                  },
                  waitForInitialOutput,
                ),
              )
            : waitForInitialOutput());
          await drainEmitQueue();
          const snapshots = await getSessionSnapshots(
            ptySessionManager,
            session,
            buildPtyParserLogContext(session.sessionId),
            context.redactSavedLoginText,
          );
          await ptySessionManager.checkpoint(session);
          // If the command finished during the quiet window (e.g. a one-shot
          // `echo … && whoami`), surface that so the agent doesn't try to
          // `interact_terminal_session send` against a dead session. Read it
          // after the checkpoint, during which the outcome may be lost.
          const exited = await peekExited(session);
          return {
            result: {
              ...recoveryFields(session),
              pid: session.pid,
              ...terminalOutputFields(
                new TextDecoder().decode(delta),
                context.redactSavedLoginText,
              ),
              sessionSnapshot: snapshots.cleaned,
              ...(snapshots.raw !== undefined
                ? { rawSnapshot: snapshots.raw }
                : {}),
              ...(session.bufferTruncated ? { bufferTruncated: true } : {}),
              ...terminalExitFields(exited),
            },
          };
        } catch (err) {
          // No initial input reached this new shell, and the caller never
          // received its ID. Close it before returning the cancellation.
          if (err instanceof TerminalInputCanceledError && activePtySessionId)
            await ptySessionManager.close(ptyScopeId, activePtySessionId);
          // A creation published but never confirmed may already be running.
          if (hasUnknownExecutionOutcome(err))
            return {
              result: {
                output: "",
                exitCode: null,
                executionOutcome: "unknown",
                error: `Local command outcome is unknown: ${resolveToolErrorMessage(err)}. Do not rerun this command automatically; it may already have executed.`,
              },
            };
          return {
            result: {
              output: "",
              exitCode: 1,
              error: resolveToolErrorMessage(err),
            },
          };
        }
      }

      try {
        // Get fresh sandbox and verify it's ready
        const { sandbox } = await getApprovedExecutionSandbox();
        const executeWithLocalRelayRecovery = async (
          sandboxInstance: typeof sandbox,
          allowCachedReadinessRecovery = false,
        ) => {
          try {
            return await executeCommand(
              sandboxInstance,
              allowCachedReadinessRecovery,
            );
          } catch (error) {
            if (
              !isCentrifugoSandbox(sandboxInstance) ||
              !isLocalCommandRelayUnsubscribedError(error) ||
              !sandboxManager.recoverLocalConnection
            ) {
              throw error;
            }

            const staleConnectionId = sandboxInstance.getConnectionId();
            console.warn(
              JSON.stringify({
                timestamp: new Date().toISOString(),
                level: "warn",
                event: "agent_terminal_local_relay_recovery_started",
                ...buildTerminalLogContext(),
                chat_id: context.chatId,
                user_id: context.userID,
                subscription: context.subscription ?? "unknown",
                tool_call_id: toolCallId,
                stale_connection_id: staleConnectionId,
              }),
            );

            await measureSandboxRecovery(() =>
              sandboxManager.recoverLocalConnection!(
                staleConnectionId,
                "command_relay_unsubscribed",
              ),
            );
            const { sandbox: recoveredSandbox } =
              await getApprovedExecutionSandbox();

            console.warn(
              JSON.stringify({
                timestamp: new Date().toISOString(),
                level: "warn",
                event: "agent_terminal_local_relay_recovery_completed",
                ...buildTerminalLogContext(),
                chat_id: context.chatId,
                user_id: context.userID,
                subscription: context.subscription ?? "unknown",
                tool_call_id: toolCallId,
                stale_connection_id: staleConnectionId,
                replacement_connection_id: isCentrifugoSandbox(recoveredSandbox)
                  ? recoveredSandbox.getConnectionId()
                  : null,
              }),
            );

            // The relay presence check rejects before the command is published,
            // so one retry on the verified same-machine successor is safe.
            return executeCommand(recoveredSandbox);
          }
        };

        const cloudUnavailableError = () =>
          sandboxManager.getSandboxUnavailableMessage?.() ??
          describeCloudUnavailability({
            kind: "cooldown",
            retryAfterMs: CLOUD_COOLDOWN_BASE_MS,
          });

        // Checked before and after readiness: a concurrent call may start a
        // cooldown while this one waits, and a stale success must not
        // dispatch a command into that cooldown.
        const unavailableResult = () =>
          sandboxManager.isSandboxUnavailable()
            ? {
                result: {
                  output: "",
                  exitCode: 1,
                  error:
                    sandboxManager.getSandboxUnavailableMessage?.() ??
                    LOCAL_SANDBOX_UNAVAILABLE_ERROR,
                },
              }
            : undefined;

        // Bail early if sandbox was already marked unavailable by any tool
        const blockedBeforeReadiness = unavailableResult();
        if (blockedBeforeReadiness) return blockedBeforeReadiness;

        // Health-check cloud sandboxes; local sandboxes have relay-specific checks.
        // (they relay commands through Convex and have their own connectivity)
        const recoverCloudSandbox = async (
          failedSandbox: typeof sandbox,
          healthError: unknown,
        ): Promise<TerminalCommandResult> => {
          // If aborted, don't retry - propagate the abort
          if (
            healthError instanceof DOMException &&
            healthError.name === "AbortError"
          ) {
            throw healthError;
          }

          const initialFailureReason =
            classifySandboxReadinessFailureReason(healthError);
          const exceeded = sandboxManager.recordHealthFailure();
          if (exceeded) {
            observeSandboxRecovery(context.onSandboxResourceMetrics, {
              outcome: "skipped_unavailable",
              initialFailureReason,
            });
            logSandboxReadinessRecovery({
              level: "error",
              outcome: "skipped_unavailable",
              sandboxId: isE2BSandbox(failedSandbox)
                ? failedSandbox.sandboxId
                : undefined,
              initialFailureReason,
            });
            return {
              result: {
                output: "",
                exitCode: 1,
                error: READINESS_RECONNECT_FAILED + cloudUnavailableError(),
              },
            };
          }

          const recovery = await measureSandboxRecovery(async () => {
            // Discard this worker's connection and reconnect the shared
            // sandbox. Never kill it: another Agent run may own commands.
            logSandboxReadinessRecovery({
              level: "warn",
              outcome: "started",
              sandboxId: isE2BSandbox(failedSandbox)
                ? failedSandbox.sandboxId
                : undefined,
              initialFailureReason,
            });
            await abortableDelay(2000, abortSignal);

            // Reset only the cached SDK instance.
            await sandboxManager.resetSandbox?.("terminal_health_check_failed");
            const { sandbox: reconnectedSandbox } =
              await getApprovedExecutionSandbox();

            // Verify the reconnected sandbox is ready
            const reconnectHealthCheck = sandboxManager.beginHealthCheck?.();
            try {
              await waitForSandboxReady(
                reconnectedSandbox,
                5,
                abortSignal,
                context.onSandboxResourceMetrics,
                "reconnect",
              );
              sandboxManager.resetHealthFailures(reconnectHealthCheck);
            } catch (reconnectedHealthError) {
              if (
                reconnectedHealthError instanceof DOMException &&
                reconnectedHealthError.name === "AbortError"
              ) {
                throw reconnectedHealthError;
              }
              const finalFailureReason = classifySandboxReadinessFailureReason(
                reconnectedHealthError,
              );
              const unavailable = sandboxManager.recordHealthFailure();
              observeSandboxRecovery(context.onSandboxResourceMetrics, {
                outcome: unavailable
                  ? "failed_unavailable"
                  : "failed_retryable",
                initialFailureReason,
                finalFailureReason,
              });
              logSandboxReadinessRecovery({
                level: "error",
                outcome: "failed",
                sandboxId: isE2BSandbox(reconnectedSandbox)
                  ? reconnectedSandbox.sandboxId
                  : undefined,
                initialFailureReason,
                finalFailureReason,
              });
              return {
                ok: false as const,
                response: {
                  result: {
                    output: "",
                    exitCode: 1,
                    error: unavailable
                      ? READINESS_RECONNECT_FAILED + cloudUnavailableError()
                      : "Sandbox reconnection failed. The sandbox environment is not responding.",
                  },
                },
              };
            }

            observeSandboxRecovery(context.onSandboxResourceMetrics, {
              outcome: "reconnected",
              initialFailureReason,
            });
            logSandboxReadinessRecovery({
              level: "info",
              outcome: "reconnected",
              sandboxId: isE2BSandbox(reconnectedSandbox)
                ? reconnectedSandbox.sandboxId
                : undefined,
              initialFailureReason,
            });
            return { ok: true as const, sandbox: reconnectedSandbox };
          });

          if (!recovery.ok) return recovery.response;
          const blockedAfterReconnect = unavailableResult();
          if (blockedAfterReconnect) return blockedAfterReconnect;
          return await (isE2BSandbox(recovery.sandbox) && !is_background
            ? withE2BSandboxLeaseHeartbeat(recovery.sandbox, () =>
                withConnectedSandboxHealthMonitoring(
                  recovery.sandbox,
                  {
                    onResourceMetrics: context.onSandboxResourceMetrics,
                    signal: abortSignal,
                  },
                  () => executeWithLocalRelayRecovery(recovery.sandbox, false),
                ),
              )
            : executeWithLocalRelayRecovery(recovery.sandbox, false));
        };

        let usedCachedReadiness = false;
        if (isCloudSandbox(sandbox)) {
          usedCachedReadiness = isSandboxRecentlyReady(sandbox);
          const initialHealthCheck = sandboxManager.beginHealthCheck?.();
          try {
            await waitForSandboxReady(
              sandbox,
              5,
              abortSignal,
              context.onSandboxResourceMetrics,
              "initial",
            );
            sandboxManager.resetHealthFailures(initialHealthCheck);
          } catch (healthError) {
            return await recoverCloudSandbox(sandbox, healthError);
          }
          const blockedAfterReadiness = unavailableResult();
          if (blockedAfterReadiness) return blockedAfterReadiness;
        }

        try {
          return await (isE2BSandbox(sandbox) && !is_background
            ? withE2BSandboxLeaseHeartbeat(sandbox, () =>
                withConnectedSandboxHealthMonitoring(
                  sandbox,
                  {
                    onResourceMetrics: context.onSandboxResourceMetrics,
                    signal: abortSignal,
                  },
                  () =>
                    executeWithLocalRelayRecovery(sandbox, usedCachedReadiness),
                ),
              )
            : executeWithLocalRelayRecovery(sandbox, usedCachedReadiness));
        } catch (error) {
          if (error instanceof CachedReadinessPreDispatchError) {
            return await recoverCloudSandbox(sandbox, error.causeError);
          }
          throw error;
        }

        /**
         * Cloud services must outlive E2B's per-command deadline, which kills
         * background commands too. Detach them with a log file instead.
         */
        async function startCloudBackground(
          sandboxInstance: Sandbox,
          effectiveCommand: string,
          envs: Record<string, string> | undefined,
          writeTerminal: (output: string) => Promise<void>,
          allowCachedReadinessRecovery: boolean,
        ): Promise<TerminalCommandResult> {
          if (abortSignal?.aborted) {
            return {
              result: {
                output: "",
                exitCode: 130,
                error: "Command execution aborted by user",
              },
            };
          }
          // One ID per tool call keeps launcher retries idempotent.
          const backgroundId = newCloudBackgroundId();
          const capture = (
            outcome: "started" | "cap_reached" | "failed",
            runningCount: number | null,
          ) =>
            phLogger.event("cloud_background_process_start", {
              userId: context.userID,
              chat_id: chatId,
              trigger_run_id: context.triggerRunId,
              outcome,
              running_count: runningCount,
              cap: MAX_CLOUD_BACKGROUND_PROCESSES,
            });
          let started: Awaited<ReturnType<typeof startCloudBackgroundProcess>>;
          try {
            started = await retryWithBackoff(
              () =>
                startCloudBackgroundProcess(sandboxInstance, {
                  command: effectiveCommand,
                  label: command,
                  envs,
                  signal: abortSignal,
                  id: backgroundId,
                }),
              { maxRetries: 3, signal: abortSignal, logger: () => {} },
            );
          } catch (error) {
            invalidateSandboxReadiness(sandboxInstance);
            if (
              allowCachedReadinessRecovery &&
              !abortSignal?.aborted &&
              isPreDispatchSandboxUnavailableError(error)
            ) {
              throw new CachedReadinessPreDispatchError(error);
            }
            capture("failed", null);
            const message = error instanceof Error ? error.message : "unknown";
            return {
              result: {
                output: "",
                exitCode: 1,
                error: `Failed to start the background process: ${message}`,
              },
            };
          }
          markSandboxReady(sandboxInstance, context.onSandboxResourceMetrics);
          capture(
            started.kind,
            started.kind === "cap_reached" ? started.running.length : null,
          );
          if (started.kind === "cap_reached") {
            const error = formatCloudBackgroundCapReached(started.running);
            await writeTerminal(`${error}\n`);
            return { result: { output: "", exitCode: 1, error } };
          }
          const { process } = started;
          const output = formatCloudBackgroundStarted(process);
          // The service is already running: a failed stream write must not
          // drop its handle, or a retry could start a duplicate.
          await writeTerminal(`${output}\n`).catch(() => {});
          backgroundProcessTracker.addProcess(process.pid, command, [
            ...BackgroundProcessTracker.extractOutputFiles(command),
            process.logPath,
          ]);
          return {
            result: {
              status: "running",
              backgroundId: process.id,
              pid: process.pid,
              logPath: process.logPath,
              resumable: false,
              output,
            },
          };
        }

        async function executeCommand(
          sandboxInstance: typeof sandbox,
          allowCachedReadinessRecovery = false,
        ) {
          let agentBrowserEnv: Record<string, string> | undefined;
          if (isE2BSandbox(sandboxInstance)) {
            try {
              agentBrowserEnv = await prepareBrowserEnv(
                sandboxInstance,
                command,
              );
            } catch (error) {
              if (
                allowCachedReadinessRecovery &&
                !abortSignal?.aborted &&
                isPreDispatchSandboxUnavailableError(error)
              ) {
                invalidateSandboxReadiness(sandboxInstance);
                throw new CachedReadinessPreDispatchError(error);
              }
              throw error;
            }
          }
          captureAgentBrowserUsage({
            context,
            command,
            sandbox: sandboxInstance,
            interactive: false,
            isBackground: is_background,
          });

          const terminalSessionId = `terminal-${randomUUID()}`;
          let outputCounter = 0;

          const createTerminalWriter = async (output: string) => {
            const part = {
              type: "data-terminal" as const,
              id: `${terminalSessionId}-${++outputCounter}`,
              data: { terminal: output, toolCallId },
            };
            // Only use writer: it already appends to the metadata stream. Calling appendMetadataStream
            // as well was causing every line to be sent twice and duplicated in the UI.
            writer.write(part);
          };

          if (
            temporary_directory &&
            (!isCentrifugoSandbox(sandboxInstance) ||
              (await sandboxInstance.detectShell(abortSignal)) !== "bash")
          ) {
            throw new Error(
              "A temporary directory requires a connected machine with a Bash-compatible shell. The command was not run.",
            );
          }

          const foregroundCommand = temporary_directory
            ? withTerminalScratch(command)
            : command;

          // Augment PATH for local sandboxes so user-installed tools
          // (e.g. ~/go/bin/waybackurls) are found without full paths.
          const buildEffectiveCommand = () =>
            augmentCommandPath(
              withBrowserGatePath(
                context.browserSessions &&
                  isE2BSandbox(sandboxInstance) &&
                  detectAgentBrowserUsage(command)
                  ? `umask 077; unset AGENT_BROWSER_SESSION_NAME AGENT_BROWSER_PROFILE AGENT_BROWSER_STATE; ${command}`
                  : foregroundCommand,
                agentBrowserEnv,
              ),
              sandboxInstance,
            );

          const provenance = terminalExecutionProvenance(
            getAgentApprovalSandboxIdentity(sandboxInstance),
            isCentrifugoSandbox(sandboxInstance)
              ? sandboxInstance.getWorkingDirectory?.()
              : buildSandboxCommandOptions(sandboxInstance).cwd,
          );

          if (is_background && isE2BSandbox(sandboxInstance)) {
            // Detached results keep the same execution-location contract.
            const detached = await startCloudBackground(
              sandboxInstance,
              buildEffectiveCommand(),
              agentBrowserEnv,
              createTerminalWriter,
              allowCachedReadinessRecovery,
            );
            return {
              ...detached,
              result: { ...detached.result, ...provenance },
            };
          }
          return new Promise<TerminalCommandResult>((resolve, reject) => {
            let resolved = false;
            let execution: any = null;
            let handler: ReturnType<typeof createTerminalHandler> | null = null;
            let processId: number | null = null; // Store PID for all processes
            let commandSession: PtySession | null = null;
            let commandHandle: CommandSessionHandle | null = null;
            let commandSessionExposed = false;
            const commandAbortController = new AbortController();
            let cancelCentrifugoCommand: (() => Promise<boolean>) | null = null;
            let runPromise: Promise<{
              stdout: string | undefined;
              stderr: string | undefined;
              exitCode: number;
              pid?: number;
            }> | null = null;
            let resumableTimeoutObserved = false;
            let commandDispatchAttempted = false;

            const forgetUnexposedCommandSession = async (options?: {
              waitForRecord: boolean;
            }) => {
              if (!commandSession || commandSessionExposed) return;
              await ptySessionManager.forget(
                ptyScopeId,
                commandSession.sessionId,
                options,
              );
            };

            const terminateManagedCommand = async (): Promise<boolean> => {
              if (isCentrifugoSandbox(sandboxInstance)) {
                if (cancelCentrifugoCommand) {
                  return cancelCentrifugoCommand();
                }
                if (!commandAbortController.signal.aborted) {
                  commandAbortController.abort();
                }
                if (!runPromise) return false;
                try {
                  const result = await runPromise;
                  return result.exitCode === 130;
                } catch {
                  return false;
                }
              }

              if (!processId && execution?.pid) {
                processId = execution.pid;
              }
              if (!processId && !execution?.kill) return false;
              if (processId) commandHandle?.setPid(processId);
              return terminateProcessReliably(
                sandboxInstance,
                execution,
                processId,
              );
            };

            // Handle abort signal
            const onAbort = async () => {
              if (resolved && !commandSessionExposed) {
                return;
              }

              // Set resolved IMMEDIATELY to prevent race with retry logic
              // This must happen before we kill the process, otherwise the error
              // from the killed process might trigger retries
              resolved = true;
              // Keep the session addressable until termination is confirmed.
              // runPromise may settle before this async handler resumes.
              commandSessionExposed = true;
              if (commandSession)
                void ptySessionManager.checkpoint(
                  commandSession,
                  "user_cancelled",
                );

              let terminated = false;
              // A background Desktop command has no session to read this from.
              let runOutcomeUnknown = false;

              if (commandHandle) {
                try {
                  terminated = await terminateManagedCommand();
                  if (!terminated) {
                    console.warn(
                      "[Terminal Command] Managed command could not be terminated during abort",
                    );
                  }
                } catch (error) {
                  console.error(
                    "[Terminal Command] Error during managed command abort:",
                    error,
                  );
                }
              } else if (isCentrifugoSandbox(sandboxInstance) && runPromise) {
                try {
                  const executionResult = await runPromise;
                  terminated = executionResult.exitCode === 130;
                } catch (error) {
                  terminated = false;
                  runOutcomeUnknown = hasUnknownExecutionOutcome(error);
                }
              } else {
                // Try to get PID from execution object first (cheap, no shell call)
                if (!processId && execution && (execution as any)?.pid) {
                  processId = (execution as any).pid;
                }

                // Terminate the current process
                try {
                  if ((execution && execution.kill) || processId) {
                    terminated = await terminateProcessReliably(
                      sandboxInstance,
                      execution,
                      processId,
                    );
                  } else {
                    console.warn(
                      "[Terminal Command] Cannot kill process: no execution handle or PID available",
                    );
                  }
                } catch (error) {
                  console.error(
                    "[Terminal Command] Error during abort termination:",
                    error,
                  );
                }
              }

              // Clean up and resolve
              const result = handler
                ? handler.getResult(processId ?? undefined)
                : { output: "" };
              if (handler) {
                handler.cleanup();
              }

              if (terminated) {
                commandSessionExposed = false;
                await forgetUnexposedCommandSession();
              } else if (commandSession) {
                await ptySessionManager.checkpoint(
                  commandSession,
                  "termination_unconfirmed",
                );
              }
              // Read after the last await. A Stop that could not reach a
              // command whose outcome became unknown reports that outcome.
              const unknown =
                !terminated &&
                (runOutcomeUnknown ||
                  (commandSession !== null &&
                    (await peekExited(commandSession))?.outcomeUnknown ===
                      true));

              resolve({
                result: {
                  ...recoveryFields(commandSession),
                  output: result.output,
                  exitCode: terminated ? 130 : null,
                  ...(terminated ? { processStarted: true } : {}),
                  ...(unknown && { executionOutcome: "unknown" as const }),
                  error: terminated
                    ? "Command execution aborted by user"
                    : unknown
                      ? `Command cancellation could not be confirmed. ${TERMINAL_OUTCOME_UNKNOWN_ERROR}`
                      : "Command cancellation could not be confirmed. The local session was retained so termination can be retried.",
                  ...(!terminated && commandSession
                    ? { session: commandSession.sessionId }
                    : {}),
                },
              });
            };

            // Check if already aborted before starting
            if (abortSignal?.aborted) {
              return resolve({
                result: {
                  output: "",
                  exitCode: 130,
                  error: "Command execution aborted by user",
                },
              });
            }

            handler = createTerminalHandler(
              (output: string) => createTerminalWriter(output),
              {
                timeoutSeconds: effectiveStreamTimeout,
                onTimeout: async () => {
                  if (resolved) {
                    return;
                  }
                  // Claim completion before any async PID/termination work so
                  // a command exiting at the timeout boundary cannot win the
                  // race and unregister the session we are about to return.
                  resolved = true;
                  if (commandSession) commandSessionExposed = true;

                  // Try to get PID from execution object first (if available)
                  if (!processId && execution && (execution as any)?.pid) {
                    processId = (execution as any).pid;
                  }

                  if (processId) commandHandle?.setPid(processId);
                  const resumableSession = commandSession?.sessionId;
                  if (resumableSession) commandSessionExposed = true;
                  resumableTimeoutObserved = Boolean(resumableSession);
                  const resourceFailureObservation = isE2BSandbox(
                    sandboxInstance,
                  )
                    ? observeSandboxResourceFailure(
                        sandboxInstance,
                        context.onSandboxResourceMetrics,
                        "terminal_command_timeout",
                        "terminal_command_timed_out",
                        {
                          timeoutSeconds: effectiveStreamTimeout,
                          terminalTimeoutOutcome: resumableSession
                            ? "session_resumable"
                            : "wait_expired_untracked",
                          terminationAttempted: false,
                          terminationSucceeded: false,
                          sessionReturned: Boolean(resumableSession),
                          isBackground: is_background,
                        },
                      )
                    : Promise.resolve();
                  const timeoutMessage = TIMEOUT_MESSAGE(
                    effectiveStreamTimeout,
                    processId ?? undefined,
                    resumableSession,
                  );

                  await resourceFailureObservation.catch(() => {
                    // Analytics must never delay or mask terminal timeout handling
                  });
                  await createTerminalWriter(timeoutMessage);

                  if (handler) {
                    handler.cleanup();
                  }
                  let savedOutputPath: string | undefined;
                  const savedOutput = handler
                    ? await saveTruncatedOutput({
                        handler,
                        sandbox: sandboxInstance,
                        terminalWriter: createTerminalWriter,
                        scopeId: chatId,
                        telemetry: buildTerminalOutputPersistenceTelemetry(),
                        onSavedPath: (path) => {
                          savedOutputPath = path;
                          if (commandSession) commandSession.outputPath = path;
                        },
                      })
                    : "";
                  const result = handler
                    ? handler.getResult(processId ?? undefined, {
                        timeoutMessage,
                        ...(savedOutputPath
                          ? {
                              maxTokens: SAVED_TERMINAL_OUTPUT_MAX_TOKENS,
                              collapseRepeatedLines: true,
                            }
                          : handler.wasTruncated()
                            ? { collapseRepeatedLines: true }
                            : {}),
                      })
                    : { output: "" };
                  if (commandSession)
                    await ptySessionManager.checkpoint(commandSession);
                  // Read after the last await: the outcome may be lost while
                  // this result was prepared, and is then not "running".
                  const exit = commandSession
                    ? await peekExited(commandSession)
                    : null;
                  resolve({
                    result: {
                      ...recoveryFields(commandSession),
                      output: [savedOutput, result.output]
                        .filter(Boolean)
                        .join("\n"),
                      exitCode: null,
                      ...(exit?.outcomeUnknown
                        ? terminalExitFields(exit)
                        : { status: "running" }),
                      waitExpired: true,
                      timedOut: true,
                      ...(resumableSession && {
                        session: resumableSession,
                        ...(processId ? { pid: processId } : {}),
                      }),
                    },
                  });
                },
              },
            );

            // Register abort listener
            abortSignal?.addEventListener("abort", onAbort, { once: true });

            const commandSessionReady: Promise<void> = is_background
              ? Promise.resolve()
              : (() => {
                  commandHandle = createCommandSessionHandle({
                    kill: terminateManagedCommand,
                  });
                  return ptySessionManager
                    .create(ptyScopeId, {
                      executionRecord: executionRecord(
                        sandboxInstance,
                        command,
                      ),
                      cols,
                      rows,
                      kind: "command",
                      sandboxIdentity:
                        getAgentApprovalSandboxIdentity(sandboxInstance),
                      originalCommand: command,
                      workingDirectory:
                        isCentrifugoSandbox(sandboxInstance) &&
                        typeof sandboxInstance.getWorkingDirectory ===
                          "function"
                          ? sandboxInstance.getWorkingDirectory()
                          : buildSandboxCommandOptions(sandboxInstance).cwd,
                      createHandle: async () => commandHandle!,
                    })
                    .then((session) => {
                      commandSession = session;
                    });
                })();

            const forwardCommandOutput = (output: string) => {
              void handler?.stdout(output);
              commandHandle?.emitText(output);
            };

            const commonOptions = buildSandboxCommandOptions(
              sandboxInstance,
              is_background
                ? undefined
                : {
                    onStdout: forwardCommandOutput,
                    onStderr: forwardCommandOutput,
                  },
              agentBrowserEnv,
            );
            const runOptions = isCentrifugoSandbox(sandboxInstance)
              ? {
                  ...commonOptions,
                  signal: is_background
                    ? abortSignal
                    : commandAbortController.signal,
                  onCancelReady: (cancel: () => Promise<boolean>) => {
                    cancelCentrifugoCommand = cancel;
                  },
                }
              : isE2BSandbox(sandboxInstance)
                ? {
                    ...commonOptions,
                    signal: abortSignal,
                  }
                : commonOptions;

            // Determine if an error is a permanent command failure (don't retry)
            // vs a transient sandbox issue (do retry)
            const isPermanentError = (error: unknown): boolean => {
              // Command exit errors are permanent (command ran but failed)
              if (error instanceof CommandExitError) {
                return true;
              }

              if (error instanceof Error) {
                // Signal errors (like "signal: killed") are permanent - they occur when
                // a process is terminated externally (e.g., by our abort handler).
                // We must not retry these as the termination was intentional.
                if (error.message.includes("signal:")) {
                  return true;
                }

                // Presence is checked before the command is published. Handle
                // this once at the sandbox layer instead of backing off against
                // the same stale relay connection six times.
                if (isLocalCommandRelayUnsubscribedError(error)) {
                  return true;
                }

                // Fail fast on dead or permanently misconfigured E2B sandboxes
                // (e.g. e2b 2.67 SandboxNotRunningError without cause, NotFoundError,
                // auth/template errors) so cached readiness recovery can reconnect
                // immediately instead of burning 6 retries (~31.5s) against a dead
                // sandbox. Keep SandboxUnreachableError (without cause) retryable,
                // mirroring waitForSandboxReady, because envd/proxy can emit it on
                // transient 502s even while /health returns 200 OK.
                if (
                  isE2BSandbox(sandboxInstance) &&
                  !(
                    typeof SandboxUnreachableError === "function" &&
                    error instanceof SandboxUnreachableError &&
                    error.cause === undefined
                  ) &&
                  isE2BPermanentError(error)
                ) {
                  return true;
                }

                // Sandbox termination errors are permanent
                return (
                  error.name === "NotFoundError" ||
                  error.message.includes("not running anymore") ||
                  error.message.includes("Sandbox not found")
                );
              }

              return false;
            };

            const effectiveCommand = buildEffectiveCommand();

            const retryOptions = {
              // Retry local commands only with explicit pre-publication evidence.
              // Unclassified failures remain ambiguous and must never replay.
              maxRetries: 6,
              baseDelayMs: 500,
              jitterMs: 50,
              signal: abortSignal,
              isPermanentError: (error: unknown) =>
                resolved ||
                (isCentrifugoSandbox(sandboxInstance) &&
                  (!isLocalCommandDispatchError(error) ||
                    error.dispatched ||
                    !error.retryable)) ||
                isPermanentError(error),
              // Retry logs are too noisy - they're expected behavior
              logger: () => {},
            };

            // Execute command with retry logic for transient failures
            // Sandbox readiness already checked, so these retries handle race conditions
            // Retries: 6 attempts with exponential backoff (500ms, 1s, 2s, 4s, 8s, 16s) + jitter (±50ms)
            runPromise = commandSessionReady.then(async () => {
              if (resolved || abortSignal?.aborted) {
                return { stdout: "", stderr: "", exitCode: 130 };
              }

              commandDispatchAttempted = true;
              if (is_background) {
                return retryWithBackoff(async () => {
                  const backgroundOptions = {
                    ...runOptions,
                    background: true as const,
                  };
                  // The caller marker is a separate server-internal
                  // Centrifugo argument, never an SDK option.
                  const result = await (isCentrifugoSandbox(sandboxInstance)
                    ? sandboxInstance.commands.run(
                        effectiveCommand,
                        backgroundOptions,
                        undefined,
                        "terminal_tool",
                      )
                    : sandboxInstance.commands.run(
                        effectiveCommand,
                        backgroundOptions,
                      ));
                  return {
                    stdout: result.stdout,
                    stderr: result.stderr,
                    exitCode: result.exitCode ?? 0,
                    pid: (result as { pid?: number }).pid,
                  };
                }, retryOptions);
              }

              if (isE2BSandbox(sandboxInstance)) {
                // E2B's foreground `run()` only returns after exit, so it
                // cannot provide identity while a command is still running.
                // Start it through the SDK's background handle, retain that
                // exact handle/PID for lifecycle operations, then wait here
                // to preserve foreground behavior for the caller. The
                // terminal handler already receives every chunk through the
                // callbacks and bounds it; the SDK's default copy would grow
                // without limit, including after a timeout returns.
                const started = await retryWithBackoff(
                  () =>
                    sandboxInstance.commands.run(effectiveCommand, {
                      ...runOptions,
                      background: true,
                      retainOutput: false,
                    }),
                  retryOptions,
                );
                execution = started;
                processId = started.pid;
                commandHandle?.setPid(started.pid);
                const result = await measureTerminalWait(() => started.wait());
                return { ...result, pid: started.pid };
              }

              return measureTerminalWait(() =>
                retryWithBackoff(
                  () =>
                    sandboxInstance.commands.run(
                      effectiveCommand,
                      runOptions,
                      undefined,
                      "terminal_tool",
                    ),
                  retryOptions,
                ),
              );
            });

            runPromise
              .then(async (exec) => {
                abortSignal?.removeEventListener("abort", onAbort);
                execution = exec;
                if (isE2BSandbox(sandboxInstance)) {
                  markSandboxReady(
                    sandboxInstance,
                    context.onSandboxResourceMetrics,
                  );
                }

                if (exec?.pid) {
                  processId = exec.pid;
                  commandHandle?.setPid(exec.pid);
                }
                commandHandle?.resolveExit(exec.exitCode ?? 0);
                if (resumableTimeoutObserved && isE2BSandbox(sandboxInstance)) {
                  observeTerminalTimeoutRecovery(
                    context.onSandboxResourceMetrics,
                    (exec.exitCode ?? 0) === 0
                      ? "completed_success"
                      : "completed_nonzero",
                  );
                  resumableTimeoutObserved = false;
                }

                if (handler) {
                  handler.cleanup();
                }

                if (!resolved) {
                  resolved = true;
                  abortSignal?.removeEventListener("abort", onAbort);
                  // The user's computer is far away and nothing reads the
                  // record before this result, so its save may finish later.
                  // Cut output still waits: its result names saved files. So
                  // does -1, a runner error (or timeout) and not an exit.
                  const waitForRecord =
                    !isCentrifugoSandbox(sandboxInstance) ||
                    handler?.wasTruncated() ||
                    exec.exitCode === -1;
                  await forgetUnexposedCommandSession({ waitForRecord });
                  const sandboxOutput = [exec.stdout, exec.stderr]
                    .filter(Boolean)
                    .join("\n");

                  // Centrifugo resolves a terminal error with -1, even when a
                  // command may have started. Never treat that as a launch receipt.
                  if (
                    is_background &&
                    isCentrifugoSandbox(sandboxInstance) &&
                    exec.exitCode === -1 &&
                    !processId
                  ) {
                    const reason =
                      exec.stderr === STOP_UNCONFIRMED_MESSAGE
                        ? STOP_UNCONFIRMED_MESSAGE
                        : "The background command outcome could not be confirmed.";
                    resolve({
                      result: {
                        status: "failed",
                        executionOutcome: "unknown",
                        exitCode: null,
                        resumable: false,
                        output: "",
                        error: `${reason} Do not rerun this command automatically. It may already have executed.`,
                      },
                    });
                    return;
                  }

                  // Track background processes with their output files
                  if (is_background && processId) {
                    const backgroundOutput = `Detached background process started with PID: ${processId}. No reusable terminal session was created; do not pass this PID to interact_terminal_session.\n`;
                    await createTerminalWriter(backgroundOutput);

                    const outputFiles =
                      BackgroundProcessTracker.extractOutputFiles(command);
                    backgroundProcessTracker.addProcess(
                      processId,
                      command,
                      outputFiles,
                    );
                  }

                  // Save full output to file when truncated (show path at top so AI sees it first)
                  let savedOutputPath: string | undefined;
                  let saveMsg = "";
                  if (!is_background && handler) {
                    saveMsg = await saveTruncatedOutput({
                      handler,
                      sandbox: sandboxInstance,
                      terminalWriter: createTerminalWriter,
                      scopeId: chatId,
                      telemetry: buildTerminalOutputPersistenceTelemetry(),
                      onSavedPath: (path) => {
                        savedOutputPath = path;
                        if (commandSession) commandSession.outputPath = path;
                      },
                    });
                    if (commandSession && waitForRecord)
                      await ptySessionManager.checkpoint(commandSession);
                  }
                  const finalResult = handler
                    ? handler.getResult(processId ?? undefined, {
                        ...(savedOutputPath
                          ? {
                              maxTokens: SAVED_TERMINAL_OUTPUT_MAX_TOKENS,
                              collapseRepeatedLines: true,
                            }
                          : handler.wasTruncated()
                            ? { collapseRepeatedLines: true }
                            : {}),
                      })
                    : { output: "" };
                  let outputWithSaveInfo =
                    finalResult.output || sandboxOutput || "";
                  if (saveMsg) {
                    outputWithSaveInfo = saveMsg + "\n" + outputWithSaveInfo;
                  }

                  resolve({
                    result: is_background
                      ? {
                          pid: processId,
                          resumable: false,
                          output: `Detached background process started with PID: ${processId ?? "unknown"}. No reusable terminal session was created; do not pass this PID to interact_terminal_session.\n`,
                        }
                      : {
                          ...recoveryFields(commandSession, waitForRecord),
                          status:
                            (exec.exitCode ?? 0) === 0 ? "completed" : "failed",
                          processStarted: true,
                          exitCode: exec.exitCode ?? 0,
                          output: outputWithSaveInfo,
                          error:
                            exec.exitCode === -1 && exec.stderr
                              ? exec.stderr
                              : undefined,
                        },
                  });
                } else {
                  // Abort paths do not expose a resumable
                  // session, so discard their bookkeeping once execution
                  // eventually settles. Exposed timeout sessions stay
                  // available for wait/view until stream cleanup.
                  await forgetUnexposedCommandSession();
                }
              })
              .catch(async (error) => {
                abortSignal?.removeEventListener("abort", onAbort);
                const recoverCachedReadiness =
                  !resolved &&
                  isE2BSandbox(sandboxInstance) &&
                  allowCachedReadinessRecovery &&
                  execution === null &&
                  !abortSignal?.aborted &&
                  !(error instanceof CommandExitError) &&
                  isPreDispatchSandboxUnavailableError(error);
                if (recoverCachedReadiness) {
                  resolved = true;
                  invalidateSandboxReadiness(sandboxInstance);
                  if (handler) handler.cleanup();
                  if (commandSession && !commandSessionExposed) {
                    await ptySessionManager.forget(
                      ptyScopeId,
                      commandSession.sessionId,
                      { skipCheckpoint: true },
                    );
                  }
                  reject(new CachedReadinessPreDispatchError(error));
                  return;
                }
                if (resumableTimeoutObserved && isE2BSandbox(sandboxInstance)) {
                  observeTerminalTimeoutRecovery(
                    context.onSandboxResourceMetrics,
                    error instanceof CommandExitError
                      ? "completed_nonzero"
                      : "execution_failed",
                  );
                  resumableTimeoutObserved = false;
                }
                commandHandle?.resolveExit(
                  error instanceof CommandExitError ? error.exitCode : null,
                  !(error instanceof CommandExitError),
                  // Published, and the run continues past it: an exposed
                  // session must not read as exited.
                  hasUnknownExecutionOutcome(error),
                );
                if (handler) {
                  handler.cleanup();
                }
                if (!resolved) {
                  resolved = true;
                  abortSignal?.removeEventListener("abort", onAbort);
                  await forgetUnexposedCommandSession();
                  // Handle CommandExitError as a valid result (non-zero exit code)
                  if (error instanceof CommandExitError) {
                    if (isE2BSandbox(sandboxInstance)) {
                      markSandboxReady(
                        sandboxInstance,
                        context.onSandboxResourceMetrics,
                      );
                    }
                    // Save full output to file when truncated (show path at top so AI sees it first)
                    let savedOutputPath: string | undefined;
                    let saveMsg = "";
                    if (handler) {
                      saveMsg = await saveTruncatedOutput({
                        handler,
                        sandbox: sandboxInstance,
                        terminalWriter: createTerminalWriter,
                        scopeId: chatId,
                        telemetry: buildTerminalOutputPersistenceTelemetry(),
                        onSavedPath: (path) => {
                          savedOutputPath = path;
                          if (commandSession) commandSession.outputPath = path;
                        },
                      });
                      if (commandSession)
                        await ptySessionManager.checkpoint(commandSession);
                    }
                    const finalResult = handler
                      ? handler.getResult(processId ?? undefined, {
                          ...(savedOutputPath
                            ? {
                                maxTokens: SAVED_TERMINAL_OUTPUT_MAX_TOKENS,
                                collapseRepeatedLines: true,
                              }
                            : handler.wasTruncated()
                              ? { collapseRepeatedLines: true }
                              : {}),
                        })
                      : { output: "" };
                    let outputWithSaveInfo = finalResult.output || "";
                    if (saveMsg) {
                      outputWithSaveInfo = saveMsg + "\n" + outputWithSaveInfo;
                    }

                    resolve({
                      result: {
                        ...recoveryFields(commandSession),
                        status: "failed",
                        processStarted: true,
                        exitCode: error.exitCode,
                        output: outputWithSaveInfo,
                        error: error.message,
                      },
                    });
                  } else if (
                    commandDispatchAttempted &&
                    (!isLocalCommandDispatchError(error) || error.dispatched) &&
                    isCentrifugoSandbox(sandboxInstance) &&
                    !isLocalCommandRelayUnsubscribedError(error)
                  ) {
                    let savedOutputPath: string | undefined;
                    let saveMsg = "";
                    if (handler) {
                      saveMsg = await saveTruncatedOutput({
                        handler,
                        sandbox: sandboxInstance,
                        terminalWriter: async (message) => {
                          try {
                            await createTerminalWriter(message);
                          } catch {
                            // The tool result below still carries the save status
                            // when the live notification stream has closed.
                          }
                        },
                        scopeId: chatId,
                        telemetry: buildTerminalOutputPersistenceTelemetry(),
                        onSavedPath: (path) => {
                          savedOutputPath = path;
                        },
                      });
                    }
                    let output =
                      handler?.getResult(processId ?? undefined, {
                        ...(savedOutputPath
                          ? {
                              maxTokens: SAVED_TERMINAL_OUTPUT_MAX_TOKENS,
                              collapseRepeatedLines: true,
                            }
                          : handler.wasTruncated()
                            ? { collapseRepeatedLines: true }
                            : {}),
                      }).output || "";
                    const processStarted = output ? true : undefined;
                    if (saveMsg) output = saveMsg + "\n" + output;
                    resolve({
                      result: {
                        status: "failed",
                        processStarted,
                        exitCode: null,
                        executionOutcome: "unknown",
                        output,
                        error: `Local command outcome is unknown: ${resolveToolErrorMessage(error)}. Do not rerun this command automatically; it may already have executed.`,
                      },
                    });
                  } else {
                    if (isE2BSandbox(sandboxInstance)) {
                      invalidateSandboxReadiness(sandboxInstance);
                    }
                    reject(error);
                  }
                } else {
                  await forgetUnexposedCommandSession();
                }
              });
          }).then((output) => ({
            ...output,
            result: { ...output.result, ...provenance },
          }));
        } // end of executeCommand
      } catch (error) {
        return {
          result: {
            exitCode: error instanceof CommandExitError ? error.exitCode : 1,
            output: "",
            error: resolveToolErrorMessage(error),
            ...(hasUnknownExecutionOutcome(error) && {
              executionOutcome: "unknown" as const,
            }),
          },
        };
      }
    },
    // The model only needs cleaned output and structural fields. Keep timing
    // in diagnostics and rawSnapshot in the persisted result for xterm replay.
    //
    // Prepend a plain-language process state so partial stdout cannot be
    // mistaken for a successful command when the structural result explicitly
    // marks a completed process or a still-running session.
    toModelOutput({ output }) {
      if (typeof output !== "object" || output === null) {
        return { type: "text", value: String(output ?? "") };
      }
      const result = (output as { result?: unknown }).result;
      if (typeof result !== "object" || result === null) {
        return { type: "text", value: JSON.stringify(output) };
      }
      const rest = terminalModelResult(result as Record<string, unknown>);
      const processStatus = getTerminalProcessStatus(rest);
      const serializedResult = JSON.stringify({ result: rest });

      return {
        type: "text",
        value: processStatus
          ? `${processStatus}\n${serializedResult}`
          : serializedResult,
      };
    },
  });
  return {
    ...terminalTool,
    execute: withTerminalCallTiming(
      context,
      "run_terminal_cmd",
      (
        input: Parameters<NonNullable<typeof terminalTool.execute>>[0],
        options,
      ) => {
        // Terminal tools return one result, never an AsyncIterable.
        const execute = async () => {
          const output = (await terminalTool.execute!(input, options)) as {
            result: Record<string, unknown>;
          };
          captureAgentBrowserOpenFailure({
            context,
            command: input.command,
            interactive: input.interactive,
            isBackground: input.is_background,
            aborted: options.abortSignal?.aborted === true,
            result: output.result,
          });
          return output;
        };
        return input.is_background || input.interactive
          ? execute()
          : trackForegroundCommand(context, execute);
      },
    ),
  };
};
