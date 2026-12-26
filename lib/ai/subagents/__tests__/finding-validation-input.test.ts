import { describe, expect, it } from "@jest/globals";

import { buildFindingValidationInput } from "../finding-validation-input";
import { getSubagentProfileDefinition } from "../profiles";

/** A full saved report. Every value the validator must not see is marked. */
const report = {
  title: "Orders API returns another customer's order",
  target: "https://shop.example.com",
  endpoint: "/api/orders?id=LEAK_ID&view=full#LEAK_FRAGMENT",
  method: "GET",
  cwe: "CWE-639",
  description: "LEAK_DESCRIPTION",
  impact: "LEAK_DEMONSTRATED_IMPACT",
  technical_analysis: "LEAK_ANALYSIS",
  poc_description: "LEAK_POC_STEPS",
  poc_script_code: "LEAK_POC_CODE",
  evidence: "LEAK_EVIDENCE",
  evidence_refs: ["/tmp/LEAK_CAPTURE.http"],
  evidence_status: "runtime_reproduced",
  evidence_status_reason: "LEAK_STATUS_REASON",
  assumptions: "LEAK_ASSUMPTIONS",
  counterevidence: "LEAK_COUNTEREVIDENCE",
  confidence: "LEAK_CONFIDENCE",
  confidence_rationale: "LEAK_RATIONALE",
  severity: "LEAK_SEVERITY",
  severity_change_conditions: "LEAK_CONDITIONS",
  remediation_steps: "LEAK_REMEDIATION",
  code_locations: [{ file: "LEAK_FILE" }],
  cvss_breakdown: {
    attack_vector: "LEAK_AV",
    privileges_required: "L" as const,
    user_interaction: "N" as const,
    confidentiality: "LEAK_C",
  },
};
const userScope = "Test shop.example.com only. Do not touch /admin.";

describe("buildFindingValidationInput", () => {
  it("passes the claim, target, required access and user scope", () => {
    const { objective } = buildFindingValidationInput({ report, userScope });
    expect(objective).toContain(report.title);
    expect(objective).toContain("cwe-639");
    expect(objective).toContain("https://shop.example.com");
    expect(objective).toContain("GET");
    expect(objective).toContain("/api/orders?id&view");
    expect(objective).toContain("a signed-in account with normal privileges");
    expect(objective).toContain(JSON.stringify(userScope));
  });

  it("omits invalid method text that could carry query values", () => {
    const { objective } = buildFindingValidationInput({
      report: { ...report, method: "GET /x?token=CANARY123" },
      userScope,
    });
    expect(objective).not.toContain("CANARY123");
    expect(objective).not.toContain('"method"');
  });

  it("never carries the first Agent's proof, evidence, analysis, confidence or severity", () => {
    const input = buildFindingValidationInput({ report, userScope });
    const prompt = getSubagentProfileDefinition(
      "security_validation",
    ).buildPrompt(input, []);
    expect(JSON.stringify(input) + prompt).not.toContain("LEAK");
    expect(prompt).not.toMatch(/runtime_reproduced/);
  });

  it("does not inherit the parent conversation", () => {
    expect(buildFindingValidationInput({ report, userScope })).toMatchObject({
      inheritContext: false,
      contextRefs: [],
    });
  });

  it.each([
    ["/search?q=' OR 1=1 -- &page=2", "/search?q&page"],
    ["/run?cmd=x&&LEAK", "/run?cmd"],
    ["/search?<script>LEAK</script>", "/search"],
    ["/api/orders?filter%5Bowner%5D=123", "/api/orders?filter[owner]"],
    ["/api/orders?filter[owner]=123", "/api/orders?filter[owner]"],
    ["/api/orders?%3Cscript%3E=LEAK&ok=1", "/api/orders?ok"],
    ["https://a.example.com/x?u=http://b/?LEAK=1", "https://a.example.com/x?u"],
    ["/plain/path", "/plain/path"],
  ])("removes payload values from %s", (endpoint, expected) => {
    const { objective } = buildFindingValidationInput({
      report: { ...report, endpoint },
      userScope,
    });
    expect(objective).toContain(`"endpoint": ${JSON.stringify(expected)}`);
    expect(objective).not.toContain("LEAK");
  });

  it("redacts query values from embedded URLs in title-derived claim and weakness_class", () => {
    const { objective } = buildFindingValidationInput({
      report: {
        ...report,
        cwe: undefined,
        title:
          "Unexpected response at https://shop.example.com/x?token=CANARY123&filter%5Bowner%5D=SECRET456, confirmed on retry.",
        target: "https://shop.example.com/x?filter%5Bowner%5D=SECRET789",
      },
      userScope,
    });
    expect(objective).not.toContain("CANARY123");
    expect(objective).not.toContain("SECRET456");
    expect(objective).not.toContain("SECRET789");
    expect(objective).toContain(
      `"claim": "Unexpected response at https://shop.example.com/x?token&filter[owner], confirmed on retry."`,
    );
    expect(objective).toContain(
      `"weakness_class": "unexpected response at https://shop.example.com/x?token&filter[owner], confirmed on retry."`,
    );
    expect(objective).toContain(
      `"target": "https://shop.example.com/x?filter[owner]"`,
    );
  });

  it.each([
    ["N", "N", "none; no account is needed"],
    ["H", "N", "an account with elevated privileges"],
    ["N", "R", "a victim must interact"],
  ] as const)(
    "describes required access for %s/%s",
    (privileges_required, user_interaction, expected) => {
      expect(
        buildFindingValidationInput({
          report: {
            ...report,
            cvss_breakdown: { privileges_required, user_interaction },
          },
          userScope,
        }).objective,
      ).toContain(expected);
    },
  );

  it("does not treat the reported target as authorization", () => {
    expect(
      buildFindingValidationInput({ report, userScope }).objective,
    ).toMatch(
      /only if the user's request below covers it; otherwise return inconclusive/,
    );
  });
});
