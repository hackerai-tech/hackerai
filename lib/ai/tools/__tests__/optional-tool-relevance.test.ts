import { describe, expect, it } from "@jest/globals";
import { shouldExposeFindingWorkflowTools } from "../optional-tool-relevance";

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
    "Call check_finding_independently",
    "Run an independent check of the IDOR",
  ])("exposes finding workflow tools for prompt: %s", (text) => {
    expect(
      shouldExposeFindingWorkflowTools([
        { role: "user", parts: [{ type: "text", text }] },
      ]),
    ).toBe(true);
  });
});
