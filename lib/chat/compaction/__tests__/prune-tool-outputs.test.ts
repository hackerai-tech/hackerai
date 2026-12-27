import { describe, it, expect } from "@jest/globals";
import type { UIMessage } from "ai";
import {
  pruneToolOutputs,
  pruneModelMessages,
  pruneBulkyToolCallInput,
  filterEmptyAssistantMessages,
  repairAnthropicModelMessages,
  compactMessageForStorage,
  estimateSerializedSizeBytes,
  ELIDED_IMAGE_TOOL_RESULT_MESSAGE,
  limitModelImageToolResults,
  createModelPruneCheckpointState,
  MODEL_IMAGE_TOOL_RESULT_LIMIT,
} from "../prune-tool-outputs";
import { resolveSandboxAttachments } from "@/lib/chat/sandbox-attachment-links";

// Helper to create a UIMessage with tool parts
function makeAssistantMessage(
  parts: Array<Record<string, unknown>>,
  id = "msg-1",
): UIMessage {
  return { id, role: "assistant", parts: parts as any };
}

function makeUserMessage(text: string, id = "user-1"): UIMessage {
  return { id, role: "user", parts: [{ type: "text", text }] };
}

function makeToolPart(
  toolName: string,
  output: unknown,
  input: Record<string, unknown> = {},
  state = "output-available",
) {
  return {
    type: `tool-${toolName}`,
    toolCallId: `call-${Math.random().toString(36).slice(2, 8)}`,
    state,
    input,
    output,
  };
}

// Use minimumSavings=0 in most tests so we can test with small data.
// The minimum savings threshold is tested separately.
const NO_MIN = 0;

describe("pruneToolOutputs", () => {
  it.each(["run_terminal_cmd", "interact_terminal_session"])(
    "preserves %s recovery and saved-output references",
    (toolName) => {
      const messages = [
        makeAssistantMessage([
          makeToolPart(
            toolName,
            {
              result: {
                session: "abcd1234",
                exitCode: null,
                waitExpired: true,
                recordPath: "/tmp/records/abcd1234.json",
                recordPersistenceStatus: "pending",
                output:
                  "[Full output (5000 chars) saved to: /tmp/evidence.txt]\n" +
                  "x".repeat(5000),
              },
            },
            toolName === "run_terminal_cmd"
              ? { command: "bounded command" }
              : { action: "view", session: "abcd1234" },
          ),
        ]),
        makeAssistantMessage(
          [
            makeToolPart(
              "file",
              { content: "recent" },
              { path: "/tmp/recent" },
            ),
          ],
          "new",
        ),
      ];
      const result = pruneToolOutputs(messages, 1, NO_MIN);
      const placeholder = (result.messages[0].parts[0] as any).output;
      expect(placeholder).toContain(
        toolName === "run_terminal_cmd"
          ? "ran 'bounded command'"
          : "ran 'view abcd1234'",
      );
      expect(placeholder).toContain("session abcd1234");
      expect(placeholder).toContain("status wait_expired");
      expect(placeholder).toContain("record /tmp/records/abcd1234.json");
      expect(placeholder).toContain("saved output /tmp/evidence.txt");
      expect(placeholder).toContain("record persistence pending");
      expect(placeholder).not.toContain("record persistence failed");
      expect(placeholder).not.toContain("x".repeat(100));
    },
  );

  it("shortens long terminal commands without splitting an emoji", () => {
    const command = `${"a".repeat(76)}🚀${"b".repeat(20)}`;
    const messages = [
      makeAssistantMessage([
        makeToolPart(
          "run_terminal_cmd",
          { exitCode: 0, stdout: "x".repeat(5000) },
          { command },
        ),
      ]),
      makeAssistantMessage(
        [makeToolPart("file", { content: "recent" }, { path: "/tmp/recent" })],
        "new",
      ),
    ];

    const result = pruneToolOutputs(messages, 1, NO_MIN);
    const placeholder = (result.messages[0].parts[0] as any).output as string;

    expect(placeholder).toContain(`ran '${"a".repeat(76)}...'`);
    expect(placeholder).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });

  it("returns messages unchanged when total tool output tokens are within budget", () => {
    const messages: UIMessage[] = [
      makeUserMessage("hello"),
      makeAssistantMessage([
        { type: "text", text: "I'll run a command" },
        makeToolPart(
          "run_terminal_cmd",
          { stdout: "ok", exitCode: 0 },
          { command: "echo hi" },
        ),
      ]),
    ];

    const result = pruneToolOutputs(messages, 50_000, NO_MIN);

    expect(result.prunedCount).toBe(0);
    expect(result.tokensSaved).toBe(0);
    expect(result.messages).toBe(messages); // same reference
  });

  it("counts tool outputs containing tokenizer special tokens without throwing", () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart(
          "file",
          {
            content:
              "Shell script contains a literal sentinel: <|im_start|>\nDone.",
          },
          { action: "read", path: "/tmp/script.sh" },
        ),
      ]),
    ];

    const result = pruneToolOutputs(messages, 50_000, NO_MIN);

    expect(result.prunedCount).toBe(0);
    expect(result.skipReason).toBe("within-budget");
    expect(result.messages).toBe(messages);
  });

  it("prunes oldest tool outputs first when over budget", () => {
    // Create a large output string that will exceed a small budget
    const largeOutput = "x".repeat(5000); // ~1250 tokens
    const smallOutput = "ok";

    const messages: UIMessage[] = [
      makeUserMessage("start"),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: largeOutput, exitCode: 0 },
            { command: "old-command" },
          ),
        ],
        "msg-old",
      ),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: smallOutput, exitCode: 0 },
            { command: "new-command" },
          ),
        ],
        "msg-new",
      ),
    ];

    // Budget small enough that the new output exhausts it,
    // so the old output gets pruned. "ok" output ≈ 10 tokens.
    const result = pruneToolOutputs(messages, 5, NO_MIN);

    expect(result.prunedCount).toBe(1);
    expect(result.tokensSaved).toBeGreaterThan(0);

    // The old message's tool output should be replaced with a placeholder
    const oldMsg = result.messages[1];
    const oldPart = oldMsg.parts[0] as any;
    expect(oldPart.output).toMatch(
      /^\[Terminal: ran 'old-command', exit code 0\]$/,
    );

    // The new message's tool output should be intact
    const newMsg = result.messages[2];
    const newPart = newMsg.parts[0] as any;
    expect(newPart.output).toEqual({ stdout: smallOutput, exitCode: 0 });
  });

  it("does not prune non-tool parts", () => {
    const messages: UIMessage[] = [
      makeUserMessage("a ".repeat(5000)), // large user message
      makeAssistantMessage([
        { type: "text", text: "b ".repeat(5000) }, // large text part
      ]),
    ];

    const result = pruneToolOutputs(messages, 100, NO_MIN);
    expect(result.prunedCount).toBe(0);
    expect(result.messages).toBe(messages);
  });

  // The newest output spends the whole budget, so an eligible older part is pruned.
  const budgetSpender = () =>
    makeToolPart("run_terminal_cmd", { stdout: "x ".repeat(100), exitCode: 0 });

  it("does not prune tool parts that are not output-available", () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart(
          "run_terminal_cmd",
          { stdout: "x".repeat(5000), exitCode: 0 },
          { command: "cmd" },
          "input-available",
        ),
        budgetSpender(),
      ]),
    ];

    const result = pruneToolOutputs(messages, 10, NO_MIN);
    expect(result.prunedCount).toBe(0);
  });

  it("does not prune tool parts with null output", () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart("run_terminal_cmd", null, { command: "cmd" }),
        budgetSpender(),
      ]),
    ];

    const result = pruneToolOutputs(messages, 10, -Infinity);
    expect(result.prunedCount).toBe(0);
  });

  it("generates correct placeholder for file read tool", () => {
    const fileContent = Array.from({ length: 100 }, (_, i) => `line ${i}`).join(
      "\n",
    );
    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart(
          "file",
          { content: fileContent },
          { action: "read", path: "/src/index.ts" },
        ),
      ]),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "recent", exitCode: 0 },
            { command: "echo" },
          ),
        ],
        "msg-new",
      ),
    ];

    const result = pruneToolOutputs(messages, 5, NO_MIN);

    // File part should be pruned with placeholder
    const filePart = result.messages[0].parts[0] as any;
    expect(filePart.output).toMatch(
      /\[File: read \/src\/index\.ts \(100 lines\)\]/,
    );
  });

  it("generates correct placeholder for file edit tool", () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart(
          "file",
          { success: true, diff: "x".repeat(5000) },
          { action: "edit", path: "/src/app.ts" },
        ),
      ]),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "recent", exitCode: 0 },
            { command: "echo" },
          ),
        ],
        "msg-new",
      ),
    ];

    const result = pruneToolOutputs(messages, 5, NO_MIN);
    const filePart = result.messages[0].parts[0] as any;
    expect(filePart.output).toBe("[File: edit /src/app.ts; outcome unknown]");
  });

  it("prunes a dedicated file_edit result without an action field", () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart(
          "file_edit",
          { content: "x".repeat(5000) },
          { path: "/src/app.ts" },
        ),
      ]),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "recent", exitCode: 0 },
            { command: "echo" },
          ),
        ],
        "msg-new",
      ),
    ];

    const result = pruneToolOutputs(messages, 5, NO_MIN);
    expect((result.messages[0].parts[0] as any).output).toBe(
      "[File: edit /src/app.ts; outcome unknown]",
    );
  });

  it("generates correct placeholder for match tool", () => {
    const matches = Array.from({ length: 50 }, (_, i) => ({
      file: `/src/file${i % 8}.ts`,
      line: i,
      content: "x".repeat(100),
    }));

    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart("match", matches, { pattern: "TODO" }),
      ]),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "recent", exitCode: 0 },
            { command: "echo" },
          ),
        ],
        "msg-new",
      ),
    ];

    const result = pruneToolOutputs(messages, 5, NO_MIN);
    const matchPart = result.messages[0].parts[0] as any;
    expect(matchPart.output).toMatch(/\[Match: 50 results in/);
  });

  it("generates correct placeholder for web_search tool", () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart(
          "web_search",
          {
            results: Array(10).fill({
              title: "r",
              url: "u",
              snippet: "s".repeat(500),
            }),
          },
          { query: "how to fix bug" },
        ),
      ]),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "recent", exitCode: 0 },
            { command: "echo" },
          ),
        ],
        "msg-new",
      ),
    ];

    const result = pruneToolOutputs(messages, 5, NO_MIN);
    const searchPart = result.messages[0].parts[0] as any;
    expect(searchPart.output).toBe("[Search: 'how to fix bug']");
  });

  it("generates correct placeholder for unknown tools", () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart("some_custom_tool", { data: "x".repeat(5000) }, {}),
      ]),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "recent", exitCode: 0 },
            { command: "echo" },
          ),
        ],
        "msg-new",
      ),
    ];

    const result = pruneToolOutputs(messages, 5, NO_MIN);
    const part = result.messages[0].parts[0] as any;
    expect(part.output).toBe("[Tool: some_custom_tool completed]");
  });

  it("preserves input field on pruned parts", () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart(
          "run_terminal_cmd",
          { stdout: "x".repeat(5000), exitCode: 0 },
          { command: "nmap -sV target" },
        ),
      ]),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "recent", exitCode: 0 },
            { command: "echo" },
          ),
        ],
        "msg-new",
      ),
    ];

    const result = pruneToolOutputs(messages, 5, NO_MIN);
    const prunedPart = result.messages[0].parts[0] as any;
    expect(prunedPart.input).toEqual({ command: "nmap -sV target" });
  });

  it("does not mutate original messages", () => {
    const originalOutput = { stdout: "x".repeat(5000), exitCode: 0 };
    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart("run_terminal_cmd", originalOutput, { command: "old" }),
      ]),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "new", exitCode: 0 },
            { command: "new" },
          ),
        ],
        "msg-new",
      ),
    ];

    pruneToolOutputs(messages, 5, NO_MIN);

    // Original should be unchanged
    const origPart = messages[0].parts[0] as any;
    expect(origPart.output).toBe(originalOutput);
  });

  it("handles empty messages array", () => {
    const result = pruneToolOutputs([], 50_000, NO_MIN);
    expect(result.prunedCount).toBe(0);
    expect(result.messages).toEqual([]);
  });

  it("truncates long commands in placeholders", () => {
    const longCommand = "a".repeat(100);
    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart(
          "run_terminal_cmd",
          { stdout: "x".repeat(5000), exitCode: 0 },
          { command: longCommand },
        ),
      ]),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "recent", exitCode: 0 },
            { command: "echo" },
          ),
        ],
        "msg-new",
      ),
    ];

    const result = pruneToolOutputs(messages, 5, NO_MIN);
    const prunedPart = result.messages[0].parts[0] as any;
    expect(prunedPart.output).toContain("...");
    expect(prunedPart.output.length).toBeLessThan(120);
  });

  // --- Multiple tool parts in a single message ---

  it("prunes only old tool parts when multiple exist in one message", () => {
    const messages: UIMessage[] = [
      makeAssistantMessage(
        [
          { type: "text", text: "Running two commands" },
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "x".repeat(5000), exitCode: 0 },
            { command: "first" },
          ),
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "y".repeat(5000), exitCode: 1 },
            { command: "second" },
          ),
        ],
        "msg-old",
      ),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "recent", exitCode: 0 },
            { command: "latest" },
          ),
        ],
        "msg-new",
      ),
    ];

    const result = pruneToolOutputs(messages, 5, NO_MIN);
    expect(result.prunedCount).toBe(2);

    // Text part should be untouched
    const textPart = result.messages[0].parts[0] as any;
    expect(textPart.type).toBe("text");
    expect(textPart.text).toBe("Running two commands");

    // Both tool parts in the old message should be pruned
    const firstPart = result.messages[0].parts[1] as any;
    const secondPart = result.messages[0].parts[2] as any;
    expect(firstPart.output).toMatch(/\[Terminal:/);
    expect(secondPart.output).toMatch(/\[Terminal:/);
  });

  // --- output-error parts ---

  it("prunes output-error tool parts too", () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart(
          "run_terminal_cmd",
          { stderr: "x".repeat(5000), exitCode: 1 },
          { command: "failing" },
          "output-error",
        ),
      ]),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "recent", exitCode: 0 },
            { command: "echo" },
          ),
        ],
        "msg-new",
      ),
    ];

    const result = pruneToolOutputs(messages, 5, NO_MIN);
    expect(result.prunedCount).toBe(1);
    const part = result.messages[0].parts[0] as any;
    expect(part.output).toMatch(/\[Terminal:/);
  });

  // --- Already-pruned detection ---

  it("skips already-pruned parts (string outputs)", () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        // This was already pruned in a previous pass — output is a string placeholder
        makeToolPart("run_terminal_cmd", "[Terminal: ran 'old', exit code 0]", {
          command: "old",
        }),
      ]),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "recent", exitCode: 0 },
            { command: "echo" },
          ),
        ],
        "msg-new",
      ),
    ];

    const result = pruneToolOutputs(messages, 5, NO_MIN);
    // The already-pruned part should not be counted or re-pruned
    expect(result.prunedCount).toBe(0);
  });

  it("prunes natural string outputs while preserving compact placeholders", () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart("run_terminal_cmd", "line with data\n".repeat(2000), {
          command: "old-string-output",
        }),
      ]),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            "[Terminal: ran 'already-pruned', exit code 0]",
            { command: "already-pruned" },
          ),
        ],
        "msg-new",
      ),
    ];

    const result = pruneToolOutputs(messages, 0, NO_MIN);

    expect(result.prunedCount).toBe(1);
    expect((result.messages[0].parts[0] as any).output).toBe(
      "[Terminal: ran 'old-string-output', exit code ?]",
    );
    expect((result.messages[1].parts[0] as any).output).toBe(
      "[Terminal: ran 'already-pruned', exit code 0]",
    );
  });

  // --- Protected tools ---

  it("never prunes protected tools (todo_write)", () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart(
          "todo_write",
          { todos: Array(100).fill({ content: "task", status: "pending" }) },
          {},
        ),
      ]),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "recent", exitCode: 0 },
            { command: "echo" },
          ),
        ],
        "msg-new",
      ),
    ];

    const result = pruneToolOutputs(messages, 5, NO_MIN);
    const todoPart = result.messages[0].parts[0] as any;
    // Output should be the original object, not a placeholder
    expect(todoPart.output).toEqual(
      expect.objectContaining({ todos: expect.any(Array) }),
    );
  });

  it("never prunes protected state tools, including structured findings", () => {
    const protectedTools = [
      "create_note",
      "list_notes",
      "update_note",
      "delete_note",
      "create_vulnerability_report",
    ];

    for (const toolName of protectedTools) {
      const messages: UIMessage[] = [
        makeAssistantMessage([
          makeToolPart(toolName, { data: "x".repeat(5000) }, {}),
        ]),
        makeAssistantMessage(
          [
            makeToolPart(
              "run_terminal_cmd",
              { stdout: "recent", exitCode: 0 },
              { command: "echo" },
            ),
          ],
          "msg-new",
        ),
      ];

      const result = pruneToolOutputs(messages, 5, NO_MIN);
      const part = result.messages[0].parts[0] as any;
      expect(part.output).toEqual({ data: "x".repeat(5000) });
    }
  });

  // --- Minimum savings threshold ---

  it("skips pruning when token savings are below minimum threshold", () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        // ~250 tokens of output — well below the 20K default minimum
        makeToolPart(
          "run_terminal_cmd",
          { stdout: "x".repeat(1000), exitCode: 0 },
          { command: "old" },
        ),
      ]),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "recent", exitCode: 0 },
            { command: "new" },
          ),
        ],
        "msg-new",
      ),
    ];

    // Budget=5 would prune the old output, but minimum savings of 20K blocks it
    const result = pruneToolOutputs(messages, 5, 20_000);
    expect(result.prunedCount).toBe(0);
    expect(result.messages).toBe(messages);
  });

  it("prunes when token savings exceed minimum threshold", () => {
    // Use varied content that tokenizes to many tokens (repeated "x" compresses too well)
    const lines = Array.from(
      { length: 2000 },
      (_, i) =>
        `[line ${i}] Found vulnerability CVE-${2024 + (i % 5)}-${1000 + i} at endpoint /api/v${i % 3}/resource${i}`,
    ).join("\n");

    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart(
          "run_terminal_cmd",
          { stdout: lines, exitCode: 0 },
          { command: "old" },
        ),
      ]),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "recent", exitCode: 0 },
            { command: "new" },
          ),
        ],
        "msg-new",
      ),
    ];

    // Use a moderate minimum that the varied content will exceed
    const result = pruneToolOutputs(messages, 5, 1_000);
    expect(result.prunedCount).toBe(1);
    expect(result.tokensSaved).toBeGreaterThan(1_000);
  });

  // --- Diagnostic fields ---

  it("returns skipReason 'no-tool-outputs' when no tool parts exist", () => {
    const messages: UIMessage[] = [
      makeUserMessage("hello"),
      makeAssistantMessage([{ type: "text", text: "hi" }]),
    ];

    const result = pruneToolOutputs(messages, 100, NO_MIN);
    expect(result.skipReason).toBe("no-tool-outputs");
    expect(result.toolOutputCount).toBe(0);
    expect(result.totalToolOutputTokens).toBe(0);
  });

  it("returns skipReason 'within-budget' when all outputs fit in budget", () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart(
          "run_terminal_cmd",
          { stdout: "ok", exitCode: 0 },
          { command: "echo" },
        ),
      ]),
    ];

    const result = pruneToolOutputs(messages, 50_000, NO_MIN);
    expect(result.skipReason).toBe("within-budget");
    expect(result.toolOutputCount).toBe(1);
    expect(result.totalToolOutputTokens).toBeGreaterThan(0);
  });

  it("returns skipReason 'below-minimum-savings' when savings are too small", () => {
    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart(
          "run_terminal_cmd",
          { stdout: "x".repeat(1000), exitCode: 0 },
          { command: "old" },
        ),
      ]),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "recent", exitCode: 0 },
            { command: "new" },
          ),
        ],
        "msg-new",
      ),
    ];

    const result = pruneToolOutputs(messages, 5, 20_000);
    expect(result.skipReason).toBe("below-minimum-savings");
    expect(result.toolOutputCount).toBe(2);
    expect(result.totalToolOutputTokens).toBeGreaterThan(0);
  });

  it("returns skipReason null and token totals when pruning occurs", () => {
    const largeOutput = "x".repeat(5000);
    const messages: UIMessage[] = [
      makeAssistantMessage([
        makeToolPart(
          "run_terminal_cmd",
          { stdout: largeOutput, exitCode: 0 },
          { command: "old" },
        ),
      ]),
      makeAssistantMessage(
        [
          makeToolPart(
            "run_terminal_cmd",
            { stdout: "recent", exitCode: 0 },
            { command: "new" },
          ),
        ],
        "msg-new",
      ),
    ];

    const result = pruneToolOutputs(messages, 5, NO_MIN);
    expect(result.skipReason).toBeNull();
    expect(result.prunedCount).toBe(1);
    expect(result.toolOutputCount).toBe(2);
    expect(result.totalToolOutputTokens).toBeGreaterThan(0);
    expect(result.tokensSaved).toBeGreaterThan(0);
  });
});

describe("compactMessageForStorage", () => {
  it("leaves small assistant messages unchanged", () => {
    const message = makeAssistantMessage([
      { type: "text", text: "small answer" },
      makeToolPart(
        "file",
        { content: "ok", originalContent: "ok" },
        { action: "read", path: "/tmp/a.txt" },
      ),
    ]);

    const result = compactMessageForStorage(message, {
      softLimitBytes: 10_000,
    });

    expect(result.compacted).toBe(false);
    expect(result.message).toBe(message);
    expect(result.prunedCount).toBe(0);
  });

  it("strips bulky UI-only file fields before storage", () => {
    const message = makeAssistantMessage([
      makeToolPart(
        "file",
        {
          content: "latest content",
          originalContent: "x".repeat(5000),
          modifiedContent: "y".repeat(5000),
        },
        { action: "edit", path: "/tmp/a.txt" },
      ),
    ]);

    const result = compactMessageForStorage(message, {
      softLimitBytes: 1000,
      toolOutputTokenBudget: 10_000,
    });

    const part = result.message.parts[0] as any;
    expect(result.compacted).toBe(true);
    expect(result.strippedUiOnlyFields).toBe(true);
    expect(part.output).toEqual({ content: "latest content" });
    expect(result.afterSizeBytes).toBeLessThan(result.beforeSizeBytes);
  });

  it("strips dedicated edit diff fields before storage", () => {
    const message = makeAssistantMessage([
      makeToolPart(
        "file_edit",
        {
          content: "latest content",
          originalContent: "x".repeat(5000),
          modifiedContent: "y".repeat(5000),
        },
        { path: "/tmp/a.txt" },
      ),
    ]);

    const result = compactMessageForStorage(message, {
      softLimitBytes: 1000,
      toolOutputTokenBudget: 10_000,
    });

    expect(result.strippedUiOnlyFields).toBe(true);
    expect((result.message.parts[0] as any).output).toEqual({
      content: "latest content",
    });
  });

  it("strips nested output.result.rawSnapshot from PTY terminal tool outputs before storage", () => {
    const rawAnsi = `\x1b[32m${"line\n".repeat(4000)}\x1b[0m`;
    const message = makeAssistantMessage([
      makeToolPart(
        "run_terminal_cmd",
        {
          result: {
            output: "cmd output",
            sessionSnapshot: "cleaned screen",
            rawSnapshot: rawAnsi,
          },
        },
        { command: "top", interactive: true },
      ),
      makeToolPart(
        "interact_terminal_session",
        {
          result: {
            output: "delta",
            sessionSnapshot: "cleaned screen 2",
            rawSnapshot: rawAnsi,
          },
        },
        { action: "wait", session: "s1" },
      ),
    ]);

    const result = compactMessageForStorage(message, {
      softLimitBytes: 1000,
      toolOutputTokenBudget: 50_000,
    });

    expect(result.compacted).toBe(true);
    expect(result.strippedUiOnlyFields).toBe(true);
    expect((result.message.parts[0] as any).output).toEqual({
      result: {
        output: "cmd output",
        sessionSnapshot: "cleaned screen",
      },
    });
    expect((result.message.parts[1] as any).output).toEqual({
      result: {
        output: "delta",
        sessionSnapshot: "cleaned screen 2",
      },
    });
    expect(result.afterSizeBytes).toBeLessThan(result.beforeSizeBytes);
  });

  it("prunes old tool outputs when stripped parts are still too large", () => {
    const message = makeAssistantMessage([
      makeToolPart(
        "file",
        { content: "old ".repeat(2000) },
        { action: "read", path: "/tmp/old.txt" },
      ),
      makeToolPart(
        "file",
        { content: "new ".repeat(2000) },
        { action: "read", path: "/tmp/new.txt" },
      ),
    ]);

    const result = compactMessageForStorage(message, {
      softLimitBytes: 1000,
      toolOutputTokenBudget: 100,
    });

    expect(result.compacted).toBe(true);
    expect(result.prunedCount).toBeGreaterThan(0);
    expect(estimateSerializedSizeBytes(result.message.parts)).toBeLessThan(
      estimateSerializedSizeBytes(message.parts),
    );
  });

  it("compacts natural string outputs for oversized storage messages", () => {
    const message = makeAssistantMessage(
      Array.from({ length: 80 }, (_, index) =>
        makeToolPart(
          "run_terminal_cmd",
          `command ${index} output\n${"finding detail ".repeat(120)}`,
          { command: `run-check-${index}` },
        ),
      ),
    );

    const result = compactMessageForStorage(message, {
      softLimitBytes: 50_000,
      toolOutputTokenBudget: 0,
    });

    expect(result.compacted).toBe(true);
    expect(result.prunedCount).toBeGreaterThan(0);
    expect(result.afterSizeBytes).toBeLessThanOrEqual(50_000);
    expect((result.message.parts[0] as any).output).toBe(
      "[Terminal: ran 'run-check-0', exit code ?]",
    );
  });

  it("compacts old tool inputs when outputs are already compact", () => {
    const longCommand = (index: number) =>
      [
        "python - <<'PY'",
        ...Array.from(
          { length: 250 },
          (_, line) => `print('command ${index} line ${line}')`,
        ),
        "PY",
      ].join("\n");
    const newestCommand = longCommand(59);
    const message = makeAssistantMessage(
      Array.from({ length: 60 }, (_, index) =>
        makeToolPart(
          "run_terminal_cmd",
          `[Terminal: ran 'command-${index}', exit code 0]`,
          { command: longCommand(index) },
        ),
      ),
    );

    const result = compactMessageForStorage(message, {
      softLimitBytes: 95_000,
      toolOutputTokenBudget: 0,
    });
    const oldestCommand = (result.message.parts[0] as any).input.command;
    const newestSavedCommand = (result.message.parts.at(-1) as any).input
      .command;

    expect(result.compacted).toBe(true);
    expect(result.afterSizeBytes).toBeLessThanOrEqual(95_000);
    expect(oldestCommand.length).toBeLessThanOrEqual(512);
    expect(oldestCommand).toContain("[truncated for storage]");
    expect(newestSavedCommand).toBe(newestCommand);
  });

  it("compacts oversized unfinished tool inputs without changing their state", () => {
    const command = "python -c \"print('still streaming')\" ".repeat(200);
    const message = makeAssistantMessage([
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "call-streaming",
        state: "input-streaming",
        input: { command },
      } as any,
    ]);

    const result = compactMessageForStorage(message, {
      softLimitBytes: 180,
      toolOutputTokenBudget: 0,
    });
    const part = result.message.parts[0] as any;

    expect(result.compacted).toBe(true);
    expect(result.afterSizeBytes).toBeLessThanOrEqual(180);
    expect(part.state).toBe("input-streaming");
    expect(part.input).toEqual({ __hackeraiStorageTruncated: true });
    expect(part.output).toBeUndefined();
  });

  it("drops an oversized tool part instead of storing an invalid type-only part", () => {
    const message = makeAssistantMessage([
      {
        type: "tool-run_terminal_cmd",
        toolCallId: "call-streaming",
        state: "input-streaming",
        input: { command: "x".repeat(5_000) },
      } as any,
    ]);

    const result = compactMessageForStorage(message, {
      softLimitBytes: 10,
      toolOutputTokenBudget: 0,
    });

    expect(result.afterSizeBytes).toBeLessThanOrEqual(10);
    expect(result.message.parts).toEqual([]);
  });

  it("compacts protected list_notes output only when required by the hard byte cap", () => {
    const notes = Array.from({ length: 30 }, (_, index) => ({
      note_id: `note-${index}`,
      title: `Finding ${index}`,
      content: `Detailed finding ${index}: ${"evidence ".repeat(500)}`,
      category: "findings",
      tags: ["confirmed", "critical"],
      _creationTime: index,
      updated_at: index,
    }));
    const message = makeAssistantMessage([
      makeToolPart(
        "list_notes",
        { success: true, notes, total_count: notes.length },
        { category: "findings" },
      ),
      { type: "text", text: "I reviewed the saved findings." },
    ]);

    const result = compactMessageForStorage(message, {
      softLimitBytes: 40_000,
      toolOutputTokenBudget: 0,
    });
    const listNotesPart = result.message.parts[0] as any;

    expect(result.compacted).toBe(true);
    expect(result.afterSizeBytes).toBeLessThanOrEqual(40_000);
    expect(listNotesPart.output.__hackeraiStorageCompacted).toBe(true);
    expect(listNotesPart.output.notes[0]).toMatchObject({
      note_id: "note-0",
      title: "Finding 0",
      category: "findings",
    });
    expect(listNotesPart.output.notes[0].content).toContain(
      "[truncated for storage]",
    );
  });

  it("keeps protected note excerpts well-formed at both storage cuts", () => {
    const head = "a".repeat(315);
    const tail = "z".repeat(168);
    const notes = Array.from({ length: 30 }, (_, index) => ({
      note_id: `note-${index}`,
      title: `Note ${index}`,
      content: `${head}🙂${"middle".repeat(5_000)}🙂${tail}`,
    }));
    const message = makeAssistantMessage([
      makeToolPart("list_notes", {
        success: true,
        notes,
        total_count: notes.length,
      }),
    ]);

    const result = compactMessageForStorage(message);
    const part = result.message.parts[0] as any;

    expect(result.compacted).toBe(true);
    expect(result.afterSizeBytes).toBeLessThanOrEqual(850 * 1024);
    expect(part.output.notes[0].content).toBe(
      `${head}... [truncated for storage]${tail}`,
    );
  });

  it("keeps the saved reasoning tail from starting with half a character", () => {
    const prefix = "[Earlier reasoning compacted for storage]\n\n";
    const tail = "z".repeat(8_000 - prefix.length - 1);
    const message = makeAssistantMessage([
      {
        type: "reasoning",
        text: `${"x".repeat(16_000)}🙂${tail}`,
        state: "done",
      },
    ]);

    const result = compactMessageForStorage(message, {
      softLimitBytes: 12_000,
    });

    expect(result.afterSizeBytes).toBeLessThanOrEqual(12_000);
    expect(result.message.parts).toEqual([
      { type: "reasoning", text: prefix + tail, state: "done" },
    ]);
  });

  it("enforces the byte cap for a single oversized assistant text part", () => {
    const message = makeAssistantMessage([
      { type: "text", text: "analysis ".repeat(50_000) },
    ]);

    const result = compactMessageForStorage(message, {
      softLimitBytes: 10_000,
    });

    expect(result.compacted).toBe(true);
    expect(result.afterSizeBytes).toBeLessThanOrEqual(10_000);
    expect((result.message.parts[0] as any).text).toContain(
      "[truncated for storage]",
    );
  });

  it("compacts oversized reasoning and storage-only status parts", () => {
    const message = makeAssistantMessage([
      { type: "step-start" },
      { type: "data-summarization", data: { status: "completed" } },
      { type: "reasoning", text: "old ".repeat(20_000), state: "done" },
      { type: "text", text: "final answer" },
    ]);

    const result = compactMessageForStorage(message, {
      softLimitBytes: 1_000,
      toolOutputTokenBudget: 10_000,
    });

    expect(result.compacted).toBe(true);
    expect(
      result.message.parts.some((part) => part.type === "step-start"),
    ).toBe(false);
    expect(
      result.message.parts.some((part) => part.type === "data-summarization"),
    ).toBe(false);
    expect(estimateSerializedSizeBytes(result.message.parts)).toBeLessThan(
      estimateSerializedSizeBytes(message.parts),
    );
    expect(result.message.parts.at(-1)).toEqual({
      type: "text",
      text: "final answer",
    });
  });

  it("does not compact user messages", () => {
    const message = makeUserMessage("x".repeat(5000));

    const result = compactMessageForStorage(message, { softLimitBytes: 100 });

    expect(result.compacted).toBe(false);
    expect(result.message).toBe(message);
  });

  it("uses exact safeCountTokens by default so server compaction retains more recent outputs than the byte estimate", () => {
    const { compactMessageForStorage: compactWithByteEstimate } =
      require("../storage-compaction") as typeof import("../storage-compaction");

    // Repeated ASCII compresses far better under BPE (~760 tokens/output) than
    // the client UTF-8 bytes/4 estimate (~1,510 tokens/output).
    const message = makeAssistantMessage([
      ...Array.from({ length: 180 }, (_, index) =>
        makeToolPart(
          "run_terminal_cmd",
          { output: `result-${index}-` + "x".repeat(6000), exitCode: 0 },
          { command: `scan-target-${index}` },
        ),
      ),
      { type: "text", text: "Final summary preserved." },
    ]);

    const exactResult = compactMessageForStorage(message);
    const estimateResult = compactWithByteEstimate(message);

    const countKeptCompleteOutputs = (parts: UIMessage["parts"]) =>
      parts.filter(
        (part) =>
          part.type === "tool-run_terminal_cmd" &&
          typeof (part as { output?: unknown }).output === "object",
      ).length;

    const exactKept = countKeptCompleteOutputs(exactResult.message.parts);
    const estimateKept = countKeptCompleteOutputs(estimateResult.message.parts);

    expect(exactResult.afterSizeBytes).toBeLessThanOrEqual(850 * 1024);
    expect(estimateResult.afterSizeBytes).toBeLessThanOrEqual(850 * 1024);
    expect(exactKept).toBeGreaterThan(estimateKept);
    expect(exactKept).toBe(27);
    // The newest 27 tool outputs are preserved intact in order.
    for (let index = 180 - exactKept; index < 180; index++) {
      expect(
        typeof (exactResult.message.parts[index] as { output?: unknown })
          .output,
      ).toBe("object");
    }
    expect(
      (exactResult.message.parts[180 - exactKept - 1] as { output?: unknown })
        .output,
    ).toBe(`[Terminal: ran 'scan-target-${180 - exactKept - 1}', exit code 0]`);
  });
});

// ---------------------------------------------------------------------------
// pruneModelMessages (ModelMessage-level pruning for agentic loop)
// ---------------------------------------------------------------------------

// Helpers for ModelMessage format
function makeAssistantModelMsg(
  toolCalls: Array<{
    toolCallId: string;
    toolName: string;
    args: Record<string, unknown>;
  }>,
) {
  return {
    role: "assistant",
    content: toolCalls.map((tc) => ({
      type: "tool-call",
      toolCallId: tc.toolCallId,
      toolName: tc.toolName,
      args: tc.args,
    })),
  };
}

function makeToolModelMsg(
  results: Array<{ toolCallId: string; toolName: string; output: unknown }>,
) {
  return {
    role: "tool",
    content: results.map((r) => ({
      type: "tool-result",
      toolCallId: r.toolCallId,
      toolName: r.toolName,
      output: r.output,
    })),
  };
}

describe("limitModelImageToolResults", () => {
  const makeImageOutput = (label: string) => ({
    type: "content",
    value: [
      { type: "text", text: `Viewed ${label}` },
      {
        type: "image-data",
        data: Buffer.from(label).toString("base64"),
        mediaType: "image/png",
      },
    ],
  });

  it("keeps the newest image tool results and elides older image blocks", () => {
    const messages = Array.from(
      { length: MODEL_IMAGE_TOOL_RESULT_LIMIT + 1 },
      (_, index) =>
        makeToolModelMsg([
          {
            toolCallId: `view-${index}`,
            toolName: "file",
            output: makeImageOutput(`image-${index}`),
          },
        ]),
    );

    const result = limitModelImageToolResults(messages);

    expect(result.totalImageCount).toBe(MODEL_IMAGE_TOOL_RESULT_LIMIT + 1);
    expect(result.elidedImageCount).toBe(1);
    expect((messages[0] as any).content[0].output.value[1].type).toBe(
      "image-data",
    );
    expect((result.messages[0] as any).content[0].output).toEqual({
      type: "content",
      value: [
        { type: "text", text: "Viewed image-0" },
        { type: "text", text: ELIDED_IMAGE_TOOL_RESULT_MESSAGE },
      ],
    });
    expect(
      (result.messages.at(-1) as any).content[0].output.value[1].type,
    ).toBe("image-data");
  });

  it("preserves sibling text and image ordering within one tool result", () => {
    const messages = [
      makeToolModelMsg([
        {
          toolCallId: "multi-view",
          toolName: "file",
          output: {
            type: "content",
            value: [
              { type: "text", text: "before" },
              { type: "image-data", data: "old", mediaType: "image/png" },
              { type: "text", text: "between" },
              { type: "image-data", data: "new", mediaType: "image/png" },
            ],
          },
        },
      ]),
    ];

    const result = limitModelImageToolResults(messages, 1);
    const value = (result.messages[0] as any).content[0].output.value;

    expect(value).toEqual([
      { type: "text", text: "before" },
      { type: "text", text: ELIDED_IMAGE_TOOL_RESULT_MESSAGE },
      { type: "text", text: "between" },
      { type: "image-data", data: "new", mediaType: "image/png" },
    ]);
  });

  it("returns the original messages when the image count is within the limit", () => {
    const messages = [
      makeToolModelMsg([
        {
          toolCallId: "view-1",
          toolName: "file",
          output: makeImageOutput("image-1"),
        },
      ]),
    ];

    const result = limitModelImageToolResults(messages);

    expect(result.messages).toBe(messages);
    expect(result.totalImageCount).toBe(1);
    expect(result.elidedImageCount).toBe(0);
  });

  it("freezes the elided image prefix across steps until a new batch buffer fills", () => {
    const makeImageMsg = (id: number) => ({
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: `img-${id}`,
          toolName: "file",
          output: {
            type: "content",
            value: [
              {
                type: "image-data",
                data: `img-${id}`,
                mediaType: "image/png",
              },
            ],
          },
        },
      ],
    });
    const checkpoint = createModelPruneCheckpointState();
    const base = [0, 1, 2, 3].map(makeImageMsg);
    // Initial elision at 4 images elides img-0 and keeps img-1..3 active.
    const step1 = limitModelImageToolResults(base, 3, checkpoint, 3);
    expect(step1.elidedImageCount).toBe(1);
    expect(checkpoint.elidedImageKeys.has("img-0:0")).toBe(true);

    // Adding img-4 and img-5 keeps the prefix byte-identical (still only img-0 elided).
    const step2 = limitModelImageToolResults(
      [...base, makeImageMsg(4)],
      3,
      checkpoint,
      3,
    );
    expect(step2.elidedImageCount).toBe(1);
    expect(step2.messages.slice(0, base.length)).toEqual(step1.messages);

    const step3 = limitModelImageToolResults(
      [...base, makeImageMsg(4), makeImageMsg(5)],
      3,
      checkpoint,
      3,
    );
    expect(step3.elidedImageCount).toBe(1);
    expect(step3.messages.slice(0, base.length)).toEqual(step1.messages);

    // Adding img-6 reaches 6 active images (3 + 3 buffer) -> one batch elides img-1..3.
    const step4 = limitModelImageToolResults(
      [...base, makeImageMsg(4), makeImageMsg(5), makeImageMsg(6)],
      3,
      checkpoint,
      3,
    );
    expect(step4.elidedImageCount).toBe(4);
    expect(checkpoint.elidedImageKeys.has("img-3:0")).toBe(true);
    expect(checkpoint.elidedImageKeys.has("img-4:0")).toBe(false);
  });
});

describe("pruneModelMessages", () => {
  it("freezes the pruned tool-output prefix across steps until the next batch threshold is met", () => {
    const makeToolPair = (id: string, words: number) => [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: id,
            toolName: "run_terminal_cmd",
            input: { command: `cmd-${id}` },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: id,
            toolName: "run_terminal_cmd",
            output: {
              type: "text",
              value: `output-${id} ` + "token ".repeat(words),
            },
          },
        ],
      },
    ];

    const checkpoint = createModelPruneCheckpointState();
    // Budget 200 tokens, batch minimum savings 300 tokens.
    const step1Input = [...makeToolPair("c1", 400), ...makeToolPair("c2", 250)];
    const step1 = pruneModelMessages(step1Input, 200, 300, checkpoint);
    expect(step1.prunedCount).toBe(1);
    expect(checkpoint.prunedToolCallIds.has("c1")).toBe(true);

    // Step 2 adds c3 (150 tokens): c2 now falls outside the 200-token window,
    // but its savings (< 300) stay below the batch threshold -> c1 stays pruned
    // identically and c2 is NOT mutated mid-prefix!
    const step2Input = [...step1Input, ...makeToolPair("c3", 150)];
    const step2 = pruneModelMessages(step2Input, 200, 300, checkpoint);
    expect(step2.prunedCount).toBe(1);
    expect(step2.messages.slice(0, step1Input.length)).toEqual(step1.messages);

    // Step 3 adds c4 (300 tokens): c2 + c3 now exceed the 300-token batch savings,
    // advancing the checkpoint in one batch.
    const step3Input = [...step2Input, ...makeToolPair("c4", 300)];
    const step3 = pruneModelMessages(step3Input, 200, 300, checkpoint);
    expect(step3.prunedCount).toBe(3);
    expect(checkpoint.prunedToolCallIds.has("c2")).toBe(true);
    expect(checkpoint.prunedToolCallIds.has("c3")).toBe(true);
  });

  it("compacts bulky historical tool-call inputs in the same checkpointed batch while preserving metadata and schema types", () => {
    const bigFileBody = "const line = 1;\n".repeat(400);
    const bigReportBody = "Evidence detail and reproduction steps. ".repeat(
      150,
    );
    const bigHeredoc = `python3 - <<'PY'\n${"x".repeat(2_400)}\nPY`;
    const makePair = (
      id: string,
      toolName: string,
      input: Record<string, unknown>,
      outputValue: string,
    ) => [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: id,
            toolName,
            input,
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: id,
            toolName,
            output: { type: "text", value: outputValue },
          },
        ],
      },
    ];

    const checkpoint = createModelPruneCheckpointState();
    const step1Input = [
      ...makePair(
        "write-1",
        "file",
        {
          action: "write",
          path: "/workspace/exploit.py",
          content: bigFileBody,
        },
        "Successfully wrote /workspace/exploit.py",
      ),
      ...makePair(
        "report-1",
        "create_vulnerability_report",
        {
          title: "Auth bypass on /api/admin",
          severity: "high",
          description: bigReportBody,
          impact: bigReportBody,
        },
        JSON.stringify({ saved: true }),
      ),
      ...makePair("cmd-1", "run_terminal_cmd", { command: bigHeredoc }, "ok"),
      ...makePair(
        "recent-1",
        "file",
        {
          action: "write",
          path: "/workspace/current.py",
          content: bigFileBody,
        },
        "Successfully wrote /workspace/current.py",
      ),
    ];

    // Budget keeps recent-1 protected while older pairs exceed the 300-token batch.
    const step1 = pruneModelMessages(step1Input, 500, 300, checkpoint);
    expect(step1.prunedCount).toBe(3);
    expect(checkpoint.prunedToolCallIds.has("write-1")).toBe(true);
    expect(checkpoint.prunedToolCallIds.has("report-1")).toBe(true);
    expect(checkpoint.prunedToolCallIds.has("cmd-1")).toBe(true);
    expect(checkpoint.prunedToolCallIds.has("recent-1")).toBe(false);

    const prunedWrite = (step1.messages[0].content as any[])[0].input;
    expect(prunedWrite.action).toBe("write");
    expect(prunedWrite.path).toBe("/workspace/exploit.py");
    expect(prunedWrite.content).toContain("[Pruned");
    expect(prunedWrite.content).toContain("/workspace/exploit.py");

    const prunedReport = (step1.messages[2].content as any[])[0].input;
    expect(prunedReport.title).toBe("Auth bypass on /api/admin");
    expect(prunedReport.severity).toBe("high");
    expect(prunedReport.description).toContain("[Pruned");
    expect(prunedReport.impact).toContain("[Pruned");
    // Protected report tool output stays verbatim even when bulky input is pruned.
    expect((step1.messages[3].content as any[])[0].output).toEqual({
      type: "text",
      value: JSON.stringify({ saved: true }),
    });

    const prunedCmd = (step1.messages[4].content as any[])[0].input;
    expect(prunedCmd.command).toContain("python3 - <<'PY'");
    expect(prunedCmd.command).toContain("[Pruned");

    // Recent protected tool call stays completely intact.
    expect((step1.messages[6].content as any[])[0].input.content).toBe(
      bigFileBody,
    );

    // Step 2 adds a small tool call: frozen pruned inputs + outputs stay
    // byte-for-byte identical, and re-pruning already-pruned messages is a no-op.
    const step2Input = [
      ...step1Input,
      ...makePair("small-2", "run_terminal_cmd", { command: "ls" }, "a.txt"),
    ];
    const step2 = pruneModelMessages(step2Input, 500, 5_000, checkpoint);
    expect(step2.messages.slice(0, step1Input.length)).toEqual(step1.messages);

    const idempotent = pruneModelMessages(step1.messages, 500, 0);
    expect(idempotent.prunedCount).toBe(0);
    expect(idempotent.messages).toEqual(step1.messages);
  });

  it("prunes bulky inputs even when their tool output is already a compact placeholder and never splits surrogates", () => {
    const bigContent = "a".repeat(2_000);
    const messages = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "edit-1",
            toolName: "file_edit",
            input: {
              path: "/workspace/app.ts",
              edits: [{ old_text: bigContent, new_text: bigContent }],
            },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "edit-1",
            toolName: "file_edit",
            output: {
              type: "text",
              value: "[File: edited /workspace/app.ts, outcome success]",
            },
          },
        ],
      },
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "recent-2",
            toolName: "run_terminal_cmd",
            input: { command: "echo ok" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "recent-2",
            toolName: "run_terminal_cmd",
            output: { type: "text", value: "token ".repeat(100) },
          },
        ],
      },
    ];

    const result = pruneModelMessages(messages, 50, 0);
    expect(result.prunedCount).toBe(1);
    const edits = (result.messages[0].content as any[])[0].input.edits;
    expect(edits[0].old_text).toContain(
      "[Pruned 2000 chars for /workspace/app.ts",
    );
    expect(edits[0].new_text).toContain(
      "[Pruned 2000 chars for /workspace/app.ts",
    );
    // Already-compact output stays untouched.
    expect((result.messages[1].content as any[])[0].output).toEqual(
      (messages[1].content as any[])[0].output,
    );

    // Surrogate boundary test at index 200 in run_terminal_cmd command.
    const emojiCmd = `${"a".repeat(199)}😀${"b".repeat(2_100)}`;
    const compacted = pruneBulkyToolCallInput("run_terminal_cmd", {
      command: emojiCmd,
    });
    expect(compacted.changed).toBe(true);
    const cmd = (compacted.input as { command: string }).command;
    expect(cmd).not.toMatch(/[\uD800-\uDFFF]/u);
    expect(cmd).toContain("[Pruned");

    // Protected tools (e.g. update_note) are never pruned.
    const note = pruneBulkyToolCallInput("update_note", {
      content: "n".repeat(4_000),
    });
    expect(note.changed).toBe(false);
  });
  it.each(["run_terminal_cmd", "interact_terminal_session"])(
    "preserves recovery references from serialized %s model output",
    (toolName) => {
      const value =
        (toolName === "run_terminal_cmd"
          ? "Process running with session ID abcd1234\n"
          : "") +
        JSON.stringify({
          result: {
            session: "abcd1234",
            status: "running",
            recordPath: "/tmp/record.json",
            recordPersistenceStatus: "pending",
            outputPath: "/tmp/output.txt",
            output: "evidence\n".repeat(1000),
          },
        });
      const messages = [
        makeAssistantModelMsg([
          {
            toolCallId: "old",
            toolName,
            args:
              toolName === "run_terminal_cmd"
                ? { command: "bounded task" }
                : { action: "wait", session: "abcd1234" },
          },
        ]),
        makeToolModelMsg([
          { toolCallId: "old", toolName, output: { type: "text", value } },
        ]),
        makeToolModelMsg([
          {
            toolCallId: "new",
            toolName: "file",
            output: { type: "text", value: "recent" },
          },
        ]),
      ];
      const pruned = pruneModelMessages(messages, 1, NO_MIN);
      const output = (pruned.messages[1].content as any)[0].output;
      expect(output.type).toBe("text");
      expect(output.value).toContain(
        toolName === "run_terminal_cmd"
          ? "ran 'bounded task'"
          : "ran 'wait abcd1234'",
      );
      expect(output.value).toContain("session abcd1234");
      expect(output.value).toContain("status running");
      expect(output.value).toContain("record /tmp/record.json");
      expect(output.value).toContain("output /tmp/output.txt");
      expect(output.value).toContain("record persistence pending");
      expect(output.value).not.toContain("record persistence failed");
      expect(output.value).not.toContain("evidence");
    },
  );

  it("returns messages unchanged when within budget", () => {
    const messages = [
      makeAssistantModelMsg([
        {
          toolCallId: "c1",
          toolName: "run_terminal_cmd",
          args: { command: "echo hi" },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "c1",
          toolName: "run_terminal_cmd",
          output: { stdout: "hi", exitCode: 0 },
        },
      ]),
    ];

    const result = pruneModelMessages(messages, 50_000, NO_MIN);
    expect(result.prunedCount).toBe(0);
    expect(result.skipReason).toBe("within-budget");
    expect(result.messages).toBe(messages);
  });

  it("counts model tool results containing tokenizer special tokens without throwing", () => {
    const messages = [
      makeAssistantModelMsg([
        {
          toolCallId: "c1",
          toolName: "file",
          args: { action: "read", path: "/tmp/upgrade_model.sh" },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "c1",
          toolName: "file",
          output: {
            content:
              "Template text includes reserved model syntax: <|im_start|>system",
          },
        },
      ]),
    ];

    const result = pruneModelMessages(messages, 50_000, NO_MIN);

    expect(result.prunedCount).toBe(0);
    expect(result.skipReason).toBe("within-budget");
    expect(result.messages).toBe(messages);
  });

  it("prunes oldest tool results first when over budget", () => {
    const messages = [
      { role: "user", content: "start" },
      makeAssistantModelMsg([
        {
          toolCallId: "c1",
          toolName: "run_terminal_cmd",
          args: { command: "old-cmd" },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "c1",
          toolName: "run_terminal_cmd",
          output: { stdout: "x".repeat(5000), exitCode: 0 },
        },
      ]),
      makeAssistantModelMsg([
        {
          toolCallId: "c2",
          toolName: "run_terminal_cmd",
          args: { command: "new-cmd" },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "c2",
          toolName: "run_terminal_cmd",
          output: { stdout: "ok", exitCode: 0 },
        },
      ]),
    ];

    const result = pruneModelMessages(messages, 5, NO_MIN);
    expect(result.prunedCount).toBe(1);
    expect(result.tokensSaved).toBeGreaterThan(0);

    // Old tool result should be placeholder
    const oldToolMsg = result.messages[2] as any;
    expect(oldToolMsg.content[0].output).toEqual({
      type: "text",
      value: "[Terminal: ran 'old-cmd', exit code 0]",
    });

    // New tool result should be intact
    const newToolMsg = result.messages[4] as any;
    expect(newToolMsg.content[0].output).toEqual({ stdout: "ok", exitCode: 0 });
  });

  it("uses tool-call args for rich placeholders", () => {
    const messages = [
      makeAssistantModelMsg([
        {
          toolCallId: "c1",
          toolName: "file",
          args: { action: "read", path: "/src/index.ts" },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "c1",
          toolName: "file",
          output: {
            content: Array.from({ length: 50 }, (_, i) => `line ${i}`).join(
              "\n",
            ),
          },
        },
      ]),
      makeAssistantModelMsg([
        {
          toolCallId: "c2",
          toolName: "run_terminal_cmd",
          args: { command: "echo" },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "c2",
          toolName: "run_terminal_cmd",
          output: { stdout: "ok", exitCode: 0 },
        },
      ]),
    ];

    const result = pruneModelMessages(messages, 5, NO_MIN);
    const filePart = (result.messages[1] as any).content[0];
    expect(filePart.output.value).toMatch(
      /\[File: read \/src\/index\.ts \(50 lines\)\]/,
    );
    expect(filePart.output.type).toBe("text");
  });

  it("keeps pruned AI SDK model tool outputs provider-serializable", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "c1",
            toolName: "run_terminal_cmd",
            input: { command: "old-cmd" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "c1",
            toolName: "run_terminal_cmd",
            output: {
              type: "json",
              value: { stdout: "x".repeat(5000), exitCode: 0 },
            },
          },
        ],
      },
      makeAssistantModelMsg([
        {
          toolCallId: "c2",
          toolName: "run_terminal_cmd",
          args: { command: "new-cmd" },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "c2",
          toolName: "run_terminal_cmd",
          output: { type: "text", value: "newer output ".repeat(100) },
        },
      ]),
    ];

    const result = pruneModelMessages(messages, 5, NO_MIN);
    const prunedOutput = (result.messages[1] as any).content[0].output;

    expect(prunedOutput).toEqual({
      type: "text",
      value: "[Terminal: ran 'old-cmd', exit code 0]",
    });
  });

  it("does not prune protected tools", () => {
    const messages = [
      makeAssistantModelMsg([
        { toolCallId: "c1", toolName: "todo_write", args: {} },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "c1",
          toolName: "todo_write",
          output: { todos: Array(100).fill({ content: "task" }) },
        },
      ]),
      makeAssistantModelMsg([
        {
          toolCallId: "c2",
          toolName: "run_terminal_cmd",
          args: { command: "echo" },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "c2",
          toolName: "run_terminal_cmd",
          output: { stdout: "ok", exitCode: 0 },
        },
      ]),
    ];

    const result = pruneModelMessages(messages, 5, NO_MIN);
    const todoPart = (result.messages[1] as any).content[0];
    expect(todoPart.output).toEqual(
      expect.objectContaining({ todos: expect.any(Array) }),
    );
  });

  it("skips already-pruned string outputs", () => {
    const messages = [
      makeAssistantModelMsg([
        {
          toolCallId: "c1",
          toolName: "run_terminal_cmd",
          args: { command: "old" },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "c1",
          toolName: "run_terminal_cmd",
          output: "[Terminal: ran 'old', exit code 0]",
        },
      ]),
      makeAssistantModelMsg([
        {
          toolCallId: "c2",
          toolName: "run_terminal_cmd",
          args: { command: "echo" },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "c2",
          toolName: "run_terminal_cmd",
          output: { stdout: "ok", exitCode: 0 },
        },
      ]),
    ];

    const result = pruneModelMessages(messages, 5, NO_MIN);
    expect(result.prunedCount).toBe(0);
  });

  it("does not mutate original messages", () => {
    const originalOutput = { stdout: "x".repeat(5000), exitCode: 0 };
    const messages = [
      makeAssistantModelMsg([
        {
          toolCallId: "c1",
          toolName: "run_terminal_cmd",
          args: { command: "old" },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "c1",
          toolName: "run_terminal_cmd",
          output: originalOutput,
        },
      ]),
      makeAssistantModelMsg([
        {
          toolCallId: "c2",
          toolName: "run_terminal_cmd",
          args: { command: "new" },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "c2",
          toolName: "run_terminal_cmd",
          output: { stdout: "ok", exitCode: 0 },
        },
      ]),
    ];

    pruneModelMessages(messages, 5, NO_MIN);
    const origPart = (messages[1] as any).content[0];
    expect(origPart.output).toBe(originalOutput);
  });

  it("skips non-tool messages", () => {
    const messages = [
      { role: "user", content: "a ".repeat(5000) },
      {
        role: "assistant",
        content: [{ type: "text", text: "b ".repeat(5000) }],
      },
    ];

    const result = pruneModelMessages(messages, 5, NO_MIN);
    expect(result.prunedCount).toBe(0);
    expect(result.skipReason).toBe("no-tool-outputs");
  });

  it("respects minimum savings threshold", () => {
    const messages = [
      makeAssistantModelMsg([
        {
          toolCallId: "c1",
          toolName: "run_terminal_cmd",
          args: { command: "old" },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "c1",
          toolName: "run_terminal_cmd",
          output: { stdout: "x".repeat(1000), exitCode: 0 },
        },
      ]),
      makeAssistantModelMsg([
        {
          toolCallId: "c2",
          toolName: "run_terminal_cmd",
          args: { command: "new" },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "c2",
          toolName: "run_terminal_cmd",
          output: { stdout: "ok", exitCode: 0 },
        },
      ]),
    ];

    const result = pruneModelMessages(messages, 5, 20_000);
    expect(result.prunedCount).toBe(0);
    expect(result.skipReason).toBe("below-minimum-savings");
  });

  it("returns diagnostic fields on pruning", () => {
    const messages = [
      makeAssistantModelMsg([
        {
          toolCallId: "c1",
          toolName: "run_terminal_cmd",
          args: { command: "old" },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "c1",
          toolName: "run_terminal_cmd",
          output: { stdout: "x".repeat(5000), exitCode: 0 },
        },
      ]),
      makeAssistantModelMsg([
        {
          toolCallId: "c2",
          toolName: "run_terminal_cmd",
          args: { command: "new" },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "c2",
          toolName: "run_terminal_cmd",
          output: { stdout: "ok", exitCode: 0 },
        },
      ]),
    ];

    const result = pruneModelMessages(messages, 5, NO_MIN);
    expect(result.skipReason).toBeNull();
    expect(result.prunedCount).toBe(1);
    expect(result.toolOutputCount).toBe(2);
    expect(result.totalToolOutputTokens).toBeGreaterThan(0);
    expect(result.tokensSaved).toBeGreaterThan(0);
  });
});

describe("filterEmptyAssistantMessages", () => {
  it("removes assistant messages with empty content array", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "assistant", content: [] },
      { role: "user", content: [{ type: "text", text: "world" }] },
    ];
    const result = filterEmptyAssistantMessages(messages);
    expect(result).toHaveLength(2);
    expect(result.every((m) => m.role !== "assistant")).toBe(true);
  });

  it("removes assistant messages with only whitespace text parts", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "hello" }] },
      { role: "assistant", content: [{ type: "text", text: "   " }] },
    ];
    const result = filterEmptyAssistantMessages(messages);
    expect(result).toHaveLength(1);
  });

  it("keeps assistant messages with tool-call content", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "tc1", toolName: "read", args: {} },
        ],
      },
    ];
    const result = filterEmptyAssistantMessages(messages);
    expect(result).toHaveLength(1);
  });

  it("keeps assistant messages with non-empty text", () => {
    const messages = [
      { role: "assistant", content: [{ type: "text", text: "Hello!" }] },
    ];
    const result = filterEmptyAssistantMessages(messages);
    expect(result).toHaveLength(1);
  });

  it("keeps non-assistant messages unchanged", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "tc1" }] },
    ];
    const result = filterEmptyAssistantMessages(messages);
    expect(result).toHaveLength(2);
  });

  it("handles string content gracefully", () => {
    const messages = [{ role: "assistant", content: "some text" }];
    const result = filterEmptyAssistantMessages(messages);
    expect(result).toHaveLength(1);
  });

  it("preserves message ordering after filtering", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "a" }] },
      { role: "assistant", content: [] },
      { role: "assistant", content: [{ type: "text", text: "b" }] },
      { role: "user", content: [{ type: "text", text: "c" }] },
    ];
    const result = filterEmptyAssistantMessages(messages);
    expect(result).toEqual([
      { role: "user", content: [{ type: "text", text: "a" }] },
      { role: "assistant", content: [{ type: "text", text: "b" }] },
      { role: "user", content: [{ type: "text", text: "c" }] },
    ]);
  });

  it("keeps assistant with empty text alongside tool-call", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "" },
          { type: "tool-call", toolCallId: "tc1", toolName: "read", args: {} },
        ],
      },
    ];
    const result = filterEmptyAssistantMessages(messages);
    expect(result).toHaveLength(1);
  });

  it("removes assistant with empty string text (not just whitespace)", () => {
    const messages = [
      { role: "assistant", content: [{ type: "text", text: "" }] },
    ];
    const result = filterEmptyAssistantMessages(messages);
    expect(result).toHaveLength(0);
  });

  it("removes assistant with only reasoning parts", () => {
    const messages = [
      {
        role: "assistant",
        content: [{ type: "reasoning", text: "thinking about this..." }],
      },
    ];
    const result = filterEmptyAssistantMessages(messages);
    expect(result).toHaveLength(0);
  });

  it("removes assistant with only redacted-reasoning parts", () => {
    const messages = [
      {
        role: "assistant",
        content: [{ type: "redacted-reasoning", data: "abc" }],
      },
    ];
    const result = filterEmptyAssistantMessages(messages);
    expect(result).toHaveLength(0);
  });

  it("keeps assistant with reasoning and text", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "thinking..." },
          { type: "text", text: "Here is my answer" },
        ],
      },
    ];
    const result = filterEmptyAssistantMessages(messages);
    expect(result).toHaveLength(1);
  });

  it("keeps assistant with reasoning and tool-call", () => {
    const messages = [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "I should call this tool" },
          { type: "tool-call", toolCallId: "tc1", toolName: "read", args: {} },
        ],
      },
    ];
    const result = filterEmptyAssistantMessages(messages);
    expect(result).toHaveLength(1);
  });

  it("does not break assistant→tool pairing when assistant has tool calls", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "tc1", toolName: "read", args: {} },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc1",
            toolName: "read",
            output: "file contents",
          },
        ],
      },
      { role: "assistant", content: [] },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ];
    const result = filterEmptyAssistantMessages(messages);
    expect(result).toHaveLength(4);
    expect(result[1]).toEqual(messages[1]); // assistant with tool-call kept
    expect(result[2]).toEqual(messages[2]); // tool result kept
    expect(result[3]).toEqual(messages[4]); // final assistant kept
  });
});

describe("repairAnthropicModelMessages", () => {
  it("preserves useful trailing assistant text by appending a user continuation", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "build this" }] },
      { role: "assistant", content: [{ type: "text", text: "half answer" }] },
    ];

    expect(repairAnthropicModelMessages(messages)).toEqual([
      ...messages,
      {
        role: "user",
        content:
          "Continue from the previous assistant message. Do not repeat completed work.",
      },
    ]);
  });

  it("trims a trailing assistant with no useful provider-visible content", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "build this" }] },
      {
        role: "assistant",
        content: [{ type: "reasoning", text: "thinking..." }],
      },
    ];

    expect(repairAnthropicModelMessages(messages)).toEqual([messages[0]]);
  });

  it("trims a trailing assistant with a dangling tool call", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "read the file" }] },
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "tc1", toolName: "read", args: {} },
        ],
      },
    ];

    expect(repairAnthropicModelMessages(messages)).toEqual([messages[0]]);
  });

  it("leaves conversations ending in user or tool messages unchanged", () => {
    const userEnding = [
      { role: "assistant", content: [{ type: "text", text: "done" }] },
      { role: "user", content: [{ type: "text", text: "continue" }] },
    ];
    const toolEnding = [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "tc1", toolName: "read", args: {} },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "tc1",
            toolName: "read",
            output: "contents",
          },
        ],
      },
    ];

    expect(repairAnthropicModelMessages(userEnding)).toBe(userEnding);
    expect(repairAnthropicModelMessages(toolEnding)).toBe(toolEnding);
  });
});

it("stores compact report read/update receipts even below the size threshold", () => {
  const report = {
    finding_id: "finding-1",
    title: "Synthetic report",
    target: "lab.test",
    severity: "high",
    cvss_score: 7.1,
    updated_at: 10,
    evidence: "private capture",
    poc_script_code: "private payload",
    technical_analysis: "private source",
  };
  const message = makeAssistantMessage([
    makeToolPart(
      "get_report",
      { success: true, report },
      { finding_id: "finding-1" },
    ),
    makeToolPart(
      "update_vulnerability_report",
      { success: true, finding_id: "finding-1", title: report.title },
      {
        finding_id: "finding-1",
        expected_updated_at: 10,
        reason: "private reason",
        changes: { evidence: "private new capture" },
      },
    ),
  ]);
  const result = compactMessageForStorage(message, {
    softLimitBytes: 1_000_000,
  });
  expect(result.compacted).toBe(true);
  expect(JSON.stringify(result.message)).not.toMatch(
    /private|technical_analysis|poc_script_code|changes|reason/,
  );
  expect(result.message.parts[0]).toMatchObject({
    output: {
      success: true,
      report: { finding_id: "finding-1", updated_at: 10 },
    },
  });
  expect(result.message.parts[1]).toMatchObject({
    input: { finding_id: "finding-1", expected_updated_at: 10 },
    output: { success: true, finding_id: "finding-1" },
  });
  expect(message.parts[0]).toMatchObject({
    output: { report: { evidence: "private capture" } },
  });
  expect(
    compactMessageForStorage(result.message, { softLimitBytes: 1_000_000 })
      .compacted,
  ).toBe(false);
});

describe("file mutation outcomes survive compaction", () => {
  const failure =
    "Atomic edit failed - find string was not found. No edits were applied. " +
    "Mismatch detail. ".repeat(200);
  it.each([{ error: failure }, { result: { error: failure } }])(
    "preserves a failed UI edit without claiming success",
    (output) => {
      const original = makeAssistantMessage([
        makeToolPart("file_edit", output, { path: "/fixture.ts" }),
      ]);
      const snapshot = JSON.stringify(original);
      const result = pruneToolOutputs([original], 0, 0);
      expect((result.messages[0].parts[0] as any).output).toContain(
        "outcome failed",
      );
      expect((result.messages[0].parts[0] as any).output).toContain(
        "no changes applied",
      );
      expect(JSON.stringify(original)).toBe(snapshot);
    },
  );
  it.each([
    { type: "text", value: `Error: ${failure}` },
    { type: "error-text", value: "Operation rejected. ".repeat(200) },
    {
      type: "error-json",
      value: { message: "Operation rejected. ".repeat(200) },
    },
    { type: "json", value: { result: { error: failure } } },
  ])("retains model tool error semantics through pruning", (output) => {
    const messages = [
      {
        role: "assistant",
        content: [
          {
            type: "tool-call",
            toolCallId: "edit",
            toolName: "file_edit",
            input: { path: "/fixture.ts" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "edit",
            toolName: "file_edit",
            output,
          },
        ],
      },
    ];
    const result = pruneModelMessages(messages, 0, 0);
    expect((result.messages[1].content as any[])[0].output.value).toContain(
      "outcome failed",
    );
    const again = pruneModelMessages(result.messages, 0, 0);
    expect(again.messages).toEqual(result.messages);
  });
  it("preserves the failure in byte-limited saved chat compaction", () => {
    const message = makeAssistantMessage([
      makeToolPart("file_edit", { error: failure }, { path: "/fixture.ts" }),
    ]);
    const result = compactMessageForStorage(message, {
      softLimitBytes: 1024,
      toolOutputTokenBudget: 0,
    });
    expect((result.message.parts[0] as any).output).toContain("outcome failed");
    expect((result.message.parts[0] as any).output).toContain(
      "no changes applied",
    );
  });
  it("does not treat source contents mentioning Error as an edit failure", () => {
    const output = {
      content:
        'Multi-edit completed: 1 edits applied, 1 total replacements made\nLatest content with line numbers:\n1|throw new Error("example")',
    };
    const result = pruneToolOutputs(
      [
        makeAssistantMessage([
          makeToolPart("file_edit", output, { path: "/fixture.ts" }),
        ]),
      ],
      0,
      0,
    );
    expect((result.messages[0].parts[0] as any).output).toContain(
      "outcome success",
    );
  });
  it("retains unknown rather than inventing success for an unrecognized response", () => {
    const result = pruneToolOutputs(
      [
        makeAssistantMessage([
          makeToolPart(
            "file_edit",
            { arbitrary: "Unrecognized payload ".repeat(200) },
            { path: "/fixture.ts" },
          ),
        ]),
      ],
      0,
      0,
    );
    expect((result.messages[0].parts[0] as any).output).toContain(
      "outcome unknown",
    );
  });
});

describe("get_terminal_files delivery records", () => {
  // Mirrors the object returned by createGetTerminalFiles.
  const makeDeliveryOutput = (delivered: number, failedReason?: string) => {
    const paths = Array.from(
      { length: delivered },
      (_, index) => `/home/user/report-${index}.txt`,
    );
    return {
      result: failedReason
        ? `Partially provided ${delivered} of ${delivered + 1} file(s) to the user. 1 file(s) could not be retrieved: /home/user/missing.zip: ${failedReason}.`
        : `Successfully provided ${delivered} file(s) to the user`,
      files: paths.map((path) => ({ path })),
      deliveryReceipts: paths.map((path, index) => ({
        fileId: `file-${index}`,
        sourcePath: path,
        name: path.split("/").pop(),
        sizeBytes: 100,
        sourceEnvironment: "cloud",
        storageStatus: "stored",
        validation: "not_performed_by_delivery_tool",
      })),
      failedFiles: failedReason
        ? [{ path: "/home/user/missing.zip", reason: failedReason }]
        : [],
    };
  };
  const newerTerminalPart = () =>
    makeToolPart(
      "run_terminal_cmd",
      { result: { output: "scan output\n".repeat(2000), exitCode: 0 } },
      { command: "nmap target" },
    );

  it("keeps old delivery receipts in the chat history the runner prunes", () => {
    const delivery = makeDeliveryOutput(2);
    const messages = [
      makeAssistantMessage([makeToolPart("get_terminal_files", delivery)]),
      makeAssistantMessage([newerTerminalPart()], "msg-new"),
    ];

    const result = pruneToolOutputs(messages, 1, NO_MIN);

    expect((result.messages[0].parts[0] as any).output).toEqual(delivery);
  });

  it("keeps old delivery receipts in the live model loop", () => {
    const delivery = makeDeliveryOutput(2, "upload failed");
    const messages = [
      makeAssistantModelMsg([
        {
          toolCallId: "deliver",
          toolName: "get_terminal_files",
          args: { files: ["/home/user/report-0.txt"] },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "deliver",
          toolName: "get_terminal_files",
          output: { type: "json", value: delivery },
        },
      ]),
      makeAssistantModelMsg([
        {
          toolCallId: "scan",
          toolName: "run_terminal_cmd",
          args: { command: "nmap target" },
        },
      ]),
      makeToolModelMsg([
        {
          toolCallId: "scan",
          toolName: "run_terminal_cmd",
          output: { type: "text", value: "scan output\n".repeat(2000) },
        },
      ]),
    ];

    const result = pruneModelMessages(messages, 1, NO_MIN);

    expect((result.messages[1].content as any)[0].output).toEqual({
      type: "json",
      value: delivery,
    });
  });

  it("keeps every requested path a string when storage compacts a failed delivery", () => {
    const requested = Array.from(
      { length: 25 },
      (_, index) => `/home/user/missing-${index}.zip`,
    );
    const message = makeAssistantMessage([
      makeToolPart(
        "get_terminal_files",
        {
          result: "x".repeat(40_000),
          files: [],
          deliveryReceipts: [],
          failedFiles: requested.map((path) => ({ path, reason: "not found" })),
        },
        { files: requested },
      ),
    ]);
    const before = estimateSerializedSizeBytes(message.parts);

    const result = compactMessageForStorage(message, {
      softLimitBytes: before - 10_000,
      toolOutputTokenBudget: 0,
    });

    // The file card falls back to these paths when nothing was delivered.
    expect((result.message.parts[0] as any).input.files).toEqual(requested);
  });

  it("keeps every receipt, path, and failure when the storage byte cap compacts a delivery", () => {
    const delivered = 25;
    const delivery = makeDeliveryOutput(delivered, "x".repeat(20_000));
    const lastPath = `/home/user/report-${delivered - 1}.txt`;
    const message = makeAssistantMessage([
      makeToolPart("get_terminal_files", delivery, {
        files: [...delivery.files.map(({ path }) => path), "missing.zip"],
      }),
      { type: "text", text: `Download [the report](sandbox:${lastPath}).` },
    ]);
    const before = estimateSerializedSizeBytes(message.parts);

    const result = compactMessageForStorage(message, {
      softLimitBytes: before - 10_000,
      toolOutputTokenBudget: 0,
    });
    const output = (result.message.parts[0] as any).output;

    expect(result.afterSizeBytes).toBeLessThanOrEqual(before - 10_000);
    // The file card counts these entries; each must still be a real path.
    expect(output.files).toEqual(delivery.files);
    expect(output.failedFiles).toHaveLength(1);
    expect(output.failedFiles[0].path).toBe("/home/user/missing.zip");
    expect(output.deliveryReceipts).toEqual(delivery.deliveryReceipts);
    // The compacted record still tells the model exactly what was delivered.
    expect(output.result).toContain(`delivered ${delivered} of 26 file(s)`);
    expect(output.result).toContain(lastPath);
    expect(output.result).toContain("failed 1: /home/user/missing.zip");
    // Inline sandbox links resolve against these receipts after reload.
    const attachments = resolveSandboxAttachments(result.message.parts, [
      { fileId: `file-${delivered - 1}`, name: "report.txt" } as any,
    ]);
    expect(attachments.get(lastPath)?.fileId).toBe(`file-${delivered - 1}`);
  });

  it.each([
    ["one oversized text part", []],
    [
      "two oversized text parts",
      [{ type: "text", text: "Earlier report\n".repeat(90_000) }],
    ],
  ] as const)("preserves the receipt when fitting %s", (_case, earlierText) => {
    const delivery = makeDeliveryOutput(1);
    const path = "/home/user/report-0.txt";
    const link = `Download [the report](sandbox:${path}).`;
    // One Agent turn: deliver the file, then answer with a near-1 MiB report.
    const message = makeAssistantMessage([
      { type: "step-start" },
      makeToolPart("get_terminal_files", delivery, { files: [path] }),
      { type: "step-start" },
      ...earlierText,
      { type: "text", text: `${"Finding détail ✓\n".repeat(55_000)}${link}` },
    ]);
    const limit = 850 * 1024;
    expect(estimateSerializedSizeBytes(message.parts)).toBeGreaterThan(
      1_000_000,
    );

    const result = compactMessageForStorage(message);
    const parts = result.message.parts as any[];

    expect(result.afterSizeBytes).toBeLessThanOrEqual(limit);
    expect(estimateSerializedSizeBytes(parts)).toBe(result.afterSizeBytes);
    // The receipt and the step boundary before the answer survive in order;
    // only the answer text is shortened.
    expect(parts.map((part) => part.type)).toEqual([
      "tool-get_terminal_files",
      "step-start",
      ...earlierText.map((part) => part.type),
      "text",
    ]);
    expect(parts[0].output.deliveryReceipts).toEqual(delivery.deliveryReceipts);
    expect(parts.at(-1).text).toContain("[truncated for storage]");
    expect(parts.at(-1).text.endsWith(link)).toBe(true);
    // The link in the stored answer still resolves after reload.
    const attachments = resolveSandboxAttachments(parts, [
      { fileId: "file-0", name: "report-0.txt" } as any,
    ]);
    expect(attachments.get(path)?.fileId).toBe("file-0");
  });
});

describe("pruneModelMessages multi-step caching", () => {
  it("avoids O(S^2) re-serialization and re-tokenization of historical tool parts across steps", () => {
    const actualTokenUtils =
      require("@/lib/token-utils") as typeof import("@/lib/token-utils");
    const countTokensCalls: string[] = [];
    let isolatedPruneModelMessages!: typeof pruneModelMessages;
    let isolatedCreateCheckpoint!: typeof createModelPruneCheckpointState;

    jest.isolateModules(() => {
      jest.doMock("@/lib/token-utils", () => ({
        ...actualTokenUtils,
        safeCountTokens: (text: string) => {
          countTokensCalls.push(text);
          return actualTokenUtils.safeCountTokens(text);
        },
      }));
      const mod =
        require("../prune-tool-outputs") as typeof import("../prune-tool-outputs");
      isolatedPruneModelMessages = mod.pruneModelMessages;
      isolatedCreateCheckpoint = mod.createModelPruneCheckpointState;
    });

    const checkpoint = isolatedCreateCheckpoint();
    const rolling: Array<Record<string, unknown>> = [
      { role: "user", content: "Audit target" },
    ];

    const stringifySpy = jest.spyOn(JSON, "stringify");
    try {
      let lastResult: ReturnType<typeof pruneModelMessages> | undefined;
      for (let step = 0; step < 25; step++) {
        const callId = `call-${step}`;
        rolling.push({
          role: "assistant",
          content: [
            {
              type: "tool-call",
              toolCallId: callId,
              toolName: "run_terminal_cmd",
              input: { command: `scan-${step}` },
            },
          ],
        });
        rolling.push({
          role: "tool",
          content: [
            {
              type: "tool-result",
              toolCallId: callId,
              toolName: "run_terminal_cmd",
              output: {
                type: "json",
                value: {
                  exitCode: 0,
                  output: `step-${step}-` + "x".repeat(4_000),
                },
              },
            },
          ],
        });

        lastResult = isolatedPruneModelMessages(
          rolling,
          2_000,
          1_000,
          checkpoint,
        );
      }

      const placeholderTokenCalls = countTokensCalls.filter((text) =>
        text.startsWith("[Terminal: ran '"),
      ).length;

      // 25 tool results total. Without caching, 25 steps perform 25*26/2 = 325
      // JSON.stringify calls on tool outputs and hundreds of repeated
      // placeholder tokenizations across subsequent steps.
      // With part-level caching, each distinct output is stringified/tokenized
      // once and each pruned placeholder is tokenized at most once.
      expect(stringifySpy.mock.calls.length).toBeLessThanOrEqual(35);
      expect(placeholderTokenCalls).toBeGreaterThan(0);
      expect(placeholderTokenCalls).toBeLessThanOrEqual(25);
      expect(countTokensCalls.length).toBeLessThanOrEqual(60);
      expect(lastResult?.prunedCount).toBeGreaterThan(0);
      expect(lastResult?.tokensSaved).toBeGreaterThan(0);
      expect(lastResult?.skipReason).toBeNull();
    } finally {
      stringifySpy.mockRestore();
      jest.dontMock("@/lib/token-utils");
    }
  });

  it("recomputes cached output metrics if a tool-result output reference changes", () => {
    const toolCallPart: Record<string, unknown> = {
      type: "tool-call",
      toolCallId: "call-mut",
      toolName: "run_terminal_cmd",
      input: { command: "id" },
    };
    const toolResultPart: Record<string, unknown> = {
      type: "tool-result",
      toolCallId: "call-mut",
      toolName: "run_terminal_cmd",
      output: {
        type: "json",
        value: { exitCode: 0, output: "alpha ".repeat(2_000) },
      },
    };
    const msgs: Array<Record<string, unknown>> = [
      { role: "assistant", content: [toolCallPart] },
      { role: "tool", content: [toolResultPart] },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-keep",
            toolName: "run_terminal_cmd",
            output: { type: "text", value: "recent ".repeat(600) },
          },
        ],
      },
    ];

    const first = pruneModelMessages(msgs, 100, 1);
    toolResultPart.output = {
      type: "json",
      value: { exitCode: 1, output: "beta ".repeat(500) },
    };
    const second = pruneModelMessages(msgs, 100, 1);

    expect(second.totalToolOutputTokens).toBeLessThan(
      first.totalToolOutputTokens,
    );
    const updatedOutput = (second.messages[1].content as any[])[0].output.value;
    expect(updatedOutput).toContain("exit code 1");
  });

  it("recomputes cached input compaction if a tool-call input reference changes", () => {
    const toolCallPart: Record<string, unknown> = {
      type: "tool-call",
      toolCallId: "call-report",
      toolName: "create_vulnerability_report",
      input: {
        title: "SQLi",
        description: "detail ".repeat(1_200),
        proof_of_concept: "proof ".repeat(1_200),
      },
    };
    const toolResultPart: Record<string, unknown> = {
      type: "tool-result",
      toolCallId: "call-report",
      toolName: "create_vulnerability_report",
      output: { type: "json", value: { ok: true } },
    };
    const msgs: Array<Record<string, unknown>> = [
      { role: "assistant", content: [toolCallPart] },
      { role: "tool", content: [toolResultPart] },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call-keep",
            toolName: "run_terminal_cmd",
            output: { type: "text", value: "recent ".repeat(600) },
          },
        ],
      },
    ];

    const first = pruneModelMessages(msgs, 100, 1);
    const firstInput = (first.messages[0].content as any[])[0].input;
    expect(firstInput.title).toBe("SQLi");
    expect(firstInput.description).toBe(
      "[Pruned 8400 chars from create_vulnerability_report input]",
    );
    expect(firstInput.proof_of_concept).toBe(
      "[Pruned 7200 chars from create_vulnerability_report input]",
    );

    toolCallPart.input = {
      title: "IDOR",
      description: "updated ".repeat(3_000),
      proof_of_concept: "evidence ".repeat(3_000),
    };
    const second = pruneModelMessages(msgs, 100, 1);
    const secondInput = (second.messages[0].content as any[])[0].input;

    expect(secondInput.title).toBe("IDOR");
    expect(secondInput.description).toBe(
      "[Pruned 24000 chars from create_vulnerability_report input]",
    );
    expect(secondInput.proof_of_concept).toBe(
      "[Pruned 27000 chars from create_vulnerability_report input]",
    );
    expect(second.tokensSaved).toBeGreaterThan(first.tokensSaved);
  });
});
