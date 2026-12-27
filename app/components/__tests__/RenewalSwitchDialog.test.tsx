import "@testing-library/jest-dom";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { openRenewalSwitch } from "@/lib/billing/renewal-switch-dialog";
import { RenewalSwitchDialog } from "../RenewalSwitchDialog";

const mockDowngrade = jest.fn();
const mockStatus = jest.fn();
const mockDirty = jest.fn();
const mockUpgrade = jest.fn();
let mockUser: { id: string } | null = { id: "user_1" };

jest.mock("@workos-inc/authkit-nextjs/components", () => ({
  useAuth: () => ({ user: mockUser, organizationId: "org_1" }),
}));
jest.mock("@/lib/billing/client", () => ({
  downgradeSubscription: (...args: unknown[]) => mockDowngrade(...args),
  getSubscriptionCancellationStatus: (...args: unknown[]) =>
    mockStatus(...args),
  markSubscriptionStatusDirty: () => mockDirty(),
}));
jest.mock("@/app/hooks/useUpgrade", () => ({
  useUpgrade: () => ({ handleUpgrade: mockUpgrade, upgradeLoading: false }),
}));

const onChanged = jest.fn(async () => undefined);
const open = () =>
  act(() =>
    openRenewalSwitch({
      offer: {
        targetPlan: "pro-plus-monthly-plan",
        targetAmountDollars: 60,
        currency: "usd",
      },
      surface: "chat_notice",
      renewalAmount: "$200.00",
      onChanged,
    }),
  );
const accept = () =>
  userEvent.click(screen.getByRole("button", { name: "Switch to Pro+" }));

describe("RenewalSwitchDialog", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUser = { id: "user_1" };
    mockDowngrade.mockResolvedValue({ checkoutRequired: true });
  });

  it("states what is canceled and changes nothing until accepted", async () => {
    render(<RenewalSwitchDialog />);
    open();
    const expectedPrice = new Intl.NumberFormat(undefined, {
      style: "currency",
      currency: "USD",
    })
      .format(60)
      .replace(/\s+/g, " ");
    const dialog = screen.getByRole("dialog", { name: "Switch to Pro+" });
    expect(dialog).toHaveTextContent("$200.00 canceled");
    expect(within(dialog).getByText(expectedPrice)).toBeVisible();
    expect(dialog).toHaveTextContent("You’re on Free until you pay for Pro+");
    await userEvent.click(screen.getByRole("button", { name: "Keep Ultra" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(mockDowngrade).not.toHaveBeenCalled();
  });

  it("cancels Ultra, then opens Pro+ checkout and keeps a way back to it", async () => {
    render(<RenewalSwitchDialog />);
    open();
    await accept();
    expect(mockDowngrade).toHaveBeenCalledWith({
      renewalSwitchSurface: "chat_notice",
      offerTiming: "now",
    });
    // Ultra is gone by now, so checkout starts from Free.
    expect(mockUpgrade).toHaveBeenCalledWith(
      "pro-plus-monthly-plan",
      undefined,
      undefined,
      "free",
      expect.objectContaining({
        source: "retention_downgrade",
        surface: "chat_notice",
      }),
    );
    expect(mockDirty).toHaveBeenCalled();
    expect(onChanged).toHaveBeenCalled();

    expect(
      screen.getByRole("dialog", { name: "Finish at checkout" }),
    ).toBeVisible();
    await userEvent.click(
      screen.getByRole("button", { name: "Continue to checkout" }),
    );
    expect(mockUpgrade).toHaveBeenCalledTimes(2);
    expect(mockDowngrade).toHaveBeenCalledTimes(1);
  });

  it("continues to checkout when the response was lost but Ultra is canceled", async () => {
    mockDowngrade.mockRejectedValue(new Error("Request timed out"));
    mockStatus.mockResolvedValue({
      hasActiveSubscription: false,
      checkoutRequiresReview: false,
    });
    render(<RenewalSwitchDialog />);
    open();
    await accept();
    await waitFor(() => expect(mockUpgrade).toHaveBeenCalledTimes(1));
    expect(mockStatus).toHaveBeenCalledWith({ fresh: true });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each([
    ["Ultra is still there", { hasActiveSubscription: true }],
    [
      "the old renewal needs review",
      { hasActiveSubscription: false, checkoutRequiresReview: true },
    ],
  ])(
    "shows the error and opens no checkout when %s",
    async (_label, status) => {
      mockDowngrade.mockRejectedValue(new Error("This offer has expired."));
      mockStatus.mockResolvedValue(status);
      render(<RenewalSwitchDialog />);
      open();
      await accept();
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "This offer has expired.",
      );
      expect(mockUpgrade).not.toHaveBeenCalled();
      expect(screen.getByRole("button", { name: "Keep Ultra" })).toBeEnabled();
    },
  );

  it("opens no checkout for an account that signed in meanwhile", async () => {
    let finish!: (value: unknown) => void;
    mockDowngrade.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const view = render(<RenewalSwitchDialog />);
    open();
    await accept();
    mockUser = { id: "user_2" };
    view.rerender(<RenewalSwitchDialog />);
    await act(async () => finish({ checkoutRequired: true }));
    expect(mockUpgrade).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    // Back on the first account, the abandoned switch must not reappear.
    mockUser = { id: "user_1" };
    view.rerender(<RenewalSwitchDialog />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
