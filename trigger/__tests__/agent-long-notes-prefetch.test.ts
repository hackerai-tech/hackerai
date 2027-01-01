/** @jest-environment node */

import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import {
  injectNotesIntoMessages,
  refreshNotesInModelMessages,
  type NoteInjectionOpts,
} from "@/lib/api/chat-stream-helpers";
import {
  AGENT_RUNTIME_CHECKPOINT_FLAG,
  resolveAgentRunFlag,
} from "@/lib/chat/agent-runtime-checkpoint";
import * as recall from "@/lib/notes/recall";
import { getPostHogBooleanFlagDecisionsForUser } from "@/lib/posthog/server";

const mockGetNotes = jest.fn();
const mockRecallCandidates = jest.fn();
jest.mock("@/lib/db/actions", () => ({
  getNotes: (...args: unknown[]) => mockGetNotes(...args),
  getNoteRecallCandidates: (...args: unknown[]) =>
    mockRecallCandidates(...args),
}));
const mockFlag = jest.fn();
const mockEvent = jest.fn();
jest.mock("@/lib/posthog/server", () => ({
  getPostHogBooleanFlagDecisionsForUser: async (keys: string[]) =>
    Object.fromEntries(
      await Promise.all(keys.map(async (key) => [key, await mockFlag(key)])),
    ),
  phLogger: { event: (...args: unknown[]) => mockEvent(...args) },
}));
jest.mock("@/lib/logger", () => ({
  logger: { warn: jest.fn(), info: jest.fn(), error: jest.fn() },
}));

// Execute the worker's own notes and message-preparation statements in source
// order, with remote I/O faked. This catches a lookup that waits for message
// preparation again without loading the Trigger SDK/services.
const source = ts.createSourceFile(
  "agent-long.ts",
  fs.readFileSync(path.resolve(__dirname, "../agent-long.ts"), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const NOTES_DECLARATIONS = new Set([
  "notesEnabled",
  "earlyRunFlags",
  "notesRecallAssignment",
  "notesRecallScope",
  "preloadedRecall",
  "noteInjectionOpts",
]);
const statements: string[] = [];
let prepares = false;
let injects = false;
function visit(node: ts.Node) {
  if (ts.isVariableStatement(node)) {
    const [{ name, initializer }] = node.declarationList.declarations;
    const value = initializer?.getText(source) ?? "";
    const preparation = value.startsWith("await processChatMessages(");
    const injection =
      value.startsWith("await Promise.all(") &&
      value.includes("injectNotesIntoMessages(");
    prepares ||= preparation;
    injects ||= injection;
    if (injection) statements.push("await beforeInjection();");
    if (
      preparation ||
      injection ||
      NOTES_DECLARATIONS.has(name.getText(source))
    )
      statements.push(node.getText(source));
  }
  ts.forEachChild(node, visit);
}
visit(source);
if (!prepares || !injects) throw new Error("Agent notes startup not found");
const body = ts.transpileModule(
  `return (async () => {
    ${statements.join("\n")}
    return { messages: messagesWithNotes, noteInjectionOpts };
  })();`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

const TASK = "retest alpha.example invoices";
const userMessage = {
  id: "u1",
  role: "user" as const,
  parts: [{ type: "text" as const, text: TASK }],
};
const alpha = {
  note_id: "alpha1",
  title: "Alpha IDOR",
  category: "findings",
  tags: [],
  target: "alpha.example",
  updated_at: 1,
  excerpt: "Invoice export leaks PDFs",
  excerpt_truncated: false,
};

const after = <T>(ms: number, value: T) =>
  new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

function start({
  includeNotes = true,
  processChatMessages = async () => ({}),
  beforeInjection = async () => {},
}: {
  includeNotes?: boolean;
  processChatMessages?: () => Promise<object>;
  beforeInjection?: () => Promise<void>;
} = {}): Promise<{
  messages: (typeof userMessage)[];
  noteInjectionOpts: NoteInjectionOpts;
}> {
  const dependencies = {
    ...recall,
    AGENT_RUNTIME_CHECKPOINT_FLAG,
    resolveAgentRunFlag,
    getPostHogBooleanFlagDecisionsForUser,
    userStopSignal: new AbortController(),
    // A goal asks for no other flag here, so mockFlag stands for notes recall.
    activeGoal: { generation: 1 },
    injectNotesIntoMessages,
    processChatMessages,
    beforeInjection,
    systemPrompt: async () => "system",
    isDesktopPreference: () => false,
    userId: "user-1",
    subscription: "pro",
    mode: "agent",
    chatId: "chat-1",
    ctx: { run: { id: "run-1" } },
    userCustomization: { include_notes: includeNotes },
    projectContext: { projectId: "project-1" },
    truncatedMessages: [userMessage],
    // Only the saved history names the task; a rewritten copy must not.
    messagesForProcessing: [
      { ...userMessage, parts: [{ type: "text", text: "beta.example" }] },
    ],
    finalMessages: [userMessage],
    uploadBasePath: undefined,
    selectedModelOverride: undefined,
    extraUsageAvailable: false,
    sandboxPreference: "e2b",
    directGlmVisionEnabled: false,
    sandboxContext: undefined,
    agentPermissionMode: "full_access",
    genericDelegationEnabled: false,
    cloudSandboxProvider: "e2b",
  };
  return new Function(...Object.keys(dependencies), body)(
    ...Object.values(dependencies),
  );
}

const eventNames = () => mockEvent.mock.calls.map(([name]) => name);

beforeEach(() => {
  jest.resetAllMocks();
  mockFlag.mockResolvedValue(true);
  mockRecallCandidates.mockResolvedValue([alpha]);
  // Keep every sampled routine event so recorded events are deterministic.
  jest.spyOn(Math, "random").mockReturnValue(0);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

it("overlaps the notes lookup with message preparation and records it once", async () => {
  jest.useFakeTimers();
  mockRecallCandidates.mockImplementation(() => after(150, [alpha]));
  const startedAt = Date.now();
  const startup = start({ processChatMessages: () => after(150, {}) }).then(
    (result) => ({ ...result, elapsedMs: Date.now() - startedAt }),
  );
  await jest.runAllTimersAsync();
  const { elapsedMs, messages } = await startup;

  expect(messages[0].parts[0].text).toContain("Alpha IDOR");
  expect(elapsedMs).toBe(150);
  expect(mockRecallCandidates.mock.calls).toEqual([
    [
      expect.objectContaining({
        userId: "user-1",
        projectId: "project-1",
        targets: expect.arrayContaining(["alpha.example"]),
      }),
    ],
  ]);
  expect(eventNames()).toEqual(["notes_recall_result", "notes_recall_exposed"]);
});

it("measures only the lookup and exposes nothing before injection", async () => {
  jest.useFakeTimers();
  mockRecallCandidates.mockImplementation(() => after(150, [alpha]));
  const startup = start({ beforeInjection: () => after(1_000, undefined) });
  await jest.advanceTimersByTimeAsync(999);
  expect(mockEvent.mock.calls).toEqual([
    ["notes_recall_result", expect.objectContaining({ duration_ms: 150 })],
  ]);
  await jest.runAllTimersAsync();
  await startup;
  expect(eventNames()).toEqual(["notes_recall_result", "notes_recall_exposed"]);
});

describe("when the early lookup fails", () => {
  const unhandled = jest.fn();
  // Node reports an unhandled rejection only after the microtask queue drains.
  const drain = () => new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    unhandled.mockReset();
    process.on("unhandledRejection", unhandled);
    mockRecallCandidates.mockRejectedValue(new Error("unavailable"));
  });
  afterEach(() => {
    process.off("unhandledRejection", unhandled);
  });

  it("points the Agent to list_notes and does not look them up again", async () => {
    const { messages } = await start({
      beforeInjection: async () => void (await drain()),
    });
    expect(messages[0].parts[0].text).toMatch(
      /could not be loaded.*list_notes/,
    );
    expect(mockRecallCandidates).toHaveBeenCalledTimes(1);
    expect(eventNames()).toEqual(["notes_recall_result"]);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it.each(["processChatMessages", "beforeInjection"] as const)(
    "leaves no unhandled rejection when the run ends in %s",
    async (stage) => {
      const ended = new Error("stopped or rate limited");
      await expect(
        start({
          [stage]: async () => {
            await drain();
            throw ended;
          },
        }),
      ).rejects.toBe(ended);
      await drain();
      expect(eventNames()).toEqual(["notes_recall_result"]);
      expect(unhandled).not.toHaveBeenCalled();
    },
  );
});

it("looks up again, without another exposure, after a note edit", async () => {
  const { noteInjectionOpts } = await start();
  mockRecallCandidates.mockResolvedValue([{ ...alpha, title: "Edited title" }]);
  const [refreshed] = await refreshNotesInModelMessages(
    [{ role: "user", content: TASK }],
    noteInjectionOpts,
  );
  expect(refreshed.content).toContain("Edited title");
  expect(eventNames()).toEqual([
    "notes_recall_result",
    "notes_recall_exposed",
    "notes_recall_result",
  ]);
});

it("keeps the general notes when recall is off", async () => {
  mockFlag.mockResolvedValue(false);
  mockGetNotes.mockResolvedValue([
    {
      note_id: "note_1",
      title: "General note",
      content: "some content",
      tags: [],
      updated_at: 1,
    },
  ]);
  const { messages } = await start();
  expect(messages[0].parts[0].text).toContain("General note");
  expect(mockRecallCandidates).not.toHaveBeenCalled();
  expect(mockEvent).not.toHaveBeenCalled();
});

it("reads nothing when notes are disabled", async () => {
  const { messages } = await start({ includeNotes: false });
  expect(messages).toEqual([userMessage]);
  expect(mockFlag).not.toHaveBeenCalled();
  expect(mockGetNotes).not.toHaveBeenCalled();
  expect(mockRecallCandidates).not.toHaveBeenCalled();
});
