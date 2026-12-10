import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { UIMessage } from "ai";
import { isDesktopPreference } from "@/lib/sandbox/environment";
import {
  applyLocalDesktopAttachmentTagOverlay,
  buildLocalDesktopAttachmentTagOverlay,
} from "@/lib/utils/local-desktop-attachment-overlay";

// Exercise the worker's actual input-selection block without starting remote
// services, as in agent-long-setup-cancellation.test.ts.
const source = ts.createSourceFile(
  "agent-long.ts",
  fs.readFileSync(path.resolve(__dirname, "../agent-long.ts"), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
let selection: ts.Statement[] | undefined;
function visit(node: ts.Node) {
  if (ts.isBlock(node)) {
    const start = node.statements.findIndex(
      (s) =>
        ts.isVariableStatement(s) &&
        s.declarationList.declarations.some(
          (d) => d.name.getText(source) === "messagesForProcessing",
        ),
    );
    const end = node.statements.findIndex(
      (s) =>
        ts.isVariableStatement(s) &&
        s.declarationList.declarations.some(
          (d) => d.name.getText(source) === "messagesForAccounting",
        ),
    );
    if (start >= 0 && end > start)
      selection = [...node.statements.slice(start, end)];
  }
  ts.forEachChild(node, visit);
}
visit(source);
if (!selection) throw new Error("Worker input selection not found");
const selectBlock = new Function(
  "localDesktopAttachmentsPrepared",
  "messages",
  "truncatedMessages",
  "fetched",
  "goalContinuationMessage",
  "localDesktopAttachmentTagOverlay",
  "applyLocalDesktopAttachmentTagOverlay",
  "regenerate",
  "isAutoContinue",
  "isAutomaticContinuation",
  "payload",
  "approvalSessionId",
  "isDesktopPreference",
  "sandboxPreference",
  ts.transpileModule(
    `${selection.map((s) => s.getText(source)).join("\n")}\nreturn messagesForProcessing;`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText,
) as (
  prepared: boolean,
  payload: UIMessage[],
  persisted: UIMessage[],
  fetched: { unprojectedSavedMessages: UIMessage[] },
  continuation: UIMessage | undefined,
  overlay: unknown,
  apply: typeof applyLocalDesktopAttachmentTagOverlay,
  regenerate: boolean | undefined,
  isAutoContinue: boolean | undefined,
  isAutomaticContinuation: boolean | undefined,
  taskPayload: { goalGeneration?: number; localAutoContinueOfRunId?: string },
  approvalSessionId: string | undefined,
  desktopPreference: typeof isDesktopPreference,
  sandboxPreference: string,
) => UIMessage[];
type RunFlags = {
  regenerate?: boolean;
  isAutoContinue?: boolean;
  isAutomaticContinuation?: boolean;
  goalGeneration?: number;
  localAutoContinueOfRunId?: string;
  outsideApprovalSession?: boolean;
  sandboxPreference?: string;
};
const select = (
  prepared: boolean,
  payload: UIMessage[],
  persisted: UIMessage[],
  continuation?: UIMessage,
  overlay?: unknown,
  flags: RunFlags = {},
) =>
  selectBlock(
    prepared,
    payload,
    persisted,
    { unprojectedSavedMessages: persisted },
    continuation,
    overlay,
    applyLocalDesktopAttachmentTagOverlay,
    flags.regenerate,
    flags.isAutoContinue,
    flags.isAutomaticContinuation,
    {
      goalGeneration: flags.goalGeneration,
      localAutoContinueOfRunId: flags.localAutoContinueOfRunId,
    },
    flags.outsideApprovalSession ? undefined : "approval-session-1",
    isDesktopPreference,
    flags.sandboxPreference ?? "desktop-environment:fixture",
  );

const continuation: UIMessage = {
  id: "goal-continue:run-2",
  role: "user",
  parts: [{ type: "text", text: "Pursue the updated saved goal" }],
};
const storedUser: UIMessage = {
  id: "user-1",
  role: "user",
  parts: [{ type: "text", text: "Check attached image" }],
};
const preparedUser: UIMessage = {
  id: "user-1",
  role: "user",
  parts: [
    {
      type: "file",
      mediaType: "image/png",
      url: "data:image/png;base64,synthetic",
    },
  ],
};
const assistant: UIMessage = {
  id: "assistant-1",
  role: "assistant",
  parts: [{ type: "text", text: "Previous slice" }],
};
const storedUser2: UIMessage = {
  id: "user-2",
  role: "user",
  parts: [{ type: "text", text: "Inspect fixture" }],
};
const preparedUser2: UIMessage = {
  id: "user-2",
  role: "user",
  parts: [
    { type: "text", text: "Inspect fixture" },
    {
      type: "text",
      text: '<attachment filename="fixture.txt" path="/tmp/uploads/fixture.txt" />',
    },
  ],
};

it("merges prepared Desktop attachments into persisted history and keeps the continuation turn last", () => {
  const payload = [preparedUser];
  const result = select(
    true,
    payload,
    [storedUser, assistant, continuation],
    continuation,
  );
  expect(result).toEqual([preparedUser, assistant, continuation]);
  expect(result[0]).toBe(preparedUser);
  expect(payload).toEqual([preparedUser]);
});

it("preserves earlier persisted turns when regenerating a Desktop message with slim prepared payload", () => {
  const persisted = [storedUser, assistant, storedUser2];
  const result = select(true, [preparedUser2], persisted);
  expect(result).toEqual([storedUser, assistant, preparedUser2]);
  expect(result[2]).toBe(preparedUser2);

  // Earlier attachment regenerated: replaces U1 by ID while preserving A1 and U2.
  const earlierResult = select(
    true,
    [preparedUser, storedUser2],
    [storedUser, assistant, storedUser2],
  );
  expect(earlierResult).toEqual([preparedUser, assistant, storedUser2]);
  expect(earlierResult[0]).toBe(preparedUser);

  // Truncated earlier attachment before the matched tail is not re-appended at the end.
  const truncatedResult = select(
    true,
    [preparedUser, storedUser2],
    [assistant, storedUser2],
  );
  expect(truncatedResult).toEqual([assistant, storedUser2]);
});

it("appends an unseen prepared trailing turn when persisted history does not include it yet", () => {
  const result = select(true, [preparedUser2], [storedUser, assistant]);
  expect(result).toEqual([storedUser, assistant, preparedUser2]);
});

it("does not duplicate a continuation already fetched from persisted history", () => {
  const persisted = [assistant, continuation];
  expect(select(false, [preparedUser], persisted, continuation)).toBe(
    persisted,
  );
});

it("retains the empty-history fallback for prepared and ordinary payloads", () => {
  const payload = [preparedUser];
  expect(select(true, payload, [])).toBe(payload);
  expect(select(false, payload, [])).toBe(payload);
});

describe("compact prepared Desktop payload (sessions.start over 32 KiB)", () => {
  const desktopFile = (localAttachmentId: string, name: string) => ({
    type: "file" as const,
    mediaType: "text/plain",
    name,
    size: 12,
    storage: "local-desktop",
    localAttachmentId,
  });
  // The request turn as the route saved it: Desktop file part, no host path.
  const savedRequest = {
    id: "user-2",
    role: "user",
    parts: [
      { type: "text", text: "Inspect fixture" },
      desktopFile("att-new", "fixture.txt"),
    ],
  } as UIMessage;
  const requestedTag =
    '<attachment filename="fixture.txt" local_path="/home/synthetic/uploads/abc/fixture.txt" staging="requested_this_run" />';
  const overlay = buildLocalDesktopAttachmentTagOverlay({
    attachmentTags: [
      {
        messageId: "user-2",
        text: requestedTag,
        fileIndexes: [0],
        requestedThisRun: true,
      },
    ],
    persistedMessages: [storedUser, assistant, savedRequest],
    rawLocalPaths: [],
  })!;
  const expectMismatch = (run: () => unknown) =>
    expect(run).toThrow(
      expect.objectContaining({
        cause: expect.stringMatching(/not be matched/),
      }),
    );

  it("appends route-generated tags to the saved request turn only", () => {
    const persisted = [storedUser, assistant, savedRequest];
    const result = select(true, [], persisted, undefined, overlay);

    expect(result.slice(0, 2)).toEqual([storedUser, assistant]);
    expect(result[2]).toEqual({
      ...savedRequest,
      parts: [...savedRequest.parts, { type: "text", text: requestedTag }],
    });
    // The fetched history is not mutated for later accounting or quoting.
    expect(savedRequest.parts).toHaveLength(2);
  });

  it("refuses a same-ID saved row that kept other Desktop attachments", () => {
    // saveMessage keeps an existing user row's parts, so a resend with the
    // same message ID but a new file fetches the earlier file part.
    const earlierRow = {
      ...savedRequest,
      parts: [savedRequest.parts[0], desktopFile("att-old", "fixture.txt")],
    } as UIMessage;
    expectMismatch(() =>
      select(true, [], [storedUser, assistant, earlierRow], undefined, overlay),
    );
  });

  it("refuses to run when the request turn is not the latest saved user turn", () => {
    expectMismatch(() =>
      select(true, [], [storedUser, assistant], undefined, overlay),
    );
  });

  it.each<[string, RunFlags]>([
    ["a run outside an approval session", { outsideApprovalSession: true }],
    ["a cloud sandbox", { sandboxPreference: "e2b" }],
    ["regenerate", { regenerate: true }],
    ["a manual resume", { isAutoContinue: true }],
    [
      "an automatic continuation",
      { isAutoContinue: true, isAutomaticContinuation: true },
    ],
    ["a goal run", { goalGeneration: 3 }],
    [
      "a local automatic continuation",
      { isAutoContinue: true, localAutoContinueOfRunId: "run-1" },
    ],
  ])("refuses the overlay on %s", (_kind, flags) => {
    expectMismatch(() =>
      select(
        true,
        [],
        [storedUser, assistant, savedRequest],
        undefined,
        overlay,
        flags,
      ),
    );
  });

  it("refuses the overlay when Desktop attachment preparation did not run", () => {
    expectMismatch(() =>
      select(
        false,
        [],
        [storedUser, assistant, savedRequest],
        undefined,
        overlay,
      ),
    );
  });

  it("refuses the overlay beside a server goal continuation turn", () => {
    expectMismatch(() =>
      select(
        true,
        [],
        [storedUser, assistant, savedRequest, continuation],
        continuation,
        overlay,
      ),
    );
  });

  it("keeps the full-payload merge for payloads without an overlay", () => {
    // A worker built with this change still accepts the existing payload.
    const persisted = [storedUser, assistant, storedUser2];
    expect(select(true, [preparedUser2], persisted)).toEqual([
      storedUser,
      assistant,
      preparedUser2,
    ]);
  });
});
