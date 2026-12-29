import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { PostHog } from "posthog-node";
import {
  agentRunEventUuid,
  createAgentRunReporting,
} from "@/lib/analytics/agent-run-reporting";
import {
  assertTriggerRunRegion,
  DEFAULT_TRIGGER_RUN_REGION,
  EUROPE_TRIGGER_RUN_REGION,
} from "@/lib/api/trigger-region";
import type { AgentLongPayload } from "../agent-long";

(globalThis as any).Request = class Request {};
(globalThis as any).Response = class Response {};
(globalThis as any).Headers = class Headers {};

jest.mock("@/lib/db/actions", () => ({ getNotes: jest.fn() }));

const { captureAgentCompletionAnalytics } = require("@/lib/api/chat-logger");

// The worker's own region check and reporter setup, without booting the task.
const source = ts.createSourceFile(
  "agent-long.ts",
  fs.readFileSync(path.resolve(__dirname, "../agent-long.ts"), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const found = new Map<string, string>();
const visit = (node: ts.Node) => {
  if (ts.isVariableStatement(node)) {
    const name = node.declarationList.declarations[0].name.getText(source);
    if (name === "triggerRegion" || name === "runReporting")
      found.set(name, node.getText(source));
  }
  if (
    ts.isExpressionStatement(node) &&
    node.getText(source).startsWith("assertTriggerRunRegion(")
  )
    found.set("check", node.getText(source));
  ts.forEachChild(node, visit);
};
visit(source);
const body = ts.transpileModule(
  `${["triggerRegion", "check", "runReporting"]
    .map((name) => {
      const statement = found.get(name);
      if (!statement) throw new Error(`Worker ${name} statement not found`);
      return statement;
    })
    .join("\n")}
   return runReporting;`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

function startWorker(
  regions: Pick<AgentLongPayload, "triggerRegion" | "requestRegion">,
  actualRegion: string,
) {
  const capture = jest.fn();
  const posthog = { capture } as unknown as PostHog;
  const dependencies = {
    payload: regions,
    ctx: {
      run: { id: "run_region", region: actualRegion },
      environment: { type: "PRODUCTION" },
    },
    posthog,
    userId: "user_test",
    chatId: "chat_test",
    subscription: "pro",
    endpoint: "/api/agent",
    isAutoContinue: false,
    resumeFromFinishReason: undefined,
    resumeTrigger: undefined,
    DEFAULT_TRIGGER_RUN_REGION,
    EUROPE_TRIGGER_RUN_REGION,
    assertTriggerRunRegion,
    createAgentRunReporting,
  };
  const reporting: ReturnType<typeof createAgentRunReporting> = new Function(
    ...Object.keys(dependencies),
    body,
  )(...Object.values(dependencies));
  const reported = () =>
    capture.mock.calls
      .map(([event]) => event)
      .filter(({ event }) => event === "hackerai-agent_run");
  const complete = () =>
    reporting.captureTerminal(captureAgentCompletionAnalytics, {
      posthog,
      userId: "user_test",
      chatId: "chat_test",
      endpoint: "/api/agent",
      mode: "agent",
      subscription: "pro",
      sandboxInfo: { type: "desktop" },
      outcome: "success",
      hasResponseContent: true,
      chatLogger: undefined,
      selectedModel: "model-test",
      configuredModelId: "model-test",
      triggerRunId: "run_region",
      abliteratedProviderSummary: undefined,
    });
  return { reporting, reported, complete };
}

describe.each([
  ["a completed run", true],
  ["a run that failed or was stopped before its report", false],
])("the run event of %s", (_name, completes) => {
  it.each([
    ["moved", "us-east-1", "us-west-2"],
    ["not moved", "us-west-2", "us-west-2"],
  ] as const)(
    "says where a %s run ran and what geography chose",
    (_side, workerRegion, requestRegion) => {
      const worker = startWorker(
        { triggerRegion: workerRegion, requestRegion },
        // Trigger may add its worker queue to the region.
        `${workerRegion}:v2:ondemand:fresh:container:stable`,
      );
      if (completes) worker.complete();
      worker.reporting.finalize({ canceled: !completes });
      expect(worker.reported()).toEqual([
        expect.objectContaining({
          uuid: agentRunEventUuid("run_region", "hackerai-agent_run"),
          properties: expect.objectContaining({
            worker_region: workerRegion,
            request_region: requestRegion,
          }),
        }),
      ]);
    },
  );

  it.each([
    [{ triggerRegion: "us-west-2" } as const, "us-west-2"],
    [{}, "us-east-1"],
  ])(
    "leaves the request region unknown for an older payload %j",
    (payload, workerRegion) => {
      const worker = startWorker(payload, workerRegion);
      if (completes) worker.complete();
      worker.reporting.finalize({ canceled: !completes });
      const [{ properties }] = worker.reported();
      expect(properties.worker_region).toBe(workerRegion);
      expect(properties).not.toHaveProperty("request_region");
    },
  );
});

it("stops a moved run that Trigger placed in the request's region", () => {
  expect(() =>
    startWorker(
      { triggerRegion: "us-east-1", requestRegion: "us-west-2" },
      "us-west-2",
    ),
  ).toThrow(expect.objectContaining({ code: "TRIGGER_REGION_MISMATCH" }));
});
