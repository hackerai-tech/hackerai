import "@testing-library/jest-dom";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";

const mockCreatePurchaseSession =
  jest.fn<
    (args: Record<string, unknown>) => Promise<Record<string, unknown>>
  >();
const mockSaveUserCustomization = jest.fn();
const mockCaptureEvent = jest.fn();
const mockToastError = jest.fn();
// Every query (settings, customization, bundle cap) reads this one result.
let mockQueryResult: Record<string, unknown> = {};
jest.mock("convex/react", () => ({
  useQuery: () => mockQueryResult,
  useMutation: () => mockSaveUserCustomization,
  useAction: () => mockCreatePurchaseSession,
}));
jest.mock("@/lib/analytics/client", () => ({
  captureAddCreditCtaClick: jest.fn(),
  captureAddCreditCtaImpression: jest.fn(),
  captureAuthenticatedEvent: (...args: unknown[]) => mockCaptureEvent(...args),
  newCheckoutAttemptId: () => "test-attempt",
}));
jest.mock("sonner", () => ({
  toast: { error: (...args: unknown[]) => mockToastError(...args) },
}));
type MockDialogProps = {
  open: boolean;
  offerEnableExtraUsage?: boolean;
  bundleCap?: { resumableBundleIds?: readonly string[] };
  onPurchase: (
    amount: number,
    bundleId?: string,
    options?: { enableExtraUsage: true },
  ) => void;
};
jest.mock("@/app/components/extra-usage", () => ({
  TurnOffExtraUsageDialog: () => null,
  AdjustSpendingLimitDialog: () => null,
  AutoReloadDialog: () => null,
  AutoReloadDisabledAlert: () => null,
  BuyExtraUsageDialog: ({
    open,
    offerEnableExtraUsage,
    bundleCap,
    onPurchase,
  }: MockDialogProps) =>
    open ? (
      <>
        <button onClick={() => onPurchase(30)}>Purchase $30</button>
        <button
          onClick={() => onPurchase(30, undefined, { enableExtraUsage: true })}
        >
          Purchase $30 and opt in
        </button>
        <button
          onClick={() =>
            onPurchase(250, "usage-250-v1", { enableExtraUsage: true })
          }
        >
          Buy bundle and opt in
        </button>
        <button onClick={() => onPurchase(250, "usage-250-v1")}>
          Buy bundle
        </button>
        <output aria-label="Opt-in offered">
          {String(!!offerEnableExtraUsage)}
        </output>
        <output aria-label="Resumable bundles">
          {bundleCap?.resumableBundleIds?.join(",")}
        </output>
      </>
    ) : null,
}));

const { ExtraUsageSection } = require("../ExtraUsageSection");

const openBuyDialog = () => {
  render(<ExtraUsageSection />);
  fireEvent.click(screen.getByRole("button", { name: "Buy credit" }));
};

describe("ExtraUsageSection checkout return", () => {
  beforeEach(() => {
    mockQueryResult = { extra_usage_enabled: true, balanceDollars: 0 };
    // Inspect the request without navigating to a real checkout.
    mockCreatePurchaseSession.mockResolvedValue({ url: null });
  });
  afterEach(() => window.history.replaceState(null, "", "/"));

  it("returns to the current chat and excludes stale purchase parameters", async () => {
    window.history.replaceState(
      null,
      "",
      "/c/stopped-chat?extra-usage-purchased=true#pricing",
    );
    openBuyDialog();
    fireEvent.click(screen.getByRole("button", { name: "Purchase $30" }));

    await waitFor(() =>
      expect(mockCreatePurchaseSession).toHaveBeenCalledWith({
        amountDollars: 30,
        baseUrl: window.location.origin,
        checkoutAttemptId: "test-attempt",
        returnPath: "/c/stopped-chat",
      }),
    );
  });

  it("keeps the return path within the checkout API length limit", async () => {
    window.history.replaceState(null, "", "/" + "a".repeat(401));
    openBuyDialog();
    fireEvent.click(screen.getByRole("button", { name: "Purchase $30" }));

    await waitFor(() =>
      expect(mockCreatePurchaseSession).toHaveBeenCalledWith(
        expect.objectContaining({ returnPath: "/" }),
      ),
    );
  });
});

describe("ExtraUsageSection turn on after payment", () => {
  beforeEach(() => {
    mockCreatePurchaseSession.mockReset();
    mockCreatePurchaseSession.mockResolvedValue({ url: null });
    mockSaveUserCustomization.mockReset();
    mockCaptureEvent.mockReset();
    mockToastError.mockReset();
  });
  afterEach(() => window.history.replaceState(null, "", "/"));

  it("asks checkout to turn extra usage on only when the user opts in, never before payment", async () => {
    mockQueryResult = { extra_usage_enabled: false, balanceDollars: 0 };
    window.history.replaceState(null, "", "/c/stopped-chat");
    openBuyDialog();
    expect(screen.getByLabelText("Opt-in offered")).toHaveTextContent("true");

    fireEvent.click(screen.getByRole("button", { name: "Purchase $30" }));
    await waitFor(() =>
      expect(mockCreatePurchaseSession).toHaveBeenCalledTimes(1),
    );
    expect(mockCreatePurchaseSession.mock.calls[0][0]).not.toHaveProperty(
      "enableExtraUsageAfterPurchase",
    );

    fireEvent.click(
      screen.getByRole("button", { name: "Purchase $30 and opt in" }),
    );
    await waitFor(() =>
      expect(mockCreatePurchaseSession).toHaveBeenCalledTimes(2),
    );
    // Settings never resumes the run itself; the chat offers Continue.
    expect(mockCreatePurchaseSession).toHaveBeenLastCalledWith({
      amountDollars: 30,
      baseUrl: window.location.origin,
      checkoutAttemptId: "test-attempt",
      returnPath: "/c/stopped-chat",
      enableExtraUsageAfterPurchase: true,
    });
    // Checkout grants and enables together after payment, not the client.
    expect(mockSaveUserCustomization).not.toHaveBeenCalled();
  });

  it("does not offer or send the opt-in when extra usage is already on", async () => {
    mockQueryResult = { extra_usage_enabled: true, balanceDollars: 0 };
    openBuyDialog();
    expect(screen.getByLabelText("Opt-in offered")).toHaveTextContent("false");

    fireEvent.click(
      screen.getByRole("button", { name: "Purchase $30 and opt in" }),
    );
    await waitFor(() =>
      expect(mockCreatePurchaseSession).toHaveBeenCalledTimes(1),
    );
    expect(mockCreatePurchaseSession.mock.calls[0][0]).not.toHaveProperty(
      "enableExtraUsageAfterPurchase",
    );
  });

  it("stops before an unexpectedly reused bundle checkout, then resumes it without the choice", async () => {
    mockQueryResult = {
      extra_usage_enabled: false,
      balanceDollars: 0,
      policyVersion: "bundle-cap-v1",
      periodMonth: "2026-11",
      resetsAt: Date.now() + 86_400_000,
      capDollars: 2000,
      usedDollars: 0,
      pendingDollars: 250,
      remainingDollars: 1750,
      historyComplete: true,
      resumableBundleIds: [],
    };
    // A hash change keeps jsdom on the page instead of navigating away.
    const checkoutUrl = `${window.location.href.split("#")[0]}#stripe-checkout`;
    mockCreatePurchaseSession.mockImplementation(async (args) =>
      "bundleId" in args
        ? {
            // Another tab's pending checkout; its Stripe inputs are fixed.
            url: checkoutUrl,
            checkoutSessionId: "cs_original",
            checkoutAttemptId: "attempt-other-tab",
            reservationReused: true,
          }
        : { released: false },
    );
    openBuyDialog();

    fireEvent.click(
      screen.getByRole("button", { name: "Buy bundle and opt in" }),
    );
    await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(1));
    expect(window.location.hash).toBe("");
    expect(mockCaptureEvent).not.toHaveBeenCalledWith(
      "add_credit_checkout_started",
      expect.anything(),
    );
    expect(screen.getByLabelText("Resumable bundles")).toHaveTextContent(
      "usage-250-v1",
    );

    // Resuming (choice hidden) proceeds with the original checkout.
    fireEvent.click(screen.getByRole("button", { name: "Buy bundle" }));
    await waitFor(() => expect(window.location.hash).toBe("#stripe-checkout"));
    expect(mockCreatePurchaseSession).toHaveBeenLastCalledWith(
      expect.not.objectContaining({ enableExtraUsageAfterPurchase: true }),
    );
    expect(mockCaptureEvent).toHaveBeenCalledWith(
      "add_credit_checkout_started",
      expect.objectContaining({ stripe_checkout_session_id: "cs_original" }),
    );
  });

  it("requires explicit resume when a replacement checkout uses the same attempt ID", async () => {
    mockQueryResult = {
      extra_usage_enabled: false,
      balanceDollars: 0,
      policyVersion: "bundle-cap-v1",
      periodMonth: "2026-11",
      resetsAt: Date.now() + 86_400_000,
      capDollars: 2000,
      usedDollars: 0,
      pendingDollars: 0,
      remainingDollars: 2000,
      historyComplete: true,
      resumableBundleIds: [],
    };
    const pendingResult = {
      url: null,
      errorCode: "bundle_checkout_pending",
      retryable: true,
      checkoutAttemptId: "test-attempt",
    };
    mockCreatePurchaseSession
      .mockResolvedValueOnce(pendingResult)
      // The first hold can expire and this checked retry can create a replacement
      // even if the client never receives the server's response.
      .mockRejectedValueOnce(new Error("Checkout response lost"))
      .mockResolvedValueOnce({
        url: `${window.location.href}#stripe-replacement`,
        checkoutSessionId: "cs_replacement",
        checkoutAttemptId: "test-attempt",
        reservationReused: true,
      });
    openBuyDialog();

    const buy = screen.getByRole("button", { name: "Buy bundle" });
    fireEvent.click(buy);
    await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(1));
    const logError = jest.spyOn(console, "error").mockImplementation(() => {});
    try {
      fireEvent.click(
        screen.getByRole("button", { name: "Buy bundle and opt in" }),
      );
      await waitFor(() => expect(mockToastError).toHaveBeenCalledTimes(2));
    } finally {
      logError.mockRestore();
    }
    expect(mockCreatePurchaseSession).toHaveBeenLastCalledWith(
      expect.objectContaining({ enableExtraUsageAfterPurchase: true }),
    );

    fireEvent.click(buy);
    await waitFor(() =>
      expect(screen.getByLabelText("Resumable bundles")).toHaveTextContent(
        "usage-250-v1",
      ),
    );
    expect(window.location.hash).toBe("");
    expect(mockCreatePurchaseSession.mock.lastCall?.[0]).not.toHaveProperty(
      "enableExtraUsageAfterPurchase",
    );
  });
});
