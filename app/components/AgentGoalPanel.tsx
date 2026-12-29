"use client";
import { GoalTargetIcon } from "@/components/icons/goal-target";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { useIsMobile } from "@/hooks/use-mobile";
import {
  Popover,
  PopoverTrigger,
  PopoverContent,
} from "@/components/ui/popover";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
} from "@/components/ui/tooltip";
import { Textarea } from "@/components/ui/textarea";
import { captureAuthenticatedEvent } from "@/lib/analytics/client";
import { goalRequestErrorMessage } from "@/lib/goals/request-error";
import {
  ChevronDown,
  MessageCircleQuestionMark,
  CircleCheck,
  Pause,
  CirclePause,
  CirclePlay,
  Trash2,
  Pencil,
} from "lucide-react";
import { goalResumeMessage } from "@/lib/goals/commands";
import {
  goalElapsedMs,
  isGoalTimerRunning,
  type GoalTiming,
} from "@/lib/goals/timing";
import { defaultGoalCriterion, type GoalState } from "@/lib/goals/contracts";
import { toast } from "sonner";
import { GoalSubmissionUnconfirmedError } from "@/lib/chat/goal-submission";
import { useVisibleSecondTick } from "@/lib/utils/visual-activity";

const stateLabels: Record<GoalState, string> = {
  queued: "Queued",
  running: "Working",
  waiting: "Waiting",
  paused: "Paused",
  needs_input: "Input",
  needs_approval: "Needs approval",
  blocked: "Blocked",
  failed: "Run failed",
  canceled: "Stopped",
  usage_exhausted: "Usage limit reached",
  budget_exhausted: "Paused",
  achieved: "Completed",
};

// Gap (8px) + 36px accessory + 4px of its extended tap target.
const MOBILE_ACCESSORY_SPACE = 48;

export function AgentGoalPanel({
  chatId,
  detached = false,
  waitingForReply = false,
  exists,
  eligible,
  idle,
  latestSavedUserMessageAt,
  stopRunBeforeControl,
  onEdit,
  disabledReason,
  mobileAccessory,
  onMobileAccessoryInlineChange,
  send,
}: {
  chatId: string;
  detached?: boolean;
  waitingForReply?: boolean;
  exists: boolean;
  eligible: boolean;
  idle: boolean;
  latestSavedUserMessageAt?: number;
  stopRunBeforeControl?: (runId: string) => Promise<boolean>;
  onEdit?: () => void;
  disabledReason?: string;
  /** Shown beside the centered mobile pill only when it fits. */
  mobileAccessory?: ReactNode;
  /** True while mobileAccessory is rendered inline, so the owner hides its fallback. */
  onMobileAccessoryInlineChange?: (inline: boolean) => void;
  send: (
    message: { text: string },
    options: { body: Record<string, unknown> },
  ) => Promise<void>;
  settings: {
    sandboxPreference: string;
    agentPermissionMode: string;
    selectedModel: string;
  };
}) {
  const goal = useQuery(api.agentGoals.get, exists ? { chatId } : "skip");
  const activeRunId = goal?.activeRunId;
  const [serverDisabled, setServerDisabled] = useState(false);
  const enabled = eligible && !serverDisabled;
  const [expanded, setExpanded] = useState(false);
  const isMobile = useIsMobile();
  const [mobileOpen, setMobileOpen] = useState(false);
  const openingEditor = useRef(false);
  const mobileTriggerRef = useRef<HTMLButtonElement>(null);
  const detailsId = useId();
  const [formError, setFormError] = useState("");
  const [reply, setReply] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [controlling, setControlling] = useState(false);
  const busy = submitting || controlling;
  const exposure = useRef(false);
  useEffect(() => {
    setServerDisabled(false);
  }, [chatId, eligible]);
  useEffect(() => {
    // Only reconcile with the server when an active goal run needs status checks.
    if (!eligible || !exists || !activeRunId) return;
    const abort = new AbortController();
    fetch(`/api/agent-goal?chatId=${encodeURIComponent(chatId)}`, {
      signal: abort.signal,
      cache: "no-store",
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((r) => {
        if (!abort.signal.aborted && r && r.enabled === false) {
          setServerDisabled(true);
        }
      })
      .catch(() => undefined);
    return () => abort.abort();
  }, [eligible, exists, chatId, activeRunId]);
  useEffect(() => {
    if (goal && enabled && eligible && !exposure.current) {
      exposure.current = true;
      captureAuthenticatedEvent("agent_goal_exposed", {
        surface: "chat_goal_control",
      });
    }
  }, [enabled, eligible, goal]);
  useEffect(() => {
    setMobileOpen(false);
    setExpanded(false);
    setReply("");
    setFormError("");
    // Replacement goals reuse the saved row, but receive a new start time.
  }, [chatId, goal?._id, goal?.startedAt]);
  // Set only while a mobile pill is mounted; null when hidden or on desktop.
  const [accessoryAnchor, setAccessoryAnchor] = useState<HTMLDivElement | null>(
    null,
  );
  const [accessoryFits, setAccessoryFits] = useState(false);
  useLayoutEffect(() => {
    const section = accessoryAnchor?.parentElement;
    if (!accessoryAnchor || !section) {
      setAccessoryFits(false);
      return;
    }
    // The pill is centered, so its right edge reflects both its own width and
    // the actual slot width. The accessory is absolutely positioned and never
    // changes either size, so this cannot loop.
    const measure = () =>
      setAccessoryFits(
        section.getBoundingClientRect().right -
          accessoryAnchor.getBoundingClientRect().right >=
          MOBILE_ACCESSORY_SPACE,
      );
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(section);
    observer.observe(accessoryAnchor);
    return () => observer.disconnect();
  }, [accessoryAnchor]);
  const accessoryInline =
    mobileAccessory !== undefined && !!accessoryAnchor && accessoryFits;
  useLayoutEffect(() => {
    if (!accessoryInline || !onMobileAccessoryInlineChange) return;
    onMobileAccessoryInlineChange(true);
    return () => onMobileAccessoryInlineChange(false);
  }, [accessoryInline, onMobileAccessoryInlineChange]);
  if (!goal) return null;
  // Only persisted user messages dismiss completion; optimistic/failed sends
  // must not hide it. The saved goal and message receipts remain intact.
  if (
    goal.state === "achieved" &&
    latestSavedUserMessageAt !== undefined &&
    latestSavedUserMessageAt > (goal.achievedAt ?? goal.updatedAt)
  )
    return null;
  const needsInput = waitingForReply || goal.state === "needs_input";
  const active = goal && !["achieved", "canceled"].includes(goal.state);
  const resumable =
    goal &&
    goal.state !== "achieved" &&
    !goal.activeRunId &&
    !["queued", "running", "needs_approval", "waiting"].includes(goal.state);
  const canResume = resumable;
  async function control(action: "pause" | "clear") {
    setControlling(true);
    try {
      if (goal?.activeRunId && stopRunBeforeControl) {
        if (!(await stopRunBeforeControl(goal.activeRunId)))
          throw new Error(
            "Could not stop and save the current run. Try again.",
          );
      }
      const r = await fetch("/api/agent-goal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ chatId, action, generation: goal?.generation }),
      });
      if (!r.ok)
        throw new Error((await r.json()).message ?? "Goal control failed");
      captureAuthenticatedEvent("agent_goal_user_control", { action });
      return true;
    } catch (e) {
      toast.error(
        goalRequestErrorMessage(
          e,
          `Could not ${action} the goal. Check your connection and try again.`,
        ),
      );
      return false;
    } finally {
      setControlling(false);
    }
  }
  async function submit() {
    if (
      busy ||
      !idle ||
      disabledReason ||
      !eligible ||
      !enabled ||
      !goal ||
      !canResume
    )
      return;
    setSubmitting(true);
    setFormError("");
    setMobileOpen(false);
    try {
      await send(
        {
          text: goalResumeMessage(goal, reply),
        },
        {
          body: {
            sandboxPreference: goal.sandboxPreference,
            agentPermissionMode: goal.permissionMode,
            selectedModel: goal.selectedModel,
            mode: "agent",
            goal: { action: "resume", expectedGeneration: goal.generation },
          },
        },
      );
      captureAuthenticatedEvent("agent_goal_user_control", {
        action: "resume",
      });
      setReply("");
    } catch (e) {
      if (e instanceof Error && e.name === "AbortError") return;
      if (e instanceof GoalSubmissionUnconfirmedError) {
        toast.info(`${e.message} Your reply is kept.`);
        return;
      }
      const message = e instanceof Error ? e.message : "Goal could not resume";
      setFormError(message);
      toast.error(message);
    } finally {
      setSubmitting(false);
    }
  }
  const deleteAction = (
    <Tooltip open={isMobile ? false : undefined}>
      <TooltipTrigger asChild>
        <span className="inline-flex">
          <Button
            size={isMobile ? "icon" : "icon-sm"}
            variant="ghost"
            disabled={controlling}
            aria-label="Clear goal"
            onClick={() => control("clear")}
          >
            <Trash2 className="size-4" />
          </Button>
        </span>
      </TooltipTrigger>
      <TooltipContent side="top" sideOffset={6}>
        Clear goal
      </TooltipContent>
    </Tooltip>
  );
  const actions = (
    <div
      className={`flex shrink-0 items-center justify-end gap-0.5 empty:hidden ${isMobile ? "text-muted-foreground [&_button]:min-h-11 [&_button]:min-w-11" : "text-foreground/80"}`}
    >
      {!isMobile && deleteAction}
      {active &&
        ["queued", "running", "needs_approval", "waiting"].includes(
          goal.state,
        ) && (
          <Tooltip open={isMobile ? false : undefined}>
            <TooltipTrigger asChild>
              <span className="inline-flex">
                <Button
                  size={isMobile ? "icon" : "icon-sm"}
                  variant="ghost"
                  disabled={controlling}
                  aria-label="Pause goal"
                  onClick={() => control("pause")}
                >
                  {isMobile ? (
                    <Pause className="size-4" />
                  ) : (
                    <CirclePause className="size-4" />
                  )}
                </Button>
              </span>
            </TooltipTrigger>
            <TooltipContent side="top" sideOffset={6}>
              Pause goal
            </TooltipContent>
          </Tooltip>
        )}
      {!needsInput && (canResume || goal.state === "paused") && (
        <Tooltip open={isMobile ? false : undefined}>
          <TooltipTrigger asChild>
            <span className="inline-flex">
              <Button
                size={isMobile ? "sm" : "icon-sm"}
                variant="ghost"
                className={isMobile ? "px-2 text-xs" : undefined}
                aria-label="Resume goal"
                disabled={
                  busy ||
                  !canResume ||
                  !idle ||
                  !enabled ||
                  !eligible ||
                  !!disabledReason
                }
                onClick={() => submit()}
              >
                {isMobile ? "Resume" : <CirclePlay className="size-4" />}
              </Button>
            </span>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={6}>
            Resume goal
          </TooltipContent>
        </Tooltip>
      )}
      {onEdit && (
        <Tooltip open={isMobile ? false : undefined}>
          <TooltipTrigger asChild>
            <span className="inline-flex">
              <Button
                size={isMobile ? "icon" : "icon-sm"}
                variant="ghost"
                aria-label="Edit goal"
                disabled={controlling}
                onClick={() => {
                  openingEditor.current = isMobile === true;
                  setMobileOpen(false);
                  setExpanded(false);
                  onEdit();
                  captureAuthenticatedEvent("agent_goal_user_control", {
                    action: "edit",
                  });
                }}
              >
                <Pencil className="size-4" />
              </Button>
            </span>
          </TooltipTrigger>
          <TooltipContent side="top" sideOffset={6}>
            Edit goal
          </TooltipContent>
        </Tooltip>
      )}
      {isMobile && deleteAction}
    </div>
  );
  const details = (
    <div
      id={detailsId}
      className={
        goal.state === "achieved"
          ? "space-y-3 text-sm"
          : isMobile
            ? "space-y-3 border-t pt-3 text-sm animate-in fade-in-0 slide-in-from-top-1 duration-150 motion-reduce:animate-none"
            : "mb-2 max-h-[35dvh] space-y-3 overflow-y-auto overscroll-contain rounded-xl border bg-background p-3 break-words [overflow-wrap:anywhere] animate-in fade-in-0 slide-in-from-bottom-1 duration-150 motion-reduce:animate-none"
      }
    >
      {resumable && !needsInput && (
        <div className="space-y-2">
          <label className="block">
            Reply or new information (optional)
            <Textarea
              aria-label="Goal reply"
              value={reply}
              maxLength={4000}
              onChange={(e) => setReply(e.target.value)}
            />
          </label>
          {disabledReason && (
            <p className="text-muted-foreground">{disabledReason}</p>
          )}
          {(!enabled || !eligible) && (
            <p className="text-muted-foreground">
              Starting or resuming goals requires Agent mode, a paid plan, and
              goal access.
            </p>
          )}
          {formError && (
            <p role="alert" className="text-destructive">
              {formError}
            </p>
          )}
        </div>
      )}
      {(!isMobile || goal.state === "achieved") && (
        <p className="whitespace-pre-wrap">{goal.objective}</p>
      )}
      {(goal.criteria.length !== 1 ||
        goal.criteria[0] !== defaultGoalCriterion(goal.objective)) && (
        <ul aria-label="Goal requirements" className="list-disc space-y-1 pl-4">
          {goal.criteria.map((criterion, i) => (
            <li key={i}>{criterion}</li>
          ))}
        </ul>
      )}
      {goal.state !== "achieved" && <p>{goal.reason}</p>}
      {goal.state !== "achieved" &&
        goal.progress &&
        goal.progress !== goal.reason && (
          <p className="text-muted-foreground whitespace-pre-wrap">
            Latest progress: {goal.progress}
          </p>
        )}
    </div>
  );
  const goalLabel = needsInput
    ? "Input"
    : goal.state === "running"
      ? "Pursuing goal"
      : goal.state === "achieved"
        ? "Goal achieved"
        : [
              "paused",
              "queued",
              "canceled",
              "blocked",
              "budget_exhausted",
            ].includes(goal.state)
          ? `${stateLabels[goal.state]} goal`
          : stateLabels[goal.state];
  const StatusIcon = needsInput ? MessageCircleQuestionMark : GoalTargetIcon;
  const statusColor = needsInput
    ? "text-foreground"
    : goal.state === "achieved"
      ? "text-emerald-700 dark:text-emerald-400"
      : ["needs_approval", "blocked", "failed", "usage_exhausted"].includes(
            goal.state,
          )
        ? "text-amber-700 dark:text-amber-400"
        : ["paused", "canceled", "budget_exhausted"].includes(goal.state)
          ? "text-muted-foreground"
          : "text-foreground";
  // Anchors the accessory to the pill without affecting its centering.
  const withMobileAccessory = (trigger: ReactNode) =>
    !isMobile || mobileAccessory === undefined ? (
      trigger
    ) : (
      <div
        ref={setAccessoryAnchor}
        className="relative flex min-w-0 max-w-full"
      >
        {trigger}
        {accessoryInline && (
          <div className="absolute left-full top-1/2 ml-2 -translate-y-1/2">
            {mobileAccessory}
          </div>
        )}
      </div>
    );
  if (goal.state === "achieved") {
    return (
      <section
        aria-label="Agent goal"
        className={`relative z-10 flex min-w-0 shrink-0 items-center gap-1 py-1 text-xs text-muted-foreground ${isMobile ? "justify-center" : "mx-3"}`}
      >
        <Popover open={expanded} onOpenChange={setExpanded}>
          {withMobileAccessory(
            <PopoverTrigger asChild>
              <button
                type="button"
                aria-label={
                  expanded ? "Hide goal details" : "Show goal details"
                }
                className={`flex min-h-8 min-w-0 items-center gap-1.5 px-2 text-left hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${isMobile ? "max-w-full rounded-full border bg-background/95 shadow-sm" : "flex-1 rounded-lg"}`}
              >
                <CircleCheck className="size-3.5 shrink-0" aria-hidden="true" />
                <span role="status" aria-live="polite" className="shrink-0">
                  Goal achieved
                </span>
                {goal.startedAt !== undefined && (
                  <GoalElapsedTime goal={goal} />
                )}
                {!isMobile && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="min-w-0 truncate" dir="auto">
                      {goal.objective}
                    </span>
                  </>
                )}
                <ChevronDown
                  className={`size-3 shrink-0 transition-transform duration-200 motion-reduce:transition-none ${expanded ? "rotate-180" : ""}`}
                  aria-hidden="true"
                />
              </button>
            </PopoverTrigger>,
          )}
          <PopoverContent
            side="top"
            align={isMobile ? "center" : "start"}
            sideOffset={8}
            collisionPadding={12}
            aria-label="Goal achievement details"
            onCloseAutoFocus={(event) => {
              if (openingEditor.current) event.preventDefault();
              openingEditor.current = false;
            }}
            className="w-[calc(100vw-2rem)] max-w-md max-h-[min(60dvh,var(--radix-popover-content-available-height))] space-y-3 overflow-y-auto overscroll-contain rounded-xl p-3 break-words [overflow-wrap:anywhere]"
          >
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-sm font-medium">Goal achieved</h3>
              {isMobile && actions}
            </div>
            {details}
          </PopoverContent>
        </Popover>
        {!isMobile && actions}
      </section>
    );
  }
  if (isMobile) {
    return (
      <section
        aria-label="Agent goal"
        className="relative z-10 flex min-w-0 shrink-0 justify-center py-1.5"
      >
        <Popover open={mobileOpen} onOpenChange={setMobileOpen}>
          {withMobileAccessory(
            <PopoverTrigger asChild>
              <button
                ref={mobileTriggerRef}
                type="button"
                aria-label={
                  mobileOpen ? "Hide goal controls" : "Show goal controls"
                }
                className="flex min-h-8 max-w-full items-center gap-1.5 rounded-full border bg-background/95 px-3 py-1 text-xs text-muted-foreground shadow-sm transition-colors data-[state=open]:bg-foreground data-[state=open]:text-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <StatusIcon
                  className={`size-3.5 shrink-0 ${mobileOpen ? "" : statusColor}`}
                  aria-hidden="true"
                />
                <span
                  role="status"
                  aria-live="polite"
                  className={`min-w-0 truncate font-medium ${mobileOpen ? "" : statusColor}`}
                >
                  {goalLabel}
                </span>
                {goal.startedAt !== undefined && (
                  <GoalElapsedTime goal={goal} />
                )}
              </button>
            </PopoverTrigger>,
          )}
          <PopoverContent
            side="top"
            sideOffset={12}
            collisionPadding={12}
            aria-label="Goal controls"
            onCloseAutoFocus={(event) => {
              if (openingEditor.current) event.preventDefault();
              openingEditor.current = false;
            }}
            className="w-[calc(100vw-2rem)] max-w-sm max-h-[min(60dvh,var(--radix-popover-content-available-height))] space-y-2 overflow-y-auto overscroll-contain rounded-2xl bg-popover p-3 shadow-xl break-words [overflow-wrap:anywhere]"
          >
            <p className="max-h-24 overflow-y-auto whitespace-pre-wrap text-sm">
              {goal.objective}
            </p>
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                aria-expanded={expanded}
                aria-controls={detailsId}
                onClick={() => setExpanded(!expanded)}
                className="flex min-h-11 items-center gap-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                Details{" "}
                <ChevronDown
                  className={`size-3 transition-transform duration-200 motion-reduce:transition-none ${expanded ? "rotate-180" : ""}`}
                  aria-hidden="true"
                />
              </button>
              {actions}
            </div>
            {expanded && details}
          </PopoverContent>
        </Popover>
      </section>
    );
  }
  return (
    <section
      aria-label="Agent goal"
      className={`relative z-0 mx-3 flex min-w-0 shrink-0 flex-col-reverse text-sm ${detached ? "mb-2" : "-mb-5"}`}
    >
      <div
        className={`border border-black/8 ${needsInput ? "bg-transparent text-xs" : "bg-muted"} px-2 dark:border-border ${detached ? "rounded-[22px]" : "rounded-t-[22px] pb-5"}`}
      >
        <div className="flex min-h-9 min-w-0 items-center gap-2">
          <button
            type="button"
            aria-label={expanded ? "Hide goal details" : "Show goal details"}
            aria-expanded={expanded}
            aria-controls={detailsId}
            onClick={() => setExpanded(!expanded)}
            title={goal.objective}
            className="flex min-h-9 min-w-0 flex-1 items-center gap-2 rounded-xl px-2 text-left text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <StatusIcon
              className={`size-4 shrink-0 ${statusColor}`}
              aria-hidden="true"
            />
            <span
              role="status"
              aria-live="polite"
              className={`shrink-0 font-medium ${statusColor}`}
            >
              {goalLabel}
            </span>
            <span className="min-w-0 truncate" dir="auto">
              {goal.objective}
            </span>
            {goal.startedAt !== undefined && (
              <>
                <span aria-hidden="true">·</span>
                <GoalElapsedTime goal={goal} />
              </>
            )}
            {needsInput && (
              <ChevronDown
                className={`mr-2 size-3.5 shrink-0 text-muted-foreground transition-transform duration-200 motion-reduce:transition-none ${expanded ? "rotate-180" : ""}`}
                aria-hidden="true"
              />
            )}
          </button>
          {!needsInput && actions}
        </div>
        {needsInput && expanded && actions}
      </div>
      {expanded && details}
    </section>
  );
}

function GoalElapsedTime({ goal }: { goal: GoalTiming }) {
  const running = isGoalTimerRunning(goal.state);
  const now = useVisibleSecondTick(running);
  const elapsedSeconds = goalElapsedMs(goal, now) / 1000;
  // Completed durations use the same rounding as the saved message receipt.
  const seconds =
    goal.state === "achieved"
      ? Math.max(1, Math.round(elapsedSeconds))
      : Math.max(0, Math.floor(elapsedSeconds));
  const duration =
    seconds < 60
      ? `${seconds}s`
      : seconds < 3600
        ? `${Math.floor(seconds / 60)}m ${seconds % 60}s`
        : `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
  return (
    <span
      aria-label={`Elapsed time ${duration}, excluding pauses and waiting`}
      className="shrink-0 tabular-nums"
      title="Time spent pursuing the goal, excluding pauses and waiting"
    >
      {duration}
    </span>
  );
}
