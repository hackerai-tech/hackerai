import { describe, expect, it, jest } from "@jest/globals";
import { getMessagePersistenceDiagnostics } from "../message-persistence-diagnostics";

describe("getMessagePersistenceDiagnostics", () => {
  it("summarizes message parts without exposing part content", () => {
    const diagnostics = getMessagePersistenceDiagnostics([
      { type: "text", text: "hello secret text" } as any,
      { type: "reasoning", text: "private chain" } as any,
      {
        type: "tool-run_terminal_cmd",
        state: "output-available",
        input: { command: "cat secret.txt" },
        output: { result: { output: "secret output" } },
      } as any,
      { type: "data-terminal", data: { terminal: "secret stream" } } as any,
    ]);

    expect(diagnostics.part_count).toBe(4);
    expect(diagnostics.part_types).toEqual({
      text: 1,
      reasoning: 1,
      "tool-run_terminal_cmd": 1,
      "data-terminal": 1,
    });
    expect(diagnostics.tool_part_count).toBe(1);
    expect(diagnostics.data_part_count).toBe(1);
    expect(diagnostics.text_chars).toBe("hello secret text".length);
    expect(diagnostics.reasoning_chars).toBe("private chain".length);

    const serialized = JSON.stringify(diagnostics);
    expect(serialized).not.toContain("hello secret text");
    expect(serialized).not.toContain("private chain");
    expect(serialized).not.toContain("secret output");
    expect(serialized).not.toContain("secret stream");
  });

  it("matches full-array UTF-8 JSON byte length without a second whole-array stringify", () => {
    const cases: any[][] = [
      [],
      [{ type: "text", text: "single" }],
      [
        { type: "text", text: "café 🚀 日本語" },
        { type: "step-start" },
        {
          type: "tool-run_terminal_cmd",
          state: "output-available",
          input: { command: "echo hi" },
          output: { stdout: "hi\n" },
        },
      ],
      [undefined, { type: "text", text: "after undefined" }, () => "ignored"],
    ];

    for (const parts of cases) {
      const expectedBytes = Buffer.byteLength(JSON.stringify(parts), "utf-8");
      const stringifySpy = jest.spyOn(JSON, "stringify");
      try {
        const diagnostics = getMessagePersistenceDiagnostics(parts);
        expect(diagnostics.parts_size_bytes).toBe(expectedBytes);
        expect(diagnostics.parts_size_kb).toBe(
          Math.round(expectedBytes / 1024),
        );
        expect(stringifySpy).toHaveBeenCalledTimes(parts.length);
      } finally {
        stringifySpy.mockRestore();
      }
    }
  });

  it("returns zero total bytes when a part cannot be JSON-serialized", () => {
    const circular: Record<string, unknown> = { type: "text", text: "loop" };
    circular.self = circular;

    const diagnostics = getMessagePersistenceDiagnostics([
      { type: "text", text: "ok" } as any,
      circular as any,
    ]);

    expect(diagnostics.parts_size_bytes).toBe(0);
    expect(diagnostics.largest_part_size_bytes).toBeGreaterThan(0);
  });
});
