import { describe, expect, it } from "@jest/globals";
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { GROK_4_6_BEDROCK_MODEL_KEY } from "@/lib/ai/grok-bedrock";
import { getContentFilterRetryModel } from "@/lib/api/chat-stream-helpers";
import { uiMessagesContainImageViewResult } from "@/lib/chat/multimodal-tool-result-recovery";
import {
  DEEPSEEK_1214_SLUG,
  DEEPSEEK_FLASH_LATEST_MODEL_KEY,
} from "@/lib/experiments/paid-deepseek-1017";

/** The route's own getContentFilterRetryModel(...) call, run with its inputs. */
const retryModelIn = (file: string, inputs: Record<string, unknown>) => {
  const source = ts.createSourceFile(
    file,
    fs.readFileSync(path.resolve(__dirname, "../../..", file), "utf8"),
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
  expect(calls).toHaveLength(1);
  return new Function(...Object.keys(inputs), `return ${calls[0]};`)(
    ...Object.values(inputs),
  );
};

const viewedImage = {
  id: "assistant",
  role: "assistant",
  parts: [
    {
      type: "tool-file",
      toolCallId: "view",
      state: "output-available",
      input: { action: "view", path: "/tmp/page.png" },
      output: { action: "view", kind: "image", mediaType: "image/png" },
    },
  ],
};

describe.each(["lib/api/chat-handler.ts", "trigger/agent-long.ts"])(
  "content-filter retry in %s",
  (file) => {
    it.each([
      ["an image sent with the request", { requestHasImages: true }],
      ["an image in a steer", { hasImageAttachmentForRecovery: true }],
      ["an image viewed by the refused answer", { finished: [viewedImage] }],
    ])("keeps %s on a model that can read it", (_, overrides) => {
      expect(retryModelIn(file, inputs(overrides))).toBe(
        GROK_4_6_BEDROCK_MODEL_KEY,
      );
    });

    it("keeps the usual route for text", () => {
      expect(retryModelIn(file, inputs({}))).toBe("model-deepseek-v4-pro-0813");
    });
  },
);

function inputs({
  requestHasImages = false,
  hasImageAttachmentForRecovery = false,
  finished = [],
}: {
  requestHasImages?: boolean;
  hasImageAttachmentForRecovery?: boolean;
  finished?: unknown[];
}) {
  return {
    getContentFilterRetryModel,
    uiMessagesContainImageViewResult,
    selectedModel: DEEPSEEK_FLASH_LATEST_MODEL_KEY,
    mode: "agent",
    subscription: "pro",
    blockedProviderModel: DEEPSEEK_1214_SLUG,
    fallbackModel: GROK_4_6_BEDROCK_MODEL_KEY,
    requestHasImages,
    hasImageAttachmentForRecovery,
    state: { finalMessages: [] },
    messages: finished,
    normalizedFinishedMessages: finished,
  };
}
