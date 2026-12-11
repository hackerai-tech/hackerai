import type { SavedLoginSummary } from "@/app/hooks/useSavedLogins";

const STATUS: Record<
  SavedLoginSummary["status"],
  { label: string; className: string }
> = {
  verified: {
    label: "Logged in",
    className: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  },
  logged_out: {
    label: "Needs login",
    className: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
  },
  unknown: {
    label: "Not checked",
    className: "bg-muted text-muted-foreground",
  },
};

export function SavedLoginStatus({
  status,
}: {
  status: SavedLoginSummary["status"];
}) {
  const { label, className } = STATUS[status];
  return (
    <span
      className={`inline-flex items-center rounded-md px-1.5 py-0.5 text-xs font-medium ${className}`}
    >
      {label}
    </span>
  );
}
