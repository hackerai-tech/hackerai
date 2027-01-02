/** @jest-environment node */
/**
 * The worker's own end of a run, run against the real session manager while
 * the last command's record is still being saved.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { createCommandSessionHandle } from "@/lib/ai/tools/utils/command-session-handle";
import { PtySessionManager } from "@/lib/ai/tools/utils/pty-session-manager";
import { sendAgentUiStreamEnd } from "@/lib/chat/agent-ui-stream-end";
import type { LateLocalSaves } from "@/types";

const source = ts.createSourceFile(
  "agent-long.ts",
  fs.readFileSync(path.resolve(__dirname, "../agent-long.ts"), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
let endWatch: string | undefined;
let cleanup: string | undefined;
let leavesSavesOpen = false;
const visit = (node: ts.Node) => {
  if (
    ts.isVariableStatement(node) &&
    node.declarationList.declarations[0].name.getText(source) ===
      "endLocalConnectionWatch"
  )
    endWatch = node.getText(source);
  if (
    ts.isPropertyAssignment(node) &&
    node.name.getText(source) === "drainsLateSaves"
  )
    leavesSavesOpen = node.initializer.kind === ts.SyntaxKind.TrueKeyword;
  if (ts.isTryStatement(node) && node.finallyBlock) {
    const texts = node.finallyBlock.statements.map((statement) =>
      statement.getText(source),
    );
    const from = texts.indexOf("endLocalConnectionWatch();");
    if (from >= 0) cleanup = texts.slice(from).join("\n");
  }
  ts.forEachChild(node, visit);
};
visit(source);

/** Everything the cleanup touches besides the terminals and the watch. */
const others = [
  "forwardTriggerAbort",
  "stopSignal",
  "runtimeSettlementWatchdog",
  "memoryTelemetry",
  "activeRuntimeBudget",
  "runStepReporter",
  "subagentsEnabled",
  "phLogger",
  "cleanupBrowserSessions",
  "finishE2BIdleLeaseRelease",
  "compactionReporter",
  "localConnectionLost",
  "goalClaimed",
  "runCleanupMap",
  "ctx",
];

const nextTick = () => new Promise((resolve) => setTimeout(resolve, 0));

const build = (scope: Record<string, unknown>, body: string) =>
  new Function(
    ...Object.keys(scope),
    ts.transpileModule(body, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText,
  )(...Object.values(scope)) as () => Promise<void>;

it("frees the user at once, then keeps the worker and its computer connection until the last record is saved", async () => {
  // Without this the runner waits for the save before it ends the answer.
  expect(leavesSavesOpen).toBe(true);

  const ptySessionManager = new PtySessionManager();
  const order: string[] = [];
  let land!: () => void;
  const landed = new Promise<void>((resolve) => (land = resolve));
  const handle = createCommandSessionHandle({ kill: async () => true });
  const session = await ptySessionManager.create("chat", {
    createHandle: async () => handle,
    cols: 80,
    rows: 24,
    kind: "command",
    sandboxIdentity: "local",
    originalCommand: "synthetic command",
    executionRecord: {
      sandboxInstance: "fixture",
      artifactPaths: [],
      save: async ({ status }) => {
        await landed;
        order.push(`record saved: ${status}`);
        return "/fixture/record.json";
      },
      prune: async () => {},
    },
  });
  handle.resolveExit(0);
  await ptySessionManager.forget("chat", session.sessionId, {
    waitForRecord: false,
  });

  const noop = Object.assign(() => undefined, {});
  const stub: unknown = new Proxy(noop, {
    get: (_target, key) => (key === "then" ? undefined : stub),
    apply: () => Promise.resolve(),
  });
  const run = build(
    {
      ...Object.fromEntries(others.map((name) => [name, stub])),
      subagentsEnabled: false,
      compactionReporter: undefined,
      goalClaimed: false,
      localConnectionLost: () => false,
      ptySessionManager,
      chatId: "chat",
      triggerSignal: new AbortController().signal,
      streamPiped: true,
      finishCloudSandboxLifecycle: async () => {
        await nextTick();
        order.push("chat released");
      },
      sendAgentUiStreamEnd,
      agentUiStream: {
        append: async () => {
          order.push("telling browser");
          await nextTick();
          order.push("browser told");
        },
      },
      releaseFreeRunLockBestEffort: async () => {
        order.push("free slot released");
      },
      stopLocalConnectionWatch: (saves?: LateLocalSaves) => {
        const stop = () => order.push("computer connection closed");
        if (saves) void saves.settled.then(stop);
        else stop();
      },
    },
    `${endWatch}\nreturn async () => {\n${cleanup}\n};`,
  );
  const done = run().then(() => order.push("worker finished"));
  await nextTick();
  expect(order).toEqual(["free slot released"]);

  land();
  await done;
  expect(order[1]).toBe("record saved: completed");
  expect(order).toContain("computer connection closed");
  // Told any earlier, the browser could start a run that cancels this one.
  expect(
    order.filter((step) => step !== "computer connection closed").slice(2),
  ).toEqual([
    "chat released",
    "telling browser",
    "browser told",
    "worker finished",
  ]);
});
