#!/usr/bin/env node

/**
 * HackerAI Local Sandbox Client
 *
 * Connects to HackerAI backend via Convex for connection lifecycle
 * and uses Centrifugo for real-time command relay and streaming output.
 *
 * Runs commands directly on the host OS (no Docker isolation).
 *
 * Usage:
 *   npx @hackerai/local --token TOKEN
 */

import { OperationChannelRouter } from "./operation-channels";
import { BoundedStringTail } from "./bounded-string-tail";
import { ConvexError, ConvexHttpClient } from "./convex-http-client";
import {
  Centrifuge,
  Subscription,
  SubscriptionState,
  PublicationContext,
} from "centrifuge";
import WebSocket from "ws";
import { spawn, ChildProcess } from "child_process";
import { randomBytes } from "crypto";
import { StringDecoder } from "string_decoder";
import os from "os";
import { statSync } from "fs";
import { commandProcessEnv } from "./command-environment";
import { getEnvironmentId } from "./environment-identity";
import {
  truncateOutput,
  getDefaultShell,
  buildShellSpawn,
  untrustedCertificateCode,
  windowsSystemExecutable,
} from "./utils";
import {
  ProcessRunner,
  ProcessRunOptions,
  ProcessRunResult,
  isPtyAvailable,
} from "./process-runner";
import {
  confirmProcessTermination,
  isProcessTreeTerminationConfirmed,
} from "./command-cancellation";
import {
  CentrifugoMessageReassembler,
  CentrifugoPublishQueue,
  RelayOutputOverflowError,
} from "./centrifugo-transport";
import { buildCentrifugoTransportConfig } from "./centrifugo-endpoints";
import { preparePrivateArtifactStorage } from "./private-artifact-hardening";
import {
  CONNECT_HELP,
  parseCliOptions,
  readProtectedTokenFile,
} from "./cli-options";
import { commandDisplayText } from "./command-display";
import { commandIdentityFromEnvironment } from "./command-identity";
import {
  AcknowledgedCommandOutput,
  type CommandOutputChunk,
  splitCommandOutput,
} from "./acknowledged-command-output";
import {
  SESSION_CHALLENGE,
  SESSION_ENDED,
  answerSessionChallenge,
} from "./session-proof";

const CLIENT_VERSION: string = require("../package.json").version;

const DEFAULT_SHELL = getDefaultShell(os.platform());

/**
 * Reject a missing working directory before spawning: Node reports a missing
 * `cwd` as `spawn <shell> ENOENT`, which reads as if the shell were missing.
 */
function assertDirectory(directory: string): void {
  let isDirectory = false;
  try {
    isDirectory = statSync(directory).isDirectory();
  } catch {
    // Reported below with the requested path.
  }
  if (!isDirectory) {
    throw new Error(`Working directory not found: ${directory}`);
  }
}

// Idle timeout: auto-terminate after 1 hour without commands
const IDLE_TIMEOUT_MS = 60 * 60 * 1000; // 1 hour

// Idle check interval: check every 5 minutes
const IDLE_CHECK_INTERVAL_MS = 5 * 60 * 1000;

// Presence sweeps retire a registered connection that is missing from the
// relay once its last heartbeat is old enough that no run can still be waiting
// for it (LOCAL_SANDBOX_RETIRE_AFTER_MS, four minutes). Refresh it while
// subscribed (matching Desktop's cadence) so a brief WebSocket drop on a
// long-lived connection stays inside the reconnect grace window.
const RELAY_HEARTBEAT_INTERVAL_MS = 30 * 1000;
const RELAY_HEARTBEAT_TIMEOUT_MS = 10_000;

// A run waits two minutes for this client to return after a relay drop. The
// SDK's default backoff grows to 20 seconds between attempts, which can spend
// most of that window idle.
const RELAY_MAX_RECONNECT_DELAY_MS = 5_000;

// Centrifugo marks a connection stale (3502) without SDK auto-reconnect.
// Mirror Desktop's bounded same-connection retry before exiting.
const CENTRIFUGO_STALE_DISCONNECT_CODE = 3502;
const STALE_RECONNECT_LIMIT = 3;
const IGNORE_RELAY_ERROR = () => {};

// How long finished output stays replayable after a command's own timeout,
// matching the receiver's delivery window.
const COMMAND_OUTPUT_DELIVERY_GRACE_MS = 30_000;

// An intentional shutdown tells a waiting run to stop now instead of waiting
// out its recovery window. Never delay shutdown on an unreachable relay.
const SESSION_ENDED_PUBLISH_TIMEOUT_MS = 1_000;

// Production Convex URL - hardcoded for the published package
const PRODUCTION_CONVEX_URL = "https://convex.haiusercontent.com";

// Convex function references (string paths work at runtime)
const api = {
  localSandbox: {
    connect: "localSandbox:connect" as const,
    ready: "localSandbox:ready" as const,
    disconnect: "localSandbox:disconnect" as const,
    refreshCentrifugoToken: "localSandbox:refreshCentrifugoToken" as const,
  },
};

// ANSI color codes for terminal output
const chalk = {
  blue: (s: string) => `\x1b[34m${s}\x1b[0m`,
  green: (s: string) => `\x1b[32m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  gray: (s: string) => `\x1b[90m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
};

export interface Config {
  convexUrl: string;
  token: string;
  name: string;
}

interface OsInfo {
  platform: string;
  arch: string;
  release: string;
  hostname: string;
}

interface ClientCapabilities {
  commands: boolean;
  pty: boolean;
  commandStdin: boolean;
  privateArtifactNamespace?: string;
  operationChannels: boolean;
  /**
   * This client answers session challenges, retains command output until it
   * is acknowledged, and announces an intentional shutdown. A run may then
   * wait for it to return after a relay drop instead of stopping at once.
   */
  sessionRecovery: boolean;
}

interface CentrifugoCommandMessage {
  type: "command";
  commandId: string;
  command: string;
  stdin?: string;
  stdinEncoding?: "utf8" | "base64";
  env?: Record<string, string>;
  cwd?: string;
  timeout?: number;
  background?: boolean;
  displayName?: string;
  targetConnectionId: string;
  /** Requested only on an operation channel; see handleCommand. */
  outputProtocol?: "ack-v1";
}

/** The receiver's cumulative output cursor for one retained command. */
interface CentrifugoCommandOutputCursorMessage {
  type: "command_output_ack" | "command_output_resume";
  commandId: string;
  sequence: number;
  targetConnectionId: string;
}

interface CentrifugoCommandCancelMessage {
  type: "command_cancel";
  commandId: string;
  targetConnectionId: string;
}

interface CentrifugoStdoutMessage {
  type: "stdout";
  commandId: string;
  data: string;
}

interface CentrifugoStderrMessage {
  type: "stderr";
  commandId: string;
  data: string;
}

interface CentrifugoExitMessage {
  type: "exit";
  commandId: string;
  exitCode: number;
  pid?: number;
}

interface CentrifugoErrorMessage {
  type: "error";
  commandId: string;
  message: string;
}

interface CentrifugoCommandCancelResultMessage {
  type: "command_cancel_result";
  commandId: string;
  canceled: boolean;
}

// --- PTY incoming message types ---

interface PtyCreateMessage {
  type: "pty_create";
  sessionId: string;
  command: string;
  cols?: number;
  rows?: number;
  cwd?: string;
  env?: Record<string, string>;
  targetConnectionId: string;
}

interface PtyInputMessage {
  type: "pty_input";
  sessionId: string;
  data: string;
  targetConnectionId: string;
}

interface PtyResizeMessage {
  type: "pty_resize";
  sessionId: string;
  cols: number;
  rows: number;
  targetConnectionId: string;
}

interface PtyKillMessage {
  type: "pty_kill";
  sessionId: string;
  signal?: string;
  targetConnectionId: string;
}

type CentrifugoPtyIncomingMessage =
  PtyCreateMessage | PtyInputMessage | PtyResizeMessage | PtyKillMessage;

type TargetedIncomingMessage =
  | CentrifugoCommandMessage
  | CentrifugoCommandCancelMessage
  | CentrifugoCommandOutputCursorMessage
  | CentrifugoPtyIncomingMessage;

/** Where one command's output goes: straight to the relay, or retained. */
type CommandOutputSink = (chunk: CommandOutputChunk) => Promise<void>;

function isTargetedIncomingMessage(
  message: unknown,
): message is TargetedIncomingMessage {
  if (typeof message !== "object" || message === null) {
    return false;
  }
  const { type, targetConnectionId } = message as {
    type?: unknown;
    targetConnectionId?: unknown;
  };
  return (
    typeof targetConnectionId === "string" &&
    (type === "command" ||
      type === "command_cancel" ||
      type === "command_output_ack" ||
      type === "command_output_resume" ||
      type === "pty_create" ||
      type === "pty_input" ||
      type === "pty_resize" ||
      type === "pty_kill")
  );
}

// --- PTY outgoing message types ---

interface CentrifugoPtyReadyMessage {
  type: "pty_ready";
  sessionId: string;
  pid: number;
}

interface CentrifugoPtyDataMessage {
  type: "pty_data";
  sessionId: string;
  data: string;
}

interface CentrifugoPtyExitMessage {
  type: "pty_exit";
  sessionId: string;
  exitCode: number;
}

interface CentrifugoPtyErrorMessage {
  type: "pty_error";
  sessionId: string;
  message: string;
}

type CentrifugoOutgoingMessage =
  | CentrifugoStdoutMessage
  | CentrifugoStderrMessage
  | CentrifugoExitMessage
  | CentrifugoErrorMessage
  | CentrifugoCommandCancelResultMessage
  | CentrifugoPtyReadyMessage
  | CentrifugoPtyDataMessage
  | CentrifugoPtyExitMessage
  | CentrifugoPtyErrorMessage;

interface ConnectResult {
  success: boolean;
  userId?: string;
  connectionId?: string;
  centrifugoToken?: string;
  centrifugoWsUrl?: string;
  error?: string;
}

type RefreshTokenResult =
  | { ok: true; centrifugoToken: string }
  | {
      ok: false;
      terminated: true;
      reason:
        "connection_not_found" | "ownership_mismatch" | "connection_inactive";
      connectionId: string;
      clientVersion: string | null;
      status: string | null;
      disconnectReason:
        | "client_disconnect"
        | "desktop_disconnect"
        | "desktop_kicked_by_new_session"
        | "token_regenerated"
        | "presence_sweep"
        | "command_unresponsive"
        | null;
      msSinceDisconnected: number | null;
      msSinceLastHeartbeat: number | null;
      msSinceCreated: number | null;
    };

// "Invalid token" UNAUTHORIZED still throws server-side (the caller's token
// is bad, not a connection lifecycle event), so the catch path needs to
// recognize it as another terminate-the-loop signal.
function isInvalidTokenError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const data = (error as { data?: unknown }).data;
  if (!data || typeof data !== "object") return false;
  return (data as { code?: string }).code === "UNAUTHORIZED";
}

// `ready` rejects with exactly this ConvexError data, before any update, once
// the registration can no longer be refreshed (token, row, owner or status).
function isConnectionInactiveError(error: unknown): boolean {
  return (
    error instanceof ConvexError &&
    error.data === "Connection is no longer active"
  );
}

type LocalSandboxClientOptions = {
  onExitRequested?: (code: number, error: Error) => void;
};

export class LocalSandboxClient {
  private convexHttp: ConvexHttpClient;
  private readonly readinessHttp: ConvexHttpClient;
  private centrifuge?: Centrifuge;
  private subscription?: Subscription;
  private userId?: string;
  private connectionId?: string;
  private isShuttingDown = false;
  private lastActivityTime: number;
  private idleCheckInterval?: NodeJS.Timeout;
  private processRunner: ProcessRunner;
  private readonly commandIdentity = commandIdentityFromEnvironment();
  private activeStreamCommands: Map<string, ChildProcess> = new Map();
  /** This process's identity in session proofs; a restart mints another. */
  private readonly launchId = randomBytes(16).toString("hex");
  /** Output this process can still replay, by command. */
  private acknowledgedOutputs = new Map<string, AcknowledgedCommandOutput>();
  private publishQueue?: CentrifugoPublishQueue;
  private operationRouter?: OperationChannelRouter<Subscription>;
  private incomingReassembler = new CentrifugoMessageReassembler();
  private cleanupPromise?: Promise<void>;
  private exitRequested = false;
  private disconnectingForExit = false;
  private staleReconnects = 0;
  private relayTransport: string | null = null;
  private privateArtifactStorageReady = false;
  private privateArtifactNamespace?: string;
  private heartbeatTimer?: NodeJS.Timeout;
  private heartbeatInFlight = false;
  private heartbeatRequested = false;
  private heartbeatFailing = false;
  /** The server rejected this registration; reset by the next registration. */
  private heartbeatInactive = false;

  constructor(
    private config: Config,
    private readonly options: LocalSandboxClientOptions = {},
  ) {
    this.convexHttp = new ConvexHttpClient(config.convexUrl);
    // Keep the deadline and mutation queue separate from token refresh and
    // disconnect. Abort the fetch so a stale heartbeat cannot hold retries.
    this.readinessHttp = new ConvexHttpClient(config.convexUrl, {
      fetch: (input, init) =>
        fetch(input, {
          ...init,
          signal: AbortSignal.timeout(RELAY_HEARTBEAT_TIMEOUT_MS),
        }),
    });
    this.lastActivityTime = Date.now();
    this.processRunner = new ProcessRunner(this.commandIdentity);
    this.setupProcessRunnerListeners();
  }

  private disconnectForExit(): void {
    // Disconnect Centrifuge synchronously before requestExit()/cleanup() awaits
    // slow teardown (up to 5s) so re-throwing from getToken() cannot trigger
    // Centrifuge retry storms against Convex.
    this.disconnectingForExit = true;
    try {
      this.centrifuge?.disconnect();
    } finally {
      this.disconnectingForExit = false;
    }
  }

  private requestExit(code: number, error: Error): void {
    if (this.exitRequested || this.isShuttingDown) return;
    this.exitRequested = true;
    void this.cleanup().then(
      () => {
        if (this.options.onExitRequested) {
          this.options.onExitRequested(code, error);
        } else {
          process.exit(code);
        }
      },
      (cleanupError) => {
        const fatal =
          cleanupError instanceof Error
            ? cleanupError
            : new Error(String(cleanupError));
        if (this.options.onExitRequested) {
          this.options.onExitRequested(code, fatal);
        } else {
          process.exit(code);
        }
      },
    );
  }

  private setupProcessRunnerListeners(): void {
    this.processRunner.on("data", (sessionId: string, data: string) => {
      this.publishToChannel({
        type: "pty_data",
        sessionId,
        data,
      }).catch((err: unknown) => {
        if (err instanceof RelayOutputOverflowError) return;
        console.error(
          chalk.red(
            `[PTY] Failed to publish data for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      });
    });

    this.processRunner.on("exit", (sessionId: string, exitCode: number) => {
      console.log(
        chalk.gray(`[PTY] Session ${sessionId} exited (code ${exitCode})`),
      );
      this.publishToChannel({
        type: "pty_exit",
        sessionId,
        exitCode,
      }).catch((err: unknown) => {
        if (err instanceof RelayOutputOverflowError) return;
        console.error(
          chalk.red(
            `[PTY] Failed to publish exit for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
          ),
        );
      });
    });

    this.processRunner.on("error", (sessionId: string, error: Error) => {
      console.error(
        chalk.red(`[PTY] Session ${sessionId} error: ${error.message}`),
      );
      this.publishPtyError(sessionId, error.message);
    });
  }

  private publishPtyError(sessionId: string, message: string): void {
    this.publishToChannel({
      type: "pty_error",
      sessionId,
      message,
    }).catch((err: unknown) => {
      if (err instanceof RelayOutputOverflowError) return;
      console.error(
        chalk.red(
          `[PTY] Failed to publish error for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
    });
  }

  async start(): Promise<void> {
    console.log(chalk.blue("🚀 Starting HackerAI local sandbox..."));
    console.log(
      chalk.yellow(
        "⚠️  Commands run directly on your OS without any isolation.",
      ),
    );
    const storage = await preparePrivateArtifactStorage(
      undefined,
      this.commandIdentity,
    );
    this.privateArtifactStorageReady = storage.ready;
    this.privateArtifactNamespace = storage.namespace;
    console.info(
      JSON.stringify({
        event: "local_private_artifact_storage",
        client_version: CLIENT_VERSION,
        ready: storage.ready,
        layout: storage.ready
          ? storage.namespace
            ? "per_user"
            : "legacy"
          : "unavailable",
      }),
    );
    if (!storage.ready && os.platform() !== "win32") {
      console.warn(
        "Private terminal saving is unavailable. Check the artifact-root errors above, then restart this client after correcting ownership or permissions. Do not run the client with sudo to bypass them.",
      );
    }
    await this.connect();
  }

  private getOsInfo(): OsInfo {
    return {
      platform: os.platform(),
      arch: os.arch(),
      release: os.release(),
      hostname: os.hostname(),
    };
  }

  private getCapabilities(): ClientCapabilities {
    return {
      commands: true,
      pty: isPtyAvailable(),
      commandStdin: this.privateArtifactStorageReady,
      ...(this.privateArtifactNamespace && {
        privateArtifactNamespace: this.privateArtifactNamespace,
      }),
      operationChannels: true,
      sessionRecovery: true,
    };
  }

  private async connect(): Promise<void> {
    console.log(chalk.blue("Connecting to HackerAI..."));

    try {
      const result = (await this.convexHttp.mutation(
        api.localSandbox.connect as never,
        {
          token: this.config.token,
          environmentId: await getEnvironmentId(),
          connectionName: this.config.name,
          clientVersion: CLIENT_VERSION,
          osInfo: this.getOsInfo(),
          capabilities: this.getCapabilities(),
        } as never,
      )) as ConnectResult;

      if (
        !result.success ||
        !result.centrifugoToken ||
        !result.centrifugoWsUrl
      ) {
        throw new Error(result.error || "Authentication failed");
      }

      this.userId = result.userId;
      this.connectionId = result.connectionId;
      this.heartbeatInactive = false;

      console.log(chalk.green("✓ Authenticated"));
      console.log(chalk.blue("Connecting to command relay..."));

      await this.setupCentrifugo(
        result.centrifugoWsUrl,
        result.centrifugoToken,
      );
      await this.markReady();
      this.startHeartbeat();
      console.log(
        chalk.green(
          `✓ Connected to command relay (${this.relayTransport ?? "unknown transport"})`,
        ),
      );
      console.log(chalk.bold(chalk.green("🎉 Local sandbox is ready!")));
      console.log(chalk.gray(`Connection: ${this.connectionId}`));
      console.log(
        chalk.gray(`In HackerAI, select this computer: ${os.hostname()}`),
      );
      console.log(
        chalk.gray("Keep this terminal open. Press Ctrl+C to disconnect."),
      );
      this.startIdleCheck();
    } catch (error: unknown) {
      const err = error as { data?: { message?: string }; message?: string };
      const errorMessage =
        err?.data?.message || err?.message || JSON.stringify(error);
      console.error(chalk.red("❌ Connection failed:"), errorMessage);
      if (
        errorMessage.includes("Invalid token") ||
        errorMessage.includes("token")
      ) {
        console.error(chalk.yellow("Please regenerate your token in Settings"));
      }
      const certificateCode = untrustedCertificateCode(error);
      if (certificateCode) {
        console.error(
          chalk.yellow(
            `This computer does not trust the server's certificate (${certificateCode}). If your network inspects HTTPS traffic, set NODE_EXTRA_CA_CERTS to your organization's CA certificate file (PEM), then connect again.`,
          ),
        );
      }
      await this.cleanup().catch((cleanupError: unknown) => {
        const detail =
          cleanupError instanceof Error
            ? cleanupError.message
            : String(cleanupError);
        console.warn(chalk.yellow(`⚠️  Cleanup incomplete: ${detail}`));
      });
      throw error;
    }
  }

  private async setupCentrifugo(
    wsUrl: string,
    initialToken: string,
  ): Promise<void> {
    this.staleReconnects = 0;
    const transportConfig = buildCentrifugoTransportConfig(wsUrl);
    const centrifuge = new Centrifuge(transportConfig.endpoints, {
      websocket: WebSocket as unknown as typeof globalThis.WebSocket,
      emulationEndpoint: transportConfig.emulationEndpoint,
      maxReconnectDelay: RELAY_MAX_RECONNECT_DELAY_MS,
      token: initialToken,
      getToken: async (): Promise<string> => {
        if (!this.connectionId) {
          throw new Error("Cannot refresh token: connectionId is null");
        }
        let result: RefreshTokenResult;
        try {
          result = (await this.convexHttp.mutation(
            api.localSandbox.refreshCentrifugoToken as never,
            {
              token: this.config.token,
              connectionId: this.connectionId,
            } as never,
          )) as RefreshTokenResult;
        } catch (error) {
          if (isInvalidTokenError(error)) {
            console.error(chalk.red("\n❌ Token rejected by server."));
            console.error(
              chalk.yellow("Please regenerate your token in Settings."),
            );
            this.disconnectForExit();
            this.requestExit(1, new Error("Centrifugo token was rejected"));
          } else {
            console.error(
              chalk.red("Failed to refresh Centrifugo token:"),
              error,
            );
          }
          throw error;
        }
        if (result.ok) return result.centrifugoToken;

        console.error(
          chalk.red(`\n❌ Connection terminated by server (${result.reason})`),
        );
        const reasonHint =
          result.disconnectReason === "token_regenerated"
            ? "Your token was regenerated; rerun with the new token."
            : result.disconnectReason === "presence_sweep"
              ? "Server presence sweep marked this connection stale."
              : result.disconnectReason === "command_unresponsive"
                ? "Server stopped this connection after repeated commands received no response. Restart HackerAI Local and try again."
                : result.disconnectReason === "desktop_kicked_by_new_session"
                  ? "A new desktop session took over."
                  : result.disconnectReason === "client_disconnect" ||
                      result.disconnectReason === "desktop_disconnect"
                    ? "This connection was explicitly disconnected."
                    : "Likely causes: token regenerated, or disconnected from another session.";
        console.error(chalk.yellow(reasonHint));
        console.error(
          chalk.gray(
            JSON.stringify({
              connectionId: result.connectionId,
              disconnectReason: result.disconnectReason,
              msSinceDisconnected: result.msSinceDisconnected,
              msSinceLastHeartbeat: result.msSinceLastHeartbeat,
              msSinceCreated: result.msSinceCreated,
            }),
          ),
        );
        // Disconnect Centrifuge synchronously before cleanup awaits slow
        // shutdown work so re-throwing below cannot restart token refresh.
        this.disconnectForExit();
        this.requestExit(
          1,
          new Error(`Centrifugo refresh aborted: ${result.reason}`),
        );
        throw new Error(`Centrifugo refresh aborted: ${result.reason}`);
      },
    });
    this.centrifuge = centrifuge;

    const channel = `sandbox:connection:${this.connectionId}#${this.userId}`;
    const subscription = centrifuge.newSubscription(channel);
    this.subscription = subscription;
    subscription.on("subscribed", () => {
      if (this.subscription === subscription) this.staleReconnects = 0;
    });
    this.publishQueue = new CentrifugoPublishQueue(async (message) => {
      if (!this.subscription) {
        throw new Error("Cannot publish: no active subscription");
      }
      await this.subscription.publish(message);
    });

    const handleIncoming = (message: unknown) => {
      if (this.isShuttingDown) return;

      if ((message as { type?: unknown } | null)?.type === SESSION_CHALLENGE) {
        this.answerSessionChallenge(message);
        return;
      }

      if (!isTargetedIncomingMessage(message)) {
        return;
      }

      if (message.targetConnectionId !== this.connectionId) {
        return;
      }

      this.lastActivityTime = Date.now();

      switch (message.type) {
        case "command":
          this.handleCommand(message as CentrifugoCommandMessage).catch(
            (error: unknown) => {
              const errorMsg =
                error instanceof Error ? error.message : JSON.stringify(error);
              console.error(chalk.red(`Error handling command: ${errorMsg}`));
            },
          );
          break;

        case "command_output_ack":
          this.acknowledgedOutputs
            .get(message.commandId)
            ?.acknowledge(message.sequence);
          break;

        case "command_output_resume":
          this.acknowledgedOutputs
            .get(message.commandId)
            ?.resume(message.sequence);
          break;

        case "command_cancel":
          this.handleCommandCancel(
            message as CentrifugoCommandCancelMessage,
          ).catch((error: unknown) => {
            console.error(
              chalk.red(
                `[CMD] Failed to handle cancellation: ${error instanceof Error ? error.message : String(error)}`,
              ),
            );
          });
          break;

        case "pty_create":
          this.handlePtyCreate(message as PtyCreateMessage).catch(
            (error: unknown) => {
              const errorMsg =
                error instanceof Error ? error.message : String(error);
              console.error(
                chalk.red(`[PTY] Error creating session: ${errorMsg}`),
              );
            },
          );
          break;

        case "pty_input":
          this.handlePtyInput(message as PtyInputMessage);
          break;

        case "pty_resize":
          this.handlePtyResize(message as PtyResizeMessage);
          break;

        case "pty_kill":
          this.handlePtyKill(message as PtyKillMessage);
          break;

        default:
          break;
      }
    };
    const operationRouter = new OperationChannelRouter<Subscription>(
      this.centrifuge,
      this.userId!,
      this.connectionId!,
      (operation) => {
        if (operation.kind === "pty") this.processRunner.stop(operation.id);
        if (operation.kind === "command") {
          const proc = this.activeStreamCommands.get(operation.id);
          if (proc) this.terminateProcessTree(proc);
        }
      },
    );
    this.operationRouter = operationRouter;
    this.subscription.on("publication", (ctx: PublicationContext) => {
      const message = this.incomingReassembler.accept(ctx.data);
      if (!message || this.isShuttingDown) return;
      void operationRouter
        .dispatch(message, handleIncoming)
        .catch((error: unknown) => {
          console.error("Operation subscription failed:", error);
        });
    });

    centrifuge.on("disconnected", (ctx) => {
      if (
        this.isShuttingDown ||
        this.exitRequested ||
        this.disconnectingForExit ||
        this.centrifuge !== centrifuge
      ) {
        return;
      }

      if (
        ctx.code === CENTRIFUGO_STALE_DISCONNECT_CODE &&
        this.staleReconnects < STALE_RECONNECT_LIMIT
      ) {
        this.staleReconnects += 1;
        console.log(
          chalk.yellow(
            `⚠️  Relay connection marked stale (${ctx.code}); reconnecting (${this.staleReconnects}/${STALE_RECONNECT_LIMIT})...`,
          ),
        );
        centrifuge.connect();
        return;
      }

      const isConnectionLimit =
        ctx.reason?.includes("connection limit") || ctx.code === 4503;
      if (isConnectionLimit) {
        console.error(
          chalk.red(
            "❌ Connection limit reached. The server has too many active connections.",
          ),
        );
        console.error(
          chalk.yellow("Please try again later or contact support."),
        );
        this.requestExit(1, new Error("Centrifugo connection limit reached"));
        return;
      }

      const detail = ctx.reason
        ? `${ctx.reason} (code ${ctx.code})`
        : `code ${ctx.code}`;
      console.error(chalk.red(`❌ Disconnected from Centrifugo: ${detail}`));
      this.requestExit(1, new Error(`Disconnected from Centrifugo: ${detail}`));
    });

    // The SDK reconnects on its own and keeps this connection's identity, so
    // a waiting run can resume. Say so: a silent drop looks like a hang.
    let relayInterrupted = false;
    let relayConnectedOnce = false;
    this.centrifuge.on("connecting", () => {
      if (this.isShuttingDown || !relayConnectedOnce || relayInterrupted)
        return;
      relayInterrupted = true;
      console.log(
        chalk.yellow("⚠️  Relay connection interrupted; reconnecting..."),
      );
    });

    this.centrifuge.on("connected", (ctx) => {
      this.relayTransport = ctx.transport;
      relayConnectedOnce = true;
      if (relayInterrupted && !this.isShuttingDown) {
        console.log(chalk.green("✓ Relay connection restored"));
      }
      relayInterrupted = false;
    });

    const ready = new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        reject(new Error("Timed out connecting to the command relay"));
      }, 20_000);
      const finish = (error?: Error) => {
        clearTimeout(timeout);
        if (error) reject(error);
        else resolve();
      };
      this.subscription?.once("subscribed", () => finish());
      this.subscription?.on("error", (ctx) => {
        console.warn(
          chalk.yellow(
            `Command relay subscription error; retrying: ${ctx.error?.message ?? "unknown"}`,
          ),
        );
      });
    });

    this.subscription.subscribe();
    this.centrifuge.connect();
    await ready;
  }

  private async publishToChannel(
    data: CentrifugoOutgoingMessage,
  ): Promise<void> {
    if (!this.publishQueue) {
      console.error(chalk.red("Cannot publish: no active subscription"));
      return;
    }
    try {
      const queue = this.publishQueue;
      const subscription = this.subscription;
      const payload = data as unknown as Record<string, unknown>;
      if (this.operationRouter) {
        await this.operationRouter.publish(payload, (value) =>
          subscription!.publish(value),
        );
      } else {
        await queue.publish(payload);
      }
    } catch (err: unknown) {
      if (err instanceof RelayOutputOverflowError) throw err;
      const msg = err instanceof Error ? err.message : JSON.stringify(err);
      console.error(chalk.red(`Publish failed: ${msg}`));
      throw err;
    }
  }

  /**
   * Answer the run observer with this process's identity and the commands it
   * can still replay output for. Never starts or repeats an execution.
   */
  private answerSessionChallenge(message: unknown): void {
    const connectionId = this.connectionId;
    const queue = this.publishQueue;
    if (!connectionId || !queue) return;
    const proof = answerSessionChallenge(message, {
      connectionId,
      launchId: this.launchId,
      retainsOutput: (commandId) =>
        this.acknowledgedOutputs.get(commandId)?.resumable === true,
    });
    if (!proof) return;
    queue.publish(proof).catch(() => {
      // The observer asks again within its own fixed window.
    });
  }

  private async handleCommand(msg: CentrifugoCommandMessage): Promise<void> {
    const { commandId } = msg;
    const router = this.operationRouter;
    // Retain output only when the receiver asked for it and the command has
    // its own channel; otherwise keep the existing unsequenced stream.
    if (
      msg.outputProtocol !== "ack-v1" ||
      !router?.retainCommandOutput(commandId)
    ) {
      return this.runCommand(msg, this.relayOutput(commandId));
    }

    const stream = new AcknowledgedCommandOutput(
      commandId,
      Date.now() + (msg.timeout ?? 30_000) + COMMAND_OUTPUT_DELIVERY_GRACE_MS,
      (frame) => router.publish(frame as unknown as Record<string, unknown>),
      () => !this.isShuttingDown && this.operationRouter === router,
      (settlement) => {
        // A receiver that stays away while output keeps arriving fills the
        // window. As with an unretained stream, stop the producer.
        const proc = this.activeStreamCommands.get(commandId);
        if (settlement.reason === "buffer_limit" && proc)
          this.terminateProcessTree(proc);
      },
      router.overlappingOutput,
    );
    this.acknowledgedOutputs.set(commandId, stream);
    try {
      await this.runCommand(msg, async (chunk) => {
        if (chunk.data === undefined) return stream.append(chunk);
        for (const data of splitCommandOutput(chunk.data))
          stream.append({ ...chunk, data });
      });
      // The process has ended; its output may still be in flight. A relay
      // drop replays the retained frames, never the command.
      await stream.delivered;
    } catch (error: unknown) {
      // A cancellation or this client's own shutdown has nothing to report.
      if (stream.canceled || this.isShuttingDown) return;
      console.warn(
        chalk.yellow(`[CMD] Output delivery incomplete for ${commandId}`),
      );
      // Report completeness as unknown; never a synthesized exit or a rerun.
      if (this.operationRouter === router && !this.isShuttingDown) {
        await router
          .publish({
            type: "command_output_unavailable",
            commandId,
            message:
              error instanceof Error
                ? error.message
                : "Command output recovery failed",
          })
          .catch(() => {});
      }
    } finally {
      stream.stop();
      this.acknowledgedOutputs.delete(commandId);
      // After a cancellation the route stays until its own deadline, so a
      // lost cancellation reply can still be answered on retry.
      if (!stream.canceled) router.closeCommand(commandId);
    }
  }

  /** Unretained output: published once, as it is produced. */
  private relayOutput(commandId: string): CommandOutputSink {
    return (chunk) =>
      this.publishToChannel({
        ...chunk,
        commandId,
      } as CentrifugoOutgoingMessage);
  }

  private async runCommand(
    msg: CentrifugoCommandMessage,
    emit: CommandOutputSink,
  ): Promise<void> {
    const {
      commandId,
      command,
      stdin,
      stdinEncoding,
      env,
      cwd,
      timeout,
      background,
      displayName,
    } = msg;

    // Determine what to show in console:
    // - displayName === "" (empty string): hide command entirely
    // - displayName === "something": show that instead of command
    // - displayName === undefined: show actual command
    const shouldShow = displayName !== "";
    const displayText = displayName || commandDisplayText(command);
    if (shouldShow) {
      console.log(chalk.cyan(`▶ ${background ? "[BG] " : ""}${displayText}`));
    }

    try {
      const fullCommand = command;

      // Start the shell in the directory instead of prefixing `cd "<cwd>"`.
      // No shell parses the path, so spaces, quotes, `$` and a trailing
      // backslash (which escapes Bash's closing quote) cannot break it.
      const workingDirectory = cwd && cwd.trim() !== "" ? cwd : undefined;
      if (workingDirectory) assertDirectory(workingDirectory);
      const processEnv = commandProcessEnv(
        process.env,
        env,
        this.commandIdentity?.home,
      );

      if (background) {
        if (stdin !== undefined) {
          throw new Error("Background commands do not accept stdin");
        }
        const pid = await this.spawnBackground(
          fullCommand,
          workingDirectory,
          processEnv,
        );
        await emit({ type: "exit", exitCode: 0, pid });
        console.log(
          chalk.green(`✓ Background process started with PID: ${pid}`),
        );
        return;
      }

      await this.streamCommand(
        commandId,
        fullCommand,
        timeout,
        shouldShow,
        displayText,
        stdin === undefined
          ? undefined
          : stdinEncoding === "base64"
            ? Buffer.from(stdin, "base64")
            : stdin,
        workingDirectory,
        processEnv,
        emit,
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      await emit({ type: "error", message: truncateOutput(message) });
      console.log(chalk.red(`✗ ${displayText}: ${message}`));
    }
  }

  private async handleCommandCancel(
    msg: CentrifugoCommandCancelMessage,
  ): Promise<void> {
    const proc = this.activeStreamCommands.get(msg.commandId);
    const canceled = proc
      ? await confirmProcessTermination(
          proc,
          () => this.terminateProcessTree(proc),
          undefined,
          () => isProcessTreeTerminationConfirmed(proc),
        )
      : true;
    await this.publishToChannel({
      type: "command_cancel_result",
      commandId: msg.commandId,
      canceled,
    });
    // A confirmed cancellation has no output left to deliver.
    if (canceled) this.acknowledgedOutputs.get(msg.commandId)?.cancel();
  }

  private terminateProcessTree(proc: ChildProcess): void {
    const pid = proc.pid;
    if (!pid) {
      proc.kill("SIGKILL");
      return;
    }

    if (os.platform() === "win32") {
      spawn(
        windowsSystemExecutable("taskkill.exe"),
        ["/PID", String(pid), "/T", "/F"],
        {
          stdio: "ignore",
          windowsHide: true,
        },
      );
      return;
    }

    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      proc.kill("SIGTERM");
    }

    setTimeout(() => {
      if (isProcessTreeTerminationConfirmed(proc)) {
        return;
      }
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        proc.kill("SIGKILL");
      }
    }, 1000).unref();
  }

  private async terminateActiveStreamCommands(): Promise<void> {
    const commands = [...this.activeStreamCommands.entries()];
    const results = await Promise.all(
      commands.map(async ([commandId, proc]) => {
        console.log(
          chalk.yellow(`[CMD] Terminating active command ${commandId}`),
        );
        const confirmed = await confirmProcessTermination(
          proc,
          () => this.terminateProcessTree(proc),
          undefined,
          () => isProcessTreeTerminationConfirmed(proc),
        );
        if (confirmed) this.activeStreamCommands.delete(commandId);
        return confirmed;
      }),
    );
    const unconfirmed = results.filter((confirmed) => !confirmed).length;
    if (unconfirmed > 0) {
      throw new Error(
        `Could not confirm termination of ${unconfirmed} command process tree(s)`,
      );
    }
  }

  private async streamCommand(
    commandId: string,
    fullCommand: string,
    timeout: number | undefined,
    shouldShow: boolean,
    displayText: string,
    stdin?: string | Buffer,
    cwd?: string,
    processEnv?: NodeJS.ProcessEnv,
    emit: CommandOutputSink = this.relayOutput(commandId),
  ): Promise<void> {
    const startTime = Date.now();
    const commandTimeout = timeout ?? 30000;

    return new Promise<void>((resolve) => {
      let killed = false;
      let timeoutId: NodeJS.Timeout | undefined;

      const spawnSpec = buildShellSpawn(
        DEFAULT_SHELL.shell,
        DEFAULT_SHELL.shellFlag,
        fullCommand,
      );
      const env =
        processEnv ??
        commandProcessEnv(process.env, undefined, this.commandIdentity?.home);
      const proc = spawn(DEFAULT_SHELL.shell, spawnSpec.args, {
        cwd,
        stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
        detached: os.platform() !== "win32",
        ...(this.commandIdentity && {
          uid: this.commandIdentity.uid,
          gid: this.commandIdentity.gid,
        }),
        ...(env && { env }),
        ...spawnSpec.options,
      });
      this.activeStreamCommands.set(commandId, proc);

      if (stdin !== undefined) {
        proc.stdin?.on("error", () => {
          // The child exit path reports the command result. EPIPE here only
          // means it stopped reading before the complete private payload.
        });
        proc.stdin?.end(stdin);
      }

      if (commandTimeout > 0) {
        timeoutId = setTimeout(() => {
          killed = true;
          this.terminateProcessTree(proc);
        }, commandTimeout);
      }

      const stderrTail = shouldShow
        ? new BoundedStringTail(64 * 1024)
        : undefined;
      // Pipe reads can end inside a multibyte UTF-8 character; decode each
      // stream incrementally so split characters are not replaced with U+FFFD.
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");

      const publishStdout = (chunk: string) => {
        if (!chunk) return;
        emit({ type: "stdout", data: chunk }).catch((err: unknown) => {
          if (err instanceof RelayOutputOverflowError) return;
          console.error(
            chalk.red(
              `[ERROR] Failed to publish stdout: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        });
      };

      const publishStderr = (chunk: string) => {
        if (!chunk) return;
        // Retain only a bounded diagnostic tail for the local exit display.
        stderrTail?.append(chunk);
        emit({ type: "stderr", data: chunk }).catch((err: unknown) => {
          if (err instanceof RelayOutputOverflowError) return;
          console.error(
            chalk.red(
              `[ERROR] Failed to publish stderr: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        });
      };

      proc.stdout?.on("data", (data: Buffer) =>
        publishStdout(stdoutDecoder.write(data)),
      );
      proc.stderr?.on("data", (data: Buffer) =>
        publishStderr(stderrDecoder.write(data)),
      );

      proc.on("close", async (code, signal) => {
        if (timeoutId) clearTimeout(timeoutId);
        this.activeStreamCommands.delete(commandId);
        publishStdout(stdoutDecoder.end());
        publishStderr(stderrDecoder.end());

        const duration = Date.now() - startTime;
        const exitCode = killed ? 124 : (code ?? 1);

        if (killed) {
          emit({
            type: "stderr",
            data: "\n[Command timed out and was terminated]",
          }).catch((err: unknown) => {
            if (err instanceof RelayOutputOverflowError) return;
            console.error(
              chalk.red(
                `[ERROR] Failed to publish timeout stderr: ${err instanceof Error ? err.message : String(err)}`,
              ),
            );
          });
        }

        await emit({ type: "exit", exitCode }).catch((err: unknown) => {
          if (err instanceof RelayOutputOverflowError) return;
          console.error(
            chalk.red(
              `[CRITICAL] Failed to publish EXIT message: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        });

        if (shouldShow) {
          if (killed) {
            console.log(
              chalk.yellow(
                `Timed out: ${displayText} (limit ${commandTimeout}ms, exit ${exitCode})`,
              ),
            );
          } else if (
            signal === "SIGINT" ||
            signal === "SIGTERM" ||
            signal === "SIGKILL"
          ) {
            console.log(
              chalk.yellow(
                `Stopped: ${displayText} (${signal}, ${duration}ms)`,
              ),
            );
          } else if (exitCode === 0) {
            console.log(
              chalk.green(`✓ ${displayText} ${chalk.gray(`(${duration}ms)`)}`),
            );
          } else {
            console.log(
              chalk.red(
                `✗ ${displayText} ${chalk.gray(`(${signal ? `${signal}, ` : ""}exit ${exitCode}, ${duration}ms)`)}`,
              ),
            );
          }
          const trimmedStderr =
            exitCode !== 0 ? (stderrTail?.toString().trim() ?? "") : "";
          if (trimmedStderr) {
            const indented = trimmedStderr
              .split("\n")
              .map((l) => `  ${l}`)
              .join("\n");
            console.log(chalk.red(indented));
          }
        }

        resolve();
      });

      proc.on("error", async (error) => {
        if (timeoutId) clearTimeout(timeoutId);
        this.activeStreamCommands.delete(commandId);
        emit({ type: "error", message: error.message }).catch(
          (err: unknown) => {
            if (err instanceof RelayOutputOverflowError) return;
            console.error(
              chalk.red(
                `[ERROR] Failed to publish error message: ${err instanceof Error ? err.message : String(err)}`,
              ),
            );
          },
        );
        await emit({ type: "exit", exitCode: 1 }).catch((err: unknown) => {
          if (err instanceof RelayOutputOverflowError) return;
          console.error(
            chalk.red(
              `[CRITICAL] Failed to publish EXIT after process error: ${err instanceof Error ? err.message : String(err)}`,
            ),
          );
        });
        resolve();
      });
    });
  }

  private async spawnBackground(
    fullCommand: string,
    cwd?: string,
    processEnv?: NodeJS.ProcessEnv,
  ): Promise<number> {
    const spawnSpec = buildShellSpawn(
      DEFAULT_SHELL.shell,
      DEFAULT_SHELL.shellFlag,
      fullCommand,
    );
    const env =
      processEnv ??
      commandProcessEnv(process.env, undefined, this.commandIdentity?.home);
    const child = spawn(DEFAULT_SHELL.shell, spawnSpec.args, {
      cwd,
      detached: os.platform() !== "win32",
      stdio: "ignore",
      ...(this.commandIdentity && {
        uid: this.commandIdentity.uid,
        gid: this.commandIdentity.gid,
      }),
      ...(env && { env }),
      ...spawnSpec.options,
    });
    child.unref();
    return child.pid ?? -1;
  }

  private async handlePtyCreate(msg: PtyCreateMessage): Promise<void> {
    const { sessionId, command, cols, rows, cwd, env } = msg;

    console.log(
      chalk.cyan(
        `[PTY] Creating session ${sessionId}: ${commandDisplayText(command)}`,
      ),
    );

    try {
      const opts: ProcessRunOptions = {};
      if (cols !== undefined) opts.cols = cols;
      if (rows !== undefined) opts.rows = rows;
      if (cwd !== undefined) opts.cwd = cwd;
      if (env !== undefined) opts.env = env;

      const result: ProcessRunResult = this.processRunner.run(
        sessionId,
        command,
        opts,
      );

      await this.publishToChannel({
        type: "pty_ready",
        sessionId,
        pid: result.pid,
      });

      console.log(
        chalk.green(`[PTY] Session ${sessionId} ready (pid ${result.pid})`),
      );
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        chalk.red(`[PTY] Failed to create session ${sessionId}: ${message}`),
      );
      await this.publishToChannel({
        type: "pty_error",
        sessionId,
        message,
      });
    }
  }

  private handlePtyInput(msg: PtyInputMessage): void {
    const { sessionId, data } = msg;
    try {
      const ok = this.processRunner.write(sessionId, data);
      if (!ok) {
        console.warn(
          chalk.yellow(`[PTY] Write to unknown session ${sessionId}`),
        );
        this.publishPtyError(sessionId, `PTY session ${sessionId} not found`);
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        chalk.red(`[PTY] Failed to write to session ${sessionId}: ${message}`),
      );
      this.publishPtyError(sessionId, message);
    }
  }

  private handlePtyResize(msg: PtyResizeMessage): void {
    const { sessionId, cols, rows } = msg;
    const ok = this.processRunner.resize(sessionId, cols, rows);
    if (!ok) {
      console.warn(
        chalk.yellow(`[PTY] Resize for unknown session ${sessionId}`),
      );
    }
  }

  private handlePtyKill(msg: PtyKillMessage): void {
    const { sessionId, signal } = msg;
    console.log(
      chalk.yellow(
        `[PTY] Killing session ${sessionId}${signal ? ` (signal: ${signal})` : ""}`,
      ),
    );
    try {
      const ok = this.processRunner.stop(sessionId, signal);
      if (!ok) {
        console.warn(
          chalk.yellow(`[PTY] Kill for unknown session ${sessionId}`),
        );
        this.publishPtyError(sessionId, `PTY session ${sessionId} not found`);
      }
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(
        chalk.red(`[PTY] Failed to kill session ${sessionId}: ${message}`),
      );
      this.publishPtyError(sessionId, message);
    }
  }

  // Owner- and token-validated; records the heartbeat without changing
  // connection membership. Fails once the connection is no longer active.
  private async markReady(): Promise<void> {
    await this.readinessHttp.mutation(
      api.localSandbox.ready as never,
      {
        token: this.config.token,
        connectionId: this.connectionId,
      } as never,
    );
  }

  private startHeartbeat(): void {
    // Mark fresh as soon as the relay resubscribes after a transient drop.
    this.subscription?.on("subscribed", () => this.requestHeartbeat());
    this.scheduleHeartbeat();
  }

  private scheduleHeartbeat(): void {
    if (this.isShuttingDown || this.heartbeatInactive) return;
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = undefined;
      this.requestHeartbeat();
    }, RELAY_HEARTBEAT_INTERVAL_MS);
  }

  // Serialized: at most one heartbeat in flight; a request that arrives
  // meanwhile runs once after it settles.
  private requestHeartbeat(): void {
    if (this.isShuttingDown || this.heartbeatInactive) return;
    if (this.heartbeatInFlight) {
      this.heartbeatRequested = true;
      return;
    }
    if (this.heartbeatTimer) {
      clearTimeout(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    // Only a subscribed client is live; heartbeats while disconnected would
    // hide a relay that never comes back from the presence sweep.
    if (this.subscription?.state !== SubscriptionState.Subscribed) {
      this.scheduleHeartbeat();
      return;
    }
    this.heartbeatInFlight = true;
    const connectionId = this.connectionId;
    void this.markReady()
      .then(
        () => {
          if (this.heartbeatFailing && !this.isShuttingDown) {
            console.log(chalk.green("✓ Relay heartbeat restored"));
          }
          this.heartbeatFailing = false;
        },
        (error: unknown) => {
          if (this.isShuttingDown) return;
          if (isConnectionInactiveError(error)) {
            // Retrying cannot succeed and only repeats the server error.
            // Keep the process and its commands running; a restart
            // registers a new connection.
            if (connectionId === this.connectionId)
              this.stopInactiveHeartbeat();
            return;
          }
          if (this.heartbeatFailing) return;
          this.heartbeatFailing = true;
          const message =
            error instanceof Error ? error.message : String(error);
          console.warn(chalk.yellow(`⚠️  Relay heartbeat failed: ${message}`));
        },
      )
      .finally(() => {
        this.heartbeatInFlight = false;
        if (this.heartbeatRequested) {
          this.heartbeatRequested = false;
          this.requestHeartbeat();
        } else {
          this.scheduleHeartbeat();
        }
      });
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearTimeout(this.heartbeatTimer);
    this.heartbeatTimer = undefined;
    this.heartbeatRequested = false;
  }

  private stopInactiveHeartbeat(): void {
    this.heartbeatInactive = true;
    this.stopHeartbeat();
    console.error(
      chalk.red(
        "\n❌ HackerAI no longer accepts this connection. Relay heartbeats stopped.",
      ),
    );
    console.error(
      chalk.yellow(
        "Restart HackerAI Local to reconnect. If you regenerated your token, rerun with the new token.",
      ),
    );
  }

  private startIdleCheck(): void {
    this.idleCheckInterval = setInterval(() => {
      if (
        this.activeStreamCommands.size > 0 ||
        this.acknowledgedOutputs.size > 0 ||
        this.processRunner.hasActiveSessions?.()
      ) {
        this.lastActivityTime = Date.now();
        return;
      }
      const idleTime = Date.now() - this.lastActivityTime;
      if (idleTime >= IDLE_TIMEOUT_MS) {
        const idleMinutes = Math.floor(idleTime / 60000);
        console.log(
          chalk.yellow(
            `\n⏰ Idle timeout: No commands received for ${idleMinutes} minutes`,
          ),
        );
        console.log(chalk.yellow("Auto-terminating to save resources..."));
        this.requestExit(0, new Error("Local sandbox idle timeout"));
      }
    }, IDLE_CHECK_INTERVAL_MS);
  }

  private stopIdleCheck(): void {
    if (this.idleCheckInterval) {
      clearInterval(this.idleCheckInterval);
      this.idleCheckInterval = undefined;
    }
  }

  /**
   * Tell a run waiting on this connection that it left on purpose. Without
   * it, a run that could recover a relay drop would wait out its whole window
   * after Ctrl+C. A crash or kill sends nothing and is bounded by that window.
   */
  private async publishSessionEnded(): Promise<void> {
    const subscription = this.subscription;
    const connectionId = this.connectionId;
    if (
      !subscription ||
      !connectionId ||
      subscription.state !== SubscriptionState.Subscribed
    )
      return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      // Shutdown continues whether or not the notice could be sent.
      Promise.resolve()
        .then(() => subscription.publish({ type: SESSION_ENDED, connectionId }))
        .catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SESSION_ENDED_PUBLISH_TIMEOUT_MS);
      }),
    ]);
    clearTimeout(timer);
  }

  async cleanup(): Promise<void> {
    if (this.cleanupPromise) return this.cleanupPromise;
    this.cleanupPromise = this.performCleanup().catch((error) => {
      this.cleanupPromise = undefined;
      throw error;
    });
    return this.cleanupPromise;
  }

  private async performCleanup(): Promise<void> {
    console.log(chalk.blue("\n🧹 Cleaning up..."));

    this.isShuttingDown = true;
    this.stopIdleCheck();
    this.stopHeartbeat();
    // Before anything slow: a run waiting on this client should stop now.
    await this.publishSessionEnded();
    for (const stream of this.acknowledgedOutputs.values()) stream.stop();
    this.acknowledgedOutputs.clear();

    // Stop all PTY sessions
    this.processRunner.stopAll();

    // Stop all active streamed commands before dropping the realtime connection.
    await this.terminateActiveStreamCommands();

    // Disconnect Centrifugo
    const subscription = this.subscription;
    this.subscription = undefined;
    if (subscription) {
      subscription.unsubscribe();
      subscription.removeAllListeners();
      subscription.on("error", IGNORE_RELAY_ERROR);
      this.centrifuge?.removeSubscription(subscription);
    }
    this.publishQueue?.close();
    this.publishQueue = undefined;
    this.operationRouter?.stop();
    this.operationRouter = undefined;
    if (this.centrifuge) {
      this.centrifuge.disconnect();
      this.centrifuge.removeAllListeners();
      this.centrifuge.on("error", IGNORE_RELAY_ERROR);
      this.centrifuge = undefined;
    }

    if (this.connectionId) {
      let disconnectTimeout: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          this.convexHttp.mutation(
            api.localSandbox.disconnect as never,
            {
              token: this.config.token,
              connectionId: this.connectionId,
            } as never,
          ),
          new Promise<never>(
            (_, reject) =>
              (disconnectTimeout = setTimeout(
                () => reject(new Error("Disconnect timed out after 5 seconds")),
                5_000,
              )),
          ),
        ]);
        console.log(chalk.green("✓ Disconnected"));
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        console.warn(chalk.yellow(`⚠️  Failed to disconnect: ${message}`));
      } finally {
        if (disconnectTimeout) clearTimeout(disconnectTimeout);
      }
    }
  }
}

export function main(): void {
  const args = process.argv.slice(2);
  // Show help
  if (args.includes("--help") || args.includes("-h")) {
    console.log(`
${chalk.bold("HackerAI Local Sandbox Client")}

${chalk.yellow("Usage:")}
  npx @hackerai/local --token TOKEN [options]
  npx @hackerai/local --token-file PRIVATE_FILE [options]

${chalk.yellow("Options:")}
  --token TOKEN       Included in the Remote Control connect command
  --token-file PATH   Alternate private token source without a process argument
  --name NAME         Optional connection name fallback (default: hostname)
  --convex-url URL    Override Convex backend URL (for development)
  --help, -h          Show this help message

${chalk.yellow("Examples:")}
  npx @hackerai/local --token hsb_abc123
  npx @hackerai/local --token hsb_abc123 --name "Work PC"

${CONNECT_HELP}

${chalk.red("⚠️  Security Warning:")}
  Commands run directly on your OS without any isolation.
  Only connect machines you trust and control.

${chalk.cyan("Auto-termination:")}
  The client automatically terminates after 1 hour of inactivity (no commands
  executed) to save system resources.
`);
    process.exit(0);
  }

  let client: LocalSandboxClient;
  try {
    const options = parseCliOptions(args);
    client = new LocalSandboxClient({
      token: options.token ?? readProtectedTokenFile(options.tokenFile!),
      name: options.name ?? os.hostname(),
      convexUrl: options.convexUrl ?? PRODUCTION_CONVEX_URL,
    });
  } catch (error) {
    console.error(
      chalk.red(
        error instanceof Error
          ? error.message
          : "Unable to start HackerAI Local.",
      ),
    );
    console.error(chalk.yellow(CONNECT_HELP));
    process.exit(1);
    return;
  }

  process.on("SIGINT", async () => {
    console.log(chalk.yellow("\n🛑 Shutting down..."));
    try {
      await client.cleanup();
      process.exit(0);
    } catch (error) {
      console.error(
        chalk.red(
          `Cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
        ),
      );
      process.exit(1);
    }
  });

  // SIGHUP: the terminal window was closed. Without a handler the process
  // dies silently and a waiting run cannot tell that from a relay drop.
  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    process.on(signal, async () => {
      try {
        await client.cleanup();
        process.exit(0);
      } catch (error) {
        console.error(
          chalk.red(
            `Cleanup failed: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
        process.exit(1);
      }
    });
  }

  client.start().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(chalk.red("Fatal error:"), message);
    process.exit(1);
  });
}

if (require.main === module) {
  main();
}
