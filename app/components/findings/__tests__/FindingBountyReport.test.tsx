import "@testing-library/jest-dom";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SWRConfig } from "swr";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { toast } from "sonner";
import { downloadFile } from "@/lib/utils/file-download";
import type {
  BountyCheck,
  BountyReportSections,
} from "@/lib/findings/bounty-report";
import { FindingBountyReport } from "../FindingBountyReport";

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));
jest.mock("@/lib/utils/file-download", () => ({
  downloadFile: jest.fn(),
}));

type Reply = { status: number; body?: unknown; text?: string };
const reply = (status: number, body?: unknown): Reply => ({ status, body });

const checks = (secrets: BountyCheck): BountyCheck[] => [
  {
    id: "scope",
    status: "warn",
    message: "Scope not checked: confirm the asset is in scope.",
  },
  { id: "steps", status: "warn", message: "Step 2 is reconstructed." },
  { id: "control", status: "pass", message: "Negative control in step 3." },
  secrets,
  { id: "cvss", status: "pass", message: "Every metric cites a step." },
];
const undecided: BountyCheck = {
  id: "secrets",
  status: "block",
  message: "Possible secret in step 2: choose Redact or Keep.",
};
const resolved: BountyCheck = {
  id: "secrets",
  status: "pass",
  message: "1 secret redacted.",
};
const token = {
  id: "secret-1",
  kind: "Bearer token",
  placeholder: "<REDACTED_SECRET_1>",
  confidence: "low",
  steps: [2],
  keepAvailable: true,
};
const password = {
  id: "secret-2",
  kind: "Password",
  placeholder: "<REDACTED_SECRET_2>",
  confidence: "high",
  steps: [1],
  keepAvailable: false,
};

const view = (version: number, overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  version,
  versions: [version],
  createdAt: 1,
  markdown: `# IDOR on invoices, version ${version}`,
  checks: checks(undecided),
  canExport: false,
  secrets: [token, password],
  ...overrides,
});
const exportable = (version: number, overrides: Record<string, unknown> = {}) =>
  view(version, {
    checks: checks(resolved),
    canExport: true,
    secrets: [{ ...token, decision: "redact" }, password],
    ...overrides,
  });

/** Answers by request; `latest` and `versions` may change between calls. */
let server: {
  latest: () => Reply | Promise<Reply>;
  version: (n: number) => Reply | Promise<Reply>;
  markdown: () => Reply | Promise<Reply>;
  decide: (body: Record<string, unknown>) => Reply | Promise<Reply>;
};
const requests: Array<{ url: string; init?: RequestInit }> = [];

beforeEach(() => {
  jest.clearAllMocks();
  requests.length = 0;
  jest.mocked(useAuth).mockReturnValue({ user: { id: "user-1" } } as never);
  server = {
    latest: () => reply(200, view(2)),
    version: (n) => reply(200, view(n)),
    markdown: () => ({ status: 200, text: "# exported" }),
    decide: () => reply(500, {}),
  };
  global.fetch = jest.fn(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      requests.push({ url, init });
      const params = new URL(url, "http://localhost").searchParams;
      const markdown = params.get("format") === "markdown";
      const answer = await (init?.method === "POST"
        ? server.decide(JSON.parse(String(init.body)))
        : markdown
          ? server.markdown()
          : params.has("version")
            ? server.version(Number(params.get("version")))
            : server.latest());
      return {
        ok: answer.status < 300,
        status: answer.status,
        headers: new Headers({
          "Content-Type":
            markdown && answer.text !== undefined
              ? "text/markdown; charset=utf-8"
              : "application/json",
        }),
        json: async () => answer.body,
        text: async () => answer.text ?? "",
      } as Response;
    },
  ) as typeof fetch;
});

const tree = (version?: number) => (
  <SWRConfig
    value={{
      provider: () => cache,
      dedupingInterval: 0,
      focusThrottleInterval: 0,
    }}
  >
    <FindingBountyReport findingId="finding-1" version={version} />
  </SWRConfig>
);
let cache = new Map();
beforeEach(() => {
  cache = new Map();
});

const renderReport = (version?: number) =>
  render(
    <SWRConfig
      value={{
        provider: () => new Map(),
        dedupingInterval: 0,
        focusThrottleInterval: 0,
      }}
    >
      <FindingBountyReport findingId="finding-1" version={version} />
    </SWRConfig>,
  );

const copyButton = () => screen.getByRole("button", { name: /Copy Markdown/ });
const downloadButton = () =>
  screen.getByRole("button", { name: /Download \.md/ });
const checksPanel = () =>
  screen.getByRole("region", { name: "Before you submit" });

it("shows the stored report and blocks export until each low-confidence hit is decided", async () => {
  server.decide = (body) => {
    expect(body).toEqual({
      findingId: "finding-1",
      version: 2,
      secretId: "secret-1",
      decision: "keep",
    });
    return reply(
      200,
      exportable(2, { secrets: [{ ...token, decision: "keep" }, password] }),
    );
  };
  renderReport();

  expect(
    await screen.findByText("# IDOR on invoices, version 2"),
  ).toBeVisible();
  expect(screen.getByRole("link", { name: /Back to finding/ })).toHaveAttribute(
    "href",
    "/findings?finding=finding-1",
  );
  const panel = checksPanel();
  expect(panel).toHaveTextContent("2 of 5 checks pass");
  expect(panel).toHaveTextContent(
    "Choose Redact or Keep to enable Copy and Download.",
  );
  // Only the low-confidence hit asks for a decision.
  expect(within(panel).getByText("Bearer token in step 2")).toBeVisible();
  expect(within(panel).queryByText("Password")).toBeNull();
  expect(copyButton()).toBeDisabled();
  expect(downloadButton()).toBeDisabled();

  await userEvent.click(within(panel).getByRole("button", { name: "Keep" }));

  await waitFor(() => expect(copyButton()).toBeEnabled());
  expect(downloadButton()).toBeEnabled();
  expect(within(panel).getByRole("button", { name: "Keep" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  expect(panel).toHaveTextContent("3 of 5 checks pass");
});

it("keeps a kept value that cannot be exported blocked, with Redact as the way out", async () => {
  const unexportable: BountyCheck = {
    id: "secrets",
    status: "block",
    message:
      "The kept values cannot be exported: the report is too large. Choose Redact for a kept value.",
  };
  server.latest = () =>
    reply(
      200,
      view(2, {
        checks: checks(unexportable),
        secrets: [{ ...token, decision: "keep" }, password],
      }),
    );
  server.decide = (body) =>
    body.decision === "redact" ? reply(200, exportable(2)) : reply(500, {});
  renderReport();

  const panel = await screen.findByRole("region", {
    name: "Before you submit",
  });
  expect(panel).toHaveTextContent(unexportable.message);
  expect(copyButton()).toBeDisabled();
  expect(downloadButton()).toBeDisabled();

  await userEvent.click(within(panel).getByRole("button", { name: "Redact" }));
  await waitFor(() => expect(downloadButton()).toBeEnabled());
});

it("offers only Redact when the finding no longer holds a kept value", async () => {
  server.latest = () =>
    reply(
      200,
      view(2, {
        secrets: [{ ...token, decision: "keep", keepAvailable: false }],
      }),
    );
  renderReport();

  const panel = await screen.findByRole("region", {
    name: "Before you submit",
  });
  expect(panel).toHaveTextContent("Kept value changed");
  expect(panel).toHaveTextContent("it can only be redacted");
  expect(within(panel).getByRole("button", { name: "Keep" })).toBeDisabled();
  expect(within(panel).getByRole("button", { name: "Redact" })).toBeEnabled();
  expect(copyButton()).toBeDisabled();
});

it("copies and downloads the server's export, with kept values restored", async () => {
  server.latest = () => reply(200, exportable(2));
  server.markdown = () => ({ status: 200, text: "# exported with value" });
  const writeText = jest.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  jest.mocked(downloadFile).mockImplementation(async ({ content }) => {
    expect(typeof content === "function" ? await content() : content).toBe(
      "# exported with value",
    );
    return { outcome: "success" };
  });
  renderReport();

  await waitFor(() => expect(copyButton()).toBeEnabled());
  await userEvent.click(copyButton());
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith("# exported with value"),
  );
  expect(toast.success).toHaveBeenCalledWith("Report copied as Markdown.");

  await userEvent.click(downloadButton());
  await waitFor(() => expect(downloadFile).toHaveBeenCalledTimes(1));
  expect(jest.mocked(downloadFile).mock.calls[0][0]).toMatchObject({
    filename: "bug-bounty-report-v2.md",
    mimeType: "text/markdown",
  });
  const exports = requests.filter(({ url }) => url.includes("format=markdown"));
  expect(exports).toHaveLength(2);
  for (const { url } of exports) expect(url).toContain("version=2");
});

it("reads the version again after a blocked download, so Keep matches the server", async () => {
  // Kept, and exportable when the page loaded; the finding changes after.
  server.latest = () =>
    reply(
      200,
      exportable(2, { secrets: [{ ...token, decision: "keep" }, password] }),
    );
  server.markdown = () => {
    server.latest = () =>
      reply(
        200,
        view(2, {
          secrets: [
            { ...token, decision: "keep", keepAvailable: false },
            password,
          ],
        }),
      );
    return reply(409, {
      error: "blocked",
      message: "Resolve the blocking checks first.",
      checks: checks(undecided),
    });
  };
  jest.mocked(downloadFile).mockImplementation(async ({ content }) => {
    if (typeof content === "function") await content();
    return { outcome: "success" };
  });
  renderReport();

  await waitFor(() => expect(downloadButton()).toBeEnabled());
  await userEvent.click(downloadButton());

  await waitFor(() => expect(downloadButton()).toBeDisabled());
  expect(toast.error).toHaveBeenCalledWith(
    "Resolve the blocking checks first.",
  );
  const panel = checksPanel();
  expect(panel).toHaveTextContent(undecided.message);
  await waitFor(() => expect(panel).toHaveTextContent("Kept value changed"));
  expect(within(panel).getByRole("button", { name: "Keep" })).toBeDisabled();
  expect(downloadButton()).toBeDisabled();
});

it("explains a missing report, the rollout being off, and a failed read", async () => {
  server.latest = () =>
    reply(404, { error: "not_found", message: "No report for this finding." });
  const { unmount } = renderReport();
  expect(await screen.findByText("No report yet")).toBeVisible();
  expect(
    screen.getByText(/Ask the Agent in this finding's task/),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: /Copy Markdown/ })).toBeNull();
  unmount();

  server.latest = () => reply(200, { enabled: false });
  const second = renderReport();
  expect(
    await screen.findByText("Bug bounty reports are not available"),
  ).toBeVisible();
  second.unmount();

  server.latest = () =>
    reply(503, { message: "The report is unavailable right now." });
  renderReport();
  expect(
    await screen.findByText("The report could not be loaded"),
  ).toBeVisible();
  server.latest = () => reply(200, view(2));
  await userEvent.click(screen.getByRole("button", { name: /Try again/ }));
  expect(
    await screen.findByText("# IDOR on invoices, version 2"),
  ).toBeVisible();
});

it("keeps the version it shows when a newer one is saved, and offers the newer one", async () => {
  server.latest = () => reply(200, view(3));
  renderReport(2);

  expect(
    await screen.findByText("# IDOR on invoices, version 2"),
  ).toBeVisible();
  const banner = await screen.findByRole("status");
  expect(banner).toHaveTextContent("A newer version (version 3) exists");

  await userEvent.click(
    within(banner).getByRole("button", { name: "View latest" }),
  );
  expect(
    await screen.findByText("# IDOR on invoices, version 3"),
  ).toBeVisible();
  expect(screen.queryByText(/A newer version/)).toBeNull();
});

it("pins the first version shown, so a refresh does not swap the report under a decision", async () => {
  renderReport();
  expect(
    await screen.findByText("# IDOR on invoices, version 2"),
  ).toBeVisible();

  server.latest = () => reply(200, view(3));
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(
    await screen.findByText(/A newer version \(version 3\) exists/),
  ).toBeVisible();
  expect(screen.getByText("# IDOR on invoices, version 2")).toBeVisible();
});

it("keeps the pinned report and its actions on screen while that version loads", async () => {
  renderReport();
  expect(
    await screen.findByText("# IDOR on invoices, version 2"),
  ).toBeVisible();

  // Version 2 is no longer the latest, and its own read has not answered.
  server.version = () => new Promise(() => {});
  server.latest = () => reply(200, view(3));
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(
    await screen.findByText(/A newer version \(version 3\) exists/),
  ).toBeVisible();
  expect(screen.getByText("# IDOR on invoices, version 2")).toBeVisible();
  expect(downloadButton()).toBeInTheDocument();
});

it("reloads the latest version when a decision targets one that was replaced", async () => {
  server.decide = () =>
    reply(404, { error: "not_found", message: "No such report version." });
  renderReport();
  const panel = await screen.findByRole("region", {
    name: "Before you submit",
  });

  server.latest = () => reply(200, view(3));
  server.version = (n) =>
    n === 2
      ? reply(404, { error: "not_found", message: "Gone." })
      : reply(200, view(n));
  await userEvent.click(within(panel).getByRole("button", { name: "Redact" }));

  expect(
    await screen.findByText("# IDOR on invoices, version 3"),
  ).toBeVisible();
  expect(toast.error).toHaveBeenCalledWith(
    "This version was replaced. Showing the latest one.",
  );
  expect(screen.queryByText(/A newer version/)).toBeNull();
});

it("says so when an old version asked for is no longer kept", async () => {
  server.version = () => reply(404, { error: "not_found", message: "Gone." });
  renderReport(1);
  expect(await screen.findByText("Version 1 is no longer kept")).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "View latest" }));
  expect(
    await screen.findByText("# IDOR on invoices, version 2"),
  ).toBeVisible();
});

const sections: BountyReportSections = {
  title: "IDOR in draft API lets any user read another user's draft",
  asset: "https://app.example.com/api/v2/drafts/{id}",
  cwe: { id: 639, name: "Authorization Bypass Through User-Controlled Key" },
  cvss40: {
    score: 5.3,
    severity: "Medium",
    vector: "CVSS:4.0/AV:N/AC:L/AT:N/PR:L/UI:N/VC:L/VI:L/VA:N/SC:N/SI:N/SA:N",
  },
  cvss31: {
    score: 5.4,
    severity: "Medium",
    vector: "CVSS:3.1/AV:N/AC:L/PR:L/UI:N/S:U/C:L/I:L/A:N",
  },
  basis: [
    { metric: "AV", value: "Network", kind: "evidence", steps: [2] },
    {
      metric: "AT",
      value: "None",
      kind: "assumption",
      steps: [],
      note: "No precondition observed",
    },
  ],
  impact: "Any logged-in user can read any other user's draft.",
  accounts: [
    { name: "User A", role: "Attacker", session: "<USER_A_SESSION>" },
    { name: "User B", role: "Owns the data" },
  ],
  steps: [
    {
      number: 1,
      kind: "exploit",
      action: "Read User B's draft.",
      actor: "User A",
      provenance: "reconstructed",
      request: {
        raw: "GET /api/v2/drafts/10482 HTTP/1.1\nHost: app.example.com\nX-Build: <REDACTED_HIGH_ENTROPY_1>\n\n",
        curl: "curl -i -s -g --path-as-is -X 'GET' 'https://app.example.com/api/v2/drafts/10482'",
      },
      response: 'HTTP/1.1 200 OK\n\n{"owner":"userB"}',
    },
    {
      number: 2,
      kind: "control",
      action: "List User A's own drafts.",
      provenance: "captured",
      request: {
        raw: "GET /api/v2/drafts HTTP/1.1\nHost: app.example.com\n\n",
        curl: "curl -i -s -g --path-as-is -X 'GET' 'https://app.example.com/api/v2/drafts'",
      },
    },
  ],
};

it("lays out a report with sections as the preview, not as Markdown", async () => {
  server.latest = () => reply(200, exportable(2, { sections }));
  const writeText = jest.fn(async () => {});
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
  });
  renderReport();

  const report = await screen.findByRole("article", {
    name: "Bug bounty report, version 2",
  });
  expect(
    within(report).getByRole("heading", { name: sections.title }),
  ).toBeVisible();
  expect(within(report).queryByText(/^# IDOR/)).toBeNull();
  expect(report).toHaveTextContent(
    "CWE-639 · Authorization Bypass Through User-Controlled Key",
  );
  expect(report).toHaveTextContent(sections.cvss40.vector);
  expect(report).toHaveTextContent(sections.cvss31!.vector);
  expect(report).toHaveTextContent("Scope not checked");
  // The basis states evidence by step and an assumption by its reason.
  const basis = within(report).getAllByRole("table");
  expect(basis[0]).toHaveTextContent("AVNetworkEvidenceStep 2");
  expect(basis[1]).toHaveTextContent(
    "ATNoneAssumptionNo precondition observed",
  );
  expect(report).toHaveTextContent("User A · Attacker<USER_A_SESSION>");
  expect(report).toHaveTextContent(
    "User B · Owns the dataSession not recorded",
  );

  const steps = within(
    within(report).getByRole("list", { name: "Steps to reproduce" }),
  ).getAllByRole("listitem");
  expect(steps).toHaveLength(2);
  expect(steps[0]).toHaveTextContent("Reconstructed");
  expect(steps[0]).toHaveTextContent("As User A: Read User B's draft.");
  expect(steps[0]).toHaveTextContent(
    "not captured: check it before submitting",
  );
  expect(steps[1]).toHaveTextContent("Control");
  expect(steps[1]).toHaveTextContent("Capture file saved");
  // Placeholders are marked so a reader sees what was removed.
  expect(within(report).getByText("<REDACTED_HIGH_ENTROPY_1>").tagName).toBe(
    "MARK",
  );

  const [firstTabs] = within(report).getAllByRole("tablist");
  const panel = () =>
    within(steps[0]).getAllByRole("tabpanel")[0] as HTMLElement;
  expect(panel()).toHaveTextContent("GET /api/v2/drafts/10482 HTTP/1.1");
  await userEvent.click(
    within(steps[0]).getByRole("button", { name: "Copy for Burp" }),
  );
  expect(writeText).toHaveBeenCalledWith(sections.steps[0].request!.raw);
  await userEvent.click(within(firstTabs).getByRole("tab", { name: "curl" }));
  expect(panel()).toHaveTextContent("curl -i -s -g --path-as-is");
  await userEvent.click(
    within(steps[0]).getByRole("button", { name: "Copy curl" }),
  );
  expect(writeText).toHaveBeenLastCalledWith(sections.steps[0].request!.curl);
});

it("marks the Agent's own placeholders and shows backtick spans as code", async () => {
  const withProse: BountyReportSections = {
    ...sections,
    title: "IDOR in `GET /api/v2/drafts/{id}` as <ALICE_SESSION>",
    impact: "Reads drafts with <ALICE_SESSION>; ``x`` and `odd stay literal.",
    steps: [
      {
        ...sections.steps[0],
        action: "Send `X-Build: <REDACTED_HIGH_ENTROPY_1>` as <ALICE_SESSION>.",
        response: "HTTP/1.1 200 OK\n\n<HTML><BODY>ok</BODY></HTML>",
      },
      sections.steps[1],
    ],
  };
  server.latest = () => reply(200, exportable(2, { sections: withProse }));
  renderReport();

  const report = await screen.findByRole("article", {
    name: "Bug bounty report, version 2",
  });
  const heading = within(report).getByRole("heading", { level: 2 });
  expect(heading.querySelector("code")).toHaveTextContent(
    "GET /api/v2/drafts/{id}",
  );
  const marks = [...report.querySelectorAll("mark")].map((mark) => [
    mark.textContent,
    mark.getAttribute("title"),
  ]);
  // Title, impact and action each name <ALICE_SESSION>; the action's code
  // span keeps its redaction mark; the account card has its own placeholder.
  expect(marks.filter(([text]) => text === "<ALICE_SESSION>")).toEqual(
    Array(3).fill(["<ALICE_SESSION>", "Placeholder"]),
  );
  expect(marks).toContainEqual([
    "<REDACTED_HIGH_ENTROPY_1>",
    "Redaction placeholder",
  ]);
  expect(marks).toContainEqual(["<USER_A_SESSION>", "Placeholder"]);
  // HTML in a response body is not taken for a placeholder.
  expect(marks.map(([text]) => text)).not.toContain("<HTML>");
  const step = within(
    within(report).getByRole("list", { name: "Steps to reproduce" }),
  ).getAllByRole("listitem")[0];
  const code = step.querySelector("p code")!;
  expect(code).toHaveTextContent("X-Build: <REDACTED_HIGH_ENTROPY_1>");
  expect(code.querySelector("mark")).not.toBeNull();
  // A doubled or unmatched backtick stays literal.
  expect(report).toHaveTextContent("``x`` and `odd stay literal.");
  expect(report.querySelectorAll("dd code")).toHaveLength(0);
});

it("puts a blocking hit first, then warnings, then passing checks", async () => {
  renderReport();
  const panel = await screen.findByRole("region", {
    name: "Before you submit",
  });
  const text = panel.textContent ?? "";
  const order = [
    "Bearer token in step 2",
    "Scope not checked",
    "Requests to check",
    "Control step included",
    "CVSS basis complete",
  ].map((title) => text.indexOf(title));
  expect(order.every((index) => index >= 0)).toBe(true);
  expect([...order].sort((a, b) => a - b)).toEqual(order);
  // Below the wide layout the passing checks fold into one row.
  const toggle = within(panel).getByRole("button", { name: "Show" });
  expect(toggle).toHaveAttribute("aria-expanded", "false");
  expect(within(panel).getByTestId("bounty-passing-summary")).toHaveTextContent(
    "Control step included and CVSS basis complete",
  );
  await userEvent.click(toggle);
  expect(within(panel).getByRole("button", { name: "Hide" })).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  // Expanded, the list replaces the folded summary.
  expect(within(panel).queryByTestId("bounty-passing-summary")).toBeNull();
});

it("names a hit's kind in words and calls location 0 the summary", async () => {
  server.latest = () =>
    reply(
      200,
      view(2, {
        secrets: [
          {
            id: "high_entropy-1",
            kind: "high_entropy",
            placeholder: "<REDACTED_HIGH_ENTROPY_1>",
            confidence: "low",
            steps: [0, 2],
            keepAvailable: true,
          },
          {
            id: "credential-1",
            kind: "credential",
            placeholder: "<REDACTED_CREDENTIAL_1>",
            confidence: "low",
            steps: [0],
            keepAvailable: true,
            decision: "redact",
          },
        ],
      }),
    );
  renderReport();

  const panel = await screen.findByRole("region", {
    name: "Before you submit",
  });
  expect(
    within(panel).getByText("Random-looking value in the summary and step 2"),
  ).toBeVisible();
  expect(within(panel).getByText("Credential in the summary")).toBeVisible();
  expect(panel).not.toHaveTextContent("high_entropy");
  expect(panel).not.toHaveTextContent("step 0");
});

it("tells apart two values found in the same steps, before and after a choice", async () => {
  const hit = (n: number, decision?: string) => ({
    id: `high_entropy-${n}`,
    kind: "high_entropy",
    placeholder: `<REDACTED_HIGH_ENTROPY_${n}>`,
    confidence: "low",
    steps: [2, 3],
    keepAvailable: true,
    ...(decision && { decision }),
  });
  server.latest = () => reply(200, view(2, { secrets: [hit(1), hit(2)] }));
  server.decide = ({ secretId, decision }) => {
    expect([secretId, decision]).toEqual(["high_entropy-2", "keep"]);
    return reply(200, view(2, { secrets: [hit(1), hit(2, "keep")] }));
  };
  renderReport();

  const panel = await screen.findByRole("region", {
    name: "Before you submit",
  });
  const label = "Random-looking value in steps 2, 3";
  const choice = (n: number) =>
    within(panel).getByRole("group", {
      name: `${label}, <REDACTED_HIGH_ENTROPY_${n}>`,
    });
  const row = (n: number) => choice(n).closest("li")!;
  for (const n of [1, 2]) {
    expect(row(n)).toHaveTextContent(label);
    expect(
      within(row(n)).getByText(`<REDACTED_HIGH_ENTROPY_${n}>`),
    ).toBeVisible();
  }

  await userEvent.click(
    within(choice(2)).getByRole("button", { name: "Keep" }),
  );
  await waitFor(() => expect(row(2)).toHaveTextContent("Kept"));
  expect(within(row(2)).getByText("<REDACTED_HIGH_ENTROPY_2>")).toBeVisible();
  expect(row(1)).toHaveTextContent("Choose Redact or Keep");
});

it("says why Keep is unavailable on a hit", async () => {
  server.latest = () =>
    reply(
      200,
      view(2, {
        secrets: [
          {
            ...token,
            keepAvailable: false,
            keepUnavailable: "finding_changed",
          },
          {
            ...token,
            id: "secret-3",
            placeholder: "<REDACTED_SECRET_3>",
            steps: [3],
            decision: "redact",
            keepAvailable: false,
            keepUnavailable: "not_in_finding",
          },
        ],
      }),
    );
  renderReport();

  const panel = await screen.findByRole("region", {
    name: "Before you submit",
  });
  expect(panel).toHaveTextContent(
    "Keep is unavailable: the finding no longer holds this value. Compose the report again to keep it.",
  );
  expect(panel).toHaveTextContent(
    "Keep is unavailable: this value is not in the finding, so the download cannot restore it. Add it to the finding and compose the report again to keep it.",
  );
  expect(panel).toHaveTextContent("Choose Redact to enable Copy and Download.");
  for (const keep of within(panel).getAllByRole("button", { name: "Keep" }))
    expect(keep).toBeDisabled();
});

it("keeps decided hits and the blocking reason visible while another hit is undecided", async () => {
  const apiKey = {
    id: "secret-3",
    kind: "API key",
    placeholder: "<REDACTED_SECRET_3>",
    confidence: "low",
    steps: [3],
    keepAvailable: true,
    decision: "keep",
  };
  const unexportable: BountyCheck = {
    id: "secrets",
    status: "block",
    message:
      "The kept values cannot be exported: the report is too large. Choose Redact for a kept value.",
  };
  server.latest = () =>
    reply(
      200,
      view(2, {
        checks: checks(unexportable),
        secrets: [token, apiKey, password],
      }),
    );
  renderReport();

  const panel = await screen.findByRole("region", {
    name: "Before you submit",
  });
  expect(panel).toHaveTextContent(unexportable.message);
  expect(within(panel).getByText("Bearer token in step 2")).toBeVisible();
  expect(within(panel).getByText("API key in step 3")).toBeVisible();
  expect(panel).toHaveTextContent("API key in step 3Kept");
  expect(within(panel).getAllByRole("button", { name: "Redact" })).toHaveLength(
    2,
  );
});

it("reports a blocked copy, with no unhandled rejection, when the clipboard refuses first", async () => {
  const unhandled = jest.fn();
  process.on("unhandledRejection", unhandled);
  class TestClipboardItem {
    constructor(readonly items: Record<string, Promise<Blob>>) {}
  }
  const originalItem = (globalThis as { ClipboardItem?: unknown })
    .ClipboardItem;
  (globalThis as { ClipboardItem?: unknown }).ClipboardItem = TestClipboardItem;
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      write: jest.fn(async () => {
        throw new DOMException("Document is not focused.", "NotAllowedError");
      }),
    },
  });
  server.latest = () => reply(200, exportable(2));
  server.markdown = () =>
    new Promise((resolve) =>
      setTimeout(
        () =>
          resolve(
            reply(409, {
              error: "blocked",
              message: "Resolve the blocking checks first.",
              checks: checks(undecided),
            }),
          ),
        20,
      ),
    );
  try {
    renderReport();
    await waitFor(() => expect(copyButton()).toBeEnabled());
    await userEvent.click(copyButton());

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Resolve the blocking checks first.",
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(unhandled).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalledWith("Could not copy the report.");
  } finally {
    process.off("unhandledRejection", unhandled);
    (globalThis as { ClipboardItem?: unknown }).ClipboardItem = originalItem;
  }
});

it("pins the version again when ?version= changes for the same finding", async () => {
  server.latest = () => reply(200, view(3));
  const { rerender } = render(tree(2));
  expect(
    await screen.findByText("# IDOR on invoices, version 2"),
  ).toBeVisible();

  rerender(tree(1));
  expect(
    await screen.findByText("# IDOR on invoices, version 1"),
  ).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent(
    "A newer version (version 3) exists",
  );
});

it("never stores a decision on an older version as the latest one", async () => {
  let finish!: (value: Reply) => void;
  server.decide = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  renderReport();
  const panel = await screen.findByRole("region", {
    name: "Before you submit",
  });
  await userEvent.click(within(panel).getByRole("button", { name: "Keep" }));

  // A newer version is saved while the decision on version 2 is in flight.
  server.latest = () => reply(200, view(3));
  await act(async () => {
    window.dispatchEvent(new Event("focus"));
  });
  expect(
    await screen.findByText(/A newer version \(version 3\) exists/),
  ).toBeVisible();

  await act(async () =>
    finish(
      reply(
        200,
        exportable(2, { secrets: [{ ...token, decision: "keep" }, password] }),
      ),
    ),
  );
  await waitFor(() => expect(downloadButton()).toBeEnabled());
  expect(screen.getByText("# IDOR on invoices, version 2")).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent(
    "A newer version (version 3) exists",
  );
});

describe("a report whose finding was checked independently", () => {
  const independentCheck = {
    refuted: true,
    markdown: "Refuted by independent check. The control returned the same.",
  };
  const writeText = jest.fn(async (_text: string) => {});
  beforeEach(() => {
    writeText.mockClear();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText },
    });
    server.latest = () => reply(200, exportable(2, { independentCheck }));
  });

  it("shows the result and copies a refuted finding only after a warning", async () => {
    renderReport();
    expect(await screen.findByText(independentCheck.markdown)).toBeVisible();
    await userEvent.click(copyButton());
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(/refuted/);
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(requests.some(({ url }) => url.includes("markdown"))).toBe(false);
    expect(writeText).not.toHaveBeenCalled();

    await userEvent.click(copyButton());
    await userEvent.click(
      await screen.findByRole("button", { name: "Copy anyway" }),
    );
    await waitFor(() => expect(writeText).toHaveBeenCalledWith("# exported"));
    expect(requests.at(-1)!.url).toContain("confirmRefuted=1");
  });

  it("asks when the server knows of a refutation the page has not loaded", async () => {
    server.latest = () => reply(200, exportable(2));
    server.markdown = () =>
      requests.at(-1)!.url.includes("confirmRefuted=1")
        ? { status: 200, text: "# exported" }
        : reply(409, { error: "refuted", message: "Confirm first." });
    jest.mocked(downloadFile).mockImplementation(async ({ content }) => {
      await (content as () => Promise<string>)();
      return { outcome: "success" };
    });
    renderReport();
    await waitFor(() => expect(downloadButton()).toBeEnabled());
    await userEvent.click(downloadButton());
    await userEvent.click(
      await screen.findByRole("button", { name: "Download anyway" }),
    );
    await waitFor(() => expect(downloadFile).toHaveBeenCalledTimes(2));
    expect(requests.at(-1)!.url).toContain("confirmRefuted=1");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("clears a pending export confirmation when navigating to another version", async () => {
    server.version = (v) => reply(200, exportable(v));
    const tree = (version?: number) => (
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <FindingBountyReport findingId="finding-1" version={version} />
      </SWRConfig>
    );
    const { rerender } = render(tree(2));
    expect(await screen.findByText(independentCheck.markdown)).toBeVisible();
    await userEvent.click(copyButton());
    expect(await screen.findByRole("alertdialog")).toBeVisible();

    rerender(tree(1));
    expect(
      await screen.findByText("# IDOR on invoices, version 1"),
    ).toBeVisible();
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(requests.some(({ url }) => url.includes("confirmRefuted=1"))).toBe(
      false,
    );
  });

  it("ignores a stale refuted response from an older version after switching versions", async () => {
    let rejectOld!: (value: Reply) => void;
    server.latest = () => reply(200, exportable(2));
    server.version = (v) => reply(200, exportable(v));
    server.markdown = () =>
      new Promise((resolve) => {
        rejectOld = resolve;
      });
    const tree = (version?: number) => (
      <SWRConfig value={{ provider: () => new Map(), dedupingInterval: 0 }}>
        <FindingBountyReport findingId="finding-1" version={version} />
      </SWRConfig>
    );
    const { rerender } = render(tree(2));
    await waitFor(() => expect(copyButton()).toBeEnabled());
    await userEvent.click(copyButton());

    rerender(tree(1));
    expect(
      await screen.findByText("# IDOR on invoices, version 1"),
    ).toBeVisible();

    await act(async () => {
      rejectOld(reply(409, { error: "refuted", message: "Confirm first." }));
    });
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("still prompts for confirmation when a refuted finding has empty check markdown", async () => {
    server.latest = () =>
      reply(
        200,
        exportable(2, { independentCheck: { refuted: true, markdown: "" } }),
      );
    renderReport();
    await waitFor(() => expect(copyButton()).toBeEnabled());
    expect(
      screen.queryByRole("heading", { name: "Independent check" }),
    ).toBeNull();
    await userEvent.click(copyButton());
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(/refuted/);
  });
});
