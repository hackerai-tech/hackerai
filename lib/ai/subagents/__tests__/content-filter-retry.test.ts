/** @jest-environment node */
/**
 * A refused subagent request retries on another model. Every paid subagent
 * model reads images, so the choice must follow what the child really holds.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import type { ModelMessage, UIMessageStreamWriter } from "ai";
import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import { supportsMultimodalToolResults } from "@/lib/ai/providers";
import { getContentFilterRetryModel } from "@/lib/api/chat-stream-helpers";
import { DEEPSEEK_1214_SLUG } from "@/lib/experiments/paid-deepseek-1017";
import { UsageTracker } from "@/lib/usage-tracker";
import { createSubagentModelContext } from "../context";
import { SUBAGENT_PAID_TEXT_MODEL } from "../model-routing";

jest.mock("server-only", () => ({}));
jest.mock("@/lib/db/actions", () => ({}));

/** The child's own retry choice, as written in the task. */
const source = ts.createSourceFile(
  "subagent.ts",
  fs.readFileSync(
    path.resolve(__dirname, "../../../../trigger/subagent.ts"),
    "utf8",
  ),
  ts.ScriptTarget.Latest,
  true,
);
const calls: string[] = [];
const visit = (node: ts.Node) => {
  if (
    ts.isCallExpression(node) &&
    node.expression.getText(source) === "getContentFilterRetryModel"
  )
    calls.push(node.getText(source));
  ts.forEachChild(node, visit);
};
visit(source);
const code = ts.transpileModule(`return ${calls[0]};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const prompt: ModelMessage = { role: "user", content: "Map the login flow." };
type ToolOutput = Extract<
  Extract<ModelMessage, { role: "tool" }>["content"][number],
  { type: "tool-result" }
>["output"];
const view = (output: ToolOutput): ModelMessage[] => [
  {
    role: "assistant",
    content: [
      { type: "tool-call", toolCallId: "view", toolName: "file", input: {} },
    ],
  },
  {
    role: "tool",
    content: [
      { type: "tool-result", toolCallId: "view", toolName: "file", output },
    ],
  },
];
const text = view({ type: "text", value: "200 OK" });
const imageFile = view({
  type: "content",
  value: [
    { type: "text", text: "/tmp/page.png" },
    { type: "image-data", data: "aW1n", mediaType: "image/png" },
  ],
});
const imageLink = view({
  type: "content",
  value: [{ type: "image-url", url: "https://example.com/page.png" }],
});

const retryModel = (
  subscription: "pro" | "pro-plus" | "ultra" | "team",
  { before = [], refused = [] }: Record<string, ModelMessage[]>,
) => {
  const modelContext = createSubagentModelContext({
    history: [...before, prompt],
    pinnedMessages: [prompt],
    finalResultToolName: "submit_result",
    userId: "user",
    chatId: "chat",
    triggerRunId: "run",
    subscription,
    baselineModel: SUBAGENT_PAID_TEXT_MODEL,
    systemPrompt: "system",
    writer: {} as UIMessageStreamWriter,
    abortSignal: new AbortController().signal,
    usageTracker: new UsageTracker(),
  });
  modelContext.beginAttempt();
  modelContext.finishAttempt({ responseMessages: refused });
  const scope = {
    getContentFilterRetryModel,
    supportsMultimodalToolResults,
    activeModelName: SUBAGENT_PAID_TEXT_MODEL,
    attemptResponseModel: DEEPSEEK_1214_SLUG,
    row: { subscription },
    modelContext,
  };
  return new Function(...Object.keys(scope), code)(...Object.values(scope));
};

describe.each(["pro", "pro-plus", "ultra", "team"] as const)(
  "refused subagent request on %s",
  (subscription) => {
    it.each([
      ["only its task", {}],
      ["text tool results", { before: text, refused: text }],
    ])("takes the usual text route with %s", (_, messages) => {
      expect(calls).toHaveLength(1);
      expect(supportsMultimodalToolResults(SUBAGENT_PAID_TEXT_MODEL)).toBe(
        true,
      );
      expect(retryModel(subscription, messages)).toBe(
        "model-deepseek-v4-pro-0813",
      );
    });

    it.each([
      ["an image it viewed earlier", { before: imageFile }],
      ["a linked image it viewed earlier", { before: imageLink }],
      ["an image viewed in the refused attempt", { refused: imageFile }],
    ])("stays on a model that reads images with %s", (_, messages) => {
      expect(retryModel(subscription, messages)).toBe(
        GROK_4_6_BEDROCK_MODEL_KEY,
      );
    });
  },
);
