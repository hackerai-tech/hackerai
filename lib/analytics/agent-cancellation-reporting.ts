import type { PostHog } from "posthog-node";
import type { AgentRunReporting } from "@/lib/analytics/agent-run-reporting";

export const AGENT_CANCEL_RUN_GRACE_MS = 5_000;
export const AGENT_CANCEL_REPORT_DRAIN_MS = 2_000;

/**
 * Trigger can stop the worker when onCancel returns. The run's own PostHog
 * client queues events until shutdown, which may still be waiting for cleanup.
 * Flush it without closing it or taking over settlement from the run.
 */
export function createAgentCancellationReporting({
  posthog,
  reporting,
  observeUsage,
}: {
  posthog: Pick<PostHog, "flush"> | null;
  reporting: Pick<AgentRunReporting, "finalize">;
  observeUsage?: () =>
    | Promise<Parameters<AgentRunReporting["finalize"]>[0]["usageMeasurement"]>
    | undefined;
}) {
  let canceling = false;
  let runSettled = false;
  // The Node SDK serializes flushes. A later flush also waits for the earlier
  // batch, including captures still being prepared when flush was requested.
  let lastFlush: Promise<void> | undefined;
  async function flush() {
    try {
      await posthog?.flush();
    } catch {
      // Reporting is best effort and cannot block cleanup.
    }
  }
  function captured() {
    // Keep synchronous terminal and cost captures in the same SDK batch.
    if (canceling && !runSettled) lastFlush = Promise.resolve().then(flush);
  }
  return {
    begin() {
      if (canceling) return;
      canceling = true;
      lastFlush = flush();
    },
    captured,
    get canceling() {
      return canceling;
    },
    /**
     * Terminal outcome for one completion leg. The SDK's abort flag is read
     * before async finish work; Trigger can cancel during that work, and
     * onCancel begins here before its signal is observable. A cancellation
     * observed by capture time replaces only a success; an earlier abort
     * (including manual resume) keeps its source and an error stays an error.
     */
    terminalOutcome({
      streamAborted,
      terminalError,
      triggerAborted,
    }: {
      streamAborted: boolean;
      terminalError: boolean;
      triggerAborted: boolean;
    }): {
      outcome: "success" | "error" | "aborted";
      requestCancelled: boolean;
    } {
      if (streamAborted)
        return { outcome: "aborted", requestCancelled: triggerAborted };
      if (terminalError)
        return { outcome: "error", requestCancelled: triggerAborted };
      return triggerAborted || canceling
        ? { outcome: "aborted", requestCancelled: true }
        : { outcome: "success", requestCancelled: false };
    },
    async waitForRun(runPromise: Promise<unknown>) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      runSettled = await Promise.race([
        runPromise.then(
          () => true,
          () => true,
        ),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => resolve(false), AGENT_CANCEL_RUN_GRACE_MS);
        }),
      ]);
      clearTimeout(timer);
      if (!runSettled) captured();
      return runSettled;
    },
    async finish(drainSettlement?: () => Promise<void>) {
      if (runSettled || !posthog) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), AGENT_CANCEL_REPORT_DRAIN_MS);
      });
      try {
        // Share the drain deadline between receipt lookup, the existing
        // settlement and delivery. A stuck run cannot close the cost slot.
        const settlement = drainSettlement?.().catch(() => undefined);
        let usageMeasurement;
        try {
          const measurement = observeUsage?.();
          if (measurement) {
            const result = await Promise.race([measurement, timeout]);
            if (result !== false) usageMeasurement = result;
          }
        } catch {
          // A missing receipt must not suppress the terminal.
        }
        try {
          reporting.finalize({
            canceled: true,
            terminalOnlyOnCancel: true,
            usageMeasurement,
          });
        } catch {
          // Still drain any queued events.
        }
        captured();
        if (settlement) await Promise.race([settlement, timeout]);
        // Settlement may enqueue a final cost during the first send.
        while (lastFlush) {
          const pending = lastFlush;
          if (
            (await Promise.race([pending, timeout])) === false ||
            pending === lastFlush
          )
            break;
        }
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export type AgentCancellationReporting = ReturnType<
  typeof createAgentCancellationReporting
>;
