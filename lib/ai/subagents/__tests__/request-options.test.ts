import { describe, expect, it, jest } from "@jest/globals";
import { createActiveRuntimeBudget } from "@/lib/chat/active-runtime-budget";
import { DEEPSEEK_FLASH_LATEST_MODEL_KEY } from "@/lib/experiments/paid-deepseek-1017";
import { SUBAGENT_RESULT_DEADLINE_SECONDS } from "../contracts";
import {
  buildSubagentProviderOptions,
  getSubagentDeadlineReminder,
} from "../request-options";

describe("subagent request options and active deadline clock", () => {
  it("delegates providerOptions to buildProviderOptions with reasoning, routing, and subagent cache session", () => {
    const options = buildSubagentProviderOptions({
      userId: "user-123",
      subagentId: "subagent-456",
      modelName: "model-deepseek-v4-flash-vision-pro",
      requestedModelSlug: "deepseek/deepseek-v4.1-flash-1017",
      subscription: "pro",
    }) as Record<string, Record<string, unknown>>;

    expect(options.openrouter).toBeDefined();
    expect(options.openrouter.reasoning).toEqual({
      enabled: true,
      effort: "high",
    });
    expect(options.openrouter.user).toBe("user-123");
    expect(typeof options.openrouter.session_id).toBe("string");
  });

  it("preserves forwarded parent tier reasoning policies across Fast, Pro, Auto, and Max children", () => {
    const fast = buildSubagentProviderOptions({
      userId: "user-123",
      subagentId: "subagent-fast",
      modelName: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
      requestedModelSlug: "deepseek/deepseek-v4.1-flash-1017",
      subscription: "pro",
      selectedModelOverride: "hackerai-fast",
    }) as Record<string, Record<string, unknown>>;
    expect(fast.openrouter.reasoning).toEqual({
      enabled: true,
      effort: "low",
    });

    const pro = buildSubagentProviderOptions({
      userId: "user-123",
      subagentId: "subagent-pro",
      modelName: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
      requestedModelSlug: "deepseek/deepseek-v4.1-flash-1017",
      subscription: "pro",
      selectedModelOverride: "hackerai-pro",
    }) as Record<string, Record<string, unknown>>;
    expect(pro.openrouter.reasoning).toEqual({
      enabled: true,
      effort: "max",
    });

    const auto = buildSubagentProviderOptions({
      userId: "user-123",
      subagentId: "subagent-auto",
      modelName: "model-deepseek-v4-flash-vision-pro",
      requestedModelSlug: "deepseek/deepseek-v4.1-flash-1017",
      subscription: "pro",
      selectedModelOverride: "auto",
    }) as Record<string, Record<string, unknown>>;
    expect(auto.openrouter.reasoning).toEqual({
      enabled: true,
      effort: "max",
    });

    const maxGrok = buildSubagentProviderOptions({
      userId: "user-123",
      subagentId: "subagent-max",
      modelName: "model-grok-4.6-bedrock",
      requestedModelSlug: "x-ai/grok-4.6",
      subscription: "ultra",
      selectedModelOverride: "hackerai-max",
    }) as Record<string, Record<string, unknown>>;
    expect(maxGrok.openrouter.reasoning).toEqual({
      enabled: true,
      effort: "high",
    });
  });

  it("does not count paused approval waits toward the 12-minute deadline reminder", () => {
    jest.useFakeTimers();
    let nowMs = 1_000;
    const perfSpy = jest
      .spyOn(performance, "now")
      .mockImplementation(() => nowMs);
    const onExceeded = jest.fn();
    const budget = createActiveRuntimeBudget({
      maxDurationMs: 15 * 60 * 1_000,
      onExceeded,
    });

    try {
      // 11 active minutes: still below the 12-minute threshold.
      nowMs += 11 * 60 * 1_000;
      expect(
        getSubagentDeadlineReminder({
          profile: "security_validation",
          activeElapsedMs: budget.getElapsedTimeMs(),
          deadlineReminderSent: false,
          deadlineSeconds: SUBAGENT_RESULT_DEADLINE_SECONDS,
        }),
      ).toBeUndefined();

      // Pause for a 5-minute human approval wait (16 wall-clock minutes total,
      // still only 11 active minutes).
      budget.pause();
      nowMs += 5 * 60 * 1_000;
      budget.resume();
      expect(
        getSubagentDeadlineReminder({
          profile: "security_validation",
          activeElapsedMs: budget.getElapsedTimeMs(),
          deadlineReminderSent: false,
          deadlineSeconds: SUBAGENT_RESULT_DEADLINE_SECONDS,
        }),
      ).toBeUndefined();

      // One more active minute reaches 12 active minutes and triggers the reminder.
      nowMs += 60 * 1_000;
      expect(
        getSubagentDeadlineReminder({
          profile: "security_validation",
          activeElapsedMs: budget.getElapsedTimeMs(),
          deadlineReminderSent: false,
          deadlineSeconds: SUBAGENT_RESULT_DEADLINE_SECONDS,
        }),
      ).toContain("inconclusive verdict");
      expect(
        getSubagentDeadlineReminder({
          profile: "security_task",
          activeElapsedMs: budget.getElapsedTimeMs(),
          deadlineReminderSent: false,
          deadlineSeconds: SUBAGENT_RESULT_DEADLINE_SECONDS,
        }),
      ).toContain("partial or blocked status");

      // Once sent, the reminder does not repeat.
      expect(
        getSubagentDeadlineReminder({
          profile: "security_validation",
          activeElapsedMs: budget.getElapsedTimeMs(),
          deadlineReminderSent: true,
          deadlineSeconds: SUBAGENT_RESULT_DEADLINE_SECONDS,
        }),
      ).toBeUndefined();
      expect(onExceeded).not.toHaveBeenCalled();
    } finally {
      budget.dispose();
      perfSpy.mockRestore();
      jest.useRealTimers();
    }
  });
});
