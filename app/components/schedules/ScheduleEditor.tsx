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
import type {
  ScheduleDefinition,
  ScheduleTiming,
} from "@/lib/schedules/recurrence";

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const controlClass =
  "h-9 w-full rounded-md border border-input bg-background px-3 text-sm";

function localDateTime(at: number) {
  const date = new Date(at);
  return new Date(at - date.getTimezoneOffset() * 60_000)
    .toISOString()
    .slice(0, 16);
}

export function ScheduleEditor({
  initial,
  onClose,
  onSave,
}: {
  initial?: ScheduleDefinition;
  onClose: () => void;
  onSave: (definition: ScheduleDefinition) => Promise<void>;
}) {
  const current = initial?.timing;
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
  const [date, setDate] = useState(
    current?.type === "once" ? localDateTime(current.at) : "",
  );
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
      else timing = { type: "once", at: new Date(date).getTime() };
      await onSave({ name, timing });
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
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>
            {initial ? "Edit schedule" : "New schedule"}
          </DialogTitle>
          <DialogDescription>
            Save a recurring snapshot of your latest Findings.
          </DialogDescription>
        </DialogHeader>
        <form className="space-y-4" onSubmit={submit}>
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
          <div className="space-y-2">
            <Label htmlFor="report-cadence">Repeat</Label>
            <select
              id="report-cadence"
              value={cadence}
              onChange={(event) =>
                setCadence(event.target.value as ScheduleTiming["type"])
              }
              className={controlClass}
            >
              <option value="weekly">Selected days</option>
              <option value="interval">Every interval</option>
              <option value="once">Once</option>
            </select>
          </div>
          {cadence === "weekly" && (
            <>
              <fieldset className="space-y-2">
                <legend className="mb-2 text-sm font-medium">Days</legend>
                <div className="flex flex-wrap gap-1">
                  {weekdays.map((day, index) => (
                    <Button
                      key={day}
                      type="button"
                      size="sm"
                      variant={days.includes(index) ? "secondary" : "outline"}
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
                    value={time}
                    onChange={(event) => setTime(event.target.value)}
                    required
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="report-zone">Time zone</Label>
                  <Input
                    id="report-zone"
                    value={zone}
                    onChange={(event) => setZone(event.target.value)}
                    required
                  />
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
                min={15}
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
            <Button type="submit" disabled={saving}>
              {saving ? "Saving…" : "Save schedule"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
