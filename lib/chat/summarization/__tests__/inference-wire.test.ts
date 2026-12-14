/** @jest-environment node */
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { ModelMessage, ToolCallPart, ToolResultPart } from "ai";
import { INFERENCE_CYBER_MODEL_ID } from "@/lib/ai/inference";
import { prepareInferenceSummary } from "../inference-summary";
import { generateSummaryText } from "../helpers";

jest.mock("@/lib/db/actions", () => ({}));
const mockDownload = jest.fn(async (assets: { url: URL }[]) =>
  assets.map(() => ({ data: new Uint8Array(1024), mediaType: "image/png" })),
);
jest.mock("ai", () => {
  const sdk = jest.requireActual<typeof import("ai")>("ai");
  return {
    ...sdk,
    generateText: (options: Parameters<typeof sdk.generateText>[0]) =>
      sdk.generateText({ ...options, experimental_download: mockDownload }),
  };
});

async function summarize(history: ModelMessage[]) {
  let payload = "";
  const provider = createOpenAICompatible({
    name: "inference",
    baseURL: "https://synthetic.example.com/v1",
    apiKey: "test-only",
    fetch: async (_, opts) => {
      payload = String(opts?.body);
      return Response.json({
        id: "r",
        model: "test",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: "Successful summary." },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 125, completion_tokens: 4 },
      });
    },
  });
  mockDownload.mockClear();
  const summary = await generateSummaryText(
    [],
    provider(INFERENCE_CYBER_MODEL_ID),
    "agent",
    "Summarize",
    false,
    undefined,
    undefined,
    undefined,
    history,
    484000,
    { maxRetries: 0 },
  );
  expect(summary.text).toBe("Successful summary.");
  expect(mockDownload.mock.calls.flatMap(([items]) => items)).toEqual([]);
  return payload;
}

// Short URLs can fit the input estimate but grow into megabytes after the
// SDK downloads them. Exercise SDK conversion and the adapter, faking only I/O.
it.each(["tool", "assistant"] as const)(
  "keeps remote %s results out of summary downloads",
  async (role) => {
    const url = "https://assets.example.test/chart.png";
    const call: ToolCallPart = {
      type: "tool-call",
      toolCallId: "c1",
      toolName: "file",
      input: { action: "view" },
      providerExecuted: role === "assistant",
    };
    const result: ToolResultPart = {
      type: "tool-result",
      toolCallId: "c1",
      toolName: "file",
      output: {
        type: "content",
        value: [
          { type: "text", text: "Chart was inspected" },
          { type: "image-url", url },
          { type: "file-url", url: url + "?file" },
        ],
      },
    };
    const history: ModelMessage[] = [{ role: "user", content: "Review chart" }];
    if (role === "assistant")
      history.push({ role: "assistant", content: [call, result] });
    else
      history.push(
        { role: "assistant", content: [call] },
        { role: "tool", content: [result] },
      );
    const original = JSON.stringify(history);
    const payload = await summarize(history);
    expect(payload).not.toContain(url);
    expect(JSON.parse(payload).messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "assistant",
          tool_calls: [expect.objectContaining({ id: "c1" })],
        }),
        expect.objectContaining({
          role: "tool",
          tool_call_id: "c1",
          content: expect.stringContaining("Chart was inspected"),
        }),
      ]),
    );
    expect(JSON.stringify(history)).toBe(original);
  },
);

it("splits a restored summary turn over the Inference limit without losing results", async () => {
  const calls = Array.from({ length: 129 }, (_, i): ToolCallPart => ({
    type: "tool-call",
    toolCallId: "c" + i,
    toolName: "file",
    input: {},
  }));
  const results = calls.map(({ toolCallId, toolName }): ToolResultPart => ({
    type: "tool-result",
    toolCallId,
    toolName,
    output: { type: "text", value: toolCallId },
  }));
  const payload = await summarize([
    { role: "assistant", content: calls },
    { role: "tool", content: results },
  ]);
  const messages: {
    role: string;
    tool_calls?: { id: string }[];
    tool_call_id?: string;
  }[] = JSON.parse(payload).messages;
  const sizes = messages
    .filter((m) => m.role === "assistant")
    .map((m) => m.tool_calls?.length);
  expect(sizes).toEqual([128, 1]);
  expect(
    messages.filter((m) => m.role === "tool").map((m) => m.tool_call_id),
  ).toEqual(calls.map((c) => c.toolCallId));
});

it("does not invent a second result for an ambiguous inline call", () => {
  const result: ToolResultPart = {
    type: "tool-result",
    toolCallId: "c1",
    toolName: "file",
    output: { type: "text", value: "A" },
  };
  const history: ModelMessage[] = [
    {
      role: "assistant",
      content: [
        {
          type: "tool-call",
          toolCallId: "c1",
          toolName: "file",
          input: {},
          providerExecuted: true,
        },
        result,
      ],
    },
    {
      role: "tool",
      content: [{ ...result, output: { type: "text", value: "B" } }],
    },
  ];
  expect(prepareInferenceSummary(history)).toEqual(history);
});
