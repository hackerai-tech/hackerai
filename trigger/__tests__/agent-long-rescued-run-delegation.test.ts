import { describe, expect, it, jest } from "@jest/globals";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

const source = ts.createSourceFile(
  "agent-long.ts",
  fs.readFileSync(path.resolve(__dirname, "../agent-long.ts"), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const nodes = (matches: (node: ts.Node) => boolean): string[] => {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (matches(node)) found.push(node.getText(source));
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
};
const runDelegation = nodes(
  (node) =>
    ts.isVariableStatement(node) &&
    node.declarationList.declarations[0].name.getText(source) ===
      "delegationAvailable",
);
const toolSpreads = nodes(
  (node) =>
    ts.isSpreadAssignment(node) &&
    /^\.\.\.\((subagentsEnabled|delegationAvailable)\b/.test(
      node.getText(source),
    ) &&
    /\b(createDelegateTaskTool|createLoadSkillTool)\(/.test(
      node.getText(source),
    ),
);
const promptCalls = nodes(
  (node) =>
    ts.isCallExpression(node) &&
    node.expression.getText(source) === "systemPrompt",
);

const DELEGATION_TOOLS = [
  "delegate_task",
  "continue_agent",
  "list_agents",
  "send_message_to_agent",
  "wait_for_agents",
  "cancel_agent",
];
const SKILL_TOOLS = ["search_skills", "load_skill"];

/** What the run offers the model, from the task's own expressions. */
const offeredBy = (paidDailyFreeAllowanceReservation: object | undefined) => {
  const systemPrompt = jest.fn();
  const scope: Record<string, unknown> = {
    genericDelegationEnabled: true,
    subagentsEnabled: true,
    paidDailyFreeAllowanceReservation,
    systemPrompt,
    delegationConfig: () => ({}),
    ctx: { deployment: undefined },
  };
  const code = ts.transpileModule(
    `${runDelegation.join("\n")}
    ${promptCalls.join(";\n")};
    return Object.keys({ ${toolSpreads.join(",\n")} });`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  // Every other identifier is a value or a factory these checks never read.
  const env = new Proxy(scope, {
    has: (_, key) => typeof key === "string" && !(key in globalThis),
    get: (target, key) =>
      typeof key === "symbol"
        ? undefined
        : key in target
          ? target[key]
          : () => ({}),
  });
  const tools = new Function("env", `with (env) { ${code} }`)(env) as string[];
  expect(systemPrompt).toHaveBeenCalledTimes(1);
  return { tools, promptDelegation: systemPrompt.mock.calls[0][7] };
};

describe("delegation on a run rescued by the daily free allowance", () => {
  it("offers no subagent, since each one would fail the spent monthly limit", () => {
    expect(offeredBy({ status: {} })).toEqual({
      tools: SKILL_TOOLS,
      promptDelegation: false,
    });
  });

  it("keeps delegation for every other run", () => {
    expect(offeredBy(undefined)).toEqual({
      tools: [...DELEGATION_TOOLS, ...SKILL_TOOLS],
      promptDelegation: true,
    });
  });
});
