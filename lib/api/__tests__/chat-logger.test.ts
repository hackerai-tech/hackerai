import { rethrowBrowserHandoffReadError } from "@/lib/ai/browser-handoff/read-error";
import {
  agentRunEventUuid,
  createAgentRunReporting,
} from "@/lib/analytics/agent-run-reporting";
import type { PruneReplay } from "@/lib/chat/compaction/prune-replay";
import { LocalConnectionLostError } from "@/lib/chat/local-connection-stop";
import { describe, expect, it, jest } from "@jest/globals";
import fs from "fs";
import path from "path";
import vm from "vm";
import ts from "typescript";

(globalThis as any).Request = class Request {};
(globalThis as any).Response = class Response {};
(globalThis as any).Headers = class Headers {};

const {
  captureAgentBudgetAbort,
  createChatLogger,
  captureAgentCompletionAnalytics,
  captureAgentRun,
  captureToolCalls,
  captureIncompleteUsageCost,
  captureUsageCost,
  captureUsageSettlement,
  isUsageSettlementSuccessSampled,
  isAgentPerformanceLogSampled,
  resolveAgentAbortSource,
} = require("../chat-logger");
const { ChatSDKError } = require("../../errors");
const { phLogger } = require("../../posthog/server");

it.each(["/api/chat", "/api/agent"])(
  "removes standalone provider keys from %s error diagnostics",
  (endpoint) => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const phErrorSpy = jest
      .spyOn(phLogger, "error")
      .mockImplementation(() => {});
    try {
      const key = "sk-proj-SYNTHETIC_provider_key_with-underscores_012345";
      const error = Object.assign(
        new Error(`Provider rejected '${key}'`, {
          cause: new Error(`Configuration contains ${key}`),
        }),
        { statusCode: 401 },
      );
      const chatLogger = createChatLogger({
        chatId: "redaction-fixture",
        endpoint,
      });
      chatLogger.recordProviderError(error, { model: "test/model" });
      chatLogger.emitUnexpectedError(error);

      expect(errorSpy).toHaveBeenCalled();
      expect(logSpy).toHaveBeenCalled();
      expect(phErrorSpy).toHaveBeenCalled();
      // Error properties are non-enumerable, including nested exception causes.
      const serialized = JSON.stringify(
        [errorSpy.mock.calls, logSpy.mock.calls, phErrorSpy.mock.calls],
        (_name, value) =>
          value instanceof Error
            ? {
                ...value,
                name: value.name,
                message: value.message,
                stack: value.stack,
                cause: value.cause,
              }
            : value,
      );
      expect(serialized).not.toContain(key);
      expect(serialized).not.toContain("SYNTHETIC_provider_key");
      expect(serialized).toContain("[Redacted]");
      expect(serialized).toContain("401");
      expect(error.message).toContain(key);
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
      phErrorSpy.mockRestore();
    }
  },
);

it("correlates provider errors and final outcomes to distinct Agent runs in one chat", () => {
  const source = ts.createSourceFile(
    "agent-long.ts",
    fs.readFileSync(
      path.resolve(__dirname, "../../../trigger/agent-long.ts"),
      "utf8",
    ),
    ts.ScriptTarget.Latest,
    true,
  );
  const initializers: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "createChatLogger"
    ) {
      initializers.push(node);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  expect(initializers).toHaveLength(1);

  const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
  const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
  const phErrorSpy = jest.spyOn(phLogger, "error").mockImplementation(() => {});
  const runIds = ["run_first", "run_second"];
  try {
    for (const id of runIds) {
      // Execute the real caller's initializer and logger, without importing
      // the task's external services or mocking its diagnostic behavior.
      const chatLogger = vm.runInNewContext(initializers[0].getText(source), {
        createChatLogger,
        chatId: "shared-chat",
        endpoint: "/api/agent",
        ctx: { run: { id } },
      });
      chatLogger.recordProviderError(
        Object.assign(new Error("Invalid provider request"), {
          statusCode: 400,
        }),
        { mode: "agent", model: "model-inference-cyber" },
      );
      chatLogger.emitSuccess({
        finishReason: "stop",
        wasAborted: false,
        wasPreemptiveTimeout: false,
        hadSummarization: false,
      });
    }

    expect(
      phErrorSpy.mock.calls.map(([, fields]) => fields.request_id),
    ).toEqual(runIds);
    expect(phErrorSpy.mock.calls.map(([, fields]) => fields.chatId)).toEqual([
      "shared-chat",
      "shared-chat",
    ]);
    expect(
      logSpy.mock.calls.map(([entry]) => JSON.parse(String(entry)).request_id),
    ).toEqual(runIds);
  } finally {
    errorSpy.mockRestore();
    logSpy.mockRestore();
    phErrorSpy.mockRestore();
  }
});

it("emits the complete model history in the final request event", () => {
  const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
  try {
    const chatLogger = createChatLogger({
      chatId: "history",
      endpoint: "/api/agent-long",
    });
    chatLogger.setChat(
      {
        messageCount: 1,
        estimatedInputTokens: 100,
        isNewChat: true,
        notesEnabled: false,
      },
      "model-inference-cyber",
    );
    const first = {
      timestamp: "2026-09-16T16:57:49.280Z",
      generation_step: 1,
      configured: "model-inference-cyber",
      requested: "deepseek-v4.1-flash-1017-cyber",
      actual: "deepseek-v4.1-flash-1017-cyber",
      provider: "inference.chat",
      outcome: "pending",
    };
    chatLogger.recordProviderModelCall(first);
    first.outcome = "completed";
    chatLogger.recordProviderModelCall({
      ...first,
      generation_step: 2,
      configured: "baseline",
      requested: "deepseek/requested",
      actual: "deepseek/served",
      provider: "openrouter",
      upstream_provider: "DeepInfra",
    });
    chatLogger.setStreamResponse(
      "deepseek/served",
      { inputTokens: 100, outputTokens: 1 },
      { provider_name: "DeepInfra" },
    );
    chatLogger.emitSuccess({
      finishReason: "stop",
      wasAborted: false,
      wasPreemptiveTimeout: false,
      hadSummarization: false,
    });
    const event = JSON.parse(String(logSpy.mock.calls[0][0]));
    expect(event.model.history).toEqual([
      expect.objectContaining({
        call_index: 1,
        provider: "inference.chat",
        actual: "deepseek-v4.1-flash-1017-cyber",
        outcome: "completed",
      }),
      expect.objectContaining({
        call_index: 2,
        provider: "openrouter",
        upstream_provider: "DeepInfra",
        actual: "deepseek/served",
        outcome: "completed",
      }),
    ]);
    expect(event.model.actual).toBe("deepseek/served");
  } finally {
    logSpy.mockRestore();
  }
});

describe("captureToolCalls", () => {
  it("aggregates all tool calls into one anonymous PostHog event", () => {
    const capture = jest.fn();
    const posthog = { capture };
    const chatLogger = {
      getToolCalls: () => [
        { name: "run_terminal_cmd", sandbox_type: "cloud" },
        { name: "run_terminal_cmd", sandbox_type: "cloud" },
        { name: "open_url" },
        { name: "run_terminal_cmd", sandbox_type: "remote-connection" },
      ],
    };

    captureToolCalls({
      posthog: posthog as any,
      chatLogger: chatLogger as any,
      userId: "user_123",
      mode: "agent",
    });

    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture).toHaveBeenCalledWith({
      distinctId: "user_123",
      event: "hackerai-tool_usage",
      properties: {
        mode: "agent",
        toolCountsByName: JSON.stringify({ run_terminal_cmd: 3, open_url: 1 }),
        totalCount: 4,
        distinctToolCount: 2,
        tool_usage_event_version: 2,
        $process_person_profile: false,
      },
    });
  });

  it("does nothing when there are no recorded tool calls", () => {
    const capture = jest.fn();

    captureToolCalls({
      posthog: { capture } as any,
      chatLogger: { getToolCalls: () => [] } as any,
      userId: "user_123",
      mode: "agent",
    });

    expect(capture).not.toHaveBeenCalled();
  });

  it("correlates aggregate tool counts with the durable Agent run", () => {
    const capture = jest.fn();
    captureToolCalls({
      posthog: { capture },
      chatLogger: { getToolCalls: () => [{ name: "run_terminal_cmd" }] },
      userId: "user_123",
      mode: "agent",
      triggerRunId: "run_test",
    });
    expect(capture).toHaveBeenCalledWith(
      expect.objectContaining({
        properties: expect.objectContaining({
          trigger_run_id: "run_test",
          totalCount: 1,
        }),
      }),
    );
  });
});

describe("captureAgentRun", () => {
  it.each(
    (["agent_model_context_v1", "agent_pro_context_v1"] as const).flatMap(
      (flag) =>
        (["control", "test"] as const).map((variant) => ({ flag, variant })),
    ),
  )(
    "attributes the normal run outcome to $flag $variant",
    ({ flag, variant }) => {
      const capture = jest.fn();
      captureAgentCompletionAnalytics({
        posthog: { capture } as any,
        userId: "user",
        chatId: "chat",
        endpoint: "/api/agent",
        mode: "agent",
        subscription: "pro",
        sandboxInfo: null,
        outcome: "success",
        hasResponseContent: true,
        chatLogger: undefined,
        selectedModel: "model-glm-5.3",
        configuredModelId: "z-ai/glm-5.3",
        abliteratedProviderSummary: undefined,
        agentModelContextVariant: variant,
        agentModelContextFlag: flag,
      });
      expect(capture).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "hackerai-agent_run",
          properties: expect.objectContaining({
            [`$feature/${flag}`]: variant,
          }),
        }),
      );
      const outcome = capture.mock.calls.find(
        ([event]) => event.event === "hackerai-agent_run",
      )![0];
      const other =
        flag === "agent_pro_context_v1"
          ? "agent_model_context_v1"
          : "agent_pro_context_v1";
      expect(outcome.properties[`$feature/${other}`]).toBeUndefined();
    },
  );

  it("captures one sanitized agent run event with sandbox type", () => {
    const capture = jest.fn();

    captureAgentRun({
      posthog: { capture } as any,
      userId: "user_123",
      chatId: "chat_123",
      mode: "agent",
      subscription: "pro",
      sandboxInfo: { type: "remote-connection", name: "Work laptop" },
      outcome: "success",
      selectedModel: "agent-model",
      configuredModelId: "deepseek/deepseek-v4-pro",
      agentPermissionMode: "ask_approval",
      responseModel: "deepseek/deepseek-v4-pro",
      fallbackServed: false,
      triggerRunId: "run_123",
      handledToolFailureCount: 2,
      triggerUsageDurationMs: 42_000,
      triggerTotalCostUsd: 0.00714,
      startupTimingVersion: 1,
      routePreTriggerDurationMs: 125,
      triggerTaskStartLatencyMs: 310,
      taskToFirstModelStartMs: 875,
      requestToFirstModelStartMs: 1_310,
      requestToFirstModelChunkMs: 1_725,
      startupCompactionVariant: "glm53_flash_deepseek_v41_glm53_v1",
      startupCompactionFallbackUsed: true,
      startupSubphaseTimingVersion: 1,
      startupSummaryGenerationDurationMs: 600,
      startupTranscriptSavingDurationMs: 400,
      startupSandboxContextDurationMs: 75,
      startupMessageSerializationDurationMs: 25,
      approvalWaitCount: 1,
      approvalWaitDurationMs: 90_000,
      activeModelStreamDurationMs: 30_000,
      activeTerminalWaitDurationMs: 10_000,
      activeSandboxRecoveryDurationMs: 2_000,
      messageCount: 14,
      estimatedInputTokens: 28_000,
      attachmentCount: 3,
      imageAttachmentCount: 2,
      isNewChat: false,
      hadSummarization: true,
      upstreamProvider: "Cloudflare",
      providerErrorProvider: "DeepInfra",
      providerErrorCategory: "timeout",
      providerErrorStatusCode: 504,
      providerRecoveryAttempts: 2,
      providerRecoveryModels: ["model-grok-4.6", "model-ergo-1.0-bedrock"],
      providerRecoverySucceeded: true,
    });

    expect(capture).toHaveBeenCalledWith({
      distinctId: "user_123",
      event: "hackerai-agent_run",
      uuid: agentRunEventUuid("run_123", "hackerai-agent_run"),
      properties: {
        finish_reason: "unknown",
        run_metadata_version: 1,
        is_auto_continue: null,
        mode: "agent",
        subscription: "pro",
        subscription_tier: "pro",
        chat_id: "chat_123",
        outcome: "success",
        selected_model: "agent-model",
        configured_model: "deepseek/deepseek-v4-pro",
        agent_permission_mode: "ask_approval",
        trigger_run_id: "run_123",
        handled_tool_failure_count: 2,
        trigger_usage_duration_ms: 42_000,
        trigger_total_cost_usd: 0.00714,
        startup_timing_version: 1,
        route_pre_trigger_duration_ms: 125,
        trigger_task_start_latency_ms: 310,
        task_to_first_model_start_ms: 875,
        request_to_first_model_start_ms: 1_310,
        request_to_first_model_chunk_ms: 1_725,
        startup_subphase_timing_version: 1,
        startup_compaction_variant: "glm53_flash_deepseek_v41_glm53_v1",
        startup_compaction_fallback_used: true,
        startup_summary_generation_duration_ms: 600,
        startup_transcript_saving_duration_ms: 400,
        startup_sandbox_context_duration_ms: 75,
        startup_message_serialization_duration_ms: 25,
        approval_wait_count: 1,
        approval_wait_duration_ms: 90_000,
        active_model_stream_duration_ms: 30_000,
        active_terminal_wait_duration_ms: 10_000,
        active_sandbox_recovery_duration_ms: 2_000,
        performance_diagnostics_version: 1,
        initial_delay_phase: "pre_model",
        initial_delay_phase_duration_ms: 875,
        provider_first_chunk_duration_ms: 415,
        primary_runtime_phase: "approval_wait",
        primary_runtime_phase_duration_ms: 90_000,
        accounted_runtime_duration_ms: 132_875,
        unattributed_runtime_duration_ms: 0,
        first_output_slow: false,
        runtime_slow: false,
        message_count: 14,
        estimated_input_tokens: 28_000,
        attachment_count: 3,
        image_attachment_count: 2,
        is_new_chat: false,
        had_summarization: true,
        upstream_provider: "Cloudflare",
        provider_error_provider: "DeepInfra",
        provider_error_category: "timeout",
        provider_error_status_code: 504,
        provider_recovery_attempts: 2,
        provider_recovery_models: ["model-grok-4.6", "model-ergo-1.0-bedrock"],
        provider_recovery_succeeded: true,
        response_model: "deepseek/deepseek-v4-pro",
        fallback_served: false,
        sandbox_type: "remote-connection",
      },
    });
  });

  it("preserves zero-valued Trigger timing fields", () => {
    const capture = jest.fn();

    captureAgentRun({
      posthog: { capture } as any,
      userId: "user_123",
      chatId: "chat_123",
      mode: "agent",
      subscription: "pro",
      sandboxInfo: null,
      outcome: "success",
      selectedModel: "agent-model",
      configuredModelId: "x-ai/grok-4.6",
      triggerRunId: "run_zero",
      triggerUsageDurationMs: 0,
      triggerTotalCostUsd: 0,
      startupTimingVersion: 1,
      routePreTriggerDurationMs: 0,
      triggerTaskStartLatencyMs: 0,
      taskToFirstModelStartMs: 0,
      requestToFirstModelStartMs: 0,
      requestToFirstModelChunkMs: 0,
      approvalWaitCount: 0,
      approvalWaitDurationMs: 0,
      activeModelStreamDurationMs: 0,
      activeTerminalWaitDurationMs: 0,
      activeSandboxRecoveryDurationMs: 0,
    });

    expect(capture.mock.calls[0][0].properties).toEqual(
      expect.objectContaining({
        trigger_run_id: "run_zero",
        trigger_usage_duration_ms: 0,
        trigger_total_cost_usd: 0,
        startup_timing_version: 1,
        route_pre_trigger_duration_ms: 0,
        trigger_task_start_latency_ms: 0,
        task_to_first_model_start_ms: 0,
        request_to_first_model_start_ms: 0,
        request_to_first_model_chunk_ms: 0,
        approval_wait_count: 0,
        approval_wait_duration_ms: 0,
        active_model_stream_duration_ms: 0,
        active_terminal_wait_duration_ms: 0,
        active_sandbox_recovery_duration_ms: 0,
        performance_diagnostics_version: 1,
        initial_delay_phase: "none",
        primary_runtime_phase: "none",
        first_output_slow: false,
        runtime_slow: false,
      }),
    );
  });

  it("emits a structured warning for a slow run without user content", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});

    try {
      captureAgentRun({
        posthog: null,
        userId: "user_123",
        chatId: "chat_slow",
        mode: "agent",
        subscription: "pro",
        sandboxInfo: { type: "cloud", provider: "e2b" },
        outcome: "success",
        selectedModel: "agent-model",
        configuredModelId: "deepseek/deepseek-v4-pro",
        responseModel: "deepseek/deepseek-v4-pro",
        triggerRunId: "run_72",
        triggerUsageDurationMs: 130_000,
        requestToFirstModelStartMs: 2_000,
        requestToFirstModelChunkMs: 20_000,
        activeModelStreamDurationMs: 100_000,
        activeTerminalWaitDurationMs: 20_000,
        messageCount: 18,
        estimatedInputTokens: 32_000,
        attachmentCount: 1,
        imageAttachmentCount: 1,
        isNewChat: false,
        hadSummarization: false,
        upstreamProvider: "DeepInfra",
      });

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(warnSpy.mock.calls[0][0] as string)).toEqual(
        expect.objectContaining({
          level: "warn",
          message: "Slow agent run detected",
          event: "agent_performance_diagnostic",
          service: "agent-long",
          chat_id: "chat_slow",
          trigger_run_id: "run_72",
          log_sample_rate: 0.01,
          configured_model: "deepseek/deepseek-v4-pro",
          upstream_provider: "DeepInfra",
          trigger_usage_duration_ms: 130_000,
          request_to_first_model_chunk_ms: 20_000,
          active_model_stream_duration_ms: 100_000,
          active_terminal_wait_duration_ms: 20_000,
          first_output_slow: true,
          runtime_slow: true,
          initial_delay_phase: "provider_first_chunk",
          primary_runtime_phase: "model_stream",
          image_attachment_count: 1,
        }),
      );
      expect(warnSpy.mock.calls[0][0]).not.toContain("user_123");
    } finally {
      warnSpy.mockRestore();
    }
  });

  it.each(["success", "aborted", "error"])(
    "retains completion analytics while sampling slow %s logs",
    (outcome) => {
      const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
      const capture = jest.fn();
      try {
        captureAgentRun({
          posthog: { capture } as any,
          userId: "user_123",
          chatId: "chat_slow",
          mode: "agent",
          subscription: "pro",
          sandboxInfo: null,
          outcome,
          selectedModel: "agent-model",
          configuredModelId: "deepseek/deepseek-v4-pro",
          triggerRunId: "run_0",
          requestToFirstModelStartMs: 2_000,
          requestToFirstModelChunkMs: 20_000,
        });

        expect(warnSpy).toHaveBeenCalledTimes(outcome === "error" ? 1 : 0);
        if (outcome === "error") {
          expect(JSON.parse(warnSpy.mock.calls[0][0] as string)).toEqual(
            expect.objectContaining({ log_sample_rate: 1, outcome: "error" }),
          );
        }
        expect(capture).toHaveBeenCalledTimes(1);
        expect(capture).toHaveBeenCalledWith(
          expect.objectContaining({
            event: "hackerai-agent_run",
            properties: expect.objectContaining({
              outcome,
              first_output_slow: true,
              request_to_first_model_chunk_ms: 20_000,
            }),
          }),
        );
      } finally {
        warnSpy.mockRestore();
      }
    },
  );

  it("selects a stable, small sample across representative run IDs", () => {
    const ids = Array.from({ length: 10_000 }, (_, index) => `run_${index}`);
    const sampled = ids.filter(isAgentPerformanceLogSampled);
    expect(sampled.length).toBeGreaterThan(70);
    expect(sampled.length).toBeLessThan(130);
    expect(ids.filter(isAgentPerformanceLogSampled)).toEqual(sampled);
    expect(isAgentPerformanceLogSampled("run_72")).toBe(true);
    expect(isAgentPerformanceLogSampled("run_0")).toBe(false);
  });

  it("captures explicit step-limit and current-run todo measurements", () => {
    const capture = jest.fn();

    captureAgentRun({
      posthog: { capture } as any,
      userId: "user_123",
      chatId: "chat_123",
      mode: "agent",
      subscription: "pro",
      sandboxInfo: null,
      outcome: "success",
      selectedModel: "agent-model",
      configuredModelId: "deepseek/deepseek-v4-pro",
      finishReason: "tool-calls",
      isAutoContinue: true,
      budgetFinishAssignment: true,
      budgetFinishResult: "fallback",
      stepLimitTelemetry: {
        version: 2,
        configuredMaxSteps: 300,
        stepCount: 300,
        stepLimitReached: true,
        finalStepHasText: false,
        initialTodoCount: 8,
        initialUnfinishedTodoCount: 5,
        finalTodoCount: 9,
        finalUnfinishedTodoCount: 4,
        todoWriteCount: 3,
        todoCreatedThisRunCount: 2,
        todoUpdatedThisRunCount: 3,
        todoRemovedThisRunCount: 1,
        currentRunTodoCount: 4,
        currentRunUnfinishedTodoCount: 2,
      },
    });

    expect(capture.mock.calls[0][0].properties).toEqual(
      expect.objectContaining({
        chat_id: "chat_123",
        finish_reason: "tool-calls",
        is_auto_continue: true,
        budget_finish_assignment: true,
        budget_finish_result: "fallback",
        step_limit_telemetry_version: 2,
        configured_max_steps: 300,
        agent_step_count: 300,
        step_limit_reached: true,
        final_step_has_text: false,
        initial_todo_count: 8,
        initial_unfinished_todo_count: 5,
        final_todo_count: 9,
        final_unfinished_todo_count: 4,
        todo_write_count: 3,
        todo_created_this_run_count: 2,
        todo_updated_this_run_count: 3,
        todo_removed_this_run_count: 1,
        current_run_todo_count: 4,
        current_run_unfinished_todo_count: 2,
      }),
    );
  });

  it("attributes a served fallback without inferring it from model names", () => {
    const capture = jest.fn();

    captureAgentRun({
      posthog: { capture } as any,
      userId: "user_123",
      chatId: "chat_123",
      mode: "agent",
      subscription: "free",
      sandboxInfo: { type: "cloud" },
      outcome: "success",
      selectedModel: "agent-model-free",
      configuredModelId: "deepseek/deepseek-v4-flash-0731",
      responseModel: "x-ai/grok-4.6",
      fallbackServed: true,
    });

    expect(capture).toHaveBeenCalledWith({
      distinctId: "user_123",
      event: "hackerai-agent_run",
      properties: expect.objectContaining({
        selected_model: "agent-model-free",
        configured_model: "deepseek/deepseek-v4-flash-0731",
        response_model: "x-ai/grok-4.6",
        fallback_served: true,
      }),
    });
  });

  it("omits served-model attribution when the provider reports no response model", () => {
    const capture = jest.fn();

    captureAgentRun({
      posthog: { capture } as any,
      userId: "user_123",
      chatId: "chat_123",
      mode: "agent",
      subscription: "pro",
      sandboxInfo: null,
      outcome: "error",
      selectedModel: "agent-model",
      configuredModelId: "deepseek/deepseek-v4-pro",
      fallbackServed: false,
    });

    const properties = capture.mock.calls[0][0].properties;
    expect(properties).toMatchObject({
      selected_model: "agent-model",
      configured_model: "deepseek/deepseek-v4-pro",
    });
    expect(properties).not.toHaveProperty("response_model");
    expect(properties).not.toHaveProperty("fallback_served");
  });

  it("adds a bounded abort source only to aborted runs", () => {
    const capture = jest.fn();

    captureAgentRun({
      posthog: { capture } as any,
      userId: "user_123",
      chatId: "chat_123",
      mode: "agent",
      subscription: "free",
      sandboxInfo: null,
      outcome: "aborted",
      abortSource: "user_stop",
      selectedModel: "agent-model-free",
      configuredModelId: "deepseek/deepseek-v4-flash-0731",
    });

    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0][0].properties).toEqual(
      expect.objectContaining({
        outcome: "aborted",
        abort_source: "user_stop",
      }),
    );
  });

  it("adds the task's project to the normal Agent run event only when it has one", () => {
    const capture = jest.fn();
    const posthog = { capture } as any;
    const runEvent = (projectId?: string) => {
      capture.mockClear();
      const reporting = createAgentRunReporting({
        posthog,
        runId: `run_${projectId ?? "none"}`,
        userId: "user_123",
        chatId: "chat_123",
        subscription: "pro",
        endpoint: "/api/agent",
      });
      reporting.setProjectId(projectId);
      reporting.captureTerminal(captureAgentCompletionAnalytics, {
        posthog,
        userId: "user_123",
        chatId: "chat_123",
        endpoint: "/api/agent",
        mode: "agent",
        subscription: "pro",
        sandboxInfo: null,
        outcome: "success",
        hasResponseContent: true,
        chatLogger: undefined,
        selectedModel: "agent-model",
        configuredModelId: "deepseek/deepseek-v4-pro",
        abliteratedProviderSummary: undefined,
      });
      return capture.mock.calls
        .map(([event]: any) => event)
        .find((event: any) => event.event === "hackerai-agent_run");
    };

    expect(runEvent("project_1").properties.project_id).toBe("project_1");
    expect(runEvent(undefined).properties).not.toHaveProperty("project_id");
  });

  it("marks general-delegation availability on the normal Agent run event", () => {
    const capture = jest.fn();
    const posthog = { capture } as any;
    const runProperties = (available: boolean) => {
      capture.mockClear();
      const reporting = createAgentRunReporting({
        posthog,
        runId: `run_delegation_${available}`,
        userId: "user_123",
        chatId: "chat_123",
        subscription: "pro",
        endpoint: "/api/agent",
      });
      if (available) reporting.setGeneralDelegationAvailable();
      reporting.captureTerminal(captureAgentCompletionAnalytics, {
        posthog,
        userId: "user_123",
        chatId: "chat_123",
        endpoint: "/api/agent",
        mode: "agent",
        subscription: "pro",
        sandboxInfo: null,
        outcome: "success",
        hasResponseContent: true,
        chatLogger: undefined,
        selectedModel: "agent-model",
        configuredModelId: "deepseek/deepseek-v4-pro",
        abliteratedProviderSummary: undefined,
      });
      return capture.mock.calls
        .map(([event]: any) => event)
        .find((event: any) => event.event === "hackerai-agent_run").properties;
    };

    expect(runProperties(true)).toMatchObject({ subagent_available: true });
    expect(runProperties(false)).not.toHaveProperty("subagent_available");
  });

  it("adds the first local stop cause to the normal terminal event once, with its run identity", () => {
    const capture = jest.fn();
    const posthog = { capture } as any;
    const connectionId = "6f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f";
    const reporting = createAgentRunReporting({
      posthog,
      runId: "run_local",
      userId: "user_123",
      chatId: "chat_123",
      subscription: "pro",
      endpoint: "/api/agent",
    });
    reporting.recordLocalStop(
      new LocalConnectionLostError("subscription_reconnecting", {
        connectionId,
        hadPositivePresence: false,
        callbackCode: 2500,
        clientState: "connected",
        socketCloseCode: 1000,
        socketCloseWasClean: true,
        // Never the close reason or socket URL.
        ...({ reason: "PRIVATE", url: "wss://PRIVATE" } as {}),
      }),
    );
    reporting.captureTerminal(captureAgentCompletionAnalytics, {
      posthog,
      userId: "user_123",
      chatId: "chat_123",
      endpoint: "/api/agent",
      mode: "agent",
      subscription: "pro",
      sandboxInfo: { type: "desktop" },
      outcome: "aborted",
      abortSource: "unknown",
      hasResponseContent: false,
      chatLogger: undefined,
      selectedModel: "agent-model",
      configuredModelId: "deepseek/deepseek-v4-pro",
      finishReason: "local-connection-lost",
      triggerRunId: "run_local",
      abliteratedProviderSummary: undefined,
    });
    reporting.finalize({ canceled: false });

    const runs = capture.mock.calls
      .map(([event]: any) => event)
      .filter((event: any) => event.event === "hackerai-agent_run");
    expect(runs).toHaveLength(1);
    expect(runs[0].uuid).toBe(
      agentRunEventUuid("run_local", "hackerai-agent_run"),
    );
    expect(runs[0].properties).toMatchObject({
      outcome: "aborted",
      finish_reason: "local-connection-lost",
      local_stop_diagnostic_version: 1,
      local_stop_reason: "subscription_reconnecting",
      local_stop_connection_id: connectionId,
      local_stop_had_positive_presence: false,
      local_stop_callback_code: 2500,
      local_stop_client_state: "connected",
      local_stop_socket_close_code: 1000,
      local_stop_socket_close_was_clean: true,
    });
    expect(runs[0].properties).not.toHaveProperty(
      "local_stop_last_positive_presence_age_ms",
    );
    expect(JSON.stringify(capture.mock.calls)).not.toContain("PRIVATE");
  });

  it.each([
    ["no stop", undefined],
    ["a generic error", new Error("PRIVATE canary")],
    [
      "a forged error",
      Object.assign(Object.create(LocalConnectionLostError.prototype), {
        local_stop_reason: "PRIVATE canary",
      }),
    ],
    [
      "a proxied error",
      new Proxy(new LocalConnectionLostError("selected_host_left"), {}),
    ],
  ])("adds no local stop fields for %s", (_name, localConnectionLostError) => {
    const capture = jest.fn();
    captureAgentRun({
      posthog: { capture } as any,
      userId: "user_123",
      chatId: "chat_123",
      mode: "agent",
      subscription: "pro",
      sandboxInfo: null,
      outcome: "aborted",
      selectedModel: "agent-model",
      configuredModelId: "deepseek/deepseek-v4-pro",
      localConnectionLostError,
    });
    expect(JSON.stringify(capture.mock.calls)).not.toMatch(
      /local_stop_|PRIVATE/,
    );
  });

  it("adds reporter recovery history beside the existing disconnect-only fields", () => {
    const capture = jest.fn();
    const posthog = { capture } as any;
    const reporting = createAgentRunReporting({
      posthog,
      runId: "run_recovered",
      userId: "user_123",
      chatId: "chat_123",
      subscription: "ultra",
      endpoint: "/api/agent",
    });
    reporting.recordModelRecovery({
      reason: "content_filter",
      retryModel: "model-deepseek-v4.1-flash-1017-pro",
      failure: { category: "content_blocked", model: "x-ai/grok-4.6" },
    });
    reporting.captureTerminal(captureAgentCompletionAnalytics, {
      posthog,
      userId: "user_123",
      chatId: "chat_123",
      endpoint: "/api/agent",
      mode: "agent",
      subscription: "ultra",
      sandboxInfo: { type: "cloud" },
      outcome: "success",
      hasResponseContent: true,
      chatLogger: undefined,
      selectedModel: "model-grok-4.6",
      configuredModelId: "x-ai/grok-4.6",
      responseModel: "deepseek/deepseek-v4.1-flash-20261017",
      finishReason: "stop",
      triggerRunId: "run_recovered",
      abliteratedProviderSummary: undefined,
      // The refusal was not a disconnect, so the existing fields stay empty.
      providerRecoveryAttempts: 0,
      providerRecoveryModels: [],
      providerRecoverySucceeded: false,
    });
    const [run] = capture.mock.calls
      .map(([event]: any) => event)
      .filter((event: any) => event.event === "hackerai-agent_run");
    expect(run.properties).toMatchObject({
      outcome: "success",
      provider_recovery_attempts: 0,
      provider_recovery_succeeded: false,
      model_recovery_version: 1,
      model_recovery_attempts: 1,
      model_recovery_models: ["model-deepseek-v4.1-flash-1017-pro"],
      model_recovery_reasons: ["content_filter"],
      model_recovery_succeeded: true,
      initial_provider_failure_category: "content_blocked",
      initial_provider_failure_model: "x-ai/grok-4.6",
    });
  });

  it("adds the local recovery outcome and resumed stop to the completed run event", () => {
    const capture = jest.fn();
    const posthog = { capture } as any;
    const reporting = createAgentRunReporting({
      posthog,
      runId: "run_resumed",
      userId: "user_123",
      chatId: "chat_123",
      subscription: "pro",
      endpoint: "/api/agent",
      resumeFromFinishReason: "local-connection-lost",
    });
    reporting.setLocalRecoverySource(() => ({
      recoveredOutages: 1,
      maxRecoveredOutageMs: 70_000,
    }));
    reporting.captureTerminal(captureAgentCompletionAnalytics, {
      posthog,
      userId: "user_123",
      chatId: "chat_123",
      endpoint: "/api/agent",
      mode: "agent",
      subscription: "pro",
      sandboxInfo: { type: "desktop" },
      outcome: "success",
      hasResponseContent: true,
      chatLogger: undefined,
      selectedModel: "model-grok-4.6",
      configuredModelId: "x-ai/grok-4.6",
      finishReason: "stop",
      triggerRunId: "run_resumed",
      abliteratedProviderSummary: undefined,
    });
    const [run] = capture.mock.calls
      .map(([event]: any) => event)
      .filter((event: any) => event.event === "hackerai-agent_run");
    expect(run.properties).toMatchObject({
      resume_from_finish_reason: "local-connection-lost",
      local_recovery_outcome: "recovered",
      local_recovered_outages: 1,
      local_recovered_max_outage_bucket: "60s_120s",
    });
  });

  it("adds no recovery history fields for a caller-supplied object", () => {
    const capture = jest.fn();
    captureAgentRun({
      posthog: { capture } as any,
      userId: "user_123",
      chatId: "chat_123",
      mode: "agent",
      subscription: "ultra",
      sandboxInfo: null,
      outcome: "success",
      selectedModel: "model-grok-4.6",
      configuredModelId: "x-ai/grok-4.6",
      modelRecoveryHistory: {
        attempts: 1,
        models: ["PRIVATE"],
        reasons: ["content_filter"],
      },
    });
    expect(JSON.stringify(capture.mock.calls)).not.toMatch(
      /model_recovery_|initial_provider_failure_|PRIVATE/,
    );
  });

  it("does not capture agent run events for ask mode", () => {
    const capture = jest.fn();

    captureAgentRun({
      posthog: { capture } as any,
      userId: "user_123",
      chatId: "chat_123",
      mode: "ask",
      subscription: "pro",
      sandboxInfo: { type: "cloud" },
      outcome: "success",
      selectedModel: "agent-model",
      configuredModelId: "deepseek/deepseek-v4-pro",
      responseModel: "deepseek/deepseek-v4-pro",
      fallbackServed: false,
    });

    expect(capture).not.toHaveBeenCalled();
  });
});

describe("resolveAgentAbortSource", () => {
  it.each([
    [
      "budget_exhausted",
      {
        stoppedDueToBudgetExhaustion: true,
        stoppedDueToAgentRunSpendCap: true,
        userStopRequested: true,
      },
    ],
    ["agent_spend_cap", { stoppedDueToAgentRunSpendCap: true }],
    ["elapsed_timeout", { stoppedDueToElapsedTimeout: true }],
    [
      "user_wait_timeout",
      { stopSource: "wait_for_user_timeout", requestCancelled: true },
    ],
    ["user_wait_failed", { stopSource: "wait_for_user" }],
    ["approval_timeout", { stopSource: "approval_timeout" }],
    ["user_stop", { userStopRequested: true }],
    ["request_cancel", { requestCancelled: true, budgetWrapUp: true }],
    ["budget_wrapup", { budgetWrapUp: true }],
    ["unknown", {}],
  ])("resolves %s without user-content fields", (expected, flags) => {
    expect(resolveAgentAbortSource({ outcome: "aborted", ...flags })).toBe(
      expected,
    );
  });

  it("omits abort attribution for completed runs", () => {
    expect(
      resolveAgentAbortSource({
        outcome: "success",
        userStopRequested: true,
      }),
    ).toBeUndefined();
  });
});

describe("captureAgentBudgetAbort", () => {
  it("captures mid-stream Agent budget abort reason and extra-usage state", () => {
    const capture = jest.fn();
    const infoSpy = jest.spyOn(console, "info").mockImplementation(() => {});

    try {
      captureAgentBudgetAbort({
        posthog: { capture } as any,
        userId: "user_123",
        subscription: "ultra",
        chatId: "chat_123",
        endpoint: "/api/agent-long",
        mode: "agent",
        selectedModel: "agent-model",
        selectedModelOverride: "hackerai-max",
        configuredModelId: "anthropic/claude-opus",
        responseModel: "anthropic/claude-opus",
        isAutoContinue: true,
        details: {
          model: "agent-model",
          capReason: "extra_usage_cap",
          billingStopReason: "monthly_extra_usage_spending_cap_hit",
          midStream: true,
          projectedCostDollars: 108.42,
          overflowDollars: 8.42,
          monthlyLimitDollars: 200,
          monthlyRemainingDollarsAtStart: 2,
          extraUsageEnabled: true,
          extraUsageHasBalance: true,
          extraUsageBalanceDollars: 50,
          extraUsageAutoReloadEnabled: false,
          extraUsageMonthlyRemainingDollars: 0,
          extraUsageAvailable: false,
        },
      });

      expect(capture).toHaveBeenCalledWith({
        distinctId: "user_123",
        event: "agent_mid_stream_budget_aborted",
        properties: expect.objectContaining({
          chat_id: "chat_123",
          endpoint: "/api/agent-long",
          mode: "agent",
          subscription_tier: "ultra",
          cap_reason: "extra_usage_cap",
          billing_stop_reason: "monthly_extra_usage_spending_cap_hit",
          mid_stream: true,
          monthly_spending_cap_remaining_dollars: 0,
          extra_usage_balance_dollars: 50,
          is_auto_continue: true,
        }),
      });
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringContaining("agent_mid_stream_budget_aborted"),
      );
    } finally {
      infoSpy.mockRestore();
    }
  });
});

describe("captureAgentCompletionAnalytics", () => {
  it("reports the prune replay and tells an unknown flag from control", () => {
    const captured = (pruneReplay?: PruneReplay) => {
      const capture = jest.fn();
      captureAgentCompletionAnalytics({
        posthog: { capture } as any,
        userId: "synthetic",
        chatId: "synthetic",
        endpoint: "/api/agent-long",
        mode: "agent",
        subscription: "pro",
        sandboxInfo: null,
        outcome: "success",
        hasResponseContent: true,
        chatLogger: undefined,
        selectedModel: "auto",
        configuredModelId: "synthetic",
        abliteratedProviderSummary: undefined,
        pruneReplay,
      });
      return capture.mock.calls.find(
        ([entry]) => entry.event === "hackerai-agent_run",
      )![0].properties;
    };
    expect(
      captured({
        assignment: true,
        result: "applied",
        firstStepInputTokens: 60_000,
        firstStepCacheReadTokens: 58_000,
      }),
    ).toMatchObject({
      prune_replay_assignment: true,
      prune_replay_result: "applied",
      first_step_input_tokens: 60_000,
      first_step_cache_read_tokens: 58_000,
    });
    expect(captured({ assignment: false }).prune_replay_assignment).toBe(false);
    expect(captured({ assignment: null }).prune_replay_assignment).toBe(
      "unknown",
    );
    // Ask and the in-request Agent route never read the flag.
    expect(captured()).not.toHaveProperty("prune_replay_assignment");
  });

  it.each(["success", "aborted", "error"] as const)(
    "keeps unknown termination explicit for %s without inventing a natural finish",
    (outcome) => {
      const capture = jest.fn();
      captureAgentCompletionAnalytics({
        posthog: { capture } as any,
        userId: "synthetic",
        chatId: "synthetic",
        endpoint: "/api/agent",
        mode: "agent",
        subscription: "pro",
        sandboxInfo: null,
        outcome,
        hasResponseContent: true,
        chatLogger: undefined,
        selectedModel: "auto",
        configuredModelId: "synthetic",
        abliteratedProviderSummary: undefined,
        isAutoContinue: false,
      });
      const event = capture.mock.calls.find(
        ([entry]) => entry.event === "hackerai-agent_run",
      )?.[0];
      expect(event.properties).toMatchObject({
        outcome,
        finish_reason: "unknown",
        is_auto_continue: false,
        run_metadata_version: 1,
      });
      expect(event.properties.finish_reason).not.toBe("stop");
    },
  );
  it("enriches existing run and usage events without adding events", () => {
    const capture = jest.fn();
    const shared = {
      posthog: { capture },
      userId: "synthetic",
      chatId: "synthetic-chat",
      endpoint: "/api/agent-long",
      mode: "agent",
      subscription: "pro",
      triggerRunId: "run_synthetic",
      cacheHistoryTelemetry: {
        runId: "settlement-synthetic",
        eligible: true,
        assignment: "treatment",
        model: "deepseek/deepseek-v4-flash",
        startedAt: 1,
        sampled: false,
        attempts: 2,
        exposures: 2,
        restores: 1,
        load: "restored",
        save: "timeout",
      },
      usageMeasurement: {
        usage_measurement_version: 1,
        usage_observed_model_cost_dollars: 0.03,
        usage_discarded_retry_cost_dollars: 0.01,
      },
    };
    captureAgentCompletionAnalytics({
      ...shared,
      outcome: "success",
      hasResponseContent: true,
      selectedModel: "auto",
      configuredModelId: "deepseek/deepseek-v4-flash",
      sandboxInfo: null,
      abliteratedProviderSummary: undefined,
    });
    captureUsageCost({
      ...shared,
      usage: { model: "auto", costDollars: 0.02, modelCostDollars: 0.02 },
    });
    // The canonical completion event is deliberately minimal (covered by its
    // own tests); enrichment must not add any other event.
    const enriched = capture.mock.calls
      .map(([event]) => event)
      .filter((event) => event.event !== "chat_response_completed");
    expect(capture).toHaveBeenCalledTimes(3);
    expect(enriched.map((event) => event.event)).toEqual([
      "hackerai-agent_run",
      "hackerai-usage_cost",
    ]);
    for (const event of enriched) {
      expect(event.properties).toMatchObject({
        trigger_run_id: "run_synthetic",
        cache_history_run_id: "settlement-synthetic",
        cache_history_assignment: "treatment",
        cache_history_save_result: "timeout",
        cache_history_attempts: 2,
        usage_observed_model_cost_dollars: 0.03,
        usage_discarded_retry_cost_dollars: 0.01,
      });
    }
  });

  it.each(["success", "aborted"] as const)(
    "preserves %s model experiment attribution in free Agent outcomes",
    (outcome) => {
      const capture = jest.fn();
      captureAgentCompletionAnalytics({
        posthog: { capture } as any,
        userId: "synthetic",
        chatId: "private-chat",
        endpoint: "/api/agent-long",
        mode: "agent",
        subscription: "free",
        outcome,
        hasResponseContent: true,
        selectedModel: "auto",
        configuredModelId: "model",
        sandboxInfo: null,
        chatLogger: undefined,
        abliteratedProviderSummary: undefined,
        experiment: {
          key: "free_ask_flash_conversion_v1",
          variant: "control",
          requestId: "request",
        },
        ...(outcome === "aborted"
          ? {
              abortSource: "budget_exhausted" as const,
              budgetAbortDetails: {
                capReason: "free_monthly_exhausted",
                midStream: true,
              },
            }
          : {}),
      });
      const events = capture.mock.calls.map((call) => call[0]);
      const run = events.find((event) => event.event === "hackerai-agent_run");
      expect(run.properties).toMatchObject({
        experiment_variant: "control",
        outcome,
      });
      const activation = events.find(
        (event) => event.event === "free_response_completed",
      );
      if (outcome === "success")
        expect(activation.properties).toMatchObject({
          mode: "agent",
          subscription_tier: "free",
        });
      else expect(activation).toBeUndefined();
    },
  );

  it.each([
    ["ask", "free", "success", true, false, true],
    ["agent", "free", "success", true, false, true],
    ["ask", "free", "error", true, false, false],
    ["agent", "free", "aborted", true, false, false],
    ["ask", "free", "success", false, false, false],
    ["agent", "free", "success", true, true, false],
    ["ask", "pro", "success", true, false, false],
  ] as const)(
    "activation requires a nonempty successful free response (%s, %s, %s)",
    (
      mode,
      subscription,
      outcome,
      hasResponseContent,
      isAutoContinue,
      expected,
    ) => {
      const capture = jest.fn();
      captureAgentCompletionAnalytics({
        abliteratedProviderSummary: undefined,
        posthog: { capture } as any,
        userId: "synthetic-user",
        chatId: "private-chat-id",
        endpoint: "/api/chat",
        mode,
        subscription,
        outcome,
        hasResponseContent,
        isAutoContinue,
        selectedModel: "test-model",
        configuredModelId: "test-model",
        sandboxInfo: null,
        chatLogger: undefined,
      });
      const activations = capture.mock.calls
        .map((call) => call[0])
        .filter((event) => event.event === "free_response_completed");
      expect(activations).toHaveLength(expected ? 1 : 0);
      if (expected)
        expect(activations[0]).toEqual({
          distinctId: "synthetic-user",
          event: "free_response_completed",
          properties: {
            activation_definition_version: 1,
            mode,
            subscription_tier: "free",
            $process_person_profile: false,
          },
        });
    },
  );

  describe("canonical chat_response_completed (all plans)", () => {
    const complete = (
      overrides: Partial<Parameters<typeof captureAgentCompletionAnalytics>[0]>,
      capture: jest.Mock = jest.fn(),
    ) => {
      captureAgentCompletionAnalytics({
        abliteratedProviderSummary: undefined,
        posthog: { capture } as any,
        userId: "synthetic-user",
        chatId: "private-chat-id",
        endpoint: "/api/chat",
        mode: "ask",
        subscription: "free",
        outcome: "success",
        hasResponseContent: true,
        selectedModel: "test-model",
        configuredModelId: "test-model",
        sandboxInfo: null,
        chatLogger: undefined,
        ...overrides,
      });
      return capture.mock.calls.map((call) => call[0]);
    };
    const named = (events: any[], name: string) =>
      events.filter((event) => event.event === name);

    it.each(["ask", "agent"] as const)(
      "a free %s completion emits the canonical event and the legacy event",
      (mode) => {
        const events = complete({ mode });

        expect(named(events, "chat_response_completed")).toEqual([
          {
            distinctId: "synthetic-user",
            event: "chat_response_completed",
            properties: {
              completion_definition_version: 1,
              mode,
              subscription_tier: "free",
              $process_person_profile: false,
            },
          },
        ]);
        expect(named(events, "free_response_completed")).toHaveLength(1);
      },
    );

    it.each([
      ["pro", "ask"],
      ["pro-plus", "agent"],
      ["ultra", "agent"],
      ["team", "agent"],
    ] as const)(
      "a %s %s completion without any experiment emits only the canonical event",
      (subscription, mode) => {
        const events = complete({
          subscription,
          mode,
          endpoint: mode === "agent" ? "/api/agent-long" : "/api/chat",
          experiment: undefined,
        });

        expect(named(events, "chat_response_completed")).toEqual([
          expect.objectContaining({
            properties: {
              completion_definition_version: 1,
              mode,
              subscription_tier: subscription,
              $process_person_profile: false,
            },
          }),
        ]);
        expect(named(events, "free_response_completed")).toEqual([]);
      },
    );

    it.each([
      ["a failed response", { outcome: "error" as const }],
      ["an aborted response", { outcome: "aborted" as const }],
      ["an empty response", { hasResponseContent: false }],
      ["an automatic continuation", { isAutoContinue: true }],
    ])("%s emits neither completion event", (_, overrides) => {
      for (const subscription of ["free", "pro"] as const) {
        const events = complete({ subscription, ...overrides });
        expect(named(events, "chat_response_completed")).toEqual([]);
        expect(named(events, "free_response_completed")).toEqual([]);
      }
    });

    it("a throwing canonical capture neither escapes nor suppresses the legacy or other events", () => {
      const capture = jest.fn((event: { event: string }) => {
        if (event.event === "chat_response_completed")
          throw new Error("posthog queue full");
      });

      const events = complete(
        { mode: "agent", endpoint: "/api/agent-long" },
        capture,
      );

      expect(named(events, "chat_response_completed")).toHaveLength(1);
      expect(named(events, "free_response_completed")).toHaveLength(1);
      expect(named(events, "hackerai-agent_run")).toHaveLength(1);
    });
  });

  it.each(["ask", "agent"] as const)(
    "uses versioned routing evidence instead of final-model mismatch for %s",
    (mode) => {
      const capture = jest.fn();
      const summary = {
        telemetry_version: 2,
        model_routing_telemetry_version: 1,
        planned_baseline_attempt_count: 1,
        vision_route_attempt_count: 0,
        provider_error_recovery_served: false,
        fallback_served: false,
      };
      captureAgentCompletionAnalytics({
        hasResponseContent: true,
        abliteratedProviderSummary: summary,
        posthog: { capture },
        userId: "user",
        chatId: "chat",
        endpoint: mode === "agent" ? "/api/agent-long" : "/api/chat",
        mode,
        subscription: "pro",
        outcome: "success",
        selectedModel: "model-inference-cyber",
        configuredModelId: "deepseek-v4.1-flash-1017-cyber",
        responseModel: "deepseek/deepseek-v4-flash-0731",
        fallbackServed: true,
        sandboxInfo: null,
        chatLogger: undefined,
        experiment: {
          key: "abliterated_paid_moderated_v1",
          variant: "test",
          requestId: "message",
        },
      });
      const experimentEvents = (capture.mock.calls as any[])
        .map(([event]) => event)
        .filter((event) => event.event !== "chat_response_completed");
      // Plus the canonical completion event, which carries no routing data.
      expect(capture).toHaveBeenCalledTimes(mode === "agent" ? 3 : 2);
      expect(experimentEvents).toHaveLength(mode === "agent" ? 2 : 1);
      for (const event of experimentEvents) {
        expect(event.properties).toMatchObject({
          ...summary,
          legacy_fallback_served: true,
          experiment_request_id: "message",
        });
      }
    },
  );
  it.each([
    ["ask", "abliterated_paid_moderated_v1"],
    ["agent", "abliterated_paid_moderated_v1"],
    ["ask", "abliterated_max_moderated_v1"],
    ["agent", "abliterated_max_moderated_v1"],
    ["ask", "abliterated_paid_first_step_v2"],
    ["agent", "abliterated_paid_first_step_v2"],
    ["ask", "abliterated_paid_moderated_default_v1"],
    ["agent", "abliterated_paid_moderated_default_v1"],
    ["ask", "abliterated_paid_three_steps_v1"],
    ["agent", "abliterated_paid_three_steps_v1"],
    ["ask", "abliterated_paid_moderated_three_steps_default_v1"],
    ["agent", "abliterated_paid_moderated_three_steps_default_v1"],
    ["ask", "abliterated_pro_three_steps_v1"],
    ["agent", "abliterated_pro_three_steps_v1"],
  ] as const)(
    "captures %s %s summaries while preserving assignment through fallback",
    (mode, experimentKey) => {
      const capture = jest.fn();
      const providerSummary = {
        telemetry_version: 2,
        provider_attempt_count: 500,
        provider_completed_count: 499,
        provider_error_count: 1,
        provider_estimated_cost_dollars: 0.12,
      };
      captureAgentCompletionAnalytics({
        hasResponseContent: true,
        abliteratedProviderSummary: providerSummary,
        posthog: { capture } as any,
        userId: "user",
        chatId: "chat",
        endpoint: mode === "agent" ? "/api/agent-long" : "/api/chat",
        mode,
        subscription: "pro",
        outcome: "success",
        selectedModel: "model-inference-cyber",
        configuredModelId: "deepseek-v4.1-flash-1017-cyber",
        responseModel: "deepseek/deepseek-v4-flash-0731",
        fallbackServed: true,
        sandboxInfo: { type: "e2b" },
        chatLogger: {} as any,
        experiment: {
          key: experimentKey,
          variant: "test",
          requestId: "message",
        },
      });
      // Experiment outcome (+ Agent run) plus the canonical completion event.
      expect(capture).toHaveBeenCalledTimes(mode === "agent" ? 3 : 2);
      expect(capture).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "abliterated_model_response_outcome",
          properties: expect.objectContaining({
            ...providerSummary,
            mode,
            experiment_key: experimentKey,
            experiment_variant: "test",
            experiment_request_id: "message",
            fallback_served: true,
            has_response_content: true,
            step_limit_reached: false,
          }),
        }),
      );
    },
  );
  it.each([
    ["ask", "abliterated_free_three_steps_v1"],
    ["agent", "abliterated_free_three_steps_v1"],
    ["ask", "abliterated_free_three_steps_default_v1"],
    ["agent", "abliterated_free_three_steps_default_v1"],
  ] as const)(
    "retains Free %s %s cost coverage after an aborted fallback",
    (mode, key) => {
      const capture = jest.fn();
      captureAgentCompletionAnalytics({
        hasResponseContent: false,
        abliteratedProviderSummary: {
          free_three_steps_measurement_version: 1,
          experiment_release: "preview-worker",
          provider_attempt_count: 2,
          tool_result_reported_error_count: 1,
          provider_content_filter_count: 1,
          time_to_first_visible_content_ms: undefined,
        } as any,
        usageMeasurement: {
          usage_observed_model_cost_dollars: 0.03,
          usage_summary_cost_dollars: 0,
          usage_model_calls_started: 2,
          usage_model_records: 1,
          usage_observed_non_model_cost_dollars: 0.01,
        } as any,
        posthog: { capture } as any,
        userId: "free",
        chatId: "fixture",
        mode,
        endpoint: mode === "agent" ? "/api/agent" : "/api/chat",
        subscription: "free",
        outcome: "aborted",
        abortSource: "request_cancel",
        selectedModel: "model-inference-cyber",
        configuredModelId: "deepseek-v4.1-flash-1017-cyber",
        responseModel: "z-ai/glm-5.3-flash",
        fallbackServed: true,
        sandboxInfo: null,
        chatLogger: undefined,
        experiment: {
          key,
          variant: "test",
          requestId: "original",
        },
      });
      expect(capture).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "abliterated_model_response_outcome",
          properties: expect.objectContaining({
            experiment_request_id: "original",
            experiment_variant: "test",
            outcome: "aborted",
            abort_source: "request_cancel",
            natural_completion: false,
            usage_model_calls_started: 2,
            usage_model_records: 1,
            usage_observed_model_cost_dollars: 0.03,
            usage_observed_non_model_cost_dollars: 0.01,
            provider_content_filter_count: 1,
            tool_result_reported_error_count: 1,
            $insert_id: "original:free-three-step-outcome",
          }),
        }),
      );
      expect(
        capture.mock.calls.some(([e]) => e.event === "free_response_completed"),
      ).toBe(false);
    },
  );
  it("preserves the existing Agent event alongside successful free activation", () => {
    const capture = jest.fn();

    captureAgentCompletionAnalytics({
      hasResponseContent: true,
      abliteratedProviderSummary: undefined,
      posthog: { capture } as any,
      userId: "user_123",
      chatId: "chat_123",
      endpoint: "/api/agent-long",
      mode: "agent",
      subscription: "free",
      sandboxInfo: { type: "cloud" },
      outcome: "success",
      chatLogger: { getToolCalls: () => [{ name: "web_search" }] } as any,
      selectedModel: "agent-model-free",
      configuredModelId: "deepseek/deepseek-v4-flash-0731",
      responseModel: "deepseek/deepseek-v4-flash-0731",
      fallbackServed: false,
    });

    // Agent run, canonical completion and legacy free activation.
    expect(capture).toHaveBeenCalledTimes(3);
    expect(capture.mock.calls.map(([event]) => event.event).sort()).toEqual([
      "chat_response_completed",
      "free_response_completed",
      "hackerai-agent_run",
    ]);
    expect(capture).toHaveBeenCalledWith({
      distinctId: "user_123",
      event: "hackerai-agent_run",
      properties: {
        finish_reason: "unknown",
        run_metadata_version: 1,
        is_auto_continue: null,
        mode: "agent",
        subscription: "free",
        subscription_tier: "free",
        chat_id: "chat_123",
        outcome: "success",
        selected_model: "agent-model-free",
        configured_model: "deepseek/deepseek-v4-flash-0731",
        response_model: "deepseek/deepseek-v4-flash-0731",
        fallback_served: false,
        sandbox_type: "cloud",
      },
    });
  });

  it("keeps paid agent runs on the existing run event plus the canonical completion, without the free event", () => {
    const capture = jest.fn();

    captureAgentCompletionAnalytics({
      hasResponseContent: true,
      abliteratedProviderSummary: undefined,
      posthog: { capture } as any,
      userId: "user_123",
      chatId: "chat_123",
      endpoint: "/api/agent-long",
      mode: "agent",
      subscription: "pro",
      sandboxInfo: { type: "cloud" },
      outcome: "success",
      chatLogger: { getToolCalls: () => [{ name: "web_search" }] } as any,
      selectedModel: "agent-model",
      configuredModelId: "deepseek/deepseek-v4-pro",
      responseModel: "deepseek/deepseek-v4-pro",
      fallbackServed: false,
      triggerRunId: "run_completion",
      triggerUsageDurationMs: 12_345,
      triggerTotalCostUsd: 0.0021,
      approvalWaitCount: 0,
      approvalWaitDurationMs: 0,
      activeModelStreamDurationMs: 8_000,
      activeTerminalWaitDurationMs: 4_000,
      activeSandboxRecoveryDurationMs: 0,
    });

    expect(capture.mock.calls.map(([event]) => event.event).sort()).toEqual([
      "chat_response_completed",
      "hackerai-agent_run",
    ]);
    expect(capture).toHaveBeenCalledWith({
      distinctId: "user_123",
      event: "hackerai-agent_run",
      uuid: agentRunEventUuid("run_completion", "hackerai-agent_run"),
      properties: {
        finish_reason: "unknown",
        run_metadata_version: 1,
        is_auto_continue: null,
        mode: "agent",
        subscription: "pro",
        subscription_tier: "pro",
        chat_id: "chat_123",
        outcome: "success",
        selected_model: "agent-model",
        configured_model: "deepseek/deepseek-v4-pro",
        trigger_run_id: "run_completion",
        trigger_usage_duration_ms: 12_345,
        trigger_total_cost_usd: 0.0021,
        approval_wait_count: 0,
        approval_wait_duration_ms: 0,
        active_model_stream_duration_ms: 8_000,
        active_terminal_wait_duration_ms: 4_000,
        active_sandbox_recovery_duration_ms: 0,
        performance_diagnostics_version: 1,
        initial_delay_phase: "none",
        initial_delay_phase_duration_ms: 0,
        primary_runtime_phase: "model_stream",
        primary_runtime_phase_duration_ms: 8_000,
        accounted_runtime_duration_ms: 12_000,
        unattributed_runtime_duration_ms: 345,
        runtime_slow: false,
        response_model: "deepseek/deepseek-v4-pro",
        fallback_served: false,
        sandbox_type: "cloud",
      },
    });
  });
});

describe("captureUsageCost", () => {
  it.each(["ask", "agent"])(
    "attributes free %s cost to its experiment without retired regional quota fields",
    (mode) => {
      const capture = jest.fn();
      captureUsageCost({
        posthog: { capture } as any,
        userId: "free-user",
        subscription: "free",
        chatId: "free-chat",
        endpoint: mode === "ask" ? "/api/chat" : "/api/agent-long",
        mode,
        experiment: { key: "separate-model-test", variant: "control" },
        usage: {
          model: "auto",
          type: "included",
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          costDollars: 0.01,
          includedCostDollars: 0.01,
          extraUsageCostDollars: 0,
          uncoveredCostDollars: 0,
          includedPointsDeducted: 100,
          extraUsagePointsDeducted: 0,
          uncoveredPoints: 0,
          usageDeductionFailed: false,
          modelCostDollars: 0.01,
          nonModelCostDollars: 0,
          costSource: "provider",
        },
      });
      const properties = capture.mock.calls[0][0].properties;
      expect(properties).toMatchObject({
        experiment_key: "separate-model-test",
        experiment_variant: "control",
      });
      expect(
        Object.keys(properties).filter((key) => key.includes("regional_free")),
      ).toEqual([]);
    },
  );

  it("keeps model=auto while adding the actual served model and allowance fields", () => {
    const capture = jest.fn();

    captureUsageCost({
      triggerRunId: "run_cost_test",
      posthog: { capture } as any,
      userId: "user_123",
      subscription: "pro",
      organizationId: "org_123",
      chatId: "chat_123",
      endpoint: "/api/chat",
      mode: "agent",
      agentPermissionMode: "ask_approval",
      responseModel: "deepseek/deepseek-v4-pro",
      usage: {
        model: "auto",
        type: "extra",
        inputTokens: 1000,
        outputTokens: 500,
        totalTokens: 1500,
        cacheReadTokens: 200,
        cacheWriteTokens: undefined,
        costDollars: 0.42,
        includedCostDollars: 0.1,
        extraUsageCostDollars: 0.32,
        uncoveredCostDollars: 0,
        includedPointsDeducted: 1000,
        extraUsagePointsDeducted: 3200,
        uncoveredPoints: 0,
        usageDeductionFailed: false,
        modelCostDollars: 0.3,
        nonModelCostDollars: 0.12,
        costSource: "provider",
      },
      paidDailyFreeAllowance: {
        active: true,
        cutOff: false,
        requestsToday: 2,
        costLimitDollars: 0.25,
        resetTimestamp: 1_800_000_000_000,
      },
      usageSettlement: {
        id: "settlement_123",
        midRunCount: 7,
      },
      sandboxUsage: {
        totalCostDollars: 0.02,
        e2bRuntimeMs: 1_000,
        e2bCostDollars: 0.02,
      },
      triggerRunUsage: {
        totalCostDollars: 0.03,
        computeCostDollars: 0.029975,
        baseCostDollars: 0.000025,
        durationMs: 123_456,
      },
      analyticsRequestContext: {
        posthogSessionId: "session_123",
      },
    });

    expect(capture).toHaveBeenCalledWith({
      distinctId: "user_123",
      event: "hackerai-usage_cost",
      uuid: agentRunEventUuid("run_cost_test", "hackerai-usage_cost"),
      properties: expect.objectContaining({
        cost_accounting_status: "recorded",
        user_id: "user_123",
        trigger_run_id: "run_cost_test",
        subscription: "pro",
        subscription_tier: "pro",
        organization_id: "org_123",
        chat_id: "chat_123",
        endpoint: "/api/chat",
        mode: "agent",
        agent_permission_mode: "ask_approval",
        model: "auto",
        response_model: "deepseek/deepseek-v4-pro",
        usage_type: "extra",
        cost_dollars: 0.42,
        included_cost_dollars: 0.1,
        extra_usage_cost_dollars: 0.32,
        included_points_deducted: 1000,
        extra_usage_points_deducted: 3200,
        usage_economics_version: 2,
        usage_pricing_version: "request-1.20-extra-1.20-v2",
        request_usage_multiplier: 1.2,
        included_usage_multiplier: 1.2,
        extra_usage_multiplier: 1.2,
        extra_usage_balance_multiplier: 1.5,
        effective_extra_usage_multiplier: 1.8,
        included_usage_value_dollars: 0.1,
        extra_usage_charge_dollars: 0.48,
        covered_usage_value_dollars: 0.58,
        covered_usage_cost_dollars: 0.42000000000000004,
        covered_usage_contribution_dollars: 0.15999999999999992,
        covered_usage_margin_ratio: 0.2758620689655171,
        consumption_contribution_dollars: 0.06,
        model_cost_dollars: 0.3,
        non_model_cost_dollars: 0.12,
        sandbox_cost_accounting_version: 2,
        sandbox_cost_source: "request_runtime_rate",
        sandbox_cost_dollars: 0.02,
        sandbox_e2b_runtime_ms: 1_000,
        sandbox_e2b_cost_dollars: 0.02,
        trigger_run_cost_accounting_version: 1,
        trigger_run_cost_source: "trigger_usage_api",
        trigger_run_cost_dollars: 0.03,
        trigger_compute_cost_dollars: 0.029975,
        trigger_base_cost_dollars: 0.000025,
        trigger_usage_duration_ms: 123_456,
        input_tokens: 1000,
        output_tokens: 500,
        total_tokens: 1500,
        cache_read_tokens: 200,
        cache_write_tokens: 0,
        cost_source: "provider",
        $session_id: "session_123",
        usage_settlement_id: "settlement_123",
        mid_run_usage_settlement_count: 7,
        usage_settlement_step_events_sampled:
          isUsageSettlementSuccessSampled("settlement_123"),
        usage_settlement_success_sample_rate: 0.005,
        usage_settlement_summary_version: 1,
        limit_rescue_type: "paid_daily_free_allowance",
        paid_daily_free_allowance_active: true,
        paid_daily_free_allowance_cut_off: false,
        paid_daily_free_allowance_requests_today: 2,
        paid_daily_free_allowance_cost_limit_dollars: 0.25,
        paid_daily_free_allowance_reset_timestamp: 1_800_000_000_000,
      }),
    });
    expect(capture.mock.calls[0][0].properties).not.toHaveProperty("$set");
  });

  it("omits response_model when served-model metadata is unavailable", () => {
    const capture = jest.fn();

    captureUsageCost({
      posthog: { capture } as any,
      userId: "user_123",
      subscription: "pro",
      chatId: "chat_123",
      endpoint: "/api/chat",
      mode: "agent",
      usage: {
        model: "auto",
        type: "included",
        inputTokens: 100,
        outputTokens: 50,
        totalTokens: 150,
        costDollars: 0.01,
        includedCostDollars: 0.01,
        extraUsageCostDollars: 0,
        uncoveredCostDollars: 0,
        includedPointsDeducted: 100,
        extraUsagePointsDeducted: 0,
        uncoveredPoints: 0,
        usageDeductionFailed: false,
        modelCostDollars: 0.01,
        nonModelCostDollars: 0,
        costSource: "provider",
      },
    });

    expect(capture.mock.calls[0][0].properties).not.toHaveProperty(
      "response_model",
    );
  });

  const recordedUsage = {
    model: "auto",
    type: "included",
    inputTokens: 100,
    outputTokens: 50,
    totalTokens: 150,
    costDollars: 0.01,
    includedCostDollars: 0.01,
    extraUsageCostDollars: 0,
    uncoveredCostDollars: 0,
    includedPointsDeducted: 0,
    extraUsagePointsDeducted: 0,
    uncoveredPoints: 0,
    usageDeductionFailed: false,
    modelCostDollars: 0.01,
    nonModelCostDollars: 0,
    costSource: "provider",
  };
  const askContext = {
    userId: "user_123",
    subscription: "free",
    chatId: "chat_123",
    endpoint: "/api/chat",
    mode: "ask",
  };

  it("gives Free Ask a settlement ID and a stable identity shared by the fallback", () => {
    const capture = jest.fn();
    const posthog = { capture } as any;
    captureUsageCost({
      ...askContext,
      posthog,
      usage: recordedUsage,
      usageSettlementId: "settlement_free",
      usageLog: "not_applicable",
    });
    captureIncompleteUsageCost({
      ...askContext,
      posthog,
      usageSettlementId: "settlement_free",
      failureStage: "settlement",
      canceled: false,
    });

    const [recorded, incomplete] = capture.mock.calls.map(
      ([event]) => event as any,
    );
    expect(recorded.uuid).toEqual(expect.any(String));
    // PostHog keeps one record if both captures are ever sent.
    expect(incomplete.uuid).toBe(recorded.uuid);
    expect(recorded.properties).toMatchObject({
      usage_settlement_id: "settlement_free",
      usage_log_status: "not_applicable",
    });
    expect(recorded.properties).not.toHaveProperty(
      "usage_settlement_summary_version",
    );
  });

  it("reports a failed ledger write as fixed fields without changing cost", () => {
    const capture = jest.fn();
    captureUsageCost({
      ...askContext,
      subscription: "pro",
      posthog: { capture } as any,
      usage: recordedUsage,
      usageSettlementId: "settlement_paid",
      usageLog: { status: "failed", failureCategory: "write_failed" },
    });
    expect(capture.mock.calls[0][0].properties).toMatchObject({
      cost_accounting_status: "recorded",
      cost_dollars: 0.01,
      usage_log_status: "failed",
      usage_log_failure_category: "write_failed",
    });
  });

  it("keeps child execution cost in its own run-scoped record", () => {
    const capture = jest.fn();
    captureUsageCost({
      ...askContext,
      endpoint: "/api/agent-long",
      mode: "agent",
      posthog: { capture } as any,
      usage: recordedUsage,
      usageSettlementId: "settlement_child",
      triggerRunId: "run_child",
      subagent: { id: "sa_1", parentTriggerRunId: "run_parent" },
      usageMeasurement: {
        usage_reader_provider_calls: 1,
        usage_reader_reported_tokens: 400,
        usage_reader_unreported_calls: 0,
      },
      triggerRunUsage: {
        totalCostDollars: 0.02,
        computeCostDollars: 0.02,
        baseCostDollars: 0,
        durationMs: 10,
      },
    });
    const event = capture.mock.calls[0][0] as any;
    expect(event.uuid).toBe(
      agentRunEventUuid("run_child", "hackerai-usage_cost"),
    );
    expect(event.uuid).not.toBe(
      agentRunEventUuid("run_parent", "hackerai-usage_cost"),
    );
    expect(event.properties).toMatchObject({
      cost_scope: "subagent",
      subagent_id: "sa_1",
      parent_trigger_run_id: "run_parent",
      trigger_run_id: "run_child",
      trigger_cost_is_final: false,
      usage_reader_provider_calls: 1,
      usage_reader_reported_tokens: 400,
      usage_reader_unreported_calls: 0,
    });
  });

  it("reports unknown full cost with a lower bound that counts Trigger once", () => {
    const capture = jest.fn();
    captureIncompleteUsageCost({
      ...askContext,
      endpoint: "/api/agent-long",
      mode: "agent",
      posthog: { capture } as any,
      usageSettlementId: "settlement_child",
      triggerRunId: "run_child",
      usageMeasurement: {
        usage_known_incurred_cost_dollars: 1.25,
        usage_trigger_run_cost_dollars: 0.25,
        usage_discarded_retry_cost_dollars: 0.5,
        usage_reader_provider_calls: 1,
        usage_reader_reported_tokens: 0,
        usage_reader_unreported_calls: 1,
      },
      latestTriggerCostDollars: 0.375,
      failureStage: "settlement",
      canceled: true,
    });
    expect(capture.mock.calls[0][0]).toMatchObject({
      uuid: agentRunEventUuid("run_child", "hackerai-usage_cost"),
      properties: {
        cost_accounting_status: "incomplete",
        cost_dollars: null,
        model_cost_dollars: null,
        non_model_cost_dollars: null,
        usage_discarded_retry_cost_dollars: 0.5,
        usage_reader_provider_calls: 1,
        usage_reader_reported_tokens: 0,
        usage_reader_unreported_calls: 1,
        // 1.25 known, with the 0.25 settled snapshot replaced by 0.375.
        known_incurred_cost_lower_bound_dollars: 1.375,
        known_trigger_cost_dollars: 0.375,
        failure_kind: "canceled",
      },
    });
  });
});

describe("captureUsageSettlement", () => {
  it("always captures an anomalous provider-step settlement", () => {
    const capture = jest.fn();

    captureUsageSettlement({
      posthog: { capture } as any,
      userId: "user_123",
      subscription: "team",
      organizationId: "org_123",
      chatId: "chat_123",
      endpoint: "/api/agent-long",
      mode: "agent",
      model: "anthropic/claude-opus",
      requestId: "run_123",
      usageSettlementId: "settlement_123",
      settlementSequence: 2,
      currentCostDollars: 1.75,
      requestedDeltaPoints: 12_500,
      sandboxCostDollars: 0.25,
      triggerRunCostDollars: 0.125,
      deduction: {
        includedPointsDeducted: 2_500,
        extraUsagePointsDeducted: 8_000,
        uncoveredPoints: 2_000,
        usageDeductionFailed: true,
        usageDeductionFailureReason: "monthly_cap_exceeded",
      },
      forced: false,
      experiment: {
        key: "test_routing_experiment_v1",
        variant: "treatment",
      },
    });

    expect(capture).toHaveBeenCalledWith({
      distinctId: "user_123",
      event: "hackerai-usage_settlement",
      properties: {
        user_id: "user_123",
        subscription: "team",
        subscription_tier: "team",
        organization_id: "org_123",
        chat_id: "chat_123",
        request_id: "run_123",
        usage_settlement_id: "settlement_123",
        endpoint: "/api/agent-long",
        mode: "agent",
        model: "anthropic/claude-opus",
        settlement_sequence: 2,
        current_cost_dollars: 1.75,
        requested_delta_points: 12_500,
        sandbox_cost_dollars: 0.25,
        sandbox_cost_source: "configured_baseline_estimate",
        sandbox_cost_accounting_version: 1,
        trigger_run_cost_dollars: 0.125,
        trigger_run_cost_source: "trigger_usage_api",
        trigger_run_cost_accounting_version: 1,
        included_points_deducted: 2_500,
        extra_usage_points_deducted: 8_000,
        uncovered_points: 2_000,
        usage_deduction_failed: true,
        usage_deduction_failure_reason: "monthly_cap_exceeded",
        forced: false,
        usage_pricing_version: "request-1.20-extra-1.20-v2",
        request_usage_multiplier: 1.2,
        included_usage_multiplier: 1.2,
        extra_usage_multiplier: 1.2,
        extra_usage_balance_multiplier: 1.5,
        effective_extra_usage_multiplier: 1.8,
        settlement_capture_reason: "anomaly",
        settlement_run_sampled:
          isUsageSettlementSuccessSampled("settlement_123"),
        settlement_success_sample_rate: 0.005,
        settlement_event_version: 2,
        experiment_key: "test_routing_experiment_v1",
        experiment_variant: "treatment",
        "$feature/test_routing_experiment_v1": "treatment",
      },
    });
  });

  it("keeps or drops every routine step in a run consistently", () => {
    const sampledId = Array.from(
      { length: 1_000 },
      (_, index) => `sampled_${index}`,
    ).find(isUsageSettlementSuccessSampled);
    const unsampledId = Array.from(
      { length: 1_000 },
      (_, index) => `unsampled_${index}`,
    ).find((id) => !isUsageSettlementSuccessSampled(id));

    expect(sampledId).toBeDefined();
    expect(unsampledId).toBeDefined();

    for (const [usageSettlementId, expectedCaptureCount] of [
      [sampledId, 2],
      [unsampledId, 0],
    ] as const) {
      const capture = jest.fn();
      for (const settlementSequence of [1, 2]) {
        captureUsageSettlement({
          posthog: { capture } as any,
          userId: "user_123",
          subscription: "pro",
          chatId: "chat_123",
          endpoint: "/api/chat",
          mode: "agent",
          model: "agent-model",
          usageSettlementId: usageSettlementId!,
          settlementSequence,
          currentCostDollars: settlementSequence / 10,
          requestedDeltaPoints: 1_400,
          deduction: {
            includedPointsDeducted: 1_400,
            extraUsagePointsDeducted: 0,
            uncoveredPoints: 0,
            usageDeductionFailed: false,
          },
          forced: false,
        });
      }

      expect(capture).toHaveBeenCalledTimes(expectedCaptureCount);
      for (const call of capture.mock.calls) {
        expect(call[0]).toEqual(
          expect.objectContaining({
            properties: expect.objectContaining({
              settlement_capture_reason: "sampled_success",
              settlement_run_sampled: true,
              settlement_success_sample_rate: 0.005,
              settlement_event_version: 2,
            }),
          }),
        );
      }
    }
  });

  it("does nothing without a PostHog client", () => {
    expect(() =>
      captureUsageSettlement({
        posthog: null,
        userId: "user_123",
        subscription: "pro",
        chatId: "chat_123",
        endpoint: "/api/chat",
        mode: "agent",
        model: "agent-model",
        usageSettlementId: "settlement_123",
        settlementSequence: 1,
        currentCostDollars: 0.1,
        requestedDeltaPoints: 1_400,
        deduction: {
          includedPointsDeducted: 1_400,
          extraUsagePointsDeducted: 0,
          uncoveredPoints: 0,
          usageDeductionFailed: false,
        },
        forced: false,
      }),
    ).not.toThrow();
  });
});

describe("createChatLogger provider stream termination", () => {
  it("logs provider safety blocks as errors with provider and model context", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const phErrorSpy = jest
      .spyOn(phLogger, "error")
      .mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_content_blocked",
        endpoint: "/api/chat",
      });
      const err = Object.assign(
        new Error("Output blocked by content filtering policy"),
        {
          statusCode: 403,
          responseBody: JSON.stringify({
            id: "gen-content-blocked",
            error: {
              code: 403,
              message: "Provider returned error",
              metadata: {
                provider_name: "Anthropic Vertex",
                raw: "Output blocked by content filtering policy",
              },
            },
          }),
        },
      );

      chatLogger.recordProviderError(err, {
        mode: "ask",
        model: "ask-model-free",
        requestedModelSlug: "deepseek/deepseek-v4-flash-0731",
      });
      chatLogger.emitUnexpectedError(err);

      const warnOutput = warnSpy.mock.calls.flat().map(String).join("\n");
      const errorOutput = errorSpy.mock.calls.flat().map(String).join("\n");
      const wideEvent = JSON.parse(String(logSpy.mock.calls[0][0]));

      expect(warnOutput).not.toContain("Provider content blocked");
      expect(errorOutput).toContain("Provider content blocked");
      expect(errorOutput).toContain("provider_content_blocked");
      expect(errorOutput).toContain('"provider_name":"Anthropic Vertex"');
      expect(errorOutput).toContain('"configured_model":"ask-model-free"');
      expect(errorOutput).toContain(
        '"requested_model_slug":"deepseek/deepseek-v4-flash-0731"',
      );
      expect(phErrorSpy).toHaveBeenCalledWith(
        "Provider content blocked",
        expect.objectContaining({
          event: "provider_content_blocked",
          providerErrorCategory: "content_blocked",
          provider_name: "Anthropic Vertex",
          provider_name_source: "openrouter_error_metadata",
          configured_model: "ask-model-free",
          requested_model_slug: "deepseek/deepseek-v4-flash-0731",
          model_provider_slug: "deepseek",
          openrouter_generation_id: "gen-content-blocked",
        }),
      );
      expect(wideEvent.error).toMatchObject({
        type: "ProviderContentBlocked",
        retriable: false,
      });
      expect(wideEvent.provider_error).toMatchObject({
        category: "content_blocked",
        status_code: 403,
        retriable: false,
        provider_name: "Anthropic Vertex",
        provider_name_source: "openrouter_error_metadata",
        configured_model: "ask-model-free",
        requested_model_slug: "deepseek/deepseek-v4-flash-0731",
        model_provider_slug: "deepseek",
        openrouter_generation_id: "gen-content-blocked",
      });
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      logSpy.mockRestore();
      phErrorSpy.mockRestore();
    }
  });

  it("logs terminated provider streams as warnings and suppresses duplicate unexpected route errors", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_terminated",
        endpoint: "/api/agent-long",
      });
      const err = Object.assign(new TypeError("terminated"), {
        cause: "other side closed",
      });

      chatLogger.recordProviderError(err, {
        mode: "agent",
        model: "agent-model",
        requestedModelSlug: "x-ai/grok-4.6",
      });
      chatLogger.emitUnexpectedError(err);

      const warnOutput = warnSpy.mock.calls.flat().map(String).join("\n");
      const errorOutput = errorSpy.mock.calls.flat().map(String).join("\n");
      const wideEvents = logSpy.mock.calls.flat().map(String).join("\n");

      expect(warnOutput).toContain("Provider stream terminated");
      expect(warnOutput).toContain("provider_stream_terminated");
      expect(errorOutput).not.toContain("Unexpected error in chat route");
      expect(errorOutput).not.toContain("Provider streaming error");
      expect(wideEvents).toContain('"type":"ProviderStreamTerminated"');
      expect(wideEvents).toContain('"category":"stream_terminated"');
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("attaches sanitized provider request diagnostics to provider errors", () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_provider_shape",
        endpoint: "/api/agent-long",
      });
      const providerRequest = {
        model: "model-opus-4.6",
        requested_model_slug: "anthropic/claude-opus-4.6",
        step_index: 4,
        source: "prepare_step",
        message_count: 9,
        role_counts: { user: 5, assistant: 4 },
        content_part_counts: { text: 6, "tool-result": 3 },
        last_message_role: "user",
        last_message_content_types: ["tool-result"],
        serialized_message_bytes: 680000,
        media_counts: {
          image_parts: 2,
          user_image_parts: 1,
          assistant_image_parts: 0,
          tool_image_parts: 1,
          other_image_parts: 0,
          url_images: 2,
          inline_images: 0,
          provider_id_images: 0,
          unknown_images: 0,
          pdf_file_parts: 0,
          other_file_parts: 0,
        },
        estimated_serialized_message_tokens: 170000,
        context_used_tokens: 171844,
        context_max_tokens: 200000,
        context_used_percent: 85.9,
        system_tokens: 12000,
        max_output_tokens: 64000,
        tool_count: 12,
        active_tool_count: 12,
        active_tools_mode: "all",
        reasoning_enabled: true,
        fallback_model_count: 1,
        fallback_model_slugs: ["x-ai/grok-4.6"],
        has_user_attribution: true,
        has_multimodal_tool_results: true,
      };
      const err = {
        message: "Provider request failed",
        responseBody: JSON.stringify({
          error: {
            code: 502,
            message: "Invalid arguments passed to the model.",
          },
        }),
        requestBodyValues: {
          messages: [{ role: "user", content: "SECRET_PROMPT_TEXT" }],
        },
      };

      chatLogger.recordProviderRequestDiagnostics(providerRequest);
      chatLogger.recordProviderError(err, {
        mode: "agent",
        model: "model-opus-4.6",
        requestedModelSlug: "anthropic/claude-opus-4.6",
        providerRequest,
      });
      chatLogger.emitUnexpectedError(err);

      const wideEvent = JSON.parse(String(logSpy.mock.calls[0][0]));
      expect(wideEvent.provider_request).toMatchObject({
        step_index: 4,
        message_count: 9,
        estimated_serialized_message_tokens: 170000,
        content_part_counts: { text: 6, "tool-result": 3 },
      });
      expect(wideEvent.provider_request.media_counts).toEqual(
        providerRequest.media_counts,
      );
      expect(wideEvent.provider_error).not.toHaveProperty("request");
      expect(JSON.stringify(wideEvent)).not.toContain("SECRET_PROMPT_TEXT");
      expect(errorSpy.mock.calls.flat().map(String).join("\n")).not.toContain(
        "SECRET_PROMPT_TEXT",
      );
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("never emits opaque provider payloads in provider error telemetry", () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_private_provider_payload",
        endpoint: "/api/agent-long",
      });
      const privateAttachmentText = "PRIVATE_ATTACHMENT_TEXT";
      const inlineImage = "data:image/png;base64,PRIVATE_INLINE_IMAGE";
      const responseBody = JSON.stringify({
        id: "gen-private-provider-payload",
        error: {
          code: 400,
          message:
            "The document could not be downloaded from the provided URL.",
          metadata: {
            provider_name: "DeepSeek",
            file_annotations: [
              { parsed_content: privateAttachmentText, preview: inlineImage },
            ],
          },
        },
      });
      const err = Object.assign(new Error("Provider request failed"), {
        name: "AI_APICallError",
        statusCode: 400,
        responseBody,
        data: JSON.parse(responseBody),
      });

      chatLogger.recordProviderError(err, {
        mode: "agent",
        model: "model-deepseek-v4-pro",
        requestedModelSlug: "deepseek/deepseek-v4-pro-0813",
      });

      const serializedTelemetry = errorSpy.mock.calls
        .flat()
        .map((value) =>
          typeof value === "string" ? value : JSON.stringify(value),
        )
        .join("\n");
      expect(serializedTelemetry).toContain('"responseBodyPresent":true');
      expect(serializedTelemetry).toContain('"providerDataPresent":true');
      expect(serializedTelemetry).not.toContain(privateAttachmentText);
      expect(serializedTelemetry).not.toContain(inlineImage);
      expect(serializedTelemetry).not.toContain('"responseBody":');
      expect(serializedTelemetry).not.toContain('"providerData":');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("logs nested provider raw errors for generic 400 provider wrappers", () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_provider_wrapper",
        endpoint: "/api/chat",
      });
      const nestedProviderError = Object.assign(
        new Error("Provider request failed"),
        {
          name: "AI_APICallError",
          statusCode: 400,
          responseBody: JSON.stringify({
            id: "gen-400-wrapper",
            error: {
              code: 400,
              message: "Provider returned error",
              metadata: {
                provider_name: "Anthropic",
                raw: "tool_result without corresponding tool_use",
              },
            },
          }),
          requestBodyValues: {
            messages: [{ role: "user", content: "SECRET_PROMPT_TEXT" }],
          },
          isRetryable: false,
        },
      );
      const err = {
        message: "Provider returned error",
        code: 400,
        error: nestedProviderError,
      };

      chatLogger.recordProviderError(err, {
        mode: "ask",
        model: "model-opus-4.6",
        requestedModelSlug: "anthropic/claude-opus-4.6",
      });
      chatLogger.emitUnexpectedError(err);

      const providerErrorOutput = errorSpy.mock.calls
        .flat()
        .map(String)
        .join("\n");
      const wideEvent = JSON.parse(String(logSpy.mock.calls[0][0]));

      expect(providerErrorOutput).toContain(
        '"provider_error_category":"provider_4xx"',
      );
      expect(providerErrorOutput).toContain(
        '"providerRawError":"tool_result without corresponding tool_use"',
      );
      expect(providerErrorOutput).not.toContain("SECRET_PROMPT_TEXT");
      expect(wideEvent.provider_error).toMatchObject({
        category: "provider_4xx",
        status_code: 400,
        message: "tool_result without corresponding tool_use",
        retriable: false,
      });
      expect(JSON.stringify(wideEvent)).not.toContain("SECRET_PROMPT_TEXT");
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("enriches PostHog exception messages for Error provider failures", () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_provider_error_instance",
        endpoint: "/api/chat",
      });
      const providerError = Object.assign(
        new Error("Provider request failed"),
        {
          name: "AI_APICallError",
          statusCode: 400,
          responseBody: JSON.stringify({
            id: "gen-error-instance",
            error: {
              code: 400,
              message: "Provider returned error",
              metadata: {
                provider_name: "Anthropic",
                raw: "tool_result without corresponding tool_use",
              },
            },
          }),
        },
      );

      chatLogger.recordProviderError(providerError, {
        mode: "ask",
        model: "model-opus-4.6",
        requestedModelSlug: "anthropic/claude-opus-4.6",
      });

      const posthogErrorCall = errorSpy.mock.calls.find(
        (call) =>
          call[0] === "Provider streaming error" &&
          typeof call[1] === "object" &&
          call[1] !== null,
      );
      const fields = posthogErrorCall?.[1] as { error?: unknown } | undefined;
      const capturedError = fields?.error as
        (Error & { cause?: unknown }) | undefined;

      expect(capturedError).toBeInstanceOf(Error);
      expect(capturedError?.name).toBe("AI_APICallError");
      expect(capturedError?.message).toBe(
        "tool_result without corresponding tool_use",
      );
      expect("cause" in (capturedError ?? {})).toBe(false);
      expect(capturedError).not.toBe(providerError);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("normalizes and fingerprints synthetic SSE JSON wrapper errors using provider status", () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_provider_sse_json_wrapper",
        endpoint: "/api/chat",
      });
      const err = {
        name: "Error",
        message: "JSON error injected into SSE stream",
        code: 502,
        data: {
          id: "gen-sse-json-wrapper",
          error: {
            code: 502,
            metadata: {
              provider_name: "Fireworks",
            },
          },
        },
      };

      chatLogger.recordProviderError(err, {
        mode: "ask",
        model: "ask-model-free",
        requestedModelSlug: "deepseek/deepseek-v4-flash-0731",
      });
      chatLogger.emitUnexpectedError(err);

      const expectedFingerprint =
        "provider_error|provider_5xx|status_502|provider_fireworks|model_deepseek/deepseek-v4-flash-0731";
      const structuredErrorLog = errorSpy.mock.calls
        .map((call) => call[0])
        .find(
          (value) =>
            typeof value === "string" &&
            value.includes('"provider_diagnostic_message"'),
        ) as string | undefined;
      const posthogErrorCall = errorSpy.mock.calls.find(
        (call) =>
          call[0] === "Provider streaming error" &&
          typeof call[1] === "object" &&
          call[1] !== null,
      );
      const fields = posthogErrorCall?.[1] as
        | {
            error?: unknown;
            providerDiagnosticMessage?: unknown;
            providerErrorFingerprint?: unknown;
          }
        | undefined;
      const capturedError = fields?.error as Error | undefined;
      const wideEvent = JSON.parse(String(logSpy.mock.calls[0][0]));

      expect(structuredErrorLog).toContain(
        '"provider_diagnostic_message":"Provider server error (502)"',
      );
      expect(structuredErrorLog).toContain('"provider_status_code":502');
      expect(structuredErrorLog).toContain(
        `"provider_error_fingerprint":"${expectedFingerprint}"`,
      );
      expect(capturedError).toBeInstanceOf(Error);
      expect(capturedError?.message).toBe(
        `Provider server error (502) [${expectedFingerprint}]`,
      );
      expect(fields?.providerDiagnosticMessage).toBe(
        "Provider server error (502)",
      );
      expect(fields?.providerErrorFingerprint).toBe(expectedFingerprint);
      expect(wideEvent.error.message).toBe("Provider server error (502)");
      expect(wideEvent.provider_error).toMatchObject({
        category: "provider_5xx",
        status_code: 502,
        message: "Provider server error (502)",
        provider_name: "Fireworks",
        provider_error_fingerprint: expectedFingerprint,
      });
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});

describe("createChatLogger provider diagnostics", () => {
  const CANARY = "CANARY_IMAGE_DIAGNOSTIC_FIXTURE";
  const imageUrl = `https://fixture-bucket.s3.amazonaws.com/${CANARY}.png`;
  const mediaCounts = {
    image_parts: 3,
    user_image_parts: 2,
    assistant_image_parts: 0,
    tool_image_parts: 1,
    other_image_parts: 0,
    url_images: 3,
    url_expiry_hint_expired_images: 1,
    url_expiry_hint_near_images: 0,
    url_expiry_hint_later_images: 1,
    url_expiry_hint_unknown_images: 1,
    user_url_images_with_file_reference_match: 1,
    user_url_images_without_file_reference_match: 1,
    inline_images: 0,
    provider_id_images: 0,
    unknown_images: 0,
    pdf_file_parts: 0,
    other_file_parts: 0,
  };
  const matches = {
    image_parts: 1,
    user_image_parts: 1,
    assistant_image_parts: 0,
    tool_image_parts: 0,
    other_image_parts: 0,
    url_expiry_hint_expired_images: 1,
    url_expiry_hint_near_images: 0,
    url_expiry_hint_later_images: 0,
    url_expiry_hint_unknown_images: 0,
    user_url_images_with_file_reference_match: 0,
    user_url_images_without_file_reference_match: 1,
  };
  // Production-sized request shape. Unexpected raw fields stand in for any
  // URL material that must never reach the compact diagnostic.
  const providerRequest = {
    model: "model-fixture-vision",
    requested_model_slug: "fixture-provider/fixture-vision-model",
    step_index: 7,
    source: "prepare_step",
    message_count: 31,
    role_counts: { system: 1, user: 12, assistant: 12, tool: 6 },
    content_part_counts: {
      text: 24,
      image: 2,
      file: 1,
      "tool-call": 6,
      "tool-result": 6,
      reasoning: 4,
    },
    media_counts: { ...mediaCounts, raw_reference: imageUrl },
    failed_image_reference: {
      diagnostic_version: 1,
      status: "matched",
      candidate_count: "one",
      observation: "error_boundary",
      matches: { ...matches, raw_reference: imageUrl },
    },
    last_message_role: "user",
    last_message_content_types: ["text", "image"],
    trailing_assistant_has_tool_call: false,
    serialized_message_bytes: 412345,
    estimated_serialized_message_tokens: 103086,
    context_used_tokens: 118000,
    context_max_tokens: 200000,
    context_used_percent: 59,
    system_tokens: 12000,
    max_output_tokens: 32000,
    tool_count: 24,
    active_tool_count: 24,
    active_tools_mode: "all",
    reasoning_enabled: true,
    reasoning_effort: "medium",
    fallback_model_count: 3,
    fallback_model_slugs: [
      "fixture-provider/fixture-fallback-model-a",
      "fixture-provider/fixture-fallback-model-b",
      "fixture-provider/fixture-fallback-model-c",
    ],
    has_user_attribution: true,
    has_multimodal_tool_results: true,
    platform_authorization_annotation_appended: false,
    max_tool_calls_per_assistant: 3,
    unmatched_tool_call_count: 0,
    unmatched_tool_result_count: 0,
    duplicate_tool_call_count: 0,
    invalid_tool_call_name_count: 0,
    invalid_tool_result_name_count: 0,
    tool_call_batches_split: 0,
  };
  const expectedDiagnostic = {
    url_images: 3,
    user_image_parts: 2,
    tool_image_parts: 1,
    url_expiry_hint_expired_images: 1,
    url_expiry_hint_near_images: 0,
    url_expiry_hint_later_images: 1,
    url_expiry_hint_unknown_images: 1,
    user_url_images_with_file_reference_match: 1,
    user_url_images_without_file_reference_match: 1,
    failed_reference_status: "matched",
    failed_reference_candidate_count: "one",
    failed_reference_image_parts: 1,
    failed_reference_user_image_parts: 1,
    failed_reference_tool_image_parts: 0,
    failed_reference_url_expiry_hint_expired_images: 1,
    failed_reference_url_expiry_hint_near_images: 0,
    failed_reference_url_expiry_hint_later_images: 0,
    failed_reference_url_expiry_hint_unknown_images: 0,
    failed_reference_user_url_images_with_file_reference_match: 0,
    failed_reference_user_url_images_without_file_reference_match: 1,
  };
  // A provider 400 wrapper around an upstream image-fetch 403.
  const imageFetchError = (statusCode = 400) =>
    Object.assign(new Error("Provider returned error"), {
      name: "AI_APICallError",
      statusCode,
      responseBody: JSON.stringify({
        error: {
          code: statusCode,
          message: "Provider returned error",
          metadata: {
            provider_name: "FixtureProvider",
            raw: `Failed to fetch image from '${imageUrl}': 403 Forbidden`,
          },
        },
      }),
      isRetryable: false,
    });

  // Exercise the real phLogger and OTLP encoder; only the network is faked.
  const exportProviderErrorAttributes = async (
    extraContext: Record<string, unknown> = {},
    error: Error = imageFetchError(),
  ) => {
    const originalFetch = global.fetch;
    const originalToken = process.env.POSTHOG_PROJECT_TOKEN;
    const originalKey = process.env.NEXT_PUBLIC_POSTHOG_KEY;
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const fetchMock = jest.fn(async (..._args: unknown[]) => ({ ok: true }));
    process.env.POSTHOG_PROJECT_TOKEN = "synthetic-project-token";
    delete process.env.NEXT_PUBLIC_POSTHOG_KEY;
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      let isolatedLogger: any;
      let logs: any;
      jest.isolateModules(() => {
        isolatedLogger = require("../chat-logger");
        logs = require("../../posthog/logs");
      });
      isolatedLogger
        .createChatLogger({
          chatId: "chat_image_fetch_403",
          endpoint: "/api/agent-long",
        })
        .recordProviderError(error, {
          mode: "agent",
          model: providerRequest.model,
          requestedModelSlug: providerRequest.requested_model_slug,
          providerRequest,
          ...extraContext,
        });
      await logs.flushPostHogLogs();
      const exports = fetchMock.mock.calls.filter(([url]) =>
        String(url).endsWith("/i/v1/logs"),
      );
      expect(exports).toHaveLength(1);
      const exportInit = exports[0][1] as {
        headers?: Record<string, string>;
        body: string | Uint8Array;
      };
      const rawBody =
        exportInit.headers?.["Content-Encoding"] === "gzip"
          ? require("node:zlib")
              .gunzipSync(exportInit.body as Uint8Array)
              .toString("utf8")
          : String(exportInit.body);
      const records =
        JSON.parse(rawBody).resourceLogs[0].scopeLogs[0].logRecords;
      expect(records).toHaveLength(1);
      return new Map<string, Record<string, unknown>>(
        records[0].attributes.map(
          (attribute: { key: string; value: Record<string, unknown> }) => [
            attribute.key,
            attribute.value,
          ],
        ),
      );
    } finally {
      global.fetch = originalFetch;
      if (originalToken === undefined) delete process.env.POSTHOG_PROJECT_TOKEN;
      else process.env.POSTHOG_PROJECT_TOKEN = originalToken;
      if (originalKey !== undefined)
        process.env.NEXT_PUBLIC_POSTHOG_KEY = originalKey;
      errorSpy.mockRestore();
    }
  };

  const openRouter403 = (
    responseHeaders?: Record<string, string>,
    url = "https://openrouter.ai/api/v1/chat/completions",
  ) =>
    new (jest.requireActual<typeof import("ai")>("ai").APICallError)({
      message: "Forbidden",
      statusCode: 403,
      url,
      requestBodyValues: {},
      responseHeaders,
      responseBody: "PRIVATE_RESPONSE_FIXTURE",
    });

  it.each([
    [
      {
        "content-type": "text/html; charset=utf-8",
        "cf-mitigated": "challenge",
      },
      "challenge",
    ],
    [{ "content-type": "TEXT/HTML; private=PRIVATE_PARAMETER" }, "html"],
    [{ "content-type": "application/json" }, "json"],
    [
      { "content-type": "PRIVATE_TYPE", "cf-mitigated": "PRIVATE_MITIGATION" },
      "other",
    ],
    [undefined, "unknown"],
  ] as const)(
    "projects only a fixed OpenRouter 403 response class into a crowded log (%s)",
    async (headers, expected) => {
      const attributes = await exportProviderErrorAttributes(
        Object.fromEntries(
          Array.from({ length: 100 }, (_, i) => [`extra_${i}`, i]),
        ),
        openRouter403(headers),
      );
      expect(attributes.size).toBe(80);
      expect(attributes.has("provider_request")).toBe(false);
      expect(attributes.get("openrouter_403_response_v1")).toEqual({
        stringValue: expected,
      });
      expect(JSON.stringify([...attributes])).not.toContain("PRIVATE_");
    },
  );

  it("accepts the US endpoint but never borrows headers from wrapped attempts", async () => {
    const error = openRouter403(
      { "content-type": "text/html" },
      "https://us.openrouter.ai/api/v1/chat/completions",
    );
    expect(
      (await exportProviderErrorAttributes({}, error)).get(
        "openrouter_403_response_v1",
      ),
    ).toEqual({ stringValue: "html" });
    const serverError = Object.assign(new Error("Failed"), { statusCode: 500 });
    for (const errors of [
      [error, serverError],
      [serverError, error],
    ]) {
      const wrapper = Object.assign(new Error("Retry failed"), {
        name: "AI_RetryError",
        errors,
      });
      const attributes = await exportProviderErrorAttributes({}, wrapper);
      expect(attributes.get("provider_error_category")).toEqual({
        stringValue: errors[0] === error ? "provider_4xx" : "provider_5xx",
      });
      expect(attributes.has("openrouter_403_response_v1")).toBe(false);
    }
  });

  it("does not attribute other origins or a nested image refusal to OpenRouter", async () => {
    const other = Object.assign(
      openRouter403({ "content-type": "text/html" }),
      { url: "https://openrouter.ai.example.org/api/v1/chat/completions" },
    );
    for (const error of [
      other,
      imageFetchError(),
      Object.assign(openRouter403(), { statusCode: 502 }),
    ]) {
      expect(
        (await exportProviderErrorAttributes({}, error)).has(
          "openrouter_403_response_v1",
        ),
      ).toBe(false);
    }
  });

  it("exports parseable image evidence when the provider_request export is truncated", async () => {
    const attributes = await exportProviderErrorAttributes();

    expect(attributes.get("provider_error_category")).toEqual({
      stringValue: "provider_4xx",
    });
    // The existing export is unchanged and still hits the 2,000-character cap.
    const providerRequestExport = attributes.get("provider_request")
      ?.stringValue as string;
    expect(providerRequestExport).toHaveLength(2003);
    expect(providerRequestExport.endsWith("...")).toBe(true);
    expect(() => JSON.parse(providerRequestExport)).toThrow();

    const diagnostic = attributes.get("provider_image_diagnostic_v1")
      ?.stringValue as string;
    expect(JSON.parse(diagnostic)).toEqual(expectedDiagnostic);
    expect(diagnostic).not.toContain(CANARY);
  });

  it("keeps the image evidence when later error attributes exceed the OTLP count cap", async () => {
    // Synthetic pressure: 120 extra context fields follow the diagnostic context.
    const attributes = await exportProviderErrorAttributes(
      Object.fromEntries(
        Array.from({ length: 120 }, (_, i) => [`fixture_context_${i}`, i]),
      ),
    );

    expect(attributes.size).toBe(80);
    expect(attributes.has("provider_request")).toBe(false);
    expect(
      JSON.parse(
        attributes.get("provider_image_diagnostic_v1")?.stringValue as string,
      ),
    ).toEqual(expectedDiagnostic);
  });

  it("stays below the attribute cap and drops values outside the safe contract", () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const phErrorSpy = jest
      .spyOn(phLogger, "error")
      .mockImplementation(() => {});
    const record = (request: unknown) => {
      createChatLogger({
        chatId: "chat_image_diagnostic_bounds",
        endpoint: "/api/agent-long",
      }).recordProviderError(imageFetchError(), {
        mode: "agent",
        providerRequest: request,
      });
      return (phErrorSpy.mock.calls.at(-1)![1] as Record<string, unknown>)
        .provider_image_diagnostic_v1 as Record<string, unknown>;
    };
    const max = (counts: Record<string, number>) =>
      Object.fromEntries(
        Object.keys(counts).map((key) => [key, Number.MAX_SAFE_INTEGER]),
      );
    try {
      const largest = record({
        ...providerRequest,
        media_counts: max(mediaCounts),
        failed_image_reference: {
          diagnostic_version: 1,
          status: "unavailable",
          candidate_count: "multiple",
          matches: max(matches),
        },
      });
      expect(Object.keys(largest)).toEqual(Object.keys(expectedDiagnostic));
      expect(JSON.stringify(largest).length).toBeLessThan(2000);

      const invalid = record({
        ...providerRequest,
        media_counts: {
          ...mediaCounts,
          user_image_parts: -1,
          tool_image_parts: 1.5,
          url_expiry_hint_expired_images: CANARY,
          url_expiry_hint_near_images: Number.MAX_SAFE_INTEGER + 1,
        },
        failed_image_reference: {
          diagnostic_version: 1,
          status: CANARY,
          candidate_count: "one",
          matches,
        },
      });
      expect(invalid).toEqual({
        url_images: 3,
        url_expiry_hint_later_images: 1,
        url_expiry_hint_unknown_images: 1,
        user_url_images_with_file_reference_match: 1,
        user_url_images_without_file_reference_match: 1,
      });
    } finally {
      errorSpy.mockRestore();
      phErrorSpy.mockRestore();
    }
  });

  it("logs the provider error when the optional image diagnostic cannot be read", () => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const phErrorSpy = jest
      .spyOn(phLogger, "error")
      .mockImplementation(() => {});
    // The existing JSON logger skips non-enumerable fields. Only the new
    // projection would read this accessor.
    const unreadableRequest = Object.defineProperty(
      { ...providerRequest },
      "media_counts",
      {
        enumerable: false,
        get() {
          throw new Error("Unreadable fixture projection");
        },
      },
    );
    try {
      createChatLogger({
        chatId: "chat_image_diagnostic_unreadable",
        endpoint: "/api/agent-long",
      }).recordProviderError(imageFetchError(), {
        mode: "agent",
        providerRequest: unreadableRequest,
      });
      expect(phErrorSpy).toHaveBeenCalledTimes(1);
      const fields = phErrorSpy.mock.calls[0][1] as Record<string, unknown>;
      expect(fields).not.toHaveProperty("provider_image_diagnostic_v1");
      expect(fields.provider_request).toBe(unreadableRequest);
    } finally {
      errorSpy.mockRestore();
      phErrorSpy.mockRestore();
    }
  });

  it.each([
    ["provider 5xx", 502, providerRequest],
    ["rate limits", 429, providerRequest],
    [
      "requests without URL images",
      400,
      { ...providerRequest, media_counts: { ...mediaCounts, url_images: 0 } },
    ],
    [
      "requests without media counts",
      400,
      { ...providerRequest, media_counts: undefined },
    ],
  ])("omits the image diagnostic for %s", (_label, statusCode, request) => {
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const phErrorSpy = jest
      .spyOn(phLogger, "error")
      .mockImplementation(() => {});
    try {
      createChatLogger({
        chatId: "chat_image_diagnostic_absent",
        endpoint: "/api/agent-long",
      }).recordProviderError(imageFetchError(statusCode), {
        mode: "agent",
        providerRequest: request,
      });
      const fields = phErrorSpy.mock.calls[0][1] as Record<string, unknown>;
      expect(fields).not.toHaveProperty("provider_image_diagnostic_v1");
      expect(fields.provider_request).toBe(request);
    } finally {
      errorSpy.mockRestore();
      phErrorSpy.mockRestore();
    }
  });
});

describe("createChatLogger ChatSDKError metadata", () => {
  it("keeps wide event error metadata compact and drops bulky nested diagnostics", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_missing",
        endpoint: "/api/agent-long",
      });
      const err = new ChatSDKError(
        "not_found:chat",
        "Chat no longer exists while saving message",
        {
          db_operation: "messages.saveMessage",
          db_error_name: "ConvexError",
          db_error_message: "[Request ID: abc] Server Error",
          db_error_code: "CHAT_NOT_FOUND",
          db_cause_error_code: "CHAT_NOT_FOUND",
          db_failure_stage: "verify_chat_ownership",
          db_error_data: {
            code: "MESSAGE_SAVE_FAILED",
            causeData: {
              code: "CHAT_NOT_FOUND",
              message: "This chat doesn't exist",
            },
          },
          part_types: {
            reasoning: 90,
            "tool-run_terminal_cmd": 74,
          },
          usage_keys: ["inputTokens", "outputTokens"],
          parts_size_bytes: 564266,
          parts_size_kb: 551,
          part_count: 288,
          tool_part_count: 99,
          empty_after_processing: true,
          processing_input_message_count: 2,
          processing_input_part_count: 4,
          processing_input_text_part_count: 1,
          processing_input_nonempty_text_part_count: 0,
          processing_input_ui_only_part_count: 1,
          processing_input_regenerate: false,
          processing_input_sandbox_preference: "desktop",
          processing_input_part_types: {
            text: 1,
            "data-summarization": 1,
          },
        },
      );

      chatLogger.emitChatError(err);

      const wideEvent = JSON.parse(String(logSpy.mock.calls[0][0]));
      expect(wideEvent.error.metadata).toEqual({
        db_operation: "messages.saveMessage",
        db_error_name: "ConvexError",
        db_error_message: "[Request ID: abc] Server Error",
        db_error_code: "CHAT_NOT_FOUND",
        db_cause_error_code: "CHAT_NOT_FOUND",
        db_failure_stage: "verify_chat_ownership",
        parts_size_kb: 551,
        part_count: 288,
        tool_part_count: 99,
        empty_after_processing: true,
        processing_input_message_count: 2,
        processing_input_part_count: 4,
        processing_input_text_part_count: 1,
        processing_input_nonempty_text_part_count: 0,
        processing_input_ui_only_part_count: 1,
        processing_input_regenerate: false,
        processing_input_sandbox_preference: "desktop",
      });
      expect(wideEvent.error.metadata).not.toHaveProperty("db_error_data");
      expect(wideEvent.error.metadata).not.toHaveProperty("part_types");
      expect(wideEvent.error.metadata).not.toHaveProperty("usage_keys");
      expect(wideEvent.error.metadata).not.toHaveProperty("parts_size_bytes");
      expect(wideEvent.error.metadata).not.toHaveProperty(
        "processing_input_part_types",
      );
    } finally {
      logSpy.mockRestore();
    }
  });

  it("keeps local sandbox fallback metadata queryable", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_local_fallback",
        endpoint: "/api/agent-long",
      });

      chatLogger.emitChatError(
        new ChatSDKError(
          "bad_request:api",
          "The selected local sandbox is unavailable.",
          {
            localSandboxFallbackBlocked: true,
            sandboxFallbackReason: "selected_unavailable",
            requestedPreference: "desktop",
            actualSandbox: "remote-connection-1",
            actualSandboxName: "Lab VM",
          },
        ),
      );

      const wideEvent = JSON.parse(String(logSpy.mock.calls[0][0]));
      expect(wideEvent.error.metadata).toEqual({
        localSandboxFallbackBlocked: true,
        sandboxFallbackReason: "selected_unavailable",
        requestedPreference: "desktop",
        actualSandbox: "remote-connection-1",
      });
      expect(wideEvent.error.metadata).not.toHaveProperty("actualSandboxName");
    } finally {
      logSpy.mockRestore();
    }
  });

  it.each([
    ["acquisition", "connect", "connect"],
    ["acquisition", "PRIVATE_STAGE_CANARY", undefined],
    ["transfer", "connect", undefined],
  ])(
    "bounds cloud stage in compact diagnostics %p/%p",
    (phase, stage, expected) => {
      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      try {
        createChatLogger({
          chatId: "chat-opaque",
          endpoint: "/api/agent",
        }).emitChatError(
          new ChatSDKError("bad_request:sandbox", "Upload failed", {
            upload_failure_kind: "url",
            upload_failure_phase: phase,
            upload_failure_acquisition_stage: stage,
          }),
        );
        const wideEvent = JSON.parse(String(logSpy.mock.calls[0][0]));
        expect(wideEvent.error.metadata.upload_failure_acquisition_stage).toBe(
          expected,
        );
        expect(JSON.stringify(logSpy.mock.calls)).not.toContain(
          "PRIVATE_STAGE_CANARY",
        );
      } finally {
        logSpy.mockRestore();
      }
    },
  );

  it("marks transient sandbox upload failures retriable", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_upload_timeout",
        endpoint: "/api/agent",
      });

      chatLogger.emitChatError(
        new ChatSDKError(
          "bad_request:sandbox",
          "The selected computer stopped responding while preparing the attachment. Reconnect it in Remote Control, then try again.",
          {
            upload_failure_kind: "url",
            upload_failure_phase: "transfer",
            upload_failure_reason: "local_command_no_response",
            upload_failure_cause:
              "Command timeout after 35000ms [firstMsg: no]",
            upload_failure_transient_sandbox_command: true,
            upload_failure_sandbox_provider: "e2b",
            upload_failure_error_name: "E2BAcquisitionError",
            upload_failure_error_code: "FILE_TRANSPORT_UNAVAILABLE",
            upload_failure_error_http_status: 503,
            upload_failure_error_request_id: "request-safe-123",
            upload_failure_error_retryable: true,
            upload_failure_protocol: "https",
            upload_failure_url_length: 512,
            ignored_detail: "too noisy",
          },
        ),
      );

      const wideEvent = JSON.parse(String(logSpy.mock.calls[0][0]));
      expect(wideEvent.error).toMatchObject({
        code: "bad_request:sandbox",
        message:
          "The selected computer stopped responding while preparing the attachment. Reconnect it in Remote Control, then try again.",
        cause:
          "The selected computer stopped responding while preparing the attachment. Reconnect it in Remote Control, then try again.",
        retriable: true,
      });
      expect(wideEvent.error.metadata).toEqual({
        upload_failure_kind: "url",
        upload_failure_phase: "transfer",
        upload_failure_reason: "local_command_no_response",
        upload_failure_cause: "Command timeout after 35000ms [firstMsg: no]",
        upload_failure_transient_sandbox_command: true,
        upload_failure_sandbox_provider: "e2b",
        upload_failure_error_name: "E2BAcquisitionError",
        upload_failure_error_code: "FILE_TRANSPORT_UNAVAILABLE",
        upload_failure_error_http_status: 503,
        upload_failure_error_request_id: "request-safe-123",
        upload_failure_error_retryable: true,
        upload_failure_protocol: "https",
        upload_failure_url_length: 512,
      });
    } finally {
      logSpy.mockRestore();
    }
  });

  it("emits limit pressure funnel properties for paid monthly exhaustion", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const eventSpy = jest.spyOn(phLogger, "event").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_limit",
        endpoint: "/api/chat",
      });
      chatLogger.setRequestDetails({
        mode: "agent",
        isRegenerate: false,
      });
      chatLogger.setUser({ id: "user_123", subscription: "pro" });
      chatLogger.setRateLimit(
        {
          subscription: "pro",
          monthly: { remaining: 0, limit: 250_000 },
        },
        undefined,
      );

      chatLogger.emitChatError(
        new ChatSDKError("rate_limit:chat", "Monthly limit hit", {
          capReason: "monthly_exhausted",
          resetTimestamp: 1_800_000_000_000,
          paidDailyFreeAllowance: {
            type: "paid_daily_free_allowance",
            available: true,
            requestsUsed: 0,
            costUsedDollars: 0,
            costRemainingDollars: 0.25,
            costLimitDollars: 0.25,
          },
        }),
      );

      expect(eventSpy).toHaveBeenCalledWith(
        "limit_hit",
        expect.objectContaining({
          subscription_tier: "pro",
          limit_type: "monthly",
          cap_reason: "monthly_exhausted",
          paid_monthly_exhaustion: true,
          add_credit_available: true,
          primary_cta: "add_credits",
          eligible_ctas: ["add_credits", "upgrade_plan"],
          paid_daily_free_allowance_available: true,
          paid_daily_free_allowance_requests_today: 0,
          paid_daily_free_allowance_cost_used_today_dollars: 0,
          paid_daily_free_allowance_cost_remaining_dollars: 0.25,
          paid_daily_free_allowance_cost_limit_dollars: 0.25,
          chat_id: "chat_limit",
        }),
      );
      expect(eventSpy).not.toHaveBeenCalledWith(
        "monthly_cap_hit",
        expect.anything(),
      );
      expect(eventSpy).toHaveBeenCalledWith(
        "agent_billing_stop",
        expect.objectContaining({
          chat_id: "chat_limit",
          endpoint: "/api/chat",
          mode: "agent",
          cap_reason: "monthly_exhausted",
          billing_stop_reason: "monthly_included_exhausted",
          mid_stream: false,
        }),
      );
    } finally {
      eventSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("emits agent billing-stop extra-usage metadata without setRateLimit", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const eventSpy = jest.spyOn(phLogger, "event").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_preflight_empty_extra",
        endpoint: "/api/agent-long",
      });
      chatLogger.setRequestDetails({
        mode: "agent",
        isRegenerate: false,
      });
      chatLogger.setUser({ id: "user_123", subscription: "ultra" });

      chatLogger.emitChatError(
        new ChatSDKError("rate_limit:chat", "Monthly limit hit", {
          capReason: "monthly_exhausted",
          resetTimestamp: 1_800_000_000_000,
          extraUsageEnabled: true,
          extraUsageHasBalance: false,
          extraUsageBalanceDollars: 0,
          extraUsageAutoReloadEnabled: false,
          extraUsageMonthlyRemainingDollars: 25,
        }),
      );

      expect(eventSpy).toHaveBeenCalledWith(
        "agent_billing_stop",
        expect.objectContaining({
          chat_id: "chat_preflight_empty_extra",
          endpoint: "/api/agent-long",
          mode: "agent",
          cap_reason: "monthly_exhausted",
          billing_stop_reason: "extra_usage_balance_empty",
          extra_usage_enabled: true,
          extra_usage_has_balance: false,
          extra_usage_balance_dollars: 0,
          extra_usage_auto_reload_enabled: false,
          extra_usage_monthly_remaining_dollars: 25,
          monthly_spending_cap_remaining_dollars: 25,
        }),
      );
    } finally {
      eventSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("keeps billing outage analytics on limit_hit and agent_billing_stop", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
    const eventSpy = jest.spyOn(phLogger, "event").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_billing_unavailable",
        endpoint: "/api/chat",
      });
      chatLogger.setRequestDetails({
        mode: "agent",
        isRegenerate: false,
      });
      chatLogger.setUser({ id: "user_123", subscription: "pro" });

      chatLogger.emitChatError(
        new ChatSDKError("rate_limit:chat", "Billing unavailable", {
          capReason: "billing_unavailable",
          resetTimestamp: 1_800_000_000_000,
        }),
      );

      expect(eventSpy).toHaveBeenCalledWith(
        "limit_hit",
        expect.objectContaining({
          cap_reason: "billing_unavailable",
          limit_type: "billing",
        }),
      );
      expect(eventSpy).not.toHaveBeenCalledWith(
        "monthly_cap_hit",
        expect.anything(),
      );
      expect(eventSpy).toHaveBeenCalledWith(
        "agent_billing_stop",
        expect.objectContaining({
          cap_reason: "billing_unavailable",
          billing_stop_reason: "billing_unavailable",
          mid_stream: false,
        }),
      );
    } finally {
      eventSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});

describe("createChatLogger OpenRouter metadata", () => {
  it.each([
    {},
    { openrouter_generation_id: "gen-current-error" },
    {
      provider_name: "CurrentProvider",
      openrouter_generation_id: "gen-current-error",
      openrouter_request_id: "req-current-error",
      openrouter_upstream_id: "upstream-current-error",
    },
  ])(
    "keeps failed-call attribution separate from the previous response: %j",
    (metadata) => {
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});
      const phSpy = jest.spyOn(phLogger, "error").mockImplementation(() => {});
      try {
        const logger = createChatLogger({
          chatId: "attribution",
          endpoint: "/api/agent",
        });
        logger.setModelResponse("successful/model", {
          provider_name: "PreviousProvider",
          openrouter_generation_id: "gen-previous-success",
          openrouter_request_id: "req-previous-success",
          openrouter_upstream_id: "upstream-previous-success",
        });
        const error = Object.assign(new Error("Bad gateway"), {
          statusCode: 502,
        });
        logger.recordProviderError(error, {
          mode: "agent",
          model: "test-model",
          requestedModelSlug: "test/model",
          openRouterMetadata: metadata,
        });
        const fields = phSpy.mock.calls.at(-1)![1];
        expect(fields).toMatchObject({
          provider_name: metadata.provider_name,
          provider_name_source: metadata.provider_name
            ? "openrouter_error_metadata"
            : undefined,
          provider_attribution_available: Boolean(metadata.provider_name),
          openrouter_generation_id: metadata.openrouter_generation_id,
          openrouter_request_id: metadata.openrouter_request_id,
          openrouter_upstream_id: metadata.openrouter_upstream_id,
        });
        const emitted = JSON.stringify([errorSpy.mock.calls, phSpy.mock.calls]);
        for (const previous of [
          "PreviousProvider",
          "gen-previous-success",
          "req-previous-success",
          "upstream-previous-success",
        ])
          expect(emitted).not.toContain(previous);
        logger.emitUnexpectedError(error);
        const wideEvent = JSON.parse(String(logSpy.mock.calls.at(-1)![0]));
        expect(wideEvent.model).toMatchObject({
          provider_name: "PreviousProvider",
          openrouter_generation_id: "gen-previous-success",
          openrouter_request_id: "req-previous-success",
          openrouter_upstream_id: "upstream-previous-success",
        });
        expect(JSON.stringify(wideEvent.provider_error)).not.toContain(
          "previous-success",
        );
        expect(wideEvent.provider_error.provider_name).toBe(
          metadata.provider_name,
        );
        for (const [key, value] of Object.entries(metadata))
          expect(wideEvent.provider_error).toHaveProperty(key, value);
      } finally {
        errorSpy.mockRestore();
        logSpy.mockRestore();
        phSpy.mockRestore();
      }
    },
  );

  it.each([
    { metadata: undefined, responseModel: undefined },
    {
      metadata: { openrouter_selected_model: "retry/served-model" },
      responseModel: "retry/served-model",
    },
  ])(
    "reports only the failed call's response model on retry: %j",
    ({ metadata, responseModel }) => {
      const errorSpy = jest
        .spyOn(console, "error")
        .mockImplementation(() => {});
      const phSpy = jest.spyOn(phLogger, "error").mockImplementation(() => {});
      try {
        const logger = createChatLogger({
          chatId: "retry-response-model",
          endpoint: "/api/agent",
        });
        logger.setModelResponse("previous/actual-model", {
          provider_name: "PreviousProvider",
          openrouter_selected_model: "previous/actual-model",
          openrouter_generation_id: "gen-previous-success",
        });
        const error = Object.assign(new Error("Bad gateway"), {
          statusCode: 502,
        });
        logger.recordProviderError(error, {
          mode: "agent",
          model: "retry-target",
          requestedModelSlug: "retry/target-model",
          openRouterMetadata: metadata,
        });

        const runtime = JSON.parse(String(errorSpy.mock.calls.at(-1)![0]));
        const posthog = phSpy.mock.calls.at(-1)![1] as Record<string, unknown>;
        for (const fields of [runtime, posthog]) {
          expect(fields.response_model).toBe(responseModel);
          expect(fields).toMatchObject({
            configured_model: "retry-target",
            requested_model_slug: "retry/target-model",
          });
        }
      } finally {
        errorSpy.mockRestore();
        phSpy.mockRestore();
      }
    },
  );

  it("records request and upstream IDs for failed provider streams", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_provider_failure_metadata",
        endpoint: "/api/agent-long",
      });
      const error = new Error("Network connection lost.");

      chatLogger.recordProviderError(error, {
        mode: "agent",
        model: "model-deepseek-v4-flash-0731",
        requestedModelSlug: "deepseek/deepseek-v4-flash-0731",
        openRouterMetadata: {
          provider_name: "DeepInfra",
          openrouter_generation_id: "gen-failed",
          openrouter_request_id: "req-failed",
          openrouter_upstream_id: "upstream-failed",
        },
      });
      chatLogger.emitUnexpectedError(error);

      const warning = warnSpy.mock.calls.flat().map(String).join("\n");
      const wideEvent = JSON.parse(String(logSpy.mock.calls[0][0]));
      expect(warning).toContain('"openrouter_request_id":"req-failed"');
      expect(warning).toContain('"openrouter_upstream_id":"upstream-failed"');
      expect(wideEvent.provider_error).toMatchObject({
        provider_name: "DeepInfra",
        openrouter_generation_id: "gen-failed",
        openrouter_request_id: "req-failed",
        openrouter_upstream_id: "upstream-failed",
      });
    } finally {
      warnSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("adds provider attribution fields to the wide event model block", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_provider_metadata",
        endpoint: "/api/agent-long",
        requestId: "fra1::provider-metadata",
      });
      chatLogger.setRequestDetails({
        mode: "agent",
        isRegenerate: false,
      });
      chatLogger.setUser({ id: "user_123", subscription: "ultra" });
      chatLogger.setChat(
        {
          messageCount: 1,
          estimatedInputTokens: 100,
          isNewChat: false,
          notesEnabled: false,
        },
        "model-opus-4.6",
      );
      chatLogger.setStreamResponse(
        "anthropic/claude-opus-4.6",
        { inputTokens: 100, outputTokens: 1 },
        {
          provider_name: "Anthropic Vertex",
          openrouter_generation_id: "gen-123",
          openrouter_request_id: "req-123",
          openrouter_strategy: "direct",
          openrouter_upstream_inference_cost: 0.00016,
        },
      );
      expect(chatLogger.getDiagnosticContext()).toMatchObject({
        request_id: "fra1::provider-metadata",
        selected_model: "model-opus-4.6",
        response_model: "anthropic/claude-opus-4.6",
        provider_name: "Anthropic Vertex",
        provider_name_source: "openrouter_response_metadata",
        provider_attribution_available: true,
      });
      chatLogger.emitSuccess({
        finishReason: "stop",
        wasAborted: false,
        wasPreemptiveTimeout: false,
        hadSummarization: false,
      });

      const wideEvent = JSON.parse(String(logSpy.mock.calls[0][0]));
      expect(wideEvent.request_id).toBe("fra1::provider-metadata");
      expect(wideEvent.model).toMatchObject({
        configured: "model-opus-4.6",
        actual: "anthropic/claude-opus-4.6",
        provider_name: "Anthropic Vertex",
        openrouter_generation_id: "gen-123",
        openrouter_request_id: "req-123",
        openrouter_strategy: "direct",
        openrouter_upstream_inference_cost: 0.00016,
      });
      expect(wideEvent.model).not.toHaveProperty("provider_gateway");
    } finally {
      logSpy.mockRestore();
    }
  });

  it("uses OpenRouter upstream inference cost from raw usage cost details in wide events", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_provider_usage_cost_details",
        endpoint: "/api/chat",
      });
      chatLogger.setRequestDetails({
        mode: "ask",
        isRegenerate: false,
      });
      chatLogger.setUser({ id: "user_123", subscription: "pro" });
      chatLogger.setChat(
        {
          messageCount: 1,
          estimatedInputTokens: 100,
          isNewChat: false,
          notesEnabled: false,
        },
        "model-opus-4.6",
      );
      chatLogger.setStreamResponse(
        "anthropic/claude-opus-4.6",
        {
          inputTokens: 5264,
          outputTokens: 18,
          raw: {
            cost: 0,
            cost_details: {
              upstream_inference_cost: 0.0030955,
            },
          },
        },
        {
          provider_name: "Google",
          openrouter_generation_id: "gen-123",
          openrouter_is_byok: true,
        },
      );
      chatLogger.emitSuccess({
        finishReason: "stop",
        wasAborted: false,
        wasPreemptiveTimeout: false,
        hadSummarization: false,
      });

      const wideEvent = JSON.parse(String(logSpy.mock.calls[0][0]));
      expect(wideEvent.usage.total_cost).toBeCloseTo(0.0030955);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("logs OpenRouter's charged cost for non-BYOK usage", () => {
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_non_byok_provider_cost",
        endpoint: "/api/chat",
      });
      chatLogger.setRequestDetails({ mode: "ask", isRegenerate: false });
      chatLogger.setUser({ id: "user_123", subscription: "pro" });
      chatLogger.setChat(
        {
          messageCount: 1,
          estimatedInputTokens: 100,
          isNewChat: false,
          notesEnabled: false,
        },
        "model-opus-4.6",
      );
      chatLogger.setStreamResponse(
        "anthropic/claude-opus-4.6",
        {
          inputTokens: 5264,
          outputTokens: 18,
          raw: {
            cost: 0.0015,
            cost_details: { upstream_inference_cost: 0.0012 },
          },
        },
        { openrouter_is_byok: false },
      );
      chatLogger.emitSuccess({
        finishReason: "stop",
        wasAborted: false,
        wasPreemptiveTimeout: false,
        hadSummarization: false,
      });

      const wideEvent = JSON.parse(String(logSpy.mock.calls[0][0]));
      expect(wideEvent.usage.total_cost).toBeCloseTo(0.0015);
    } finally {
      logSpy.mockRestore();
    }
  });
});

describe("createChatLogger provider stream timeout", () => {
  it("logs upstream idle timeouts as provider timeout warnings with the provider message", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_timeout",
        endpoint: "/api/agent-long",
      });
      const err = {
        code: 502,
        message: "Upstream idle timeout exceeded",
      };

      chatLogger.recordProviderError(err, {
        mode: "agent",
        model: "agent-model",
        requestedModelSlug: "x-ai/grok-4.6",
      });
      chatLogger.emitUnexpectedError(err);

      const warnOutput = warnSpy.mock.calls.flat().map(String).join("\n");
      const errorOutput = errorSpy.mock.calls.flat().map(String).join("\n");
      const wideEvents = logSpy.mock.calls.flat().map(String).join("\n");

      expect(warnOutput).toContain("Provider stream timeout");
      expect(warnOutput).toContain('"provider_error_category":"timeout"');
      expect(errorOutput).not.toContain("Unexpected error in chat route");
      expect(errorOutput).not.toContain("Provider streaming error");
      expect(wideEvents).toContain('"type":"ProviderTimeout"');
      expect(wideEvents).toContain(
        '"message":"Upstream idle timeout exceeded"',
      );
      expect(wideEvents).toContain('"retriable":true');
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("uses nested provider status codes in wide events", () => {
    const warnSpy = jest.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    const logSpy = jest.spyOn(console, "log").mockImplementation(() => {});

    try {
      const chatLogger = createChatLogger({
        chatId: "chat_provider_code",
        endpoint: "/api/agent-long",
      });
      const err = {
        message: "Provider request failed",
        responseBody: JSON.stringify({
          error: {
            code: 502,
            message: "Provider overloaded",
          },
        }),
      };

      chatLogger.recordProviderError(err, {
        mode: "agent",
        model: "agent-model",
      });
      chatLogger.emitUnexpectedError(err);

      const wideEvent = JSON.parse(String(logSpy.mock.calls[0][0]));
      expect(wideEvent.status_code).toBe(502);
      expect(wideEvent.provider_error.status_code).toBe(502);
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });
});

it.each([
  ["ask", "success", true, "stop", false, true],
  ["agent", "success", true, "stop", false, true],
  ["ask", "success", false, "stop", false, false],
  ["agent", "error", false, "error", false, false],
  ["agent", "aborted", true, "stop", false, false],
  ["agent", "success", true, "length", false, false],
  ["agent", "success", true, "doom-loop", false, false],
  ["agent", "success", true, "compaction-incomplete", false, false],
  ["agent", "success", true, "context-limit", false, false],
  ["agent", "success", true, "budget-exhausted", false, false],
  ["agent", "success", true, "tool-calls", false, false],
  ["agent", "success", true, "content-filter", false, false],
  ["agent", "success", true, undefined, false, false],
  ["agent", "success", true, "stop", true, false],
] as const)(
  "records experiment terminal outcome (%s %s)",
  (
    mode,
    outcome,
    hasResponseContent,
    finishReason,
    stepLimitReached,
    naturalCompletion,
  ) => {
    const capture = jest.fn();
    const startedAt = Date.now() - 250;
    captureAgentCompletionAnalytics({
      abliteratedProviderSummary: undefined,
      posthog: { capture } as any,
      userId: "user",
      chatId: "chat",
      endpoint: "/api/chat",
      mode,
      subscription: "free",
      outcome,
      hasResponseContent,
      finishReason,
      responseMessageId: "recovered-message",
      selectedModel: "model-deepseek-v4.1-flash-1017-pro",
      configuredModelId: "deepseek/deepseek-v4.1-flash-1017",
      responseModel: "z-ai/glm-5.3-flash",
      fallbackServed: true,
      sandboxInfo: null,
      chatLogger: undefined,
      stepLimitTelemetry: { stepLimitReached } as any,
      experiment: {
        key: "free_ask_deepseek_1214_conversion_v3",
        variant: "test",
        requestId: "original-request",
        startedAt,
        firstModelChunkAt: startedAt + 50,
      },
    });
    const events = capture.mock.calls
      .map(([e]) => e as any)
      .filter((e) => e.event === "free_ask_model_response_outcome");
    expect(events).toHaveLength(1);
    expect(events[0].properties).toMatchObject({
      experiment_request_id: "original-request",
      message_id: "recovered-message",
      experiment_variant: "test",
      mode,
      outcome,
      has_response_content: hasResponseContent,
      natural_completion: naturalCompletion,
      natural_completion_version: 2,
      fallback_served: true,
      response_model: "z-ai/glm-5.3-flash",
      time_to_first_chunk_ms: 50,
      $insert_id: "original-request:free-ask-1214-outcome",
      $process_person_profile: false,
    });
    expect(events[0].properties.duration_ms).toBeGreaterThanOrEqual(250);
  },
);

it.each(["success", "error", "aborted"] as const)(
  "retains Free Ask first assignment through fallback and %s termination",
  (outcome) => {
    const capture = jest.fn();
    const startedAt = Date.now() - 250;
    captureAgentCompletionAnalytics({
      posthog: { capture } as any,
      userId: "synthetic",
      chatId: "synthetic-chat",
      endpoint: "/api/chat",
      mode: "ask",
      subscription: "free",
      outcome,
      hasResponseContent: outcome === "success",
      finishReason: outcome === "success" ? "stop" : "error",
      responseMessageId: "recovered-message",
      selectedModel: "ask-model-free-deepseek-v41",
      configuredModelId: "deepseek/deepseek-v4.1-flash-1214",
      responseModel: "z-ai/glm-5.3-flash",
      fallbackServed: true,
      sandboxInfo: null,
      chatLogger: undefined,
      abliteratedProviderSummary: undefined,
      experiment: {
        key: "free_ask_deepseek_1214_conversion_v3",
        variant: "test",
        requestId: "original-request",
        startedAt,
        firstModelChunkAt: startedAt + 50,
      },
    });
    const events = capture.mock.calls.map(([event]) => event);
    const terminal = events.filter(
      (event) => event.event === "free_ask_model_response_outcome",
    );
    expect(terminal).toHaveLength(1);
    expect(terminal[0].properties).toMatchObject({
      experiment_request_id: "original-request",
      experiment_key: "free_ask_deepseek_1214_conversion_v3",
      experiment_variant: "test",
      message_id: "recovered-message",
      outcome,
      has_response_content: outcome === "success",
      natural_completion: outcome === "success",
      response_model: "z-ai/glm-5.3-flash",
      fallback_served: true,
      time_to_first_chunk_ms: 50,
      $insert_id: "original-request:free-ask-1214-outcome",
    });
    expect(terminal[0].properties.duration_ms).toBeGreaterThanOrEqual(250);
    expect(
      events.some((event) => event.event === "paid_model_response_outcome"),
    ).toBe(false);
  },
);

it("separates marked handoff reads in existing fingerprints without changing ordinary provider groups", () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  const phWarn = jest.spyOn(phLogger, "warn").mockImplementation(() => {});
  try {
    const logger = createChatLogger({
      chatId: "fixture",
      endpoint: "/api/chat",
    });
    for (const marked of [false, true]) {
      // An arbitrary public origin property is not evidence of a local read.
      const error = Object.assign(new Error("read ECONNRESET"), {
        origin: "browser_handoff_read",
      });
      if (marked) {
        try {
          rethrowBrowserHandoffReadError(error);
        } catch (failure) {
          expect(failure).toBe(error);
        }
      }
      logger.recordProviderError(error, { requestedModelSlug: "test/model" });
    }
    const fields = phWarn.mock.calls.map(
      (call) => call[1] as Record<string, unknown>,
    );
    expect(fields).toHaveLength(2);
    expect(fields[0].providerErrorFingerprint).toBe(
      "provider_error|stream_terminated|provider_test|model_test/model",
    );
    expect(fields[1].providerErrorFingerprint).toBe(
      "provider_error|stream_terminated|origin_browser_handoff_read",
    );
    expect(fields[0].errorOrigin).toBeUndefined();
    expect(fields[1].errorOrigin).toBe("browser_handoff_read");
  } finally {
    warn.mockRestore();
    phWarn.mockRestore();
  }
});

it("does not attribute a handoff read failure to the preceding provider request", () => {
  const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
  const log = jest.spyOn(console, "log").mockImplementation(() => {});
  const phWarn = jest.spyOn(phLogger, "warn").mockImplementation(() => {});
  try {
    const logger = createChatLogger({
      chatId: "handoff",
      endpoint: "/api/agent",
    });
    const metadata = {
      provider_name: "PreviousProvider",
      openrouter_generation_id: "gen-previous",
      openrouter_request_id: "req-previous",
      openrouter_upstream_id: "upstream-previous",
    };
    const request = {
      model: "previous-configured",
      requested_model_slug: "previous/model",
      step_index: 27,
      source: "prepare_step",
    };
    logger.setModelResponse("previous/response", metadata);
    logger.recordProviderRequestDiagnostics(request);
    const cause = Object.freeze(
      Object.assign(new Error("socket reset"), { code: "ECONNRESET" }),
    );
    const error = Object.freeze(new Error("read ECONNRESET", { cause }));
    try {
      rethrowBrowserHandoffReadError(error);
    } catch (failure) {
      expect(failure).toBe(error);
    }
    logger.recordProviderError(error, {
      mode: "agent",
      model: request.model,
      requestedModelSlug: request.requested_model_slug,
      fallbackModelSlugs: ["previous/fallback"],
      providerRequest: request,
      openRouterMetadata: metadata,
    });
    expect(error.cause).toBe(cause);
    expect(phWarn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    const fields = phWarn.mock.calls[0][1] as Record<string, unknown>;
    expect(fields).toMatchObject({
      errorOrigin: "browser_handoff_read",
      provider_attribution_available: false,
      providerErrorFingerprint:
        "provider_error|stream_terminated|origin_browser_handoff_read",
    });
    expect(fields.provider_request).toBeUndefined();
    const failureEvents = JSON.stringify([warn.mock.calls, phWarn.mock.calls]);
    expect(failureEvents).not.toMatch(/previous|PreviousProvider/);
    logger.emitUnexpectedError(error);
    const wideEvent = JSON.parse(String(log.mock.calls.at(-1)![0]));
    expect(JSON.stringify(wideEvent.provider_error)).not.toMatch(
      /previous|PreviousProvider/,
    );
    expect(wideEvent.provider_error.provider_error_fingerprint).toBe(
      fields.providerErrorFingerprint,
    );
    // Prior successful-call history remains useful, but does not own this failure.
    expect(wideEvent.model.provider_name).toBe("PreviousProvider");
    expect(wideEvent.provider_request).toEqual(request);
  } finally {
    warn.mockRestore();
    log.mockRestore();
    phWarn.mockRestore();
  }
});

// These events use separate branches in the shared reporter. Both must reject
// interrupted work even when earlier steps produced usable assistant text.
it.each(["ask", "agent"] as const)(
  "classifies Free %s natural completions using the final stop reason",
  (mode) => {
    for (const finishReason of [
      "stop",
      "doom-loop",
      "timeout",
      "step-limit",
      undefined,
    ]) {
      const capture = jest.fn();
      captureAgentCompletionAnalytics({
        posthog: { capture } as any,
        userId: "fixture-user",
        chatId: "fixture-chat",
        endpoint: "/api/chat",
        mode,
        subscription: "free",
        outcome: "success",
        hasResponseContent: true,
        finishReason,
        sandboxInfo: null,
        chatLogger: undefined,
        abliteratedProviderSummary: undefined,
        selectedModel: "model-inference-cyber",
        experiment: {
          key: "abliterated_free_three_steps_default_v1",
          variant: "test",
          requestId: "fixture-request",
        },
      });
      expect(capture).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "abliterated_model_response_outcome",
          properties: expect.objectContaining({
            outcome: "success",
            natural_completion: finishReason === "stop",
            natural_completion_version: 2,
          }),
        }),
      );
    }
  },
);
