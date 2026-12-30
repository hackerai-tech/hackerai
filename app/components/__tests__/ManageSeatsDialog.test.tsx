import "@testing-library/jest-dom";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ManageSeatsDialog } from "../TeamDialogs";

const originalFetch = global.fetch;
afterEach(() => {
  global.fetch = originalFetch;
});

const preview = (overrides: object) => ({
  proratedCharge: 0,
  proratedCredit: 26.67,
  totalDue: 0,
  proratedPerSeat: 26.67,
  paymentMethod: "",
  nextInvoiceAmount: 80,
  ...overrides,
});

async function previewSeatChange(
  button: string,
  response: object,
  totalLabel: string,
) {
  global.fetch = jest.fn(async () => ({
    ok: true,
    json: async () => response,
  })) as unknown as typeof fetch;
  render(
    <ManageSeatsDialog
      open
      onOpenChange={jest.fn()}
      currentSeats={3}
      totalUsedSeats={2}
      onSuccess={jest.fn()}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: button }));
  await screen.findByText(totalLabel);
}

const previewRemovingOneSeat = (response: object) =>
  previewSeatChange("Decrease seats", response, "Credit to account");

const amountBeside = (label: string) =>
  screen.getByText(label, { exact: false }).parentElement;

it("shows why a seat credit is smaller before the admin confirms it", async () => {
  await previewRemovingOneSeat(
    preview({ proratedCredit: 20.01, usedSeatAllowance: 6.66 }),
  );

  expect(amountBeside("Prorated credit")).toHaveTextContent("+$26.67");
  expect(amountBeside("Included usage already used")).toHaveTextContent(
    "-$6.66",
  );
  expect(amountBeside("Credit to account")).toHaveTextContent("+$20.01");
  expect(
    screen.getByRole("button", { name: "Remove 1 seat (+$20.01 credit)" }),
  ).toBeEnabled();
});

it("shows only the prorated credit when the seat was not overused", async () => {
  await previewRemovingOneSeat(preview({ usedSeatAllowance: 0 }));

  expect(amountBeside("Credit to account")).toHaveTextContent("+$26.67");
  expect(screen.queryByText("Included usage already used")).toBeNull();
});

it.each([
  { name: "late in the month", newSeatAllowance: 4, shown: "$4.00" },
  { name: "for a whole month", newSeatAllowance: 40, shown: undefined },
])(
  "shows what a seat added $name includes until the renewal",
  async ({ newSeatAllowance, shown }) => {
    await previewSeatChange(
      "Increase seats",
      preview({ proratedCharge: 4, newSeatAllowance, fullSeatAllowance: 40 }),
      "Prorated charge",
    );

    const row = screen.queryByText("Included usage per new seat");
    if (shown) {
      expect(row).toHaveTextContent("Until the next invoice, then $40.00");
      expect(row?.parentElement).toHaveTextContent(shown);
    } else {
      expect(row).toBeNull();
    }
  },
);

it("keeps the seat count the admin types", async () => {
  const user = userEvent.setup();
  render(
    <ManageSeatsDialog
      open
      onOpenChange={jest.fn()}
      currentSeats={5}
      totalUsedSeats={5}
      onSuccess={jest.fn()}
    />,
  );
  const seats = screen.getByLabelText("Number of seats");

  await user.tripleClick(seats);
  await user.keyboard("12");
  expect(seats).toHaveValue(12);
  expect(screen.getByText("(+7 new)")).toBeVisible();

  // Seats in use cannot be removed, so an entry below them settles on them.
  await user.tripleClick(seats);
  await user.keyboard("3");
  await user.tab();
  expect(seats).toHaveValue(5);
  expect(screen.getByText("5 seats (no change)")).toBeVisible();
});

it("never offers the price of an earlier seat count", async () => {
  jest.useFakeTimers();
  try {
    const answers = new Map<number, () => void>();
    global.fetch = jest.fn((_url: string, init: RequestInit) => {
      const { quantity } = JSON.parse(String(init.body));
      return new Promise((resolve) =>
        answers.set(quantity, () =>
          resolve({
            ok: true,
            json: async () => preview({ totalDue: (quantity - 3) * 4 }),
          }),
        ),
      );
    }) as unknown as typeof fetch;
    const answer = (quantity: number) =>
      act(async () => answers.get(quantity)!());
    const addSeat = () =>
      fireEvent.click(screen.getByRole("button", { name: "Increase seats" }));
    const settle = () => act(async () => jest.advanceTimersByTime(300));
    render(
      <ManageSeatsDialog
        open
        onOpenChange={jest.fn()}
        currentSeats={3}
        totalUsedSeats={2}
        onSuccess={jest.fn()}
      />,
    );

    addSeat();
    await settle();
    await answer(4);
    expect(
      screen.getByRole("button", { name: "Add 1 seat for $4.00" }),
    ).toBeEnabled();

    addSeat();
    expect(
      screen.getByRole("button", { name: "Select seat count" }),
    ).toBeDisabled();
    await settle();
    addSeat();
    await settle();
    await answer(6);
    await answer(5);
    expect(
      screen.getByRole("button", { name: "Add 3 seats for $12.00" }),
    ).toBeEnabled();
  } finally {
    jest.useRealTimers();
  }
});
