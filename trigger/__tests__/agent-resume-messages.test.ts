/** @jest-environment node */
import { convertToModelMessages, type UIMessage } from "ai";
import { localAutoContinueMessageId } from "@/lib/chat/local-auto-continue";
import { AUTO_CONTINUE_PROMPT } from "@/lib/chat/agent-auto-continue-policy";
import { prepareAgentResumeMessages } from "../agent-resume-messages";

const payload = {
  isAutoContinue: true,
  resumeFromFinishReason: "local-connection-lost",
  resumeTrigger: "automatic" as const,
  localAutoContinueOfRunId: "run_stopped",
};
const task: UIMessage = {
  id: "task",
  role: "user",
  parts: [{ type: "text", text: "If interrupted, report the interruption." }],
};
const interrupted: UIMessage = {
  id: "work",
  role: "assistant",
  parts: [
    {
      type: "dynamic-tool",
      toolName: "terminal",
      toolCallId: "cmd",
      state: "output-error",
      input: { command: "sleep 60" },
      errorText: "Connection lost",
    },
  ],
};

it.each([[task, interrupted], [interrupted]].map((history) => ({ history })))(
  "presents one automatic resume after the tool result with a cleared chat reason ($history.length saved messages)",
  async ({ history }) => {
    const original = structuredClone(history);
    const messages = prepareAgentResumeMessages(history, payload, undefined);
    expect(history).toEqual(original);
    expect(messages.slice(0, -1)).toEqual(original);
    const model = await convertToModelMessages(messages);
    expect(model.slice(-3).map((m) => m.role)).toEqual([
      "assistant",
      "tool",
      "user",
    ]);
    const turn = JSON.stringify(model.at(-1)?.content);
    expect(turn).toContain(AUTO_CONTINUE_PROMPT);
    expect(turn).toContain("continued automatically");
    expect(turn).toContain("may have been terminated");
    expect(turn).toContain("verified");
    expect(turn).toContain("Never replay an uncertain mutation automatically");
  },
);

it("uses a supplied continuation once without changing the stored text", () => {
  const hidden: UIMessage = {
    id: localAutoContinueMessageId("run_stopped"),
    role: "user",
    parts: [{ type: "text", text: AUTO_CONTINUE_PROMPT }],
  };
  const history = [task, interrupted, hidden];
  const result = prepareAgentResumeMessages(
    history,
    payload,
    "budget-exhausted",
  );
  const newer = [...history, { ...task, id: "new-request" }];
  expect(prepareAgentResumeMessages(newer, payload)).toBe(newer);
  expect(result.map((m) => m.id)).toEqual(history.map((m) => m.id));
  expect(JSON.stringify(result.at(-1))).toContain("continued automatically");
  expect(hidden.parts).toEqual([{ type: "text", text: AUTO_CONTINUE_PROMPT }]);
});

it("keeps manual resume on the user's actual turn and honors the admitted reason", () => {
  const history = [interrupted, task];
  const result = prepareAgentResumeMessages(history, {
    isAutoContinue: true,
    resumeTrigger: "manual",
    resumeFromFinishReason: "local-connection-lost",
  });
  expect(result).toHaveLength(2);
  expect(JSON.stringify(result.at(-1))).toContain("explicitly resumed");
});

it("skips regeneration and does not synthesize a user for other continuations", () => {
  const history = [task, interrupted];
  expect(
    prepareAgentResumeMessages(
      history,
      { ...payload, regenerate: true },
      "local-connection-lost",
    ),
  ).toBe(history);
  expect(
    prepareAgentResumeMessages(
      history,
      { isAutoContinue: true },
      "context-limit",
    ),
  ).toHaveLength(2);
  expect(prepareAgentResumeMessages(history, {})).toBe(history);
});
