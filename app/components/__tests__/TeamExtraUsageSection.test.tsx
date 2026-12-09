import "@testing-library/jest-dom";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TeamExtraUsageSection } from "../TeamExtraUsageSection";

const mockOpenUrl = jest.fn();
jest.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: (url: string) => mockOpenUrl(url),
}));

jest.mock("sonner", () => ({
  toast: { success: jest.fn(), error: jest.fn() },
}));

jest.mock("@/lib/analytics/client", () => ({
  captureAddCreditCtaClick: jest.fn(),
  captureAddCreditCtaImpression: jest.fn(),
  captureAuthenticatedEvent: jest.fn(() => true),
  newCheckoutAttemptId: () => "attempt-1",
}));

jest.mock("@/app/components/extra-usage", () => ({
  AdjustSpendingLimitDialog: () => null,
  AutoReloadDialog: () => null,
  AutoReloadDisabledAlert: () => null,
  BuyExtraUsageDialog: ({
    open,
    onPurchase,
  }: {
    open: boolean;
    onPurchase: (amountDollars: number) => Promise<void>;
  }) =>
    open ? (
      <button type="button" onClick={() => void onPurchase(30)}>
        Purchase $30
      </button>
    ) : null,
}));

const CHECKOUT_URL = "https://checkout.stripe.com/c/pay/cs_team";

const poolResponse = (balanceDollars: number) =>
  ({
    ok: true,
    json: async () => ({
      pool: {
        enabled: true,
        balanceDollars,
        autoReloadEnabled: false,
        monthlySpentDollars: 0,
      },
      members: [],
    }),
  }) as Response;

describe("TeamExtraUsageSection Desktop checkout", () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    mockOpenUrl.mockReset().mockResolvedValue(undefined);
    global.fetch = fetchMock;
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: {},
    });
  });

  afterEach(() => {
    Object.defineProperty(window, "__TAURI_INTERNALS__", {
      configurable: true,
      value: undefined,
    });
  });

  it("opens checkout in the browser and shows the new balance when the admin returns", async () => {
    const user = userEvent.setup();
    fetchMock.mockImplementation(async (_url: string, init?: RequestInit) =>
      init?.method === "POST"
        ? ({
            ok: true,
            json: async () => ({
              url: CHECKOUT_URL,
              checkoutSessionId: "cs_team",
            }),
          } as Response)
        : poolResponse(5),
    );

    render(<TeamExtraUsageSection />);
    expect(await screen.findByText("$5.00")).toBeInTheDocument();

    // Focus before any browser checkout doesn't refetch the pool.
    fireEvent.focus(window);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await user.click(
      screen.getByRole("button", { name: "Buy team extra usage" }),
    );
    await user.click(screen.getByRole("button", { name: "Purchase $30" }));

    await waitFor(() => expect(mockOpenUrl).toHaveBeenCalledWith(CHECKOUT_URL));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Purchase $30" }),
      ).not.toBeInTheDocument(),
    );

    fetchMock.mockImplementation(async () => poolResponse(35));
    fireEvent.focus(window);

    expect(await screen.findByText("$35.00")).toBeInTheDocument();
  });
});
