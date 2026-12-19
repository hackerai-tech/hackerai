import { describe, expect, it } from "@jest/globals";

import { POST_SUMMARIZATION_INCOMPLETE_FINISH_REASON } from "@/lib/chat/stop-conditions";
import { getResumeSection } from "../resume";

describe("getResumeSection", () => {
  it("tells context-limit resumes not to restart completed work", () => {
    const resumeSection = getResumeSection("context-limit");

    expect(resumeSection).toContain("Do not restart the original task");
    expect(resumeSection).toContain("repeat completed tool work");
    expect(resumeSection).toContain("current sandbox state");
  });

  it("instructs budget-exhausted continuations to resume without repeating work", () => {
    const section = getResumeSection("budget-exhausted");

    expect(section).toContain("user cost-control pause");
    expect(section).toContain("resume the task exactly where you left off");
    expect(section).toContain("without repeating completed work");
  });

  it("never tells an automatic lost-connection continuation the user resumed", () => {
    const manual = getResumeSection("local-connection-lost");
    const automatic = getResumeSection("local-connection-lost", "automatic");

    expect(manual).toContain("The user has now explicitly resumed");
    expect(automatic).not.toContain("explicitly resumed");
    expect(automatic).toContain("continued automatically");
    expect(automatic).toContain("The user has not reviewed the stop");
    // Both keep the rule that guards against replaying uncertain commands.
    for (const section of [manual, automatic])
      expect(section).toContain(
        "Never replay an uncertain mutation automatically",
      );
  });

  it.each(["preemptive-timeout", "timeout"])(
    "tells a %s resume to check a cut-off tool call before repeating it",
    (reason) => {
      const section = getResumeSection(reason);

      // The time limit aborts tools that are still running, so only completed
      // results are known; a cut-off mutation may already have taken effect.
      expect(section).not.toContain("your work is preserved");
      expect(section).toContain("Completed tool results are saved.");
      expect(section).toContain(
        "A tool call cut off by the limit may have taken effect; check the current state before repeating it.",
      );
    },
  );

  it("instructs compaction-incomplete continuations to act instead of acknowledging", () => {
    const section = getResumeSection(
      POST_SUMMARIZATION_INCOMPLETE_FINISH_REASON,
    );

    expect(section).toContain(
      "stopped immediately after conversation compaction",
    );
    expect(section).toContain("without acknowledging the compaction");
    expect(section).toContain("Use tools when action is still needed");
  });
});

it.each([
  "step-limit",
  "tool-calls",
  "timeout",
  "trigger_crashed_client_saved",
])("provides recovery context for %s", (reason) => {
  expect(getResumeSection(reason)).toContain("<resume_context>");
});

test("local resume preserves uncertainty about interrupted command outcomes", () => {
  const section = getResumeSection("local-connection-lost");
  expect(section).toContain("may have completed or may still be running");
  expect(section).toContain("Never replay an uncertain mutation automatically");
});
