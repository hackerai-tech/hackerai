import { stripe } from "@/app/api/stripe";
import { addTeamSeats, takeTeamSeats } from "@/lib/rate-limit";
import { recordPendingTeamSeats } from "../added-team-seats";

jest.mock("@/app/api/stripe", () => ({
  stripe: { invoices: { list: jest.fn() } },
}));
jest.mock("@/lib/rate-limit", () => ({
  TEAM_SEAT_POINTS: 400_000,
  addTeamSeats: jest.fn(),
  takeTeamSeats: jest.fn(),
}));

const DAY = 24 * 60 * 60;
const NOW = 1_790_000_000;
const PERIOD_END = NOW + 3 * DAY;

const seatIncrease = (id: string, from: number, to: number, fields = {}) => {
  const line = (amount: number, quantity: number) => ({
    amount,
    quantity,
    pricing: { price_details: { price: "price_team" } },
    parent: { subscription_item_details: { proration: true } },
    period: { start: NOW, end: PERIOD_END },
  });
  return {
    id,
    status: "paid",
    created: NOW,
    billing_reason: "subscription_update",
    lines: { data: [line(-from * 400, from), line(to * 400, to)] },
    ...fields,
  };
};

const subscription = {
  id: "sub_team",
  items: {
    data: [
      {
        quantity: 9,
        current_period_start: PERIOD_END - 30 * DAY,
        current_period_end: PERIOD_END,
        price: { id: "price_team", recurring: { interval: "month" } },
      },
    ],
  },
};

afterEach(() => {
  jest.restoreAllMocks();
});

it("records every paid seat increase that Stripe may still announce", async () => {
  jest.spyOn(Date, "now").mockReturnValue(NOW * 1000);
  const invoices = [
    seatIncrease("in_second", 4, 9),
    seatIncrease("in_unpaid", 4, 50, { status: "open" }),
    seatIncrease("in_renewal", 2, 4, { billing_reason: "subscription_cycle" }),
    // Paid the day after it was issued, then retried for three more days.
    seatIncrease("in_first", 2, 4, { created: NOW - 4 * DAY }),
    seatIncrease("in_delivered", 1, 2, { created: NOW - 5 * DAY }),
  ];
  (stripe.invoices.list as jest.Mock).mockImplementation(
    ({ subscription: id, status, created }) =>
      id === "sub_team"
        ? invoices.filter(
            (invoice) =>
              invoice.status === status && invoice.created >= created.gte,
          )
        : [],
  );

  await recordPendingTeamSeats(subscription as never, "org_team", ["user_a"]);

  const seats = (count: number) => ({
    seats: count,
    allocationPoints: 40_000,
    isYearly: false,
    periodEndMs: PERIOD_END * 1000,
  });
  expect((addTeamSeats as jest.Mock).mock.calls).toEqual([
    ["org_team", "in_second", seats(5)],
    ["org_team", "in_first", seats(2)],
  ]);
  expect(takeTeamSeats).toHaveBeenCalledWith("org_team", ["user_a"]);
});
