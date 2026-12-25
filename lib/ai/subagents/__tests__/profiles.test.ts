import { describe, expect, it } from "@jest/globals";

import { createRunTerminalCmdToolSchema } from "@/lib/ai/tools/schemas";
import {
  getSubagentProfileDefinition,
  resolveSubagentAllowedToolNames,
  resolveSubagentAllowedToolNamesForPermissionMode,
} from "../profiles";

describe("subagent profiles", () => {
  it.each(["general", "security_validation", "security_task"] as const)(
    "allows evidence correction without duplicate accepted results in %s",
    (name) => {
      const profile = getSubagentProfileDefinition(name);
      const instructions = [
        profile.buildSystemPrompt({ objective: "Test" }),
        profile.buildPrompt({ objective: "Test" }, []),
        profile.finalResultTool.description,
      ].join("\n");
      expect(instructions).toContain("retry once");
      expect(instructions).toContain("never resubmit after acceptance");
      expect(instructions).not.toContain("exactly once");
    },
  );
  it("gives every profile the same built-in subagent tools", () => {
    for (const name of ["general", "security_task", "security_validation"]) {
      const instructions = getSubagentProfileDefinition(name).buildSystemPrompt(
        { objective: "Test a browser flow" },
      );
      expect(instructions).toContain("<agent_browser>");
      // Image-specific capabilities arrive after the worker attaches its own workspace.
      expect(instructions).not.toContain("agent-browser 0.39.3");
      expect(instructions).toContain("<target_request_limits>");
      expect(instructions).toContain("Tabs within one session share cookies");
      expect(instructions).toContain(
        "Only when HACKERAI_BROWSER_STATE_DIR is set",
      );
    }
    const profile = getSubagentProfileDefinition("general");
    expect(profile.finalResultTool.name).toBe("submit_task_result");
    expect(profile.systemPrompt).toContain("durable work ledger");
    expect(profile.systemPrompt).toContain("Never delegate another worker");
    expect(profile.systemPrompt).toContain(
      "Every child receives the same built-in subagent tools",
    );

    for (const name of [
      "general",
      "security_validation",
      "security_task",
    ] as const) {
      expect(resolveSubagentAllowedToolNames(name, ["code_read"])).toEqual(
        profile.allowedToolNames,
      );
      expect(resolveSubagentAllowedToolNames(name, ["code_write"])).toEqual(
        profile.allowedToolNames,
      );
    }
    expect(profile.allowedToolNames).toEqual([
      "run_terminal_cmd",
      "browser_handoff",
      "interact_terminal_session",
      "file",
      "file_edit",
      "file_write",
      "web_search",
      "open_url",
      "search_skills",
      "load_skill",
      "report_to_parent",
      "update_work_ledger",
    ]);
  });
  // A child's get_terminal_files call reported success, but nothing passed the
  // file on to the parent or the chat.
  it("hands a child's files to the parent instead of claiming delivery", () => {
    const profile = getSubagentProfileDefinition("general");
    const instructions = [
      profile.buildSystemPrompt({ objective: "Write a report" }),
      profile.buildPrompt({ objective: "Write a report" }, []),
      createRunTerminalCmdToolSchema().description,
    ].join("\n");

    expect(profile.allowedToolNames).not.toContain("get_terminal_files");
    expect(instructions).not.toContain("get_terminal_files");
    expect(instructions).toContain(
      "You can't send files to the user. List deliverable paths in artifacts",
    );
  });
  it("defines a generic security task with fixed tools and assigned skills", () => {
    const profile = getSubagentProfileDefinition("security_task");

    expect(profile.finalResultTool.name).toBe("submit_task_result");
    expect(profile.allowedToolNames).toEqual(
      getSubagentProfileDefinition("general").allowedToolNames,
    );
    expect(profile.systemPrompt).toContain("Never delegate another agent");
    expect(profile.systemPrompt).toContain(
      "No specialist skill content is loaded automatically",
    );
    expect(profile.systemPrompt).toContain(
      "consult its local version and help output",
    );
    expect(profile.systemPrompt).toContain("coverage entry");
    const row = {
      name: "Authorization mapper",
      objective: "Trace the endpoint authorization path.",
      success_criteria: ["Identify the enforcing function."],
      skills: ["vulnerabilities/idor"],
    };
    const systemPrompt = profile.buildSystemPrompt(row);
    const prompt = profile.buildPrompt(row, []);
    expect(prompt).toContain("1. Identify the enforcing function.");
    expect(prompt).not.toContain("## Skill: vulnerabilities/idor");
    expect(systemPrompt).toContain("## Skill: vulnerabilities/idor");
    expect(systemPrompt).toContain("Object-level authorization failures");
    expect(prompt).toContain("optional coverage array");
    expect(profile.buildSystemPrompt({ ...row, skills: [] })).not.toContain(
      "<specialized_knowledge>",
    );
  });

  it("keeps vulnerability confirmation in the validation profile", () => {
    const profile = getSubagentProfileDefinition("security_validation");
    expect(profile.finalResultTool.name).toBe("submit_validation_result");
    expect(profile.allowedToolNames).toContain("load_skill");
    expect(profile.buildSystemPrompt({ objective: "Validate" })).not.toContain(
      "<specialized_knowledge>",
    );
  });

  it.each(["ask_approval", "auto_review", "full_access"] as const)(
    "preserves the shared child tools in %s mode",
    (permissionMode) => {
      expect(
        resolveSubagentAllowedToolNamesForPermissionMode(
          "general",
          ["code_write", "terminal", "browser_qa"],
          permissionMode,
        ),
      ).toEqual(getSubagentProfileDefinition("general").allowedToolNames);
    },
  );
});
