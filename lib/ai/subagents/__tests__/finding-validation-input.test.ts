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

  it("preserves valid HTTP/WebDAV methods up to 32 chars and omits invalid method text", () => {
    const valid = buildFindingValidationInput({
      report: { ...report, method: "UPDATEREDIRECTREF" },
      userScope,
    }).objective;
    expect(valid).toContain('"method": "UPDATEREDIRECTREF"');

    const invalid = buildFindingValidationInput({
      report: { ...report, method: "GET /x?token=CANARY123" },
      userScope,
    }).objective;
    expect(invalid).not.toContain("CANARY123");
    expect(invalid).not.toContain('"method"');

    const tooLong = buildFindingValidationInput({
      report: { ...report, method: "A".repeat(33) },
      userScope,
    }).objective;
    expect(tooLong).not.toContain('"method"');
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
    ["https://shop.example.com/x?debug", "https://shop.example.com/x?debug"],
    ["/api/orders?debug&view=LEAK", "/api/orders?debug&view"],
    ["/api/orders?filter%5Bowner%5D=123", "/api/orders?filter[owner]"],
    ["/api/orders?filter[owner]=123", "/api/orders?filter[owner]"],
    ["/api/orders?filter%5Bowner%5D", "/api/orders?filter[owner]"],
    ["/api/orders?%3Cscript%3E=LEAK&ok=1", "/api/orders?ok"],
    ["https://a.example.com/x?u=http://b/?LEAK=1", "https://a.example.com/x?u"],
    ["//user:LEAK_PASS@shop.example.com/x?id=LEAK", "//shop.example.com/x?id"],
    ["/plain/path", "/plain/path"],
  ])("removes payload values from %s", (endpoint, expected) => {
    const { objective } = buildFindingValidationInput({
      report: { ...report, endpoint },
      userScope,
    });
    expect(objective).toContain(`"endpoint": ${JSON.stringify(expected)}`);
    expect(objective).not.toContain("LEAK");
  });

  it("redacts query values and userinfo across HTTP, WebSocket, parenthesized, and scheme-less URLs", () => {
    const { objective } = buildFindingValidationInput({
      report: {
        ...report,
        cwe: undefined,
        title:
          "Unexpected response at https://user:TITLE_PASS@shop.example.com/x?url=(ok)CANARY123&filter%5Bowner%5D=SECRET456, wss://wsuser:WS_PASS@shop.example.com/ws?token=WS_SECRET, and (shop.example.com/y?debug&key=BARE_SECRET).",
        target:
          "https://targetuser:TARGET_PASS@shop.example.com/x?filter%5Bowner%5D=SECRET789",
        endpoint:
          "https://enduser:END_PASS@shop.example.com/api/orders?id=END_SECRET&debug",
      },
      userScope,
    });
    for (const secret of [
      "TITLE_PASS",
      "CANARY123",
      "SECRET456",
      "WS_PASS",
      "WS_SECRET",
      "BARE_SECRET",
      "TARGET_PASS",
      "SECRET789",
      "END_PASS",
      "END_SECRET",
    ]) {
      expect(objective).not.toContain(secret);
    }
    expect(objective).toContain(
      `"claim": "Unexpected response at https://shop.example.com/x?url&filter[owner], wss://shop.example.com/ws?token, and (shop.example.com/y?debug&key)."`,
    );
    expect(objective).toContain(
      `"weakness_class": "unexpected response at https://shop.example.com/x?url&filter[owner], wss://shop.example.com/ws?token, and (shop.example.com/y?debug&key)."`,
    );
    expect(objective).toContain(
      `"target": "https://shop.example.com/x?filter[owner]"`,
    );
    expect(objective).toContain(
      `"endpoint": "https://shop.example.com/api/orders?id&debug"`,
    );
  });

  it("redacts protocol-relative credentials, relative title URLs, and quoted query values while keeping prose intact", () => {
    const { objective } = buildFindingValidationInput({
      report: {
        ...report,
        cwe: undefined,
        title:
          'Exposed //user:PROTO_PASS@shop.example.com/x?k=PROTO_SECRET, check api/orders?token=REL_CANARY, "https://shop.example.com/a?q=\'SQ_CANARY\'", https://shop.example.com/b?q="DQ_CANARY" and?',
        target: "//tuser:TARGET_PROTO_PASS@shop.example.com/x?t=TARGET_SECRET",
        endpoint: "//euser:END_PROTO_PASS@shop.example.com/y?e=END_SECRET",
      },
      userScope,
    });
    for (const secret of [
      "PROTO_PASS",
      "PROTO_SECRET",
      "REL_CANARY",
      "SQ_CANARY",
      "DQ_CANARY",
      "TARGET_PROTO_PASS",
      "TARGET_SECRET",
      "END_PROTO_PASS",
      "END_SECRET",
    ]) {
      expect(objective).not.toContain(secret);
    }
    expect(objective).toContain(
      `"claim": "Exposed //shop.example.com/x?k, check api/orders?token, \\"https://shop.example.com/a?q\\", https://shop.example.com/b?q and?"`,
    );
    expect(objective).toContain(
      `"weakness_class": "exposed //shop.example.com/x?k, check api/orders?token, \\"https://shop.example.com/a?q\\", https://shop.example.com/b?q and?"`,
    );
    expect(objective).toContain(`"target": "//shop.example.com/x?t"`);
    expect(objective).toContain(`"endpoint": "//shop.example.com/y?e"`);
  });

  it("redacts spaced single- and double-quoted query values across URL forms without consuming unquoted or wrapped prose", () => {
    const { objective } = buildFindingValidationInput({
      report: {
        ...report,
        cwe: undefined,
        title:
          "Unexpected response at https://shop.example.com/a?q='FIRST SECOND'&r=\"THIRD FOURTH\", shop.example.com/b?q='FIFTH SIXTH'&r=\"SEVENTH EIGHTH\", api/orders?q='NINTH TENTH'&r=\"ELEVENTH TWELFTH\", 'https://shop.example.com/?empty=' in user's profile, and https://shop.example.com/c?q=don't break user's prose",
      },
      userScope,
    });
    const loweredObjective = objective.toLowerCase();
    for (const secret of [
      "FIRST",
      "SECOND",
      "THIRD",
      "FOURTH",
      "FIFTH",
      "SIXTH",
      "SEVENTH",
      "EIGHTH",
      "NINTH",
      "TENTH",
      "ELEVENTH",
      "TWELFTH",
    ]) {
      expect(loweredObjective).not.toContain(secret.toLowerCase());
    }
    const expectedClaim =
      "Unexpected response at https://shop.example.com/a?q&r, shop.example.com/b?q&r, api/orders?q&r, 'https://shop.example.com/?empty' in user's profile, and https://shop.example.com/c?q break user's prose";
    expect(objective).toContain(`"claim": ${JSON.stringify(expectedClaim)}`);
    expect(objective).toContain(
      `"weakness_class": ${JSON.stringify(expectedClaim.toLowerCase())}`,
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
