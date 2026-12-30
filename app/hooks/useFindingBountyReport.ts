import { useAuth } from "@workos-inc/authkit-nextjs/components";
import useSWR from "swr";
import type {
  BountyCheck,
  BountyReportSections,
} from "@/lib/findings/bounty-report";
import type {
  BountyReportCheck,
  BountySecretView,
} from "@/lib/findings/bounty-report-service";

const ROUTE = "/api/finding-bounty-reports";

/** One stored version, redacted, with checks derived on the server. */
export type BountyReportView = {
  version: number;
  /** Kept versions, newest first. */
  versions: number[];
  createdAt: number;
  /** Included only when structured `sections` could not be rendered. */
  markdown?: string;
  /** The report's parts for the structured view; absent if it no longer renders. */
  sections?: BountyReportSections;
  checks: BountyCheck[];
  canExport: boolean;
  secrets: BountySecretView[];
  /** The finding's independent check result, when this user may see it. */
  independentCheck?: BountyReportCheck;
};

/** `report: null` when the rollout is on but no version exists. */
export type BountyReportState =
  { enabled: false } | { enabled: true; report: BountyReportView | null };

/** A refused request, with the server's reason and, when blocked, its checks. */
export class BountyReportRequestError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    readonly checks?: BountyCheck[],
  ) {
    super(message);
    this.name = "BountyReportRequestError";
  }
}

const query = (findingId: string, version?: number, markdown = false) => {
  const params = new URLSearchParams({ findingId });
  if (version !== undefined) params.set("version", String(version));
  if (markdown) params.set("format", "markdown");
  return `${ROUTE}?${params}`;
};

const refused = async (response: Response) => {
  const body = await response.json().catch(() => ({}));
  return new BountyReportRequestError(
    response.status,
    body.error,
    body.message || "The report is unavailable right now.",
    body.checks,
  );
};

const toView = ({
  enabled: _enabled,
  ...view
}: { enabled: true } & BountyReportView) => view;

/** The latest version, or the one asked for. A missing report is not an error. */
export async function loadBountyReport(
  findingId: string,
  version?: number,
): Promise<BountyReportState> {
  const response = await fetch(query(findingId, version), {
    cache: "no-cache",
  });
  if (response.ok) {
    const body = await response.json();
    return body.enabled
      ? { enabled: true, report: toView(body) }
      : { enabled: false };
  }
  const error = await refused(response);
  // The rollout is checked first, so not_found means "on, no such report".
  if (error.code === "not_found") return { enabled: true, report: null };
  throw error;
}

/** Record Redact or Keep; resolves to the view with its new checks. */
export async function decideBountySecret(args: {
  findingId: string;
  version: number;
  secretId: string;
  decision: "redact" | "keep";
}): Promise<BountyReportView> {
  const response = await fetch(ROUTE, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  if (!response.ok) throw await refused(response);
  return toView(await response.json());
}

/** The exported Markdown, with the kept values restored by the server. */
export async function loadBountyReportMarkdown(
  findingId: string,
  version: number,
  /** The user chose to export a finding an independent check refuted. */
  confirmRefuted = false,
): Promise<string> {
  const response = await fetch(
    `${query(findingId, version, true)}${confirmRefuted ? "&confirmRefuted=1" : ""}`,
    { cache: "no-store" },
  );
  if (!response.ok) throw await refused(response);
  if (!response.headers.get("Content-Type")?.startsWith("text/markdown"))
    throw new Error("The report could not be exported.");
  return response.text();
}

export const bountyReportKey = (
  userId: string,
  findingId: string,
  version?: number,
) => [ROUTE, userId, findingId, version ?? "latest"] as const;

/**
 * The finding's report state, read once and on focus (no polling). The
 * export menu and the report page share the latest-version entry, so the
 * page opens from cache. `undefined` while loading or after a failed read,
 * so nothing gated is offered before the rollout is known.
 */
export function useFindingBountyReport(
  findingId: string | undefined,
  version?: number,
) {
  const { user } = useAuth();
  return useSWR<BountyReportState>(
    user && findingId ? bountyReportKey(user.id, findingId, version) : null,
    () => loadBountyReport(findingId!, version),
    { revalidateOnFocus: true, shouldRetryOnError: false },
  );
}
