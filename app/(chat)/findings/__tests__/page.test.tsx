import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { getFunctionName } from "convex/server";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { toast } from "sonner";
import userEvent from "@testing-library/user-event";
import { ChatLayoutListsProvider } from "@/app/contexts/ChatLayoutLists";
import { useState } from "react";

const mockUseProjects = jest.fn();
jest.mock("@/app/hooks/useProjects", () => ({
  useProjects: (...args: unknown[]) => mockUseProjects(...args),
}));
// Keeps only the path into the real nested Close finding dialog.
jest.mock("@/app/components/findings/FindingFollowupActions", () => ({
  FindingFollowupActions: ({
    onCloseFinding,
  }: {
    onCloseFinding?: () => void;
  }) =>
    onCloseFinding ? (
      <button type="button" onClick={onCloseFinding}>
        Start closing finding
      </button>
    ) : null,
}));
let mockChecksEnabled = false;
jest.mock("@/app/hooks/useFindingChecks", () => ({
  ...jest.requireActual<object>("@/app/hooks/useFindingChecks"),
  useFindingChecksEnabled: () => mockChecksEnabled,
}));
const mockUsePaginatedQuery = jest.fn();
// What the server reports for the current filters; undefined while loading.
let mockCounts: unknown;
const findingCounts = (
  active = 0,
  closed = 0,
  bySeverity: Record<string, number> = {},
  truncated = false,
) => ({
  active,
  closed,
  active_by_severity: {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    info: 0,
    ...bySeverity,
  },
  truncated,
});
const isCountsQuery = (ref: unknown, args: unknown) =>
  args !== "skip" &&
  getFunctionName(ref as never) === "findings:getFindingCounts";
const answerQuery = (ref: unknown, args: any) =>
  args?.findingId
    ? mockFinding
    : isCountsQuery(ref, args)
      ? mockCounts
      : undefined;
const mockUseQuery = jest.fn(answerQuery);
const lastCountsArgs = () =>
  mockUseQuery.mock.calls
    .filter(([ref, args]) => isCountsQuery(ref, args))
    .at(-1)?.[1];
const mockConvexQuery = jest.fn();
const mockDownloadFile = jest.fn();
const mockCapture = jest.fn();
const mockPush = jest.fn();
const mockSearchParams = new URLSearchParams();
const mockCloseSidebar = jest.fn();
const mockInitializeNewChat = jest.fn();
const mockSetChatMode = jest.fn();
const mockSetTemporaryChatsEnabled = jest.fn();

jest.mock("convex/react", () => ({
  useConvex: () => ({ query: mockConvexQuery }),
  useConvexAuth: () => ({ isLoading: false, isAuthenticated: true }),
  usePaginatedQuery: (...args: unknown[]) => mockUsePaginatedQuery(...args),
  useQuery: (...args: unknown[]) => mockUseQuery(...args),
  useQueries: (queries: Record<string, { query: unknown; args: unknown }>) =>
    Object.fromEntries(
      Object.entries(queries).map(([key, { query, args }]) => [
        key,
        mockUseQuery(query, args),
      ]),
    ),
  useMutation: () => jest.fn(),
}));

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    setChatSidebarOpen: jest.fn(),
    closeSidebar: mockCloseSidebar,
    initializeNewChat: mockInitializeNewChat,
    setChatMode: mockSetChatMode,
    setTemporaryChatsEnabled: mockSetTemporaryChatsEnabled,
  }),
}));

jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => mockSearchParams,
}));

jest.mock("@/app/hooks/useTauri", () => ({ navigateToAuth: jest.fn() }));
jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: mockCapture,
}));
jest.mock("@/lib/utils/file-download", () => ({
  downloadFile: (...args: unknown[]) => mockDownloadFile(...args),
}));

const mockFinding = {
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
  created_at: Date.now(),
  updated_at: Date.now(),
  message_id: "message-1",
  description: "Another account's invoice is readable.",
  impact: "Billing data disclosure.",
  technical_analysis: "Missing owner predicate.",
  poc_description: "Request another account's invoice.",
  poc_script_code: "curl /api/invoices/other",
  remediation_steps: "Add an owner predicate.",
  evidence: "HTTP 200 returned another account's data.",
  assumptions: "Ordinary account.",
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
};

// Radix radio groups in the nested Close finding dialog measure themselves.
Object.defineProperty(global, "ResizeObserver", {
  configurable: true,
  value: class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  },
});

const Page = require("../page").default as typeof import("../page").default;
const { FindingsListProvider } =
  require("@/app/contexts/FindingsList") as typeof import("@/app/contexts/FindingsList");

describe("FindingsPage", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUseProjects.mockReturnValue({
      results: [],
      status: "Exhausted",
      loadMore: jest.fn(),
    });
    for (const key of [...mockSearchParams.keys()]) {
      mockSearchParams.delete(key);
    }
    window.history.replaceState({}, "", "/findings");
    mockCounts = findingCounts(1, 0, { high: 1 });
    mockUseQuery.mockImplementation(answerQuery);
    mockUsePaginatedQuery.mockReturnValue({
      results: [mockFinding],
      status: "Exhausted",
      loadMore: jest.fn(),
    });
    mockConvexQuery.mockResolvedValue({
      page: [mockFinding],
      isDone: true,
      continueCursor: "",
    });
    mockDownloadFile.mockResolvedValue(undefined);
  });

  it("keeps a loaded list across Schedules without reusing it for searches", () => {
    let offline = false;
    mockUsePaginatedQuery.mockImplementation(function usePage(_query, args) {
      const [loaded] = useState(() => !offline);
      const ready =
        args !== "skip" && loaded && !(args as { search?: string }).search;
      return {
        results: ready ? [mockFinding] : [],
        status: ready ? "Exhausted" : "LoadingFirstPage",
        loadMore: jest.fn(),
      };
    });
    const findings = (
      <FindingsListProvider>
        <Page />
      </FindingsListProvider>
    );
    const view = render(findings);
    expect(screen.getByText("Confirmed IDOR")).toBeVisible();
    view.rerender(<FindingsListProvider>Schedules</FindingsListProvider>);
    offline = true;
    view.rerender(findings);
    expect(screen.getByText("Confirmed IDOR")).toBeVisible();
    expect(screen.getByText("1 active · 0 closed")).toBeVisible();
    fireEvent.change(screen.getByLabelText("Search findings"), {
      target: { value: "unrelated" },
    });
    expect(screen.queryByText("Confirmed IDOR")).toBeNull();
    expect(screen.getByText("Loading findings…")).toBeInTheDocument();
  });

  it("lists metadata and searches without a source-chat filter", async () => {
    render(<Page />);
    expect(screen.getByRole("heading", { name: "Findings" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Open navigation" })).toHaveClass(
      "md:hidden",
    );
    expect(screen.getByText("Confirmed IDOR")).toBeVisible();
    expect(screen.queryByText("/api/invoices/other")).toBeNull();
    expect(screen.getByText("7.1")).toBeVisible();
    expect(screen.getByTestId("finding-severity-dot-finding-1")).toHaveClass(
      "bg-orange-500",
    );
    expect(screen.getByText("1 active · 0 closed")).toBeVisible();
    expect(screen.queryByText("Validation Standard")).toBeNull();
    expect(screen.queryByText("Evidence + working PoC")).toBeNull();
    expect(screen.queryByText("Endpoint")).toBeNull();
    expect(screen.queryByText("Source Chat")).toBeNull();
    expect(screen.getAllByText("Status").length).toBeGreaterThan(0);
    expect(screen.getByText("Access Control / IDOR")).toBeVisible();
    expect(screen.getByText("Unreviewed")).toBeVisible();
    expect(screen.getByRole("list", { name: "Findings" })).toBeVisible();
    expect(screen.getByLabelText("Filter by category")).toBeVisible();
    expect(screen.getByLabelText("Filter by status")).toBeVisible();
    expect(screen.getByLabelText("Filter by severity")).toBeVisible();
    expect(screen.queryByLabelText("Filter by source chat")).toBeNull();
    expect(
      screen.getByRole("button", {
        name: "Export all matching findings as CSV",
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Start new scan" }),
    ).toBeVisible();

    fireEvent.change(screen.getByLabelText("Search findings"), {
      target: { value: "CWE-639" },
    });
    await waitFor(() => {
      expect(mockUsePaginatedQuery).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ search: "CWE-639" }),
        { initialNumItems: 25 },
      );
    });
    expect(screen.getByText("Best matches for “CWE-639”")).toBeVisible();
    expect(window.location.search).toBe("?q=CWE-639");

    fireEvent.change(screen.getByLabelText("Search findings"), {
      target: { value: "" },
    });
    await waitFor(() => {
      expect(window.location.search).toBe("");
    });
    expect(mockCapture).toHaveBeenCalledWith("findings_page_viewed");
  });

  it("shows the saved dismissal separately from evidence and excludes the dismissed severity from active counts", () => {
    mockCounts = findingCounts(1, 1, { low: 1 });
    mockUsePaginatedQuery.mockReturnValue({
      results: [
        {
          ...mockFinding,
          title: "Help text exposure",
          status: "closed",
          disposition: {
            label: "Dismissed",
            reason: "The fixture contains only public help text.",
          },
        },
        {
          ...mockFinding,
          finding_id: "finding-2",
          title: "Open fixture observation",
          severity: "low",
          evidence_status: "inconclusive",
        },
      ],
      status: "Exhausted",
      loadMore: jest.fn(),
    });

    render(<Page />);

    const dismissed = within(
      screen.getByRole("link", { name: /Help text exposure/ }),
    );
    expect(dismissed.getByText("Dismissed")).toBeVisible();
    expect(
      dismissed.getByText("The fixture contains only public help text."),
    ).toBeVisible();
    expect(dismissed.getByText("Not recorded")).toBeVisible();
    expect(screen.getByText("Inconclusive")).toBeVisible();
    expect(screen.getByText("1 active · 1 closed")).toBeVisible();
    const breakdown = within(
      screen.getByRole("group", { name: "Active findings by severity" }),
    );
    expect(breakdown.getByText("1 Low")).toBeVisible();
    expect(breakdown.queryByText(/High/)).toBeNull();
  });

  it("shows the server totals for the current filters, not a count of the loaded rows", async () => {
    mockCounts = findingCounts(180, 32, { critical: 7, high: 61, medium: 112 });
    mockUsePaginatedQuery.mockReturnValue({
      results: [mockFinding],
      status: "CanLoadMore",
      loadMore: jest.fn(),
    });

    render(<Page />);

    expect(screen.getByRole("heading", { name: "212 findings" })).toBeVisible();
    expect(screen.getByText("180 active · 32 closed")).toBeVisible();
    const breakdown = within(
      screen.getByRole("group", { name: "Active findings by severity" }),
    );
    expect(breakdown.getByText("7 Critical")).toBeVisible();
    expect(breakdown.getByText("61 High")).toBeVisible();
    expect(breakdown.getByText("112 Medium")).toBeVisible();
    expect(breakdown.queryByText(/Low|Info/)).toBeNull();
    expect(lastCountsArgs()).toEqual({});

    fireEvent.click(screen.getByLabelText("Filter by status"));
    fireEvent.click(screen.getByRole("option", { name: "Active" }));
    await waitFor(() => expect(lastCountsArgs()).toEqual({ status: "active" }));
  });

  it("marks every total and all five severities as a floor when the server stopped counting", async () => {
    mockCounts = findingCounts(1000, 0, { high: 1000 }, true);
    const chips = () =>
      within(
        screen.getByRole("group", { name: "Active findings by severity" }),
      );

    render(<Page />);

    expect(
      screen.getByRole("heading", { name: "1000+ findings" }),
    ).toBeVisible();
    expect(screen.getByText("1000+ active · 0+ closed")).toBeVisible();
    // A severity with none in the counted window may still be in the list.
    for (const chip of [
      "0+ Critical",
      "1000+ High",
      "0+ Medium",
      "0+ Low",
      "0+ Info",
    ])
      expect(chips().getByText(chip)).toBeVisible();

    fireEvent.click(screen.getByLabelText("Filter by status"));
    fireEvent.click(screen.getByRole("option", { name: "Active" }));
    await waitFor(() => expect(screen.getByText("1000+ active")).toBeVisible());
    expect(screen.queryByText(/\d\+? closed/)).toBeNull();
    expect(chips().getByText("0+ Critical")).toBeVisible();

    mockCounts = findingCounts(0, 1000, {}, true);
    fireEvent.click(screen.getByLabelText("Filter by status"));
    fireEvent.click(screen.getByRole("option", { name: "Closed" }));
    await waitFor(() => expect(screen.getByText("1000+ closed")).toBeVisible());
    expect(screen.queryByText(/\d\+? active/)).toBeNull();
    expect(
      screen.queryByRole("group", { name: "Active findings by severity" }),
    ).toBeNull();
  });

  it("shows only the selected status in the totals", async () => {
    mockSearchParams.set("status", "active");
    window.history.replaceState({}, "", "/findings?status=active");
    mockCounts = findingCounts(180, 0, { high: 180 });

    render(<Page />);

    expect(screen.getByText("180 active")).toBeVisible();
    expect(screen.queryByText(/\d closed/)).toBeNull();
    expect(screen.getByText("180 High")).toBeVisible();

    mockCounts = findingCounts(0, 32);
    fireEvent.click(screen.getByLabelText("Filter by status"));
    fireEvent.click(screen.getByRole("option", { name: "Closed" }));
    await waitFor(() => expect(screen.getByText("32 closed")).toBeVisible());
    expect(screen.queryByText(/\d active/)).toBeNull();
    expect(
      screen.queryByRole("group", { name: "Active findings by severity" }),
    ).toBeNull();
  });

  it("does not report no results for an empty page while more pages or the totals hold matches", () => {
    mockSearchParams.set("status", "active");
    mockSearchParams.set("sort", "severity");
    window.history.replaceState(
      {},
      "",
      "/findings?status=active&sort=severity",
    );
    mockCounts = findingCounts(3, 0, { high: 3 });
    const loadMore = jest.fn();
    const answerList = (status: string) =>
      mockUsePaginatedQuery.mockReturnValue({ results: [], status, loadMore });
    const exportAll = () =>
      screen.getByRole("button", {
        name: "Export all matching findings as CSV",
      });
    answerList("CanLoadMore");

    const { rerender } = render(<Page />);

    expect(
      screen.getByText(
        "No findings in the results loaded so far. Load more to continue.",
      ),
    ).toBeVisible();
    expect(screen.queryByText("No matching findings")).toBeNull();
    expect(screen.getByLabelText("Sort findings")).toHaveTextContent(
      "Sort: Severity",
    );
    expect(exportAll()).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Load more" }));
    expect(loadMore).toHaveBeenCalledWith(25);

    // The list has ended but the totals still count matches.
    answerList("Exhausted");
    rerender(<Page />);
    expect(screen.getByText("Updating findings…")).toBeVisible();
    expect(screen.queryByText("No matching findings")).toBeNull();
    expect(screen.getByLabelText("Sort findings")).toBeVisible();
    expect(exportAll()).toBeEnabled();

    // Nothing in the list or the totals: that is the empty state.
    mockCounts = findingCounts();
    rerender(<Page />);
    expect(screen.getByText("No matching findings")).toBeVisible();
    expect(screen.queryByLabelText("Sort findings")).toBeNull();
    expect(exportAll()).toBeDisabled();
  });

  it("does not present loaded rows as totals while the totals are loading", () => {
    mockCounts = undefined;

    render(<Page />);

    expect(screen.getByText("Confirmed IDOR")).toBeVisible();
    expect(
      screen.queryByRole("heading", { name: /\d+\+? findings?/ }),
    ).toBeNull();
    expect(screen.queryByText(/active ·/)).toBeNull();
    expect(
      screen.queryByRole("group", { name: "Active findings by severity" }),
    ).toBeNull();
  });

  it("sorts by severity on the server, keeps the choice in the URL, and leaves totals and export alone", async () => {
    render(<Page />);
    expect(screen.getByText("Newest findings first")).toBeVisible();

    fireEvent.click(screen.getByLabelText("Sort findings"));
    fireEvent.click(screen.getByRole("option", { name: "Sort: Severity" }));
    await waitFor(() =>
      expect(mockUsePaginatedQuery).toHaveBeenLastCalledWith(
        expect.anything(),
        { sort: "severity" },
        { initialNumItems: 25 },
      ),
    );
    expect(window.location.search).toBe("?sort=severity");
    expect(screen.getByText("Highest severity first")).toBeVisible();
    expect(
      screen.getByRole("link", { name: /Confirmed IDOR/ }),
    ).toHaveAttribute("href", "/findings?sort=severity&finding=finding-1");
    expect(lastCountsArgs()).toEqual({});

    fireEvent.click(
      screen.getByRole("button", {
        name: "Export all matching findings as CSV",
      }),
    );
    await waitFor(() =>
      expect(mockConvexQuery).toHaveBeenCalledWith(expect.anything(), {
        paginationOpts: { cursor: null, numItems: 25 },
      }),
    );

    // Search results are ranked by relevance, so the sort is not offered.
    fireEvent.change(screen.getByLabelText("Search findings"), {
      target: { value: "idor" },
    });
    await waitFor(() =>
      expect(window.location.search).toBe("?q=idor&sort=severity"),
    );
    expect(screen.queryByLabelText("Sort findings")).toBeNull();
    expect(screen.getByText("Best matches for “idor”")).toBeVisible();
  });

  it("does not claim severity order for a search opened with sort=severity", async () => {
    mockSearchParams.set("q", "idor");
    mockSearchParams.set("sort", "severity");
    window.history.replaceState({}, "", "/findings?q=idor&sort=severity");

    render(<Page />);

    expect(screen.getByText("Confirmed IDOR")).toBeVisible();
    expect(screen.getByText("Best matches for “idor”")).toBeVisible();
    expect(screen.queryByText("Highest severity first")).toBeNull();
    expect(screen.queryByLabelText("Sort findings")).toBeNull();
    expect(mockUsePaginatedQuery).toHaveBeenLastCalledWith(
      expect.anything(),
      { search: "idor" },
      { initialNumItems: 25 },
    );

    // The saved choice applies again once the search is cleared.
    fireEvent.change(screen.getByLabelText("Search findings"), {
      target: { value: "" },
    });
    await waitFor(() =>
      expect(mockUsePaginatedQuery).toHaveBeenLastCalledWith(
        expect.anything(),
        { sort: "severity" },
        { initialNumItems: 25 },
      ),
    );
    expect(window.location.search).toBe("?sort=severity");
    expect(screen.getByLabelText("Sort findings")).toHaveTextContent(
      "Sort: Severity",
    );
    expect(screen.getByText("Highest severity first")).toBeVisible();
  });

  it("restores the sort from the URL and returns to newest first", async () => {
    mockSearchParams.set("sort", "severity");
    window.history.replaceState({}, "", "/findings?sort=severity");

    render(<Page />);

    expect(mockUsePaginatedQuery).toHaveBeenLastCalledWith(
      expect.anything(),
      { sort: "severity" },
      { initialNumItems: 25 },
    );
    expect(screen.getByLabelText("Sort findings")).toHaveTextContent(
      "Sort: Severity",
    );

    fireEvent.click(screen.getByLabelText("Sort findings"));
    fireEvent.click(screen.getByRole("option", { name: "Sort: Newest" }));
    await waitFor(() =>
      expect(mockUsePaginatedQuery).toHaveBeenLastCalledWith(
        expect.anything(),
        {},
        { initialNumItems: 25 },
      ),
    );
    expect(window.location.search).toBe("");
  });

  it("keeps the first-run empty state and zero totals when only a sort is set", async () => {
    mockSearchParams.set("sort", "severity");
    window.history.replaceState({}, "", "/findings?sort=severity");
    mockCounts = findingCounts();
    mockUsePaginatedQuery.mockReturnValue({
      results: [],
      status: "Exhausted",
      loadMore: jest.fn(),
    });

    render(<Page />);

    // A sort is not a filter: nothing to clear, and nothing to sort yet.
    expect(screen.getByText("No findings yet")).toBeVisible();
    expect(screen.getByRole("heading", { name: "0 findings" })).toBeVisible();
    expect(screen.queryByText(/active ·/)).toBeNull();
    expect(
      screen.queryByRole("group", { name: "Active findings by severity" }),
    ).toBeNull();
    expect(screen.queryByLabelText("Sort findings")).toBeNull();

    fireEvent.change(screen.getByLabelText("Search findings"), {
      target: { value: "missing target" },
    });
    expect(await screen.findByText("No matching findings")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => {
      expect(screen.getByText("No findings yet")).toBeVisible();
      expect(window.location.search).toBe("?sort=severity");
    });
  });

  it("shows each finding's check state in the list only with the rollout on", async () => {
    const rows = [
      { id: "refuted", severity: "high" },
      { id: "edited", severity: "critical" },
      { id: "unchecked", severity: "high" },
      { id: "medium", severity: "medium" },
    ].map(({ id, severity }) => ({
      ...mockFinding,
      finding_id: id,
      title: `Finding ${id}`,
      severity,
    }));
    mockUsePaginatedQuery.mockReturnValue({
      results: rows,
      status: "Exhausted",
      loadMore: jest.fn(),
    });
    const askedFor: string[][] = [];
    mockUseQuery.mockImplementation((ref: unknown, args: any) => {
      if (args?.findingIds) {
        askedFor.push(args.findingIds);
        return [
          { finding_id: "refuted", status: "refuted", outdated: false },
          { finding_id: "edited", status: "confirmed", outdated: true },
        ];
      }
      return answerQuery(ref, args);
    });
    const row = (id: string) =>
      screen.getByText(`Finding ${id}`).closest("li")!;

    const off = render(<Page />);
    expect(askedFor).toEqual([]);
    expect(screen.queryByText("Refuted by independent check")).toBeNull();
    expect(screen.queryByText("Not checked")).toBeNull();
    off.unmount();

    mockChecksEnabled = true;
    try {
      const view = render(<Page />);
      expect(row("refuted")).toHaveTextContent("Refuted by independent check");
      // The refuted finding keeps its severity and its own review state.
      expect(row("refuted")).toHaveTextContent(/high.*Unreviewed/);
      expect(row("edited")).toHaveTextContent("Outdated");
      expect(row("edited")).not.toHaveTextContent("Confirmed by");
      expect(row("unchecked")).toHaveTextContent("Not checked");
      expect(row("medium")).not.toHaveTextContent("Not checked");
      expect(
        mockCapture.mock.calls.filter(
          ([event]) => event === "finding_independent_check_viewed",
        ),
      ).toEqual([
        ["finding_independent_check_viewed", { surface: "findings_list" }],
      ]);

      // Clearing and restoring results must not re-fire the list exposure event.
      mockUsePaginatedQuery.mockReturnValue({
        results: [],
        status: "Exhausted",
        loadMore: jest.fn(),
      });
      view.rerender(<Page />);
      expect(screen.queryByText("Refuted by independent check")).toBeNull();
      mockUsePaginatedQuery.mockReturnValue({
        results: rows,
        status: "Exhausted",
        loadMore: jest.fn(),
      });
      view.rerender(<Page />);
      expect(row("refuted")).toHaveTextContent("Refuted by independent check");
      expect(
        mockCapture.mock.calls.filter(
          ([event]) => event === "finding_independent_check_viewed",
        ),
      ).toHaveLength(1);
    } finally {
      mockChecksEnabled = false;
    }
  });

  it("only shows selection controls after opting in and discards cancelled or filtered selections", async () => {
    render(<Page />);
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Select findings" }));
    const emptySelection = screen.getByRole("region", {
      name: "Selected findings",
    });
    expect(
      within(emptySelection).getByRole("button", { name: /Export/ }),
    ).toBeDisabled();
    const rowCheckbox = screen.getByRole("checkbox", {
      name: "Select finding: Confirmed IDOR",
    });
    fireEvent.click(rowCheckbox);
    expect(
      screen.getByRole("region", { name: "Selected findings" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel selection" }));
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(
      screen.queryByRole("region", { name: "Selected findings" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Select findings" }));
    expect(
      screen.getByRole("checkbox", { name: "Select finding: Confirmed IDOR" }),
    ).not.toBeChecked();
    fireEvent.click(screen.getByRole("checkbox", { name: "Select loaded" }));
    fireEvent.change(screen.getByLabelText("Search findings"), {
      target: { value: "different" },
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Select findings" }),
      ).toBeVisible(),
    );
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    fireEvent.change(screen.getByLabelText("Search findings"), {
      target: { value: "" },
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Select findings" }),
      ).toBeVisible(),
    );
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(
      screen.queryByRole("region", { name: "Selected findings" }),
    ).toBeNull();
  });

  describe("selected findings that leave the list", () => {
    const second = { ...mockFinding, finding_id: "finding-2", title: "Second" };
    const showFindings = (results: unknown[], status: string = "Exhausted") => {
      mockUsePaginatedQuery.mockReturnValue({
        results,
        status,
        loadMore: jest.fn(),
      });
    };
    const selectionBar = () =>
      within(screen.getByRole("region", { name: "Selected findings" }));
    const selectBoth = () => {
      showFindings([mockFinding, second]);
      const view = render(<Page />);
      fireEvent.click(screen.getByRole("button", { name: "Select findings" }));
      fireEvent.click(screen.getByRole("checkbox", { name: "Select loaded" }));
      expect(selectionBar().getByText("2 selected")).toBeVisible();
      return view;
    };

    it("counts and exports only the findings still listed", async () => {
      const user = userEvent.setup();
      const view = selectBoth();

      // The second one was closed while the list shows active findings.
      showFindings([mockFinding]);
      view.rerender(<Page />);
      expect(selectionBar().getByText("1 selected")).toBeVisible();
      expect(
        screen.getByRole("checkbox", { name: "Select loaded" }),
      ).toBeChecked();

      mockConvexQuery.mockResolvedValue(mockFinding);
      await user.click(selectionBar().getByRole("button", { name: /Export/ }));
      await user.click(await screen.findByRole("menuitem", { name: /JSON/ }));
      await waitFor(() => expect(mockDownloadFile).toHaveBeenCalled());
      expect(
        mockConvexQuery.mock.calls
          .map(([, args]) => (args as { findingId?: string }).findingId)
          .filter(Boolean),
      ).toEqual(["finding-1"]);
    });

    it("has nothing to export once every selected finding is gone", () => {
      const view = selectBoth();

      showFindings([]);
      view.rerender(<Page />);

      expect(selectionBar().getByText("0 selected")).toBeVisible();
      expect(
        selectionBar().getByRole("button", { name: /Export/ }),
      ).toBeDisabled();
      expect(
        selectionBar().getByRole("button", { name: "Clear selection" }),
      ).toBeDisabled();
    });

    it("keeps the selection while the list reloads in another order", () => {
      const view = selectBoth();

      showFindings([], "LoadingFirstPage");
      view.rerender(<Page />);
      showFindings([second, mockFinding]);
      view.rerender(<Page />);

      expect(selectionBar().getByText("2 selected")).toBeVisible();
    });

    it("keeps rows that are not loaded yet while others are picked", () => {
      const view = selectBoth();
      const third = { ...mockFinding, finding_id: "finding-3", title: "Third" };
      const pick = (name: string) =>
        fireEvent.click(screen.getByRole("checkbox", { name }));

      // After a new sort, the second one is on a page that is not loaded yet.
      showFindings([mockFinding, third], "CanLoadMore");
      view.rerender(<Page />);
      pick("Select loaded");
      expect(selectionBar().getByText("2 selected")).toBeVisible();
      pick("Select loaded");
      expect(selectionBar().getByText("0 selected")).toBeVisible();
      pick("Select finding: Third");

      showFindings([mockFinding, third, second]);
      view.rerender(<Page />);
      expect(selectionBar().getByText("2 selected")).toBeVisible();
      expect(
        screen.getByRole("checkbox", { name: "Select finding: Second" }),
      ).toBeChecked();
    });

    it("stays within the export limit when earlier picks load again", () => {
      const rows = (from: number, count: number) =>
        Array.from({ length: count }, (_, index) => ({
          ...mockFinding,
          finding_id: `finding-${from + index}`,
          title: `Row ${from + index}`,
        }));
      const row = (index: number) =>
        screen.getByRole("checkbox", { name: `Select finding: Row ${index}` });
      const selectLoaded = () =>
        fireEvent.click(
          screen.getByRole("checkbox", { name: "Select loaded" }),
        );
      showFindings(rows(0, 50));
      const view = render(<Page />);
      fireEvent.click(screen.getByRole("button", { name: "Select findings" }));
      selectLoaded();

      showFindings(rows(50, 10), "CanLoadMore");
      view.rerender(<Page />);
      selectLoaded();
      expect(selectionBar().getByText("10 selected")).toBeVisible();

      // The ten new picks take the place of the last ten that are not loaded.
      showFindings(rows(0, 50), "CanLoadMore");
      view.rerender(<Page />);
      expect(selectionBar().getByText("40 selected")).toBeVisible();

      // Loading the next page keeps every checked row.
      showFindings(rows(0, 60));
      view.rerender(<Page />);
      expect(selectionBar().getByText("50 selected")).toBeVisible();
      expect(row(39)).toBeChecked();
      expect(row(59)).toBeChecked();

      // Unchecking one row does not check another in its place.
      fireEvent.click(row(0));
      expect(selectionBar().getByText("49 selected")).toBeVisible();
    });
  });

  it("applies compact-panel filters immediately, retains them on close, and clears all filters", async () => {
    mockSearchParams.set("q", "invoice");
    window.history.replaceState({}, "", "/findings?q=invoice");
    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: "Select findings" }));
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Select finding: Confirmed IDOR" }),
    );
    fireEvent.click(screen.getByRole("button", { name: /^Filters/ }));
    let panel = screen.getByRole("dialog", { name: "Filters" });
    fireEvent.click(within(panel).getByLabelText("Filter by severity"));
    fireEvent.click(screen.getByRole("option", { name: "High", exact: true }));
    await waitFor(() => {
      expect(mockUsePaginatedQuery).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ search: "invoice", severity: "high" }),
        { initialNumItems: 25 },
      );
      expect(window.location.search).toContain("severity=high");
    });
    expect(
      screen.queryByRole("region", { name: "Selected findings" }),
    ).toBeNull();
    fireEvent.click(within(panel).getByRole("button", { name: "Done" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Filters" })).toBeNull(),
    );
    expect(window.location.search).toContain("severity=high");
    expect(
      screen.queryByRole("region", { name: "Selected findings" }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "Select findings" }),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /^Filters/ }));
    panel = screen.getByRole("dialog", { name: "Filters" });
    fireEvent.click(
      within(panel).getByRole("button", { name: "Clear all filters" }),
    );
    await waitFor(() => {
      expect(window.location.search).toBe("");
      expect(mockUsePaginatedQuery).toHaveBeenLastCalledWith(
        expect.anything(),
        {},
        { initialNumItems: 25 },
      );
    });
    expect(
      within(panel).getByLabelText("Filter by severity"),
    ).toHaveTextContent("All severities");
    fireEvent.click(within(panel).getByRole("button", { name: "Done" }));
  });

  it("scopes the query to an owned project and clears selection when filters change", async () => {
    const projectId = "ps74erapv3qema2sc8ea8h0dph8hxjdw";
    mockUseProjects.mockReturnValue({
      results: [{ _id: projectId, name: "Lab" }],
      status: "Exhausted",
      loadMore: jest.fn(),
    });
    render(<Page />);
    fireEvent.click(screen.getByLabelText("Filter by project"));
    fireEvent.click(screen.getByRole("option", { name: "Lab" }));
    await waitFor(() =>
      expect(mockUsePaginatedQuery).toHaveBeenLastCalledWith(
        expect.anything(),
        { projectId },
        { initialNumItems: 25 },
      ),
    );
    fireEvent.click(screen.getByRole("button", { name: "Select findings" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Select loaded" }));
    expect(
      screen.getByRole("region", { name: "Selected findings" }),
    ).toBeVisible();
    fireEvent.change(screen.getByLabelText("Search findings"), {
      target: { value: "changed" },
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("region", { name: "Selected findings" }),
      ).toBeNull(),
    );
  });

  it("never sends an unverified project URL to the findings query", async () => {
    window.history.replaceState(
      {},
      "",
      "/findings?project=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    );
    mockSearchParams.set("project", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    render(<Page />);
    await waitFor(() =>
      expect(screen.getByText("Project filter unavailable")).toBeVisible(),
    );
    expect(mockUsePaginatedQuery).toHaveBeenLastCalledWith(
      expect.anything(),
      "skip",
      { initialNumItems: 25 },
    );
  });

  it("filters by category and lifecycle status", async () => {
    render(<Page />);

    fireEvent.click(screen.getByLabelText("Filter by category"));
    fireEvent.click(screen.getByRole("option", { name: "Injection" }));
    await waitFor(() => {
      expect(mockUsePaginatedQuery).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ category: "injection" }),
        { initialNumItems: 25 },
      );
    });

    fireEvent.click(screen.getByLabelText("Filter by status"));
    fireEvent.click(screen.getByRole("option", { name: "Closed" }));
    await waitFor(() => {
      expect(mockUsePaginatedQuery).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({
          category: "injection",
          status: "closed",
        }),
        { initialNumItems: 25 },
      );
    });
    expect(window.location.search).toContain("category=injection");
    expect(window.location.search).toContain("status=closed");
  });

  it("exports the complete filtered summary as CSV", async () => {
    render(<Page />);

    fireEvent.click(
      screen.getByRole("button", {
        name: "Export all matching findings as CSV",
      }),
    );

    await waitFor(() => {
      expect(mockConvexQuery).toHaveBeenCalledWith(expect.anything(), {
        paginationOpts: { cursor: null, numItems: 25 },
      });
      expect(mockDownloadFile).toHaveBeenCalledWith(
        expect.objectContaining({
          filename: expect.stringMatching(/^findings-\d{4}-\d{2}-\d{2}\.csv$/),
          mimeType: "text/csv;charset=utf-8",
          content: expect.stringContaining(
            '"Confirmed IDOR","https://app.example.test","Access Control / IDOR","high","7.1","active"',
          ),
        }),
      );
    });
  });

  describe("independent checks in the CSV", () => {
    const states = [
      { finding_id: "a", status: "refuted", outdated: false },
      { finding_id: "b", status: "confirmed", outdated: true },
      { finding_id: "c", status: "not_checked", outdated: false },
    ];
    const exportCsv = (enabled: boolean, checks: () => unknown) => {
      global.fetch = jest.fn(async () => ({
        ok: true,
        json: async () => ({ enabled }),
      })) as unknown as typeof fetch;
      mockConvexQuery.mockImplementation(async (_ref: unknown, args: any) =>
        args.findingIds
          ? checks()
          : {
              page: ["a", "b", "c"].map((id) => ({
                ...mockFinding,
                finding_id: id,
                title: `Finding ${id}`,
              })),
              isDone: true,
              continueCursor: "",
            },
      );
      render(<Page />);
      fireEvent.click(
        screen.getByRole("button", {
          name: "Export all matching findings as CSV",
        }),
      );
    };
    const csvRows = () =>
      (mockDownloadFile.mock.calls[0][0].content as string).split("\n");
    afterEach(() => {
      delete (global as { fetch?: unknown }).fetch;
    });

    it("warns before a refuted finding, then exports each result", async () => {
      exportCsv(true, () => states);
      const dialog = await screen.findByRole("alertdialog");
      expect(dialog).toHaveTextContent("1 of the 3");
      expect(mockDownloadFile).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Export anyway" }));
      await waitFor(() => expect(mockDownloadFile).toHaveBeenCalled());
      const [header, a, b, c] = csvRows();
      expect(header).toMatch(/,"Found","Independent check"$/);
      expect(a).toMatch(/,"Refuted by independent check"$/);
      expect(b).toMatch(/,"Confirmed by independent check \(outdated\)"$/);
      // No result yet.
      expect(c).toMatch(/,""$/);
    });

    it("exports nothing when the warning is canceled", async () => {
      exportCsv(true, () => states);
      await screen.findByRole("alertdialog");
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() =>
        expect(
          screen.getByRole("button", {
            name: "Export all matching findings as CSV",
          }),
        ).toBeEnabled(),
      );
      expect(mockDownloadFile).not.toHaveBeenCalled();
    });

    it("exports nothing when the checks cannot be read", async () => {
      const error = jest.spyOn(toast, "error");
      exportCsv(true, () => Promise.reject(new Error("offline")));
      await waitFor(() =>
        expect(error).toHaveBeenCalledWith(
          "Could not export findings. Try again.",
        ),
      );
      expect(mockDownloadFile).not.toHaveBeenCalled();
    });

    it("exports nothing when checks were already enabled and the rollout re-check fails", async () => {
      const error = jest.spyOn(toast, "error");
      mockChecksEnabled = true;
      try {
        global.fetch = jest.fn(async () => ({
          ok: false,
          json: async () => ({ enabled: false }),
        })) as unknown as typeof fetch;
        mockConvexQuery.mockResolvedValue({
          page: [mockFinding],
          isDone: true,
          continueCursor: "",
        });
        render(<Page />);
        fireEvent.click(
          screen.getByRole("button", {
            name: "Export all matching findings as CSV",
          }),
        );
        await waitFor(() =>
          expect(error).toHaveBeenCalledWith(
            "Could not export findings. Try again.",
          ),
        );
        expect(mockDownloadFile).not.toHaveBeenCalled();
      } finally {
        mockChecksEnabled = false;
      }
    });

    it("keeps the same columns with the flag off", async () => {
      exportCsv(false, () => states);
      await waitFor(() => expect(mockDownloadFile).toHaveBeenCalled());
      expect(csvRows()[0]).toBe(
        '"Title","Target","Category","Severity","CVSS","Status","Found"',
      );
      expect(screen.queryByRole("alertdialog")).toBeNull();
    });
  });

  it("guards exported cells against spreadsheet formulas", async () => {
    mockConvexQuery.mockResolvedValue({
      page: [
        {
          ...mockFinding,
          title: '=HYPERLINK("https://evil.example","Open")',
          target: "+cmd|' /C calc'!A0",
        },
      ],
      isDone: true,
      continueCursor: "",
    });
    render(<Page />);

    fireEvent.click(
      screen.getByRole("button", {
        name: "Export all matching findings as CSV",
      }),
    );

    await waitFor(() => {
      expect(mockDownloadFile).toHaveBeenCalledWith(
        expect.objectContaining({
          content: expect.stringContaining(
            `"'=HYPERLINK(""https://evil.example"",""Open"")","'+cmd|' /C calc'!A0"`,
          ),
        }),
      );
    });
  });

  it("drops legacy source-chat filter parameters", () => {
    mockSearchParams.set("chat", "chat-1");
    window.history.replaceState({}, "", "/findings?chat=chat-1");

    render(<Page />);

    expect(screen.queryByLabelText("Filter by source chat")).toBeNull();
    expect(window.location.search).toBe("");
    expect(mockUsePaginatedQuery).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.not.objectContaining({ chatId: expect.anything() }),
      { initialNumItems: 25 },
    );
  });

  it("guides first-time users into a persistent Agent security test", () => {
    mockCounts = findingCounts();
    mockUsePaginatedQuery.mockReturnValue({
      results: [],
      status: "Exhausted",
      loadMore: jest.fn(),
    });

    render(<Page />);

    expect(screen.getByText("No findings yet")).toBeVisible();
    expect(
      screen.getByText(/Once it confirms a vulnerability with solid evidence/i),
    ).toBeVisible();

    fireEvent.click(
      screen.getByRole("button", { name: "Start your first scan" }),
    );

    expect(mockCloseSidebar).toHaveBeenCalled();
    expect(mockInitializeNewChat).toHaveBeenCalled();
    expect(mockSetChatMode).toHaveBeenCalledWith("agent");
    expect(mockPush).toHaveBeenCalledWith("/");
  });

  it("shows a reset action when search results are empty", async () => {
    mockCounts = findingCounts();
    mockUsePaginatedQuery.mockReturnValue({
      results: [],
      status: "Exhausted",
      loadMore: jest.fn(),
    });

    render(<Page />);
    fireEvent.change(screen.getByLabelText("Search findings"), {
      target: { value: "missing target" },
    });

    expect(await screen.findByText("No matching findings")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));

    expect(screen.getByLabelText("Search findings")).toHaveValue("");
    await waitFor(() => {
      expect(screen.getByText("No findings yet")).toBeVisible();
      expect(window.location.search).toBe("");
    });
  });

  it("returns to the existing list entry and preserves unrelated history state", async () => {
    const nextState = { returnContext: "findings", tree: ["findings"] };
    window.history.replaceState({}, "", "/c/prior-task");
    window.history.pushState(nextState, "", "/findings?q=invoice");
    mockSearchParams.set("q", "invoice");
    render(<Page />);
    fireEvent.click(screen.getByRole("link", { name: /Confirmed IDOR/i }));
    expect(window.history.state).toEqual(expect.objectContaining(nextState));
    const close = screen.getByRole("button", {
      name: "Close vulnerability report",
    });
    fireEvent.click(close);
    fireEvent.click(close);
    await waitFor(() => expect(window.location.search).toBe("?q=invoice"));
    // A second Back must leave the list, rather than consume a duplicate list entry.
    const back = jest.spyOn(window.history, "back");
    window.history.back();
    await waitFor(() => expect(window.location.pathname).toBe("/c/prior-task"));
    back.mockRestore();
  });

  it("closes the owned entry after Forward and a remount", async () => {
    const view = render(<Page />);
    fireEvent.click(screen.getByRole("link", { name: /Confirmed IDOR/i }));
    fireEvent.click(
      screen.getByRole("button", { name: "Close vulnerability report" }),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    window.history.forward();
    await waitFor(() => expect(screen.getByRole("dialog")).toBeVisible());
    view.unmount();
    mockSearchParams.set("finding", "finding-1");
    render(<Page />);
    fireEvent.click(
      screen.getByRole("button", { name: "Close vulnerability report" }),
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(window.location.search).toBe("");
    });
  });

  it("retains ownership when app hydration replaces the classic history state", async () => {
    Object.defineProperty(window, "navigation", {
      configurable: true,
      value: { currentEntry: { key: "qa-finding-entry" } },
    });
    const back = jest.spyOn(window.history, "back");
    try {
      const view = render(<Page />);
      fireEvent.click(screen.getByRole("link", { name: /Confirmed IDOR/i }));
      // Observed in Preview after reload: the entry key survives, custom state doesn't.
      window.history.replaceState({}, "", window.location.href);
      view.unmount();
      mockSearchParams.set("finding", "finding-1");
      render(<Page />);
      fireEvent.click(
        screen.getByRole("button", { name: "Close vulnerability report" }),
      );
      expect(back).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(window.location.search).toBe(""));
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      back.mockRestore();
      delete (window as any).navigation;
      window.sessionStorage.removeItem(
        "hackerai:findings:entry:qa-finding-entry",
      );
    }
  });

  it("does not reuse another entry's ownership for an identical deep link", async () => {
    window.sessionStorage.setItem("hackerai:findings:entry:old-entry", "1");
    Object.defineProperty(window, "navigation", {
      configurable: true,
      value: { currentEntry: { key: "new-entry" } },
    });
    window.history.replaceState({}, "", "/findings?finding=finding-1");
    mockSearchParams.set("finding", "finding-1");
    const back = jest.spyOn(window.history, "back");
    try {
      render(<Page />);
      fireEvent.click(
        screen.getByRole("button", { name: "Close vulnerability report" }),
      );
      await waitFor(() => expect(window.location.search).toBe(""));
      expect(back).not.toHaveBeenCalled();
    } finally {
      back.mockRestore();
      delete (window as any).navigation;
      window.sessionStorage.removeItem("hackerai:findings:entry:old-entry");
    }
  });

  it("keeps normal open and close working when session storage is blocked", async () => {
    Object.defineProperty(window, "navigation", {
      configurable: true,
      value: { currentEntry: { key: "blocked-entry" } },
    });
    const write = jest
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("Blocked", "SecurityError");
      });
    try {
      render(<Page />);
      fireEvent.click(screen.getByRole("link", { name: /Confirmed IDOR/i }));
      fireEvent.click(
        screen.getByRole("button", { name: "Close vulnerability report" }),
      );
      await waitFor(() => expect(window.location.search).toBe(""));
      expect(screen.queryByRole("dialog")).toBeNull();
    } finally {
      write.mockRestore();
      delete (window as any).navigation;
    }
  });

  it("deep-link close replaces the URL instead of navigating away", async () => {
    window.history.replaceState(
      { returnContext: "deep-link" },
      "",
      "/findings?finding=finding-1",
    );
    mockSearchParams.set("finding", "finding-1");
    const back = jest.spyOn(window.history, "back");
    render(<Page />);
    fireEvent.click(
      screen.getByRole("button", { name: "Close vulnerability report" }),
    );
    await waitFor(() => expect(window.location.search).toBe(""));
    expect(back).not.toHaveBeenCalled();
    expect(window.history.state).toEqual(
      expect.objectContaining({ returnContext: "deep-link" }),
    );
    back.mockRestore();
  });

  it("opens and closes the reusable detail in a focused modal", async () => {
    render(<Page />);
    const findingRow = screen.getByRole("link", {
      name: /Confirmed IDOR/i,
    });
    expect(findingRow).toHaveAttribute("href", "/findings?finding=finding-1");
    fireEvent.click(findingRow);
    // The loaded finding's title names the dialog.
    const dialog = screen.getByRole("dialog", { name: mockFinding.title });
    expect(dialog).toBeVisible();
    expect(dialog).toHaveClass("sm:max-w-6xl", "sm:rounded-2xl");
    expect(document.querySelector('[data-slot="dialog-overlay"]')).toHaveClass(
      "bg-black/60",
      "backdrop-blur-sm",
    );
    expect(screen.getByText(mockFinding.description)).toBeVisible();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Report" }));
    expect(
      screen.getByRole("link", {
        name: "Open source message in Invoice test",
      }),
    ).toHaveAttribute("href", "/c/chat-1#message=message-1");
    expect(mockCapture).toHaveBeenCalledWith("finding_viewed", {
      surface: "findings_page",
    });

    fireEvent.click(
      screen.getByRole("button", { name: "Close vulnerability report" }),
    );
    await waitFor(() => {
      expect(screen.queryByText(mockFinding.description)).toBeNull();
      expect(findingRow).toHaveFocus();
    });
    expect(window.location.pathname).toBe("/findings");
    expect(window.location.search).toBe("");
  });

  it("opens a finding directly from the URL and restores its row focus", async () => {
    mockSearchParams.set("finding", "finding-1");
    window.history.replaceState({}, "", "/findings?finding=finding-1");

    render(<Page />);

    expect(screen.getByText(mockFinding.description)).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Close vulnerability report" }),
    ).toBeVisible();
    expect(screen.getByRole("tab", { name: "Overview" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(mockCapture).toHaveBeenCalledWith("finding_viewed", {
      surface: "findings_page",
    });
    fireEvent.click(
      screen.getByRole("button", { name: "Close vulnerability report" }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("link", { name: /Confirmed IDOR/i }),
      ).toHaveFocus(),
    );
  });

  it("focuses the workspace heading when a URL-opened finding is not in the list", async () => {
    mockSearchParams.set("finding", "finding-1");
    window.history.replaceState({}, "", "/findings?finding=finding-1");
    mockUsePaginatedQuery.mockReturnValue({
      results: [],
      status: "Exhausted",
      loadMore: jest.fn(),
    });
    render(<Page />);
    fireEvent.click(
      screen.getByRole("button", { name: "Close vulnerability report" }),
    );
    await waitFor(() =>
      expect(
        screen.getByRole("heading", { name: "Findings", exact: true }),
      ).toHaveFocus(),
    );
  });

  it("keeps a full-screen mobile close path and restores list focus", async () => {
    render(<Page />);
    const findingRow = screen.getByRole("link", {
      name: /Confirmed IDOR/i,
    });
    findingRow.focus();
    fireEvent.click(findingRow);

    expect(screen.getByRole("dialog", { name: mockFinding.title })).toHaveClass(
      "h-dvh",
      "w-screen",
    );
    expect(
      screen.getByRole("button", { name: "Back to Findings" }),
    ).toBeVisible();
    expect(screen.getByText(mockFinding.description)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Back to Findings" }));
    await waitFor(() => {
      expect(
        screen.queryByRole("dialog", { name: mockFinding.title }),
      ).toBeNull();
      expect(findingRow).toHaveFocus();
    });
  });

  describe("Previous and Next in the detail", () => {
    // The order the list shows, which may differ from creation order.
    const rows = [
      { ...mockFinding, finding_id: "finding-a", title: "Alpha IDOR" },
      { ...mockFinding, finding_id: "finding-b", title: "Bravo SSRF" },
      { ...mockFinding, finding_id: "finding-c", title: "Charlie XSS" },
    ];
    const previousButton = () =>
      screen.getByRole("button", { name: "Previous finding (K)" });
    const nextButton = () =>
      screen.getByRole("button", { name: "Next finding (J)" });
    const detailDialog = () =>
      screen.getByRole("dialog", {
        name: new RegExp(rows.map((row) => row.title).join("|")),
      });
    const press = (key: string, init: Partial<KeyboardEventInit> = {}) =>
      fireEvent.keyDown(detailDialog(), { key, ...init });
    const openRow = (title: string) =>
      fireEvent.click(screen.getByRole("link", { name: new RegExp(title) }));
    const announcement = () => screen.getByTestId("finding-step-announcement");

    beforeEach(() => {
      mockUsePaginatedQuery.mockReturnValue({
        results: rows,
        status: "CanLoadMore",
        loadMore: jest.fn(),
      });
      mockUseQuery.mockImplementation((ref: unknown, args: any) =>
        args?.findingId
          ? rows.find((row) => row.finding_id === args.findingId)
          : answerQuery(ref, args),
      );
    });

    it("loads only neighboring reports and isolates a neighbor's error until selected", () => {
      mockUseQuery.mockImplementation((ref: unknown, args: any) =>
        args?.findingId === "finding-b"
          ? new Error("unavailable")
          : answerQuery(ref, args),
      );
      render(<Page />);
      openRow("Alpha IDOR");
      const requested = mockUseQuery.mock.calls.map(
        ([, args]) => args?.findingId,
      );
      expect(requested).toContain("finding-b");
      expect(requested).not.toContain("finding-c");
      expect(screen.queryByText("Could not load finding")).toBeNull();
      fireEvent.click(nextButton());
      expect(screen.getByText("Could not load finding")).toBeVisible();
    });

    it("moves with J and K and the buttons, replacing the opened entry", async () => {
      window.history.replaceState({}, "", "/findings?q=idor");
      mockSearchParams.set("q", "idor");
      render(<Page />);
      const push = jest.spyOn(window.history, "pushState");
      openRow("Bravo SSRF");
      expect(push).toHaveBeenCalledTimes(1);
      expect(previousButton()).toBeEnabled();
      expect(nextButton()).toBeEnabled();
      // Opening a row is announced by the dialog itself, not the live region.
      expect(announcement()).toHaveAttribute("role", "status");
      expect(announcement()).toHaveAttribute("aria-live", "polite");
      expect(announcement()).toBeEmptyDOMElement();

      press("j");
      expect(window.location.search).toBe("?q=idor&finding=finding-c");
      // The dialog is renamed for the finding it now shows, and the step is
      // announced, since a renamed dialog is not.
      expect(screen.getByRole("dialog", { name: "Charlie XSS" })).toBeVisible();
      expect(announcement()).toHaveTextContent(
        "Charlie XSS, finding 3 of 3 loaded",
      );
      // The last loaded row: no Next, and no request for another page.
      expect(nextButton()).toBeDisabled();
      press("j");
      expect(window.location.search).toBe("?q=idor&finding=finding-c");
      expect(
        mockUsePaginatedQuery.mock.results.at(-1)?.value.loadMore,
      ).not.toHaveBeenCalled();

      press("K");
      press("k");
      expect(window.location.search).toBe("?q=idor&finding=finding-a");
      expect(previousButton()).toBeDisabled();
      expect(nextButton()).toBeEnabled();

      fireEvent.click(nextButton());
      expect(window.location.search).toBe("?q=idor&finding=finding-b");
      expect(announcement()).toHaveTextContent(
        "Bravo SSRF, finding 2 of 3 loaded",
      );
      // Stepping replaced the opened entry instead of stacking new ones.
      expect(push).toHaveBeenCalledTimes(1);
      push.mockRestore();

      // Back to Findings still consumes that one entry and focuses the row
      // of the finding shown last, not the one first opened.
      fireEvent.click(screen.getByRole("button", { name: "Back to Findings" }));
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(window.location.search).toBe("?q=idor");
        expect(screen.getByRole("link", { name: /Bravo SSRF/ })).toHaveFocus();
      });
    });

    it("focuses the shown finding's heading when Next reaches the end", () => {
      render(<Page />);
      openRow("Bravo SSRF");
      fireEvent.click(nextButton());
      expect(nextButton()).toBeDisabled();
      expect(
        screen.getByRole("heading", { name: "Charlie XSS" }),
      ).toHaveFocus();
      expect(announcement()).toHaveTextContent(
        "Charlie XSS, finding 3 of 3 loaded",
      );
    });

    it("keeps focus on Next across a deleted finding, so Enter steps on", async () => {
      mockUseQuery.mockImplementation((ref: unknown, args: any) =>
        args?.findingId
          ? args.findingId === "finding-b"
            ? null
            : rows.find((row) => row.finding_id === args.findingId)
          : answerQuery(ref, args),
      );
      render(<Page />);
      openRow("Alpha IDOR");
      await userEvent.click(nextButton());
      expect(screen.getByText("Finding deleted")).toBeVisible();
      expect(nextButton()).toHaveFocus();

      await userEvent.keyboard("{Enter}");
      expect(window.location.search).toBe("?finding=finding-c");
      expect(announcement()).toHaveTextContent(
        "Charlie XSS, finding 3 of 3 loaded",
      );
    });

    describe("when Next lands on a finding that was loading", () => {
      let nextResult: unknown;
      const closeButton = () =>
        screen.getByRole("button", { name: "Close vulnerability report" });
      // Some browsers, Safari among them, do not focus a clicked button, so
      // focus stays where it was, here on Close.
      const stepIntoLoading = async ({ clickFocusesNext = true } = {}) => {
        nextResult = undefined;
        mockUseQuery.mockImplementation((ref: unknown, args: any) =>
          args?.findingId
            ? args.findingId === "finding-b"
              ? nextResult
              : rows.find((row) => row.finding_id === args.findingId)
            : answerQuery(ref, args),
        );
        const view = render(<Page />);
        openRow("Alpha IDOR");
        if (clickFocusesNext) {
          await userEvent.click(nextButton());
        } else {
          closeButton().focus();
          fireEvent.click(nextButton());
        }
        expect(screen.getByText("Loading finding…")).toBeVisible();
        expect(nextButton()).toHaveFocus();
        return view;
      };
      const outcomes = [
        [
          "fails",
          new Error("Function execution timed out"),
          () => screen.getByText("Could not load finding"),
        ],
        ["is deleted", null, () => screen.getByText("Finding deleted")],
        [
          "resolves",
          rows[1],
          () => screen.getByRole("heading", { name: "Bravo SSRF" }),
        ],
      ] as const;

      it.each(outcomes)(
        "leaves focus on Close when it %s after the user moved there",
        async (_outcome, result, shown) => {
          const view = await stepIntoLoading();
          const close = closeButton();
          close.focus();

          nextResult = result;
          view.rerender(<Page />);
          expect(shown()).toBeVisible();
          expect(close).toHaveFocus();

          // Enter closes the detail rather than stepping to the next finding.
          await userEvent.keyboard("{Enter}");
          await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
          expect(window.location.search).toBe("");
        },
      );

      it.each(outcomes)(
        "leaves focus on Close when it %s after a click that did not focus Next and a return to Close",
        async (_outcome, result, shown) => {
          const view = await stepIntoLoading({ clickFocusesNext: false });
          // Away from Close and back while the finding loads.
          previousButton().focus();
          const close = closeButton();
          close.focus();

          nextResult = result;
          view.rerender(<Page />);
          expect(shown()).toBeVisible();
          expect(close).toHaveFocus();

          await userEvent.keyboard("{Enter}");
          await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
          expect(window.location.search).toBe("");
        },
      );

      it.each(outcomes)(
        "returns focus from the dialog itself to Next when it %s",
        async (_outcome, result, shown) => {
          const view = await stepIntoLoading();
          // Where the dialog puts focus when the focused element goes away.
          act(() => screen.getByRole("dialog").focus());
          expect(screen.getByRole("dialog")).toHaveFocus();

          nextResult = result;
          view.rerender(<Page />);
          expect(shown()).toBeVisible();
          expect(nextButton()).toHaveFocus();
          await userEvent.keyboard("{Enter}");
          expect(window.location.search).toBe("?finding=finding-c");
        },
      );
    });

    it("reopens the stepped-to finding with browser Forward after closing", async () => {
      render(<Page />);
      openRow("Alpha IDOR");
      press("j");
      fireEvent.click(screen.getByRole("button", { name: "Back to Findings" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

      window.history.forward();
      await waitFor(() =>
        expect(
          screen.getByRole("dialog", { name: "Bravo SSRF" }),
        ).toBeVisible(),
      );
      expect(window.location.search).toBe("?finding=finding-b");
      // The re-entered entry is still owned: closing goes back to the list.
      fireEvent.click(
        screen.getByRole("button", { name: "Close vulnerability report" }),
      );
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(window.location.search).toBe("");
      });
    });

    it("disables both controls once the open row leaves the loaded list", () => {
      const view = render(<Page />);
      openRow("Bravo SSRF");
      mockUsePaginatedQuery.mockReturnValue({
        results: [rows[0], rows[2]],
        status: "Exhausted",
        loadMore: jest.fn(),
      });
      view.rerender(<Page />);
      expect(screen.getByRole("dialog", { name: "Bravo SSRF" })).toBeVisible();
      expect(previousButton()).toBeDisabled();
      expect(nextButton()).toBeDisabled();
      press("j");
      expect(window.location.search).toBe("?finding=finding-b");
    });

    it("keeps browser Back closing the detail after stepping", async () => {
      render(<Page />);
      openRow("Alpha IDOR");
      press("j");
      expect(window.location.search).toBe("?finding=finding-b");
      window.history.back();
      await waitFor(() => {
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(window.location.search).toBe("");
      });
    });

    it("ignores J and K while typing, with a modifier, or once handled", () => {
      render(<Page />);
      openRow("Bravo SSRF");
      const opened = "?finding=finding-b";

      fireEvent.keyDown(screen.getByLabelText("Search findings"), {
        key: "j",
      });
      const field = document.createElement("input");
      const choice = document.createElement("select");
      const editor = document.createElement("div");
      editor.setAttribute("contenteditable", "true");
      const textbox = document.createElement("div");
      textbox.setAttribute("role", "textbox");
      const combobox = document.createElement("div");
      combobox.setAttribute("role", "combobox");
      detailDialog().append(field, choice, editor, textbox, combobox);
      for (const target of [field, choice, editor, textbox, combobox]) {
        fireEvent.keyDown(target, { key: "j" });
      }
      press("j", { isComposing: true });
      for (const modifier of ["ctrlKey", "metaKey", "altKey", "shiftKey"]) {
        press("j", { [modifier]: true });
      }
      const handled = new KeyboardEvent("keydown", {
        key: "j",
        bubbles: true,
        cancelable: true,
      });
      handled.preventDefault();
      detailDialog().dispatchEvent(handled);

      expect(window.location.search).toBe(opened);
      expect(nextButton()).toBeEnabled();
      press("j");
      expect(window.location.search).toBe("?finding=finding-c");
    });

    it("ignores J and K while a nested dialog or a menu is open", async () => {
      render(<Page />);
      openRow("Bravo SSRF");
      // Taken now: the nested dialog hides it from role queries.
      const detail = detailDialog();

      fireEvent.click(
        screen.getByRole("button", { name: "Start closing finding" }),
      );
      const closeDialog = await screen.findByRole("dialog", {
        name: "Close finding",
      });
      // Inside the nested dialog, and on the detail behind it.
      fireEvent.keyDown(
        within(closeDialog).getByRole("textbox", { name: /Closure note/ }),
        { key: "j" },
      );
      fireEvent.keyDown(within(closeDialog).getAllByRole("radio")[0], {
        key: "j",
      });
      fireEvent.keyDown(detail, { key: "j" });
      expect(window.location.search).toBe("?finding=finding-b");

      fireEvent.keyDown(closeDialog, { key: "Escape" });
      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", { name: "Close finding" }),
        ).toBeNull(),
      );

      // An open menu is portaled to the body, outside the detail.
      const menu = document.createElement("div");
      menu.setAttribute("role", "menu");
      document.body.append(menu);
      try {
        press("k");
        expect(window.location.search).toBe("?finding=finding-b");
      } finally {
        menu.remove();
      }
      press("k");
      expect(window.location.search).toBe("?finding=finding-a");
    });

    it("names the dialog after the loaded finding, with a fallback otherwise", () => {
      mockSearchParams.set("finding", "finding-b");
      window.history.replaceState({}, "", "/findings?finding=finding-b");
      let state: "loading" | "failed" | "deleted" | "loaded" = "loading";
      mockUseQuery.mockImplementation((ref: unknown, args: any) =>
        args?.findingId
          ? {
              loading: undefined,
              failed: new Error("Function execution timed out"),
              deleted: null,
              loaded: rows.find((row) => row.finding_id === args.findingId),
            }[state]
          : answerQuery(ref, args),
      );
      const view = render(<Page />);
      expect(screen.getByText("Loading finding…")).toBeVisible();
      expect(
        screen.getByRole("dialog", { name: "Vulnerability Report" }),
      ).toBeVisible();
      // The name comes from the dialog's own attributes; the title element
      // Radix requires is not a second heading.
      expect(
        screen.queryByRole("heading", { name: "Vulnerability Report" }),
      ).toBeNull();

      state = "failed";
      view.rerender(<Page />);
      expect(screen.getByText("Could not load finding")).toBeVisible();
      expect(
        screen.getByRole("dialog", { name: "Vulnerability Report" }),
      ).toBeVisible();

      state = "deleted";
      view.rerender(<Page />);
      expect(screen.getByText("Finding deleted")).toBeVisible();
      expect(
        screen.getByRole("dialog", { name: "Vulnerability Report" }),
      ).toBeVisible();

      state = "loaded";
      view.rerender(<Page />);
      expect(screen.getByRole("dialog", { name: "Bravo SSRF" })).toBeVisible();
    });

    it("disables both controls when the open finding is not a loaded row", () => {
      mockSearchParams.set("finding", "finding-elsewhere");
      window.history.replaceState(
        {},
        "",
        "/findings?finding=finding-elsewhere",
      );
      mockUseQuery.mockImplementation((ref: unknown, args: any) =>
        args?.findingId
          ? { ...mockFinding, finding_id: "finding-elsewhere" }
          : answerQuery(ref, args),
      );
      render(<Page />);
      // A deep link outside the loaded rows is still named by its title.
      const dialog = screen.getByRole("dialog", { name: mockFinding.title });
      expect(previousButton()).toBeDisabled();
      expect(nextButton()).toBeDisabled();
      fireEvent.keyDown(dialog, { key: "j" });
      expect(window.location.search).toBe("?finding=finding-elsewhere");
    });
  });

  it("reuses layout project list data without opening a duplicate useProjects subscription", () => {
    const sharedProjectList = {
      results: [
        {
          _id: "project-shared",
          _creationTime: 1,
          user_id: "user-1",
          name: "Shared Scope Project",
          created_at: 1,
          updated_at: 1,
        },
      ],
      status: "Exhausted" as const,
      loadMore: jest.fn(),
      isLoading: false,
    };

    render(
      <ChatLayoutListsProvider projectListData={sharedProjectList as any}>
        <Page />
      </ChatLayoutListsProvider>,
    );

    expect(mockUseProjects).toHaveBeenCalledWith(10, false);
    expect(mockUseProjects).not.toHaveBeenCalledWith(expect.anything(), true);
  });
});
