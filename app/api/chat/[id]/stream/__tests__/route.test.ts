import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { ChatSDKError } from "@/lib/errors";

const mockGetUserID = jest.fn();
const mockGetChatById = jest.fn();
const mockAssertUserCanAccessChatHistory = jest.fn();
const mockGetStreamContext = jest.fn(() => null);
const mockCreateCancellationSubscriber = jest.fn();
const mockCreatePreemptiveTimeout = jest.fn();

jest.mock("ai", () => ({
  createUIMessageStream: jest.fn(),
  JsonToSseTransformStream: jest.fn(),
}));

jest.mock("@/lib/api/chat-handler", () => ({
  getStreamContext: () => mockGetStreamContext(),
}));

jest.mock("@/lib/auth/get-user-id", () => ({
  getUserID: mockGetUserID,
}));

jest.mock("@/lib/db/actions", () => ({
  getChatStatusForBackend: mockGetChatById,
}));

jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: jest.fn(() => ({
    mutation: jest.fn(),
    query: jest.fn(),
  })),
}));

jest.mock("@/convex/_generated/api", () => ({
  api: {
    chatStreams: {
      prepareForNewStream: "prepareForNewStream",
    },
  },
}));

jest.mock("@/lib/utils/stream-cancellation", () => ({
  createCancellationSubscriber: (...args: unknown[]) =>
    mockCreateCancellationSubscriber(...args),
  createPreemptiveTimeout: (...args: unknown[]) =>
    mockCreatePreemptiveTimeout(...args),
}));

jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    event: jest.fn(),
    info: jest.fn(),
    flush: jest.fn(async () => undefined),
  },
}));

jest.mock("@/lib/suspensions", () => ({
  assertUserCanAccessChatHistory: mockAssertUserCanAccessChatHistory,
}));

const request = {} as any;
const paramsFor = (id = "chat-1") => ({
  params: Promise.resolve({ id }),
});

function installResponseShim() {
  class ResponseShim {
    status: number;
    body: unknown;

    constructor(body: unknown, init?: ResponseInit) {
      this.body = body;
      this.status = init?.status ?? 200;
    }

    static json(body: unknown, init?: ResponseInit) {
      return {
        status: init?.status ?? 200,
        json: async () => body,
        text: async () =>
          typeof body === "string" ? body : JSON.stringify(body ?? ""),
      };
    }
  }
  (globalThis as any).Response = ResponseShim;
}

describe("GET /api/chat/[id]/stream", () => {
  let errorSpy: jest.SpiedFunction<typeof console.error>;

  beforeEach(() => {
    installResponseShim();
    jest.clearAllMocks();
    mockGetStreamContext.mockReturnValue(null);
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    mockGetUserID.mockResolvedValue("user-1" as never);
    mockAssertUserCanAccessChatHistory.mockResolvedValue(undefined as never);
    mockGetChatById.mockResolvedValue({
      id: "chat-1",
      user_id: "user-1",
    } as never);
  });

  afterEach(() => {
    errorSpy.mockRestore();
  });

  it("preserves transient database errors instead of returning chat not found", async () => {
    const { GET } = await import("../route");
    mockGetChatById.mockRejectedValue(
      new ChatSDKError(
        "offline:database",
        "Database temporarily unavailable: chats.getChatById: fetch failed",
      ) as never,
    );

    const response = await GET(request, paramsFor());
    const body = await response.json();

    expect(response.status).toBe(503);
    expect(body).toEqual({
      code: "",
      message: "Something went wrong. Please try again later.",
    });
  });

  it("returns chat not found when the chat row is absent", async () => {
    const { GET } = await import("../route");
    mockGetChatById.mockResolvedValue(null as never);

    const response = await GET(request, paramsFor());
    const body = await response.json();

    expect(response.status).toBe(404);
    expect(body).toMatchObject({
      code: "not_found:chat",
    });
  });

  it("stops the cancellation subscriber and detaches per-chunk abort listeners on normal stream completion", async () => {
    const { GET } = await import("../route");
    mockGetChatById.mockResolvedValue({
      id: "chat-1",
      user_id: "user-1",
      active_stream_id: "stream-1",
    } as never);

    const chunkCount = 50;
    const upstream = new ReadableStream<string>({
      start(controller) {
        for (let i = 0; i < chunkCount; i++) {
          controller.enqueue(`data: {"chunk":${i}}\n\n`);
        }
        controller.close();
      },
    });
    mockGetStreamContext.mockReturnValue({
      resumableStream: jest.fn(async () => upstream),
    } as never);

    let capturedAbortController: AbortController | undefined;
    let addedAbortListeners = 0;
    let removedAbortListeners = 0;
    const clearPreemptive = jest.fn();
    mockCreatePreemptiveTimeout.mockImplementation((opts: any) => {
      capturedAbortController = opts.abortController;
      const origAdd = opts.abortController.signal.addEventListener.bind(
        opts.abortController.signal,
      );
      const origRemove = opts.abortController.signal.removeEventListener.bind(
        opts.abortController.signal,
      );
      opts.abortController.signal.addEventListener = ((...args: any[]) => {
        if (args[0] === "abort") addedAbortListeners++;
        return origAdd(...(args as [any, any, any]));
      }) as any;
      opts.abortController.signal.removeEventListener = ((...args: any[]) => {
        if (args[0] === "abort") removedAbortListeners++;
        return origRemove(...(args as [any, any, any]));
      }) as any;
      return {
        clear: clearPreemptive,
        isPreemptive: () => false,
        getTriggerTime: () => null,
      };
    });

    const stopSubscriber = jest.fn(async () => undefined);
    mockCreateCancellationSubscriber.mockResolvedValue({
      stop: stopSubscriber,
      isUsingPubSub: true,
      shouldSkipSave: () => false,
    } as never);

    const reqAbortController = new AbortController();
    let reqAdded = 0;
    let reqRemoved = 0;
    const origReqAdd = reqAbortController.signal.addEventListener.bind(
      reqAbortController.signal,
    );
    const origReqRemove = reqAbortController.signal.removeEventListener.bind(
      reqAbortController.signal,
    );
    reqAbortController.signal.addEventListener = ((...args: any[]) => {
      if (args[0] === "abort") reqAdded++;
      return origReqAdd(...(args as [any, any, any]));
    }) as any;
    reqAbortController.signal.removeEventListener = ((...args: any[]) => {
      if (args[0] === "abort") reqRemoved++;
      return origReqRemove(...(args as [any, any, any]));
    }) as any;

    const response = (await GET(
      {
        headers: new Headers(),
        signal: reqAbortController.signal,
      } as any,
      paramsFor(),
    )) as any;

    expect(response.status).toBe(200);
    const reader = response.body.getReader();
    const received: string[] = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received.push(value);
    }

    expect(received).toHaveLength(chunkCount);
    expect(capturedAbortController).toBeDefined();
    expect(stopSubscriber).toHaveBeenCalledTimes(1);
    expect(clearPreemptive).toHaveBeenCalledTimes(1);
    expect(addedAbortListeners).toBeGreaterThan(0);
    expect(removedAbortListeners).toBe(addedAbortListeners);
    expect(reqAdded).toBe(1);
    expect(reqRemoved).toBe(1);
  });

  it("cancels the upstream reader and stops the cancellation subscriber when aborted mid-stream", async () => {
    const { GET } = await import("../route");
    mockGetChatById.mockResolvedValue({
      id: "chat-1",
      user_id: "user-1",
      active_stream_id: "stream-2",
    } as never);

    const upstreamCancel = jest.fn(
      () =>
        new Promise<void>(() => {
          // Simulate a Redis unsubscribe hanging indefinitely during an outage.
        }),
    );
    let reads = 0;
    const upstream = new ReadableStream<string>({
      pull(controller) {
        if (reads++ === 0) {
          controller.enqueue('data: {"chunk":0}\n\n');
          return;
        }
        return new Promise(() => {
          // Hold open until canceled.
        });
      },
      cancel: upstreamCancel,
    });
    mockGetStreamContext.mockReturnValue({
      resumableStream: jest.fn(async () => upstream),
    } as never);

    let streamAbortController!: AbortController;
    const clearPreemptive = jest.fn();
    mockCreatePreemptiveTimeout.mockImplementation((opts: any) => {
      streamAbortController = opts.abortController;
      return {
        clear: clearPreemptive,
        isPreemptive: () => false,
        getTriggerTime: () => null,
      };
    });

    const stopSubscriber = jest.fn(async () => undefined);
    mockCreateCancellationSubscriber.mockResolvedValue({
      stop: stopSubscriber,
      isUsingPubSub: false,
      shouldSkipSave: () => false,
    } as never);

    const response = (await GET(
      {
        headers: new Headers(),
        signal: new AbortController().signal,
      } as any,
      paramsFor(),
    )) as any;

    const reader = response.body.getReader();
    expect(await reader.read()).toEqual({
      done: false,
      value: 'data: {"chunk":0}\n\n',
    });

    const pendingRead = reader.read();
    streamAbortController.abort();
    expect(await pendingRead).toEqual({ done: true, value: undefined });
    expect(stopSubscriber).toHaveBeenCalledTimes(1);
    expect(clearPreemptive).toHaveBeenCalledTimes(1);
    expect(upstreamCancel).toHaveBeenCalledTimes(1);
  });

  it("returns 204 without opening a cancellation subscriber when request is already aborted", async () => {
    const { GET } = await import("../route");
    mockGetChatById.mockResolvedValue({
      id: "chat-1",
      user_id: "user-1",
      active_stream_id: "stream-3",
    } as never);

    const upstreamCancel = jest.fn(async () => undefined);
    const upstream = new ReadableStream<string>({
      start(controller) {
        controller.enqueue('data: {"chunk":0}\n\n');
      },
      cancel: upstreamCancel,
    });
    mockGetStreamContext.mockReturnValue({
      resumableStream: jest.fn(async () => upstream),
    } as never);

    const clearPreemptive = jest.fn();
    mockCreatePreemptiveTimeout.mockReturnValue({
      clear: clearPreemptive,
      isPreemptive: () => false,
      getTriggerTime: () => null,
    });

    const alreadyAborted = new AbortController();
    alreadyAborted.abort();

    const response = (await GET(
      {
        headers: new Headers(),
        signal: alreadyAborted.signal,
      } as any,
      paramsFor(),
    )) as any;

    expect(response.status).toBe(204);
    expect(mockCreateCancellationSubscriber).not.toHaveBeenCalled();
    expect(clearPreemptive).toHaveBeenCalledTimes(1);
    expect(upstreamCancel).toHaveBeenCalledTimes(1);
  });

  it("stops emitting buffered replay chunks on abort and shares cleanup across concurrent cancel", async () => {
    const { GET } = await import("../route");
    mockGetChatById.mockResolvedValue({
      id: "chat-1",
      user_id: "user-1",
      active_stream_id: "stream-4",
    } as never);

    const upstream = new ReadableStream<string>({
      start(controller) {
        controller.enqueue('data: {"chunk":0}\n\n');
        controller.enqueue('data: {"chunk":1}\n\n');
        controller.enqueue('data: {"chunk":2}\n\n');
        controller.close();
      },
    });
    mockGetStreamContext.mockReturnValue({
      resumableStream: jest.fn(async () => upstream),
    } as never);

    let streamAbortController!: AbortController;
    mockCreatePreemptiveTimeout.mockImplementation((opts: any) => {
      streamAbortController = opts.abortController;
      return {
        clear: jest.fn(),
        isPreemptive: () => false,
        getTriggerTime: () => null,
      };
    });

    let resolveStop!: () => void;
    let stopResolved = false;
    const stopSubscriber = jest.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveStop = () => {
            stopResolved = true;
            resolve();
          };
        }),
    );
    mockCreateCancellationSubscriber.mockResolvedValue({
      stop: stopSubscriber,
      isUsingPubSub: false,
      shouldSkipSave: () => false,
    } as never);

    const response = (await GET(
      {
        headers: new Headers(),
        signal: new AbortController().signal,
      } as any,
      paramsFor(),
    )) as any;

    const reader = response.body.getReader();
    expect(await reader.read()).toEqual({
      done: false,
      value: 'data: {"chunk":0}\n\n',
    });

    // Abort before reading buffered chunks 1 & 2, then cancel concurrently while stop() is pending.
    streamAbortController.abort();
    const abortedRead = reader.read();
    await Promise.resolve();
    const cancelPromise = reader.cancel();
    let cancelSettled = false;
    void cancelPromise.then(() => {
      cancelSettled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(stopSubscriber).toHaveBeenCalledTimes(1);
    expect(cancelSettled).toBe(false);

    resolveStop();
    await expect(cancelPromise).resolves.toBeUndefined();
    await expect(abortedRead).resolves.toEqual({
      done: true,
      value: undefined,
    });
    expect(stopResolved).toBe(true);
  });
});
