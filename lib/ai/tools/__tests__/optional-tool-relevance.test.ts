import { describe, expect, it } from "@jest/globals";
import {
  shouldExposeFindingWorkflowTools,
  shouldExposeScheduleTools,
} from "../optional-tool-relevance";

describe("optional tool relevance", () => {
  it("omits finding retest/hunt tools on fresh chats without findings or workflow intent", () => {
    expect(
      shouldExposeFindingWorkflowTools([
        {
          role: "user",
          parts: [
            { type: "text", text: "Scan https://app.example.test for IDOR" },
          ],
        },
      ]),
    ).toBe(false);
  });

  it("exposes finding retest/hunt tools once a chat has finding tool activity", () => {
    expect(
      shouldExposeFindingWorkflowTools([
        {
          role: "user",
          parts: [{ type: "text", text: "Test the API" }],
        },
        {
          role: "assistant",
          parts: [{ type: "tool-create_vulnerability_report" }],
        },
        {
          role: "user",
          parts: [{ type: "text", text: "Check the next endpoint" }],
        },
      ]),
    ).toBe(true);
  });

  it.each([
    "Retest this saved finding against the currently authorized target",
    "Before any investigative traffic, call start_finding_hunt with this finding_id",
    "Please verify the fix on /api/invoices",
    "Can we hunt for similar issues on sibling surfaces?",
    "Hunt for variants of this IDOR",
  ])("exposes finding workflow tools for prompt: %s", (text) => {
    expect(
      shouldExposeFindingWorkflowTools([
        { role: "user", parts: [{ type: "text", text }] },
      ]),
    ).toBe(true);
  });

  it("omits schedule tools on ordinary pentest prompts", () => {
    expect(
      shouldExposeScheduleTools([
        {
          role: "user",
          parts: [{ type: "text", text: "Run ffuf against staging.example" }],
        },
      ]),
    ).toBe(false);
  });

  it.each([
    "Schedule a daily scan of staging.example.test",
    "Set up a recurring weekly findings report",
    "Remind me to retest this next Monday",
    "Run this check every 12 hours",
    "Set up scheduling for this scan",
  ])("exposes schedule tools for prompt: %s", (text) => {
    expect(
      shouldExposeScheduleTools([
        { role: "user", parts: [{ type: "text", text }] },
      ]),
    ).toBe(true);
  });

  it("exposes schedule tools when a chat already invoked manage_schedules", () => {
    expect(
      shouldExposeScheduleTools([
        {
          role: "assistant",
          parts: [{ type: "tool-manage_schedules" }],
        },
        {
          role: "user",
          parts: [{ type: "text", text: "Pause it" }],
        },
      ]),
    ).toBe(true);
  });
});
