import "@testing-library/jest-dom";
import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { PAID_FUNNEL_EVENTS } from "@/lib/analytics/paid-funnel";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mockCancelSubscription = jest.fn();
const mockGetRetentionOffers = jest.fn();
const mockPauseSubscription = jest.fn();
const mockDowngradeSubscription = jest.fn();
const mockReloadWithEntitlementRefresh = jest.fn();
const mockCaptureAuthenticatedEvent = jest.fn();
const mockToastSuccess = jest.fn();
const mockHandleUpgrade = jest.fn();

jest.mock("@/app/contexts/GlobalState", () => ({
  useGlobalState: () => ({
    subscription: "pro",
  }),
}));

jest.mock("@/lib/billing/client", () => ({
  cancelSubscription: mockCancelSubscription,
  getRetentionOffers: mockGetRetentionOffers,
  pauseSubscription: mockPauseSubscription,
  downgradeSubscription: mockDowngradeSubscription,
}));

jest.mock("@/app/hooks/useUpgrade", () => ({
  useUpgrade: () => ({
    handleUpgrade: mockHandleUpgrade,
    upgradeLoading: false,
  }),
}));

jest.mock("@/lib/auth/entitlement-refresh-navigation", () => ({
  reloadWithEntitlementRefresh: mockReloadWithEntitlementRefresh,
}));

jest.mock("@/lib/analytics/client", () => ({
  captureAuthenticatedEvent: mockCaptureAuthenticatedEvent,
}));

jest.mock("sonner", () => ({
  toast: {
    error: jest.fn(),
    success: mockToastSuccess,
  },
}));

const CancelSubscriptionDialog = require("../CancelSubscriptionDialog")
  .default as typeof import("../CancelSubscriptionDialog").default;

const PAUSE_EFFECTIVE_AT = Date.UTC(2026, 9, 1, 12);
const PAUSE_RESUME_AT = Date.UTC(2026, 11, 1, 12);

const OFFER_IMPRESSION_ID = "3f1c2b9a-6d4e-4a7b-9c2d-1e0f5a6b7c8d";
const mockRandomUUID = jest.fn(() => OFFER_IMPRESSION_ID);
Object.defineProperty(globalThis.crypto, "randomUUID", {
  value: mockRandomUUID,
  configurable: true,
});

function longDate(timestamp: number) {
  return new Intl.DateTimeFormat(undefined, {
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(new Date(timestamp));
}

function usd(amount: number) {
  return new Intl.NumberFormat(undefined, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: Number.isInteger(amount) ? 0 : 2,
  })
    .format(amount)
    .replace(/\s+/g, " ");
}

function retentionOffers(
  overrides: {
    pause?: boolean;
    downgrade?: boolean;
    renewalCharge?: boolean;
    downgradeNow?: boolean;
  } = {},
) {
  const pause = overrides.pause ?? true;
  const downgrade = overrides.downgrade ?? false;
  return {
    downgrade: downgrade
      ? {
          eligible: true,
          targetTier: "pro",
          targetPlan: "pro-monthly-plan",
          targetAmountDollars: 25,
          currentAmountDollars: 60,
          currency: "usd",
          timing: overrides.downgradeNow ? "now" : "period_end",
          ...(!overrides.downgradeNow && { effectiveAt: PAUSE_EFFECTIVE_AT }),
          ...(overrides.renewalCharge && {
            renewalCharge: {
              amountDollars: 27.5,
              currency: "usd",
              chargeAt: PAUSE_EFFECTIVE_AT,
            },
          }),
        }
      : { eligible: false, reason: "no_downgrade_target" },
    offersEnabled: true,
    subscriptionTier: "pro-plus",
    plan: "pro-plus-monthly-plan",
    pause: {
      eligible: pause,
      pauseEffectiveAt: PAUSE_EFFECTIVE_AT,
      options: pause
        ? [
            { months: 1, resumeAt: Date.UTC(2026, 10, 1, 12) },
            { months: 2, resumeAt: PAUSE_RESUME_AT },
            { months: 3, resumeAt: Date.UTC(2027, 0, 1, 12) },
          ]
        : [],
    },
  };
}

async function completeSurvey(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("radio", { name: /not using it enough/i }));
  await user.click(screen.getByRole("button", { name: "Next" }));
  await user.click(
    screen.getByRole("radio", {
      name: /too expensive for how often i use it/i,
    }),
  );
  await user.type(
    screen.getByLabelText("Tell us a little more"),
    "Busy with a contract for a while",
  );
  await user.click(screen.getByRole("button", { name: "Next" }));
}

describe("CancelSubscriptionDialog", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetRetentionOffers.mockResolvedValue(
      retentionOffers({ pause: false }) as never,
    );
  });

  it("shows usage limits as a cancellation reason", () => {
    render(<CancelSubscriptionDialog open={true} onOpenChange={jest.fn()} />);

    expect(
      screen.getByRole("radio", { name: /hit usage limits too often/i }),
    ).toBeInTheDocument();
  });

  it("shows structured follow-ups for the selected reason", async () => {
    const user = userEvent.setup();
    render(<CancelSubscriptionDialog open={true} onOpenChange={jest.fn()} />);

    await user.click(screen.getByRole("radio", { name: /missing feature/i }));
    await user.click(screen.getByRole("button", { name: "Next" }));

    expect(
      screen.getByRole("radio", {
        name: /a capability i need is missing/i,
      }),
    ).toBeVisible();
    expect(
      screen.getByRole("radio", {
        name: /agent used the wrong execution environment/i,
      }),
    ).toBeVisible();
    expect(
      screen.queryByRole("radio", { name: /billing or renewal issue/i }),
    ).not.toBeInTheDocument();
  });

  it("confirms that retries stopped when a past-due subscription is canceled immediately", async () => {
    const onCancellationCompleted = jest.fn();
    mockCancelSubscription.mockResolvedValue({
      canceled: true,
      cancelAtPeriodEnd: false,
      alreadyScheduled: false,
    } as never);
    const user = userEvent.setup();

    render(
      <CancelSubscriptionDialog
        open={true}
        onOpenChange={jest.fn()}
        onCancellationCompleted={onCancellationCompleted}
      />,
    );

    await user.click(screen.getByRole("radio", { name: /other/i }));
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(
      screen.getByRole("radio", { name: /a billing or renewal issue/i }),
    );
    await user.type(
      screen.getByLabelText("Tell us a little more"),
      "The renewal failed",
    );
    await user.click(screen.getByRole("button", { name: "Next" }));
    await user.click(screen.getByRole("button", { name: "Confirm & Cancel" }));

    expect(mockCancelSubscription).toHaveBeenCalledWith({
      cancellationReason: {
        reasonCategory: "other",
        reasonSubcategory: "billing_or_renewal",
        reasonDetails: "The renewal failed",
      },
    });

    expect(
      await screen.findByRole("heading", { name: "Subscription canceled" }),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Your Pro subscription is canceled. We won't retry the failed renewal payment.",
      ),
    ).toBeVisible();
    expect(mockToastSuccess).toHaveBeenCalledWith(
      "Subscription canceled. Payment retries stopped.",
    );
    expect(onCancellationCompleted).toHaveBeenCalledWith({
      cancelAtPeriodEnd: false,
      currentPeriodEnd: undefined,
      alreadyScheduled: false,
    });
  });

  it("offers a pause and schedules it for the selected duration", async () => {
    mockGetRetentionOffers.mockResolvedValue(retentionOffers() as never);
    mockPauseSubscription.mockResolvedValue({
      paused: true,
      months: 2,
      pauseEffectiveAt: PAUSE_EFFECTIVE_AT,
      resumeAt: PAUSE_RESUME_AT,
      alreadyScheduled: false,
    } as never);
    const onPauseScheduled = jest.fn();
    const user = userEvent.setup();

    render(
      <CancelSubscriptionDialog
        open={true}
        onOpenChange={jest.fn()}
        onPauseScheduled={onPauseScheduled}
      />,
    );

    await completeSurvey(user);

    expect(
      await screen.findByRole("heading", { name: "Pause your plan instead?" }),
    ).toBeVisible();
    expect(mockGetRetentionOffers).toHaveBeenCalledWith({
      reasonCategory: "not_using_enough",
      reasonSubcategory: "too_expensive_low_frequency",
    });
    expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.retentionOfferImpressed,
      expect.objectContaining({
        offers_shown: ["pause"],
        reason_category: "not_using_enough",
      }),
    );
    expect(mockCancelSubscription).not.toHaveBeenCalled();

    await user.click(screen.getByRole("radio", { name: "2 months" }));
    await user.click(
      screen.getByRole("button", { name: "Pause for 2 months" }),
    );

    expect(mockPauseSubscription).toHaveBeenCalledWith({
      months: 2,
      cancellationReason: {
        reasonCategory: "not_using_enough",
        reasonSubcategory: "too_expensive_low_frequency",
        reasonDetails: "Busy with a contract for a while",
      },
    });
    expect(
      await screen.findByRole("heading", { name: "Pause scheduled" }),
    ).toBeVisible();
    expect(onPauseScheduled).toHaveBeenCalledWith(
      expect.objectContaining({ months: 2, resumeAt: PAUSE_RESUME_AT }),
    );
    expect(mockToastSuccess).toHaveBeenCalledWith("Pause scheduled");
  });

  it("continues to the cancellation confirmation when offers are declined", async () => {
    mockGetRetentionOffers.mockResolvedValue(retentionOffers() as never);
    const user = userEvent.setup();

    render(<CancelSubscriptionDialog open={true} onOpenChange={jest.fn()} />);

    await completeSurvey(user);
    await screen.findByRole("heading", { name: "Pause your plan instead?" });
    await user.click(
      screen.getByRole("button", { name: "No thanks, continue to cancel" }),
    );

    expect(
      await screen.findByRole("heading", {
        name: "Are you sure you want to cancel?",
      }),
    ).toBeVisible();
    expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.retentionOfferDeclined,
      expect.objectContaining({ offers_shown: ["pause"] }),
    );
  });

  it("skips the offer step when offers cannot be loaded", async () => {
    mockGetRetentionOffers.mockRejectedValue(new Error("offline") as never);
    const user = userEvent.setup();

    render(<CancelSubscriptionDialog open={true} onOpenChange={jest.fn()} />);

    await completeSurvey(user);

    expect(
      await screen.findByRole("heading", {
        name: "Are you sure you want to cancel?",
      }),
    ).toBeVisible();
    expect(
      screen.queryByRole("heading", { name: "Pause your plan instead?" }),
    ).not.toBeInTheDocument();
  });

  it("offers a downgrade next to the pause and switches the plan", async () => {
    mockGetRetentionOffers.mockResolvedValue(
      retentionOffers({ downgrade: true, renewalCharge: true }) as never,
    );
    mockDowngradeSubscription.mockResolvedValue({
      scheduled: true,
      timing: "period_end",
      effectiveAt: PAUSE_EFFECTIVE_AT,
      fromTier: "pro-plus",
      toTier: "pro",
      toPlan: "pro-monthly-plan",
      targetAmountDollars: 25,
      currency: "usd",
    } as never);
    const onDowngradeApplied = jest.fn();
    const user = userEvent.setup();

    render(
      <CancelSubscriptionDialog
        open={true}
        onOpenChange={jest.fn()}
        onDowngradeApplied={onDowngradeApplied}
      />,
    );

    await completeSurvey(user);

    expect(
      await screen.findByRole("heading", { name: "Keep your setup for less?" }),
    ).toBeVisible();
    expect(mockGetRetentionOffers).toHaveBeenCalledWith({
      reasonCategory: "not_using_enough",
      reasonSubcategory: "too_expensive_low_frequency",
    });
    expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.retentionOfferImpressed,
      expect.objectContaining({
        offers_shown: ["downgrade", "pause"],
        downgrade_offer_impression_id: OFFER_IMPRESSION_ID,
        downgrade_charge_display: "stripe_invoice_preview",
      }),
    );
    // Stripe's verified estimate and its date are in the offer card, with the
    // regular rate kept separate from the charge.
    const summary = screen.getByTestId("downgrade-renewal-summary");
    expect(summary).toHaveTextContent("Estimated next charge");
    expect(within(summary).getByText(usd(27.5))).toBeVisible();
    expect(summary).toHaveTextContent(
      `Charged on${longDate(PAUSE_EFFECTIVE_AT)}`,
    );
    expect(
      screen.getByText((content) =>
        content.includes(`Pro is ${usd(25)}/month.`),
      ),
    ).toBeVisible();
    // Downgrade is listed first and preselected.
    expect(
      screen.getByRole("radio", { name: /switch to pro/i }),
    ).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByText(/Keep Pro until .*, then renew as Pro\./),
    ).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Switch to Pro" }));

    expect(mockDowngradeSubscription).toHaveBeenCalledWith({
      cancellationReason: {
        reasonCategory: "not_using_enough",
        reasonSubcategory: "too_expensive_low_frequency",
        reasonDetails: "Busy with a contract for a while",
      },
      offerImpressionId: OFFER_IMPRESSION_ID,
      offerTiming: "period_end",
    });
    expect(mockPauseSubscription).not.toHaveBeenCalled();
    expect(
      await screen.findByRole("heading", { name: "Switching to Pro" }),
    ).toBeVisible();
    expect(screen.getByText(/Nothing is charged today/)).toBeVisible();
    expect(onDowngradeApplied).toHaveBeenCalledWith(
      expect.objectContaining({ toTier: "pro" }),
    );

    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(mockReloadWithEntitlementRefresh).not.toHaveBeenCalled();
    expect(mockHandleUpgrade).not.toHaveBeenCalled();
  });

  it("offers a failed renewal the cheaper plan today through checkout", async () => {
    mockGetRetentionOffers.mockResolvedValue(
      retentionOffers({
        pause: false,
        downgrade: true,
        downgradeNow: true,
      }) as never,
    );
    mockDowngradeSubscription.mockResolvedValue({
      scheduled: false,
      timing: "now",
      checkoutRequired: true,
      fromTier: "pro-plus",
      toTier: "pro",
      toPlan: "pro-monthly-plan",
      targetAmountDollars: 25,
      currency: "usd",
    } as never);
    const onDowngradeApplied = jest.fn();
    const onCancellationCompleted = jest.fn();
    const user = userEvent.setup();

    render(
      <CancelSubscriptionDialog
        open={true}
        onOpenChange={jest.fn()}
        onDowngradeApplied={onDowngradeApplied}
        onCancellationCompleted={onCancellationCompleted}
      />,
    );

    await completeSurvey(user);

    expect(
      await screen.findByRole("heading", {
        name: "Switch to a cheaper plan instead?",
      }),
    ).toBeVisible();
    expect(screen.getByText(/renewal payment didn't go through/)).toBeVisible();
    // No promise that nothing changes today: the unpaid plan is canceled.
    expect(screen.queryByText(/Nothing changes today/)).not.toBeInTheDocument();
    expect(
      screen.getByText(/We cancel the unpaid Pro renewal so it isn't charged/),
    ).toBeVisible();
    const summary = screen.getByTestId("downgrade-renewal-summary");
    expect(
      within(summary)
        .getByText("/month")
        .parentElement?.textContent?.replace(/\s+/g, " "),
    ).toBe(`${usd(25)}/month`);
    expect(summary).toHaveTextContent("StartsToday");
    expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.retentionOfferImpressed,
      expect.objectContaining({
        downgrade_offer_timing: "now",
        downgrade_charge_display: "checkout",
      }),
    );

    await user.click(
      screen.getByRole("button", { name: "Continue to Pro checkout" }),
    );

    // The server refuses the switch if the renewal state changed since.
    expect(mockDowngradeSubscription).toHaveBeenCalledWith({
      cancellationReason: {
        reasonCategory: "not_using_enough",
        reasonSubcategory: "too_expensive_low_frequency",
        reasonDetails: "Busy with a contract for a while",
      },
      offerImpressionId: OFFER_IMPRESSION_ID,
      offerTiming: "now",
    });
    // The account shows the canceled plan, not a scheduled switch.
    expect(onCancellationCompleted).toHaveBeenCalledWith({
      cancelAtPeriodEnd: false,
    });
    expect(onDowngradeApplied).not.toHaveBeenCalled();
    const checkoutArgs = [
      "pro-monthly-plan",
      undefined,
      undefined,
      "free",
      {
        source: "retention_downgrade",
        surface: "cancel_subscription_dialog",
        reason: "not_using_enough",
      },
    ];
    expect(mockHandleUpgrade).toHaveBeenCalledWith(...checkoutArgs);

    // If checkout does not open, the customer can retry from the dialog.
    expect(
      await screen.findByRole("heading", { name: "Start Pro at checkout" }),
    ).toBeVisible();
    expect(
      screen.getByText(/We won't retry the failed renewal payment/i),
    ).toBeVisible();
    await user.click(
      screen.getByRole("button", { name: "Continue to checkout" }),
    );
    expect(mockHandleUpgrade).toHaveBeenCalledTimes(2);
    expect(mockHandleUpgrade).toHaveBeenLastCalledWith(...checkoutArgs);
  });

  it("shows the regular rate without a preview and keeps every cancel exit", async () => {
    mockGetRetentionOffers.mockResolvedValue(
      retentionOffers({ downgrade: true, pause: false }) as never,
    );
    mockCancelSubscription.mockResolvedValue({
      canceled: true,
      cancelAtPeriodEnd: true,
      currentPeriodEnd: PAUSE_EFFECTIVE_AT,
      alreadyScheduled: false,
    } as never);
    const user = userEvent.setup();

    render(<CancelSubscriptionDialog open={true} onOpenChange={jest.fn()} />);

    await completeSurvey(user);
    await screen.findByRole("heading", {
      name: "Switch to a cheaper plan instead?",
    });
    const summary = screen.getByTestId("downgrade-renewal-summary");
    expect(summary).toHaveTextContent("Pro regular price");
    expect(
      within(summary)
        .getByText("/month")
        .parentElement?.textContent?.replace(/\s+/g, " "),
    ).toBe(`${usd(25)}/month`);
    expect(summary).toHaveTextContent(`Starts${longDate(PAUSE_EFFECTIVE_AT)}`);
    expect(summary).not.toHaveTextContent("Estimated next charge");
    expect(
      screen.getByText(/Regular monthly rate, before any tax/),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Close" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Back" })).toBeEnabled();

    await user.click(
      screen.getByRole("button", { name: "No thanks, continue to cancel" }),
    );
    expect(mockCaptureAuthenticatedEvent).toHaveBeenCalledWith(
      PAID_FUNNEL_EVENTS.retentionOfferDeclined,
      expect.objectContaining({
        offers_shown: ["downgrade"],
        downgrade_offer_impression_id: OFFER_IMPRESSION_ID,
      }),
    );
    await user.click(screen.getByRole("button", { name: "Confirm & Cancel" }));

    expect(mockCancelSubscription).toHaveBeenCalledTimes(1);
    expect(mockDowngradeSubscription).not.toHaveBeenCalled();
    expect(
      await screen.findByRole("heading", { name: "Cancellation scheduled" }),
    ).toBeVisible();
  });

  it("re-evaluates offers when the follow-up answer changes", async () => {
    mockGetRetentionOffers.mockResolvedValue(
      retentionOffers({ downgrade: true }) as never,
    );
    const user = userEvent.setup();

    render(<CancelSubscriptionDialog open={true} onOpenChange={jest.fn()} />);

    await completeSurvey(user);
    await screen.findByRole("heading", { name: "Keep your setup for less?" });
    await user.click(screen.getByRole("button", { name: "Back" }));
    await user.click(screen.getByRole("radio", { name: /something else/i }));
    await user.click(screen.getByRole("button", { name: "Next" }));
    await screen.findByRole("heading", { name: "Keep your setup for less?" });

    expect(mockGetRetentionOffers).toHaveBeenCalledTimes(2);
    expect(mockGetRetentionOffers).toHaveBeenLastCalledWith({
      reasonCategory: "not_using_enough",
      reasonSubcategory: "other",
    });
  });

  it("lets the user pick the pause instead of the downgrade", async () => {
    mockGetRetentionOffers.mockResolvedValue(
      retentionOffers({ downgrade: true }) as never,
    );
    mockPauseSubscription.mockResolvedValue({
      paused: true,
      months: 3,
      pauseEffectiveAt: PAUSE_EFFECTIVE_AT,
      resumeAt: Date.UTC(2027, 0, 1, 12),
      alreadyScheduled: false,
    } as never);
    const user = userEvent.setup();

    render(<CancelSubscriptionDialog open={true} onOpenChange={jest.fn()} />);

    await completeSurvey(user);
    await screen.findByRole("heading", { name: "Keep your setup for less?" });
    await user.click(screen.getByRole("radio", { name: "3 months" }));
    await user.click(
      screen.getByRole("button", { name: "Pause for 3 months" }),
    );

    expect(mockPauseSubscription).toHaveBeenCalledWith(
      expect.objectContaining({ months: 3 }),
    );
    expect(mockDowngradeSubscription).not.toHaveBeenCalled();
  });
});
