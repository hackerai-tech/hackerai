import fs from "node:fs";
import path from "node:path";

const parentTaskSource = fs.readFileSync(
  path.resolve(__dirname, "../agent-long.ts"),
  "utf8",
);
const approvalRequesterSource = fs.readFileSync(
  path.resolve(__dirname, "../../lib/chat/agent-tool-approval-requester.ts"),
  "utf8",
);
const taskSource = `${parentTaskSource}\n${approvalRequesterSource}`;

const findRequiredSource = (needle: string, fromIndex = 0): number => {
  const index = taskSource.indexOf(needle, fromIndex);
  if (index < 0) {
    throw new Error(`Expected agent-long source marker: ${needle}`);
  }
  return index;
};

describe("agent-long post-wait authorization contract", () => {
  it("fails closed when a gated payload uses another protocol", () => {
    expect(taskSource).toMatch(
      /agentPermissionMode === "ask_approval"[\s\S]*agentPermissionMode === "auto_review"[\s\S]*approvalProtocolVersion !==[\s\S]*AGENT_TOOL_APPROVAL_PROTOCOL_VERSION[\s\S]*unsupported protocol version/,
    );
  });

  it("revalidates every approved resumed operation before deriving grants", () => {
    const approvedBranch = taskSource.indexOf(
      'if (next.output.decision === "approve")',
    );
    const revalidate = taskSource.indexOf(
      "await revalidateAfterSuspend(next.output)",
      approvedBranch,
    );
    const deriveGrant = taskSource.indexOf(
      "deriveApprovedAgentTargetGrant(request, next.output)",
      approvedBranch,
    );
    const approvedReturn = taskSource.indexOf(
      "return { approved: true, approvalId, sandboxIdentity }",
      deriveGrant,
    );

    expect(approvedBranch).toBeGreaterThan(-1);
    expect(revalidate).toBeGreaterThan(approvedBranch);
    expect(deriveGrant).toBeGreaterThan(revalidate);
    expect(approvedReturn).toBeGreaterThan(deriveGrant);
  });

  it("carries the checked sandbox identity in every approval success", () => {
    expect(
      taskSource.match(
        /return \{ approved: true, approvalId, sandboxIdentity \};/g,
      ),
    ).toHaveLength(2);
    expect(taskSource).toMatch(
      /return \{[\s\S]*?approved: true,[\s\S]*?approvalId,[\s\S]*?sandboxIdentity,[\s\S]*?approvalSource: "auto_review",[\s\S]*?\};/,
    );
  });

  it("revalidates Auto review approval and sandbox identity without deriving a grant", () => {
    const autoBranch = taskSource.indexOf(
      'if (decision.verdict === "approve")',
    );
    const revalidate = taskSource.indexOf(
      "await revalidateAfterAutoReview",
      autoBranch,
    );
    const sandboxCheck = taskSource.indexOf(
      "await resolveSandboxIdentity()",
      revalidate,
    );
    const approvedReturn = taskSource.indexOf(
      'approvalSource: "auto_review"',
      sandboxCheck,
    );
    const grantDerivation = taskSource.indexOf(
      "deriveApprovedAgentTargetGrant",
      autoBranch,
    );

    expect(autoBranch).toBeGreaterThan(-1);
    expect(revalidate).toBeGreaterThan(autoBranch);
    expect(sandboxCheck).toBeGreaterThan(revalidate);
    expect(approvedReturn).toBeGreaterThan(sandboxCheck);
    expect(grantDerivation).toBeGreaterThan(approvedReturn);
  });

  it("excludes separate reviewer latency from active runtime", () => {
    const autoReview = taskSource.indexOf("await reviewAgentToolAction({");
    const pause = taskSource.lastIndexOf(
      "activeRuntimeBudget.pause()",
      autoReview,
    );
    const resume = taskSource.indexOf(
      "activeRuntimeBudget.resume()",
      autoReview,
    );

    expect(autoReview).toBeGreaterThan(-1);
    expect(pause).toBeGreaterThan(-1);
    expect(pause).toBeLessThan(autoReview);
    expect(resume).toBeGreaterThan(autoReview);
  });

  it("routes reviewer denials to the human and keeps analytics free of action content", () => {
    expect(taskSource).toMatch(/new AgentAutoReviewDenialTracker\(\)/);
    expect(taskSource).toMatch(/denialTracker\.record\("approve"\)/);
    expect(taskSource).toMatch(/denialTracker\.record\("deny"\)\.tripped/);
    expect(taskSource).toMatch(/onAutoReviewCircuitBreaker\(\)/);
    expect(taskSource).toMatch(/agent_auto_review_circuit_breaker/);
    expect(taskSource).toMatch(
      /A reviewer denial means the action is not safe to approve[\s\S]*continue into the durable human approval flow/,
    );
    expect(taskSource).not.toMatch(/Automatic review denied this action/);

    const eventStart = taskSource.indexOf(
      'phLogger.event("agent_auto_review_decision"',
    );
    const eventEnd = taskSource.indexOf("});", eventStart);
    const eventSource = taskSource.slice(eventStart, eventEnd);
    expect(eventSource).not.toMatch(
      /command|target|path|prompt|rationale|credential/,
    );
  });

  it("keeps shadow outcomes private and persists only enforce summaries", () => {
    expect(taskSource).toMatch(
      /autoReview\?\.rolloutPhase === "enforce"[\s\S]*autoReview:/,
    );
    expect(taskSource).toMatch(
      /type: "data-agent-auto-review"[\s\S]*approvalId,[\s\S]*toolCallId: request\.toolCallId,[\s\S]*autoReview,/,
    );
  });

  it("streams a privacy-safe automatic review lifecycle around the reviewer", () => {
    expect(taskSource).toMatch(
      /status: "reviewing",[\s\S]*await reviewAgentToolAction\(/,
    );
    expect(taskSource).toMatch(
      /completeAutoReviewLifecycle\("approved"\)[\s\S]*approvalSource: "auto_review"/,
    );
    expect(taskSource).toMatch(
      /completeAutoReviewLifecycle\("needs_approval"\)[\s\S]*type: "tool-approval-request"/,
    );
    expect(taskSource).toMatch(
      /finally \{[\s\S]*completeAutoReviewLifecycle\("dismissed"\)/,
    );

    const lifecycleWriterStart = taskSource.indexOf(
      'type: "data-agent-auto-review-lifecycle"',
    );
    const lifecycleWriterEnd = taskSource.indexOf(
      "} as ApprovalUiStreamPart",
      lifecycleWriterStart,
    );
    const lifecycleWriterSource = taskSource.slice(
      lifecycleWriterStart,
      lifecycleWriterEnd,
    );
    expect(lifecycleWriterSource).not.toMatch(
      /command|target|path|prompt|rationale|credential/,
    );
  });

  it("rechecks capacity through the allowance-aware check after every kind of wait", () => {
    for (const name of [
      "revalidateAfterApprovalSuspend",
      "revalidateAfterUserWait",
      "revalidateAfterAutoReview",
    ]) {
      const start = findRequiredSource(`const ${name} = async (`);
      const end = taskSource.indexOf("\n            };\n", start);
      const body = taskSource.slice(start, end);
      expect(body).toContain("await assertResumedAgentRunCapacity({");
      expect(body).toContain(
        "admittedAllowanceReservation: paidDailyFreeAllowanceReservation",
      );
      expect(body).not.toMatch(/^\s{14}await checkRateLimitCapacity\(/m);
    }
  });

  it("excludes suspension time and rechecks cost capacity under reacquired free concurrency", () => {
    const beforeSuspend = taskSource.indexOf("await beforeSuspend()");
    const claimSlot = taskSource.indexOf(
      "const slotClaim = await claimApprovalSlot(",
      beforeSuspend,
    );
    const pause = taskSource.indexOf(
      "activeRuntimeBudget.pause()",
      beforeSuspend,
    );
    const wait = taskSource.indexOf("await waitForApprovalInput", pause);
    const resume = taskSource.indexOf("activeRuntimeBudget.resume()", wait);
    const capacity = taskSource.indexOf("await checkRateLimitCapacity(");
    const reacquire = taskSource.indexOf(
      "await acquireFreeRunConcurrencyLock(",
      capacity,
    );
    const cost = taskSource.indexOf(
      "await checkFreeMonthlyCostLimit(",
      reacquire,
    );

    expect(beforeSuspend).toBeGreaterThan(-1);
    expect(claimSlot).toBeGreaterThan(beforeSuspend);
    expect(pause).toBeGreaterThan(beforeSuspend);
    expect(wait).toBeGreaterThan(pause);
    expect(resume).toBeGreaterThan(wait);
    expect(taskSource).toMatch(/beforeSuspend:[\s\S]*releaseFreeRunLockOnce/);
    expect(capacity).toBeGreaterThan(-1);
    expect(reacquire).toBeGreaterThan(capacity);
    expect(cost).toBeGreaterThan(reacquire);
  });

  it("rechecks the free monthly cap when a free run takes its lock back without an approval", () => {
    const keepLock = findRequiredSource("const keepFreeRunLock");
    const callbackStart = findRequiredSource(
      "reacquire: async () =>",
      keepLock,
    );
    const callbackEnd = findRequiredSource("stopRun:", callbackStart);
    const callback = taskSource.slice(callbackStart, callbackEnd);
    const reacquire = callback.indexOf("await acquireFreeRunConcurrencyLock(");
    const cost = callback.indexOf("await checkFreeMonthlyCostLimit(");

    expect(reacquire).toBeGreaterThan(-1);
    expect(cost).toBeGreaterThan(reacquire);
  });

  it("releases the free concurrency lock from the outer task cleanup", () => {
    const cleanupAnchor = taskSource.indexOf(
      "runtimeSettlementWatchdog?.dispose()",
    );
    const outerFinally = taskSource.lastIndexOf("} finally {", cleanupAnchor);
    const cleanupEnd = taskSource.indexOf(
      "runCleanupMap.delete(ctx.run.id)",
      cleanupAnchor,
    );
    const outerCleanupSource = taskSource.slice(outerFinally, cleanupEnd);

    expect(outerFinally).toBeGreaterThan(-1);
    expect(cleanupEnd).toBeGreaterThan(cleanupAnchor);
    expect(outerCleanupSource).toContain(
      'await releaseFreeRunLockBestEffort("outer_finally")',
    );
  });

  it("keeps failed lock releases retryable without replacing run errors", () => {
    expect(taskSource).toMatch(
      /releaseFreeRunLockPromise = release\(\)[\s\S]*releaseFreeRunLock = undefined[\s\S]*\.finally\(\(\) => \{[\s\S]*releaseFreeRunLockPromise = undefined/,
    );
    expect(taskSource).toContain(
      'await releaseFreeRunLockBestEffort("outer_catch")',
    );
  });

  it("releases the free concurrency lock from Trigger cancellation cleanup", () => {
    const onCancelStart = taskSource.indexOf("onCancel: async");
    const runStart = taskSource.indexOf("run: async", onCancelStart);
    const onCancelSource = taskSource.slice(onCancelStart, runStart);

    expect(onCancelStart).toBeGreaterThan(-1);
    expect(runStart).toBeGreaterThan(onCancelStart);
    expect(onCancelSource).toContain("await cleanup.releaseFreeRunLock()");
  });

  it("checks fresh suspension, ownership, model, and billing state", () => {
    expect(taskSource).toMatch(
      /verifyAgentToolApprovalInputAuthorization\([\s\S]*assertUserCanMakeCostIncurringRequest\(userId\)/,
    );
    expect(taskSource).toMatch(
      /getChatStatusForBackend\(\{ id: chatId \}\)[\s\S]*active_trigger_run_id !== ctx\.run\.id[\s\S]*active_agent_approval_session_id/,
    );
    expect(taskSource).toMatch(
      /buildExtraUsageConfig\([\s\S]*failClosedOnLookupError: true/,
    );
    expect(taskSource).toMatch(
      /normalizeMaxModelForSubscription\([\s\S]*currentlyAllowedModel !== selectedModelOverride/,
    );
    expect(taskSource).toMatch(/await checkRateLimitCapacity\(/);
    expect(taskSource).toMatch(
      /getCurrentAgentEntitlementContext\([\s\S]*currentEntitlement\.subscription !== subscription[\s\S]*currentEntitlement\.organizationId !== organizationId/,
    );
  });

  it("routes an unavailable Auto review entitlement lookup to durable human approval", () => {
    const autoApproveBranch = findRequiredSource(
      'if (decision.verdict === "approve")',
    );
    const revalidateCall = findRequiredSource(
      "await revalidateAfterAutoReview",
      autoApproveBranch,
    );
    const catchStart = findRequiredSource("} catch (error) {", revalidateCall);
    const unavailableBranch = findRequiredSource(
      "AgentAutoReviewEntitlementRevalidationUnavailableError",
      catchStart,
    );
    const denyBranch = findRequiredSource("} else {", unavailableBranch);
    const postCatchApproveCheck = findRequiredSource(
      'if (autoReviewDecision?.verdict === "approve")',
      denyBranch,
    );
    const unavailableSource = taskSource.slice(unavailableBranch, denyBranch);
    const catchSource = taskSource.slice(catchStart, postCatchApproveCheck);
    const approvalSessionCheck = findRequiredSource(
      "if (!approvalSessionId)",
      postCatchApproveCheck,
    );
    const markPending = findRequiredSource(
      "const slotClaim = await claimApprovalSlot(",
      approvalSessionCheck,
    );
    const waitForApproval = findRequiredSource(
      "await waitForApprovalInput",
      markPending,
    );

    expect(unavailableSource).toMatch(
      /verdict: "ask_user"[\s\S]*failureClass: "provider_error"/,
    );
    expect(unavailableSource).not.toMatch(/return \{/);
    expect(catchSource).not.toMatch(/onPostWaitAuthorizationDenied\(\)/);
    expect(markPending).toBeGreaterThan(approvalSessionCheck);
    expect(waitForApproval).toBeGreaterThan(markPending);
  });

  it("denies a changed Auto review authorization without aborting the Agent run", () => {
    const autoApproveBranch = findRequiredSource(
      'if (decision.verdict === "approve")',
    );
    const revalidateCall = findRequiredSource(
      "await revalidateAfterAutoReview",
      autoApproveBranch,
    );
    const catchStart = findRequiredSource("} catch (error) {", revalidateCall);
    const unavailableBranch = findRequiredSource(
      "AgentAutoReviewEntitlementRevalidationUnavailableError",
      catchStart,
    );
    const denyBranch = findRequiredSource("} else {", unavailableBranch);
    const postCatchApproveCheck = findRequiredSource(
      'if (autoReviewDecision?.verdict === "approve")',
      denyBranch,
    );
    const denySource = taskSource.slice(denyBranch, postCatchApproveCheck);

    expect(denySource).toMatch(/authorization_denied/);
    expect(denySource).toMatch(
      /return \{[\s\S]*approved: false[\s\S]*APPROVAL_AUTHORIZATION_DENIED_REASON/,
    );
    expect(denySource).not.toMatch(/onPostWaitAuthorizationDenied\(\)/);
  });
});
