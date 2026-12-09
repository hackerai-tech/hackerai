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
});
