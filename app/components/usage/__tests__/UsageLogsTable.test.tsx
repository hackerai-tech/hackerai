import "@testing-library/jest-dom";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { fireEvent, render, screen } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";

let mockListedPeriod: { startDate: number; endDate: number } | undefined;
jest.mock("convex/react", () => {
  const actual =
    jest.requireActual<Record<string, (...args: unknown[]) => unknown>>(
      "convex/react",
    );
  return {
    ...actual,
    usePaginatedQuery: (_query: unknown, period: typeof mockListedPeriod) => {
      mockListedPeriod = period;
      return actual.usePaginatedQuery();
    },
  };
});

const convexReact = require("convex/react");
const { UsageLogsTable } =
  require("../UsageLogsTable") as typeof import("../UsageLogsTable");

class TestBlob {
  readonly content: string;
  readonly type: string;

  constructor(parts: BlobPart[], options?: BlobPropertyBag) {
    this.content = parts.map(String).join("");
    this.type = options?.type || "";
  }
}

const originalBlob = globalThis.Blob;
const originalCreateObjectURL = Object.getOwnPropertyDescriptor(
  URL,
  "createObjectURL",
);
const originalRevokeObjectURL = Object.getOwnPropertyDescriptor(
  URL,
  "revokeObjectURL",
);

function restoreUrlProperty(
  key: "createObjectURL" | "revokeObjectURL",
  descriptor: PropertyDescriptor | undefined,
) {
  if (descriptor) {
    Object.defineProperty(URL, key, descriptor);
  } else {
    Reflect.deleteProperty(URL, key);
  }
}

describe("UsageLogsTable", () => {
  beforeEach(() => {
    convexReact.resetMockConvexQueries?.();
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "Blob", {
      configurable: true,
      value: originalBlob,
    });
    restoreUrlProperty("createObjectURL", originalCreateObjectURL);
    restoreUrlProperty("revokeObjectURL", originalRevokeObjectURL);
    jest.restoreAllMocks();
  });

  it("shows the amount deducted from extra-usage credits in the Cost column", () => {
    convexReact.setMockPaginatedQueryResult?.({
      results: [
        {
          _id: "usage-1",
          _creationTime: Date.parse("2026-07-19T15:29:18.000Z"),
          type: "extra",
          model: "anthropic/claude-opus-4.6",
          input_tokens: 100,
          output_tokens: 50,
          total_tokens: 150,
          cost_dollars: 12.037878597222221,
          extra_usage_cost_dollars: 12.037878597222221,
          included_points_deducted: 0,
          extra_usage_points_deducted: 168_531,
        },
      ],
      status: "Exhausted",
      loadMore: jest.fn(),
      isLoading: false,
    });

    render(
      <TooltipProvider>
        <UsageLogsTable />
      </TooltipProvider>,
    );

    expect(screen.getByText("$25.28")).toBeInTheDocument();
    expect(screen.queryByText("$12.04")).not.toBeInTheDocument();
  });

  it("does not show a false component split for legacy mixed rows", () => {
    convexReact.setMockPaginatedQueryResult?.({
      results: [
        {
          _id: "usage-legacy-mixed",
          _creationTime: Date.parse("2026-07-19T15:29:18.000Z"),
          type: "mixed",
          model: "anthropic/claude-opus-4.6",
          input_tokens: 100,
          output_tokens: 50,
          total_tokens: 150,
          cost_dollars: 2.5,
        },
      ],
      status: "Exhausted",
      loadMore: jest.fn(),
      isLoading: false,
    });

    render(
      <TooltipProvider>
        <UsageLogsTable />
      </TooltipProvider>,
    );

    expect(screen.getByText("$2.50")).toBeInTheDocument();
    expect(screen.queryByText(/Included \$0\.00/)).not.toBeInTheDocument();
  });

  const row = (id: string, fields: Record<string, unknown>) => ({
    _id: id,
    _creationTime: Date.parse("2026-11-23T14:14:00.000Z"),
    type: "included",
    input_tokens: 100,
    output_tokens: 50,
    total_tokens: 150,
    cost_dollars: 0.42,
    ...fields,
  });

  const renderRows = (results: Record<string, unknown>[]) => {
    convexReact.setMockPaginatedQueryResult?.({
      results,
      status: "Exhausted",
      loadMore: jest.fn(),
      isLoading: false,
    });
    render(
      <TooltipProvider>
        <UsageLogsTable />
      </TooltipProvider>,
    );
    // Skip the header row.
    return screen.getAllByRole("row").slice(1);
  };

  const ROUTE_IDS = /grok|deepseek|claude|kimi|FORMULA/i;

  it("shows the selected tier, the fallback indicator and unrecorded rows", () => {
    const rows = renderRows([
      row("pro-fallback", {
        model: "HackerAI Pro",
        model_label: "HackerAI Pro",
        fallback_used: true,
      }),
      row("auto", { model: "Auto", model_label: "Auto", fallback_used: false }),
      row("standard", {
        model: "HackerAI Standard",
        model_label: "HackerAI Standard",
        fallback_used: false,
      }),
      row("unrecorded", { model: "Not recorded", model_label: "Not recorded" }),
    ]);

    expect(
      screen.getByRole("columnheader", { name: "Selected model" }),
    ).toBeInTheDocument();
    expect(rows[0]).toHaveTextContent("HackerAI Pro");
    expect(rows[0]).toHaveTextContent("Fallback used");
    expect(rows[1]).toHaveTextContent("Auto");
    expect(rows[2]).toHaveTextContent("HackerAI Standard");
    expect(rows[3]).toHaveTextContent("Not recorded");
    expect(screen.getAllByText("Fallback used")).toHaveLength(1);
  });

  it("never renders model or fallback IDs from an older server payload", () => {
    const rows = renderRows([
      row("max-fallback", {
        model: "grok-4.1-fast",
        model_label: "Max",
        initial_model: "grok-4.6",
        fallback_model: "grok-4.1-fast",
      }),
      row("pro", { model: "deepseek-v4-pro", model_label: "Pro" }),
      row("historical", {
        model: "claude-sonnet-4.5",
        model_label: "claude-sonnet-4.5",
      }),
      // Servers deployed before model_label existed sent only the route.
      row("pre-label", { model: "kimi-k2.6" }),
      row("legacy-auto", { model: "auto" }),
    ]);

    expect(rows[0]).toHaveTextContent("HackerAI Max");
    expect(rows[0]).toHaveTextContent("Fallback used");
    expect(rows[1]).toHaveTextContent("HackerAI Pro");
    expect(rows[2]).toHaveTextContent("Not recorded");
    expect(rows[3]).toHaveTextContent("Not recorded");
    expect(rows[4]).toHaveTextContent("Auto");
    expect(screen.getByRole("table")).not.toHaveTextContent(ROUTE_IDS);
  });

  it("exports Model then Fallback used through the spreadsheet-safe serializer", () => {
    convexReact.setMockPaginatedQueryResult?.({
      results: [
        row("no-fallback", {
          _creationTime: Date.parse("2026-12-16T05:24:00.000Z"),
          model: "HackerAI Pro",
          model_label: "HackerAI Pro",
          fallback_used: false,
          cost_dollars: 1.25,
        }),
        // Older server: a fallback route instead of the boolean.
        row("older-fallback", {
          _creationTime: Date.parse("2026-12-13T05:17:00.000Z"),
          model: "grok-4.1-fast",
          model_label: "Max",
          initial_model: "grok-4.6",
          fallback_model: "grok-4.1-fast",
        }),
        // Untrusted text in an unrecognized model is never reflected.
        row("unrecorded", {
          _creationTime: Date.parse("2026-11-21T13:40:00.000Z"),
          model: "=FORMULA,with comma",
        }),
      ],
      status: "Exhausted",
      loadMore: jest.fn(),
      isLoading: false,
    });
    const createObjectURL = jest.fn(() => "blob:usage-export");
    const revokeObjectURL = jest.fn();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectURL,
    });
    Object.defineProperty(globalThis, "Blob", {
      configurable: true,
      value: TestBlob,
    });
    const anchorClick = jest
      .spyOn(HTMLAnchorElement.prototype, "click")
      .mockImplementation(() => undefined);

    render(
      <TooltipProvider>
        <UsageLogsTable />
      </TooltipProvider>,
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Export usage data as CSV" }),
    );

    const exportedBlob = createObjectURL.mock.calls[0]?.[0] as TestBlob;
    expect(exportedBlob.type).toBe("text/csv");
    const lines = exportedBlob.content.split("\r\n");
    expect(lines[0]).toBe(
      '"Date","Type","Model","Fallback used","Cache Read","Cache Write","Input","Output","Total Tokens","Cost","Included Cost","Extra Usage Cost"',
    );
    expect(lines.slice(1).map((line) => line.split(",").slice(0, 4))).toEqual([
      ['"2026-12-16T05:24:00.000Z"', '"Included"', '"HackerAI Pro"', '"No"'],
      ['"2026-12-13T05:17:00.000Z"', '"Included"', '"HackerAI Max"', '"Yes"'],
      [
        '"2026-11-21T13:40:00.000Z"',
        '"Included"',
        '"Not recorded"',
        '"Not recorded"',
      ],
    ]);
    expect(exportedBlob.content).not.toMatch(ROUTE_IDS);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:usage-export");
    expect(anchorClick).toHaveBeenCalledTimes(1);
  });

  describe("custom date range", () => {
    beforeEach(() => {
      jest.useFakeTimers({ now: new Date(2026, 10, 20, 12) });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    const rangeButton = () =>
      screen.getByRole("button", { name: "Pick custom date range" });
    const day = (label: string) =>
      screen.getByRole("button", { name: new RegExp(label) });
    // The period whose usage is listed, from the latest render.
    const listedPeriod = () => [
      new Date(mockListedPeriod!.startDate),
      new Date(mockListedPeriod!.endDate),
    ];
    const last30Days = [new Date(2026, 9, 21), new Date(2026, 10, 20, 12)];
    // The picker opens on the month where the shown range starts.
    const openPicker = () => fireEvent.click(rangeButton());

    const renderTable = () =>
      render(
        <TooltipProvider>
          <UsageLogsTable />
        </TooltipProvider>,
      );

    it("keeps the shown range until Apply", () => {
      renderTable();
      expect(rangeButton()).toHaveTextContent("Oct 21 - Nov 20");

      openPicker();
      fireEvent.click(day("October 5th"));
      fireEvent.click(day("October 9th"));
      expect(rangeButton()).toHaveTextContent("Oct 21 - Nov 20");
      expect(listedPeriod()).toEqual(last30Days);

      fireEvent.click(screen.getByRole("button", { name: "Apply" }));
      expect(rangeButton()).toHaveTextContent("Oct 5 - Oct 9");
      expect(listedPeriod()).toEqual([
        new Date(2026, 9, 5),
        new Date(2026, 9, 9, 23, 59, 59, 999),
      ]);
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    it.each([
      [
        "Cancel",
        () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })),
      ],
      [
        "Escape",
        () => fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" }),
      ],
    ])("discards the picked days on %s", (_label, leavePicker) => {
      renderTable();
      openPicker();
      fireEvent.click(day("October 5th"));
      leavePicker();

      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(rangeButton()).toHaveTextContent("Oct 21 - Nov 20");
      expect(listedPeriod()).toEqual(last30Days);

      // Reopening starts clean instead of offering the discarded days.
      openPicker();
      expect(day("October 5th")).not.toHaveAccessibleName(/selected/);
      expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();
    });

    it("returns to the applied custom range when a later edit is cancelled", () => {
      renderTable();
      openPicker();
      fireEvent.click(day("October 5th"));
      fireEvent.click(screen.getByRole("button", { name: "Apply" }));

      openPicker();
      fireEvent.click(day("October 14th"));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(rangeButton()).toHaveTextContent("Oct 5 - Oct 5");
      expect(listedPeriod()).toEqual([
        new Date(2026, 9, 5),
        new Date(2026, 9, 5, 23, 59, 59, 999),
      ]);

      openPicker();
      expect(day("October 5th")).toHaveAccessibleName(/selected/);
      expect(day("October 14th")).not.toHaveAccessibleName(/selected/);
    });
  });
});
