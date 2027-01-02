import type { RateLimitWarningData } from "@/app/components/RateLimitWarning";

/**
 * Transient stream part that refreshes the amount in a monthly usage warning
 * the chat already shows. It is a separate part type so clients that predate
 * it ignore it, and it can never open, reopen or replace a warning.
 */
export const MONTHLY_USAGE_PROGRESS_PART_TYPE = "data-monthly-usage-progress";

export interface MonthlyUsageProgressData {
  /** Reset of the billing period the amount belongs to, as an ISO string. */
  resetTime: string;
  limitDollars: number;
  /** Cent-rounded, as the warning shows it. */
  usedDollars: number;
  /** 1-99: a progress update never reports an exhausted bucket. */
  remainingPercent: number;
}

type RefreshableWarning = Extract<
  RateLimitWarningData,
  { warningType: "token-bucket" }
> & { usedDollars: number; limitDollars: number };

const toCents = (dollars: number) => Math.round(dollars * 100);

/** The paid included-usage warning before its cut-off: the only one this updates. */
const isRefreshableMonthlyWarning = (
  warning: RateLimitWarningData,
): warning is RefreshableWarning =>
  warning.warningType === "token-bucket" &&
  warning.bucketType === "monthly" &&
  warning.allowancePeriod === undefined &&
  warning.subscription !== "free" &&
  !warning.cutOff &&
  warning.remainingPercent > 0 &&
  (warning.capReason === undefined ||
    warning.capReason === "monthly_near_limit") &&
  warning.usedDollars !== undefined &&
  warning.limitDollars !== undefined;

/**
 * One chat's latest amount for the warning it shows. Only the mounted warning
 * subscribes, so an update re-renders that banner and not the chat.
 */
export interface MonthlyUsageProgressStore {
  /** Record the warning the chat now shows, or null once it shows none. */
  track(warning: RateLimitWarningData | null): void;
  /** Apply a raw progress part to the tracked warning. */
  apply(raw: unknown): void;
  subscribe(listener: () => void): () => void;
  /** What to render for `warning`: its latest amount when it is the tracked one. */
  resolve(warning: RateLimitWarningData): RateLimitWarningData;
}

export function createMonthlyUsageProgressStore(): MonthlyUsageProgressStore {
  let tracked: RateLimitWarningData | null = null;
  let latest: RefreshableWarning | null = null;
  const listeners = new Set<() => void>();
  return {
    track(warning) {
      tracked = warning;
      latest = warning && isRefreshableMonthlyWarning(warning) ? warning : null;
    },
    apply(raw) {
      if (!latest || !raw || typeof raw !== "object") return;
      const { resetTime, limitDollars, usedDollars, remainingPercent } =
        raw as Partial<MonthlyUsageProgressData>;
      if (
        resetTime !== latest.resetTime.toISOString() ||
        limitDollars !== latest.limitDollars ||
        typeof usedDollars !== "number" ||
        !Number.isFinite(usedDollars) ||
        usedDollars < 0 ||
        toCents(usedDollars) > toCents(limitDollars) ||
        toCents(usedDollars) === toCents(latest.usedDollars) ||
        typeof remainingPercent !== "number" ||
        !Number.isInteger(remainingPercent) ||
        remainingPercent < 1 ||
        remainingPercent > 99
      )
        return;
      latest = { ...latest, usedDollars, remainingPercent };
      for (const listener of listeners) listener();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    resolve(warning) {
      return warning === tracked && latest ? latest : warning;
    },
  };
}
