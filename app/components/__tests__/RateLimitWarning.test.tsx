jest.mock("../BlockedChatBillingRecovery", () => ({
  BlockedChatBillingRecovery: ({
    children,
  }: {
    children: import("react").ReactNode;
  }) =>
    require("react").createElement(
      "div",
      { "data-testid": "billing-recovery" },
      children,
    ),
}));
import "@testing-library/jest-dom";
import { describe, expect, it, jest, beforeEach } from "@jest/globals";
import { act, render, screen } from "@testing-library/react";
import { parseRateLimitWarning } from "@/lib/utils/parse-rate-limit-warning";
import { createMonthlyUsageProgressStore } from "@/lib/chat/monthly-usage-progress";
import { setMockQueryResult } from "@/__mocks__/convex-react";

const monthlyWarning = {
  warningType: "token-bucket" as const,
  bucketType: "monthly" as const,
  remainingPercent: 3,
  resetTime: new Date(Date.now() + 9 * 24 * 60 * 60_000),
  subscription: "pro-plus" as const,
  capReason: "monthly_near_limit",
  usedDollars: 57.99,
  limitDollars: 60,
};

jest.mock("@/lib/analytics/client", () => ({
  captureAddCreditCtaClick: jest.fn(),
  captureAddCreditCtaImpression: jest.fn(),
  captureUpgradeCtaImpression: jest.fn(),
}));

jest.mock("@/lib/utils/settings-dialog", () => ({
  openSettingsDialog: jest.fn(),
}));

const { RateLimitWarning } = require("../RateLimitWarning");
const {
  captureAddCreditCtaImpression,
  captureUpgradeCtaImpression,
} = require("@/lib/analytics/client");

describe("RateLimitWarning", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    setMockQueryResult(null);
  });

  it("removes an existing monthly warning as soon as purchased credit becomes usable", () => {
    const { rerender } = render(
      <RateLimitWarning data={monthlyWarning} onDismiss={jest.fn()} />,
    );
    expect(screen.getByRole("button", { name: "Add Credits" })).toBeVisible();

    setMockQueryResult({ extraUsageAvailable: true, hasBalance: true });
    rerender(<RateLimitWarning data={monthlyWarning} onDismiss={jest.fn()} />);
    expect(screen.queryByTestId("rate-limit-warning")).not.toBeInTheDocument();

    setMockQueryResult({ extraUsageAvailable: false, hasBalance: false });
    rerender(<RateLimitWarning data={monthlyWarning} onDismiss={jest.fn()} />);
    expect(screen.getByRole("button", { name: "Add Credits" })).toBeVisible();
  });

  it.each(["pro", "pro-plus", "ultra"] as const)(
    "hides the near-limit banner and purchase impressions for %s with usable credit",
    (subscription) => {
      setMockQueryResult({ extraUsageAvailable: true, hasBalance: true });
      render(
        <RateLimitWarning
          data={{ ...monthlyWarning, subscription }}
          onDismiss={jest.fn()}
        />,
      );
      expect(
        screen.queryByTestId("rate-limit-warning"),
      ).not.toBeInTheDocument();
      expect(captureAddCreditCtaImpression).not.toHaveBeenCalled();
      expect(captureUpgradeCtaImpression).not.toHaveBeenCalled();
    },
  );

  it("shows the latest Agent usage for the warning the chat tracks", () => {
    const store = createMonthlyUsageProgressStore();
    const warning = {
      ...monthlyWarning,
      usedDollars: 50.38,
      remainingPercent: 16,
    };
    store.track(warning);
    const { rerender } = render(
      <RateLimitWarning
        data={warning}
        onDismiss={jest.fn()}
        monthlyUsageProgress={store}
      />,
    );
    expect(screen.getByText(/used \$50\.38 of \$60\.00 \(84%\)/)).toBeVisible();

    act(() =>
      store.apply({
        resetTime: warning.resetTime.toISOString(),
        limitDollars: 60,
        usedDollars: 51.4,
        remainingPercent: 14,
      }),
    );
    expect(screen.getByText(/used \$51\.40 of \$60\.00 \(86%\)/)).toBeVisible();
    expect(captureAddCreditCtaImpression).toHaveBeenCalledTimes(1);
    expect(captureUpgradeCtaImpression).toHaveBeenCalledTimes(1);

    // A warning the chat has not tracked keeps its own amount.
    const next = { ...warning, usedDollars: 54, remainingPercent: 10 };
    rerender(
      <RateLimitWarning
        data={next}
        onDismiss={jest.fn()}
        monthlyUsageProgress={store}
      />,
    );
    expect(screen.getByText(/used \$54\.00 of \$60\.00 \(90%\)/)).toBeVisible();
  });

  it("waits for the wallet query without flashing a purchase CTA", () => {
    setMockQueryResult(undefined);
    const { rerender } = render(
      <RateLimitWarning data={monthlyWarning} onDismiss={jest.fn()} />,
    );
    expect(screen.queryByTestId("rate-limit-warning")).not.toBeInTheDocument();
    expect(captureAddCreditCtaImpression).not.toHaveBeenCalled();
    setMockQueryResult({ extraUsageAvailable: false, hasBalance: false });
    rerender(<RateLimitWarning data={monthlyWarning} onDismiss={jest.fn()} />);
    expect(screen.getByRole("button", { name: "Add Credits" })).toBeVisible();
    expect(captureAddCreditCtaImpression).toHaveBeenCalledTimes(1);
  });

  it.each([
    { reason: "disabled", extraUsageAvailable: false, hasBalance: true },
    { reason: "empty", extraUsageAvailable: false, hasBalance: false },
    { reason: "available", extraUsageAvailable: true, hasBalance: false },
  ])(
    "keeps the warning without usable prepaid credit: $reason / balance $hasBalance",
    (wallet) => {
      setMockQueryResult(wallet);
      render(<RateLimitWarning data={monthlyWarning} onDismiss={jest.fn()} />);
      expect(screen.getByTestId("rate-limit-warning")).toBeVisible();
    },
  );

  it("hides mid-stream near-limit warnings without a cap reason", () => {
    setMockQueryResult({ extraUsageAvailable: true, hasBalance: true });
    render(
      <RateLimitWarning
        data={{ ...monthlyWarning, capReason: undefined, midStream: true }}
        onDismiss={jest.fn()}
      />,
    );
    expect(screen.queryByTestId("rate-limit-warning")).not.toBeInTheDocument();
  });

  it.each(["monthly_exhausted", "extra_usage_cap", "team_member_cap"])(
    "preserves actual cutoff warnings even with personal credit: %s",
    (capReason) => {
      setMockQueryResult({ extraUsageAvailable: true, hasBalance: true });
      render(
        <RateLimitWarning
          data={{
            ...monthlyWarning,
            remainingPercent: 0,
            capReason,
            cutOff: true,
          }}
          onDismiss={jest.fn()}
        />,
      );
      expect(screen.getByText(/this response was cut off/i)).toBeVisible();
    },
  );

  it.each(["free", "team"] as const)(
    "preserves %s warnings regardless of personal credit",
    (subscription) => {
      setMockQueryResult({ extraUsageAvailable: true, hasBalance: true });
      render(
        <RateLimitWarning
          data={{ ...monthlyWarning, subscription }}
          onDismiss={jest.fn()}
        />,
      );
      expect(screen.getByTestId("rate-limit-warning")).toBeVisible();
    },
  );

  it("uses generic copy for free monthly exhaustion", () => {
    render(
      <RateLimitWarning
        data={{
          warningType: "token-bucket",
          bucketType: "monthly",
          remainingPercent: 0,
          resetTime: new Date(Date.now() + 60_000),
          subscription: "free",
          capReason: "free_monthly_exhausted",
        }}
        onDismiss={jest.fn()}
      />,
    );

    expect(
      screen.getByText(/You've reached your free monthly usage limit/i),
    ).toHaveTextContent("Upgrade for higher limits");
    expect(screen.queryByText(/Agent/i)).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /keep going/i }),
    ).toBeInTheDocument();
  });

  it("keeps limit and reset copy but drops purchase advice without billing", () => {
    const {
      BillingAvailabilityProvider,
    } = require("@/app/contexts/BillingAvailability");
    const { rerender } = render(
      <BillingAvailabilityProvider billingEnabled={false}>
        <RateLimitWarning
          data={{
            warningType: "token-bucket",
            bucketType: "monthly",
            remainingPercent: 0,
            resetTime: new Date(Date.now() + 60_000),
            subscription: "free",
            capReason: "free_monthly_exhausted",
          }}
          onDismiss={jest.fn()}
        />
      </BillingAvailabilityProvider>,
    );
    // Billing recovery would replace the notice for organization members.
    expect(screen.queryByTestId("billing-recovery")).not.toBeInTheDocument();
    const freeLimit = screen.getByText(
      /You've reached your free monthly usage limit/i,
    );
    expect(freeLimit).toHaveTextContent(/Resets in/);
    expect(freeLimit).not.toHaveTextContent(/upgrade/i);

    rerender(
      <BillingAvailabilityProvider billingEnabled={false}>
        <RateLimitWarning
          data={{
            ...monthlyWarning,
            subscription: "pro",
            remainingPercent: 0,
            cutOff: true,
            capReason: "monthly_exhausted",
          }}
          onDismiss={jest.fn()}
        />
      </BillingAvailabilityProvider>,
    );
    const paidLimit = screen.getByText(/You've reached your monthly limit/i);
    expect(paidLimit).toHaveTextContent(/Resets in/);
    expect(paidLimit).not.toHaveTextContent(/credits|upgrade/i);
  });

  it.each([
    ["refill", 0, /one.time refill/i],
    ["refill", 20, /one.time refill/i],
    ["intro", 0, /monthly/i],
    ["intro", 20, /monthly/i],
  ] as const)(
    "explains the %s allowance at %d%% remaining",
    (period, left, expected) => {
      const limitDollars = period === "refill" ? 0.25 : 0.5;
      const data = parseRateLimitWarning(
        {
          ...monthlyWarning,
          resetTime: monthlyWarning.resetTime.toISOString(),
          allowancePeriod: period,
          subscription: "free",
          capReason: "free_monthly_exhausted",
          remainingPercent: left,
          cutOff: left === 0,
          usedDollars: limitDollars * (1 - left / 100),
          limitDollars,
          midStream: true,
        },
        { hasUserDismissed: false },
      );
      expect(data).not.toBeNull();
      render(<RateLimitWarning data={data!} onDismiss={jest.fn()} />);
      const warning = screen.getByTestId("rate-limit-warning");
      expect(warning).toHaveTextContent(expected);
      expect(warning).not.toHaveTextContent(/weekly|resets in/i);
      if (left === 0) expect(warning).toHaveTextContent(/cut off|stopped/i);
      else
        expect(warning).toHaveTextContent(
          period === "refill" ? "$0.20" : "$0.40",
        );
    },
  );

  it("names the weekly Free allowance when that week is exhausted", () => {
    render(
      <RateLimitWarning
        data={{
          warningType: "token-bucket",
          bucketType: "monthly",
          allowancePeriod: "weekly",
          remainingPercent: 0,
          // Half an hour of slack keeps the countdown at "3 days".
          resetTime: new Date(Date.now() + (72 * 60 + 30) * 60 * 1000),
          subscription: "free",
          capReason: "free_monthly_exhausted",
          cutOff: true,
        }}
        onDismiss={jest.fn()}
      />,
    );

    expect(
      screen.getByText(/You've reached your free weekly usage limit/i),
    ).toHaveTextContent("Resets in 3 days");
  });

  it("keeps Agent-specific copy for exhausted Agent daily requests", () => {
    render(
      <RateLimitWarning
        data={{
          warningType: "sliding-window",
          remaining: 0,
          resetTime: new Date(Date.now() + 60_000),
          mode: "agent",
          subscription: "free",
        }}
        onDismiss={jest.fn()}
      />,
    );

    expect(screen.getByText(/free Agent requests/i)).toBeInTheDocument();
  });

  it("explains when a paid Agent run uses the daily free allowance", () => {
    render(
      <RateLimitWarning
        data={{
          warningType: "paid-daily-free-allowance",
          resetTime: new Date(Date.now() + 60_000),
          subscription: "pro",
          mode: "agent",
          costLimitDollars: 0.25,
        }}
        onDismiss={jest.fn()}
      />,
    );

    expect(screen.getByText(/this Agent response/i)).toHaveTextContent(
      "today's free $0.25 allowance",
    );
    expect(screen.getByText(/this Agent response/i)).toHaveTextContent(
      "plan's monthly usage",
    );
    expect(
      screen.getByRole("button", { name: "Add Credits" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /view usage/i }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /upgrade plan/i }),
    ).not.toBeInTheDocument();
  });

  it("names the daily free allowance when a paid run crosses a usage threshold", () => {
    render(
      <RateLimitWarning
        data={{
          warningType: "paid-daily-free-allowance",
          resetTime: new Date(Date.now() + 60_000),
          subscription: "pro",
          mode: "agent",
          costLimitDollars: 0.25,
          usedDollars: 0.2,
          midStream: true,
        }}
        onDismiss={jest.fn()}
      />,
    );

    expect(screen.getByTestId("rate-limit-warning")).toHaveTextContent(
      "$0.20 of today's free $0.25 allowance used. This response stops when it runs out.",
    );
    expect(
      screen.getByRole("button", { name: "Add Credits" }),
    ).toBeInTheDocument();
  });

  it("derives the shown percent from the rounded dollar amounts", () => {
    render(
      <RateLimitWarning
        data={{
          ...monthlyWarning,
          remainingPercent: 21,
          usedDollars: 0.198,
          limitDollars: 0.25,
        }}
        onDismiss={jest.fn()}
      />,
    );

    expect(screen.getByTestId("rate-limit-warning")).toHaveTextContent(
      "You've used $0.20 of $0.25 (80%).",
    );
  });

  it("derives the shown percent from a cent-rounded limit too", () => {
    render(
      <RateLimitWarning
        data={{
          ...monthlyWarning,
          remainingPercent: 21,
          usedDollars: 0.2,
          limitDollars: 0.254,
        }}
        onDismiss={jest.fn()}
      />,
    );

    expect(screen.getByTestId("rate-limit-warning")).toHaveTextContent(
      "You've used $0.20 of $0.25 (80%).",
    );
  });

  it("keeps the shown percent below 100 while usage remains", () => {
    render(
      <RateLimitWarning
        data={{
          ...monthlyWarning,
          remainingPercent: 1,
          usedDollars: 59.75,
          limitDollars: 60,
        }}
        onDismiss={jest.fn()}
      />,
    );

    expect(screen.getByTestId("rate-limit-warning")).toHaveTextContent(
      "You've used $59.75 of $60.00 (99%).",
    );
  });

  it("keeps the shown percent below 100 when used cents round up to the limit", () => {
    render(
      <RateLimitWarning
        data={{
          ...monthlyWarning,
          remainingPercent: 1,
          usedDollars: 59.996,
          limitDollars: 60,
        }}
        onDismiss={jest.fn()}
      />,
    );

    expect(screen.getByTestId("rate-limit-warning")).toHaveTextContent(
      "You've used $60.00 of $60.00 (99%).",
    );
  });

  it("renders legacy Pro Agent run cap copy without upgrade or add-credit CTAs", () => {
    render(
      <RateLimitWarning
        data={{
          warningType: "agent-run-spend-cap",
          resetTime: new Date(Date.now() + 60_000),
          subscription: "pro",
          mode: "agent",
          runCostDollars: 5.24,
          runCapDollars: 5,
          monthlyRemainingDollars: 20,
          capBasis: "fixed_5_dollars",
          premiumContinuationAllowed: true,
        }}
        onDismiss={jest.fn()}
      />,
    );

    expect(screen.getByText(/Pro Agent run paused/i)).toHaveTextContent(
      "$5.24",
    );
    expect(screen.getByText(/legacy per-run safety cap/i)).toHaveTextContent(
      "Continue to keep working",
    );
    expect(
      screen.queryByRole("button", { name: /upgrade plan/i }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /add credits/i }),
    ).not.toBeInTheDocument();
  });

  it("names a scheduled run's per-run budget instead of the Pro cap", () => {
    render(
      <RateLimitWarning
        data={{
          warningType: "agent-run-spend-cap",
          resetTime: new Date(Date.now() + 60_000),
          subscription: "pro",
          mode: "agent",
          runCostDollars: 3.1,
          runCapDollars: 3,
          monthlyRemainingDollars: 20,
          capBasis: "scheduled_run",
          premiumContinuationAllowed: false,
        }}
        onDismiss={jest.fn()}
      />,
    );

    expect(
      screen.getByText(
        /This scheduled run paused after using \$3\.10 of its \$3\.00 per-run budget/,
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/legacy/i)).not.toBeInTheDocument();
  });

  it("uses current-model continuation copy when premium continuation is unavailable", () => {
    render(
      <RateLimitWarning
        data={{
          warningType: "agent-run-spend-cap",
          resetTime: new Date(Date.now() + 60_000),
          subscription: "pro",
          mode: "agent",
          runCostDollars: 5.24,
          runCapDollars: 5,
          monthlyRemainingDollars: 20,
          capBasis: "fixed_5_dollars",
          premiumContinuationAllowed: false,
        }}
        onDismiss={jest.fn()}
      />,
    );

    expect(screen.getByText(/Pro Agent run paused/i)).toHaveTextContent(
      "Continue to keep working",
    );
  });

  it("says usage refills at renewal when a paid cycle ended but has not renewed", () => {
    render(
      <RateLimitWarning
        data={{
          warningType: "extra-usage-active",
          bucketType: "monthly",
          resetTime: new Date(Date.now() - 60_000),
          subscription: "pro",
          capReason: "extra_usage_active",
        }}
        onDismiss={jest.fn()}
      />,
    );

    const warning = screen.getByTestId("rate-limit-warning");
    expect(warning).toHaveTextContent(
      "You're now using extra usage credits. Your usage refills when your plan renews.",
    );
    expect(warning).not.toHaveTextContent(/resets now/i);
  });

  it("keeps timed reset copy for a paid plan on a deployment without billing", () => {
    // Without billing there is no renewal invoice; buckets refill on a timer.
    const {
      BillingAvailabilityProvider,
    } = require("@/app/contexts/BillingAvailability");
    render(
      <BillingAvailabilityProvider billingEnabled={false}>
        <RateLimitWarning
          data={{
            ...monthlyWarning,
            subscription: "pro",
            remainingPercent: 0,
            resetTime: new Date(Date.now() - 60_000),
            capReason: "monthly_exhausted",
          }}
          onDismiss={jest.fn()}
        />
      </BillingAvailabilityProvider>,
    );

    const warning = screen.getByTestId("rate-limit-warning");
    expect(warning).toHaveTextContent(/It resets/);
    expect(warning).not.toHaveTextContent(/when your plan renews/i);
  });

  it("uses extra usage copy when paid overflow credits are active", () => {
    render(
      <RateLimitWarning
        data={{
          warningType: "extra-usage-active",
          bucketType: "monthly",
          resetTime: new Date(Date.now() + 60_000),
          subscription: "pro",
          capReason: "extra_usage_active",
        }}
        onDismiss={jest.fn()}
      />,
    );

    expect(
      screen.getByText(/You're now using extra usage credits/i),
    ).toHaveTextContent("Your monthly limit resets");
    expect(
      screen.queryByText(/You've reached your monthly usage limit/i),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /view usage/i }),
    ).toBeInTheDocument();
  });

  it.each([true, false])(
    "names the spending cap without the subscription reset (cutOff=%s)",
    (cutOff) => {
      render(
        <RateLimitWarning
          data={{
            warningType: "token-bucket",
            bucketType: "monthly",
            remainingPercent: 0,
            resetTime: new Date(Date.now() + 60_000),
            subscription: "ultra",
            capReason: "extra_usage_cap",
            cutOff,
          }}
          onDismiss={jest.fn()}
        />,
      );

      expect(screen.getByText(/extra usage spending limit/i)).toHaveTextContent(
        "Increase your limit to continue",
      );
      expect(screen.queryByText(/resets in/i)).not.toBeInTheDocument();
      expect(screen.getByText(/extra usage spending limit/i)).toHaveTextContent(
        "buying credits won't raise the limit",
      );
      expect(
        screen.queryByText(/extra usage balance is empty/i),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("button", { name: /increase limit/i }),
      ).toBeInTheDocument();
    },
  );
});

it("shows the daily Free Agent allowance and reset on a mid-stream cutoff", () => {
  render(
    <RateLimitWarning
      onDismiss={jest.fn()}
      data={{
        warningType: "token-bucket",
        bucketType: "daily",
        subscription: "free",
        remainingPercent: 0,
        usedDollars: 0.1,
        limitDollars: 0.1,
        capReason: "free_daily_cost_exhausted",
        midStream: true,
        cutOff: true,
        resetTime: new Date(Date.now() + 3600000),
      }}
    />,
  );
  expect(
    screen.getByText(
      /today's free Agent allowance and this response was cut off/,
    ),
  ).toBeVisible();
  expect(screen.getByText(/midnight UTC/)).toBeVisible();
  expect(screen.getByRole("button", { name: "Keep going" })).toBeVisible();
  expect(screen.queryByText(/monthly usage/)).not.toBeInTheDocument();
});
