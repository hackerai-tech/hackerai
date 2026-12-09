import { render, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { GlobalStateProvider } from "../GlobalState";

describe("GlobalStateProvider referral attribution guard", () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    fetchMock.mockResolvedValue({
      ok: true,
      json: async () => ({ attributed: false }),
    });
    global.fetch = fetchMock as unknown as typeof fetch;
    jest.mocked(useAuth).mockReturnValue({
      user: { id: "user-123" },
      entitlements: ["pro-plan"],
      loading: false,
      isAuthenticated: true,
      signIn: jest.fn(),
      signOut: jest.fn(),
      organizationId: "org-1",
      refreshAuth: jest.fn(),
    } as unknown as ReturnType<typeof useAuth>);
  });

  it("skips POST /api/referrals/attribution when no pending referral cookie exists", async () => {
    render(
      <GlobalStateProvider hasPendingReferralAttribution={false}>
        <div />
      </GlobalStateProvider>,
    );

    await Promise.resolve();
    expect(
      fetchMock.mock.calls.filter(
        ([url]) => url === "/api/referrals/attribution",
      ),
    ).toHaveLength(0);
  });

  it("submits POST /api/referrals/attribution when a pending referral cookie is present", async () => {
    render(
      <GlobalStateProvider hasPendingReferralAttribution>
        <div />
      </GlobalStateProvider>,
    );

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith("/api/referrals/attribution", {
        method: "POST",
        credentials: "include",
      }),
    );
  });
});
