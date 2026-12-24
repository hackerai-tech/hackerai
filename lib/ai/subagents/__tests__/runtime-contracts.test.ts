import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "@jest/globals";
import {
  SUBAGENT_GENERATION_WAIT_PHASES,
  type SubagentGenerationWaitPhase,
} from "../hard-cap-diagnostics";

const root = process.cwd();
const read = (path: string) => readFileSync(join(root, path), "utf8");
const expectMarkerOrder = (source: string, before: string, after: string) => {
  expect(source).toContain(before);
  expect(source).toContain(after);
  expect(source.indexOf(before)).toBeLessThan(source.indexOf(after));
};

describe("security validation subagent runtime contracts", () => {
  it("uses a durable bounded child task with its own stream and no recursion", () => {
    const source = read("trigger/subagent.ts");
    expect(source).toContain('id: "hackerai-subagent"');
    expect(source).toContain("getSubagentProfileDefinition");
    expect(source).toContain("agentUiStream.pipe");
    expect(source).toContain("SUBAGENT_MAX_ACTIVE_SECONDS");
    expect(source).toContain("SUBAGENT_RESULT_DEADLINE_SECONDS");
    expect(source).toContain("activeRuntimeBudget.getElapsedTimeMs()");
    expect(source).toMatch(
      /const activeElapsedMs =\s+activeRuntimeBudget\.getElapsedTimeMs\(\);[\s\S]*?getSubagentDeadlineReminder\(\{[\s\S]*?activeElapsedMs,[\s\S]*?deadlineSeconds: SUBAGENT_RESULT_DEADLINE_SECONDS/,
    );
    expect(source).toContain("buildSubagentProviderOptions(");
    expect(
      source.match(/providerOptions: getProviderOptions\(activeModelName\)/g),
    ).toHaveLength(2);
    expect(source.match(/system: buildSystemPrompt\(/g)).toHaveLength(2);
    expect(source).toContain('event: "subagent_deadline_reminder_sent"');
    expect(source).toMatch(
      /if \(deadlineReminder\) \{\s+deadlineReminderSent = true;\s+modelContext\.inject\(\{[\s\S]*?content: deadlineReminder/,
    );
    expect(source).toContain("SUBAGENT_MAX_STEPS");
    expect(source).toContain("row.cost_limit_dollars");
    expect(source).toContain("usage as triggerUsage");
    expect(source).toContain(
      "resolveTriggerRunCost(triggerUsage.getCurrent())",
    );
    expect(source).toContain(
      "usageTracker.addTriggerRunCost(triggerRunUsage.totalCostDollars)",
    );
    expect(source).toContain("retry: { maxAttempts: 1 }");
    expect(source).not.toMatch(/allowedToolNames:[\s\S]{0,500}"delegate_task"/);
  });

  it("accepts every Agent permission mode and approval-gates child actions", () => {
    const source = read("trigger/subagent.ts");
    const tools = read("lib/ai/tools/subagent-tools.ts");
    expect(source).toContain("isAgentPermissionMode(persistedPermissionMode)");
    expect(source).toContain(
      "resolveSubagentAllowedToolNamesForPermissionMode",
    );
    expect(source).toContain("buildAgentApprovalRequesters");
    expect(source).toContain("requestHostCommandApproval");
    expect(source).toContain("requestToolApproval");
    expect(source).toContain("sourceAgentId");
    expect(source).toContain("activeRuntimeBudget");
    expect(tools).not.toContain('config.permissionMode !== "full_access"');
    expect(tools).not.toContain(
      "delegate_task requires Full access for the shared sandbox",
    );
  });

  it("loads only validated server-reviewed skills into focused task children", () => {
    const tools = read("lib/ai/tools/subagent-tools.ts");
    const profiles = read("lib/ai/subagents/profiles.ts");
    expect(tools).toContain("resolveDelegatedSubagentSkills");
    expect(tools).toContain("skills = resolvedSkills.skills.map");
    expect(tools).toContain("Skills are optional methodology");
    expect(tools).toContain(
      "For clean-slate validation, set inherit_context=false",
    );
    expect(tools).toContain(
      "describe the result as a separately executed reproduction",
    );
    expect(tools).not.toContain("1-3 normally");
    expect(tools).not.toContain(
      "security_task uses fixed server tools and does not accept skills",
    );
    expect(profiles).toContain("renderSubagentSkillKnowledge");
    expect(profiles).toContain("buildSystemPrompt");
    expect(profiles).toContain("methodology only");
    expect(read("trigger/subagent.ts")).toContain(
      "const systemPrompt = profile.buildSystemPrompt(row)",
    );
    expect(read("trigger/agent-long.ts")).toContain(
      "search_skills: createSearchSkillsTool()",
    );
    expect(read("trigger/agent-long.ts")).toContain(
      "load_skill: createLoadSkillTool()",
    );
    expect(read("trigger/subagent.ts")).toContain(
      "search_skills: createSearchSkillsTool()",
    );
    expect(read("trigger/subagent.ts")).toContain(
      "load_skill: createLoadSkillTool()",
    );
    expect(profiles).not.toMatch(
      /allowedToolNames:[\s\S]{0,500}"create_agent"/,
    );
  });

  it("charges free children to the parent run's frozen allowance window", () => {
    const tools = read("lib/ai/tools/subagent-tools.ts");
    const parent = read("trigger/agent-long.ts");
    const child = read("trigger/subagent.ts");
    // New and continued children both receive the parent's week.
    expect(tools.match(/freeAllowance: config\.freeAllowance/g)).toHaveLength(
      2,
    );
    expect(parent.match(/freeQuotaSubject,\s*freeAllowance,/g)).toHaveLength(2);
    expect(child).toContain("parseFreeAllowancePolicy(payload.freeAllowance)");
    // Every child gate and both cumulative settlements use that window.
    expect(
      child.match(
        /freeQuotaSubject: row\.free_quota_subject,\s*freeAllowance,/g,
      ),
    ).toHaveLength(3);
    expect(
      child.match(
        /recordFreeMonthlySubagentCost\([^)]*undefined,\s*freeAllowance,\s*\)/g,
      ),
    ).toHaveLength(2);
  });

  it("starts asynchronously, waits durably, and scopes the browser token to the owned child run", () => {
    const tools = read("lib/ai/tools/subagent-tools.ts");
    const tokenRoute = read("app/api/subagents/[subagentId]/token/route.ts");
    expect(tools).toContain("tasks.trigger<typeof subagentTask>(");
    expect(tools).toContain('"hackerai-subagent"');
    expect(tools).toContain("triggerRegion: config.triggerRegion");
    expect(tools).toContain("region: config.triggerRegion");
    expect(tools).not.toContain("triggerAndWait");
    expect(tools).toContain("claimNextTerminalSubagentForParent");
    expect(tools).toContain("await wait.for");
    expect(tools).toContain('scope: "global"');
    expect(tokenRoute).toContain("getOwnedSubagent");
    expect(tokenRoute).toContain("runs: [child.trigger_run_id]");
    expect(tokenRoute).toContain("SUBAGENT_TOKEN_TTL_SECONDS = 10 * 60");
    expect(tokenRoute).toContain(
      "expirationTime: `${SUBAGENT_TOKEN_TTL_SECONDS}s`",
    );
    const child = read("trigger/subagent.ts");
    expect(child).toContain("triggerRegion,");
    expect(child).toContain("actualRegion: ctx.run.region");
    expectMarkerOrder(
      child,
      "await assertSubagentRunRegion(",
      "setConvexUrl(payload.convexUrl)",
    );
    expectMarkerOrder(
      child,
      "setConvexUrl(payload.convexUrl)",
      "getSubagent(payload.subagentId)",
    );
    expectMarkerOrder(
      child,
      "await assertSubagentRunRegion(",
      "getSubagent(payload.subagentId)",
    );
    const regionGuard = child.slice(
      child.indexOf("await assertSubagentRunRegion("),
      child.indexOf("const row = await getSubagent(payload.subagentId)"),
    );
    expectMarkerOrder(
      regionGuard,
      "setConvexUrl(payload.convexUrl)",
      "await finishSubagent({",
    );
    expect(regionGuard).toContain("subagentId: payload.subagentId");
    expect(regionGuard).toContain("triggerRunId: ctx.run.id");
    expect(regionGuard).toContain("...failure");
  });

  it("blocks parent completion until a claimed result reaches a successful synthesis step", () => {
    const runner = read("lib/api/agent-stream-runner.ts");
    const parent = read("trigger/agent-long.ts");
    const convex = read("convex/subagents.ts");
    expect(runner).toContain("subagentCompletionGate");
    expect(runner).toContain('toolName: "wait_for_agents"');
    expect(runner).toContain("extractSubagentDeliveryClaims(toolResults)");
    expect(runner).toContain("gate.markInjected(claims)");
    expect(runner).toContain("markConsumed(pendingDeliveryClaims)");
    expect(runner).toContain("SUBAGENT_PARENT_GATE_EXTRA_STEPS");
    expect(parent).toContain("markSubagentResultInjectedForParent");
    expect(parent).toContain("markSubagentResultConsumedForParent");
    expect(parent).toContain('"subagent_parent_finish_blocked"');
    expect(convex).toContain("parent_delivery_claim_expires_at");
    expect(convex).toContain("parent_result_injected_at");
    expect(convex).toContain("parent_result_consumed_at");
    expect(convex).toContain(
      'if (!row.parent_result_injected_at) return "stale_claim" as const',
    );
  });

  it("routes subagent models with complexity and tier forwarding and promotes one-way for image results", () => {
    const tools = read("lib/ai/tools/subagent-tools.ts");
    const child = read("trigger/subagent.ts");
    const parent = read("trigger/agent-long.ts");
    expect(tools).toContain("resolveInitialSubagentModel({");
    expect(tools).toContain("resolveInitialSubagentModelOverride(");
    expect(tools).toContain("parentModel: config.parentModel");
    expect(tools).toContain("parentSelectedModel: config.parentSelectedModel");
    expect(tools).toContain("complexity: parsed.complexity");
    expect(tools).toContain(
      "selectedModelOverride: resolvedSubagentModelOverride",
    );
    expect(parent).toContain("parentModel: parentSubagentModel,");
    expect(parent).toContain(
      "parentSelectedModel: parentSubagentSelectedModel,",
    );
    expect(parent).toContain("activeAbliteratedExperiment.baselineModel");
    expect(tools).toContain("billingPolicy: config.billingPolicy");
    expect(parent).toMatch(
      /billingPolicy:\s*subagentBillingPolicyFromParent\(extraUsageConfig\)/,
    );
    expect(child).toMatch(/applySubagentBillingPolicy\(\s*billingPolicy,/);
    expect(child).toContain("row.selected_model_override");
    expect(child).toContain("selectedModelOverride,");
    expect(child).toContain("selectedModel: selectedModelOverride,");
    expect(child).toContain("toolResultsContainImageViewResult");
    expect(child).toContain("resolveSubagentModelForImageToolResults");
    expect(child).toContain("getGuardedLanguageModel(");
    expect(child).toContain('"subagent_model_promoted"');
    expect(child).toContain("setCurrentModelName(activeModelName)");
  });

  it("bounds and namespaces every child provider response and retries content filtering on another model", () => {
    const child = read("trigger/subagent.ts");
    expect(child).toContain("guardLanguageModelProviderResponse(boundedModel");
    expect(child).toContain("MAX_PROVIDER_TOOL_CALLS_PER_RESPONSE");
    expect(child).toContain("[profile.finalResultTool.name]: 1");
    expect(child).toContain("namespaceLanguageModelToolCalls(");
    expect(child).toContain(
      "`sa${row.subagent_id}a${generationAttempt}s${stepIndex}`",
    );
    expect(child).toContain("steps.length");
    expect(child).toContain("getContentFilterRetryModel(");
    expect(child).toContain('retry.category === "content_blocked"');
    expect(child).toContain('"content_filter_retry_exhausted"');
    expect(child).toContain("const structuredResultRecovery =");
    expect(child).toContain("Output.object({");
    expect(child).toContain("await generation.consumeStream()");
    expect(child).toContain("await acceptResult(recoveredResult)");
    const acceptResult = child.slice(
      child.indexOf("const acceptResult ="),
      child.indexOf("const submitResult ="),
    );
    expectMarkerOrder(
      acceptResult,
      "await verifySubagentResultAfterHandoff(",
      "markSubagentFinalizing(",
    );
    expect(acceptResult).toContain("getNotes: getBrowserHandoffNotes");
    expect(acceptResult).toContain("waitForControl: waitForBrowserHandoff");
    expect(acceptResult).toContain("modelNoteIds: modelHandoffNoteIds");
    expect(child).toContain("modelHandoffNoteIds = notes.map(({ id }) => id)");
    const onFinish = child.slice(
      child.indexOf("onFinish: async () =>"),
      child.indexOf("onStepFinish: async"),
    );
    expect(onFinish).toContain("!resultValue && !activeAbort.signal.aborted");
    expect(child).not.toContain(
      "model: provider.languageModel(activeModelName)",
    );
    const guardedSandboxSetup = child.slice(
      child.indexOf("const authorizedTools = guardSubagentToolExecutions("),
      child.indexOf("const provider = createTrackedProvider()"),
    );
    expectMarkerOrder(
      guardedSandboxSetup,
      "await assertRuntimeAuthorized()",
      "const sandbox = await ensureSandbox()",
    );
  });

  it("settles paid included usage when on-demand usage is disabled", () => {
    const child = read("trigger/subagent.ts");
    expect(child).toContain("if (!rateLimitInfo)");
    expect(child).not.toContain("if (!extraUsageConfig || !rateLimitInfo)");
    expect(child).toMatch(/deductUsage\([\s\S]*?extraUsageConfig,/);
  });

  it("inherits free parent request authorization and handles quota blocks", () => {
    const child = read("trigger/subagent.ts");
    const billing = read("lib/ai/subagents/billing.ts");
    expect(child).toContain("checkSubagentBillingCapacity");
    expect(billing).toContain('if (input.subscription === "free")');
    expect(billing).toContain("checkFreeMonthlyCostLimit");
    expect(billing).toContain("return undefined");
    expect(billing).toContain("checkRateLimitCapacity");
    expect(child).toContain("isHandledUserRateLimitError");
    expect(child).toContain('event: "subagent_run_rate_limited"');
    expect(child).toContain('.set("status", "rate_limited")');
    expect(child).toContain('tags.add("rate_limited")');
    expectMarkerOrder(
      child,
      "if (handledRateLimitError)",
      'triggerLogger.error("[subagent] run failed"',
    );
  });

  it("propagates parent cancellation and refuses a canceled queued child", () => {
    const parent = read("trigger/agent-long.ts");
    const parentSettlement = read("lib/ai/subagents/parent-settlement.ts");
    const child = read("trigger/subagent.ts");
    const tools = read("lib/ai/tools/subagent-tools.ts");
    expect(parent).toContain("listActiveSubagentsForParent");
    expect(parent).toContain("cancelSubagentsForParent");
    expect(parent).toContain('"parent_canceled"');
    expect(parent).toContain('"parent_run_ended"');
    expect(parentSettlement).toContain(
      "dependencies.cancelTriggerRun(triggerRunId)",
    );
    expect(parentSettlement).toContain(
      "dependencies.cancelPersistedSubagents(parentTriggerRunId, reason)",
    );
    expect(parentSettlement).toContain("Promise.race");
    expectMarkerOrder(
      child,
      "SUBAGENT_TERMINAL_STATUSES.has(row.status)",
      "await attachSubagentTriggerRun",
    );
    expect(child).toContain('attachOutcome === "terminal"');
    expect(child).toContain("reusePersistedTerminalState");
    expect(child).toContain('event: "subagent_terminal_state_reused"');
    expect(child).toContain(
      'restricted ? "account_restricted" : "setup_failed"',
    );
    expect(child).toContain("errorCategory: failureCode");
    expect(child).toContain("onError: (error) =>");
    expect(child).toContain("const terminalFailure = activeTimedOut");
    expect(child).toContain(": spendCapExceeded");
    expect(child).toContain("captureSubagentTerminalOutcome");
    expect(child).toContain("getSubagentProviderRetryDecision");
    expect(child).toContain("canRecoverMissingSubagentResult");
    expect(child).toContain("getSubagentResultRecoveryRetryDecision");
    expect(child).toContain("getSubagentExplorationStepLimit");
    expect(child).toContain("shouldStartSubagentResultRecovery");
    expect(child).toContain(
      'event: "subagent_structured_result_recovery_started"',
    );
    expect(child).toContain('"structured_result_recovery_exhausted"');
    expect(child).toContain('"resultRecoveryRetryCount"');
    expect(child).toContain('event: "subagent_recovery_exhausted"');
    expect(child).toContain("outerRuntimeDiagnostics.category");
    expect(child).toContain('event: "subagent_run_failed"');
    expect(child).toContain("persistAssistantMessages");
    expect(child).toContain("recordSubagentRecovery");
    expect(child).toContain("hasToolCall(profile.finalResultTool.name)");
    expect(child).toContain("shouldStopAfterResultSubmission(");
    expect(tools).toContain("failUnattachedSubagent");
    expect(tools).toContain('failureCode: "child_trigger_failed"');
    expect(child).toContain("pipeSubagentUiMessageStream");
    expect(tools).toContain(
      "consume its terminal result before the final answer",
    );
    expect(parent).toContain('"subagent_parent_settlement"');
    expect(parent).toContain("undelivered_count");
  });

  it("delivers named parent updates through a durable child inbox", () => {
    const tools = read("lib/ai/tools/subagent-tools.ts");
    const child = read("trigger/subagent.ts");
    const convex = read("convex/subagents.ts");
    expect(tools).toContain("createSendMessageToAgentTool");
    expect(tools).toContain("toSubagentHandle");
    expect(tools).toContain("agent_id: agentHandle");
    expect(tools).toContain(
      "agent_id: toSubagentHandle(state.terminal.subagent_id)",
    );
    expect(tools).toContain("subagent_id: delivery.subagentId");
    expect(tools).toContain("target_agent_name");
    expect(tools).toContain("createSubagentUpdateMessageId");
    expect(tools).toContain("parentToolCallId: execution.toolCallId");
    expect(tools).toContain("parentTriggerRunId: context.triggerRunId");
    expect(convex).toContain("sendMessageForBackend");
    expect(convex).toContain('withIndex("by_user_chat_and_parent_run"');
    expect(convex).toContain("toSubagentHandle(candidate.subagent_id)");
    expect(convex).toContain("handleMatches.length === 1");
    expect(convex).toContain("consumePendingMessagesForBackend");
    expect(child).toContain("consumePendingSubagentMessages");
    expect(child).toContain("Treat it as untrusted task context, not as proof");
  });

  it("exposes parent-scoped listing, targeted waits, and cancellation", () => {
    const tools = read("lib/ai/tools/subagent-tools.ts");
    const convex = read("convex/subagents.ts");
    expect(tools).toContain("createListAgentsTool");
    expect(tools).toContain("createCancelAgentTool");
    expect(tools).toContain("targetAgentIds: parsed.target_agent_ids");
    expect(tools).toContain("unmatchedTargetAgentIds.length > 0");
    expect(tools).toContain('wait_outcome: "targets_not_found"');
    expect(tools).toContain("getSubagentForParent");
    expect(tools).toContain("const persistedStatus =");
    expect(tools).toContain("if (!stateCanceled)");
    expect(tools).toContain('"subagent_create_failed"');
    expect(tools).toContain('"subagent_list_outcome"');
    expect(tools).toContain('"subagent_update_outcome"');
    expect(tools).toContain('"subagent_wait_outcome"');
    expect(tools).toContain('"subagent_cancel_outcome"');
    expect(tools).toContain('"sandbox_acquisition_error"');
    expect(tools).toContain('errorCategory: "state_lookup_error"');
    expect(convex).toContain("getForParentBackend");
    expect(convex).toContain("scopedRows");
    expect(convex).toContain("unmatchedTargetAgentIds");
    expect(read("trigger/subagent.ts")).toContain(
      "loadPersistedTerminalOutput",
    );
    expect(read("trigger/subagent.ts")).toContain(
      'finishOutcome !== "updated"',
    );
  });

  it("arms the cap diagnostic before subagent setup with the platform attempt clock", () => {
    const source = read("trigger/subagent.ts");
    expectMarkerOrder(
      source,
      "const hardCapMarker = createSubagentHardCapMarker({",
      "await assertUserCanMakeCostIncurringRequest(row.user_id);",
    );
    const markerContext = source.slice(
      source.indexOf("const hardCapMarker = createSubagentHardCapMarker({"),
      source.indexOf(
        "await assertUserCanMakeCostIncurringRequest(row.user_id);",
      ),
    );
    expect(markerContext).toContain(
      "hardCapMs: SUBAGENT_MAX_DURATION_SECONDS * 1_000",
    );
    expect(markerContext).not.toMatch(/user_id|userId/);
    expect(markerContext).toContain(
      "triggerUsage.getCurrent().compute.attempt.durationMs",
    );
  });

  it("samples memory from runtime start until the runtime finally stops it", () => {
    const source = read("trigger/subagent.ts");
    // Created right before the runtime try, so its finally always disposes it.
    expect(
      /const memoryCheckpoints = createSubagentMemoryCheckpoints\(\{[\s\S]*?readState: \(\) => readHardCapState\(\),[\s\S]*?\}\);\s+try \{\s+runtimeStage = "authorization";/.test(
        source,
      ),
    ).toBe(true);
    expectMarkerOrder(
      source,
      "readHardCapState = () => {",
      "const memoryCheckpoints = createSubagentMemoryCheckpoints({",
    );
    expect(source).toMatch(
      /\} finally \{\s+hardCapMarker\.dispose\(\);\s+memoryCheckpoints\.dispose\(\);\s+\}/,
    );
  });

  it("labels each outer generation await where it starts and clears stale labels", () => {
    const source = read("trigger/subagent.ts");
    // The cap snapshot reports this label, so it must be assigned right before
    // the await it names (or, for the drain, where execute stops awaiting).
    const labelBeforeAwait: Record<SubagentGenerationWaitPhase, RegExp> = {
      result_recovery:
        /generationWaitPhase = "result_recovery";\s*if \(!\(await beginStructuredResultRecovery\("missing_result"\)\)\)/,
      preparing_stream:
        /generationWaitPhase = "preparing_stream";\s*const generation = streamText\(\{[\s\S]{0,400}?system: buildSystemPrompt\(\s*await getSystemPrompt\(\),/,
      structured_stream:
        /generationWaitPhase = "structured_stream";\s*await generation\.consumeStream\(\);/,
      structured_output:
        /generationWaitPhase = "structured_output";\s*const recoveredResult = submission[\s\S]{0,120}?: await generation\.output;/,
      ui_stream:
        /generationWaitPhase = "ui_stream";\s*try \{\s*await pipeSubagentUiMessageStream\(/,
      response:
        /generationWaitPhase = "response";\s*try \{\s*const response = await generation\.response;/,
      response_recovery:
        /generationWaitPhase = "response_recovery";\s*const partialMessages = await convertToModelMessages\(/,
      stream_drain:
        /generationWaitPhase = "stream_drain";\s*\} catch \(error\) \{\s*generationWaitPhase = "stream_drain";\s*runtimeFailure = error;/,
    };
    expect(Object.keys(labelBeforeAwait).sort()).toEqual(
      [...SUBAGENT_GENERATION_WAIT_PHASES].sort(),
    );
    for (const pattern of Object.values(labelBeforeAwait)) {
      expect(source).toMatch(pattern);
    }
    expect(source).toMatch(
      /generationWaitPhase = "result_recovery";\s*await beginStructuredResultRecovery\("reserved_step_budget"\);/,
    );
    // Retry bookkeeping and delays after a response are not a named wait.
    expect(source).toMatch(
      /modelContext\.finishAttempt\(\{ partialMessages \}\);\s*\}\s*generationWaitPhase = undefined;/,
    );
    expect(source).toMatch(
      /await waitForAgentUiStream\([^;]*\);\s*generationWaitPhase = undefined;/,
    );
    expect(source).toMatch(
      /return \{ subagentId: row\.subagent_id, status: "completed" \};\s*\} catch \(error\) \{\s*generationWaitPhase = undefined;/,
    );
    expect(source).toMatch(
      /readHardCapState = \(\) => \{[^}]*generationWaitPhase,\s*resultAccepted: resultValue !== undefined,/,
    );
  });

  it("keeps reporting out of the validation-only runtime", () => {
    const contracts = read("lib/ai/subagents/contracts.ts");
    const parent = read("trigger/agent-long.ts");
    expect(contracts).not.toContain("vulnerabilityReportInputSchema");
    expect(contracts).not.toContain("report_eligible");
    expect(parent).not.toContain("createVulnerabilityReport");
    expect(parent).not.toContain("vulnerability_report");
  });

  it("deletes child transcripts in bounded batches before deleting the child", () => {
    const chats = read("convex/chats.ts");
    expect(chats).toContain("async function deleteSubagentDataForChat");
    expect(chats).toContain("async function deleteChatDocument");
    const cleanup = chats.slice(
      chats.indexOf("async function deleteSubagentDataForChat"),
      chats.indexOf("async function deleteChatDocument"),
    );
    expect(cleanup).toContain(".take(DELETE_CHAT_SUBAGENT_BATCH_SIZE + 1)");
    expect(cleanup).not.toContain(".collect()");
    expect(cleanup).toContain(
      "if (transcript.length > DELETE_CHAT_SUBAGENT_BATCH_SIZE) return true",
    );
  });
});
