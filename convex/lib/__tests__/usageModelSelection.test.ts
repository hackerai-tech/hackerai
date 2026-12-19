import { describe, it, expect } from "@jest/globals";
import {
  getUsageModelDisplay,
  getUsageModelLabel,
  usageSelectedModelValidator,
} from "../usageModelSelection";
import { experimentTaskOutcomeContext } from "../../taskOutcomeValidators";

const acceptedIds = (validator: { members: { value?: unknown }[] }) =>
  validator.members.map((member) => member.value);

describe("stored selected-model validators", () => {
  // Dropping the new id rejects every Fast usage or survey write; dropping the
  // retired one makes rows recorded before the rename fail schema validation.
  it.each([
    ["usage ledger", usageSelectedModelValidator],
    ["experiment survey", experimentTaskOutcomeContext.selected_model_override],
  ])("%s accepts Fast and the retired Standard id", (_name, validator) => {
    expect(acceptedIds(validator)).toEqual(
      expect.arrayContaining(["hackerai-fast", "hackerai-standard"]),
    );
  });

  it("labels Fast rows and keeps historical Standard rows readable", () => {
    expect(getUsageModelLabel("model-a", { selected: "hackerai-fast" })).toBe(
      "HackerAI Fast",
    );
    expect(
      getUsageModelLabel("model-a", { selected: "hackerai-standard" }),
    ).toBe("HackerAI Standard");
  });

  it("never labels an unselected row with its routed model", () => {
    expect(getUsageModelLabel("x-ai/grok-4.1-fast", undefined)).toBe(
      "Not recorded",
    );
    // Only the legacy exact stored value reads as Auto.
    expect(getUsageModelLabel("auto", undefined)).toBe("Auto");
    expect(getUsageModelLabel("model-auto", undefined)).toBe("Not recorded");
  });
});

describe("getUsageModelDisplay", () => {
  it.each([
    // Current server payloads.
    [
      { model_label: "HackerAI Max", fallback_used: true },
      "HackerAI Max",
      true,
    ],
    [{ model_label: "Auto", fallback_used: false }, "Auto", false],
    [{ model_label: "Not recorded" }, "Not recorded", undefined],
    // Older servers: short tier labels, raw model text and fallback routes.
    [
      { model: "grok-4.1-fast", model_label: "Max", fallback_model: "grok" },
      "HackerAI Max",
      true,
    ],
    [
      { model: "deepseek-v4-pro", model_label: "Pro" },
      "HackerAI Pro",
      undefined,
    ],
    [{ model_label: "Standard" }, "HackerAI Standard", undefined],
    [{ model_label: "claude-sonnet-4.5" }, "Not recorded", undefined],
    [{ model: "kimi-k2.6" }, "Not recorded", undefined],
    [{ model: "auto" }, "Auto", undefined],
    // Malformed or prototype-shaped values never pass through.
    [{ model_label: "constructor" }, "Not recorded", undefined],
    [{ model_label: 42, fallback_used: "yes" }, "Not recorded", undefined],
    [
      { model: "=HYPERLINK(1)", fallback_model: "route-x" },
      "Not recorded",
      undefined,
    ],
  ])(
    "maps %j to a safe label and fallback flag",
    (log, label, fallbackUsed) => {
      expect(getUsageModelDisplay(log)).toEqual({ label, fallbackUsed });
    },
  );
});
