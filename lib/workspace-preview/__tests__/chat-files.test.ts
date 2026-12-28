import {
  collectChatFiles,
  hasChatFiles,
  mergeSavedFileMessages,
} from "../chat-files";

const result = (
  id: string,
  environment: string,
  content: string,
  input = {},
) => ({
  id,
  role: "assistant",
  parts: [
    {
      type: "tool-file",
      state: "output-available",
      toolCallId: `call-${id}`,
      input: { action: "read", path: "/reports/report.md", ...input },
      output: {
        originalContent: content,
        fileSnapshot: {
          environment,
          identity: `${environment}-machine`,
          capturedAt: 100,
        },
      },
    },
  ],
});
it("keeps identical paths from different environments and tool calls as independent versions after reload", () => {
  const history = [
    result("a", "cloud", "CLOUD"),
    result("b", "desktop", "LOCAL"),
  ];
  const files = collectChatFiles(JSON.parse(JSON.stringify(history)));
  expect(files.map((f) => [f.text, f.source, f.sourceId])).toEqual([
    ["CLOUD", "Cloud", "cloud-machine"],
    ["LOCAL", "Desktop", "desktop-machine"],
  ]);
  expect(new Set(files.map((f) => f.id)).size).toBe(2);
});
it("preserves excerpts, empty files, and truncation instead of presenting them as complete downloads", () => {
  const files = collectChatFiles([
    result("range", "cloud", "line", { range: [20, 80] }),
    result("empty", "cloud", ""),
    result(
      "truncated",
      "cloud",
      "head\n[Content truncated due to size limit. Use line ranges to read in chunks]",
    ),
  ]);
  expect(files.map((f) => f.partial)).toEqual([true, false, true]);
  expect(files[0].detail).toBe("Captured lines 20–80");
  expect(files[1].text).toBe("");
});
it("does not fabricate files from failed, pending or missing-content operations", () => {
  const message = result("a", "cloud", "ignored");
  const part = message.parts[0];
  expect(
    collectChatFiles([
      {
        ...message,
        parts: [
          { ...part, state: "input-available" },
          { ...part, output: { error: "failed" } } as any,
          { ...part, output: { content: "too large" } } as any,
        ],
      },
    ]),
  ).toEqual([]);
});
it("retains edit diffs and marks append-only legacy output as partial", () => {
  const message = result("a", "cloud", "ignored");
  const part = message.parts[0];
  const files = collectChatFiles([
    {
      ...message,
      parts: [
        {
          ...part,
          input: { action: "edit", path: "report.md" },
          output: { originalContent: "before", modifiedContent: "after" },
        } as any,
        {
          ...part,
          toolCallId: "append",
          input: { action: "append", path: "report.md", text: "tail" },
          output: { content: "appended" },
        } as any,
      ],
    },
  ]);
  expect(files[0]).toMatchObject({
    text: "after",
    originalText: "before",
    source: "Source not recorded",
  });
  expect(files[1]).toMatchObject({ text: "tail", partial: true });
});
it("indexes stored file IDs without depending on expiring download URLs", () => {
  const files = collectChatFiles([
    {
      id: "message",
      role: "assistant",
      fileDetails: [{ fileId: "saved-id", name: "report.csv" }],
    },
  ]);
  expect(files[0]).toMatchObject({
    saved: { fileId: "saved-id" },
    source: "Saved files",
  });
});

it("indexes dedicated file_write and file_edit results as distinct versions per environment", () => {
  const snapshot = (environment: string) => ({
    environment,
    identity: `${environment}-machine`,
    capturedAt: 100,
  });
  const files = collectChatFiles([
    {
      id: "m",
      role: "assistant",
      parts: [
        {
          type: "tool-file_write",
          state: "output-available",
          toolCallId: "write",
          input: { action: "write", path: "/r/report.md", text: "v1" },
          output: { fileSnapshot: snapshot("cloud") },
        },
        {
          type: "tool-file_write",
          state: "output-available",
          toolCallId: "append",
          input: { action: "append", path: "/r/report.md", text: "+tail" },
          output: { content: "Appended", fileSnapshot: snapshot("cloud") },
        },
        {
          type: "tool-file_edit",
          state: "output-available",
          toolCallId: "edit",
          input: {
            path: "/r/report.md",
            edits: [{ find: "v1", replace: "v2" }],
          },
          output: {
            originalContent: "v1",
            modifiedContent: "v2",
            fileSnapshot: snapshot("desktop"),
          },
        },
        {
          type: "tool-file_edit",
          state: "input-available",
          toolCallId: "pending",
          input: { path: "/r/report.md", edits: [] },
        },
        {
          type: "tool-file_write",
          state: "output-available",
          toolCallId: "failed",
          input: { action: "write", path: "/r/report.md", text: "never" },
          output: { error: "Permission denied" },
        },
        {
          type: "tool-file_edit",
          state: "output-error",
          toolCallId: "errored",
          input: { path: "/r/report.md", edits: [] },
          output: { originalContent: "x", modifiedContent: "y" },
        },
      ],
    },
  ]);
  expect(
    files.map((f) => [f.toolCallId, f.action, f.text, f.source, f.partial]),
  ).toEqual([
    ["write", "write", "v1", "Cloud", false],
    ["append", "append", "+tail", "Cloud", true],
    ["edit", "edit", "v2", "Desktop", false],
  ]);
  expect(files[2].originalText).toBe("v1");
  expect(new Set(files.map((f) => f.id)).size).toBe(3);
});

it("merges older stored files with loaded messages without dropping parts or duplicating files", () => {
  const loaded = [
    result("latest", "cloud", "LATEST"),
    {
      id: "delivery",
      role: "assistant",
      fileDetails: [{ fileId: "zip", name: "loot.zip" }],
    },
  ];
  // Pages arrive newest first; the same message can repeat across pages.
  const merged = mergeSavedFileMessages(loaded, [
    {
      id: "delivery",
      role: "assistant",
      fileDetails: [
        { fileId: "zip", name: "loot.zip" },
        { fileId: "pdf", name: "report.pdf", mediaType: "application/pdf" },
      ],
    },
    { id: "older", role: "assistant", fileDetails: [] },
    {
      id: "oldest",
      role: "assistant",
      fileDetails: [{ fileId: "csv", name: "hosts.csv" }],
    },
    {
      id: "oldest",
      role: "assistant",
      fileDetails: [{ fileId: "csv", name: "hosts.csv" }],
    },
  ]);
  expect(merged.map((m) => m.id)).toEqual([
    "oldest",
    "older",
    "latest",
    "delivery",
  ]);
  expect(merged[2]).toBe(loaded[0]);
  const files = collectChatFiles(merged);
  expect(files.map((f) => f.name)).toEqual([
    "hosts.csv",
    "report.md",
    "loot.zip",
    "report.pdf",
  ]);
  expect(files.find((f) => f.name === "report.pdf")?.saved).toMatchObject({
    fileId: "pdf",
    mediaType: "application/pdf",
  });
  expect(mergeSavedFileMessages(loaded, [])).toBe(loaded);
});

it("does not mistake literal truncation markers in fully written source for an excerpt", () => {
  const message = result("write", "cloud", "");
  message.parts[0].input = {
    action: "write",
    path: "/reports/report.md",
    text: "const items = [...[1, 2]]; // [truncated]",
  } as any;
  expect(collectChatFiles([message])[0]).toMatchObject({
    partial: false,
    text: "const items = [...[1, 2]]; // [truncated]",
  });
});

it("caches settled historical messages across streaming updates while reflecting live trailing mutations", () => {
  const settledMessages = Array.from({ length: 10 }, (_, i) => ({
    id: `settled-${i}`,
    role: "assistant",
    parts: [
      {
        type: "tool-file",
        state: "output-available",
        toolCallId: `call-read-${i}`,
        input: { action: "read", path: `/reports/f-${i}.txt` },
        output: {
          content:
            "Text file: /reports/f.txt\nLatest content with line numbers:\n" +
            Array.from(
              { length: 20 },
              (_, line) => `${line + 1}|line-${line}`,
            ).join("\n"),
        },
      },
    ],
  }));
  const livePart: Record<string, unknown> = {
    type: "tool-file",
    state: "input-available",
    toolCallId: "call-live",
    input: { action: "write", path: "/reports/live.txt", text: "draft" },
  };
  const liveMessage = {
    id: "live-msg",
    role: "assistant",
    parts: [livePart],
  };

  const first = collectChatFiles([...settledMessages, liveMessage]);
  expect(first).toHaveLength(10);

  const splitSpy = jest.spyOn(String.prototype, "split");
  try {
    // Mutate trailing message in place (mirroring @ai-sdk/react streaming updates).
    livePart.state = "output-available";
    livePart.output = {};
    const second = collectChatFiles([...settledMessages, liveMessage]);

    expect(second).toHaveLength(11);
    expect(second[0]).toBe(first[0]);
    expect(second[10]).toMatchObject({
      path: "/reports/live.txt",
      text: "draft",
    });
    // None of the 10 settled read outputs should be re-parsed with line splitting.
    expect(splitSpy.mock.calls.filter(([sep]) => sep === "\n")).toHaveLength(0);
  } finally {
    splitSpy.mockRestore();
  }
});

it("hasChatFiles matches collectChatFiles(messages).length > 0 and short-circuits on the first match", () => {
  const emptyCases = [
    [],
    [{ id: "u1", role: "user", parts: [{ type: "text", text: "hi" }] }],
    [
      {
        id: "a1",
        role: "assistant",
        parts: [
          {
            type: "tool-file",
            state: "input-available",
            toolCallId: "pending",
            input: { action: "read", path: "/a.txt" },
          },
          {
            type: "tool-file",
            state: "output-available",
            toolCallId: "failed",
            input: { action: "read", path: "/b.txt" },
            output: { error: "ENOENT" },
          },
          {
            type: "tool-file",
            state: "output-available",
            toolCallId: "no-content",
            input: { action: "read", path: "/c.txt" },
            output: { content: "too large" },
          },
        ],
      },
    ],
  ];
  for (const msgs of emptyCases) {
    expect(hasChatFiles(msgs)).toBe(false);
    expect(collectChatFiles(msgs)).toHaveLength(0);
  }

  const positiveCases = [
    [result("r1", "cloud", "body")],
    [
      {
        id: "w1",
        role: "assistant",
        parts: [
          {
            type: "tool-file",
            state: "output-available",
            toolCallId: "t1",
            input: { action: "write", path: "/a.txt", text: "ok" },
            output: {},
          },
        ],
      },
    ],
    [
      {
        id: "s1",
        role: "assistant",
        fileDetails: [{ fileId: "f1", name: "report.pdf" }],
      },
    ],
  ];
  for (const msgs of positiveCases) {
    expect(hasChatFiles(msgs)).toBe(true);
    expect(collectChatFiles(msgs).length).toBeGreaterThan(0);
  }

  // First message has a saved file; 20 trailing numbered-read messages must not be parsed.
  const trailingReads = Array.from({ length: 20 }, (_, i) => ({
    id: `later-${i}`,
    role: "assistant",
    parts: [
      {
        type: "tool-file",
        state: "output-available",
        toolCallId: `later-read-${i}`,
        input: { action: "read", path: `/later-${i}.txt` },
        output: {
          content:
            "Text file: /later.txt\nLatest content with line numbers:\n1|a\n2|b",
        },
      },
    ],
  }));
  const splitSpy = jest.spyOn(String.prototype, "split");
  try {
    expect(
      hasChatFiles([
        {
          id: "first-saved",
          role: "assistant",
          fileDetails: [{ fileId: "saved-1", name: "out.txt" }],
        },
        ...trailingReads,
      ]),
    ).toBe(true);
    expect(splitSpy.mock.calls.filter(([sep]) => sep === "\n")).toHaveLength(0);
  } finally {
    splitSpy.mockRestore();
  }
});
