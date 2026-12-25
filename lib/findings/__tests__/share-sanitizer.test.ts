import {
  sanitizeFindingLinksForShare,
  sanitizeFindingPartsForShare,
} from "../share-sanitizer";

const privateInput = {
  title: "Cross-tenant invoice access",
  target: "app.example.test",
  evidence: "secret response body",
  technical_analysis: "private source analysis",
  poc_script_code: "curl secret",
  cve: "CVE-2026-12345",
  cwe: "CWE-639",
  code_locations: [{ file: "secret.ts", start_line: 1, end_line: 2 }],
};

describe("public finding sanitizer", () => {
  it("removes retest, hunt and bug bounty report parts from shared chats and forks in every tool state", () => {
    const parts = [
      "get_finding_retests",
      "start_finding_retest",
      "complete_finding_retest",
      "get_http_retest_recipe",
      "save_http_retest_recipe",
      "get_finding_hunts",
      "start_finding_hunt",
      "record_finding_hunt_candidate",
      "complete_finding_hunt",
      "compose_bounty_report",
      "check_finding_independently",
    ].flatMap((toolName) =>
      [
        "input-streaming",
        "input-available",
        "output-available",
        "output-error",
      ].flatMap((state) => [
        {
          type: `tool-${toolName}`,
          state,
          input: privateInput,
          output: privateInput,
        },
        {
          type: "dynamic-tool",
          toolName,
          state,
          input: privateInput,
          output: privateInput,
        },
      ]),
    );
    expect(sanitizeFindingPartsForShare(parts)).toEqual([]);
  });
  it("strips a saved hunt completion receipt, static or dynamic", () => {
    const savedHunt = {
      success: true,
      hunt_id: "private-hunt-id",
      duplicate: false,
      counts: { reproduced: 1, ruled_out: 0, inconclusive: 0, not_examined: 0 },
      saved_hunt: {
        hunt_id: "private-hunt-id",
        finding_id: "private-finding-id",
        target: "http://private.example.test:40117",
        summary: "private saved summary",
        limitations: ["private limitation"],
      },
    };
    expect(
      sanitizeFindingPartsForShare([
        {
          type: "tool-complete_finding_hunt",
          toolCallId: "t1",
          state: "output-available",
          input: { finding_id: "private-finding-id" },
          output: savedHunt,
        },
        {
          type: "dynamic-tool",
          toolName: "complete_finding_hunt",
          state: "output-available",
          output: savedHunt,
        },
      ]),
    ).toEqual([]);
  });

  it("replaces a successful tool part with compact safe metadata", () => {
    const [part] = sanitizeFindingPartsForShare([
      {
        type: "tool-create_vulnerability_report",
        toolCallId: "private-tool-id",
        state: "output-available",
        input: privateInput,
        output: {
          success: true,
          finding_id: "private-finding-id",
          title: privateInput.title,
          target: privateInput.target,
          endpoint: "/api/invoices/123",
          severity: "high",
          cvss_score: 8.1,
        },
      },
    ]);

    expect(part).toEqual({
      type: "data-shared-finding",
      data: {
        title: privateInput.title,
        target: privateInput.target,
        severity: "high",
        cvss_score: 8.1,
      },
    });
    expect(JSON.stringify(part)).not.toMatch(
      /private-tool-id|private-finding-id|secret|evidence|technical_analysis|poc|code_locations|CVE|CWE|endpoint/,
    );
  });

  it("drops failed, streaming, and dynamic finding tool parts", () => {
    expect(
      sanitizeFindingPartsForShare([
        {
          type: "tool-create_vulnerability_report",
          state: "output-available",
          input: privateInput,
          output: { success: false, error: "validation" },
        },
        {
          type: "tool-create_vulnerability_report",
          state: "input-available",
          input: privateInput,
        },
        {
          type: "dynamic-tool",
          toolName: "create_vulnerability_report",
          input: privateInput,
        },
      ]),
    ).toEqual([]);
  });

  it("never falls back to private input when compact output metadata is missing", () => {
    expect(
      sanitizeFindingPartsForShare([
        {
          type: "tool-create_vulnerability_report",
          state: "output-available",
          input: privateInput,
          output: {
            success: true,
            severity: "high",
            cvss_score: 8.1,
          },
        },
      ]),
    ).toEqual([]);
  });

  it("preserves unrelated message parts", () => {
    const text = { type: "text", text: "Public explanation" };
    expect(sanitizeFindingPartsForShare([text])).toEqual([text]);
  });

  it("scrubs payload-bearing validation errors from unrelated tools", () => {
    const [part] = sanitizeFindingPartsForShare([
      {
        type: "tool-http_request",
        toolCallId: "request-1",
        state: "output-error",
        input: { url: "https://example.test" },
        errorText:
          'Invalid input for tool http_request: Type validation failed: Value: {"auth":{"password":"private"}}',
      },
    ]);

    expect(part).toMatchObject({
      type: "tool-http_request",
      state: "output-error",
      errorText: "Some tool parameters did not match the required format.",
    });
    expect(part.errorText).not.toMatch(/password|private|Value:/);
  });
});

it("drops private report reads/lists and sanitizes update inputs from shares and forks", () => {
  const parts = [
    {
      type: "tool-get_report",
      toolCallId: "private-id",
      state: "output-available",
      output: { success: true, report: privateInput },
    },
    {
      type: "tool-list_reports",
      state: "output-available",
      output: {
        success: true,
        reports: [{ finding_id: "private-id", ...privateInput }],
      },
    },
    {
      type: "tool-update_vulnerability_report",
      input: {
        finding_id: "private-id",
        reason: "secret correction",
        changes: privateInput,
      },
      output: {
        success: true,
        finding_id: "private-id",
        title: "Corrected report",
        target: "app.example.test",
        severity: "high",
        cvss_score: 7.1,
      },
    },
    ...["list_reports", "get_report", "update_vulnerability_report"].map(
      (toolName) => ({
        type: "dynamic-tool",
        toolName,
        input: privateInput,
        output: privateInput,
      }),
    ),
  ];
  expect(sanitizeFindingPartsForShare(parts)).toEqual([
    {
      type: "data-shared-finding",
      data: {
        title: "Corrected report",
        target: "app.example.test",
        severity: "high",
        cvss_score: 7.1,
      },
    },
  ]);
  expect(JSON.stringify(sanitizeFindingPartsForShare(parts))).not.toMatch(
    /secret|private-id|evidence|changes|reason/,
  );
});

// Reminders posted before their note stopped linking the finding, and
// scheduled reports, put the private finding ID in message text.
describe("finding links in shared text", () => {
  it("keeps a legacy reminder note's title and drops its finding ID", () => {
    const note = {
      type: "text",
      text: "**Scheduled retest.** It is time to retest [IDOR on \\[invoices\\]](/findings?finding=private-finding-id). Nothing has been sent to the target.\n\n[Manage schedules](/schedules)",
    };
    expect(sanitizeFindingPartsForShare([note])).toEqual([
      {
        type: "text",
        text: "**Scheduled retest.** It is time to retest IDOR on \\[invoices\\]. Nothing has been sent to the target.\n\n[Manage schedules](/schedules)",
      },
    ]);
  });

  it.each([
    [
      "a scheduled report line",
      "- [XSS](/findings?finding=private%20id) · [source](/c/task#message=m)",
      "- XSS · [source](/c/task#message=m)",
    ],
    [
      "an absolute URL with another parameter first",
      "Open https://app.example/findings?tab=open&finding=private-id now",
      "Open https://app.example/findings now",
    ],
    [
      "an autolink",
      "See <https://app.example/findings?finding=private-id>.",
      "See <https://app.example/findings>.",
    ],
  ])("removes the ID from %s", (_label, text, shared) => {
    expect(sanitizeFindingLinksForShare(text)).toBe(shared);
    expect(sanitizeFindingPartsForShare([{ type: "reasoning", text }])).toEqual(
      [{ type: "reasoning", text: shared }],
    );
  });

  it("leaves Findings links that name no finding", () => {
    const text = "[Findings](/findings) and /findings?tab=open";
    expect(sanitizeFindingLinksForShare(text)).toBe(text);
  });
});

it("drops a prepared retest request and keeps the rest of the message", () => {
  const note = { type: "text", text: "Scheduled retest." };
  expect(
    sanitizeFindingPartsForShare([
      note,
      {
        type: "data-finding-retest-reminder",
        data: { findingId: "private-finding-id", request: "Retest it" },
      },
    ]),
  ).toEqual([note]);
});
