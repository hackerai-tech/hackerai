import { useMemo } from "react";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { useQueries, type RequestForQueries } from "convex/react";
import useSWR from "swr";
import { useGlobalState } from "@/app/contexts/GlobalState";
import { api } from "@/convex/_generated/api";
import {
  isCheckableSeverity,
  type FindingCheckView,
} from "@/lib/findings/independent-check";
import type { FindingSummary } from "@/types/finding";

const ROUTE = "/api/finding-checks";

/** Whether this user may see independent checks. Rejects when unreadable. */
export async function fetchFindingChecksEnabled(): Promise<boolean> {
  const response = await fetch(ROUTE, { cache: "no-cache" });
  if (!response.ok) throw new Error("Finding checks are unavailable.");
  return (await response.json()).enabled === true;
}

/** False while loading, on Free, and after a failed read, so nothing gated is shown. */
export function useFindingChecksEnabled(): boolean {
  const { user } = useAuth();
  const { subscription } = useGlobalState();
  const isFree = subscription === "free";
  const { data, error } = useSWR(
    user && !isFree ? [ROUTE, user.id, subscription ?? ""] : null,
    fetchFindingChecksEnabled,
    { revalidateOnFocus: false, shouldRetryOnError: false },
  );
  return !isFree && data === true && !error;
}

/**
 * The live check of one finding, or undefined while it is loading,
 * unavailable or not wanted. useQueries returns a failed read as a value, so
 * a check that cannot be read never takes the finding down with it.
 */
export function useFindingCheck(
  findingId: string | undefined,
): FindingCheckView | undefined {
  const queries = useMemo<RequestForQueries>(
    () =>
      findingId
        ? {
            check: {
              query: api.findingIndependentChecks.getLatestCheck,
              args: { findingId },
            },
          }
        : ({} as RequestForQueries),
    [findingId],
  );
  const { check } = useQueries(queries) as {
    check?: FindingCheckView | null | Error;
  };
  return check && !(check instanceof Error) ? check : undefined;
}

/** The server reads this many findings per call. */
const PAGE = 25;

type CheckStatus = Pick<FindingCheckView, "status" | "outdated">;

/**
 * Live check states for listed findings, by finding id. An active High or
 * Critical finding without a check is "not checked"; any other one without a
 * check has no entry, and neither has a finding whose state is not known.
 */
export function useFindingCheckStates(
  findings: readonly FindingSummary[],
  enabled: boolean,
): ReadonlyMap<string, CheckStatus> {
  const ids = enabled
    ? findings.map(({ finding_id }) => finding_id).join("\n")
    : "";
  const queries = useMemo(() => {
    const requests: RequestForQueries = {};
    const all = ids ? ids.split("\n") : [];
    for (let start = 0; start < all.length; start += PAGE)
      requests[start / PAGE] = {
        query: api.findingIndependentChecks.getCheckStates,
        args: { findingIds: all.slice(start, start + PAGE) },
      };
    return requests;
  }, [ids]);
  const pages = useQueries(queries) as Record<
    string,
    Array<CheckStatus & { finding_id: string }> | Error | undefined
  >;
  const states = new Map<string, CheckStatus>();
  if (!enabled) return states;
  findings.forEach((finding, index) => {
    const page = pages[Math.floor(index / PAGE)];
    if (!Array.isArray(page)) return;
    const check = page.find((row) => row.finding_id === finding.finding_id);
    if (check) states.set(finding.finding_id, check);
    else if (
      finding.status === "active" &&
      isCheckableSeverity(finding.severity)
    )
      states.set(finding.finding_id, {
        status: "not_checked",
        outdated: false,
      });
  });
  return states;
}
