jest.mock("server-only", () => ({}));

const mockIdempotencyCreate = jest.fn(async () => "idem-key");
const mockTasksTrigger = jest.fn(async () => ({ id: "run_child" }));
jest.mock("@trigger.dev/sdk", () => ({
  idempotencyKeys: {
    create: (...args: unknown[]) => mockIdempotencyCreate(...args),
  },
  tasks: { trigger: (...args: unknown[]) => mockTasksTrigger(...args) },
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
  wait: { for: jest.fn() },
}));

const mockConvexMutation = jest.fn();
const mockConvexQuery = jest.fn();
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({
    mutation: (...args: unknown[]) => mockConvexMutation(...args),
    query: (...args: unknown[]) => mockConvexQuery(...args),
  }),
  getConvexUrl: () => "https://convex.test",
}));

const mockGetSandboxWithFallbackGuard = jest.fn(async () => ({
  sandbox: { sandboxId: "sbx_123" },
}));
jest.mock("@/lib/ai/tools/utils/sandbox-fallback", () => ({
  getSandboxWithFallbackGuard: (...args: unknown[]) =>
    mockGetSandboxWithFallbackGuard(...args),
}));

jest.mock("@/lib/ai/subagents/sandbox-identity", () => ({
  getSubagentSandboxIdentity: () => "e2b:sbx_123",
}));

jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: jest.fn(), info: jest.fn(), warn: jest.fn() },
}));

jest.mock("@/lib/analytics/subagents", () => ({
  captureSubagentLifecycleEvent: jest.fn(),
  captureSubagentTerminalOutcome: jest.fn(),
  subagentCancelRequestedEventUuid: () => "uuid-cancel",
  subagentCreateAttemptEventUuid: () => "uuid-attempt",
  subagentCreateFailureEventUuid: () => "uuid-fail",
  subagentOperationEventUuid: () => "uuid-op",
  subagentResultClaimedEventUuid: () => "uuid-claim",
}));

import {
  createContinueAgentTool,
  createDelegateTaskTool,
  createWaitForAgentsTool,
} from "../subagent-tools";
import { SUBAGENT_PAID_TEXT_MODEL } from "@/lib/ai/subagents/model-routing";
import { DEEPSEEK_FLASH_LATEST_MODEL_KEY } from "@/lib/experiments/paid-deepseek-1017";
import type { ToolContext } from "@/types";

const makeToolContext = (): ToolContext =>
  ({
    userID: "user-1",
    chatId: "chat-1",
    triggerRunId: "run_parent_1",
    assistantMessageId: "msg_parent_1",
    userLocation: { country: "US" },
    writer: { write: jest.fn() },
    sandboxManager: {},
  }) as unknown as ToolContext;

describe("delegate_task and continue_agent model and override forwarding", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("downgrades a low-complexity Max child to paid DeepSeek and omits hackerai-max override", async () => {
    mockConvexMutation.mockResolvedValueOnce({
      outcome: "created",
      subagentId: "sa_low_max",
      status: "queued",
    });
    mockConvexQuery.mockResolvedValueOnce({
      subagent_id: "sa_low_max",
      parent_message_id: "msg_parent_1",
      name: "Recon helper",
      status: "queued",
      selected_model: SUBAGENT_PAID_TEXT_MODEL,
    });

    const delegateTool = createDelegateTaskTool(makeToolContext(), {
      onBeforeReserve: jest.fn(),
      organizationId: "org_1",
      sandboxPreference: "e2b",
      permissionMode: "auto_review",
      subscription: "ultra",
      parentModel: "model-grok-4.6-bedrock",
      parentSelectedModel: "hackerai-max",
      billingPolicy: "extra_only",
      triggerRegion: "us-east-1",
      approvalSessionId: "approval_1",
    });

    const result = await delegateTool.execute!(
      {
        name: "Recon helper",
        task: "Check robots.txt and sitemap endpoints",
        success_criteria: ["List discovered endpoints"],
        inherit_context: false,
        context_refs: [{ kind: "sandbox_file", path: "/tmp/scope.txt" }],
        skills: null,
        capabilities: ["terminal"],
        complexity: "low",
        expected_duration_minutes: 3,
        output_kind: "research_notes",
      },
      { toolCallId: "tc_1", messages: [] },
    );

    expect(result).toMatchObject({ success: true });
    expect(mockConvexMutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        selectedModel: SUBAGENT_PAID_TEXT_MODEL,
        taskComplexity: "low",
        capabilityBundles: ["terminal"],
        expectedDurationMinutes: 3,
        outputKind: "research_notes",
        billingPolicy: "extra_only",
        approvalSessionId: "approval_1",
      }),
    );
    const reserveArgs = mockConvexMutation.mock.calls[0]?.[1] as Record<
      string,
      unknown
    >;
    expect(reserveArgs).not.toHaveProperty("selectedModelOverride");

    const triggerPayload = mockTasksTrigger.mock.calls[0]?.[1] as Record<
      string,
      unknown
    >;
    expect(triggerPayload).not.toHaveProperty("selectedModelOverride");
  });

  it("does not apply a duplicate call's Max override onto a reused queued low-complexity DeepSeek child", async () => {
    mockConvexMutation.mockResolvedValueOnce({
      outcome: "existing",
      subagentId: "sa_low_max",
      status: "queued",
    });
    mockConvexQuery.mockResolvedValueOnce({
      subagent_id: "sa_low_max",
      parent_message_id: "msg_parent_1",
      name: "Recon helper",
      status: "queued",
      selected_model: SUBAGENT_PAID_TEXT_MODEL,
    });

    const delegateTool = createDelegateTaskTool(makeToolContext(), {
      onBeforeReserve: jest.fn(),
      sandboxPreference: "e2b",
      permissionMode: "auto_review",
      subscription: "ultra",
      parentModel: "model-grok-4.6-bedrock",
      parentSelectedModel: "hackerai-max",
      billingPolicy: "extra_only",
      triggerRegion: "us-east-1",
    });

    const result = await delegateTool.execute!(
      {
        name: "Recon helper",
        task: "Check robots.txt and sitemap endpoints",
        success_criteria: ["List discovered endpoints"],
        inherit_context: false,
        context_refs: null,
        skills: null,
        capabilities: ["terminal"],
        complexity: "medium",
        expected_duration_minutes: 5,
        output_kind: "research_notes",
      },
      { toolCallId: "tc_dup_1", messages: [] },
    );

    expect(result).toMatchObject({ success: true });
    const triggerPayload = mockTasksTrigger.mock.calls[0]?.[1] as Record<
      string,
      unknown
    >;
    expect(triggerPayload).not.toHaveProperty("selectedModelOverride");
  });

  it("forwards hackerai-fast override on reservation and trigger payload, retrying cleanly on Convex deploy skew", async () => {
    mockConvexMutation
      .mockRejectedValueOnce(
        new Error(
          "ArgumentValidationError: Object contains extra field `autoReviewHistoryChars`.",
        ),
      )
      .mockRejectedValueOnce(
        new Error(
          "ArgumentValidationError: Object contains extra field `selectedModelOverride`.",
        ),
      )
      .mockResolvedValueOnce({
        outcome: "created",
        subagentId: "sa_fast_1",
        status: "queued",
      });
    mockConvexQuery.mockResolvedValueOnce({
      subagent_id: "sa_fast_1",
      parent_message_id: "msg_parent_1",
      name: "Fast check",
      status: "queued",
      selected_model: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
    });

    const delegateTool = createDelegateTaskTool(makeToolContext(), {
      onBeforeReserve: jest.fn(),
      sandboxPreference: "e2b",
      permissionMode: "full_access",
      subscription: "pro",
      parentModel: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
      parentSelectedModel: "hackerai-fast",
      billingPolicy: "included_or_extra",
      triggerRegion: "us-east-1",
      autoReviewHistoryChars: 26,
    });

    const result = await delegateTool.execute!(
      {
        name: "Fast check",
        task: "Verify header values",
        success_criteria: [],
        inherit_context: true,
        context_refs: null,
        skills: null,
        capabilities: ["code_read"],
        complexity: "medium",
        expected_duration_minutes: 5,
        output_kind: "answer",
      },
      { toolCallId: "tc_2", messages: [] },
    );

    expect(result).toMatchObject({ success: true });
    expect(mockConvexMutation).toHaveBeenCalledTimes(3);
    expect(mockConvexMutation.mock.calls[0]?.[1]).toEqual(
      expect.objectContaining({
        selectedModel: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
        selectedModelOverride: "hackerai-fast",
        autoReviewHistoryChars: 26,
      }),
    );
    expect(mockConvexMutation.mock.calls[1]?.[1]).not.toHaveProperty(
      "autoReviewHistoryChars",
    );
    expect(mockConvexMutation.mock.calls[2]?.[1]).not.toHaveProperty(
      "selectedModelOverride",
    );
    expect(mockTasksTrigger).toHaveBeenCalledWith(
      "hackerai-subagent",
      expect.objectContaining({
        subagentId: "sa_fast_1",
        selectedModelOverride: "hackerai-fast",
      }),
      expect.anything(),
    );
  });

  it("creates no child when the run stops while the user's messages are read", async () => {
    const controller = new AbortController();
    const onBeforeReserve = jest.fn();
    const delegateTool = createDelegateTaskTool(makeToolContext(), {
      onBeforeReserve,
      sandboxPreference: "e2b",
      permissionMode: "auto_review",
      subscription: "pro",
      parentModel: "model-test",
      billingPolicy: "included_or_extra",
      triggerRegion: "us-east-1",
      readAutoReviewAuthorizationContext: async () => {
        controller.abort();
        return { text: "Test app.example.test.", complete: true };
      },
    });

    const result = await delegateTool.execute!(
      {
        name: "Recon helper",
        task: "Check robots.txt",
        success_criteria: [],
        inherit_context: false,
        context_refs: null,
        skills: null,
        capabilities: ["terminal"],
        complexity: "low",
        expected_duration_minutes: 3,
        output_kind: "answer",
      },
      {
        toolCallId: "tc_stopped",
        messages: [],
        abortSignal: controller.signal,
      },
    );

    expect(result).toMatchObject({ success: false });
    expect(onBeforeReserve).not.toHaveBeenCalled();
    expect(mockConvexMutation).not.toHaveBeenCalled();
    expect(mockTasksTrigger).not.toHaveBeenCalled();
  });

  it("does not acquire a sandbox or reserve a child while a dependency is active", async () => {
    const dependencyId = "sa_dependency0000000001";
    mockConvexQuery
      .mockResolvedValueOnce([
        {
          subagent_id: dependencyId,
          status: "in_progress",
          dependency_ids: [],
          dependencies: [],
          refs: [],
          claims: [],
          assessed_scope: [],
          unassessed_scope: [],
          artifacts: [],
          created_at: 1,
          updated_at: 1,
        },
      ])
      .mockResolvedValueOnce([
        { subagent_id: dependencyId, status: "running" },
      ]);

    const delegateTool = createDelegateTaskTool(makeToolContext(), {
      onBeforeReserve: jest.fn(),
      sandboxPreference: "e2b",
      permissionMode: "auto_review",
      subscription: "pro",
      parentModel: "model-test",
      billingPolicy: "included_or_extra",
      triggerRegion: "us-east-1",
    });

    const result = await delegateTool.execute!(
      {
        name: "Dependent task",
        task: "Wait for the first task",
        success_criteria: ["Run after the dependency completes"],
        inherit_context: false,
        context_refs: null,
        skills: null,
        capabilities: ["code_read"],
        complexity: "low",
        expected_duration_minutes: 3,
        output_kind: "answer",
        dependency_ids: [dependencyId],
      },
      { toolCallId: "tc_dependency_gate", messages: [] },
    );

    expect(result).toMatchObject({
      success: false,
      waiting_dependencies: [dependencyId],
      error:
        "No child was created because its dependencies are still active. Wait for them with wait_for_agents, then call delegate_task again.",
    });
    expect(mockGetSandboxWithFallbackGuard).not.toHaveBeenCalled();
    expect(mockConvexMutation).not.toHaveBeenCalled();
    expect(mockTasksTrigger).not.toHaveBeenCalled();
  });

  it("reports blocked dependencies as terminal failures instead of waiting", async () => {
    const dependencyId = "sa_dependency0000000001";
    mockConvexQuery
      .mockResolvedValueOnce([
        {
          subagent_id: dependencyId,
          status: "blocked",
          dependency_ids: [],
          dependencies: [],
          refs: [],
          claims: [],
          assessed_scope: [],
          unassessed_scope: [],
          artifacts: [],
          created_at: 1,
          updated_at: 1,
        },
      ])
      .mockResolvedValueOnce([{ subagent_id: dependencyId, status: "failed" }]);

    const delegateTool = createDelegateTaskTool(makeToolContext(), {
      onBeforeReserve: jest.fn(),
      sandboxPreference: "e2b",
      permissionMode: "auto_review",
      subscription: "pro",
      parentModel: "model-test",
      billingPolicy: "included_or_extra",
      triggerRegion: "us-east-1",
    });

    const result = await delegateTool.execute!(
      {
        name: "Dependent task",
        task: "Do not run after a failed dependency",
        success_criteria: ["Return the blocked state"],
        inherit_context: false,
        context_refs: null,
        skills: null,
        capabilities: ["code_read"],
        complexity: "low",
        expected_duration_minutes: 3,
        output_kind: "answer",
        dependency_ids: [dependencyId],
      },
      { toolCallId: "tc_dependency_blocked", messages: [] },
    );

    expect(result).toMatchObject({
      success: false,
      blocked_dependencies: [dependencyId],
      error:
        "The task cannot start because one or more declared dependencies are blocked.",
    });
    expect(mockGetSandboxWithFallbackGuard).not.toHaveBeenCalled();
    expect(mockConvexMutation).not.toHaveBeenCalled();
    expect(mockTasksTrigger).not.toHaveBeenCalled();
  });

  it("normalizes completed dependency handles before durable reservation", async () => {
    const dependencyId = "sa_dependency0000000001";
    const dependencyHandle = "sa_dependen";
    mockConvexQuery
      .mockResolvedValueOnce([
        {
          subagent_id: dependencyId,
          status: "completed",
          dependency_ids: [],
          dependencies: [],
          refs: [],
          claims: [],
          assessed_scope: [],
          unassessed_scope: [],
          artifacts: [],
          created_at: 1,
          updated_at: 2,
        },
      ])
      .mockResolvedValueOnce([
        { subagent_id: dependencyId, status: "completed" },
      ])
      .mockResolvedValueOnce({
        subagent_id: "sa_dependent0000000002",
        parent_message_id: "msg_parent_1",
        name: "Dependent task",
        status: "queued",
        selected_model: "model-test",
      });
    mockConvexMutation.mockResolvedValueOnce({
      outcome: "created",
      subagentId: "sa_dependent0000000002",
      status: "queued",
    });

    const delegateTool = createDelegateTaskTool(makeToolContext(), {
      onBeforeReserve: jest.fn(),
      sandboxPreference: "e2b",
      permissionMode: "auto_review",
      subscription: "pro",
      parentModel: "model-test",
      billingPolicy: "included_or_extra",
      triggerRegion: "us-east-1",
    });

    const result = await delegateTool.execute!(
      {
        name: "Dependent task",
        task: "Summarize the first task",
        success_criteria: ["Return a concise summary"],
        inherit_context: false,
        context_refs: null,
        skills: null,
        capabilities: ["code_read"],
        complexity: "low",
        expected_duration_minutes: 3,
        output_kind: "answer",
        dependency_ids: [dependencyHandle],
      },
      { toolCallId: "tc_dependency_ready", messages: [] },
    );

    expect(result).toMatchObject({ success: true });
    expect(mockConvexMutation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ dependencyIds: [dependencyId] }),
    );
    expect(mockGetSandboxWithFallbackGuard).toHaveBeenCalled();
    expect(mockTasksTrigger).toHaveBeenCalled();
  });

  it("preserves stored selected_model_override on continue_agent", async () => {
    mockConvexMutation.mockResolvedValueOnce({
      outcome: "resumed",
      subagentId: "sa_pro_1",
    });
    mockConvexQuery.mockResolvedValueOnce({
      subagent_id: "sa_pro_1",
      parent_message_id: "msg_parent_1",
      name: "Pro worker",
      status: "queued",
      subscription: "pro",
      selected_model: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
      selected_model_override: "hackerai-pro",
      task_complexity: "high",
      continuation_count: 1,
    });

    const continueTool = createContinueAgentTool(makeToolContext(), {
      sandboxPreference: "e2b",
      permissionMode: "full_access",
      subscription: "pro",
      parentModel: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
      parentSelectedModel: "hackerai-pro",
      billingPolicy: "included_or_extra",
      triggerRegion: "us-east-1",
    });

    const result = await continueTool.execute!(
      {
        target_agent_id: "sa_pro_1",
        follow_up: "Re-test with the refreshed cookie",
      },
      { toolCallId: "tc_3", messages: [] },
    );

    expect(result).toMatchObject({ success: true });
    expect(mockTasksTrigger).toHaveBeenCalledWith(
      "hackerai-subagent",
      expect.objectContaining({
        subagentId: "sa_pro_1",
        selectedModelOverride: "hackerai-pro",
      }),
      expect.anything(),
    );
  });
});

describe("wait_for_agents after an independent check of a finding", () => {
  const waitForCheck = async (findingCheck?: Record<string, unknown>) => {
    mockConvexMutation.mockResolvedValueOnce([]).mockResolvedValueOnce({
      terminal: {
        subagent_id: "sa_check_1",
        parent_message_id: "msg_parent_1",
        profile: "security_validation",
        name: "Independent check",
        status: "completed",
        structured_result: {
          verdict: "confirmed",
          confidence: "high",
          summary: "Account A read account B's invoice.",
          evidence_refs: ["/tmp/check/pair.txt"],
          limitations: [],
          recommended_severity: "high",
        },
      },
      ...(findingCheck && { findingCheck }),
      active: [],
      unmatchedTargetAgentIds: [],
      pendingDeliveryCount: 1,
    });
    return createWaitForAgentsTool(makeToolContext()).execute!(
      { reason: "Wait for the check", timeout_seconds: 30 },
      { toolCallId: "tc_wait", messages: [] },
    );
  };

  it.each([
    [
      { status: "inconclusive", reason: "evidence_unverified" },
      "inconclusive",
      "Inconclusive",
      /could not be verified/,
    ],
    [
      { status: "confirmed", outdated: true },
      "confirmed",
      "Outdated",
      /edited after this check started/,
    ],
    [
      { status: "not_checked", reason: "result_unreadable" },
      null,
      "Not checked",
      /ended before it had a result/,
    ],
  ])(
    "reports what the finding shows for %j",
    async (check, verdict, result, reason) => {
      await expect(
        waitForCheck({ outdated: false, ...check }),
      ).resolves.toMatchObject({
        result: { verdict, summary: "Account A read account B's invoice." },
        shown_on_finding: { result, reason: expect.stringMatching(reason) },
      });
    },
  );

  it("passes on the submitted verdict while the backend does not send the saved one", async () => {
    const output = await waitForCheck();
    expect(output).toMatchObject({ result: { verdict: "confirmed" } });
    expect(output).not.toHaveProperty("shown_on_finding");
  });
});
