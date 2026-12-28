"use client";

import { useId, useState } from "react";
import { useMutation, useQuery } from "convex/react";
import { toast } from "sonner";
import { Switch } from "@/components/ui/switch";
import { api } from "@/convex/_generated/api";
import { useFindingChecksEnabled } from "@/app/hooks/useFindingChecks";

/** Settings > Agents row for automatic checks of new serious findings. */
export function FindingAutoCheckSetting() {
  const available = useFindingChecksEnabled();
  const saved = useQuery(
    api.userCustomization.getFindingAutoCheckPreference,
    available ? {} : "skip",
  );
  const save = useMutation(api.userCustomization.setFindingAutoCheckPreference);
  const [pending, setPending] = useState<boolean | null>(null);
  const titleId = useId();
  const descriptionId = useId();

  // Hidden while loading, when signed out and with the rollout off.
  if (!available || !saved) return null;

  const handleChange = async (enabled: boolean) => {
    setPending(enabled);
    try {
      await save({ enabled });
    } catch {
      toast.error("Could not save this setting. Try again.");
    } finally {
      // Fall back to the persisted value, which is unchanged after a failure.
      setPending(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between py-3 border-b gap-3">
        <div className="flex-1 min-w-0">
          <div id={titleId} className="font-medium">
            Check new High and Critical findings automatically
          </div>
          <div id={descriptionId} className="text-sm text-muted-foreground">
            When an Agent runs in Cloud, a separate Agent tests its new High and
            Critical findings, up to 2 per run. These checks use your
            account&apos;s credits, up to $0.50 each. When this is off, you can
            still choose Check independently on a finding.
          </div>
        </div>
        <Switch
          className="mt-1 shrink-0"
          aria-labelledby={titleId}
          aria-describedby={descriptionId}
          checked={pending ?? saved.enabled}
          disabled={pending !== null}
          onCheckedChange={(next) => void handleChange(next)}
        />
      </div>
    </div>
  );
}
