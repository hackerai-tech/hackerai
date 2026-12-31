"use client";

import { Globe, WifiOff, X } from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import type { CloudTaskNetworkController } from "@/app/hooks/useCloudTaskNetwork";
import {
  DEFAULT_TASK_NETWORK_POLICY,
  type CloudTaskNetworkMode,
} from "@/lib/cloud-network/task-types";
import { cn } from "@/lib/utils";

/** Modes with full access need no reminder, so they have no chip. */
const LIMIT_LABEL: Partial<Record<CloudTaskNetworkMode, string>> = {
  offline: "No internet",
  ask_before_connecting: "Ask first",
  restricted: "Limited internet",
};

/**
 * Message box reminder that this task's internet access is limited (HAC-361).
 * Absent unless someone turned a limit on from the "+" menu.
 */
export function CloudTaskNetworkChip({
  controller,
  compact = false,
}: {
  controller: CloudTaskNetworkController;
  compact?: boolean;
}) {
  const { available, policy, locked, saving, selectPolicy } = controller;
  const label = LIMIT_LABEL[policy.mode];
  if (!available || !label) return null;

  const Icon = policy.mode === "offline" ? WifiOff : Globe;
  const content = (
    <>
      <Icon className="size-4 shrink-0" aria-hidden />
      {label}
    </>
  );
  const chipClass = cn(
    "flex items-center whitespace-nowrap text-muted-foreground",
    compact ? "gap-1 text-xs" : "gap-1.5 text-sm",
  );

  return (
    <div className="flex shrink-0 items-center gap-1.5">
      <span aria-hidden className="h-5 w-px bg-border max-[359px]:hidden" />
      {locked && policy.mode !== "offline" ? (
        <Popover>
          <PopoverTrigger
            className={cn(
              chipClass,
              "rounded-full px-2 transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
              compact ? "h-9" : "h-7",
            )}
          >
            {content}
          </PopoverTrigger>
          <PopoverContent
            side="top"
            align="start"
            collisionPadding={12}
            className="max-h-(--radix-popover-content-available-height) w-64 space-y-2.5 overflow-y-auto p-3 text-sm"
          >
            <SiteList
              title="Allowed sites"
              sites={controller.approvedDestinations}
            />
            {controller.deniedDestinations.length > 0 && (
              <SiteList
                title="Blocked sites"
                sites={controller.deniedDestinations}
              />
            )}
            <p className="text-xs text-muted-foreground">
              DNS lookups aren’t blocked.
            </p>
          </PopoverContent>
        </Popover>
      ) : (
        <span className={cn(chipClass, "pl-2")}>{content}</span>
      )}
      {!locked && (
        <button
          type="button"
          aria-label="Use default internet access"
          title="Use default internet access"
          disabled={saving}
          onClick={() => void selectPolicy(DEFAULT_TASK_NETWORK_POLICY)}
          className={cn(
            "flex shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50",
            compact ? "size-9" : "size-7",
          )}
        >
          <X className="size-3.5" aria-hidden />
        </button>
      )}
    </div>
  );
}

function SiteList({ title, sites }: { title: string; sites: string[] }) {
  return (
    <div>
      <p className="font-medium">{title}</p>
      {sites.length > 0 ? (
        <ul className="text-muted-foreground">
          {sites.map((site) => (
            <li key={site} className="break-all">
              {site}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-muted-foreground">None yet</p>
      )}
    </div>
  );
}
