"use client";

import { useState } from "react";
import {
  Check,
  ChevronDown,
  Globe,
  Info,
  Lock,
  Plus,
  ShieldAlert,
  ShieldCheck,
  WifiOff,
  X,
} from "lucide-react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import type { CloudTaskNetworkController } from "@/app/hooks/useCloudTaskNetwork";
import type { CloudTaskNetworkMode } from "@/lib/cloud-network/task-types";

type ModeOptionMeta = {
  mode: CloudTaskNetworkMode;
  label: string;
  shortLabel: string;
  description: string;
};

const MODE_OPTIONS: readonly ModeOptionMeta[] = [
  {
    mode: "workspace_default",
    label: "Workspace default",
    shortLabel: "Default network",
    description:
      "Use your shared Cloud workspace policy from Settings > Agents.",
  },
  {
    mode: "internet",
    label: "Internet",
    shortLabel: "Internet",
    description:
      "Dedicated isolated sandbox with standard outbound internet access.",
  },
  {
    mode: "restricted",
    label: "Restricted",
    shortLabel: "Restricted",
    description:
      "Dedicated isolated sandbox allowing only explicitly listed destinations.",
  },
  {
    mode: "offline",
    label: "Offline",
    shortLabel: "Offline",
    description:
      "Dedicated isolated sandbox with outbound internet completely disabled.",
  },
  {
    mode: "ask_before_connecting",
    label: "Ask before connecting",
    shortLabel: "Ask network",
    description:
      "Dedicated isolated sandbox that starts restricted and asks before allowing each destination.",
  },
];

function modeIcon(mode: CloudTaskNetworkMode, size = 13) {
  switch (mode) {
    case "offline":
      return <WifiOff size={size} aria-hidden />;
    case "restricted":
      return <ShieldCheck size={size} aria-hidden />;
    case "ask_before_connecting":
      return <ShieldAlert size={size} aria-hidden />;
    case "internet":
    case "workspace_default":
      return <Globe size={size} aria-hidden />;
  }
}

function workspaceDefaultSummary(ws: {
  mode: "unrestricted" | "restricted" | "offline";
  allowCount: number;
}): string {
  if (ws.mode === "offline") return "No internet";
  if (ws.mode === "restricted") {
    return `Restricted (${ws.allowCount} ${ws.allowCount === 1 ? "destination" : "destinations"})`;
  }
  return "Internet";
}

function triggerBadgeLabel(controller: CloudTaskNetworkController): string {
  const { mode, allow } = controller.policy;
  if (mode === "workspace_default") {
    return `Network: ${workspaceDefaultSummary(controller.workspacePolicy)}`;
  }
  if (mode === "offline") return "Isolated · Offline";
  if (mode === "internet") return "Isolated · Internet";
  if (mode === "ask_before_connecting") {
    const count = controller.approvedDestinations.length;
    return count > 0 ? `Isolated · Ask (${count})` : "Isolated · Ask";
  }
  const count = allow.length;
  return `Isolated · Restricted (${count})`;
}

/**
 * Per-task Cloud network permission selector rendered in the composer toolbar
 * for eligible paid Cloud Agent chats (HAC-361). Strictly separate from tool
 * and command approvals (`AgentPermissionSelector`).
 */
export function CloudTaskNetworkSelector({
  controller,
  compact = false,
}: {
  controller: CloudTaskNetworkController;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [draftMode, setDraftMode] = useState<CloudTaskNetworkMode>(
    controller.policy.mode,
  );
  const [draftAllow, setDraftAllow] = useState<string[]>(
    controller.policy.allow,
  );
  const [hostInput, setHostInput] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);

  if (!controller.available) return null;

  const isNonDefault = controller.policy.mode !== "workspace_default";

  const handleOpenChange = (nextOpen: boolean) => {
    setOpen(nextOpen);
    if (nextOpen) {
      setDraftMode(controller.policy.mode);
      setDraftAllow(controller.policy.allow);
      setHostInput("");
      setLocalError(null);
    }
  };

  const addDraftDestination = () => {
    const entries = hostInput
      .split(/[\s,]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (entries.length === 0) return;
    const next = [...new Set([...draftAllow, ...entries])].sort();
    setDraftAllow(next);
    setHostInput("");
    setLocalError(null);
  };

  const handleChooseMode = async (mode: CloudTaskNetworkMode) => {
    if (controller.locked) return;
    if (!controller.allowedModes.includes(mode)) return;
    setDraftMode(mode);
    setLocalError(null);
    if (mode === "restricted") {
      // Wait for user to add at least one destination and click Apply.
      return;
    }
    const ok = await controller.selectPolicy({ mode, allow: [] });
    if (ok) {
      setOpen(false);
    }
  };

  const handleApplyRestricted = async () => {
    if (controller.locked) return;
    const pendingEntries = hostInput
      .split(/[\s,]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    const combined = [...new Set([...draftAllow, ...pendingEntries])].sort();
    if (combined.length === 0) {
      setLocalError("Add at least one destination, or choose Offline.");
      return;
    }
    setLocalError(null);
    const ok = await controller.selectPolicy({
      mode: "restricted",
      allow: combined,
    });
    if (ok) {
      setDraftAllow(combined);
      setHostInput("");
      setOpen(false);
    }
  };

  const effectiveError = localError ?? controller.error;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="cloud-task-network-trigger"
          aria-label={`Task network permission: ${triggerBadgeLabel(controller)}`}
          className={`inline-flex h-8 max-w-[200px] shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-11 ${
            isNonDefault
              ? "border-primary/40 bg-primary/10 text-foreground hover:bg-primary/15"
              : "border-border/70 bg-transparent text-muted-foreground hover:bg-muted hover:text-foreground"
          }`}
        >
          {modeIcon(controller.policy.mode, 13)}
          {!compact && (
            <span className="truncate">{triggerBadgeLabel(controller)}</span>
          )}
          {controller.locked ? (
            <Lock size={11} className="shrink-0 opacity-70" aria-hidden />
          ) : (
            <ChevronDown
              size={12}
              className="shrink-0 opacity-70"
              aria-hidden
            />
          )}
        </button>
      </PopoverTrigger>

      <PopoverContent
        align="start"
        sideOffset={8}
        collisionPadding={8}
        data-testid="cloud-task-network-popover"
        className="w-[340px] max-w-(--radix-popover-content-available-width) max-h-(--radix-popover-content-available-height) overflow-y-auto overscroll-contain p-3 text-xs"
      >
        <div className="flex items-start justify-between gap-2">
          <div>
            <p className="font-semibold text-foreground">
              Task network permissions
            </p>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              {controller.locked
                ? "Active scope for this isolated Cloud task. Changing workspace settings does not alter this task."
                : "Choose network access for this task without changing your shared workspace settings."}
            </p>
          </div>
          {controller.locked && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded bg-muted px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
              <Lock size={10} aria-hidden />
              Locked
            </span>
          )}
        </div>

        {/* Effective scope banner */}
        <div
          data-testid="cloud-task-network-scope-summary"
          className="mt-2 rounded-md border border-border/60 bg-muted/40 px-2.5 py-1.5 text-[11px] text-muted-foreground"
        >
          <span className="font-medium text-foreground">Effective scope: </span>
          {isNonDefault
            ? "Dedicated isolated sandbox for this chat only (files stay in this chat, separate from your shared workspace)"
            : `Shared workspace default (${workspaceDefaultSummary(controller.workspacePolicy)})`}
          {(controller.cappedByWorkspace ||
            controller.cappedByManagedEgress) && (
            <p className="mt-0.5 text-[11px] text-amber-600 dark:text-amber-400">
              Options are limited by your active workspace or account network
              policy.
            </p>
          )}
        </div>

        {/* Mode choices */}
        <div
          className="mt-2.5 space-y-1"
          role="radiogroup"
          aria-label="Cloud task network mode"
        >
          {MODE_OPTIONS.map((opt) => {
            const allowed = controller.allowedModes.includes(opt.mode);
            const selected = draftMode === opt.mode;
            const disabled = controller.locked || !allowed || controller.saving;
            return (
              <button
                key={opt.mode}
                type="button"
                role="radio"
                aria-checked={selected}
                disabled={disabled}
                data-testid={`cloud-task-network-option-${opt.mode}`}
                onClick={() => void handleChooseMode(opt.mode)}
                className={`flex w-full items-start gap-2 rounded-md border px-2.5 py-2 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${
                  selected
                    ? "border-foreground/30 bg-muted/80 text-foreground"
                    : "border-transparent hover:bg-muted/70 text-foreground"
                } ${disabled ? "cursor-not-allowed opacity-50" : "cursor-pointer"}`}
              >
                <span className="mt-0.5 shrink-0 text-muted-foreground">
                  {modeIcon(opt.mode, 14)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center justify-between gap-2 font-medium">
                    <span>{opt.label}</span>
                    {selected && (
                      <Check
                        size={13}
                        className="shrink-0 text-foreground"
                        aria-hidden
                      />
                    )}
                  </span>
                  <span className="mt-0.5 block text-[11px] font-normal text-muted-foreground">
                    {opt.mode === "workspace_default"
                      ? `Default (${workspaceDefaultSummary(controller.workspacePolicy)}), shared workspace.`
                      : opt.description}
                  </span>
                </span>
              </button>
            );
          })}
        </div>

        {/* Destination allowlist editor for Restricted mode */}
        {draftMode === "restricted" && !controller.locked && (
          <div
            data-testid="cloud-task-network-restricted-editor"
            className="mt-2.5 rounded-md border border-border/70 bg-background p-2.5"
          >
            <label
              htmlFor="task-network-dest-input"
              className="block font-medium text-foreground"
            >
              Allowed destinations
            </label>
            <p className="mt-0.5 text-[11px] text-muted-foreground">
              Enter hostnames, wildcards (<code>*.example.com</code>), IPv4, or
              IPv4 CIDR.
            </p>
            <div className="mt-1.5 flex gap-1.5">
              <input
                id="task-network-dest-input"
                type="text"
                value={hostInput}
                onChange={(e) => setHostInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    addDraftDestination();
                  }
                }}
                placeholder="api.example.com"
                className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1 font-mono text-xs text-foreground placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
              <button
                type="button"
                onClick={addDraftDestination}
                className="inline-flex items-center gap-1 rounded border border-border px-2 py-1 text-xs font-medium text-foreground hover:bg-muted"
              >
                <Plus size={12} aria-hidden />
                Add
              </button>
            </div>
            {draftAllow.length > 0 && (
              <ul className="mt-2 flex flex-wrap gap-1">
                {draftAllow.map((dest) => (
                  <li
                    key={dest}
                    className="inline-flex items-center gap-1 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground"
                  >
                    <span>{dest}</span>
                    <button
                      type="button"
                      aria-label={`Remove ${dest}`}
                      onClick={() =>
                        setDraftAllow((prev) => prev.filter((d) => d !== dest))
                      }
                      className="text-muted-foreground hover:text-foreground"
                    >
                      <X size={11} aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <button
              type="button"
              data-testid="cloud-task-network-apply-restricted"
              disabled={controller.saving}
              onClick={() => void handleApplyRestricted()}
              className="mt-2 w-full rounded bg-foreground px-2.5 py-1.5 text-xs font-medium text-background hover:bg-foreground/90 disabled:opacity-50"
            >
              {controller.saving
                ? "Applying..."
                : "Apply restricted destinations"}
            </button>
          </div>
        )}

        {/* Approved / denied summary when locked in Restricted or Ask mode */}
        {controller.locked &&
          (controller.policy.mode === "restricted" ||
            controller.policy.mode === "ask_before_connecting") && (
            <div className="mt-2.5 space-y-1.5 rounded-md border border-border/60 bg-background p-2 text-[11px]">
              <div>
                <span className="font-medium text-foreground">
                  Approved for this task:
                </span>{" "}
                {controller.approvedDestinations.length > 0 ? (
                  <span className="font-mono text-muted-foreground">
                    {controller.approvedDestinations.join(", ")}
                  </span>
                ) : (
                  <span className="text-muted-foreground">None yet</span>
                )}
              </div>
              {controller.deniedDestinations.length > 0 && (
                <div>
                  <span className="font-medium text-foreground">Denied:</span>{" "}
                  <span className="font-mono text-muted-foreground">
                    {controller.deniedDestinations.join(", ")}
                  </span>
                </div>
              )}
            </div>
          )}

        {effectiveError && (
          <p
            role="alert"
            className="mt-2 rounded border border-destructive/40 bg-destructive/10 px-2 py-1.5 text-[11px] text-destructive"
          >
            {effectiveError}
          </p>
        )}

        {/* Honest domain filtering limitations disclosure */}
        <p className="mt-2.5 flex items-start gap-1.5 border-t border-border/60 pt-2 text-[11px] leading-relaxed text-muted-foreground">
          <Info size={12} className="mt-0.5 shrink-0" aria-hidden />
          <span>{controller.limitationsCopy}</span>
        </p>
      </PopoverContent>
    </Popover>
  );
}
