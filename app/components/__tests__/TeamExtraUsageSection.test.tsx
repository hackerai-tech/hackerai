import "@testing-library/jest-dom";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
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

  it("keeps a newer save's pool when an earlier refresh finishes last", async () => {
    const user = userEvent.setup();
    let resolveStaleRefresh: (response: Response) => void = () => {};
    let poolReads = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/purchase"))
        return {
          ok: true,
          json: async () => ({ url: CHECKOUT_URL, checkoutSessionId: "cs" }),
        } as Response;
      if (init?.method === "POST") return { ok: true } as Response;
      poolReads += 1;
      if (poolReads === 2)
        return new Promise<Response>((resolve) => {
          resolveStaleRefresh = resolve;
        });
      return poolReads === 1 ? poolResponse(5) : poolResponse(40);
    });

    render(<TeamExtraUsageSection />);
    expect(await screen.findByText("$5.00")).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Buy team extra usage" }),
    );
    await user.click(screen.getByRole("button", { name: "Purchase $30" }));
    await waitFor(() => expect(mockOpenUrl).toHaveBeenCalled());

    // The admin returns: a quiet refresh starts and stalls.
    fireEvent.focus(window);
    await waitFor(() => expect(poolReads).toBe(2));
    // A save reloads the pool and finishes first.
    await user.click(screen.getByRole("switch"));
    expect(await screen.findByText("$40.00")).toBeInTheDocument();

    await act(async () => {
      resolveStaleRefresh(poolResponse(5));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(screen.getByText("$40.00")).toBeInTheDocument();
    expect(screen.queryByText("$5.00")).not.toBeInTheDocument();
  });

  it("applies a save's reload even when a refresh on return fails", async () => {
    const user = userEvent.setup();
    let resolveSaveReload: (response: Response) => void = () => {};
    let poolReads = 0;
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/purchase"))
        return {
          ok: true,
          json: async () => ({ url: CHECKOUT_URL, checkoutSessionId: "cs" }),
        } as Response;
      if (init?.method === "POST") return { ok: true } as Response;
      poolReads += 1;
      if (poolReads === 2)
        return new Promise<Response>((resolve) => {
          resolveSaveReload = resolve;
        });
      if (poolReads === 3) throw new Error("offline");
      return poolResponse(5);
    });

    render(<TeamExtraUsageSection />);
    expect(await screen.findByText("$5.00")).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Buy team extra usage" }),
    );
    await user.click(screen.getByRole("button", { name: "Purchase $30" }));
    await waitFor(() => expect(mockOpenUrl).toHaveBeenCalled());

    // A save's reload stalls; the admin returns meanwhile.
    await user.click(screen.getByRole("switch"));
    await waitFor(() => expect(poolReads).toBe(2));
    fireEvent.focus(window);
    expect(poolReads).toBe(2);

    await act(async () => {
      resolveSaveReload(poolResponse(40));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // The deferred refresh then runs, fails quietly, and changes nothing.
    await waitFor(() => expect(poolReads).toBe(3));
    expect(await screen.findByText("$40.00")).toBeInTheDocument();
  });
});

it("reopens a member's saved limit unchanged", async () => {
  // The switch in the member form measures itself; jsdom has no observer.
  global.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  const user = userEvent.setup();
  const fetchMock = jest.fn(async () => ({
    ok: true,
    json: async () => ({
      pool: {
        enabled: true,
        balanceDollars: 5,
        autoReloadEnabled: false,
        monthlySpentDollars: 0,
      },
      members: [
        {
          userId: "user_1",
          email: "member@example.com",
          firstName: "Sam",
          lastName: "",
          role: "member",
          // How a saved $25 reads back from whole points.
          monthlyLimitDollars: 24.9999,
          monthlySpentDollars: 0,
          disabled: false,
        },
      ],
    }),
  }));
  global.fetch = fetchMock as unknown as typeof fetch;

  render(<TeamExtraUsageSection />);
  await user.click(
    await screen.findByRole("button", { name: "Edit limits for Sam" }),
  );
  await user.click(screen.getByRole("button", { name: "Save" }));

  await waitFor(() =>
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/team/extra-usage/members/user_1",
      expect.objectContaining({
        body: JSON.stringify({ monthlyLimitDollars: 25, disabled: false }),
      }),
    ),
  );
});
