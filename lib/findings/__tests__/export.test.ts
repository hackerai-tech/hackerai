/** @jest-environment node */
import { readFileSync } from "node:fs";
import { PDFDocument, PDFPage } from "pdf-lib";
import {
  createFindingsReport,
  exportFindingsReport,
  renderFindingsHtml,
  renderFindingsMarkdown,
  renderFindingsSarif,
  MAX_EXPORTED_FINDINGS,
} from "../export";
import type { FindingDetailRecord } from "@/types/finding";

const finding: FindingDetailRecord = {
  finding_id: "f-1",
  title: 'Invoice access <script>alert("x")</script> – résumé',
  target: "https://example.test",
  severity: "high",
  cvss_score: 6.5,
  category: "access_control",
  status: "active",
  chat_id: "c-1",
  chat_title: "Assessment",
  message_id: "m-1",
  created_at: 1,
  updated_at: 2,
  description: "Another account's invoice can be read.",
  impact: "Billing data disclosure.",
  technical_analysis: "Missing owner check.",
  poc_description: "1. Authenticate as A.\n2. Request B's invoice.",
  poc_script_code: "curl /invoice/b\n```\n<script>unsafe()</script>",
  remediation_steps: "Require matching ownership.",
  evidence: "HTTP 200\nB's invoice 中文",
  evidence_refs: ["/workspace/response.txt"],
  evidence_verification: {
    checked_refs: [],
    unavailable_refs: ["/workspace/response.txt"],
    warning: "Capture unavailable; proof incomplete.",
  },
  assumptions: "Two ordinary accounts.",
  confidence: "medium",
  confidence_rationale: "Capture needs independent inspection.",
  counterevidence: "Other endpoints enforce ownership.",
  severity_change_conditions: "An owner check would reject the request.",
  evidence_status: "inconclusive",
  evidence_status_reason: "The current capture is unavailable.",
  fix_effort: "low",
  cvss_vector: "CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N",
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
      file: "src/invoices.ts",
      start_line: 4,
      end_line: 7,
      snippet: "getInvoice(id)",
    },
  ],
};
const report = () =>
  createFindingsReport(
    [finding],
    "https://preview.example.test",
    new Date("2026-11-09T12:00:00Z"),
  );

describe("selected finding reports", () => {
  it("preserves complete saved evidence, limitations and source provenance in JSON", async () => {
    const file = await exportFindingsReport(report(), "json");
    const parsed = JSON.parse(file.content as string);
    expect(parsed.findings[0]).toMatchObject(finding);
    expect(parsed.findings[0].source_url).toBe(
      "https://preview.example.test/c/c-1#message=m-1",
    );
    expect(parsed.coverage).toBe("selected-saved-findings");
    expect(parsed.limitations).toContain("not complete assessment coverage");
  });
  it("rejects empty, duplicate and oversized selections instead of truncating them", () => {
    expect(() => createFindingsReport([])).toThrow();
    expect(() => createFindingsReport([finding, finding])).toThrow("Duplicate");
    expect(() =>
      createFindingsReport(
        Array.from({ length: MAX_EXPORTED_FINDINGS + 1 }, (_, i) => ({
          ...finding,
          finding_id: String(i),
        })),
      ),
    ).toThrow();
  });
  it("includes proof warnings and explicit unknown status in Markdown for legacy records", async () => {
    const r = createFindingsReport([
      {
        ...finding,
        evidence_status: undefined,
        evidence_status_reason: undefined,
      },
    ]);
    const file = await exportFindingsReport(r, "markdown");
    expect(file.content).toContain("Not recorded");
    expect(file.content).toContain("no runtime reproduction is inferred");
    expect(file.content).toContain(finding.poc_script_code);
    expect(file.content).toContain(finding.evidence_verification!.warning);
    expect(file.content).toContain(finding.assumptions);
  });
  it("exports inert self-contained HTML even for attacker-controlled titles and captures", () => {
    const html = renderFindingsHtml(report());
    expect(html).not.toMatch(/<script[\s>]/i);
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("default-src 'none'");
    expect(html).toContain("中文");
    expect(html).toContain("Capture unavailable; proof incomplete.");
  });
  it("maps SARIF diagnostics without treating evidence basis or closure as verification", () => {
    const sarif = renderFindingsSarif(report());
    expect(sarif.version).toBe("2.1.0");
    expect(sarif.runs[0].results[0]).toMatchObject({
      ruleId: "hackerai/access_control",
      level: "error",
      properties: { evidence_basis: "Inconclusive", report: finding },
    });
    expect(sarif.runs[0].results[0]).not.toHaveProperty("kind", "pass");
    expect(
      sarif.runs[0].results[0].locations?.[0].physicalLocation.region,
    ).toMatchObject({ startLine: 4, endLine: 7 });
  });
  it("renders the current saved decision and evidence limits in a newly generated PDF", async () => {
    const dismissed: FindingDetailRecord = {
      ...finding,
      status: "closed",
      closure_reason: "false_positive",
      closure_context: "Synthetic public help text, not sensitive data.",
      closed_at: Date.UTC(2026, 10, 19, 15, 2),
      evidence_status: undefined,
      evidence_status_reason: undefined,
    };
    const generatedAt = new Date("2026-11-19T15:05:00Z");
    const r = createFindingsReport([dismissed], undefined, generatedAt);
    const markdown = (await exportFindingsReport(r, "markdown"))
      .content as string;
    expect(markdown).toContain("Generated: 2026-11-19T15:05:00.000Z");
    expect(markdown).toContain("Status: Dismissed (closed)");
    expect(markdown).toContain("Reason: False positive");
    expect(markdown).toContain(dismissed.closure_context);
    expect(markdown).toContain("no runtime reproduction is inferred");
    expect(markdown).toContain("not complete assessment coverage");

    const font = readFileSync("public/fonts/report/NotoSans-Regular.ttf");
    const pdf = await PDFDocument.load(
      (
        await exportFindingsReport(
          r,
          "pdf",
          font.buffer.slice(font.byteOffset, font.byteOffset + font.byteLength),
        )
      ).content as Uint8Array,
    );
    expect(pdf.getCreationDate()?.toISOString()).toBe(
      generatedAt.toISOString(),
    );

    // A later material correction of an active report is labelled as such.
    const corrected = renderFindingsMarkdown(
      createFindingsReport([
        {
          ...finding,
          correction_history: [
            {
              updated_at: 5,
              message_id: "m-2",
              reason: "Impact limited to one synthetic record.",
              changed_fields: ["impact"],
              previous_severity: "high",
              severity: "high",
              previous_cvss_score: 6.5,
              cvss_score: 6.5,
            },
          ],
        },
      ]),
    );
    expect(corrected).toContain("Status: Corrected (active)");
    expect(corrected).toContain("## Latest correction");
    expect(corrected).toContain("Evidence basis\n\nInconclusive");
  });
  it("generates a real multi-page PDF with embedded font and exact original JSON attachment", async () => {
    const font = readFileSync("public/fonts/report/NotoSans-Regular.ttf");
    const r = createFindingsReport([
      {
        ...finding,
        technical_analysis:
          "Long assessment line that must wrap instead of clipping. ".repeat(
            100,
          ),
      },
    ]);
    const file = await exportFindingsReport(
      r,
      "pdf",
      font.buffer.slice(font.byteOffset, font.byteOffset + font.byteLength),
    );
    expect(file.content).toBeInstanceOf(Uint8Array);
    expect(Buffer.from(file.content).subarray(0, 5).toString()).toBe("%PDF-");
    const pdf = await PDFDocument.load(file.content);
    expect(pdf.getPageCount()).toBeGreaterThan(1);
    expect(pdf.catalog.has((await import("pdf-lib")).PDFName.of("Names"))).toBe(
      true,
    );
    expect(pdf.getTitle()).toBe(finding.title);
  });
});

describe("independent check in an exported finding", () => {
  const check = {
    status: "refuted" as const,
    outdated: false,
    summary: "The control account got the same public invoice.",
    steps: ["Request B's invoice as A", "Request it signed out"],
    evidence_refs: ["/tmp/check/control.txt"],
    limitations: ["One tenant tested"],
    unverified_assumptions: ["The invoice was never shared"],
    finished_at: 5,
  };
  const withCheck = (independent_check: Record<string, unknown>) =>
    createFindingsReport([
      { ...finding, independent_check: independent_check as typeof check },
    ]);

  it("keeps the verdict, its steps, evidence and limits in every text format", async () => {
    const exported = withCheck(check);
    const sarif = renderFindingsSarif(exported).runs[0].results[0];
    for (const text of [
      renderFindingsMarkdown(exported),
      renderFindingsHtml(exported).replaceAll("&#39;", "'"),
      sarif.message.markdown,
    ])
      for (const part of [
        "Independent check",
        "Refuted by independent check",
        check.summary,
        ...check.steps,
        ...check.evidence_refs,
        ...check.limitations,
        ...check.unverified_assumptions,
      ])
        expect(text).toContain(part);
    const json = JSON.parse(
      (await exportFindingsReport(exported, "json")).content as string,
    );
    expect(json.findings[0].independent_check).toEqual(check);
  });

  it("says when the finding changed after the check", () => {
    expect(
      renderFindingsMarkdown(withCheck({ ...check, outdated: true })),
    ).toContain("edited after this check");
  });

  it("cannot be hidden or broken by the check's own text", () => {
    const text = renderFindingsMarkdown(
      withCheck({
        ...check,
        summary: "\\```\n## Forged heading",
        steps: ["one\n## Closure\ntwo", "\\```fence", "~~~tilde"],
        evidence_refs: ["/tmp/a```\n# Title"],
      }),
    );
    const checkSection = text.slice(
      text.indexOf("## Independent check"),
      text.indexOf("## Description"),
    );
    expect(checkSection).toContain("\\\\\\`\\`\\` ## Forged heading");
    expect(checkSection).not.toMatch(/(^|\n)```(\s|$)/);
    expect(checkSection).toContain("1. one ## Closure two");
    expect(checkSection).toContain("2. \\\\\\`\\`\\`fence");
    expect(checkSection).toContain("3. \\~\\~\\~tilde");
    expect(checkSection).toContain("````\n/tmp/a```");

    const tildeAndComment = renderFindingsMarkdown(
      withCheck({
        ...check,
        summary: "~~~summary\n<!-- hidden",
        steps: ["<!-- step comment"],
      }),
    );
    const sec = tildeAndComment.slice(
      tildeAndComment.indexOf("## Independent check"),
      tildeAndComment.indexOf("## Description"),
    );
    expect(sec).toContain("\\~\\~\\~summary \\<\\!-- hidden");
    expect(sec).toContain("1. \\<\\!-- step comment");
    expect(sec).not.toMatch(/(^|\n)~~~(\s|$)/);
    expect(tildeAndComment).toContain("## Description");

    const linkAndImage = renderFindingsMarkdown(
      withCheck({
        ...check,
        summary:
          'see ![x](http://host/a) and [y](https://example.test) and <img src="https://example.test/a">',
        steps: ["inline <script>alert(1)</script>"],
      }),
    );
    const mediaSec = linkAndImage.slice(
      linkAndImage.indexOf("## Independent check"),
      linkAndImage.indexOf("## Description"),
    );
    expect(mediaSec).toContain(
      'see \\!\\[x\\](http://host/a) and \\[y\\](https://example.test) and \\<img src="https://example.test/a">',
    );
    expect(mediaSec).toContain("1. inline \\<script>alert(1)\\</script>");
  });

  it("preserves literal Windows backslashes in HTML and PDF while escaping them in Markdown", async () => {
    const report = withCheck({
      ...check,
      summary: "Read C:\\temp\\report.txt",
      steps: ["Opened C:\\Users\\demo\\evidence.log"],
    });
    const md = renderFindingsMarkdown(report);
    expect(md).toContain("Read C:\\\\temp\\\\report.txt");
    expect(md).toContain("1. Opened C:\\\\Users\\\\demo\\\\evidence.log");

    const html = renderFindingsHtml(report);
    expect(html).toContain("Read C:\\temp\\report.txt");
    expect(html).toContain("1. Opened C:\\Users\\demo\\evidence.log");
    expect(html).not.toContain("C:\\\\temp\\\\report.txt");

    const font = readFileSync("public/fonts/report/NotoSans-Regular.ttf");
    const fontBytes = font.buffer.slice(
      font.byteOffset,
      font.byteOffset + font.byteLength,
    );
    const drawn: string[] = [];
    const drawSpy = jest
      .spyOn(PDFPage.prototype, "drawText")
      .mockImplementation(function (this: PDFPage, value: string) {
        drawn.push(value);
      });
    try {
      await exportFindingsReport(report, "pdf", fontBytes);
    } finally {
      drawSpy.mockRestore();
    }
    const pdfText = drawn.join("\n");
    expect(pdfText).toContain("Read C:\\temp\\report.txt");
    expect(pdfText).toContain("1. Opened C:\\Users\\demo\\evidence.log");
    expect(pdfText).not.toContain("C:\\\\temp\\\\report.txt");
  });
});
