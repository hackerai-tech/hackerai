"use client";

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useReducer,
  type ReactNode,
} from "react";
import { useConvexAuth, usePaginatedQuery, useQuery } from "convex/react";
import type { FunctionArgs } from "convex/server";
import { api } from "@/convex/_generated/api";

type Filters = FunctionArgs<typeof api.findings.getFindingCounts> | "skip";

function useFindingQueries(filters: Filters, sort: "newest" | "severity") {
  const args =
    filters !== "skip" && !filters.search && sort === "severity"
      ? { ...filters, sort }
      : filters;
  const findingsQuery = usePaginatedQuery(api.findings.listFindings, args, {
    initialNumItems: 25,
  });
  const counts = useQuery(api.findings.getFindingCounts, filters);
  return { findingsQuery, counts };
}

const FindingsListContext = createContext<
  | (ReturnType<typeof useFindingQueries> & {
      requestList: () => void;
    })
  | null
>(null);

const EMPTY_FILTERS = {} as const;

export function FindingsListProvider({ children }: { children: ReactNode }) {
  const { isAuthenticated } = useConvexAuth();
  const [requested, requestList] = useReducer(() => true, false);
  const list = useFindingQueries(
    isAuthenticated && requested ? EMPTY_FILTERS : "skip",
    "newest",
  );
  const value = useMemo(
    () => ({
      findingsQuery: list.findingsQuery,
      counts: list.counts,
      requestList,
    }),
    [list.findingsQuery, list.counts],
  );
  return (
    <FindingsListContext.Provider value={value}>
      {children}
    </FindingsListContext.Provider>
  );
}

export function useFindingsList(filters: Filters, sort: "newest" | "severity") {
  const shared = useContext(FindingsListContext);
  const isDefault =
    filters !== "skip" &&
    sort === "newest" &&
    Object.keys(filters).length === 0;
  const requestList = isDefault ? shared?.requestList : undefined;
  useEffect(() => {
    requestList?.();
  }, [requestList]);
  const local = useFindingQueries(requestList ? "skip" : filters, sort);
  return isDefault && shared ? shared : local;
}
