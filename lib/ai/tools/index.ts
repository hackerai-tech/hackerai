import { createCloudNetworkPrompt } from "@/lib/cloud-network/prompt";
import { renderTaskNetworkPrompt } from "@/lib/cloud-network/task-prompt";
import {
  isLimitedTaskNetworkPolicy,
  shouldDisableServerWebToolsForTaskPolicy,
} from "@/lib/cloud-network/task-policy";
import { BrowserSessions } from "./utils/browser-sessions";
import { IsolatedBrowserSandboxManager } from "./utils/isolated-browser-sandbox";
import type { IsolatedTaskNetworkController } from "./utils/isolated-task-sandbox";
import { createRunTemplateResolver } from "./utils/e2b-template-build";
import { guardSavedLoginOutput } from "@/lib/saved-logins/shared/output-guard";
import type { SavedLoginRunHooks } from "@/lib/saved-logins/shared/run-hooks";
import { hasSavedLoginRuntimeIsolation } from "@/lib/security/saved-login-runtime-isolation";
import { createBrowserHandoff } from "./browser-handoff";
import { createProtectedBrowser } from "./protected-browser";
import { DefaultSandboxManager } from "./utils/sandbox-manager";
import {
  HybridSandboxManager,
  type LocalConnectionPin,
  type SandboxPreference,
} from "./utils/hybrid-sandbox-manager";
import { TodoManager } from "./utils/todo-manager";
import { createRunTerminalCmd } from "./run-terminal-cmd";
import { createInteractTerminalSession } from "./interact-terminal-session";
import { createGetTerminalFiles } from "./get-terminal-files";
import { createFile, createFileEdit, createFileWrite } from "./file";
import {
  createFileViewPreviewUrlResolver,
  type FileViewPreviewUrlRenewalSummary,
} from "./utils/file-view-preview-urls";
import { getSandboxUploadedFileUrl } from "./utils/sandbox-file-uploader";
import type { Id } from "@/convex/_generated/dataModel";
import type { OwnerCheckedUserImageUrl } from "@/lib/utils/file-transform-utils";
import { createWebSearch } from "./web-search";
import { createOpenUrlTool } from "./open-url";
import { createTodoWrite } from "./todo-write";
import {
  createCreateNote,
  createListNotes,
  createUpdateNote,
  createDeleteNote,
  createGetNote,
} from "./notes";
import {
  createCreateVulnerabilityReport,
  createListReports,
  createGetReport,
  createUpdateVulnerabilityReport,
} from "./findings";
import {
  createCompleteFindingRetest,
  createGetFindingRetests,
  createStartFindingRetest,
} from "./finding-retests";
import {
  createCompleteFindingHunt,
  createGetFindingHunts,
  createRecordFindingHuntCandidate,
  createStartFindingHunt,
} from "./finding-hunts";
import { createComposeBountyReport } from "./finding-bounty-report";
import {
  createCheckFindingIndependently,
  type StartFindingCheck,
} from "./check-finding-independently";
import { createManageSchedules } from "./schedules";
import type { ScheduledAgentRunTemplate } from "@/lib/schedules/agent-run";
// match tool removed — usage analytics showed it wasn't being used enough to justify
// the added complexity. The agent should use run_terminal_cmd with rg instead.
// import { createMatch } from "./match";
import type { ToolSet, UIMessageStreamWriter } from "ai";
import type { Sandbox } from "@e2b/code-interpreter";
import type {
  ChatMode,
  ToolContext,
  Todo,
  AnySandbox,
  AppendMetadataStreamFn,
  SubscriptionTier,
  SandboxBootInfo,
  ToolFailureLogger,
  AgentToolApprovalRequester,
  AgentActiveTimeMeasurer,
  SandboxManager,
  ReaderUsageReporter,
} from "@/types";
import { isAgentMode } from "@/lib/utils/mode-helpers";
import type { Geo } from "@vercel/functions";
import { FileAccumulator } from "./utils/file-accumulator";
import { BackgroundProcessTracker } from "./utils/background-process-tracker";
import { ptySessionManager } from "./utils/pty-session-manager";
import { createPtyParserLogBudget } from "./utils/pty-output-formatter";
import {
  getCloudSandboxProviderForInstance,
  isE2BSandbox,
} from "./utils/sandbox-types";
import { getSandboxWithFallbackGuard } from "./utils/sandbox-fallback";
import { SANDBOX_ENVIRONMENT_TOOLS } from "./utils/sandbox-tools";
import {
  createE2BResourcePressureObserver,
  registerCloudHealthTempStorageObserver,
  registerCloudHealthWindowObserver,
  type CloudHealthExperimentTracker,
} from "@/lib/analytics/sandbox-resource-pressure";
import { e2bCostPerMs } from "./utils/e2b-cost";
import { getE2BSandboxBilledResources } from "./utils/e2b-workspace-size";
import { observeWorkspaceMemoryAtRunEnd } from "./utils/cloud-workspace-sizing";
import { phLogger } from "@/lib/posthog/server";
import type { TriggerRunRegion } from "@/lib/api/trigger-region";
import type { CloudSandboxAcquisitionContext } from "./utils/cloud-sandbox";
import type {
  CloudSandboxProvider,
  CloudSandboxSelectionReason,
} from "./utils/cloud-sandbox-provider";
import {
  releaseE2BSandboxIdleLeaseBestEffort,
  startE2BSandboxLeaseHeartbeat,
  type E2BSandboxLeaseHeartbeat,
} from "./utils/e2b-lease";

export { isE2BSandbox };

export type CreateToolsRuntimePolicy = {
  signal?: AbortSignal;
  /** The one local connection this run may use (automatic continuation). */
  localConnectionPin?: LocalConnectionPin;
  allowedToolNames?: readonly string[];
  additionalTools?: (context: ToolContext) => ToolSet;
  ptyScopeId?: string;
  chargeSandboxRuntime?: boolean;
  cloudSandboxProvider?: CloudSandboxProvider;
  cloudSandboxSelectionReason?: CloudSandboxSelectionReason;
  triggerRegion?: TriggerRunRegion;
  environment?: string;
  keepE2BLeaseAliveForRun?: boolean;
  browserAgentId?: string;
  onBrowserOwnershipLost?: () => void;
  onReaderUsage?: ReaderUsageReporter;
  /** Human approval for host commands the guard flags, in every permission
   * mode. Without it, flagged commands on a user's machine are refused. */
  requestHostCommandApproval?: AgentToolApprovalRequester;
  /** Parent Agent runs only: stop after an abandoned handoff was committed.
   * Omitting it keeps an uncontrolled handoff holding the run. */
  onBrowserHandoffAbandoned?: () => void;
  /** Expose Agent retest history tools only when the caller has already
   * evaluated the finding retest rollout for this user. The tools re-check
   * the flag and fail closed on every call. */
  findingRetestToolsEnabled?: boolean;
  /** notes_relevant_recall_v1 decision for this request: compact list_notes,
   * target/observation metadata and get_note. Off keeps the legacy tools. */
  notesRelevantRecallEnabled?: boolean;
  /** Expose variant hunt tools only when the caller already evaluated the
   * hunt rollout for this user. Starting a hunt re-checks the flag. */
  findingHuntToolsEnabled?: boolean;
  /** Expose compose_bounty_report only when the caller already evaluated the
   * bug bounty report rollout for this user. The tool re-checks the flag. */
  findingBountyReportToolsEnabled?: boolean;
  /** finding_project_occurrences_v1 decision for this run. Off keeps finding
   * comparison and report access inside the current chat. */
  projectFindingsEnabled?: boolean;
  /** Durable Agent runs with finding_independent_check_v1 on: starts an
   * independent check of a finding this run just created. */
  checkCreatedFinding?: StartFindingCheck;
  /** Same runs, once the chat is about a saved finding: starts the check the
   * user asked for. */
  checkFindingOnDemand?: StartFindingCheck;
  /** Present only when the caller already found Schedules available for this
   * user; carries the request's organization for saved schedules. The tool
   * re-checks access on every call. */
  scheduleTools?: {
    organizationId?: string;
    /** Present when this run can create Agent tasks; see createManageSchedules. */
    agentRun?: ScheduledAgentRunTemplate;
  };
  /** Durable Agent runs only: keep run-minted file-view preview URLs fresh
   * across tool rebuilds and provider requests (`renewProviderImageUrls`). */
  renewFileViewPreviewUrls?: boolean;
  /** With `renewFileViewPreviewUrls`: the user image URLs this run's
   * `processMessageFiles` call obtained from the owner-checked lookup. */
  ownerCheckedUserImageUrls?: readonly OwnerCheckedUserImageUrl[];
  /** Durable parent Agent runs with saved logins enabled for this user:
   * saving from a takeover, loading the chat's logins, and redaction. */
  savedLogins?: SavedLoginRunHooks<AnySandbox>;
  /** Scheduled runs load selected logins unattended and never accept saves. */
  allowSavedLoginSaves?: boolean;
  /** Test hook: inject a custom isolated browser sandbox manager. */
  isolatedBrowserSandbox?: IsolatedBrowserSandboxManager;
  /** Isolated per-task Cloud network controller (HAC-361); dedicated VM per task. */
  isolatedTaskNetwork?: IsolatedTaskNetworkController;
  /** Subagent-only attachment manager bound to a parent's isolated task VM. */
  attachedSandboxManager?: SandboxManager;
  /** Disable server-side web_search/open_url tools when task policy restricts outbound access. */
  disableServerWebTools?: boolean;
  /** Symmetric treatment/control tracker for Cloud sandbox health pressure episodes. */
  cloudHealthExperiment?: CloudHealthExperimentTracker;
};

export type SandboxSessionUsage = {
  totalCostDollars: number;
  e2bRuntimeMs: number;
  e2bCostDollars: number;
};

const emptySandboxRuntimeMs = (): Record<CloudSandboxProvider, number> => ({
  e2b: 0,
});

// Factory function to create tools with context
export const createTools = (
  userID: string,
  chatId: string,
  writer: UIMessageStreamWriter,
  mode: ChatMode = "agent",
  userLocation: Geo,
  initialTodos?: Todo[],
  notesEnabled: boolean = true,
  assistantMessageId?: string,
  sandboxPreference?: SandboxPreference,
  serviceKey?: string,
  appendMetadataStream?: AppendMetadataStreamFn,
  onToolCost?: (costDollars: number) => void,
  subscription?: SubscriptionTier,
  onSandboxBoot?: (info: SandboxBootInfo) => void,
  modelName?: string,
  onToolFailure?: ToolFailureLogger,
  requestToolApproval?: AgentToolApprovalRequester,
  autoReviewEvidenceEnabled?: boolean,
  measureAgentActiveTime?: AgentActiveTimeMeasurer,
  workingDirectory?: string,
  triggerRunId?: string,
  auxiliaryVision?: ToolContext["auxiliaryVision"],
  runtimePolicy: CreateToolsRuntimePolicy = {},
) => {
  const notesRecall = runtimePolicy.notesRelevantRecallEnabled === true;
  let sandbox: AnySandbox | null = null;
  let sandboxCostSegmentStartedAt: number | null = null;
  let sandboxCostProvider: CloudSandboxProvider | null = null;
  const sandboxAccumulatedRuntimeMs = emptySandboxRuntimeMs();
  let providerSelectionRecorded = false;
  let sandboxBootInfo: SandboxBootInfo | null = null;
  let lastE2BSandbox: Sandbox | null = null;
  // Closed E2B runtime, charged at the size of the client that ran it: a
  // reconnect within a run can find the workspace at another size.
  let e2bSettledCostDollars = 0;
  const e2bCostOf = (ms: number, client: Sandbox | null) =>
    ms * e2bCostPerMs(getE2BSandboxBilledResources(client));
  let runLeaseHeartbeat: E2BSandboxLeaseHeartbeat | null = null;
  // Set by run-end cleanup. A slow acquisition that publishes afterwards (for
  // example the turn-start background inventory) must not keep a lease alive.
  let runLeaseClosed = false;
  let suspendedE2BLeaseWaitCount = 0;
  const humanWaitListeners = new Set<() => void>();
  let pendingHeartbeatStop: Promise<void> | null = null;
  let currentModelName = modelName;
  let sandboxOperationQueue: Promise<void> = Promise.resolve();
  let pendingSandbox: Promise<AnySandbox> | null = null;

  const recordSandboxBoot = (info: SandboxBootInfo) => {
    sandboxBootInfo = info;
    onSandboxBoot?.(info);
  };

  const isolatedRuntime = hasSavedLoginRuntimeIsolation();
  const resolveTemplateBuild =
    triggerRunId && runtimePolicy.savedLogins && isolatedRuntime
      ? createRunTemplateResolver()
      : undefined;
  const cloudSandboxContext: CloudSandboxAcquisitionContext = {
    resolveTemplateBuild,
    signal: runtimePolicy.signal,
    onTimeout: () =>
      writer.write({
        type: "data-cloud-connection-error",
        data: { code: "timeout", workspacePreserved: true },
      }),
    onFailure: () =>
      writer.write({
        type: "data-cloud-connection-error",
        data: { code: "unavailable", workspacePreserved: true },
      }),
    provider: runtimePolicy.cloudSandboxProvider,
    selectionReason: runtimePolicy.cloudSandboxSelectionReason,
    subscription,
    chatId,
    triggerRunId,
    triggerRegion: runtimePolicy.triggerRegion,
    environment: runtimePolicy.environment,
    runKind:
      runtimePolicy.chargeSandboxRuntime === false ? "subagent" : "parent",
  };

  const settleHumanWaits = () => {
    const listeners = Array.from(humanWaitListeners);
    humanWaitListeners.clear();
    for (const listener of listeners) listener();
  };
  const whenNoHumanWait = async (): Promise<void> => {
    while (suspendedE2BLeaseWaitCount > 0 && !runLeaseClosed)
      await new Promise<void>((resolve) => humanWaitListeners.add(resolve));
    if (runLeaseClosed) throw new Error("This run has ended");
  };

  const trackSandboxUsage = (newSandbox: AnySandbox) => {
    sandbox = newSandbox;
    const provider = getCloudSandboxProviderForInstance(newSandbox);
    const previousE2BSandbox = lastE2BSandbox;
    const e2bClientChanged =
      isE2BSandbox(newSandbox) && newSandbox !== previousE2BSandbox;
    if (isE2BSandbox(newSandbox)) {
      lastE2BSandbox = newSandbox;
      if (runLeaseClosed) {
        // Let the late client's sandbox auto-pause instead of holding the
        // acquisition lease; the run has already released its own.
        void releaseE2BSandboxIdleLeaseBestEffort(newSandbox);
      } else if (suspendedE2BLeaseWaitCount > 0) {
        // Shorten a late client published while a wait is already suspended.
        void releaseE2BSandboxIdleLeaseBestEffort(newSandbox);
      } else if (runtimePolicy.keepE2BLeaseAliveForRun && !runLeaseHeartbeat) {
        runLeaseHeartbeat = startE2BSandboxLeaseHeartbeat(
          () => lastE2BSandbox,
          "run_heartbeat",
        );
      }
    }
    const now = performance.now();
    if (
      sandboxCostSegmentStartedAt !== null &&
      sandboxCostProvider !== null &&
      (sandboxCostProvider !== provider || e2bClientChanged)
    ) {
      const elapsedMs = now - sandboxCostSegmentStartedAt;
      sandboxAccumulatedRuntimeMs[sandboxCostProvider] += elapsedMs;
      if (sandboxCostProvider === "e2b")
        e2bSettledCostDollars += e2bCostOf(elapsedMs, previousE2BSandbox);
      sandboxCostSegmentStartedAt = null;
    }
    if (provider !== null && sandboxCostSegmentStartedAt === null) {
      sandboxCostSegmentStartedAt = now;
    }
    sandboxCostProvider = provider;
    if (provider && !providerSelectionRecorded) {
      providerSelectionRecorded = true;
      phLogger.event("cloud_sandbox_provider_selected", {
        userId: userID,
        chat_id: chatId,
        trigger_run_id: triggerRunId,
        provider,
        sandbox_type: "cloud",
        sandbox_provider: provider,
        provider_selection_reason:
          runtimePolicy.cloudSandboxSelectionReason ?? "e2b_only",
        cloud_sandbox_transport: "e2b_sdk",
        subscription,
        subscription_tier: subscription,
        agent_run_kind: cloudSandboxContext.runKind,
        trigger_region: cloudSandboxContext.triggerRegion,
        sandbox_boot_path: sandboxBootInfo?.path,
        sandbox_acquisition_duration_ms: sandboxBootInfo?.duration_ms,
        sandbox_create_attempts: sandboxBootInfo?.create_attempts,
        image_version: process.env.E2B_TEMPLATE ?? "terminal-agent-sandbox",
        cloud_sandbox_provider_event_version: 8,
      });
    }
  };

  // Cloud protection: free agent users must use a user-owned execution host.
  if (subscription === "free" && isAgentMode(mode)) {
    if (!sandboxPreference || sandboxPreference === "e2b") {
      throw new Error(
        "Free agent mode requires a local sandbox. Cloud sandboxes are not available on the free plan.",
      );
    }
  }

  const isolatedTaskNetwork = runtimePolicy.isolatedTaskNetwork;
  const disableServerWebTools =
    runtimePolicy.disableServerWebTools === true ||
    shouldDisableServerWebToolsForTaskPolicy(isolatedTaskNetwork?.policy);
  // Taking control streams through the sandbox's public address, which limited
  // tasks don't have.
  const canTakeBrowserControl = !isLimitedTaskNetworkPolicy(
    isolatedTaskNetwork?.policy,
  );

  const attachCurrentSandboxObserver = (
    manager: SandboxManager,
  ): SandboxManager =>
    new Proxy(manager, {
      get(target, prop, receiver) {
        if (prop === "getSandbox") {
          return async () => {
            const acquired = await target.getSandbox();
            // Publish the isolated VM into current-sandbox state for evidence tools
            // while keeping persistent-workspace leases and cost segments separate.
            sandbox = acquired.sandbox;
            return acquired;
          };
        }
        if (prop === "setSandbox") {
          return (nextSandbox: AnySandbox) => {
            sandbox = nextSandbox;
            target.setSandbox(nextSandbox);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

  // Use dedicated isolated task sandbox manager when per-task network policy
  // is active (HAC-361), or attached subagent manager, never mutating the
  // shared workspace sandbox.
  const sandboxManager: SandboxManager = isolatedTaskNetwork
    ? attachCurrentSandboxObserver(isolatedTaskNetwork.sandboxManager)
    : runtimePolicy.attachedSandboxManager
      ? attachCurrentSandboxObserver(runtimePolicy.attachedSandboxManager)
      : sandboxPreference && serviceKey
        ? new HybridSandboxManager(
            userID,
            trackSandboxUsage,
            sandboxPreference,
            serviceKey,
            isE2BSandbox(sandbox) ? sandbox : null,
            subscription,
            recordSandboxBoot,
            workingDirectory,
            triggerRunId,
            chatId,
            cloudSandboxContext,
            runtimePolicy.localConnectionPin,
          )
        : new DefaultSandboxManager(
            userID,
            trackSandboxUsage,
            isE2BSandbox(sandbox) ? sandbox : null,
            recordSandboxBoot,
            cloudSandboxContext,
          );

  const todoManager = new TodoManager(initialTodos);
  const fileAccumulator = new FileAccumulator();
  const backgroundProcessTracker = new BackgroundProcessTracker();
  const baseSandboxResourceMetrics = createE2BResourcePressureObserver({
    userId: userID,
    chatId,
    ptyScopeId: runtimePolicy.ptyScopeId,
    mode,
    subscription,
    triggerRunId,
  });
  const cloudHealthExperiment = runtimePolicy.cloudHealthExperiment;
  const onSandboxResourceMetrics: typeof baseSandboxResourceMetrics =
    cloudHealthExperiment
      ? (observation) => {
          baseSandboxResourceMetrics(observation);
          if (observation.kind === "failure") {
            cloudHealthExperiment.recordResourceInterruption(
              observation.failureType,
            );
          }
        }
      : baseSandboxResourceMetrics;
  if (cloudHealthExperiment) {
    registerCloudHealthWindowObserver(
      onSandboxResourceMetrics,
      (samples, sandboxId) => {
        cloudHealthExperiment.observeSamples(samples, { sandboxId });
      },
    );
    registerCloudHealthTempStorageObserver(
      onSandboxResourceMetrics,
      (tempStorage, observedAtMs) => {
        cloudHealthExperiment.observeTempStorage(tempStorage, observedAtMs);
      },
    );
  }

  const isolatedBrowserSandbox =
    runtimePolicy.isolatedBrowserSandbox ??
    (resolveTemplateBuild
      ? new IsolatedBrowserSandboxManager({
          userId: userID,
          runId: triggerRunId,
          triggerRegion: runtimePolicy.triggerRegion,
          resolveTemplateBuild,
          taskNetwork: isolatedTaskNetwork,
        })
      : undefined);
  const browserSessions = triggerRunId
    ? new BrowserSessions(
        serviceKey
          ? {
              userId: userID,
              chatId,
              runId: triggerRunId,
              agentId: runtimePolicy.browserAgentId ?? "parent",
              triggerRegion: runtimePolicy.triggerRegion,
              serviceKey,
            }
          : undefined,
        runtimePolicy.onBrowserOwnershipLost,
        runtimePolicy.onBrowserHandoffAbandoned,
        isolatedBrowserSandbox,
      )
    : undefined;
  const savedLogins = browserSessions ? runtimePolicy.savedLogins : undefined;
  const savedLoginOutput = savedLogins
    ? guardSavedLoginOutput(writer, savedLogins.redactor)
    : undefined;
  if (savedLogins)
    browserSessions?.setSessionValuesHandler((values) =>
      savedLogins.redactor.add(values),
    );
  if (
    savedLogins &&
    browserSessions &&
    runtimePolicy.allowSavedLoginSaves !== false
  ) {
    browserSessions.setLoginSaveHandler((sessionId, exportState) =>
      savedLogins.saveFromHandoff(sessionId, exportState),
    );
  }
  const context: ToolContext = {
    whenNoHumanWait,
    browserSessions,
    sandboxManager,
    writer: savedLoginOutput?.writer ?? writer,
    userLocation,
    todoManager,
    userID,
    chatId,
    ptyScopeId: runtimePolicy.ptyScopeId,
    assistantMessageId,
    projectFindingsEnabled: runtimePolicy.projectFindingsEnabled,
    triggerRunId,
    triggerRegion: runtimePolicy.triggerRegion,
    fileAccumulator,
    backgroundProcessTracker,
    ptySessionManager,
    ptyParserLogBudget: createPtyParserLogBudget(),
    redactSavedLoginText: savedLogins
      ? (text) => savedLogins.redactor.redact(text)
      : undefined,
    mode,
    modelName,
    getCurrentModelName: () => currentModelName,
    subscription,
    isE2BSandbox,
    appendMetadataStream,
    onToolCost,
    onToolFailure,
    onReaderUsage: runtimePolicy.onReaderUsage,
    requestToolApproval,
    requestHostCommandApproval: runtimePolicy.requestHostCommandApproval,
    autoReviewEvidenceEnabled,
    measureAgentActiveTime,
    onSandboxResourceMetrics,
    auxiliaryVision,
  };

  // One resolver per run so aliases outlive model-specific tool rebuilds.
  const renewalEvent =
    (event: string) => (summary: FileViewPreviewUrlRenewalSummary) =>
      phLogger.event(event, {
        trigger_run_id: triggerRunId,
        surface: summary.surface,
        expired_image_count: summary.expired,
        renewed_image_count: summary.renewed,
        reused_image_count: summary.reused,
        failed_image_count: summary.failed,
        lookup_count: summary.lookups,
        event_version: 1,
      });
  const fileViewPreviewUrls = runtimePolicy.renewFileViewPreviewUrls
    ? createFileViewPreviewUrlResolver({
        sign: (fileId) =>
          getSandboxUploadedFileUrl({
            fileId: fileId as Id<"files">,
            userId: userID,
            signal: runtimePolicy.signal,
          }),
        onRenewal: renewalEvent("file_view_preview_url_renewal"),
        onUserImageRenewal: renewalEvent("user_image_url_renewal"),
      })
    : undefined;
  for (const { fileId, url } of runtimePolicy.ownerCheckedUserImageUrls ?? []) {
    fileViewPreviewUrls?.rememberUserImage(fileId, url);
  }

  /** Loads the chat's selected logins in a Cloud sandbox; returns run context. */
  const loadSavedLogins = async (
    reloadAliases?: ReadonlySet<string>,
  ): Promise<string | undefined> => {
    if (!savedLogins || !browserSessions) return undefined;
    if (hasSavedLoginRuntimeIsolation()) {
      if (sandboxManager.getEffectivePreference() !== "e2b")
        return "The saved logins selected for this chat were not loaded: they work in Cloud runs only.";
      return savedLogins.load(
        browserSessions,
        undefined as unknown as AnySandbox,
        reloadAliases,
      );
    }
    const current = await ensureSandbox();
    if (!isE2BSandbox(current))
      return "The saved logins selected for this chat were not loaded: they work in Cloud runs only.";
    return savedLogins.load(browserSessions, current);
  };

  // Full access only: a reviewed action may still be refused. The caller must
  // also end the run's lease, which releases a connection no tool used.
  const connectEarly =
    isAgentMode(mode) &&
    !requestToolApproval &&
    runtimePolicy.keepE2BLeaseAliveForRun
      ? () => sandboxManager.connectEarly?.()
      : undefined;

  const buildTools = (): ToolSet => {
    // Create all available tools. This is intentionally a factory rather than a
    // one-time object so model-specific tool schemas can be rebuilt for
    // provider fallback legs.
    const allTools = {
      ...(browserSessions &&
        canTakeBrowserControl && {
          browser_handoff: createBrowserHandoff(
            browserSessions,
            runtimePolicy.signal,
          ),
        }),
      ...(browserSessions &&
        savedLogins &&
        isolatedRuntime && {
          protected_browser: createProtectedBrowser(
            browserSessions,
            runtimePolicy.signal,
            loadSavedLogins,
            canTakeBrowserControl,
          ),
        }),
      run_terminal_cmd: createRunTerminalCmd(context),
      interact_terminal_session: createInteractTerminalSession(context),
      get_terminal_files: createGetTerminalFiles(context),
      file: createFile(context, "file", fileViewPreviewUrls),
      file_edit: createFileEdit(context),
      file_write: createFileWrite(context),
      todo_write: createTodoWrite(context),
      create_vulnerability_report: createCreateVulnerabilityReport(
        context,
        () => sandbox,
        runtimePolicy.checkCreatedFinding,
      ),
      list_reports: createListReports(context),
      get_report: createGetReport(context),
      update_vulnerability_report: createUpdateVulnerabilityReport(
        context,
        () => sandbox,
      ),
      ...(runtimePolicy.findingRetestToolsEnabled && {
        get_finding_retests: createGetFindingRetests(context),
        start_finding_retest: createStartFindingRetest(context),
        complete_finding_retest: createCompleteFindingRetest(
          context,
          () => sandbox,
        ),
      }),
      ...(runtimePolicy.findingHuntToolsEnabled && {
        get_finding_hunts: createGetFindingHunts(context),
        start_finding_hunt: createStartFindingHunt(context),
        record_finding_hunt_candidate: createRecordFindingHuntCandidate(
          context,
          () => sandbox,
        ),
        complete_finding_hunt: createCompleteFindingHunt(
          context,
          () => sandbox,
        ),
      }),
      ...(runtimePolicy.findingBountyReportToolsEnabled && {
        compose_bounty_report: createComposeBountyReport(context),
      }),
      ...(runtimePolicy.checkFindingOnDemand && {
        check_finding_independently: createCheckFindingIndependently(
          context,
          runtimePolicy.checkFindingOnDemand,
        ),
      }),
      ...(runtimePolicy.scheduleTools && {
        manage_schedules: createManageSchedules(
          context,
          runtimePolicy.scheduleTools.organizationId,
          runtimePolicy.scheduleTools.agentRun,
        ),
      }),
      ...(notesEnabled && {
        create_note: createCreateNote(context, notesRecall),
        list_notes: createListNotes(context, notesRecall),
        update_note: createUpdateNote(context, notesRecall),
        delete_note: createDeleteNote(context),
        ...(notesRecall && { get_note: createGetNote(context) }),
      }),
      ...(process.env.PERPLEXITY_API_KEY &&
        !disableServerWebTools && {
          web_search: createWebSearch(context),
        }),
      ...(process.env.JINA_API_KEY &&
        !disableServerWebTools && {
          open_url: createOpenUrlTool(context),
        }),
      ...(runtimePolicy.additionalTools?.(context) ?? {}),
    };

    if (connectEarly)
      for (const name of SANDBOX_ENVIRONMENT_TOOLS)
        allTools[name].onInputStart = connectEarly;

    const browserGuardedTools = browserSessions
      ? browserSessions.guardTools(allTools, runtimePolicy.signal)
      : allTools;
    const guardedTools = savedLoginOutput
      ? savedLoginOutput.guardTools(browserGuardedTools)
      : browserGuardedTools;

    if (runtimePolicy.allowedToolNames) {
      const allowed = new Set(runtimePolicy.allowedToolNames);
      return Object.fromEntries(
        Object.entries(guardedTools).filter(([name]) => allowed.has(name)),
      ) as ToolSet;
    }

    // Filter tools based on mode
    return mode === "ask"
      ? {
          ...(notesEnabled && {
            create_note: allTools.create_note,
            list_notes: allTools.list_notes,
            update_note: allTools.update_note,
            delete_note: allTools.delete_note,
            ...(notesRecall && { get_note: allTools.get_note }),
          }),
          ...(process.env.PERPLEXITY_API_KEY && {
            web_search: createWebSearch(context),
          }),
          ...(process.env.JINA_API_KEY && {
            open_url: createOpenUrlTool(context),
          }),
        }
      : guardedTools;
  };

  const tools = buildTools();

  const getSandbox = () => sandbox;
  const ensureSandbox = async (options?: {
    refresh?: boolean;
    reason?: string;
    excludeConnectionId?: string;
  }) => {
    const recoveryRequested = Boolean(
      options?.refresh || options?.excludeConnectionId,
    );
    if (!recoveryRequested && pendingSandbox) return pendingSandbox;

    const operation = sandboxOperationQueue.then(async () => {
      if (options?.excludeConnectionId) {
        // Serialize quarantine/reset with every acquisition so a promise that
        // began before recovery cannot repopulate the manager afterward.
        await sandboxManager.quarantineLocalConnection?.(
          options.excludeConnectionId,
          "command_unresponsive",
        );
      }
      if (options?.refresh) {
        await sandboxManager.resetSandbox?.(options.reason);
      }
      const { sandbox: ensured } = await getSandboxWithFallbackGuard({
        sandboxManager,
      });
      return ensured;
    });
    sandboxOperationQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    pendingSandbox = operation;
    void operation.then(
      () => {
        if (pendingSandbox === operation) pendingSandbox = null;
      },
      () => {
        if (pendingSandbox === operation) pendingSandbox = null;
      },
    );
    return operation;
  };
  const getTodoManager = () => todoManager;
  const getFileAccumulator = () => fileAccumulator;
  const setCurrentModelName = (nextModelName: string | undefined) => {
    currentModelName = nextModelName;
  };

  const getToolsForModel = (nextModelName: string | undefined) => {
    setCurrentModelName(nextModelName);
    return buildTools();
  };

  const getSandboxSessionUsage = async (): Promise<SandboxSessionUsage> => {
    if (runtimePolicy.chargeSandboxRuntime === false) {
      return {
        totalCostDollars: 0,
        e2bRuntimeMs: 0,
        e2bCostDollars: 0,
      };
    }

    const runtimeMs = { ...sandboxAccumulatedRuntimeMs };
    let e2bCostDollars = e2bSettledCostDollars;
    if (sandboxCostSegmentStartedAt !== null && sandboxCostProvider !== null) {
      const elapsedMs = performance.now() - sandboxCostSegmentStartedAt;
      runtimeMs[sandboxCostProvider] += elapsedMs;
      if (sandboxCostProvider === "e2b")
        e2bCostDollars += e2bCostOf(elapsedMs, lastE2BSandbox);
    }
    const taskVmUsage = isolatedTaskNetwork?.getUsage();
    if (taskVmUsage && taskVmUsage.runtimeMs > 0) {
      runtimeMs.e2b += taskVmUsage.runtimeMs;
      e2bCostDollars += taskVmUsage.costDollars;
    }
    const browserUsage = isolatedBrowserSandbox?.getUsage();
    if (browserUsage && browserUsage.runtimeMs > 0) {
      runtimeMs.e2b += browserUsage.runtimeMs;
      e2bCostDollars += browserUsage.costDollars;
    }
    return {
      totalCostDollars: e2bCostDollars,
      e2bRuntimeMs: runtimeMs.e2b,
      e2bCostDollars,
    };
  };

  const getSandboxSessionCost = async (): Promise<number> => {
    return (await getSandboxSessionUsage()).totalCostDollars;
  };

  const releaseE2BSandboxIdleLease = async (): Promise<boolean> => {
    // Dedicated per-task sandboxes manage their own idle pause lifecycle in
    // `finishIsolatedTaskNetwork` and never share persistent workspace memory
    // sizing observations or shared workspace idle leases.
    if (isolatedTaskNetwork) return false;
    if (!lastE2BSandbox) return false;
    // Before the workspace pauses, so its next resume can grow its memory.
    const [, released] = await Promise.all([
      observeWorkspaceMemoryAtRunEnd(userID, lastE2BSandbox),
      releaseE2BSandboxIdleLeaseBestEffort(lastE2BSandbox),
    ]);
    return released;
  };

  const stopHeartbeat = async (): Promise<void> => {
    const heartbeat = runLeaseHeartbeat;
    runLeaseHeartbeat = null;
    if (heartbeat) {
      const previousStop = pendingHeartbeatStop;
      const currentStop = Promise.all([
        previousStop ?? Promise.resolve(),
        heartbeat.stop(),
      ])
        .then(() => undefined)
        .finally(() => {
          if (pendingHeartbeatStop === currentStop) {
            pendingHeartbeatStop = null;
          }
        });
      pendingHeartbeatStop = currentStop;
    }
    await pendingHeartbeatStop;
  };

  const stopE2BSandboxRunLeaseHeartbeat = async (): Promise<void> => {
    runLeaseClosed = true;
    suspendedE2BLeaseWaitCount = 0;
    settleHumanWaits();
    await stopHeartbeat();
    await sandboxManager.releaseEarlyConnection?.();
  };

  /**
   * Pause the run-level lease heartbeat and shorten E2B's remaining idle tail
   * right before Trigger suspends for human input or tool approval.
   */
  const suspendE2BSandboxLeaseForWait = async (): Promise<void> => {
    if (runLeaseClosed) return;
    suspendedE2BLeaseWaitCount += 1;
    if (isolatedTaskNetwork) {
      await isolatedTaskNetwork.suspendForWait();
      return;
    }
    await stopHeartbeat();
    if (lastE2BSandbox && !runLeaseClosed) {
      await releaseE2BSandboxIdleLeaseBestEffort(lastE2BSandbox);
    }
  };

  const resumeE2BSandboxLeaseAfterWait = (): void => {
    if (suspendedE2BLeaseWaitCount > 0) {
      suspendedE2BLeaseWaitCount -= 1;
    }
    if (suspendedE2BLeaseWaitCount === 0) settleHumanWaits();
    if (isolatedTaskNetwork) {
      isolatedTaskNetwork.resumeAfterWait();
      return;
    }
    if (
      suspendedE2BLeaseWaitCount === 0 &&
      !runLeaseClosed &&
      runtimePolicy.keepE2BLeaseAliveForRun &&
      lastE2BSandbox &&
      !runLeaseHeartbeat
    ) {
      runLeaseHeartbeat = startE2BSandboxLeaseHeartbeat(
        () => lastE2BSandbox,
        "run_heartbeat",
      );
    }
  };

  return {
    cloudNetworkPrompt: isolatedTaskNetwork
      ? async () =>
          renderTaskNetworkPrompt({
            policy: isolatedTaskNetwork.policy,
            approvedDestinations: isolatedTaskNetwork.getApprovedDestinations(),
            deniedDestinations: isolatedTaskNetwork.getDeniedDestinations(),
            verified: isolatedTaskNetwork.isPolicyVerified(),
          })
      : createCloudNetworkPrompt(
          userID,
          () =>
            isAgentMode(mode) &&
            sandboxManager.getEffectivePreference() === "e2b",
        ),
    tools,
    canRecoverBrowserHandoff: (signal?: AbortSignal) =>
      browserSessions?.canRecoverHumanHandoff(signal ?? runtimePolicy.signal) ??
      Promise.resolve(false),
    waitForBrowserHandoff: (signal?: AbortSignal) =>
      browserSessions?.waitForAgentControl(signal ?? runtimePolicy.signal) ??
      Promise.resolve(false),
    getBrowserHandoffNotes: () =>
      browserSessions?.getExitNotes(runtimePolicy.signal) ??
      Promise.resolve([]),
    cleanupBrowserSessions: () =>
      browserSessions?.cleanup() ?? Promise.resolve(),
    loadSavedLogins,
    getSandbox,
    ensureSandbox,
    getTodoManager,
    getFileAccumulator,
    sandboxManager,
    getSandboxSessionCost,
    getSandboxSessionUsage,
    getLastUsedCloudSandboxId: () => lastE2BSandbox?.sandboxId ?? null,
    releaseE2BSandboxIdleLease,
    stopE2BSandboxRunLeaseHeartbeat,
    suspendE2BSandboxLeaseForWait,
    resumeE2BSandboxLeaseAfterWait,
    setCurrentModelName,
    getToolsForModel,
    renewFileViewPreviewImageUrls: fileViewPreviewUrls?.renewProviderMessages,
    renewUserImageUiMessages: fileViewPreviewUrls?.renewUserImageUiMessages,
  };
};

// Re-export types for external use
export type { SandboxPreference };
