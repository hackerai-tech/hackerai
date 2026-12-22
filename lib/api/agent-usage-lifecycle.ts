import {
  saveAgentUsageCheckpoint,
  type AgentUsageCheckpoint,
} from "@/lib/analytics/agent-usage-checkpoint";
import type { UsageSettlementState } from "@/lib/rate-limit/usage-settlement";
import type { UsageCostRecord, UsageTracker } from "@/lib/usage-tracker";
import type { AgentStreamContext } from "./agent-stream-runner";

type Step = NonNullable<AgentStreamContext["settleUsageAfterStep"]>;
type Phase = AgentUsageCheckpoint["phase"];

class UsageTimeout extends Error {}

async function bounded(work: Promise<void>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new UsageTimeout("Usage timeout")), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * One writer per streaming task (maxAttempts: 1). A stop may arrive while a
 * wallet debit is outstanding or while the stream is parked inside a tool.
 * Wait for accepted steps and seal the run before reconciling the balance.
 * Redis is a receipt, never a second source of debits.
 */
export function createAgentUsageLifecycle({
  runId,
  tracker,
  deductions,
  admissionOperationId,
  midRunCount,
  settleStep,
  settleFinal,
  warn,
}: {
  runId: string;
  tracker: UsageTracker;
  deductions: UsageSettlementState | null;
  admissionOperationId?: string;
  midRunCount: () => number;
  settleStep: Step;
  settleFinal: (
    tracker: UsageTracker,
    canceled: boolean,
  ) => Promise<UsageCostRecord | undefined>;
  warn: (reason: "checkpoint" | "cancel_settlement") => void;
}) {
  let sequence = 0;
  let steps = Promise.resolve();
  let final: Promise<void> | undefined;
  let warned = false;

  function report(reason: Parameters<typeof warn>[0]) {
    try {
      warn(reason);
    } catch {
      // Diagnostic failures cannot block billing or cancellation cleanup.
    }
  }

  async function save(
    phase: Phase,
    usage: Pick<
      UsageCostRecord,
      | "costDollars"
      | "modelCostDollars"
      | "nonModelCostDollars"
      | "inputTokens"
      | "outputTokens"
    > & { triggerRunCostDollars?: number },
  ) {
    try {
      await bounded(
        saveAgentUsageCheckpoint(runId, {
          phase,
          sequence: ++sequence,
          settlementId: tracker.usageSettlementId,
          admissionOperationId,
          midRunCount: midRunCount(),
          costDollars: usage.costDollars,
          modelCostDollars: usage.modelCostDollars,
          nonModelCostDollars: usage.nonModelCostDollars,
          ...(usage.triggerRunCostDollars !== undefined && {
            triggerRunCostDollars: usage.triggerRunCostDollars,
          }),
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          includedPoints: deductions?.includedPointsDeducted ?? 0,
          extraPoints: deductions?.extraUsagePointsDeducted ?? 0,
        }),
        300,
      );
    } catch {
      if (!warned) {
        warned = true;
        report("checkpoint");
      }
    }
  }

  const afterStep: Step = (step) => {
    if (final) return Promise.resolve();
    steps = steps.then(async () => {
      await settleStep(step);
      const nonModelCostDollars =
        tracker.nonModelCost +
        step.sandboxCostDollars +
        step.triggerRunCostDollars;
      const observedCostDollars = tracker.hasIncurredMeasurement
        ? tracker.computeObservedCostDollars(step.model) +
          step.sandboxCostDollars +
          step.triggerRunCostDollars
        : step.currentCostDollars;
      // Redis enforces ordering even when a write completes after the next
      // step. Keep this diagnostic round trip off the inference path.
      void save("step", {
        inputTokens: tracker.inputTokens,
        outputTokens: tracker.outputTokens,
        costDollars: observedCostDollars,
        modelCostDollars: Math.max(
          0,
          observedCostDollars - nonModelCostDollars,
        ),
        nonModelCostDollars,
        triggerRunCostDollars: step.triggerRunCostDollars,
      });
    });
    return steps;
  };

  function finish(canceled = false) {
    if (final) return final;
    // Freeze the observed work before waiting for an outstanding debit.
    // A late provider retry can otherwise erase the canceled leg.
    const observed = canceled ? tracker.snapshotForSettlement() : tracker;
    final = steps.then(async () => {
      const usage = await settleFinal(observed, canceled);
      if (usage) await save(canceled ? "canceled" : "settled", usage);
    });
    return final;
  }

  return {
    afterStep,
    finish,
    async cancel() {
      if (!tracker.hasUsage && !final) return;
      try {
        // A timeout must not release ownership or replay an uncertain debit.
        await bounded(finish(true), 2_000);
      } catch (error) {
        report("cancel_settlement");
        // Keep the same writer alive during cleanup. Only the run's owner
        // drains this before closing analytics. Never start another debit.
        // A rejected settlement is definitive and has nothing left to drain.
        const pending = final;
        if (error instanceof UsageTimeout && pending)
          return () => bounded(pending, 1_000).catch(() => undefined);
      }
    },
  };
}
