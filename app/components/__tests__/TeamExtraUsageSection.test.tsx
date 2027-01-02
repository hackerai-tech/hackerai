import "@testing-library/jest-dom";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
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

describe("member spending limits", () => {
  const fetchMock = jest.fn();

  beforeEach(() => {
    // The switch in the member form measures itself; jsdom has no observer.
    global.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    fetchMock.mockReset().mockImplementation(async () => ({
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
    global.fetch = fetchMock;
  });

  const openMemberForm = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.click(
      await screen.findByRole("button", { name: "Edit limits for Sam" }),
    );
    return screen.getByRole("dialog", { name: "Edit limits for Sam" });
  };
  // Keyboard users go on from the member they were editing.
  const expectFocusOnEdit = () =>
    waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Edit limits for Sam" }),
      ).toHaveFocus(),
    );
  const expectSavedLimit = (monthlyLimitDollars: number) =>
    waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/team/extra-usage/members/user_1",
        expect.objectContaining({
          body: JSON.stringify({ monthlyLimitDollars, disabled: false }),
        }),
      ),
    );

  it("reopens a member's saved limit unchanged", async () => {
    const user = userEvent.setup();
    render(<TeamExtraUsageSection />);
    await openMemberForm(user);
    await user.click(screen.getByRole("button", { name: "Save" }));

    await expectSavedLimit(25);
  });

  it("saves a limit with cents", async () => {
    const user = userEvent.setup();
    render(<TeamExtraUsageSection />);
    await openMemberForm(user);
    const limit = screen.getByRole("spinbutton", {
      name: /Monthly spending limit/,
    });
    await user.clear(limit);
    await user.type(limit, "12.50");
    await user.click(screen.getByRole("button", { name: "Save" }));

    await expectSavedLimit(12.5);
    await expectFocusOnEdit();
  });

  it.each([
    ["succeeds", { ok: true }],
    ["fails", { ok: false, json: async () => ({ error: "Failed" }) }],
  ])(
    "returns to Edit after leaving the form during a save that %s",
    async (_label, response) => {
      const user = userEvent.setup();
      render(<TeamExtraUsageSection />);
      await openMemberForm(user);
      let finishSave: (response: unknown) => void = () => {};
      fetchMock.mockImplementationOnce(
        () => new Promise((resolve) => (finishSave = resolve)),
      );
      await user.click(screen.getByRole("button", { name: "Save" }));
      await user.keyboard("{Escape}");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

      await act(async () => finishSave(response));

      await expectFocusOnEdit();
    },
  );

  it.each([
    [
      "Escape",
      (user: ReturnType<typeof userEvent.setup>) => user.keyboard("{Escape}"),
    ],
    [
      "Cancel",
      (user: ReturnType<typeof userEvent.setup>) =>
        user.click(screen.getByRole("button", { name: "Cancel" })),
    ],
    [
      "a click outside",
      (user: ReturnType<typeof userEvent.setup>) => {
        const backdrops = document.querySelectorAll(
          '[data-slot="dialog-overlay"]',
        );
        return user.click(backdrops[backdrops.length - 1]);
      },
    ],
  ])("closes only the member form on %s", async (_label, leave) => {
    const user = userEvent.setup();
    const onSettingsOpenChange = jest.fn();
    render(
      <Dialog open onOpenChange={onSettingsOpenChange}>
        <DialogContent aria-describedby={undefined}>
          <DialogTitle>Settings</DialogTitle>
          <TeamExtraUsageSection />
        </DialogContent>
      </Dialog>,
    );
    const form = await openMemberForm(user);

    await leave(user);

    expect(form).not.toBeInTheDocument();
    expect(onSettingsOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeVisible();
    await expectFocusOnEdit();
  });
});
