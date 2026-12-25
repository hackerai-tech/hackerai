import {
  CircleDashed,
  CircleHelp,
  History,
  LoaderCircle,
  ShieldCheck,
  ShieldX,
  type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  FINDING_CHECK_LABELS,
  type FindingCheckState,
} from "@/lib/findings/independent-check";

const ICONS: Record<FindingCheckState, LucideIcon> = {
  checking: LoaderCircle,
  confirmed: ShieldCheck,
  refuted: ShieldX,
  inconclusive: CircleHelp,
  not_checked: CircleDashed,
  outdated: History,
};

/** Only a current verdict has a color; the icon and the words carry it too. */
const TONES: Partial<Record<FindingCheckState, string>> = {
  confirmed:
    "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  refuted:
    "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:text-amber-400",
};

export function FindingCheckBadge({
  state,
  className,
}: {
  state: FindingCheckState;
  className?: string;
}) {
  const Icon = ICONS[state];
  return (
    <span
      className={cn(
        "inline-flex max-w-full items-center gap-1 rounded-md border border-border bg-muted/40 px-1.5 py-0.5 text-[11px] font-medium leading-4 text-muted-foreground",
        TONES[state],
        className,
      )}
    >
      <Icon
        className={cn(
          "size-3 shrink-0",
          state === "checking" && "animate-spin motion-reduce:animate-none",
        )}
        aria-hidden="true"
      />
      <span className="min-w-0 truncate">{FINDING_CHECK_LABELS[state]}</span>
    </span>
  );
}
