import "@testing-library/jest-dom";
import { describe, expect, it } from "@jest/globals";
import {
  splitWorkedForParts,
  projectAgentWorkParts,
  projectAgentWorkTimelineItems,
} from "../worked-for-parts";
import { findLatestVisibleReasoningBlockStart } from "../ReasoningHandler";
import {
  getStreamedAgentAutoReviewLifecycle,
  getStreamedAgentAutoReviewSummary,
} from "../tools/ToolApprovalControls";

describe("Round 4 UI memoization and indexing hot paths", () => {
  describe("worked-for-parts WeakMap caching", () => {
    it("reuses cached projections for settled parts and invalidates when parts change", () => {
      const settledParts: any[] = [
        { type: "reasoning", text: "Checking auth flow", state: "done" },
        {
          type: "tool-run_terminal_cmd",
          toolCallId: "tc-1",
          state: "output-available",
          input: { command: "id" },
          output: { result: "uid=0" },
        },
        { type: "text", text: "Final answer" },
      ];

      const split1 = splitWorkedForParts(settledParts);
      const split2 = splitWorkedForParts(settledParts);
      expect(split2).toBe(split1);

      const projected1 = projectAgentWorkParts(
        settledParts,
        split1.workPartIndexes,
      );
      const projected2 = projectAgentWorkParts(
        settledParts,
        split1.workPartIndexes,
      );
      expect(projected2).toBe(projected1);

      const timeline1 = projectAgentWorkTimelineItems({
        activities: projected1.activities,
        messageSettled: true,
        parts: settledParts,
        workPartIndexes: split1.workPartIndexes,
      });
      const timeline2 = projectAgentWorkTimelineItems({
        activities: projected1.activities,
        messageSettled: true,
        parts: settledParts,
        workPartIndexes: split1.workPartIndexes,
      });
      expect(timeline2).toBe(timeline1);

      // Appending a new part invalidates the cached projection.
      settledParts.push({ type: "text", text: "Follow-up" });
      const split3 = splitWorkedForParts(settledParts);
      expect(split3).not.toBe(split1);
      expect(split3.trailingTextParts).toHaveLength(2);
    });

    it("does not return stale cache entries for in-place mutated streaming parts", () => {
      const streamingTool: any = {
        type: "tool-run_terminal_cmd",
        toolCallId: "tc-stream",
        state: "input-streaming",
        input: { command: "nmap" },
      };
      const parts: any[] = [streamingTool];
      const workPartIndexes = [0];

      const before = projectAgentWorkParts(parts, workPartIndexes);
      expect(before.activities).toHaveLength(1);

      // Mutate in place while unsettled, then mark completed.
      streamingTool.state = "output-available";
      streamingTool.output = { result: "open" };
      const after = projectAgentWorkParts(parts, workPartIndexes);
      expect(after).not.toBe(before);
      expect((after.activities[0].part as any).state).toBe("output-available");
    });
  });

  describe("ReasoningHandler reverse block start scan", () => {
    it("matches the last contiguous non-empty reasoning block and handles redacted tails", () => {
      const parts: any[] = [
        { type: "reasoning", text: "first block" },
        { type: "text", text: "tool break" },
        { type: "reasoning", text: "second a" },
        { type: "reasoning", text: "second b" },
        { type: "reasoning", text: "[REDACTED]" },
        { type: "text", text: "final answer" },
      ];

      expect(findLatestVisibleReasoningBlockStart(parts)).toBe(2);
      // Repeated call on same settled array hits the WeakMap cache.
      expect(findLatestVisibleReasoningBlockStart(parts)).toBe(2);
      // Single-part fast path.
      expect(
        findLatestVisibleReasoningBlockStart([
          { type: "reasoning", text: "only" },
        ]),
      ).toBe(0);
      expect(
        findLatestVisibleReasoningBlockStart([
          { type: "reasoning", text: "[REDACTED]" },
        ]),
      ).toBe(-1);
      expect(findLatestVisibleReasoningBlockStart([])).toBe(-1);
    });
  });

  describe("ToolApprovalControls WeakMap auto-review index", () => {
    it("indexes lifecycle and summary once per parts snapshot without rescanning", () => {
      const parts: any[] = Array.from({ length: 100 }, (_, i) => ({
        type: "tool-run_terminal_cmd",
        toolCallId: `tc-${i}`,
        state: "output-available",
      }));
      parts.push(
        {
          type: "data-agent-auto-review-lifecycle",
          data: {
            approvalId: "appr-50",
            toolCallId: "tc-50",
            status: "reviewing",
            startedAt: 1_000,
          },
        },
        {
          type: "data-agent-auto-review",
          data: {
            approvalId: "appr-50",
            toolCallId: "tc-50",
            autoReview: {
              verdict: "approve",
              riskCategory: "routine",
              rolloutPhase: "enforce",
              rationale: "Safe read-only command",
            },
          },
        },
      );

      let reads = 0;
      const trackedParts = new Proxy(parts, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^\d+$/.test(prop)) {
            reads++;
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      const lifecycle = getStreamedAgentAutoReviewLifecycle({
        parts: trackedParts,
        toolCallId: "tc-50",
      });
      expect(lifecycle?.status).toBe("reviewing");
      const summary = getStreamedAgentAutoReviewSummary({
        parts: trackedParts,
        approvalId: "appr-50",
        toolCallId: "tc-50",
      });
      expect(summary?.rationale).toBe("Safe read-only command");
      const readsAfterFirst = reads;

      // Subsequent 200 lookups hit the WeakMap index with only O(1) tail-validation
      // reads (1 element read per lookup) instead of 200 * 102 = 20,400 O(N) reads.
      for (let i = 0; i < 100; i++) {
        getStreamedAgentAutoReviewLifecycle({
          parts: trackedParts,
          toolCallId: `tc-${i}`,
        });
        getStreamedAgentAutoReviewSummary({
          parts: trackedParts,
          approvalId: `appr-${i}`,
          toolCallId: `tc-${i}`,
        });
      }
      expect(reads).toBe(readsAfterFirst + 200);
    });
  });
});
