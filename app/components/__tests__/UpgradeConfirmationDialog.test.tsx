import "@testing-library/jest-dom";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { openUrl } from "@tauri-apps/plugin-opener";
import UpgradeConfirmationDialog from "../UpgradeConfirmationDialog";
import { DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT } from "@/app/hooks/useTauri";

jest.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: jest.fn(),
}));

jest.mock("sonner", () => ({
  toast: {
    success: jest.fn(),
    error: jest.fn(),
  },
}));

const mockOpenUrl = openUrl as jest.Mock;

// Mock fetch
const mockFetch = jest.fn();
global.fetch = mockFetch as any;

describe("UpgradeConfirmationDialog", () => {
  const defaultProps = {
    isOpen: true,
    onClose: jest.fn(),
    planName: "Team",
    price: 80,
    targetPlan: "team-monthly-plan",
    quantity: 2,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    mockFetch.mockReset();
    mockOpenUrl.mockReset();
    window.location.hash = "";
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: undefined,
    });
  });

  it("keeps payment disabled when the preview request fails", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    mockFetch.mockRejectedValueOnce(new Error("Network unavailable"));
    render(<UpgradeConfirmationDialog {...defaultProps} />);
    expect(
      await screen.findByText(/Unable to load the charge preview/),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: /confirm and pay/i }),
    ).toBeDisabled();
    expect(screen.queryByText("Total due today")).not.toBeInTheDocument();
    jest.restoreAllMocks();
  });

  describe("Loading state", () => {
    it("should show loading spinner while fetching details", () => {
      mockFetch.mockImplementation(() => new Promise(() => {})); // Never resolves

      render(<UpgradeConfirmationDialog {...defaultProps} />);

      // Check for the spinner animation class
      expect(document.querySelector(".animate-spin")).toBeInTheDocument();
    });
  });

  describe("Seat count display", () => {
    it("should display seat count when quantity > 1", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            proratedAmount: 80,
            proratedCredit: 10,
            totalDue: 70,
            paymentMethod: "VISA *4242",
            currentPlan: "pro",
            quantity: 3,
            currentPeriodStart:
              Math.floor(Date.now() / 1000) - 15 * 24 * 60 * 60,
            currentPeriodEnd: Math.floor(Date.now() / 1000) + 15 * 24 * 60 * 60,
          }),
      });

      render(<UpgradeConfirmationDialog {...defaultProps} quantity={3} />);

      await waitFor(() => {
        expect(screen.getByText(/3 seats/i)).toBeInTheDocument();
      });
    });

    it("should NOT display seat count when quantity is 1", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            proratedAmount: 20,
            proratedCredit: 0,
            totalDue: 20,
            paymentMethod: "VISA *4242",
            currentPlan: "free",
            quantity: 1,
          }),
      });

      render(<UpgradeConfirmationDialog {...defaultProps} quantity={1} />);

      await waitFor(() => {
        expect(screen.getByText(/Team subscription/i)).toBeInTheDocument();
      });

      expect(screen.queryByText(/seats/i)).not.toBeInTheDocument();
    });
  });

  describe("Proration display", () => {
    it("should show proration credit from Pro plan", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            proratedAmount: 80,
            proratedCredit: 10,
            totalDue: 70,
            paymentMethod: "VISA *4242",
            currentPlan: "pro",
            quantity: 2,
          }),
      });

      render(<UpgradeConfirmationDialog {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText("Proration credit")).toBeInTheDocument();
        expect(screen.getByText("-$10.00")).toBeInTheDocument();
      });
    });
  });

  it("hides the next invoice but keeps the period when there is no renewal", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          proratedAmount: 40,
          proratedCredit: 10,
          totalDue: 30,
          currentPlan: "pro",
          quantity: 1,
          currentPeriodStart: 1_800_000_000,
          currentPeriodEnd: 1_802_592_000,
          nextInvoiceDate: null,
          nextInvoiceAmount: 60,
        }),
    });

    render(<UpgradeConfirmationDialog {...defaultProps} />);

    expect(await screen.findByText(/Current period:/)).toBeInTheDocument();
    expect(screen.queryByText(/Next invoice on/)).not.toBeInTheDocument();
    expect(screen.queryByText("$60.00")).not.toBeInTheDocument();
  });

  describe("API calls", () => {
    it("should pass quantity to preview API", async () => {
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            proratedAmount: 160,
            proratedCredit: 10,
            totalDue: 150,
            paymentMethod: "VISA *4242",
            currentPlan: "pro",
            quantity: 5,
          }),
      });

      render(<UpgradeConfirmationDialog {...defaultProps} quantity={5} />);

      await waitFor(() => {
        expect(mockFetch).toHaveBeenCalled();
      });

      const [url, init] = mockFetch.mock.calls[0] as [string, RequestInit];
      expect(url).toBe("/api/subscription-details");
      expect(init).toEqual(
        expect.objectContaining({
          method: "POST",
        }),
      );
      expect(JSON.parse(init.body as string)).toEqual({
        plan: "team-monthly-plan",
        confirm: false,
        quantity: 5,
        checkoutAttemptId: expect.stringMatching(/^ca_/),
      });
    });

    it("should pass quantity to confirm API on payment confirmation", async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () =>
            Promise.resolve({
              proratedAmount: 80,
              proratedCredit: 10,
              totalDue: 70,
              paymentMethod: "VISA *4242",
              currentPlan: "pro",
              quantity: 2,
            }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ success: true }),
        });

      render(<UpgradeConfirmationDialog {...defaultProps} quantity={2} />);

      // Wait for preview to load
      await waitFor(() => {
        expect(screen.getByText("$70.00")).toBeInTheDocument();
      });

      // Click confirm button
      const confirmButton = screen.getByRole("button", {
        name: /confirm and pay/i,
      });
      fireEvent.click(confirmButton);

      await waitFor(() => {
        expect(mockFetch).toHaveBeenCalledTimes(2);
      });

      const [url, init] = mockFetch.mock.calls[1] as [string, RequestInit];
      expect(url).toBe("/api/subscription-details");
      expect(init).toEqual(
        expect.objectContaining({
          method: "POST",
        }),
      );
      expect(JSON.parse(init.body as string)).toEqual({
        plan: "team-monthly-plan",
        confirm: true,
        quantity: 2,
        checkoutAttemptId: expect.stringMatching(/^ca_/),
        fromTier: "pro",
      });
    });

    it("should pass attribution context to preview and confirm APIs", async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () =>
            Promise.resolve({
              proratedAmount: 80,
              proratedCredit: 10,
              totalDue: 70,
              paymentMethod: "VISA *4242",
              currentPlan: "pro",
              quantity: 2,
            }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () => Promise.resolve({ success: true }),
        });

      render(
        <UpgradeConfirmationDialog
          {...defaultProps}
          source="limit_pressure"
          surface="pricing_dialog"
          reason="monthly_exhausted"
          limitType="monthly"
        />,
      );

      await waitFor(() => {
        expect(screen.getByText("$70.00")).toBeInTheDocument();
      });

      const previewBody = JSON.parse(
        (mockFetch.mock.calls[0]?.[1] as RequestInit).body as string,
      );
      expect(previewBody).toEqual(
        expect.objectContaining({
          source: "limit_pressure",
          surface: "pricing_dialog",
          reason: "monthly_exhausted",
          limitType: "monthly",
        }),
      );

      fireEvent.click(screen.getByRole("button", { name: /confirm and pay/i }));

      await waitFor(() => {
        expect(mockFetch).toHaveBeenCalledTimes(2);
      });

      const confirmBody = JSON.parse(
        (mockFetch.mock.calls[1]?.[1] as RequestInit).body as string,
      );
      expect(confirmBody).toEqual(
        expect.objectContaining({
          source: "limit_pressure",
          surface: "pricing_dialog",
          reason: "monthly_exhausted",
          limitType: "monthly",
          fromTier: "pro",
        }),
      );
    });
  });

  describe("Error handling", () => {
    it("should display error message on API failure", async () => {
      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () =>
            Promise.resolve({
              proratedAmount: 80,
              proratedCredit: 10,
              totalDue: 70,
              paymentMethod: "VISA *4242",
              currentPlan: "pro",
              quantity: 2,
            }),
        })
        .mockResolvedValueOnce({
          ok: false,
          json: () => Promise.resolve({ error: "Payment method declined" }),
        });

      render(<UpgradeConfirmationDialog {...defaultProps} />);

      await waitFor(() => {
        expect(screen.getByText("$70.00")).toBeInTheDocument();
      });

      const confirmButton = screen.getByRole("button", {
        name: /confirm and pay/i,
      });
      fireEvent.click(confirmButton);

      await waitFor(() => {
        expect(screen.getByText("Payment method declined")).toBeInTheDocument();
      });
    });
  });

  describe("Cancel button", () => {
    it("should call onClose when cancel button is clicked", async () => {
      const mockOnClose = jest.fn();
      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: () =>
          Promise.resolve({
            proratedAmount: 80,
            proratedCredit: 10,
            totalDue: 70,
            paymentMethod: "VISA *4242",
            currentPlan: "pro",
            quantity: 2,
          }),
      });

      render(
        <UpgradeConfirmationDialog {...defaultProps} onClose={mockOnClose} />,
      );

      await waitFor(() => {
        expect(screen.getByText("$70.00")).toBeInTheDocument();
      });

      const cancelButton = screen.getByRole("button", { name: /cancel/i });
      fireEvent.click(cancelButton);

      expect(mockOnClose).toHaveBeenCalled();
    });
  });

  describe("Hosted invoice payment on Desktop", () => {
    it("opens requiresPayment invoice URLs in the system browser, arms return refresh, and closes pricing dialogs on Desktop", async () => {
      Object.defineProperty(window, "__TAURI_INTERNALS__", {
        configurable: true,
        value: {},
      });
      mockOpenUrl.mockResolvedValue(undefined);
      const mockOnClose = jest.fn();
      const mockOnExternalCheckoutOpened = jest.fn();
      const onCheckoutOpened = jest.fn();
      window.addEventListener(
        DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT,
        onCheckoutOpened,
      );

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () =>
            Promise.resolve({
              proratedAmount: 80,
              proratedCredit: 10,
              totalDue: 70,
              paymentMethod: "VISA *4242",
              currentPlan: "pro",
              quantity: 2,
            }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () =>
            Promise.resolve({
              requiresPayment: true,
              invoiceUrl: "https://invoice.stripe.com/i/acct/inv_desktop_123",
            }),
        });

      try {
        render(
          <UpgradeConfirmationDialog
            {...defaultProps}
            onClose={mockOnClose}
            onExternalCheckoutOpened={mockOnExternalCheckoutOpened}
          />,
        );

        await waitFor(() => {
          expect(screen.getByText("$70.00")).toBeInTheDocument();
        });

        const confirmButton = screen.getByRole("button", {
          name: /confirm and pay/i,
        });
        fireEvent.click(confirmButton);

        await waitFor(() => {
          expect(mockOpenUrl).toHaveBeenCalledWith(
            "https://invoice.stripe.com/i/acct/inv_desktop_123",
          );
        });
        expect(onCheckoutOpened).toHaveBeenCalledTimes(1);
        expect(mockOnClose).toHaveBeenCalledTimes(1);
        expect(mockOnExternalCheckoutOpened).toHaveBeenCalledTimes(1);
        expect(confirmButton).not.toBeDisabled();
        // Returning re-reads billing; only an expiry time is stored, never the URL.
        expect(
          window.sessionStorage.getItem("hackerai:billing-status-dirty"),
        ).toMatch(/^\d+$/);
        expect(JSON.stringify({ ...window.sessionStorage })).not.toContain(
          "invoice.stripe.com",
        );
      } finally {
        window.removeEventListener(
          DESKTOP_SUBSCRIPTION_CHECKOUT_OPENED_EVENT,
          onCheckoutOpened,
        );
      }
    });

    describe("pending Ultra upgrade", () => {
      // Synthetic Pro+ to Ultra upgrade whose card payment failed.
      const pendingUltraUpgrade = {
        fromTier: "pro-plus",
        invoiceId: "in_synthetic_ultra",
        plan: "ultra-yearly-plan",
        amountRemaining: 14000,
        expiresAt: Date.now() + 23 * 60 * 60_000,
        action: "payment_method",
      };
      const ultraProps = {
        ...defaultProps,
        planName: "Ultra",
        price: 1699,
        targetPlan: "ultra-yearly-plan",
        quantity: undefined,
      };
      const preview = () =>
        mockFetch.mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ pendingUltraUpgrade }),
        });

      it("replaces confirmation with a resume of the same invoice", async () => {
        Object.defineProperty(window, "__TAURI_INTERNALS__", {
          configurable: true,
          value: {},
        });
        mockOpenUrl.mockResolvedValue(undefined);
        const onClose = jest.fn();
        const onExternalCheckoutOpened = jest.fn();
        preview().mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              requiresPayment: true,
              invoiceUrl: "https://invoice.stripe.com/i/acct/inv_ultra",
              pendingUltraUpgrade,
            }),
        });
        render(
          <UpgradeConfirmationDialog
            {...ultraProps}
            onClose={onClose}
            onExternalCheckoutOpened={onExternalCheckoutOpened}
          />,
        );

        expect(
          await screen.findByText("Finish your Ultra upgrade"),
        ).toBeVisible();
        expect(screen.getByText("$140.00 USD")).toBeVisible();
        expect(
          screen.getByText(
            /Billed annually\. You stay on Pro\+ until it’s paid\./,
          ),
        ).toBeVisible();
        expect(screen.getByText("Pay by")).toBeVisible();
        expect(
          screen.queryByRole("button", { name: /confirm and pay/i }),
        ).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole("button", { name: "Pay on Stripe" }));
        await waitFor(() =>
          expect(mockOpenUrl).toHaveBeenCalledWith(
            "https://invoice.stripe.com/i/acct/inv_ultra",
          ),
        );
        expect(mockFetch).toHaveBeenCalledTimes(2);
        const body = JSON.parse(
          (mockFetch.mock.calls[1]?.[1] as RequestInit).body as string,
        );
        // No `confirm`: resuming can never start a second upgrade.
        expect(body).toEqual({
          plan: "ultra-yearly-plan",
          resumeUltra: pendingUltraUpgrade,
        });
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(onExternalCheckoutOpened).toHaveBeenCalledTimes(1);
      });

      it("asks for a refresh when the offer is stale, with no fallback", async () => {
        preview().mockResolvedValueOnce({
          ok: false,
          status: 409,
          json: () =>
            Promise.resolve({
              error: "This plan change is no longer available.",
            }),
        });
        render(<UpgradeConfirmationDialog {...ultraProps} />);

        fireEvent.click(
          await screen.findByRole("button", { name: "Pay on Stripe" }),
        );
        expect(
          await screen.findByText(/This upgrade changed\. Close and reopen/),
        ).toBeVisible();
        expect(
          screen.getByRole("button", { name: "Pay on Stripe" }),
        ).toBeDisabled();
        expect(mockFetch).toHaveBeenCalledTimes(2);
        expect(mockOpenUrl).not.toHaveBeenCalled();
      });
    });

    it("falls back to in-window navigation when not on Desktop", async () => {
      const mockOnClose = jest.fn();
      const mockOnExternalCheckoutOpened = jest.fn();
      const invoiceHashUrl = `${window.location.href.split("#")[0]}#stripe-invoice-fallback`;

      mockFetch
        .mockResolvedValueOnce({
          ok: true,
          json: () =>
            Promise.resolve({
              proratedAmount: 80,
              proratedCredit: 10,
              totalDue: 70,
              paymentMethod: "VISA *4242",
              currentPlan: "pro",
              quantity: 2,
            }),
        })
        .mockResolvedValueOnce({
          ok: true,
          json: () =>
            Promise.resolve({
              requiresPayment: true,
              invoiceUrl: invoiceHashUrl,
            }),
        });

      render(
        <UpgradeConfirmationDialog
          {...defaultProps}
          onClose={mockOnClose}
          onExternalCheckoutOpened={mockOnExternalCheckoutOpened}
        />,
      );

      await waitFor(() => {
        expect(screen.getByText("$70.00")).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole("button", { name: /confirm and pay/i }));

      await waitFor(() => {
        expect(window.location.hash).toBe("#stripe-invoice-fallback");
      });
      expect(mockOpenUrl).not.toHaveBeenCalled();
      expect(mockOnClose).not.toHaveBeenCalled();
      expect(mockOnExternalCheckoutOpened).not.toHaveBeenCalled();
    });
  });
});
