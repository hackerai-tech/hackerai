"use client";

import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  normalizeNetworkPolicy,
  type NetworkSettings,
  type NetworkPolicy,
} from "@/lib/cloud-network/policy";
import {
  captureQueuedAuthenticatedEvent,
  getIdentifiedAnalyticsUserId,
  getPermittedAnalyticsUserId,
  subscribeAuthenticatedAnalytics,
} from "@/lib/analytics/client";
import { toast } from "sonner";

// The dedupe key feeds a deterministic PostHog event UUID, so it must be unique
// per mount across page loads and tabs while staying stable for retries.
function createViewKey(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (uuid) return `view-${uuid}`;
  return `view-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

function getAnalyticsReadinessSnapshot() {
  const permitted = getPermittedAnalyticsUserId();
  if (!permitted) return "";
  return `${permitted}:${getIdentifiedAnalyticsUserId() ?? ""}`;
}

export function CloudNetworkSettings() {
  const [saved, setSaved] = useState<NetworkSettings | null>(null);
  const [mode, setMode] = useState<NetworkPolicy["mode"]>("unrestricted");
  const [allow, setAllow] = useState("");
  const [operation, setOperation] = useState<"save" | "reload" | null>(null);
  const busy = operation !== null;
  const [error, setError] = useState("");
  const analyticsReadiness = useSyncExternalStore(
    subscribeAuthenticatedAnalytics,
    getAnalyticsReadinessSnapshot,
    () => "",
  );
  const viewKeyRef = useRef<string | null>(null);
  const capturedViewRef = useRef(false);

  function adopt(value: NetworkSettings) {
    setSaved(value);
    setMode(value.policy.mode);
    setAllow(value.policy.allow.join("\n"));
  }
  useEffect(() => {
    const controller = new AbortController();
    fetch("/api/sandbox/network", { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error();
        return response.json();
      })
      .then((value) => {
        if (!controller.signal.aborted) adopt(value);
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setError("Could not load cloud network settings. Reload to retry.");
      });
    return () => controller.abort();
  }, []);
  // Retain the view event until authenticated analytics is permitted/ready so
  // opening Agents while PostHog is still initializing does not drop the view.
  useEffect(() => {
    if (!analyticsReadiness || capturedViewRef.current) return;
    viewKeyRef.current ??= createViewKey();
    if (
      captureQueuedAuthenticatedEvent({
        event: "cloud_network_settings_viewed",
        dedupeKey: viewKeyRef.current,
      })
    ) {
      capturedViewRef.current = true;
    }
  }, [analyticsReadiness]);
  // Only poll while the server owns an update. Keep edits locked so refreshing
  // its status cannot replace an unsaved draft, and bound abandoned updates.
  useEffect(() => {
    if (saved?.status !== "applying" || busy || error) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const deadline = setTimeout(() => {
      controller.abort();
      clearTimeout(timer);
      setError(
        "The update is taking longer than expected. Reload or retry saving.",
      );
    }, 120_000);
    async function poll() {
      try {
        const response = await fetch("/api/sandbox/network", {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error();
        const value: NetworkSettings = await response.json();
        if (controller.signal.aborted) return;
        adopt(value);
        if (value.status === "applying") timer = setTimeout(poll, 3_000);
      } catch {
        if (!controller.signal.aborted) {
          setSaved(null);
          setError(
            "Could not refresh cloud network settings. Reload to retry.",
          );
        }
      }
    }
    timer = setTimeout(poll, 3_000);
    return () => {
      controller.abort();
      clearTimeout(timer);
      clearTimeout(deadline);
    };
  }, [saved?.status, busy, error]);
  const updating = saved?.status === "applying" && !error;
  const showReload =
    operation === "reload" ||
    Boolean(error && (!saved || saved.status === "applying"));
  let policy: NetworkPolicy | null = null;
  let validationError = "";
  try {
    policy = normalizeNetworkPolicy({
      mode,
      allow:
        mode === "restricted"
          ? allow
              .split("\n")
              .map((s) => s.trim())
              .filter(Boolean)
          : [],
    });
  } catch (e) {
    validationError =
      e instanceof Error ? e.message : "Use valid allowed destinations.";
  }
  const hasChanges = Boolean(
    saved &&
    (!policy ||
      policy.mode !== saved.policy.mode ||
      policy.allow.join("\n") !== saved.policy.allow.join("\n")),
  );
  const canRetry =
    saved?.status === "failed" ||
    (saved?.status === "applying" && Boolean(error));
  const showSave = Boolean(
    saved && (hasChanges || canRetry || operation === "save"),
  );
  async function reload() {
    setOperation("reload");
    setError("");
    try {
      const response = await fetch("/api/sandbox/network");
      if (!response.ok) throw new Error();
      adopt(await response.json());
    } catch {
      setError("Could not load cloud network settings. Reload to retry.");
    } finally {
      setOperation(null);
    }
  }
  async function save() {
    if (!saved || !policy || busy || updating || (!hasChanges && !canRetry))
      return;
    setOperation("save");
    setError("");
    try {
      const response = await fetch("/api/sandbox/network", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ policy, expectedRevision: saved.revision }),
      });
      const result = await response.json();
      if (!response.ok) {
        throw new Error(
          result.error ??
            result.cause ??
            "Could not apply network settings. Reload and retry.",
        );
      }
      adopt(result);
      toast.success("Network settings updated.");
    } catch (e) {
      // Even a lost response may have persisted a new revision. Read it before
      // retrying.
      setSaved(null);
      setError(
        e instanceof Error ? e.message : "Could not apply network settings.",
      );
    } finally {
      setOperation(null);
    }
  }
  return (
    <section
      className="space-y-3 border-b pb-6"
      aria-labelledby="cloud-network-title"
    >
      <div>
        <h3 id="cloud-network-title" className="font-medium">
          Cloud network access
        </h3>
        <p className="text-sm text-muted-foreground">
          Choose what all tasks in your cloud workspace can access.
        </p>
      </div>
      <Label htmlFor="cloud-network-mode">Access</Label>
      <Select
        value={mode}
        onValueChange={(value) => setMode(value as NetworkPolicy["mode"])}
        disabled={busy || !saved || updating}
      >
        <SelectTrigger id="cloud-network-mode">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="unrestricted">Internet access</SelectItem>
          <SelectItem value="restricted">Allowed destinations only</SelectItem>
          <SelectItem value="offline">No internet</SelectItem>
        </SelectContent>
      </Select>
      {mode === "restricted" && (
        <div className="space-y-2">
          <Label htmlFor="cloud-network-allow">Allowed destinations</Label>
          <Textarea
            id="cloud-network-allow"
            value={allow}
            onChange={(e) => setAllow(e.target.value)}
            disabled={busy || !saved || updating}
            placeholder={"example.com\n*.example.com\n192.0.2.0/24"}
            rows={4}
          />
          <p className="text-xs text-muted-foreground">
            One domain, IP address, or IP range per line.
          </p>
        </div>
      )}
      {mode === "offline" && (
        <p className="text-xs text-muted-foreground">
          Blocks outgoing connections only.
        </p>
      )}
      {saved?.status === "failed" && (
        <p role="status" className="text-sm text-amber-600 dark:text-amber-400">
          The last update was not fully verified. Some workspaces may already
          use these rules. Retry the update. If an update is still in progress,
          wait up to two minutes.
        </p>
      )}
      {updating && (
        <p role="status" className="text-sm">
          A network update is in progress.
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {hasChanges && validationError && (
        <p role="alert" className="text-sm text-destructive">
          {validationError}
        </p>
      )}
      {(showSave || showReload) && (
        <div className="flex gap-2">
          {showSave && (
            <Button onClick={save} disabled={busy || updating || !policy}>
              {operation === "save"
                ? "Saving…"
                : hasChanges
                  ? "Save changes"
                  : "Retry"}
            </Button>
          )}
          {showReload && (
            <Button variant="outline" onClick={reload} disabled={busy}>
              {operation === "reload" ? "Reloading…" : "Reload settings"}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
