"use client";

import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  type ReactNode,
} from "react";
import { Activity, TriangleAlert, X } from "lucide-react";
import { useComposerActions } from "@/app/contexts/ComposerState";
import { useGlobalStateCoreCompat } from "@/app/contexts/sidebar-selectors";
import {
  useCloudSandboxHealth,
  type CloudSandboxHealthController,
} from "@/app/hooks/useCloudSandboxHealth";
import { Button } from "@/components/ui/button";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Sheet,
  SheetContent,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { captureQueuedAuthenticatedEvent } from "@/lib/analytics/client";
import {
  CLOUD_HEALTH_EVENT_VERSION,
  CLOUD_SANDBOX_HEALTH_FLAG,
  cloudHealthAgentPrompt,
  formatBytes,
  formatUptime,
  formatUsage,
  nominalMemoryBytes,
  type CloudHealthResource,
  type CloudHealthSeverity,
  type CloudHealthSnapshot,
  type CloudHealthWarning,
} from "@/lib/sandbox/cloud-health";
import { cn } from "@/lib/utils";
import { openSettingsDialog } from "@/lib/utils/settings-dialog";

const TOP_PROGRAMS = 3;

const TEXT_TONE: Record<CloudHealthSeverity, string> = {
  warning: "text-amber-700 dark:text-amber-400",
  critical: "text-destructive",
};
const BAR_TONE: Record<CloudHealthSeverity, string> = {
  warning: "bg-amber-500 dark:bg-amber-400",
  critical: "bg-destructive",
};

const CloudSandboxHealthContext =
  createContext<CloudSandboxHealthController | null>(null);

/** Holds one set of readings for the chat and Computer, apart from their renders. */
export function CloudSandboxHealthProvider({
  agentRunning,
  children,
}: {
  agentRunning: boolean;
  children: ReactNode;
}) {
  const health = useCloudSandboxHealth({
    watching: agentRunning,
    surface: "chat",
  });
  return (
    <CloudSandboxHealthContext.Provider value={health}>
      {children}
    </CloudSandboxHealthContext.Provider>
  );
}

function focusComposer() {
  const composer = document.querySelector<HTMLTextAreaElement>(
    'textarea[data-testid="chat-input"]',
  );
  if (!composer) return;
  composer.focus();
  composer.setSelectionRange(composer.value.length, composer.value.length);
}

function actionLabel(warning: CloudHealthWarning): string {
  if (warning.action === "workspace_size") return "Change workspace size";
  return warning.resource === "memory"
    ? "Ask Agent to free it up"
    : "Ask Agent to clear it";
}

function useWarningAction(surface: "chat" | "computer_panel") {
  const { getInput, setInput } = useComposerActions();
  const { setChatMode } = useGlobalStateCoreCompat();
  return (warning: CloudHealthWarning) => {
    captureQueuedAuthenticatedEvent({
      event: "cloud_sandbox_health_action_clicked",
      properties: {
        flag_key: CLOUD_SANDBOX_HEALTH_FLAG,
        surface,
        resource: warning.resource,
        severity: warning.severity,
        action: warning.action,
        event_version: CLOUD_HEALTH_EVENT_VERSION,
      },
      dedupeKey: `${CLOUD_SANDBOX_HEALTH_FLAG}:action:${warning.dedupeId}:${Date.now()}`,
    });
    if (warning.action === "workspace_size") {
      openSettingsDialog("Agents");
      return;
    }
    // Deleting files or stopping programs is the person's call, so fill in the
    // message and let them send it.
    const prompt = cloudHealthAgentPrompt(warning);
    const draft = getInput().trimEnd();
    if (!draft.includes(prompt)) {
      setInput(draft ? `${draft}\n\n${prompt}` : prompt);
    }
    setChatMode("agent");
  };
}

/** The one interruption: a resource is about to run out. */
export function CloudSandboxHealthNotice({
  placement,
  onRevealChat,
}: {
  placement: "chat" | "computer";
  /** Uncover the message box when Computer is on top of it. */
  onRevealChat?: () => void;
}) {
  const health = useContext(CloudSandboxHealthContext);
  return health?.notice ? (
    <Notice
      warning={health.notice}
      dismiss={health.dismiss}
      placement={placement}
      onRevealChat={onRevealChat}
    />
  ) : null;
}

function Notice({
  warning,
  dismiss,
  placement,
  onRevealChat,
}: {
  warning: CloudHealthWarning;
  dismiss: (warning: CloudHealthWarning) => void;
  placement: "chat" | "computer";
  onRevealChat?: () => void;
}) {
  const runAction = useWarningAction(
    placement === "chat" ? "chat" : "computer_panel",
  );
  return (
    <div
      role="status"
      data-testid={`cloud-health-notice-${placement}`}
      className={cn(
        "@container bg-input-chat",
        placement === "chat"
          ? "mb-2 rounded-[22px] border border-black/8 px-4 py-2.5 dark:border-border"
          : "shrink-0 border-b px-4 py-2.5",
      )}
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2.5">
        <TriangleAlert
          aria-hidden
          className={cn(
            "size-4 shrink-0 self-start mt-0.5 @min-[480px]:mt-0 @min-[480px]:self-center",
            TEXT_TONE[warning.severity],
          )}
        />
        <div className="min-w-0 flex-1 text-sm leading-5">
          <p className="font-medium">{warning.title}</p>
          <p className="text-muted-foreground">{warning.detail}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="order-last h-11 w-full rounded-[10px] @min-[480px]:order-none @min-[480px]:h-8 @min-[480px]:w-auto @min-[480px]:rounded-lg"
          onClick={() => {
            runAction(warning);
            if (warning.action !== "ask_agent") return;
            onRevealChat?.();
            // After Computer closes and hands focus back.
            requestAnimationFrame(focusComposer);
          }}
        >
          {actionLabel(warning)}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          aria-label="Dismiss"
          className="-mr-2 self-start text-muted-foreground max-sm:-my-1.5 max-sm:size-11 @min-[480px]:self-center"
          onClick={() => dismiss(warning)}
        >
          <X aria-hidden />
        </Button>
      </div>
    </div>
  );
}

/** Computer header control. Absent unless something is wrong. */
export function CloudSandboxHealthButton({
  phone,
  open,
  onRevealChat,
}: {
  phone: boolean;
  /** Whether Computer itself is showing. */
  open: boolean;
  onRevealChat: () => void;
}) {
  const health = useContext(CloudSandboxHealthContext);
  const setDetailsOpen = health?.setDetailsOpen;

  // Details render in a portal, so they must close with Computer.
  useEffect(() => {
    if (!open || !setDetailsOpen) return;
    return () => setDetailsOpen(false);
  }, [open, setDetailsOpen]);

  return health?.available &&
    (health.warnings.length > 0 || health.detailsOpen) ? (
    <Details health={health} phone={phone} onRevealChat={onRevealChat} />
  ) : null;
}

function Details({
  health,
  phone,
  onRevealChat,
}: {
  health: CloudSandboxHealthController;
  phone: boolean;
  onRevealChat: () => void;
}) {
  const titleId = useId();
  const focusComposerOnClose = useRef(false);
  const runAction = useWarningAction("computer_panel");
  const worst = health.warnings.at(0);

  const trigger = (
    <button
      type="button"
      aria-label={
        worst ? `Cloud workspace: ${worst.title}` : "Cloud workspace details"
      }
      title="Cloud workspace"
      className="relative mb-1 flex shrink-0 items-center justify-center rounded-md p-2 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring aria-expanded:bg-muted max-sm:min-h-11 max-sm:min-w-11"
    >
      <span className="relative">
        <Activity aria-hidden className="size-4 max-sm:size-5" />
        {worst && (
          <span
            aria-hidden
            className={cn(
              "absolute -top-1 -right-1 size-2 rounded-full",
              BAR_TONE[worst.severity],
            )}
          />
        )}
      </span>
    </button>
  );
  const onAction = (warning: CloudHealthWarning) => {
    runAction(warning);
    if (warning.action === "ask_agent") {
      focusComposerOnClose.current = true;
      onRevealChat();
    }
    health.setDetailsOpen(false);
  };
  const onCloseAutoFocus = (event: Event) => {
    if (!focusComposerOnClose.current) return;
    focusComposerOnClose.current = false;
    event.preventDefault();
    focusComposer();
  };

  if (phone) {
    return (
      <Sheet open={health.detailsOpen} onOpenChange={health.setDetailsOpen}>
        <SheetTrigger asChild>{trigger}</SheetTrigger>
        <SheetContent
          side="bottom"
          aria-describedby={undefined}
          onCloseAutoFocus={onCloseAutoFocus}
          className="max-h-[85dvh] gap-0 overflow-y-auto rounded-t-[28px] border-black/8 bg-popover px-5 pt-5 pb-[max(1.5rem,env(safe-area-inset-bottom))] dark:border-border [&>button]:top-2.5 [&>button]:right-0.5 [&>button]:flex [&>button]:size-11 [&>button]:items-center [&>button]:justify-center"
        >
          <div className="flex items-baseline justify-between gap-3 pr-8">
            <SheetTitle className="text-base leading-6">
              Cloud workspace
            </SheetTitle>
            <StatusText health={health} />
          </div>
          <Readings health={health} onAction={onAction} large />
        </SheetContent>
      </Sheet>
    );
  }
  return (
    <Popover open={health.detailsOpen} onOpenChange={health.setDetailsOpen}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        align="end"
        aria-labelledby={titleId}
        onCloseAutoFocus={onCloseAutoFocus}
        className="max-h-(--radix-popover-content-available-height) w-80 overflow-y-auto rounded-xl"
      >
        <div className="flex items-baseline justify-between gap-3">
          <h2 id={titleId} className="text-sm font-medium">
            Cloud workspace
          </h2>
          <StatusText health={health} />
        </div>
        <Readings health={health} onAction={onAction} />
      </PopoverContent>
    </Popover>
  );
}

/** Settings > Agents: the full readings, for whoever goes looking for them. */
export function CloudSandboxHealthSettings() {
  const health = useCloudSandboxHealth({ watching: true, surface: "settings" });
  const titleId = useId();
  if (!health.available) return null;
  return (
    <section aria-labelledby={titleId} className="border-b py-3">
      <div className="flex items-baseline justify-between gap-3">
        <h3 id={titleId} className="font-medium">
          Cloud workspace usage
        </h3>
        <StatusText health={health} />
      </div>
      <Readings health={health} wide />
    </section>
  );
}

function StatusText({ health }: { health: CloudSandboxHealthController }) {
  const { snapshot, nowMs } = health;
  const startedAtMs = snapshot?.uptime.activeSessionStartedAtMs ?? null;
  let text: string | null = null;
  if (snapshot?.state === "running" && startedAtMs !== null) {
    text = formatUptime(Math.max(0, nowMs - startedAtMs));
  } else if (snapshot?.state === "paused") text = "Paused";
  else if (snapshot?.state === "provisioning") text = "Starting";
  else if (snapshot?.state === "recovering") text = "Recovering";
  return text ? (
    <span className="shrink-0 text-[13px] text-muted-foreground">{text}</span>
  ) : null;
}

/** Why there are no numbers to show, or null when there are. */
function emptyReason(health: CloudSandboxHealthController): string | null {
  switch (health.snapshot?.state) {
    case "paused":
      return "It wakes up when the Agent needs it.";
    case "unprovisioned":
      return "It starts when the Agent needs it.";
    case "provisioning":
    case "recovering":
      return "Readings appear once it's ready.";
    case "running":
      return health.metricsStale && health.warnings.length === 0
        ? "Couldn't get a reading."
        : null;
    default:
      return "Couldn't get a reading.";
  }
}

function Readings({
  health,
  onAction,
  large = false,
  wide = false,
}: {
  health: CloudSandboxHealthController;
  /** Omitted where there is no chat to act in. */
  onAction?: (warning: CloudHealthWarning) => void;
  large?: boolean;
  wide?: boolean;
}) {
  const { snapshot, warnings } = health;
  const reason = emptyReason(health);
  if (reason || !snapshot) {
    const canRetry =
      snapshot?.state !== "paused" &&
      snapshot?.state !== "unprovisioned" &&
      snapshot?.state !== "provisioning" &&
      snapshot?.state !== "recovering";
    return (
      <div className="mt-1.5">
        <p className="text-sm text-muted-foreground">{reason}</p>
        {canRetry && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={health.loading}
            onClick={health.refresh}
            className={cn(
              "mt-3",
              !wide && "w-full rounded-lg",
              large && "h-11 rounded-[10px] text-base",
            )}
          >
            Try again
          </Button>
        )}
      </div>
    );
  }

  const readings = health.metricsStale ? [] : resourceReadings(snapshot);
  const problems = warnings.map((warning) => ({
    warning,
    reading:
      warning.resource === "temp_storage"
        ? {
            resource: warning.resource,
            label: "Temporary storage",
            pct: warning.usagePct ?? 0,
            value: `${Math.round(warning.usagePct ?? 0)}% full`,
          }
        : readings.find(({ resource }) => resource === warning.resource),
  }));
  const healthy = readings.filter(
    ({ resource }) =>
      !warnings.some((warning) => warning.resource === resource),
  );
  const programs = health.processesStale ? [] : topPrograms(snapshot, warnings);

  return (
    <>
      <div
        className={cn(
          "mt-3.5 grid",
          large ? "gap-5" : "gap-4",
          wide && "gap-x-6",
          wide &&
            (problems.length + healthy.length === 4
              ? "sm:grid-cols-2"
              : "sm:grid-cols-3"),
        )}
      >
        {problems.map(
          ({ warning, reading }) =>
            reading && (
              <div key={warning.resource}>
                <Meter
                  reading={reading}
                  severity={warning.severity}
                  large={large}
                />
                {onAction && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => onAction(warning)}
                    className={cn(
                      "mt-3 w-full rounded-lg",
                      large && "mt-4 h-11 rounded-[10px] text-base",
                    )}
                  >
                    {actionLabel(warning)}
                  </Button>
                )}
              </div>
            ),
        )}
        {healthy.map((reading) => (
          <Meter key={reading.resource} reading={reading} large={large} />
        ))}
      </div>
      {programs.length > 0 && (
        <ProgramTable programs={programs} large={large} wide={wide} />
      )}
    </>
  );
}

type Reading = {
  resource: CloudHealthResource | "cpu";
  label: string;
  pct: number;
  value: string;
  /** Shown quietly after the value, as in "3.1 of 4 GB". */
  total?: string;
};

function resourceReadings({ metrics }: CloudHealthSnapshot): Reading[] {
  const readings: Reading[] = [];
  if (metrics.cpuUsedPct !== null) {
    readings.push({
      resource: "cpu",
      label: "CPU",
      pct: metrics.cpuUsedPct,
      value: `${Math.round(metrics.cpuUsedPct)}%`,
    });
  }
  const sized = [
    [
      "memory",
      "Memory",
      metrics.memoryUsedPct,
      metrics.memoryUsedBytes,
      nominalMemoryBytes(metrics.memoryTotalBytes),
    ],
    [
      "disk",
      "Disk",
      metrics.diskUsedPct,
      metrics.diskUsedBytes,
      metrics.diskTotalBytes,
    ],
  ] as const;
  for (const [resource, label, pct, usedBytes, totalBytes] of sized) {
    if (pct === null || usedBytes === null || totalBytes === null) continue;
    const { used, total } = formatUsage(usedBytes, totalBytes);
    readings.push({ resource, label, pct, value: used, total });
  }
  return readings;
}

function Meter({
  reading: { label, pct, value, total },
  severity,
  large,
}: {
  reading: Reading;
  severity?: CloudHealthSeverity;
  large: boolean;
}) {
  const labelId = useId();
  const width = Math.min(100, Math.max(0, pct));
  return (
    <div>
      <div
        className={cn(
          "flex items-baseline justify-between gap-3",
          large ? "text-base leading-5" : "text-sm leading-[18px]",
        )}
      >
        <span
          id={labelId}
          className={severity ? "font-medium" : "text-foreground/80"}
        >
          {label}
        </span>
        <span
          className={cn(
            "font-medium tabular-nums",
            severity && TEXT_TONE[severity],
          )}
        >
          {value}
          {total && (
            <span
              className={
                severity ? undefined : "font-normal text-muted-foreground"
              }
            >
              {` of ${total}`}
            </span>
          )}
        </span>
      </div>
      <div
        role="meter"
        aria-labelledby={labelId}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(width)}
        aria-valuetext={total ? `${value} of ${total}` : value}
        className={cn(
          "mt-2 overflow-hidden rounded-full bg-foreground/10",
          large ? "h-[5px]" : "h-1",
        )}
      >
        <div
          className={cn(
            "h-full rounded-full",
            severity ? BAR_TONE[severity] : "bg-muted-foreground",
          )}
          style={{ width: `${width}%` }}
        />
      </div>
    </div>
  );
}

type Program = { name: string; cpuPct: number | null; memoryBytes: number };

/** The biggest users of whatever is short, with same-named processes combined. */
function topPrograms(
  { metrics, processes }: CloudHealthSnapshot,
  warnings: readonly CloudHealthWarning[],
): Program[] {
  const programs = new Map<string, Program>();
  for (const { displayName, cpuPct, rssBytes } of processes.items) {
    if (cpuPct === undefined && rssBytes === undefined) continue;
    const program = programs.get(displayName) ?? {
      name: displayName,
      cpuPct: null,
      memoryBytes: 0,
    };
    // `ps` counts one core as 100%; the CPU reading counts the whole machine.
    if (cpuPct !== undefined && metrics.cpuCount) {
      program.cpuPct = (program.cpuPct ?? 0) + cpuPct / metrics.cpuCount;
    }
    program.memoryBytes += rssBytes ?? 0;
    programs.set(displayName, program);
  }
  const byMemory = warnings.some(({ resource }) => resource === "memory");
  return [...programs.values()]
    .sort((a, b) => {
      const cpu = (b.cpuPct ?? 0) - (a.cpuPct ?? 0);
      const memory = b.memoryBytes - a.memoryBytes;
      return byMemory ? memory || cpu : cpu || memory;
    })
    .slice(0, TOP_PROGRAMS);
}

function ProgramTable({
  programs,
  large,
  wide,
}: {
  programs: Program[];
  large: boolean;
  wide: boolean;
}) {
  const numberCell = "py-1 pl-3 text-right font-normal tabular-nums";
  return (
    <table
      className={cn(
        "w-full table-fixed border-collapse",
        large ? "text-sm leading-6" : "text-[13px] leading-5",
        wide ? "mt-3" : "mt-4 border-t",
      )}
    >
      <thead className="text-muted-foreground">
        <tr>
          <th
            scope="col"
            className={cn("py-1 text-left font-normal", !wide && "pt-3")}
          >
            Using the most
          </th>
          <th scope="col" className={cn(numberCell, "w-16", !wide && "pt-3")}>
            CPU
          </th>
          <th scope="col" className={cn(numberCell, "w-20", !wide && "pt-3")}>
            Memory
          </th>
        </tr>
      </thead>
      <tbody>
        {programs.map(({ name, cpuPct, memoryBytes }) => (
          <tr key={name}>
            <th
              scope="row"
              className="truncate py-1 text-left font-mono font-normal"
            >
              {name}
            </th>
            <td className={numberCell}>
              {cpuPct === null ? "–" : `${Math.round(cpuPct)}%`}
            </td>
            <td className={numberCell}>{formatBytes(memoryBytes)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
