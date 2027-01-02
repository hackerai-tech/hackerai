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
  /** Whether this user can create Agent tasks. */
  agentEnabled?: boolean;
  schedules: ReportSchedule[];
};

/** A schedule's definition plus, for an Agent task, its prompt. */
export type ScheduleDraft = ScheduleDefinition & { prompt?: string };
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

export interface UseFindingReportsOptions {
  enabled?: boolean;
  revalidateOnFocus?: boolean;
  revalidateOnReconnect?: boolean;
  revalidateIfStale?: boolean;
}

export function useFindingReports(options?: UseFindingReportsOptions) {
  const { user } = useAuth();
  const enabled = options?.enabled ?? true;
  return useSWR<ReportsPayload>(
    user && enabled ? ["/api/schedules", user.id] : null,
    ([url]: [string, string]) => request(url),
    {
      dedupingInterval: 5_000,
      ...(options?.revalidateOnFocus !== undefined && {
        revalidateOnFocus: options.revalidateOnFocus,
      }),
      ...(options?.revalidateOnReconnect !== undefined && {
        revalidateOnReconnect: options.revalidateOnReconnect,
      }),
      ...(options?.revalidateIfStale !== undefined && {
        revalidateIfStale: options.revalidateIfStale,
      }),
    },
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
  target?:
    string | (Pick<ReportSchedule, "id" | "revision"> & Partial<ScheduleDraft>),
  definition?: ScheduleDraft,
  /** Saves a retest reminder for this finding instead of a report. */
  findingId?: string,
  /** Where the user made the change, when not on the Schedules page. */
  surface?: "chat",
) {
  const { prompt, ...schedule } = definition ?? {};
  return request<{ at?: number; posted?: boolean; chatId?: string }>(
    "/api/schedules",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action,
        id: typeof target === "string" ? target : target?.id,
        revision:
          action === "resume" && typeof target === "object"
            ? target.revision
            : undefined,
        // The saved values an edit started from, to refuse overwriting newer ones.
        base:
          action === "save" && typeof target === "object"
            ? {
                name: target.name,
                timing: target.timing,
                prompt: target.prompt,
              }
            : undefined,
        definition: definition && schedule,
        findingId,
        surface,
        ...(prompt !== undefined && { prompt }),
      }),
    },
  );
}
