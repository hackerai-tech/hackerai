/** @jest-environment node */

const mockCredit = jest.fn();
jest.mock("@/app/api/stripe", () => ({
  stripe: new (jest.requireActual(
    "../../../../../../node_modules/stripe/cjs/stripe.cjs.node.js",
  ))("fixture"),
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

jest.mock("@/lib/billing/stripe-webhook-logging", () => ({
  logStripeWebhookSignatureVerificationFailed: jest.fn(),
}));
import { POST } from "../route";
import { POST as shared } from "@/app/api/extra-usage/webhook/route";
import { stripe } from "@/app/api/stripe";
import { getFunctionName } from "convex/server";

const originalEnv = process.env;
beforeEach(() => {
  process.env = {
    ...originalEnv,
    STRIPE_TEAM_EXTRA_USAGE_WEBHOOK_SECRET: "dedicated",
    STRIPE_EXTRA_USAGE_WEBHOOK_SECRET: "shared",
  };
  mockCredit.mockReset().mockResolvedValue({ alreadyProcessed: false });
});
afterEach(() => {
  process.env = originalEnv;
});

describe.each([
  ["shared", shared, "shared", "dedicated"],
  ["dedicated", POST, "dedicated", "shared"],
] as const)(
  "%s team credit settlement",
  (_, handler, signingSecret, otherSecret) => {
    const deliver = async (
      type: string,
      payment_status: string,
      secret = signingSecret,
    ) => {
      const body = JSON.stringify({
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
      return handler(
        new Request("https://example.test/", {
          method: "POST",
          body,
          headers: {
            "stripe-signature": stripe.webhooks.generateTestHeaderString({
              payload: body,
              secret,
            }),
          },
        }) as Parameters<typeof POST>[0],
      );
    };

    it("rejects a paid payload signed for the other endpoint", async () => {
      expect((await deliver("completed", "paid", otherSecret)).status).toBe(
        400,
      );
      expect(mockCredit).not.toHaveBeenCalled();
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
    it("asks Stripe to retry a failed credit write", async () => {
      mockCredit.mockRejectedValueOnce(new Error("write unavailable"));
      expect((await deliver("async_payment_succeeded", "paid")).status).toBe(
        500,
      );
      expect((await deliver("async_payment_succeeded", "paid")).status).toBe(
        200,
      );
      expect(
        mockCredit.mock.calls.map(([, args]) => args.idempotencyKey),
      ).toEqual(["cs_cs_team", "cs_cs_team"]);
    });
    it("uses the same receipt for immediate and delayed settlement", async () => {
      for (const type of ["completed", "async_payment_succeeded"]) {
        expect((await deliver(type, "paid")).status).toBe(200);
        expect(mockCredit).toHaveBeenCalled();
        expect(getFunctionName(mockCredit.mock.lastCall?.[0])).toBe(
          "teamExtraUsage:addTeamCredits",
        );
        expect(mockCredit.mock.lastCall?.[1]).toMatchObject({
          organizationId: "org_team",
          amountDollars: 25,
        });
      }
      expect(
        mockCredit.mock.calls.map(([, args]) => args.idempotencyKey),
      ).toEqual(["cs_cs_team", "cs_cs_team"]);
    });
  },
);
