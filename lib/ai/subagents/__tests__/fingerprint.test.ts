import { describe, expect, it } from "@jest/globals";

import {
  createAgentFingerprint,
  createSubagentUpdateMessageId,
} from "../fingerprint";

describe("subagent coordination fingerprints", () => {
  it("reuses the stored fingerprint of a task created before dependencies were supported", () => {
    // Captured from main before the ledger change. A different fingerprint
    // would reserve another child on a new tool call in the same parent run.
    const stored =
      "8f5cda21399b637f78ac7d7735cbfa8728248322c500291e188e2dea13489737";
    const task = {
      profile: "general" as const,
      name: "Editor",
      task: "Summarize the release notes",
      successCriteria: ["Short summary"],
      skills: [],
    };
    expect(createAgentFingerprint({ ...task, dependencyIds: [] })).toBe(stored);
    expect(
      createAgentFingerprint({ ...task, dependencyIds: ["sa_aaaaaaaa"] }),
    ).not.toBe(stored);
  });

  it("keeps profile and success criteria in generic task deduplication", () => {
    const generic = createAgentFingerprint({
      profile: "security_task",
      name: "Mapper",
      task: "Trace authorization",
      successCriteria: ["Find the enforcing function"],
      skills: [],
      dependencyIds: [],
    });

    expect(generic).not.toBe(
      createAgentFingerprint({
        profile: "security_validation",
        name: "Mapper",
        task: "Trace authorization",
        successCriteria: ["Find the enforcing function"],
        skills: [],
        dependencyIds: [],
      }),
    );
    expect(generic).not.toBe(
      createAgentFingerprint({
        profile: "security_task",
        name: "Mapper",
        task: "Trace authorization",
        successCriteria: ["Exercise the endpoint"],
        skills: [],
        dependencyIds: [],
      }),
    );
  });

  it("distinguishes dependency identities while reusing reordered dependencies", () => {
    const fingerprint = (dependencyIds: string[]) =>
      createAgentFingerprint({
        profile: "general",
        name: "Editor",
        task: "Summarize the release notes",
        successCriteria: ["Short summary"],
        skills: [],
        dependencyIds,
      });
    const first = "sa_aaaaaaaa";
    const second = "sa_bbbbbbbb";

    expect(fingerprint([first])).not.toBe(fingerprint([second]));
    expect(fingerprint([first, second])).toBe(fingerprint([second, first]));
  });

  it("deduplicates retries of one update without collapsing separate tool calls", () => {
    const first = createSubagentUpdateMessageId(
      "parent-run",
      "sa_validator",
      "tool-call-1",
    );

    expect(
      createSubagentUpdateMessageId(
        "parent-run",
        "sa_validator",
        "tool-call-1",
      ),
    ).toBe(first);
    expect(
      createSubagentUpdateMessageId(
        "parent-run",
        "sa_validator",
        "tool-call-2",
      ),
    ).not.toBe(first);
  });
});
