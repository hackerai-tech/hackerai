/** @jest-environment node */
import {
  createUIMessageStream,
  readUIMessageStream,
  type UIMessage,
  type UIMessageChunk,
} from "ai";
import {
  AGENT_UI_STREAM_END_PART_TYPE,
  withAgentUiStreamEnd,
} from "../agent-ui-stream-end";
import { optimizeUiStreamForWire } from "../ui-stream-wire-optimizer";

const readAll = async (stream: ReadableStream<UIMessageChunk>) => {
  const chunks: UIMessageChunk[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return chunks;
    chunks.push(value);
  }
};

const answer = () =>
  withAgentUiStreamEnd(
    optimizeUiStreamForWire(
      createUIMessageStream({
        execute: async ({ writer }) => {
          writer.write({ type: "start", messageId: "answer" });
          writer.write({ type: "text-start", id: "text" });
          writer.write({ type: "text-delta", id: "text", delta: "Done." });
          writer.write({ type: "text-end", id: "text" });
          writer.write({ type: "finish" });
          // The worker saves the response, then writes what it learned.
          await new Promise((resolve) => setTimeout(resolve, 20));
          writer.write({ type: "message-metadata", messageMetadata: { n: 1 } });
        },
      }),
    ),
  );

it("ends the stream after everything written behind the finish", async () => {
  const types = (await readAll(answer())).map((chunk) => chunk.type);
  expect(types.slice(-3)).toEqual([
    "finish",
    "message-metadata",
    AGENT_UI_STREAM_END_PART_TYPE,
  ]);
});

it("adds nothing to the message in a tab that does not know the end chunk", async () => {
  let message: UIMessage | undefined;
  for await (const next of readUIMessageStream({ stream: answer() }))
    message = next;
  expect(message?.parts).toEqual([
    expect.objectContaining({ type: "text", text: "Done." }),
  ]);
});

it("does not mark a broken stream as complete", async () => {
  let sent = false;
  const broken = withAgentUiStreamEnd(
    new ReadableStream<UIMessageChunk>({
      pull(controller) {
        if (sent) return controller.error(new Error("connection lost"));
        sent = true;
        controller.enqueue({ type: "finish" });
      },
    }),
  );
  const chunks: UIMessageChunk[] = [];
  const reader = broken.getReader();
  await expect(
    (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        chunks.push(value);
      }
    })(),
  ).rejects.toThrow("connection lost");
  expect(chunks.map((chunk) => chunk.type)).not.toContain(
    AGENT_UI_STREAM_END_PART_TYPE,
  );
});
