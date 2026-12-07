import { describe, it, expect } from "@jest/globals";
import {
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
      "Fast",
    );
    expect(
      getUsageModelLabel("model-a", { selected: "hackerai-standard" }),
    ).toBe("Standard");
  });
});
