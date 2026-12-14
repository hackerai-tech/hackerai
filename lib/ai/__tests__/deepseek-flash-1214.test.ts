/** @jest-environment node */
jest.mock("server-only", () => ({}), { virtual: true });
jest.mock("@/lib/posthog/server", () => ({
  getPostHogFeatureFlagVariantForUser: jest.fn(),
  phLogger: { event: jest.fn() },
}));

import { createOpenRouterPatchFetch } from "../providers";
import {
  flashChatDispatch,
  recordFlashExposure,
  withFlashRoutingUser,
} from "@/lib/experiments/deepseek-flash-1214";
import {
  getPostHogFeatureFlagVariantForUser,
  phLogger,
} from "@/lib/posthog/server";

const baseline = "deepseek/deepseek-v4.1-flash-1017";
const next = "deepseek/deepseek-v4.1-flash-1214";
const glm = "z-ai/glm-5.3-flash";
const pro = "deepseek/deepseek-v4-pro-0813";
const flag = jest.mocked(getPostHogFeatureFlagVariantForUser);
const endpoint = "https://openrouter.ai/api/v1/chat/completions";
async function dispatch(body: Record<string, unknown>, state = {}) {
  const send = jest.fn(
    async (_url: unknown, _init?: RequestInit) => new Response("{}"),
  );
  await flashChatDispatch.run(
    (variant) => recordFlashExposure(state, String(body.user), variant),
    () =>
      createOpenRouterPatchFetch(send)(endpoint, {
        body: JSON.stringify(body),
      }),
  );
  return JSON.parse(String(send.mock.calls[0][1]?.body));
}

beforeEach(() => {
  jest.clearAllMocks();
  flag.mockResolvedValue("test");
});

it("sends the assigned snapshot first, then 1017 before other eligible fallbacks", async () => {
  const body = {
    user: "primary",
    model: baseline,
    models: [glm, pro, "z-ai/glm-5.3"],
    reasoning: { effort: "max" },
    provider: { require_parameters: true },
    messages: [{ role: "user", content: "private" }],
  };
  expect(await dispatch(body)).toEqual({
    ...body,
    model: next,
    models: [baseline, glm, pro],
    provider: { require_parameters: true, zdr: true },
  });
  expect(flag).toHaveBeenCalledWith("deepseek_flash_1214", "primary", {
    sendFeatureFlagEvents: false,
  });
  expect(phLogger.event).toHaveBeenCalledWith(
    "$experiment_exposure",
    expect.objectContaining({
      "$feature/deepseek_flash_1214": "test",
      $feature_flag: "deepseek_flash_1214",
      $feature_flag_response: "test",
    }),
  );
  expect(JSON.stringify(jest.mocked(phLogger.event).mock.calls)).not.toContain(
    "private",
  );
});

it.each([
  [
    [baseline, pro, "z-ai/glm-5.3"],
    [next, baseline, pro],
  ],
  [
    [pro, "z-ai/glm-5.3", baseline],
    [pro, next, baseline],
  ],
])(
  "expands Flash in a full fallback chain without claiming primary exposure",
  async (models, expected) => {
    expect(
      await dispatch({ model: glm, user: "secondary", models }),
    ).toMatchObject({ model: glm, models: expected });
    expect(phLogger.event).not.toHaveBeenCalled();
  },
);

it("leaves control, disabled, and unavailable decisions on the established route", async () => {
  flag
    .mockResolvedValueOnce("control")
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error("offline"));
  for (const user of ["control", "disabled", "offline"]) {
    const body = {
      user,
      model: baseline,
      models: [glm],
      provider: { zdr: true },
    };
    expect(await dispatch(body)).toEqual(body);
  }
  expect(phLogger.event).toHaveBeenCalledTimes(1);
});

it("counts a multi-step chat once and gives another chat its own exposure", async () => {
  const state = {};
  const body = { model: baseline, user: "multi-step" };
  await dispatch(body, state);
  await dispatch(body, state);
  expect(phLogger.event).toHaveBeenCalledTimes(1);
  await dispatch(body, {});
  expect(phLogger.event).toHaveBeenCalledTimes(2);
});
it("propagates the actual primary to the runner even when 1017 served the response", async () => {
  const send = jest.fn(async () => Response.json({ model: baseline }));
  const response = await createOpenRouterPatchFetch(send)(endpoint, {
    body: JSON.stringify({ user: "recovered", model: baseline }),
  });
  expect(response.headers.get("x-hackerai-flash-primary")).toBe(next);
  expect(await response.json()).toEqual({ model: baseline });
});

it("isolates simultaneous utility assignments and keeps identities off the wire", async () => {
  flag.mockImplementation(async (_, userId) =>
    userId === "utility-a" ? "test" : "control",
  );
  const results = await Promise.all(
    ["utility-a", "utility-b"].map((user) =>
      withFlashRoutingUser(user, async () => dispatch({ model: baseline })),
    ),
  );
  expect(results).toEqual([
    { model: next, models: [baseline], provider: { zdr: true } },
    { model: baseline, provider: { zdr: true } },
  ]);
  expect(phLogger.event).not.toHaveBeenCalled();
  expect(await dispatch({ model: baseline })).toEqual({
    model: baseline,
    provider: { zdr: true },
  });
});

it("does not enroll unrelated models or re-add a filtered Flash route", async () => {
  const body = {
    user: "unrelated",
    model: glm,
    models: [pro],
    provider: { zdr: true },
  };
  expect(await dispatch(body)).toEqual(body);
  expect(flag).not.toHaveBeenCalled();
});
