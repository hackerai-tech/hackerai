/** @jest-environment node */
const mockEvent = jest.fn();
const mockCredit = jest.fn();
jest.mock("@/app/api/stripe", () => ({
  stripe: {
    webhooks: { constructEvent: (...args: unknown[]) => mockEvent(...args) },
  },
}));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({ mutation: mockCredit }),
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: jest.fn(), flush: jest.fn() },
}));
jest.mock("next/server", () => ({
  after: jest.fn(),
  NextResponse: { json: Response.json.bind(Response) },
}));

import { POST } from "../route";

const deliver = async (type: string, payment_status: string) => {
  mockEvent.mockReturnValue({
    type: `checkout.session.${type}`,
    data: {
      object: {
        id: "cs_team",
        payment_status,
        metadata: {
          type: "team_extra_usage_purchase",
          organizationId: "org_team",
          amountDollars: "25",
        },
      },
    },
  });
  return POST(
    new Request("https://example.test/", {
      method: "POST",
      body: "fixture",
      headers: { "stripe-signature": "fixture" },
    }) as Parameters<typeof POST>[0],
  );
};

describe("team credit settlement", () => {
  const original = process.env.STRIPE_TEAM_EXTRA_USAGE_WEBHOOK_SECRET;
  beforeEach(() => {
    process.env.STRIPE_TEAM_EXTRA_USAGE_WEBHOOK_SECRET = "fixture";
    mockCredit.mockReset().mockResolvedValue({ alreadyProcessed: false });
  });
  afterAll(() => {
    if (original === undefined)
      delete process.env.STRIPE_TEAM_EXTRA_USAGE_WEBHOOK_SECRET;
    else process.env.STRIPE_TEAM_EXTRA_USAGE_WEBHOOK_SECRET = original;
  });
  it("acknowledges pending and failed payments without granting credits", async () => {
    for (const type of [
      "completed",
      "async_payment_failed",
      "async_payment_succeeded",
    ]) {
      expect((await deliver(type, "unpaid")).status).toBe(200);
    }
    expect(mockCredit.mock.calls.length).toBe(0);
  });
  it("uses the same receipt for immediate and delayed settlement", async () => {
    for (const type of ["completed", "async_payment_succeeded"]) {
      expect((await deliver(type, "paid")).status).toBe(200);
    }
    expect(
      mockCredit.mock.calls.map(([, args]) => args.idempotencyKey),
    ).toEqual(["cs_cs_team", "cs_cs_team"]);
  });
});
