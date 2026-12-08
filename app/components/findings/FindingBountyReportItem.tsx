"use client";

import { useEffect } from "react";
import Link from "next/link";
import { DropdownMenuItem } from "@/components/ui/dropdown-menu";

/** Where the export menu sends a finding's bug bounty report. */
export const bountyReportHref = (findingId: string) =>
  `/findings/bounty-report?finding=${encodeURIComponent(findingId)}`;

/** What an export entry point needs to offer the report. */
export type BountyReportEntry = {
  href: string;
  /** Called each time the entry renders, for the exposure event. */
  onShown: () => void;
};

const Label = () => (
  <span className="flex min-w-0 flex-col gap-0.5">
    <span className="flex items-center gap-2 font-medium text-foreground">
      Bug bounty report
      <span className="rounded border border-emerald-500/40 px-1.5 text-[11px] leading-4 font-medium text-emerald-600 dark:text-[#51DA4C]">
        New
      </span>
    </span>
    <span className="text-xs text-muted-foreground">
      Triage-ready, with raw requests and curl
    </span>
  </span>
);

/** The first item of a finding's Export menu. */
export function BountyReportMenuItem({ entry }: { entry: BountyReportEntry }) {
  const { onShown } = entry;
  useEffect(() => {
    onShown();
  }, [onShown]);
  return (
    <DropdownMenuItem asChild>
      <Link href={entry.href}>
        <Label />
      </Link>
    </DropdownMenuItem>
  );
}

/** The same entry as a row of the narrow-panel export dialog. */
export function BountyReportDialogLink({
  entry,
}: {
  entry: BountyReportEntry;
}) {
  const { onShown } = entry;
  useEffect(() => {
    onShown();
  }, [onShown]);
  return (
    <Link
      href={entry.href}
      className="flex min-h-11 w-full items-start rounded-md px-2 py-2.5 text-left text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <Label />
    </Link>
  );
}
