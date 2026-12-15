import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from "@jest/globals";

const mockRetrieveInvoice = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockRetrieveIntent = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockListCharges = jest.fn<(...args: unknown[]) => unknown>();
const mockGetUser = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockTrigger = jest.fn<(...args: unknown[]) => Promise<unknown>>();
const mockMutation = jest.fn<(...args: unknown[]) => Promise<unknown>>();

jest.mock("@/app/api/stripe", () => ({
  stripe: {
    invoices: { retrieve: mockRetrieveInvoice },
    paymentIntents: { retrieve: mockRetrieveIntent },
    charges: { list: mockListCharges },
  },
}));
jest.mock("@/app/api/workos", () => ({
  workos: { userManagement: { getUser: mockGetUser } },
}));
jest.mock("@trigger.dev/sdk", () => ({ tasks: { trigger: mockTrigger } }));
jest.mock("@/lib/db/convex-client", () => ({
  getConvexUrl: () => "https://convex.example",
  getConvexClient: () => ({ mutation: mockMutation }),
}));
jest.mock("@/convex/_generated/api", () => ({
  api: {
    newPayerEnforcement: {
      register: "newPayerEnforcement.register",
      bindRun: "newPayerEnforcement.bindRun",
      prepareEvidence: "newPayerEnforcement.prepareEvidence",
    },
  },
}));

// Imported after the mocks above; static imports are not hoisted below them.
const queueNewPayerRiskScore = async (
  args: Parameters<
    typeof import("../new-payer-risk-intake").queueNewPayerRiskScore
  >[0],
) => (await import("../new-payer-risk-intake")).queueNewPayerRiskScore(args);

const CHARGE_SECONDS = 1_796_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

const paidInvoice = (amountPaid: number) => ({
  amount_paid: amountPaid,
  payments: {
    data: [
      {
        is_default: true,
        payment: { type: "payment_intent", payment_intent: "pi_1" },
      },
    ],
  },
});

const originalEnv = { ...process.env };

describe("queueNewPayerRiskScore", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    process.env = { ...originalEnv };
    delete process.env.NEW_PAYER_ENFORCEMENT_PRODUCTION_ENROLLMENT;
    delete process.env.NEW_PAYER_ENFORCEMENT_PREVIEW_ENROLLMENT;
    mockTrigger.mockResolvedValue({ id: "run_scheduled1" });
  });
  afterAll(() => {
    process.env = originalEnv;
  });

  it("schedules one score a day after the charge with that payment's facts", async () => {
    mockRetrieveInvoice.mockResolvedValue(paidInvoice(10_000));
    mockRetrieveIntent.mockResolvedValue({
      latest_charge: {
        status: "succeeded",
        created: CHARGE_SECONDS,
        amount: 10_000,
        outcome: { risk_level: "elevated" },
        payment_method_details: { card: { wallet: { type: "google_pay" } } },
      },
    });
    mockListCharges.mockReturnValue({
      // All pages, as Stripe's auto-pagination returns them.
      autoPagingToArray: async () => [
        {
          status: "failed",
          payment_method_details: { card: { fingerprint: "a" } },
        },
        {
          status: "failed",
          payment_method_details: { card: { fingerprint: "b" } },
        },
        {
          status: "failed",
          payment_method_details: { card: { fingerprint: "a" } },
        },
      ],
    });
    mockGetUser.mockResolvedValue({ createdAt: "2026-11-30T10:00:00.000Z" });

    await expect(
      queueNewPayerRiskScore({
        invoiceId: "in_1",
        customerId: "cus_1",
        userId: "user_1",
      }),
    ).resolves.toBe("queued");

    // Declines are read from the day before this charge, excluding it.
    expect(mockListCharges).toHaveBeenCalledWith(
      expect.objectContaining({
        customer: "cus_1",
        created: { gte: CHARGE_SECONDS - DAY_MS / 1000, lt: CHARGE_SECONDS },
      }),
    );
    expect(mockTrigger).toHaveBeenCalledWith(
      "new-payer-risk-score",
      {
        convexUrl: "https://convex.example",
        userId: "user_1",
        stripeCustomerId: "cus_1",
        stripeInvoiceId: "in_1",
        payment: {
          paidAt: CHARGE_SECONDS * 1000,
          amountCents: 10_000,
          riskLevel: "elevated",
          wallet: "google_pay",
          declinedCardsBefore: 2,
          declinedCardsCapped: false,
          signedUpAt: Date.parse("2026-11-30T10:00:00.000Z"),
        },
      },
      expect.objectContaining({
        delay: new Date(CHARGE_SECONDS * 1000 + DAY_MS),
        idempotencyKey: "new-payer-risk:in_1",
      }),
    );
  });

  it("marks the declined-card count as a lower bound when the charge cap is reached", async () => {
    mockRetrieveInvoice.mockResolvedValue(paidInvoice(2_000));
    mockRetrieveIntent.mockResolvedValue({
      latest_charge: {
        status: "succeeded",
        created: CHARGE_SECONDS,
        amount: 2_000,
      },
    });
    const autoPagingToArray = jest.fn(async (options: { limit: number }) =>
      Array.from({ length: options.limit }, () => ({
        status: "failed",
        payment_method_details: { card: { fingerprint: "same_card" } },
      })),
    );
    mockListCharges.mockReturnValue({ autoPagingToArray });
    mockGetUser.mockResolvedValue({ createdAt: "2026-11-30T10:00:00.000Z" });

    await queueNewPayerRiskScore({
      invoiceId: "in_capped",
      customerId: "cus_1",
      userId: "user_1",
    });

    expect(autoPagingToArray).toHaveBeenCalledWith({ limit: 1_000 });
    expect(mockTrigger).toHaveBeenCalledWith(
      "new-payer-risk-score",
      expect.objectContaining({
        payment: expect.objectContaining({
          declinedCardsBefore: 1,
          declinedCardsCapped: true,
        }),
      }),
      expect.anything(),
    );
  });

  it("schedules nothing for a paid start that charged nothing", async () => {
    mockRetrieveInvoice.mockResolvedValue(paidInvoice(0));

    await expect(
      queueNewPayerRiskScore({
        invoiceId: "in_trial",
        customerId: "cus_1",
        userId: "user_1",
      }),
    ).resolves.toBe("no_charge");
    expect(mockRetrieveIntent).not.toHaveBeenCalled();
    expect(mockTrigger).not.toHaveBeenCalled();
  });

  describe("enforcement enrollment", () => {
    afterEach(() => jest.restoreAllMocks());
    const CHARGE_MS = CHARGE_SECONDS * 1000;
    /** A live, first paid start; `earlierPaid` adds a prior payment. */
    function livePaidStart(
      options: {
        livemode?: boolean;
        earlierPaid?: boolean;
        chargeCustomer?: string;
      } = {},
    ) {
      mockRetrieveInvoice.mockResolvedValue({
        ...paidInvoice(2_000),
        id: "in_1",
        customer: "cus_1",
        livemode: options.livemode ?? true,
      });
      mockRetrieveIntent.mockResolvedValue({
        latest_charge: {
          id: "ch_1",
          customer: options.chargeCustomer ?? "cus_1",
          livemode: options.livemode ?? true,
          status: "succeeded",
          created: CHARGE_SECONDS,
          amount: 2_000,
        },
      });
      mockListCharges.mockImplementation(() => ({
        autoPagingToArray: async () => [],
        data: [
          { id: "ch_1", paid: true },
          { id: "ch_earlier", paid: options.earlierPaid ?? false },
        ],
        has_more: false,
      }));
      mockGetUser.mockResolvedValue({ id: "user_1", createdAt: null });
    }
    const queue = () =>
      queueNewPayerRiskScore({
        invoiceId: "in_1",
        customerId: "cus_1",
        userId: "user_1",
      });
    const payload = () =>
      mockTrigger.mock.calls[0][1] as Record<string, unknown>;
    const enrollmentCalls = () =>
      mockMutation.mock.calls.map(([reference]) => reference);

    it("enrolls a live first paid start and binds its scheduled run", async () => {
      process.env.VERCEL_ENV = "production";
      process.env.NEW_PAYER_ENFORCEMENT_PRODUCTION_ENROLLMENT = "true";
      process.env.CONVEX_SERVICE_ROLE_KEY = "synthetic-service-key";
      livePaidStart();
      mockMutation.mockImplementation(async (reference) =>
        reference === "newPayerEnforcement.register"
          ? { status: "enrolled" }
          : { bound: true },
      );

      await expect(queue()).resolves.toBe("queued");
      expect(mockMutation.mock.calls).toEqual([
        [
          "newPayerEnforcement.register",
          {
            serviceKey: "synthetic-service-key",
            userId: "user_1",
            stripeInvoiceId: "in_1",
            stripeCustomerId: "cus_1",
            paidAt: CHARGE_MS,
            target: "production",
            livemode: true,
          },
        ],
        [
          "newPayerEnforcement.bindRun",
          {
            serviceKey: "synthetic-service-key",
            userId: "user_1",
            stripeInvoiceId: "in_1",
            paidAt: CHARGE_MS,
            runId: "run_scheduled1",
          },
        ],
      ]);
      expect(payload().enforcement).toEqual({ target: "production" });
      // Every earlier charge of the customer is checked, not just one day.
      expect(mockListCharges).toHaveBeenCalledWith({
        customer: "cus_1",
        created: { lte: CHARGE_SECONDS },
        limit: 100,
      });
    });

    it.each([
      ["no flag", "production", {}],
      [
        "the Production flag on a Preview deployment",
        "preview",
        { NEW_PAYER_ENFORCEMENT_PRODUCTION_ENROLLMENT: "true" },
      ],
      [
        "the Preview flag on Production",
        "production",
        { NEW_PAYER_ENFORCEMENT_PREVIEW_ENROLLMENT: "true" },
      ],
      [
        "a flag on a local build",
        undefined,
        { NEW_PAYER_ENFORCEMENT_PRODUCTION_ENROLLMENT: "true" },
      ],
    ])("does not enroll with %s", async (_name, environment, flags) => {
      if (environment) process.env.VERCEL_ENV = environment;
      else delete process.env.VERCEL_ENV;
      Object.assign(process.env, flags);
      livePaidStart();
      await expect(queue()).resolves.toBe("queued");
      expect(mockMutation).not.toHaveBeenCalled();
      expect(payload()).not.toHaveProperty("enforcement");
    });

    it.each([
      ["a test-mode invoice on Production", { livemode: false }],
      ["a customer who paid before", { earlierPaid: true }],
      [
        "a charge owned by a different customer",
        { chargeCustomer: "cus_other" },
      ],
    ])("does not enroll %s", async (_name, options) => {
      process.env.VERCEL_ENV = "production";
      process.env.NEW_PAYER_ENFORCEMENT_PRODUCTION_ENROLLMENT = "true";
      livePaidStart(options);
      await expect(queue()).resolves.toBe("queued");
      expect(mockMutation).not.toHaveBeenCalled();
      expect(payload()).not.toHaveProperty("enforcement");
    });

    it.each([
      ["is not admitted", async () => ({ status: "not_admitted" })],
      ["was already registered", async () => ({ status: "existing" })],
      [
        "fails",
        async () => {
          throw new Error("unavailable");
        },
      ],
    ])(
      "still schedules the shadow score when registration %s",
      async (_name, register) => {
        process.env.VERCEL_ENV = "production";
        process.env.NEW_PAYER_ENFORCEMENT_PRODUCTION_ENROLLMENT = "true";
        jest.spyOn(console, "warn").mockImplementation(() => {});
        livePaidStart();
        mockMutation.mockImplementation(register);
        await expect(queue()).resolves.toBe("queued");
        expect(mockTrigger).toHaveBeenCalledTimes(1);
        expect(payload()).not.toHaveProperty("enforcement");
        expect(enrollmentCalls()).toEqual(["newPayerEnforcement.register"]);
      },
    );

    it.each(["enrolled", "not_admitted"])(
      "prepares evidence only for the verified scheduled run, without changing %s",
      async (status) => {
        process.env.VERCEL_ENV = "production";
        process.env.NEW_PAYER_ENFORCEMENT_PRODUCTION_ENROLLMENT = "true";
        jest.spyOn(console, "warn").mockImplementation(() => {});
        livePaidStart();
        mockMutation.mockImplementation(async (ref) => {
          if (ref === "newPayerEnforcement.register")
            return { status, prepareEvidence: true };
          if (ref === "newPayerEnforcement.bindRun") return { bound: true };
          throw new Error("evidence unavailable");
        });
        await expect(queue()).resolves.toBe("queued");
        expect(mockTrigger).toHaveBeenCalledTimes(1);
        expect(payload().enforcement).toEqual(
          status === "enrolled" ? { target: "production" } : undefined,
        );
        expect(mockMutation).toHaveBeenLastCalledWith(
          "newPayerEnforcement.prepareEvidence",
          expect.objectContaining({
            stripeInvoiceId: "in_1",
            runId: "run_scheduled1",
            userId: "user_1",
            paidAt: CHARGE_MS,
            amountCents: 2000,
            paymentPoints: 0,
          }),
        );
      },
    );

    it("keeps the scheduled score when the run cannot be bound", async () => {
      process.env.VERCEL_ENV = "preview";
      process.env.NEW_PAYER_ENFORCEMENT_PREVIEW_ENROLLMENT = "true";
      jest.spyOn(console, "warn").mockImplementation(() => {});
      livePaidStart({ livemode: false });
      mockMutation.mockImplementation(async (reference) => {
        if (reference === "newPayerEnforcement.register")
          return { status: "enrolled" };
        throw new Error("unavailable");
      });
      await expect(queue()).resolves.toBe("queued");
      expect(payload().enforcement).toEqual({ target: "preview" });
      expect(enrollmentCalls()).toEqual([
        "newPayerEnforcement.register",
        "newPayerEnforcement.bindRun",
      ]);
    });
  });
});
