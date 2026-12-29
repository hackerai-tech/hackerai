import { myProvider } from "@/lib/ai/providers";
import { selectModel } from "@/lib/chat/chat-processor";
import { buildProviderOptions } from "@/lib/api/chat-stream-helpers";
import {
  resolveAgentModelAfterSummarization,
  resolveAgentModelForImageToolResults,
} from "@/lib/api/agent-stream-runner";
it.each([false, true])(
  "keeps the Free Ask and Agent defaults distinct (PDF=%s)",
  (hasPdf) => {
    const ask = selectModel("ask", "free", "auto", false, hasPdf);
    const agent = selectModel("agent", "free", "auto", false, hasPdf);
    expect(myProvider.languageModel(ask).modelId).toBe("z-ai/glm-5.3-flash");
    expect(myProvider.languageModel(agent).modelId).toBe(
      "deepseek/deepseek-v4.1-flash-1214",
    );
  },
);

it("preserves Free Agent max reasoning and DeepSeek through compaction and image tool results", () => {
  const model = selectModel("agent", "free");
  expect(
    buildProviderOptions(true, "free-user", model, "agent").openrouter,
  ).toMatchObject({ reasoning: { enabled: true, effort: "max" } });
  expect(resolveAgentModelAfterSummarization(model, "agent", false)).toBe(
    model,
  );
  expect(
    resolveAgentModelForImageToolResults(
      model,
      "agent",
      true,
      "auto",
      false,
      true,
      "free",
    ),
  ).toBe(model);
});
