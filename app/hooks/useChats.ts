"use client";

import {
  usePaginatedQuery,
  useMutation,
  useQuery,
  useConvexAuth,
} from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "@/convex/_generated/api";

/**
 * Wrapper around usePaginatedQuery for user chats.
 * Auth is enforced server-side by Convex.
 */
export const useChats = (shouldFetch = true) => {
  const { isLoading, isAuthenticated } = useConvexAuth();
  const shouldRunQuery = shouldFetch && !isLoading && isAuthenticated;
  const query = usePaginatedQuery(
    api.chats.getUserChats,
    shouldRunQuery ? {} : "skip",
    {
      initialNumItems: 28,
    },
  );

  if (shouldFetch && !shouldRunQuery) {
    return {
      ...query,
      results: [],
      status: "LoadingFirstPage" as const,
    };
  }

  return query;
};

export type ActiveTask = FunctionReturnType<
  typeof api.activeTasks.getActiveTasks
>[number];

/** Running and waiting tasks from every project, for the sidebar. */
export const useActiveTasks = () => {
  const { isLoading, isAuthenticated } = useConvexAuth();
  return useQuery(
    api.activeTasks.getActiveTasks,
    !isLoading && isAuthenticated ? {} : "skip",
  );
};

export const usePinChat = () => useMutation(api.chats.pinChat);
export const useUnpinChat = () => useMutation(api.chats.unpinChat);
