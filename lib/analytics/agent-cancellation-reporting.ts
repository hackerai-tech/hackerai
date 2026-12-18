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
}: {
  posthog: Pick<PostHog, "flush"> | null;
  reporting: Pick<AgentRunReporting, "finalize">;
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
    async finish() {
      if (runSettled || !posthog) return;
      // Give completion the entire cleanup window. Only fill a missing terminal
      // on exit. Both paths use the same once guard and cost remains independent.
      try {
        reporting.finalize({ canceled: true, terminalOnlyOnCancel: true });
      } catch {
        // Still drain any queued events.
      }
      captured();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), AGENT_CANCEL_REPORT_DRAIN_MS);
      });
      try {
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
