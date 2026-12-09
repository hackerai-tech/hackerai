const mockGetUserIDAndPro = jest.fn();
const mockGetFeatureFlagResult = jest.fn();
const mockCapture = jest.fn();
const mockShutdown = jest.fn(async () => undefined);
const mockBuildExtraUsageConfig = jest.fn();

jest.mock("next/server", () => ({
  NextResponse: {
    json: jest.fn((body: unknown) => ({ json: async () => body })),
  },
}));
jest.mock("@/lib/auth/get-user-id", () => ({
  getUserIDAndPro: (...args: unknown[]) => mockGetUserIDAndPro(...args),
}));
jest.mock("@/app/posthog", () => ({
  __esModule: true,
  default: () => ({
    getFeatureFlagResult: mockGetFeatureFlagResult,
    capture: mockCapture,
    shutdown: mockShutdown,
  }),
}));
jest.mock("@/lib/db/actions", () => ({
  getUserCustomization: jest.fn(async () => null),
}));
jest.mock("@/lib/api/chat-stream-helpers", () => ({
  buildExtraUsageConfig: (...args: unknown[]) =>
    mockBuildExtraUsageConfig(...args),
}));

const { GET } = jest.requireActual<typeof import("../route")>("../route");
const request = {} as Parameters<typeof GET>[0];

describe("GET /api/experiments/pro-plus-max-included", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetUserIDAndPro.mockResolvedValue({
      userId: "user-1",
      subscription: "pro-plus",
    });
    mockBuildExtraUsageConfig.mockResolvedValue({
      enabled: true,
      hasBalance: true,
      autoReloadEnabled: false,
    });
  });

  it.each([
    ["test", true],
    ["control", false],
  ])(
    "records exposure for the %s arm and returns its access",
    async (variant, maxIncluded) => {
      mockGetFeatureFlagResult.mockResolvedValue({ enabled: true, variant });

      const response = await GET(request);

      await expect(response.json()).resolves.toEqual({ maxIncluded });
      expect(mockCapture).toHaveBeenCalledWith(
        expect.objectContaining({
          distinctId: "user-1",
          event: "pro_plus_max_included_exposed",
          properties: expect.objectContaining({
            "$feature/pro_plus_max_included_v1": variant,
            extra_usage_available: true,
          }),
        }),
      );
      expect(mockShutdown).toHaveBeenCalled();
    },
  );

  it("does not evaluate or expose other plans", async () => {
    mockGetUserIDAndPro.mockResolvedValue({
      userId: "user-1",
      subscription: "ultra",
    });

    const response = await GET(request);

    await expect(response.json()).resolves.toEqual({ maxIncluded: false });
    expect(mockGetFeatureFlagResult).not.toHaveBeenCalled();
    expect(mockCapture).not.toHaveBeenCalled();
  });

  it("records no exposure when assignment is unavailable", async () => {
    mockGetFeatureFlagResult.mockRejectedValue(new Error("timeout"));

    const response = await GET(request);

    await expect(response.json()).resolves.toEqual({ maxIncluded: false });
    expect(mockCapture).not.toHaveBeenCalled();
  });
});
