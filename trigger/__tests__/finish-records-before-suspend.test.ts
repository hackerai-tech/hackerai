/** @jest-environment node */
/**
 * The hooks both workers really pass to their suspending waits, run against
 * the real session manager with a save that is still open.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { createCommandSessionHandle } from "@/lib/ai/tools/utils/command-session-handle";
import { PtySessionManager } from "@/lib/ai/tools/utils/pty-session-manager";

const SUSPENDING = ["buildAgentApprovalRequesters", "createWaitForUserTool"];

/** Every suspending wait a worker builds, with the source of its hook. */
function suspendHooks(file: string) {
  const source = ts.createSourceFile(
    file,
    fs.readFileSync(path.resolve(__dirname, "..", file), "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const hooks: Array<{ wait: string; hook?: string }> = [];
  let shared = "";
  const visit = (node: ts.Node) => {
    if (
      ts.isVariableStatement(node) &&
      node.declarationList.declarations[0].name.getText(source) ===
        "prepareForSuspension"
    )
      shared = node.getText(source);
    if (
      ts.isCallExpression(node) &&
      SUSPENDING.includes(node.expression.getText(source))
    ) {
      const property = node.arguments
        .find(ts.isObjectLiteralExpression)
        ?.properties.find(
          (candidate) => candidate.name?.getText(source) === "onWaitSuspend",
        );
      hooks.push({
        wait: node.expression.getText(source),
        hook:
          property && ts.isPropertyAssignment(property)
            ? property.initializer.getText(source)
            : undefined,
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hooks.map(({ wait, hook }) => ({
    wait,
    build: (scope: Record<string, unknown>) =>
      new Function(
        ...Object.keys(scope),
        ts.transpileModule(`${shared}\nreturn (${hook});`, {
          compilerOptions: { target: ts.ScriptTarget.ES2022 },
        }).outputText,
      )(...Object.values(scope)) as () => Promise<void>,
  }));
}

const parentHooks = suspendHooks("agent-long.ts");
const childHooks = suspendHooks("subagent.ts");

it.each(parentHooks)("still shortens the Cloud lease: $wait", async (hook) => {
  const suspendE2BLeaseForWait = jest.fn(async () => {});
  await hook.build({
    suspendE2BLeaseForWait,
    ptySessionManager: new PtySessionManager(),
    chatId: "chat",
    userStopSignal: new AbortController(),
  })();
  expect(suspendE2BLeaseForWait).toHaveBeenCalledTimes(1);
});

it("covers each wait that can suspend a worker", () => {
  expect(parentHooks.map(({ wait }) => wait)).toEqual(SUSPENDING);
  expect(childHooks.map(({ wait }) => wait)).toEqual([
    "buildAgentApprovalRequesters",
  ]);
});

describe.each([
  ...parentHooks.map((hook) => ["Agent", "chat", hook] as const),
  ...childHooks.map((hook) => ["subagent", "child", hook] as const),
])("%s worker, terminals of %s, $wait", (_worker, scopeId, { build }) => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
  });

  const setup = async (
    suspendE2BLeaseForWait?: () => Promise<void>,
  ): Promise<{ stop: AbortController; records: string[]; done: string[] }> => {
    const ptySessionManager = new PtySessionManager();
    const stop = new AbortController();
    const records: string[] = [];
    const done: string[] = [];
    const handle = createCommandSessionHandle({ kill: async () => true });
    const session = await ptySessionManager.create(scopeId, {
      createHandle: async () => handle,
      cols: 80,
      rows: 24,
      kind: "command",
      sandboxIdentity: "e2b",
      originalCommand: "synthetic command",
      executionRecord: {
        sandboxInstance: "fixture",
        artifactPaths: [],
        save: async ({ status }) => {
          await new Promise((resolve) => setTimeout(resolve, 2_500));
          records.push(status);
          return "/fixture/record.json";
        },
        prune: async () => {},
      },
    });
    handle.resolveExit(0);
    await ptySessionManager.forget(scopeId, session.sessionId, {
      waitForRecord: false,
    });
    void build({
      ptySessionManager,
      suspendE2BLeaseForWait,
      chatId: "chat",
      row: { subagent_id: "child", chat_id: "chat" },
      userStopSignal: stop,
      activeAbort: stop,
    })().then(() => done.push(`after ${records.length} records`));
    return { stop, records, done };
  };

  it("lets the last command's record land first, even if the lease cannot be shortened", async () => {
    const { records, done } = await setup(async () => {
      throw new Error("lease release failed");
    });

    await jest.advanceTimersByTimeAsync(2_499);
    expect(done).toEqual([]);
    await jest.advanceTimersByTimeAsync(1);

    expect(done).toEqual(["after 1 records"]);
    expect(records).toEqual(["completed"]);
  });

  it("does not delay Stop", async () => {
    const { stop, done } = await setup();

    await jest.advanceTimersByTimeAsync(500);
    stop.abort();
    await jest.advanceTimersByTimeAsync(0);

    expect(done).toEqual(["after 0 records"]);
  });
});
