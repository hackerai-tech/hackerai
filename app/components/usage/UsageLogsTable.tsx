"use client";

import { useState, useMemo } from "react";
import { usePaginatedQuery } from "convex/react";
import { api } from "@/convex/_generated/api";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { RefreshCw, Download, ChevronDown } from "lucide-react";
import { TokenBreakdownTooltip } from "@/app/components/usage/TokenBreakdownTooltip";
import {
  getUsageChargeBreakdown,
  type UsageLogBilling,
} from "@/app/components/usage/usage-charge";
import type { DateRange } from "react-day-picker";
import { serializeSpreadsheetCsv } from "@/lib/utils/spreadsheet-export";
import {
  getUsageModelDisplay,
  USAGE_MODEL_NOT_RECORDED,
} from "@/convex/lib/usageModelSelection";

type Preset = "1d" | "7d" | "30d" | "custom";

const PRESET_OPTIONS: { value: Exclude<Preset, "custom">; label: string }[] = [
  { value: "1d", label: "1d" },
  { value: "7d", label: "7d" },
  { value: "30d", label: "30d" },
];

const INITIAL_NUM_ITEMS = 100;

const daysAgo = (n: number): Date => {
  const d = new Date();
  d.setDate(d.getDate() - n);
  d.setHours(0, 0, 0, 0);
  return d;
};

const startOfDay = (d: Date): Date => {
  const copy = new Date(d);
  copy.setHours(0, 0, 0, 0);
  return copy;
};

const endOfDay = (d: Date): Date => {
  const copy = new Date(d);
  copy.setHours(23, 59, 59, 999);
  return copy;
};

const fmtShort = (d: Date): string =>
  d.toLocaleDateString("en-US", { month: "short", day: "numeric" });

const formatCost = (dollars: number): string => {
  if (dollars === 0) return "$0.00";
  if (dollars < 0.01) return `$${dollars.toFixed(4)}`;
  return `$${dollars.toFixed(2)}`;
};

const formatTimestamp = (ms: number): string => {
  const date = new Date(ms);
  return date.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
};

const getUsageBillingLabel = (log: UsageLogBilling): string => {
  const hasIncludedPoints = (log.included_points_deducted ?? 0) > 0;
  const hasExtraUsagePoints = (log.extra_usage_points_deducted ?? 0) > 0;

  if (log.type === "mixed" || (hasIncludedPoints && hasExtraUsagePoints)) {
    return "Included + Extra";
  }
  if (log.type === "extra" || hasExtraUsagePoints) return "Extra";
  return "Included";
};

const formatFallbackUsed = (fallbackUsed: boolean | undefined): string =>
  fallbackUsed === undefined
    ? USAGE_MODEL_NOT_RECORDED
    : fallbackUsed
      ? "Yes"
      : "No";

const UsageLogsTable = () => {
  const [preset, setPreset] = useState<Preset>("30d");
  const [customRange, setCustomRange] = useState<DateRange | undefined>();
  const [draftRange, setDraftRange] = useState<DateRange | undefined>();
  const [calendarOpen, setCalendarOpen] = useState(false);

  const { start, end } = useMemo(() => {
    if (preset === "custom" && customRange?.from) {
      return {
        start: startOfDay(customRange.from),
        end: customRange.to
          ? endOfDay(customRange.to)
          : endOfDay(customRange.from),
      };
    }
    const days = preset === "1d" ? 1 : preset === "7d" ? 7 : 30;
    return { start: daysAgo(days), end: new Date() };
  }, [preset, customRange]);

  const dateLabel = `${fmtShort(start)} - ${fmtShort(end)}`;

  const handlePresetClick = (value: Exclude<Preset, "custom">) => {
    setPreset(value);
    setCustomRange(undefined);
  };

  // Every opening starts from the applied range, so a draft left by Cancel,
  // Escape or an outside click is discarded.
  const handleCalendarOpenChange = (open: boolean) => {
    if (open) setDraftRange(customRange);
    setCalendarOpen(open);
  };

  const handleCalendarApply = () => {
    setCustomRange(draftRange);
    setPreset("custom");
    setCalendarOpen(false);
  };

  const { results, status, loadMore } = usePaginatedQuery(
    api.usageLogs.getUserUsageLogs,
    { startDate: start.getTime(), endDate: end.getTime() },
    { initialNumItems: INITIAL_NUM_ITEMS },
  );

  const isLoadingFirst = status === "LoadingFirstPage";
  const isLoadingMore = status === "LoadingMore";
  const canLoadMore = status === "CanLoadMore";

  const handleExportCsv = () => {
    if (results.length === 0) return;

    const headers = [
      "Date",
      "Type",
      "Model",
      "Fallback used",
      "Cache Read",
      "Cache Write",
      "Input",
      "Output",
      "Total Tokens",
      "Cost",
      "Included Cost",
      "Extra Usage Cost",
    ];
    const rows = results.map((log) => {
      const {
        componentBreakdownAvailable,
        includedChargeDollars,
        extraUsageChargeDollars,
        totalChargeDollars,
      } = getUsageChargeBreakdown(log);
      const { label, fallbackUsed } = getUsageModelDisplay(log);
      return [
        new Date(log._creationTime).toISOString(),
        getUsageBillingLabel(log),
        label,
        formatFallbackUsed(fallbackUsed),
        (log.cache_read_tokens ?? 0).toString(),
        (log.cache_write_tokens ?? 0).toString(),
        log.input_tokens.toString(),
        log.output_tokens.toString(),
        log.total_tokens.toString(),
        formatCost(totalChargeDollars),
        componentBreakdownAvailable ? formatCost(includedChargeDollars) : "",
        componentBreakdownAvailable ? formatCost(extraUsageChargeDollars) : "",
      ];
    });

    const csvContent = serializeSpreadsheetCsv([headers, ...rows]);
    const blob = new Blob([csvContent], { type: "text/csv" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `usage-${new Date().toISOString().split("T")[0]}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-3">
      {/* Controls */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2">
          <Popover open={calendarOpen} onOpenChange={handleCalendarOpenChange}>
            <PopoverTrigger asChild>
              <Button
                variant="outline"
                size="sm"
                className="h-8 text-xs gap-1.5"
                aria-label="Pick custom date range"
              >
                {dateLabel}
                <ChevronDown className="h-3 w-3 text-muted-foreground" />
              </Button>
            </PopoverTrigger>
            <PopoverContent className="w-auto p-0" align="start">
              <Calendar
                mode="range"
                selected={draftRange}
                onSelect={setDraftRange}
                numberOfMonths={1}
                disabled={{ after: new Date() }}
                defaultMonth={start}
              />
              <div className="flex items-center justify-end gap-2 border-t px-3 py-2">
                <Button
                  variant="ghost"
                  size="sm"
                  className="h-7 text-xs"
                  onClick={() => setCalendarOpen(false)}
                >
                  Cancel
                </Button>
                <Button
                  size="sm"
                  className="h-7 text-xs"
                  disabled={!draftRange?.from}
                  onClick={handleCalendarApply}
                >
                  Apply
                </Button>
              </div>
            </PopoverContent>
          </Popover>

          <div className="flex items-center rounded-md border bg-background">
            {PRESET_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => handlePresetClick(option.value)}
                className={`px-2.5 py-1 text-xs font-medium transition-colors ${
                  preset === option.value
                    ? "bg-muted text-foreground"
                    : "text-muted-foreground hover:text-foreground"
                } ${option.value === "1d" ? "rounded-l-md" : ""} ${option.value === "30d" ? "rounded-r-md" : ""}`}
                aria-label={`Show ${option.label} range`}
              >
                {option.label}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={handleExportCsv}
            disabled={results.length === 0}
            className="h-8 text-xs gap-1.5"
            aria-label="Export usage data as CSV"
          >
            <Download className="h-3.5 w-3.5" />
            Export CSV
          </Button>
        </div>
      </div>

      {/* Table */}
      <div className="overflow-x-auto rounded-md border">
        <table className="w-full text-xs">
          <thead>
            <tr className="border-b bg-muted/50">
              <th className="px-3 py-2.5 text-left font-medium text-muted-foreground">
                Date
              </th>
              <th className="px-3 py-2.5 text-left font-medium text-muted-foreground">
                Type
              </th>
              <th className="px-3 py-2.5 text-left font-medium text-muted-foreground">
                Selected model
              </th>
              <th className="px-3 py-2.5 text-right font-medium text-muted-foreground">
                Tokens
              </th>
              <th className="px-3 py-2.5 text-right font-medium text-muted-foreground">
                Cost
              </th>
            </tr>
          </thead>
          <tbody>
            {isLoadingFirst ? (
              <tr>
                <td colSpan={5} className="px-3 py-8 text-center">
                  <div className="flex items-center justify-center gap-2 text-muted-foreground">
                    <RefreshCw className="h-3.5 w-3.5 animate-spin" />
                    <span>Loading usage history...</span>
                  </div>
                </td>
              </tr>
            ) : results.length === 0 ? (
              <tr>
                <td
                  colSpan={5}
                  className="px-3 py-8 text-center text-muted-foreground"
                >
                  No usage data for this period.
                </td>
              </tr>
            ) : (
              results.map((log) => {
                const billingLabel = getUsageBillingLabel(log);
                const {
                  componentBreakdownAvailable,
                  includedChargeDollars,
                  extraUsageChargeDollars,
                  totalChargeDollars,
                } = getUsageChargeBreakdown(log);
                const model = getUsageModelDisplay(log);
                return (
                  <tr
                    key={log._id}
                    className="border-b last:border-b-0 hover:bg-muted/30 transition-colors"
                  >
                    <td className="px-3 py-2.5 text-muted-foreground whitespace-nowrap">
                      {formatTimestamp(log._creationTime)}
                    </td>
                    <td className="px-3 py-2.5 text-muted-foreground whitespace-nowrap">
                      {billingLabel}
                    </td>
                    <td className="min-w-28 px-3 py-2.5 whitespace-nowrap">
                      <div
                        className={
                          model.label === USAGE_MODEL_NOT_RECORDED
                            ? "text-muted-foreground"
                            : "text-foreground"
                        }
                      >
                        {model.label}
                      </div>
                      {model.fallbackUsed ? (
                        <div className="mt-0.5 text-[11px] leading-4 text-muted-foreground/80">
                          Fallback used
                        </div>
                      ) : null}
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-muted-foreground">
                      <TokenBreakdownTooltip
                        totalTokens={log.total_tokens}
                        inputTokens={log.input_tokens}
                        outputTokens={log.output_tokens}
                        cacheReadTokens={log.cache_read_tokens}
                        cacheWriteTokens={log.cache_write_tokens}
                      />
                    </td>
                    <td className="px-3 py-2.5 text-right tabular-nums text-muted-foreground">
                      <div>{formatCost(totalChargeDollars)}</div>
                      {billingLabel === "Included + Extra" &&
                      componentBreakdownAvailable ? (
                        <div className="mt-0.5 text-[11px] leading-4 text-muted-foreground/80">
                          Included {formatCost(includedChargeDollars)} + Extra{" "}
                          {formatCost(extraUsageChargeDollars)}
                        </div>
                      ) : null}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      {/* Load more */}
      {(canLoadMore || isLoadingMore) && (
        <div className="flex items-center justify-between pt-1">
          <p className="text-xs text-muted-foreground">
            {results.length} results loaded
          </p>
          <div className="flex items-center gap-1.5">
            <Button
              variant="outline"
              size="sm"
              onClick={() => loadMore(100)}
              disabled={isLoadingMore}
              className="h-7 px-2.5 text-xs"
              aria-label="Load 100 more results"
            >
              {isLoadingMore ? (
                <RefreshCw className="h-3 w-3 animate-spin mr-1" />
              ) : null}
              +100
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => loadMore(400)}
              disabled={isLoadingMore}
              className="h-7 px-2.5 text-xs"
              aria-label="Load 400 more results"
            >
              +400
            </Button>
          </div>
        </div>
      )}
    </div>
  );
};

export { UsageLogsTable };
