import { waitForAgentUiStream } from "../consume-agent-ui-stream";

describe("Agent realtime stream completion", () => {
  it("discards the local copy without changing remote records or bypassing delivery confirmation", async () => {
    const chunks = [
      { type: "reasoning-delta", delta: "reasoning" },
      { type: "tool-output-available", output: { result: "saved" } },
      { type: "abort" },
    ];
    const source = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(chunk);
        controller.close();
      },
    });
    const [remote, local] = source.tee();
    const received: unknown[] = [];
    const delivered = (async () => {
      for await (const chunk of remote) received.push(chunk);
    })();
    let confirmDelivery!: () => void;
    const confirmation = new Promise<void>((resolve) => {
      confirmDelivery = resolve;
    });
    let completed = false;
    const completion = waitForAgentUiStream({
      stream: local,
      waitUntilComplete: async () => {
        await delivered;
        await confirmation;
      },
    }).then(() => {
      completed = true;
    });

    await delivered;
    expect(received).toEqual(chunks);
    expect(completed).toBe(false);
    confirmDelivery();
    await completion;

    const reader = local.getReader();
    try {
      expect(await reader.read()).toEqual({ done: true, value: undefined });
    } finally {
      reader.releaseLock();
    }
  });

  it("does not retain a long local stream after the remote writer finishes", async () => {
    let produced = 0;
    const source = new ReadableStream({
      pull(controller) {
        if (produced === 1_000) {
          controller.close();
          return;
        }
        controller.enqueue({ sequence: produced++, delta: "x".repeat(1_024) });
      },
    });
    const [remote, local] = source.tee();
    let received = 0;
    const delivered = (async () => {
      for await (const chunk of remote) {
        expect(chunk.sequence).toBe(received++);
      }
    })();

    await waitForAgentUiStream({
      stream: local,
      waitUntilComplete: () => delivered,
    });
    expect(received).toBe(1_000);
    const reader = local.getReader();
    try {
      expect((await reader.read()).done).toBe(true);
    } finally {
      reader.releaseLock();
    }
  });

  it("preserves a remote transport failure", async () => {
    const error = new Error("remote transport failed");
    await expect(
      waitForAgentUiStream({
        stream: new ReadableStream({
          start: (controller) => controller.close(),
        }),
        waitUntilComplete: async () => {
          throw error;
        },
      }),
    ).rejects.toBe(error);
  });

  it("does not turn a local stream error into successful completion", async () => {
    const error = new Error("local stream failed");
    await expect(
      waitForAgentUiStream({
        stream: new ReadableStream({
          start: (controller) => controller.error(error),
        }),
        waitUntilComplete: async () => undefined,
      }),
    ).rejects.toBe(error);
  });

  it("waits for pending remote delivery before propagating a local stream error", async () => {
    const error = new Error("local stream failed before remote completion");
    let confirmDelivery!: () => void;
    const confirmation = new Promise<void>((resolve) => {
      confirmDelivery = resolve;
    });
    let outcome: unknown;
    const completion = waitForAgentUiStream({
      stream: new ReadableStream({
        start: (controller) => controller.error(error),
      }),
      waitUntilComplete: () => confirmation,
    }).then(
      () => {
        outcome = "unexpected success";
      },
      (failure) => {
        outcome = failure;
      },
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(outcome).toBeUndefined();
    confirmDelivery();
    await completion;
    expect(outcome).toBe(error);
  });

  it("drains the local stream to completion before propagating a mid-run remote transport failure", async () => {
    const remoteError = new Error("S2 realtime transport failed");
    let finishLocal!: () => void;
    const localFinishGate = new Promise<void>((resolve) => {
      finishLocal = resolve;
    });
    let onFinishRan = false;
    const localStream = new ReadableStream({
      async start(controller) {
        controller.enqueue({ type: "text-delta", delta: "working" });
        await localFinishGate;
        controller.enqueue({ type: "finish" });
        onFinishRan = true;
        controller.close();
      },
    });

    let settledError: unknown;
    const completion = waitForAgentUiStream({
      stream: localStream,
      waitUntilComplete: async () => {
        throw remoteError;
      },
    }).catch((error) => {
      settledError = error;
    });

    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(settledError).toBeUndefined();
    expect(onFinishRan).toBe(false);

    finishLocal();
    await completion;
    expect(onFinishRan).toBe(true);
    expect(settledError).toBe(remoteError);
  });

  it("prefers a local stream error over a remote transport error so real failures are not swallowed", async () => {
    const remoteError = new Error("S2 realtime transport failed");
    const localError = new Error("model execution failed");
    let triggerLocalError!: () => void;
    const localErrorGate = new Promise<void>((resolve) => {
      triggerLocalError = resolve;
    });
    const localStream = new ReadableStream({
      async start(controller) {
        await localErrorGate;
        controller.error(localError);
      },
    });

    const completion = waitForAgentUiStream({
      stream: localStream,
      waitUntilComplete: async () => {
        throw remoteError;
      },
    });

    triggerLocalError();
    await expect(completion).rejects.toBe(localError);
  });
});
