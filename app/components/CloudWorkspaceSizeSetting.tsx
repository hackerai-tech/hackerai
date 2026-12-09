"use client";

import { useEffect, useId, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { usePostHog } from "posthog-js/react";
import { toast } from "sonner";
import { api } from "@/convex/_generated/api";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  CLOUD_WORKSPACE_SIZES,
  isCloudWorkspaceSize,
  type CloudWorkspaceSize,
} from "@/lib/ai/tools/utils/e2b-workspace-size";

const describe = (size: CloudWorkspaceSize) => {
  const { cpuCount, memoryMB } = CLOUD_WORKSPACE_SIZES[size];
  return `${cpuCount} vCPU, ${memoryMB / 1024} GB`;
};

const OPTIONS: Array<{ value: CloudWorkspaceSize; label: string }> = [
  { value: "standard", label: `Standard · ${describe("standard")}` },
  { value: "performance", label: `Performance · ${describe("performance")}` },
];

/** Settings > Agents row for the cloud workspace's CPU and memory. */
export function CloudWorkspaceSizeSetting() {
  const [available, setAvailable] = useState(false);
  const saved = useQuery(
    api.userCustomization.getCloudWorkspaceSize,
    available ? {} : "skip",
  );
  const save = useMutation(api.userCustomization.setCloudWorkspaceSize);
  const [pending, setPending] = useState<CloudWorkspaceSize | null>(null);
  const posthog = usePostHog();
  const titleId = useId();
  const descriptionId = useId();
  const shown = available && Boolean(saved);

  useEffect(() => {
    let cancelled = false;
    fetch("/api/sandbox/size", {
      credentials: "same-origin",
      cache: "no-store",
    })
      .then(async (response) =>
        response.ok
          ? ((await response.json()) as { available?: unknown }).available ===
            true
          : false,
      )
      .catch(() => false)
      .then((value) => {
        if (!cancelled) setAvailable(value);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (shown) posthog?.capture("cloud_workspace_size_settings_viewed");
  }, [shown, posthog]);

  // Hidden while loading, without the rollout, and when signed out.
  if (!shown || !saved) return null;

  const handleChange = async (value: string) => {
    if (!isCloudWorkspaceSize(value) || value === saved.size) return;
    setPending(value);
    try {
      await save({ size: value });
      posthog?.capture("cloud_workspace_size_changed", {
        from_size: saved.size,
        to_size: value,
      });
      toast.success(
        "Saved. Your workspace uses this size the next time it starts or resumes.",
      );
    } catch {
      toast.error("Could not save this setting. Try again.");
    } finally {
      // Fall back to the persisted value, which is unchanged after a failure.
      setPending(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between py-3 border-b gap-3">
        <div className="flex-1">
          <div id={titleId} className="font-medium">
            Cloud workspace size
          </div>
          <div id={descriptionId} className="text-sm text-muted-foreground">
            Performance doubles CPU and memory for heavy builds and scans, and
            sandbox time counts about twice as much toward your usage. Applies
            the next time your workspace starts or resumes. Older workspaces
            keep their size and are charged as Standard.
          </div>
        </div>
        <Select
          value={pending ?? saved.size}
          disabled={pending !== null}
          onValueChange={(value) => void handleChange(value)}
        >
          <SelectTrigger
            className="w-full sm:w-auto"
            aria-labelledby={titleId}
            aria-describedby={descriptionId}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
    </div>
  );
}
