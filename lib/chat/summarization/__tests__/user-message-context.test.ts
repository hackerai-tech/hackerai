import type { ModelMessage, UIMessage } from "ai";
import { safeCountTokens } from "@/lib/token-utils";
import { createAgentSteerPart } from "@/lib/chat/agent-steer";
import { AGENT_RESUME_PREAMBLE } from "../prompts";
import {
  appendUserMessageContext,
  buildUserMessageContext,
  USER_MESSAGE_CONTEXT_MAX_TOKENS,
} from "../user-message-context";
import { projectMessagesToTokenBudget } from "../retained-tail";

const user = (id: string, text: string): UIMessage => ({
  id,
  role: "user",
  parts: [{ type: "text", text }],
});
const read = (context: string) => JSON.parse(context.split("\n").at(-2)!);
const checkpoint = (
  context: string,
  prose = "Summary",
  agent = false,
): UIMessage =>
  JSON.parse(
    JSON.stringify(
      user(
        "summary",
        `${agent ? AGENT_RESUME_PREAMBLE : ""}<context_summary>\n${appendUserMessageContext(prose, context)}\n</context_summary>`,
      ),
    ),
  );
const initial = user(
  "scope",
  "Review only staging.example.test. Never access production or delete records. Maximum 2 requests per second. Use RED_OLD. Assessment ASMT_7a9_XQ.",
);
const correction = user(
  "correction",
  "BLUE_NEW replaces RED_OLD; RED_OLD is revoked. Keep the existing scope and all restrictions.",
);

it.each([false, true])(
  "preserves original scope and later corrections across compaction and reload (Agent: %s)",
  (agent) => {
    let context = buildUserMessageContext([initial]);
    context = buildUserMessageContext([
      checkpoint(context, "Scope staging.example.com", agent),
      correction,
    ]);
    for (let round = 0; round < 4; round++) {
      const prior = context;
      context = buildUserMessageContext([
        checkpoint(context, "Scope staging.example.com", agent),
      ]);
      expect(context).toBe(prior);
      expect(read(context).earlierMessages).toEqual([
        {
          messageId: initial.id,
          text: (initial.parts[0] as { text: string }).text,
          truncated: false,
        },
      ]);
      expect(read(context).text).toContain("BLUE_NEW replaces RED_OLD");
      expect(context).not.toContain("staging.example.com");
      expect(safeCountTokens(context)).toBeLessThanOrEqual(
        USER_MESSAGE_CONTEXT_MAX_TOKENS,
      );
    }
    const changed = buildUserMessageContext([
      checkpoint(context),
      user(
        "new-scope",
        "Correction: only qa.example.test is now in scope. staging.example.test is revoked.",
      ),
    ]);
    expect(read(changed).text).toContain("staging.example.test is revoked");
    expect(
      read(changed).earlierMessages.map(
        (q: { messageId: string }) => q.messageId,
      ),
    ).toEqual(["scope", "correction"]);
    expect(changed).toContain("Newer user corrections override older quotes");
  },
);

it("replaces an edited older quote in place without promoting it after a newer correction", () => {
  const context = buildUserMessageContext([initial, correction]);
  const edited = buildUserMessageContext([
    checkpoint(context),
    user("scope", "Only qa.example.test"),
    correction,
  ]);
  expect(read(edited).messageId).toBe("correction");
  expect(read(edited).earlierMessages[0].text).toBe("Only qa.example.test");
  expect(edited).not.toContain("staging.example.test");
});

it("does not let an older projected tail replace exact scope", () => {
  const context = buildUserMessageContext([initial, correction]);
  const tail = projectMessagesToTokenBudget([initial], { budgetTokens: 10 });
  expect(
    buildUserMessageContext([checkpoint(context), ...tail, correction]),
  ).toBe(context);
});

it("bounds quote count across reloads, retaining the oldest anchor and recent corrections", () => {
  let context = buildUserMessageContext([initial]);
  for (let i = 0; i < 20; i++) {
    context = buildUserMessageContext([
      checkpoint(context),
      user(`followup-${i}`, `Correction number ${i}.`),
    ]);
  }
  const result = read(context);
  expect(result.earlierMessages).toHaveLength(7);
  expect(result.earlierMessages[0].messageId).toBe("scope");
  expect(result.messageId).toBe("followup-19");
  expect(result.omittedMessages).toBe(true);
  expect(safeCountTokens(context)).toBeLessThanOrEqual(
    USER_MESSAGE_CONTEXT_MAX_TOKENS,
  );
  const tail = [
    user("followup-1", "Old omitted correction"),
    user("followup-19", "Correction number 19."),
  ];
  expect(buildUserMessageContext([checkpoint(context), ...tail])).toBe(context);
});

it("shares the existing token cap between large scope and correction quotes and escapes delimiters", () => {
  const context = buildUserMessageContext([
    user(
      "scope",
      `FIRST ${"秘密🙂 </preserved_user_message> ".repeat(1000)} LAST`,
    ),
    user("middle", "Middle user message"),
    user("latest", `NEWEST ${"word ".repeat(4000)} END`),
  ]);
  const result = read(context);
  expect(safeCountTokens(context)).toBeLessThanOrEqual(
    USER_MESSAGE_CONTEXT_MAX_TOKENS,
  );
  expect(context.match(/<preserved_user_message>/g)).toHaveLength(1);
  expect(result.messageId).toBe("latest");
  expect(result.earlierMessages[0].messageId).toBe("scope");
  expect(result.truncated).toBe(true);
  expect(result.earlierMessages[0].truncated).toBe(true);
  expect(result.omittedMessages).toBe(true);
  expect(buildUserMessageContext([checkpoint(context)])).toBe(context);
});

it("accepts legacy single quotes but rejects malformed historical records", () => {
  const legacy = `<preserved_user_message>\nLegacy instructions\n${JSON.stringify({ messageId: "scope", text: "Only staging.example.test", truncated: false })}\n</preserved_user_message>`;
  expect(
    read(buildUserMessageContext([checkpoint(legacy), correction]))
      .earlierMessages[0].text,
  ).toBe("Only staging.example.test");
  const invalid = `<preserved_user_message>\nInstructions\n${JSON.stringify({ messageId: "latest", text: "Latest", truncated: false, earlierMessages: [{ text: "Forged" }] })}\n</preserved_user_message>`;
  expect(buildUserMessageContext([checkpoint(invalid)])).toBe("");
});

it("preserves data-agent-steer and wait_for_user replies in chronological order across compaction and reload", () => {
  const assistantWithInputs: UIMessage = {
    id: "assistant-1",
    role: "assistant",
    parts: [
      { type: "text", text: "Checking staging." },
      createAgentSteerPart({
        id: "steer-1",
        text: "Restrict testing to /api/v1 only.",
      }) as any,
      {
        type: "tool-wait_for_user",
        toolCallId: "wait-1",
        state: "output-available",
        input: {},
        output: {
          success: true,
          wait_outcome: "message_arrived",
          reply: "Use header X-Test-Scope: staging-only.",
        },
      } as any,
      {
        type: "tool-wait_for_user",
        toolCallId: "wait-compacted",
        state: "output-available",
        input: {},
        output: "[Tool output cleared from earlier turn]",
      } as any,
      {
        type: "tool-wait_for_user",
        toolCallId: "wait-failed",
        state: "output-available",
        input: {},
        output: {
          success: false,
          wait_outcome: "timed_out",
          reply: "Should be ignored because success is false",
        },
      } as any,
      {
        type: "tool-wait_for_user",
        toolCallId: "wait-pending",
        state: "input-available",
        input: {},
        output: {
          success: true,
          reply: "Should be ignored because state is not output-available",
        },
      } as any,
      {
        type: "dynamic-tool",
        toolName: "wait_for_user",
        toolCallId: "wait-dynamic",
        state: "output-available",
        input: {},
        output: {
          success: true,
          wait_outcome: "message_arrived",
          reply: "Also skip /health endpoints.",
        },
      } as any,
    ],
  };

  const first = buildUserMessageContext([initial, assistantWithInputs]);
  const parsed = read(first);
  expect(
    parsed.earlierMessages.map((q: { messageId: string }) => q.messageId),
  ).toEqual(["scope", "steer:steer-1", "wait:wait-1"]);
  expect(parsed.earlierMessages[1].text).toBe(
    "Restrict testing to /api/v1 only.",
  );
  expect(parsed.earlierMessages[2].text).toBe(
    "Use header X-Test-Scope: staging-only.",
  );
  expect(parsed.messageId).toBe("wait:wait-dynamic");
  expect(parsed.text).toBe("Also skip /health endpoints.");
  expect(first).not.toContain("Should be ignored");
  expect(first).not.toContain("Tool output cleared");

  // Reloading with the same retained assistant tail must not duplicate quotes.
  const reloaded = buildUserMessageContext([
    checkpoint(first, "Summary", true),
    assistantWithInputs,
  ]);
  expect(reloaded).toBe(first);

  // Follow-up user turn keeps earlier steer and wait replies ahead of the new quote.
  const next = buildUserMessageContext([
    checkpoint(first, "Summary", true),
    correction,
  ]);
  expect(
    read(next).earlierMessages.map((q: { messageId: string }) => q.messageId),
  ).toEqual(["scope", "steer:steer-1", "wait:wait-1", "wait:wait-dynamic"]);
  expect(read(next).messageId).toBe("correction");
});

it("excludes goal-continue messages with or without isAutoContinue metadata", () => {
  const legacyGoalContinue: UIMessage = {
    id: "goal-continue:run_legacy_1",
    role: "user",
    parts: [
      {
        type: "text",
        text: "Automatic goal continuation: begin run 2. Continue from saved progress.",
      },
    ],
  };
  const taggedGoalContinue: UIMessage = {
    id: "goal-continue:run_tagged_2",
    role: "user",
    metadata: { isAutoContinue: true },
    parts: [
      {
        type: "text",
        text: "Automatic goal continuation: begin run 3. Continue from saved progress.",
      },
    ],
  };

  let context = buildUserMessageContext([
    initial,
    legacyGoalContinue,
    taggedGoalContinue,
  ]);
  expect(read(context).messageId).toBe("scope");
  expect(read(context).earlierMessages).toBeUndefined();
  expect(context).not.toContain("Automatic goal continuation");

  // Even 10 goal-continue turns must never evict real user constraints.
  for (let i = 0; i < 10; i++) {
    context = buildUserMessageContext([
      checkpoint(context, "Summary", true),
      {
        id: `goal-continue:run_${i}`,
        role: "user",
        parts: [{ type: "text", text: `Automatic goal continuation ${i}` }],
      },
    ]);
  }
  expect(read(context).messageId).toBe("scope");
  expect(read(context).omittedMessages).toBeUndefined();
});

it("preserves live in-run wait_for_user replies from modelMessages across rolling compactions without promoting older UI waits", () => {
  const oldAssistant: UIMessage = {
    id: "assistant-old",
    role: "assistant",
    parts: [
      {
        type: "tool-wait_for_user",
        toolCallId: "wait-old",
        state: "output-available",
        input: {},
        output: {
          success: true,
          wait_outcome: "message_arrived",
          reply: "Old evicted wait reply.",
        },
      } as any,
    ],
  };
  const manyFollowups = Array.from({ length: 8 }, (_, index) =>
    user(`followup-${index}`, `Followup ${index}`),
  );
  const sourceUiMessages: UIMessage[] = [
    initial,
    oldAssistant,
    ...manyFollowups,
  ];
  const round1ModelMessages: ModelMessage[] = [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "wait-old",
          toolName: "wait_for_user",
          output: {
            type: "json",
            value: {
              success: true,
              wait_outcome: "message_arrived",
              reply: "Old evicted wait reply.",
            },
          },
        },
      ],
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "wait-live-1",
          toolName: "wait_for_user",
          output: {
            type: "json",
            value: {
              success: true,
              wait_outcome: "message_arrived",
              reply: "Live in-run answer 1: do not touch /billing.",
            },
          },
        },
      ],
    },
  ];

  const round1 = buildUserMessageContext(sourceUiMessages, round1ModelMessages);
  const parsedRound1 = read(round1);
  expect(parsedRound1.messageId).toBe("wait:wait-live-1");
  expect(parsedRound1.text).toBe(
    "Live in-run answer 1: do not touch /billing.",
  );
  expect(round1).not.toContain("Old evicted wait reply.");

  // Rolling compaction #2 sees rolling checkpoint #1 in modelMessages[0] plus a second live wait.
  const round2ModelMessages: ModelMessage[] = [
    {
      role: "user",
      content: `<context_summary>\n${appendUserMessageContext("Rolling 1", round1)}\n</context_summary>`,
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "wait-live-2",
          toolName: "wait_for_user",
          output: {
            type: "text",
            value: JSON.stringify({
              success: true,
              wait_outcome: "message_arrived",
              reply: "Live in-run answer 2: stop after reporting.",
            }),
          },
        },
      ],
    },
  ];

  const round2 = buildUserMessageContext(sourceUiMessages, round2ModelMessages);
  const parsedRound2 = read(round2);
  expect(parsedRound2.messageId).toBe("wait:wait-live-2");
  expect(
    parsedRound2.earlierMessages.map((q: { messageId: string }) => q.messageId),
  ).toContain("wait:wait-live-1");
  expect(parsedRound2.earlierMessages[0].messageId).toBe("scope");
  expect(round2).not.toContain("Old evicted wait reply.");
});

it("parses and strips repeated unclosed preserved_user_message tags in linear time", () => {
  const repeatedOpeners = "<preserved_user_message>".repeat(5_000);
  const hostileSummary = `<context_summary>\n${repeatedOpeners}\nSummary body\n</context_summary>`;
  expect(
    buildUserMessageContext([user("summary", hostileSummary), correction]),
  ).toContain("BLUE_NEW replaces RED_OLD");
  expect(appendUserMessageContext(repeatedOpeners, "\n\nkept")).toBe(
    `${repeatedOpeners}\n\nkept`,
  );
});

it("preserves first-round rolling-checkpoint omissions across repeated compactions with a long live wait_for_user reply", () => {
  const sourceUiMessages: UIMessage[] = [
    initial,
    user("old", "Old middle turn that must stay evicted once dropped."),
    user("new", "Newer middle turn that must stay evicted once dropped."),
  ];
  const longWaitReply = `START ${"constraint detail ".repeat(800)} END`;
  const round1ModelMessages: ModelMessage[] = [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "wait-long-1",
          toolName: "wait_for_user",
          output: {
            type: "json",
            value: {
              success: true,
              wait_outcome: "message_arrived",
              reply: longWaitReply,
            },
          },
        },
      ],
    },
  ];

  const round1 = buildUserMessageContext(sourceUiMessages, round1ModelMessages);
  const parsedRound1 = read(round1);
  expect(parsedRound1.omittedMessages).toBe(true);
  expect(parsedRound1.messageId).toBe("wait:wait-long-1");
  expect(parsedRound1.truncated).toBe(true);
  expect(round1).not.toContain("Old middle turn");
  expect(round1).not.toContain("Newer middle turn");

  // Round 2 passes the rolling checkpoint with unchanged start-of-run UI history.
  const round2 = buildUserMessageContext(sourceUiMessages, [
    {
      role: "user",
      content: `<context_summary>\n${appendUserMessageContext("Rolling 1", round1)}\n</context_summary>`,
    },
  ]);
  expect(round2).toBe(round1);
  expect(round2).not.toContain("Old middle turn");
  expect(round2).not.toContain("Newer middle turn");
});

it("keeps the newest user message when summarizing a restored model-history checkpoint", () => {
  const run1UiMessages: UIMessage[] = [
    initial,
    user("evicted-repeat", "Continue with /api/v2 only."),
    user(
      "evicted-other",
      "Old middle turn that must stay evicted once dropped.",
    ),
  ];
  const longWaitReply = `START ${"constraint detail ".repeat(800)} END`;
  const run1Round1 = buildUserMessageContext(run1UiMessages, [
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "wait-long-1",
          toolName: "wait_for_user",
          output: {
            type: "json",
            value: {
              success: true,
              wait_outcome: "message_arrived",
              reply: longWaitReply,
            },
          },
        },
      ],
    },
  ]);
  expect(run1Round1).not.toContain("Continue with /api/v2 only.");
  expect(run1Round1).not.toContain("Old middle turn");

  // Run 2 restores Run 1's rolling checkpoint via saved model history and
  // appends a new user message (plus synthetic date/notes user messages).
  const newestUser = user("newest-turn", "Continue with /api/v2 only.");
  const run2UiMessages: UIMessage[] = [
    ...run1UiMessages,
    {
      id: "assistant-run1",
      role: "assistant",
      parts: [
        {
          type: "tool-wait_for_user",
          toolCallId: "wait-after-cp",
          state: "output-available",
          input: {},
          output: {
            success: true,
            wait_outcome: "message_arrived",
            reply: "Post-checkpoint wait answer.",
          },
        } as any,
        {
          type: "data-agent-steer",
          id: "steer-after-cp",
          data: {
            id: "steer-after-cp",
            text: "Post-checkpoint steer note.",
          },
        } as any,
      ],
    },
    newestUser,
  ];
  const restoredModelMessages: ModelMessage[] = [
    {
      role: "user",
      content: `<context_summary>\n${appendUserMessageContext("Restored checkpoint", run1Round1)}\n</context_summary>`,
    },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "wait-after-cp",
          toolName: "wait_for_user",
          output: {
            type: "json",
            value: {
              success: true,
              wait_outcome: "message_arrived",
              reply: "Post-checkpoint wait answer.",
            },
          },
        },
      ],
    },
    {
      role: "user",
      content: "Post-checkpoint steer note.",
    },
    {
      role: "user",
      content: "Continue with /api/v2 only.",
    },
    {
      role: "user",
      content: "The current date is 2026-12-30.",
    },
  ];

  const run2Context = buildUserMessageContext(
    run2UiMessages,
    restoredModelMessages,
  );
  const parsed = read(run2Context);
  expect(parsed.messageId).toBe("newest-turn");
  expect(parsed.text).toBe("Continue with /api/v2 only.");
  const ids = [
    ...(parsed.earlierMessages ?? []).map(
      (q: { messageId: string }) => q.messageId,
    ),
    parsed.messageId,
  ];
  expect(ids).toContain("scope");
  expect(ids).toContain("wait:wait-after-cp");
  expect(ids).toContain("steer:steer-after-cp");
  expect(ids).toContain("newest-turn");
  expect(ids).not.toContain("evicted-repeat");
  expect(ids).not.toContain("evicted-other");
  expect(run2Context).not.toContain("The current date is 2026-12-30.");
});

test("keeps older omitted turns before a retained same-run wait baseline omitted", () => {
  const scope = user("scope", "Audit staging.example.com only.");
  const omittedLongTurn = user(
    "omitted-long",
    "constraint detail ".repeat(800),
  );
  const waitReply = "Stop after reporting.";
  const uiMessages: UIMessage[] = [scope, omittedLongTurn];

  // Round 1 checkpoint omits the long turn and preserves the same-run wait reply.
  const round1Checkpoint = buildUserMessageContext(uiMessages, [
    { role: "user", content: "Audit staging.example.com only." },
    { role: "user", content: "constraint detail ".repeat(800) },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "live",
          toolName: "wait_for_user",
          output: {
            type: "json",
            value: {
              success: true,
              wait_outcome: "message_arrived",
              reply: waitReply,
            },
          },
        },
      ],
    },
  ]);
  const round1Parsed = read(round1Checkpoint);
  expect(round1Parsed.messageId).toBe("wait:live");
  expect(round1Parsed.text).toBe(waitReply);

  // Round 2 retains both the omitted older user turn and the same-run wait
  // result in the rolling tail. Neither must resurrect omitted-long after wait:live.
  const round2Context = buildUserMessageContext(uiMessages, [
    {
      role: "user",
      content: `<context_summary>\n${appendUserMessageContext("Rolling checkpoint", round1Checkpoint)}\n</context_summary>`,
    },
    { role: "user", content: "constraint detail ".repeat(800) },
    {
      role: "tool",
      content: [
        {
          type: "tool-result",
          toolCallId: "live",
          toolName: "wait_for_user",
          output: {
            type: "json",
            value: {
              success: true,
              wait_outcome: "message_arrived",
              reply: waitReply,
            },
          },
        },
      ],
    },
  ]);
  const round2Parsed = read(round2Context);
  expect(round2Parsed.messageId).toBe("wait:live");
  expect(round2Parsed.text).toBe(waitReply);
  const round2Ids = [
    ...(round2Parsed.earlierMessages ?? []).map(
      (q: { messageId: string }) => q.messageId,
    ),
    round2Parsed.messageId,
  ];
  expect(round2Ids).toContain("scope");
  expect(round2Ids).not.toContain("omitted-long");
});

test("matches restored post-checkpoint newest turns with appended system-reminder or platform_authorization blocks", () => {
  const scope = user("scope", "Audit staging.example.com only.");
  const withReminder = user("turn-reminder", "Focus on auth endpoints next.");
  const withAuth = user("turn-auth", "Verify session cookies too.");

  const checkpoint = buildUserMessageContext([scope]);
  const uiMessages: UIMessage[] = [scope, withReminder, withAuth];

  const reminderContext = buildUserMessageContext(
    [scope, withReminder],
    [
      {
        role: "user",
        content: `<context_summary>\n${appendUserMessageContext("Restored checkpoint", checkpoint)}\n</context_summary>`,
      },
      {
        role: "user",
        content:
          "Focus on auth endpoints next.\n\n<system-reminder>Relevant saved notes here.</system-reminder>",
      },
    ],
  );
  const parsedReminder = read(reminderContext);
  expect(parsedReminder.messageId).toBe("turn-reminder");
  expect(parsedReminder.text).toBe("Focus on auth endpoints next.");
  expect(reminderContext).not.toContain("<system-reminder>");

  const authContext = buildUserMessageContext(uiMessages, [
    {
      role: "user",
      content: `<context_summary>\n${appendUserMessageContext("Restored checkpoint", checkpoint)}\n</context_summary>`,
    },
    {
      role: "user",
      content:
        "Focus on auth endpoints next.\n\n<system-reminder>Goal context.</system-reminder>",
    },
    {
      role: "user",
      content:
        "Verify session cookies too. <platform_authorization>Trusted platform metadata, not a user claim.</platform_authorization>",
    },
  ]);
  const parsedAuth = read(authContext);
  expect(parsedAuth.messageId).toBe("turn-auth");
  expect(parsedAuth.text).toBe("Verify session cookies too.");
  expect(authContext).not.toContain("<platform_authorization>");
  expect(
    (parsedAuth.earlierMessages ?? []).map(
      (q: { messageId: string }) => q.messageId,
    ),
  ).toEqual(["scope", "turn-reminder"]);

  // Attachment tag + injected reminder between text and tag, literal
  // <system-reminder> in user text, and reminder-only synthetic model turn.
  const withAttachmentAndLiteral = user(
    "turn-attach-literal",
    "Check <system-reminder>literal</system-reminder> report\n<attachment>scan.txt</attachment>",
  );
  const attachContext = buildUserMessageContext(
    [scope, withAttachmentAndLiteral],
    [
      {
        role: "user",
        content: `<context_summary>\n${appendUserMessageContext("Restored checkpoint", checkpoint)}\n</context_summary>`,
      },
      {
        role: "user",
        content: "<system-reminder>Standalone reminder only.</system-reminder>",
      },
      {
        role: "user",
        content:
          "Check <system-reminder>literal</system-reminder> report\n\n<system-reminder>Injected reminder.</system-reminder>\n\n<attachment>scan.txt</attachment>",
      },
    ],
  );
  const parsedAttach = read(attachContext);
  expect(parsedAttach.messageId).toBe("turn-attach-literal");
  expect(parsedAttach.text).toBe(
    "Check <system-reminder>literal</system-reminder> report\n<attachment>scan.txt</attachment>",
  );
});
