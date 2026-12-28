export const AGENT_PRUNE_REPLAY_FLAG = "agent-prune-replay-v1";

/** Set only by the durable Agent worker; without it a run prunes from scratch. */
export type PruneReplay = {
  /** Null when PostHog gave no answer in time. Only `true` changes the run. */
  assignment: boolean | null;
  /**
   * `applied`: the first request kept older outputs the previous run still had.
   * `unchanged`: both cut-offs agree. `near_threshold`: pruned from scratch,
   * because those outputs could have caused a summary.
   */
  result?: "applied" | "unchanged" | "near_threshold";
  firstStepInputTokens?: number;
  firstStepCacheReadTokens?: number;
};

/** Closed enums and counts only. */
export const pruneReplayProperties = (value?: PruneReplay) =>
  value && {
    prune_replay_assignment: value.assignment ?? "unknown",
    prune_replay_result: value.result,
    first_step_input_tokens: value.firstStepInputTokens,
    first_step_cache_read_tokens: value.firstStepCacheReadTokens,
  };

/**
 * How many of the oldest tool outputs a run had pruned by its last request.
 * Saved history does not record this, but every model response in it marks a
 * request, and each request applied the same batch rule. One pass.
 *
 * @param outputs oldest first, with the message they belong to
 * @param responses indexes of the assistant messages, ascending
 */
export function replayPruneCutoff(
  outputs: ReadonlyArray<{ msgIdx: number; tokens: number; savings: number }>,
  responses: readonly number[],
  budget: number,
  minimumSavings: number,
): number {
  let cutoff = 0;
  let sent = 0;
  let windowStart = 0;
  let windowTokens = 0;
  let pendingSavings = 0;
  for (const response of responses) {
    while (sent < outputs.length && outputs[sent].msgIdx < response)
      windowTokens += outputs[sent++].tokens;
    // An output leaves the window once newer ones alone fill the budget.
    while (
      windowStart < sent &&
      windowTokens - outputs[windowStart].tokens >= budget
    ) {
      windowTokens -= outputs[windowStart].tokens;
      pendingSavings += outputs[windowStart++].savings;
    }
    if (windowStart > cutoff && pendingSavings >= minimumSavings) {
      cutoff = windowStart;
      pendingSavings = 0;
    }
  }
  return cutoff;
}
