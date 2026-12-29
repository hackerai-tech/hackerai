import "@testing-library/jest-dom";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  FindingExportMenu,
  FindingExportUnavailableError,
} from "../FindingExportMenu";
import { downloadFindingsReport } from "@/lib/findings/export-client";
import { captureFindingEvent } from "@/lib/findings/client-telemetry";
import { toast } from "sonner";
import { useConvex } from "convex/react";
import type { FindingDetailRecord } from "@/types/finding";
jest.mock("sonner", () => ({
  toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() },
}));
jest.mock("@/lib/findings/export-client", () => ({
  downloadFindingsReport: jest.fn(),
}));
jest.mock("@/lib/findings/client-telemetry", () => ({
  captureFindingEvent: jest.fn(),
}));
const record = { finding_id: "f-1", updated_at: 12 } as FindingDetailRecord;
beforeEach(() => jest.clearAllMocks());
it.each([
  ["Markdown", "markdown"],
  ["PDF", "pdf"],
  ["HTML", "html"],
  ["JSON", "json"],
  ["SARIF 2.1", "sarif"],
])("exports the exact selected records as %s", async (label, format) => {
  jest.mocked(downloadFindingsReport).mockResolvedValue({ outcome: "success" });
  render(<FindingExportMenu getFindings={async () => [record]} />);
  await userEvent.click(screen.getByRole("button", { name: "Export report" }));
  await userEvent.click(
    screen.getByRole("menuitem", { name: new RegExp(label) }),
  );
  await waitFor(() =>
    expect(downloadFindingsReport).toHaveBeenCalledWith([record], format),
  );
  expect(captureFindingEvent).toHaveBeenCalledWith(
    expect.objectContaining({
      phase: "save",
      outcome: "success",
      format,
      result_count: 1,
    }),
  );
});
it("does not export partial selections after an unavailable record", async () => {
  render(
    <FindingExportMenu
      getFindings={async () => {
        throw new FindingExportUnavailableError();
      }}
    />,
  );
  await userEvent.click(screen.getByRole("button", { name: "Export report" }));
  await userEvent.click(screen.getByRole("menuitem", { name: /JSON/ }));
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith(
      "Some findings are no longer available. Nothing was exported.",
    ),
  );
  expect(downloadFindingsReport).not.toHaveBeenCalled();
});
it("blocks a second export and announces progress until the first finishes", async () => {
  let finish!: (value: { outcome: "success" }) => void;
  jest.mocked(downloadFindingsReport).mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  render(<FindingExportMenu getFindings={async () => [record]} />);
  await userEvent.click(screen.getByRole("button", { name: "Export report" }));
  await userEvent.click(screen.getByRole("menuitem", { name: /PDF/ }));
  const busyTrigger = await screen.findByRole("button", {
    name: /Exporting…/,
  });
  expect(busyTrigger).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByRole("status")).toHaveTextContent("Preparing export…");
  // The busy trigger doesn't reopen the formats, so nothing starts twice.
  await userEvent.click(busyTrigger);
  expect(screen.queryAllByRole("menuitem")).toHaveLength(0);
  expect(downloadFindingsReport).toHaveBeenCalledTimes(1);

  await act(async () => finish({ outcome: "success" }));
  // Formats become available again once the first export settles.
  expect(screen.getByRole("status")).toHaveTextContent("");
  await userEvent.click(screen.getByRole("button", { name: "Export report" }));
  expect(screen.getAllByRole("menuitem")).toHaveLength(5);
  for (const item of screen.getAllByRole("menuitem"))
    expect(item).not.toHaveAttribute("aria-disabled");
});
it("keeps keyboard focus on the trigger while a keyboard-chosen export is pending", async () => {
  let finish!: (value: { outcome: "success" }) => void;
  jest.mocked(downloadFindingsReport).mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  render(<FindingExportMenu getFindings={async () => [record]} />);
  screen.getByRole("button", { name: "Export report" }).focus();
  await userEvent.keyboard("{Enter}");
  expect(screen.getByRole("menuitem", { name: /Markdown/ })).toHaveFocus();
  await userEvent.keyboard("{Enter}");

  const busyTrigger = await screen.findByRole("button", {
    name: /Exporting…/,
  });
  expect(busyTrigger).toHaveFocus();
  // Enter on the busy trigger neither reopens the menu nor exports again.
  await userEvent.keyboard("{Enter}");
  expect(screen.queryAllByRole("menuitem")).toHaveLength(0);
  expect(downloadFindingsReport).toHaveBeenCalledTimes(1);
  expect(downloadFindingsReport).toHaveBeenCalledWith([record], "markdown");

  await act(async () => finish({ outcome: "success" }));
  expect(screen.getByRole("button", { name: "Export report" })).toHaveFocus();
});
it("records cancellation without calling it a successful export", async () => {
  jest
    .mocked(downloadFindingsReport)
    .mockResolvedValue({ outcome: "canceled" });
  render(<FindingExportMenu getFindings={async () => [record]} />);
  await userEvent.click(screen.getByRole("button", { name: "Export report" }));
  await userEvent.click(screen.getByRole("menuitem", { name: /JSON/ }));
  await waitFor(() =>
    expect(captureFindingEvent).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "canceled", phase: "save" }),
    ),
  );
  expect(toast.error).not.toHaveBeenCalled();
});

describe("independent check in exports", () => {
  const second = { finding_id: "f-2", updated_at: 3 } as FindingDetailRecord;
  const check = (status: string) => ({
    status,
    outdated: false,
    origin: "automatic",
    subagent_id: "sa_internal",
    summary: "The control returned the same data.",
  });
  // The shared Convex mock returns one client for every render.
  const query = renderHook(() => useConvex()).result.current
    .query as unknown as jest.Mock;
  const rollout = (enabled: boolean, ok = true) => {
    global.fetch = jest.fn(async () => ({
      ok,
      json: async () => ({ enabled }),
    })) as unknown as typeof fetch;
  };
  const checks = (byId: Record<string, unknown>) =>
    query.mockImplementation(
      (async (_ref: unknown, args: any) => byId[args.findingId]) as never,
    );
  const exportAs = async (records: FindingDetailRecord[]) => {
    render(<FindingExportMenu getFindings={async () => records} />);
    await userEvent.click(
      screen.getByRole("button", { name: "Export report" }),
    );
    await userEvent.click(screen.getByRole("menuitem", { name: /Markdown/ }));
  };
  beforeEach(() => {
    query.mockReset();
    jest
      .mocked(downloadFindingsReport)
      .mockResolvedValue({ outcome: "success" });
  });
  afterEach(() => {
    delete (global as { fetch?: unknown }).fetch;
  });

  it.each([
    ["off", false, true],
    ["unreadable", true, false],
  ])(
    "exports the unchanged record, reading no check, with the flag %s",
    async (_name, enabled, ok) => {
      rollout(enabled, ok);
      await exportAs([record]);
      await waitFor(() =>
        expect(downloadFindingsReport).toHaveBeenCalledWith(
          [record],
          "markdown",
        ),
      );
      expect(query).not.toHaveBeenCalled();
    },
  );

  it("adds a verdict, without its internal ids, and nothing where there is none", async () => {
    rollout(true);
    checks({ "f-1": check("confirmed"), "f-2": check("not_checked") });
    await exportAs([record, second]);
    await waitFor(() => expect(downloadFindingsReport).toHaveBeenCalled());
    expect(jest.mocked(downloadFindingsReport).mock.calls[0][0]).toEqual([
      {
        ...record,
        independent_check: {
          status: "confirmed",
          outdated: false,
          summary: "The control returned the same data.",
        },
      },
      second,
    ]);
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("warns before exporting a refuted finding, and exports nothing on Cancel", async () => {
    rollout(true);
    checks({ "f-1": check("refuted"), "f-2": check("confirmed") });
    await exportAs([record, second]);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("1 of the 2 selected findings");
    expect(dialog).toHaveTextContent("refuted");
    expect(downloadFindingsReport).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() =>
      expect(captureFindingEvent).toHaveBeenCalledWith(
        expect.objectContaining({ phase: "save", outcome: "canceled" }),
      ),
    );
    expect(downloadFindingsReport).not.toHaveBeenCalled();
    // The menu is usable again.
    expect(screen.getByRole("button", { name: "Export report" })).toBeEnabled();
  });

  it("exports a refuted finding once the user confirms", async () => {
    rollout(true);
    checks({ "f-1": { ...check("refuted"), outdated: true } });
    await exportAs([record]);
    await userEvent.click(
      await screen.findByRole("button", { name: "Export anyway" }),
    );
    await waitFor(() =>
      expect(downloadFindingsReport).toHaveBeenCalledTimes(1),
    );
    expect(
      jest.mocked(downloadFindingsReport).mock.calls[0][0][0].independent_check
        ?.status,
    ).toBe("refuted");
  });

  it("exports nothing when a check that may be a refutation cannot be read", async () => {
    rollout(true);
    query.mockRejectedValue(new Error("offline"));
    await exportAs([record]);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Could not export report. Try again.",
      ),
    );
    expect(downloadFindingsReport).not.toHaveBeenCalled();
  });

  it("exports nothing when getLatestCheck returns null for an unavailable finding", async () => {
    rollout(true);
    checks({ "f-1": null });
    await exportAs([record]);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Some findings are no longer available. Nothing was exported.",
      ),
    );
    expect(downloadFindingsReport).not.toHaveBeenCalled();
  });

  it("fails closed when checks were already enabled and the rollout re-check fails", async () => {
    rollout(false, false);
    render(
      <FindingExportMenu
        getFindings={async () => [record]}
        knownChecksEnabled
      />,
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Export report" }),
    );
    await userEvent.click(screen.getByRole("menuitem", { name: /Markdown/ }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Could not export report. Try again.",
      ),
    );
    expect(downloadFindingsReport).not.toHaveBeenCalled();
  });
});
