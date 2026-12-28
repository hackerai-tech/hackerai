/**
 * @jest-environment node
 *
 * Runs the real subagent task and the real AI SDK loop. Only the model
 * provider, sandbox, database, billing and Trigger.dev boundaries are faked.
 */
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { MockLanguageModelV3 } from "ai/test";

type StreamOptions = Parameters<MockLanguageModelV3["doStream"]>[0];
type StreamPart =
  Awaited<
    ReturnType<MockLanguageModelV3["doStream"]>
  >["stream"] extends ReadableStream<infer T>
    ? T
    : never;

const PARENT_RUN = "run_parent";
const CHILD_RUN = "run_child";
const SAVED = "/home/user/capture.http";
const MISSING = "/home/user/never-saved.http";

let mockRow: Record<string, any>;
let mockModel: MockLanguageModelV3;
let mockComputeCostDollars = 0;
const mockFinish = jest.fn<any>();
const mockMarkFinalizing = jest.fn<any>();
const mockDeduct = jest.fn<any>();
const mockFreeCost = jest.fn<any>();
const mockEvent = jest.fn<any>();
const mockRun = jest.fn<any>();

jest.mock("server-only", () => ({}));
jest.mock("@trigger.dev/sdk", () => {
  const metadata = { set: () => metadata };
  return {
    task: (config: unknown) => config,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    metadata,
    runs: { retrieve: async () => ({ status: "EXECUTING" }) },
    tags: { add: async () => undefined },
    usage: {
      getCurrent: () => ({
        compute: {
          attempt: { costInCents: 0, durationMs: 0 },
          total: { costInCents: 0, durationMs: 0 },
        },
        baseCostInCents: 0,
        totalCostInCents: mockComputeCostDollars * 100,
      }),
    },
  };
});
jest.mock("../streams", () => ({
  agentUiStream: {
    pipe: (stream: ReadableStream<unknown>) => ({
      stream,
      waitUntilComplete: async () => undefined,
    }),
  },
}));
jest.mock("@/lib/ai/tools", () => ({
  createTools: (...args: unknown[]) => {
    const options = args[22] as { additionalTools: () => object };
    return {
      cloudNetworkPrompt: async () => "",
      sandboxManager: { getSandboxInfo: () => null },
      tools: options.additionalTools(),
      cleanupBrowserSessions: async () => undefined,
      getBrowserHandoffNotes: async () => [],
      waitForBrowserHandoff: async () => false,
      ensureSandbox: async () => ({
        sandboxId: "owned",
        commands: { run: mockRun },
      }),
      setCurrentModelName: () => undefined,
      getTodoManager: () => ({ getAllTodos: () => [] }),
    };
  },
}));
jest.mock("@/lib/ai/providers", () => ({
  ...jest.requireActual<object>("@/lib/ai/providers"),
  createTrackedProvider: () => ({ languageModel: () => mockModel }),
}));
jest.mock("@/lib/api/chat-stream-helpers", () => ({
  ...jest.requireActual<object>("@/lib/api/chat-stream-helpers"),
  buildExtraUsageConfig: async () => undefined,
}));
jest.mock("@/lib/rate-limit", () => ({
  ...jest.requireActual<object>("@/lib/rate-limit"),
  checkRateLimitCapacity: async () => ({
    remaining: 1,
    limit: 1,
    resetTime: new Date(0),
  }),
  checkFreeMonthlyCostLimit: async () => undefined,
  deductUsage: (...args: unknown[]) => mockDeduct(...args),
  recordFreeMonthlySubagentCost: (...args: unknown[]) => mockFreeCost(...args),
}));
jest.mock("@/lib/api/chat-logger", () => ({
  captureUsageCost: () => undefined,
  captureIncompleteUsageCost: () => undefined,
}));
jest.mock("@/app/posthog", () => ({ __esModule: true, default: () => null }));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    event: (...args: unknown[]) => mockEvent(...args),
    flush: async () => undefined,
  },
}));
jest.mock("@/lib/suspensions", () => ({
  assertUserCanMakeCostIncurringRequest: async () => undefined,
}));
jest.mock("@/lib/db/convex-client", () => ({ setConvexUrl: () => undefined }));
jest.mock("@/lib/db/actions", () => ({
  getChatById: async () => null,
  getChatStatusForBackend: async () => null,
  getCurrentAgentEntitlementContext: async () => ({}),
  getUserCustomization: async () => null,
  persistAgentApprovalGrant: async () => undefined,
  logUsageRecord: async () => "recorded",
}));
jest.mock("@/lib/db/subagents", () => ({
  attachSubagentTriggerRun: async () => {
    mockRow = { ...mockRow, trigger_run_id: "run_child", status: "running" };
    return "updated";
  },
  consumePendingSubagentMessages: async () => [],
  finishSubagent: (...args: unknown[]) => mockFinish(...args),
  getSubagent: async () => mockRow,
  getSubagentAuthSnapshot: async () => mockRow,
  getSubagentMessages: async () => [],
  markSubagentFinalizing: (...args: unknown[]) => mockMarkFinalizing(...args),
  recordSubagentRecovery: async () => true,
  resolveSubagentContext: async () => [],
  saveSubagentMessage: async () => true,
  recordSubagentEvent: async () => true,
  updateSubagentWorkLedger: async () => true,
}));

const { UsageTracker } = require("@/lib/usage-tracker");
const { subagentTask } = require("../subagent");
const {
  resultFromPersistedSubagent,
} = require("@/lib/ai/subagents/persisted-result");

const taskResult = (overrides: object = {}) => ({
  task_status: "completed",
  summary: "Found an open redirect on /login.",
  evidence_refs: [SAVED],
  artifacts: [],
  limitations: [],
  next_steps: ["Report the redirect."],
  ...overrides,
});

const validationResult = (overrides: object = {}) => ({
  verdict: "confirmed",
  confidence: "high",
  summary: "Reproduced the IDOR on /api/orders.",
  reproduction_steps: ["Request another account's order."],
  evidence_refs: [SAVED],
  limitations: [],
  recommended_severity: "high",
  ...overrides,
});

const text = (value: string): StreamPart[] => [
  { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", delta: value },
  { type: "text-end", id: "t" },
];
const call = (toolName: string, input: unknown): StreamPart[] => [
  {
    type: "tool-call",
    toolCallId: "call",
    toolName,
    input: JSON.stringify(input),
  },
];
const progress = () =>
  call("report_to_parent", { event_type: "progress", message: "Working." });

/** Each entry answers one provider request, in order. */
const modelAnswers = (
  answers: Array<StreamPart[] | ((options: StreamOptions) => StreamPart[])>,
) =>
  new MockLanguageModelV3({
    modelId: "test/model",
    doStream: async (options) => {
      const answer = answers[mockModel.doStreamCalls.length - 1];
      if (!answer) throw new Error("Unexpected extra provider request");
      const parts = typeof answer === "function" ? answer(options) : answer;
      const usesTool = parts.some((part) => part.type === "tool-call");
      return {
        stream: new ReadableStream<StreamPart>({
          start(controller) {
            controller.enqueue({ type: "stream-start", warnings: [] });
            for (const part of parts) controller.enqueue(part);
            controller.enqueue({
              type: "finish",
              finishReason: {
                unified: usesTool ? "tool-calls" : "stop",
                raw: undefined,
              },
              usage: {
                inputTokens: {
                  total: 10,
                  noCache: 10,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: { total: 5, text: 5, reasoning: 0 },
              },
            });
            controller.close();
          },
        }),
      };
    },
  });

const start = async (
  answers: Parameters<typeof modelAnswers>[0],
  {
    profile = "security_task",
    subscription = "pro",
    signal = new AbortController().signal,
  }: { profile?: string; subscription?: string; signal?: AbortSignal } = {},
) => {
  mockRow = {
    subagent_id: "sub_1",
    user_id: "user_1",
    chat_id: "chat_1",
    parent_message_id: "message_1",
    parent_tool_call_id: "tool_1",
    parent_trigger_run_id: PARENT_RUN,
    profile,
    depth: 1,
    status: "queued",
    objective: "Test the login page.",
    candidate_fingerprint: "fingerprint",
    context_refs: [],
    sandbox_identity: "e2b:owned",
    permission_mode: "full_access",
    billing_policy: "included_or_extra",
    subscription,
    cost_limit_dollars: 1,
    created_at: 0,
    updated_at: 0,
  };
  mockModel = modelAnswers(answers);
  const output = await subagentTask.run(
    { subagentId: "sub_1" },
    {
      ctx: { run: { id: CHILD_RUN }, environment: { type: "DEVELOPMENT" } },
      signal,
    },
  );
  return {
    output,
    finished: mockFinish.mock.calls[0]?.[0],
    /** What the parent Agent reads back from the persisted row. */
    parentResult: resultFromPersistedSubagent(mockRow),
    completedEvent: mockEvent.mock.calls.find(
      ([name]: any) => name === "subagent_completed",
    )?.[1],
  };
};

beforeEach(() => {
  jest.clearAllMocks();
  mockComputeCostDollars = 0;
  jest.spyOn(UsageTracker.prototype, "log").mockResolvedValue("recorded");
  mockDeduct.mockResolvedValue({
    uncoveredPoints: 0,
    usageDeductionFailed: false,
  });
  mockMarkFinalizing.mockImplementation(async () => {
    if (mockRow.status !== "running") return "stale";
    mockRow = { ...mockRow, status: "finalizing" };
    return "updated";
  });
  mockFinish.mockImplementation(async (args: any) => {
    if (!["running", "finalizing"].includes(mockRow.status)) return "stale";
    mockRow = {
      ...mockRow,
      status: args.status,
      summary: args.summary,
      verdict: args.verdict,
      confidence: args.confidence,
      structured_result: args.structuredResult,
      failure_code: args.failureCode,
    };
    return "updated";
  });
  mockRun.mockImplementation(async (_command: any, options: any) => ({
    stdout: JSON.stringify(
      JSON.parse(options.envs.HACKERAI_EVIDENCE_PATHS).map((path: string) =>
        path === SAVED ? "exists" : "missing",
      ),
    ),
    stderr: "",
    exitCode: 0,
  }));
});

/** Every settled run ends once and is charged once, whatever its outcome. */
const expectSettledOnce = () => {
  expect(mockFinish).toHaveBeenCalledTimes(1);
  expect(mockDeduct).toHaveBeenCalledTimes(1);
};

describe("subagent result handoff", () => {
  it("accepts a first submission without a recovery request", async () => {
    const { output, parentResult } = await start([
      progress(),
      call("submit_task_result", taskResult()),
    ]);
    expect(output.status).toBe("completed");
    expect(parentResult).toMatchObject({
      status: "completed",
      task_status: "completed",
      evidence_refs: [SAVED],
    });
    expect(mockModel.doStreamCalls).toHaveLength(2);
    expectSettledOnce();
  });

  describe("structured_result_recovery_exhausted", () => {
    it("keeps a recovery result sent through the submission tool", async () => {
      const { finished, parentResult } = await start([
        progress(),
        text("I am done."),
        call("submit_task_result", taskResult()),
        call("submit_task_result", taskResult()),
      ]);
      expect(finished.failureCode).toBeUndefined();
      expect(parentResult).toMatchObject({
        status: "completed",
        task_status: "completed",
        summary: "Found an open redirect on /login.",
        limitations: [],
      });
      expect(mockModel.doStreamCalls).toHaveLength(3);
      expectSettledOnce();
    });

    it("does not ask recovery to call a tool the request does not offer", async () => {
      await start([text("I am done."), text(JSON.stringify(taskResult()))]);
      const recovery = mockModel.doStreamCalls[1];
      expect(recovery.tools ?? []).toHaveLength(0);
      expect(recovery.responseFormat?.type).toBe("json");
      const instruction = JSON.stringify(recovery.prompt.at(-1));
      expect(instruction).not.toMatch(/call submit_task_result/i);
      expect(instruction).toMatch(/no tools are available/i);
    });

    it("returns a bounded partial result when recovery keeps breaking the schema", async () => {
      const oversized = text(
        JSON.stringify(
          taskResult({
            summary: `Found an open redirect. ${"x".repeat(2_100)}`,
            next_steps: Array.from({ length: 12 }, (_, i) => `Step ${i}`),
          }),
        ),
      );
      const { finished, parentResult, completedEvent } = await start([
        text("I am done."),
        oversized,
        oversized,
      ]);
      expect(finished.failureCode).toBeUndefined();
      expect(parentResult).toMatchObject({
        status: "completed",
        task_status: "partial",
        evidence_refs: [SAVED],
      });
      expect(parentResult.summary).toMatch(
        /^Partial result.*Found an open redirect/s,
      );
      expect(parentResult.next_steps).toHaveLength(8);
      // Production signature: a recovery, but never a valid submission.
      expect(completedEvent).toMatchObject({
        task_status: "partial",
        outcome: "partial_result",
        result_recovery_count: 1,
        result_submission_count: 0,
      });
      // The paid retry is told which limit it broke.
      expect(JSON.stringify(mockModel.doStreamCalls[2].prompt.at(-1))).toMatch(
        /not accepted: summary: .*next_steps: /,
      );
      // The existing budget: one recovery generation and one retry.
      expect(mockModel.doStreamCalls).toHaveLength(3);
      expectSettledOnce();
    });

    it("recovers the readable part of a truncated result", async () => {
      const truncated = text(JSON.stringify(taskResult()).slice(0, -45));
      const { parentResult } = await start([
        text("I am done."),
        truncated,
        truncated,
      ]);
      expect(parentResult).toMatchObject({
        status: "completed",
        task_status: "partial",
      });
      expect(parentResult.summary).toContain("open redirect on /login");
    });

    it("hands over a prose conclusion as a partial result", async () => {
      const { parentResult } = await start([
        progress(),
        text("The login page has an open redirect in the next parameter."),
        text("The open redirect is confirmed."),
        text("The open redirect is confirmed."),
      ]);
      expect(parentResult).toMatchObject({
        status: "completed",
        task_status: "partial",
        evidence_refs: [],
      });
      expect(parentResult.summary).toContain("open redirect is confirmed");
    });
  });

  describe("structured_result_missing", () => {
    it("spends the one retry on the reason a recovery result was refused", async () => {
      const { parentResult, completedEvent } = await start([
        progress(),
        text("I am done."),
        text(JSON.stringify(taskResult({ evidence_refs: [MISSING] }))),
        (options) => {
          expect(JSON.stringify(options.prompt.at(-1))).toMatch(
            new RegExp(`not accepted: .*${MISSING}`),
          );
          return text(JSON.stringify(taskResult()));
        },
      ]);
      expect(parentResult).toMatchObject({
        status: "completed",
        task_status: "completed",
        evidence_refs: [SAVED],
        limitations: [],
      });
      expect(completedEvent.outcome).not.toBe("partial_result");
      expect(mockModel.doStreamCalls).toHaveLength(4);
      expectSettledOnce();
    });

    it("keeps a recovery result whose evidence file does not exist", async () => {
      const refused = text(
        JSON.stringify(
          taskResult({
            evidence_refs: [SAVED, MISSING],
            coverage: [
              {
                surface: "/login",
                risk_area: "redirects",
                outcome: "Open redirect.",
                evidence_refs: [MISSING],
              },
            ],
          }),
        ),
      );
      const { finished, parentResult, completedEvent } = await start([
        progress(),
        text("I am done."),
        refused,
        refused,
      ]);
      expect(finished.failureCode).toBeUndefined();
      expect(parentResult).toMatchObject({
        status: "completed",
        task_status: "partial",
        evidence_refs: [SAVED],
      });
      expect(parentResult.summary).toContain("open redirect on /login");
      expect(JSON.stringify(parentResult.limitations)).toContain(MISSING);
      expect(completedEvent).toMatchObject({
        outcome: "partial_result",
        result_recovery_count: 1,
        result_submission_count: 2,
      });
      // One recovery generation and one retry, then no further request.
      expect(mockModel.doStreamCalls).toHaveLength(4);
      expectSettledOnce();
    });

    it("notes a parent update that recovery could not take into account", async () => {
      mockMarkFinalizing.mockResolvedValue("pending_messages");
      const answer = text(JSON.stringify(taskResult()));
      const { parentResult } = await start([
        text("I am done."),
        answer,
        answer,
      ]);
      expect(parentResult).toMatchObject({
        status: "completed",
        task_status: "partial",
      });
      expect(JSON.stringify(parentResult.limitations)).toContain(
        "parent update",
      );
    });

    it("does not complete a partial result if browser takeover owns the child at stream completion", async () => {
      mockMarkFinalizing
        .mockResolvedValueOnce("pending_messages")
        .mockResolvedValueOnce("pending_messages")
        .mockResolvedValueOnce("pending_messages")
        .mockResolvedValueOnce("pending_browser_handoff");
      const answer = text(JSON.stringify(taskResult()));
      const { finished } = await start([text("I am done."), answer, answer]);
      expect(finished).toMatchObject({
        status: "failed",
        failureCode: "structured_result_missing",
      });
    });

    it("never presents a recovered validation as confirmed", async () => {
      const refused = text(
        JSON.stringify(validationResult({ evidence_refs: [MISSING] })),
      );
      const { finished, parentResult } = await start(
        [text("I am done."), refused, refused],
        { profile: "security_validation" },
      );
      expect(finished).toMatchObject({
        verdict: "inconclusive",
        confidence: "low",
      });
      expect(parentResult).toMatchObject({
        status: "completed",
        verdict: "inconclusive",
        evidence_refs: [],
      });
      expect(parentResult.summary).toMatch(/^Partial result/);
    });
  });

  it("lets the child correct a rejected submission while it still has tools", async () => {
    const { parentResult } = await start([
      call("submit_task_result", taskResult({ evidence_refs: [MISSING] })),
      (options) => {
        expect(JSON.stringify(options.prompt.at(-1))).toContain(MISSING);
        expect(options.tools?.length).toBeGreaterThan(0);
        return call("submit_task_result", taskResult());
      },
    ]);
    expect(parentResult).toMatchObject({
      status: "completed",
      task_status: "completed",
      evidence_refs: [SAVED],
    });
    expect(mockModel.doStreamCalls).toHaveLength(2);
    expectSettledOnce();
  });

  it("lets the child correct a submission that broke the schema", async () => {
    const { parentResult } = await start([
      call("submit_task_result", taskResult({ summary: "x".repeat(2_001) })),
      call("submit_task_result", taskResult()),
    ]);
    expect(parentResult).toMatchObject({
      status: "completed",
      task_status: "completed",
    });
    expect(mockModel.doStreamCalls).toHaveLength(2);
    expectSettledOnce();
  });

  it("allows only one correction before recovery takes over", async () => {
    const rejected = call(
      "submit_task_result",
      taskResult({ evidence_refs: [MISSING] }),
    );
    const { parentResult } = await start([
      rejected,
      rejected,
      text(JSON.stringify(taskResult())),
    ]);
    expect(mockModel.doStreamCalls[1].tools?.length).toBeGreaterThan(0);
    expect(mockModel.doStreamCalls[2].responseFormat?.type).toBe("json");
    expect(parentResult.task_status).toBe("completed");
  });

  it.each(["general", "security_task", "security_validation"])(
    "leaves a %s child room for its result after long reasoning",
    async (profile) => {
      const [toolName, result] =
        profile === "security_validation"
          ? ["submit_validation_result", validationResult()]
          : ["submit_task_result", taskResult()];
      const reasoningTokens = 10_000;
      const { parentResult, completedEvent } = await start(
        [
          // Reasoning and the answer share one output limit.
          ({ maxOutputTokens = 0 }) =>
            maxOutputTokens > reasoningTokens ? call(toolName, result) : [],
          [],
          [],
        ],
        { profile },
      );
      expect(parentResult.status).toBe("completed");
      expect(completedEvent?.result_recovery_count).toBe(0);
    },
  );

  it("reminds the child once, three steps before exploration ends", async () => {
    const reminders = (index: number) =>
      JSON.stringify(mockModel.doStreamCalls[index].prompt).split(
        "Exploration steps remaining",
      ).length - 1;
    const { parentResult } = await start([
      ...Array(47).fill(progress()),
      call("submit_task_result", taskResult()),
    ]);
    expect(parentResult.task_status).toBe("completed");
    expect([44, 45, 46, 47].map(reminders)).toEqual([0, 1, 1, 1]);
    expect(JSON.stringify(mockModel.doStreamCalls[45].prompt)).toContain(
      "including this one: 3.",
    );
  });

  it("keeps a truncated recovery answer sent beside an unavailable tool call", async () => {
    const answer = [
      ...text(JSON.stringify(taskResult()).slice(0, -45)),
      ...progress(),
    ];
    const { parentResult } = await start([
      ...Array(48).fill(progress()),
      answer,
      answer,
    ]);
    expect(parentResult).toMatchObject({
      status: "completed",
      task_status: "partial",
    });
    expect(parentResult.summary).toContain("open redirect on /login");
  });

  describe("outcomes that stay unchanged", () => {
    it("still fails when the child left nothing to hand over", async () => {
      const { finished } = await start([progress(), [], [], []]);
      expect(finished).toMatchObject({
        status: "failed",
        failureCode: "structured_result_recovery_exhausted",
      });
      expect(finished.structuredResult).toBeUndefined();
    });

    it("returns nothing once the run stopped accepting results", async () => {
      mockMarkFinalizing.mockResolvedValue("stale");
      const { finished } = await start([
        call("submit_task_result", taskResult()),
        text(JSON.stringify(taskResult())),
      ]);
      expect(finished).toMatchObject({
        status: "failed",
        failureCode: "structured_result_missing",
      });
      expect(finished.structuredResult).toBeUndefined();
      // The submission, its recovery and the stream end: no partial handover.
      expect(mockMarkFinalizing).toHaveBeenCalledTimes(3);
    });

    it("still reports the spend cap when recovery crosses it", async () => {
      const { finished } = await start([
        text("The login page has an open redirect."),
        () => {
          mockComputeCostDollars = 2;
          return text(JSON.stringify(taskResult({ evidence_refs: [MISSING] })));
        },
      ]);
      expect(finished).toMatchObject({
        status: "failed",
        failureCode: "spend_cap",
      });
      expect(finished.structuredResult).toBeUndefined();
    });

    it("still reports the free limit when recovery reaches it", async () => {
      mockFreeCost
        .mockResolvedValueOnce({ usedPoints: 0, limitPoints: 1 })
        .mockResolvedValue({ usedPoints: 1, limitPoints: 1 });
      const { finished } = await start(
        [
          text("The login page has an open redirect."),
          text(JSON.stringify(taskResult({ evidence_refs: [MISSING] }))),
        ],
        { subscription: "free" },
      );
      expect(finished).toMatchObject({
        status: "failed",
        failureCode: "free_monthly_cost_cap",
      });
      expect(finished.structuredResult).toBeUndefined();
    });

    it("still ends as canceled when the parent stops during recovery", async () => {
      const controller = new AbortController();
      const { finished } = await start(
        [
          text("The login page has an open redirect."),
          () => {
            controller.abort();
            return text(JSON.stringify(taskResult()));
          },
        ],
        { signal: controller.signal },
      );
      expect(finished).toMatchObject({
        status: "canceled",
        failureCode: "parent_or_user_canceled",
      });
      expect(finished.structuredResult).toBeUndefined();
    });

    it("still ends as timed out at the active limit", async () => {
      jest.useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] });
      try {
        const { finished } = await start([
          text("The login page has an open redirect."),
          () => {
            jest.advanceTimersByTime(16 * 60 * 1_000);
            return text(JSON.stringify(taskResult()));
          },
        ]);
        expect(finished).toMatchObject({
          status: "timed_out",
          failureCode: "active_time_limit",
        });
        expect(finished.structuredResult).toBeUndefined();
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
