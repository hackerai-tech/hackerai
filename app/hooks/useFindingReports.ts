import { useAuth } from "@workos-inc/authkit-nextjs/components";
import type { FunctionReturnType } from "convex/server";
import type { api } from "@/convex/_generated/api";
import type { ScheduleDefinition } from "@/lib/schedules/recurrence";
import useSWR from "swr";

export type ReportSchedule = FunctionReturnType<
  typeof api.findingReports.list
>[number];
export type ReportRun = ReportSchedule["runs"][number];
export type ReportsPayload = {
  visible: boolean;
  enabled: boolean;
  schedules: ReportSchedule[];
};
type ReportEntry = NonNullable<
  FunctionReturnType<typeof api.findingReports.readRun>
>[number];

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = await response.json();
  if (!response.ok)
    throw new Error(body.message || "Could not load schedules.");
  return body;
}

export function useFindingReports() {
  const { user } = useAuth();
  return useSWR<ReportsPayload>(
    user ? ["/api/schedules", user.id] : null,
    ([url]: [string, string]) => request(url),
    { dedupingInterval: 5_000 },
  );
}

export function useFindingReportRun(id: string, at: number) {
  const { user } = useAuth();
  const search = new URLSearchParams({ id, at: String(at) });
  return useSWR<{ entries: ReportEntry[] }>(
    user ? [`/api/schedules?${search}`, user.id] : null,
    ([url]: [string, string]) => request(url),
  );
}

export async function updateFindingReport(
  action: "save" | "pause" | "resume" | "run" | "archive" | "delete",
  id?: string,
  definition?: ScheduleDefinition,
  /** Saves a retest reminder for this finding instead of a report. */
  findingId?: string,
) {
  return request<{ at?: number; posted?: boolean }>("/api/schedules", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, id, definition, findingId }),
  });
}
