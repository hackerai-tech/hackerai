/** @jest-environment node */
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import zlib from "node:zlib";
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
  getStreamContext: mockGetStreamContext,
}));

jest.mock("@/lib/auth/get-user-id", () => ({
  getUserID: mockGetUserID,
}));

jest.mock("@/lib/db/actions", () => ({
  getChatById: mockGetChatById,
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
  createCancellationSubscriber: mockCreateCancellationSubscriber,
  createPreemptiveTimeout: mockCreatePreemptiveTimeout,
}));

jest.mock("@/lib/posthog/server", () => ({
  phLogger: {
    event: jest.fn(),
  },
}));

jest.mock("@/lib/suspensions", () => ({
  assertUserCanAccessChatHistory: mockAssertUserCanAccessChatHistory,
}));

const request = {} as any;
const paramsFor = (id = "chat-1") => ({
  params: Promise.resolve({ id }),
});

describe("GET /api/chat/[id]/stream", () => {
  let errorSpy: jest.SpiedFunction<typeof console.error>;

  beforeEach(() => {
    jest.clearAllMocks();
    errorSpy = jest.spyOn(console, "error").mockImplementation(() => {});
    mockGetUserID.mockResolvedValue("user-1" as never);
    mockAssertUserCanAccessChatHistory.mockResolvedValue(undefined as never);
    mockGetChatById.mockResolvedValue({
      id: "chat-1",
      user_id: "user-1",
    } as never);
    mockGetStreamContext.mockReturnValue(null);
    mockCreatePreemptiveTimeout.mockReturnValue({
      clear: jest.fn(),
      isPreemptive: jest.fn(() => false),
      getTriggerTime: jest.fn(() => null),
    } as never);
    mockCreateCancellationSubscriber.mockResolvedValue({
      stop: jest.fn(async () => {}),
      isUsingPubSub: false,
      shouldSkipSave: () => false,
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

  it("serves resumed SSE compressed with gzip when Accept-Encoding accepts gzip and plain UTF-8 when rejected", async () => {
    const { GET } = await import("../route");
    const resumedSse = [
      'data: {"type":"start","messageId":"m1"}\n\n',
      'data: {"type":"text-delta","id":"t1","delta":"resumed content"}\n\n',
      'data: {"type":"finish","finishReason":"stop"}\n\n',
    ];

    const makeResumedStream = () =>
      new ReadableStream<string>({
        start(controller) {
          for (const frame of resumedSse) controller.enqueue(frame);
          controller.close();
        },
      });

    mockGetChatById.mockResolvedValue({
      id: "chat-1",
      user_id: "user-1",
      active_stream_id: "stream-1",
    } as never);
    mockGetStreamContext.mockReturnValue({
      resumableStream: jest.fn(async () => makeResumedStream()),
    } as never);

    // 1. Client accepts gzip
    const gzipReq = {
      headers: new Headers({ "accept-encoding": "br, gzip" }),
      signal: new AbortController().signal,
    } as any;
    const gzipResp = await GET(gzipReq, paramsFor());
    expect(gzipResp.status).toBe(200);
    expect(gzipResp.headers.get("content-encoding")).toBe("gzip");
    expect(gzipResp.headers.get("vary")).toBe("Accept-Encoding");
    expect(gzipResp.headers.get("cache-control")).toBe(
      "no-cache, no-transform",
    );
    expect(gzipResp.headers.get("transfer-encoding")).toBeNull();

    const gzipBuf = Buffer.from(await gzipResp.arrayBuffer());
    expect(zlib.gunzipSync(gzipBuf).toString("utf8")).toBe(resumedSse.join(""));

    // 2. Client rejects gzip (`gzip;q=0`)
    const plainReq = {
      headers: new Headers({ "accept-encoding": "gzip;q=0" }),
      signal: new AbortController().signal,
    } as any;
    const plainResp = await GET(plainReq, paramsFor());
    expect(plainResp.status).toBe(200);
    expect(plainResp.headers.get("content-encoding")).toBeNull();
    expect(plainResp.headers.get("vary")).toBe("Accept-Encoding");
    expect(plainResp.headers.get("cache-control")).toBe(
      "no-cache, no-transform",
    );
    expect(await plainResp.text()).toBe(resumedSse.join(""));
  });
});
