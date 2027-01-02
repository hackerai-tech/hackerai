/** @jest-environment node */
jest.mock("server-only", () => ({}));

const mockTrigger = jest.fn();
jest.mock("@trigger.dev/sdk", () => ({
  idempotencyKeys: { create: jest.fn(async () => "idem-key") },
  tasks: { trigger: (...args: unknown[]) => mockTrigger(...args) },
  logger: { error: jest.fn(), warn: jest.fn(), info: jest.fn() },
  wait: { for: jest.fn() },
}));
const mockMutation = jest.fn();
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({
    mutation: (...args: unknown[]) => mockMutation(...args),
  }),
  getConvexUrl: () => "https://convex.test",
}));
const mockGetReport = jest.fn();
jest.mock("@/lib/db/actions", () => ({
  getReport: (...args: unknown[]) => mockGetReport(...args),
}));
const mockGetSandbox = jest.fn(async () => ({ sandbox: {} }));
jest.mock("@/lib/ai/tools/utils/sandbox-fallback", () => ({
  getSandboxWithFallbackGuard: (...args: unknown[]) => mockGetSandbox(...args),
}));
jest.mock("@/lib/ai/subagents/sandbox-identity", () => ({
  getSubagentSandboxIdentity: () => "e2b:sbx_1",
}));
const mockEvent = jest.fn();
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: (...args: unknown[]) => mockEvent(...args) },
}));
jest.mock("@/lib/analytics/subagents", () => ({
  captureSubagentLifecycleEvent: jest.fn(),
  captureSubagentTerminalOutcome: jest.fn(),
}));

import type { UIMessage } from "ai";
import { SUBAGENT_PAID_TEXT_MODEL } from "@/lib/ai/subagents/model-routing";
import { findingFollowupPrompt } from "@/lib/findings/followup";
import { createCheckFindingIndependently } from "../check-finding-independently";
import {
  currentUserRequest,
  findingCheckUserScope,
  startFindingCheck,
} from "../finding-check";

const SCOPE = "Test app.example.test only. Do not touch /admin.";
const report = {
  finding_id: "finding-1",
  title: "Invoice IDOR",
  target: "https://app.example.test",
  endpoint: "/invoices?id=PAYLOAD-VALUE",
  method: "GET",
  cwe: "CWE-639",
  severity: "high",
  updated_at: 100,
  confidence: "CONFIDENCE-VALUE",
  description: "DESCRIPTION-VALUE",
  impact: "IMPACT-VALUE",
  assumptions: "ASSUMPTIONS-VALUE",
  technical_analysis: "ANALYSIS-VALUE",
  poc_description: "POC-VALUE",
  poc_script_code: "SCRIPT-VALUE",
  evidence: "EVIDENCE-VALUE",
  evidence_refs: ["/tmp/REFS-VALUE"],
  cvss_breakdown: { privileges_required: "L", user_interaction: "N" },
};
const setup = (preference = "e2b", context: Record<string, unknown> = {}) => {
  const write = jest.fn();
  return {
    write,
    context: {
      userID: "user-1",
      chatId: "chat-1",
      triggerRunId: "run-1",
      assistantMessageId: "message-1",
      writer: { write },
      sandboxManager: { getEffectivePreference: () => preference },
      ...context,
    } as any,
  };
};
const onBeforeReserve = jest.fn();
const config = {
  permissionMode: "full_access",
  subscription: "pro",
  billingPolicy: "included_or_extra",
  // The parent runs a far more expensive model than a check may use.
  parentModel: "model-opus",
  parentSelectedModel: "hackerai-max",
  onBeforeReserve,
} as any;
const request = {
  findingId: "finding-1",
  origin: "automatic" as const,
  toolCallId: "tool-1",
  userScope: SCOPE as string | undefined,
  currentRequest: SCOPE,
};

beforeEach(() => {
  jest.resetAllMocks();
  mockGetSandbox.mockResolvedValue({ sandbox: {} });
  mockGetReport.mockResolvedValue({ success: true, report });
  mockMutation.mockResolvedValue({
    outcome: "created",
    subagentId: "sa_1",
    status: "queued",
  });
  mockTrigger.mockResolvedValue({ id: "child-run" });
});

describe("startFindingCheck", () => {
  it("starts a linked validator on the paid model with the user's scope and none of the first Agent's proof", async () => {
    const { context, write } = setup();
    await expect(
      startFindingCheck(
        context,
        { ...config, autoReviewHistoryChars: 17 },
        request,
      ),
    ).resolves.toMatchObject({ started: true });

    const args = mockMutation.mock.calls[0][1];
    expect(args).toMatchObject({
      autoReviewHistoryChars: 17,
      profile: "security_validation",
      inheritContext: false,
      contextRefs: [],
      parentTriggerRunId: "run-1",
      parentToolCallId: "tool-1",
      selectedModel: SUBAGENT_PAID_TEXT_MODEL,
      findingCheck: {
        findingId: "finding-1",
        origin: "automatic",
        expectedUpdatedAt: 100,
      },
    });
    expect(args).not.toHaveProperty("selectedModelOverride");
    expect(args.objective).toContain(SCOPE);
    expect(args.objective).toContain("Invoice IDOR");
    expect(JSON.stringify(args)).not.toMatch(/[A-Z]+-VALUE/);
    expect(mockTrigger.mock.calls[0][1]).toMatchObject({ subagentId: "sa_1" });
    expect(mockTrigger.mock.calls[0][1]).not.toHaveProperty(
      "selectedModelOverride",
    );
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ event: "started" }),
      }),
    );
  });

  it("starts nothing when the reservation refuses, and reports the reason without content", async () => {
    mockMutation.mockResolvedValue({
      outcome: "check_refused",
      reason: "run_limit",
    });
    const { context, write } = setup();
    await expect(startFindingCheck(context, config, request)).resolves.toEqual({
      started: false,
      reason: "run_limit",
    });
    expect(mockTrigger).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(mockEvent).toHaveBeenCalledWith(
      "finding_independent_check_requested",
      {
        userId: "user-1",
        parent_trigger_run_id: "run-1",
        origin: "automatic",
        outcome: "run_limit",
      },
    );
  });

  it.each<[string, () => any, Partial<typeof request>]>([
    ["scope_unavailable", () => setup().context, { userScope: undefined }],
    ["cloud_only", () => setup("desktop").context, {}],
    [
      "durable_run_required",
      () => setup("e2b", { triggerRunId: undefined }).context,
      {},
    ],
  ])("refuses with %s before reserving", async (reason, context, change) => {
    await expect(
      startFindingCheck(context(), config, { ...request, ...change }),
    ).resolves.toEqual({ started: false, reason });
    expect(mockMutation).not.toHaveBeenCalled();
  });

  const asked = findingFollowupPrompt(
    { finding_id: "finding-1", updated_at: 100 },
    "check",
  );

  it("runs the check the user asked for in a local run, still without the first Agent's proof", async () => {
    await expect(
      startFindingCheck(setup("desktop").context, config, {
        ...request,
        origin: "on_demand",
        userScope: `${SCOPE}\n\n${asked}`,
        currentRequest: asked,
      }),
    ).resolves.toMatchObject({ started: true });
    const args = mockMutation.mock.calls[0][1];
    expect(args.findingCheck.origin).toBe("on_demand");
    expect(args.objective).toContain(SCOPE);
    expect(JSON.stringify(args)).not.toMatch(/[A-Z]+-VALUE/);
  });

  it.each([
    ["the user asked for nothing", SCOPE],
    [
      "the user asked for another finding",
      asked.replaceAll("finding-1", "finding-10"),
    ],
    [
      "the user asked to retest this finding",
      findingFollowupPrompt(
        { finding_id: "finding-1", updated_at: 100 },
        "retest",
      ),
    ],
  ])("spends nothing on demand when %s", async (_name, currentRequest) => {
    await expect(
      startFindingCheck(setup().context, config, {
        ...request,
        origin: "on_demand",
        currentRequest,
      }),
    ).resolves.toEqual({ started: false, reason: "not_requested" });
    expect(onBeforeReserve).not.toHaveBeenCalled();
    expect(mockMutation).not.toHaveBeenCalled();
  });

  it("fails the reservation when the worker cannot start", async () => {
    mockTrigger.mockRejectedValue(new Error("down"));
    await expect(
      startFindingCheck(setup().context, config, request),
    ).resolves.toEqual({ started: false, reason: "child_trigger_failed" });
    expect(mockMutation.mock.calls[1][1]).toMatchObject({
      subagentId: "sa_1",
      failureCode: "child_trigger_failed",
    });
  });

  it("never retries without the check link when an older backend rejects it", async () => {
    mockMutation.mockRejectedValue(
      new Error("ArgumentValidationError: extra field `findingCheck`"),
    );
    await expect(
      startFindingCheck(setup().context, config, request),
    ).rejects.toThrow("findingCheck");
    expect(mockMutation).toHaveBeenCalledTimes(1);
  });

  it("refuses free plan, ask_approval automatic checks, and aborted signals before booting a sandbox", async () => {
    await expect(
      startFindingCheck(
        setup().context,
        { ...config, subscription: "free" },
        request,
      ),
    ).resolves.toEqual({ started: false, reason: "free_plan" });
    await expect(
      startFindingCheck(
        setup().context,
        { ...config, permissionMode: "ask_approval" },
        request,
      ),
    ).resolves.toEqual({ started: false, reason: "ask_approval" });
    const controller = new AbortController();
    controller.abort();
    await expect(
      startFindingCheck(setup().context, config, {
        ...request,
        abortSignal: controller.signal,
      }),
    ).resolves.toEqual({ started: false, reason: "aborted" });
    expect(mockGetReport).not.toHaveBeenCalled();
    expect(mockGetSandbox).not.toHaveBeenCalled();
    expect(mockMutation).not.toHaveBeenCalled();
  });

  it("reserves nothing when the run stops while the user's messages are read", async () => {
    const controller = new AbortController();
    await expect(
      startFindingCheck(
        setup().context,
        {
          ...config,
          readAutoReviewAuthorizationContext: async () => {
            controller.abort();
            return { text: "Test app.example.test.", complete: true };
          },
        },
        { ...request, abortSignal: controller.signal },
      ),
    ).resolves.toEqual({ started: false, reason: "aborted" });
    expect(mockMutation).not.toHaveBeenCalled();
  });

  it("refuses a retried reservation whose existing check already ended, and preserves running status", async () => {
    mockMutation.mockResolvedValueOnce({
      outcome: "existing",
      subagentId: "sa_done",
      status: "completed",
      triggerRunId: "child-run",
    });
    const first = setup();
    await expect(
      startFindingCheck(first.context, config, request),
    ).resolves.toEqual({ started: false, reason: "completed" });
    expect(first.write).not.toHaveBeenCalled();

    mockMutation.mockResolvedValueOnce({
      outcome: "existing",
      subagentId: "sa_live",
      status: "running",
      triggerRunId: "child-run",
    });
    const second = setup();
    await expect(
      startFindingCheck(second.context, config, request),
    ).resolves.toMatchObject({ started: true });
    expect(second.write).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "running" }),
      }),
    );
  });

  it("calls onBeforeReserve before reserving, even if the reservation reply is lost", async () => {
    const order: string[] = [];
    const before = jest.fn(() => {
      order.push("onBeforeReserve");
    });
    mockMutation.mockImplementationOnce(async () => {
      order.push("reserveSubagent");
      throw new Error("fetch failed");
    });

    await expect(
      startFindingCheck(
        setup().context,
        { ...config, onBeforeReserve: before },
        request,
      ),
    ).rejects.toThrow("fetch failed");
    expect(order).toEqual(["onBeforeReserve", "reserveSubagent"]);
  });

  it("does not call onBeforeReserve when refusing before reservation", async () => {
    await expect(
      startFindingCheck(setup().context, config, {
        ...request,
        userScope: undefined,
      }),
    ).resolves.toEqual({ started: false, reason: "scope_unavailable" });
    mockGetReport.mockResolvedValueOnce({ success: false });
    await expect(
      startFindingCheck(setup().context, config, request),
    ).resolves.toEqual({ started: false, reason: "finding_missing" });
    expect(onBeforeReserve).not.toHaveBeenCalled();
    expect(mockMutation).not.toHaveBeenCalled();
  });
});

describe("a check asked for in one turn", () => {
  const asked = findingFollowupPrompt(
    { finding_id: "finding-1", updated_at: 100 },
    "check",
  );
  const says = (role: "user" | "assistant", ...parts: unknown[]) =>
    ({ id: "m", role, parts }) as UIMessage;
  const text = (value: string) => ({ type: "text", text: value });
  const start = (messages: UIMessage[], followUps: string[] = []) =>
    startFindingCheck(setup().context, config, {
      ...request,
      origin: "on_demand",
      userScope: findingCheckUserScope(messages, followUps),
      currentRequest: currentUserRequest(messages, followUps),
    });

  it("starts in that turn, with the scope of the whole chat", async () => {
    await expect(
      start([
        says("user", text(SCOPE)),
        says("assistant", text("Found one.")),
        says("user", text(asked)),
      ]),
    ).resolves.toMatchObject({ started: true });
    expect(mockMutation.mock.calls[0][1].objective).toContain(SCOPE);
  });

  it("starts when the user asks while the run is working", async () => {
    await expect(
      start([says("user", text(SCOPE))], [asked]),
    ).resolves.toMatchObject({ started: true });
  });

  it.each<[string, UIMessage[]]>([
    [
      "a message",
      [
        says("user", text(SCOPE)),
        says("user", text(asked)),
        says("assistant", text("Checked.")),
      ],
    ],
    [
      "a message sent while that run worked",
      [
        says("user", text(SCOPE)),
        says("assistant", {
          type: "data-agent-steer",
          id: "s1",
          data: { id: "s1", text: asked },
        }),
      ],
    ],
    [
      "a reply to that run",
      [
        says("user", text(SCOPE)),
        says("assistant", {
          type: "tool-wait_for_user",
          output: { reply: asked },
        }),
      ],
    ],
  ])("cannot be started again in a later turn: %s", async (_name, earlier) => {
    const messages = [...earlier, says("user", text("Now test /profile"))];
    // The earlier request is still part of the validator's scope.
    expect(findingCheckUserScope(messages, [])).toContain(asked);
    await expect(start(messages, ["Keep going"])).resolves.toEqual({
      started: false,
      reason: "not_requested",
    });
    expect(mockMutation).not.toHaveBeenCalled();
  });
});

it("does not read a goal's automatic continuation as a new request", () => {
  // Written by the server, with the goal's own text in it.
  const continuation = {
    id: "goal-continue:run-2",
    role: "user",
    parts: [{ type: "text", text: "Goal: check finding-1" }],
  } as UIMessage;
  const autoContinue = {
    id: "auto-run-3",
    role: "user",
    metadata: { isAutoContinue: true },
    parts: [{ type: "text", text: "Goal: check finding-1" }],
  } as unknown as UIMessage;
  expect(currentUserRequest([continuation], [])).toBe("");
  expect(currentUserRequest([autoContinue], [])).toBe("");
  expect(currentUserRequest([continuation], ["Check it"])).toBe("Check it");
  // On a local automatic continuation, the hidden continuation message is
  // omitted from backend history, leaving the previous user turn last.
  const previousTurn = {
    id: "user-prev",
    role: "user",
    parts: [{ type: "text", text: "Check finding-1" }],
  } as UIMessage;
  expect(
    currentUserRequest([previousTurn], [], { isAutomaticContinuation: true }),
  ).toBe("");
  expect(
    currentUserRequest([previousTurn], ["Check it now"], {
      isAutomaticContinuation: true,
    }),
  ).toBe("Check it now");
});

describe("check_finding_independently", () => {
  const call = (start: jest.Mock) =>
    (createCheckFindingIndependently(setup().context, start) as any).execute(
      { finding_id: "finding-1" },
      { toolCallId: "tool-9" },
    );

  it("starts a check of the named finding and tells the Agent to wait for it", async () => {
    const start = jest.fn(async () => ({ started: true, agentId: "agent-1" }));
    await expect(call(start)).resolves.toMatchObject({
      success: true,
      agent_id: "agent-1",
    });
    expect(start).toHaveBeenCalledWith(expect.anything(), {
      findingId: "finding-1",
      toolCallId: "tool-9",
    });
  });

  it.each([
    ["already_checking", { started: false, reason: "already_checking" }],
    [
      "already_checked_in_run",
      { started: false, reason: "already_checked_in_run" },
    ],
    ["constructor", { started: false, reason: "constructor" }],
    ["unavailable", new Error("PRIVATE DETAIL")],
  ])("reports %s without claiming a check ran", async (error, result) => {
    const start = jest.fn(async () => {
      if (result instanceof Error) throw result;
      return result;
    });
    const output = await call(start);
    expect(output).toMatchObject({ success: false, error });
    expect(JSON.stringify(output)).not.toContain("PRIVATE DETAIL");
  });
});

describe("findingCheckUserScope", () => {
  const user = (...parts: unknown[]) =>
    ({ id: "u", role: "user", parts }) as UIMessage;
  const text = (value: string) => ({ type: "text", text: value });
  const assistant = (...parts: unknown[]) =>
    ({ id: "a", role: "assistant", parts }) as UIMessage;

  it("keeps every instruction the user gave, in any form, and nothing the Agent wrote", () => {
    const scope = findingCheckUserScope(
      [
        user(text(SCOPE)),
        assistant(
          text("AGENT TEXT"),
          {
            type: "data-agent-steer",
            id: "s1",
            data: { id: "s1", text: "Skip /billing" },
          },
          {
            type: "tool-wait_for_user",
            output: { reply: "Use staging", note: "AGENT NOTE" },
          },
        ),
      ],
      ["Stop testing /exports"],
    );
    for (const part of [SCOPE, "Skip /billing", "Use staging", "/exports"])
      expect(scope).toContain(part);
    expect(scope).not.toContain("AGENT");
  });

  it.each<[string, UIMessage[]]>([
    ["no user text", [assistant(text("hello"))]],
    [
      "history was summarized",
      [
        user(text("<context_summary>\nsummary\n</context_summary>")),
        user(text(SCOPE)),
      ],
    ],
    [
      "a document is attached",
      [user(text(SCOPE), { type: "file", mediaType: "application/pdf" })],
    ],
    ["a message is cut", [user(text(SCOPE)), user(text("x".repeat(20_000)))]],
  ])("has no scope when %s", (_name, messages) => {
    expect(findingCheckUserScope(messages, [])).toBeUndefined();
  });

  it("accepts a screenshot next to the request", () => {
    expect(
      findingCheckUserScope(
        [user(text(SCOPE), { type: "file", mediaType: "image/png" })],
        [],
      ),
    ).toBe(SCOPE);
  });

  it("fails closed when chat history was truncated or a wait_for_user output was compacted", () => {
    expect(
      findingCheckUserScope([user(text(SCOPE))], [], {
        historyTruncated: true,
      }),
    ).toBeUndefined();
    expect(
      findingCheckUserScope(
        [
          user(text(SCOPE)),
          assistant({
            type: "tool-wait_for_user",
            state: "output-available",
            output: "[Tool: wait_for_user completed]",
          }),
        ],
        [],
      ),
    ).toBeUndefined();
  });

  it("excludes server-generated goal continuation messages from userScope", () => {
    const scope = findingCheckUserScope(
      [
        user(text(SCOPE)),
        {
          id: "goal-continue:run-1",
          role: "user",
          parts: [
            text("Continue from existing progress; do not repeat writes"),
          ],
        } as UIMessage,
        {
          id: "auto-1",
          role: "user",
          metadata: { isAutoContinue: true },
          parts: [text("AUTO CONTINUATION TEXT")],
        } as unknown as UIMessage,
      ],
      [],
    );
    expect(scope).toBe(SCOPE);
    expect(scope).not.toContain("Continue from existing progress");
    expect(scope).not.toContain("AUTO CONTINUATION TEXT");
  });
});
