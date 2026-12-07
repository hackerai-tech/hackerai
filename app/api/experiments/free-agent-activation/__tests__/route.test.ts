/**
 * @jest-environment node
 */
import { NextRequest } from "next/server";
import { ChatSDKError } from "@/lib/errors";
import { GET } from "../route";

const mockGetUserIDAndPro = jest.fn();
jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: (...args: unknown[]) => mockGetUserIDAndPro(...args),
}));

const mockGetFeatureFlagResult = jest.fn();
const mockCapture = jest.fn();
const errorListeners = new Set<(error: unknown) => void>();
const createPostHog = () => ({
  getFeatureFlagResult: mockGetFeatureFlagResult,
  capture: mockCapture,
  on: (event: string, listener: (error: unknown) => void) => {
    if (event !== "error") return () => {};
    errorListeners.add(listener);
    return () => errorListeners.delete(listener);
  },
  shutdown: jest.fn(async () => undefined),
});
const mockPostHogClient = jest.fn(createPostHog);
jest.mock("@/app/posthog", () => ({
  __esModule: true,
  default: () => mockPostHogClient(),
}));

const stored = new Map<string, number>();
const mockScard = jest.fn(async (key: string) => stored.get(key) ?? 0);
// First-assignment marker get-or-set (telemetry only).
const markers = new Map<string, number>();
const mockEval = jest.fn(
  async (_script: string, [key]: string[], [now]: string[]) => {
    if (!markers.has(key)) markers.set(key, Number(now));
    return markers.get(key);
  },
);
const createRedis = () => ({ scard: mockScard, eval: mockEval });
const mockCreateRedisClient = jest.fn<
  ReturnType<typeof createRedis> | null,
  []
>(createRedis);
jest.mock("@/lib/rate-limit/redis", () => ({
  createRedisClient: () => mockCreateRedisClient(),
}));

const SUBJECT = "free_quota:v2:private-subject";
const CUTOFF = "2026-11-15T00:00:00.000Z";
const eligibleIdentity = {
  userId: "user_private",
  subscription: "free",
  emailVerified: true,
  accountCreatedAt: "2026-11-15T09:00:00.000Z",
  freeUsageQuotaSubject: SUBJECT,
};

const request = () =>
  new NextRequest(
    "https://app.example.test/api/experiments/free-agent-activation",
    {
      headers: {
        "user-agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36",
        "x-vercel-ip-country": "US",
      },
    },
  );

const DIAGNOSTIC_EVENT = "free_agent_activation_status_unavailable";
/** Parsed status diagnostics; other console rows (storage warnings) are kept. */
const statusDiagnostics = (warn: jest.SpyInstance) =>
  warn.mock.calls.flatMap(([row]) => {
    if (typeof row !== "string") return [];
    try {
      const parsed = JSON.parse(row);
      return parsed?.event === DIAGNOSTIC_EVENT ? [parsed] : [];
    } catch {
      return [];
    }
  });
const diagnostic = (cause: string, phase?: string) => ({
  level: "warn",
  event: DIAGNOSTIC_EVENT,
  service: "free-agent-activation",
  version: 1,
  status: 503,
  cause,
  ...(phase ? { phase } : {}),
});

describe("GET /api/experiments/free-agent-activation", () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    mockPostHogClient.mockImplementation(createPostHog);
    mockCreateRedisClient.mockImplementation(createRedis);
    stored.clear();
    markers.clear();
    errorListeners.clear();
    stored.set(`free_agent_activation:v1:${SUBJECT}`, 3);
    mockGetUserIDAndPro.mockResolvedValue(eligibleIdentity);
    mockGetFeatureFlagResult.mockResolvedValue({
      key: "free_agent_activation_gate_v1",
      enabled: true,
      variant: "test",
      payload: { new_users_from: CUTOFF },
    });
  });

  it("returns only the client-safe status, uncached", async () => {
    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const text = await response.text();
    expect(JSON.parse(text)).toEqual({
      status: {
        variant: "test",
        completedAskResponses: 3,
        introLimit: 3,
        requiresAgent: true,
      },
    });
    for (const secret of ["user_private", SUBJECT, CUTOFF, "free_quota"]) {
      expect(text).not.toContain(secret);
    }
    // Server assignment is recorded for the denominator; lookup is not exposure.
    expect(mockCapture).toHaveBeenCalledTimes(1);
    expect(mockCapture).toHaveBeenCalledWith(
      expect.objectContaining({
        distinctId: "user_private",
        event: "free_agent_activation_assigned",
      }),
    );
  });

  it.each([
    ["an upgraded account", { ...eligibleIdentity, subscription: "pro" }],
    [
      "an account created before the cutoff",
      {
        ...eligibleIdentity,
        accountCreatedAt: "2026-11-01T00:00:00.000Z",
      },
    ],
  ])("returns null for %s", async (_, identity) => {
    mockGetUserIDAndPro.mockResolvedValue(identity);
    const response = await GET(request());
    await expect(response.json()).resolves.toEqual({ status: null });
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it("returns null under the kill switch without touching stored progress", async () => {
    mockGetFeatureFlagResult.mockResolvedValue({
      key: "free_agent_activation_gate_v1",
      enabled: false,
      variant: undefined,
      payload: undefined,
    });
    const response = await GET(request());
    await expect(response.json()).resolves.toEqual({ status: null });
    expect(stored.get(`free_agent_activation:v1:${SUBJECT}`)).toBe(3);
  });

  it.each<[string, () => void]>([
    [
      "the flag service request fails",
      () =>
        mockGetFeatureFlagResult.mockImplementation(async () => {
          for (const listener of errorListeners) listener(new Error("network"));
          return undefined;
        }),
    ],
    [
      "the flag lookup rejects",
      () => mockGetFeatureFlagResult.mockRejectedValue(new Error("network")),
    ],
    [
      "the stored count cannot be read",
      () => mockScard.mockRejectedValueOnce(new Error("redis down")),
    ],
  ])(
    "returns an uncached 503 (unknown, not unenrolled) when %s",
    async (_, arrange) => {
      jest.spyOn(console, "warn").mockImplementation(() => {});
      arrange();
      const response = await GET(request());
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      await expect(response.json()).resolves.toEqual({ status: null });
    },
  );

  it("recovers from an unknown status to the gated status once storage answers", async () => {
    jest.spyOn(console, "warn").mockImplementation(() => {});
    mockScard.mockRejectedValueOnce(new Error("redis down"));
    expect((await GET(request())).status).toBe(503);

    const response = await GET(request());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      status: expect.objectContaining({ requiresAgent: true }),
    });
  });

  it("requires authentication", async () => {
    mockGetUserIDAndPro.mockRejectedValue(
      new ChatSDKError("unauthorized:auth"),
    );
    const response = await GET(request());
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mockGetFeatureFlagResult).not.toHaveBeenCalled();
  });

  it("returns an uncached null status on an unexpected failure", async () => {
    mockGetUserIDAndPro.mockRejectedValue(new Error("boom"));
    const response = await GET(request());
    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({ status: null });
  });

  describe("503 cause diagnostic", () => {
    const expectUnavailable = async (response: Response) => {
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      await expect(response.json()).resolves.toEqual({ status: null });
    };

    it.each<[string, () => void, ReturnType<typeof diagnostic>, boolean]>([
      [
        "the flag service request fails",
        () =>
          mockGetFeatureFlagResult.mockImplementation(async () => {
            for (const listener of errorListeners)
              listener(new Error("network"));
            return undefined;
          }),
        diagnostic("enrollment_unresolved"),
        false,
      ],
      [
        "the flag lookup rejects",
        () => mockGetFeatureFlagResult.mockRejectedValue(new Error("network")),
        diagnostic("enrollment_unresolved"),
        false,
      ],
      [
        "the stored count cannot be read",
        () => mockScard.mockRejectedValueOnce(new Error("redis down")),
        diagnostic("progress_unavailable"),
        true,
      ],
      [
        // No storage warning is logged on this path.
        "progress storage is not configured",
        () => mockCreateRedisClient.mockReturnValue(null),
        diagnostic("progress_unavailable"),
        false,
      ],
    ])(
      "records one closed cause row when %s",
      async (_, arrange, expected, storageWarning) => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
        arrange();

        await expectUnavailable(await GET(request()));

        expect(statusDiagnostics(warn)).toEqual([expected]);
        // The existing storage warning is still the only storage signal.
        const storageRows = warn.mock.calls.filter(
          ([row]) =>
            typeof row === "string" &&
            row.includes("free_agent_activation_storage_unavailable"),
        );
        expect(storageRows).toHaveLength(storageWarning ? 1 : 0);
        const logged = JSON.stringify(warn.mock.calls);
        for (const secret of [
          "user_private",
          SUBJECT,
          CUTOFF,
          "network",
          "redis down",
        ]) {
          expect(logged).not.toContain(secret);
        }
      },
    );

    it.each<[string, () => void, string]>([
      [
        "identity",
        () => mockGetUserIDAndPro.mockRejectedValue(new Error("identity boom")),
        "identity",
      ],
      [
        "enrollment",
        () =>
          mockPostHogClient.mockImplementation(() => {
            throw new Error("client boom");
          }),
        "enrollment",
      ],
      [
        "progress",
        () =>
          mockCreateRedisClient.mockImplementation(() => {
            throw new Error("storage boom");
          }),
        "progress",
      ],
    ])(
      "records the %s phase of an unexpected failure without its message",
      async (_, arrange, phase) => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
        arrange();

        await expectUnavailable(await GET(request()));

        expect(statusDiagnostics(warn)).toEqual([
          diagnostic("unexpected_error", phase),
        ]);
        expect(JSON.stringify(warn.mock.calls)).not.toMatch(
          /boom|user_private/,
        );
      },
    );

    it.each<[string, () => void, number]>([
      ["an enrolled status", () => {}, 200],
      [
        "a known exclusion",
        () =>
          mockGetUserIDAndPro.mockResolvedValue({
            ...eligibleIdentity,
            subscription: "pro",
          }),
        200,
      ],
      [
        "an authentication failure",
        () =>
          mockGetUserIDAndPro.mockRejectedValue(
            new ChatSDKError("unauthorized:auth"),
          ),
        401,
      ],
    ])("records nothing for %s", async (_, arrange, status) => {
      const warn = jest.spyOn(console, "warn").mockImplementation(() => {});
      arrange();

      expect((await GET(request())).status).toBe(status);

      expect(statusDiagnostics(warn)).toEqual([]);
    });

    it.each<[string, () => void]>([
      [
        "a direct unavailable result",
        () => mockGetFeatureFlagResult.mockRejectedValue(new Error("network")),
      ],
      [
        "an unexpected failure",
        () => mockGetUserIDAndPro.mockRejectedValue(new Error("boom")),
      ],
    ])(
      "keeps the 503 response when the logger throws on %s",
      async (_, arrange) => {
        const warn = jest.spyOn(console, "warn").mockImplementation(() => {
          throw new Error("logger down");
        });
        arrange();

        await expectUnavailable(await GET(request()));
        // Logged once, then not retried through the unexpected-error path.
        expect(warn).toHaveBeenCalledTimes(1);
      },
    );
  });
});
