/** @jest-environment node */
import { readUIMessageStream, type UIMessage, type UIMessageChunk } from "ai";
import {
  AGENT_UI_STREAM_END_PART_TYPE,
  sendAgentUiStreamEnd,
} from "../agent-ui-stream-end";

it("adds nothing to the message in a tab that does not know the end chunk", async () => {
  const chunks: UIMessageChunk[] = [
    { type: "start", messageId: "answer" },
    { type: "text-start", id: "text" },
    { type: "text-delta", id: "text", delta: "Done." },
    { type: "text-end", id: "text" },
    { type: "finish" },
  ];
  await sendAgentUiStreamEnd(async (chunk) => chunks.push(chunk));
  expect(chunks.at(-1)?.type).toBe(AGENT_UI_STREAM_END_PART_TYPE);

  let message: UIMessage | undefined;
  for await (const next of readUIMessageStream({
    stream: new ReadableStream<UIMessageChunk>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    }),
  }))
    message = next;
  expect(message?.parts).toEqual([
    expect.objectContaining({ type: "text", text: "Done." }),
  ]);
});

it("lets the run finish when the end chunk cannot be written", async () => {
  await expect(
    sendAgentUiStreamEnd(() => Promise.reject(new Error("stream closed"))),
  ).resolves.toBeUndefined();
});

it("holds the run open for the write, but not when it hangs", async () => {
  jest.useFakeTimers();
  try {
    const done = jest.fn();
    void sendAgentUiStreamEnd(() => new Promise(() => undefined)).then(done);
    await jest.advanceTimersByTimeAsync(900);
    expect(done).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(100);
    expect(done).toHaveBeenCalled();
  } finally {
    jest.useRealTimers();
  }
});
