import "@testing-library/jest-dom";
import userEvent from "@testing-library/user-event";
const mockPush = jest.fn();
const mockSetInput = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  usePathname: () => "/findings",
}));
jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({ closeSidebar: jest.fn(), setChatMode: jest.fn() }),
}));
jest.mock("@/app/contexts/ComposerState", () => ({
  useComposerActions: () => ({ getInput: () => "", setInput: mockSetInput }),
}));
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: (...args: unknown[]) => mockCapture(...args),
  captureQueuedAuthenticatedEvent: (...args: unknown[]) => mockQueued(...args),
}));
jest.mock("@/app/hooks/useFindingReports", () => ({
  useFindingReports: () => ({
    data: { visible: true, enabled: true, schedules: [] },
    mutate: jest.fn(),
  }),
  updateFindingReport: jest.fn(),
}));
const mockCapture = jest.fn();
const mockQueued = jest.fn();
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  useMutation,
  resetMockConvexQueries,
  setMockQueryResult,
} from "convex/react";
import { toast } from "sonner";
import { SWRConfig } from "swr";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import type { FindingDetailRecord } from "@/types/finding";

jest.mock("@/lib/utils/file-download", () => ({
  downloadFile: jest.fn<any>().mockResolvedValue({ outcome: "success" }),
}));
const { downloadFile } =
  require("@/lib/utils/file-download") as typeof import("@/lib/utils/file-download");
import { renderFindingMarkdown } from "@/lib/findings/markdown";
import { getDraftContentById } from "@/lib/utils/client-storage";

Object.defineProperty(global, "ResizeObserver", {
  configurable: true,
  value: class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
});

const { FindingDetail } =
  require("../FindingDetail") as typeof import("../FindingDetail");

const openReport = () =>
  fireEvent.mouseDown(screen.getByRole("tab", { name: "Report" }));
const openMore = () =>
  userEvent.click(screen.getByRole("button", { name: "More actions" }));

const finding: FindingDetailRecord = {
  finding_id: "finding-1",
  title: "Confirmed IDOR",
  target: "https://app.example.test",
  endpoint: "/api/invoices/other",
  method: "GET",
  severity: "high",
  cvss_score: 7.1,
  category: "access_control",
  status: "active",
  chat_id: "chat-1",
  chat_title: "Invoice test",
  created_at: 1,
  updated_at: 1,
  message_id: "message-1",
  description: "Another account's invoice is readable.",
  impact: "Billing data disclosure.",
  technical_analysis: "The handler omits an owner predicate.",
  poc_description: "Request another account's invoice.",
  poc_script_code: "curl /api/invoices/other",
  remediation_steps: "Add an owner predicate.",
  evidence: "HTTP 200 returned the other account's data.",
  assumptions: "Ordinary authenticated account.",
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
  cwe: "CWE-639",
  code_locations: [
    {
      file: "app/api/invoices/route.ts",
      start_line: 20,
      end_line: 22,
      label: "Missing ownership predicate",
      snippet: "findUnique({ id })",
      fix_before:
        "const invoice = await db.invoice.findUnique({\n  where: { id },\n});",
      fix_after:
        "const invoice = await db.invoice.findUnique({\n  where: { id, userId },\n});",
    },
  ],
};

describe("FindingDetail", () => {
  const writeText = jest.fn<() => Promise<void>>();

  beforeEach(() => {
    jest.clearAllMocks();
    writeText.mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
  });

  it("renders correction provenance and clears an old revision's feedback", () => {
    const { rerender } = render(
      <FindingDetail
        finding={{
          ...finding,
          usefulness_feedback: {
            answer: "useful",
            report_updated_at: 1,
            submitted_at: 2,
          },
        }}
      />,
    );
    openReport();
    expect(
      screen.getByRole("button", { name: "Useful and reproducible" }),
    ).toHaveAttribute("aria-pressed", "true");
    rerender(
      <FindingDetail
        finding={{
          ...finding,
          updated_at: 3,
          usefulness_feedback: {
            answer: "useful",
            report_updated_at: 1,
            submitted_at: 2,
          },
          correction_count: 1,
          correction_history: [
            {
              updated_at: 3,
              message_id: "correction-message",
              reason: "Narrow the supported impact",
              changed_fields: ["impact"],
              previous_severity: "high",
              severity: "medium",
              previous_cvss_score: 7.1,
              cvss_score: 4.3,
            },
          ],
        }}
      />,
    );
    expect(
      screen.getByRole("button", { name: "Useful and reproducible" }),
    ).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(screen.getByText("Correction history (1)"));
    expect(screen.getByText("Narrow the supported impact")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "View correction message" }),
    ).toHaveAttribute("href", expect.stringContaining("correction-message"));
  });

  it("submits feedback for the viewed revision and displays a stale rejection", async () => {
    const mutate = useMutation({} as any) as jest.Mock;
    mutate.mockResolvedValue({ success: false, error: "conflict" });
    const feedbackErrorToast = jest.spyOn(toast, "error");
    render(<FindingDetail finding={finding} />);
    openReport();
    fireEvent.click(screen.getByRole("button", { name: "Needs correction" }));
    await waitFor(() =>
      expect(mutate).toHaveBeenCalledWith({
        findingId: "finding-1",
        expectedUpdatedAt: 1,
        answer: "needs_correction",
      }),
    );
    await waitFor(() =>
      expect(feedbackErrorToast).toHaveBeenCalledWith(
        "This report changed. Review the latest version before rating it.",
      ),
    );
    expect(
      screen.getByRole("button", { name: "Needs correction" }),
    ).toHaveAttribute("aria-pressed", "false");
    feedbackErrorToast.mockRestore();
  });

  it("opens on a short overview and keeps the complete report one tab away", () => {
    render(<FindingDetail finding={finding} surface="findings_page" />);
    expect(screen.getByRole("heading", { name: finding.title })).toBeVisible();
    expect(screen.getByText("Access Control / IDOR")).toBeVisible();
    expect(screen.getByText("Unreviewed")).toBeVisible();
    // The agent-reported evidence basis stays visible as quiet header text.
    expect(screen.getByText("Not recorded")).toHaveAttribute(
      "title",
      expect.stringContaining("not independent verification"),
    );
    expect(
      screen.getByText("https://app.example.test", { exact: false }),
    ).toBeVisible();
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByRole("heading", { name: "Summary" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Impact" })).toBeVisible();
    expect(screen.getByText(finding.description)).toBeVisible();
    // Long report sections are not on the default view.
    expect(screen.queryByRole("heading", { name: "Root Cause" })).toBeNull();
    expect(screen.queryByText(finding.poc_script_code)).toBeNull();

    openReport();
    expect(screen.getByRole("heading", { name: "Root Cause" })).toBeVisible();
    expect(screen.getByRole("heading", { name: "Validation" })).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Observed Evidence" }),
    ).toBeVisible();
    expect(screen.getByText("Fix Effort")).toBeVisible();
    expect(screen.getByText("CWE-639")).toBeVisible();
    expect(screen.getByText(finding.poc_script_code)).toBeVisible();
    expect(screen.getByText(finding.evidence)).toBeVisible();
    expect(
      screen.getAllByText("app/api/invoices/route.ts:20-22")[0],
    ).toBeVisible();
    expect(screen.getByText("Source Reference")).toBeVisible();
    expect(screen.getByText("Read-only Guidance")).toBeVisible();
    expect(screen.getByText("Current Code")).toBeVisible();
    expect(screen.getByText("Suggested Change")).toBeVisible();
    expect(
      screen.getByRole("heading", { name: "Assessment Details" }),
    ).toBeVisible();
    expect(screen.getByText("Network")).toBeVisible();
    expect(
      screen.getByRole("button", { name: /Why this severity\?/ }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(
      screen.getByRole("link", {
        name: "Open source message in Invoice test",
      }),
    ).toHaveAttribute("href", "/c/chat-1#message=message-1");
  });

  it("explains the CVSS metrics in plain language on request", () => {
    render(<FindingDetail finding={finding} />);
    openReport();

    expect(screen.queryByText("Reachable over a network")).toBeNull();

    const trigger = screen.getByRole("button", {
      name: /Why this severity\?/,
    });
    fireEvent.click(trigger);

    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Reachable over a network")).toBeVisible();
    expect(screen.getByText("Requires basic user privileges")).toBeVisible();
    expect(
      screen.getByText(
        "Broad or critical confidential information can be exposed",
      ),
    ).toBeVisible();
    expect(
      screen.getByText("No integrity impact was demonstrated"),
    ).toBeVisible();
  });

  it("omits management controls in the chat sidebar", async () => {
    render(<FindingDetail finding={finding} surface="computer_sidebar" />);
    openReport();

    expect(
      screen.queryByRole("link", {
        name: "Open source message in Invoice test",
      }),
    ).toBeNull();
    expect(screen.queryByText("Invoice test")).toBeNull();
    await openMore();
    expect(
      screen.queryByRole("menuitem", { name: /Close finding/ }),
    ).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /source/ })).toBeNull();
  });

  it("copies the PoC and CVSS vector", async () => {
    render(<FindingDetail finding={finding} />);
    openReport();

    fireEvent.click(screen.getByRole("button", { name: "Copy PoC" }));
    fireEvent.click(screen.getByRole("button", { name: "Copy CVSS vector" }));

    await waitFor(() => {
      expect(writeText).toHaveBeenNthCalledWith(1, finding.poc_script_code);
      expect(writeText).toHaveBeenNthCalledWith(2, finding.cvss_vector);
    });
  });

  it("preserves evidence payload characters in the UI and Markdown download", () => {
    const evidence =
      'GET /eval?s=__import__("os") HTTP/1.1\nHost: lab.example.test\n\nHTTP/1.1 200 OK\n{"value":"literal\\n","html":"<b>raw</b>"}\n```\n# not a heading';
    const saved = { ...finding, evidence };
    render(<FindingDetail finding={saved} />);
    openReport();
    const section = screen.getByRole("region", {
      name: "Observed Evidence",
      exact: true,
    });
    expect(section.querySelector("pre code")?.textContent).toBe(evidence);
    expect(section.querySelector("b")).toBeNull();
    expect(within(section).queryByTestId("streamdown")).toBeNull();
    const exported = renderFindingMarkdown(saved);
    expect(exported).toContain(
      `## Evidence\n\n\`\`\`\`\n${evidence}\n\`\`\`\``,
    );
  });

  it("requires a resolution and context, then preserves the closed finding", async () => {
    const mutation = useMutation({} as any) as jest.Mock;
    mutation.mockResolvedValue({ closed: true, closed_at: 2 });
    render(<FindingDetail finding={finding} surface="findings_page" />);

    await openMore();
    await userEvent.click(
      screen.getByRole("menuitem", { name: /Close finding/ }),
    );
    expect(
      screen.getByRole("heading", { name: "Close finding" }),
    ).toBeVisible();
    expect(screen.getByLabelText("Already fixed")).toBeChecked();
    expect(screen.queryByText("The issue is fixed and retested.")).toBeNull();
    expect(screen.queryByText("The risk is accepted for now.")).toBeNull();
    expect(
      screen.queryByText("The issue is not valid or reproducible."),
    ).toBeNull();
    fireEvent.click(screen.getByLabelText("False positive"));
    fireEvent.change(screen.getByLabelText(/Closure note/), {
      target: { value: "Could not reproduce after validating tenant scope." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Close finding" }));

    await waitFor(() => {
      expect(mutation).toHaveBeenCalledWith({
        findingId: "finding-1",
        reason: "false_positive",
        context: "Could not reproduce after validating tenant scope.",
      });
    });
    await waitFor(() => expect(screen.getByText("Dismissed")).toBeVisible());
    expect(screen.getByText("False positive")).toBeVisible();
    expect(
      screen.getByText("Could not reproduce after validating tenant scope."),
    ).toBeVisible();
    await openMore();
    expect(
      screen.queryByRole("menuitem", { name: /Close finding/ }),
    ).toBeNull();
  });

  it("closes a valid finding the program excludes as Out of scope, not Dismissed", async () => {
    const mutation = useMutation({} as any) as jest.Mock;
    mutation.mockResolvedValue({ closed: true, closed_at: 2 });
    render(<FindingDetail finding={finding} surface="findings_page" />);

    await openMore();
    await userEvent.click(
      screen.getByRole("menuitem", { name: /Close finding/ }),
    );
    fireEvent.click(screen.getByLabelText("Out of scope"));
    fireEvent.change(screen.getByLabelText(/Closure note/), {
      target: { value: "Program policy excludes self-XSS." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Close finding" }));

    await waitFor(() => {
      expect(mutation).toHaveBeenCalledWith({
        findingId: "finding-1",
        reason: "out_of_scope",
        context: "Program policy excludes self-XSS.",
      });
    });
    // Header status and closure badge both keep the reason.
    await waitFor(() =>
      expect(screen.getAllByText("Out of scope")).toHaveLength(2),
    );
    expect(screen.queryByText("Dismissed")).toBeNull();
  });

  it("dismisses closure and explains when the finding was deleted concurrently", async () => {
    const mutation = useMutation({} as any) as jest.Mock;
    mutation.mockResolvedValue({ closed: false, not_found: true });
    const errorToast = jest.spyOn(toast, "error");
    render(<FindingDetail finding={finding} surface="findings_page" />);
    await openMore();
    await userEvent.click(
      screen.getByRole("menuitem", { name: /Close finding/ }),
    );
    fireEvent.change(screen.getByLabelText(/Closure note/), {
      target: { value: "Retest complete." },
    });
    fireEvent.click(screen.getByRole("button", { name: "Close finding" }));
    await waitFor(() =>
      expect(errorToast).toHaveBeenCalledWith("This finding no longer exists."),
    );
    expect(screen.queryByRole("heading", { name: "Close finding" })).toBeNull();
    expect(screen.queryByText("Closed")).toBeNull();
    errorToast.mockRestore();
  });

  it("renders loading and deleted states", () => {
    const { rerender } = render(<FindingDetail finding={undefined as any} />);
    expect(screen.getByText("Loading finding…")).toBeVisible();
    rerender(<FindingDetail finding={null} />);
    expect(screen.getByText("Finding deleted")).toBeVisible();
  });

  describe("Previous and Next", () => {
    const navigationProps = (hasPrevious: boolean, hasNext: boolean) => ({
      hasPrevious,
      hasNext,
      onPrevious: jest.fn(),
      onNext: jest.fn(),
    });
    const previous = () =>
      screen.getByRole("button", { name: "Previous finding (K)" });
    const next = () => screen.getByRole("button", { name: "Next finding (J)" });

    it("renders from props, names the shortcuts and calls back on click", () => {
      const first = navigationProps(false, true);
      const { rerender } = render(
        <FindingDetail
          finding={finding}
          surface="findings_page"
          onRequestClose={jest.fn()}
          navigation={first}
        />,
      );
      expect(previous()).toBeDisabled();
      expect(previous()).toHaveAttribute("title", "Previous finding (K)");
      expect(next()).toBeEnabled();
      expect(next()).toHaveAttribute("title", "Next finding (J)");
      // Shortcut keys are the unshifted characters that trigger them.
      expect(previous()).toHaveAttribute("aria-keyshortcuts", "k");
      expect(next()).toHaveAttribute("aria-keyshortcuts", "j");
      // At least 44px to tap on narrow screens.
      expect(next()).toHaveClass("size-11", "sm:size-8");
      fireEvent.click(previous());
      expect(first.onPrevious).not.toHaveBeenCalled();
      fireEvent.click(next());
      expect(first.onNext).toHaveBeenCalledTimes(1);

      const last = navigationProps(true, false);
      rerender(
        <FindingDetail
          finding={finding}
          surface="findings_page"
          onRequestClose={jest.fn()}
          navigation={last}
        />,
      );
      expect(next()).toBeDisabled();
      fireEvent.click(previous());
      expect(last.onPrevious).toHaveBeenCalledTimes(1);
      expect(last.onNext).not.toHaveBeenCalled();
    });

    it("is absent where the detail has no list to step through", () => {
      render(<FindingDetail finding={finding} surface="computer_sidebar" />);
      expect(
        screen.queryByRole("button", { name: /Previous finding|Next finding/ }),
      ).toBeNull();
    });

    it("starts the next finding at the top and keeps focus in the detail", () => {
      const show = (shown: FindingDetailRecord, hasNext: boolean) => (
        <FindingDetail
          finding={shown}
          surface="findings_page"
          onRequestClose={jest.fn()}
          navigation={navigationProps(true, hasNext)}
        />
      );
      const second = { ...finding, finding_id: "finding-2", title: "Second" };
      const third = { ...finding, finding_id: "finding-3", title: "Third" };
      const { rerender } = render(show(finding, true));
      const scrollArea = screen.getByRole("article").parentElement!;
      scrollArea.scrollTop = 400;

      next().focus();
      fireEvent.click(next());
      rerender(show(second, true));
      expect(scrollArea.scrollTop).toBe(0);
      expect(next()).toHaveFocus();

      scrollArea.scrollTop = 400;
      fireEvent.click(next());
      rerender(show(third, false));
      expect(scrollArea.scrollTop).toBe(0);
      // Next is now disabled, so focus moves to the finding's heading, which
      // announces the title.
      expect(next()).toBeDisabled();
      expect(screen.getByRole("heading", { name: "Third" })).toHaveFocus();
    });

    it("does not move focus later for a step that returned to the same finding", () => {
      const show = (shown: FindingDetailRecord | undefined) => (
        <FindingDetail
          finding={shown}
          surface="findings_page"
          onRequestClose={jest.fn()}
          navigation={navigationProps(true, true)}
        />
      );
      const third = { ...finding, finding_id: "finding-3", title: "Third" };
      const { rerender } = render(show(finding));
      fireEvent.click(next());
      // Loading, then the same finding again: the step lands there.
      rerender(show(undefined));
      rerender(show(finding));
      expect(next()).toHaveFocus();
      const overview = screen.getByRole("tab", { name: "Overview" });
      overview.focus();
      // A later change of finding without a button (J or K) leaves focus be.
      rerender(show(third));
      expect(overview).toHaveFocus();
    });

    it("keeps Previous and Next while the finding loads or is deleted", () => {
      const steps = navigationProps(true, true);
      const show = (shown: FindingDetailRecord | null | undefined) => (
        <FindingDetail
          finding={shown}
          surface="findings_page"
          onRequestClose={jest.fn()}
          navigation={steps}
        />
      );
      const { rerender } = render(show(undefined));
      expect(screen.getByText("Loading finding…")).toBeVisible();
      fireEvent.click(next());
      expect(steps.onNext).toHaveBeenCalledTimes(1);

      rerender(show(null));
      expect(screen.getByText("Finding deleted")).toBeVisible();
      fireEvent.click(previous());
      expect(steps.onPrevious).toHaveBeenCalledTimes(1);
    });

    it("does not carry a closure or closure draft to the next finding", async () => {
      const mutation = useMutation({} as any) as jest.Mock;
      mutation.mockResolvedValue({ closed: true, closed_at: 2 });
      const show = (shown: FindingDetailRecord) => (
        <FindingDetail
          finding={shown}
          surface="findings_page"
          onRequestClose={jest.fn()}
          navigation={navigationProps(true, true)}
        />
      );
      const second = { ...finding, finding_id: "finding-2", title: "Second" };
      const third = { ...finding, finding_id: "finding-3", title: "Third" };
      const startClosing = async () => {
        await openMore();
        await userEvent.click(
          screen.getByRole("menuitem", { name: /Close finding/ }),
        );
      };
      const { rerender } = render(show(finding));

      await startClosing();
      fireEvent.change(screen.getByLabelText(/Closure note/), {
        target: { value: "Fixed in release 42." },
      });
      fireEvent.click(screen.getByRole("button", { name: "Close finding" }));
      await waitFor(() =>
        expect(screen.getByText("Fixed in release 42.")).toBeVisible(),
      );

      rerender(show(second));
      expect(screen.getByText("Unreviewed")).toBeVisible();
      expect(screen.queryByText("Fixed in release 42.")).toBeNull();
      expect(screen.queryByText("Already fixed")).toBeNull();

      // An unsaved draft on the second finding stays with it.
      await startClosing();
      fireEvent.click(screen.getByLabelText("False positive"));
      fireEvent.change(screen.getByLabelText(/Closure note/), {
        target: { value: "Draft for the second finding" },
      });
      rerender(show(third));
      expect(
        screen.queryByRole("dialog", { name: "Close finding" }),
      ).toBeNull();
      await startClosing();
      expect(screen.getByLabelText("Already fixed")).toBeChecked();
      expect(screen.getByLabelText(/Closure note/)).toHaveValue("");
    });
  });
});

it("downloads the saved report in the sidebar without another investigation", async () => {
  render(<FindingDetail finding={finding} surface="computer_sidebar" />);
  await userEvent.click(screen.getByRole("button", { name: "Export" }));
  await userEvent.click(screen.getByRole("menuitem", { name: /Markdown/ }));
  await waitFor(() => expect(downloadFile).toHaveBeenCalled());
  expect(downloadFile).toHaveBeenCalledWith({
    filename: "finding-finding-1.md",
    content: expect.stringContaining(renderFindingMarkdown(finding)),
    mimeType: "text/markdown;charset=utf-8",
  });
});
it("preserves evidence, patches and closure in Markdown, including embedded code fences", () => {
  const poc = "print('example')\n```\n# embedded text\n````";
  const report = renderFindingMarkdown({
    ...finding,
    poc_script_code: poc,
    status: "closed",
    closure_reason: "already_fixed",
    closure_context: "Retested the owner predicate",
    closed_at: 2,
  });
  for (const text of [
    finding.title,
    finding.evidence,
    finding.impact,
    finding.remediation_steps,
    finding.code_locations![0].fix_before!,
    finding.code_locations![0].fix_after!,
    "Retested the owner predicate",
  ])
    expect(report).toContain(text);
  expect(report).toContain("`````\n" + poc + "\n`````");
  expect(report).not.toContain(finding.message_id);
});

it("wraps a long link in the reason a finding was closed", () => {
  const closure_context = `See https://example.com/${"a".repeat(200)}`;
  render(
    <FindingDetail
      finding={{
        ...finding,
        status: "closed",
        closure_reason: "already_fixed",
        closure_context,
        closed_at: 2,
      }}
    />,
  );
  expect(screen.getByText(closure_context)).toHaveClass("break-words");
});

it("shows and exports saved verification gaps without calling them checked", () => {
  const warning = "The evidence service was unavailable.";
  const saved = {
    ...finding,
    evidence_refs: ["/tmp/control.http"],
    evidence_verification: {
      checked_refs: ["/tmp/control.http"],
      unavailable_refs: ["/tmp/exploit.http"],
      warning,
    },
  };
  render(<FindingDetail finding={saved} />);
  openReport();
  expect(screen.getByText("Evidence verification incomplete")).toBeVisible();
  expect(screen.getByText(warning)).toBeVisible();
  expect(renderFindingMarkdown(saved)).toContain(warning);
  expect(renderFindingMarkdown(saved)).toContain("/tmp/exploit.http");
});

it("shows assessment limits and includes them in the downloaded report", async () => {
  const saved = {
    ...finding,
    confidence: "medium" as const,
    counterevidence: "Control requests were denied.",
    severity_change_conditions: "Broader access would increase the impact.",
  };
  render(<FindingDetail finding={saved} />);
  openReport();
  expect(screen.getByText(saved.counterevidence)).toBeVisible();
  expect(screen.getByText(saved.severity_change_conditions)).toBeVisible();
  expect(screen.getByText("medium", { exact: true })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Export" }));
  await userEvent.click(screen.getByRole("menuitem", { name: /Markdown/ }));
  await waitFor(() => expect(downloadFile).toHaveBeenCalled());
  expect(downloadFile).toHaveBeenLastCalledWith(
    expect.objectContaining({
      content: expect.stringContaining(saved.counterevidence),
    }),
  );
});

it("does not infer confidence for an older saved report", () => {
  render(<FindingDetail finding={finding} />);
  openReport();
  expect(screen.getAllByText("Not recorded").length).toBeGreaterThan(1);
  expect(renderFindingMarkdown(finding)).toContain(
    "Assessment confidence: Not recorded",
  );
});

describe("Agent check rollouts", () => {
  const hunts = {
    enabled: true,
    chat_title: "Invoice test",
    hunts: [
      {
        hunt_id: "h1",
        chat_id: "chat-1",
        assistant_message_id: "message-9",
        status: "finished",
        started_at: Date.now() - 60_000,
        finished_at: Date.now() - 30_000,
        summary: "Two sibling invoice endpoints share the gap.",
        limitations: ["Export needs an admin account."],
        candidates: ["pdf", "memo"].map((key) => ({
          candidate_key: key,
          surface: `GET /api/invoices/{id}/${key}`,
          rationale: "Same loader.",
          outcome: "reproduced",
          evidence_basis: "runtime_check",
          reproduction_steps: ["Read tester B's record as tester A"],
          observed_result: "200",
          expected_result: "403",
          evidence_refs: [],
          limitations: [],
          recorded_at: 1,
        })),
      },
    ],
  };
  const retests = {
    enabled: true,
    chat_title: "Invoice test",
    retests: [
      {
        retest_id: "r1",
        chat_id: "chat-1",
        assistant_message_id: "message-2",
        status: "finished",
        started_at: Date.now() - 90_000,
        outcome: "reproduced",
        summary: "Still reproduces.",
      },
    ],
  };
  const respond = (routes: { hunts: unknown; retests: unknown }) =>
    jest.fn(async (url: string) => ({
      ok: true,
      json: async () =>
        url.startsWith("/api/finding-hunts") ? routes.hunts : routes.retests,
    }));

  beforeEach(() => mockCapture.mockClear());
  afterEach(() => {
    delete (global as any).fetch;
  });

  it("shows hunt results behind one header action, a compact check and its tab", async () => {
    (global as any).fetch = respond({ hunts, retests });
    render(<FindingDetail finding={finding} surface="findings_page" />);
    expect(
      await screen.findByRole("button", { name: "Hunt similar" }),
    ).toBeEnabled();
    expect(screen.getByRole("tab", { name: /Similar issues/ })).toBeVisible();
    expect(screen.getByRole("tab", { name: /Retests/ })).toBeVisible();
    const checks = screen.getByRole("heading", {
      name: "Agent checks",
    }).parentElement!;
    expect(within(checks).getByText("2 reproduced")).toBeVisible();
    // The concise button names keep their visible status as a description.
    expect(
      within(checks).getByRole("button", { name: "Open Similar issues" }),
    ).toHaveAccessibleDescription(/2 reproduced/);
    expect(
      within(checks).getByRole("button", { name: "Open Retest" }),
    ).toHaveAccessibleDescription(/Reproduced .*ago/);
    // Results stay compact until the tab is opened.
    expect(screen.queryByText("GET /api/invoices/{id}/pdf")).toBeNull();

    fireEvent.click(
      within(checks).getByRole("button", { name: "Open Similar issues" }),
    );
    expect(screen.getByRole("tab", { name: /Similar issues/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(
      screen.getByText("Two sibling invoice endpoints share the gap."),
    ).toBeVisible();
    expect(screen.getByText("GET /api/invoices/{id}/pdf")).toBeVisible();
    // The tab has no second hunt CTA.
    expect(screen.getAllByRole("button", { name: /Hunt/ })).toHaveLength(1);

    const exposures = mockCapture.mock.calls.filter(
      ([event]) => event === "finding_hunt_section_viewed",
    );
    expect(exposures).toEqual([
      [
        "finding_hunt_section_viewed",
        { surface: "findings_page", hunt_count: 1 },
      ],
    ]);
  });

  it("offers Retest later in the Retests tab only to users in the experiment", async () => {
    mockQueued.mockClear();
    (global as any).fetch = respond({
      hunts,
      retests: { ...retests, reminder_arm: "test" },
    });
    const { unmount } = render(
      <FindingDetail finding={finding} surface="findings_page" />,
    );
    const tab = await screen.findByRole("tab", { name: /^Retests/ });
    // Assigned, but the Retests tab is closed: not an exposure.
    expect(mockQueued).not.toHaveBeenCalled();

    fireEvent.mouseDown(tab);
    expect(
      await screen.findByRole("button", { name: "Retest in 7 days" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Retest weekly" })).toBeVisible();
    expect(mockQueued.mock.calls.map(([call]: any) => call.event)).toEqual([
      "finding_retest_reminder_exposed",
      "finding_retest_reminder_shown",
    ]);
    unmount();

    // Control is exposed at the same point and sees the unchanged tab.
    mockQueued.mockClear();
    (global as any).fetch = respond({
      hunts,
      retests: { ...retests, reminder_arm: "control" },
    });
    const control = render(
      <FindingDetail finding={finding} surface="findings_page" />,
    );
    fireEvent.mouseDown(await screen.findByRole("tab", { name: /^Retests/ }));
    expect(await screen.findByText("Still reproduces.")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Retest in 7 days" }),
    ).not.toBeInTheDocument();
    expect(
      mockQueued.mock.calls.map(([call]: any) => [
        call.event,
        call.properties["$feature/finding_retest_reminders_v1"],
      ]),
    ).toEqual([["finding_retest_reminder_exposed", "control"]]);
    control.unmount();

    // Outside the experiment the Retests tab is unchanged and silent.
    mockQueued.mockClear();
    (global as any).fetch = respond({ hunts, retests });
    render(<FindingDetail finding={finding} surface="findings_page" />);
    fireEvent.mouseDown(await screen.findByRole("tab", { name: /^Retests/ }));
    expect(await screen.findByText("Still reproduces.")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Retest in 7 days" }),
    ).not.toBeInTheDocument();
    expect(mockQueued).not.toHaveBeenCalled();
  });

  it.each([
    ["Open Retest", /^Retests/],
    ["Open Similar issues", /^Similar issues/],
  ])(
    "%s by keyboard focuses its tab, then Tab continues into the panel",
    async (row, tabName) => {
      (global as any).fetch = respond({ hunts, retests });
      render(<FindingDetail finding={finding} surface="findings_page" />);
      (await screen.findByRole("button", { name: row })).focus();
      await userEvent.keyboard("{Enter}");
      const tab = screen.getByRole("tab", { name: tabName });
      expect(tab).toHaveAttribute("aria-selected", "true");
      // The Overview row is gone; focus must not fall back to the page.
      expect(tab).toHaveFocus();
      await userEvent.tab();
      expect(screen.getByRole("tabpanel")).toHaveFocus();
      expect(screen.getByRole("tabpanel")).toHaveAttribute(
        "aria-labelledby",
        tab.id,
      );
    },
  );

  it("scrolls only the narrow tab row to reveal each keyboard-focused tab", async () => {
    (global as any).fetch = respond({ hunts, retests });
    render(<FindingDetail finding={finding} surface="findings_page" />);
    await screen.findByRole("tab", { name: /Similar issues/ });
    const list = screen.getByRole("tablist");
    const box = (left: number, right: number) =>
      ({ left, right, top: 0, bottom: 44, width: right - left }) as DOMRect;
    // A 320px row whose last tab overflows to the right.
    list.getBoundingClientRect = () => box(0, 320);
    for (const [name, left, right] of [
      [/^Overview/, 0, 80],
      [/^Report/, 88, 150],
      [/^Retests/, 158, 230],
      [/^Similar issues/, 238, 360],
    ] as const) {
      screen.getByRole("tab", { name }).getBoundingClientRect = () =>
        box(left - list.scrollLeft, right - list.scrollLeft);
    }

    screen.getByRole("tab", { name: /^Overview/ }).focus();
    await userEvent.keyboard("{End}");
    expect(screen.getByRole("tab", { name: /^Similar issues/ })).toHaveFocus();
    expect(list.scrollLeft).toBe(40);
    await userEvent.keyboard("{ArrowLeft}");
    expect(list.scrollLeft).toBe(40);
    await userEvent.keyboard("{Home}");
    expect(screen.getByRole("tab", { name: /^Overview/ })).toHaveFocus();
    expect(list.scrollLeft).toBe(0);
  });

  it("opens another finding on Overview and counts its exposure once", async () => {
    (global as any).fetch = respond({ hunts, retests });
    const { rerender } = render(<FindingDetail finding={finding} />);
    await screen.findByRole("tab", { name: /Similar issues/ });
    fireEvent.mouseDown(screen.getByRole("tab", { name: /Similar issues/ }));
    rerender(<FindingDetail finding={{ ...finding, updated_at: 2 }} />);
    // A refreshed revision of the same finding keeps the open tab.
    expect(screen.getByRole("tab", { name: /Similar issues/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    rerender(
      <FindingDetail finding={{ ...finding, finding_id: "finding-2" }} />,
    );
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await waitFor(() =>
      expect(
        mockCapture.mock.calls.filter(
          ([event]) => event === "finding_hunt_section_viewed",
        ),
      ).toHaveLength(2),
    );
  });

  it("hides hunt controls, tab and exposure when the rollout is off", async () => {
    (global as any).fetch = respond({ hunts: { enabled: false }, retests });
    render(<FindingDetail finding={finding} />);
    expect(await screen.findByRole("tab", { name: /Retests/ })).toBeVisible();
    expect(screen.queryByRole("tab", { name: /Similar issues/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Hunt/ })).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Open Similar issues" }),
    ).toBeNull();
    expect(
      mockCapture.mock.calls.some(
        ([event]) => event === "finding_hunt_section_viewed",
      ),
    ).toBe(false);
  });
});

describe("focus after Previous or Next", () => {
  afterEach(() => resetMockConvexQueries());

  const stepsFrom = () => ({
    hasPrevious: true,
    hasNext: true,
    onPrevious: jest.fn(),
    onNext: jest.fn(),
  });
  const view = (
    findingId: string,
    steps: ReturnType<typeof stepsFrom>,
    hasNext = true,
  ) => (
    <FindingDetail
      findingId={findingId}
      surface="findings_page"
      onRequestClose={jest.fn()}
      navigation={{ ...steps, hasNext }}
    />
  );
  const previous = () =>
    screen.getByRole("button", { name: "Previous finding (K)" });
  const next = () => screen.getByRole("button", { name: "Next finding (J)" });
  const second = { ...finding, finding_id: "finding-2", title: "Second" };

  it.each([
    ["resolves", second],
    ["stays loading", undefined],
    ["fails to load", new Error("Function execution timed out")],
    ["was deleted", null],
  ])(
    "keeps focus on Next when the next finding %s, so Enter and Space step again",
    async (_outcome, result) => {
      setMockQueryResult(finding);
      const steps = stepsFrom();
      const { rerender } = render(view("finding-1", steps));
      await userEvent.click(next());
      expect(steps.onNext).toHaveBeenCalledTimes(1);

      setMockQueryResult(result);
      rerender(view("finding-2", steps));
      expect(next()).toHaveFocus();
      await userEvent.keyboard("{Enter}");
      await userEvent.keyboard(" ");
      expect(steps.onNext).toHaveBeenCalledTimes(3);
    },
  );

  it("moves focus to the state message when Next is disabled there", async () => {
    setMockQueryResult(finding);
    const steps = stepsFrom();
    const { rerender } = render(view("finding-1", steps));
    await userEvent.click(next());

    // The last row was deleted, so Next cannot hold focus.
    setMockQueryResult(null);
    rerender(view("finding-2", steps, false));
    expect(next()).toBeDisabled();
    // The state message is the fallback target, not the page body.
    const message = screen
      .getByText("Finding deleted")
      .closest<HTMLElement>('[tabindex="-1"]');
    expect(message).not.toBeNull();
    expect(message).toHaveFocus();
  });

  it("keeps focus on Previous after stepping back onto the same finding", async () => {
    setMockQueryResult(finding);
    const steps = stepsFrom();
    const { rerender } = render(view("finding-1", steps));
    await userEvent.click(next());
    setMockQueryResult(undefined);
    rerender(view("finding-2", steps));

    // Back before the next finding loaded, onto the one shown before.
    await userEvent.click(previous());
    rerender(view("finding-1", steps));
    expect(previous()).toHaveFocus();
    setMockQueryResult(finding);
    rerender(view("finding-1", steps));
    expect(previous()).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(steps.onPrevious).toHaveBeenCalledTimes(2);
  });
});

describe("finding query recovery", () => {
  afterEach(() => resetMockConvexQueries());

  it("contains query errors in the report panel and recovers the saved finding", () => {
    setMockQueryResult(new Error("Function execution timed out"));
    const onRequestClose = jest.fn();
    const { rerender } = render(
      <div>
        <p>Completed chat remains visible</p>
        <FindingDetail findingId="finding-1" onRequestClose={onRequestClose} />
      </div>,
    );
    expect(screen.getByText("Completed chat remains visible")).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not load finding",
    );
    expect(screen.queryByText("Finding deleted")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Reload report" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Back to chat" }));
    expect(onRequestClose).toHaveBeenCalledTimes(1);

    setMockQueryResult(finding);
    rerender(<FindingDetail findingId="finding-1" />);
    expect(screen.getByText("Confirmed IDOR")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("lets the findings page skip a finding that failed to load", () => {
    setMockQueryResult(new Error("Function execution timed out"));
    const onNext = jest.fn();
    render(
      <FindingDetail
        findingId="finding-1"
        surface="findings_page"
        onRequestClose={jest.fn()}
        navigation={{
          hasPrevious: false,
          hasNext: true,
          onPrevious: jest.fn(),
          onNext,
        }}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Could not load finding",
    );
    expect(
      screen.getByRole("button", { name: "Previous finding (K)" }),
    ).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Next finding (J)" }));
    expect(onNext).toHaveBeenCalledTimes(1);
  });
});

describe("finding occurrences display", () => {
  afterEach(() => resetMockConvexQueries());

  it("renders occurrence summary and scan links when seen_count > 1", () => {
    setMockQueryResult([
      {
        occurrence_id: "occ-2",
        finding_id: "finding-1",
        chat_id: "chat-2",
        chat_title: "Weekly rescan",
        chat_deleted: false,
        message_id: "message-2",
        seen_at: 2_000,
      },
      {
        occurrence_id: "occ-1",
        finding_id: "finding-1",
        chat_id: "chat-1",
        chat_title: "Deleted chat",
        chat_deleted: true,
        message_id: "message-1",
        seen_at: 1_000,
      },
    ]);
    render(
      <FindingDetail
        finding={{
          ...finding,
          seen_count: 2,
          first_seen_at: 1_000,
          last_seen_at: 2_000,
        }}
      />,
    );

    expect(screen.getByText("Seen 2 times")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Occurrences" })).toBeVisible();
    const scanLink = screen.getByRole("link", { name: "Weekly rescan" });
    expect(scanLink).toHaveAttribute("href", "/c/chat-2#message=message-2");
    expect(screen.getByText("Deleted chat")).toBeVisible();
  });

  it("omits the occurrences section for single-occurrence findings", () => {
    render(<FindingDetail finding={{ ...finding, seen_count: 1 }} />);
    expect(
      screen.queryByRole("heading", { name: "Occurrences" }),
    ).not.toBeInTheDocument();
  });
});

describe("independent check", () => {
  const show = async (
    check: unknown,
    {
      enabled = true,
      surface = "findings_page" as const,
      record = finding,
    }: {
      enabled?: boolean;
      surface?: "findings_page" | "computer_sidebar";
      record?: FindingDetailRecord;
    } = {},
  ) => {
    let answered = false;
    (global as any).fetch = jest.fn(async (url: string) => ({
      ok: true,
      status: 200,
      json: async () => {
        if (url === "/api/finding-checks") answered = true;
        return { enabled: url === "/api/finding-checks" && enabled };
      },
    }));
    setMockQueryResult(check);
    render(
      <SWRConfig value={{ provider: () => new Map() }}>
        <FindingDetail finding={record} surface={surface} />
      </SWRConfig>,
    );
    await waitFor(() => expect(answered).toBe(true));
  };
  const section = () =>
    screen.findByRole("region", { name: "Independent check" });
  const exposures = () =>
    mockCapture.mock.calls.filter(
      ([event]) => event === "finding_independent_check_viewed",
    );
  const verdict = {
    outdated: false,
    origin: "automatic",
    started_at: 1,
    finished_at: 2,
    summary: "Account B's invoice was read by account A.",
    steps: ["Read own invoice", "Read the other invoice"],
    evidence_refs: ["/tmp/check/pair.txt"],
    limitations: ["One tenant tested"],
    unverified_assumptions: ["Accounts are unrelated"],
  };

  beforeEach(() => {
    localStorage.clear();
    mockPush.mockClear();
    mockSetInput.mockClear();
    mockCapture.mockClear();
    jest.mocked(useAuth).mockReturnValue({ user: { id: "user-1" } } as never);
  });
  afterEach(() => {
    delete (global as any).fetch;
    resetMockConvexQueries();
    jest.mocked(useAuth).mockReturnValue({ user: null } as never);
  });

  it.each([
    ["confirmed", "Confirmed by independent check"],
    ["refuted", "Refuted by independent check"],
    ["inconclusive", "Inconclusive"],
  ])("shows what a %s check found and its limits", async (status, label) => {
    await show({ ...verdict, status });
    const region = await section();
    expect(within(region).getByText(label)).toBeVisible();
    for (const text of [
      verdict.summary,
      ...verdict.steps,
      ...verdict.evidence_refs,
      ...verdict.limitations,
      ...verdict.unverified_assumptions,
    ])
      expect(within(region).getByText(text)).toBeVisible();
    expect(exposures()).toEqual([
      [
        "finding_independent_check_viewed",
        { surface: "findings_page", state: status },
      ],
    ]);
  });

  it("shows a running check without offering another", async () => {
    await show({ status: "checking", outdated: false, origin: "automatic" });
    const region = await section();
    expect(within(region).getByText("Checking")).toBeVisible();
    expect(within(region).queryByRole("button")).toBeNull();
  });

  it.each([
    [{ status: "not_checked", outdated: false }, "Check independently"],
    [
      {
        status: "not_checked",
        outdated: false,
        origin: "automatic",
        reason: "spend_cap",
      },
      "Check again",
    ],
  ])("offers a check when there is no result: %j", async (check, action) => {
    await show(check);
    const region = await section();
    expect(within(region).getByText("Not checked")).toBeVisible();
    const button = within(region).getByRole("button", { name: action });
    expect(button).toBeEnabled();
    if ("reason" in check) expect(region).toHaveTextContent(/spending limit/);
    // Reason codes are never shown as they are stored.
    expect(region).not.toHaveTextContent("spend_cap");
    fireEvent.click(button);
    expect(getDraftContentById("chat-1")).toContain(
      'check_finding_independently with finding_id "finding-1"',
    );
    expect(mockPush).toHaveBeenCalledWith("/c/chat-1");
    expect(mockSetInput).not.toHaveBeenCalled();
  });

  it("marks an old verdict Outdated instead of repeating it as current", async () => {
    await show({ ...verdict, status: "confirmed", outdated: true });
    const region = await section();
    expect(within(region).getByText("Outdated")).toBeVisible();
    expect(
      within(region).queryByText("Confirmed by independent check"),
    ).toBeNull();
    expect(
      within(region).getByRole("button", { name: "Check again" }),
    ).toBeEnabled();
  });

  it.each([
    [{ ...verdict, status: "confirmed" }, /had confirmed the finding/],
    [{ ...verdict, status: "refuted" }, /had refuted the finding/],
    [{ ...verdict, status: "inconclusive" }, /had been inconclusive/],
    [
      { status: "not_checked", origin: "automatic", reason: "finding_changed" },
      /edited after this check started\./,
    ],
  ])("says what an outdated check had found: %j", async (check, text) => {
    await show({ ...check, outdated: true });
    const region = await section();
    expect(region).toHaveTextContent(text);
    // Nothing below to refer to when the check had no result.
    if (check.status === "not_checked")
      expect(region).not.toHaveTextContent(/below/);
  });

  it("leaves a refuted finding open and lets the user close it as a false positive", async () => {
    const mutation = useMutation({} as any) as jest.Mock;
    mutation.mockClear();
    await show({ ...verdict, status: "refuted" });
    const region = await section();
    expect(screen.queryByText(/^Closed/)).toBeNull();
    expect(mutation).not.toHaveBeenCalled();
    fireEvent.click(
      within(region).getByRole("button", {
        name: "Close as false positive…",
      }),
    );
    const dialog = screen.getByRole("dialog", { name: "Close finding" });
    expect(mutation).not.toHaveBeenCalled();
    expect(
      within(dialog).getByRole("radio", { name: "False positive" }),
    ).toBeChecked();
    // Nothing is closed until the user explains and submits.
    expect(
      within(dialog).getByRole("button", { name: "Close finding" }),
    ).toBeDisabled();
  });

  it("changes nothing with the flag off", async () => {
    await show({ ...verdict, status: "refuted" }, { enabled: false });
    expect(screen.queryByText(/independent check/i)).toBeNull();
    await openMore();
    expect(
      screen.getByRole("menuitem", { name: "Verify with Agent" }),
    ).toBeVisible();
    expect(exposures()).toEqual([]);
  });

  it("shows nothing for a severity that is never checked", async () => {
    await show(
      { status: "not_checked", outdated: false },
      { record: { ...finding, severity: "medium" } },
    );
    expect(screen.queryByText("Not checked")).toBeNull();
    expect(exposures()).toEqual([]);
  });

  it("shows nothing for a closed finding with no prior check, but keeps a prior verdict", async () => {
    await show(
      { status: "not_checked", outdated: false },
      { record: { ...finding, status: "closed" } },
    );
    expect(
      screen.queryByRole("region", { name: "Independent check" }),
    ).toBeNull();
    expect(exposures()).toEqual([]);

    await show(
      { ...verdict, status: "confirmed" },
      { record: { ...finding, status: "closed" } },
    );
    const region = await section();
    expect(
      within(region).getByText("Confirmed by independent check"),
    ).toBeVisible();
  });

  it("does not offer Check again on a closed finding with an outdated check", async () => {
    await show(
      { ...verdict, status: "confirmed", outdated: true },
      { record: { ...finding, status: "closed" } },
    );
    const region = await section();
    expect(within(region).getByText("Outdated")).toBeVisible();
    expect(
      within(region).queryByRole("button", { name: "Check again" }),
    ).toBeNull();
  });

  it("does not describe a closed refuted finding as open", async () => {
    await show(
      { ...verdict, status: "refuted" },
      { record: { ...finding, status: "closed" } },
    );
    const closedRefuted = await section();
    expect(
      within(closedRefuted).getByText("Refuted by independent check"),
    ).toBeVisible();
    expect(closedRefuted).not.toHaveTextContent(/stays open/i);
  });

  it("keeps the finding readable when the check cannot be loaded", async () => {
    await show(new Error("backend is older"));
    expect(screen.getByText(finding.impact)).toBeVisible();
    expect(screen.queryByText("Not checked")).toBeNull();
  });
});
