"use client";

import { useEffect } from "react";
import Link from "next/link";
import { FileCheck2 } from "lucide-react";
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
      <span className="rounded-full border px-1.5 text-[11px] leading-4 font-medium text-muted-foreground">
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
    <DropdownMenuItem asChild className="items-start">
      <Link href={entry.href}>
        <FileCheck2 className="mt-0.5 size-4" aria-hidden="true" />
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
      className="flex min-h-11 w-full items-start gap-2 rounded-md px-2 py-2.5 text-left text-sm hover:bg-accent focus-visible:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
    >
      <FileCheck2 className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
      <Label />
    </Link>
  );
}
