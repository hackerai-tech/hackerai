import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import type { Id } from "../_generated/dataModel";

jest.mock("../lib/serviceFunctions", () => ({
  mutation: jest.fn((config: any) => config),
  internalMutation: jest.fn((config: any) => config),
  query: jest.fn((config: any) => config),
}));
jest.mock("convex/values", () => ({
  v: {
    id: jest.fn(() => "id"),
    null: jest.fn(() => "null"),
    string: jest.fn(() => "string"),
    number: jest.fn(() => "number"),
    optional: jest.fn(() => "optional"),
    object: jest.fn(() => "object"),
    union: jest.fn(() => "union"),
    array: jest.fn(() => "array"),
    boolean: jest.fn(() => "boolean"),
    literal: jest.fn(() => "literal"),
    any: jest.fn(() => "any"),
  },
  ConvexError: class ConvexError extends Error {
    data: any;
    constructor(data: any) {
      super(typeof data === "string" ? data : data.message);
      this.data = data;
      this.name = "ConvexError";
    }
  },
}));
jest.mock("../_generated/api", () => ({
  internal: {
    chats: {},
    messages: {},
    redisPubsub: {},
    s3Cleanup: {},
  },
}));
jest.mock("../fileAggregate", () => ({
  fileCountAggregate: {
    deleteIfExists: jest.fn<any>().mockResolvedValue(undefined),
  },
}));
jest.mock("../lib/utils", () => ({
  validateServiceKey: jest.fn(),
}));
jest.mock("convex/server", () => ({
  paginationOptsValidator: "paginationOptsValidator",
}));
jest.mock("../lib/suspensionGuards", () => ({
  CHAT_ACCESS_SUSPENDED_CODE: "CHAT_ACCESS_SUSPENDED",
  assertUserCanAccessChatHistory: jest.fn<any>().mockResolvedValue(undefined),
}));
jest.mock("../lib/sidebarChatAttention", () => ({
  getSidebarChatAttention: jest.fn(async (_ctx: unknown, chats: unknown[]) =>
    chats.map(() => ({})),
  ),
}));

const { getChatById, getChatStatusForBackend } =
  require("../chats") as typeof import("../chats");

function buildFullAgentChat() {
  return {
    _id: "chat-doc-1" as Id<"chats">,
    _creationTime: 1_700_000_000_000,
    id: "11111111-1111-4111-8111-111111111111",
    title: "Authorized Web Application Security Assessment",
    title_manually_edited: true,
    user_id: "user_01JTESTUSER000000000000000",
    finish_reason: "stop",
    last_run_finished_at: 1_700_000_010_000,
    active_trigger_run_id: "run_abcdefghijklmnopqrstuv",
    active_agent_approval_session_id: "sess_abcdefghijklmnopqrstuv",
    active_agent_approval_pending: true,
    active_agent_approval_request: {
      approvalId: "appr_1",
      toolCallId: "tool_1",
      sourceRunId: "run_child_1",
      sourceAgentId: "sub_1",
      sourceAgentName: "Recon Agent",
      operation: "terminal_execute" as const,
      target: "sqlmap -u https://target.example/api?id=1 --batch ".repeat(20),
      justification:
        "Verify parameterized query behavior on authorized lab ".repeat(15),
      prefixRule: ["sqlmap", "-u"],
      title: "Run terminal command",
      detail: "Full verbose command detail ".repeat(20),
      kind: "terminal" as const,
      createdAt: 1_700_000_005_000,
      autoReview: {
        verdict: "ask_user" as const,
        riskCategory: "destructive" as const,
        rationale: "Detailed auto-review rationale ".repeat(20),
        rolloutPhase: "enforce" as const,
      },
    },
    active_agent_user_wait: {
      runId: "run_abcdefghijklmnopqrstuv",
      toolCallId: "wait_1",
      tokenId: "wait_tok_123456789",
      status: "waiting" as const,
      replyId: "reply_1",
      replyHash: "sha256_abc",
      questions: Array.from({ length: 4 }, (_, i) => ({
        question: `Detailed user confirmation question #${i} `.repeat(10),
        header: `Q${i}`,
        options: [
          { label: "Option A", description: "Long description A ".repeat(10) },
          { label: "Option B", description: "Long description B ".repeat(10) },
        ],
      })),
    },
    agent_approval_grants: Array.from({ length: 80 }, (_, i) => ({
      kind: "terminal_command" as const,
      targetPrefix: `curl https://lab.example/api/v1/resource/${i}`,
      executable: "curl",
      argv: ["curl", "-i", `https://lab.example/api/v1/resource/${i}`],
    })),
    todos: Array.from({ length: 25 }, (_, i) => ({
      id: `todo-${i}`,
      content: `Verify security control #${i} across all endpoints`,
      status: "in_progress" as const,
      sourceMessageId: `msg-${i}`,
    })),
    objective_checkpoint: "checkpoint ".repeat(200),
    next_actions: {
      messageId: "msg-1",
      finishedAt: 1_700_000_010_000,
      consumed: false,
      batch: {
        batchId: "b1",
        messageId: "msg-1",
        mode: "agent" as const,
        suggestions: ["Continue verifying auth checks."],
      },
    },
    default_model_slug: "agent-long" as const,
    sandbox_type: "e2b",
    selected_model: "auto",
    update_time: 1_700_000_010_000,
    codex_thread_id: "legacy-thread",
  };
}

describe("getChatStatusForBackend", () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it("projects only status/ownership/run/wait-identity fields and cuts wire bytes by >95% vs getChatById", async () => {
    const fullDoc = buildFullAgentChat();
    const ctx = {
      db: {
        query: jest.fn().mockReturnValue({
          withIndex: jest.fn().mockReturnValue({
            first: jest.fn<any>().mockResolvedValue(fullDoc),
          }),
        }),
      },
    };

    const fullResult = await getChatById.handler(ctx as any, {
      serviceKey: "sk",
      id: fullDoc.id,
    });
    const statusResult = await getChatStatusForBackend.handler(ctx as any, {
      serviceKey: "sk",
      id: fullDoc.id,
    });

    expect(statusResult).toEqual({
      id: fullDoc.id,
      user_id: fullDoc.user_id,
      finish_reason: "stop",
      last_run_finished_at: 1_700_000_010_000,
      active_trigger_run_id: "run_abcdefghijklmnopqrstuv",
      active_agent_approval_session_id: "sess_abcdefghijklmnopqrstuv",
      active_agent_approval_pending: true,
      active_agent_approval_request: {
        approvalId: "appr_1",
        toolCallId: "tool_1",
        sourceRunId: "run_child_1",
        sourceAgentId: "sub_1",
      },
      active_agent_user_wait: {
        runId: "run_abcdefghijklmnopqrstuv",
        toolCallId: "wait_1",
        tokenId: "wait_tok_123456789",
        status: "waiting",
      },
      default_model_slug: "agent-long",
    });

    // Bulky fields are absent from the status projection
    expect(statusResult).not.toHaveProperty("todos");
    expect(statusResult).not.toHaveProperty("agent_approval_grants");
    expect(statusResult).not.toHaveProperty("objective_checkpoint");
    expect(statusResult).not.toHaveProperty("next_actions");
    expect(statusResult).not.toHaveProperty("title");

    const fullBytes = Buffer.byteLength(JSON.stringify(fullResult), "utf8");
    const statusBytes = Buffer.byteLength(JSON.stringify(statusResult), "utf8");
    expect(statusBytes).toBeLessThan(650);
    expect(1 - statusBytes / fullBytes).toBeGreaterThan(0.95);

    // Steady-state status poll (no pending approval/wait) stays under 350 bytes
    const steadyChat = {
      ...fullDoc,
      active_agent_approval_pending: undefined,
      active_agent_approval_request: undefined,
      active_agent_user_wait: undefined,
    };
    const steadyCtx = {
      db: {
        query: jest.fn().mockReturnValue({
          withIndex: jest.fn().mockReturnValue({
            first: jest.fn<any>().mockResolvedValue(steadyChat),
          }),
        }),
      },
    };
    const steadyResult = await getChatStatusForBackend.handler(
      steadyCtx as any,
      {
        serviceKey: "sk",
        id: fullDoc.id,
      },
    );
    expect(
      Buffer.byteLength(JSON.stringify(steadyResult), "utf8"),
    ).toBeLessThan(350);
  });

  it("returns null when chat does not exist", async () => {
    const ctx = {
      db: {
        query: jest.fn().mockReturnValue({
          withIndex: jest.fn().mockReturnValue({
            first: jest.fn<any>().mockResolvedValue(null),
          }),
        }),
      },
    };
    await expect(
      getChatStatusForBackend.handler(ctx as any, {
        serviceKey: "sk",
        id: "missing",
      }),
    ).resolves.toBeNull();
  });
});
