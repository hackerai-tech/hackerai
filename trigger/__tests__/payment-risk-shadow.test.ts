/** @jest-environment node */
jest.mock("@trigger.dev/sdk", () => ({
  schemaTask: (config: unknown) => config,
  logger: { info: jest.fn() },
  retry: {
    onThrow: async (write: () => Promise<unknown>) => {
      try {
        return await write();
      } catch {
        return write();
      }
    },
  },
}));
jest.mock("@/lib/posthog/server", () => ({
  phLogger: { event: jest.fn(), flush: jest.fn(async () => undefined) },
}));
jest.mock("@/lib/abuse/new-payer-model", () => ({
  classifyNewPayerReview: jest.fn(),
}));
const convex = { query: jest.fn(), mutation: jest.fn() };
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => convex,
  setConvexUrl: jest.fn(),
}));
import { signPaymentRiskPreview } from "@/lib/billing/payment-risk-shadow-preview";
import { getFunctionName } from "convex/server";
import { phLogger } from "@/lib/posthog/server";
import { classifyNewPayerReview } from "@/lib/abuse/new-payer-model";
import { paymentRiskShadowReviewTask } from "../payment-risk-shadow";

// Synthetic identifiers and inert text only. The key is a format example.
const SECRET = "AKIA" + "ABCDEFGHIJKLMNOP";
const MESSAGE = `Synthetic request with a pasted key ${SECRET}.`;
const payload = {
  convexUrl: "https://fixture.convex.cloud",
  stripeCustomerId: "cus_synthetic1",
  chicagoDay: "2026-07-10",
};
const options = {
  ctx: { environment: { type: "PRODUCTION" }, run: { id: "run_shadow1" } },
};
const task = paymentRiskShadowReviewTask as unknown as {
  run: (payload: object, options: object) => Promise<Record<string, unknown>>;
};
const mutations = () =>
  convex.mutation.mock.calls.map(([reference]) => getFunctionName(reference));
const recordedOutcome = () =>
  convex.mutation.mock.calls.find(
    ([reference]) =>
      getFunctionName(reference) === "paymentRiskShadow:recordOutcome",
  )?.[1].outcome;

beforeEach(() => {
  jest.clearAllMocks();
  process.env.NEXT_PUBLIC_CONVEX_URL = payload.convexUrl;
  process.env.CONVEX_SERVICE_ROLE_KEY = "synthetic-service-key";
  convex.query.mockResolvedValue({
    messages: [
      { role: "user", text: MESSAGE },
      { role: "assistant", text: "Synthetic assistant reply." },
    ],
    truncated: false,
    triggerAt: 123456789,
  });
  convex.mutation.mockImplementation(async (reference) =>
    getFunctionName(reference) === "paymentRiskShadow:claimReview"
      ? { status: "claimed", userId: "user_subject", source: "live" }
      : getFunctionName(reference) === "paymentRiskShadow:reserveModel"
        ? "reserved"
        : { status: "recorded" },
  );
});

it("refuses another deployment before presenting any service credentials", async () => {
  await expect(
    task.run({ ...payload, convexUrl: "https://other.convex.cloud" }, options),
  ).resolves.toEqual({ status: "environment_mismatch" });
  expect(convex.mutation).not.toHaveBeenCalled();
  expect(convex.query).not.toHaveBeenCalled();
});

it("accepts a branch destination only for that signed Preview day and branch", async () => {
  const branch = "test/payment-shadow";
  const day = { ...payload, convexUrl: "https://branch.convex.cloud" };
  const signed = {
    ...day,
    previewProof: signPaymentRiskPreview(
      day,
      branch,
      process.env.CONVEX_SERVICE_ROLE_KEY!,
    ),
  };
  const preview = (branchName: string) => ({
    ctx: { ...options.ctx, environment: { type: "PREVIEW", branchName } },
  });
  for (const [input, context] of [
    [signed, options],
    [signed, preview("other-branch")],
    [{ ...signed, chicagoDay: "2026-07-11" }, preview(branch)],
    [{ ...signed, convexUrl: "https://other.convex.cloud" }, preview(branch)],
    [day, preview(branch)],
  ]) {
    await expect(task.run(input, context)).resolves.toEqual({
      status: "environment_mismatch",
    });
  }
  expect(convex.mutation).not.toHaveBeenCalled();
  convex.mutation.mockResolvedValueOnce({ status: "not_pending" });
  await expect(task.run(signed, preview(branch))).resolves.toEqual({
    status: "not_pending",
  });
  expect(convex.mutation).toHaveBeenCalledTimes(1);
});

it("skips a withdrawn excerpt without publishing a review", async () => {
  convex.query.mockResolvedValueOnce(null);
  await expect(task.run(payload, options)).resolves.toEqual({
    status: "ineligible",
  });
  expect(mutations()).toEqual(["paymentRiskShadow:claimReview"]);
  expect(phLogger.event).not.toHaveBeenCalled();
  expect(classifyNewPayerReview).not.toHaveBeenCalled();
});

it("calls no model when this run did not claim the day", async () => {
  convex.mutation.mockResolvedValueOnce({ status: "not_pending" });
  await expect(task.run(payload, options)).resolves.toEqual({
    status: "not_pending",
  });
  expect(convex.query).not.toHaveBeenCalled();
  expect(classifyNewPayerReview).not.toHaveBeenCalled();
  expect(mutations()).toEqual(["paymentRiskShadow:claimReview"]);
});

it("classifies the redacted excerpt once and records closed labels and cost", async () => {
  jest.mocked(classifyNewPayerReview).mockResolvedValue({
    route: "ergo",
    answer: {
      verdict: "legitimate",
      categories: [],
      confidence: "high",
      evidenceMessageIndices: [],
      shadowEvidence: [],
      requestFacts: [],
    },
    providerReportedUsd: 0.013,
  });

  await expect(task.run(payload, options)).resolves.toEqual({
    status: "labeled",
    recorded: "recorded",
  });

  expect(classifyNewPayerReview).toHaveBeenCalledTimes(1);
  const [prompt] = jest.mocked(classifyNewPayerReview).mock.calls[0];
  expect(prompt).not.toContain(SECRET);
  expect(prompt).toContain("Synthetic request with a pasted key");
  expect(getFunctionName(convex.query.mock.calls[0][0])).toBe(
    "paymentRiskShadow:reviewMessages",
  );
  expect(recordedOutcome()).toMatchObject({
    status: "labeled",
    verdict: "legitimate",
    route: "ergo",
    coverage: "complete",
    messagesAvailable: 2,
    messagesReviewed: 2,
    cost: { status: "reported", usd: 0.013 },
  });
  const [event, properties] = jest.mocked(phLogger.event).mock.calls[0];
  expect(event).toBe("payment_risk_shadow_reviewed");
  expect(JSON.stringify(properties)).not.toContain("Synthetic request");
  expect(JSON.stringify(properties)).not.toContain("cus_synthetic1");
});

it("records an unavailable model as an outcome instead of retrying it", async () => {
  jest.mocked(classifyNewPayerReview).mockRejectedValue(new Error("down"));
  await expect(task.run(payload, options)).resolves.toMatchObject({
    status: "unavailable",
  });
  expect(classifyNewPayerReview).toHaveBeenCalledTimes(1);
  expect(recordedOutcome()).toMatchObject({
    status: "unavailable",
    verdict: "insufficient_evidence",
    cost: { status: "unknown" },
  });
});

it("rejects a payload that is not a customer and Chicago day", () => {
  const { paymentRiskShadowReviewPayloadSchema: schema } = jest.requireActual<
    typeof import("../payment-risk-shadow")
  >("../payment-risk-shadow");
  expect(
    schema.safeParse({ ...payload, chicagoDay: "2026-13-01" }).success,
  ).toBe(false);
  expect(
    schema.safeParse({ ...payload, stripeCustomerId: "org_x" }).success,
  ).toBe(false);
});

it("retries the outcome write with the same result without another classifier call", async () => {
  let writes = 0;
  convex.mutation.mockImplementation(async (reference) => {
    switch (getFunctionName(reference)) {
      case "paymentRiskShadow:claimReview":
        return { status: "claimed", userId: "user_subject", source: "live" };
      case "paymentRiskShadow:reserveModel":
        return "reserved";
      case "paymentRiskShadow:recordOutcome":
        if (++writes === 1) throw new Error("response lost");
        return { status: "recorded" };
    }
  });
  jest.mocked(classifyNewPayerReview).mockRejectedValue(new Error("down"));
  await expect(task.run(payload, options)).resolves.toMatchObject({
    recorded: "recorded",
  });
  expect(writes).toBe(2);
  expect(classifyNewPayerReview).toHaveBeenCalledTimes(1);
});

it("discards an excerpt whose cutoff moved before dispatch", async () => {
  convex.mutation
    .mockResolvedValueOnce({
      status: "claimed",
      userId: "user_subject",
      source: "live",
    })
    .mockResolvedValueOnce("cutoff_changed");
  await expect(task.run(payload, options)).rejects.toThrow("evidence read");
  expect(classifyNewPayerReview).not.toHaveBeenCalled();
  expect(recordedOutcome()).toBeUndefined();
});
