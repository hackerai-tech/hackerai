import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import fs from "node:fs";
import perfHooks from "node:perf_hooks";
import type { AgentCgroupMemoryFields } from "../agent-cgroup-memory";

import {
  AgentLongMemoryTelemetry,
  getAgentToolStartFamily,
  getInferenceUserImageBytesBucket,
} from "../agent-long-memory-telemetry";
import type {
  ProviderRequestDiagnostics,
  ProviderRequestRetentionDiagnostics,
} from "@/lib/logger";

const MIB = 1024 * 1024;
const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const setPlatform = (platform: NodeJS.Platform) =>
  Object.defineProperty(process, "platform", {
    ...originalPlatform,
    value: platform,
  });

const providerRequest: ProviderRequestDiagnostics = {
  model: "model-grok-4.6",
  requested_model_slug: "agent-model",
  step_index: 3,
  source: "prepare_step",
  message_count: 207,
  role_counts: { user: 4, assistant: 203 },
  content_part_counts: { text: 80, "tool-call": 60, "tool-result": 67 },
  serialized_message_bytes: 450_000,
  estimated_serialized_message_tokens: 112_500,
  context_used_tokens: 75_000,
  context_max_tokens: 131_072,
  context_used_percent: 57.2,
  system_tokens: 9_000,
  max_output_tokens: 16_384,
  tool_count: 18,
  active_tool_count: 18,
  active_tools_mode: "all",
  fallback_model_count: 0,
  has_user_attribution: true,
  has_multimodal_tool_results: false,
};

const retention: ProviderRequestRetentionDiagnostics = {
  raw_message_count: 207,
  rolling_message_count: 153,
  final_ui_message_count: 61,
  transcript_source_message_count: 61,
  summarization_count: 2,
  compaction_attempt_count: 3,
};

describe("AgentLongMemoryTelemetry", () => {
  beforeEach(() => {
    setPlatform("darwin");
    jest.spyOn(process, "constrainedMemory").mockReturnValue(0);
    jest.spyOn(process, "availableMemory").mockReturnValue(-1);
  });
  afterEach(() => {
    jest.restoreAllMocks();
    Object.defineProperty(process, "platform", originalPlatform);
  });

  it("samples registered terminal output only on selected terminal checkpoints", () => {
    const emit = jest.fn();
    const counts = {
      command_sessions: 1,
      pty_sessions: 0,
      received_bytes: 900000,
      received_chunks: 1234,
      buffered_chunks: 27,
      dropped_bytes: 637856,
    };
    const read = jest.fn(() => ({ ...counts, command: "private canary" }));
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run",
      chatId: "selected",
      userId: "user",
      emit,
      now: () => 1000,
      readTerminalOutput: read,
    });
    telemetry.recordActivity({
      operation: "tool_execution",
      toolStartFamily: "file",
    });
    telemetry.checkpoint({ phase: "provider_request" });
    expect(read).not.toHaveBeenCalled();
    telemetry.recordActivity({
      operation: "tool_execution",
      toolStartFamily: "terminal",
    });
    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(false);
    expect(read).not.toHaveBeenCalled();
    const sample = () =>
      telemetry.checkpoint({ phase: "provider_request", force: true });
    sample();
    expect(read).toHaveBeenCalledWith("selected");
    expect(emit.mock.calls[1]?.[0]).toMatchObject({
      last_tool_start_family_v1: "terminal",
    });
    expect(
      (emit.mock.calls[1]?.[0] as Record<string, unknown>).terminal_output_v1,
    ).toEqual(counts);
    counts.received_chunks++;
    sample();
    expect(emit.mock.calls[2]?.[0]).toMatchObject({
      terminal_output_v1: counts,
    });
    telemetry.recordActivity({ operation: "provider_stream" });
    sample();
    expect(emit.mock.calls[3]?.[0]).not.toHaveProperty("terminal_output_v1");
    expect(read).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(emit.mock.calls)).not.toContain("private canary");
  });

  it("keeps the checkpoint when terminal counters are invalid or unavailable", () => {
    const emit = jest.fn();
    const counts = {
      command_sessions: 0,
      pty_sessions: 0,
      received_bytes: 0,
      received_chunks: 0,
      buffered_chunks: 0,
      dropped_bytes: 0,
    };
    const getter = jest.fn(() => 1);
    const read = jest
      .fn(() => counts)
      .mockImplementationOnce(() => {
        throw new Error("private canary");
      })
      .mockReturnValueOnce({ ...counts, received_bytes: -1 })
      .mockReturnValueOnce({
        ...counts,
        received_chunks: Number.MAX_SAFE_INTEGER + 1,
      })
      .mockReturnValueOnce(
        Object.defineProperty({ ...counts }, "buffered_chunks", {
          get: getter,
        }),
      );
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run",
      chatId: "chat",
      userId: "user",
      emit,
      readTerminalOutput: read,
    });
    telemetry.recordActivity({
      operation: "tool_execution",
      toolStartFamily: "terminal",
    });
    for (let i = 0; i < 5; i++) {
      expect(
        telemetry.checkpoint({ phase: "provider_request", force: true }),
      ).toBe(true);
    }
    expect(emit).toHaveBeenCalledTimes(5);
    for (const [event] of emit.mock.calls.slice(0, 4)) {
      expect(event).not.toHaveProperty("terminal_output_v1");
      expect(event).toMatchObject({ last_tool_start_family_v1: "terminal" });
    }
    expect(getter).not.toHaveBeenCalled();
    expect(emit.mock.calls[4]?.[0]).toMatchObject({
      terminal_output_v1: counts,
    });
  });

  it("adds kernel group scope only to an existing selected checkpoint", () => {
    const read = jest.fn<() => AgentCgroupMemoryFields>().mockReturnValue({
      cgroup_memory_version: 1,
      cgroup_memory_status: "available",
      cgroup_memory_scope: "self_membership",
      cgroup_memory_current_bytes: 700 * MIB,
      cgroup_memory_peak_bytes: 960 * MIB,
      cgroup_memory_limit_kind: "bounded",
      cgroup_memory_limit_bytes: 1024 * MIB,
      cgroup_lifetime_oom_kill_events: 0,
    });
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_group",
      chatId: "chat_group",
      userId: "user_group",
      emit,
      now: () => 1_000,
      readCgroupMemory: read,
    });
    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(true);
    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(false);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      cgroup_memory_current_bytes: 700 * MIB,
      cgroup_memory_peak_bytes: 960 * MIB,
      cgroup_memory_limit_bytes: 1024 * MIB,
      cgroup_lifetime_oom_kill_events: 0,
    });
  });

  it("retains the original checkpoint if the optional kernel reader throws", () => {
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_group_unavailable",
      chatId: "chat_group",
      userId: "user_group",
      emit,
      readCgroupMemory: () => {
        throw new Error("private-kernel-reader-canary");
      },
    });
    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(true);
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      event: "agent_long_memory_checkpoint",
      rss_bytes: expect.any(Number),
    });
    expect(JSON.stringify(emit.mock.calls)).not.toContain("private-kernel");
  });

  it("reports the last major GC delivery on ordinary checkpoints and releases the observer", () => {
    const emit = jest.fn();
    const clock = jest.spyOn(perfHooks.performance, "now").mockReturnValue(150);
    let deliver!: perfHooks.PerformanceObserverCallback;
    const observer = {
      observe: jest.fn(),
      disconnect: jest.fn(),
      takeRecords: () => [],
    };
    jest
      .spyOn(perfHooks, "PerformanceObserver")
      .mockImplementation((callback) => {
        deliver = callback;
        return observer;
      });
    let bytes = 12 * MIB;
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_gc",
      chatId: "chat_gc",
      userId: "user_gc",
      emit,
      readV8HeapSpaces: () => [
        { space_name: "large_object_space", space_used_size: bytes },
      ],
    });
    const notify = (...kinds: number[]) =>
      deliver(
        {
          getEntries: () =>
            kinds.map((kind) => ({
              detail: { kind },
              startTime: 100,
              duration: 20,
            })),
        } as unknown as perfHooks.PerformanceObserverEntryList,
        observer,
      );
    const checkpoint = () => {
      telemetry.checkpoint({ phase: "provider_request", force: true });
      return emit.mock.calls.at(-1)?.[0];
    };
    try {
      telemetry.startPeriodicCheckpoints();
      telemetry.startPeriodicCheckpoints();
      expect(observer.observe).toHaveBeenCalledTimes(1);
      const {
        NODE_PERFORMANCE_GC_MINOR: minor,
        NODE_PERFORMANCE_GC_MAJOR: major,
      } = perfHooks.constants;
      notify(minor);
      expect(checkpoint()).not.toHaveProperty("v8_major_gc_v1");
      notify(major, minor);
      clock.mockReturnValue(200);
      bytes = 33 * MIB;
      notify(minor);
      expect(emit).toHaveBeenCalledTimes(1);
      expect(checkpoint()).toMatchObject({
        v8_large_object_space_used_bytes: 33 * MIB,
        v8_major_gc_v1: {
          large_object_space_used_bytes: 12 * MIB,
          delivery_lag_ms: 30,
          sample_age_ms: 50,
        },
      });
      clock.mockReturnValue(250);
      expect(checkpoint()).toMatchObject({
        v8_major_gc_v1: { delivery_lag_ms: 30, sample_age_ms: 100 },
      });
      bytes = NaN;
      notify(major);
      expect(checkpoint()).not.toHaveProperty("v8_major_gc_v1");
      bytes = 2 * MIB;
      notify(major);
    } finally {
      telemetry.dispose();
    }
    expect(observer.disconnect).toHaveBeenCalledTimes(1);
    notify(perfHooks.constants.NODE_PERFORMANCE_GC_MAJOR);
    expect(checkpoint()).not.toHaveProperty("v8_major_gc_v1");
  });

  it("reports current lifecycle and cumulative widths on existing quiet-stream checkpoints", () => {
    jest.useFakeTimers();
    try {
      let now = 1_000;
      const emit = jest.fn();
      const telemetry = new AgentLongMemoryTelemetry({
        runId: "run_activity",
        chatId: "chat_activity",
        userId: "user_activity",
        now: () => now,
        emit,
        readMemory: () => ({
          rss: 200 * MIB,
          heapTotal: 180 * MIB,
          heapUsed: 100 * MIB,
          external: 0,
          arrayBuffers: 0,
        }),
        readHeapLimit: () => 416 * MIB,
      });
      telemetry.recordActivity({ operation: "prepare_step" });
      telemetry.checkpoint({ phase: "provider_request", providerRequest });
      telemetry.startPeriodicCheckpoints();
      now = 2_000;
      telemetry.recordActivity({ operation: "provider_stream" });
      telemetry.recordActivity({ delta: "text", utf16Units: 6 });
      telemetry.recordActivity({ delta: "reasoning", utf16Units: 900 });
      telemetry.recordActivity({ delta: "tool_input", utf16Units: 11 });
      expect(emit).toHaveBeenCalledTimes(1);
      now = 121_000;
      jest.advanceTimersByTime(120_000);
      expect(emit).toHaveBeenCalledTimes(2);
      expect(emit.mock.calls[1]?.[0]).toMatchObject({
        phase: "provider_request",
        checkpoint_reason: "periodic",
        activity_version: 1,
        active_operation: "provider_stream",
        operation_age_ms: 119_000,
        stream_chunk_count: 3,
        stream_text_utf16_units: 6,
        stream_reasoning_utf16_units: 900,
        stream_tool_input_utf16_units: 11,
        stream_max_delta_utf16_units: 900,
        stream_last_chunk_age_ms: 119_000,
      });
      now = 122_000;
      telemetry.recordActivity({ operation: "tool_execution" });
      telemetry.recordActivity({ delta: "text", utf16Units: NaN });
      telemetry.recordActivity({ delta: "text", utf16Units: -1 });
      telemetry.recordActivity({ operation: "private-canary" } as never);
      telemetry.checkpoint({ phase: "run_failed", force: true });
      expect(emit.mock.calls[2]?.[0]).toMatchObject({
        active_operation: "tool_execution",
        stream_chunk_count: 3,
      });
      expect(JSON.stringify(emit.mock.calls)).not.toContain("private-canary");
      telemetry.dispose();
      jest.advanceTimersByTime(120_000);
      expect(emit).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it("attaches only the active Inference compaction snapshot to existing checkpoints", () => {
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_compaction",
      chatId: "chat_compaction",
      userId: "user_compaction",
      emit,
    });
    const snapshotAt = () => {
      telemetry.checkpoint({ phase: "provider_request", force: true });
      return emit.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    };
    telemetry.recordActivity({ operation: "provider_stream" });
    expect(snapshotAt()).not.toHaveProperty(
      "inference_request_size_compaction",
    );

    const supplied = {
      stage: "compaction_outstanding" as const,
      summaryGeneration: "not_observed" as const,
      transcriptSaving: "not_observed" as const,
      privateContent: "never-retain-compaction-input",
    };
    telemetry.recordActivity({ inferenceRequestSizeCompaction: supplied });
    supplied.stage = "handling_result" as never;
    expect(snapshotAt()).toMatchObject({
      active_operation: "provider_stream",
      inference_request_size_compaction: {
        version: 1,
        stage: "compaction_outstanding",
        summary_generation_completion: "not_observed",
        transcript_saving_completion: "not_observed",
      },
    });

    telemetry.recordActivity({
      inferenceRequestSizeCompaction: {
        stage: "compaction_outstanding",
        summaryGeneration: "observed",
        transcriptSaving: "not_observed",
      },
    });
    // Unknown values cannot replace the last valid fixed-enum snapshot.
    telemetry.recordActivity({
      inferenceRequestSizeCompaction: {
        stage: "private-stage-canary",
        summaryGeneration: "observed",
        transcriptSaving: "observed",
      } as never,
    });
    expect(snapshotAt()).toMatchObject({
      inference_request_size_compaction: {
        summary_generation_completion: "observed",
        transcript_saving_completion: "not_observed",
      },
    });

    telemetry.recordActivity({ inferenceRequestSizeCompaction: null });
    expect(snapshotAt()).not.toHaveProperty(
      "inference_request_size_compaction",
    );

    // A later lifecycle boundary drops state the runner failed to clear.
    telemetry.recordActivity({ inferenceRequestSizeCompaction: supplied });
    telemetry.recordActivity({ operation: "prepare_step" });
    expect(snapshotAt()).not.toHaveProperty(
      "inference_request_size_compaction",
    );
    expect(JSON.stringify(emit.mock.calls)).not.toMatch(
      /never-retain|private-stage/,
    );
  });

  describe("Inference user inline image bytes", () => {
    // Views share one lazily backed buffer; contents are never read.
    const buffer = new ArrayBuffer(64 * MIB);
    const image = (bytes: number, mediaType = "image/png") => ({
      type: "file",
      mediaType,
      data: new Uint8Array(buffer, 0, bytes),
    });
    const userPrompt = (...parts: unknown[]) => [
      { role: "system", content: "system" },
      { role: "user", content: [{ type: "text", text: "look" }, ...parts] },
    ];

    it.each([
      [1, "under_8_mib"],
      [8 * MIB - 1, "under_8_mib"],
      [8 * MIB, "8_to_32_mib"],
      [32 * MIB - 1, "8_to_32_mib"],
      [32 * MIB, "32_to_64_mib"],
      [64 * MIB - 1, "32_to_64_mib"],
      [64 * MIB, "64_mib_or_more"],
    ])("buckets %i bytes as %s", (bytes, bucket) => {
      expect(getInferenceUserImageBytesBucket(userPrompt(image(bytes)))).toBe(
        bucket,
      );
    });

    it("sums only user image views across messages, excluding PDFs and other roles", () => {
      const omitted = 8 * MIB;
      const prompt = [
        ...userPrompt(image(3 * MIB, "IMAGE/JPEG")),
        {
          role: "user",
          content: [
            image(4 * MIB, "image/*"),
            image(omitted, "application/pdf"),
          ],
        },
        { role: "assistant", content: [image(omitted)] },
        {
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: "t",
              toolName: "file",
              output: {
                type: "content",
                value: [
                  { type: "image-data", data: "AA", mediaType: "image/png" },
                ],
              },
            },
          ],
        },
      ];
      // 7 MiB counted; any one omitted part would cross 8 MiB.
      expect(getInferenceUserImageBytesBucket(prompt)).toBe("under_8_mib");

      expect(
        getInferenceUserImageBytesBucket([
          ...prompt,
          { role: "user", content: [image(MIB)] },
        ]),
      ).toBe("8_to_32_mib");
    });

    it.each([
      [
        "URL",
        { ...image(1), data: new URL("https://files.example.test/a.png") },
      ],
      ["base64", { ...image(1), data: "AAAA" }],
      ["ArrayBuffer", { ...image(1), data: buffer }],
      ["missing type", { type: "file", data: new Uint8Array(buffer) }],
      ["empty", image(0)],
      ["unconverted part", { type: "image", data: new Uint8Array(buffer) }],
    ])("omits an ambiguous total when a user image is %s", (_name, part) => {
      expect(
        getInferenceUserImageBytesBucket(userPrompt(image(MIB), part)),
      ).toBeUndefined();
    });

    it("never invokes accessors while measuring a converted prompt", () => {
      const get = jest.fn(() => 0);
      const bad = Object.defineProperty(image(1), "data", { get });
      const list = userPrompt(image(MIB));
      Object.defineProperty(list, 0, { get });
      const view = image(1);
      Object.defineProperty(view.data, "byteLength", { get });
      for (const prompt of [
        userPrompt(image(MIB), bad),
        list,
        userPrompt(view),
      ]) {
        expect(getInferenceUserImageBytesBucket(prompt)).toBeUndefined();
      }
      expect(get).not.toHaveBeenCalled();
    });

    it.each([
      ["text only", userPrompt()],
      ["only a PDF", userPrompt(image(MIB, "application/pdf"))],
      ["missing content", [{ role: "user" }]],
      ["invalid part", userPrompt(image(MIB), null)],
      ["no prompt", undefined],
      ["non-array prompt", { role: "user" }],
      [
        "throwing prompt",
        new Proxy([{ role: "user", content: [] }], {
          get: () => {
            throw new Error("trap");
          },
        }),
      ],
    ])("is unknown for %s", (_name, prompt) => {
      expect(getInferenceUserImageBytesBucket(prompt)).toBeUndefined();
    });

    it("keeps a bucket only within the current provider stream without resetting its timing", () => {
      let now = 1_000;
      const emit = jest.fn();
      const telemetry = new AgentLongMemoryTelemetry({
        runId: "run_images",
        chatId: "chat_images",
        userId: "user_images",
        now: () => now,
        emit,
        readCgroupMemory: () => ({}),
      });
      const sample = () => {
        telemetry.checkpoint({ phase: "provider_request", force: true });
        return emit.mock.calls.at(-1)?.[0] as Record<string, unknown>;
      };
      const field = "inference_user_inline_image_bytes_v1";

      telemetry.recordActivity({ operation: "prepare_step" });
      telemetry.recordActivity({ inferenceUserImageBytes: "8_to_32_mib" });
      expect(sample()).not.toHaveProperty(field);

      telemetry.recordActivity({ operation: "provider_stream" });
      now = 5_000;
      telemetry.recordActivity({ inferenceUserImageBytes: "32_to_64_mib" });
      expect(sample()).toMatchObject({
        active_operation: "provider_stream",
        operation_age_ms: 4_000,
        stream_chunk_count: 0,
        [field]: "32_to_64_mib",
      });

      // A replacement request reports its own bucket.
      telemetry.recordActivity({ inferenceUserImageBytes: "under_8_mib" });
      expect(sample()).toMatchObject({ [field]: "under_8_mib" });

      for (const clear of [null, "private-canary", undefined]) {
        telemetry.recordActivity({ inferenceUserImageBytes: "8_to_32_mib" });
        telemetry.recordActivity({ inferenceUserImageBytes: clear as never });
        expect(sample()).not.toHaveProperty(field);
      }

      // Any later boundary drops it, including a new provider stream.
      telemetry.recordActivity({ inferenceUserImageBytes: "64_mib_or_more" });
      telemetry.recordActivity({ operation: "tool_execution" });
      expect(sample()).not.toHaveProperty(field);
      telemetry.recordActivity({ operation: "provider_stream" });
      expect(sample()).not.toHaveProperty(field);
      expect(JSON.stringify(emit.mock.calls)).not.toContain("private-canary");
    });
  });

  it("labels only the last observed built-in tool start on existing tool checkpoints", () => {
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_tool_family",
      chatId: "chat_tool_family",
      userId: "user_tool_family",
      emit,
    });
    const start = (toolName: string, extra: Record<string, unknown> = {}) => {
      const toolStartFamily = getAgentToolStartFamily({
        toolCall: {
          type: "tool-call",
          toolCallId: "call_private_id",
          toolName,
          input: { command: "cat /private/secret" },
          ...extra,
        },
        messages: [{ role: "user", content: "private message" }],
      });
      telemetry.recordActivity({
        operation: "tool_execution",
        ...(toolStartFamily && { toolStartFamily }),
      });
    };
    let forcedSnapshots = 0;
    const snapshotAt = () => {
      forcedSnapshots++;
      telemetry.checkpoint({ phase: "provider_request", force: true });
      return emit.mock.calls.at(-1)?.[0] as Record<string, unknown>;
    };

    start("run_terminal_cmd");
    expect(emit).not.toHaveBeenCalled();
    expect(snapshotAt()).toMatchObject({
      active_operation: "tool_execution",
      last_tool_start_family_v1: "terminal",
    });
    // Overlapping starts report the latest one, not every running call.
    start("file_write");
    expect(snapshotAt()).toMatchObject({ last_tool_start_family_v1: "file" });
    // An unknown start must not inherit the earlier label.
    start("mcp__private_server__private_tool");
    const unknown = snapshotAt();
    expect(unknown.active_operation).toBe("tool_execution");
    expect(unknown).not.toHaveProperty("last_tool_start_family_v1");

    start("delegate_task");
    expect(snapshotAt()).toMatchObject({
      last_tool_start_family_v1: "subagent",
    });
    telemetry.recordActivity({ operation: "step_finalize" });
    expect(snapshotAt()).not.toHaveProperty("last_tool_start_family_v1");
    // A later unlabeled start does not resurrect a discarded label.
    telemetry.recordActivity({ operation: "tool_execution" });
    expect(snapshotAt()).not.toHaveProperty("last_tool_start_family_v1");

    start("browser_handoff");
    expect(snapshotAt()).toMatchObject({
      last_tool_start_family_v1: "browser",
    });
    start("web_search");
    expect(snapshotAt()).toMatchObject({
      last_tool_start_family_v1: "other_built_in",
    });
    telemetry.recordActivity({ operation: "provider_stream" });
    expect(snapshotAt()).not.toHaveProperty("last_tool_start_family_v1");
    // The sink validates labels and honors them only for tool execution.
    telemetry.recordActivity({
      operation: "provider_stream",
      toolStartFamily: "terminal",
    });
    expect(snapshotAt()).not.toHaveProperty("last_tool_start_family_v1");
    start("file");
    telemetry.recordActivity({
      operation: "tool_execution",
      toolStartFamily: "private-family-canary" as never,
    });
    expect(snapshotAt()).not.toHaveProperty("last_tool_start_family_v1");

    start("file");
    const getter = jest.fn(() => "terminal");
    telemetry.recordActivity(
      Object.defineProperty(
        { operation: "tool_execution" as const },
        "toolStartFamily",
        {
          get: getter,
        },
      ),
    );
    expect(snapshotAt()).not.toHaveProperty("last_tool_start_family_v1");
    expect(getter).not.toHaveBeenCalled();

    // Forced snapshots are the only emissions. Activity never adds one.
    expect(emit).toHaveBeenCalledTimes(forcedSnapshots);
    expect(JSON.stringify(emit.mock.calls)).not.toMatch(
      /private|mcp__|run_terminal_cmd|file_write|call_|canary/,
    );
  });

  it("classifies only exact static built-in tool starts without invoking accessors", () => {
    const toolNameGetter = jest.fn(() => "run_terminal_cmd");
    const toolCallGetter = jest.fn(() => ({ toolName: "run_terminal_cmd" }));
    const call = (toolCall: unknown) => getAgentToolStartFamily({ toolCall });
    expect(call({ toolName: "get_terminal_files" })).toBe("file");
    for (const unclassified of [
      undefined,
      null,
      "run_terminal_cmd",
      {},
      { toolName: 7 },
      { toolName: "RUN_TERMINAL_CMD" },
      { toolName: "custom_tool" },
      { toolName: "constructor" },
      { toolName: "__proto__" },
      { toolName: "run_terminal_cmd", dynamic: true },
      { toolName: "run_terminal_cmd", dynamic: "false" },
      { toolName: "run_terminal_cmd", invalid: true },
      { toolName: "run_terminal_cmd", providerExecuted: true },
      Object.defineProperty({}, "toolName", { get: toolNameGetter }),
      Object.defineProperty({ toolName: "file" }, "dynamic", {
        get: toolNameGetter,
      }),
      new Proxy(
        {},
        {
          getOwnPropertyDescriptor: () => {
            throw new Error("trap");
          },
        },
      ),
    ])
      expect(call(unclassified)).toBeUndefined();
    expect(getAgentToolStartFamily(undefined)).toBeUndefined();
    expect(
      getAgentToolStartFamily(
        Object.defineProperty({}, "toolCall", { get: toolCallGetter }),
      ),
    ).toBeUndefined();
    expect(toolNameGetter).not.toHaveBeenCalled();
    expect(toolCallGetter).not.toHaveBeenCalled();
  });

  it("keeps width counters finite without retaining supplied diagnostic objects", () => {
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_width",
      chatId: "chat_width",
      userId: "user_width",
      emit,
    });
    const activity = {
      delta: "text" as const,
      utf16Units: Number.MAX_SAFE_INTEGER,
      privateContent: "never-retain-this",
    };
    telemetry.recordActivity(activity);
    activity.utf16Units = 1;
    telemetry.recordActivity(activity);
    telemetry.checkpoint({ phase: "run_failed", force: true });
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      stream_text_utf16_units: Number.MAX_SAFE_INTEGER,
      stream_chunk_count: 2,
    });
    expect(JSON.stringify(emit.mock.calls)).not.toContain("never-retain-this");
  });

  it("reads only numeric Linux RSS backing on emitted checkpoints", () => {
    setPlatform("linux");
    const open = jest.spyOn(fs, "openSync").mockReturnValue(123);
    const close = jest.spyOn(fs, "closeSync").mockImplementation(() => {});
    const read = jest
      .spyOn(fs, "readSync")
      .mockImplementation((_fd, buffer) => {
        const status = Buffer.from(
          "Name:\tprivate-proc-canary\nUid:\t1234\n" +
            "RssAnon:\t2048 kB\nRssFile:\t1024 kB\nRssShmem:\t0 kB\n",
        );
        status.copy(buffer as Buffer);
        return status.length;
      });
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_rss",
      chatId: "chat_rss",
      userId: "user_rss",
      emit,
      now: () => 1000,
      readCgroupMemory: () => ({}),
      readMemory: () => ({
        rss: 300 * MIB,
        heapTotal: 180 * MIB,
        heapUsed: 100 * MIB,
        external: 10 * MIB,
        arrayBuffers: 0,
      }),
    });
    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(true);
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      process_rss_anon_bytes: 2 * MIB,
      process_rss_file_bytes: MIB,
      process_rss_shmem_bytes: 0,
    });
    expect(open).toHaveBeenCalledWith("/proc/self/status", "r");
    expect(read).toHaveBeenCalledWith(123, expect.any(Buffer), 0, 8192, 0);
    expect(close).toHaveBeenCalledWith(123);
    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(emit.mock.calls)).not.toMatch(/private-proc|Uid/);
  });

  it("omits malformed Linux backing counters independently", () => {
    setPlatform("linux");
    jest.spyOn(fs, "openSync").mockReturnValue(123);
    jest.spyOn(fs, "closeSync").mockImplementation(() => {});
    jest.spyOn(fs, "readSync").mockImplementation((_fd, buffer) => {
      const status = Buffer.from(
        "RssAnon: 9007199254740991 kB\nRssFile: 3 MB\nRssShmem: 0 kB\n",
      );
      status.copy(buffer as Buffer);
      return status.length;
    });
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_invalid_rss",
      chatId: "chat_rss",
      userId: "user_rss",
      emit,
      readCgroupMemory: () => ({}),
    });
    expect(telemetry.checkpoint({ phase: "run_failed", force: true })).toBe(
      true,
    );
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      process_rss_shmem_bytes: 0,
    });
    expect(emit.mock.calls[0]?.[0]).not.toHaveProperty(
      "process_rss_anon_bytes",
    );
    expect(emit.mock.calls[0]?.[0]).not.toHaveProperty(
      "process_rss_file_bytes",
    );
  });

  it.each(["open", "read"])(
    "keeps checkpoints when the Linux %s fails",
    (stage) => {
      setPlatform("linux");
      const open = jest.spyOn(fs, "openSync").mockReturnValue(123);
      const read = jest.spyOn(fs, "readSync").mockReturnValue(0);
      const close = jest.spyOn(fs, "closeSync").mockImplementation(() => {});
      (stage === "open" ? open : read).mockImplementation(() => {
        throw new Error("private-proc-read-canary");
      });
      const emit = jest.fn();
      const telemetry = new AgentLongMemoryTelemetry({
        runId: "run_no_proc",
        chatId: "chat_rss",
        userId: "user_rss",
        emit,
        readCgroupMemory: () => ({}),
      });
      expect(telemetry.checkpoint({ phase: "run_failed", force: true })).toBe(
        true,
      );
      expect(emit.mock.calls[0]?.[0]).toMatchObject({
        event: "agent_long_memory_checkpoint",
      });
      expect(emit.mock.calls[0]?.[0]).not.toHaveProperty(
        "process_rss_anon_bytes",
      );
      expect(close).toHaveBeenCalledTimes(stage === "open" ? 0 : 1);
      expect(JSON.stringify(emit.mock.calls)).not.toContain("private-proc");
    },
  );

  it("does not read Linux process status on another platform", () => {
    const open = jest.spyOn(fs, "openSync");
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_non_linux",
      chatId: "chat_rss",
      userId: "user_rss",
      emit,
    });
    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(true);
    expect(open).not.toHaveBeenCalled();
    expect(emit.mock.calls[0]?.[0]).not.toHaveProperty(
      "process_rss_anon_bytes",
    );
  });

  it("separates V8 physical heap and malloc bytes only on emitted checkpoints", () => {
    const readV8Memory = jest.fn(() => ({
      total_physical_size: 160 * MIB,
      malloced_memory: 3 * MIB,
      peak_malloced_memory: 9 * MIB,
    }));
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_v8",
      chatId: "chat_v8",
      userId: "user_v8",
      emit,
      now: () => 1_000,
      readHeapLimit: () => 416 * MIB,
      readV8Memory,
      readMemory: () => ({
        rss: 300 * MIB,
        heapTotal: 180 * MIB,
        heapUsed: 100 * MIB,
        external: 10 * MIB,
        arrayBuffers: 0,
      }),
    });

    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(true);
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      v8_heap_physical_bytes: 160 * MIB,
      v8_malloced_bytes: 3 * MIB,
      v8_malloced_peak_bytes: 9 * MIB,
    });
    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(false);
    expect(readV8Memory).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(1);

    readV8Memory.mockReturnValue({
      total_physical_size: 0,
      malloced_memory: 0,
      peak_malloced_memory: 9 * MIB,
    });
    expect(telemetry.checkpoint({ phase: "run_failed", force: true })).toBe(
      true,
    );
    expect(emit.mock.calls[1]?.[0]).toMatchObject({
      v8_heap_physical_bytes: 0,
      v8_malloced_bytes: 0,
      v8_malloced_peak_bytes: 9 * MIB,
    });
  });

  it.each([NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1])(
    "omits invalid V8 readings (%s) independently without losing the checkpoint",
    (invalid) => {
      const emit = jest.fn();
      const telemetry = new AgentLongMemoryTelemetry({
        runId: "run_invalid_v8",
        chatId: "chat_invalid_v8",
        userId: "user_invalid_v8",
        emit,
        readHeapLimit: () => 416 * MIB,
        readV8Memory: () => ({
          total_physical_size: invalid,
          malloced_memory: 0,
          peak_malloced_memory: 9 * MIB,
        }),
      });

      expect(telemetry.checkpoint({ phase: "run_failed", force: true })).toBe(
        true,
      );
      expect(emit.mock.calls[0]?.[0]).not.toHaveProperty(
        "v8_heap_physical_bytes",
      );
      expect(emit.mock.calls[0]?.[0]).toMatchObject({
        event: "agent_long_memory_checkpoint",
        heap_limit_bytes: 416 * MIB,
        v8_malloced_bytes: 0,
        v8_malloced_peak_bytes: 9 * MIB,
      });
    },
  );

  it("keeps existing checkpoint fields if the optional V8 read throws", () => {
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_unavailable_v8",
      chatId: "chat_unavailable_v8",
      userId: "user_unavailable_v8",
      emit,
      readHeapLimit: () => 416 * MIB,
      readV8Memory: () => {
        throw new Error("private V8 diagnostic failure");
      },
    });

    expect(telemetry.checkpoint({ phase: "run_failed", force: true })).toBe(
      true,
    );
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      event: "agent_long_memory_checkpoint",
      heap_limit_bytes: 416 * MIB,
    });
    for (const key of [
      "v8_heap_physical_bytes",
      "v8_malloced_bytes",
      "v8_malloced_peak_bytes",
    ]) {
      expect(emit.mock.calls[0]?.[0]).not.toHaveProperty(key);
    }
    expect(JSON.stringify(emit.mock.calls)).not.toContain("private V8");
  });

  describe("V8 heap space usage", () => {
    const HEAP_SPACE_KEYS = [
      "v8_old_space_used_bytes",
      "v8_new_space_used_bytes",
      "v8_large_object_space_used_bytes",
      "v8_new_large_object_space_used_bytes",
    ];
    const space = (space_name: unknown, space_used_size: unknown) => ({
      space_name,
      space_size: 999 * MIB,
      space_used_size,
      space_available_size: 998 * MIB,
      physical_space_size: 997 * MIB,
    });
    const validSpaces = () => [
      space("old_space", 120 * MIB),
      space("new_space", 4 * MIB),
      space("large_object_space", 30 * MIB),
      space("new_large_object_space", 0),
    ];
    const heapSpaceFields = (event: unknown) =>
      Object.fromEntries(
        Object.entries(event as Record<string, unknown>).filter(([key]) =>
          /^v8_.*space/.test(key),
        ),
      );
    const checkpointWith = (readV8HeapSpaces: () => unknown) => {
      const emit = jest.fn();
      const telemetry = new AgentLongMemoryTelemetry({
        runId: "run_spaces",
        chatId: "chat_spaces",
        userId: "user_spaces",
        emit,
        readHeapLimit: () => 416 * MIB,
        readV8Memory: () => ({
          total_physical_size: 160 * MIB,
          malloced_memory: 3 * MIB,
          peak_malloced_memory: 9 * MIB,
        }),
        readV8HeapSpaces,
      });
      expect(telemetry.checkpoint({ phase: "run_failed", force: true })).toBe(
        true,
      );
      expect(emit.mock.calls[0]?.[0]).toMatchObject({
        event: "agent_long_memory_checkpoint",
        heap_limit_bytes: 416 * MIB,
        v8_heap_physical_bytes: 160 * MIB,
      });
      return emit.mock.calls[0]?.[0];
    };

    it("reports used bytes of four exact spaces only on emitted checkpoints", () => {
      const readV8HeapSpaces = jest.fn((): unknown => [
        space("code_space", 50 * MIB),
        space("new_large_object_space", 0),
        space("OLD_SPACE", 70 * MIB),
        space("large_object_space", 30 * MIB),
        space("old_space ", 80 * MIB),
        space("trusted_large_object_space", 90 * MIB),
        space("new_space", 4 * MIB),
        space("old_space", 120 * MIB),
      ]);
      const emit = jest.fn();
      const telemetry = new AgentLongMemoryTelemetry({
        runId: "run_spaces",
        chatId: "chat_spaces",
        userId: "user_spaces",
        emit,
        now: () => 1_000,
        readHeapLimit: () => 416 * MIB,
        readV8HeapSpaces,
        readMemory: () => ({
          rss: 300 * MIB,
          heapTotal: 180 * MIB,
          heapUsed: 100 * MIB,
          external: 10 * MIB,
          arrayBuffers: 0,
        }),
      });

      expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(true);
      expect(heapSpaceFields(emit.mock.calls[0]?.[0])).toEqual({
        v8_old_space_used_bytes: 120 * MIB,
        v8_new_space_used_bytes: 4 * MIB,
        v8_large_object_space_used_bytes: 30 * MIB,
        v8_new_large_object_space_used_bytes: 0,
      });
      expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(false);
      expect(readV8HeapSpaces).toHaveBeenCalledTimes(1);

      readV8HeapSpaces.mockReturnValue([
        space("old_space", 64 * MIB),
        space("new_space", 0),
        space("large_object_space", 8 * MIB),
        space("new_large_object_space", 1 * MIB),
      ]);
      expect(telemetry.checkpoint({ phase: "run_failed", force: true })).toBe(
        true,
      );
      expect(readV8HeapSpaces).toHaveBeenCalledTimes(2);
      expect(heapSpaceFields(emit.mock.calls[1]?.[0])).toEqual({
        v8_old_space_used_bytes: 64 * MIB,
        v8_new_space_used_bytes: 0,
        v8_large_object_space_used_bytes: 8 * MIB,
        v8_new_large_object_space_used_bytes: 1 * MIB,
      });
    });

    it.each([
      NaN,
      Infinity,
      -1,
      0.5,
      Number.MAX_SAFE_INTEGER + 1,
      "1024",
      1024n,
      null,
      undefined,
    ])("omits only a space whose used bytes are invalid (%s)", (invalid) => {
      const spaces = validSpaces();
      spaces[0] = space("old_space", invalid);
      expect(heapSpaceFields(checkpointWith(() => spaces))).toEqual({
        v8_new_space_used_bytes: 4 * MIB,
        v8_large_object_space_used_bytes: 30 * MIB,
        v8_new_large_object_space_used_bytes: 0,
      });
    });

    it("omits missing, malformed and ambiguous spaces independently", () => {
      expect(
        heapSpaceFields(
          checkpointWith(() => [
            null,
            "old_space",
            { space_used_size: 7 * MIB },
            space(new String("old_space"), 7 * MIB),
            space("new_space", 4 * MIB),
            space("new_space", 5 * MIB),
            space("large_object_space", 30 * MIB),
          ]),
        ),
      ).toEqual({ v8_large_object_space_used_bytes: 30 * MIB });
    });

    it.each([
      ["a non-array result", () => ({ old_space: 120 * MIB })],
      ["an empty result", () => []],
      [
        "a throwing reader",
        () => {
          throw new Error("private heap space failure");
        },
      ],
    ])("keeps the checkpoint without space fields for %s", (_, read) => {
      const event = checkpointWith(read);
      for (const key of HEAP_SPACE_KEYS) expect(event).not.toHaveProperty(key);
      expect(JSON.stringify(event)).not.toContain("private heap space");
    });

    it("skips an accessor without invoking it or dropping other spaces", () => {
      const getter = jest.fn(() => 7 * MIB);
      const spaces: unknown[] = validSpaces();
      spaces[0] = Object.defineProperty(
        { space_name: "old_space" },
        "space_used_size",
        {
          get: getter,
          enumerable: true,
        },
      );
      const event = checkpointWith(() => spaces);
      expect(heapSpaceFields(event)).toEqual({
        v8_new_space_used_bytes: 4 * MIB,
        v8_large_object_space_used_bytes: 30 * MIB,
        v8_new_large_object_space_used_bytes: 0,
      });
      expect(getter).not.toHaveBeenCalled();
    });
  });

  it("emits an initial privacy-safe provider checkpoint", () => {
    jest.spyOn(process, "constrainedMemory").mockReturnValue(1024 * MIB);
    jest.spyOn(process, "resourceUsage").mockReturnValue({
      maxRSS: 512 * 1024,
    } as NodeJS.ResourceUsage);
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_123",
      chatId: "chat_123",
      userId: "user_123",
      environment: "production",
      emit,
      now: () => Date.parse("2026-07-24T12:00:00.000Z"),
      readMemory: () => ({
        rss: 300 * MIB,
        heapTotal: 250 * MIB,
        heapUsed: 200 * MIB,
        external: 12 * MIB,
        arrayBuffers: 4 * MIB,
      }),
      readHeapLimit: () => 416 * MIB,
      readV8Memory: () => ({
        total_physical_size: 240 * MIB,
        malloced_memory: 2 * MIB,
        peak_malloced_memory: 4 * MIB,
        unrelated_private_field: "never copy the complete statistics object",
      }),
      readV8HeapSpaces: () => [
        { space_name: "old_space", space_used_size: 150 * MIB },
        { space_name: "new_space", space_used_size: 8 * MIB },
        { space_name: "large_object_space", space_used_size: 40 * MIB },
        { space_name: "new_large_object_space", space_used_size: 0 },
      ],
    });

    expect(
      telemetry.checkpoint({
        phase: "provider_request",
        providerRequest,
        retention,
      }),
    ).toBe(true);

    expect(emit).toHaveBeenCalledWith({
      level: "info",
      event: "agent_long_memory_checkpoint",
      service: "agent-long",
      environment: "production",
      timestamp: "2026-07-24T12:00:00.000Z",
      run_id: "run_123",
      chat_id: "chat_123",
      user_id: "user_123",
      phase: "provider_request",
      activity_version: 1,
      active_operation: "unobserved",
      operation_age_ms: undefined,
      stream_chunk_count: 0,
      stream_text_utf16_units: 0,
      stream_reasoning_utf16_units: 0,
      stream_tool_input_utf16_units: 0,
      stream_max_delta_utf16_units: 0,
      stream_last_chunk_age_ms: undefined,
      checkpoint_reason: "initial",
      rss_bytes: 300 * MIB,
      rss_high_water_bytes: 300 * MIB,
      process_rss_os_high_water_bytes: 512 * MIB,
      process_memory_constraint_bytes: 1024 * MIB,
      heap_total_bytes: 250 * MIB,
      heap_used_bytes: 200 * MIB,
      heap_used_high_water_bytes: 200 * MIB,
      heap_limit_bytes: 416 * MIB,
      heap_used_percent: 48.1,
      external_bytes: 12 * MIB,
      array_buffer_bytes: 4 * MIB,
      v8_heap_physical_bytes: 240 * MIB,
      v8_malloced_bytes: 2 * MIB,
      v8_malloced_peak_bytes: 4 * MIB,
      v8_old_space_used_bytes: 150 * MIB,
      v8_new_space_used_bytes: 8 * MIB,
      v8_large_object_space_used_bytes: 40 * MIB,
      v8_new_large_object_space_used_bytes: 0,
      provider_request: providerRequest,
      retention,
    });
    expect(JSON.stringify(emit.mock.calls)).not.toContain("prompt");
    expect(JSON.stringify(emit.mock.calls)).not.toContain("target");
  });

  it.each([0, 256 * MIB])(
    "records available process memory of %i bytes, including exhausted headroom",
    (bytes) => {
      const readAvailable = jest
        .spyOn(process, "availableMemory")
        .mockReturnValue(bytes);
      const emit = jest.fn();
      const telemetry = new AgentLongMemoryTelemetry({
        runId: "run_headroom",
        chatId: "chat_headroom",
        userId: "user_headroom",
        emit,
        now: () => 1_000,
        readMemory: () => ({
          rss: 220 * MIB,
          heapTotal: 180 * MIB,
          heapUsed: 100 * MIB,
          external: 10 * MIB,
          arrayBuffers: 0,
        }),
      });
      expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(true);
      expect(emit.mock.calls[0]?.[0]).toMatchObject({
        process_available_memory_bytes: bytes,
      });
      expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(false);
      expect(readAvailable).toHaveBeenCalledTimes(1);
      expect(emit).toHaveBeenCalledTimes(1);
    },
  );

  it.each([NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1, "throws"])(
    "keeps the checkpoint when available memory is invalid or unavailable: %s",
    (value) => {
      jest.spyOn(process, "availableMemory").mockImplementation(() => {
        if (value === "throws") throw new Error("private diagnostic failure");
        return value as number;
      });
      const emit = jest.fn();
      const telemetry = new AgentLongMemoryTelemetry({
        runId: "run_unavailable",
        chatId: "chat_unavailable",
        userId: "user_unavailable",
        emit,
      });
      expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(true);
      expect(emit.mock.calls[0]?.[0]).not.toHaveProperty(
        "process_available_memory_bytes",
      );
      expect(JSON.stringify(emit.mock.calls)).not.toContain(
        "private diagnostic failure",
      );
    },
  );

  it("keeps the OS process peak distinct from sampled run highs without adding checkpoints", () => {
    const readMemoryConstraint = jest
      .spyOn(process, "constrainedMemory")
      .mockReturnValue(1024 * MIB);
    const readResourceUsage = jest
      .spyOn(process, "resourceUsage")
      .mockReturnValue({ maxRSS: 900 * 1024 } as NodeJS.ResourceUsage);
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_123",
      chatId: "chat_123",
      userId: "user_123",
      emit,
      now: () => 1_000,
      readMemory: () => ({
        rss: 300 * MIB,
        heapTotal: 250 * MIB,
        heapUsed: 200 * MIB,
        external: 0,
        arrayBuffers: 0,
      }),
      readHeapLimit: () => 416 * MIB,
    });

    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(true);
    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(false);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(readResourceUsage).toHaveBeenCalledTimes(1);
    expect(readMemoryConstraint).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        rss_bytes: 300 * MIB,
        rss_high_water_bytes: 300 * MIB,
        process_rss_os_high_water_bytes: 900 * MIB,
      }),
    );
  });

  it.each([0, -1, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, 1.5])(
    "omits an unknown or unusable OS memory constraint (%s)",
    (bytes) => {
      jest.spyOn(process, "constrainedMemory").mockReturnValue(bytes);
      const emit = jest.fn();
      const telemetry = new AgentLongMemoryTelemetry({
        runId: "run_123",
        chatId: "chat_123",
        userId: "user_123",
        emit,
      });

      expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(true);
      expect(emit).toHaveBeenCalledTimes(1);
      expect(emit.mock.calls[0][0]).not.toHaveProperty(
        "process_memory_constraint_bytes",
      );
    },
  );

  it("retains the checkpoint when the OS memory constraint cannot be read", () => {
    jest.spyOn(process, "constrainedMemory").mockImplementation(() => {
      throw new Error("unavailable memory constraint");
    });
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_123",
      chatId: "chat_123",
      userId: "user_123",
      emit,
    });

    expect(telemetry.checkpoint({ phase: "run_failed", force: true })).toBe(
      true,
    );
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({ event: "agent_long_memory_checkpoint" }),
    );
    expect(emit.mock.calls[0][0]).not.toHaveProperty(
      "process_memory_constraint_bytes",
    );
  });

  it("retains the original checkpoint if the OS peak read fails", () => {
    jest.spyOn(process, "resourceUsage").mockImplementation(() => {
      throw new Error("unavailable resource usage");
    });
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_123",
      chatId: "chat_123",
      userId: "user_123",
      emit,
    });

    expect(telemetry.checkpoint({ phase: "run_failed", force: true })).toBe(
      true,
    );
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        phase: "run_failed",
        checkpoint_reason: "initial",
      }),
    );
    expect(emit.mock.calls[0][0]).not.toHaveProperty(
      "process_rss_os_high_water_bytes",
    );
  });

  it.each([0, Number.NaN, Number.MAX_VALUE])(
    "omits an unusable OS peak (%s) while retaining the checkpoint",
    (maxRSS) => {
      jest
        .spyOn(process, "resourceUsage")
        .mockReturnValue({ maxRSS } as NodeJS.ResourceUsage);
      const emit = jest.fn();
      const telemetry = new AgentLongMemoryTelemetry({
        runId: "run_123",
        chatId: "chat_123",
        userId: "user_123",
        emit,
      });

      expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(true);
      expect(emit.mock.calls[0][0]).not.toHaveProperty(
        "process_rss_os_high_water_bytes",
      );
    },
  );

  it("emits only after meaningful heap growth", () => {
    let heapUsed = 100 * MIB;
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_123",
      chatId: "chat_123",
      userId: "user_123",
      emit,
      now: () => 1_000,
      readMemory: () => ({
        rss: 200 * MIB,
        heapTotal: 180 * MIB,
        heapUsed,
        external: 0,
        arrayBuffers: 0,
      }),
      readHeapLimit: () => 416 * MIB,
    });

    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(true);
    heapUsed += 31 * MIB;
    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(false);
    heapUsed += 1 * MIB;
    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(true);
    expect(emit.mock.calls[1]?.[0]).toMatchObject({
      checkpoint_reason: "heap_growth",
      heap_used_bytes: 132 * MIB,
      heap_used_high_water_bytes: 132 * MIB,
    });
  });

  it.each([
    ["rss", "rss_growth"],
    ["external", "external_growth"],
  ] as const)(
    "reports %s growth while the JavaScript heap stays flat",
    (field, reason) => {
      jest.useFakeTimers();
      try {
        const memory = {
          rss: 220 * MIB,
          heapTotal: 180 * MIB,
          heapUsed: 100 * MIB,
          external: 10 * MIB,
          arrayBuffers: 0,
        };
        const emit = jest.fn();
        const telemetry = new AgentLongMemoryTelemetry({
          runId: "run_growth",
          chatId: "chat_growth",
          userId: "user_growth",
          emit,
          readMemory: () => memory,
        });
        telemetry.checkpoint({ phase: "provider_request" });
        telemetry.startPeriodicCheckpoints();
        try {
          memory[field] += 31 * MIB;
          jest.advanceTimersByTime(10_000);
          expect(emit).toHaveBeenCalledTimes(1);
          memory[field] += MIB;
          jest.advanceTimersByTime(10_000);
          expect(emit).toHaveBeenCalledTimes(2);
          expect(emit.mock.calls[1]?.[0]).toMatchObject({
            checkpoint_reason: reason,
            heap_used_bytes: 100 * MIB,
            rss_bytes: memory.rss,
            external_bytes: memory.external,
            sample_gap_ms: 10_000,
            sample_gap_high_water_ms: 10_000,
          });
          jest.advanceTimersByTime(10_000);
          expect(emit).toHaveBeenCalledTimes(2);
        } finally {
          telemetry.dispose();
        }
      } finally {
        jest.useRealTimers();
      }
    },
  );

  it("retains a sampling gap even when that sample does not emit", () => {
    let now = 0;
    let rss = 200 * MIB;
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_gap",
      chatId: "chat_gap",
      userId: "user_gap",
      emit,
      now: () => now,
      readMemory: () => ({
        rss,
        heapTotal: 180 * MIB,
        heapUsed: 100 * MIB,
        external: 0,
        arrayBuffers: 0,
      }),
    });
    telemetry.checkpoint({ phase: "provider_request" });
    now = 60_000;
    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(false);
    now += 10_000;
    rss += 32 * MIB;
    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(true);
    expect(emit.mock.calls[1]?.[0]).toMatchObject({
      sample_gap_ms: 10_000,
      sample_gap_high_water_ms: 60_000,
    });
  });

  it("emits an interval checkpoint for long stable streams", () => {
    let now = 0;
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_123",
      chatId: "chat_123",
      userId: "user_123",
      emit,
      now: () => now,
      readMemory: () => ({
        rss: 200 * MIB,
        heapTotal: 180 * MIB,
        heapUsed: 100 * MIB,
        external: 0,
        arrayBuffers: 0,
      }),
      readHeapLimit: () => 416 * MIB,
    });

    telemetry.checkpoint({ phase: "provider_request" });
    now = 9 * 60 * 1_000;
    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(false);
    now = 10 * 60 * 1_000;
    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(true);
    expect(emit.mock.calls[1]?.[0]).toMatchObject({
      checkpoint_reason: "interval",
    });
  });

  it("emits bounded periodic checkpoints during long provider work", () => {
    jest.useFakeTimers();
    try {
      let now = 0;
      const emit = jest.fn();
      const telemetry = new AgentLongMemoryTelemetry({
        runId: "run_123",
        chatId: "chat_123",
        userId: "user_123",
        emit,
        now: () => now,
        readMemory: () => ({
          rss: 220 * MIB,
          heapTotal: 180 * MIB,
          heapUsed: 110 * MIB,
          external: 0,
          arrayBuffers: 0,
        }),
        readHeapLimit: () => 416 * MIB,
      });

      now = 30 * 1_000;
      telemetry.checkpoint({
        phase: "provider_request",
        providerRequest,
        retention,
      });
      telemetry.startPeriodicCheckpoints();
      now += 30 * 1_000 - 1;
      jest.advanceTimersByTime(30 * 1_000 - 1);
      expect(emit).toHaveBeenCalledTimes(1);

      now += 1;
      jest.advanceTimersByTime(1);

      expect(emit).toHaveBeenCalledTimes(2);
      expect(emit.mock.calls[1]?.[0]).toMatchObject({
        checkpoint_reason: "periodic",
        phase: "provider_request",
        provider_request: providerRequest,
        retention,
      });

      telemetry.dispose();
      now += 30 * 1_000;
      jest.advanceTimersByTime(30 * 1_000);
      expect(emit).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it("captures rapid heap growth before a short provider operation ends", () => {
    jest.useFakeTimers();
    try {
      let heapUsed = 100 * MIB;
      const emit = jest.fn();
      const telemetry = new AgentLongMemoryTelemetry({
        runId: "run_short",
        chatId: "chat_short",
        userId: "user_short",
        emit,
        readMemory: () => ({
          rss: heapUsed + 100 * MIB,
          heapTotal: heapUsed + 50 * MIB,
          heapUsed,
          external: 0,
          arrayBuffers: 0,
        }),
        readHeapLimit: () => 416 * MIB,
      });
      telemetry.checkpoint({
        phase: "provider_request",
        providerRequest,
        retention,
      });
      telemetry.startPeriodicCheckpoints();
      telemetry.startPeriodicCheckpoints();
      expect(jest.getTimerCount()).toBe(1);

      heapUsed += 32 * MIB;
      jest.advanceTimersByTime(9_999);
      expect(emit).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(1);
      expect(emit.mock.calls[1]?.[0]).toMatchObject({
        checkpoint_reason: "heap_growth",
        heap_used_bytes: 132 * MIB,
        provider_request: providerRequest,
        retention,
      });

      heapUsed += 31 * MIB;
      jest.advanceTimersByTime(10_000);
      expect(emit).toHaveBeenCalledTimes(2);
      heapUsed += MIB;
      jest.advanceTimersByTime(10_000);
      expect(emit.mock.calls[2]?.[0]).toMatchObject({
        checkpoint_reason: "heap_growth",
        heap_used_high_water_bytes: 164 * MIB,
      });

      telemetry.dispose();
      expect(jest.getTimerCount()).toBe(0);
      heapUsed += 64 * MIB;
      jest.advanceTimersByTime(120_000);
      expect(emit).toHaveBeenCalledTimes(3);
    } finally {
      jest.useRealTimers();
    }
  });

  it("keeps quiet sampling silent and waits 30 seconds after a growth emission", () => {
    jest.useFakeTimers();
    try {
      let heapUsed = 100 * MIB;
      const emit = jest.fn();
      const telemetry = new AgentLongMemoryTelemetry({
        runId: "run_quiet",
        chatId: "chat_quiet",
        userId: "user_quiet",
        emit,
        readMemory: () => ({
          rss: 250 * MIB,
          heapTotal: 220 * MIB,
          heapUsed,
          external: 0,
          arrayBuffers: 0,
        }),
      });
      telemetry.checkpoint({ phase: "provider_request" });
      telemetry.startPeriodicCheckpoints();
      jest.advanceTimersByTime(90_000);
      expect(emit).toHaveBeenCalledTimes(4);

      heapUsed += 32 * MIB;
      jest.advanceTimersByTime(10_000);
      expect(emit.mock.calls[4]?.[0]).toMatchObject({
        checkpoint_reason: "heap_growth",
      });
      jest.advanceTimersByTime(29_999);
      expect(emit).toHaveBeenCalledTimes(5);
      jest.advanceTimersByTime(1);
      expect(emit.mock.calls[5]?.[0]).toMatchObject({
        checkpoint_reason: "periodic",
      });

      jest.advanceTimersByTime(20_000);
      heapUsed += 32 * MIB;
      jest.advanceTimersByTime(10_000);
      expect(emit.mock.calls[6]?.[0]).toMatchObject({
        checkpoint_reason: "heap_growth",
        heap_used_bytes: 164 * MIB,
      });
      telemetry.dispose();
    } finally {
      jest.useRealTimers();
    }
  });

  it("isolates timer collector failures and retains the latest provider context", () => {
    jest.useFakeTimers();
    try {
      let unavailable = false;
      let heapUsed = 100 * MIB;
      const emit = jest.fn();
      const telemetry = new AgentLongMemoryTelemetry({
        runId: "run_failure",
        chatId: "chat_failure",
        userId: "user_failure",
        emit,
        readMemory: () => {
          if (unavailable) throw new Error("private collector failure");
          return {
            rss: 250 * MIB,
            heapTotal: 220 * MIB,
            heapUsed,
            external: 0,
            arrayBuffers: 0,
          };
        },
      });
      telemetry.checkpoint({ phase: "provider_request", providerRequest });
      telemetry.startPeriodicCheckpoints();
      const nextRequest = { ...providerRequest, step_index: 4 };
      telemetry.checkpoint({
        phase: "provider_request",
        providerRequest: nextRequest,
        retention,
      });
      unavailable = true;
      expect(() => jest.advanceTimersByTime(10_000)).not.toThrow();
      expect(emit).toHaveBeenCalledTimes(1);
      unavailable = false;
      heapUsed += 32 * MIB;
      jest.advanceTimersByTime(10_000);
      expect(emit.mock.calls[1]?.[0]).toMatchObject({
        checkpoint_reason: "heap_growth",
        provider_request: nextRequest,
        retention,
      });
      expect(JSON.stringify(emit.mock.calls)).not.toContain(
        "private collector failure",
      );
      telemetry.dispose();
    } finally {
      jest.useRealTimers();
    }
  });

  it("forces a failure checkpoint and keeps prior high-water values", () => {
    let heapUsed = 200 * MIB;
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_123",
      chatId: "chat_123",
      userId: "user_123",
      emit,
      now: () => 1_000,
      readMemory: () => ({
        rss: heapUsed + 50 * MIB,
        heapTotal: 220 * MIB,
        heapUsed,
        external: 0,
        arrayBuffers: 0,
      }),
      readHeapLimit: () => 0,
    });

    telemetry.checkpoint({ phase: "provider_request" });
    heapUsed = 150 * MIB;
    expect(telemetry.checkpoint({ phase: "run_failed", force: true })).toBe(
      true,
    );
    expect(emit.mock.calls[1]?.[0]).toMatchObject({
      checkpoint_reason: "forced",
      rss_high_water_bytes: 250 * MIB,
      heap_used_high_water_bytes: 200 * MIB,
      heap_used_percent: 0,
    });
  });

  it("does not propagate memory collector failures", () => {
    const emit = jest.fn();
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_123",
      chatId: "chat_123",
      userId: "user_123",
      emit,
      readMemory: () => {
        throw new Error("memory stats unavailable");
      },
    });

    expect(telemetry.checkpoint({ phase: "run_failed", force: true })).toBe(
      false,
    );
    expect(emit).not.toHaveBeenCalled();
  });

  it("does not mark a failed emission as a completed checkpoint", () => {
    const emit = jest
      .fn()
      .mockImplementationOnce(() => {
        throw new Error("logger unavailable");
      })
      .mockImplementation(() => undefined);
    const telemetry = new AgentLongMemoryTelemetry({
      runId: "run_123",
      chatId: "chat_123",
      userId: "user_123",
      emit,
      now: () => 1_000,
      readMemory: () => ({
        rss: 200 * MIB,
        heapTotal: 180 * MIB,
        heapUsed: 100 * MIB,
        external: 0,
        arrayBuffers: 0,
      }),
      readHeapLimit: () => 416 * MIB,
    });

    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(false);
    expect(telemetry.checkpoint({ phase: "provider_request" })).toBe(true);
    expect(emit).toHaveBeenCalledTimes(2);
    expect(emit.mock.calls[1]?.[0]).toMatchObject({
      checkpoint_reason: "initial",
    });
  });
});
