import type { UIMessage } from "ai";
import { stripBackendUiOnlyParts } from "@/lib/chat/backend-message-part-sanitizer";
import { compactMessageForStorage } from "@/lib/chat/compaction/storage-compaction";
import { projectRetainedTailFromMessages } from "../retained-tail";

const mockPersistSummary = jest.fn();
const mockPersistSummaryTranscript = jest.fn();

jest.mock("../helpers", () => ({
  persistSummary: (...args: unknown[]) => mockPersistSummary(...args),
  persistSummaryTranscript: (...args: unknown[]) =>
    mockPersistSummaryTranscript(...args),
}));

const {
  buildTranscriptNotice,
  computeInRunRetainedTail,
  persistLatestInRunCompactionAfterSave,
}: typeof import("../in-run-persistence") = require("../in-run-persistence");

describe("computeInRunRetainedTail", () => {
  it("maps start_part_index into stripBackendUiOnlyParts reload coordinates when the marker survives", () => {
    const rawParts = [
      { type: "step-start" },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "pre-1",
        state: "output-available",
        input: { command: "id" },
        output: { result: { output: "uid=0" } },
      },
      { type: "data-context-usage", id: "ctx-1", data: { usedTokens: 100 } },
      { type: "data-summarization", id: "summarization-status-1", data: {} },
      { type: "step-start" },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "post-1",
        state: "output-available",
        input: { command: "ls" },
        output: { result: { output: "secret.txt" } },
      },
      { type: "text", text: "Post-compaction finding summary." },
    ] as any[];

    const retainedTail = computeInRunRetainedTail({
      messageId: "asst-1",
      rawParts,
      savedParts: rawParts,
      markerId: "summarization-status-1",
      budgetTokens: 8_000,
    });

    expect(retainedTail).toBeDefined();
    // Before the marker: step-start (kept) + tool pre-1 (kept) + data-context-usage (stripped) => index 2
    expect(retainedTail?.start_message_id).toBe("asst-1");
    expect(retainedTail?.start_part_index).toBe(2);

    // End-to-end reload check via stripBackendUiOnlyParts + projectRetainedTailFromMessages
    const reloadedMessage: UIMessage = {
      id: "asst-1",
      role: "assistant",
      parts: stripBackendUiOnlyParts("assistant", rawParts) as any,
    };
    const projected = projectRetainedTailFromMessages(
      [reloadedMessage],
      retainedTail!,
      { budgetTokens: 100_000, preserveStepStarts: true },
    );

    expect(projected).toHaveLength(1);
    const serialized = JSON.stringify(projected[0].parts);
    expect(serialized).not.toContain("pre-1");
    expect(serialized).toContain("post-1");
    expect(serialized).toContain("Post-compaction finding summary.");
  });

  it("recovers the post-compaction boundary when 850 KB storage compaction strips data-summarization", () => {
    const bigPreOutput = "A".repeat(450_000);
    const preToolParts = Array.from({ length: 6 }, (_, index) => [
      { type: "step-start" },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: `pre-big-${index}`,
        state: "output-available",
        input: {
          command: `scan-${index} --verbose-target app.example.invalid`,
        },
        output: { result: { output: bigPreOutput } },
      },
    ]).flat();
    const rawParts = [
      ...preToolParts,
      { type: "data-summarization", id: "summarization-status-1", data: {} },
      { type: "step-start" },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "post-keep",
        state: "output-available",
        input: { command: "verify" },
        output: { result: { output: "verified ok" } },
      },
      { type: "text", text: "Final post-compaction conclusion." },
    ] as any[];

    const compacted = compactMessageForStorage(
      { id: "asst-big", role: "assistant", parts: rawParts } as UIMessage,
      { softLimitBytes: 1_000 },
    );
    expect(compacted.compacted).toBe(true);
    expect(
      compacted.message.parts.some(
        (p: any) => p?.type === "data-summarization",
      ),
    ).toBe(false);

    const retainedTail = computeInRunRetainedTail({
      messageId: "asst-big",
      rawParts,
      savedParts: compacted.message.parts,
      markerId: "summarization-status-1",
      budgetTokens: 8_000,
    });

    expect(retainedTail).toBeDefined();
    const reloadedMessage: UIMessage = {
      id: "asst-big",
      role: "assistant",
      parts: stripBackendUiOnlyParts(
        "assistant",
        compacted.message.parts,
      ) as any,
    };
    const projected = projectRetainedTailFromMessages(
      [reloadedMessage],
      retainedTail!,
      { budgetTokens: 100_000, preserveStepStarts: true },
    );

    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain("pre-big-0");
    expect(serialized).toContain("post-keep");
    expect(serialized).toContain("Final post-compaction conclusion.");
  });

  it("falls back to start_part_index 0 when hard byte compaction drops everything before the final text", () => {
    const rawParts = [
      { type: "step-start" },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "pre-1",
        state: "output-available",
        input: { command: "scan" },
        output: { result: { output: "old" } },
      },
      { type: "data-summarization", id: "summarization-status-1", data: {} },
      { type: "step-start" },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "post-1",
        state: "output-available",
        input: { command: "next" },
        output: { result: { output: "dropped" } },
      },
      { type: "text", text: "Only the final conclusion survived." },
    ] as any[];

    const savedParts = [
      { type: "text", text: "Only the final conclusion survived." },
    ] as any[];

    const retainedTail = computeInRunRetainedTail({
      messageId: "asst-drop",
      rawParts,
      savedParts,
      markerId: "summarization-status-1",
      budgetTokens: 8_000,
    });

    expect(retainedTail?.start_part_index).toBe(0);
    expect(retainedTail?.retained_part_count).toBe(1);
  });

  it("preserves post-compaction text emitted before the first post-compaction tool after storage compaction strips the marker", () => {
    const bigPreOutput = "B".repeat(450_000);
    const preToolParts = Array.from({ length: 6 }, (_, index) => [
      { type: "step-start" },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: `pre-scan-${index}`,
        state: "output-available",
        input: { command: `scan-${index} --target app.example.invalid` },
        output: { result: { output: bigPreOutput } },
      },
    ]).flat();
    const rawParts = [
      ...preToolParts,
      { type: "data-summarization", id: "summarization-status-1", data: {} },
      { type: "step-start" },
      {
        type: "text",
        text: "Post-compaction finding: /internal/export leaks admin rows.",
      },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "post-verify-1",
        state: "output-available",
        input: { command: "verify" },
        output: { result: { output: "200 OK" } },
      },
      { type: "text", text: "Verification complete." },
    ] as any[];

    const compacted = compactMessageForStorage(
      {
        id: "asst-text-before-tool",
        role: "assistant",
        parts: rawParts,
      } as UIMessage,
      { softLimitBytes: 1_100 },
    );
    expect(
      compacted.message.parts.some(
        (p: any) => p?.type === "data-summarization",
      ),
    ).toBe(false);

    const retainedTail = computeInRunRetainedTail({
      messageId: "asst-text-before-tool",
      rawParts,
      savedParts: compacted.message.parts,
      markerId: "summarization-status-1",
      budgetTokens: 8_000,
    });

    expect(retainedTail).toBeDefined();
    const reloadedMessage: UIMessage = {
      id: "asst-text-before-tool",
      role: "assistant",
      parts: stripBackendUiOnlyParts(
        "assistant",
        compacted.message.parts,
      ) as any,
    };
    const projected = projectRetainedTailFromMessages(
      [reloadedMessage],
      retainedTail!,
      { budgetTokens: 100_000, preserveStepStarts: true },
    );

    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain("pre-scan-0");
    expect(serialized).toContain(
      "Post-compaction finding: /internal/export leaks admin rows.",
    );
    expect(serialized).toContain("post-verify-1");
    expect(serialized).toContain("Verification complete.");
  });

  it("backs up start_part_index to retain uncovered prepared-adoption tool work on reload", () => {
    const rawParts = [
      { type: "step-start" },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "covered-1",
        state: "output-available",
        input: { command: "ls" },
        output: { result: { output: "a" } },
      },
      { type: "step-start" },
      { type: "text", text: "Ran during preparation window." },
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "uncovered-during-prep",
        state: "output-available",
        input: { command: "curl /admin" },
        output: { result: { output: "admin token" } },
      },
      { type: "data-summarization", id: "summarization-status-1", data: {} },
      { type: "step-start" },
      { type: "text", text: "Post-adoption summary." },
    ] as any[];

    const retainedTail = computeInRunRetainedTail({
      messageId: "asst-prepared",
      rawParts,
      savedParts: rawParts,
      markerId: "summarization-status-1",
      budgetTokens: 8_000,
      uncoveredToolCallIds: ["uncovered-during-prep"],
      uncoveredStepCount: 1,
    });

    expect(retainedTail).toBeDefined();
    const reloadedMessage: UIMessage = {
      id: "asst-prepared",
      role: "assistant",
      parts: stripBackendUiOnlyParts("assistant", rawParts) as any,
    };
    const projected = projectRetainedTailFromMessages(
      [reloadedMessage],
      retainedTail!,
      { budgetTokens: 100_000, preserveStepStarts: true },
    );
    const serialized = JSON.stringify(projected);
    expect(serialized).not.toContain("covered-1");
    expect(serialized).toContain("Ran during preparation window.");
    expect(serialized).toContain("uncovered-during-prep");
    expect(serialized).toContain("Post-adoption summary.");
  });

  it("returns undefined retainedTail when no useful parts follow the compaction marker", () => {
    const rawParts = [
      { type: "text", text: "Pre-compaction text" },
      { type: "data-summarization", id: "summarization-status-1", data: {} },
      { type: "data-context-usage", id: "ctx-1", data: { usedTokens: 100 } },
    ] as any[];

    const retainedTail = computeInRunRetainedTail({
      messageId: "asst-empty-tail",
      rawParts,
      savedParts: rawParts,
      markerId: "summarization-status-1",
      budgetTokens: 8_000,
    });

    expect(retainedTail).toBeUndefined();
  });
});

describe("persistLatestInRunCompactionAfterSave", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("persists summary text with settled transcript path and retainedTail", async () => {
    const rawParts = [
      { type: "text", text: "Early work" },
      { type: "data-summarization", id: "summarization-status-2", data: {} },
      { type: "text", text: "Later conclusion" },
    ] as any[];

    await persistLatestInRunCompactionAfterSave({
      chatId: "chat-1",
      savedMessageId: "asst-1",
      rawParts,
      savedParts: rawParts,
      checkpoint: {
        checkpointText: "Early phase discoveries",
        summaryText: `Early phase discoveries${buildTranscriptNotice("/tmp/t.json")}`,
        summarizationMarkerId: "summarization-status-2",
        atStep: 12,
        transcriptPath: "/tmp/t.json",
        model: "model-glm-5.3-flash",
        reason: "provider_input_threshold",
      },
      maxTokens: 276_000,
    });

    expect(mockPersistSummary).toHaveBeenCalledTimes(1);
    const [chatId, summaryText, cutoffId, metadata] =
      mockPersistSummary.mock.calls[0];
    expect(chatId).toBe("chat-1");
    expect(cutoffId).toBe("asst-1");
    expect(summaryText).toContain("Early phase discoveries");
    expect(summaryText).toContain("/tmp/t.json");
    expect(metadata).toMatchObject({
      reason: "provider_input_threshold",
      model: "model-glm-5.3-flash",
      status: "completed",
      transcriptPath: "/tmp/t.json",
      retainedTail: expect.objectContaining({
        start_message_id: "asst-1",
        start_part_index: 1,
      }),
    });
    expect(mockPersistSummaryTranscript).not.toHaveBeenCalled();
  });

  it("attaches a late-settling transcript promise in the background after saving the summary", async () => {
    let resolveTranscript!: (path: string | null) => void;
    const transcriptSavePromise = new Promise<string | null>((resolve) => {
      resolveTranscript = resolve;
    });
    const backgroundWork: Promise<void>[] = [];

    await persistLatestInRunCompactionAfterSave({
      chatId: "chat-2",
      savedMessageId: "asst-2",
      rawParts: [
        { type: "data-summarization", id: "summarization-status-1", data: {} },
        { type: "text", text: "Done." },
      ] as any[],
      savedParts: [
        { type: "data-summarization", id: "summarization-status-1", data: {} },
        { type: "text", text: "Done." },
      ] as any[],
      checkpoint: {
        checkpointText: "Phase 1 summary",
        summaryText: "Phase 1 summary",
        summarizationMarkerId: "summarization-status-1",
        atStep: 8,
        transcriptPath: undefined,
        transcriptSavePromise,
        reason: "token_threshold",
      },
      maxTokens: 276_000,
      registerBackgroundWork: (work) => backgroundWork.push(work),
    });

    expect(mockPersistSummary).toHaveBeenCalledTimes(1);
    expect(mockPersistSummary.mock.calls[0][1]).toBe("Phase 1 summary");
    expect(backgroundWork).toHaveLength(1);

    resolveTranscript("/home/user/agent-transcripts/late.json");
    await Promise.all(backgroundWork);

    expect(mockPersistSummaryTranscript).toHaveBeenCalledTimes(1);
    expect(mockPersistSummaryTranscript).toHaveBeenCalledWith(
      "chat-2",
      expect.stringContaining("/home/user/agent-transcripts/late.json"),
      "asst-2",
      "/home/user/agent-transcripts/late.json",
    );
  });

  it("includes an already-fulfilled transcriptSavePromise directly in the initial saveChatSummary write", async () => {
    const backgroundWork: Promise<void>[] = [];
    const alreadyFulfilled = Promise.resolve(
      "/home/user/agent-transcripts/already-ready.json",
    );
    await alreadyFulfilled;

    await persistLatestInRunCompactionAfterSave({
      chatId: "chat-3",
      savedMessageId: "asst-3",
      rawParts: [
        { type: "data-summarization", id: "summarization-status-1", data: {} },
        { type: "text", text: "Done." },
      ] as any[],
      savedParts: [
        { type: "data-summarization", id: "summarization-status-1", data: {} },
        { type: "text", text: "Done." },
      ] as any[],
      checkpoint: {
        checkpointText: "Phase 1 summary",
        summaryText: "Phase 1 summary",
        summarizationMarkerId: "summarization-status-1",
        atStep: 8,
        transcriptPath: undefined,
        transcriptSavePromise: alreadyFulfilled,
        reason: "token_threshold",
      },
      maxTokens: 276_000,
      registerBackgroundWork: (work) => backgroundWork.push(work),
    });

    expect(mockPersistSummary).toHaveBeenCalledTimes(1);
    expect(mockPersistSummary.mock.calls[0][1]).toContain(
      "/home/user/agent-transcripts/already-ready.json",
    );
    expect(mockPersistSummary.mock.calls[0][3]).toMatchObject({
      transcriptPath: "/home/user/agent-transcripts/already-ready.json",
    });
    expect(backgroundWork).toHaveLength(0);
    expect(mockPersistSummaryTranscript).not.toHaveBeenCalled();
  });
});
