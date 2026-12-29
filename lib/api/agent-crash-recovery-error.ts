/**
 * Bounded aggregate measurements of the replay prefix that preceded the record
 * crossing the byte limit. Numeric only: no record content, IDs or types.
 */
export type AgentCrashRecoveryReplayByteLimitContext = {
  replay_limit_diagnostic_version: 1;
  /** Serialized bytes accepted before the crossing record (<= byte limit). */
  replay_prefix_bytes: number;
  /** Validated `data-*`/`error` prefix bytes discarded by reconstruction. */
  replay_discarded_prefix_bytes: number;
  /** Prefix records, including empty control records (<= record limit). */
  replay_prefix_record_count: number;
  /** Crossing record's serialized bytes, saturated at the byte limit + 1. */
  replay_crossing_record_bytes: number;
};

/**
 * Bounded aggregate measurements when the record crossing the coalesced chunk
 * limit was read. Numeric only: no record content, IDs or types.
 */
export type AgentCrashRecoveryReplayChunkLimitContext = {
  replay_limit_diagnostic_version: 1;
  /** Coalesced chunks accepted before the crossing chunk (= chunk limit). */
  replay_accepted_chunk_count: number;
  /** Tool, step and content counts are disjoint subsets of that prefix. */
  replay_accepted_tool_chunks_v1: number;
  /** Coalesced `tool-input-delta` subset of the tool chunks, not disjoint. */
  replay_accepted_tool_input_deltas_v1: number;
  replay_accepted_step_boundaries_v1: number;
  replay_accepted_content_deltas_v1: number;
  /** Records read, including the crossing record (<= record limit). */
  replay_record_count: number;
  /** Serialized bytes read, including the crossing record (<= byte limit). */
  replay_bytes: number;
  /** Validated `data-*`/`error` bytes discarded by reconstruction. */
  replay_discarded_prefix_bytes: number;
  /** Message groups started (<= message limit). */
  replay_message_count: number;
};

export type AgentCrashRecoveryReplayLimitContext =
  | AgentCrashRecoveryReplayByteLimitContext
  | AgentCrashRecoveryReplayChunkLimitContext;

/**
 * An immutable retained replay cannot fit an existing recovery byte or
 * coalesced chunk limit, so retrying the same replay cannot succeed.
 */
export class AgentCrashRecoveryReplayLimitError extends Error {
  readonly reason: "replay_byte_limit" | "replay_chunk_limit";

  constructor(readonly context: AgentCrashRecoveryReplayLimitContext) {
    const chunkLimit = "replay_accepted_chunk_count" in context;
    super(
      chunkLimit
        ? "Agent crash recovery chunk budget exceeded"
        : "Agent crash recovery replay budget exceeded",
    );
    this.name = "AgentCrashRecoveryReplayLimitError";
    this.reason = chunkLimit ? "replay_chunk_limit" : "replay_byte_limit";
  }
}
