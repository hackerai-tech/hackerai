/**
 * @jest-environment node
 *
 * The Ask handler and Agent task cannot be booted here, so this runs each
 * caller's own message-preparation and cost-report statements in order, with
 * the real processor, moderation and capture code. Only the moderation provider
 * and PostHog are faked.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { processChatMessages } from "@/lib/chat/chat-processor";
import { captureUsageCost } from "../chat-logger";

const mockModerate = jest.fn();
jest.mock("openai", () => ({
  __esModule: true,
  default: jest.fn(() => ({ moderations: { create: mockModerate } })),
}));
jest.mock("next/server", () => ({ after: jest.fn() }));

const PROMPT = "SYNTHETIC-PRIVATE-PROMPT for the authorized assessment";
const messages = [
  { id: "u1", role: "user", parts: [{ type: "text", text: PROMPT }] },
];
const answer = {
  results: [
    {
      categories: { illicit: true },
      category_scores: { illicit: 0.4321 },
    },
  ],
};

function compileCaller(relative: string) {
  const file = path.resolve(__dirname, "../../..", relative);
  const source = ts.createSourceFile(
    file,
    fs.readFileSync(file, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const prepare: string[] = [];
  const report: string[] = [];
  const visit = (node: ts.Node) => {
    const text = node.getText(source);
    if (
      ts.isVariableStatement(node) &&
      node.declarationList.declarations[0].initializer
        ?.getText(source)
        .startsWith("await processChatMessages(")
    )
      prepare.push(text);
    if (
      ts.isExpressionStatement(node) &&
      /^(captureUsageCost|runReporting\.captureCost)\(/.test(text)
    )
      report.push(text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  if (prepare.length !== 1 || report.length !== 1)
    throw new Error(`${relative}: expected one preparation and one report`);
  const body = ts.transpileModule(
    `return (async () => { ${prepare[0]} ${report[0]} })();`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  return (scope: Record<string, unknown>): Promise<void> =>
    new Function(...Object.keys(scope), body)(...Object.values(scope));
}

const callers = [
  ["Ask", "ask", "free", compileCaller("lib/api/chat-handler.ts")],
  ["Agent", "agent", "pro", compileCaller("trigger/agent-long.ts")],
] as const;

describe.each(callers)("%s moderation wait", (_, mode, subscription, run) => {
  const originalKey = process.env.OPENAI_API_KEY;

  beforeEach(() => {
    jest.useFakeTimers();
    process.env.OPENAI_API_KEY = "test-key";
    mockModerate.mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
    if (originalKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = originalKey;
  });

  async function report() {
    const capture = jest.fn();
    const done = run({
      processChatMessages,
      captureUsageCost,
      runReporting: {
        captureCost: (send: (args: unknown) => void, args: unknown) =>
          send(args),
      },
      posthog: { capture },
      truncatedMessages: messages,
      messagesForProcessing: messages,
      mode,
      subscription,
      userId: "user-1",
      chatId: "chat-1",
      requestId: "request-1",
      ctx: { run: { id: "run-1" } },
      endpoint: `/api/${mode}`,
      uploadBasePath: undefined,
      selectedModelOverride: undefined,
      extraUsageAvailable: false,
      isAgentMode: (value: string) => value === "agent",
      isDesktopPreference: () => false,
      sandboxPreference: "e2b",
      directGlmVisionEnabled: false,
      state: {},
      canceled: false,
      settled: { usageLog: undefined, usageCostRecord: { model: "auto" } },
      usageTracker: {
        usageSettlementId: "settlement-1",
        measurementProperties: () => ({}),
      },
      observeUsageMeasurement: undefined,
      organizationId: undefined,
      agentPermissionMode: undefined,
      analyticsRequestContext: undefined,
      routingExperimentContext: undefined,
      retryUsedFallbackModel: false,
      sandboxCost: 0,
      sandboxUsage: undefined,
      triggerRunCost: 0,
      triggerRunUsage: undefined,
      usageSettlementState: null,
      getUsageSettlementMidRunCount: () => 0,
      paidDailyFreeAllowanceReservation: undefined,
      createPaidDailyFreeAllowanceUsageLogContext: () => undefined,
    });
    await jest.runAllTimersAsync();
    await done;
    expect(capture).toHaveBeenCalledTimes(1);
    return capture.mock.calls[0][0];
  }

  async function reportWithoutModeration() {
    delete process.env.OPENAI_API_KEY;
    const event = await report();
    expect(mockModerate).not.toHaveBeenCalled();
    process.env.OPENAI_API_KEY = "test-key";
    return event;
  }

  it.each([
    [
      "an answered call",
      340,
      false,
      () => new Promise((resolve) => setTimeout(() => resolve(answer), 340.4)),
    ],
    [
      "a failed call",
      2100,
      true,
      () =>
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error(`rejected: ${PROMPT}`)), 2100),
        ),
    ],
  ] as const)(
    "adds only the wait and outcome of %s to the existing cost event",
    async (_case, waitMs, failed, call) => {
      const skipped = await reportWithoutModeration();
      expect(skipped.event).toBe("hackerai-usage_cost");
      expect(skipped.properties).not.toHaveProperty("moderation_wait_ms");
      expect(skipped.properties).not.toHaveProperty("moderation_failed");

      mockModerate.mockImplementation(call);
      const event = await report();

      // Exact equality also proves no prompt text, category or score leaves.
      expect(event).toStrictEqual({
        ...skipped,
        properties: {
          ...skipped.properties,
          moderation_wait_ms: waitMs,
          moderation_failed: failed,
        },
      });
      expect(mockModerate).toHaveBeenCalledTimes(1);
    },
  );
});
