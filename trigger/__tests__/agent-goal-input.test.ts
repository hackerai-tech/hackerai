import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { UIMessage } from "ai";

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
const select = new Function(
  "localDesktopAttachmentsPrepared",
  "messages",
  "truncatedMessages",
  "goalContinuationMessage",
  ts.transpileModule(
    `${selection.map((s) => s.getText(source)).join("\n")}\nreturn messagesForProcessing;`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText,
) as (
  prepared: boolean,
  payload: UIMessage[],
  persisted: UIMessage[],
  continuation?: UIMessage,
) => UIMessage[];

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
