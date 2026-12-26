/** @jest-environment node */
import type { NextRequest } from "next/server";
import { ChatSDKError } from "@/lib/errors";

jest.mock("next/server", () => ({}));
jest.mock("@/lib/posthog/server", () => ({ phLogger: { warn: jest.fn() } }));
class MockResponse {
  readonly status: number;
  readonly headers: Record<string, string>;
  constructor(
    private body: unknown,
    init?: { status?: number; headers?: Record<string, string> },
  ) {
    this.status = init?.status ?? 200;
    this.headers = init?.headers ?? {};
  }
  static json(
    body: unknown,
    init?: { status?: number; headers?: Record<string, string> },
  ) {
    return new MockResponse(body, init);
  }
  async json() {
    return this.body;
  }
  async text() {
    return this.body === null || this.body === undefined
      ? ""
      : (this.body as string);
  }
}
Object.defineProperty(globalThis, "Response", {
  configurable: true,
  value: MockResponse,
});
jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: (...args: unknown[]) => mockAuth(...args),
}));
jest.mock("@/lib/findings/bounty-policy", () => ({
  isFindingBountyReportEnabled: (...args: unknown[]) => mockEnabled(...args),
}));
jest.mock("@/lib/findings/independent-check-policy", () => ({
  canUseFindingChecks: (...args: unknown[]) => mockChecks(...args),
}));
jest.mock("@/lib/findings/bounty-report-service", () => ({
  getBountyReportView: (...args: unknown[]) => mockView(...args),
  renderBountyReportDownload: (...args: unknown[]) => mockDownload(...args),
  setBountySecretDecision: (...args: unknown[]) => mockDecide(...args),
}));
import * as route from "../route";

const mockEnabled = jest.fn(),
  mockAuth = jest.fn(),
  mockChecks = jest.fn(),
  mockView = jest.fn(),
  mockDownload = jest.fn(),
  mockDecide = jest.fn();

const get = (params: Record<string, string>, ifNoneMatch?: string) =>
  ({
    signal: new AbortController().signal,
    headers: new Headers(
      ifNoneMatch ? { "if-none-match": ifNoneMatch } : undefined,
    ),
    nextUrl: { searchParams: new URLSearchParams(params) },
  }) as unknown as NextRequest;
const post = (body: unknown) =>
  ({ json: async () => body }) as unknown as NextRequest;

const blockedChecks = [
  { id: "secrets", status: "block", message: "Choose Redact or Keep." },
];

describe("/api/finding-bounty-reports", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuth.mockResolvedValue({ userId: "owner", subscription: "pro" });
    mockEnabled.mockResolvedValue(true);
    mockChecks.mockResolvedValue(false);
  });

  it("asks for the independent check only when this user may see it", async () => {
    mockView.mockResolvedValue({ success: true, version: 1 });
    mockDownload.mockResolvedValue({
      success: false,
      error: "refuted",
      message: "Confirm first.",
    });
    mockChecks.mockResolvedValue(true);
    await route.GET(get({ findingId: "f1" }));
    expect(mockChecks).toHaveBeenCalledWith("owner", "pro");
    expect(mockView).toHaveBeenCalledWith({
      userId: "owner",
      findingId: "f1",
      independentCheck: true,
    });
    const refused = await route.GET(
      get({ findingId: "f1", format: "markdown" }),
    );
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: "refuted" });
    await route.GET(
      get({ findingId: "f1", format: "markdown", confirmRefuted: "1" }),
    );
    expect(mockDownload.mock.calls.map(([args]) => args)).toEqual([
      expect.not.objectContaining({ confirmRefuted: true }),
      expect.objectContaining({ independentCheck: true, confirmRefuted: true }),
    ]);
  });

  it("requires a signed-in user before reading or deciding anything", async () => {
    const unauthorized = new ChatSDKError("unauthorized:auth");
    jest
      .spyOn(unauthorized, "toResponse")
      .mockReturnValue({ status: 401 } as Response);
    mockAuth.mockRejectedValue(unauthorized);
    expect((await route.GET(get({ findingId: "f1" }))).status).toBe(401);
    expect(
      (
        await route.POST(
          post({
            findingId: "f1",
            version: 1,
            secretId: "s",
            decision: "keep",
          }),
        )
      ).status,
    ).toBe(401);
    expect(mockEnabled).not.toHaveBeenCalled();
    expect(mockView).not.toHaveBeenCalled();
    expect(mockDecide).not.toHaveBeenCalled();
  });

  it("reads and changes nothing when the rollout is off", async () => {
    mockEnabled.mockResolvedValue(false);
    const read = await route.GET(get({ findingId: "f1" }));
    expect(await read.json()).toEqual({ enabled: false });
    // A download fails, so the state body is never saved as the report.
    const download = await route.GET(
      get({ findingId: "f1", format: "markdown" }),
    );
    expect(download.status).toBe(404);
    expect(await download.json()).toEqual({
      message: "Bug bounty reports are not available.",
    });
    const decided = await route.POST(
      post({ findingId: "f1", version: 1, secretId: "s", decision: "redact" }),
    );
    expect(decided.status).toBe(404);
    expect(mockDownload).not.toHaveBeenCalled();
    expect(mockView).not.toHaveBeenCalled();
    expect(mockDecide).not.toHaveBeenCalled();
  });

  it("refuses the download while a check blocks it", async () => {
    mockDownload.mockResolvedValue({
      success: false,
      error: "blocked",
      message: "Resolve the checklist before downloading the report.",
      checks: blockedChecks,
    });
    const response = await route.GET(
      get({ findingId: "f1", version: "2", format: "markdown" }),
    );
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "blocked",
      message: "Resolve the checklist before downloading the report.",
      checks: blockedChecks,
    });
    expect(mockDownload).toHaveBeenCalledWith({
      userId: "owner",
      findingId: "f1",
      version: 2,
    });
  });

  it("downloads the signed-in owner's report as uncached Markdown", async () => {
    mockDownload.mockResolvedValue({
      success: true,
      version: 3,
      markdown: "# Report\n",
    });
    const response = (await route.GET(
      get({ findingId: "f1", format: "markdown" }),
    )) as unknown as MockResponse;
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("# Report\n");
    expect(response.headers).toEqual({
      "Cache-Control": "no-store",
      "Content-Type": "text/markdown; charset=utf-8",
      "Content-Disposition": 'attachment; filename="bug-bounty-report-v3.md"',
      "X-Content-Type-Options": "nosniff",
    });
    expect(mockDownload).toHaveBeenCalledWith({
      userId: "owner",
      findingId: "f1",
    });
  });

  it("returns the owner's redacted view with private ETag revalidation and 304 support", async () => {
    const view = {
      version: 1,
      versions: [1],
      createdAt: 5,
      markdown: "# Report <REDACTED_HIGH_ENTROPY_1>\n",
      checks: blockedChecks,
      canExport: false,
      secrets: [],
    };
    mockView.mockResolvedValue({ success: true, ...view });
    const response = (await route.GET(
      get({ findingId: "f1" }),
    )) as unknown as MockResponse;
    expect(await response.json()).toEqual({ enabled: true, ...view });
    expect(response.headers).toEqual({
      "Cache-Control": "private, no-cache",
      Vary: "Cookie",
      ETag: expect.stringMatching(/^W\/"/),
    });

    const cached = (await route.GET(
      get({ findingId: "f1" }, response.headers.ETag),
    )) as unknown as MockResponse;
    expect(cached.status).toBe(304);
    expect(cached.headers["Cache-Control"]).toBe("private, no-cache");
    expect(cached.headers.Vary).toBe("Cookie");
    expect(await cached.text()).toBe("");

    const unauthorized = new ChatSDKError("unauthorized:auth");
    jest
      .spyOn(unauthorized, "toResponse")
      .mockReturnValue({ status: 401 } as Response);
    mockAuth.mockRejectedValueOnce(unauthorized);
    expect((await route.GET(get({ findingId: "f1" }, "*"))).status).toBe(401);
  });

  it("validates input before calling the service", async () => {
    expect((await route.GET(get({}))).status).toBe(400);
    expect(
      (await route.GET(get({ findingId: "f1", version: "0" }))).status,
    ).toBe(400);
    expect(
      (
        await route.POST(
          post({ findingId: "f1", version: 1, secretId: "s", decision: "x" }),
        )
      ).status,
    ).toBe(400);
    expect(mockView).not.toHaveBeenCalled();
    expect(mockDecide).not.toHaveBeenCalled();
  });

  it("records a decision for the signed-in owner", async () => {
    mockDecide.mockResolvedValue({
      success: false,
      error: "invalid",
      message: "This value can't be kept: it is not in the finding itself.",
    });
    const response = await route.POST(
      post({ findingId: "f1", version: 2, secretId: "s", decision: "keep" }),
    );
    expect(response.status).toBe(400);
    expect(mockDecide).toHaveBeenCalledWith({
      userId: "owner",
      findingId: "f1",
      version: 2,
      secretId: "s",
      decision: "keep",
    });
  });
});
