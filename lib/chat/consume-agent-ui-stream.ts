import { consumeStream } from "ai";

type AgentUiStreamPipe = {
  stream: ReadableStream<unknown>;
  waitUntilComplete: () => Promise<unknown>;
};

export async function waitForAgentUiStream(
  pipe: AgentUiStreamPipe,
): Promise<void> {
  // Trigger tees output to its remote writer and this local consumer. Leaving
  // the consumer unread retains every chunk for the lifetime of a long run.
  // Always drain the local copy to completion even if the remote realtime
  // writer fails mid-run so onFinish callbacks (message persistence and final
  // usage settlement) finish before caller teardown runs.
  const localDrain = consumeStream({
    stream: pipe.stream,
    onError: (error) => {
      throw error;
    },
  });
  const remoteCompletion = pipe.waitUntilComplete();

  const [localResult, remoteResult] = await Promise.allSettled([
    localDrain,
    remoteCompletion,
  ]);

  if (localResult.status === "rejected") {
    throw localResult.reason;
  }
  if (remoteResult.status === "rejected") {
    throw remoteResult.reason;
  }
}
