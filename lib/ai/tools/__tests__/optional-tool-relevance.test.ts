const mockListReports = jest.fn();
jest.mock("@/lib/db/actions", () => ({
  listReports: (...args: unknown[]) => mockListReports(...args),
}));

import { shouldExposeFindingWorkflowTools } from "../optional-tool-relevance";

const user = (text: string) => ({
  role: "user",
  parts: [{ type: "text", text }],
});
const exposes = (
  messages: Parameters<typeof shouldExposeFindingWorkflowTools>[0]["messages"],
  isNewChat = false,
) =>
  shouldExposeFindingWorkflowTools({
    messages,
    userId: "user-1",
    chatId: "chat-1",
    isNewChat,
  });

const NO_FINDINGS = { success: true, reports: [] };

describe("optional tool relevance", () => {
  beforeEach(() => mockListReports.mockReset().mockResolvedValue(NO_FINDINGS));

  it.each([true, false])(
    "omits finding retest/hunt tools without findings or workflow intent (new chat: %s)",
    async (isNewChat) => {
      await expect(
        exposes([user("Scan https://app.example.test for IDOR")], isNewChat),
      ).resolves.toBe(false);
      // A new chat has no findings, so it must not wait for a lookup.
      expect(mockListReports).toHaveBeenCalledTimes(isNewChat ? 0 : 1);
    },
  );

  it("exposes finding retest/hunt tools once a chat has finding tool activity", async () => {
    await expect(
      exposes([
        user("Test the API"),
        {
          role: "assistant",
          parts: [{ type: "tool-create_vulnerability_report" }],
        },
        user("Check the next endpoint"),
      ]),
    ).resolves.toBe(true);
  });

  it("exposes them for a saved finding when a summary replaced its tool call", async () => {
    mockListReports.mockResolvedValue({
      success: true,
      reports: [{ finding_id: "f1" }],
    });
    await expect(
      exposes([
        user("<context_summary>\nInvoice IDOR saved.\n</context_summary>"),
        user("The dev says they patched the invoice bug, can you confirm?"),
      ]),
    ).resolves.toBe(true);
    expect(mockListReports).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user-1", chatId: "chat-1" }),
    );
  });

  it("omits them without failing the run when saved findings cannot be read", async () => {
    mockListReports.mockRejectedValue(new Error("unavailable"));
    await expect(exposes([user("Did the patch work?")])).resolves.toBe(false);
  });

  it.each([
    "Retest this saved finding against the currently authorized target",
    "Before any investigative traffic, call start_finding_hunt with this finding_id",
    "Please verify the fix on /api/invoices",
    "Can we hunt for similar issues on sibling surfaces?",
    "Hunt for variants of this IDOR",
    "Call check_finding_independently",
    "Run an independent check of the IDOR",
  ])("exposes finding workflow tools for prompt: %s", async (text) => {
    await expect(exposes([user(text)])).resolves.toBe(true);
  });
});
