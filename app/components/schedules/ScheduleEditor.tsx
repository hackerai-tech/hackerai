"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import type { ScheduleTiming } from "@/lib/schedules/recurrence";
import {
  MAX_AGENT_PROMPT_LENGTH,
  MIN_AGENT_INTERVAL_MINUTES,
  SCHEDULED_RUN_CAP_DOLLARS,
} from "@/lib/schedules/agent-run";
import type { ScheduleDraft } from "@/app/hooks/useFindingReports";

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
// Native date/time pickers draw their indicator icon from the color scheme.
const nativePickerClass =
  "dark:[color-scheme:dark] [&::-webkit-calendar-picker-indicator]:cursor-pointer [&::-webkit-calendar-picker-indicator]:opacity-60 [&::-webkit-calendar-picker-indicator:hover]:opacity-100";

function timeZoneOptions(selected: string) {
  const zones =
    typeof Intl.supportedValuesOf === "function"
      ? Intl.supportedValuesOf("timeZone")
      : [];
  // Chromium omits UTC from the enumeration, but schedules accept it.
  const options = zones.includes("UTC") ? zones : ["UTC", ...zones];
  return !selected || options.includes(selected)
    ? options
    : [selected, ...options];
}

function localDateTime(at: number) {
  const date = new Date(at);
  return new Date(at - date.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16);
}

export function ScheduleEditor({
  initial,
  agentEnabled = false,
  onClose,
  onCloseAutoFocus,
  onSave,
}: {
  initial?: ScheduleDraft;
  /** Whether a new schedule can be an Agent task. */
  agentEnabled?: boolean;
  onClose: () => void;
  onCloseAutoFocus?: (event: Event) => void;
  onSave: (definition: ScheduleDraft) => Promise<void>;
}) {
  const current = initial?.timing;
  // The kind is fixed once a schedule exists.
  const [kind, setKind] = useState<"agent" | "report">(
    initial
      ? initial.prompt !== undefined
        ? "agent"
        : "report"
      : agentEnabled
        ? "agent"
        : "report",
  );
  const agent = kind === "agent";
  const [prompt, setPrompt] = useState(initial?.prompt ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [cadence, setCadence] = useState<ScheduleTiming["type"]>(
    current?.type ?? "weekly",
  );
  const [time, setTime] = useState(
    current?.type === "weekly" ? current.time : "09:00",
  );
  const [days, setDays] = useState(
    current?.type === "weekly" ? current.weekdays : [1, 2, 3, 4, 5],
  );
  const [zone, setZone] = useState(
    current?.type === "weekly"
      ? current.timezone
      : Intl.DateTimeFormat().resolvedOptions().timeZone,
  );
  const [interval, setInterval] = useState(
    current?.type === "interval" ? String(current.minutes) : "1440",
  );
  const [initialDate] = useState(() =>
    current?.type === "once" ? localDateTime(current.at) : "",
  );
  const [date, setDate] = useState(initialDate);
  const [zones] = useState(() => timeZoneOptions(zone));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSaving(true);
    setError("");
    try {
      let timing: ScheduleTiming;
      if (cadence === "weekly")
        timing = {
          type: "weekly",
          time,
          weekdays: days,
          timezone: zone.trim(),
        };
      else if (cadence === "interval")
        timing = { type: "interval", minutes: Number(interval) };
      // The field shows minutes only, so an untouched date keeps its exact time.
      else if (current?.type === "once" && date === initialDate)
        timing = current;
      else timing = { type: "once", at: new Date(date).getTime() };
      await onSave({ name, timing, ...(agent && { prompt }) });
      onClose();
    } catch (issue) {
      setError(
        issue instanceof Error ? issue.message : "Could not save the schedule.",
      );
    } finally {
      setSaving(false);
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !saving) onClose();
      }}
    >
      <DialogContent
        className="grid max-h-[90dvh] overflow-y-auto sm:max-w-lg"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader>
          <DialogTitle>
            {initial ? "Edit schedule" : "New schedule"}
          </DialogTitle>
          <DialogDescription>
            {agent
              ? `Each run sends the task to its chat and starts an Agent run in the cloud sandbox with Full access. Runs use your usage, up to $${SCHEDULED_RUN_CAP_DOLLARS} each.`
              : "Save a recurring snapshot of your latest Findings."}
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={submit}>
          {!initial && agentEnabled && (
            <div className="space-y-2">
              <Label htmlFor="schedule-kind">Type</Label>
              <Select
                value={kind}
                onValueChange={(value) => setKind(value as "agent" | "report")}
              >
                <SelectTrigger id="schedule-kind">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="agent">Agent task</SelectItem>
                  <SelectItem value="report">Findings report</SelectItem>
                </SelectContent>
              </Select>
            </div>
          )}
          <div className="space-y-2">
            <Label htmlFor="report-name">Name</Label>
            <Input
              id="report-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={80}
              required
            />
          </div>
          {agent && (
            <div className="space-y-2">
              <Label htmlFor="schedule-prompt">Task</Label>
              <Textarea
                id="schedule-prompt"
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
                maxLength={MAX_AGENT_PROMPT_LENGTH}
                rows={4}
                placeholder="Re-run subdomain and port discovery on example.com and tell me what's new since the last run."
                aria-describedby="schedule-prompt-hint"
                required
              />
              <p
                id="schedule-prompt-hint"
                className="text-xs text-muted-foreground"
              >
                Name exact targets you&apos;re authorized to test. The Agent
                stays on them and stops if the scope is unclear.
              </p>
            </div>
          )}
          <div className="space-y-2">
            <Label htmlFor="report-cadence">Repeat</Label>
            <Select
              value={cadence}
              onValueChange={(value) =>
                setCadence(value as ScheduleTiming["type"])
              }
            >
              <SelectTrigger id="report-cadence">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="weekly">Selected days</SelectItem>
                <SelectItem value="interval">Every interval</SelectItem>
                <SelectItem value="once">Once</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {cadence === "weekly" && (
            <>
              <fieldset className="space-y-2">
                <legend className="mb-2 text-sm font-medium">Days</legend>
                <div className="grid grid-cols-7 gap-1.5">
                  {weekdays.map((day, index) => (
                    <Button
                      key={day}
                      type="button"
                      size="sm"
                      variant={days.includes(index) ? "default" : "outline"}
                      className={cn(
                        "px-0",
                        !days.includes(index) && "text-muted-foreground",
                      )}
                      aria-pressed={days.includes(index)}
                      onClick={() =>
                        setDays((currentDays) =>
                          currentDays.includes(index)
                            ? currentDays.filter((d) => d !== index)
                            : [...currentDays, index],
                        )
                      }
                    >
                      {day}
                    </Button>
                  ))}
                </div>
              </fieldset>
              <div className="grid gap-3 min-[420px]:grid-cols-2">
                <div className="min-w-0 space-y-2">
                  <Label htmlFor="report-time">Time</Label>
                  <Input
                    id="report-time"
                    type="time"
                    className={nativePickerClass}
                    value={time}
                    onChange={(event) => setTime(event.target.value)}
                    required
                  />
                </div>
                <div className="min-w-0 space-y-2">
                  <Label htmlFor="report-zone">Time zone</Label>
                  <Select value={zone} onValueChange={setZone}>
                    <SelectTrigger id="report-zone">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="max-h-72">
                      {zones.map((option) => (
                        <SelectItem key={option} value={option}>
                          {option.replaceAll("_", " ")}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </>
          )}
          {cadence === "interval" && (
            <div className="space-y-2">
              <Label htmlFor="report-interval">Interval in minutes</Label>
              <Input
                id="report-interval"
                type="number"
                min={agent ? MIN_AGENT_INTERVAL_MINUTES : 15}
                max={43200}
                value={interval}
                onChange={(event) => setInterval(event.target.value)}
                required
              />
            </div>
          )}
          {cadence === "once" && (
            <div className="space-y-2">
              <Label htmlFor="report-date">Local date and time</Label>
              <Input
                id="report-date"
                type="datetime-local"
                className={nativePickerClass}
                value={date}
                onChange={(event) => setDate(event.target.value)}
                required
              />
            </div>
          )}
          {error && (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={onClose}
              disabled={saving}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={saving || (cadence === "weekly" && !days.length)}
            >
              {saving ? "Saving…" : "Save schedule"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
