import type { UIMessage } from "ai";
import {
  compactMessageForStorage,
  estimateSerializedSizeBytes,
  estimateTokensFast,
  STORAGE_MESSAGE_SOFT_LIMIT_BYTES,
} from "../storage-compaction";

const makeAssistantMessage = (
  parts: UIMessage["parts"],
  id = "msg-assistant",
): UIMessage => ({
  id,
  role: "assistant",
  parts,
});

const makeTerminalToolPart = (index: number, output: unknown) =>
  ({
    type: "tool-run_terminal_cmd",
    toolCallId: `call-${index}`,
    state: "output-available",
    input: { command: `scan-target-${index}` },
    output,
  }) as UIMessage["parts"][number];

describe("storage-compaction (client-safe)", () => {
  it("estimates tokens from UTF-8 byte length without loading gpt-tokenizer", () => {
    expect(estimateTokensFast("")).toBe(0);
    expect(estimateTokensFast("abcd")).toBe(1);
    expect(estimateTokensFast("abcde")).toBe(2);
    // "日本語" is 3 UTF-16 code units but 9 UTF-8 bytes -> ceil(9 / 4) = 3.
    expect(estimateTokensFast("日本語")).toBe(3);
  });

  it("leaves assistant messages under the 850 KiB soft limit unchanged", () => {
    const message = makeAssistantMessage([
      makeTerminalToolPart(0, { output: "ok ".repeat(1000), exitCode: 0 }),
      { type: "text", text: "Done." },
    ]);

    expect(estimateSerializedSizeBytes(message.parts)).toBeLessThan(
      STORAGE_MESSAGE_SOFT_LIMIT_BYTES,
    );

    const result = compactMessageForStorage(message);

    expect(result.compacted).toBe(false);
    expect(result.message).toBe(message);
    expect(result.prunedCount).toBe(0);
    expect(result.beforeSizeBytes).toBe(result.afterSizeBytes);
  });

  it("compacts oversized >850 KiB assistant messages below the soft limit while preserving final text", () => {
    const toolParts = Array.from({ length: 180 }, (_, index) =>
      makeTerminalToolPart(index, {
        output: `result-${index}-` + "x".repeat(6000),
        exitCode: 0,
      }),
    );
    const message = makeAssistantMessage([
      ...toolParts,
      { type: "text", text: "Final summary preserved." },
    ]);

    const beforeBytes = estimateSerializedSizeBytes(message.parts);
    expect(beforeBytes).toBeGreaterThan(STORAGE_MESSAGE_SOFT_LIMIT_BYTES);

    const result = compactMessageForStorage(message);

    expect(result.compacted).toBe(true);
    expect(result.prunedCount).toBeGreaterThan(0);
    expect(result.afterSizeBytes).toBeLessThanOrEqual(
      STORAGE_MESSAGE_SOFT_LIMIT_BYTES,
    );
    expect(result.message.parts.at(-1)).toEqual({
      type: "text",
      text: "Final summary preserved.",
    });
    expect((result.message.parts[0] as { output?: unknown }).output).toBe(
      "[Terminal: ran 'scan-target-0', exit code 0]",
    );
  });

  it("never imports gpt-tokenizer or @/lib/token-utils when loaded or executed", () => {
    jest.isolateModules(() => {
      jest.doMock("gpt-tokenizer", () => {
        throw new Error(
          "gpt-tokenizer must never be loaded by storage-compaction",
        );
      });
      jest.doMock("@/lib/token-utils", () => {
        throw new Error(
          "@/lib/token-utils must never be loaded by storage-compaction",
        );
      });

      const mod =
        require("../storage-compaction") as typeof import("../storage-compaction");
      const oversized = makeAssistantMessage(
        Array.from({ length: 20 }, (_, i) =>
          makeTerminalToolPart(i, { output: "a".repeat(60_000), exitCode: 0 }),
        ),
      );
      const compacted = mod.compactMessageForStorage(oversized);
      expect(compacted.compacted).toBe(true);
      expect(compacted.afterSizeBytes).toBeLessThanOrEqual(
        STORAGE_MESSAGE_SOFT_LIMIT_BYTES,
      );
    });
  });

  it("handles undefined and multibyte UTF-8 in estimateSerializedSizeBytes", () => {
    expect(estimateSerializedSizeBytes(undefined)).toBe(0);
    const sample = [{ type: "text", text: "café 🚀 日本語" }];
    expect(estimateSerializedSizeBytes(sample)).toBe(
      Buffer.byteLength(JSON.stringify(sample), "utf8"),
    );
  });

  it("avoids O(P^2) full-array re-serialization during byte-limit compaction and head dropping", () => {
    // Protected create_note parts survive rolling pruning and enter
    // compactToolPartsToByteLimit (includeProtectedTools: true) and head-drop.
    const parts = Array.from({ length: 80 }, (_, index) => ({
      type: "tool-create_note",
      toolCallId: `note-${index}`,
      state: "output-available",
      input: {
        title: `Finding ${index}`,
        content: `detail-${index}-` + "n".repeat(1_200),
      },
      output: {
        note_id: `id-${index}`,
        title: `Finding ${index}`,
        content: `saved-${index}-` + "m".repeat(1_200),
      },
    })) as UIMessage["parts"];
    const message = makeAssistantMessage(parts);

    const stringifySpy = jest.spyOn(JSON, "stringify");
    try {
      const result = compactMessageForStorage(message, {
        softLimitBytes: 12_000,
      });

      const multiElementArrayCalls = stringifySpy.mock.calls.filter(
        ([arg]) => Array.isArray(arg) && arg.length > 1,
      ).length;

      expect(result.compacted).toBe(true);
      expect(result.afterSizeBytes).toBeLessThanOrEqual(12_000);
      expect(result.afterSizeBytes).toBe(
        Buffer.byteLength(JSON.stringify(result.message.parts), "utf8"),
      );
      expect(multiElementArrayCalls).toBeLessThanOrEqual(10);
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it("avoids re-serializing the full parts array on every binary-search step when preserving receipts", () => {
    const receiptPart = {
      type: "tool-get_terminal_files",
      toolCallId: "files-1",
      state: "output-available",
      input: { files: ["/tmp/report.txt"] },
      output: {
        deliveryReceipts: [
          {
            fileId: "file_123",
            sourcePath: "/tmp/report.txt",
            storageStatus: "stored",
          },
        ],
      },
    } as UIMessage["parts"][number];
    const fillerParts = Array.from({ length: 25 }, (_, i) => ({
      type: "tool-todo_write",
      toolCallId: `todo-${i}`,
      state: "output-available",
      input: { todos: [{ id: `t-${i}`, content: "step" }] },
      output: { ok: true },
    })) as UIMessage["parts"];
    const largeTextPart = {
      type: "text",
      text: "Check [report.txt](sandbox:/tmp/report.txt) " + "z".repeat(40_000),
    } as UIMessage["parts"][number];
    const message = makeAssistantMessage([
      receiptPart,
      ...fillerParts,
      largeTextPart,
    ]);

    const stringifySpy = jest.spyOn(JSON, "stringify");
    try {
      const result = compactMessageForStorage(message, {
        softLimitBytes: 12_000,
      });

      const multiElementArrayCalls = stringifySpy.mock.calls.filter(
        ([arg]) => Array.isArray(arg) && arg.length > 1,
      ).length;

      expect(result.compacted).toBe(true);
      expect(result.afterSizeBytes).toBeLessThanOrEqual(12_000);
      expect(result.afterSizeBytes).toBe(
        Buffer.byteLength(JSON.stringify(result.message.parts), "utf8"),
      );
      expect(result.message.parts[0]).toEqual(receiptPart);
      expect(multiElementArrayCalls).toBeLessThanOrEqual(10);
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it("avoids repeated text scans across many leading receipts when non-text bytes exceed the limit", () => {
    const receipts = Array.from({ length: 40 }, (_, i) => ({
      type: "tool-get_terminal_files",
      toolCallId: `files-${i}`,
      state: "output-available",
      input: { files: [`/tmp/report-${i}.txt`] },
      output: {
        deliveryReceipts: [
          {
            fileId: `file_${i}`,
            sourcePath: `/tmp/report-${i}.txt`,
            storageStatus: "stored",
          },
        ],
      },
    })) as UIMessage["parts"];
    const largeText = {
      type: "text",
      text: "Summary " + "t".repeat(15_000),
    } as UIMessage["parts"][number];
    const message = makeAssistantMessage([...receipts, largeText]);

    const stringifySpy = jest.spyOn(JSON, "stringify");
    try {
      const result = compactMessageForStorage(message, {
        softLimitBytes: 3_000,
      });

      const largeTextStringifies = stringifySpy.mock.calls.filter(
        ([arg]) =>
          arg &&
          typeof arg === "object" &&
          !Array.isArray(arg) &&
          (arg as { type?: unknown }).type === "text" &&
          typeof (arg as { text?: unknown }).text === "string" &&
          ((arg as { text: string }).text.length ?? 0) === 15_008,
      ).length;

      expect(result.compacted).toBe(true);
      expect(result.afterSizeBytes).toBeLessThanOrEqual(3_000);
      expect(result.afterSizeBytes).toBe(
        Buffer.byteLength(JSON.stringify(result.message.parts), "utf8"),
      );
      expect(result.message.parts.slice(0, -1)).toEqual(receipts.slice(28));
      const retainedTextPart = result.message.parts.at(-1) as {
        type?: unknown;
        text?: unknown;
      };
      expect(retainedTextPart.type).toBe("text");
      expect(typeof retainedTextPart.text).toBe("string");
      expect((retainedTextPart.text as string).startsWith("Summary ")).toBe(
        true,
      );
      expect((retainedTextPart.text as string).length).toBeGreaterThan(20);
      // Should measure the full text part at most twice (initial failed bound + final successful fit),
      // never once per dropped leading receipt.
      expect(largeTextStringifies).toBeLessThanOrEqual(3);
    } finally {
      stringifySpy.mockRestore();
    }
  });

  it("preserves exact evaluation for custom non-additive estimateSizeBytes functions", () => {
    const customEstimator = (value: unknown): number => {
      const base = Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
      return Array.isArray(value) ? base * 2 : base;
    };
    const parts = Array.from({ length: 12 }, (_, index) => ({
      type: "tool-create_note",
      toolCallId: `note-${index}`,
      state: "output-available",
      input: { title: `T${index}`, content: "c".repeat(1_000) },
      output: { note_id: `id-${index}`, content: "o".repeat(1_000) },
    })) as UIMessage["parts"];

    const result = compactMessageForStorage(makeAssistantMessage(parts), {
      softLimitBytes: 3_000,
      estimateSizeBytes: customEstimator,
    });

    expect(result.compacted).toBe(true);
    expect(result.afterSizeBytes).toBeLessThanOrEqual(3_000);
    expect(result.afterSizeBytes).toBe(customEstimator(result.message.parts));
  });
});
