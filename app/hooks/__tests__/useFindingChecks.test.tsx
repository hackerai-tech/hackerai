import { renderHook } from "@testing-library/react";
import useSWR from "swr";
import { useFindingChecksEnabled } from "../useFindingChecks";

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: { id: "user-1" } }),
}));
let mockSubscription: string | undefined = "pro";
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({ subscription: mockSubscription }),
}));
jest.mock("convex/react", () => ({
  useQueries: () => ({}),
}));
jest.mock("swr", () => ({
  __esModule: true,
  default: jest.fn(),
}));

const mockedUseSWR = jest.mocked(useSWR);

beforeEach(() => {
  jest.clearAllMocks();
  mockSubscription = "pro";
});

describe("useFindingChecksEnabled", () => {
  it("returns true when enabled and no error is present", () => {
    mockedUseSWR.mockReturnValue({ data: true, error: undefined } as any);
    const { result } = renderHook(() => useFindingChecksEnabled());
    expect(result.current).toBe(true);
  });

  it("closes the gate when a refresh fails even if stale data is true", () => {
    mockedUseSWR.mockReturnValue({
      data: true,
      error: new Error("network error"),
    } as any);
    const { result } = renderHook(() => useFindingChecksEnabled());
    expect(result.current).toBe(false);
  });

  it("stays false on Free even if cached data is true", () => {
    mockSubscription = "free";
    mockedUseSWR.mockReturnValue({ data: true, error: undefined } as any);
    const { result } = renderHook(() => useFindingChecksEnabled());
    expect(result.current).toBe(false);
  });
});
