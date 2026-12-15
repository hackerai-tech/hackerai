/**
 * Structural contract tests for the three non-obvious agent-long reliability
 * invariants that are easy to break in a well-meaning refactor:
 *
 *   1. Transport reads the Trigger.dev "ui" stream directly and keeps a
 *      first-chunk timeout guard — prevents late stream discovery from turning
 *      live output into completion-time replay.
 *   2. Cancel compare-and-clear (expectedRunId) — TOCTOU guard preventing
 *      concurrent cancels from stomping each other's stored run ID.
 *   3. Resume 204 on terminal + self-heal on 404 — prevents infinite
 *      reconnect loops when a run has already ended.
 *
 * Follows the pattern in chat-handler-pty-cleanup.test.ts: read source,
 * assert structural presence — no Trigger.dev SDK mocking required.
 */

import fs from "fs";
import path from "path";
import ts from "typescript";

/** Find awaited settlements so billing-before-continuation guards survive diagnostics. */
function awaitedUsageDeductions(text: string) {
  const source = ts.createSourceFile(
    "caller.ts",
    text,
    ts.ScriptTarget.Latest,
    true,
  );
  const calls: { position: number; arguments: string[] }[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      node.expression.getText(source) === "deductAccumulatedUsage"
    ) {
      let parent = node.parent;
      if (ts.isArrowFunction(parent) && parent.body === node) {
        const observer = parent.parent;
        if (
          ts.isCallExpression(observer) &&
          observer.expression.getText(source) === "observeFinish" &&
          observer.arguments[1] === parent
        )
          parent = observer.parent;
      }
      if (ts.isAwaitExpression(parent))
        calls.push({
          position: parent.getStart(source),
          arguments: node.arguments.map((arg) => arg.getText(source)),
        });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return calls;
}

const transportSrc = fs.readFileSync(
  path.resolve(__dirname, "../../chat/agent-long-transport.ts"),
  "utf8",
);

const triggerBrowserRealtimeSrc = fs.readFileSync(
  path.resolve(__dirname, "../../chat/trigger-browser-realtime.ts"),
  "utf8",
);

const cancelSrc = fs.readFileSync(
  path.resolve(__dirname, "../agent-cancel-route.ts"),
  "utf8",
);

const resumeSrc = fs.readFileSync(
  path.resolve(__dirname, "../agent-resume-route.ts"),
  "utf8",
);

const statusSrc = fs.readFileSync(
  path.resolve(__dirname, "../agent-status-route.ts"),
  "utf8",
);

const agentApprovalSessionSrc = fs.readFileSync(
  path.resolve(__dirname, "../agent-approval-session.ts"),
  "utf8",
);

const agentApprovalRouteSrc = fs.readFileSync(
  path.resolve(__dirname, "../agent-approval-route.ts"),
  "utf8",
);

const agentApprovalClientSrc = fs.readFileSync(
  path.resolve(__dirname, "../../chat/agent-approval-session.ts"),
  "utf8",
);

// The route's run-start helpers live in agent-run-start.ts, shared with the
// server-side queued follow-up dispatch.
const routeSrc = [
  fs.readFileSync(path.resolve(__dirname, "../agent-trigger-route.ts"), "utf8"),
  fs.readFileSync(path.resolve(__dirname, "../agent-run-start.ts"), "utf8"),
].join("\n");

const agentRouteSrc = fs.readFileSync(
  path.resolve(__dirname, "../../../app/api/agent/route.ts"),
  "utf8",
);

const agentStatusRouteSrc = fs.readFileSync(
  path.resolve(__dirname, "../../../app/api/agent/status/route.ts"),
  "utf8",
);

const legacyAgentRouteSrc = fs.readFileSync(
  path.resolve(__dirname, "../../../app/api/agent-long/route.ts"),
  "utf8",
);

const legacyAgentStatusRouteSrc = fs.readFileSync(
  path.resolve(__dirname, "../../../app/api/agent-long/status/route.ts"),
  "utf8",
);

const agentEndpointsSrc = fs.readFileSync(
  path.resolve(__dirname, "../agent-endpoints.ts"),
  "utf8",
);

const agentRouteErrorsSrc = fs.readFileSync(
  path.resolve(__dirname, "../agent-route-errors.ts"),
  "utf8",
);

const agentPartialSaveRouteSrc = fs.readFileSync(
  path.resolve(__dirname, "../agent-partial-save-route.ts"),
  "utf8",
);

const chatComponentSrc = fs.readFileSync(
  path.resolve(__dirname, "../../../app/components/chat.tsx"),
  "utf8",
);

const chatItemSrc = fs.readFileSync(
  path.resolve(__dirname, "../../../app/components/ChatItem.tsx"),
  "utf8",
);

const globalStateSrc = fs.readFileSync(
  path.resolve(__dirname, "../../../app/contexts/GlobalState.tsx"),
  "utf8",
);

const convexMessagesSrc = fs.readFileSync(
  path.resolve(__dirname, "../../../convex/messages.ts"),
  "utf8",
);

const providerTerminalErrorSrc = fs.readFileSync(
  path.resolve(__dirname, "../provider-terminal-error.ts"),
  "utf8",
);

const taskSrc = fs.readFileSync(
  path.resolve(__dirname, "../../../trigger/agent-long.ts"),
  "utf8",
);

const subagentSrc = fs.readFileSync(
  path.resolve(__dirname, "../../../trigger/subagent.ts"),
  "utf8",
);

const approvalRequesterSrc = fs.readFileSync(
  path.resolve(__dirname, "../../chat/agent-tool-approval-requester.ts"),
  "utf8",
);
const approvalRuntimeSrc = `${taskSrc}\n${approvalRequesterSrc}`;

const dbActionsSrc = fs.readFileSync(
  path.resolve(__dirname, "../../db/actions.ts"),
  "utf8",
);

const chatHandlerSrc = fs.readFileSync(
  path.resolve(__dirname, "../chat-handler.ts"),
  "utf8",
);

const agentStreamRunnerSrc = fs.readFileSync(
  path.resolve(__dirname, "../agent-stream-runner.ts"),
  "utf8",
);

const chatUsageSettlementSrc = fs.readFileSync(
  path.resolve(__dirname, "../chat-usage-settlement.ts"),
  "utf8",
);

const paidAllowanceRescueSrc = fs.readFileSync(
  path.resolve(__dirname, "../paid-daily-free-allowance-rescue.ts"),
  "utf8",
);

const toolSchemasSrc = fs.readFileSync(
  path.resolve(__dirname, "../../ai/tools/schemas.ts"),
  "utf8",
);

const toolIndexSrc = fs.readFileSync(
  path.resolve(__dirname, "../../ai/tools/index.ts"),
  "utf8",
);

const toolExecutionSources = [
  {
    src: fs.readFileSync(
      path.resolve(__dirname, "../../ai/tools/run-terminal-cmd.ts"),
      "utf8",
    ),
    schemaNames: ["runTerminalCmdTool"],
  },
  {
    src: fs.readFileSync(
      path.resolve(__dirname, "../../ai/tools/interact-terminal-session.ts"),
      "utf8",
    ),
    schemaNames: ["interactTerminalSessionTool"],
  },
  {
    src: fs.readFileSync(
      path.resolve(__dirname, "../../ai/tools/get-terminal-files.ts"),
      "utf8",
    ),
    schemaNames: ["getTerminalFilesTool"],
  },
  {
    src: fs.readFileSync(
      path.resolve(__dirname, "../../ai/tools/file.ts"),
      "utf8",
    ),
    schemaNames: ["fileToolSchema"],
  },
  {
    src: fs.readFileSync(
      path.resolve(__dirname, "../../ai/tools/todo-write.ts"),
      "utf8",
    ),
    schemaNames: ["todoWriteTool"],
  },
  {
    src: fs.readFileSync(
      path.resolve(__dirname, "../../ai/tools/web-search.ts"),
      "utf8",
    ),
    schemaNames: ["webSearchTool"],
  },
  {
    src: fs.readFileSync(
      path.resolve(__dirname, "../../ai/tools/open-url.ts"),
      "utf8",
    ),
    schemaNames: ["openUrlTool"],
  },
  {
    src: fs.readFileSync(
      path.resolve(__dirname, "../../ai/tools/notes.ts"),
      "utf8",
    ),
    schemaNames: [
      "createNoteTool",
      "listNotesTool",
      "updateNoteTool",
      "deleteNoteTool",
    ],
  },
  {
    src: fs.readFileSync(
      path.resolve(__dirname, "../../ai/tools/findings.ts"),
      "utf8",
    ),
    schemaNames: ["createVulnerabilityReportTool"],
  },
];

describe("direct vision and summary recovery contracts", () => {
  test.each([
    ["agent-long", taskSrc],
    ["chat handler", chatHandlerSrc],
  ])(
    "%s activates MiniMax summaries only after direct vision fails",
    (_name, source) => {
      expect(source).toContain("createVisionSummaryRecoveryController");
      expect(source).toMatch(/available: directGlmVisionEnabled/);
      expect(source).toMatch(
        /const shouldRetryWithVisionSummary =[\s\S]*?directGlmVisionEnabled[\s\S]*?hasTerminalProviderStreamError/,
      );
      expect(source).toMatch(
        /visionSummaryRecovery\.activate\(\{[\s\S]*?source: hasImageAttachmentForRecovery/,
      );
      expect(source).toMatch(
        /describeImageAttachmentsWithAuxiliaryVision\(\{[\s\S]*?cacheDescription:\s*cacheAuxiliaryVisionDescription/,
      );
      expect(
        source.match(
          /omitImageViewToolResultsForProviderRetry\(\s*(?:loopRecoveryMessages \?\? )?state\.finalMessages,?\s*\)\.messages/g,
        ),
      ).toHaveLength(2);
      expect(source).toMatch(
        /catch \(summaryError\) \{[^}]*?event:\s*"vision_summary_recovery_failed"/,
      );
      // The nested-reason diagnostic is observational: it belongs to this one
      // event and never feeds recovery, routing or the thrown error.
      expect(source).toMatch(
        /event:\s*"vision_summary_recovery_failed",[^}]*?\.\.\.extractErrorDetails\(summaryError\),\s*\.\.\.getAuxiliaryVisionRecoveryFailureDiagnostic\(\s*summaryError,?\s*\),\s*\}\);/,
      );
      expect(
        source.match(/getAuxiliaryVisionRecoveryFailureDiagnostic\b/g),
      ).toHaveLength(2);
      expect(source).toMatch(
        /get auxiliaryVisionEnabled\(\) \{\s*return visionSummaryRecovery\.isEnabled\(\);\s*\}/,
      );
      expect(source).not.toContain("AUXILIARY_VISION_UNAVAILABLE_MESSAGE");
    },
  );
});

describe("agent-long user image URL renewal contract", () => {
  test("both auxiliary-vision recoveries see the provider's renewed user images", () => {
    // Auxiliary vision fetches the same signed URLs; a stale one returns 403.
    const calls = Array.from(
      taskSrc.matchAll(
        /await describeImageAttachmentsWithAuxiliaryVision\(\{\s*messages: await withRenewedUserImageUrls\(\s*omitImageViewToolResultsForProviderRetry\(/g,
      ),
    );
    expect(calls).toHaveLength(2);
    // Provenance comes only from this run's owner-checked attachment lookup.
    expect(taskSrc).toMatch(
      /renewFileViewPreviewUrls: true,\s*ownerCheckedUserImageUrls,/,
    );
  });
});

describe("agent tool schemas — Head Start bundle boundary", () => {
  test("schema-only tool catalog keeps its assessment helper free of runtime dependencies", () => {
    const importSources = Array.from(
      toolSchemasSrc.matchAll(/^import\s+[^;]+?\s+from\s+"([^"]+)";/gm),
    ).map((match) => match[1]);

    expect(importSources).toEqual([
      "../../findings/evidence-status",
      "../../findings/quality",
      "ai",
      "zod",
    ]);
    const evidenceStatusSource = fs.readFileSync(
      path.resolve(__dirname, "../../findings/evidence-status.ts"),
      "utf8",
    );
    expect(evidenceStatusSource.match(/^import.*$/gm)).toEqual([
      'import { z } from "zod";',
    ]);
    expect(toolSchemasSrc).not.toMatch(/from\s+"@\/[^"]+"/);
    const qualitySource = fs.readFileSync(
      path.resolve(__dirname, "../../findings/quality.ts"),
      "utf8",
    );
    expect(qualitySource.match(/^import.*$/gm)).toEqual([
      'import type { RefinementCtx } from "zod";',
    ]);
    expect(toolSchemasSrc).not.toMatch(/\bexecute\s*:/);
  });

  test("schema-only catalog covers current agent and ask tool gating", () => {
    expect(toolSchemasSrc).toMatch(/createAgentToolSchemaSet/);
    expect(toolSchemasSrc).toMatch(/run_terminal_cmd:\s*runTerminalCmdTool/);
    expect(toolSchemasSrc).toMatch(
      /interact_terminal_session:\s*interactTerminalSessionTool/,
    );
    expect(toolSchemasSrc).toMatch(
      /get_terminal_files:\s*getTerminalFilesTool/,
    );
    expect(toolSchemasSrc).toMatch(
      /file:\s*createFileToolSchema\(\{\s*supportsView:\s*true/,
    );
    expect(toolSchemasSrc).toMatch(/todo_write:\s*todoWriteTool/);
    expect(toolSchemasSrc).toMatch(/create_note:\s*createNoteTool/);
    expect(toolSchemasSrc).toMatch(
      /create_vulnerability_report:\s*createVulnerabilityReportTool/,
    );
    expect(toolSchemasSrc).toMatch(/web_search:\s*webSearchTool/);
    expect(toolSchemasSrc).toMatch(/open_url:\s*openUrlTool/);
    expect(toolSchemasSrc).toMatch(/if\s*\(\s*mode\s*===\s*"ask"\s*\)/);
  });

  test("execution factories layer execute implementations onto shared schemas", () => {
    for (const { src, schemaNames } of toolExecutionSources) {
      for (const schemaName of schemaNames) {
        expect(src).toMatch(new RegExp(`\\.\\.\\.${schemaName}`));
      }
      expect(src).toMatch(/\bexecute\s*:/);
    }
  });

  test("normal and durable Agent share one finding tool factory", () => {
    expect(chatHandlerSrc).toMatch(/createTools\(/);
    expect(taskSrc).toMatch(/createTools\(/);
    expect(toolIndexSrc).toMatch(
      /create_vulnerability_report:\s*createCreateVulnerabilityReport\(/,
    );
    expect(toolIndexSrc).toMatch(/return\s+mode\s*===\s*"ask"/);
  });

  test("normal and durable Agent expose compose_bounty_report only behind its flag", () => {
    // Ask never evaluates the flag; Agent passes its decision to createTools.
    expect(chatHandlerSrc).toMatch(
      /findingBountyReportAssignment = isAgentMode\(mode\)\s*\?\s*isFindingBountyReportEnabled\(userId\)\s*:\s*Promise\.resolve\(false\)/,
    );
    expect(taskSrc).toMatch(
      /findingBountyReportAssignment =\s*isFindingBountyReportEnabled\(userId\)/,
    );
    for (const source of [chatHandlerSrc, taskSrc])
      expect(source).toMatch(
        /findingBountyReportToolsEnabled:\s*await findingBountyReportAssignment/,
      );
    expect(subagentSrc).not.toMatch(/findingBountyReportToolsEnabled/);
    expect(toolIndexSrc).toMatch(
      /\.\.\.\(runtimePolicy\.findingBountyReportToolsEnabled && \{\s*compose_bounty_report: createComposeBountyReport\(context\),\s*\}\)/,
    );
  });
});

describe("agent-long-transport — direct UI stream reader", () => {
  test("reads the Trigger.dev ui stream directly through the browser realtime helper", () => {
    expect(transportSrc).toMatch(/readTriggerRunStream<unknown>\(/);
    expect(transportSrc).toMatch(/AGENT_UI_STREAM_ID/);
    expect(transportSrc).not.toMatch(/@trigger\.dev\/sdk/);
    expect(transportSrc).not.toMatch(/\.withStreams\(/);
  });

  test("STREAM_TIMEOUT_MS leaves room for Trigger queueing and setup", () => {
    expect(transportSrc).toMatch(
      /STREAM_TIMEOUT_MS\s*=\s*5\s*\*\s*60\s*\*\s*1000/,
    );
    expect(transportSrc).toMatch(/STREAM_IDLE_TIMEOUT_SECONDS/);
  });

  test("failed run statuses abort the direct stream reader", () => {
    expect(transportSrc).toMatch(/retrieveTriggerRunStatus\(/);
    expect(transportSrc).toMatch(/pollRunStatusForTerminalRun/);
    expect(transportSrc).toMatch(/TERMINAL_RUN_STATUSES\.has\(status\)/);
    expect(transportSrc).toMatch(/readAbortController\?\.abort\(\)/);
  });

  test("proxies run status polling through same-origin routes", () => {
    expect(triggerBrowserRealtimeSrc).toMatch(/AGENT_STATUS_ENDPOINT/);
    expect(triggerBrowserRealtimeSrc).toMatch(/method:\s*"POST"/);
    expect(triggerBrowserRealtimeSrc).not.toMatch(/\/api\/v1\/runs/);
    expect(transportSrc).toMatch(/statusEndpoint/);
    // The server reads the run itself; agent-status-route.test.ts verifies it
    // retrieves exactly the chat's owned active run with unchanged options.
    expect(statusSrc).toMatch(/runs\.retrieve\(/);
    expect(statusSrc).toMatch(/ApiError/);
    expect(statusSrc).toMatch(/MISSING_RUN_STATUSES/);
    expect(statusSrc).toMatch(/Run not found/);
    expect(statusSrc).toMatch(/metadata\.chatId\s*===\s*expected\.chatId/);
    expect(statusSrc).toMatch(/metadata\.userId\s*===\s*expected\.userId/);
    expect(statusSrc).not.toMatch(/\/api\/v1\/runs/);
    expect(agentStatusRouteSrc).toMatch(/createAgentStatusPost/);
    expect(legacyAgentStatusRouteSrc).toMatch(/createAgentStatusPost/);
  });

  test("setTimeout aborts the stream reader and closes the SSE", () => {
    const timeoutIdx = transportSrc.indexOf("setTimeout(() =>");
    const abortIdx = transportSrc.indexOf(
      "readAbortController?.abort()",
      timeoutIdx,
    );
    const closeIdx = transportSrc.indexOf("sendAbortAndClose()", timeoutIdx);

    expect(timeoutIdx).toBeGreaterThan(-1);
    expect(abortIdx).toBeGreaterThan(timeoutIdx);
    expect(closeIdx).toBeGreaterThan(abortIdx);
  });

  test("clearTimeout is called after normal stream end", () => {
    expect(transportSrc).toMatch(/clearTimeout\(\s*timeoutId\s*\)/);
  });

  test("drains post-finish data chunks before closing the browser stream", () => {
    expect(transportSrc).toMatch(/POST_FINISH_DRAIN_TIMEOUT_MS/);
    expect(transportSrc).toMatch(/sawFinishChunk/);
    expect(transportSrc).toMatch(
      /chunkType\s*===\s*"finish"[\s\S]*sawFinishChunk\s*=\s*true[\s\S]*continue;/,
    );
    expect(transportSrc).not.toMatch(
      /chunkType\s*===\s*"finish"[\s\S]{0,220}break;/,
    );
  });

  test("completed runs drain briefly and then close normally when finish is missing", () => {
    expect(transportSrc).toMatch(/COMPLETED_RUN_DRAIN_TIMEOUT_MS/);
    expect(transportSrc).toMatch(/QUIET_STREAM_STATUS_POLL_INTERVAL_MS/);
    expect(transportSrc).toMatch(/QUIET_STREAM_STATUS_POLL_AFTER_MS/);
    expect(transportSrc).toMatch(/status\s*===\s*"COMPLETED"/);
    expect(transportSrc).toMatch(/startCompletedRunDrainTimer\(\)/);
    expect(transportSrc).toMatch(/retrieveTriggerRunStatus\(/);
    expect(transportSrc).toMatch(/options\?\.chatId\s*\?\?\s*handle\.chatId/);
    expect(transportSrc).toMatch(/completedRunDrainPromise/);
    expect(transportSrc).toMatch(/completedRunDrainElapsed\s*=\s*true/);
    expect(transportSrc).toMatch(/enqueueSyntheticFinish\(\)/);
    expect(transportSrc).toMatch(
      /completedRunDrainElapsed\s*=\s*true[\s\S]*enqueueSyntheticFinish\(\)[\s\S]*sawTerminalChunk\s*=\s*true[\s\S]*break;/,
    );
    expect(transportSrc).toMatch(
      /userAborted\s*\|\|\s*timedOutAfterFinish\s*\|\|\s*completedRunDrainElapsed/,
    );
  });

  test("browser stream cancellation releases Trigger realtime subscriptions", () => {
    expect(transportSrc).toMatch(/cancelRealtimeSubscriptions/);
    expect(transportSrc).toMatch(/activeAgentLongRealtimeCancels/);
    expect(transportSrc).toMatch(/cancelAgentLongRealtimeStreams/);
    expect(transportSrc).toMatch(/registerAgentLongRealtimeCancel/);
    expect(transportSrc).toMatch(/statusMonitorInterval/);
    expect(transportSrc).toMatch(/clearInterval\(statusMonitorInterval\)/);
    expect(transportSrc).toMatch(/statusPollInterval/);
    expect(transportSrc).toMatch(/clearInterval\(statusPollInterval\)/);
    expect(transportSrc).toMatch(/streamIterator\?\.return\?\.\(undefined\)/);
    expect(transportSrc).toMatch(
      /cancelConsumerRealtime[\s\S]*consumerCanceled\s*=\s*true/,
    );
    expect(transportSrc).toMatch(
      /cancel\(\)\s*\{[\s\S]*cancelConsumerRealtime\(\)/,
    );
  });

  test("does not close an already errored browser stream controller", () => {
    const abortAndCloseIdx = transportSrc.indexOf(
      "const sendAbortAndClose = () =>",
    );
    const closeHelperIdx = transportSrc.indexOf("const close = () =>");

    expect(abortAndCloseIdx).toBeGreaterThan(-1);
    expect(closeHelperIdx).toBeGreaterThan(abortAndCloseIdx);
    expect(transportSrc).toMatch(/controller\.desiredSize\s*===\s*null/);
    const abortAndCloseSrc = transportSrc.slice(
      abortAndCloseIdx,
      closeHelperIdx,
    );
    expect(abortAndCloseSrc).toMatch(
      /if\s*\(\s*!isControllerErrored\(\)\s*\)[\s\S]*controller\.enqueue\(/,
    );
    expect(abortAndCloseSrc).toMatch(/controller\.close\(\)/);
  });

  test("browser realtime helper resumes Trigger streams after clean SSE disconnects", () => {
    expect(triggerBrowserRealtimeSrc).toMatch(/Last-Event-ID/);
    expect(triggerBrowserRealtimeSrc).toMatch(/lastEventId/);
    expect(triggerBrowserRealtimeSrc).toMatch(/receivedEventOnConnection/);
    expect(triggerBrowserRealtimeSrc).toMatch(
      /await waitForRetry\(\s*retryCount\s*,\s*abortController\.signal\s*\)/,
    );
  });
});

describe("agent-long free-run lock after an approval decision", () => {
  test("wraps both approval requesters so a denial retakes the lock", () => {
    const agentLongSrc = fs.readFileSync(
      path.resolve(__dirname, "../../../trigger/agent-long.ts"),
      "utf8",
    );
    expect(agentLongSrc).toMatch(/reacquireFreeRunLockAfterDecision\(/);
    expect(agentLongSrc).toMatch(
      /const requestToolApproval = keepFreeRunLock\(\s*approvalRequesters\.requestToolApproval/,
    );
    expect(agentLongSrc).toMatch(
      /const requestHostCommandApproval = keepFreeRunLock\(\s*approvalRequesters\.requestHostCommandApproval/,
    );
  });
});

describe("agent stream runner — empty tool-input recovery", () => {
  test("temporarily excludes tools when the doom-loop detector requests it", () => {
    expect(agentStreamRunnerSrc).toMatch(/activeToolExclusions/);
    expect(agentStreamRunnerSrc).toMatch(/getActiveToolsWithExclusions/);
    expect(agentStreamRunnerSrc).toMatch(/getActiveToolsForRecovery/);
    expect(agentStreamRunnerSrc).toMatch(
      /event:\s*"doom_loop_tool_exclusion_recovery"/,
    );

    const recoveryIdx = agentStreamRunnerSrc.indexOf(
      "const loopRecovery = getDoomLoopRecovery(steps, steps.length)",
    );
    const summarizationIdx = agentStreamRunnerSrc.indexOf(
      "runSummarizationStep({",
    );
    const summarizedActiveToolsIdx = agentStreamRunnerSrc.indexOf(
      "const activeTools = enforceParentGateTool(",
      summarizationIdx,
    );
    const normalContinuationIdx = agentStreamRunnerSrc.indexOf(
      "let currentMessages = rollingModelMessages",
      summarizedActiveToolsIdx,
    );
    const normalActiveToolsIdx = agentStreamRunnerSrc.indexOf(
      "const activeTools = enforceParentGateTool(",
      normalContinuationIdx,
    );
    const summarizedNudgeIdx = agentStreamRunnerSrc.indexOf(
      "loopRecovery.nudge",
      summarizationIdx,
    );

    expect(recoveryIdx).toBeGreaterThan(-1);
    expect(summarizationIdx).toBeGreaterThan(recoveryIdx);
    expect(summarizedActiveToolsIdx).toBeGreaterThan(summarizationIdx);
    expect(normalContinuationIdx).toBeGreaterThan(summarizedActiveToolsIdx);
    expect(normalActiveToolsIdx).toBeGreaterThan(normalContinuationIdx);
    expect(summarizedNudgeIdx).toBeGreaterThan(summarizationIdx);
    expect(agentStreamRunnerSrc).toMatch(
      /getActiveToolsWithExclusions\(recovery\.excludedTools\)/,
    );
    expect(agentStreamRunnerSrc).toMatch(
      /enforceParentGateTool\([\s\S]*?getActiveToolsForRecovery\(loopRecovery\)/,
    );
  });
});

describe("agent-long chat UI — completion reconciliation", () => {
  test("polls status without minting tokens and clears useChat state after backend completion", () => {
    const reconciliationStart = chatComponentSrc.indexOf(
      "// Trigger.dev can finish and persist an Agent answer",
    );
    const reconciliationEnd = chatComponentSrc.indexOf(
      "// Ref bridge: StreamEffects exposes resetAutoContinueCount here",
      reconciliationStart,
    );
    const reconciliationSrc = chatComponentSrc.slice(
      reconciliationStart,
      reconciliationEnd,
    );

    expect(reconciliationSrc).toMatch(
      /AGENT_LONG_SILENT_COMPLETION_POLL_DELAY_MS/,
    );
    expect(chatComponentSrc).toMatch(
      /AGENT_LONG_COMPLETION_STOP_GRACE_MS\s*=\s*2_000/,
    );
    expect(chatComponentSrc).toMatch(
      /AGENT_LONG_ACTIVE_COMPLETION_POLL_INTERVAL_MS\s*=\s*15_000/,
    );
    expect(chatComponentSrc).toMatch(
      /AGENT_LONG_COMPLETION_REQUEST_TIMEOUT_MS\s*=\s*8_000/,
    );
    expect(reconciliationSrc).toMatch(
      /status\s*!==\s*"streaming"\s*&&\s*status\s*!==\s*"submitted"/,
    );
    expect(reconciliationSrc).toMatch(/agentLongRunId\s*\?\?/);
    expect(reconciliationSrc).toMatch(/trackedAgentLongRunId/);
    expect(reconciliationSrc).toMatch(
      /!shouldUseAgentLongForCurrentChat\s*&&\s*!trackedAgentLongRunId/,
    );
    expect(reconciliationSrc).not.toMatch(/agentLongLastMessageChangeAtRef/);
    expect(reconciliationSrc).toMatch(/AGENT_STATUS_ENDPOINT/);
    expect(reconciliationSrc).toMatch(/method:\s*"POST"/);
    expect(reconciliationSrc).toMatch(/isCompletionCheckInFlight/);
    expect(reconciliationSrc).toMatch(/requestAbortController/);
    expect(reconciliationSrc).toMatch(
      /setTimeout\([\s\S]*AGENT_LONG_COMPLETION_REQUEST_TIMEOUT_MS/,
    );
    expect(reconciliationSrc).toMatch(/clearTimeout\(requestTimeout\)/);
    expect(reconciliationSrc).toMatch(/response\.status\s*===\s*404/);
    expect(reconciliationSrc).toMatch(/payload\.terminal\s*===\s*true/);
    expect(chatComponentSrc).toMatch(/markAgentRunUiTerminal/);
    expect(chatComponentSrc).toMatch(
      /submissionGeneration:\s*agentLongSubmissionGeneration/,
    );
    expect(reconciliationSrc).toMatch(
      /const requestGeneration\s*=\s*agentLongRequestGenerationRef\.current/,
    );
    expect(reconciliationSrc).toMatch(
      /markAgentRunUiTerminal\([\s\S]*requestGeneration/,
    );
    expect(reconciliationSrc).toMatch(/persistedRunDetached/);
    expect(reconciliationSrc).toMatch(
      /if \(persistedRunDetached\) \{\s*scheduleFinishLocally\(\s*"persisted_run_detached",\s*detachedChatStateRef\.current,\s*\);\s*\} else/,
    );
    expect(statusSrc).toMatch(/active_trigger_run_id\s*!==\s*runId/);
    expect(statusSrc).toMatch(/status:\s*"DETACHED",\s*terminal:\s*true/);
    expect(transportSrc).toMatch(
      /status\s*===\s*"COMPLETED"\s*\|\|\s*status\s*===\s*"DETACHED"/,
    );
    expect(reconciliationSrc).not.toMatch(/AGENT_RESUME_ENDPOINT/);
    expect(reconciliationSrc).toMatch(
      /response\.status\s*===\s*404\) \{\s*scheduleFinishLocally\("status_404"\)/,
    );
    expect(reconciliationSrc).toMatch(
      /payload\.terminal\s*===\s*true\) \{\s*scheduleFinishLocally\("status_terminal"\)/,
    );
    expect(reconciliationSrc).toMatch(/finishLocally\(\)/);
    expect(chatComponentSrc).toMatch(/AGENT_PARTIAL_SAVE_ENDPOINT/);
    expect(chatComponentSrc).toMatch(/saveAgentLongPartialSnapshot/);
    expect(chatComponentSrc).toMatch(
      /saveAgentLongPartialSnapshot\(\s*"resume_terminal_204",\s*finishOrigin,\s*detachedChatState,?\s*\)/,
    );
    expect(chatComponentSrc).toMatch(
      /getLatestAgentLongAssistantMessageForPartialSave/,
    );
    expect(reconciliationSrc).toMatch(/stopRef\.current\(\)/);
    expect(reconciliationSrc).not.toMatch(/^\s+stop,$/m);
    expect(reconciliationSrc).toMatch(
      /agentLongRunFallbackAllowedRef\.current\s*\?\s*activeTriggerRunRef\.current\s*:\s*null/,
    );
    expect(chatComponentSrc).toMatch(
      /agentLongRunFallbackAllowedRef\.current\s*=\s*false;[\s\S]*return fetchAgentLongStream/,
    );
    expect(chatComponentSrc).toMatch(
      /requestGeneration\s*=\s*\+\+agentLongRequestGenerationRef\.current/,
    );
    expect(chatComponentSrc).toMatch(
      /requestGeneration\s*!==\s*agentLongRequestGenerationRef\.current/,
    );
    expect(chatComponentSrc).toMatch(
      /if \(init\?\.method !== "GET"\) \{[\s\S]*agentLongRunCorrelationRef\.current = null;[\s\S]*agentLongRunFallbackAllowedRef\.current = false;[\s\S]*setAgentLongRunId\(null\)/,
    );
    expect(chatComponentSrc).toMatch(
      /agentLongMessageFingerprintRef\.current\.chatId !== chatId/,
    );
    const submittedEffectStart = chatComponentSrc.indexOf(
      'if (status === "submitted")',
    );
    const submittedEffectEnd = chatComponentSrc.indexOf(
      "if (\n      shouldUseAgentLongForCurrentChat",
      submittedEffectStart,
    );
    const submittedEffectSrc = chatComponentSrc.slice(
      submittedEffectStart,
      submittedEffectEnd,
    );
    expect(submittedEffectSrc).not.toMatch(/setAgentLongRunId\(null\)/);
    expect(submittedEffectSrc).not.toMatch(
      /agentLongRunCorrelationRef\.current\s*=\s*null/,
    );
    expect(chatComponentSrc).toMatch(
      /agentLongRunCorrelationRef\.current\s*=\s*null;[\s\S]*setAgentLongRunId\(null\);[\s\S]*return fetchAgentLongStream/,
    );
    expect(chatComponentSrc).toMatch(
      /const finishLocally = \(\) => \{[\s\S]*finalizeNewChatRoute/,
    );
    expect(chatComponentSrc).toMatch(/setIsExistingChat\(true\)/);
    expect(statusSrc).toMatch(
      /NextResponse\.json\(\{ status: run\.status, terminal \}\)/,
    );
  });

  test("client partial-save endpoint is authenticated and assistant-only", () => {
    expect(agentEndpointsSrc).toMatch(
      /AGENT_PARTIAL_SAVE_ENDPOINT\s*=\s*"\/api\/agent\/partial-save"/,
    );
    expect(agentPartialSaveRouteSrc).toMatch(/getUserID\(req\)/);
    expect(agentPartialSaveRouteSrc).toMatch(
      /await assertUserCanAccessChatHistory\(userId,\s*\{\s*retryNetworkFailure:\s*true,\s*retryServiceUnavailable:\s*true,\s*signal:\s*req\.signal,\s*attemptTimeoutMs:\s*PARTIAL_SAVE_HISTORY_READ_ATTEMPT_TIMEOUT_MS,?\s*\}\)/,
    );
    expect(agentPartialSaveRouteSrc).toMatch(
      /getChatStatusForBackend\(\{\s*id:\s*body\.chatId\s*\}\)/,
    );
    expect(agentPartialSaveRouteSrc).toMatch(
      /const ownerId = chat && chat\.user_id;\s*if \(!chat \|\| ownerId !== userId\) \{[^}]*throw new ChatSDKError\("forbidden:chat"\)/,
    );
    expect(agentPartialSaveRouteSrc).toMatch(
      /message\.role\s*!==\s*"assistant"/,
    );
    expect(agentPartialSaveRouteSrc).toMatch(/hasVisibleAssistantContent/);
    expect(agentPartialSaveRouteSrc).toMatch(/saveMessage\(\{/);
    expect(agentPartialSaveRouteSrc).toMatch(
      /verifyAgentRunCorrelationToken\(\{/,
    );
    expect(agentPartialSaveRouteSrc).toMatch(
      /triggerRunId:\s*body\.triggerRunId/,
    );
    expect(chatComponentSrc).toMatch(/data-agent-run-correlation/);
    expect(chatComponentSrc).toMatch(/runCorrelationToken/);
    expect(convexMessagesSrc).toMatch(/trigger_run_id:\s*args\.triggerRunId/);
    expect(agentPartialSaveRouteSrc).toMatch(
      /finishReason:\s*CLIENT_SAVED_FINISH_REASON/,
    );
    expect(agentPartialSaveRouteSrc).toMatch(/updateChat\(\{/);
  });

  test("stops the local stream when a streaming chat unmounts", () => {
    expect(chatComponentSrc).toMatch(/const stopRef = useRef\(stop\)/);
    expect(chatComponentSrc).toMatch(/stopActiveBrowserStream/);
    expect(chatComponentSrc).toMatch(
      /const streamChatId = streamChatIdRef\.current;[\s\S]*cancelAgentLongRealtimeStreams\(streamChatId\)/,
    );
    expect(chatComponentSrc).toMatch(
      /statusRef\.current\s*===\s*"streaming"[\s\S]*statusRef\.current\s*===\s*"submitted"[\s\S]*stopRef\.current\(\)/,
    );
    expect(chatComponentSrc).toMatch(
      /return\s*\(\)\s*=>\s*\{\s*stopActiveBrowserStream\(\);[\s\S]*\}/,
    );
  });

  test("new-task reset invalidates stale terminal callbacks before aborting", () => {
    const stopHelperIdx = chatComponentSrc.indexOf(
      "const stopActiveBrowserStream = useCallback(",
    );
    const cancelIdx = chatComponentSrc.indexOf(
      "cancelAgentLongRealtimeStreams(streamChatId)",
      stopHelperIdx,
    );
    const invalidateIdx = chatComponentSrc.indexOf(
      "activeChatIdRef.current = nextChatId",
      stopHelperIdx,
    );
    const abortIdx = chatComponentSrc.indexOf("stopRef.current()", cancelIdx);
    const resetIdx = chatComponentSrc.indexOf("const reset = () => {");
    const nextChatIdIdx = chatComponentSrc.indexOf(
      "const nextChatId = uuidv4()",
      resetIdx,
    );
    const guardedStopIdx = chatComponentSrc.indexOf(
      "stopActiveBrowserStream(nextChatId)",
      nextChatIdIdx,
    );

    expect(stopHelperIdx).toBeGreaterThan(-1);
    expect(invalidateIdx).toBeGreaterThan(stopHelperIdx);
    expect(cancelIdx).toBeGreaterThan(invalidateIdx);
    expect(abortIdx).toBeGreaterThan(cancelIdx);
    expect(nextChatIdIdx).toBeGreaterThan(resetIdx);
    expect(guardedStopIdx).toBeGreaterThan(nextChatIdIdx);
    expect(
      chatComponentSrc.match(
        /!isChatMountedRef\.current \|\| activeChatIdRef\.current !== chatId/g,
      ),
    ).toHaveLength(3);
  });

  test("sidebar navigation invalidates stale callbacks before canceling realtime", () => {
    expect(chatItemSrc).not.toMatch(/cancelAgentLongRealtimeStreams/);
    expect(chatItemSrc).toMatch(/setOptimisticChatId\(id\)/);
    expect(chatItemSrc).toMatch(/optimisticChatId\s*\?\?\s*routeChatId/);
    expect(chatItemSrc).toMatch(/initializeChat\(id\)/);
    expect(
      chatComponentSrc.match(/activeChatIdRef\.current = chatId;/g),
    ).toHaveLength(1);
    expect(chatComponentSrc).toMatch(
      /useLayoutEffect\(\(\) => \{[\s\S]*activeChatIdRef\.current = chatId;[\s\S]*streamChatIdRef\.current = chatId;[\s\S]*\}, \[chatId\]\)/,
    );
    expect(globalStateSrc).toMatch(/chatNavigationHandlerRef/);
    expect(globalStateSrc).toMatch(
      /chatNavigationHandlerRef\.current\?\.\(chatId\)/,
    );
    expect(chatComponentSrc).toMatch(
      /setChatNavigationHandler\(stopActiveBrowserStream\)/,
    );
    expect(chatComponentSrc).toMatch(
      /if \(nextChatId\) \{[\s\S]*activeChatIdRef\.current = nextChatId;[\s\S]*\}[\s\S]*cancelAgentLongRealtimeStreams\(streamChatId\)/,
    );
    expect(globalStateSrc).toMatch(/optimisticChatId:\s*string\s*\|\s*null/);
    expect(globalStateSrc).toMatch(/setOptimisticChatId/);
  });

  test("suppresses only the known agent-long double-close browser noise", () => {
    expect(chatComponentSrc).toMatch(/suppressAgentLongDoubleCloseNoise/);
    expect(chatComponentSrc).toMatch(
      /shouldUseAgentLongForCurrentChatRef\.current/,
    );
    expect(chatComponentSrc).toMatch(/Cannot close an errored readable stream/);
    expect(chatComponentSrc).toMatch(
      /ReadableStreamDefaultController is not in a state where it can be closed/,
    );
    expect(chatComponentSrc).toMatch(
      /Cannot close a stream that is already closed/,
    );
    expect(chatComponentSrc).toMatch(/previousOnError[\s\S]*try[\s\S]*catch/);
    expect(chatComponentSrc).toMatch(/event\.preventDefault\(\)/);
  });

  test("guards auto-resume and stream data against stale chat switches", () => {
    expect(chatComponentSrc).toMatch(/chatDataForCurrentChat/);
    expect(chatComponentSrc).toMatch(
      /chatDataForCurrentChat\?\.active_stream_id/,
    );
    expect(chatComponentSrc).toMatch(
      /chatDataForCurrentChat\?\.active_trigger_run_id/,
    );
    expect(chatComponentSrc).toMatch(/paginatedMessageResults/);
    expect(chatComponentSrc).not.toMatch(
      /\[\.\.\.paginatedMessages\.results\]\.reverse\(\)/,
    );
    expect(chatComponentSrc).not.toMatch(/message\.chat_id\s*===\s*undefined/);
    expect(chatComponentSrc).toMatch(/message\.chat_id\s*===\s*chatId/);
    expect(chatComponentSrc).toMatch(/__chatId:\s*chatId/);
    expect(chatComponentSrc).toMatch(/activeChatIdRef\.current\s*!==\s*chatId/);
    expect(chatComponentSrc).toMatch(/shouldUseAgentLongForCurrentChat/);
    expect(convexMessagesSrc).toMatch(/chat_id:\s*v\.string\(\)/);
    expect(convexMessagesSrc).toMatch(/chat_id:\s*message\.chat_id/);
  });
});

describe("agent-long cancel route — compare-and-clear idempotency", () => {
  test("uses the authorized chat snapshot for run and approval session IDs", () => {
    expect(cancelSrc).toMatch(
      /const approvalSessionId\s*=\s*chat\.active_agent_approval_session_id;/,
    );
    expect(cancelSrc).toMatch(/const runId\s*=\s*chat\.active_trigger_run_id/);
    expect(cancelSrc).not.toMatch(/getActiveTriggerRun/);
    expect(cancelSrc).toMatch(/expectedApprovalSessionId:\s*approvalSessionId/);
  });

  test("Trigger cancellation is called before clearing the stored run ID", () => {
    const cancelCallIdx = cancelSrc.indexOf("cancelAgentTriggerRun(runId)");
    const clearCallIdx = cancelSrc.indexOf(
      "setActiveTriggerRun({",
      cancelCallIdx,
    );
    expect(cancelCallIdx).toBeGreaterThan(-1);
    expect(clearCallIdx).toBeGreaterThan(cancelCallIdx);
  });

  test("setActiveTriggerRun receives expectedRunId to prevent TOCTOU race", () => {
    expect(cancelSrc).toMatch(/expectedRunId\s*:\s*runId/);
  });
});

describe("agent-long resume route — 204 on terminal + self-heal on 404", () => {
  test("returns 204 when stored run is in a terminal state", () => {
    const terminalCheckIdx = resumeSrc.indexOf(
      "TERMINAL_STATUSES.has(runStatus)",
    );
    expect(terminalCheckIdx).toBeGreaterThan(-1);

    const status204AfterCheck = resumeSrc.indexOf(
      "status: 204",
      terminalCheckIdx,
    );
    expect(status204AfterCheck).toBeGreaterThan(terminalCheckIdx);
  });

  test('maps ApiError 404 to "EXPIRED" so it is caught by terminal-status check', () => {
    expect(resumeSrc).toMatch(/ApiError.*404|err\.status\s*===\s*404/s);
    const notFoundIdx = resumeSrc.search(/err\.status\s*===\s*404/);
    expect(notFoundIdx).toBeGreaterThan(-1);

    const expiredAfterNotFound = resumeSrc.indexOf('"EXPIRED"', notFoundIdx);
    expect(expiredAfterNotFound).toBeGreaterThan(notFoundIdx);
  });

  test("returns 204 when no active run ID is stored", () => {
    expect(resumeSrc).toMatch(/status:\s*204/);
  });

  test("returns chat id with the public run handle", () => {
    expect(resumeSrc).toMatch(
      /NextResponse\.json\(\{[\s\S]*runId,[\s\S]*runCorrelationToken:[\s\S]*publicAccessToken,[\s\S]*chatId,[\s\S]*approvalSessionPublicAccessToken/,
    );
  });
});

describe("agent-long task — Trigger.dev dashboard error visibility", () => {
  test("uses /api/agent as the canonical route while keeping /api/agent-long as a compatibility alias", () => {
    expect(agentEndpointsSrc).toMatch(
      /AGENT_API_ENDPOINT\s*=\s*"\/api\/agent"/,
    );
    expect(agentEndpointsSrc).toMatch(
      /AGENT_STATUS_ENDPOINT\s*=\s*"\/api\/agent\/status"/,
    );
    expect(agentEndpointsSrc).toMatch(
      /LEGACY_AGENT_API_ENDPOINT\s*=\s*"\/api\/agent-long"/,
    );
    expect(agentEndpointsSrc).toMatch(
      /LEGACY_AGENT_STATUS_ENDPOINT\s*=\s*"\/api\/agent-long\/status"/,
    );
    expect(agentEndpointsSrc).toMatch(
      /AGENT_TRIGGER_TASK_ID\s*=\s*"agent-long"/,
    );
    expect(agentRouteSrc).toMatch(/AGENT_API_ENDPOINT/);
    expect(legacyAgentRouteSrc).toMatch(/LEGACY_AGENT_API_ENDPOINT/);
    expect(transportSrc).toMatch(
      /fetchWithErrorHandlers\(\s*AGENT_API_ENDPOINT/,
    );
    expect(routeSrc).toMatch(/endpoint,/);
    expect(taskSrc).toMatch(
      /payloadEndpoint\s*\?\?\s*LEGACY_AGENT_API_ENDPOINT/,
    );
    expect(agentRouteErrorsSrc).toMatch(/handleAgentRouteError/);
  });

  test("uses a six-hour task cap for every subscription tier", () => {
    expect(taskSrc).toMatch(
      /AGENT_LONG_FREE_MAX_DURATION_SECONDS\s*=\s*6\s*\*\s*60\s*\*\s*60/,
    );
    expect(taskSrc).toMatch(
      /FREE_AGENT_LONG_RUN_LOCK_TTL_SECONDS\s*=\s*AGENT_LONG_FREE_MAX_DURATION_SECONDS\s*\+\s*5\s*\*\s*60/,
    );
    expect(taskSrc).toMatch(
      /AGENT_LONG_PAID_MAX_DURATION_SECONDS\s*=\s*6\s*\*\s*60\s*\*\s*60/,
    );
    expect(taskSrc).toMatch(
      /AGENT_LONG_TRIGGER_MAX_DURATION_SECONDS\s*=\s*AGENT_LONG_PAID_MAX_DURATION_SECONDS/,
    );
    expect(taskSrc).toMatch(
      /subscription\s*===\s*"free"[\s\S]*AGENT_LONG_FREE_MAX_DURATION_SECONDS[\s\S]*AGENT_LONG_PAID_MAX_DURATION_SECONDS/,
    );
    expect(taskSrc).toMatch(
      /maxDuration:\s*AGENT_LONG_TRIGGER_MAX_DURATION_SECONDS/,
    );
    expect(taskSrc).toMatch(/maxDurationMs:\s*agentLongMaxDurationMs/);
  });

  test("attributes runtime-budget settlement stalls inside the cleanup grace", () => {
    expect(taskSrc).toMatch(
      /AGENT_LONG_RUNTIME_SETTLEMENT_WATCHDOG_MS\s*=\s*30\s*\*\s*1000/,
    );

    const budgetIdx = taskSrc.indexOf("createActiveRuntimeBudget({");
    const armIdx = taskSrc.indexOf(
      "runtimeSettlementWatchdog?.arm()",
      budgetIdx,
    );
    const abortIdx = taskSrc.indexOf(
      'stopSignal.abort("active_runtime_budget")',
      armIdx,
    );
    const stalledEventIdx = taskSrc.indexOf(
      'event: "agent_long_runtime_settlement_stalled"',
      abortIdx,
    );
    const finallyIdx = taskSrc.indexOf("} finally {", stalledEventIdx);
    const disposeIdx = taskSrc.indexOf(
      "runtimeSettlementWatchdog?.dispose()",
      finallyIdx,
    );

    expect(budgetIdx).toBeGreaterThan(-1);
    expect(armIdx).toBeGreaterThan(budgetIdx);
    expect(abortIdx).toBeGreaterThan(armIdx);
    expect(stalledEventIdx).toBeGreaterThan(abortIdx);
    expect(finallyIdx).toBeGreaterThan(stalledEventIdx);
    expect(disposeIdx).toBeGreaterThan(finallyIdx);

    const eventBlock = taskSrc.slice(stalledEventIdx, finallyIdx);
    expect(eventBlock).toMatch(/request_id:\s*ctx\.run\.id/);
    expect(eventBlock).toMatch(/provider_error_category/);
    expect(eventBlock).toMatch(/active_terminal_wait_duration_ms/);
    expect(eventBlock).not.toMatch(/prompt|target|tool_output|command_output/);
  });

  test("runs are triggered with filterable queued metadata and tags", () => {
    expect(routeSrc).toMatch(/tags:\s*triggerTags/);
    expect(routeSrc).toMatch(
      /tags:\s*getAgentApprovalTriggerTags\(triggerTags\)/,
    );
    expect(routeSrc).toMatch(
      /const permissionSnapshot\s*=\s*buildAgentPermissionRunSnapshot\(\s*agentPermissionMode,\s*sandboxPreference,?\s*\)/,
    );
    expect(routeSrc).toMatch(
      /triggerTags\.push\(permissionSnapshot\.triggerTag\)/,
    );
    expect(routeSrc).toMatch(/agentPermissionMode:\s*permissionSnapshot\.mode/);
    expect(routeSrc).toMatch(/const triggerMetadata\s*=\s*{/);
    expect(routeSrc).toMatch(/metadata:\s*triggerMetadata/);
    expect(routeSrc).toMatch(/status:\s*"queued"/);
    expect(routeSrc).toMatch(/loginRequired:\s*false/);
    expect(taskSrc).toMatch(
      /getMissingAgentLongTags\(\s*ctx\.run\.tags,\s*desiredTaskStartTags,?\s*\)/,
    );
    expect(taskSrc).toMatch(
      /if\s*\(missingTaskStartTags\.length\s*>\s*0\)[\s\S]*addAgentLongTags\(missingTaskStartTags/,
    );
  });

  test("awaits ledger writes and reports each settlement's cost once", () => {
    // A detached ledger write can be lost when the request or worker ends.
    for (const source of [
      chatHandlerSrc,
      taskSrc,
      subagentSrc,
      chatUsageSettlementSrc,
    ]) {
      expect(source).not.toMatch(/(?<!await )usageTracker\.log\(/);
    }
    for (const source of [chatHandlerSrc, taskSrc, subagentSrc]) {
      expect(source).toMatch(
        /usageSettlementId: usageTracker\.usageSettlementId/,
      );
    }
    expect(chatHandlerSrc).toMatch(/await settleFinalChatUsage\(/);
    expect(taskSrc).toMatch(/await settleFinalChatUsage\(/);
    expect(
      chatUsageSettlementSrc.match(/usageLog = await usageTracker\.log\(/g),
    ).toHaveLength(2);
    // Ask has no run-level finalizer; setup and settlement failures report
    // known costs through the same identity as the normal capture.
    expect(chatHandlerSrc).toMatch(
      /preemptiveTimeout\?\.clear\(\);\s*await reportIncompleteAskUsageCost\?\.\("setup"\);/,
    );
    expect(chatHandlerSrc).toMatch(
      /catch \(error\) \{[\s\S]{0,120}await reportIncompleteAskUsageCost\?\.\("settlement"\);\s*throw error;/,
    );
    expect(taskSrc).toMatch(/runReporting\.finalize\(\{\s*usageMeasurement,/);
    // Child costs use the child run's identity and never enter the parent.
    expect(subagentSrc).toMatch(
      /triggerRunId: ctx\.run\.id,\s*subagent: \{\s*id: row\.subagent_id,/,
    );
    expect(subagentSrc).toMatch(
      /settleUsage\(\)\.catch\(\(\) => \{\s*reportIncompleteUsageCost\(\);/,
    );
  });

  test("captures Trigger usage and active-time attribution on Agent completion", () => {
    expect(taskSrc).toMatch(/triggerUsage\.getCurrent\(\)/);
    expect(taskSrc).toMatch(
      /triggerUsageDurationMs:\s*currentUsage\.durationMs/,
    );
    expect(taskSrc).toMatch(
      /triggerTotalCostUsd:\s*currentUsage\.totalCostDollars/,
    );
    // addTriggerRunCost keeps Trigger compute in billable non-model cost;
    // usage-tracker tests cover that behavior.
    expect(taskSrc).toMatch(
      /usageTracker\.addTriggerRunCost\(triggerRunCost\)/,
    );
    expect(taskSrc).toMatch(
      /getTriggerRunCostDollars:\s*\(\)\s*=>\s*getTriggerRunUsage\(\)\.totalCostDollars/,
    );
    expect(taskSrc).toMatch(
      /onApprovalWait:\s*runTimingTracker\.recordApprovalWait/,
    );
    expect(taskSrc).toMatch(
      /onModelStreamStart:\s*\(\) => \{\s*runReporting\.setStage\("model_stream"\);\s*runTimingTracker\.startModelStream\(\);/,
    );
    expect(taskSrc).toMatch(
      /onModelStreamFinish:\s*runTimingTracker\.finishModelStream/,
    );
    expect(agentStreamRunnerSrc).toMatch(/experimental_onStepStart/);
    expect(agentStreamRunnerSrc).toMatch(/experimental_onToolCallStart/);
  });

  test("validates agent trigger request bodies before auth and Trigger work", () => {
    expect(routeSrc).toMatch(/parseAgentTriggerRequestBody/);
    expect(routeSrc).toMatch(/Invalid JSON body/);
    expect(routeSrc).toMatch(/chatId required/);
    expect(routeSrc).toMatch(/messages must be an array/);

    const parseIdx = routeSrc.indexOf("parseAgentTriggerRequestBody(req)");
    const authIdx = routeSrc.search(/await getUserIDAndPro\(\s*req\b/);
    const triggerIdx = routeSrc.indexOf("tasks.trigger", authIdx);

    expect(parseIdx).toBeGreaterThan(-1);
    expect(authIdx).toBeGreaterThan(parseIdx);
    expect(triggerIdx).toBeGreaterThan(authIdx);
  });

  test("carries paid daily allowance rescue through the Agent task", () => {
    expect(routeSrc).toMatch(/isLimitRescueRequest\(body\.limitRescue\)/);
    expect(routeSrc).toMatch(/limitRescue,\s*isNewChat/);
    expect(taskSrc).toMatch(/limitRescue\?:\s*LimitRescueRequest/);
    expect(taskSrc).toMatch(/attemptPaidDailyFreeAllowanceRescue/);
    expect(chatHandlerSrc).toMatch(/attemptPaidDailyFreeAllowanceRescue/);
    expect(taskSrc).toMatch(/settleFinalChatUsage/);
    expect(chatHandlerSrc).toMatch(/settleFinalChatUsage/);
    expect(paidAllowanceRescueSrc).toMatch(
      /reservePaidDailyFreeAllowanceRequest/,
    );
    expect(paidAllowanceRescueSrc).toMatch(
      /getPaidDailyFreeAllowanceModel\(mode\)/,
    );
    expect(taskSrc).toMatch(/createPaidDailyFreeAllowanceBudgetSnapshot/);
    expect(chatUsageSettlementSrc).toMatch(/recordPaidDailyFreeAllowanceCost/);
    expect(paidAllowanceRescueSrc).toMatch(/recordPaidDailyFreeAllowanceCost/);
    expect(taskSrc).toMatch(/serializeChatSDKErrorForStream/);
    expect(chatUsageSettlementSrc).toMatch(
      /selected_model:\s*selectedModel,\s*response_model:\s*state\.responseModel,/,
    );

    const askSetupCleanup = chatHandlerSrc.indexOf(
      "execute errors are consumed by createUIMessageStream",
    );
    expect(askSetupCleanup).toBeGreaterThan(-1);
    expect(
      chatHandlerSrc.slice(askSetupCleanup, askSetupCleanup + 1_000),
    ).toContain("releasePaidDailyFreeAllowanceReservation");

    const triggerCancelCleanup = taskSrc.slice(
      taskSrc.indexOf("onCancel: async"),
      taskSrc.indexOf("run: async"),
    );
    expect(triggerCancelCleanup).toContain(
      "releasePaidDailyFreeAllowanceReservation",
    );
    expect(
      taskSrc.match(/await releasePaidDailyFreeAllowanceReservation\(\)/g),
    ).toHaveLength(3);
  });

  test("uses a turn-scoped Trigger idempotency key for agent runs", () => {
    expect(routeSrc).toMatch(/idempotencyKeys/);
    expect(routeSrc).toMatch(/buildAgentRunDedupeKeyParts/);
    expect(routeSrc).toMatch(/buildAgentRunIdempotencyKey/);
    expect(routeSrc).toMatch(/getLastRequestMessageId/);
    expect(routeSrc).toMatch(/scope:\s*"global"/);
    expect(routeSrc).toMatch(/idempotencyKey:\s*triggerIdempotencyKey/);
    expect(routeSrc).toMatch(/idempotencyKeyTTL:\s*"6h"/);
    expect(routeSrc).toMatch(/existingChat\?\.update_time/);
  });

  test("uses the turn dedupe key for approval session external IDs", () => {
    expect(routeSrc).toMatch(/buildAgentApprovalSessionId/);
    expect(routeSrc).toMatch(/createHash\("sha256"\)/);
    expect(routeSrc).toMatch(/keyParts:\s*triggerDedupeKeyParts/);
    expect(routeSrc).toMatch(
      /approvalProtocolVersion:\s*AGENT_APPROVAL_PROTOCOL_VERSION/,
    );
    expect(routeSrc).toMatch(/approvalWorkerVersion/);
    expect(routeSrc).toMatch(/agentRunRequestId/);
    expect(routeSrc).toMatch(/worker:\$\{approvalWorkerVersion/);
    expect(routeSrc).not.toMatch(/randomUUID/);
  });

  test("agent approval denial resolves as rejected without aborting the run", () => {
    expect(approvalRuntimeSrc).toMatch(
      /next\.output\.decision\s*===\s*"approve"/,
    );
    expect(approvalRuntimeSrc).toMatch(
      /next\.output\.decision\s*===\s*"approve"[\s\S]*return\s*\{\s*approved:\s*true,\s*approvalId,\s*sandboxIdentity\s*\}/,
    );
    expect(approvalRuntimeSrc).toMatch(
      /tool approval denied[\s\S]*return\s*\{\s*approved:\s*false,[\s\S]*reason:\s*humanDenialTrippedCircuitBreaker[\s\S]*buildDeniedApprovalReason\(next\.output\.message\)/,
    );
    expect(approvalRuntimeSrc).toMatch(/record\.message === undefined/);
    expect(approvalRuntimeSrc).toMatch(
      /The user denied approval for this operation and said:/,
    );

    const denyLogIdx = approvalRuntimeSrc.indexOf("tool approval denied");
    const denyReturnIdx = approvalRuntimeSrc.indexOf(
      "approved: false",
      denyLogIdx,
    );
    const abortIdx = approvalRuntimeSrc.indexOf("signal.aborted", denyLogIdx);

    expect(denyLogIdx).toBeGreaterThan(-1);
    expect(denyReturnIdx).toBeGreaterThan(denyLogIdx);
    expect(abortIdx === -1 || abortIdx > denyReturnIdx).toBe(true);
  });

  test("agent approval supports target prefix grants for ask-again behavior", () => {
    expect(approvalRuntimeSrc).toMatch(/record\.grant === "target_prefix"/);
    expect(approvalRuntimeSrc).toMatch(/record\.targetPrefix === undefined/);
    expect(approvalRuntimeSrc).toMatch(/record\.targetKind === undefined/);
    expect(approvalRuntimeSrc).toMatch(/const approvedTargetGrants/);
    expect(approvalRuntimeSrc).toMatch(/initialTargetGrants/);
    expect(approvalRuntimeSrc).toMatch(/persistTargetGrant/);
    expect(approvalRuntimeSrc).toMatch(/persistAgentApprovalGrant/);
    expect(approvalRuntimeSrc).toMatch(/agent_approval_grants/);
    expect(approvalRuntimeSrc).toMatch(
      /scopedGrant\.workingDirectory === workingDirectory/,
    );
    expect(approvalRuntimeSrc).toMatch(
      /workingDirectory:\s*projectContext\.workingDirectory/,
    );
    expect(approvalRuntimeSrc).toMatch(
      /approvedTargetGrant\.kind !== "terminal_interaction"/,
    );
    expect(approvalRuntimeSrc).toMatch(/matchesApprovalTargetGrant/);
    expect(approvalRuntimeSrc).toMatch(/approvalStatus", "auto_approved"/);
    expect(approvalRuntimeSrc).toMatch(
      /next\.output\.grant === "target_prefix"/,
    );
    expect(approvalRuntimeSrc).toMatch(/approvalGrant", "target_prefix"/);
  });

  test("agent approval pending state is durable until the user responds", () => {
    expect(approvalRuntimeSrc).toMatch(/buildPendingApprovalRequest/);
    expect(approvalRuntimeSrc).toMatch(/AgentToolApprovalPendingRequest/);
    expect(approvalRuntimeSrc).toMatch(/operation:\s*request\.operation/);
    expect(approvalRuntimeSrc).toMatch(/request\.justification/);
    expect(approvalRuntimeSrc).toMatch(/request\.prefixRule/);
    expect(approvalRuntimeSrc).toMatch(/claimApprovalSlot/);
    expect(approvalRuntimeSrc).toMatch(/outcome === "acquired"/);
    expect(approvalRuntimeSrc).toMatch(/outcome !== "busy"/);
    expect(approvalRuntimeSrc).toMatch(/expectedApprovalId: approvalId/);
    expect(approvalRuntimeSrc).toMatch(
      /if \(approvalPendingMarked\) \{[\s\S]*releaseApprovalSlot\(approvalId\)/,
    );
  });

  test("agent approval suspension is excluded from active runtime", () => {
    expect(approvalRuntimeSrc).toMatch(/activeRuntimeBudget\.pause\(\)/);
    expect(approvalRuntimeSrc).toMatch(/activeRuntimeBudget\.resume\(\)/);
    expect(approvalRuntimeSrc).toMatch(
      /getActiveElapsedTimeMs:\s*runtimeBudget\.getElapsedTimeMs/,
    );
  });

  test("approval tokens are short-lived and refreshable", () => {
    expect(agentApprovalSessionSrc).toMatch(
      /DEFAULT_AGENT_APPROVAL_TOKEN_EXPIRATION\s*=\s*"15m"/,
    );
    expect(agentApprovalSessionSrc).toMatch(
      /process\.env\.AGENT_APPROVAL_TOKEN_EXPIRATION/,
    );
    expect(routeSrc).toMatch(
      /expirationTime:\s*AGENT_APPROVAL_TOKEN_EXPIRATION/,
    );
    expect(resumeSrc).toMatch(
      /expirationTime:\s*AGENT_APPROVAL_TOKEN_EXPIRATION/,
    );
    expect(routeSrc).not.toMatch(/session\.publicAccessToken\s*\?\?/);
    expect(triggerBrowserRealtimeSrc).toMatch(/refreshAccessToken/);
    expect(transportSrc).toMatch(/refreshRunAccessToken/);
    expect(transportSrc).toMatch(/resumeUrl:\s*getAgentResumeUrl\(chatId\)/);
  });

  test("approval refresh relies on the persisted task owner and active run", () => {
    expect(resumeSrc).toMatch(/getChatStatusForBackend\(\{ id: chatId \}\)/);
    expect(resumeSrc).toMatch(/chat\.user_id\s*!==\s*userId/);
    expect(resumeSrc).toMatch(/chat\.active_trigger_run_id/);
    expect(resumeSrc).toMatch(/chat\.active_agent_approval_session_id/);
    expect(agentApprovalSessionSrc).not.toMatch(/cookie|createHmac/i);
  });

  test("approval protocol v2 is explicit and requires route-last deployment", () => {
    expect(agentApprovalSessionSrc).toMatch(
      /AGENT_APPROVAL_PROTOCOL_VERSION\s*=\s*\n?\s*AGENT_TOOL_APPROVAL_PROTOCOL_VERSION/,
    );
    expect(routeSrc).toMatch(
      /approvalProtocolVersion:\s*AGENT_APPROVAL_PROTOCOL_VERSION/,
    );
    expect(routeSrc).toMatch(/Convex -> Trigger worker -> Vercel/);
    expect(routeSrc).toMatch(/old workers ignore this field/);
  });

  test("approval decisions are owner-checked, signed, and appended server-side", () => {
    expect(agentApprovalClientSrc).toMatch(/AGENT_APPROVAL_ENDPOINT/);
    expect(agentApprovalClientSrc).not.toMatch(/sendTriggerSessionInput/);
    expect(agentApprovalRouteSrc).toMatch(/getUserIDAndPro\(req\)/);
    expect(agentApprovalRouteSrc).toMatch(/active_agent_approval_request/);
    expect(agentApprovalRouteSrc).toMatch(/chat\.user_id\s*!==\s*userId/);
    expect(agentApprovalRouteSrc).toMatch(/pending\?\.approvalId/);
    expect(agentApprovalRouteSrc).toMatch(/pending\?\.toolCallId/);
    expect(agentApprovalRouteSrc).not.toMatch(/streams\.read/);
    expect(approvalRuntimeSrc).toMatch(/\.set\("approvalToolCallId"/);
    expect(approvalRuntimeSrc).toContain('.set("userId", userId)');
    expect(approvalRuntimeSrc).toContain(
      '.set("approvalSessionId", approvalSessionId)',
    );
    expect(approvalRuntimeSrc).toMatch(
      /\.set\(\s*"approvalProtocolVersion",\s*AGENT_TOOL_APPROVAL_PROTOCOL_VERSION/,
    );
    expect(approvalRuntimeSrc).toMatch(/await metadata\.flush\(\)/);
    expect(agentApprovalRouteSrc).toMatch(/signAgentToolApprovalInput/);
    expect(agentApprovalRouteSrc).toMatch(
      /sessions\.open\(approvalSessionId\)\.in\.send\(signedInput/,
    );
  });

  test("approval telemetry keeps correlation context without raw targets", () => {
    const expectedKeysByMessage = {
      "[agent-long] tool approval reused": [
        "event",
        "service",
        "runId",
        "source_run_id",
        "source_agent_id",
        "approvalId",
        "tool_call_id",
        "tool_name",
        "operation",
        "target_kind",
      ],
      "[agent-long] waiting for tool approval": [
        "event",
        "service",
        "runId",
        "source_run_id",
        "source_agent_id",
        "approvalId",
        "tool_call_id",
        "tool_name",
        "operation",
      ],
      "[agent-long] tool approval granted": [
        "event",
        "service",
        "runId",
        "source_run_id",
        "source_agent_id",
        "approvalId",
        "tool_call_id",
        "tool_name",
        "operation",
        "requested_grant",
        "grant",
        "target_kind",
      ],
      "[agent-long] tool approval denied": [
        "event",
        "service",
        "runId",
        "source_run_id",
        "source_agent_id",
        "approvalId",
        "tool_call_id",
        "tool_name",
        "operation",
      ],
    } as const;

    for (const [message, expectedKeys] of Object.entries(
      expectedKeysByMessage,
    )) {
      const escapedMessage = message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const payload = new RegExp(
        `triggerLogger\\.info\\("${escapedMessage}",\\s*\\{([\\s\\S]*?)\\n\\s*\\}\\);`,
      ).exec(approvalRuntimeSrc)?.[1];
      expect(payload).toBeDefined();
      const keys = Array.from(
        payload?.matchAll(/^\s*([A-Za-z_][A-Za-z0-9_]*)(?:\s*:|\s*,\s*$)/gm) ??
          [],
        (match) => match[1],
      );
      expect(keys.sort()).toEqual([...expectedKeys].sort());
    }

    expect(approvalRuntimeSrc).not.toContain('.set("approvalTargetPrefix"');
  });

  test("terminal approval cleanup compare-clears stale composer state", () => {
    expect(taskSrc).toMatch(
      /await clearFinishedAgentRun\([\s\S]*?triggerRunId,[\s\S]*?approvalSessionId,[\s\S]*?approvalSessionClosed/,
    );
    expect(resumeSrc).toMatch(
      /expectedRunId:\s*runId,[\s\S]*clearApprovalPending:\s*true/,
    );
    expect(statusSrc).toMatch(/clearTerminalAgentRun/);
    expect(statusSrc).toMatch(/clearApprovalPending:\s*true/);
    expect(chatComponentSrc).toMatch(
      /const storedAgentApprovalRequest\s*=\s*getStoredAgentApprovalRequest\(\s*chatDataForCurrentChat,?\s*\)/,
    );
    expect(chatComponentSrc).toMatch(
      /if\s*\(\s*!hasLoadedCurrentChat\s*\|\|\s*activeTriggerRunId\s*\|\|\s*storedAgentApprovalRequest\s*\)\s*\{\s*return;\s*\}\s*clearAgentApprovalSession\(\)/,
    );
  });

  test("every parent wind-down settles active subagents before teardown", () => {
    expect(taskSrc).toMatch(
      /if \(cleanup\.subagentsEnabled\) \{\s*await settleSubagentsForParentRun\([\s\S]*?ctx\.run\.id,[\s\S]*?"parent_canceled",[\s\S]*?cleanup\.userId,[\s\S]*?cleanup\.chatId,[\s\S]*?\)\.catch/,
    );
    expect(taskSrc).toMatch(
      /finally \{[\s\S]*?if \(subagentsEnabled\) \{\s*await settleSubagentsForParentRun\([\s\S]*?"parent_run_ended",[\s\S]*?userId,[\s\S]*?chatId,[\s\S]*?\)\.catch[\s\S]*?finishCloudSandboxLifecycle\(\)[\s\S]*?runCleanupMap\.delete\(ctx\.run\.id\)/,
    );
  });

  test("the parent closes its approval inbox before joining durable waits", () => {
    // Session closure wakes pending approval waitpoints; workspace teardown
    // still follows child settlement in the separate contract above.
    const close = taskSrc.indexOf(
      "await triggerSessions.close(payload.approvalSessionId",
    );
    const join = taskSrc.indexOf("await approvalSessionWaits.finish()");
    expect(close).toBeGreaterThan(-1);
    expect(join).toBeGreaterThan(close);
    expect(taskSrc.match(/await triggerSessions\.close\(/g)).toHaveLength(1);
  });

  test("all Agent permission modes enable generic delegation without a rollout flag", () => {
    expect(routeSrc).toMatch(/const genericDelegationEnabled\s*=\s*true/);
    expect(routeSrc).not.toContain('"agent-generic-delegation-v1"');
    expect(routeSrc).not.toContain("securityValidationSubagentsEnabled");
    expect(routeSrc).not.toContain("securityTaskSubagentsEnabled");
  });

  test("parent delivery is acknowledged only after result injection and synthesis", () => {
    expect(taskSrc).toMatch(
      /subagentCompletionGate:[\s\S]*?markInjected:[\s\S]*?markSubagentResultInjectedForParent/,
    );
    expect(taskSrc).toMatch(
      /markConsumed:[\s\S]*?markSubagentResultConsumedForParent/,
    );
    expect(taskSrc).toContain("retry.onThrow(transition");
    expect(taskSrc).toMatch(/subagent_parent_finish_blocked/);
    expect(taskSrc).toMatch(/subagent_result_consumed/);
  });

  test("parent completion clears the active run after terminal teardown", () => {
    expect(taskSrc).toMatch(
      /finishCloudSandboxLifecycleForParentRun[\s\S]*?clearFinishedAgentRun\([\s\S]*?triggerRunId/,
    );
    expect(taskSrc).toMatch(
      /await ptySessionManager\.closeAll\(cleanup\.chatId\)[\s\S]*?await cleanup\.finishCloudSandboxLifecycle\(\)/,
    );
    expect(taskSrc).toMatch(
      /await ptySessionManager\.closeAll\(chatId\)[\s\S]*?await finishCloudSandboxLifecycle\(\)/,
    );
  });

  test("handled tool failures are visible in Trigger logs and metadata", () => {
    expect(taskSrc).toMatch(/recordAgentLongHandledToolFailureForDashboard/);
    expect(taskSrc).toMatch(/lastHandledToolFailureStatus/);
    expect(taskSrc).toMatch(/handled_tool_failure/);
    expect(taskSrc).toMatch(/buildTriggerTag\("tool_status_"/);
    expect(taskSrc).toMatch(
      /triggerLogger\.warn\("\[agent-long\] handled tool failure"/,
    );
    expect(taskSrc).toMatch(/const onToolFailure\s*=/);
    expect(taskSrc).toMatch(
      /void\s+recordAgentLongHandledToolFailureForDashboard/,
    );
    expect(taskSrc).not.toMatch(
      /await\s+recordAgentLongHandledToolFailureForDashboard/,
    );
    expect(taskSrc).toMatch(/handled tool failure dashboard update failed/);
    expect(taskSrc).toMatch(
      /onToolFailure,\s*requestToolApproval,\s*agentPermissionMode === "auto_review" &&\s*autoReviewAssignment\?\.phase !== undefined,\s*runTimingTracker\.measureActiveTime,\s*projectContext\.workingDirectory,\s*ctx\.run\.id,\s*auxiliaryVision,\s*{\s*cloudSandboxProvider,/,
    );
    expect(taskSrc).toMatch(
      /additionalTools:[\s\S]*delegate_task:[\s\S]*continue_agent:[\s\S]*send_message_to_agent:[\s\S]*wait_for_agents:/,
    );
    expect(taskSrc).not.toContain("vulnerability_report");
  });

  test("direct runs use fixed subscription machines and priority offsets", () => {
    expect(routeSrc).toMatch(
      /AGENT_TRIGGER_MACHINE_BY_SUBSCRIPTION:\s*Record<[\s\S]*SubscriptionTier,[\s\S]*AgentTriggerMachinePreset/,
    );
    expect(routeSrc).toMatch(/free:\s*"small-1x"/);
    expect(routeSrc).toMatch(/pro:\s*"small-2x"/);
    expect(routeSrc).toMatch(/"pro-plus":\s*"small-2x"/);
    expect(routeSrc).toMatch(/ultra:\s*"small-2x"/);
    expect(routeSrc).toMatch(/team:\s*"small-2x"/);
    expect(routeSrc).toMatch(
      /const triggerMachine = getAgentTriggerMachine\(subscription\)/,
    );
    expect(routeSrc).not.toMatch(
      /machineRouting|agent_machine_routing_exposed/,
    );
    expect(routeSrc).toMatch(
      /AGENT_TRIGGER_PRIORITY_BY_SUBSCRIPTION:\s*Record<\s*SubscriptionTier,\s*number\s*>/,
    );
    expect(routeSrc).toMatch(/free:\s*0/);
    expect(routeSrc).toMatch(/pro:\s*5/);
    expect(routeSrc).toMatch(/"pro-plus":\s*5/);
    expect(routeSrc).toMatch(/ultra:\s*10/);
    expect(routeSrc).toMatch(/team:\s*5/);
    expect(routeSrc).toMatch(
      /\.\.\.\(triggerPriority\s*>\s*0\s*\?\s*{\s*priority:\s*triggerPriority\s*}\s*:\s*{}\)/,
    );
    expect(routeSrc).toMatch(/triggerPriority/);
    expect(routeSrc).toMatch(/triggerConfig:\s*approvalTriggerConfig/);
    expect(routeSrc).toMatch(/getAgentApprovalDeploymentPin/);
    expect(routeSrc).not.toMatch(/AGENT_APPROVAL_TRIGGER_VERSION/);
    expect(routeSrc).toMatch(/\.\.\.approvalDeploymentPin/);
    expect(routeSrc).toMatch(/machine:\s*triggerMachine/);
    expect(routeSrc).toMatch(
      /const approvalTriggerConfig\s*=\s*{[\s\S]*?machine:\s*triggerMachine/,
    );
    expect(routeSrc).toMatch(
      /shouldRequireAgentApprovalDeploymentPin\(\)[\s\S]*!approvalWorkerVersion\s*&&\s*!approvalExternalDeploymentId[\s\S]*temporarily unavailable/,
    );
  });

  test("persisted chats send a trimmed Trigger payload and retain attachment exceptions", () => {
    expect(routeSrc).toMatch(
      /const messagesForPayload\s*=\s*localDesktopAttachmentsPrepared\s*\?\s*messagesForTrigger\s*:\s*\[\]/s,
    );
    expect(routeSrc).toMatch(/messages:\s*messagesForPayload/);
  });

  test("public token creation and active run persistence are overlapped", () => {
    const parallelIdx = routeSrc.indexOf("await Promise.all([");
    const tokenIdx = routeSrc.indexOf("auth.createPublicToken", parallelIdx);
    const activeRunIdx = routeSrc.indexOf("setActiveTriggerRun", parallelIdx);

    expect(parallelIdx).toBeGreaterThan(-1);
    expect(tokenIdx).toBeGreaterThan(parallelIdx);
    expect(activeRunIdx).toBeGreaterThan(parallelIdx);
  });

  test("an unassociated started run is closed and canceled before failing", () => {
    expect(routeSrc).toMatch(/typeof association === "string"/);
    expect(routeSrc).toMatch(/agent_run_association:\s*association/);
    expect(routeSrc).toMatch(
      /closeAgentApprovalSession\([\s\S]*"agent-run-association-failed"/,
    );
    expect(routeSrc).toMatch(/cancelAgentTriggerRun\(runId\)/);
  });

  test("start route returns chat id with the public run handle", () => {
    expect(routeSrc).toMatch(
      /NextResponse\.json\(\{[\s\S]*runId,[\s\S]*publicAccessToken,[\s\S]*chatId,[\s\S]*approvalSessionPublicAccessToken/,
    );
  });

  test("emits hidden fast-start heartbeats before setup and model streaming can go quiet", () => {
    expect(taskSrc).toMatch(/createAgentLongHeartbeatPart/);
    expect(taskSrc).toMatch(/phase:\s*"setup"\s*\|\s*"model_stream"/);
    expect(taskSrc).toMatch(/transient:\s*true/);

    const executeIdx = taskSrc.indexOf("execute: async ({ writer })");
    const fastStartIdx = taskSrc.indexOf(
      'writeAgentLongFastStart(writer, "setup")',
      executeIdx,
    );
    const costCheckIdx = taskSrc.indexOf(
      "await assertUserCanMakeCostIncurringRequest(userId)",
      executeIdx,
    );

    expect(executeIdx).toBeGreaterThan(-1);
    expect(fastStartIdx).toBeGreaterThan(executeIdx);
    expect(costCheckIdx).toBeGreaterThan(fastStartIdx);

    const heartbeatWrapperIdx = taskSrc.indexOf(
      "const withAgentLongStreamHeartbeat",
    );
    const immediateModelHeartbeatIdx = taskSrc.indexOf(
      'safeEnqueue(createAgentLongHeartbeatPart("model_stream"))',
      heartbeatWrapperIdx,
    );
    const readerLoopIdx = taskSrc.indexOf(
      "void (async () =>",
      heartbeatWrapperIdx,
    );

    expect(heartbeatWrapperIdx).toBeGreaterThan(-1);
    expect(immediateModelHeartbeatIdx).toBeGreaterThan(heartbeatWrapperIdx);
    expect(readerLoopIdx).toBeGreaterThan(immediateModelHeartbeatIdx);
  });

  test("sanitizes every model stream chunk before the final Trigger realtime pipe", () => {
    const wrapperIdx = taskSrc.indexOf("const withAgentLongStreamHeartbeat");
    const sanitizerIdx = taskSrc.indexOf(
      "sanitizeAgentLongRealtimeChunk(",
      wrapperIdx,
    );
    const mergeIdx = taskSrc.indexOf(
      "mergePrimaryStream(\n              withAgentLongStreamHeartbeat(",
      sanitizerIdx,
    );
    const finalPipeIdx = taskSrc.indexOf(
      "agentUiStream.pipe(optimizeUiStreamForWire(uiStream))",
      mergeIdx,
    );

    expect(wrapperIdx).toBeGreaterThan(-1);
    expect(sanitizerIdx).toBeGreaterThan(wrapperIdx);
    expect(mergeIdx).toBeGreaterThan(sanitizerIdx);
    expect(finalPipeIdx).toBeGreaterThan(mergeIdx);
  });

  test("both Agent backends route provider finishes through the shared auto-continue helper", () => {
    for (const source of [chatHandlerSrc, taskSrc]) {
      expect(source).toMatch(/getAgentAutoContinueStopSource\(\{/);
      expect(source).toMatch(/finishReason:\s*state\.streamFinishReason/);
      expect(source).toMatch(
        /if \(\s*(?:!activeGoal\s*&&\s*)?autoContinueStopSource[\s\S]{0,100}!isAutomaticContinuation\s*\) \{\s*writeAutoContinue/,
      );
      expect(source).toMatch(/writeAutoContinue\(writer\)/);
      expect(source).toMatch(/agent_auto_continue_suppressed/);
    }
  });

  test("both Agent backends require an explicit continuation after elapsed timeout", () => {
    for (const source of [chatHandlerSrc, taskSrc]) {
      const autoContinueIdx = source.lastIndexOf(
        "const autoContinueStopSource =",
      );
      const autoContinueEndIdx = source.indexOf("});", autoContinueIdx);

      expect(autoContinueIdx).toBeGreaterThan(-1);
      expect(autoContinueEndIdx).toBeGreaterThan(autoContinueIdx);
      expect(source.slice(autoContinueIdx, autoContinueEndIdx)).not.toContain(
        "stoppedDueToElapsedTimeout",
      );
    }
  });

  test("incomplete Agent turns persist and bill observed work before offering continuation", () => {
    for (const source of [chatHandlerSrc, taskSrc]) {
      const autoContinueIdx = source.lastIndexOf(
        "const autoContinueStopSource =",
      );
      const persistenceIdx = source.lastIndexOf(
        "sendFileMetadataToStream(accumulatedFiles)",
        autoContinueIdx,
      );
      const deductionIdx =
        awaitedUsageDeductions(source)
          .filter((call) => call.position < autoContinueIdx)
          .at(-1)?.position ?? -1;

      expect(autoContinueIdx).toBeGreaterThan(-1);
      expect(persistenceIdx).toBeGreaterThan(-1);
      expect(deductionIdx).toBeGreaterThan(-1);
      expect(persistenceIdx).toBeLessThan(autoContinueIdx);
      expect(deductionIdx).toBeLessThan(autoContinueIdx);
      expect(source.slice(deductionIdx, autoContinueIdx)).not.toContain(
        "usageRefundTracker.refund",
      );
    }
  });

  test("the direct chat boundary strictly normalizes automatic continuation flags", () => {
    expect(chatHandlerSrc).toMatch(/isAutoContinue:\s*rawIsAutoContinue/);
    expect(chatHandlerSrc).toMatch(
      /isAutomaticContinuation:\s*rawIsAutomaticContinuation/,
    );
    // Continuation is Agent-only; the Ask behavior is covered end to end in
    // chat-handler-free-agent-activation.test.ts.
    expect(chatHandlerSrc).toMatch(
      /const isAutoContinue =\s*isAgentMode\(mode\) && rawIsAutoContinue === true/,
    );
    expect(chatHandlerSrc).toMatch(
      /isAutoContinue && rawIsAutomaticContinuation === true/,
    );
  });

  test("handled user rate limits are returned after the UI error chunk is flushed", () => {
    const waitIdx = taskSrc.indexOf("await waitForAgentUiStream(streamPipe)");
    const streamErrorIdx = taskSrc.indexOf("if (terminalStreamError)", waitIdx);
    const handledRateLimitIdx = taskSrc.indexOf(
      "isHandledUserRateLimitError(terminalStreamError)",
      streamErrorIdx,
    );
    const returnIdx = taskSrc.indexOf(
      "return { chatId, assistantMessageId }",
      handledRateLimitIdx,
    );
    expect(waitIdx).toBeGreaterThan(-1);
    expect(streamErrorIdx).toBeGreaterThan(waitIdx);
    expect(handledRateLimitIdx).toBeGreaterThan(streamErrorIdx);
    expect(returnIdx).toBeGreaterThan(handledRateLimitIdx);
  });

  test("handled setup rate limits do not fail the Trigger run", () => {
    expect(taskSrc).toMatch(
      /const recordAgentLongCaughtErrorForDashboard[\s\S]*isHandledUserRateLimitError\(error\)[\s\S]*recordAgentLongHandledRateLimitForDashboard/,
    );

    const handledRateLimitIdx = taskSrc.indexOf(
      "const caughtHandledUserRateLimit = isHandledUserRateLimitError(error)",
    );
    const recordedFailureIdx = taskSrc.indexOf(
      "recordAgentLongCaughtErrorForDashboard",
      handledRateLimitIdx,
    );
    const syntheticFlushIdx = taskSrc.indexOf(
      "await waitForAgentUiStream(agentUiStream.pipe(errorStream))",
      recordedFailureIdx,
    );
    const handledReturnGuardIdx = taskSrc.indexOf(
      "recordedFailure.userCorrectable === true",
      syntheticFlushIdx,
    );

    expect(handledRateLimitIdx).toBeGreaterThan(-1);
    expect(recordedFailureIdx).toBeGreaterThan(handledRateLimitIdx);
    expect(syntheticFlushIdx).toBeGreaterThan(recordedFailureIdx);
    expect(handledReturnGuardIdx).toBeGreaterThan(syntheticFlushIdx);
  });

  test("ChatSDK stream errors preserve their user-correctable classification before provider wrapping", () => {
    const streamErrorIdx = taskSrc.indexOf("if (terminalStreamError)");
    const handledRateLimitIdx = taskSrc.indexOf(
      "isHandledUserRateLimitError(terminalStreamError)",
      streamErrorIdx,
    );
    const chatSdkErrorIdx = taskSrc.indexOf(
      "terminalStreamError instanceof ChatSDKError",
      handledRateLimitIdx,
    );
    const directThrowIdx = taskSrc.indexOf(
      "throw terminalStreamError;",
      chatSdkErrorIdx,
    );
    const throwIdx = taskSrc.indexOf(
      "throw wrapProviderTerminalError(terminalStreamError",
      handledRateLimitIdx,
    );
    expect(streamErrorIdx).toBeGreaterThan(-1);
    expect(handledRateLimitIdx).toBeGreaterThan(streamErrorIdx);
    expect(chatSdkErrorIdx).toBeGreaterThan(handledRateLimitIdx);
    expect(directThrowIdx).toBeGreaterThan(chatSdkErrorIdx);
    expect(throwIdx).toBeGreaterThan(directThrowIdx);
  });

  test("provider failure envelopes never enrich an error from completed-call state", () => {
    const envelopeCalls = [
      ...taskSrc.matchAll(/wrapProviderTerminalError\([\s\S]*?\}\s*\)/g),
    ];
    expect(envelopeCalls).toHaveLength(4);
    for (const [call] of envelopeCalls) {
      expect(call).toMatch(
        /openRouterMetadata:\s*(?:state\.|terminalAgentState\?\.)providerErrorMetadata/,
      );
    }
    const recoveryDecision = taskSrc.slice(
      taskSrc.indexOf('triggerLogger.info("Provider recovery decision"'),
      taskSrc.indexOf(
        "const retryMessageId = generateId()",
        taskSrc.indexOf('triggerLogger.info("Provider recovery decision"'),
      ),
    );
    expect(recoveryDecision).toMatch(
      /served_model:\s*state\.providerErrorMetadata\s*\?\.openrouter_selected_model,/,
    );
    expect(recoveryDecision).not.toContain("state.responseModel");
    expect(taskSrc).toMatch(
      /upstreamProvider: terminalError\s*\? state\.providerErrorMetadata\?\.provider_name\s*: state\.openRouterMetadata\.provider_name,/,
    );
  });

  test("provider finishReason error fails the task after the UI stream drains", () => {
    const waitIdx = taskSrc.indexOf("await waitForAgentUiStream(streamPipe)");
    const terminalErrorIdx = taskSrc.indexOf(
      "getTerminalProviderStreamError(",
      waitIdx,
    );
    const throwIdx = taskSrc.indexOf(
      "throw wrapProviderTerminalError(terminalStreamError",
      terminalErrorIdx,
    );

    expect(waitIdx).toBeGreaterThan(-1);
    expect(terminalErrorIdx).toBeGreaterThan(waitIdx);
    expect(throwIdx).toBeGreaterThan(terminalErrorIdx);
  });

  test("content-filter finishes retry once on a different model and remain terminal on fallback", () => {
    expect(agentStreamRunnerSrc).toMatch(
      /const telemetryModel =\s*ctx\.abliteratedTelemetry\?\.wrap\(\s*historyModel,\s*stepIndex,\s*activeStepRouting,?\s*\) \?\? historyModel;\s*return ctx\.providerStreamTimeout\s*\?\s*withProviderStreamTimeout\(telemetryModel, ctx\.providerStreamTimeout\)\s*:\s*telemetryModel;[\s\S]*?const recoveryModel = wrapAttempt\(languageModel\);\s*const sizeRecoveryModel =\s*ctx\.mode === "agent"\s*\? withProviderRequestSizeRecovery\(recoveryModel, \{[\s\S]*?\}\)\s*: recoveryModel;\s*const guardedModel = guardLanguageModelProviderResponse\(sizeRecoveryModel/,
    );
    expect(agentStreamRunnerSrc).toMatch(
      /isProviderContentBlockedFinishReasonError\(error\)/,
    );
    expect(agentStreamRunnerSrc).toMatch(
      /refundProviderContentBlockedIfSettled\(\{[\s\S]*finishReason,[\s\S]*settled: true/,
    );
    expect(agentStreamRunnerSrc).toMatch(
      /const requestedModelSlug =[\s\S]{0,400}ctx\.trackedProvider\.languageModel\(effectiveModelName\)\.modelId;[\s\S]{0,300}requestedModelSlug,/,
    );

    for (const source of [taskSrc, chatHandlerSrc]) {
      expect(source).toMatch(/const providerContentBlocked\s*=/);
      expect(source).toMatch(/providerContentBlocked,/);
      expect(source).toMatch(/providerContentBlocked \|\|/);
      expect(source).toMatch(/\? "content_filter"/);
      expect(source).toMatch(/!isRetryWithFallback/);
      expect(source).toMatch(
        /const blockedProviderModel = providerContentBlocked[\s\S]{0,100}state\.responseModel/,
      );
      expect(source).toMatch(
        /getContentFilterRetryModel\([\s\S]{0,150}blockedProviderModel/,
      );
      expect(source).toMatch(
        /createStream\([\s\S]{0,150}\[blockedProviderModel\]/,
      );
    }
    expect([
      ...chatHandlerSrc.matchAll(
        /state\.providerError \?\?[\s\S]{0,100}createProviderContentBlockedFinishReasonError\(\)/g,
      ),
    ]).toHaveLength(2);

    const terminalHelperIdx = providerTerminalErrorSrc.indexOf(
      "const getTerminalProviderStreamError",
    );
    const contentFilterIdx = providerTerminalErrorSrc.indexOf(
      "isProviderContentFilterFinishReason(finishReason)",
      terminalHelperIdx,
    );
    const terminalCheckIdx = taskSrc.indexOf("getTerminalProviderStreamError(");
    expect(terminalHelperIdx).toBeGreaterThan(-1);
    expect(contentFilterIdx).toBeGreaterThan(terminalHelperIdx);
    expect(terminalCheckIdx).toBeGreaterThan(-1);
  });

  test("mid-stream disconnect continuation is bounded and preserves a replay-safe transcript", () => {
    expect(taskSrc).toMatch(
      /prepareProviderDisconnectContinuation\(\s*normalizedFinishedMessages/,
    );
    expect(taskSrc).toMatch(
      /\(hasTerminalProviderStreamError \|\|\s*terminalEmptyResponse\)/,
    );
    expect(taskSrc).toMatch(
      /const uncertainToolOutcome\s*=\s*hasUncertainProviderToolOutcome\(\s*lastAssistantMessageParts/,
    );
    expect(taskSrc).toMatch(
      /const providerDisconnectContinuation\s*=\s*grokContextContinuation\s*\?\?\s*requestRejectionContinuation\s*\?\?\s*\(!uncertainToolOutcome &&/,
    );
    // A refused request is judged against the refused step's model; after a
    // Cyber handoff the run's initial model is a different route.
    expect(taskSrc).toMatch(
      /prepareProviderRequestRejectionContinuation\(\{\s*error: state\.providerError,\s*failedModel: activeModelName,\s*retryModel: fallbackModel,/,
    );
    expect(taskSrc).toMatch(
      /hasCandidate:[\s\S]{0,550}Boolean\(grokContextPlan\)\) &&\s*!isTrustedBrowserHandoffReadFailure\(\s*streamError,\s*state\.providerError,\s*\) &&\s*!confirmedFailureLoop &&\s*!uncertainToolOutcome &&/,
    );
    expect(taskSrc).toMatch(
      /const retryAssistantParts\s*=\s*normalizedRetryMessages\.findLast\(/,
    );
    // Only a retriable disconnect, a failed Bedrock leg, or a failed first
    // paid provider-skip leg continues.
    expect(taskSrc).toMatch(
      /const nextContinuation\s*=\s*!isTrustedBrowserHandoffReadFailure\(\s*streamError,\s*state\.providerError,\s*\) &&\s*\(\(isTerminalProviderStreamError\(state\) &&[\s\S]{0,200}\|\|\s*bedrockRecoveryFailed \|\|\s*paidProviderSkipFailed\) &&\s*!hasUncertainProviderToolOutcome\(\s*retryAssistantParts/,
    );
    expect(taskSrc).toMatch(
      /const paidProviderSkipFailed\s*=\s*paidProviderSkip &&\s*recoveryLeg === 1 &&\s*isTerminalProviderStreamError\(state\);/,
    );
    expect(taskSrc).toMatch(
      /isRetriableProviderStreamDisconnectError\(\s*state\.providerError/,
    );
    // Only the refused Bedrock leg is unbilled before DeepSeek continues;
    // earlier legs and disconnects keep the usage they incurred.
    expect(taskSrc).toMatch(
      /usageTracker\.beginModelLeg\(\);\s*if \(userStopSignal\.signal\.aborted\) \{\s*isAborted = true;\s*break primaryProviderRecovery;\s*\}\s*const retryResult = await createStream\(/,
    );
    expect(taskSrc).toMatch(
      /if \(retryContentBlocked\) \{\s*usageTracker\.discardModelLeg\(\);\s*\}\s*streamError = undefined;\s*resetAgentStreamStateForRetry\(state\);/,
    );
    expect(taskSrc).toMatch(
      /decideProviderRecovery\(\{[\s\S]{0,400}alreadyRetried: isRetryWithFallback/,
    );
    expect(taskSrc).toMatch(
      /state\.finalMessages\s*=\s*grokContextPlan\?\.messages\s*\?\?\s*withProviderDisconnectContinuationPrompt\(\s*providerDisconnectContinuation\.messages/,
    );
    expect(taskSrc).toContain("PROVIDER_DISCONNECT_CONTINUATION_PROMPT");
    expect(taskSrc).toMatch(
      /getNextProviderDisconnectRetryModel\(\{[\s\S]{0,250}failedModel: retryModel,[\s\S]{0,250}completedRetryCount:[\s\S]{0,100}providerRecoveryAttempts/,
    );
    expect(taskSrc).toMatch(
      /const finalRetryResult =\s*await createStream\(finalRetryModel\)/,
    );
    expect(
      taskSrc.match(/getNextProviderDisconnectRetryModel\(\{/g),
    ).toHaveLength(1);
    const finalRetryCacheBaselineIdx = taskSrc.indexOf(
      "preFallbackCacheRead =",
      taskSrc.indexOf("const finalRetryStartTime = Date.now()"),
    );
    const finalRetryStreamIdx = taskSrc.indexOf(
      "await createStream(finalRetryModel)",
      finalRetryCacheBaselineIdx,
    );
    expect(finalRetryCacheBaselineIdx).toBeGreaterThan(-1);
    expect(finalRetryStreamIdx).toBeGreaterThan(finalRetryCacheBaselineIdx);
  });

  test("Ask also blocks automatic recovery after an uncertain tool result", () => {
    expect(chatHandlerSrc).toMatch(
      /const uncertainToolOutcome\s*=\s*hasUncertainProviderToolOutcome\(\s*lastAssistantMessageParts/,
    );
    expect(chatHandlerSrc).toMatch(
      /primaryProviderRecovery: if \(\s*!isTrustedBrowserHandoffReadFailure\(\s*state\.providerError,\s*\) &&\s*!uncertainToolOutcome &&\s*\(!loopTriggeredRetry \|\| loopContinuation !== undefined\) &&\s*\(shouldRecoverAbliterationStreamError/,
    );
  });

  test("persists replay-safe output before fallback stream creation can fail", () => {
    const recoveryIdx = taskSrc.indexOf(
      "if (providerDisconnectContinuation) {",
      taskSrc.indexOf("state.finalMessages ="),
    );
    const persistenceIdx = taskSrc.indexOf("await saveMessage({", recoveryIdx);
    const fallbackCreationIdx = taskSrc.indexOf(
      "const retryResult = await createStream(",
      persistenceIdx,
    );

    expect(recoveryIdx).toBeGreaterThan(-1);
    expect(persistenceIdx).toBeGreaterThan(recoveryIdx);
    expect(fallbackCreationIdx).toBeGreaterThan(persistenceIdx);
  });

  test("looks up generation attribution only after failure cleanup and outside interactive chat", () => {
    const onErrorIdx = agentStreamRunnerSrc.indexOf("onError: async");
    const refundIdx = agentStreamRunnerSrc.indexOf(
      "ctx.usageRefundTracker.refund()",
      onErrorIdx,
    );
    const closeIdx = agentStreamRunnerSrc.indexOf(
      ".closeAll(ctx.chatId)",
      refundIdx,
    );
    const lookupGuardIdx = agentStreamRunnerSrc.indexOf(
      'ctx.endpoint !== "/api/chat"',
      closeIdx,
    );
    const lookupIdx = agentStreamRunnerSrc.indexOf(
      "await fetchOpenRouterGenerationMetadata(",
      lookupGuardIdx,
    );

    expect(onErrorIdx).toBeGreaterThan(-1);
    expect(refundIdx).toBeGreaterThan(onErrorIdx);
    expect(closeIdx).toBeGreaterThan(refundIdx);
    expect(lookupGuardIdx).toBeGreaterThan(closeIdx);
    expect(lookupIdx).toBeGreaterThan(lookupGuardIdx);
  });

  test("goal continuation claims ownership before persisting a fresh hidden model turn", () => {
    const claim = taskSrc.indexOf("goalApi.agentGoals.claimRun");
    const eligibility = taskSrc.indexOf(
      "await assertGoalExecutionAllowed(payload)",
      claim,
    );
    const protocol = taskSrc.indexOf(
      "approvalProtocolVersion !== AGENT_TOOL_APPROVAL_PROTOCOL_VERSION",
      eligibility,
    );
    const regional = taskSrc.indexOf(
      "await enforceRegionalSubscriptionFirst({",
      protocol,
    );
    const continuation = taskSrc.indexOf(
      "if (activeGoal && isAutomaticContinuation)",
      regional,
    );
    const hiddenMessage = taskSrc.indexOf(
      "id: `goal-continue:${ctx.run.id}`",
      continuation,
    );
    const history = taskSrc.indexOf("getMessagesByChatId({", hiddenMessage);
    expect(claim).toBeGreaterThan(-1);
    expect(eligibility).toBeGreaterThan(claim);
    expect(protocol).toBeGreaterThan(eligibility);
    expect(regional).toBeGreaterThan(protocol);
    expect(continuation).toBeGreaterThan(regional);
    expect(hiddenMessage).toBeGreaterThan(continuation);
    expect(history).toBeGreaterThan(hiddenMessage);
    expect(taskSrc.slice(hiddenMessage, history)).toMatch(/role: "user"/);
    expect(taskSrc.slice(hiddenMessage, history)).toMatch(/isHidden: true/);
  });

  test("persistent goals suppress the separate client auto-continue loop", () => {
    expect(taskSrc).toMatch(
      /if \(\s*!activeGoal\s*&&\s*autoContinueStopSource[\s\S]{0,100}!isAutomaticContinuation\s*\) \{\s*writeAutoContinue/,
    );
  });

  test("persistent goals keep the system prompt immutable and pass saved goal state once at the latest user turn", () => {
    expect(taskSrc).toContain("const currentSystemPrompt = baseSystemPrompt;");
    const goalDeliveryIdx = taskSrc.indexOf(
      "const currentSystemPrompt = baseSystemPrompt;",
    );
    const slice = taskSrc.slice(goalDeliveryIdx, goalDeliveryIdx + 1800);
    expect(slice).toContain("appendSystemReminderToLastUserMessage(");
    expect(slice).toContain("goalExecutionInstructions(activeGoal)");
    expect(slice).toContain(
      "verificationCommand: activeGoal.verificationCommand",
    );
    expect(slice).toContain("verifiedCriteria: activeGoal.evidence");
  });

  test("direct context-limit finish reasons trigger auto-continue in both agent paths", () => {
    for (const source of [taskSrc, chatHandlerSrc]) {
      expect(source).toMatch(/getAgentAutoContinueStopSource\(\{/);
      expect(source).toMatch(/autoContinueStopSource/);
      expect(source).toMatch(
        /if \(\s*(?:!activeGoal\s*&&\s*)?autoContinueStopSource[\s\S]{0,100}!isAutomaticContinuation\s*\) \{\s*writeAutoContinue/,
      );
      expect(source).toMatch(/agent_auto_continue_signaled/);
    }
  });

  test("provider stream errors with reasoning-only output can retry on fallback", () => {
    const helperImportIdx = taskSrc.indexOf("shouldRetryAgentLongWithFallback");
    const partsIdx = taskSrc.indexOf(
      "const lastAssistantMessageParts",
      helperImportIdx,
    );
    const retryDecisionIdx = taskSrc.indexOf(
      "shouldRetryAgentLongWithFallback(",
      partsIdx,
    );
    const terminalProviderErrorIdx = taskSrc.indexOf(
      "hasTerminalProviderStreamError:",
      retryDecisionIdx,
    );
    const retryModelIdx = taskSrc.indexOf(
      "const retryModel = grokContextContinuation",
      terminalProviderErrorIdx,
    );
    const fallbackIdx = taskSrc.indexOf(
      "const retryResult = await createStream(",
      terminalProviderErrorIdx,
    );

    expect(helperImportIdx).toBeGreaterThan(-1);
    expect(partsIdx).toBeGreaterThan(helperImportIdx);
    expect(retryDecisionIdx).toBeGreaterThan(partsIdx);
    expect(terminalProviderErrorIdx).toBeGreaterThan(retryDecisionIdx);
    expect(retryModelIdx).toBeGreaterThan(terminalProviderErrorIdx);
    expect(fallbackIdx).toBeGreaterThan(retryModelIdx);
  });

  test("/api/chat provider stream errors with reasoning-only output can retry on fallback", () => {
    const helperImportIdx = chatHandlerSrc.indexOf(
      "shouldRetryProviderStreamWithFallback",
    );
    const partsIdx = chatHandlerSrc.indexOf(
      "const lastAssistantMessageParts",
      helperImportIdx,
    );
    const retryDecisionIdx = chatHandlerSrc.indexOf(
      "shouldRetryProviderStreamWithFallback(",
      partsIdx,
    );
    const terminalProviderErrorIdx = chatHandlerSrc.indexOf(
      "hasTerminalProviderStreamError:",
      retryDecisionIdx,
    );
    const retryModelIdx = chatHandlerSrc.indexOf(
      "const retryModel = shouldRecoverAbliterationStreamError",
      terminalProviderErrorIdx,
    );
    const fallbackIdx = chatHandlerSrc.indexOf(
      "const retryResult = await createStream(",
      terminalProviderErrorIdx,
    );

    expect(helperImportIdx).toBeGreaterThan(-1);
    expect(partsIdx).toBeGreaterThan(helperImportIdx);
    expect(retryDecisionIdx).toBeGreaterThan(partsIdx);
    expect(terminalProviderErrorIdx).toBeGreaterThan(retryDecisionIdx);
    expect(retryModelIdx).toBeGreaterThan(terminalProviderErrorIdx);
    expect(fallbackIdx).toBeGreaterThan(retryModelIdx);
  });

  test("explicit DeepSeek Pro retries only terminal reasoning-only provider failures", () => {
    for (const source of [taskSrc, chatHandlerSrc]) {
      expect(source).toMatch(
        /shouldRetryProviderStreamAfterReasoningOnlyOutput\(\s*lastAssistantMessageParts,/,
      );
      expect(source).toMatch(
        /shouldRetryReasoningOnlyProviderError\s*&&\s*isExplicitDeepSeekProSelectionForRetry\(\{/,
      );
      expect(source).toMatch(
        /shouldRetryInterruptedToolInput\s*\|\|\s*shouldRetryExplicitDeepSeekProReasoning/,
      );
    }

    expect(taskSrc).toMatch(/state\?\.providerError != null\s*\|\|/);
    expect(chatHandlerSrc).toMatch(/state\.providerError != null/);
  });

  test("/api/chat attributes fallback usage to the persisted retry message", () => {
    const source = ts.createSourceFile(
      "handler.ts",
      chatHandlerSrc,
      ts.ScriptTarget.Latest,
      true,
    );
    let usageMessageParameter: ts.ParameterDeclaration | undefined;
    const findUsageHelper = (node: ts.Node) => {
      if (
        ts.isVariableDeclaration(node) &&
        node.name.getText(source) === "deductAccumulatedUsage" &&
        node.initializer &&
        ts.isArrowFunction(node.initializer)
      )
        usageMessageParameter = node.initializer.parameters[0];
      ts.forEachChild(node, findUsageHelper);
    };
    findUsageHelper(source);
    expect(usageMessageParameter?.name.getText(source)).toBe(
      "assistantMessageIdForUsage",
    );
    expect(usageMessageParameter?.initializer?.getText(source)).toBe(
      "assistantMessageId",
    );
    expect(
      chatHandlerSrc.match(/assistantMessageId: assistantMessageIdForUsage/g),
    ).toHaveLength(1);
    expect(
      chatUsageSettlementSrc.match(
        /usageTracker\.log\(\{[\s\S]*?\bassistantMessageId,/g,
      ),
    ).toHaveLength(2);

    const retryMessageIdIdx = chatHandlerSrc.indexOf(
      "const retryMessageId = generateId()",
    );
    const retryUsageIdx =
      awaitedUsageDeductions(chatHandlerSrc).find(
        (call) =>
          call.position > retryMessageIdIdx &&
          call.arguments[0] === "retryMessageId",
      )?.position ?? -1;

    expect(retryMessageIdIdx).toBeGreaterThan(-1);
    expect(retryUsageIdx).toBeGreaterThan(retryMessageIdIdx);
  });

  test("retry streams reset served-model telemetry and distinguish same-model recovery", () => {
    expect(agentStreamRunnerSrc).toContain(
      "resetServedModelTelemetryForRetry(state);",
    );
    for (const [source, resetCall, expectedResetCount] of [
      [taskSrc, "resetAgentStreamStateForRetry(state)", 3],
      [chatHandlerSrc, "resetAgentStreamStateForRetry(state)", 2],
    ] as const) {
      expect(source.split(resetCall)).toHaveLength(expectedResetCount + 1);

      const catchModelSwitchIdx = source.indexOf(
        "retryUsedFallbackModel = retryUsesDifferentModel(",
      );
      const catchResetIdx = source.indexOf(resetCall, catchModelSwitchIdx);
      const catchRetryStreamIdx = source.indexOf(
        "createStream(apiRetryModel)",
        catchResetIdx,
      );

      expect(catchModelSwitchIdx).toBeGreaterThan(-1);
      expect(catchResetIdx).toBeGreaterThan(catchModelSwitchIdx);
      expect(catchRetryStreamIdx).toBeGreaterThan(catchResetIdx);

      const retryModelIdx = source.indexOf(
        "const retryModel = shouldRecoverAbliterationStreamError",
      );
      const modelSwitchIdx = source.indexOf(
        "retryUsedFallbackModel =",
        retryModelIdx,
      );
      const resetIdx = source.indexOf(resetCall, modelSwitchIdx);
      const retryStreamIdx = source.indexOf("createStream(", resetIdx);

      expect(modelSwitchIdx).toBeGreaterThan(retryModelIdx);
      expect(resetIdx).toBeGreaterThan(modelSwitchIdx);
      expect(retryStreamIdx).toBeGreaterThan(resetIdx);
    }
  });

  test("assistant-loop abort telemetry uses the multimodal fallback chain", () => {
    const abortStateIdx = agentStreamRunnerSrc.indexOf(
      "const recordAssistantContentLoopAbortState",
    );
    const fallbackTelemetryIdx = agentStreamRunnerSrc.indexOf(
      "state.fallbackServed = resolveFallbackServedTelemetry",
      abortStateIdx,
    );
    const multimodalFallbackIdx = agentStreamRunnerSrc.indexOf(
      "hasMultimodalToolResults: streamHasImageViewResults",
      fallbackTelemetryIdx,
    );

    expect(abortStateIdx).toBeGreaterThan(-1);
    expect(fallbackTelemetryIdx).toBeGreaterThan(abortStateIdx);
    expect(multimodalFallbackIdx).toBeGreaterThan(fallbackTelemetryIdx);
  });

  test("agent stream applies per-step OpenRouter metadata cost before budget checks", () => {
    const onStepFinishIdx = agentStreamRunnerSrc.indexOf(
      "onStepFinish: async (",
    );
    const accumulateIdx = agentStreamRunnerSrc.indexOf(
      "stepUsageCostIndex = ctx.usageTracker.accumulateStep",
      onStepFinishIdx,
    );
    const extractIdx = agentStreamRunnerSrc.indexOf(
      "const stepOpenRouterMetadata = extractOpenRouterMetadata",
      accumulateIdx,
    );
    const setCostIdx = agentStreamRunnerSrc.indexOf(
      "ctx.usageTracker.setAuthoritativeModelCostForStep(",
      extractIdx,
    );
    const stepIndexArgIdx = agentStreamRunnerSrc.indexOf(
      "stepUsageCostIndex",
      setCostIdx,
    );
    const upstreamCostArgIdx = agentStreamRunnerSrc.indexOf(
      "stepOpenRouterMetadata.openrouter_upstream_inference_cost",
      stepIndexArgIdx,
    );
    const sandboxCostIdx = agentStreamRunnerSrc.indexOf(
      "await ctx.getSandboxCostDollars?.()",
      upstreamCostArgIdx,
    );
    const triggerRunCostIdx = agentStreamRunnerSrc.indexOf(
      "ctx.getTriggerRunCostDollars?.() ?? 0",
      sandboxCostIdx,
    );
    const budgetCostIdx = agentStreamRunnerSrc.indexOf(
      "ctx.usageTracker.computeCostDollars(activeStepModelName) +",
      triggerRunCostIdx,
    );

    expect(onStepFinishIdx).toBeGreaterThan(-1);
    expect(accumulateIdx).toBeGreaterThan(onStepFinishIdx);
    expect(extractIdx).toBeGreaterThan(accumulateIdx);
    expect(setCostIdx).toBeGreaterThan(extractIdx);
    expect(stepIndexArgIdx).toBeGreaterThan(setCostIdx);
    expect(upstreamCostArgIdx).toBeGreaterThan(stepIndexArgIdx);
    expect(sandboxCostIdx).toBeGreaterThan(upstreamCostArgIdx);
    expect(triggerRunCostIdx).toBeGreaterThan(sandboxCostIdx);
    expect(budgetCostIdx).toBeGreaterThan(triggerRunCostIdx);
  });

  test("agent stream uses finish-step raw usage as OpenRouter metadata cost fallback", () => {
    const finishStepsIdx = agentStreamRunnerSrc.indexOf(
      "const stepOpenRouterMetadatas = Array.isArray(finishMetadata.steps)",
    );
    const mapIdx = agentStreamRunnerSrc.indexOf(
      "? finishMetadata.steps.map((step) => {",
      finishStepsIdx,
    );
    const metadataCostIdx = agentStreamRunnerSrc.indexOf(
      "metadata.openrouter_upstream_inference_cost ??",
      mapIdx,
    );
    const rawFallbackIdx = agentStreamRunnerSrc.indexOf(
      "getOpenRouterUpstreamInferenceCostFromUsageRaw(step.usage?.raw)",
      metadataCostIdx,
    );
    const loopIdx = agentStreamRunnerSrc.indexOf(
      "for (const [index, metadata] of stepOpenRouterMetadatas.entries())",
      rawFallbackIdx,
    );
    const setCostIdx = agentStreamRunnerSrc.indexOf(
      "ctx.usageTracker.setAuthoritativeModelCostForStep(",
      loopIdx,
    );
    const stepIndexArgIdx = agentStreamRunnerSrc.indexOf(
      "stepUsageCostIndexes[index]",
      setCostIdx,
    );
    const upstreamCostArgIdx = agentStreamRunnerSrc.indexOf(
      "metadata.openrouter_upstream_inference_cost",
      stepIndexArgIdx,
    );

    expect(finishStepsIdx).toBeGreaterThan(-1);
    expect(mapIdx).toBeGreaterThan(finishStepsIdx);
    expect(metadataCostIdx).toBeGreaterThan(mapIdx);
    expect(rawFallbackIdx).toBeGreaterThan(metadataCostIdx);
    expect(loopIdx).toBeGreaterThan(rawFallbackIdx);
    expect(setCostIdx).toBeGreaterThan(loopIdx);
    expect(stepIndexArgIdx).toBeGreaterThan(setCostIdx);
    expect(upstreamCostArgIdx).toBeGreaterThan(stepIndexArgIdx);
  });

  test("agent stream reapplies merged final OpenRouter cost metadata to usage and logs", () => {
    const finishMetadataIdx = agentStreamRunnerSrc.indexOf(
      "const finishOpenRouterMetadata = extractOpenRouterMetadata",
    );
    const mergeIdx = agentStreamRunnerSrc.indexOf(
      "const openRouterMetadata = mergeOpenRouterMetadata(",
      finishMetadataIdx,
    );
    const lastStepMetadataIdx = agentStreamRunnerSrc.indexOf(
      "stepOpenRouterMetadatas.at(-1)",
      mergeIdx,
    );
    const setCostIdx = agentStreamRunnerSrc.indexOf(
      "ctx.usageTracker.setAuthoritativeModelCostForStep(",
      lastStepMetadataIdx,
    );
    const lastStepIndexArgIdx = agentStreamRunnerSrc.indexOf(
      "stepUsageCostIndexes.at(-1)",
      setCostIdx,
    );
    const upstreamCostArgIdx = agentStreamRunnerSrc.indexOf(
      "openRouterMetadata.openrouter_upstream_inference_cost",
      lastStepIndexArgIdx,
    );
    const setStreamResponseIdx = agentStreamRunnerSrc.indexOf(
      "ctx.chatLogger?.setStreamResponse(",
      upstreamCostArgIdx,
    );
    const loggedMetadataIdx = agentStreamRunnerSrc.indexOf(
      "openRouterMetadata",
      setStreamResponseIdx,
    );

    expect(finishMetadataIdx).toBeGreaterThan(-1);
    expect(mergeIdx).toBeGreaterThan(finishMetadataIdx);
    expect(lastStepMetadataIdx).toBeGreaterThan(mergeIdx);
    expect(setCostIdx).toBeGreaterThan(lastStepMetadataIdx);
    expect(lastStepIndexArgIdx).toBeGreaterThan(setCostIdx);
    expect(upstreamCostArgIdx).toBeGreaterThan(lastStepIndexArgIdx);
    expect(setStreamResponseIdx).toBeGreaterThan(upstreamCostArgIdx);
    expect(loggedMetadataIdx).toBeGreaterThan(setStreamResponseIdx);
  });

  test("outer catch checks live usage tracker before refunding", () => {
    const liveUsagePredicateIdx = taskSrc.indexOf(
      "const hasObservedUsage = () => !!observedUsageTracker?.hasUsage",
    );
    const cleanupMapIdx = taskSrc.indexOf(
      "runCleanupMap.set(ctx.run.id",
      liveUsagePredicateIdx,
    );
    const refundGuardIdx = taskSrc.indexOf("if (!hasObservedUsage())");
    const onCancelIdx = taskSrc.indexOf("onCancel: async");
    const cancelRefundGuardIdx = taskSrc.indexOf(
      "if (!cleanup.hasObservedUsage())",
      onCancelIdx,
    );
    const cancelRefundIdx = taskSrc.indexOf(
      "cleanup.usageRefundTracker.refund()",
      onCancelIdx,
    );

    expect(liveUsagePredicateIdx).toBeGreaterThan(-1);
    expect(cleanupMapIdx).toBeGreaterThan(liveUsagePredicateIdx);
    expect(refundGuardIdx).toBeGreaterThan(liveUsagePredicateIdx);
    expect(onCancelIdx).toBeGreaterThan(-1);
    expect(cancelRefundGuardIdx).toBeGreaterThan(onCancelIdx);
    expect(cancelRefundIdx).toBeGreaterThan(cancelRefundGuardIdx);
    expect(taskSrc).not.toMatch(/hasObservedUsage\s*=\s*hasObservedUsage/);
  });

  test("parallel title generation and trigger compute do not block zero-usage refunds or rescue release", () => {
    expect(taskSrc).toContain(
      "usageTracker.addTitleGenerationCost(costDollars)",
    );
    expect(chatHandlerSrc).toContain(
      "usageTracker.addTitleGenerationCost(costDollars)",
    );

    const noUsageGuardIdx = taskSrc.indexOf("if (!usageTracker.hasUsage)");
    const triggerCostAddIdx = taskSrc.indexOf(
      "usageTracker.addTriggerRunCost(triggerRunCost)",
    );
    expect(noUsageGuardIdx).toBeGreaterThan(-1);
    expect(triggerCostAddIdx).toBeGreaterThan(noUsageGuardIdx);

    const zeroUsageSlice = taskSrc.slice(noUsageGuardIdx, triggerCostAddIdx);
    expect(zeroUsageSlice).toContain(
      "releasePaidDailyFreeAllowanceReservation()",
    );
    expect(zeroUsageSlice).toContain("usageRefundTracker.refund()");
  });

  test("task catch records structured metadata for dashboard filtering", () => {
    expect(taskSrc).toMatch(/recordAgentLongFailureForDashboard/);
    expect(taskSrc).toMatch(/errorCategory/);
    expect(taskSrc).toMatch(/loginRequired/);
    expect(taskSrc).toMatch(/login_required/);
    expect(taskSrc).toMatch(/`error_\$\{summary\.category\}`/);
    expect(taskSrc).toMatch(/`user_correctable_\$\{summary\.category\}`/);
    expect(taskSrc).toMatch(/TRIGGER_TAG_MAX_LENGTH\s*=\s*64/);
    expect(taskSrc).toMatch(/buildTriggerTag/);
    expect(taskSrc).toMatch(/metadata\.flush\(\)/);
  });

  test("user-correctable agent-long request errors complete without failing Trigger", () => {
    expect(taskSrc).toMatch(/USER_CORRECTABLE_AGENT_LONG_ERROR_CATEGORIES/);
    expect(taskSrc).toMatch(/isUserCorrectableAgentLongErrorCategory/);
    expect(taskSrc).toMatch(/"login_required"/);
    expect(taskSrc).toMatch(/"user_correctable"/);
    expect(taskSrc).toMatch(/userCorrectable/);
    expect(taskSrc).toMatch(/user_correctable_code_/);
    expect(taskSrc).toMatch(/caughtErrorUserCorrectable/);

    const recordedFailureIdx = taskSrc.indexOf(
      "const recordedFailure = await recordAgentLongCaughtErrorForDashboard",
    );
    const syntheticFlushIdx = taskSrc.indexOf(
      "await waitForAgentUiStream(agentUiStream.pipe(errorStream))",
      recordedFailureIdx,
    );
    const handledReturnGuardIdx = taskSrc.indexOf(
      "recordedFailure.userCorrectable === true",
      syntheticFlushIdx,
    );
    const returnIdx = taskSrc.indexOf(
      "return { chatId, assistantMessageId }",
      handledReturnGuardIdx,
    );
    const throwIdx = taskSrc.indexOf("throw error", returnIdx);

    expect(recordedFailureIdx).toBeGreaterThan(-1);
    expect(syntheticFlushIdx).toBeGreaterThan(recordedFailureIdx);
    expect(handledReturnGuardIdx).toBeGreaterThan(syntheticFlushIdx);
    expect(returnIdx).toBeGreaterThan(handledReturnGuardIdx);
    expect(throwIdx).toBeGreaterThan(returnIdx);
  });

  test("invalid provider image URLs are handled as user-correctable input", () => {
    expect(taskSrc).toMatch(/isInvalidImageInputError/);
    expect(taskSrc).toMatch(/"invalid_image_input"/);
    expect(taskSrc).toMatch(
      /USER_CORRECTABLE_AGENT_LONG_ERROR_CATEGORIES[\s\S]*"invalid_image_input"/,
    );
    expect(taskSrc).toMatch(
      /isProviderApiError\(error\)\s*&&\s*!isInvalidImageInputError\(error\)/,
    );
  });

  test("Abliteration API fallback requires the assignment to remain active", () => {
    for (const source of [taskSrc, chatHandlerSrc]) {
      expect(source).toMatch(
        /shouldRetryAbliterationError\(\s*activeAbliteratedExperiment,\s*activeModelName,\s*userStopSignal.signal,?\s*\)/,
      );
      expect(source).not.toMatch(
        /shouldRetryAbliterationError\(\s*abliteratedExperiment,\s*activeModelName,\s*userStopSignal.signal,?\s*\)/,
      );
    }
  });

  test("OCR preprocessing failures recover only for active Abliteration treatment", () => {
    for (const source of [taskSrc, chatHandlerSrc]) {
      expect(source).toMatch(/!\(error instanceof AbliterationVisionError\)/);
      if (source === taskSrc) {
        expect(source).toMatch(
          /unrecoverableVision:\s*!shouldRecoverAbliterationStreamError &&\s*state\.providerError instanceof\s*AbliterationVisionError/,
        );
        expect(source).toMatch(
          /const shouldAttemptProviderRetry\s*=\s*providerRecoveryDecision\.attempt/,
        );
      } else {
        expect(source).toMatch(
          /const shouldAttemptProviderRetry\s*=\s*\(shouldRecoverAbliterationStreamError \|\|\s*!\(\s*state\.providerError instanceof\s*AbliterationVisionError\s*\)\)\s*&&/,
        );
      }
    }
  });

  test("both recovery paths recheck cancellation after awaiting vision recovery", () => {
    for (const source of [taskSrc, chatHandlerSrc]) {
      const recoveryCalls = Array.from(
        source.matchAll(/await describeImageAttachmentsWithAuxiliaryVision\(/g),
      );
      expect(recoveryCalls).toHaveLength(2);
      for (const call of recoveryCalls) {
        const nextStreamIdx = source.indexOf("await createStream(", call.index);
        expect(nextStreamIdx).toBeGreaterThan(call.index!);
        const recoveryBlock = source.slice(call.index, nextStreamIdx);
        if (
          source.startsWith("await createStream(apiRetryModel)", nextStreamIdx)
        ) {
          expect(recoveryBlock).toMatch(
            /userStopSignal\.signal\.throwIfAborted\(\);\s*result = $/,
          );
        } else {
          const surveyIdx = recoveryBlock.lastIndexOf(
            "await taskOutcomeSurvey?.linkMessage(",
          );
          expect(surveyIdx).toBeGreaterThan(-1);
          const afterSurvey = recoveryBlock.slice(surveyIdx);
          expect(afterSurvey).toMatch(
            /if \(\s*shouldAttemptProviderRetry &&\s*!visionSummaryRecoveryFailure &&\s*!userStopSignal\.signal\.aborted\s*\) \{/,
          );
          // Both callers can persist completed work inside the recovery block.
          expect(afterSurvey).toMatch(
            /if \(userStopSignal\.signal\.aborted\) \{\s*isAborted = true;\s*break primaryProviderRecovery;\s*\}\s*const retryResult = $/,
          );
        }
      }
    }
  });

  test("the final Trigger recovery finalizes cancellation after linking its message", () => {
    expect(taskSrc).toMatch(
      /await taskOutcomeSurvey\?\.linkMessage\(\s*finalRetryMessageId,?\s*\);\s*if \(userStopSignal\.signal\.aborted\) \{\s*await finalizeRetryStream\(\{\s*retryMessages,\s*retryAborted: true,\s*retryMessageId,\s*retryStartTime: fallbackStartTime,?\s*\}\);\s*return;\s*\}\s*const finalRetryResult =\s*await createStream\(finalRetryModel\)/,
    );
  });

  test("Abliteration routing switches to OpenRouter after the first generation step", () => {
    for (const source of [taskSrc, chatHandlerSrc]) {
      expect(source).toMatch(
        /abliteratedStepRouting:[\s\S]{0,150}baselineModel/,
      );
      expect(source).toMatch(
        /if \(modelName !== selectedModel\) \{\s*streamCtx\.abliteratedStepRouting = undefined;/,
      );
      expect(source).not.toMatch(
        /conversationTurn|getConversationTurnCountByChatId/,
      );
    }
    expect(agentStreamRunnerSrc).toMatch(
      /resolveAbliterationModelForGenerationStep\(\{[\s\S]{0,250}stepIndex/,
    );
    expect(routeSrc).not.toMatch(/conversationTurn/);
  });

  test("provider content blocks preserve their classification and complete after the error stream", () => {
    expect(taskSrc).toMatch(
      /USER_CORRECTABLE_AGENT_LONG_ERROR_CATEGORIES[\s\S]*"content_blocked"/,
    );
    expect(taskSrc).toMatch(
      /if \(category === "content_blocked"\) return category/,
    );
    expect(taskSrc).toMatch(
      /recordedFailure\.userCorrectable === true[\s\S]*return \{ chatId, assistantMessageId \}/,
    );
  });

  test("recognizes every observed Trigger S2 terminal signature", () => {
    expect(taskSrc).toMatch(/Connection timeout after \\d\+ms/);
    expect(taskSrc).toMatch(/cs:\[a-z0-9\]\+/);
    expect(taskSrc).toMatch(/Request timeout after \\d\+ms/);
  });

  test("chat metadata failure cannot discard main or fallback generations", () => {
    const finalizationBlockIndexes = [
      ...taskSrc.matchAll(/const generatedTitle = await titlePromise/g),
    ].map((match) => match.index);

    expect(finalizationBlockIndexes).toHaveLength(2);
    for (const finalizationBlockIdx of finalizationBlockIndexes) {
      const updateIdx = taskSrc.indexOf(
        "await updateChat({",
        finalizationBlockIdx,
      );
      const guardedFailureIdx = taskSrc.indexOf(
        "recordAgentLongChatMetadataUpdateFailure(",
        updateIdx,
      );
      const saveMessageIdx = taskSrc.indexOf("await saveMessage({", updateIdx);

      expect(updateIdx).toBeGreaterThan(finalizationBlockIdx);
      expect(guardedFailureIdx).toBeGreaterThan(updateIdx);
      expect(saveMessageIdx).toBeGreaterThan(guardedFailureIdx);
    }
    expect(taskSrc).toMatch(/chatFinalizationStatus/);
  });

  test("generated titles update reactive sidebar data before finalization", () => {
    expect(dbActionsSrc).toMatch(/export async function updateChatTitle/);
    expect(dbActionsSrc).toMatch(/api\.chats\.updateChatTitle/);
    expect(chatHandlerSrc).toMatch(
      /generateTitleFromUserMessageWithWriter\(\s*fetched\.truncatedMessages,[\s\S]*?\(title\) => updateChatTitle\(\{ chatId, title \}\)/,
    );
    expect(taskSrc).toMatch(
      /generateTitleFromUserMessageWithWriter\(\s*messagesForProcessing,[\s\S]*?\(title\) => updateChatTitle\(\{ chatId, title \}\)/,
    );
  });

  test("empty rehydrated history is classified separately from oversized input", () => {
    const emptyPromptIdx = dbActionsSrc.indexOf("chat_prompt_empty");
    const emptyMessageIdx = dbActionsSrc.indexOf(
      "No message content was found for this request",
      emptyPromptIdx,
    );
    const tooLargeIdx = dbActionsSrc.indexOf(
      "Your input (including any attached files) is too large",
      emptyMessageIdx,
    );

    expect(emptyPromptIdx).toBeGreaterThan(-1);
    expect(emptyMessageIdx).toBeGreaterThan(emptyPromptIdx);
    expect(tooLargeIdx).toBeGreaterThan(emptyMessageIdx);
    expect(dbActionsSrc).toMatch(/empty_prompt:\s*true/);
    expect(taskSrc).toMatch(/errorMetadata\?\.empty_prompt\s*===\s*true/);
    expect(taskSrc).toMatch(/"empty_prompt"/);
  });

  test("agent-long DB rehydrate failures are not swallowed when no payload messages exist", () => {
    const fetchFailedIdx = dbActionsSrc.indexOf("chat_history_fetch_failed");
    const zeroNewMessagesIdx = dbActionsSrc.indexOf(
      "newMessages.length === 0",
      fetchFailedIdx,
    );
    const rethrowIdx = dbActionsSrc.indexOf(
      'databaseError("messages.getMessagesPageForBackend"',
      zeroNewMessagesIdx,
    );

    expect(fetchFailedIdx).toBeGreaterThan(-1);
    expect(zeroNewMessagesIdx).toBeGreaterThan(fetchFailedIdx);
    expect(rethrowIdx).toBeGreaterThan(zeroNewMessagesIdx);
  });

  test("normal agent sends reject empty message payloads before triggering", () => {
    const guardIdx = routeSrc.indexOf("requestMessages.length === 0");
    const emptyPayloadIdx = routeSrc.indexOf(
      "agent_empty_message_payload_rejected",
    );
    const triggerIdx = routeSrc.indexOf("tasks.trigger", emptyPayloadIdx);

    expect(guardIdx).toBeGreaterThan(-1);
    expect(emptyPayloadIdx).toBeGreaterThan(guardIdx);
    expect(triggerIdx).toBeGreaterThan(emptyPayloadIdx);
  });

  test("empty-after-processing agent-long errors have their own diagnostics", () => {
    expect(taskSrc).toMatch(/getEmptyProcessedMessagesMetadata/);
    expect(chatHandlerSrc).toMatch(/getEmptyProcessedMessagesMetadata/);
    expect(taskSrc).toMatch(
      /errorMetadata\?\.empty_after_processing\s*===\s*true/,
    );
    expect(taskSrc).toMatch(/"empty_after_processing"/);
    expect(taskSrc).toMatch(/emptyAfterProcessing/);
    expect(taskSrc).toMatch(/processingInputMessageCount/);
    expect(taskSrc).toMatch(/processingInputUiOnlyPartCount/);
    expect(taskSrc).toMatch(/isUserCorrectableAgentLongErrorCategory/);
    expect(taskSrc).toMatch(/user-correctable request error/);
  });

  test("blocked local sandbox fallback errors are user-correctable diagnostics", () => {
    expect(taskSrc).toMatch(/localSandboxFallbackBlocked/);
    expect(taskSrc).toMatch(/"local_sandbox_fallback_blocked"/);
    expect(taskSrc).toMatch(/sandboxFallbackReason/);
    expect(taskSrc).toMatch(/requestedPreference/);
    expect(taskSrc).toMatch(/actualSandbox/);
    expect(taskSrc).toMatch(/isUserCorrectableAgentLongErrorCategory/);
    expect(taskSrc).toMatch(/user-correctable request error/);
  });

  test("sandbox attachment upload failures are retried and classified separately", () => {
    expect(taskSrc).toMatch(/retryAfterReconnectOnTransientFailure:\s*true/);
    expect(chatHandlerSrc).toMatch(
      /retryAfterReconnectOnTransientFailure:\s*true/,
    );
    expect(taskSrc).toMatch(/service:\s*"agent-long"/);
    expect(chatHandlerSrc).toMatch(/service:\s*"chat-handler"/);
    expect(taskSrc).toMatch(/"bad_request:sandbox"/);
    expect(chatHandlerSrc).toMatch(/"bad_request:sandbox"/);
    expect(taskSrc).toMatch(/"sandbox_upload_failure"/);
    expect(taskSrc).toMatch(/upload_failure_kind/);
    expect(taskSrc).toMatch(/upload_failure_reason/);
    expect(taskSrc).toMatch(/error_sandbox_upload_/);
    expect(taskSrc).toMatch(/upload_failure_sandbox_readiness_reason/);
    expect(taskSrc).toMatch(/isSandboxUploadError/);
    expect(taskSrc).toMatch(/alreadyEmittedFromStream/);
  });

  test("agent-long always pins the mapped Trigger.dev region", () => {
    const userLocationIdx = routeSrc.indexOf(
      "const userLocation = geolocation(req)",
    );
    const routingIdx = routeSrc.indexOf(
      "getRegionalExecutionContextForVercelRequest",
      userLocationIdx,
    );
    const triggerOptionsIdx = routeSrc.indexOf(
      "const triggerOptions",
      routingIdx,
    );
    const triggerOptionsRegionIdx = routeSrc.indexOf(
      "region: triggerRegion",
      triggerOptionsIdx,
    );
    const approvalTriggerConfigIdx = routeSrc.indexOf(
      "const approvalTriggerConfig",
      triggerOptionsRegionIdx,
    );
    const sessionRegionIdx = routeSrc.indexOf(
      "region: triggerRegion",
      approvalTriggerConfigIdx,
    );
    const sessionStartIdx = routeSrc.indexOf(
      "sessions.start",
      approvalTriggerConfigIdx,
    );
    const triggerIdx = routeSrc.indexOf(
      "tasks.trigger",
      triggerOptionsRegionIdx,
    );

    expect(userLocationIdx).toBeGreaterThan(-1);
    expect(routingIdx).toBeGreaterThan(-1);
    expect(routingIdx).toBeGreaterThan(userLocationIdx);
    expect(triggerOptionsIdx).toBeGreaterThan(routingIdx);
    expect(triggerOptionsRegionIdx).toBeGreaterThan(triggerOptionsIdx);
    expect(approvalTriggerConfigIdx).toBeGreaterThan(triggerOptionsRegionIdx);
    expect(sessionRegionIdx).toBeGreaterThan(approvalTriggerConfigIdx);
    expect(sessionStartIdx).toBeGreaterThan(sessionRegionIdx);
    expect(triggerIdx).toBeGreaterThan(triggerOptionsRegionIdx);
    expect(triggerIdx).toBeGreaterThan(sessionRegionIdx);
    expect(routeSrc).not.toMatch(/vercelIpContinent|vercelIpCountry/);
    expect(routeSrc).not.toMatch(/trigger region routing/);
    expect(routeSrc).toContain("requestRegionClass");
  });

  test("agent-long carries free quota subject into Trigger.dev enforcement", () => {
    const lockIndex = taskSrc.indexOf(
      "const lock = await acquireFreeRunConcurrencyLock(",
    );
    const monthlyIndex = taskSrc.indexOf(
      "await checkFreeMonthlyCostLimit(",
      lockIndex,
    );
    const consumeIndex = taskSrc.indexOf(
      "rateLimitInfo = await checkRateLimit(",
      lockIndex,
    );
    expect(lockIndex).toBeGreaterThan(-1);
    expect(monthlyIndex).toBeGreaterThan(lockIndex);
    expect(consumeIndex).toBeGreaterThan(monthlyIndex);
    expect(routeSrc).toMatch(/freeQuotaSubject/);
    expect(routeSrc).toMatch(
      /const agentPayload\s*=\s*{[\s\S]*freeQuotaSubject/,
    );
    expect(routeSrc).toMatch(/tasks\.trigger[\s\S]*agentPayload/);
    expect(taskSrc).toMatch(/freeQuotaSubject\?:\s*string/);
    expect(taskSrc).toMatch(
      /const freeUsageSubject\s*=\s*freeQuotaSubject\s*\?\?\s*userId/,
    );
    expect(taskSrc).toMatch(
      /acquireFreeRunConcurrencyLock\(\s*freeUsageSubject/,
    );
    // Every free gate checks the run's frozen allowance (monthly when absent).
    const freeGate =
      /checkFreeMonthlyCostLimit\(\s*freeUsageSubject,\s*undefined,\s*freeAllowance,?\s*\)/g;
    expect(taskSrc).not.toMatch(
      /checkFreeMonthlyCostLimit\(\s*freeUsageSubject\s*\)/,
    );
    expect(taskSrc.match(freeGate)).toHaveLength(6); // Includes revalidation after wait_for_user resumes and after an approval wait that ends without an approval.

    expect(taskSrc).not.toMatch(
      /checkFreeMonthlyCostLimit\(freeUsageSubject,\s*userId/,
    );
    expect(taskSrc).toMatch(
      /settleFinalChatUsage\(\{[\s\S]*?freeUsageSubject,/,
    );
    expect(chatUsageSettlementSrc).toMatch(
      /recordFreeMonthlyCost\(\s*freeUsageSubject/,
    );
  });

  test("agent-long uses the selected cloud provider for tools and prompt", () => {
    const providerIdx = taskSrc.indexOf("const cloudSandboxSelection =");
    const toolsIdx = taskSrc.indexOf("createTools(", providerIdx);
    const promptIdx = taskSrc.indexOf("systemPrompt(", toolsIdx);

    expect(providerIdx).toBeGreaterThan(-1);
    expect(taskSrc.slice(providerIdx, toolsIdx)).toContain('provider: "e2b"');
    expect(taskSrc.slice(providerIdx, toolsIdx)).toContain(
      'reason: "e2b_only"',
    );
    expect(toolsIdx).toBeGreaterThan(providerIdx);
    expect(promptIdx).toBeGreaterThan(toolsIdx);
    expect(taskSrc.slice(toolsIdx, promptIdx)).toContain(
      "cloudSandboxProvider",
    );
    expect(taskSrc.slice(toolsIdx, promptIdx)).toContain(
      "cloudSandboxSelectionReason: cloudSandboxSelection.reason",
    );
    expect(taskSrc.slice(toolsIdx, promptIdx)).toContain(
      "environment: ctx.environment.type",
    );
    expect(taskSrc.slice(promptIdx, promptIdx + 700)).toContain(
      "cloudSandboxProvider",
    );
  });

  test("the web chat and subagent tool paths preserve their runtime environment", () => {
    expect(chatHandlerSrc).toMatch(
      /cloudSandboxSelectionReason: cloudSandboxSelection\.reason,[\s\S]{0,200}environment: process\.env\.VERCEL_ENV \?\? "development"/,
    );
    expect(subagentSrc).toMatch(
      /chargeSandboxRuntime: false,[\s\S]{0,200}environment: ctx\.environment\.type/,
    );
  });

  test("Ask, Agent and subagent tools meter Reader usage on their own tracker", () => {
    // Each run settles and reports its own UsageTracker; a missing hook drops
    // that entry point's Reader calls from usage_reader_* reporting.
    for (const src of [chatHandlerSrc, taskSrc, subagentSrc]) {
      const toolsIdx = src.indexOf("} = createTools(");
      expect(toolsIdx).toBeGreaterThan(-1);
      expect(src.slice(toolsIdx, toolsIdx + 6_000)).toContain(
        "onReaderUsage: (usage) => usageTracker.recordReaderUsage(usage)",
      );
    }
  });

  test("agent-long validates European Trigger placement before processing payload data", () => {
    const runIdx = taskSrc.indexOf(
      "run: async (payload: AgentLongPayload, { ctx, signal: triggerSignal })",
    );
    const regionAssertionIdx = taskSrc.indexOf(
      "assertTriggerRunRegion({",
      runIdx,
    );
    const convexSelectionIdx = taskSrc.indexOf(
      "if (payload.convexUrl)",
      runIdx,
    );

    expect(runIdx).toBeGreaterThan(-1);
    expect(regionAssertionIdx).toBeGreaterThan(runIdx);
    expect(convexSelectionIdx).toBeGreaterThan(regionAssertionIdx);
    expect(taskSrc.slice(regionAssertionIdx, convexSelectionIdx)).toContain(
      "actualRegion: ctx.run.region",
    );
  });

  test("direct chat carries its ingress execution region into sandbox routing", () => {
    const regionIdx = chatHandlerSrc.indexOf(
      "getRegionalExecutionContextForVercelRequest",
    );
    const providerIdx = chatHandlerSrc.indexOf(
      "const cloudSandboxSelection =",
      regionIdx,
    );
    const toolsIdx = chatHandlerSrc.indexOf("createTools(", providerIdx);

    expect(regionIdx).toBeGreaterThan(-1);
    expect(providerIdx).toBeGreaterThan(regionIdx);
    expect(chatHandlerSrc.slice(providerIdx, toolsIdx)).toContain(
      'provider: "e2b"',
    );
    expect(chatHandlerSrc.slice(toolsIdx, toolsIdx + 1_500)).toContain(
      "triggerRegion: executionRegion",
    );
  });

  test("agent-long releases the E2B idle lease only after active work settles", () => {
    expect(taskSrc).toContain("keepE2BLeaseAliveForRun: true");
    expect(taskSrc).toMatch(
      /finishE2BIdleLeaseRelease = async \(\) => \{[\s\S]*await stopE2BSandboxRunLeaseHeartbeat\(\);[\s\S]*await releaseE2BSandboxIdleLease\(\);/,
    );

    const finalCleanupIdx = taskSrc.lastIndexOf(
      "await ptySessionManager.closeAll(chatId)",
    );
    const lifecycleFinishIdx = taskSrc.indexOf(
      "await finishCloudSandboxLifecycle()",
      finalCleanupIdx,
    );
    const idleLeaseReleaseIdx = taskSrc.indexOf(
      "await finishE2BIdleLeaseRelease?.()",
      finalCleanupIdx,
    );
    expect(finalCleanupIdx).toBeGreaterThan(-1);
    expect(idleLeaseReleaseIdx).toBeGreaterThan(finalCleanupIdx);
    expect(lifecycleFinishIdx).toBeGreaterThan(finalCleanupIdx);
    expect(lifecycleFinishIdx).toBeGreaterThan(idleLeaseReleaseIdx);

    const onCancelIdx = taskSrc.indexOf("onCancel: async");
    const runIdx = taskSrc.indexOf("run: async", onCancelIdx);
    expect(onCancelIdx).toBeGreaterThan(-1);
    expect(runIdx).toBeGreaterThan(onCancelIdx);
    expect(taskSrc.slice(onCancelIdx, runIdx)).not.toContain(
      "finishE2BIdleLeaseRelease",
    );
  });

  test("agent-long disables whole-task retries for its shared UI stream", () => {
    expect(taskSrc).toMatch(
      /Streaming tasks must not retry:[\s\S]*retry:\s*\{\s*maxAttempts:\s*1\s*\}/,
    );
  });

  test("agent-long groups provider transport alerts by failure category", () => {
    expect(taskSrc).toMatch(
      /GROUPED_PROVIDER_ALERT_CATEGORIES[\s\S]*provider_timeout[\s\S]*provider_stream_terminated/,
    );
    expect(taskSrc).toMatch(
      /recordGroupedSpikeAlert\(\{[\s\S]*spikeKey:\s*`agent_long:\$\{summary\.category\}`[\s\S]*sourceEvent:\s*"agent_long_provider_transport_failed"/,
    );
  });
});

describe("Agent terminal reporting flush lifecycle", () => {
  it("has one awaited shutdown after fallback capture so enqueue cannot race an earlier drain", () => {
    const shutdowns = [...taskSrc.matchAll(/posthog\?\.shutdown\(\)/g)];
    expect(shutdowns).toHaveLength(1);
    const finalization = taskSrc.lastIndexOf("runReporting.finalize(");
    expect(finalization).toBeGreaterThan(0);
    expect(shutdowns[0].index).toBeGreaterThan(finalization);
    expect(taskSrc).toContain(
      "await posthog?.shutdown().catch(() => undefined)",
    );
  });
});
