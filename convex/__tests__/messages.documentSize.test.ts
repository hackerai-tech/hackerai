import { getDocumentSize, type Value } from "convex/values";

jest.mock("../fileAggregate", () => ({
  fileCountAggregate: {
    deleteIfExists: jest.fn(),
  },
}));

import { fitSearchContentToDocument } from "../messages";

const MESSAGE_DOCUMENT_TARGET_BYTES = 960 * 1024;

function makeBaseMessage(partCount: number, partTextLength: number) {
  return {
    id: "msg-size-test",
    chat_id: "chat-size-test",
    user_id: "user-size-test",
    role: "assistant",
    parts: Array.from({ length: partCount }, (_, i) => ({
      type: "tool-run_terminal_cmd",
      toolCallId: `call-${i}`,
      state: "output-available",
      input: { command: `cmd-${i}` },
      output: { exitCode: 0, output: `out-${i}-` + "a".repeat(partTextLength) },
    })),
    update_time: 1_700_000_000_000,
    model: "model-test",
    mode: "agent",
  };
}

describe("fitSearchContentToDocument", () => {
  it("matches exact getDocumentSize without re-walking parts when baseSizeBytes is provided", () => {
    const base = makeBaseMessage(12, 2_000);
    const baseSizeBytes = getDocumentSize(base as Record<string, Value>);
    const content = "Short ASCII + café 🚀 日本語 summary";
    const expectedFullSize = getDocumentSize({
      ...base,
      content,
    } as Record<string, Value>);

    const encodeSpy = jest.spyOn(TextEncoder.prototype, "encode");
    try {
      const result = fitSearchContentToDocument(base, content, baseSizeBytes);
      expect(result).toEqual({
        content,
        fullSizeBytes: expectedFullSize,
        indexedSizeBytes: expectedFullSize,
      });
      // Short content (<= 500 chars) uses Convex's inline UTF-8 loop; none of the
      // 12 large strings inside `base.parts` should be re-encoded.
      expect(encodeSpy).not.toHaveBeenCalled();
    } finally {
      encodeSpy.mockRestore();
    }
  });

  it("truncates oversized search content without re-walking base.parts on every binary-search step", () => {
    // 10 parts * ~93 KiB = ~930 KiB base doc, leaving ~30 KiB headroom for search content.
    const base = makeBaseMessage(10, 95_000);
    const baseSizeBytes = getDocumentSize(base as Record<string, Value>);
    expect(baseSizeBytes).toBeLessThan(MESSAGE_DOCUMENT_TARGET_BYTES);
    expect(baseSizeBytes).toBeGreaterThan(
      MESSAGE_DOCUMENT_TARGET_BYTES - 40_000,
    );

    const content = ("Finding détail 🚀 " + "x".repeat(80)).repeat(600);
    const expectedFullSize = getDocumentSize({
      ...base,
      content,
    } as Record<string, Value>);
    expect(expectedFullSize).toBeGreaterThan(MESSAGE_DOCUMENT_TARGET_BYTES);

    const encodeSpy = jest.spyOn(TextEncoder.prototype, "encode");
    try {
      const result = fitSearchContentToDocument(base, content, baseSizeBytes);
      const encodeCalls = encodeSpy.mock.calls.length;

      expect(result.fullSizeBytes).toBe(expectedFullSize);
      expect(result.content).toBeDefined();
      expect(result.content!.length).toBeLessThan(content.length);
      expect(result.content!.length).toBeGreaterThanOrEqual(256);
      // Verify exact byte parity with full Convex document measurement.
      const actualIndexedSize = getDocumentSize({
        ...base,
        content: result.content,
      } as Record<string, Value>);
      expect(result.indexedSizeBytes).toBe(actualIndexedSize);
      expect(actualIndexedSize).toBeLessThanOrEqual(
        MESSAGE_DOCUMENT_TARGET_BYTES,
      );
      // Verify one extra character would exceed the target (optimal prefix length,
      // accounting for surrogate pairs).
      const nextEnd = result.content!.length + 1;
      const nextSlice = content.slice(0, nextEnd);
      const lastCode = nextSlice.charCodeAt(nextSlice.length - 1);
      const nextValid =
        lastCode >= 0xd800 && lastCode <= 0xdbff
          ? content.slice(0, nextEnd + 1)
          : nextSlice;
      expect(
        getDocumentSize({
          ...base,
          content: nextValid,
        } as Record<string, Value>),
      ).toBeGreaterThan(MESSAGE_DOCUMENT_TARGET_BYTES);

      // Without incremental sizing, ~18 binary search iterations * 10 large part strings
      // invoke TextEncoder.encode 190+ times. With incremental sizing, only content
      // candidates are measured (<= 25 calls).
      expect(encodeCalls).toBeLessThanOrEqual(25);
    } finally {
      encodeSpy.mockRestore();
    }
  });

  it("omits content when remaining budget cannot fit MIN_SEARCH_CONTENT_CHARS", () => {
    const base = makeBaseMessage(10, 98_135);
    const baseSizeBytes = getDocumentSize(base as Record<string, Value>);
    expect(baseSizeBytes).toBeLessThanOrEqual(MESSAGE_DOCUMENT_TARGET_BYTES);
    expect(MESSAGE_DOCUMENT_TARGET_BYTES - baseSizeBytes).toBeLessThan(200);

    const content = "a".repeat(2_000);
    const result = fitSearchContentToDocument(base, content, baseSizeBytes);
    expect(result.content).toBeUndefined();
    expect(result.indexedSizeBytes).toBeUndefined();
    expect(result.fullSizeBytes).toBe(
      getDocumentSize({ ...base, content } as Record<string, Value>),
    );
  });

  it("recomputes base size if baseDocument already has a defined content field", () => {
    const baseWithOldContent = {
      ...makeBaseMessage(2, 100),
      content: "old".repeat(500),
    };
    const nextContent = "replacement";
    const expectedSize = getDocumentSize({
      ...baseWithOldContent,
      content: nextContent,
    } as Record<string, Value>);

    const result = fitSearchContentToDocument(
      baseWithOldContent,
      nextContent,
      getDocumentSize(baseWithOldContent as Record<string, Value>),
    );
    expect(result).toEqual({
      content: nextContent,
      fullSizeBytes: expectedSize,
      indexedSizeBytes: expectedSize,
    });
  });
});
