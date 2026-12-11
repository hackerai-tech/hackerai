/** @jest-environment node */
import { describe, expect, it } from "@jest/globals";

import { findingFollowupPrompt } from "@/lib/findings/followup";
import {
  RETEST_REMINDER_EVENTS,
  hoursSinceReminder,
  isRetestReminderPart,
  retestReminderEventProperties,
  retestReminderMessage,
  retestScheduleName,
  retestTiming,
} from "../retest-reminder";

// Friday 2026-12-04 14:30 in Paris (UTC+1), still Friday morning in New York.
const NOW = Date.UTC(2026, 11, 4, 13, 30);
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

describe("retest reminder timing", () => {
  it("schedules one reminder exactly seven days out", () => {
    expect(retestTiming("once", NOW, "Europe/Paris")).toEqual({
      type: "once",
      at: NOW + WEEK_MS,
    });
  });

  it("repeats weekly on the viewer's weekday and wall-clock time", () => {
    expect(retestTiming("weekly", NOW, "Europe/Paris")).toEqual({
      type: "weekly",
      time: "14:30",
      weekdays: [5],
      timezone: "Europe/Paris",
    });
    // The same instant is the previous calendar day in a zone behind UTC.
    expect(
      retestTiming("weekly", Date.UTC(2026, 11, 4, 2, 5), "America/New_York"),
    ).toEqual({
      type: "weekly",
      time: "21:05",
      weekdays: [4],
      timezone: "America/New_York",
    });
  });

  it("keeps a schedule name within the 80-character limit", () => {
    expect(retestScheduleName("  IDOR  ")).toBe("Retest: IDOR");
    expect(retestScheduleName("x".repeat(200))).toHaveLength(80);
  });

  it("drops an emoji the 80-character cut would split in half", () => {
    // "Retest: " plus 71 characters leaves one code unit for the emoji's two.
    expect(retestScheduleName(`${"x".repeat(71)}🔓 bypass`)).toBe(
      `Retest: ${"x".repeat(71)}`,
    );
  });
});

describe("retest reminder message", () => {
  const finding = { finding_id: "finding-1", title: "XSS", updated_at: 7 };

  it("carries the existing recorded retest request as a sendable part", () => {
    const { text, parts } = retestReminderMessage(finding);
    expect(parts[0]).toEqual({ type: "text", text });
    expect(text).toContain("Nothing has been sent to the target.");
    expect(parts[1].data).toEqual({
      findingId: "finding-1",
      request: findingFollowupPrompt(finding, "retest", { recordRetest: true }),
    });
    expect(isRetestReminderPart(parts[1])).toBe(true);
  });

  // Shares and forks copy the note's text; only the owner-only part, which
  // they drop, may name the finding.
  it("keeps the finding ID out of the visible note", () => {
    const { text } = retestReminderMessage({
      finding_id: "private-finding-id",
      title: "IDOR on [invoices]",
      updated_at: 7,
    });
    expect(text).not.toContain("private-finding-id");
    expect(text).not.toContain("/findings?");
    expect(text).toContain(
      "It is time to retest IDOR on \\[invoices\\]. Nothing has been sent",
    );
  });

  it("rejects malformed parts instead of rendering a Send button for them", () => {
    const type = "data-finding-retest-reminder";
    expect(isRetestReminderPart({ type, data: { findingId: "f" } })).toBe(
      false,
    );
    expect(isRetestReminderPart({ type })).toBe(false);
    expect(isRetestReminderPart(null)).toBe(false);
  });
});

describe("retest reminder telemetry", () => {
  it("projects only fixed fields, so user content cannot ride along", () => {
    const properties = retestReminderEventProperties("test", {
      cadence: "weekly",
      scheduled: false,
      trigger: "scheduled",
      reminder_posted_at: 123,
      // Not part of the contract: must be dropped, not forwarded.
      title: "IDOR on invoices",
      target: "https://app.example.test",
      request: "Retest this saved finding",
      finding_id: "finding-1",
    } as never);
    expect(properties).toEqual({
      retest_reminder_event_version: 1,
      "$feature/finding_retest_reminders_v1": "test",
      cadence: "weekly",
      scheduled: false,
      trigger: "scheduled",
      reminder_posted_at: 123,
    });
  });

  it("reports the evaluated arm and never assumes the test variant", () => {
    expect(retestReminderEventProperties("control")).toEqual({
      retest_reminder_event_version: 1,
      "$feature/finding_retest_reminders_v1": "control",
    });
    // A retest attributed after the user left the experiment has no arm.
    expect(
      retestReminderEventProperties(null, { reminder_posted_at: 9 }),
    ).toEqual({ retest_reminder_event_version: 1, reminder_posted_at: 9 });
  });

  it("names the exposure, the experiment events and the send activation", () => {
    expect(RETEST_REMINDER_EVENTS).toEqual({
      exposed: "finding_retest_reminder_exposed",
      shown: "finding_retest_reminder_shown",
      scheduleCreated: "finding_retest_schedule_created",
      posted: "finding_retest_reminder_posted",
      sent: "finding_retest_reminder_sent",
    });
  });

  it("measures whole hours from a reminder to its retest", () => {
    const hour = 3_600_000;
    expect(hoursSinceReminder(1_000, 1_000 + 47 * hour + 59 * 60_000)).toBe(47);
    expect(hoursSinceReminder(1_000, 1_000 + 48 * hour)).toBe(48);
    expect(hoursSinceReminder(1_000, 999)).toBe(0);
  });
});
