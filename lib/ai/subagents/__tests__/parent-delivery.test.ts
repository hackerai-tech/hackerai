import { describe, expect, it } from "@jest/globals";

import {
  extractSubagentDeliveryClaims,
  requiresSubagentParentGate,
} from "../parent-delivery";

describe("subagent parent delivery", () => {
  it("extracts and deduplicates delivery acknowledgements from wait results", () => {
    const toolResults = [
      {
        toolName: "wait_for_agents",
        output: {
          success: true,
          _delivery_claim: { subagent_id: "sa_1", claim_id: "claim_1" },
        },
      },
      {
        toolName: "wait_for_agents",
        output: {
          _delivery_claim: { subagent_id: "sa_1", claim_id: "claim_1" },
        },
      },
      {
        toolName: "wait_for_agents",
        result: {
          _delivery_claim: { subagent_id: "sa_2", claim_id: "claim_2" },
        },
      },
      {
        toolName: "wait_for_agents",
        output: {
          _delivery_claim: { subagent_id: 42, claim_id: "claim_3" },
        },
      },
      {
        toolName: "other",
        output: {
          success: true,
          _delivery_claim: { subagent_id: "sa_3", claim_id: "claim_3" },
        },
      },
    ];

    expect(extractSubagentDeliveryClaims(toolResults)).toEqual([
      { subagent_id: "sa_1", claim_id: "claim_1" },
      { subagent_id: "sa_2", claim_id: "claim_2" },
    ]);
  });

  it("blocks completion for active or unconsumed children", () => {
    expect(
      requiresSubagentParentGate({
        activeCount: 1,
        unconsumedSubagentIds: [],
      }),
    ).toBe(true);
    expect(
      requiresSubagentParentGate({
        activeCount: 0,
        unconsumedSubagentIds: ["sa_1"],
      }),
    ).toBe(true);
  });

  it("allows exactly the result being injected to reach a synthesis step", () => {
    expect(
      requiresSubagentParentGate(
        { activeCount: 0, unconsumedSubagentIds: ["sa_1"] },
        [{ subagent_id: "sa_1", claim_id: "claim_1" }],
      ),
    ).toBe(false);
    expect(
      requiresSubagentParentGate(
        {
          activeCount: 0,
          unconsumedSubagentIds: ["sa_1", "sa_2"],
        },
        [{ subagent_id: "sa_1", claim_id: "claim_1" }],
      ),
    ).toBe(true);
  });

  it("defers active and unconsumed automatic checks until completion unless includeDeferred is set", () => {
    const activeAutoOnly = {
      activeCount: 1,
      unconsumedSubagentIds: [],
      deferredActiveCount: 1,
      deferredUnconsumedSubagentIds: [],
    };
    expect(requiresSubagentParentGate(activeAutoOnly)).toBe(false);
    expect(
      requiresSubagentParentGate(activeAutoOnly, [], { includeDeferred: true }),
    ).toBe(true);

    const finishedAutoOnly = {
      activeCount: 0,
      unconsumedSubagentIds: ["sa_auto"],
      deferredActiveCount: 0,
      deferredUnconsumedSubagentIds: ["sa_auto"],
    };
    expect(requiresSubagentParentGate(finishedAutoOnly)).toBe(false);
    expect(
      requiresSubagentParentGate(finishedAutoOnly, [], {
        includeDeferred: true,
      }),
    ).toBe(true);
    expect(
      requiresSubagentParentGate(
        finishedAutoOnly,
        [{ subagent_id: "sa_auto", claim_id: "claim_auto" }],
        { includeDeferred: true },
      ),
    ).toBe(false);
  });

  it("still blocks immediately when a regular or on-demand child runs alongside a deferred check", () => {
    const mixedActive = {
      activeCount: 2,
      unconsumedSubagentIds: [],
      deferredActiveCount: 1,
      deferredUnconsumedSubagentIds: [],
    };
    expect(requiresSubagentParentGate(mixedActive)).toBe(true);

    const mixedUnconsumed = {
      activeCount: 0,
      unconsumedSubagentIds: ["sa_regular", "sa_auto"],
      deferredActiveCount: 0,
      deferredUnconsumedSubagentIds: ["sa_auto"],
    };
    expect(requiresSubagentParentGate(mixedUnconsumed)).toBe(true);
    expect(
      requiresSubagentParentGate(mixedUnconsumed, [
        { subagent_id: "sa_regular", claim_id: "claim_regular" },
      ]),
    ).toBe(false);
    expect(
      requiresSubagentParentGate(
        mixedUnconsumed,
        [{ subagent_id: "sa_regular", claim_id: "claim_regular" }],
        { includeDeferred: true },
      ),
    ).toBe(true);
  });

  it("ignores non-finite or negative deferred counts defensively", () => {
    expect(
      requiresSubagentParentGate({
        activeCount: 1,
        unconsumedSubagentIds: [],
        deferredActiveCount: Number.NaN,
      }),
    ).toBe(true);
    expect(
      requiresSubagentParentGate({
        activeCount: 1,
        unconsumedSubagentIds: [],
        deferredActiveCount: -2,
      }),
    ).toBe(true);
  });
});
