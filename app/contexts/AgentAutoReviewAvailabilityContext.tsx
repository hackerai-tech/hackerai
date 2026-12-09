"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";

type AgentAutoReviewAvailabilityContextType = {
  agentAutoReviewAvailable: boolean | null;
  resolveAgentAutoReviewAvailability: () => void;
};

const AgentAutoReviewAvailabilityContext =
  createContext<AgentAutoReviewAvailabilityContextType | null>(null);

const noop = () => {};

/**
 * Agent Auto review is GA for authenticated users, so availability is derived
 * directly from auth state without a startup probe request.
 */
export function AgentAutoReviewAvailabilityProvider({
  children,
}: {
  children: ReactNode;
}) {
  const { user } = useAuth();
  const agentAutoReviewAvailable = user?.id ? true : null;

  const value = useMemo(
    () => ({
      agentAutoReviewAvailable,
      resolveAgentAutoReviewAvailability: noop,
    }),
    [agentAutoReviewAvailable],
  );

  return (
    <AgentAutoReviewAvailabilityContext.Provider value={value}>
      {children}
    </AgentAutoReviewAvailabilityContext.Provider>
  );
}

export function useAgentAutoReviewAvailability() {
  const context = useContext(AgentAutoReviewAvailabilityContext);
  if (!context) {
    throw new Error(
      "useAgentAutoReviewAvailability must be used within an AgentAutoReviewAvailabilityProvider",
    );
  }

  return context;
}
