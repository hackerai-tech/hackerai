import {
  listReportsToolInputSchema,
  getReportToolInputSchema,
  updateVulnerabilityReportToolInputSchema,
  createAgentToolSchemaSet,
  createFileEditToolSchema,
  createFileToolSchema,
  createFileWriteToolSchema,
  createGetTerminalFilesToolSchema,
  createInteractTerminalSessionToolSchema,
  createOpenUrlToolSchema,
  createRunTerminalCmdToolSchema,
  createVulnerabilityReportTool,
  createVulnerabilityReportToolInputSchema,
  createWebSearchToolSchema,
  runTerminalCmdTool,
  todoWriteTool,
} from "../schemas";
import {
  updateVulnerabilityReportInputSchema,
  createVulnerabilityReportInputSchema,
} from "@/lib/findings/validation";
import { AGENT_BROWSER_GUIDANCE } from "@/lib/ai/browser-guidance";
import { IncompleteFileWriteError } from "../utils/incomplete-file-write";
import { zodSchema } from "ai";

const getDescription = (value: unknown): string =>
  (value as { description: string }).description;

const getInputShape = (value: unknown): Record<string, unknown> =>
  (value as { inputSchema: { shape: Record<string, unknown> } }).inputSchema
    .shape;

const validFindingReport = () => ({
  title: "Cross-tenant invoice access",
  description: "An authenticated user can read another user's invoice.",
  impact: "A user can disclose another customer's billing address.",
  target: "https://app.example.test",
  endpoint: "/api/invoices/:id",
  method: "GET",
  cve: "CVE-2026-12345",
  cwe: "CWE-639",
  technical_analysis: "The handler loads by invoice id without an owner check.",
  poc_description: "Sign in as user A and request user B's invoice id.",
  poc_script_code: "\n  curl /api/invoices/user-b\n",
  remediation_steps: "Scope the query to the authenticated account.",
  evidence: "The response returned HTTP 200 and user B's billing address.",
  assumptions: "Both accounts are ordinary customer accounts.",
  confidence: "high",
  counterevidence: "The other account was denied.",
  severity_change_conditions: "An owner check would rule out this path.",
  fix_effort: "low",
  cvss_breakdown: {
    attack_vector: "N",
    attack_complexity: "L",
    privileges_required: "L",
    user_interaction: "N",
    scope: "U",
    confidentiality: "H",
    integrity: "N",
    availability: "N",
  },
  code_locations: [
    {
      file: "app/api/invoices/[id]/route.ts",
      start_line: 20,
      end_line: 21,
      fix_before: "\n  where: { id },\n  include: { items: true },\n",
      fix_after: "\n  where: { id, userId },\n  include: { items: true },\n",
    },
  ],
});

const findingValidationResult = (result: {
  success: boolean;
  data?: unknown;
  error?: {
    issues: Array<{ code: string; message: string; path: PropertyKey[] }>;
  };
}) =>
  result.success
    ? { success: true, data: result.data }
    : {
        success: false,
        issues: result.error?.issues.map(({ code, message, path }) => ({
          code,
          message,
          path,
        })),
      };

describe("agent tool schema descriptions", () => {
  test("exposes structured findings only in persistent Agent modes", () => {
    expect(createAgentToolSchemaSet({ mode: "agent" })).toHaveProperty(
      "create_vulnerability_report",
    );
    expect(createAgentToolSchemaSet({ mode: "ask" })).not.toHaveProperty(
      "create_vulnerability_report",
    );
  });

  test("keeps the standalone model schema in parity with server validation", () => {
    const parsed = createVulnerabilityReportToolInputSchema.safeParse({});
    expect(parsed.success).toBe(false);
    if (!parsed.success) {
      expect(parsed.error.issues.map((issue) => issue.path[0])).toEqual(
        expect.arrayContaining([
          "title",
          "description",
          "impact",
          "target",
          "technical_analysis",
          "poc_description",
          "poc_script_code",
          "remediation_steps",
          "evidence",
          "assumptions",
          "fix_effort",
          "cvss_breakdown",
        ]),
      );
    }

    const validReport = validFindingReport();
    const parityCases = [
      validReport,
      {
        ...validReport,
        confidence: "medium",
        confidence_rationale: "Only one synthetic account pair was tested.",
        counterevidence: "Control was denied.",
        severity_change_conditions:
          "Tenant enforcement would disprove the result.",
      },
      { ...validReport, confidence: "certain" },
      { ...validReport, counterevidence: " " },
      { ...validReport, severity_change_conditions: "x".repeat(4001) },
      {},
      { ...validReport, endpoint: null, method: "   " },
      { ...validReport, cve: "" },
      { ...validReport, cwe: null },
      { ...validReport, code_locations: null },
      {
        ...validReport,
        code_locations: [
          {
            file: "src/a.ts",
            start_line: 1,
            end_line: 1,
            snippet: "   ",
            label: null,
            fix_before: "",
            fix_after: null,
          },
        ],
      },
      { ...validReport, cve: "CVE-26-1234" },
      {
        ...validReport,
        code_locations: [{ file: "../secret.ts", start_line: 1, end_line: 1 }],
      },
      {
        ...validReport,
        code_locations: [
          {
            file: "src/a.ts",
            start_line: 4,
            end_line: 5,
            fix_before: "unsafe()",
            fix_after: "safe()",
          },
        ],
      },
      { ...validReport, evidence: "x".repeat(132_000) },
    ];

    for (const input of parityCases) {
      expect(
        findingValidationResult(
          createVulnerabilityReportToolInputSchema.safeParse(input),
        ),
      ).toEqual(
        findingValidationResult(
          createVulnerabilityReportInputSchema.safeParse(input),
        ),
      );
    }
  });

  test.each(["endpoint", "method", "cve", "cwe"] as const)(
    "normalizes a blank or null optional %s instead of rejecting the report",
    (field) => {
      for (const value of ["   ", null]) {
        const input = { ...validFindingReport(), [field]: value };

        expect(
          createVulnerabilityReportToolInputSchema.parse(input)[field],
        ).toBeUndefined();
        expect(
          createVulnerabilityReportInputSchema.parse(input)[field],
        ).toBeUndefined();
      }
    },
  );

  test("normalizes null and blank optional code-location metadata", () => {
    const input = {
      ...validFindingReport(),
      code_locations: [
        {
          file: "src/a.ts",
          start_line: 1,
          end_line: 1,
          snippet: "   ",
          label: null,
          fix_before: "",
          fix_after: null,
        },
      ],
    };

    for (const schema of [
      createVulnerabilityReportToolInputSchema,
      createVulnerabilityReportInputSchema,
    ]) {
      const location = schema.parse(input).code_locations?.[0];
      expect(location?.snippet).toBeUndefined();
      expect(location?.label).toBeUndefined();
      expect(location?.fix_before).toBeUndefined();
      expect(location?.fix_after).toBeUndefined();
    }
  });

  test("normalizes a null optional code-location list", () => {
    const input = { ...validFindingReport(), code_locations: null };

    expect(
      createVulnerabilityReportToolInputSchema.parse(input).code_locations,
    ).toBeUndefined();
    expect(
      createVulnerabilityReportInputSchema.parse(input).code_locations,
    ).toBeUndefined();
  });

  test("keeps all optional fields optional in the model-visible JSON schema", () => {
    const optionalFields = [
      "endpoint",
      "method",
      "cve",
      "cwe",
      "code_locations",
    ];
    const jsonSchema = zodSchema(createVulnerabilityReportToolInputSchema)
      .jsonSchema as {
      required?: string[];
      properties?: Record<string, unknown>;
    };

    expect(jsonSchema.required).not.toEqual(
      expect.arrayContaining(optionalFields),
    );
    expect(jsonSchema.properties).toEqual(
      expect.objectContaining({
        endpoint: expect.any(Object),
        method: expect.any(Object),
        cve: expect.any(Object),
        cwe: expect.any(Object),
        code_locations: expect.any(Object),
      }),
    );
    for (const field of optionalFields) {
      expect(JSON.stringify(jsonSchema.properties?.[field])).toContain(
        '"null"',
      );
    }
  });

  test.each([
    ["technical_analysis", 12_000, "Technical analysis"],
    ["evidence", 16_000, "Evidence"],
  ] as const)(
    "keeps %s within its existing limit without sending the unsupported maximum",
    async (field, maximum, label) => {
      const createSchema = await zodSchema(
        createVulnerabilityReportToolInputSchema,
      ).jsonSchema;
      const updateSchema = await zodSchema(
        updateVulnerabilityReportToolInputSchema,
      ).jsonSchema;
      const changesSchema = updateSchema.properties?.changes;
      const updateField =
        typeof changesSchema === "object"
          ? changesSchema.properties?.[field]
          : undefined;

      expect(createSchema.required).toContain(field);
      for (const schema of [createSchema.properties?.[field], updateField]) {
        expect(schema).not.toHaveProperty("maxLength");
        expect(schema).toMatchObject({
          type: "string",
          minLength: 1,
          description: expect.stringContaining(maximum.toLocaleString("en-US")),
        });
      }

      for (const length of [maximum, maximum + 1]) {
        const value = "x".repeat(length);
        const create = {
          ...validFindingReport(),
          [field]: `  ${value}  `,
        };
        const update = {
          finding_id: "finding-1",
          expected_updated_at: 10,
          reason: "Corrected report text",
          changes: { [field]: `  ${value}  ` },
        };
        for (const [actual, expected] of [
          [
            createVulnerabilityReportToolInputSchema.safeParse(create),
            createVulnerabilityReportInputSchema.safeParse(create),
          ],
          [
            updateVulnerabilityReportToolInputSchema.safeParse(update),
            updateVulnerabilityReportInputSchema.safeParse(update),
          ],
        ]) {
          expect(findingValidationResult(actual)).toEqual(
            findingValidationResult(expected),
          );
          if (length === maximum) {
            expect(actual.success).toBe(true);
          } else {
            expect(actual.error?.issues).toContainEqual(
              expect.objectContaining({
                code: "too_big",
                message: `${label} must be ${maximum.toLocaleString()} characters or fewer`,
              }),
            );
          }
        }
      }
    },
  );

  test("allows one bounded retry only for an explicitly retryable save failure", () => {
    const description = getDescription(createVulnerabilityReportTool);

    expect(description).toContain(
      "Persist at most one successful report for each distinct confirmed root cause",
    );
    expect(description).toContain(
      "explicitly returns retryable: true, retry the same report once",
    );
    expect(description).toContain("Never retry a duplicate response");
    expect(description).toContain(
      "fix_before must be a verbatim copy of exactly that range",
    );
    expect(description).toContain(
      "Split non-contiguous changes into separate labeled code locations",
    );
    expect(description).toContain(
      "Choose Base metrics from the exploitability and impact demonstrated by the evidence and working PoC, not a theoretical worst case",
    );
    expect(description).toContain(
      "Score the privileges the attacker must already have before exploiting this vulnerability",
    );
    expect(description).toContain(
      "Set User Interaction to Required whenever a separate user must act",
    );
  });

  test("terminal command approval wording is mode-specific", () => {
    const fullAccessDescription = getDescription(runTerminalCmdTool);
    expect(fullAccessDescription).not.toContain("ask the user to approve it");
    expect(fullAccessDescription).toContain(
      "Use command chaining and pipes for efficiency",
    );
    expect(fullAccessDescription).toContain(
      "Process running with session ID X",
    );
    expect(fullAccessDescription).toContain(
      "a detached PID is not a reusable terminal session",
    );
    expect(fullAccessDescription).toContain("append ` | cat` to the command");
    expect(fullAccessDescription).toContain(
      "Use separate calls for critical install, database configuration, and service startup steps",
    );
    expect(fullAccessDescription).toContain(
      "check `result.status` and `result.exitCode`, then verify the actual postcondition",
    );
    expect(fullAccessDescription).toContain("can mask an earlier failure");
    expect(fullAccessDescription).not.toContain("npm install && npm start");

    const approvalGatedTool = createRunTerminalCmdToolSchema({
      approvalGated: true,
    });
    const approvalGatedDescription = getDescription(approvalGatedTool);

    expect(approvalGatedDescription).toContain(
      "The platform will pause execution after you call this tool and ask the user to approve it",
    );
    expect(approvalGatedDescription).toContain(
      "Prefer one static command per tool call",
    );
    expect(approvalGatedDescription).toContain(
      "HackerAI displays it in the approval prompt",
    );
    expect(approvalGatedDescription).toContain(
      "Prefer a stable safe prefix over copying the complete command",
    );
    expect(approvalGatedDescription).toContain(
      "Never provide prefix_rule for destructive commands",
    );
    expect(approvalGatedDescription).not.toContain(
      "Use command chaining and pipes for efficiency",
    );
    expect(approvalGatedDescription).not.toContain(
      "append ` | cat` to the command",
    );
    expect(approvalGatedDescription).not.toContain(
      "can mask an earlier failure",
    );
    for (const description of [
      fullAccessDescription,
      approvalGatedDescription,
    ]) {
      expect(description).toContain(
        "start it with `is_background` false and a short initial `timeout`",
      );
      expect(description).toContain("check readiness in a separate call");
      expect(description).toContain(
        "Do not use `nohup` or a shell `&` when you need a reusable session",
      );
      expect(description).toContain(
        "a detached PID is not a reusable terminal session",
      );
    }
    expect(getInputShape(approvalGatedTool)).toHaveProperty("justification");
    expect(getInputShape(approvalGatedTool)).toHaveProperty("prefix_rule");
    expect(getInputShape(approvalGatedTool).justification).toHaveProperty(
      "description",
      "A concise, user-facing reason shown in HackerAI's approval prompt. Explain the intended outcome rather than repeating the command.",
    );
    expect(getInputShape(approvalGatedTool).prefix_rule).toHaveProperty(
      "description",
      expect.stringContaining("separate argv elements"),
    );
    expect(getInputShape(runTerminalCmdTool)).not.toHaveProperty(
      "justification",
    );
    expect(getInputShape(runTerminalCmdTool)).not.toHaveProperty("prefix_rule");
  });

  test("cloud guidance starts services in the background instead of run-scoped sessions", () => {
    const cloudTool = createRunTerminalCmdToolSchema({
      cloudBackgroundServices: true,
    });
    const cloud = getDescription(cloudTool);
    // Interactive and timed-out sessions are closed at run end, so a cloud
    // dev server started that way would die between turns.
    expect(cloud).toContain(
      "Start long-lived services (dev servers, databases, labs, listeners) with `is_background` true",
    );
    expect(cloud).toContain("read output from the log file");
    expect(cloud).toContain("stop a service with `kill -- -<pid>`");
    expect(cloud).toContain("At most 5 background processes can run at once");
    expect(cloud).not.toContain(
      "start it with `is_background` false and a short initial `timeout`",
    );
    expect(getInputShape(cloudTool).is_background).toHaveProperty(
      "description",
      expect.stringContaining("written to the returned logPath"),
    );
    // Desktop ignores is_background today, so local wording is unchanged.
    expect(getDescription(runTerminalCmdTool)).not.toContain("logPath");
  });

  test("file approval wording is only included for approval-gated schemas", () => {
    const fullAccessTool = createFileToolSchema({ supportsView: true });
    const approvalGatedTool = createFileToolSchema({
      supportsView: true,
      approvalGated: true,
    });

    expect(getDescription(fullAccessTool)).not.toContain("approval-gated");
    expect(getDescription(approvalGatedTool)).toContain(
      "File mutations are approval-gated.",
    );
    expect(getDescription(fullAccessTool)).toContain(
      "automatically routes subsequent Agent steps to a vision-capable model",
    );
  });

  test("keeps inline line-number parsing guidance with the file tool", () => {
    const fileTool = createFileToolSchema({ supportsView: true });

    expect(getDescription(fileTool)).toContain("LINE_NUMBER|LINE_CONTENT");
    expect(getDescription(fileTool)).toContain(
      "Treat LINE_NUMBER| as metadata, not as part of the file content.",
    );
  });

  test("lets the file tool verify a write whose outcome was not confirmed", () => {
    // A partial Desktop write asks for a read-back; an unconditional
    // "don't reread" rule in the same request would forbid that check.
    expect(new IncompleteFileWriteError(2, 3, "write").message).toContain(
      "then read it back to verify",
    );
    const description = getDescription(
      createFileToolSchema({ supportsView: true }),
    );

    expect(description).toContain(
      "Do not reread a file right after a confirmed successful write",
    );
    expect(description).toContain(
      "After a failed, partial, or unknown-outcome write, read it to verify.",
    );
    expect(description).not.toContain(
      "DO NOT read files that were just written",
    );
  });

  test("allows the stdin heredoc that browser guidance asks for", () => {
    // Both texts reach every Agent request, so a blanket newline ban
    // contradicts the browser guidance.
    expect(AGENT_BROWSER_GUIDANCE).toContain(
      "`agent-browser eval --stdin` with a complete quoted heredoc",
    );
    for (const description of [
      getDescription(runTerminalCmdTool),
      getDescription(createRunTerminalCmdToolSchema({ approvalGated: true })),
    ]) {
      expect(description).toContain(
        "except a quoted heredoc when a tool reads stdin",
      );
      expect(description).toContain(
        "Never send a multi-line command to Windows cmd.exe.",
      );
      expect(description).not.toContain("Dont include any newlines");
    }
  });

  test("keeps task-management completion guidance with the todo tool", () => {
    expect(getDescription(todoWriteTool)).toContain(
      "### When to Use This Tool",
    );
    expect(getDescription(todoWriteTool)).toContain("### When NOT to Use");
    expect(getDescription(todoWriteTool)).toContain(
      "Keep unfinished work pending or in_progress across turns, pauses, limits, and summarization.",
    );
  });

  test("always exposes image view in the Agent schema catalog", () => {
    const agentTools = createAgentToolSchemaSet();
    const fileInputShape = getInputShape(agentTools.file);
    const actionSchema = fileInputShape.action as {
      safeParse: (input: unknown) => { success: boolean };
    };

    expect(actionSchema.safeParse("view").success).toBe(true);
    for (const name of ["file", "file_edit", "file_write"]) {
      expect(createAgentToolSchemaSet({ mode: "ask" })).not.toHaveProperty(
        name,
      );
    }
  });

  test("passes the active model into every brief-bearing tool schema", () => {
    const createBriefBearingTools = (modelName: string) => ({
      run_terminal_cmd: createRunTerminalCmdToolSchema({ modelName }),
      interact_terminal_session: createInteractTerminalSessionToolSchema({
        modelName,
      }),
      get_terminal_files: createGetTerminalFilesToolSchema({ modelName }),
      file: createFileToolSchema({ supportsView: true, modelName }),
      file_edit: createFileEditToolSchema({ modelName }),
      file_write: createFileWriteToolSchema({ modelName }),
      web_search: createWebSearchToolSchema({ modelName }),
      open_url: createOpenUrlToolSchema({ modelName }),
    });
    const deepSeekTools = createBriefBearingTools("model-deepseek-v4-pro-0813");
    const otherTools = createBriefBearingTools("model-grok-4.6");

    for (const toolName of [
      "run_terminal_cmd",
      "interact_terminal_session",
      "get_terminal_files",
      "file",
      "file_edit",
      "file_write",
      "web_search",
      "open_url",
    ] as const) {
      const deepSeekBrief = getInputShape(deepSeekTools[toolName]).brief as {
        description: string;
      };
      const otherBrief = getInputShape(otherTools[toolName]).brief as {
        description: string;
      };

      expect(deepSeekBrief.description).toContain("English only");
      expect(otherBrief.description).not.toContain("English only");
    }
  });
});

describe("report read/update contracts", () => {
  it("exposes all report tools in Agent and excludes them from Ask", () => {
    for (const name of [
      "list_reports",
      "get_report",
      "update_vulnerability_report",
    ]) {
      expect(createAgentToolSchemaSet({ mode: "agent" })).toHaveProperty(name);
      expect(createAgentToolSchemaSet({ mode: "ask" })).not.toHaveProperty(
        name,
      );
    }
  });
  it("bounds list results and does not accept model-selected user/chat scope", () => {
    expect(listReportsToolInputSchema.parse({})).toEqual({ limit: 10 });
    expect(listReportsToolInputSchema.safeParse({ limit: 26 }).success).toBe(
      false,
    );
    expect(
      listReportsToolInputSchema.safeParse({ user_id: "other-user" }).success,
    ).toBe(false);
    expect(
      getReportToolInputSchema.safeParse({
        finding_id: "finding-1",
        chat_id: "other-chat",
      }).success,
    ).toBe(false);
  });
  it("keeps tool and persistence patch validation aligned", () => {
    for (const changes of [
      { title: "Corrected title" },
      { cwe: null, endpoint: null, counterevidence: null },
      { evidence_refs: [] },
      {},
      { status: "closed" },
      { cvss_score: 10 },
      { cvss_breakdown: { confidentiality: "L" } },
      { impact: "First\\n\\nSecond" },
    ]) {
      const update = {
        finding_id: "finding-1",
        expected_updated_at: 10,
        reason: "Corrected evidence",
        changes,
      };
      expect(
        findingValidationResult(
          updateVulnerabilityReportToolInputSchema.safeParse(update),
        ),
      ).toEqual(
        findingValidationResult(
          updateVulnerabilityReportInputSchema.safeParse(update),
        ),
      );
    }
    expect(
      updateVulnerabilityReportToolInputSchema.parse({
        finding_id: "finding-1",
        expected_updated_at: 10,
        reason: "Remove an unsupported claim",
        changes: { counterevidence: null },
      }).changes,
    ).toEqual({ counterevidence: null });
    expect(
      updateVulnerabilityReportInputSchema.safeParse({
        finding_id: "finding-1",
        reason: "Correct",
        changes: { title: "New" },
      }).success,
    ).toBe(false);
  });
  it("serializes the provider schema without exposing runtime code", async () => {
    const schema = await zodSchema(updateVulnerabilityReportToolInputSchema)
      .jsonSchema;
    expect(schema).toMatchObject({
      type: "object",
      properties: expect.objectContaining({
        finding_id: expect.any(Object),
        changes: expect.objectContaining({ type: "object" }),
      }),
    });
    expect(JSON.stringify(schema)).not.toContain("execute");
  });
});
