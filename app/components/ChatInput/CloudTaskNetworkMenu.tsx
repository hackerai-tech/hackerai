"use client";

import { useEffect, useId, useRef, type Ref } from "react";
import { ChevronLeft, ChevronRight, Globe } from "lucide-react";
import {
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import type { CloudTaskNetworkController } from "@/app/hooks/useCloudTaskNetwork";
import type { CloudTaskNetworkMode } from "@/lib/cloud-network/task-types";
import { cn } from "@/lib/utils";

function currentValue({
  policy,
  workspacePolicy,
}: CloudTaskNetworkController): string {
  switch (policy.mode) {
    case "offline":
      return "Off";
    case "ask_before_connecting":
      return "Ask first";
    case "restricted":
      return "Limited";
    case "internet":
      return "On";
    case "workspace_default":
      return workspacePolicy.mode === "restricted" ? "Limited" : "On";
  }
}

/** The "+" menu row that opens the internet access choices for this task. */
export function CloudTaskNetworkMenuItem({
  controller,
  mobile,
  rowClass,
  iconClass,
  onOpen,
  ref,
}: {
  controller: CloudTaskNetworkController;
  mobile: boolean;
  rowClass: string;
  iconClass: string;
  onOpen: () => void;
  ref?: Ref<HTMLDivElement>;
}) {
  return (
    <DropdownMenuItem
      ref={ref}
      className={rowClass}
      onSelect={(event) => {
        event.preventDefault();
        onOpen();
      }}
    >
      <span className={iconClass}>
        <Globe className={mobile ? "size-5" : "size-4"} />
      </span>
      <span className="min-w-0 flex-1 truncate">
        {mobile ? "Internet" : "Internet access"}
      </span>
      <span className="shrink-0 text-xs text-muted-foreground">
        {currentValue(controller)}
      </span>
      <ChevronRight className="size-4 shrink-0 text-muted-foreground" />
    </DropdownMenuItem>
  );
}

/** Second page of the "+" menu. Stays open until the choice is saved. */
export function CloudTaskNetworkMenuPage({
  controller,
  mobile,
  rowClass,
  onBack,
  onDone,
}: {
  controller: CloudTaskNetworkController;
  mobile: boolean;
  rowClass: string;
  onBack: () => void;
  onDone: () => void;
}) {
  const { policy, workspacePolicy, allowedModes, saving, selectPolicy } =
    controller;
  const noteId = useId();
  const groupRef = useRef<HTMLDivElement>(null);
  // Replacing the first page removes the focused row, so keep the keyboard here.
  useEffect(() => {
    const group = groupRef.current;
    (
      group?.querySelector<HTMLElement>('[data-state="checked"]') ??
      group?.querySelector<HTMLElement>('[role="menuitemradio"]')
    )?.focus();
  }, []);

  const choices: {
    mode: CloudTaskNetworkMode;
    label: string;
    detail?: string;
  }[] = [
    {
      mode: "workspace_default",
      label: "On",
      detail:
        workspacePolicy.mode === "restricted"
          ? "Only the sites allowed in Settings."
          : undefined,
    },
    {
      mode: "ask_before_connecting",
      label: "Ask first",
      detail: "Approve each new site.",
    },
    { mode: "offline", label: "Off", detail: "No internet for this task." },
  ];

  return (
    <>
      <DropdownMenuItem
        className={cn(rowClass, "font-medium")}
        disabled={saving}
        onSelect={(event) => {
          event.preventDefault();
          onBack();
        }}
      >
        <ChevronLeft className="size-4 shrink-0 text-muted-foreground" />
        <span>
          <span className="sr-only">Back from </span>
          Internet access
        </span>
      </DropdownMenuItem>
      <DropdownMenuSeparator />
      <DropdownMenuRadioGroup
        ref={groupRef}
        value={policy.mode}
        aria-label="Internet access for this task"
        aria-describedby={noteId}
      >
        {choices
          .filter(({ mode }) => allowedModes.includes(mode))
          .map(({ mode, label, detail }) => (
            <DropdownMenuRadioItem
              key={mode}
              value={mode}
              disabled={saving}
              className={cn(rowClass, "pl-9")}
              onSelect={async (event) => {
                event.preventDefault();
                if (
                  mode === policy.mode ||
                  (await selectPolicy({ mode, allow: [] }))
                ) {
                  onDone();
                }
              }}
            >
              <span className="min-w-0">
                {label}
                {detail && (
                  <span
                    className={cn(
                      "block text-muted-foreground",
                      mobile ? "text-sm" : "text-xs leading-relaxed",
                    )}
                  >
                    {detail}
                  </span>
                )}
              </span>
            </DropdownMenuRadioItem>
          ))}
      </DropdownMenuRadioGroup>
      <DropdownMenuSeparator />
      <p
        id={noteId}
        className="px-2.5 pt-1 pb-1.5 text-xs leading-relaxed text-muted-foreground"
      >
        Ask first and Off run in a separate, empty workspace without web search.
      </p>
    </>
  );
}
