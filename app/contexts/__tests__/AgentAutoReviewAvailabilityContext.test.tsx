import "@testing-library/jest-dom";
import { useEffect } from "react";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { useAuth } from "@workos-inc/authkit-nextjs/components";

const { AgentAutoReviewAvailabilityProvider, useAgentAutoReviewAvailability } =
  jest.requireActual<typeof import("../AgentAutoReviewAvailabilityContext")>(
    "../AgentAutoReviewAvailabilityContext",
  );

function mockAuthUser(userId: string | null) {
  jest.mocked(useAuth).mockReturnValue({
    user: userId ? { id: userId } : null,
    entitlements: [],
    loading: false,
    isAuthenticated: Boolean(userId),
    signIn: jest.fn(),
    signOut: jest.fn(),
    organizationId: null,
    refreshAuth: jest.fn(),
  } as unknown as ReturnType<typeof useAuth>);
}

function AvailabilityProbe({ resolve = true }: { resolve?: boolean }) {
  const { agentAutoReviewAvailable, resolveAgentAutoReviewAvailability } =
    useAgentAutoReviewAvailability();

  useEffect(() => {
    if (resolve) resolveAgentAutoReviewAvailability();
  }, [resolve, resolveAgentAutoReviewAvailability]);

  return (
    <div data-testid="agent-auto-review-available">
      {String(agentAutoReviewAvailable)}
    </div>
  );
}

function PassiveSidebarLikeConsumer({ onRender }: { onRender: () => void }) {
  useEffect(() => {
    onRender();
  });

  return <div>Task row</div>;
}

describe("AgentAutoReviewAvailabilityProvider", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAuthUser("user-a");
    global.fetch = jest.fn() as jest.MockedFunction<typeof fetch>;
  });

  it("resolves availability immediately for authenticated users without fetching", () => {
    render(
      <AgentAutoReviewAvailabilityProvider>
        <AvailabilityProbe />
      </AgentAutoReviewAvailabilityProvider>,
    );

    expect(global.fetch).not.toHaveBeenCalled();
    expect(screen.getByTestId("agent-auto-review-available")).toHaveTextContent(
      "true",
    );
  });

  it("returns null for signed-out users and updates when auth changes", () => {
    mockAuthUser(null);
    const { rerender } = render(
      <AgentAutoReviewAvailabilityProvider>
        <AvailabilityProbe />
      </AgentAutoReviewAvailabilityProvider>,
    );

    expect(screen.getByTestId("agent-auto-review-available")).toHaveTextContent(
      "null",
    );

    mockAuthUser("user-b");
    rerender(
      <AgentAutoReviewAvailabilityProvider>
        <AvailabilityProbe />
      </AgentAutoReviewAvailabilityProvider>,
    );

    expect(screen.getByTestId("agent-auto-review-available")).toHaveTextContent(
      "true",
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it("does not rerender unrelated sidebar-like children across selector remounts", () => {
    const onSidebarRender = jest.fn();
    const renderTree = (chatId: string) => (
      <AgentAutoReviewAvailabilityProvider>
        <PassiveSidebarLikeConsumer onRender={onSidebarRender} />
        <AvailabilityProbe key={chatId} />
      </AgentAutoReviewAvailabilityProvider>
    );
    const { rerender } = render(renderTree("chat-a"));
    expect(onSidebarRender).toHaveBeenCalledTimes(1);

    rerender(renderTree("chat-b"));
    expect(screen.getByTestId("agent-auto-review-available")).toHaveTextContent(
      "true",
    );
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
