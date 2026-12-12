import type { LanguageModel } from "ai";
import { AbliteratedModelTelemetry } from "../abliterated-model";
import { guardLanguageModelProviderResponse } from "@/lib/ai/provider-response-guard";
import { withStreamErrorParts } from "@/lib/ai/stream-error-parts";
import { PLATFORM_AUTHORIZATION_ANNOTATION } from "@/lib/chat/platform-authorization";
import {
  ABLITERATED_PRO_THREE_STEPS_KEY,
  ABLITERATED_FREE_THREE_STEPS_KEY,
  ABLITERATED_FREE_THREE_STEPS_DEFAULT_KEY,
  ABLITERATED_EXPERIMENT_KEY,
  ABLITERATED_PAID_FIRST_STEP_KEY,
  ABLITERATED_PAID_MODERATED_DEFAULT_KEY,
  ABLITERATED_PAID_THREE_STEPS_KEY,
  ABLITERATED_PAID_MODERATED_THREE_STEPS_DEFAULT_KEY,
} from "@/lib/experiments/abliterated-model";

const finishPart = {
  type: "finish",
  finishReason: { unified: "stop", raw: "stop" },
  usage: {
    inputTokens: { total: 10, cacheRead: 2 },
    outputTokens: { total: 5, reasoning: 1 },
  },
};
function model(
  parts: unknown[],
  fails = false,
  modelId = "deepseek-v4.1-flash-1017-cyber",
): LanguageModel {
  return {
    specificationVersion: "v3",
    provider: "test",
    modelId,
    supportedUrls: {},
    doGenerate: jest.fn(),
    doStream: jest.fn(async () => {
      if (fails) throw new Error("private provider error");
      return {
        stream: new ReadableStream({
          start(controller) {
            parts.forEach((p) => controller.enqueue(p));
            controller.close();
          },
        }),
      };
    }),
  } as unknown as LanguageModel;
}
async function consumeModel(source: LanguageModel, annotated = false) {
  if (typeof source === "string") throw new Error("unexpected model ID");
  const result = await source.doStream({
    prompt: annotated
      ? [
          {
            role: "user",
            content: [
              { type: "text", text: PLATFORM_AUTHORIZATION_ANNOTATION },
            ],
          },
        ]
      : [],
    maxOutputTokens: 100,
  });
  const reader = result.stream.getReader();
  const output = [];
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    output.push(next.value);
  }
  return output;
}
/** Serves text, then stops at the length limit: a retained `truncated` outcome. */
function truncatedModel(modelId?: string): LanguageModel {
  return model(
    [
      { type: "text-delta", id: "t", delta: "ok" },
      { ...finishPart, finishReason: { unified: "length", raw: "length" } },
    ],
    false,
    modelId,
  );
}
async function consume(
  telemetry: AbliteratedModelTelemetry,
  source: LanguageModel,
  stepIndex = 0,
) {
  return consumeModel(telemetry.wrap(source, stepIndex));
}
describe("treatment stream telemetry", () => {
  const capture = jest.fn();
  const create = () =>
    new AbliteratedModelTelemetry({ capture }, "user", {
      assignment: {
        key: ABLITERATED_EXPERIMENT_KEY,
        variant: "test",
        modelKey: "model-inference-cyber",
        baselineModel: "model-deepseek-v4-flash-0731",
      },
      messageId: "message",
      chatId: "chat",
      mode: "ask",
      subscription: "pro",
    });
  it.each([
    [ABLITERATED_FREE_THREE_STEPS_KEY, "control"],
    [ABLITERATED_FREE_THREE_STEPS_KEY, "test"],
    [ABLITERATED_FREE_THREE_STEPS_DEFAULT_KEY, "test"],
  ] as const)(
    "measures Free %s %s routing, retries and tools without exporting content",
    async (key, variant) => {
      capture.mockClear();
      const telemetry = new AbliteratedModelTelemetry({ capture }, "free", {
        assignment: {
          key,
          variant,
          modelKey:
            variant === "test" ? "model-inference-cyber" : "ask-model-free-glm",
          baselineModel: "ask-model-free-glm",
          generationStepLimit: 3,
        },
        messageId: "original",
        chatId: "fixture",
        mode: "ask",
        subscription: "free",
        release: "qa-commit",
      });
      expect(capture).not.toHaveBeenCalled();
      await expect(consume(telemetry, model([], true), 0)).rejects.toThrow();
      const failed = events("abliterated_model_provider_outcome")[0].properties;
      expect(failed).toMatchObject({
        outcome: "error",
        experiment_key: key,
        experiment_variant: variant,
        experiment_request_id: "original",
      });
      if (key === ABLITERATED_FREE_THREE_STEPS_DEFAULT_KEY) {
        expect(failed.routing_policy).toBe(key);
        expect(failed).not.toHaveProperty(`$feature/${key}`);
        expect(failed).not.toHaveProperty(
          `$feature/${ABLITERATED_FREE_THREE_STEPS_KEY}`,
        );
      }
      await consume(
        telemetry,
        model(
          [
            { type: "text-delta", id: "t", delta: "private answer" },
            finishPart,
          ],
          false,
          "z-ai/glm-5.3-flash",
        ),
      );
      const calls = [
        { toolCallId: "secret-id" },
        { toolCallId: "bad", invalid: true },
        { toolCallId: "deny" },
        { toolCallId: "missing" },
        { toolCallId: "thrown" },
      ];
      const results = [
        {
          toolCallId: "secret-id",
          output: { content: "private tool output", exitCode: 0 },
        },
        { toolCallId: "bad", output: { error: "private error" } },
        { toolCallId: "deny", output: { approvalDenied: true } },
        { toolCallId: "unmatched", output: "private unmatched" },
      ];
      telemetry.recordToolStep(calls, results, [{ toolCallId: "thrown" }]);
      telemetry.recordToolStep(calls, results, [{ toolCallId: "thrown" }]);
      telemetry.setMessageId("replacement");
      expect(telemetry.getSummary()).toMatchObject({
        experiment_release: "qa-commit",
        free_three_steps_measurement_version: 1,
        provider_attempt_count: 2,
        provider_error_count: 1,
        time_to_first_visible_content_ms: expect.any(Number),
        experiment_duration_ms: expect.any(Number),
        tool_call_unique_count: 5,
        tool_call_invalid_count: 1,
        tool_result_matched_count: 4,
        tool_result_missing_count: 1,
        tool_result_unmatched_count: 1,
        tool_result_denied_count: 1,
        tool_result_reported_error_count: 2,
        tool_result_without_reported_error_count: 1,
      });
      const encoded = JSON.stringify({
        events: capture.mock.calls,
        summary: telemetry.getSummary(),
      });
      for (const value of [
        "private answer",
        "private tool output",
        "private error",
        "secret-id",
        "private unmatched",
      ])
        expect(encoded).not.toContain(value);
    },
  );
  it.each(["control", "test"] as const)(
    "keeps %s assignment and request linkage through failed attempts and fallback",
    async (variant) => {
      const telemetry = new AbliteratedModelTelemetry({ capture }, "user", {
        assignment: {
          key: ABLITERATED_PRO_THREE_STEPS_KEY,
          variant,
          modelKey:
            variant === "test"
              ? "model-inference-cyber"
              : "model-deepseek-v4-flash-0731",
          baselineModel: "model-deepseek-v4-flash-0731",
          selectionSource: "paid_first_step",
          generationStepLimit: 3,
        },
        messageId: "original",
        chatId: "chat",
        mode: "agent",
        subscription: "pro",
      });
      await expect(consume(telemetry, model([], true))).rejects.toThrow();
      telemetry.setMessageId("replacement");
      await consume(
        telemetry,
        truncatedModel("deepseek/deepseek-v4-flash-0731"),
      );
      const [failed, fallback] = events(
        "abliterated_model_provider_outcome",
      ).map((event) => event.properties);
      expect(failed).toMatchObject({
        outcome: "error",
        experiment_request_id: "original",
        message_id: "original",
      });
      expect(fallback).toMatchObject({
        outcome: "truncated",
        experiment_variant: variant,
        experiment_request_id: "original",
        message_id: "replacement",
        pro_three_steps_measurement_version: 1,
        generation_step_limit: 3,
        response_model: "deepseek/deepseek-v4-flash-0731",
      });
      expect(telemetry.getSummary()).toMatchObject({
        provider_attempt_count: 2,
        provider_error_count: 1,
        provider_truncated_count: 1,
        provider_pending_count: 0,
      });
      expect(telemetry.getRoutingMarker(true).completed).toBe(false);
    },
  );
  beforeEach(() => capture.mockClear());
  const events = (name: string) =>
    capture.mock.calls.map(([event]) => event).filter((e) => e.event === name);
  const answer = [{ type: "text-delta", id: "t", delta: "answer" }, finishPart];

  it.each([false, true])(
    "reports actual baseline annotation presence=%s rather than inferring it from the model",
    async (annotated) => {
      const telemetry = create();
      await consumeModel(
        telemetry.wrap(truncatedModel("deepseek/baseline"), 0),
        annotated,
      );
      expect(
        events("abliterated_model_provider_outcome")[0].properties
          .platform_authorization_context,
      ).toBe(annotated ? "standard" : "not_appended");
      expect(JSON.stringify(capture.mock.calls)).not.toContain(
        PLATFORM_AUTHORIZATION_ANNOTATION,
      );
      expect(telemetry.getSummary()).toMatchObject({
        provider_annotation_telemetry_version: 1,
        provider_annotated_attempt_count: annotated ? 1 : 0,
        provider_annotated_served_count: annotated ? 1 : 0,
      });
    },
  );

  it("separates a successful Inference step and planned baseline continuation from fallback", async () => {
    const telemetry = create();
    await consume(telemetry, model(answer));
    await consumeModel(
      telemetry.wrap(model(answer, false, "deepseek/baseline"), 1, {
        plannedBaselineContinuation: true,
      }),
    );
    expect(telemetry.getSummary()).toMatchObject({
      model_routing_telemetry_version: 1,
      planned_baseline_attempt_count: 1,
      provider_error_recovery_attempt_count: 0,
      fallback_served: false,
    });
  });

  it("records initial vision selection without inventing a provider failure", async () => {
    const telemetry = create();
    await consumeModel(
      telemetry.wrap(model(answer, false, "deepseek/vision"), 0, {
        visionRoute: true,
      }),
    );
    expect(telemetry.getSummary()).toMatchObject({
      vision_route_attempt_count: 1,
      provider_inference_attempt_count: 0,
      inference_provider_error_count: 0,
      fallback_served: false,
    });
  });

  it("requires a recovering call to serve content before counting error fallback", async () => {
    const telemetry = create();
    await expect(consume(telemetry, model([], true))).rejects.toThrow();
    expect(telemetry.getSummary()).toMatchObject({
      inference_provider_error_count: 1,
      provider_error_recovery_attempt_count: 0,
      fallback_served: false,
    });
    telemetry.setMessageId("replacement");
    await consume(telemetry, model([finishPart], false, "deepseek/baseline"));
    expect(telemetry.getSummary()).toMatchObject({
      provider_error_recovery_attempt_count: 1,
      provider_error_recovery_served: false,
      fallback_served: false,
    });
    await consume(telemetry, model(answer, false, "deepseek/baseline"));
    expect(telemetry.getSummary()).toMatchObject({
      provider_error_recovery_attempt_count: 2,
      provider_error_fallback_served: true,
      fallback_served: true,
    });
  });

  it("retains confirmed error fallback through later successful baseline steps", async () => {
    const telemetry = create();
    await expect(consume(telemetry, model([], true))).rejects.toThrow();
    telemetry.setMessageId("replacement");
    await consume(telemetry, model(answer, false, "deepseek/baseline"));
    await consume(telemetry, model(answer, false, "deepseek/baseline"), 1);
    expect(telemetry.getSummary()).toMatchObject({
      inference_provider_error_count: 1,
      baseline_provider_error_count: 0,
      provider_error_recovery_attempt_count: 1,
      provider_error_recovery_served: true,
      provider_error_fallback_served: true,
      fallback_served: true,
    });
  });

  it("attributes a later same-model disconnect recovery to baseline, not Inference fallback", async () => {
    const telemetry = create();
    await consume(telemetry, model(answer));
    await expect(
      consume(telemetry, model([], true, "deepseek/baseline"), 32),
    ).rejects.toThrow();
    await consume(telemetry, model(answer, false, "deepseek/baseline"), 33);
    expect(telemetry.getSummary()).toMatchObject({
      inference_provider_error_count: 0,
      baseline_provider_error_count: 1,
      provider_error_recovery_served: true,
      provider_error_fallback_served: false,
      fallback_served: false,
    });
  });

  it("separates output recovery from provider errors", async () => {
    const telemetry = create();
    await consume(telemetry, model([finishPart]));
    await consume(telemetry, model(answer, false, "deepseek/baseline"));
    expect(telemetry.getSummary()).toMatchObject({
      output_recovery_attempt_count: 1,
      output_recovery_fallback_served: true,
      inference_provider_error_count: 0,
      provider_error_fallback_served: false,
      fallback_served: true,
    });
  });

  it("counts a configured upstream fallback even without an application error", async () => {
    const telemetry = create();
    await consumeModel(
      telemetry.wrap(
        model(
          [
            { type: "response-metadata", modelId: "deepseek/fallback" },
            ...answer,
          ],
          false,
          "deepseek/primary",
        ),
        1,
        { fallbackModels: ["deepseek/fallback"] },
      ),
    );
    expect(telemetry.getSummary()).toMatchObject({
      upstream_model_fallback_served: true,
      provider_error_fallback_served: false,
      fallback_served: true,
    });
  });

  it("recognizes late response metadata but does not count reasoning-only output as served", async () => {
    const telemetry = create();
    await consumeModel(
      telemetry.wrap(
        model(
          [
            { type: "reasoning-delta", id: "r", delta: "reasoning" },
            { type: "response-metadata", modelId: "deepseek/fallback" },
            finishPart,
          ],
          false,
          "deepseek/primary",
        ),
        0,
        { fallbackModels: ["deepseek/fallback"] },
      ),
    );
    expect(telemetry.getSummary().fallback_served).toBe(false);
    const other = create();
    await consumeModel(
      other.wrap(
        model(
          [
            answer[0],
            { type: "response-metadata", modelId: "deepseek/fallback" },
            finishPart,
          ],
          false,
          "deepseek/primary",
        ),
        0,
        { fallbackModels: ["deepseek/fallback"] },
      ),
    );
    expect(other.getSummary().upstream_model_fallback_served).toBe(true);
  });
  it("summarizes successful Ask attempts, sending only each Inference request", async () => {
    const telemetry = create();
    const parts = [
      { type: "text-delta", id: "t", delta: "private answer" },
      finishPart,
    ];
    expect(await consume(telemetry, model(parts))).toEqual(parts);
    await consume(telemetry, model(parts), 1);
    telemetry.setMessageId("replacement");
    // No eligibility, exposure, linkage or routine success events.
    expect(capture.mock.calls.map(([event]) => event.event)).toEqual([
      "inference_cyber_requested",
      "inference_cyber_requested",
    ]);
    expect(events("inference_cyber_requested")[0].properties).toMatchObject({
      mode: "ask",
      generation_step: 1,
      assigned_platform_authorization_context: "not_appended",
      generation_step_limit: 1,
    });
    expect(telemetry.getSummary()).toMatchObject({
      telemetry_version: 2,
      provider_attempt_count: 2,
      provider_completed_count: 2,
      provider_pending_count: 0,
      provider_inference_attempt_count: 2,
      provider_input_tokens: 20,
      provider_output_tokens: 10,
      provider_cache_read_tokens: 4,
    });
    expect(JSON.stringify(capture.mock.calls)).not.toContain("private answer");
  });
  it.each(["test", "control"] as const)(
    "sends no per-step Agent events across 500 successful steps for %s",
    async (variant) => {
      const telemetry = new AbliteratedModelTelemetry({ capture }, "user", {
        assignment: {
          key: ABLITERATED_EXPERIMENT_KEY,
          variant,
          modelKey:
            variant === "test"
              ? "model-inference-cyber"
              : "model-deepseek-v4-flash-0731",
          baselineModel: "model-deepseek-v4-flash-0731",
        },
        messageId: "message",
        chatId: "chat",
        mode: "agent",
        subscription: "free",
      });
      const parts = [
        { type: "text-delta", id: "t", delta: "private answer" },
        finishPart,
      ];
      for (let step = 0; step < 500; step++) {
        const source = model(
          parts,
          false,
          step === 0 && variant === "test"
            ? "deepseek-v4.1-flash-1017-cyber"
            : "deepseek/deepseek-v4-flash-0731",
        );
        expect(await consume(telemetry, source, step)).toEqual(parts);
      }
      // `hackerai-agent_run` carries these totals, including Inference
      // requests, so a successful Agent response sends nothing per step.
      expect(capture).not.toHaveBeenCalled();
      expect(telemetry.getSummary()).toMatchObject({
        provider_attempt_count: 500,
        provider_outcome_count: 500,
        provider_completed_count: 500,
        provider_pending_count: 0,
        provider_continuation_completed_count: 499,
        provider_inference_attempt_count: variant === "test" ? 1 : 0,
        provider_baseline_attempt_count: variant === "test" ? 499 : 500,
        provider_usage_reported_count: 500,
        provider_input_tokens: 5000,
        provider_output_tokens: 2500,
        provider_cache_read_tokens: 1000,
        provider_reasoning_tokens: 500,
      });
      expect(
        telemetry.getSummary().provider_estimated_cost_dollars,
      ).toBeGreaterThan(0);
      expect(JSON.stringify(capture.mock.calls)).not.toContain(
        "private answer",
      );
    },
  );
  it.each([
    ["length", "truncated"],
    ["content-filter", "content_filter"],
    ["error", "error"],
    ["stop", "empty"],
  ])("retains later-step %s diagnostics", async (reason, outcome) => {
    const telemetry = create();
    await consume(
      telemetry,
      model([
        { ...finishPart, finishReason: { unified: reason, raw: reason } },
      ]),
      499,
    );
    expect(
      events("abliterated_model_provider_outcome")[0].properties,
    ).toMatchObject({ generation_step: 500, outcome });
    expect(telemetry.getSummary()).toMatchObject({
      provider_attempt_count: 1,
      provider_outcome_count: 1,
      [`provider_${outcome}_count`]: 1,
    });
  });
  it("retains late failures and totals across fallback message replacement", async () => {
    const telemetry = create();
    await expect(consume(telemetry, model([], true), 4)).rejects.toThrow();
    telemetry.setMessageId("fallback-message");
    await consume(
      telemetry,
      model(
        [{ type: "text-delta", id: "t", delta: "ok" }, finishPart],
        false,
        "deepseek/deepseek-v4-flash-0731",
      ),
      4,
    );
    expect(events("abliterated_model_provider_outcome")).toHaveLength(1);
    expect(
      events("abliterated_model_provider_outcome")[0].properties,
    ).toMatchObject({
      generation_step: 5,
      outcome: "error",
      experiment_request_id: "message",
      message_id: "message",
    });
    expect(telemetry.getSummary()).toMatchObject({
      provider_attempt_count: 2,
      provider_error_count: 1,
      provider_completed_count: 1,
      provider_usage_reported_count: 1,
    });
  });
  it("retains a failed attempt and leaves the served fallback to the summary", async () => {
    const telemetry = create();
    await expect(consume(telemetry, model([], true))).rejects.toThrow();
    await consume(
      telemetry,
      model([
        { type: "response-metadata", modelId: "fallback-model" },
        { type: "text-delta", id: "t", delta: "ok" },
        finishPart,
      ]),
    );
    expect(
      events("abliterated_model_provider_outcome").map(
        (event) => event.properties,
      ),
    ).toEqual([expect.objectContaining({ outcome: "error", attempt: 1 })]);
    expect(telemetry.getSummary()).toMatchObject({
      provider_attempt_count: 2,
      provider_error_count: 1,
      provider_completed_count: 1,
    });
    expect(JSON.stringify(capture.mock.calls)).not.toContain(
      "private provider error",
    );
  });
  it("counts an error followed by finish only once", async () => {
    const telemetry = create();
    await consume(
      telemetry,
      model([{ type: "error", error: "private error" }, finishPart]),
      3,
    );
    expect(events("abliterated_model_provider_outcome")).toHaveLength(1);
    expect(telemetry.getSummary()).toMatchObject({
      provider_outcome_count: 1,
      provider_error_count: 1,
      provider_completed_count: 0,
      provider_pending_count: 0,
    });
  });
  it("retains incomplete continuation outcomes", async () => {
    const telemetry = create();
    await consume(telemetry, model([]), 2);
    expect(
      events("abliterated_model_provider_outcome")[0].properties.outcome,
    ).toBe("incomplete");
    expect(telemetry.getSummary().provider_incomplete_count).toBe(1);
  });
  it("propagates cancellation and retains the aborted continuation outcome", async () => {
    const telemetry = create();
    const source = model([]);
    if (typeof source === "string") throw new Error("unexpected model");
    const cancel = jest.fn();
    source.doStream = jest.fn(async () => ({
      stream: new ReadableStream({ cancel }),
    }));
    const wrapped = telemetry.wrap(source, 4);
    if (typeof wrapped === "string") throw new Error("unexpected model");
    const result = await wrapped.doStream({ prompt: [] });
    const pending = telemetry.getSummary();
    expect(pending.provider_pending_count).toBe(1);
    await result.stream.cancel("stop");
    expect(cancel).toHaveBeenCalledWith("stop");
    expect(
      events("abliterated_model_provider_outcome")[0].properties,
    ).toMatchObject({ generation_step: 5, outcome: "aborted" });
    expect(telemetry.getSummary()).toMatchObject({
      provider_aborted_count: 1,
      provider_pending_count: 0,
      provider_outcome_count: 1,
    });
    expect(pending.provider_pending_count).toBe(1); // snapshots cannot change after capture
  });
  it("records a stop that reaches the stream as an error part as aborted", async () => {
    const telemetry = create();
    const stop = new AbortController();
    const source = model([]);
    if (typeof source === "string") throw new Error("unexpected model");
    // Ask's direct Inference adapter rejects its reader when the user's stop
    // aborts the request; stream-error-parts turns that into an error part.
    source.doStream = jest.fn(async () => ({
      stream: new ReadableStream({
        start(controller) {
          controller.enqueue({ type: "reasoning-delta", id: "r", delta: "…" });
          stop.signal.addEventListener("abort", () =>
            controller.error(new DOMException("stopped", "AbortError")),
          );
        },
      }),
    }));
    const wrapped = telemetry.wrap(withStreamErrorParts(source), 0);
    if (typeof wrapped === "string") throw new Error("unexpected model");
    const result = await wrapped.doStream({
      prompt: [],
      abortSignal: stop.signal,
    });
    const reader = result.stream.getReader();
    await reader.read();
    stop.abort();
    expect((await reader.read()).value).toMatchObject({ type: "error" });
    expect(
      events("abliterated_model_provider_outcome")[0].properties.outcome,
    ).toBe("aborted");
    expect(telemetry.getSummary()).toMatchObject({
      provider_aborted_count: 1,
      provider_error_count: 0,
      inference_provider_error_count: 0,
    });
  });
  it("does not call reasoning-only output a successful answer", async () => {
    await consume(
      create(),
      model([
        { type: "reasoning-delta", id: "r", delta: "private reasoning" },
        finishPart,
      ]),
    );
    expect(
      events("abliterated_model_provider_outcome")[0].properties.outcome,
    ).toBe("empty");
    expect(JSON.stringify(capture.mock.calls)).not.toContain(
      "private reasoning",
    );
  });
  it.each(["length", "content-filter", "error"])(
    "records %s without counting it as completion",
    async (reason) => {
      await consume(
        create(),
        model([
          { ...finishPart, finishReason: { unified: reason, raw: reason } },
        ]),
      );
      expect(
        events("abliterated_model_provider_outcome")[0].properties.outcome,
      ).not.toBe("completed");
    },
  );
  it("records content-filter usage before the response guard emits its error", async () => {
    const telemetry = create();
    const telemetryModel = telemetry.wrap(
      model([
        {
          ...finishPart,
          finishReason: { unified: "content-filter", raw: "content-filter" },
        },
      ]),
      0,
    );
    const output = await consumeModel(
      guardLanguageModelProviderResponse(telemetryModel),
    );

    expect(output.map((part) => part.type)).toEqual(["error", "finish"]);
    expect(
      events("abliterated_model_provider_outcome")[0].properties,
    ).toMatchObject({
      outcome: "content_filter",
      finish_reason: "content-filter",
      input_tokens: 10,
      output_tokens: 5,
    });
  });
  it("tracks tool activity without recording tool inputs", async () => {
    const telemetry = create();
    await consume(
      telemetry,
      model([
        {
          type: "tool-call",
          toolCallId: "t",
          toolName: "shell",
          input: "private payload",
        },
        finishPart,
      ]),
    );
    expect(telemetry.getSummary()).toMatchObject({
      provider_tool_call_count: 1,
      provider_completed_count: 1,
    });
    expect(
      JSON.stringify([capture.mock.calls, telemetry.getSummary()]),
    ).not.toContain("private payload");
  });
  it("leaves streams working when analytics fails", async () => {
    capture.mockImplementation(() => {
      throw new Error("analytics offline");
    });
    expect(await consume(create(), model([finishPart]))).toEqual([finishPart]);
    capture.mockReset();
  });
  it("persists actual successful Inference use after later baseline steps", async () => {
    const telemetry = create();
    const parts = [{ type: "text-delta", id: "t", delta: "ok" }, finishPart];
    expect(telemetry.getRoutingMarker(true).completed).toBe(false);
    await consume(telemetry, model(parts));
    await consume(
      telemetry,
      model([{ type: "response-metadata", modelId: "baseline" }, ...parts]),
      1,
    );
    expect(telemetry.getRoutingMarker(true)).toEqual({
      version: 1,
      source: "moderation",
      completed: true,
    });
    expect(telemetry.getRoutingMarker(false).completed).toBe(false);
    telemetry.setMessageId("retry");
    expect(telemetry.getRoutingMarker(true).completed).toBe(false);
  });
  it("does not persist failed, empty, or fallback output as an independent seed", async () => {
    for (const parts of [
      [finishPart],
      [
        { type: "text-delta", id: "t", delta: "partial" },
        { type: "error", error: "failure" },
      ],
      [
        { type: "response-metadata", modelId: "baseline" },
        { type: "text-delta", id: "t", delta: "ok" },
        finishPart,
      ],
    ]) {
      const telemetry = create();
      await consume(telemetry, model(parts));
      expect(telemetry.getRoutingMarker(true).completed).toBe(false);
    }
  });
  it("retains inherited provenance even when the provider succeeds", async () => {
    const telemetry = new AbliteratedModelTelemetry({ capture }, "user", {
      assignment: {
        key: ABLITERATED_EXPERIMENT_KEY,
        variant: "test",
        modelKey: "model-inference-cyber",
        baselineModel: "model-deepseek-v4-flash-0731",
        selectionSource: "history",
        independentHistoryCount: 2,
      },
      messageId: "m",
      chatId: "c",
      mode: "agent",
      subscription: "pro",
    });
    await consume(
      telemetry,
      model([{ type: "text-delta", id: "t", delta: "ok" }, finishPart]),
    );
    expect(telemetry.getRoutingMarker(true)).toEqual({
      version: 1,
      source: "history",
      completed: true,
    });
    await consume(telemetry, truncatedModel(), 1);
    expect(
      events("abliterated_model_provider_outcome")[0].properties,
    ).toMatchObject({
      selection_source: "history",
      moderation_eligible: false,
      independent_history_count: 2,
    });
  });
  it.each(["control", "test"] as const)(
    "records %s step policy on retained attempt outcomes",
    async (variant) => {
      const generationStepLimit = variant === "test" ? 3 : 1;
      const telemetry = new AbliteratedModelTelemetry({ capture }, "user", {
        assignment: {
          key: ABLITERATED_PAID_THREE_STEPS_KEY,
          variant,
          generationStepLimit,
          modelKey: "model-inference-cyber",
          baselineModel: "model-grok-4.6",
          selectionSource: "moderation",
        },
        messageId: "m",
        chatId: "c",
        mode: "agent",
        subscription: "pro",
      });
      await consume(telemetry, truncatedModel(), 2);
      expect(
        events("abliterated_model_provider_outcome")[0].properties,
      ).toMatchObject({
        experiment_key: ABLITERATED_PAID_THREE_STEPS_KEY,
        [`$feature/${ABLITERATED_PAID_THREE_STEPS_KEY}`]: variant,
        generation_step_limit: generationStepLimit,
        generation_step: 3,
        within_abliteration_step_limit: variant === "test",
      });
      expect(telemetry.getSummary()).toMatchObject({
        generation_step_limit: generationStepLimit,
      });
    },
  );
  it.each([
    ABLITERATED_PAID_MODERATED_DEFAULT_KEY,
    ABLITERATED_PAID_MODERATED_THREE_STEPS_DEFAULT_KEY,
  ])(
    "attributes %s output separately from the retired experiment",
    async (key) => {
      const telemetry = new AbliteratedModelTelemetry({ capture }, "user", {
        assignment: {
          key,
          generationStepLimit:
            key === ABLITERATED_PAID_MODERATED_THREE_STEPS_DEFAULT_KEY ? 3 : 1,
          variant: "test",
          modelKey: "model-inference-cyber",
          baselineModel: "model-grok-4.6",
          selectionSource: "moderation",
          moderationEligible: true,
          moderationChecked: true,
        },
        messageId: "m",
        chatId: "c",
        mode: "agent",
        subscription: "pro",
      });
      await consume(telemetry, truncatedModel());
      expect(
        events("abliterated_model_provider_outcome")[0].properties,
      ).toMatchObject({
        experiment_key: key,
        generation_step_limit:
          key === ABLITERATED_PAID_MODERATED_THREE_STEPS_DEFAULT_KEY ? 3 : 1,
        moderation_checked: true,
        moderation_eligible: true,
        generation_step: 1,
        requested_model: "deepseek-v4.1-flash-1017-cyber",
      });
    },
  );
  it("keeps paid first-step attribution distinct from moderation and history", async () => {
    const telemetry = new AbliteratedModelTelemetry({ capture }, "user", {
      assignment: {
        key: ABLITERATED_PAID_FIRST_STEP_KEY,
        variant: "test",
        modelKey: "model-inference-cyber",
        baselineModel: "model-deepseek-v4-flash-0731",
        selectionSource: "paid_first_step",
        moderationEligible: false,
        moderationChecked: false,
      },
      messageId: "m",
      chatId: "c",
      mode: "agent",
      subscription: "pro",
    });
    await consume(
      telemetry,
      model([{ type: "text-delta", id: "t", delta: "ok" }, finishPart]),
    );
    expect(telemetry.getRoutingMarker(true)).toEqual({
      version: 1,
      source: "paid_first_step",
      completed: true,
    });
    await consume(telemetry, truncatedModel());
    expect(
      events("abliterated_model_provider_outcome")[0].properties,
    ).toMatchObject({
      experiment_key: ABLITERATED_PAID_FIRST_STEP_KEY,
      selection_source: "paid_first_step",
      moderation_eligible: false,
      moderation_checked: false,
      generation_step: 1,
      requested_model: "deepseek-v4.1-flash-1017-cyber",
      response_model: "deepseek-v4.1-flash-1017-cyber",
    });
  });
});
