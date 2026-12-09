import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { useAuth } from "@workos-inc/authkit-nextjs/components";

let mockPathname = "/c/chat-1";

jest.mock("next/navigation", () => ({
  usePathname: () => mockPathname,
}));

jest.mock("@/lib/intercom/client", () => ({
  shutdownIntercomSession: jest.fn(),
}));

const { shutdownIntercomSession } = jest.requireMock<
  typeof import("@/lib/intercom/client")
>("@/lib/intercom/client");
const { IntercomSessionCleanup } =
  require("../IntercomSessionCleanup") as typeof import("../IntercomSessionCleanup");

function setUser(userId: string | null, loading = false) {
  jest.mocked(useAuth).mockReturnValue({
    user: userId ? { id: userId } : null,
    entitlements: [],
    loading,
    isAuthenticated: Boolean(userId),
    signIn: jest.fn(),
    signOut: jest.fn(),
    organizationId: null,
    refreshAuth: jest.fn(),
  } as unknown as ReturnType<typeof useAuth>);
}

describe("IntercomSessionCleanup", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPathname = "/c/chat-1";
    setUser("user-1");
    global.fetch = jest.fn() as unknown as typeof fetch;
  });

  it("does nothing and makes no requests on normal authenticated routes", () => {
    render(<IntercomSessionCleanup />);
    expect(shutdownIntercomSession).not.toHaveBeenCalled();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("shuts down Intercom when navigating client-side to a suppressed abuse path", () => {
    const { rerender } = render(<IntercomSessionCleanup />);
    expect(shutdownIntercomSession).not.toHaveBeenCalled();

    mockPathname = "/abuse";
    rerender(<IntercomSessionCleanup />);
    expect(shutdownIntercomSession).toHaveBeenCalledTimes(1);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("shuts down Intercom on account switch or logout", () => {
    const { rerender } = render(<IntercomSessionCleanup />);
    expect(shutdownIntercomSession).not.toHaveBeenCalled();

    setUser("user-2");
    rerender(<IntercomSessionCleanup />);
    expect(shutdownIntercomSession).toHaveBeenCalledTimes(1);

    setUser(null);
    rerender(<IntercomSessionCleanup />);
    expect(shutdownIntercomSession).toHaveBeenCalledTimes(2);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("clears lingering Intercom cookies on fresh unauthenticated loads once auth resolves", () => {
    setUser(null, true);
    const { rerender } = render(<IntercomSessionCleanup />);
    expect(shutdownIntercomSession).not.toHaveBeenCalled();

    setUser(null, false);
    rerender(<IntercomSessionCleanup />);
    expect(shutdownIntercomSession).toHaveBeenCalledTimes(1);
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
