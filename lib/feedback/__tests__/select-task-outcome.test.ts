import { selectTaskOutcomeSurvey } from "../select-task-outcome";

const mutation = jest.fn();
jest.mock("@/lib/db/convex-client", () => ({
  getConvexClient: () => ({ mutation }),
}));

const base = {
  userId: "user",
  chatId: "chat",
  messageId: "request",
  mode: "agent" as const,
  subscription: "pro",
};

describe("current Pro/Max experiment feedback", () => {
  const assignment = {
    key: "abliterated_max_moderated_v1" as const,
    variant: "control" as const,
    modelKey: "model-deepseek-v4-pro" as const,
    baselineModel: "model-deepseek-v4-pro" as const,
    selectionSource: "moderation" as const,
  };
  const oldKey = process.env.CONVEX_SERVICE_ROLE_KEY;
  beforeEach(() => {
    jest.clearAllMocks();
    process.env.CONVEX_SERVICE_ROLE_KEY = "test-key";
    mutation.mockImplementation(async (_api, context) => ({
      _id: "survey",
      ...context,
    }));
  });
  afterAll(() => {
    if (oldKey === undefined) delete process.env.CONVEX_SERVICE_ROLE_KEY;
    else process.env.CONVEX_SERVICE_ROLE_KEY = oldKey;
  });
  it.each([
    [
      "abliterated_paid_first_step_v2",
      "paid_first_step",
      "control",
      "abliterated_paid_first_step_feedback_v2",
    ],
    [
      "abliterated_paid_first_step_v2",
      "paid_first_step",
      "test",
      "abliterated_paid_first_step_feedback_v2",
    ],
    [
      "abliterated_paid_moderated_default_v1",
      "moderation",
      "test",
      "abliterated_paid_moderated_default_feedback_v1",
    ],
    [
      "abliterated_pro_three_steps_v1",
      "paid_first_step",
      "control",
      "abliterated_pro_three_steps_feedback_v1",
    ],
    [
      "abliterated_pro_three_steps_v1",
      "paid_first_step",
      "test",
      "abliterated_pro_three_steps_feedback_v1",
    ],
  ] as const)(
    "reserves %s/%s/%s with its own phase",
    async (key, selectionSource, variant, phase) => {
      for (const mode of ["ask", "agent"] as const) {
        for (const selectedModelOverride of [
          undefined,
          "auto",
          "hackerai-fast",
          "hackerai-pro",
          "hackerai-max",
        ]) {
          const posthog = {
            getFeatureFlagResult: jest.fn(async () => ({ enabled: true })),
            capture: jest.fn(),
          };
          const selected = await selectTaskOutcomeSurvey({
            ...base,
            posthog,
            mode,
            selectedModelOverride,
            assignment: { ...assignment, key, selectionSource, variant },
          });
          expect(selected).toBeDefined();
          expect(mutation).toHaveBeenLastCalledWith(
            expect.anything(),
            expect.objectContaining({
              experiment_key: key,
              experiment_variant: variant,
              feedback_phase: phase,
              experiment_request_id: base.messageId,
              selected_model_override: selectedModelOverride ?? "auto",
            }),
          );
        }
      }
    },
  );
  it.each([
    {
      key: "abliterated_paid_first_step_v2",
      selectionSource: "history",
      variant: "test",
    },
    {
      key: "abliterated_paid_first_step_v2",
      selectionSource: "moderation",
      variant: "test",
    },
    {
      key: "abliterated_paid_moderated_default_v1",
      selectionSource: "moderation",
      variant: "control",
    },
    {
      key: "abliterated_paid_moderated_three_steps_default_v1",
      selectionSource: "moderation",
      variant: "test",
    },
  ] as const)(
    "does not mislabel an ineligible new-phase assignment",
    async (overrides) => {
      const posthog = { getFeatureFlagResult: jest.fn(), capture: jest.fn() };
      await selectTaskOutcomeSurvey({
        ...base,
        posthog,
        selectedModelOverride: "hackerai-fast",
        assignment: { ...assignment, ...overrides },
      });
      expect(mutation).not.toHaveBeenCalled();
      expect(posthog.getFeatureFlagResult).not.toHaveBeenCalled();
    },
  );
  it.each(["control", "test"] as const)(
    "selects %s identically before any generation outcome",
    async (variant) => {
      const posthog = {
        getFeatureFlagResult: jest.fn(async () => ({ enabled: true })),
        capture: jest.fn(),
      };
      const selected = await selectTaskOutcomeSurvey({
        ...base,
        posthog,
        assignment: { ...assignment, variant },
        selectedModelOverride: "hackerai-pro",
      });
      expect(selected).toBeDefined();
      expect(posthog.getFeatureFlagResult).toHaveBeenCalledTimes(1);
      expect(posthog.getFeatureFlagResult).toHaveBeenCalledWith(
        "abliterated_task_outcome_feedback_v1",
        "user",
        {
          sendFeatureFlagEvents: false,
          personProperties: { subscription_tier: "pro" },
        },
      );
      expect(mutation.mock.calls[0][1]).toMatchObject({
        survey_kind: "current_experiment",
        experiment_key: assignment.key,
        experiment_variant: variant,
        request_id: "request",
        experiment_request_id: "request",
        selected_model_override: "hackerai-pro",
        feedback_phase: "abliterated_max_moderated_feedback_v1",
      });
      expect(mutation.mock.calls[0][1]).not.toHaveProperty("paid_started_at");
      await selected?.linkMessage("fallback");
      expect(mutation.mock.calls[1][1]).toMatchObject({
        request_id: "request",
        message_id: "fallback",
      });
      expect(posthog.capture).toHaveBeenCalledWith(
        expect.objectContaining({
          properties: expect.objectContaining({
            experiment_request_id: "request",
            experiment_variant: variant,
          }),
        }),
      );
    },
  );
  it.each(["pro", "pro-plus", "ultra", "team"])(
    "supports authorized %s members in Ask and Agent",
    async (subscription) => {
      for (const mode of ["ask", "agent"] as const) {
        const posthog = {
          getFeatureFlagResult: jest.fn(async () => ({ enabled: true })),
          capture: jest.fn(),
        };
        expect(
          await selectTaskOutcomeSurvey({
            ...base,
            posthog,
            subscription,
            mode,
            assignment,
            selectedModelOverride: "hackerai-max",
          }),
        ).toBeDefined();
      }
    },
  );
  it.each([
    { subscription: "free" },
    { selectedModelOverride: "hackerai-fast" },
    {
      assignment: {
        ...assignment,
        key: "abliterated_paid_moderated_v1" as const,
      },
    },
    { assignment: { ...assignment, selectionSource: "history" as const } },
    { assignment: { ...assignment, key: "inference_cyber_v1" as const } },
  ])(
    "excludes nonparticipants and historical cohorts without evaluating delivery",
    async (overrides) => {
      const posthog = {
        getFeatureFlagResult: jest.fn(async () => ({ enabled: true })),
        capture: jest.fn(),
      };
      await selectTaskOutcomeSurvey({
        ...base,
        posthog,
        assignment,
        selectedModelOverride: "hackerai-max",
        ...overrides,
      });
      expect(posthog.getFeatureFlagResult).not.toHaveBeenCalled();
      expect(mutation).not.toHaveBeenCalled();
    },
  );
  it.each(["free", "pro", "pro-plus", "ultra", "team"])(
    "neither checks a flag nor reserves for a %s run without an assignment",
    async (subscription) => {
      const posthog = {
        getFeatureFlagResult: jest.fn(async () => ({ enabled: true })),
        capture: jest.fn(),
      };
      expect(
        await selectTaskOutcomeSurvey({ ...base, subscription, posthog }),
      ).toBeUndefined();
      expect(posthog.getFeatureFlagResult).not.toHaveBeenCalled();
      expect(mutation).not.toHaveBeenCalled();
    },
  );
  it.each([false, undefined])(
    "fails closed without feedback configuration (%s), with no cohort fallback",
    async (enabled) => {
      const posthog = {
        getFeatureFlagResult: jest.fn(async () =>
          enabled === undefined ? undefined : { enabled },
        ),
        capture: jest.fn(),
      };
      await selectTaskOutcomeSurvey({
        ...base,
        posthog,
        assignment,
        selectedModelOverride: "hackerai-max",
      });
      expect(mutation).not.toHaveBeenCalled();
      expect(posthog.getFeatureFlagResult).toHaveBeenCalledTimes(1);
    },
  );
  it("does not interrupt chat when flag evaluation or reservation fails", async () => {
    const eligible = {
      ...base,
      assignment,
      selectedModelOverride: "hackerai-max",
    };
    const getFeatureFlagResult = jest
      .fn(async () => ({ enabled: true }))
      .mockRejectedValueOnce(Error("offline"));
    const posthog = { getFeatureFlagResult, capture: jest.fn() };

    await expect(
      selectTaskOutcomeSurvey({ ...eligible, posthog }),
    ).resolves.toBeUndefined();
    expect(getFeatureFlagResult).toHaveBeenCalledTimes(1);
    expect(mutation).not.toHaveBeenCalled();

    mutation.mockRejectedValueOnce(Error("offline"));
    await expect(
      selectTaskOutcomeSurvey({ ...eligible, posthog }),
    ).resolves.toBeUndefined();
    expect(mutation).toHaveBeenCalledTimes(1);
  });
  it("preserves recovery even if selection analytics or linkage fails", async () => {
    const posthog = {
      getFeatureFlagResult: jest.fn(async () => ({ enabled: true })),
      capture: jest.fn(() => {
        throw Error("offline");
      }),
    };
    const selected = await selectTaskOutcomeSurvey({
      ...base,
      posthog,
      assignment,
      selectedModelOverride: "hackerai-max",
    });
    mutation.mockRejectedValueOnce(Error("offline"));
    await expect(selected?.linkMessage("fallback")).resolves.toBeUndefined();
  });
});
