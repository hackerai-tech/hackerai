import {
  isGoalEvidencePart,
  mergeGoalEvidence,
  resolveGoalOutcome,
  serializeGoalEvidence,
  validGoalStart,
  validGoalRequest,
  verificationGatePassed,
} from "../contracts";
import {
  parseGoalCommand,
  goalEditText,
  goalResumeMessage,
  goalExecutionInstructions,
} from "../commands";

const terminal = (exitCode = 0) => ({
  type: "tool-run_terminal_cmd",
  toolCallId: "cmd",
  state: "output-available",
  input: { command: "pnpm test" },
  output: { result: { exitCode } },
});
const base = {
  runs: 1,
  maxRuns: 3,
  noProgressRuns: 0,
  allCriteriaVerified: true,
  finishReason: "stop",
  canceled: false,
  failed: false,
  usageExhausted: false,
  checkpoint: {
    outcome: "achieved" as const,
    progress: "Tests passed",
    evidence: [],
  },
  judgment: { verdict: "done" as const, reason: "Results support the outcome" },
};

describe("goal completion and limits", () => {
  it("requires evidence and an independent judgment; limits never imply success", () => {
    expect(resolveGoalOutcome(base)).toBe("achieved");
    expect(resolveGoalOutcome({ ...base, allCriteriaVerified: false })).toBe(
      "queued",
    );
    expect(resolveGoalOutcome({ ...base, judgment: undefined })).toBe("queued");
    for (const finishReason of ["step-limit", "length", "elapsed-timeout"])
      expect(resolveGoalOutcome({ ...base, finishReason })).toBe("queued");
    expect(resolveGoalOutcome({ ...base, judgment: undefined })).toBe("queued");
    expect(resolveGoalOutcome({ ...base, canceled: true })).toBe("paused");
    expect(resolveGoalOutcome({ ...base, usageExhausted: true })).toBe(
      "usage_exhausted",
    );
    expect(resolveGoalOutcome({ ...base, failed: true })).toBe("failed");
    expect(
      resolveGoalOutcome({
        ...base,
        judgment: { verdict: "blocked", reason: "Verifier unavailable" },
      }),
    ).toBe("blocked");
  });
  it("stops after two runs without tool progress and preserves an explicit wait", () => {
    expect(
      resolveGoalOutcome({
        ...base,
        checkpoint: undefined,
        judgment: undefined,
        noProgressRuns: 2,
      }),
    ).toBe("blocked");
    expect(
      resolveGoalOutcome({
        ...base,
        checkpoint: {
          outcome: "wait",
          progress: "Wait for the authorized job",
          evidence: [],
          waitSeconds: 60,
        },
        judgment: undefined,
      }),
    ).toBe("waiting");
  });
  it("accepts automatic outcomes without a checkpoint while honoring control boundaries", () => {
    const automatic = { ...base, checkpoint: undefined };
    expect(resolveGoalOutcome(automatic)).toBe("achieved");
    const question = {
      ...automatic,
      judgment: {
        verdict: "needs_input" as const,
        reason: "Which file?",
        evidence: [],
      },
    };
    expect(resolveGoalOutcome(question)).toBe("needs_input");
    expect(resolveGoalOutcome({ ...question, canceled: true })).toBe("paused");
    expect(resolveGoalOutcome({ ...question, failed: true })).toBe("failed");
    expect(resolveGoalOutcome({ ...question, usageExhausted: true })).toBe(
      "usage_exhausted",
    );
    const delayed = {
      ...automatic,
      judgment: {
        verdict: "wait" as const,
        reason: "Authorized job",
        waitSeconds: 60,
      },
    };
    expect(resolveGoalOutcome(delayed)).toBe("waiting");
    for (const waitSeconds of [0, -1, 1801, 1.5])
      expect(
        resolveGoalOutcome({
          ...delayed,
          judgment: { ...delayed.judgment, waitSeconds },
        }),
      ).toBe("queued");
    expect(
      resolveGoalOutcome({
        ...question,
        checkpoint: {
          outcome: "achieved",
          progress: "Old claim",
          evidence: [],
        },
      }),
    ).toBe("needs_input");
  });
  it("rejects invented, failed, pending, and bookkeeping evidence", () => {
    expect(isGoalEvidencePart(terminal(), "cmd")).toBe(true);
    expect(isGoalEvidencePart(terminal(), "invented")).toBe(false);
    expect(isGoalEvidencePart(terminal(1), "cmd")).toBe(false);
    expect(
      isGoalEvidencePart({ ...terminal(), state: "input-available" }, "cmd"),
    ).toBe(false);
    expect(
      isGoalEvidencePart(
        { ...terminal(), type: "tool-goal_checkpoint" },
        "cmd",
      ),
    ).toBe(false);
  });
  it.each(["tool-interact_terminal_session", "tool-interact_with_terminal"])(
    "checks exact commands and the matching %s wait",
    (toolType) => {
      expect(verificationGatePassed([terminal()], "pnpm test")).toBe(true);
      expect(verificationGatePassed([terminal()], "pnpm build")).toBe(false);
      expect(verificationGatePassed([terminal(1)], "pnpm test")).toBe(false);
      expect(
        verificationGatePassed([terminal(), terminal(1)], "pnpm test"),
      ).toBe(false);
      expect(
        verificationGatePassed([terminal(1), terminal()], "pnpm test"),
      ).toBe(true);
      const started = { ...terminal(), output: { result: { session: "s1" } } };
      const wait = {
        type: toolType,
        toolCallId: "wait",
        state: "output-available",
        input: { session: "s1", action: "wait" },
        output: { result: { exited: { exitCode: 0 } } },
      };
      expect(verificationGatePassed([started, wait], "pnpm test")).toBe(true);
      expect(verificationGatePassed([wait, started], "pnpm test")).toBe(false);
      expect(
        verificationGatePassed(
          [
            started,
            wait,
            { ...wait, output: { result: { exited: { exitCode: 1 } } } },
          ],
          "pnpm test",
        ),
      ).toBe(false);
      expect(
        verificationGatePassed(
          [started, { ...wait, input: { session: "other", action: "wait" } }],
          "pnpm test",
        ),
      ).toBe(false);
    },
  );
  it("keeps truncated judge evidence well-formed when the cut splits an emoji", () => {
    // The tail keeps the final 3,900 chars; put the emoji's low surrogate at
    // the first kept index so a naive slice would start with a lone surrogate.
    const tail = "b".repeat(3897);
    const part = { output: `${"a".repeat(200)}\u{1F600}${tail}` };
    expect(JSON.stringify(part).length).toBeGreaterThan(4000);

    expect(serializeGoalEvidence(part)).toBe(
      `[TRUNCATED: use a smaller verification result] ${tail}"}`,
    );
  });
});

describe("goal commands and contract validation", () => {
  it("preserves a capitalized Start as part of the objective", () => {
    expect(parseGoalCommand("/goal Start the server")).toMatchObject({
      action: "start",
      objective: "Start the server",
      criteria: ["Start the server"],
    });
  });
  it("parses a completion contract without sending control commands as prompts", () => {
    expect(parseGoalCommand("/goal")).toEqual({ action: "status" });
    expect(parseGoalCommand("/goal pause")).toEqual({ action: "pause" });
    expect(parseGoalCommand("/goal clear")).toEqual({ action: "clear" });
    expect(parseGoalCommand("/goal resume The job finished")).toEqual({
      action: "resume",
      input: "The job finished",
    });
    expect(
      parseGoalCommand(
        "/goal Fix the fixture\ncriterion: Tests pass\nverify: pnpm test\npreserve: Public API\nscope: Fixture only\nstop when: Credentials are missing",
      ),
    ).toEqual({
      action: "start",
      objective: "Fix the fixture",
      criteria: ["Tests pass"],
      verificationCommand: "pnpm test",
      constraints: "Public API",
      boundaries: "Fixture only",
      stopWhen: "Credentials are missing",
    });
    expect(
      parseGoalCommand(
        "/goal start Fix\n  criterion: Tests pass\n  scope: Fixture only",
      ),
    ).toEqual({
      action: "start",
      objective: "Fix",
      criteria: ["Tests pass"],
      boundaries: "Fixture only",
    });
    expect(() => parseGoalCommand("/goal resume +9")).toThrow();
    expect(parseGoalCommand("a normal prompt")).toBeNull();
  });
  it("validates the contract without a required run budget", () => {
    const input = { objective: "Fix", criteria: ["Tests pass"] };
    expect(validGoalStart(input)).toBe(true);
    expect(validGoalStart({ ...input, maxRuns: 9 })).toBe(true);
    expect(
      validGoalStart({ ...input, verificationCommand: "x".repeat(2001) }),
    ).toBe(false);
    expect(() => parseGoalCommand("/goal Fix\nruns: 9")).toThrow();
  });
});

it("accepts the full objective limit without truncating it into a criterion", () => {
  for (const length of [1000, 1001, 4000]) {
    const objective = "x".repeat(length);
    const command = parseGoalCommand(`/goal ${objective}`);
    expect(command).toMatchObject({ action: "start", objective });
    expect(validGoalStart(command)).toBe(true);
  }
  expect(() => parseGoalCommand(`/goal ${"x".repeat(4001)}`)).toThrow();
  expect(() =>
    parseGoalCommand(`/goal Fix\ncriterion: ${"x".repeat(1001)}`),
  ).toThrow();
});

it("deduplicates proof identity while bounding cumulative verifier input", () => {
  const original = {
    criterion: 0,
    runId: "r1",
    toolCallId: "cmd",
    explanation: "Earlier",
  };
  const updated = { ...original, explanation: "Updated explanation" };
  expect(mergeGoalEvidence([original], [updated])).toEqual([updated]);
  const proofs = Array.from({ length: 64 }, (_, i) => ({
    ...original,
    toolCallId: `tool-${i}`,
  }));
  expect(mergeGoalEvidence(proofs, [updated])).toHaveLength(64);
  expect(mergeGoalEvidence(proofs, [updated])).toContainEqual(updated);
});

it("keeps resume copy concise while retaining current-objective instructions for the worker", () => {
  const goal = {
    objective: "Current objective",
    criteria: ["Current criterion"],
  };
  expect(goalResumeMessage(goal, "New information")).toBe(
    "Resume goal: Current objective\n\nNew information",
  );
  expect(goalExecutionInstructions(goal)).toContain(
    "Discard unfinished steps and plans for superseded objectives",
  );
  expect(goalExecutionInstructions(goal)).toContain(
    "Goal: Current objective\nSuccess criteria:\n1. Current criterion",
  );
});

it("retains each criterion's latest proof and refreshed evidence across long goals", () => {
  const early = [0, 1, 2].map((criterion) => ({
    criterion,
    runId: "early",
    toolCallId: `criterion-${criterion}`,
    explanation: "Original",
  }));
  const later = Array.from({ length: 70 }, (_, i) => ({
    criterion: 2,
    runId: `run-${i}`,
    toolCallId: `tool-${i}`,
    explanation: "Progress",
  }));
  const refreshed = { ...early[2], explanation: "Refreshed proof" };
  const merged = mergeGoalEvidence([...early, ...later], [refreshed]);
  expect(merged).toHaveLength(64);
  expect(merged).toEqual(
    expect.arrayContaining([early[0], early[1], refreshed, later[69]]),
  );
  expect(merged.at(-1)).toEqual(refreshed);
  expect(merged).not.toContainEqual(later[0]);
  expect(new Set(merged.map((proof) => proof.criterion))).toEqual(
    new Set([0, 1, 2]),
  );
});

describe("composer goal edits", () => {
  it("keeps a plain objective simple and round trips legacy multiline constraints", () => {
    expect(
      goalEditText({
        objective: "Read the marker",
        criteria: ["Read the marker"],
        generation: 2,
      }),
    ).toBe("Read the marker");
    const saved = {
      objective: "Read the marker",
      criteria: ["Read the output\nincluding the final line"],
      verificationCommand: "printf 'first\n'\nprintf 'second\n'",
      constraints: "Keep file A\nKeep file B",
      boundaries: "Only the sandbox",
      stopWhen: "Permission is needed",
      generation: 2,
    };
    const { generation, ...fields } = saved;
    expect(parseGoalCommand(`/goal start ${goalEditText(saved)}`)).toEqual({
      action: "start",
      ...fields,
    });
  });
  it.each(["start", "resume"])(
    "only accepts a valid version fence for goal %s",
    (action) => {
      const start = {
        action,
        objective: "Read marker",
        criteria: ["Read marker"],
      };
      for (const expectedGeneration of [undefined, 0, 12])
        expect(validGoalRequest({ ...start, expectedGeneration })).toBe(true);
      for (const expectedGeneration of [
        -1,
        1.5,
        "12",
        null,
        Number.MAX_SAFE_INTEGER + 1,
      ])
        expect(validGoalRequest({ ...start, expectedGeneration })).toBe(false);
    },
  );
});

it("requires a goal version for reply-driven resume and rejects malformed reply flags", () => {
  expect(
    validGoalRequest({
      action: "resume",
      expectedGeneration: 4,
      resumeOnReply: true,
    }),
  ).toBe(true);
  expect(validGoalRequest({ action: "resume", resumeOnReply: true })).toBe(
    false,
  );
  expect(
    validGoalRequest({
      action: "resume",
      expectedGeneration: 4,
      resumeOnReply: "true",
    }),
  ).toBe(false);
});
