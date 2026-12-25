import {
  constants,
  performance,
  PerformanceObserver,
  type PerformanceNodeEntry,
} from "node:perf_hooks";
import { getHeapSpaceStatistics, getHeapStatistics } from "node:v8";
import { openSync, readSync, closeSync } from "node:fs";
import {
  readAgentCgroupMemory,
  type AgentCgroupMemoryFields,
} from "./agent-cgroup-memory";
import {
  getAgentRunClockContext,
  type AgentRunClockContext,
} from "./agent-run-clock";

import type {
  ProviderRequestDiagnostics,
  ProviderRequestRetentionDiagnostics,
} from "@/lib/logger";

const MEMORY_GROWTH_CHECKPOINT_BYTES = 32 * 1024 * 1024;
const CHECKPOINT_INTERVAL_MS = 10 * 60 * 1000;
// Keep the last quiet sample close enough to a worker kill to identify the
// active phase and cgroup pressure without waiting for another provider event.
const PERIODIC_CHECKPOINT_INTERVAL_MS = 30 * 1000;
const MEMORY_SAMPLE_INTERVAL_MS = 10 * 1000;

type MemorySnapshot = {
  rss: number;
  heapTotal: number;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
};

type V8MemorySnapshot = Pick<
  ReturnType<typeof getHeapStatistics>,
  "total_physical_size" | "malloced_memory" | "peak_malloced_memory"
>;

type V8MemoryFields = {
  v8_heap_physical_bytes?: number;
  v8_malloced_bytes?: number;
  v8_malloced_peak_bytes?: number;
};

// Exact V8 space names; other and newly added spaces are not reported.
const V8_HEAP_SPACE_FIELDS: ReadonlyMap<string, keyof V8HeapSpaceFields> =
  new Map([
    ["old_space", "v8_old_space_used_bytes"],
    ["new_space", "v8_new_space_used_bytes"],
    ["large_object_space", "v8_large_object_space_used_bytes"],
    ["new_large_object_space", "v8_new_large_object_space_used_bytes"],
  ]);

type V8HeapSpaceFields = {
  v8_old_space_used_bytes?: number;
  v8_new_space_used_bytes?: number;
  v8_large_object_space_used_bytes?: number;
  v8_new_large_object_space_used_bytes?: number;
};

type MemoryCheckpointPhase =
  "provider_request" | "stream_finished" | "run_failed";

type MemoryOperation =
  "prepare_step" | "provider_stream" | "tool_execution" | "step_finalize";

const TOOL_START_FAMILIES = [
  "terminal",
  "file",
  "browser",
  "subagent",
  "other_built_in",
] as const;
type ToolStartFamily = (typeof TOOL_START_FAMILIES)[number];

// Exact built-in Agent runtime names. Custom, MCP, dynamic and newly added
// tools stay unlabeled until they are deliberately classified here.
const BUILT_IN_TOOL_START_FAMILIES: ReadonlyMap<string, ToolStartFamily> =
  new Map([
    ...(["run_terminal_cmd", "interact_terminal_session"] as const).map(
      (name) => [name, "terminal"] as const,
    ),
    // get_terminal_files transfers sandbox files; group it by payload.
    ...(["file", "file_edit", "file_write", "get_terminal_files"] as const).map(
      (name) => [name, "file"] as const,
    ),
    ["browser_handoff", "browser"] as const,
    ...(
      [
        "delegate_task",
        "continue_agent",
        "list_agents",
        "send_message_to_agent",
        "wait_for_agents",
        "cancel_agent",
      ] as const
    ).map((name) => [name, "subagent"] as const),
    ...(
      [
        "todo_write",
        "wait_for_user",
        "web_search",
        "open_url",
        "search_skills",
        "load_skill",
        "create_note",
        "list_notes",
        "update_note",
        "delete_note",
        "get_note",
        "create_vulnerability_report",
        "list_reports",
        "get_report",
        "update_vulnerability_report",
        "get_finding_retests",
        "start_finding_retest",
        "complete_finding_retest",
        "get_finding_hunts",
        "start_finding_hunt",
        "record_finding_hunt_candidate",
        "complete_finding_hunt",
        "compose_bounty_report",
        "check_finding_independently",
        "manage_schedules",
      ] as const
    ).map((name) => [name, "other_built_in"] as const),
  ]);

/** Read an own data property; accessors are never invoked. */
const ownDataValue = (value: object, key: string): unknown => {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (descriptor && !("value" in descriptor)) throw new Error("accessor");
  return descriptor?.value;
};

/**
 * Classify an SDK tool-call start event to a closed family. Returns undefined
 * for unknown, custom, dynamic, invalid or malformed calls. Never retains or
 * returns the event, tool name, ID, input or messages.
 */
export const getAgentToolStartFamily = (
  event: unknown,
): ToolStartFamily | undefined => {
  try {
    if (typeof event !== "object" || event === null) return undefined;
    const toolCall = ownDataValue(event, "toolCall");
    if (typeof toolCall !== "object" || toolCall === null) return undefined;
    for (const key of ["dynamic", "invalid", "providerExecuted"]) {
      const flag = ownDataValue(toolCall, key);
      if (flag !== undefined && flag !== false) return undefined;
    }
    const toolName = ownDataValue(toolCall, "toolName");
    return typeof toolName === "string"
      ? BUILT_IN_TOOL_START_FAMILIES.get(toolName)
      : undefined;
  } catch {
    return undefined;
  }
};

const INFERENCE_COMPACTION_STAGES = [
  "preparing_inputs",
  "compaction_outstanding",
  "handling_result",
] as const;
const COMPLETION_RECEIPTS = ["not_observed", "observed"] as const;

/**
 * Fixed-enum state of one active Inference request-size compaction. Receipts
 * record that a phase completion callback ran (errors included), not success.
 */
export type InferenceRequestSizeCompactionSnapshot = {
  stage: (typeof INFERENCE_COMPACTION_STAGES)[number];
  summaryGeneration: (typeof COMPLETION_RECEIPTS)[number];
  transcriptSaving: (typeof COMPLETION_RECEIPTS)[number];
};

type InferenceRequestSizeCompactionFields = {
  version: 1;
  stage: InferenceRequestSizeCompactionSnapshot["stage"];
  summary_generation_completion: InferenceRequestSizeCompactionSnapshot["summaryGeneration"];
  transcript_saving_completion: InferenceRequestSizeCompactionSnapshot["transcriptSaving"];
};

const MIB = 1024 * 1024;
const INFERENCE_USER_IMAGE_BYTE_BUCKETS = [
  "under_8_mib",
  "8_to_32_mib",
  "32_to_64_mib",
  "64_mib_or_more",
] as const;
export type InferenceUserImageBytesBucket =
  (typeof INFERENCE_USER_IMAGE_BYTE_BUCKETS)[number];

// Read the typed array's internal byte length without consulting a custom getter.
const viewByteLength = Object.getOwnPropertyDescriptor(
  Object.getPrototypeOf(Uint8Array.prototype),
  "byteLength",
)?.get;

/**
 * Sum user image occurrences after SDK conversion. Omit the whole reading
 * when an image is ambiguous so a partial sum cannot look like a small input.
 * No image contents, URLs, or references are retained.
 */
export const getInferenceUserImageBytesBucket = (
  prompt: unknown,
): InferenceUserImageBytesBucket | undefined => {
  try {
    if (!Array.isArray(prompt)) return undefined;
    let bytes = 0;
    for (let i = 0; i < prompt.length; i++) {
      const message = ownDataValue(prompt, String(i));
      if (typeof message !== "object" || !message) return undefined;
      const role = ownDataValue(message, "role");
      if (role === "system" || role === "assistant" || role === "tool")
        continue;
      if (role !== "user") return undefined;
      const content = ownDataValue(message, "content");
      if (!Array.isArray(content)) return undefined;
      for (let j = 0; j < content.length; j++) {
        const part = ownDataValue(content, String(j));
        if (typeof part !== "object" || !part) return undefined;
        const type = ownDataValue(part, "type");
        if (type === "text") continue;
        if (type !== "file") return undefined;
        const mediaType = ownDataValue(part, "mediaType");
        if (typeof mediaType !== "string" || !mediaType.includes("/"))
          return undefined;
        if (!/^image\//i.test(mediaType)) continue;
        const data = ownDataValue(part, "data");
        if (!(data instanceof Uint8Array) || Object.hasOwn(data, "byteLength"))
          return undefined;
        const length = viewByteLength?.call(data);
        if (!length) return undefined;
        bytes += length;
      }
    }
    if (!bytes) return undefined;
    return bytes < 8 * MIB
      ? "under_8_mib"
      : bytes < 32 * MIB
        ? "8_to_32_mib"
        : bytes < 64 * MIB
          ? "32_to_64_mib"
          : "64_mib_or_more";
  } catch {
    return undefined;
  }
};

export type AgentMemoryActivity =
  /** toolStartFamily is honored only on a tool_execution boundary. */
  | { operation: MemoryOperation; toolStartFamily?: ToolStartFamily }
  | { delta: "text" | "reasoning" | "tool_input"; utf16Units: number }
  /** null removes the snapshot from later checkpoints. */
  | {
      inferenceRequestSizeCompaction: InferenceRequestSizeCompactionSnapshot | null;
    }
  /** Kept only within the current provider_stream; null or unknown clears it. */
  | { inferenceUserImageBytes: InferenceUserImageBytesBucket | null };

type MemoryCheckpointInput = {
  phase: MemoryCheckpointPhase;
  force?: boolean;
  providerRequest?: ProviderRequestDiagnostics;
  retention?: ProviderRequestRetentionDiagnostics;
};

const TERMINAL_OUTPUT_COUNTERS = [
  "command_sessions",
  "pty_sessions",
  "received_bytes",
  "received_chunks",
  "buffered_chunks",
  "dropped_bytes",
] as const;
type TerminalOutputCounters = Record<
  (typeof TERMINAL_OUTPUT_COUNTERS)[number],
  number
>;

type MemoryCheckpointEvent = V8MemoryFields &
  V8HeapSpaceFields &
  AgentCgroupMemoryFields &
  Partial<AgentRunClockContext> & {
    level: "info";
    event: "agent_long_memory_checkpoint";
    service: "agent-long";
    environment: string;
    timestamp: string;
    run_id: string;
    chat_id: string;
    user_id: string;
    phase: MemoryCheckpointPhase;
    activity_version: 1;
    active_operation: "unobserved" | MemoryOperation;
    operation_age_ms?: number;
    last_tool_start_family_v1?: ToolStartFamily;
    terminal_output_v1?: TerminalOutputCounters;
    v8_major_gc_v1?: {
      large_object_space_used_bytes: number;
      delivery_lag_ms: number;
      sample_age_ms: number;
    };
    stream_chunk_count: number;
    stream_text_utf16_units: number;
    stream_reasoning_utf16_units: number;
    stream_tool_input_utf16_units: number;
    stream_max_delta_utf16_units: number;
    stream_last_chunk_age_ms?: number;
    inference_request_size_compaction?: InferenceRequestSizeCompactionFields;
    inference_user_inline_image_bytes_v1?: InferenceUserImageBytesBucket;
    checkpoint_reason:
      | "initial"
      | "forced"
      | "heap_growth"
      | "rss_growth"
      | "external_growth"
      | "interval"
      | "periodic";
    sample_gap_ms?: number;
    sample_gap_high_water_ms?: number;
    rss_bytes: number;
    rss_high_water_bytes: number;
    process_rss_os_high_water_bytes?: number;
    process_memory_constraint_bytes?: number;
    process_available_memory_bytes?: number;
    process_rss_anon_bytes?: number;
    process_rss_file_bytes?: number;
    process_rss_shmem_bytes?: number;
    heap_total_bytes: number;
    heap_used_bytes: number;
    heap_used_high_water_bytes: number;
    heap_limit_bytes: number;
    heap_used_percent: number;
    external_bytes: number;
    array_buffer_bytes: number;
    provider_request?: ProviderRequestDiagnostics;
    retention?: ProviderRequestRetentionDiagnostics;
  };

type ProcessRssFields = Pick<
  MemoryCheckpointEvent,
  | "process_rss_anon_bytes"
  | "process_rss_file_bytes"
  | "process_rss_shmem_bytes"
>;

type AgentLongMemoryTelemetryOptions = {
  runId: string;
  chatId: string;
  userId: string;
  attempt?: number;
  environment?: string;
  emit: (event: MemoryCheckpointEvent) => void;
  now?: () => number;
  readMemory?: () => MemorySnapshot;
  readHeapLimit?: () => number;
  readV8Memory?: () => V8MemorySnapshot;
  readV8HeapSpaces?: () => unknown;
  readTerminalOutput?: (chatId: string) => TerminalOutputCounters;
  readCgroupMemory?: () => AgentCgroupMemoryFields;
};

const finiteNonNegative = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;

const readProcessRssOsHighWaterBytes = (): number | undefined => {
  try {
    // Node reports OS maxRSS in KiB for the process lifetime. It can include
    // previous runs in a reused process and is not a container/kill-time peak.
    const bytes = process.resourceUsage().maxRSS * 1024;
    return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
  } catch {
    return undefined;
  }
};

const readProcessMemoryConstraintBytes = (): number | undefined => {
  try {
    // Node returns zero for an unknown or unconstrained OS memory bound.
    // This is a process constraint reading, not a measured kill-time limit.
    const bytes = process.constrainedMemory();
    return Number.isSafeInteger(bytes) && bytes > 0 ? bytes : undefined;
  } catch {
    return undefined;
  }
};

const readProcessAvailableMemoryBytes = (): number | undefined => {
  try {
    // OS-reported free headroom, not constraint minus this process's RSS.
    // Zero is a valid reading; missing/invalid readings stay absent.
    const bytes = process.availableMemory();
    return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : undefined;
  } catch {
    return undefined;
  }
};

const readV8MemoryFields = (read: () => V8MemorySnapshot): V8MemoryFields => {
  try {
    const stats = read();
    const fields: V8MemoryFields = {};
    // These overlap other heap metrics; they are not a disjoint RSS breakdown.
    // V8's malloc peak is process-lifetime and can include a previous run.
    for (const [key, bytes] of [
      ["v8_heap_physical_bytes", stats.total_physical_size],
      ["v8_malloced_bytes", stats.malloced_memory],
      ["v8_malloced_peak_bytes", stats.peak_malloced_memory],
    ] as const) {
      if (Number.isSafeInteger(bytes) && bytes >= 0) fields[key] = bytes;
    }
    return fields;
  } catch {
    // Optional attribution must not suppress the existing checkpoint.
    return {};
  }
};

const readV8HeapSpaceFields = (read: () => unknown): V8HeapSpaceFields => {
  try {
    const spaces = read();
    if (!Array.isArray(spaces)) return {};
    const fields: V8HeapSpaceFields = {};
    const seen = new Set<string>();
    // Bytes in each space at sample time, including objects not yet collected.
    // This does not identify what retains them or which code allocated them.
    for (const space of spaces) {
      if (typeof space !== "object" || space === null) continue;
      const name: unknown = Object.getOwnPropertyDescriptor(
        space,
        "space_name",
      )?.value;
      const key = typeof name === "string" && V8_HEAP_SPACE_FIELDS.get(name);
      if (!key) continue;
      // Omit a space if the reader reports more than one value for it.
      if (seen.has(key)) {
        delete fields[key];
        continue;
      }
      seen.add(key);
      const bytes: unknown = Object.getOwnPropertyDescriptor(
        space,
        "space_used_size",
      )?.value;
      if (
        typeof bytes === "number" &&
        Number.isSafeInteger(bytes) &&
        bytes >= 0
      )
        fields[key] = bytes;
    }
    return fields;
  } catch {
    // Optional attribution must not suppress the existing checkpoint.
    return {};
  }
};

const readProcessRssFields = (): ProcessRssFields => {
  if (process.platform !== "linux") return {};
  let fd: number | undefined;
  try {
    fd = openSync("/proc/self/status", "r");
    const buffer = Buffer.alloc(8192);
    const length = readSync(fd, buffer, 0, buffer.length, 0);
    const status = buffer.toString("utf8", 0, length);
    const fields: ProcessRssFields = {};
    // Kernel RSS backing counters are approximate and process-wide. This read
    // is separate from memoryUsage(); neither is an exact kill-time snapshot.
    for (const [source, target] of [
      ["RssAnon", "process_rss_anon_bytes"],
      ["RssFile", "process_rss_file_bytes"],
      ["RssShmem", "process_rss_shmem_bytes"],
    ] as const) {
      const value = status.match(
        new RegExp(`^${source}:[ \\t]+(\\d+) kB$`, "m"),
      );
      if (!value) continue;
      const bytes = Number(value[1]) * 1024;
      if (Number.isSafeInteger(bytes) && bytes >= 0) fields[target] = bytes;
    }
    return fields;
  } catch {
    // Optional attribution must not suppress the existing checkpoint.
    return {};
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Keep diagnostics isolated from run behavior, including cleanup errors.
      }
    }
  }
};

export class AgentLongMemoryTelemetry {
  private readonly now: () => number;
  private readonly readMemory: () => MemorySnapshot;
  private readonly readHeapLimit: () => number;
  private readonly readV8Memory: () => V8MemorySnapshot;
  private readonly readV8HeapSpaces: () => unknown;
  private readonly readCgroupMemory: () => AgentCgroupMemoryFields;
  private lastEmittedAt: number | undefined;
  private lastEmittedHeapUsed = 0;
  private lastEmittedRss = 0;
  private lastEmittedExternal = 0;
  private lastSampleAt: number | undefined;
  private sampleGapHighWater = 0;
  private rssHighWater = 0;
  private heapUsedHighWater = 0;
  private latestInput: MemoryCheckpointInput | undefined;
  private periodicTimer: ReturnType<typeof setInterval> | undefined;
  private gcObserver?: PerformanceObserver;
  private lastMajorGc?: { sampledAt: number; bytes: number; lag: number };
  private activeOperation: "unobserved" | MemoryOperation = "unobserved";
  private operationStartedAt: number | undefined;
  private lastToolStartFamily: ToolStartFamily | undefined;
  private lastChunkAt: number | undefined;
  private streamChunkCount = 0;
  private streamTextUnits = 0;
  private streamReasoningUnits = 0;
  private streamToolInputUnits = 0;
  private streamMaxDeltaUnits = 0;
  private inferenceCompaction: InferenceRequestSizeCompactionFields | undefined;
  private inferenceUserImageBytes: InferenceUserImageBytesBucket | undefined;

  /** Bind local readers without changing checkpoint selection or sampling cadence. */
  constructor(private readonly options: AgentLongMemoryTelemetryOptions) {
    this.now = options.now ?? Date.now;
    this.readMemory = options.readMemory ?? process.memoryUsage;
    this.readHeapLimit =
      options.readHeapLimit ?? (() => getHeapStatistics().heap_size_limit);
    this.readV8Memory = options.readV8Memory ?? getHeapStatistics;
    this.readV8HeapSpaces = options.readV8HeapSpaces ?? getHeapSpaceStatistics;
    this.readCgroupMemory = options.readCgroupMemory ?? readAgentCgroupMemory;
  }

  // Registered sessions in this chat, including retained exits. Totals may
  // fall when a session leaves. They cannot attribute bytes to a specific
  // tool call, measure retained heap or account for detached jobs.
  private terminalOutputFields(): {
    terminal_output_v1?: TerminalOutputCounters;
  } {
    if (
      this.activeOperation !== "tool_execution" ||
      this.lastToolStartFamily !== "terminal" ||
      !this.options.readTerminalOutput
    )
      return {};
    try {
      const stats = this.options.readTerminalOutput(this.options.chatId);
      const counters = {} as TerminalOutputCounters;
      for (const key of TERMINAL_OUTPUT_COUNTERS) {
        const value = ownDataValue(stats, key);
        if (
          typeof value !== "number" ||
          !Number.isSafeInteger(value) ||
          value < 0
        )
          return {};
        counters[key] = value;
      }
      return { terminal_output_v1: counters };
    } catch {
      // A failed optional read must leave the original checkpoint intact.
      return {};
    }
  }

  startPeriodicCheckpoints(): void {
    if (this.periodicTimer) return;

    this.periodicTimer = setInterval(() => {
      if (!this.latestInput) return;
      // Short runs can exhaust memory between provider callbacks. Sample often,
      // but retain growth gates and the quiet-stream reporting interval.
      this.captureCheckpoint(this.latestInput, true);
    }, MEMORY_SAMPLE_INTERVAL_MS);
    this.periodicTimer.unref?.();

    // Process-wide, sampled when Node delivers the batch. Other allocations
    // can intervene, so report delivery lag and never call this live heap.
    try {
      this.gcObserver = new PerformanceObserver((list, observer) => {
        if (observer !== this.gcObserver) return;
        try {
          const major = list
            .getEntries()
            .findLast(
              (entry) =>
                (entry as PerformanceNodeEntry).detail?.kind ===
                constants.NODE_PERFORMANCE_GC_MAJOR,
            );
          if (!major) return;
          this.lastMajorGc = undefined;
          const sampledAt = performance.now();
          const lag = sampledAt - major.startTime - major.duration;
          if (!Number.isFinite(lag) || lag < 0) return;
          const bytes = readV8HeapSpaceFields(
            this.readV8HeapSpaces,
          ).v8_large_object_space_used_bytes;
          if (bytes !== undefined) this.lastMajorGc = { sampledAt, bytes, lag };
        } catch {
          // Optional telemetry cannot fail a run from an async callback.
        }
      });
      this.gcObserver.observe({ entryTypes: ["gc"] });
    } catch {
      this.stopObservingGc();
    }
  }

  private stopObservingGc(): void {
    const observer = this.gcObserver;
    this.gcObserver = undefined;
    this.lastMajorGc = undefined;
    try {
      observer?.disconnect();
    } catch {
      // Preserve normal cleanup even if the runtime rejects disconnect.
    }
  }

  dispose(): void {
    if (!this.periodicTimer) return;
    this.stopObservingGc();
    clearInterval(this.periodicTimer);
    this.periodicTimer = undefined;
  }

  recordActivity(activity: AgentMemoryActivity): void {
    try {
      if ("inferenceUserImageBytes" in activity) {
        // Does not restart operation timing. Outside a provider request, or
        // for an unknown value, clear rather than keep an earlier bucket.
        this.inferenceUserImageBytes = undefined;
        const bucket = ownDataValue(activity, "inferenceUserImageBytes");
        this.inferenceUserImageBytes =
          this.activeOperation === "provider_stream"
            ? INFERENCE_USER_IMAGE_BYTE_BUCKETS.find(
                (value) => value === bucket,
              )
            : undefined;
        return;
      }
      if ("inferenceRequestSizeCompaction" in activity) {
        const snapshot = activity.inferenceRequestSizeCompaction;
        if (snapshot === null) {
          this.inferenceCompaction = undefined;
          return;
        }
        if (
          !INFERENCE_COMPACTION_STAGES.includes(snapshot.stage) ||
          !COMPLETION_RECEIPTS.includes(snapshot.summaryGeneration) ||
          !COMPLETION_RECEIPTS.includes(snapshot.transcriptSaving)
        )
          return;
        // Copy only the validated enums; never retain the caller's object.
        this.inferenceCompaction = {
          version: 1,
          stage: snapshot.stage,
          summary_generation_completion: snapshot.summaryGeneration,
          transcript_saving_completion: snapshot.transcriptSaving,
        };
        return;
      }
      const now = this.now();
      if ("operation" in activity) {
        if (
          ![
            "prepare_step",
            "provider_stream",
            "tool_execution",
            "step_finalize",
          ].includes(activity.operation)
        )
          return;
        // Compaction runs inside one provider request. A later lifecycle
        // boundary must not inherit its state if the runner never cleared it.
        this.inferenceCompaction = undefined;
        this.inferenceUserImageBytes = undefined;
        this.activeOperation = activity.operation;
        this.operationStartedAt = now;
        // Keep only the latest start's validated label. A later unclassified
        // start or any other lifecycle boundary discards an earlier one.
        this.lastToolStartFamily = undefined;
        if (this.activeOperation === "tool_execution") {
          const family = ownDataValue(activity, "toolStartFamily");
          this.lastToolStartFamily = TOOL_START_FAMILIES.find(
            (value) => value === family,
          );
        }
        return;
      }
      if (!["text", "reasoning", "tool_input"].includes(activity.delta)) return;
      if (!Number.isSafeInteger(activity.utf16Units) || activity.utf16Units < 0)
        return;
      const add = (current: number) =>
        Math.min(Number.MAX_SAFE_INTEGER, current + activity.utf16Units);
      if (activity.delta === "text")
        this.streamTextUnits = add(this.streamTextUnits);
      if (activity.delta === "reasoning")
        this.streamReasoningUnits = add(this.streamReasoningUnits);
      if (activity.delta === "tool_input")
        this.streamToolInputUnits = add(this.streamToolInputUnits);
      this.streamChunkCount = Math.min(
        Number.MAX_SAFE_INTEGER,
        this.streamChunkCount + 1,
      );
      this.streamMaxDeltaUnits = Math.max(
        this.streamMaxDeltaUnits,
        activity.utf16Units,
      );
      this.lastChunkAt = now;
    } catch {
      // Observability must not affect streaming or tool execution.
    }
  }

  checkpoint(input: MemoryCheckpointInput): boolean {
    this.latestInput = {
      phase: input.phase,
      providerRequest: input.providerRequest,
      retention: input.retention,
    };
    return this.captureCheckpoint(input);
  }

  /** Stamp a selected checkpoint at its source capture, before export. */
  private captureCheckpoint(
    input: MemoryCheckpointInput,
    periodicSample = false,
  ): boolean {
    try {
      const now = this.now();
      const memory = this.readMemory();
      const rss = finiteNonNegative(memory.rss);
      const heapTotal = finiteNonNegative(memory.heapTotal);
      const heapUsed = finiteNonNegative(memory.heapUsed);
      const external = finiteNonNegative(memory.external);
      const arrayBuffers = finiteNonNegative(memory.arrayBuffers);
      const heapLimit = finiteNonNegative(this.readHeapLimit());
      const sampleGap =
        this.lastSampleAt === undefined
          ? undefined
          : finiteNonNegative(now - this.lastSampleAt);
      this.lastSampleAt = now;
      this.sampleGapHighWater = Math.max(
        this.sampleGapHighWater,
        sampleGap ?? 0,
      );

      this.rssHighWater = Math.max(this.rssHighWater, rss);
      this.heapUsedHighWater = Math.max(this.heapUsedHighWater, heapUsed);

      const reason =
        this.lastEmittedAt === undefined
          ? "initial"
          : input.force
            ? "forced"
            : heapUsed - this.lastEmittedHeapUsed >=
                MEMORY_GROWTH_CHECKPOINT_BYTES
              ? "heap_growth"
              : rss - this.lastEmittedRss >= MEMORY_GROWTH_CHECKPOINT_BYTES
                ? "rss_growth"
                : external - this.lastEmittedExternal >=
                    MEMORY_GROWTH_CHECKPOINT_BYTES
                  ? "external_growth"
                  : periodicSample &&
                      now - this.lastEmittedAt >=
                        PERIODIC_CHECKPOINT_INTERVAL_MS
                    ? "periodic"
                    : now - this.lastEmittedAt >= CHECKPOINT_INTERVAL_MS
                      ? "interval"
                      : undefined;

      if (!reason) return false;

      const processRssOsHighWater = readProcessRssOsHighWaterBytes();
      const processMemoryConstraint = readProcessMemoryConstraintBytes();
      const processAvailableMemory = readProcessAvailableMemoryBytes();
      let cgroupMemory: AgentCgroupMemoryFields = {};
      try {
        cgroupMemory = this.readCgroupMemory();
      } catch {
        // Optional kernel attribution must not drop the original checkpoint.
      }
      this.options.emit({
        level: "info",
        event: "agent_long_memory_checkpoint",
        service: "agent-long",
        environment:
          this.options.environment ??
          process.env.VERCEL_ENV ??
          process.env.NODE_ENV ??
          "unknown",
        timestamp: new Date(now).toISOString(),
        run_id: this.options.runId,
        chat_id: this.options.chatId,
        user_id: this.options.userId,
        ...getAgentRunClockContext(this.options.attempt),
        phase: input.phase,
        // Last observed lifecycle boundary, not an allocation-site attribution.
        // Widths are cumulative UTF-16 units, not bytes, tokens or live heap.
        activity_version: 1,
        active_operation: this.activeOperation,
        operation_age_ms:
          this.operationStartedAt === undefined
            ? undefined
            : finiteNonNegative(now - this.operationStartedAt),
        // Family of the last observed tool start in this tool_execution
        // boundary. Overlapping calls may still run; this is neither proof the
        // labeled call is active nor an allocation-site attribution.
        ...(this.activeOperation === "tool_execution" &&
          this.lastToolStartFamily && {
            last_tool_start_family_v1: this.lastToolStartFamily,
          }),
        ...this.terminalOutputFields(),
        stream_chunk_count: this.streamChunkCount,
        stream_text_utf16_units: this.streamTextUnits,
        stream_reasoning_utf16_units: this.streamReasoningUnits,
        stream_tool_input_utf16_units: this.streamToolInputUnits,
        stream_max_delta_utf16_units: this.streamMaxDeltaUnits,
        stream_last_chunk_age_ms:
          this.lastChunkAt === undefined
            ? undefined
            : finiteNonNegative(now - this.lastChunkAt),
        // Present only while an Inference request-size compaction is active.
        // It cannot identify which pending work allocated memory.
        ...(this.inferenceCompaction && {
          inference_request_size_compaction: { ...this.inferenceCompaction },
        }),
        // Converted user image bytes in the latest Inference request.
        // This does not measure live memory or encoded request size.
        ...(this.inferenceUserImageBytes && {
          inference_user_inline_image_bytes_v1: this.inferenceUserImageBytes,
        }),
        checkpoint_reason: reason,
        // Time between successful in-process samples, not a physical OOM peak
        // or proof of why a callback/log export was absent before a kill.
        ...(sampleGap === undefined
          ? {}
          : {
              sample_gap_ms: sampleGap,
              sample_gap_high_water_ms: this.sampleGapHighWater,
            }),
        rss_bytes: rss,
        rss_high_water_bytes: this.rssHighWater,
        ...(processRssOsHighWater === undefined
          ? {}
          : { process_rss_os_high_water_bytes: processRssOsHighWater }),
        ...(processMemoryConstraint === undefined
          ? {}
          : { process_memory_constraint_bytes: processMemoryConstraint }),
        ...(processAvailableMemory === undefined
          ? {}
          : { process_available_memory_bytes: processAvailableMemory }),
        heap_total_bytes: heapTotal,
        heap_used_bytes: heapUsed,
        heap_used_high_water_bytes: this.heapUsedHighWater,
        heap_limit_bytes: heapLimit,
        heap_used_percent:
          heapLimit > 0 ? Math.round((heapUsed / heapLimit) * 1000) / 10 : 0,
        external_bytes: external,
        array_buffer_bytes: arrayBuffers,
        ...readV8MemoryFields(this.readV8Memory),
        ...readV8HeapSpaceFields(this.readV8HeapSpaces),
        ...(this.lastMajorGc && {
          v8_major_gc_v1: {
            large_object_space_used_bytes: this.lastMajorGc.bytes,
            delivery_lag_ms: Math.round(this.lastMajorGc.lag),
            sample_age_ms: finiteNonNegative(
              performance.now() - this.lastMajorGc.sampledAt,
            ),
          },
        }),
        ...readProcessRssFields(),
        ...cgroupMemory,
        provider_request: input.providerRequest,
        retention: input.retention,
      });
      this.lastEmittedAt = now;
      this.lastEmittedHeapUsed = heapUsed;
      this.lastEmittedRss = rss;
      this.lastEmittedExternal = external;
      return true;
    } catch {
      return false;
    }
  }
}
