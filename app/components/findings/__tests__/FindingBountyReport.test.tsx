import "@testing-library/jest-dom";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SWRConfig } from "swr";
import { useAuth } from "@workos-inc/authkit-nextjs/components";
import { toast } from "sonner";
import { downloadFile } from "@/lib/utils/file-download";
import type { BountyCheck } from "@/lib/findings/bounty-report";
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
  confidence: "low",
  steps: [2],
  keepAvailable: true,
};
const password = {
  id: "secret-2",
  kind: "Password",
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
  latest: () => Reply;
  version: (n: number) => Reply;
  markdown: () => Reply;
  decide: (body: Record<string, unknown>) => Reply;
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
      const answer =
        init?.method === "POST"
          ? server.decide(JSON.parse(String(init.body)))
          : params.get("format") === "markdown"
            ? server.markdown()
            : params.has("version")
              ? server.version(Number(params.get("version")))
              : server.latest();
      return {
        ok: answer.status < 300,
        status: answer.status,
        json: async () => answer.body,
        text: async () => answer.text ?? "",
      } as Response;
    },
  ) as typeof fetch;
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
  expect(within(panel).getByText("Bearer token")).toBeVisible();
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

it("shows the server's checks when a download is refused as blocked", async () => {
  server.latest = () => reply(200, exportable(2));
  server.markdown = () =>
    reply(409, {
      error: "blocked",
      message: "Resolve the blocking checks first.",
      checks: checks(undecided),
    });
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
  expect(checksPanel()).toHaveTextContent(undecided.message);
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
