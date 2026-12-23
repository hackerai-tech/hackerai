"use client";

import Link from "next/link";
import { useMemo } from "react";
import { useQueries, type RequestForQueries } from "convex/react";
import { ArrowUpRight } from "lucide-react";
import { api } from "@/convex/_generated/api";
import type {
  FindingDetailRecord,
  FindingOccurrenceRecord,
} from "@/types/finding";
import { getSourceMessageHref } from "@/lib/findings/source-message";
import { FindingDiscoveredAt, FindingRelativeTime } from "./FindingTime";

export function FindingOccurrences({
  finding,
}: {
  finding: FindingDetailRecord;
}) {
  const seenCount = finding.seen_count ?? 1;
  const shouldLoad = seenCount > 1;
  const queries = useMemo<RequestForQueries>(() => {
    const requests: RequestForQueries = {};
    if (shouldLoad) {
      requests.occurrences = {
        query: api.findings.listFindingOccurrences,
        args: { findingId: finding.finding_id },
      };
    }
    return requests;
  }, [shouldLoad, finding.finding_id]);

  const queried = useQueries(queries).occurrences as
    FindingOccurrenceRecord[] | Error | undefined;

  if (!shouldLoad) return null;

  const firstSeenAt = finding.first_seen_at ?? finding.created_at;
  const lastSeenAt = finding.last_seen_at ?? finding.created_at;
  const headingId = `${finding.finding_id}-occurrences-heading`;
  const failed = queried instanceof Error;
  const occurrences = failed ? undefined : queried;

  return (
    <section className="space-y-2.5" aria-labelledby={headingId}>
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3
          id={headingId}
          className="text-[13px] font-medium leading-5 text-muted-foreground"
        >
          Occurrences
        </h3>
        <p className="text-xs text-muted-foreground">
          Seen{" "}
          <span className="font-medium tabular-nums text-foreground">
            {seenCount}
          </span>{" "}
          times · First seen <FindingDiscoveredAt timestamp={firstSeenAt} /> ·
          Last seen <FindingDiscoveredAt timestamp={lastSeenAt} />
        </p>
      </div>

      {failed ? (
        <p role="alert" className="text-xs text-muted-foreground">
          Occurrences temporarily unavailable.
        </p>
      ) : occurrences === undefined ? (
        <p className="text-xs text-muted-foreground">Loading occurrences…</p>
      ) : occurrences.length > 0 ? (
        <ul
          className="divide-y divide-border border-y border-border"
          aria-label="Scan occurrences"
        >
          {occurrences.map((occurrence) => (
            <li
              key={occurrence.occurrence_id}
              className="flex items-center justify-between gap-3 py-2.5 text-sm"
            >
              <div className="min-w-0 flex-1">
                {occurrence.chat_deleted ? (
                  <span className="truncate text-muted-foreground">
                    Deleted chat
                  </span>
                ) : (
                  <Link
                    href={getSourceMessageHref(
                      occurrence.chat_id,
                      occurrence.message_id,
                    )}
                    className="inline-flex max-w-full items-center gap-1 rounded text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span className="truncate">{occurrence.chat_title}</span>
                    <ArrowUpRight
                      className="size-3.5 shrink-0 text-muted-foreground"
                      aria-hidden="true"
                    />
                  </Link>
                )}
              </div>
              <span className="shrink-0 whitespace-nowrap text-xs tabular-nums text-muted-foreground">
                <FindingRelativeTime timestamp={occurrence.seen_at} />
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
